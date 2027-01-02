import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HeadlessResult, HeadlessRun } from '../pipeline/headless'
import { McpServer } from '../pipeline/mcp/protocol'
import {
  buildSubagentTools,
  formatWaitResponse,
  WAIT_RESPONSE_BUDGET_CHARS,
  type SubagentCliCapability,
  type SubagentToolEnvironment
} from '../pipeline/mcp/subagentTools'
import { checkModelAllowed } from '../models/modelAllowlist'
import { orchestrators } from '../pipeline/orchestrators'
import {
  describeToolBlock,
  MAX_RETAINED_PER_TAB,
  redactShellCommand,
  SubagentService
} from './subagents'

const owner = { projectPath: 'project', tabId: 'tab-1' }
const options = { cli: 'codex', task: 'Review the diff', timeoutMs: 60_000 }
const success: HeadlessResult = {
  ok: true, sessionId: 'session-1', structured: null, finalText: 'No findings', costUsd: null, warnings: [], error: null
}
const cancelled: HeadlessResult = {
  ...success, ok: false, finalText: null, error: { code: 'cancelled', message: 'Stopped' }
}

function pending(sendMessage?: HeadlessRun['sendMessage'], cancelResult: HeadlessResult = cancelled) {
  let finish!: (result: HeadlessResult) => void
  const result = new Promise<HeadlessResult>((resolve) => { finish = resolve })
  const cancel = vi.fn(async () => finish(cancelResult))
  return { run: { result, cancel, sendMessage }, finish }
}

function defaultCapabilities(ids: string[]): SubagentCliCapability[] {
  return ids.map((id) => ({
    id,
    name: id === 'codex' ? 'Codex' : id,
    supportsMessage: false,
    supportsResume: true
  }))
}

function mcpHarness(
  service: SubagentService,
  opts?: {
    enabledClis?: () => string[]
    installedClis?: () => Promise<SubagentCliCapability[]>
    cliModels?: SubagentToolEnvironment['cliModels']
    checkModelAllowed?: SubagentToolEnvironment['checkModelAllowed']
  }
) {
  const tools = buildSubagentTools(() => ({
    service,
    liveTab: () => true,
    installedClis: opts?.installedClis ?? (async () => defaultCapabilities(opts?.enabledClis ? opts.enabledClis() : ['codex'])),
    enabledClis: opts?.enabledClis,
    cliModels: opts?.cliModels,
    checkModelAllowed: opts?.checkModelAllowed
  }))
  const server = new McpServer({ name: 'aide', version: 'test', instructions: '' }, () => tools)
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { ...owner, connectionId: 'test' }
    ) as { result: { content: [{ text: string }]; isError?: boolean } }
    return response.result
  }
  const listTools = async () => {
    const response = await server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { ...owner, connectionId: 'test' }
    ) as { result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> } }
    return response.result.tools
  }
  return { call, listTools }
}

function mcpCaller(service: SubagentService, enabledClis?: () => string[]) {
  return mcpHarness(service, { enabledClis }).call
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
    const reply = await mcpCaller(service)('subagent_message', { id, message: 'Focus on the IPC boundary' })
    expect(reply.isError).toBe(true)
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

    const invalid = await call('subagent_spawn', { cli, task, permissions: 'unknown' })
    expect(invalid.isError).toBe(true)
    expect(start).not.toHaveBeenCalled()

    const restrictedCall = mcpCaller(service, () => ['open-code'])
    const disabled = await restrictedCall('subagent_spawn', { cli: 'codex', task })
    expect(disabled.isError).toBe(true)
    expect(disabled.content[0].text).toContain('CLI "codex" is not enabled in AIDE Settings')
    expect(start).not.toHaveBeenCalled()

    const inspect = await call('subagent_spawn', { cli, task })
    expect(JSON.parse(inspect.content[0].text)).toMatchObject({ permissions: 'read-only' })
    expect(start).toHaveBeenLastCalledWith(cli, expect.objectContaining({ permissions: 'read-only' }))

    const implement = await call('subagent_spawn', { cli, task: 'Implement the fix and run tests', permissions: 'write' })
    const writable = JSON.parse(implement.content[0].text)
    expect(writable).toMatchObject({ permissions: 'write' })
    expect(start).toHaveBeenLastCalledWith(cli, expect.objectContaining({ permissions: 'write' }))
    await call('subagent_wait', { ids: [writable.id] })

    const followup = await call('subagent_resume', { id: writable.id, task: 'Address the review findings' })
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
    expect(() => service.resume(owner, id, 'Follow-up')).toThrow('Use subagent_wait or subagent_message.')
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

  it('tracks latest thinking, emits MCP notification, holds auto-inject on draft, and flushes once input clears', async () => {
    let onEntry: ((entry: { role: 'assistant'; blocks: Array<{ type: 'thinking'; thinking: string } | { type: 'tool_use'; id: string; name: string; input: unknown }> }) => void) | undefined
    const p1 = pending()
    const p2 = pending()
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
      .mockImplementationOnce((_cli, opts) => { onEntry = opts.onEntry as typeof onEntry; return p1.run })
      .mockImplementationOnce(() => p2.run)

    const mcpNotifications: Array<{ method: string; params: Record<string, unknown> }> = []
    const submitted: string[] = []
    let draft = true

    const service = new SubagentService(() => runRoot, start, vi.fn())
    service.setNotificationHooks({
      notifyMcp: (_owner, method, params) => mcpNotifications.push({ method, params }),
      isTabReady: () => true,
      hasUserDraft: () => draft,
      submitToTab: async (_owner, text) => { submitted.push(text); return true }
    })

    const a1 = service.spawn(owner, options)
    onEntry?.({ role: 'assistant', blocks: [{ type: 'thinking', thinking: 'First line\n**Checking build errors**' }] })
    expect(service.getTabUiState(owner.projectPath, owner.tabId).running[0]).toMatchObject({
      id: a1.id,
      thinking: 'Checking build errors'
    })

    // Finishes while user has a draft -> MCP notification fires, PTY injection is held
    p1.finish(success)
    await new Promise((r) => setTimeout(r, 10))
    expect(mcpNotifications).toHaveLength(1)
    expect(mcpNotifications[0]).toMatchObject({
      method: 'notifications/message',
      params: { logger: 'aide.subagents', data: { event: 'subagent_finished', id: a1.id, state: 'completed' } }
    })
    expect(submitted).toHaveLength(0)
    expect(service.getTabUiState(owner.projectPath, owner.tabId)).toMatchObject({
      running: [],
      notificationBlockedByDraft: true,
      pendingFinished: [expect.objectContaining({ id: a1.id, notified: false })]
    })

    // Draft clears -> auto-injects immediately and clears pendingFinished
    draft = false
    service.onTabInputChanged(owner.tabId)
    await new Promise((r) => setTimeout(r, 10))
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toContain(a1.id)
    expect(submitted[0]).toContain('subagent_status(id)')
    expect(service.getTabUiState(owner.projectPath, owner.tabId).pendingFinished).toEqual([])

    // When a caller is already in subagent_wait, no PTY injection happens
    const a2 = service.spawn(owner, options)
    const waiting = service.wait(owner, [a2.id], 1000)
    p2.finish(success)
    await waiting
    await new Promise((r) => setTimeout(r, 10))
    expect(submitted).toHaveLength(1)
    expect(mcpNotifications).toHaveLength(2)
  })

  it('does not inject into PTY while waiting in subagent_wait and returns other finished subagents in waitDetailed', async () => {
    const p1 = pending()
    const p2 = pending()
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
      .mockReturnValueOnce(p1.run)
      .mockReturnValueOnce(p2.run)

    const submitted: string[] = []
    const service = new SubagentService(() => runRoot, start, vi.fn())
    service.setNotificationHooks({
      isTabReady: () => true,
      hasUserDraft: () => false,
      submitToTab: async (_owner, text) => { submitted.push(text); return true }
    })

    const a1 = service.spawn(owner, options)
    const a2 = service.spawn(owner, options)

    // Parent is waiting on a1; a2 finishes while subagent_wait is active -> must NOT inject
    const waiting = service.waitDetailed(owner, [a1.id], 1000)
    p2.finish(success)
    await new Promise((r) => setTimeout(r, 10))
    expect(submitted).toHaveLength(0)

    // Once a1 finishes, waitDetailed returns a1 in ready AND a2 in otherFinished, with zero PTY injection
    p1.finish(success)
    const result = await waiting
    await new Promise((r) => setTimeout(r, 10))
    expect(result.ready).toMatchObject([{ id: a1.id, state: 'completed' }])
    expect(result.otherFinished).toMatchObject([{ id: a2.id, state: 'completed' }])
    expect(submitted).toHaveLength(0)
  })

  it('persists full result.txt before waking waiters and pages results via subagent_status', async () => {
    const p1 = pending()
    const p2 = pending()
    const capturedDirs: string[] = []
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
      .mockImplementationOnce((_cli, opts) => { capturedDirs.push(opts.runDir); return p1.run })
      .mockImplementationOnce((_cli, opts) => { capturedDirs.push(opts.runDir); return p2.run })
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const call = mcpCaller(service)

    const spawned = service.spawn(owner, options)
    expect(spawned.attemptId).toBeTruthy()
    expect(spawned.elapsedSec).toBeGreaterThanOrEqual(0)

    const fullText = 'A'.repeat(4000) + 'B'.repeat(4000) + 'C'.repeat(2500) // 10,500 chars
    const waitPromise = service.wait(owner, [spawned.id], 1000)
    p1.finish({ ...success, finalText: fullText })

    // Immediately upon waiter wakeup, full result.txt must already exist on disk.
    const [ready] = await waitPromise
    const expectedPath = join(capturedDirs[0], 'result.txt')
    expect(ready.resultPath).toBe(expectedPath)
    expect(existsSync(expectedPath)).toBe(true)
    expect(readFileSync(expectedPath, 'utf8')).toBe(fullText)
    expect(ready.truncated).toBe(true)
    expect(ready.totalChars).toBe(fullText.length)
    expect(ready.offset).toBe(0)
    expect(ready.nextOffset).toBe(8000)
    expect(ready.result).toBe(fullText.slice(0, 8000))
    expect(ready.attemptId).toBe(spawned.attemptId)

    // Page through the entire result via subagent_status(id, offset, maxChars).
    let collected = ''
    let offset: number | null = 0
    while (offset !== null) {
      const res = await call('subagent_status', { id: spawned.id, offset, maxChars: 3000 })
      expect(res.isError).toBeUndefined()
      const page = JSON.parse(res.content[0].text)
      expect(page.totalChars).toBe(fullText.length)
      expect(page.offset).toBe(offset)
      expect(page.resultPath).toBe(expectedPath)
      expect(page.truncated).toBe(true)
      collected += page.result
      offset = page.nextOffset
    }
    expect(collected).toBe(fullText)

    // Invalid pagination arguments are rejected with isError: true.
    for (const bad of [
      { id: spawned.id, offset: -1 },
      { id: spawned.id, offset: 1.5 },
      { id: spawned.id, maxChars: 0 },
      { id: spawned.id, maxChars: 50_001 },
      { id: spawned.id, maxChars: 12.3 }
    ]) {
      const badReply = await call('subagent_status', bad)
      expect(badReply.isError).toBe(true)
    }

    // Resume creates a new attemptId and new runDir, clearing previous resultPath until finished.
    const resumed = service.resume(owner, spawned.id, 'Second turn')
    expect(resumed.attemptId).toBeTruthy()
    expect(resumed.attemptId).not.toBe(spawned.attemptId)
    expect(service.status(owner, spawned.id).result).toBeUndefined()
    expect(service.status(owner, spawned.id).resultPath).toBeUndefined()

    p2.finish({ ...success, finalText: 'Second turn complete' })
    const [ready2] = await service.wait(owner, [spawned.id], 1000)
    expect(ready2.resultPath).toBe(join(capturedDirs[1], 'result.txt'))
    expect(readFileSync(ready2.resultPath!, 'utf8')).toBe('Second turn complete')
    expect(ready2.truncated).toBe(false)
    expect(ready2.nextOffset).toBeNull()
  })

  it('preserves fullResult in memory and exposes non-fatal resultPersistError on disk write failure', async () => {
    const p = pending()
    let capturedDir = ''
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>((_cli, opts) => {
      capturedDir = opts.runDir
      return p.run
    })
    const reportError = vi.fn()
    const service = new SubagentService(() => runRoot, start, reportError)
    const call = mcpCaller(service)

    const { id } = service.spawn(owner, options)
    // Simulate a disk failure by replacing runDir with a regular file so writing <runDir>/result.txt fails.
    rmSync(capturedDir, { recursive: true, force: true })
    writeFileSync(capturedDir, 'not-a-directory', 'utf8')

    const largeOutput = 'X'.repeat(9000)
    const waitPromise = service.wait(owner, [id], 1000)
    p.finish({ ...success, finalText: largeOutput })

    const [ready] = await waitPromise
    expect(ready.state).toBe('completed')
    expect(ready.result).toBe('X'.repeat(8000))
    expect(ready.truncated).toBe(true)
    expect(ready.totalChars).toBe(9000)
    expect(ready.nextOffset).toBe(8000)
    expect(ready.resultPath).toBeUndefined()
    expect(ready.resultPersistError).toBeTruthy()
    expect(reportError).toHaveBeenCalled()

    // Remaining page is still served from in-memory fullResult.
    const page2Reply = await call('subagent_status', { id, offset: 8000, maxChars: 2000 })
    expect(page2Reply.isError).toBeUndefined()
    const page2 = JSON.parse(page2Reply.content[0].text)
    expect(page2.result).toBe('X'.repeat(1000))
    expect(page2.nextOffset).toBeNull()
    expect(page2.resultPath).toBeUndefined()
    expect(page2.resultPersistError).toBeTruthy()
  })

  it('preserves and persists partial output when a subagent is stopped', async () => {
    const partialText = 'Partial analysis before stop:\n' + 'Z'.repeat(8500)
    const stoppedWithPartial: HeadlessResult = {
      ok: false,
      sessionId: 'session-partial',
      structured: null,
      finalText: partialText,
      costUsd: null,
      warnings: [],
      error: { code: 'cancelled', message: 'Stopped' }
    }
    const p = pending(undefined, stoppedWithPartial)
    const service = new SubagentService(() => runRoot, () => p.run, vi.fn())

    const { id } = service.spawn(owner, options)
    service.stop(owner, id)
    const [done] = await service.wait(owner, [id], 1000)

    expect(done.state).toBe('stopped')
    expect(done.error).toBeUndefined()
    expect(done.result).toBe(partialText.slice(0, 8000))
    expect(done.truncated).toBe(true)
    expect(done.totalChars).toBe(partialText.length)
    expect(done.nextOffset).toBe(8000)
    expect(done.resultPath).toBeTruthy()
    expect(readFileSync(done.resultPath!, 'utf8')).toBe(partialText)
  })

  it('cleans up per-agent run directories on eviction and forgetTab', async () => {
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>(() => ({
      result: Promise.resolve(success),
      cancel: async () => {}
    }))
    const service = new SubagentService(() => runRoot, start, vi.fn())

    // Spawn MAX_RETAINED_PER_TAB completed agents.
    const ids: string[] = []
    for (let i = 0; i < MAX_RETAINED_PER_TAB; i++) {
      const s = service.spawn(owner, options)
      ids.push(s.id)
      await service.wait(owner, [s.id], 1000)
    }
    const oldestAgentDir = join(runRoot, ids[0])
    const secondAgentDir = join(runRoot, ids[1])
    expect(existsSync(oldestAgentDir)).toBe(true)
    expect(existsSync(secondAgentDir)).toBe(true)

    // Spawning one more evicts the oldest idle agent and deletes its run directory.
    const newest = service.spawn(owner, options)
    await service.wait(owner, [newest.id], 1000)
    expect(existsSync(oldestAgentDir)).toBe(false)
    expect(existsSync(secondAgentDir)).toBe(true)
    expect(existsSync(join(runRoot, newest.id))).toBe(true)

    // Also add an active agent and call forgetTab -> deletes all remaining agent dirs cleanly.
    const activeRun = pending()
    start.mockReturnValueOnce(activeRun.run)
    const running = service.spawn(owner, options)
    const runningDir = join(runRoot, running.id)
    expect(existsSync(runningDir)).toBe(true)

    const closingWait = service.wait(owner, [running.id], 1000)
    service.forgetTab(owner.tabId)
    await activeRun.run.result
    await closingWait
    expect(existsSync(secondAgentDir)).toBe(false)
    expect(existsSync(join(runRoot, newest.id))).toBe(false)
    expect(existsSync(runningDir)).toBe(false)
  })

  it('redacts shell command arguments in describeToolBlock and exposes liveness in subagent_status and subagent_wait stillRunning', async () => {
    expect(redactShellCommand('git status --short')).toBe('git status')
    expect(redactShellCommand('git commit -m "Authorization: Bearer super-secret"')).toBe('git commit')
    expect(redactShellCommand('git push https://ghp_secretToken@github.com/org/repo.git main')).toBe('git push')
    expect(redactShellCommand('npm test -- --reporter=verbose')).toBe('npm test')
    expect(redactShellCommand('npm run typecheck -- --pretty')).toBe('npm run typecheck')
    expect(redactShellCommand('curl -H "Authorization: Bearer sk-12345" https://api.example.com/secret')).toBe('curl')
    expect(redactShellCommand('API_KEY=sk-secret-999 npm test')).toBe('npm test')
    expect(redactShellCommand('API_KEY="sk secret 999" git status --short')).toBe('git status')
    expect(redactShellCommand("FOO='dir/secretvalue' git diff")).toBe('git diff')
    expect(redactShellCommand('env SECRET=abc git diff HEAD')).toBe('git diff')
    expect(redactShellCommand("$env:GH_TOKEN='ghp_secret'; gh pr view 42")).toBe('gh pr')
    expect(redactShellCommand("$env:TOKEN='prefix/secretvalue'; git status")).toBe('git status')
    expect(redactShellCommand('$env:TOKEN="prefix/secretvalue"; npm test')).toBe('npm test')
    expect(redactShellCommand("$env:TOKEN='prefix/secretvalue'")).toBe('shell')
    expect(redactShellCommand('$env:TOKEN="prefix`";secretvalue;end"; git status')).toBe('git status')
    expect(redactShellCommand('$env:TOKEN="prefix``"; git status')).toBe('git status')
    expect(redactShellCommand('$env:TOKEN="prefix"";secretvalue;end"; git status')).toBe('git status')
    expect(redactShellCommand("$env:TOKEN='prefix'';secretvalue;end'; git status")).toBe('git status')
    expect(redactShellCommand('$env:TOKEN=foo`;secretvalue; git status')).toBe('shell')
    expect(redactShellCommand('FOO=$(echo a; secretvalue); git status')).toBe('shell')
    expect(redactShellCommand('$env:TOKEN=@"\n";secretvalue\n"@; git status')).toBe('shell')
    expect(redactShellCommand('git commit -m "unterminated secret')).toBe('shell')
    expect(redactShellCommand('TOKEN=prefix\\ secretvalue git status')).toBe('shell')
    expect(redactShellCommand('TOKEN=prefix\\;secretvalue; git status')).toBe('shell')
    expect(redactShellCommand('TOKEN=(prefix secretvalue) git status')).toBe('shell')
    expect(redactShellCommand('TOKEN=prefix^ secretvalue git status')).toBe('shell')
    expect(redactShellCommand('C:\\Tools\\git.exe status --short')).toBe('git status')
    expect(describeToolBlock({
      type: 'tool_use',
      id: 't-escaped',
      name: 'shell',
      input: {},
      view: { kind: 'shell', command: 'TOKEN=prefix\\ secretvalue git status' }
    })).toBe('Run: shell')
    expect(redactShellCommand('"C:\\Program Files\\Git\\bin\\git.exe" log -n 5')).toBe('git log')
    expect(redactShellCommand("& 'C:\\Program Files\\nodejs\\npm.cmd' test")).toBe('npm test')
    expect(redactShellCommand('echo supersecretpassword')).toBe('echo')
    expect(redactShellCommand('cat .env')).toBe('cat')
    expect(redactShellCommand('pytest secret_target')).toBe('pytest')
    expect(redactShellCommand('jest secret_filter')).toBe('jest')
    expect(redactShellCommand('vitest secret_spec')).toBe('vitest')
    expect(redactShellCommand('cmake ../secret')).toBe('cmake')
    expect(redactShellCommand('powershell -NoProfile -Command "Get-Content .env"')).toBe('powershell')
    expect(redactShellCommand('$env:ONLY_SECRET="abc"')).toBe('shell')
    expect(redactShellCommand('a'.repeat(60) + ' --secret=1').length).toBeLessThanOrEqual(40)

    expect(describeToolBlock({
      type: 'tool_use',
      id: 't1',
      name: 'shell',
      input: {},
      view: { kind: 'shell', command: 'curl -H "Authorization: Bearer sk-secret" https://example.com' }
    })).toBe('Run: curl')

    let onEntry: ((entry: { role: 'assistant'; blocks: Array<{ type: 'tool_use'; id: string; name: string; input: unknown; view: { kind: 'shell'; command: string } }> }) => void) | undefined
    const p = pending()
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>((_cli, opts) => {
      onEntry = opts.onEntry as typeof onEntry
      return p.run
    })
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const call = mcpCaller(service)

    const spawned = service.spawn(owner, { ...options, model: 'gpt-5' })
    onEntry?.({
      role: 'assistant',
      blocks: [{
        type: 'tool_use',
        id: 't2',
        name: 'shell',
        input: {},
        view: { kind: 'shell', command: 'API_KEY=topsecret npm test -- --token=xyz' }
      }]
    })

    const runningStatus = JSON.parse((await call('subagent_status', { id: spawned.id })).content[0].text)
    expect(runningStatus.latestActivity).toBe('Run: npm test')
    expect(runningStatus.latestActivity).not.toContain('topsecret')
    expect(runningStatus.latestActivity).not.toContain('xyz')
    expect(typeof runningStatus.elapsedSec).toBe('number')

    // On user_input abort when ready is empty, subagent_wait returns stillRunning with liveness pulse.
    const onNewListener = (event: string | symbol): void => {
      if (event !== 'input') return
      orchestrators.off('newListener', onNewListener)
      queueMicrotask(() => orchestrators.emit('input', owner.tabId))
    }
    orchestrators.on('newListener', onNewListener)
    const waited = JSON.parse((await call('subagent_wait', { ids: [spawned.id], timeoutSec: 5 })).content[0].text)
    expect(waited.ready).toEqual([])
    expect(waited.reason).toBe('user_input')
    expect(waited.stillRunning).toEqual([
      expect.objectContaining({
        id: spawned.id,
        cli: 'codex',
        model: 'gpt-5',
        state: 'running',
        latestActivity: 'Run: npm test'
      })
    ])
    expect(typeof waited.stillRunning[0].elapsedSec).toBe('number')

    // Once completed, latestActivity is omitted from status.
    p.finish(success)
    await service.wait(owner, [spawned.id], 1000)
    const finishedStatus = JSON.parse((await call('subagent_status', { id: spawned.id })).content[0].text)
    expect(finishedStatus.latestActivity).toBeUndefined()
  })

  it('enforces the global serialized subagent_wait budget with resultOmitted and omittedResultIds', async () => {
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const call = mcpCaller(service)

    // Spawn 5 subagents, each returning 9,000 chars (with newlines to exercise JSON escaping expansion).
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const text = (`line-${i}: ` + 'x'.repeat(80) + '\n').repeat(110) // ~9,790 chars each, >10,000 serialized
      start.mockReturnValueOnce({
        result: Promise.resolve({ ...success, finalText: text }),
        cancel: async () => {}
      })
      const s = service.spawn(owner, options)
      ids.push(s.id)
    }
    await Promise.all(ids.map((id) => service.wait(owner, [id], 1000)))

    const reply = await call('subagent_wait', { ids, timeoutSec: 5 })
    expect(reply.isError).toBeUndefined()
    const raw = reply.content[0].text
    expect(raw.length).toBeLessThanOrEqual(WAIT_RESPONSE_BUDGET_CHARS)

    const parsed = JSON.parse(raw) as {
      ready: Array<{ id: string; result?: string; resultOmitted?: boolean; totalChars?: number; resultPath?: string }>
      omittedResultIds?: string[]
    }
    expect(parsed.ready).toHaveLength(5)
    expect(parsed.ready[0].result).toBeTruthy()
    expect(parsed.omittedResultIds).toBeDefined()
    expect(parsed.omittedResultIds!.length).toBeGreaterThan(0)

    const omittedItems = parsed.ready.filter((item) => item.resultOmitted)
    expect(omittedItems.map((item) => item.id)).toEqual(parsed.omittedResultIds)
    for (const item of omittedItems) {
      expect(item.result).toBeUndefined()
      expect(item.totalChars).toBeGreaterThan(8000)
      expect(item.resultPath).toBeTruthy()
      expect(existsSync(item.resultPath!)).toBe(true)
    }

    // Verify formatWaitResponse directly with a tight custom budget.
    const compact = formatWaitResponse({
      ready: [
        {
          id: 'a1', cli: 'codex', permissions: 'read-only', state: 'completed',
          elapsedSec: 1, canMessage: false, canResume: true,
          result: 'M'.repeat(2000), truncated: false, totalChars: 2000, offset: 0, nextOffset: null,
          resultPath: join(runRoot, 'a1', 'result.txt')
        },
        {
          id: 'a2', cli: 'codex', permissions: 'read-only', state: 'completed',
          elapsedSec: 1, canMessage: false, canResume: true,
          result: 'N'.repeat(2000), truncated: false, totalChars: 2000, offset: 0, nextOffset: null,
          resultPath: join(runRoot, 'a2', 'result.txt')
        }
      ],
      otherFinished: [],
      missing: [],
      stillRunning: []
    }, 1800)
    expect(JSON.stringify(compact).length).toBeLessThanOrEqual(1800)
    expect(compact.omittedResultIds).toEqual(['a2'])

    // Regression: oversized metadata-only ready payload (32 failed agents with 1000-char errors) stays within 24,000 chars.
    const failedReady = Array.from({ length: 32 }, (_, idx) => ({
      id: `failed-${idx}`,
      cli: 'codex',
      permissions: 'read-only' as const,
      state: 'failed' as const,
      attemptId: `attempt-${idx}`,
      elapsedSec: idx,
      canMessage: false,
      canResume: false,
      error: { code: 'failed', message: `err-${idx}: ` + 'E'.repeat(990) }
    }))
    const boundedFailed = formatWaitResponse({
      ready: failedReady,
      otherFinished: [],
      missing: [],
      stillRunning: []
    })
    expect(JSON.stringify(boundedFailed).length).toBeLessThanOrEqual(WAIT_RESPONSE_BUDGET_CHARS)
    expect((boundedFailed.ready as Array<{ id: string }>).length).toBe(32)

    // Regression: oversized empty-ready/timeout payload (32 stillRunning + 32 failed otherFinished) stays within 24,000 chars.
    const stillRunning = Array.from({ length: 32 }, (_, idx) => ({
      id: `run-${idx}`,
      cli: 'codex',
      model: 'gpt-5',
      state: 'running' as const,
      elapsedSec: idx + 1,
      latestActivity: `Read ${'dir/'.repeat(30)}file-${idx}.ts`
    }))
    const boundedTimeout = formatWaitResponse({
      ready: [],
      reason: 'timeout',
      stillRunning,
      otherFinished: failedReady,
      missing: ['missing-1', 'missing-2']
    })
    expect(JSON.stringify(boundedTimeout).length).toBeLessThanOrEqual(WAIT_RESPONSE_BUDGET_CHARS)
    expect(boundedTimeout.ready).toEqual([])
    expect(boundedTimeout.reason).toBe('timeout')
    expect((boundedTimeout.stillRunning as Array<{ id: string }>).length).toBe(32)

    // Regression: 32 completed agents with long Windows result paths must stay within 24,000 chars
    // WITHOUT dropping any ready entries or losing any IDs from omittedResultIds.
    const longWinPrefix = 'C:\\Users\\Developer\\Workspace\\' + 'VeryLongNestedDirectorySegment\\'.repeat(20)
    const longPathReady = Array.from({ length: 32 }, (_, idx) => ({
      id: `agent-00000000-0000-0000-0000-${String(idx).padStart(12, '0')}`,
      cli: 'codex',
      model: 'gpt-5',
      permissions: 'read-only' as const,
      state: 'completed' as const,
      attemptId: `attempt-00000000-0000-0000-0000-${String(idx).padStart(12, '0')}`,
      elapsedSec: idx + 5,
      canMessage: false,
      canResume: true,
      result: 'R'.repeat(4000),
      truncated: false,
      totalChars: 4000,
      offset: 0,
      nextOffset: null,
      resultPath: `${longWinPrefix}agent-${idx}\\attempt-${idx}\\result.txt`
    }))
    const boundedLongPaths = formatWaitResponse({
      ready: longPathReady,
      otherFinished: [],
      missing: [],
      stillRunning: []
    })
    expect(JSON.stringify(boundedLongPaths).length).toBeLessThanOrEqual(WAIT_RESPONSE_BUDGET_CHARS)
    const lpReady = boundedLongPaths.ready as Array<{ id: string; state: string; resultOmitted?: boolean }>
    expect(lpReady.map((item) => item.id)).toEqual(longPathReady.map((item) => item.id))
    expect(lpReady.every((item) => item.state === 'completed')).toBe(true)
    const lpOmittedIds = (boundedLongPaths.omittedResultIds as string[] | undefined) ?? []
    expect(lpOmittedIds).toEqual(lpReady.filter((item) => item.resultOmitted).map((item) => item.id))

    // Regression: long Windows paths mixed with missing IDs preserves all ready, omittedResultIds, and missing IDs.
    const mixedMissing = Array.from({ length: 8 }, (_, idx) => `missing-00000000-0000-0000-0000-${String(idx).padStart(12, '0')}`)
    const boundedMixed = formatWaitResponse({
      ready: longPathReady.slice(0, 24),
      otherFinished: failedReady.slice(0, 8),
      missing: mixedMissing,
      stillRunning: []
    })
    expect(JSON.stringify(boundedMixed).length).toBeLessThanOrEqual(WAIT_RESPONSE_BUDGET_CHARS)
    const mixedReady = boundedMixed.ready as Array<{ id: string; state: string; resultOmitted?: boolean }>
    expect(mixedReady.map((item) => item.id)).toEqual(longPathReady.slice(0, 24).map((item) => item.id))
    expect(mixedReady.every((item) => item.state === 'completed')).toBe(true)
    expect(boundedMixed.missing).toEqual(mixedMissing)
    expect((boundedMixed.omittedResultIds as string[] | undefined) ?? []).toEqual(
      mixedReady.filter((item) => item.resultOmitted).map((item) => item.id)
    )
    expect((boundedMixed.otherFinished as Array<{ id: string; state: string }>).map((item) => ({ id: item.id, state: item.state }))).toEqual(
      failedReady.slice(0, 8).map((item) => ({ id: item.id, state: item.state }))
    )

    // Regression: 24 long-path completed results + 1 unrelated completion through subagent_wait
    // delivers the unrelated completion's id & state within the 24,000-char budget.
    const longPathRoot = join(runRoot, 'nested-segment-'.repeat(3), 'sub')
    const longStart = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
    const longService = new SubagentService(() => longPathRoot, longStart, vi.fn())
    const longCall = mcpCaller(longService)
    const trackedIds: string[] = []
    for (let i = 0; i < 24; i++) {
      longStart.mockReturnValueOnce({
        result: Promise.resolve({ ...success, finalText: 'L'.repeat(4000) }),
        cancel: async () => {}
      })
      const s = longService.spawn(owner, options)
      trackedIds.push(s.id)
      await longService.wait(owner, [s.id], 1000)
    }
    longStart.mockReturnValueOnce({
      result: Promise.resolve({ ...success, finalText: 'Unrelated result' }),
      cancel: async () => {}
    })
    const unrelated = longService.spawn(owner, options)
    // Wait until unrelated finishes without acknowledging it via wait() or status().
    await longStart.mock.results[24].value.result
    await Promise.resolve()

    // Also test direct long-path formatWaitResponse with 24 very long Windows paths + 1 unrelated completion.
    const longWithUnrelated = formatWaitResponse({
      ready: longPathReady.slice(0, 24),
      otherFinished: [{
        id: unrelated.id,
        cli: 'codex',
        permissions: 'read-only',
        state: 'completed',
        elapsedSec: 2,
        canMessage: false,
        canResume: true
      }],
      missing: [],
      stillRunning: []
    })
    expect(JSON.stringify(longWithUnrelated).length).toBeLessThanOrEqual(WAIT_RESPONSE_BUDGET_CHARS)
    expect((longWithUnrelated.ready as Array<{ id: string }>).map((item) => item.id)).toEqual(
      longPathReady.slice(0, 24).map((item) => item.id)
    )
    expect(longWithUnrelated.otherFinished).toEqual([{ id: unrelated.id, state: 'completed' }])
    expect(longWithUnrelated.otherFinishedOmittedCount).toBeUndefined()

    // End-to-end MCP subagent_wait delivers the unrelated completion within budget.
    const wait24Reply = await longCall('subagent_wait', { ids: trackedIds, timeoutSec: 5 })
    expect(wait24Reply.isError).toBeUndefined()
    expect(wait24Reply.content[0].text.length).toBeLessThanOrEqual(WAIT_RESPONSE_BUDGET_CHARS)
    const wait24 = JSON.parse(wait24Reply.content[0].text) as {
      ready: Array<{ id: string; state: string }>
      otherFinished?: Array<{ id: string; state: string }>
    }
    expect(wait24.ready.map((item) => item.id)).toEqual(trackedIds)
    expect(wait24.otherFinished).toEqual([expect.objectContaining({ id: unrelated.id, state: 'completed' })])

    // Extreme tight-budget fallback: if an otherFinished entry must be omitted, requeueUnnotified
    // leaves it pending so it is delivered on the next wait instead of disappearing.
    const tightStart = vi.fn<ConstructorParameters<typeof SubagentService>[1]>(() => ({
      result: Promise.resolve(success),
      cancel: async () => {}
    }))
    const tightService = new SubagentService(() => runRoot, tightStart, vi.fn())
    const t1 = tightService.spawn(owner, options)
    await tightService.wait(owner, [t1.id], 1000)
    const t2 = tightService.spawn(owner, options)
    await tightStart.mock.results[1].value.result
    await Promise.resolve()

    const waitedTight = await tightService.waitDetailed(owner, [t1.id], 1000)
    expect(waitedTight.otherFinished).toHaveLength(1)
    const omittedFromTight: string[] = []
    const tinyPayload = formatWaitResponse(waitedTight, 160, (omitted) => {
      omittedFromTight.push(...omitted)
      tightService.requeueUnnotified(owner, omitted)
    })
    expect(omittedFromTight).toEqual([t2.id])
    expect(tinyPayload.otherFinishedOmittedCount).toBe(1)
    expect(tightService.getTabUiState(owner.projectPath, owner.tabId).pendingFinished).toMatchObject([{ id: t2.id }])

    const nextWait = await tightService.waitDetailed(owner, [t1.id], 1000)
    expect(nextWait.otherFinished).toMatchObject([{ id: t2.id, state: 'completed' }])
  })

  it('returns missing[] for unknown or evicted IDs in subagent_wait and errors only when all IDs are missing', async () => {
    const p = pending()
    const service = new SubagentService(() => runRoot, () => p.run, vi.fn())
    const call = mcpCaller(service)

    // All missing -> error
    const allMissingSingle = await call('subagent_wait', { ids: ['unknown-1'] })
    expect(allMissingSingle.isError).toBe(true)
    const allMissingMulti = await call('subagent_wait', { ids: ['unknown-1', 'unknown-2'] })
    expect(allMissingMulti.isError).toBe(true)

    // Mixed valid + missing -> succeeds with missing[] alongside ready
    const { id } = service.spawn(owner, options)
    const waitPromise = call('subagent_wait', { ids: [id, 'evicted-id', 'unknown-id'], timeoutSec: 5 })
    p.finish(success)
    const reply = await waitPromise
    expect(reply.isError).toBeUndefined()
    const parsed = JSON.parse(reply.content[0].text)
    expect(parsed.ready).toMatchObject([{ id, state: 'completed', result: 'No findings' }])
    expect(parsed.missing).toEqual(['evicted-id', 'unknown-id'])
  })

  it('removes permissions default from subagent_spawn schema and triggers rich capability discovery when cli and task are omitted', async () => {
    const start = vi.fn(() => pending().run)
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const capabilities: SubagentCliCapability[] = [
      { id: 'codex', name: 'Codex', supportsMessage: false, supportsResume: true },
      { id: 'claude', name: 'Claude Code', supportsMessage: false, supportsResume: true },
      { id: 'disabled-cli', name: 'Disabled CLI', supportsMessage: true, supportsResume: false }
    ]
    const { call, listTools } = mcpHarness(service, {
      enabledClis: () => ['codex', 'claude'],
      installedClis: async () => capabilities
    })

    // Expose only subagent_* tools (no hidden agent_* aliases) and do NOT declare a default on permissions.
    const tools = await listTools()
    expect(tools.map((t) => t.name)).toEqual([
      'subagent_spawn',
      'subagent_status',
      'subagent_wait',
      'subagent_message',
      'subagent_resume',
      'subagent_stop'
    ])
    const spawnTool = tools.find((t) => t.name === 'subagent_spawn')
    expect(spawnTool).toBeDefined()
    const props = (spawnTool!.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties
    expect(props.permissions.default).toBeUndefined()

    // Discovery with empty args
    const emptyDiscovery = await call('subagent_spawn', {})
    expect(emptyDiscovery.isError).toBeUndefined()
    expect(JSON.parse(emptyDiscovery.content[0].text)).toEqual({
      clis: [
        { id: 'codex', name: 'Codex', supportsMessage: false, supportsResume: true },
        { id: 'claude', name: 'Claude Code', supportsMessage: false, supportsResume: true }
      ]
    })

    // Discovery when a client auto-fills permissions default (cli and task still undefined)
    const autoFilledDiscovery = await call('subagent_spawn', { permissions: 'read-only' })
    expect(autoFilledDiscovery.isError).toBeUndefined()
    expect(JSON.parse(autoFilledDiscovery.content[0].text)).toEqual({
      clis: [
        { id: 'codex', name: 'Codex', supportsMessage: false, supportsResume: true },
        { id: 'claude', name: 'Claude Code', supportsMessage: false, supportsResume: true }
      ]
    })
    expect(start).not.toHaveBeenCalled()
  })

  it('sets isError: true on subagent_message when unavailable and leaves it unset when accepted', async () => {
    const sendMessage = vi.fn(async () => {})
    const pSupported = pending(sendMessage)
    const pUnsupported = pending()
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
      .mockReturnValueOnce(pSupported.run)
      .mockReturnValueOnce(pUnsupported.run)
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const call = mcpCaller(service)

    const a1 = service.spawn(owner, options)
    const accepted = await call('subagent_message', { id: a1.id, message: 'Please focus on tests' })
    expect(accepted.isError).toBeUndefined()
    expect(JSON.parse(accepted.content[0].text)).toEqual({ status: 'accepted' })

    // Once finished, messaging becomes unavailable with isError: true and points to subagent_resume.
    pSupported.finish(success)
    await service.wait(owner, [a1.id], 1000)
    const afterDone = await call('subagent_message', { id: a1.id, message: 'Too late' })
    expect(afterDone.isError).toBe(true)
    const afterDonePayload = JSON.parse(afterDone.content[0].text)
    expect(afterDonePayload).toMatchObject({ status: 'unavailable' })
    expect(afterDonePayload.reason).toContain('subagent_resume')

    // Running adapter without native sendMessage -> unavailable with isError: true.
    const a2 = service.spawn(owner, options)
    const unsupported = await call('subagent_message', { id: a2.id, message: 'Hello' })
    expect(unsupported.isError).toBe(true)
    expect(JSON.parse(unsupported.content[0].text)).toMatchObject({ status: 'unavailable' })
    expect(dirname(service.status(owner, a1.id).resultPath!)).toContain(a1.id)
  })

  it('blocks unsupported CLIs in isolated projects for both discovery and spawn', async () => {
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
    const checkCliAllowed = (_projectPath: string, cli: string) =>
      cli === 'blocked-cli'
        ? { allowed: false as const, reason: 'Blocked CLI does not support isolation.' }
        : { allowed: true as const }

    const service = new SubagentService(() => runRoot, start, vi.fn(), checkCliAllowed)

    // Direct SubagentService.spawn rejects before starting any process
    expect(() =>
      service.spawn(owner, { cli: 'blocked-cli', task: 'inspect repo', timeoutMs: 5000 })
    ).toThrow('Blocked CLI does not support isolation.')
    expect(start).not.toHaveBeenCalled()

    // MCP subagent_spawn discovery omits blocked CLIs and launch reports the isolation reason
    const tools = buildSubagentTools(() => ({
      service,
      liveTab: () => true,
      installedClis: async () => [
        { id: 'codex', name: 'Codex', supportsMessage: false, supportsResume: true },
        { id: 'blocked-cli', name: 'Blocked CLI', supportsMessage: false, supportsResume: false }
      ],
      enabledClis: () => ['codex', 'blocked-cli'],
      checkCliAllowed
    }))
    const spawnTool = tools.find((t) => t.name === 'subagent_spawn')!
    const ctx = { projectPath: owner.projectPath, connectionId: 'c1', tabId: owner.tabId, clientInfo: null, signal: new AbortController().signal, onEventHandedOut: () => {} }

    const discovery = await spawnTool.handler({}, ctx)
    expect(JSON.parse(discovery.text)).toEqual({
      clis: [{ id: 'codex', name: 'Codex', supportsMessage: false, supportsResume: true }]
    })

    await expect(
      spawnTool.handler({ cli: 'blocked-cli', task: 'inspect' }, ctx)
    ).rejects.toThrow('Blocked CLI does not support isolation.')
    expect(start).not.toHaveBeenCalled()
  })

  it('exposes restricted and shared models inline in subagent_spawn discovery and references models_list in description (REQ-6 & REQ-8)', async () => {
    const start = vi.fn(() => pending().run)
    const service = new SubagentService(() => runRoot, start, vi.fn())
    const { call, listTools } = mcpHarness(service, {
      enabledClis: () => ['open-code', 'codex'],
      installedClis: async () => [
        { id: 'open-code', name: 'OpenCode 2', supportsMessage: false, supportsResume: true },
        { id: 'codex', name: 'Codex', supportsMessage: false, supportsResume: true },
        { id: 'devin', name: 'Devin', supportsMessage: false, supportsResume: false }
      ],
      cliModels: (cliId) =>
        cliId === 'open-code'
          ? {
              restricted: true,
              models: [{ id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' }]
            }
          : { restricted: false, models: [] }
    })

    const spawnTool = (await listTools()).find((t) => t.name === 'subagent_spawn')!
    expect(spawnTool.description).toContain('models_list')
    expect(spawnTool.description).toContain('shell')

    const discovery = await call('subagent_spawn', {})
    expect(discovery.isError).toBeUndefined()
    expect(JSON.parse(discovery.content[0].text)).toEqual({
      clis: [
        {
          id: 'open-code',
          name: 'OpenCode 2',
          supportsMessage: false,
          supportsResume: true,
          restricted: true,
          models: [{ id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' }]
        },
        {
          id: 'codex',
          name: 'Codex',
          supportsMessage: false,
          supportsResume: true,
          restricted: false,
          models: []
        }
      ]
    })
    expect(start).not.toHaveBeenCalled()
  })

  it('enforces model allowlists in subagent_spawn, SubagentService.spawn, and SubagentService.resume (REQ-6)', async () => {
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>(() => ({
      result: Promise.resolve(success),
      cancel: async () => {}
    }))

    const configs: Record<string, { restrictModels: boolean; allowedModels: string[]; autoCheckModels: boolean }> = {
      'open-code': {
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free'],
        autoCheckModels: false
      },
      codex: {
        restrictModels: false,
        allowedModels: [],
        autoCheckModels: false
      },
      'default-only': {
        restrictModels: true,
        allowedModels: [],
        autoCheckModels: false
      }
    }
    const modelChecker = (cli: string, model: string | undefined) =>
      checkModelAllowed(cli, model, configs[cli])

    const service = new SubagentService(() => runRoot, start, vi.fn(), undefined, modelChecker)
    const { call } = mcpHarness(service, {
      enabledClis: () => ['open-code', 'codex', 'default-only'],
      checkModelAllowed: modelChecker
    })

    // Disallowed model rejected in MCP handler before reaching service.spawn.
    const rejected = await call('subagent_spawn', {
      cli: 'open-code',
      task: 'Inspect tests',
      model: 'anthropic/claude-opus-5-5'
    })
    expect(rejected.isError).toBe(true)
    expect(rejected.content[0].text).toContain('anthropic/claude-opus-5-5')
    expect(rejected.content[0].text).toContain('opencode/hy4-flash-free')
    expect(rejected.content[0].text).toContain('Omit "model"')
    expect(start).not.toHaveBeenCalled()

    // OpenCode #variant matches base model in allowedModels.
    const variantOk = await call('subagent_spawn', {
      cli: 'open-code',
      task: 'Inspect with variant',
      model: 'opencode/hy4-flash-free#high'
    })
    expect(variantOk.isError).toBeUndefined()
    const variantAgent = JSON.parse(variantOk.content[0].text) as { id: string }
    await call('subagent_wait', { ids: [variantAgent.id] })

    // Default-only restricted CLI allows omitted and empty/whitespace model, rejects explicit models.
    const defaultOnlyRejected = await call('subagent_spawn', {
      cli: 'default-only',
      task: 'Run check',
      model: 'some-model'
    })
    expect(defaultOnlyRejected.isError).toBe(true)
    expect(defaultOnlyRejected.content[0].text).toContain('default model only')

    const defaultOnlyOmitted = await call('subagent_spawn', {
      cli: 'default-only',
      task: 'Run check'
    })
    expect(defaultOnlyOmitted.isError).toBeUndefined()

    const defaultOnlyEmpty = await call('subagent_spawn', {
      cli: 'default-only',
      task: 'Run check',
      model: '   '
    })
    expect(defaultOnlyEmpty.isError).toBeUndefined()
    expect(start).toHaveBeenLastCalledWith('default-only', expect.objectContaining({ model: undefined }))

    // Unrestricted CLI allows any model.
    const unrestricted = await call('subagent_spawn', {
      cli: 'codex',
      task: 'Review',
      model: 'any-model-id'
    })
    expect(unrestricted.isError).toBeUndefined()

    // Direct SubagentService.spawn rejects disallowed model.
    expect(() =>
      service.spawn(owner, {
        cli: 'open-code',
        task: 'Direct spawn',
        model: 'opencode/not-allowed',
        timeoutMs: 5000
      })
    ).toThrow('not allowed for CLI "open-code"')

    // SubagentService.resume re-checks the allowlist (rejects if user removed the model after initial spawn).
    configs['open-code'].allowedModels = []
    expect(() => service.resume(owner, variantAgent.id, 'Follow-up after allowlist tightened')).toThrow(
      'default model only'
    )
    const resumeBlocked = await call('subagent_resume', { id: variantAgent.id, task: 'Follow-up' })
    expect(resumeBlocked.isError).toBe(true)
    expect(resumeBlocked.content[0].text).toContain('default model only')
  })

  it('normalizes whitespace on options.model in direct SubagentService.spawn before validation and runner invocation', async () => {
    const first = pending()
    const followup = pending()
    const whitespaceRun = pending()
    const start = vi.fn<ConstructorParameters<typeof SubagentService>[1]>()
      .mockReturnValueOnce(first.run)
      .mockReturnValueOnce(followup.run)
      .mockReturnValueOnce(whitespaceRun.run)

    const checkedCalls: Array<{ cli: string; model: string | undefined }> = []
    const configs: Record<string, { restrictModels: boolean; allowedModels: string[]; autoCheckModels: boolean }> = {
      'open-code': {
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free'],
        autoCheckModels: false
      },
      'default-only': {
        restrictModels: true,
        allowedModels: [],
        autoCheckModels: false
      }
    }
    const modelChecker = vi.fn((cli: string, model: string | undefined) => {
      checkedCalls.push({ cli, model })
      return checkModelAllowed(cli, model, configs[cli])
    })

    const service = new SubagentService(() => runRoot, start, vi.fn(), undefined, modelChecker)

    // Padded valid model is trimmed before checkModelAllowed, runner invocation, snapshot, and resume.
    const trimmed = service.spawn(owner, {
      cli: 'open-code',
      task: 'Inspect with padded model',
      model: '  opencode/hy4-flash-free  ',
      timeoutMs: 5000
    })
    expect(trimmed.model).toBe('opencode/hy4-flash-free')
    expect(checkedCalls[0]).toEqual({ cli: 'open-code', model: 'opencode/hy4-flash-free' })
    expect(start).toHaveBeenNthCalledWith(1, 'open-code', expect.objectContaining({
      model: 'opencode/hy4-flash-free'
    }))

    first.finish(success)
    await service.wait(owner, [trimmed.id], 1000)
    service.resume(owner, trimmed.id, 'Continue')
    expect(checkedCalls[1]).toEqual({ cli: 'open-code', model: 'opencode/hy4-flash-free' })
    expect(start).toHaveBeenNthCalledWith(2, 'open-code', expect.objectContaining({
      model: 'opencode/hy4-flash-free',
      resumeSessionId: 'session-1'
    }))

    // Whitespace-only model normalizes to undefined before checkModelAllowed and runner invocation.
    const blank = service.spawn(owner, {
      cli: 'default-only',
      task: 'Inspect with blank model',
      model: '   \t  ',
      timeoutMs: 5000
    })
    expect(blank.model).toBeUndefined()
    expect(checkedCalls[2]).toEqual({ cli: 'default-only', model: undefined })
    expect(start).toHaveBeenNthCalledWith(3, 'default-only', expect.objectContaining({
      model: undefined
    }))

    // Padded disallowed model is trimmed before validation and rejected without starting a runner.
    expect(() =>
      service.spawn(owner, {
        cli: 'open-code',
        task: 'Blocked',
        model: '  opencode/blocked-model  ',
        timeoutMs: 5000
      })
    ).toThrow('Model "opencode/blocked-model" is not allowed for CLI "open-code"')
    expect(checkedCalls[3]).toEqual({ cli: 'open-code', model: 'opencode/blocked-model' })
    expect(start).toHaveBeenCalledTimes(3)
  })
})
