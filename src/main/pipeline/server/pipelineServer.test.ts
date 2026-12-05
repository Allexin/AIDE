import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { createInterface } from 'readline'
import { PipelineServer } from './pipelineServer'
import { buildPipelineTools } from '../mcp/tools'
import { orchestrators } from '../orchestrators'
import { pipelineEvents } from '../events'
import { tabActivity } from '../../pty/tabActivity'

const SHIM = resolve(__dirname, '../../../../resources/mcp/aide-mcp.cjs')

interface Shim {
  child: ChildProcessWithoutNullStreams
  request(message: Record<string, unknown>): Promise<Record<string, unknown>>
  notify(message: Record<string, unknown>): void
  notifications: Record<string, unknown>[]
}

function shimEnv(runtimeDir: string, extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.AIDE_PROJECT
  delete env.AIDE_TAB_ID
  return { ...env, AIDE_RUNTIME_DIR: runtimeDir, ...extraEnv }
}

function startShim(cwd: string, runtimeDir: string, args: string[] = ['mcp'], extraEnv: Record<string, string> = {}): Shim {
  const child = spawn(process.execPath, [SHIM, ...args], { cwd, env: shimEnv(runtimeDir, extraEnv) })
  const waiting = new Map<unknown, (value: Record<string, unknown>) => void>()
  const notifications: Record<string, unknown>[] = []
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as Record<string, unknown>
    if (message.id === undefined) {
      notifications.push(message)
      return
    }
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  })
  return {
    child,
    notifications,
    request: (message) => new Promise((resolveResponse) => {
      waiting.set(message.id, resolveResponse)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
    }),
    notify: (message) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n') }
  }
}

function runFeed(cwd: string, runtimeDir: string, args: string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SHIM, ...args], { cwd, env: shimEnv(runtimeDir) })
    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.on('close', (code) => resolveRun({ code, stdout }))
  })
}

describe('pipeline server + stdio shim', () => {
  const root = mkdtempSync(join(tmpdir(), 'aide-pipeline-server-'))
  const runtimeDir = join(root, 'runtime')
  const project = join(root, 'project')
  const nested = join(project, 'src', 'deep')
  const server = new PipelineServer()
  const shims: Shim[] = []

  beforeAll(async () => {
    mkdirSync(nested, { recursive: true })
    server.registerProject(project)
    await server.start({
      runtimeDir,
      serverName: 'aide',
      serverVersion: '0.0.0-test',
      instructions: 'test instructions',
      tools: () => buildPipelineTools(() => ({ aideVersion: '0.0.0-test', launcherPath: 'aide-pipeline' }))
    })
  })

  afterAll(async () => {
    // Wait for the shims to exit: Windows refuses to delete a live process's cwd.
    await Promise.all(shims.map((shim) => new Promise<void>((resolveExit) => {
      if (shim.child.exitCode !== null || shim.child.signalCode !== null) { resolveExit(); return }
      shim.child.once('exit', () => resolveExit())
      shim.child.kill()
    })))
    await server.stop()
    rmSync(root, { recursive: true, force: true })
  })

  it('writes a discovery file for the registered project', () => {
    expect(readdirSync(join(runtimeDir, 'projects'))).toHaveLength(1)
  })

  it('completes the MCP handshake through the shim from a nested directory', async () => {
    const shim = startShim(nested, runtimeDir, ['mcp'], { AIDE_TAB_ID: 'tab-7' })
    shims.push(shim)
    const init = await shim.request({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1.2.3' } } })
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'aide' }, instructions: 'test instructions' })
    shim.notify({ method: 'notifications/initialized' })

    const list = await shim.request({ id: 2, method: 'tools/list' })
    expect((list.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toContain('pipeline_hello')

    const connected = new Promise<unknown>((resolveConnected) => orchestrators.once('connected', resolveConnected))
    const hello = await shim.request({ id: 3, method: 'tools/call', params: { name: 'pipeline_hello', arguments: {} } })
    const result = hello.result as { content: Array<{ text: string }>; structuredContent?: unknown }
    expect(result.content[0].text).toContain('Strategist')
    // Results are text only — nothing is duplicated into the agent's context.
    expect(result.structuredContent).toBeUndefined()
    expect(await connected).toMatchObject({ projectPath: project, tabId: 'tab-7', client: { name: 'test-client', version: '1.2.3' } })

    // Server-initiated MCP notification reaches the shim's stdout for this tab.
    let sent = false
    for (let i = 0; i < 40 && !sent; i++) {
      sent = server.sendMcpNotification(project, 'tab-7', 'notifications/message', {
        level: 'notice',
        logger: 'aide.subagents',
        data: { event: 'subagent_finished', id: 'sub-1' }
      })
      if (!sent) await new Promise((r) => setTimeout(r, 25))
    }
    expect(sent).toBe(true)
    for (let i = 0; i < 40 && shim.notifications.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(shim.notifications[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { logger: 'aide.subagents', data: { event: 'subagent_finished', id: 'sub-1' } }
    })
  })

  it('reports unknown tools and methods as JSON-RPC errors', async () => {
    const shim = startShim(project, runtimeDir)
    shims.push(shim)
    const unknownTool = await shim.request({ id: 1, method: 'tools/call', params: { name: 'nope' } })
    expect(unknownTool.error).toMatchObject({ code: -32602 })
    const unknownMethod = await shim.request({ id: 2, method: 'resources/list' })
    expect(unknownMethod.error).toMatchObject({ code: -32601 })
  })

  it('answers locally when no AIDE serves the directory', async () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const shim = startShim(outside, runtimeDir)
    shims.push(shim)
    const init = await shim.request({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    expect(init.result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { version: 'offline' } })
    const call = await shim.request({ id: 2, method: 'tools/call', params: { name: 'pipeline_hello' } })
    expect(String((call.error as { message: string }).message)).toContain('not running')
  })

  it('wait returns a significant event already in the log', async () => {
    pipelineEvents.emit(project, 'run-1', 'node_started', { node: 'implement' })
    const finished = pipelineEvents.emit(project, 'run-1', 'run_finished', { result: 'success' })
    const { code, stdout } = await runFeed(project, runtimeDir, ['wait', '--run', 'run-1', '--since', '0'])
    expect(code).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ id: finished.id, type: 'run_finished' })
  })

  it('wait blocks until the next significant event', async () => {
    const pending = runFeed(project, runtimeDir, ['wait', '--run', 'run-2', '--since', '0'])
    setTimeout(() => {
      pipelineEvents.emit(project, 'run-2', 'node_started', {})
      pipelineEvents.emit(project, 'run-2', 'escalation', { question: 'proceed?' })
    }, 500)
    const { stdout } = await pending
    expect(JSON.parse(stdout)).toMatchObject({ runId: 'run-2', type: 'escalation' })
  })

  async function streamLines(args: string[], emitLive: () => void, count: number, cwd: string = project): Promise<Array<Record<string, unknown>>> {
    const child = spawn(process.execPath, [SHIM, 'events', ...args], { cwd, env: shimEnv(runtimeDir) })
    const lines: Array<Record<string, unknown>> = []
    await new Promise<void>((resolveLines) => {
      createInterface({ input: child.stdout }).on('line', (line) => {
        expect(line.trim()).not.toBe('') // heartbeats never reach the agent
        lines.push(JSON.parse(line) as Record<string, unknown>)
        if (lines.length === 1) setTimeout(emitLive, 100)
        if (lines.length === count) resolveLines()
      })
    })
    child.kill()
    return lines
  }

  it('events streams only the events that need the orchestrator, backlog and live', async () => {
    pipelineEvents.emit(project, 'run-3', 'node_started', { node: 'a' })
    pipelineEvents.emit(project, 'run-3', 'escalation', { node: 'a' })
    const lines = await streamLines(['--run', 'run-3'], () => {
      pipelineEvents.emit(project, 'run-3', 'node_finished', { node: 'a' })
      pipelineEvents.emit(project, 'run-3', 'run_finished', { result: 'success' })
    }, 2)
    expect(lines.map((l) => l.type)).toEqual(['escalation', 'run_finished'])
  })

  it('events --all streams every event', async () => {
    pipelineEvents.emit(project, 'run-4', 'node_started', { node: 'a' })
    const lines = await streamLines(['--run', 'run-4', '--all'], () => pipelineEvents.emit(project, 'run-4', 'node_finished', { node: 'a' }), 2)
    expect(lines.map((l) => l.type)).toEqual(['node_started', 'node_finished'])
  })

  it('rejects requests without the token', async () => {
    const res = await fetch(`http://127.0.0.1:${server.getPort()}/mcp`, { method: 'POST', body: '{}', headers: { 'x-aide-project': project } })
    expect(res.status).toBe(403)
  })

  it('takes a step answer through its result channel, checked against the schema', async () => {
    const schema = { type: 'object', additionalProperties: false, required: ['verdict'], properties: { verdict: { type: 'string', enum: ['accept', 'reject'] } } }
    const channel = server.openResultChannel(project, schema)!
    expect(server.openResultChannel(join(root, 'elsewhere'), schema)).toBeNull()
    expect(server.openResultChannel(project, { type: 'array' })).toBeNull()
    const rpc = async (body: Record<string, unknown>): Promise<{ status: number; json?: Record<string, unknown> }> => {
      const res = await fetch(channel.url, { method: 'POST', headers: { ...channel.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }) })
      return { status: res.status, json: res.status === 200 ? await res.json() as Record<string, unknown> : undefined }
    }
    const listed = await rpc({ method: 'tools/list' })
    expect(listed.json).toMatchObject({ result: { tools: [{ name: 'submit_result', inputSchema: schema }] } })

    const wrong = await rpc({ method: 'tools/call', params: { name: 'submit_result', arguments: { verdict: 'maybe' } } })
    expect(wrong.json).toMatchObject({ result: { isError: true } })
    expect(JSON.stringify(wrong.json)).toContain('Call submit_result again')
    expect(channel.submitted()).toBeUndefined()

    const right = await rpc({ method: 'tools/call', params: { name: 'submit_result', arguments: { verdict: 'accept' } } })
    expect(JSON.stringify(right.json)).toContain('end your turn now')
    expect(channel.submitted()).toEqual({ verdict: 'accept' })

    channel.close()
    expect((await rpc({ method: 'tools/list' })).status).toBe(404)
  })

  describe('waits', () => {
    const waits = join(root, 'waits')
    let base = ''
    let headers: Record<string, string> = {}

    beforeAll(() => {
      mkdirSync(waits, { recursive: true })
      server.registerProject(waits)
      const dir = join(runtimeDir, 'projects')
      const files = readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as { projectPath: string; port: number; token: string })
      const info = files.find((file) => file.projectPath === waits)!
      base = `http://127.0.0.1:${info.port}`
      headers = { 'x-aide-token': info.token, 'x-aide-project': waits, 'x-aide-conn': 'conn-test', 'content-type': 'application/json' }
    })

    const lastId = (): number => pipelineEvents.since(waits, null, 0).at(-1)?.id ?? 0

    /** A progress event no wait covers, so every live waiter counts as "other". */
    const liveWaiters = (): number => {
      const { delivery } = pipelineEvents.publish(waits, 'probe', 'node_started', {})
      return delivery.covering + delivery.other
    }

    async function until(condition: () => boolean): Promise<void> {
      const deadline = Date.now() + 5000
      while (!condition()) {
        if (Date.now() > deadline) throw new Error('condition not met in time')
        await new Promise((resolveTick) => setTimeout(resolveTick, 20))
      }
    }

    const postWait = (id: number, signal?: AbortSignal): Promise<Response> => fetch(`${base}/mcp`, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'pipeline_wait', arguments: { timeoutSec: 30 } } })
    })

    it('aide-pipeline wait --run returns a plan_attention emitted while it waits', async () => {
      const since = lastId()
      const pending = runFeed(waits, runtimeDir, ['wait', '--run', 'run-a', '--since', String(since)])
      await until(() => liveWaiters() === 1)
      const { event } = pipelineEvents.publish(waits, 'plan:p1', 'plan_attention', { plan: 'p1', kind: 'wake' })
      const { stdout } = await pending
      expect(JSON.parse(stdout)).toMatchObject({ id: event.id, type: 'plan_attention' })
    })

    it('aide-pipeline wait --run does not return an event of another run', async () => {
      const since = lastId()
      const pending = runFeed(waits, runtimeDir, ['wait', '--run', 'run-b', '--since', String(since), '--timeout', '1'])
      await until(() => liveWaiters() === 1)
      expect(pipelineEvents.publish(waits, 'run-other', 'escalation', {}).delivery).toEqual({ covering: 0, other: 1, handedTo: 0 })
      const { stdout } = await pending
      expect(JSON.parse(stdout)).toMatchObject({ type: 'timeout' })
      pipelineEvents.resolve(waits, () => true)
    })

    it('aide-pipeline events --run streams plan_attention, not events of other runs', async () => {
      const since = lastId()
      pipelineEvents.emit(waits, 'run-c', 'escalation', { node: 'a' })
      const lines = await streamLines(['--run', 'run-c', '--since', String(since)], () => {
        pipelineEvents.emit(waits, 'run-other', 'escalation', {})
        pipelineEvents.emit(waits, 'plan:p2', 'plan_attention', { plan: 'p2' })
      }, 2, waits)
      expect(lines.map((line) => line.type)).toEqual(['escalation', 'plan_attention'])
      pipelineEvents.resolve(waits, () => true)
    })

    it('a closed connection removes the wait at once', async () => {
      const controller = new AbortController()
      const pending = postWait(11, controller.signal).catch(() => null)
      await until(() => liveWaiters() === 1)

      controller.abort()

      await pending
      await until(() => liveWaiters() === 0)
      expect(pipelineEvents.publish(waits, 'run-d', 'escalation', {}).delivery).toEqual({ covering: 0, other: 0, handedTo: 0 })
      pipelineEvents.resolve(waits, () => true)
    })

    it('notifications/cancelled removes the wait at once and the call gets no response', async () => {
      const pending = postWait(21)
      await until(() => liveWaiters() === 1)

      const cancel = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 21, reason: 'interrupted' } }) })
      expect(cancel.status).toBe(202)

      expect(liveWaiters()).toBe(0)
      const response = await pending
      expect(response.status).toBe(202)
      expect(await response.text()).toBe('')
    })

    it('closing stdin of the shim ends its calls in progress', async () => {
      const shim = startShim(waits, runtimeDir)
      shims.push(shim)
      shim.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'pipeline_wait', arguments: { timeoutSec: 30 } } }) + '\n')
      await until(() => liveWaiters() === 1)

      shim.child.stdin.end()

      await until(() => liveWaiters() === 0)
      await until(() => shim.child.exitCode !== null)
    })

    it('housekeeping MCP messages do not mark the tab busy, only tools/call does', async () => {
      const tabHeaders = { ...headers, 'x-aide-tab': 'tab-cancel' }
      tabActivity.markIdle('tab-cancel')
      await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } }) })
      expect(tabActivity.isIdle('tab-cancel')).toBe(true)
      await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
      expect(tabActivity.isIdle('tab-cancel')).toBe(true)
      await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) })
      expect(tabActivity.isIdle('tab-cancel')).toBe(true)
      await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pipeline_hello', arguments: {} } }) })
      expect(tabActivity.isIdle('tab-cancel')).toBe(false)
      tabActivity.forget('tab-cancel')
    })
  })
})
