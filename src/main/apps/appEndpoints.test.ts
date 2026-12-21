import http from 'http'
import { EventEmitter } from 'events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AppEndpointService,
  endpointsDir,
  isValidEndpointId,
  normalizeLoopbackBaseUrl,
  readLiveManifests,
  type AppActivitySource
} from './appEndpoints'
import type { AgentPtyManager } from '../agents/agentMessaging'
import type { SessionTabInfo } from '../pty/ptyManager'
import type { CliTool } from '../pty/cliTools/types'
import type { CompactionSource } from '../pty/tabActivity'
import { PipelineServer } from '../pipeline/server/pipelineServer'
import { buildPipelineTools } from '../pipeline/mcp/tools'
import { McpServer } from '../pipeline/mcp/protocol'

vi.mock('../diagnostics', () => ({ logEvent: vi.fn() }))

class FakeActivity extends EventEmitter implements AppActivitySource {
  idle = new Set<string>()
  drafts = new Set<string>()
  singleBusyKeys = new Set<string>()

  isIdle(tabId: string): boolean { return this.idle.has(tabId) }
  hasUserDraft(tabId: string): boolean { return this.drafts.has(tabId) }
  isSingleBusyKeyDraft(tabId: string): boolean { return this.singleBusyKeys.has(tabId) }

  setIdle(tabId: string): void {
    const already = this.idle.has(tabId)
    this.idle.add(tabId)
    if (this.singleBusyKeys.delete(tabId)) {
      this.drafts.delete(tabId)
      this.emit('draft-changed', tabId, false)
      this.emit('draft-cleared', tabId)
    }
    if (!already) this.emit('idle', tabId)
  }

  setBusy(tabId: string): void {
    if (this.idle.delete(tabId)) this.emit('busy', tabId)
  }

  setDraft(tabId: string, singleBusyKey = false): void {
    this.drafts.add(tabId)
    if (singleBusyKey) this.singleBusyKeys.add(tabId)
    else this.singleBusyKeys.delete(tabId)
    this.emit('draft-changed', tabId, true)
  }

  clearDraft(tabId: string): void {
    this.singleBusyKeys.delete(tabId)
    if (this.drafts.delete(tabId)) {
      this.emit('draft-changed', tabId, false)
      this.emit('draft-cleared', tabId)
    }
  }

  emitCompacted(tabId: string, source: CompactionSource): void {
    this.emit('compacted', tabId, source)
  }

  forget(tabId: string): void {
    this.idle.delete(tabId)
    this.drafts.delete(tabId)
    this.singleBusyKeys.delete(tabId)
    this.emit('forget', tabId)
  }
}

class FakePtyManager implements AgentPtyManager {
  submitted: Array<{ tabId: string; text: string }> = []
  ready = new Set<string>()
  tools = new Map<string, CliTool>()

  constructor(
    private readonly projectPath: string,
    private tabs: SessionTabInfo[]
  ) {
    for (const t of tabs) this.ready.add(t.tabId)
  }

  getProjectPath(): string { return this.projectPath }
  getTabs(): SessionTabInfo[] { return this.tabs }
  getTabTool(tabId: string): CliTool | null { return this.tools.get(tabId) ?? null }
  isTabReady(tabId: string): boolean { return this.ready.has(tabId) }

  async submitText(tabId: string, text: string): Promise<boolean> {
    if (!this.tabs.some((t) => t.tabId === tabId)) return false
    this.submitted.push({ tabId, text })
    return true
  }

  removeTab(tabId: string): void {
    this.tabs = this.tabs.filter((t) => t.tabId !== tabId)
  }
}

interface MockAppServer {
  baseUrl: string
  secret: string
  attachCalls: Array<Record<string, unknown>>
  callRequests: Array<Record<string, unknown>>
  detachCalls: Array<Record<string, unknown>>
  statusCalls: Array<Record<string, unknown>>
  eventCalls: Array<Record<string, unknown>>
  eventStatus: number
  healthOverride: Record<string, unknown>
  currentCallback: { sendUrl: string; commandUrl: string; sendToken: string; sessionId: string } | null
  close(): Promise<void>
}

async function startMockApp(secret: string): Promise<MockAppServer> {
  let server!: http.Server
  const mock: MockAppServer = {
    baseUrl: '',
    secret,
    attachCalls: [],
    callRequests: [],
    detachCalls: [],
    statusCalls: [],
    eventCalls: [],
    eventStatus: 200,
    healthOverride: {},
    currentCallback: null,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
      return
    }
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}

    if (req.method === 'GET' && req.url === '/aide/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ok: true,
        name: 'Cloud Editor Live',
        context: { file: 'article.md', sections: 4 },
        attached: mock.currentCallback
          ? { sessionId: mock.currentCallback.sessionId, aidePid: process.pid, agent: { id: 'mock', title: 'Mock' } }
          : null,
        ...mock.healthOverride
      }))
      return
    }
    if (req.method === 'POST' && req.url === '/aide/attach') {
      mock.attachCalls.push(body)
      const cb = body.callback as { sendUrl: string; commandUrl: string; sendToken: string }
      mock.currentCallback = {
        sendUrl: cb.sendUrl,
        commandUrl: cb.commandUrl,
        sendToken: cb.sendToken,
        sessionId: String(body.sessionId)
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ok: true,
        instructions: 'Use get_doc and set_section to edit the article.',
        actions: [
          { name: 'get_doc', description: 'Read article', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_section', description: 'Update section', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }
        ]
      }))
      return
    }
    if (req.method === 'POST' && req.url === '/aide/call') {
      mock.callRequests.push(body)
      if (body.action === 'fail_me') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'Section not found' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ok: true,
        result: { action: body.action, echoed: body.args }
      }))
      return
    }
    if (req.method === 'POST' && req.url === '/aide/detach') {
      mock.detachCalls.push(body)
      if (mock.currentCallback?.sessionId === body.sessionId) mock.currentCallback = null
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'POST' && req.url === '/aide/status') {
      mock.statusCalls.push(body)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'POST' && req.url === '/aide/event') {
      mock.eventCalls.push(body)
      res.writeHead(mock.eventStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: mock.eventStatus === 200 }))
      return
    }
    res.writeHead(404).end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  mock.baseUrl = `http://127.0.0.1:${port}`
  return mock
}

function postJson(urlStr: string, token: string | null, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    const headers: Record<string, string | number> = {
      'content-type': 'application/json',
      'content-length': payload.length
    }
    if (token !== null) headers.authorization = `Bearer ${token}`
    const req = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname, method: 'POST', headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

function writeManifest(runtimeDir: string, id: string, data: Record<string, unknown>): string {
  const dir = endpointsDir(runtimeDir)
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, `${id}.json`)
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
  return filePath
}

describe('External App Access Points', () => {
  let tempRoot: string
  let runtimeDir: string
  let projA: string
  let activity: FakeActivity
  let mgrA: FakePtyManager
  let pipelineSrv: PipelineServer
  let service: AppEndpointService
  let detachActivity: () => void
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'aide-apps-test-'))
    runtimeDir = join(tempRoot, 'runtime')
    projA = join(tempRoot, 'allex-habr-style')
    mkdirSync(projA, { recursive: true })

    activity = new FakeActivity()
    activity.idle.add('tab-1')
    activity.idle.add('tab-2')

    mgrA = new FakePtyManager(projA, [
      { tabId: 'tab-1', sessionId: 's1', title: 'Editor Helper', toolId: 'claude-code', toolName: 'Claude Code' },
      { tabId: 'tab-2', sessionId: 's2', title: 'Second Tab', toolId: 'codex', toolName: 'Codex' }
    ])
    mgrA.tools.set('tab-1', { id: 'claude-code', name: 'Claude Code', compactCommand: () => '/compact' } as CliTool)
    mgrA.tools.set('tab-2', { id: 'codex', name: 'Codex', compactCommand: () => '/compact' } as CliTool)

    pipelineSrv = new PipelineServer()
    service = new AppEndpointService({
      managers: () => [mgrA],
      runtimeDir: () => runtimeDir,
      localPort: () => pipelineSrv.getPort(),
      activity,
      isAlive: (pid) => pid === process.pid || pid === 77777,
      compactWarnTimeoutMs: 80,
      compactExecutionTimeoutMs: 200,
      compactIdleSettleMs: 40
    })
    detachActivity = service.attach()

    await pipelineSrv.start({
      runtimeDir,
      serverName: 'aide',
      serverVersion: '0.0.0-test',
      instructions: '',
      tools: () => buildPipelineTools(() => ({
        aideVersion: '0.0.0-test',
        launcherPath: 'aide',
        apps: {
          list: (p, t) => service.listApps(p, t),
          attach: (p, t, id, f) => service.attachApp(p, t, id, f),
          call: (p, t, a, args, appId) => service.callAction(p, t, a, args, appId),
          detach: (p, t, appId) => service.detachApp(p, t, appId)
        }
      })),
      appSendHandler: (auth, body) => service.handleIncomingSend(auth, body),
      appCommandHandler: (auth, body) => service.handleIncomingCommand(auth, body)
    })
    pipelineSrv.registerProject(projA)
  })

  afterEach(async () => {
    detachActivity()
    await service.shutdown()
    await pipelineSrv.stop()
    while (cleanups.length > 0) await cleanups.pop()!()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('validates endpoint ids and enforces loopback-only baseUrl', () => {
    expect(isValidEndpointId('cloud-editor')).toBe(true)
    expect(isValidEndpointId('app_1.2-beta')).toBe(true)
    expect(isValidEndpointId('../escape')).toBe(false)
    expect(isValidEndpointId('')).toBe(false)

    expect(normalizeLoopbackBaseUrl('http://127.0.0.1:41234/')).toBe('http://127.0.0.1:41234')
    expect(normalizeLoopbackBaseUrl('http://localhost:8080/api/')).toBe('http://localhost:8080/api')
    expect(normalizeLoopbackBaseUrl('http://[::1]:9000')).toBe('http://[::1]:9000')
    expect(normalizeLoopbackBaseUrl('https://127.0.0.1:41234')).toBeNull()
    expect(normalizeLoopbackBaseUrl('http://192.168.1.5:41234')).toBeNull()
    expect(normalizeLoopbackBaseUrl('http://example.com:80')).toBeNull()
    expect(normalizeLoopbackBaseUrl('http://127.0.0.1')).toBeNull()
  })

  it('prunes stale manifests whose PID is dead and ignores invalid manifests', () => {
    const deadFile = writeManifest(runtimeDir, 'dead-app', {
      id: 'dead-app',
      name: 'Dead App',
      pid: 999999,
      baseUrl: 'http://127.0.0.1:40001',
      secret: 'abc'
    })
    writeManifest(runtimeDir, 'bad-url', {
      id: 'bad-url',
      name: 'Bad URL',
      pid: process.pid,
      baseUrl: 'http://10.0.0.5:40001',
      secret: 'abc'
    })
    writeManifest(runtimeDir, 'live-app', {
      id: 'live-app',
      name: 'Live App',
      pid: 77777,
      baseUrl: 'http://127.0.0.1:40002',
      secret: 'xyz'
    })

    const live = readLiveManifests(runtimeDir, (pid) => pid === process.pid || pid === 77777)
    expect(live.map((m) => m.id)).toEqual(['live-app'])
    expect(existsSync(deadFile)).toBe(false)
  })

  it('runs full lifecycle: list, attach (idempotent & force), call, reverse send, status push, and auto-detach', async () => {
    const app = await startMockApp('top-secret-1')
    cleanups.push(() => app.close())

    writeManifest(runtimeDir, 'cloud-editor', {
      version: 1,
      id: 'cloud-editor',
      name: 'Cloud Editor',
      description: 'Draft article editor',
      pid: 77777,
      baseUrl: app.baseUrl,
      secret: app.secret,
      startedAt: '2026-12-05T14:00:00.000Z'
    })

    // 1. Discover via listApps (merges live /aide/health context & name)
    const listed1 = await service.listApps(projA, 'tab-1')
    expect(listed1).toEqual([
      {
        id: 'cloud-editor',
        name: 'Cloud Editor Live',
        description: 'Draft article editor',
        context: { file: 'article.md', sections: 4 },
        status: 'free'
      }
    ])

    // 2. Attach from tab-1
    const attached1 = await service.attachApp(projA, 'tab-1', 'cloud-editor', false)
    expect(attached1.instructions).toContain('get_doc')
    expect(attached1.actions.map((a) => a.name)).toEqual(['get_doc', 'set_section'])
    expect(app.attachCalls).toHaveLength(1)
    const firstCallback = app.currentCallback!
    expect(firstCallback.sendUrl).toBe(`http://127.0.0.1:${pipelineSrv.getPort()}/apps/send`)
    expect(firstCallback.commandUrl).toBe(`http://127.0.0.1:${pipelineSrv.getPort()}/apps/command`)

    // 3. Idempotent re-attach from same tab preserves sessionId & sendToken
    const attachedAgain = await service.attachApp(projA, 'tab-1', 'cloud-editor', false)
    expect(attachedAgain.sessionId).toBe(attached1.sessionId)
    expect(app.currentCallback!.sendToken).toBe(firstCallback.sendToken)

    // 4. listApps shows attachedBy with isSelf=true for tab-1 and isSelf=false for tab-2
    const listedOwner = await service.listApps(projA, 'tab-1')
    expect(listedOwner[0].status).toBe('attached')
    expect(listedOwner[0].attachedBy?.isSelf).toBe(true)
    const listedOther = await service.listApps(projA, 'tab-2')
    expect(listedOther[0].attachedBy?.isSelf).toBe(false)

    // 5. Call action with omitted appId (only 1 app attached)
    const callOk = await service.callAction(projA, 'tab-1', 'get_doc', { full: true })
    expect(callOk).toEqual({ ok: true, result: { action: 'get_doc', echoed: { full: true } } })
    const callErr = await service.callAction(projA, 'tab-1', 'fail_me', {})
    expect(callErr).toEqual({ ok: false, error: 'Section not found' })

    // 6. Reverse channel: App -> AIDE -> tab-1 (delivered + ANSI stripped)
    const sendOk = await postJson(firstCallback.sendUrl, firstCallback.sendToken, {
      text: 'Rewrite \x1b[31mintro\x1b[0m paragraph.',
      context: 'Section 1'
    })
    expect(sendOk.status).toBe(200)
    expect(sendOk.json).toEqual({ ok: true, status: 'delivered' })
    expect(mgrA.submitted).toHaveLength(1)
    expect(mgrA.submitted[0].tabId).toBe('tab-1')
    expect(mgrA.submitted[0].text).toBe('[App: Cloud Editor Live (cloud-editor) — Section 1]:\nRewrite intro paragraph.')

    // 7. Reverse channel returns 409 Conflict when user has unsent draft
    activity.drafts.add('tab-1')
    const sendConflict = await postJson(firstCallback.sendUrl, firstCallback.sendToken, { text: 'Blocked by draft' })
    expect(sendConflict.status).toBe(409)
    expect(sendConflict.json.status).toBe('rejected')
    activity.clearDraft('tab-1')

    // 8. Reverse channel queues (202) while tab is starting and flushes on idle
    mgrA.ready.delete('tab-1')
    const sendQueued = await postJson(firstCallback.sendUrl, firstCallback.sendToken, { text: 'Wait until ready' })
    expect(sendQueued.status).toBe(202)
    expect(sendQueued.json.status).toBe('queued')
    mgrA.ready.add('tab-1')
    activity.setBusy('tab-1')
    activity.setIdle('tab-1')
    await new Promise((r) => setTimeout(r, 20))
    expect(mgrA.submitted).toHaveLength(2)
    expect(mgrA.submitted[1].text).toContain('Wait until ready')

    // 9. Status push bonus fired on busy/idle transitions
    expect(app.statusCalls.map((c) => c.status)).toEqual(['busy', 'idle'])

    // 10. Tab-2 cannot attach without force, succeeds with force: true and revokes tab-1's token
    await expect(service.attachApp(projA, 'tab-2', 'cloud-editor', false)).rejects.toThrow(/already attached/i)
    const takenOver = await service.attachApp(projA, 'tab-2', 'cloud-editor', true)
    expect(takenOver.sessionId).not.toBe(attached1.sessionId)
    expect(app.detachCalls.some((c) => c.reason === 'force_reattach')).toBe(true)

    const oldTokenAttempt = await postJson(firstCallback.sendUrl, firstCallback.sendToken, { text: 'Stale token' })
    expect(oldTokenAttempt.status).toBe(401)

    // 11. Auto-detach on tab close revokes token and notifies app
    const tab2Callback = app.currentCallback!
    activity.forget('tab-2')
    await new Promise((r) => setTimeout(r, 30))
    expect(app.detachCalls.some((c) => c.reason === 'tab_closed' && c.sessionId === takenOver.sessionId)).toBe(true)
    const afterClose = await postJson(tab2Callback.sendUrl, tab2Callback.sendToken, { text: 'After close' })
    expect(afterClose.status).toBe(401)
  })

  it('requires appId when multiple apps are attached to the same tab and handles stale cross-process owners', async () => {
    const app1 = await startMockApp('sec-1')
    const app2 = await startMockApp('sec-2')
    cleanups.push(() => app1.close(), () => app2.close())

    // Simulate app1 reporting a stale attachment from a dead AIDE process (pid 88888 is not alive)
    app1.healthOverride = {
      attached: { sessionId: 'old-dead-session', aidePid: 88888, agent: { id: 'dead:tab-9', title: 'Crashed' } }
    }

    writeManifest(runtimeDir, 'app-one', { id: 'app-one', name: 'App One', pid: 77777, baseUrl: app1.baseUrl, secret: app1.secret })
    writeManifest(runtimeDir, 'app-two', { id: 'app-two', name: 'App Two', pid: 77777, baseUrl: app2.baseUrl, secret: app2.secret })

    // Dead cross-process owner shows as free and attaches automatically with force: true
    const listed = await service.listApps(projA, 'tab-1')
    expect(listed.find((a) => a.id === 'app-one')?.status).toBe('free')

    await service.attachApp(projA, 'tab-1', 'app-one', false)
    expect(app1.attachCalls[0].force).toBe(true)
    await service.attachApp(projA, 'tab-1', 'app-two', false)

    // Ambiguous call/detach without appId fails clearly
    const ambiguousCall = await service.callAction(projA, 'tab-1', 'get_doc', {})
    expect(ambiguousCall.ok).toBe(false)
    expect(ambiguousCall.error).toContain('Multiple external apps')
    await expect(service.detachApp(projA, 'tab-1')).rejects.toThrow(/Multiple external apps/)

    // Explicit appId works
    const explicitCall = await service.callAction(projA, 'tab-1', 'get_doc', {}, 'app-two')
    expect(explicitCall.ok).toBe(true)

    const detached = await service.detachApp(projA, 'tab-1', 'app-one')
    expect(detached).toEqual({ ok: true, detached: 'app-one' })

    // Now only app-two remains attached, so omitted appId works again
    const singleCall = await service.callAction(projA, 'tab-1', 'get_doc', {})
    expect(singleCall.ok).toBe(true)
  })

  it('exposes app_list, app_attach, app_call, and app_detach through McpServer', async () => {
    const app = await startMockApp('mcp-sec')
    cleanups.push(() => app.close())
    writeManifest(runtimeDir, 'cloud-editor', {
      id: 'cloud-editor',
      name: 'Cloud Editor',
      pid: 77777,
      baseUrl: app.baseUrl,
      secret: app.secret
    })

    const mcp = new McpServer(
      { name: 'aide', version: '0.0.0-test', instructions: '' },
      () => buildPipelineTools(() => ({
        aideVersion: '0.0.0-test',
        launcherPath: 'aide',
        apps: {
          list: (p, t) => service.listApps(p, t),
          attach: (p, t, id, f) => service.attachApp(p, t, id, f),
          call: (p, t, a, args, appId) => service.callAction(p, t, a, args, appId),
          detach: (p, t, appId) => service.detachApp(p, t, appId)
        }
      }))
    )

    const ctx = { projectPath: projA, connectionId: 'c1', tabId: 'tab-1' }
    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const reply = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx) as {
        result: { content: Array<{ text: string }>; isError?: boolean }
      }
      return { text: reply.result.content[0].text, isError: reply.result.isError }
    }

    const listRes = await callTool('app_list')
    expect(listRes.isError).toBeUndefined()
    expect(JSON.parse(listRes.text).apps).toHaveLength(1)

    const attachRes = await callTool('app_attach', { id: 'cloud-editor' })
    expect(attachRes.isError).toBeUndefined()
    expect(JSON.parse(attachRes.text).actions).toHaveLength(2)

    const callRes = await callTool('app_call', { action: 'get_doc', args: { section: 1 } })
    expect(callRes.isError).toBeUndefined()
    expect(JSON.parse(callRes.text)).toEqual({ action: 'get_doc', echoed: { section: 1 } })

    const detachRes = await callTool('app_detach')
    expect(detachRes.isError).toBeUndefined()
    expect(JSON.parse(detachRes.text)).toEqual({ ok: true, detached: 'cloud-editor' })
  })

  it('pushes POST /aide/event on manual/auto compaction and supports immediate POST /apps/command compact', async () => {
    const app1 = await startMockApp('sec-ev-1')
    const app2 = await startMockApp('sec-ev-2')
    app2.eventStatus = 404 // simulate older app without /aide/event
    cleanups.push(() => app1.close(), () => app2.close())

    writeManifest(runtimeDir, 'app-1', { id: 'app-1', name: 'App One', pid: 77777, baseUrl: app1.baseUrl, secret: app1.secret })
    writeManifest(runtimeDir, 'app-2', { id: 'app-2', name: 'App Two', pid: 77777, baseUrl: app2.baseUrl, secret: app2.secret })

    const att1 = await service.attachApp(projA, 'tab-1', 'app-1', false)
    const att2 = await service.attachApp(projA, 'tab-1', 'app-2', false)
    const cb1 = app1.currentCallback!

    // 1. Passive compaction (auto/manual) notifies every attached app on that tab
    activity.emitCompacted('tab-1', 'auto')
    await new Promise((r) => setTimeout(r, 30))
    expect(app1.eventCalls).toHaveLength(1)
    expect(app1.eventCalls[0]).toMatchObject({
      sessionId: att1.sessionId,
      event: 'compacted',
      source: 'auto'
    })
    expect(typeof app1.eventCalls[0].timestamp).toBe('string')
    expect(app2.eventCalls).toHaveLength(1)
    expect(app2.eventCalls[0]).toMatchObject({ sessionId: att2.sessionId, event: 'compacted', source: 'auto' })

    // 2. Command validation guards
    expect((await postJson(cb1.commandUrl, null, { command: 'compact' })).status).toBe(401)
    expect((await postJson(cb1.commandUrl, 'wrong-token', { command: 'compact' })).status).toBe(401)
    expect((await postJson(cb1.commandUrl, cb1.sendToken, { command: 'shell_exec' })).status).toBe(400)
    expect((await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact', warnAgent: 'yes' })).status).toBe(400)
    expect((await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact', warnText: 123 })).status).toBe(400)

    // 3. Unsupported CLI returns 501
    mgrA.tools.set('tab-1', { id: 'custom-cli', name: 'Custom CLI' } as CliTool)
    const unsupported = await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact' })
    expect(unsupported.status).toBe(501)
    expect(unsupported.json).toMatchObject({ ok: false, command: 'compact', status: 'unsupported' })
    mgrA.tools.set('tab-1', { id: 'claude-code', name: 'Claude Code', compactCommand: () => '/compact' } as CliTool)

    // 4. Draft conflict returns 409
    activity.setDraft('tab-1')
    const draftConflict = await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact' })
    expect(draftConflict.status).toBe(409)
    expect(draftConflict.json).toMatchObject({ ok: false, command: 'compact', status: 'rejected' })
    activity.clearDraft('tab-1')

    // 5. Immediate compact (warnAgent: false) submits /compact and upgrades detected source to "app"
    const immediate = await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact' })
    expect(immediate.status).toBe(200)
    expect(immediate.json).toEqual({ ok: true, command: 'compact', status: 'delivered', phase: 'compacting' })
    expect(mgrA.submitted).toEqual([{ tabId: 'tab-1', text: '/compact' }])

    // Concurrent compact while in progress returns 409
    const concurrent = await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact' })
    expect(concurrent.status).toBe(409)

    // CLI reports compaction finished (e.g. transcript says "manual") -> AIDE reports source: "app"
    activity.emitCompacted('tab-1', 'manual')
    await new Promise((r) => setTimeout(r, 30))
    expect(app1.eventCalls).toHaveLength(2)
    expect(app1.eventCalls[1]).toMatchObject({
      sessionId: att1.sessionId,
      event: 'compacted',
      source: 'app'
    })

    // 6. Idle settle releases lock without emitting false compacted event if /compact was cancelled/no-op
    const noopCompact = await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact' })
    expect(noopCompact.status).toBe(200)
    activity.setBusy('tab-1')
    activity.setIdle('tab-1')
    await new Promise((r) => setTimeout(r, 70))
    expect(app1.eventCalls).toHaveLength(2) // no false compacted event
    // Lock is released, so another command can proceed (check via draft conflict instead of running)
    activity.setDraft('tab-1')
    expect((await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact' })).json.error).toContain('unsent text')
    activity.clearDraft('tab-1')

    // 7. Closed tab returns 410 and revokes token
    mgrA.removeTab('tab-1')
    const gone = await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact' })
    expect(gone.status).toBe(410)
    expect((await postJson(cb1.commandUrl, cb1.sendToken, { command: 'compact' })).status).toBe(401)
  })

  it('orchestrates graceful two-phase compact (warnAgent: true), handling idle, permission keys, user draft, timeout, and preempting auto-compact', async () => {
    const app = await startMockApp('sec-two-phase')
    app.healthOverride = { name: 'EnTeacher' }
    cleanups.push(() => app.close())
    writeManifest(runtimeDir, 'teacher', { id: 'teacher', name: 'EnTeacher', pid: 77777, baseUrl: app.baseUrl, secret: app.secret })

    const att = await service.attachApp(projA, 'tab-1', 'teacher', false)
    const cb = app.currentCallback!

    // 1. Happy path with custom warnText (ANSI stripped) + single permission hotkey while busy
    const res1 = await postJson(cb.commandUrl, cb.sendToken, {
      command: 'compact',
      warnAgent: true,
      warnText: 'Save \x1b[32mlesson\x1b[0m state now.'
    })
    expect(res1.status).toBe(202)
    expect(res1.json).toEqual({ ok: true, command: 'compact', status: 'scheduled', phase: 'warning' })
    expect(mgrA.submitted).toHaveLength(1)
    expect(mgrA.submitted[0].text).toBe('[App: EnTeacher (teacher) — Compact Notice]:\nSave lesson state now.')

    // Simulate agent running turn and user pressing single permission hotkey "1" (must NOT cancel!)
    activity.setBusy('tab-1')
    activity.setDraft('tab-1', true)
    expect(app.eventCalls).toHaveLength(0)

    // Agent finishes warning turn -> idle triggers phase 2 (/compact)
    activity.setIdle('tab-1')
    await new Promise((r) => setTimeout(r, 20))
    expect(mgrA.submitted).toHaveLength(2)
    expect(mgrA.submitted[1]).toEqual({ tabId: 'tab-1', text: '/compact' })

    // Compaction completes -> app receives compacted with source: "app"
    activity.emitCompacted('tab-1', 'manual')
    await new Promise((r) => setTimeout(r, 30))
    expect(app.eventCalls).toHaveLength(1)
    expect(app.eventCalls[0]).toMatchObject({ sessionId: att.sessionId, event: 'compacted', source: 'app' })

    // 2. User typing a real draft during warning phase cancels scheduled compact
    const res2 = await postJson(cb.commandUrl, cb.sendToken, { command: 'compact', warnAgent: true })
    expect(res2.status).toBe(202)
    expect(mgrA.submitted[2].text).toContain('Context compaction is about to run.')
    activity.setBusy('tab-1')
    activity.setDraft('tab-1', false)
    await new Promise((r) => setTimeout(r, 30))
    expect(app.eventCalls).toHaveLength(2)
    expect(app.eventCalls[1]).toMatchObject({
      sessionId: att.sessionId,
      event: 'compact_cancelled',
      reason: 'user_draft'
    })
    activity.clearDraft('tab-1')
    activity.setIdle('tab-1')
    await new Promise((r) => setTimeout(r, 20))
    expect(mgrA.submitted).toHaveLength(3) // /compact was NOT sent

    // 3. Warning timeout cancels scheduled compact
    const res3 = await postJson(cb.commandUrl, cb.sendToken, { command: 'compact', warnAgent: true })
    expect(res3.status).toBe(202)
    activity.setBusy('tab-1')
    await new Promise((r) => setTimeout(r, 120)) // exceeds compactWarnTimeoutMs (80ms)
    expect(app.eventCalls).toHaveLength(3)
    expect(app.eventCalls[2]).toMatchObject({
      sessionId: att.sessionId,
      event: 'compact_cancelled',
      reason: 'timeout'
    })
    activity.setIdle('tab-1')
    await new Promise((r) => setTimeout(r, 20))
    expect(mgrA.submitted).toHaveLength(4) // /compact was NOT sent

    // 4. Auto-compaction during warning phase preempts phase 2 (no double compact)
    const res4 = await postJson(cb.commandUrl, cb.sendToken, { command: 'compact', warnAgent: true })
    expect(res4.status).toBe(202)
    activity.setBusy('tab-1')
    activity.emitCompacted('tab-1', 'auto')
    await new Promise((r) => setTimeout(r, 30))
    expect(app.eventCalls).toHaveLength(4)
    expect(app.eventCalls[3]).toMatchObject({
      sessionId: att.sessionId,
      event: 'compacted',
      source: 'auto'
    })
    activity.setIdle('tab-1')
    await new Promise((r) => setTimeout(r, 20))
    expect(mgrA.submitted).toHaveLength(5) // no duplicate /compact
  })
})
