import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HeadlessResult, HeadlessRun } from '../pipeline/headless'
import { McpServer } from '../pipeline/mcp/protocol'
import { buildSubagentTools } from '../pipeline/mcp/subagentTools'
import { SubagentService } from './subagents'

const owner = { projectPath: 'project', tabId: 'tab-1' }
const options = { cli: 'codex', task: 'Review the diff', timeoutMs: 60_000 }
const success: HeadlessResult = {
  ok: true, sessionId: 'session-1', structured: null, finalText: 'No findings', costUsd: null, warnings: [], error: null
}
const cancelled: HeadlessResult = {
  ...success, ok: false, finalText: null, error: { code: 'cancelled', message: 'Stopped' }
}

function pending(sendMessage?: HeadlessRun['sendMessage']) {
  let finish!: (result: HeadlessResult) => void
  const result = new Promise<HeadlessResult>((resolve) => { finish = resolve })
  const cancel = vi.fn(async () => finish(cancelled))
  return { run: { result, cancel, sendMessage }, finish }
}

function mcpCaller(service: SubagentService) {
  const tools = buildSubagentTools(() => ({ service, liveTab: () => true, installedClis: async () => ['codex'] }))
  const server = new McpServer({ name: 'aide', version: 'test', instructions: '' }, () => tools)
  return async (name: string, args: Record<string, unknown>) => {
    const response = await server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { ...owner, connectionId: 'test' }
    ) as { result: { content: [{ text: string }]; isError?: boolean } }
    return response.result
  }
}

describe('headless subagents', () => {
  let runRoot: string

  beforeEach(() => { runRoot = mkdtempSync(join(tmpdir(), 'aide-subagents-')) })
  afterEach(() => { rmSync(runRoot, { recursive: true, force: true }) })

  it('does not interrupt or restart a CLI without native messaging', async () => {
    const { run, finish } = pending()
    const start = vi.fn(() => run)
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const { id } = service.spawn(owner, options)

    expect(service.status(owner, id)).toMatchObject({ state: 'running', canMessage: false })
    const reply = await mcpCaller(service)('agent_message', { id, message: 'Focus on the IPC boundary' })
    expect(JSON.parse(reply.content[0].text)).toMatchObject({ status: 'unavailable' })
    expect(start).toHaveBeenCalledTimes(1)
    expect(run.cancel).not.toHaveBeenCalled()
    const result = service.wait(owner, [id], 1000)
    finish(success)
    expect(await result).toMatchObject([{ state: 'completed', result: 'No findings', canResume: true }])
  })

  it('exposes write access through MCP and preserves the selected profile on resume', async () => {
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>(() => ({
      result: Promise.resolve(success),
      cancel: async () => {}
    }))
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const call = mcpCaller(service)
    const { cli, task } = options

    const invalid = await call('agent_spawn', { cli, task, permissions: 'unknown' })
    expect(invalid.isError).toBe(true)
    expect(start).not.toHaveBeenCalled()

    const inspect = await call('agent_spawn', { cli, task })
    expect(JSON.parse(inspect.content[0].text)).toMatchObject({ permissions: 'read-only' })
    expect(start).toHaveBeenLastCalledWith(cli, expect.objectContaining({ permissions: 'read-only' }))

    const implement = await call('agent_spawn', { cli, task: 'Implement the fix and run tests', permissions: 'write' })
    const writable = JSON.parse(implement.content[0].text)
    expect(writable).toMatchObject({ permissions: 'write' })
    expect(start).toHaveBeenLastCalledWith(cli, expect.objectContaining({ permissions: 'write' }))
    await call('agent_wait', { ids: [writable.id] })

    const followup = await call('agent_resume', { id: writable.id, task: 'Address the review findings' })
    expect(JSON.parse(followup.content[0].text)).toMatchObject({ permissions: 'write' })
    expect(start).toHaveBeenLastCalledWith(cli, expect.objectContaining({ permissions: 'write', resumeSessionId: 'session-1' }))
  })

  it('uses native messaging when provided and starts a separate turn only on explicit resume', async () => {
    const sendMessage = vi.fn(async (_text: string) => {})
    const first = pending(sendMessage)
    const followup = pending()
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
      .mockReturnValueOnce(first.run).mockReturnValueOnce(followup.run)
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const { id, canMessage } = service.spawn(owner, options)

    expect(canMessage).toBe(true)
    expect(await service.message(owner, id, 'Check the error path')).toEqual({ status: 'accepted' })
    expect(sendMessage).toHaveBeenCalledWith('Check the error path')
    expect(first.run.cancel).not.toHaveBeenCalled()
    expect(() => service.resume(owner, id, 'Follow-up')).toThrow('still active')
    first.finish(success)
    await service.wait(owner, [id], 1000)

    service.resume(owner, id, 'Follow-up')
    expect(start).toHaveBeenNthCalledWith(2, 'codex', expect.objectContaining({
      permissions: 'read-only', resumeSessionId: 'session-1', prompt: 'Follow-up'
    }))
    expect(start.mock.calls[0][1].runDir).not.toBe(start.mock.calls[1][1].runDir)
    expect(service.status(owner, id)).toMatchObject({ state: 'running', result: undefined })
    service.stop(owner, id)
    expect(await service.wait(owner, [id], 1000)).toMatchObject([{ state: 'stopped', canResume: true }])
  })

  it('isolates ownership, detaches cancelled waits, and stops children when their tab closes', async () => {
    const { run } = pending()
    const service = new SubagentService(() => runRoot, () => run, vi.fn())
    const { id } = service.spawn(owner, options)
    expect(() => service.stop({ ...owner, tabId: 'tab-2' }, id)).toThrow('No subagent')
    expect(() => service.status({ ...owner, projectPath: 'another' }, id)).toThrow('No subagent')

    const abort = new AbortController()
    const waiting = service.wait(owner, [id], 1000, abort.signal)
    abort.abort()
    expect(await waiting).toEqual([])
    expect(run.cancel).not.toHaveBeenCalled()

    const closing = service.wait(owner, [id], 1000)
    service.forgetTab(owner.tabId)
    expect(service.status(owner)).toEqual([])
    expect(run.cancel).toHaveBeenCalledOnce()
    expect(await closing).toMatchObject([{ state: 'stopped' }])
  })
})
