import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'http'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { createInterface } from 'readline'
import { PipelineServer } from './pipelineServer'
import { listProjectRuntimes } from './runtimeFiles'
import { CODEX_SESSION_CONTEXT_TOOL, buildPipelineTools, filterToolsByScope } from '../mcp/tools'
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

function runFeed(cwd: string, runtimeDir: string, args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SHIM, ...args], { cwd, env: shimEnv(runtimeDir, extraEnv) })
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
    const allTools = (context: { projectPath: string }) => buildPipelineTools(() => ({
      aideVersion: '0.0.0-test',
      launcherPath: 'aide-pipeline',
      workInstruction: () => `Work instruction for ${context.projectPath}`
    }))
    await server.start({
      runtimeDir,
      serverName: 'aide',
      serverVersion: '0.0.0-test',
      instructions: 'test instructions',
      resolveTabBySession: (proj, sid) => (proj === project && sid === 'conv-agy-42' ? 'tab-agy-42' : null),
      tools: allTools,
      scopes: {
        core: {
          serverName: 'aide',
          instructions: 'core instructions',
          tools: (ctx) => filterToolsByScope(allTools(ctx), 'core')
        },
        orchestration: {
          serverName: 'aide_orchestration',
          instructions: 'orchestration instructions',
          tools: (ctx) => filterToolsByScope(allTools(ctx), 'orchestration')
        }
      }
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

  it('delivers aide_session_context and notifications over the real shim for non-Latin-1 (Cyrillic/CJK) project paths', async () => {
    const unicodeProject = join(root, 'проект-日本語')
    mkdirSync(unicodeProject, { recursive: true })
    server.registerProject(unicodeProject)
    try {
      const shim = startShim(unicodeProject, runtimeDir, ['mcp'], {
        AIDE_TAB_ID: 'tab-unicode',
        AIDE_PROJECT: unicodeProject
      })
      shims.push(shim)

      const init = await shim.request({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
      expect(init.result).toMatchObject({ serverInfo: { name: 'aide', version: '0.0.0-test' } })
      shim.notify({ method: 'notifications/initialized' })

      const res = await shim.request({ id: 2, method: 'tools/call', params: { name: CODEX_SESSION_CONTEXT_TOOL, arguments: {} } })
      expect(res.error).toBeUndefined()
      const payload = JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string }
      }
      expect(payload.hookSpecificOutput.hookEventName).toBe('SessionStart')
      expect(payload.hookSpecificOutput.additionalContext).toContain(`Work instruction for ${unicodeProject}`)
      expect(payload.hookSpecificOutput.additionalContext).toContain('mcp__aide')

      // Notification stream also connects cleanly without ERR_INVALID_CHAR on non-Latin-1 paths.
      let sent = false
      for (let i = 0; i < 40 && !sent; i++) {
        sent = server.sendMcpNotification(unicodeProject, 'tab-unicode', 'notifications/message', {
          level: 'notice',
          logger: 'aide.unicode',
          data: { ok: true }
        })
        if (!sent) await new Promise((r) => setTimeout(r, 25))
      }
      expect(sent).toBe(true)
      for (let i = 0; i < 40 && shim.notifications.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(shim.notifications[0]).toMatchObject({ method: 'notifications/message', params: { logger: 'aide.unicode' } })
    } finally {
      server.unregisterProject(unicodeProject)
    }
  })

  it('requires an exact project match when AIDE_PROJECT is set and never falls back to an open parent project', async () => {
    const child = join(project, 'nested-child-project')
    mkdirSync(child, { recursive: true })
    server.registerProject(child)
    try {
      const shim = startShim(child, runtimeDir, ['mcp'], {
        AIDE_TAB_ID: 'tab-child',
        AIDE_PROJECT: child
      })
      shims.push(shim)

      const live = await shim.request({ id: 1, method: 'tools/call', params: { name: CODEX_SESSION_CONTEXT_TOOL, arguments: {} } })
      expect(live.error).toBeUndefined()
      const livePayload = JSON.parse((live.result as { content: Array<{ text: string }> }).content[0].text) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string }
      }
      expect(livePayload.hookSpecificOutput.additionalContext).toContain(`Work instruction for ${child}`)

      // Simulate editor.ts teardown window: child project is unregistered while parent remains open.
      server.unregisterProject(child)
      const afterClose = await shim.request({ id: 2, method: 'tools/call', params: { name: CODEX_SESSION_CONTEXT_TOOL, arguments: {} } })
      expect(afterClose.result).toBeUndefined()
      expect(String((afterClose.error as { message: string }).message)).toContain('not running')

      // A fresh shim pinned to an unregistered child directory also gets no parent context.
      const unregChild = join(project, 'never-registered-child')
      mkdirSync(unregChild, { recursive: true })
      const freshShim = startShim(unregChild, runtimeDir, ['mcp'], {
        AIDE_TAB_ID: 'tab-unreg',
        AIDE_PROJECT: unregChild
      })
      shims.push(freshShim)
      const freshCall = await freshShim.request({ id: 1, method: 'tools/call', params: { name: CODEX_SESSION_CONTEXT_TOOL, arguments: {} } })
      expect(freshCall.result).toBeUndefined()
      expect(String((freshCall.error as { message: string }).message)).toContain('not running')
    } finally {
      server.unregisterProject(child)
    }
  })

  it('stays compatible with an older server for ASCII and Latin-1 paths, and omits legacy header for non-Latin-1', async () => {
    const legacyRoot = mkdtempSync(join(tmpdir(), 'aide-legacy-compat-'))
    const legacyRuntime = join(legacyRoot, 'runtime')
    mkdirSync(join(legacyRuntime, 'projects'), { recursive: true })

    // Explicitly controlled absolute path identifiers independent of tmpdir() / user profile name.
    const asciiProj = process.platform === 'win32' ? 'C:\\aide-compat\\ascii-project' : '/aide-compat/ascii-project'
    const latin1Proj = process.platform === 'win32' ? 'C:\\aide-compat\\Café' : '/aide-compat/Café'
    const unicodeProj = process.platform === 'win32' ? 'C:\\aide-compat\\проект-日本語' : '/aide-compat/проект-日本語'
    const legacyAllowed = new Set([asciiProj, latin1Proj])

    const seenByProject = new Map<string, Array<http.IncomingHttpHeaders>>()
    const legacyToken = 'legacy-secret-token'
    // Old-style server for ASCII + Latin-1 (authorizes via legacy x-aide-project only);
    // for non-Latin-1 verifies only x-aide-project-b64 is sent (no raw header).
    const legacyServer = http.createServer((req, res) => {
      const b64 = typeof req.headers['x-aide-project-b64'] === 'string'
        ? Buffer.from(req.headers['x-aide-project-b64'], 'base64').toString('utf8')
        : ''
      const list = seenByProject.get(b64) ?? []
      list.push(req.headers)
      seenByProject.set(b64, list)

      if (req.headers['x-aide-token'] !== legacyToken) {
        res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
        return
      }
      const rawProject = typeof req.headers['x-aide-project'] === 'string' ? req.headers['x-aide-project'] : ''
      const okLegacy = legacyAllowed.has(rawProject)
      const okUnicode = b64 === unicodeProj && req.headers['x-aide-project'] === undefined
      if (!okLegacy && !okUnicode) {
        res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
        return
      }
      if (req.method === 'GET' && req.url === '/mcp/notifications') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' }).end('\n')
        return
      }
      if (req.method === 'GET' && req.url?.startsWith('/wait')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'timeout', since: 0 }) + '\n')
        return
      }
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: unknown }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id ?? null,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'aide', version: 'legacy' } }
        }))
      })
    })
    await new Promise<void>((resolveListen) => legacyServer.listen(0, '127.0.0.1', () => resolveListen()))
    const legacyPort = (legacyServer.address() as { port: number }).port
    for (const [stem, projectPath] of [['ascii', asciiProj], ['latin1', latin1Proj], ['unicode', unicodeProj]] as const) {
      writeFileSync(
        join(legacyRuntime, 'projects', `${stem}.json`),
        JSON.stringify({ projectPath, port: legacyPort, token: legacyToken, pid: process.pid }),
        'utf8'
      )
    }

    const spawned: Shim[] = []
    try {
      for (const proj of [asciiProj, latin1Proj]) {
        const shim = startShim(legacyRoot, legacyRuntime, ['mcp'], { AIDE_TAB_ID: 'tab-legacy', AIDE_PROJECT: proj })
        spawned.push(shim)
        const init = await shim.request({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
        expect(init.error).toBeUndefined()
        expect(init.result).toMatchObject({ serverInfo: { name: 'aide', version: 'legacy' } })

        const feed = await runFeed(legacyRoot, legacyRuntime, ['wait', '--run', 'run-legacy', '--since', '0'], { AIDE_PROJECT: proj })
        expect(feed.code).toBe(0)
        expect(JSON.parse(feed.stdout)).toMatchObject({ type: 'timeout', since: 0 })

        const headers = seenByProject.get(proj) ?? []
        expect(headers.length).toBeGreaterThanOrEqual(2)
        for (const h of headers) {
          expect(h['x-aide-project']).toBe(proj)
          expect(h['x-aide-project-b64']).toBe(Buffer.from(proj, 'utf8').toString('base64'))
        }
      }

      // Non-Latin-1 path: omits legacy x-aide-project (would throw ERR_INVALID_CHAR) and sends x-aide-project-b64.
      const unicodeShim = startShim(legacyRoot, legacyRuntime, ['mcp'], { AIDE_TAB_ID: 'tab-unicode', AIDE_PROJECT: unicodeProj })
      spawned.push(unicodeShim)
      const unicodeInit = await unicodeShim.request({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
      expect(unicodeInit.error).toBeUndefined()
      const unicodeHeaders = seenByProject.get(unicodeProj) ?? []
      expect(unicodeHeaders.length).toBeGreaterThanOrEqual(1)
      for (const h of unicodeHeaders) {
        expect(h['x-aide-project']).toBeUndefined()
        expect(h['x-aide-project-b64']).toBe(Buffer.from(unicodeProj, 'utf8').toString('base64'))
      }
    } finally {
      await Promise.all(spawned.map((shim) => new Promise<void>((resolveExit) => {
        if (shim.child.exitCode !== null || shim.child.signalCode !== null) { resolveExit(); return }
        shim.child.once('exit', () => resolveExit())
        shim.child.kill()
      })))
      legacyServer.closeAllConnections?.()
      await new Promise<void>((resolveClose) => legacyServer.close(() => resolveClose()))
      rmSync(legacyRoot, { recursive: true, force: true })
    }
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

    it('housekeeping MCP messages and aide_session_context do not mark the tab busy, only agent tools/call does', async () => {
      const tabHeaders = { ...headers, 'x-aide-tab': 'tab-cancel' }
      tabActivity.markIdle('tab-cancel')
      await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } }) })
      expect(tabActivity.isIdle('tab-cancel')).toBe(true)
      const listRes = await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
      const listJson = await listRes.json() as { result: { tools: Array<{ name: string }> } }
      expect(listJson.result.tools.map((t) => t.name)).not.toContain(CODEX_SESSION_CONTEXT_TOOL)
      expect(tabActivity.isIdle('tab-cancel')).toBe(true)
      await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) })
      expect(tabActivity.isIdle('tab-cancel')).toBe(true)
      const ctxRes = await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: CODEX_SESSION_CONTEXT_TOOL, arguments: {} } }) })
      const ctxJson = await ctxRes.json() as { result: { content: Array<{ text: string }> } }
      const parsedCtx = JSON.parse(ctxJson.result.content[0].text) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
      expect(parsedCtx.hookSpecificOutput.hookEventName).toBe('SessionStart')
      expect(parsedCtx.hookSpecificOutput.additionalContext).toContain('mcp__aide')
      expect(tabActivity.isIdle('tab-cancel')).toBe(true)
      await fetch(`${base}/mcp`, { method: 'POST', headers: tabHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'pipeline_hello', arguments: {} } }) })
      expect(tabActivity.isIdle('tab-cancel')).toBe(false)
      tabActivity.forget('tab-cancel')
    })
  })

  describe('direct Streamable HTTP MCP', () => {
    it('supports Mcp-Session-Id handshake, GET /mcp SSE notifications, and DELETE /mcp cleanup', async () => {
      const endpoint = server.mcpEndpoint(project, 'tab-http-1')!
      expect(endpoint).not.toBeNull()
      expect(endpoint.url).toBe(`http://127.0.0.1:${server.getPort()}/mcp`)
      const baseHeaders = { ...endpoint.headers, ...endpoint.tabHeaders, 'content-type': 'application/json' }

      // Unknown method probe (e.g. server/discover before initialize) gets -32601.
      const discover = await fetch(endpoint.url, {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'server/discover', params: {} })
      })
      expect(discover.status).toBe(200)
      expect(await discover.json()).toMatchObject({ error: { code: -32601 } })

      // initialize issues an Mcp-Session-Id header and records clientInfo for the session.
      const initRes = await fetch(endpoint.url, {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'http-client', version: '2.0.0' } }
        })
      })
      expect(initRes.status).toBe(200)
      const sessionId = initRes.headers.get('mcp-session-id')
      expect(sessionId).toBeTruthy()
      const sessionHeaders = { ...baseHeaders, 'mcp-session-id': sessionId! }

      // notifications/initialized returns 202.
      const initNotif = await fetch(endpoint.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
      })
      expect(initNotif.status).toBe(202)

      // Open GET /mcp SSE stream and verify notifications/message arrives exactly once.
      const sseController = new AbortController()
      const sseRes = await fetch(endpoint.url, {
        method: 'GET',
        headers: { ...endpoint.headers, ...endpoint.tabHeaders, 'mcp-session-id': sessionId!, accept: 'text/event-stream' },
        signal: sseController.signal
      })
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseBuf = ''
      const readUntil = async (needle: string): Promise<string> => {
        while (!sseBuf.includes(needle)) {
          const { value, done } = await reader.read()
          if (done) break
          sseBuf += decoder.decode(value, { stream: true })
        }
        return sseBuf
      }
      await readUntil(': connected')

      // tools/call carries clientInfo from initialize via Mcp-Session-Id.
      const connected = new Promise<unknown>((resolveConnected) => orchestrators.once('connected', resolveConnected))
      const callRes = await fetch(endpoint.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pipeline_hello', arguments: {} } })
      })
      expect(callRes.status).toBe(200)
      expect(await connected).toMatchObject({ projectPath: project, tabId: 'tab-http-1', client: { name: 'http-client', version: '2.0.0' } })

      // Server-initiated notification arrives as one SSE frame.
      expect(server.sendMcpNotification(project, 'tab-http-1', 'notifications/message', {
        level: 'notice',
        logger: 'aide.subagents',
        data: { id: 'sub-http' }
      })).toBe(true)
      const received = await readUntil('sub-http')
      const frames = received.split('event: message\n').slice(1)
      expect(frames).toHaveLength(1)
      expect(frames[0]).toContain('"method":"notifications/message"')

      // DELETE /mcp terminates the session and closes the SSE stream.
      const delRes = await fetch(endpoint.url, { method: 'DELETE', headers: sessionHeaders })
      expect(delRes.status).toBe(200)
      const endChunk = await reader.read()
      expect(endChunk.done).toBe(true)
      sseController.abort()
      tabActivity.forget('tab-http-1')
    })

    it('resolves tabId from _meta conversation_id when x-aide-tab is absent (Antigravity shared config) and routes SSE notifications to it', async () => {
      const endpoint = server.mcpEndpoint(project)!
      const sharedHeaders = { ...endpoint.headers, 'x-aide-tab': '${AIDE_TAB_ID}', 'content-type': 'application/json' }

      const initRes = await fetch(endpoint.url, {
        method: 'POST',
        headers: sharedHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity-client', version: '1.0.0' } }
        })
      })
      const sessionId = initRes.headers.get('mcp-session-id')!
      expect(sessionId).toBeTruthy()

      const sseRes = await fetch(endpoint.url, {
        method: 'GET',
        headers: { ...endpoint.headers, 'mcp-session-id': sessionId, accept: 'text/event-stream' }
      })
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseBuf = ''
      const readUntil = async (needle: string): Promise<string> => {
        while (!sseBuf.includes(needle)) {
          const { value, done } = await reader.read()
          if (done) break
          sseBuf += decoder.decode(value, { stream: true })
        }
        return sseBuf
      }
      await readUntil(': connected')

      tabActivity.markIdle('tab-agy-42')
      const connected = new Promise<unknown>((resolveConnected) => orchestrators.once('connected', resolveConnected))
      const callRes = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...sharedHeaders, 'mcp-session-id': sessionId },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'pipeline_hello',
            arguments: {},
            _meta: { 'antigravity.google/conversation_id': 'conv-agy-42' }
          }
        })
      })
      expect(callRes.status).toBe(200)
      expect(await connected).toMatchObject({ projectPath: project, tabId: 'tab-agy-42', client: { name: 'antigravity-client', version: '1.0.0' } })
      expect(tabActivity.isIdle('tab-agy-42')).toBe(false)

      // Session is now bound to tab-agy-42, so SSE notifications reach it.
      expect(server.sendMcpNotification(project, 'tab-agy-42', 'notifications/message', {
        level: 'notice',
        logger: 'aide.subagents',
        data: { id: 'sub-agy' }
      })).toBe(true)
      const received = await readUntil('sub-agy')
      expect(received).toContain('"id":"sub-agy"')

      await fetch(endpoint.url, { method: 'DELETE', headers: { ...endpoint.headers, 'mcp-session-id': sessionId } })
      await reader.read()
      tabActivity.forget('tab-agy-42')
    })

    it('serves disjoint tool sets on /mcp/core and /mcp/orchestration and routes SSE notifications only to core', async () => {
      const coreEp = server.mcpEndpoint(project, 'tab-split-1', 'core')!
      const orchEp = server.mcpEndpoint(project, 'tab-split-1', 'orchestration')!
      expect(coreEp.url).toBe(`http://127.0.0.1:${server.getPort()}/mcp/core`)
      expect(orchEp.url).toBe(`http://127.0.0.1:${server.getPort()}/mcp/orchestration`)

      const coreHeaders = { ...coreEp.headers, ...coreEp.tabHeaders, 'content-type': 'application/json' }
      const orchHeaders = { ...orchEp.headers, ...orchEp.tabHeaders, 'content-type': 'application/json' }

      const coreInit = await fetch(coreEp.url, {
        method: 'POST',
        headers: coreHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
      })
      const coreSid = coreInit.headers.get('mcp-session-id')!
      expect(await coreInit.json()).toMatchObject({ result: { serverInfo: { name: 'aide' }, instructions: 'core instructions' } })

      const orchInit = await fetch(orchEp.url, {
        method: 'POST',
        headers: orchHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
      })
      const orchSid = orchInit.headers.get('mcp-session-id')!
      expect(await orchInit.json()).toMatchObject({ result: { serverInfo: { name: 'aide_orchestration' }, instructions: 'orchestration instructions' } })

      const coreList = await (await fetch(coreEp.url, {
        method: 'POST',
        headers: { ...coreHeaders, 'mcp-session-id': coreSid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      })).json() as { result: { tools: Array<{ name: string }> } }
      const orchList = await (await fetch(orchEp.url, {
        method: 'POST',
        headers: { ...orchHeaders, 'mcp-session-id': orchSid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      })).json() as { result: { tools: Array<{ name: string }> } }

      const coreToolNames = coreList.result.tools.map((t) => t.name)
      const orchToolNames = orchList.result.tools.map((t) => t.name)
      expect(coreToolNames).toContain('view_show')
      expect(coreToolNames).not.toContain('pipeline_hello')
      expect(orchToolNames).toContain('pipeline_hello')
      expect(orchToolNames).not.toContain('view_show')

      // Open SSE streams on both endpoints; notification must arrive on core only (no duplicate on orchestration).
      const coreSse = await fetch(coreEp.url, {
        method: 'GET',
        headers: { ...coreEp.headers, ...coreEp.tabHeaders, 'mcp-session-id': coreSid, accept: 'text/event-stream' }
      })
      const orchSse = await fetch(orchEp.url, {
        method: 'GET',
        headers: { ...orchEp.headers, ...orchEp.tabHeaders, 'mcp-session-id': orchSid, accept: 'text/event-stream' }
      })
      const coreReader = coreSse.body!.getReader()
      const orchReader = orchSse.body!.getReader()
      const dec = new TextDecoder()
      let coreBuf = ''
      let orchBuf = ''
      while (!coreBuf.includes(': connected')) coreBuf += dec.decode((await coreReader.read()).value, { stream: true })
      while (!orchBuf.includes(': connected')) orchBuf += dec.decode((await orchReader.read()).value, { stream: true })

      expect(server.sendMcpNotification(project, 'tab-split-1', 'notifications/message', { data: { id: 'sub-once' } })).toBe(true)
      while (!coreBuf.includes('sub-once')) coreBuf += dec.decode((await coreReader.read()).value, { stream: true })

      await fetch(coreEp.url, { method: 'DELETE', headers: { ...coreHeaders, 'mcp-session-id': coreSid } })
      await fetch(orchEp.url, { method: 'DELETE', headers: { ...orchHeaders, 'mcp-session-id': orchSid } })
      // Drain orchestration SSE to EOF and verify the notification never went there.
      for (;;) {
        const chunk = await orchReader.read()
        if (chunk.done) break
        orchBuf += dec.decode(chunk.value, { stream: true })
      }
      expect(orchBuf).not.toContain('sub-once')
      tabActivity.forget('tab-split-1')
    })

    it('excludes isolated projects from global runtime/projects/ discovery while keeping intra-project HTTP MCP working', async () => {
      const isolatedProject = join(root, 'isolated-project')
      mkdirSync(isolatedProject, { recursive: true })
      server.registerProject(isolatedProject, { isolated: true })

      // Standard project has a discovery file, isolated project does NOT.
      const runtimes = listProjectRuntimes(runtimeDir, () => true)
      expect(runtimes.some((r) => r.projectPath === project)).toBe(true)
      expect(runtimes.some((r) => r.projectPath === isolatedProject)).toBe(false)

      // Intra-project Streamable HTTP MCP still works for the isolated project's own tabs.
      const ep = server.mcpEndpoint(isolatedProject, 'tab-iso-1', 'core')!
      expect(ep).not.toBeNull()
      const initRes = await fetch(ep.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...ep.headers, ...ep.tabHeaders },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
      })
      expect(initRes.status).toBe(200)
      const initBody = await initRes.json() as { result?: { serverInfo?: { name?: string } } }
      expect(initBody.result?.serverInfo?.name).toBe('aide')

      server.unregisterProject(isolatedProject)
      tabActivity.forget('tab-iso-1')
    })
  })
})
