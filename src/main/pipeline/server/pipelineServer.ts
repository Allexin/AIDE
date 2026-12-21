import http from 'http'
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import { logEvent } from '../../diagnostics'
import { McpServer, type RequestContext, type ToolDefinition } from '../mcp/protocol'
import { CODEX_SESSION_CONTEXT_TOOL } from '../mcp/tools'
import { orchestrators } from '../orchestrators'
import { tabActivity } from '../../pty/tabActivity'
import { inWaitScope, isSignificant, pipelineEvents, type PipelineEvent } from '../events'
import { validateAgainstSchema } from '../engine/schema'
import type { JsonSchema } from '../engine/types'
import type { ResultTool } from '../headless/types'
import type { AgentDeliverRequest, AgentInfo, AgentSendResult } from '../../agents/agentMessaging'
import type { AppIncomingCommandResult, AppIncomingSendResult } from '../../apps/appEndpoints'
import { pruneStaleRuntimes, removeAllProjectRuntimes, removeProjectRuntime, writeProjectRuntime } from './runtimeFiles'

/**
 * App-wide localhost server through which agents reach AIDE's pipeline API.
 * Agents never talk to it directly: the stdio shim (resources/mcp/aide-mcp.cjs)
 * finds it via a per-project discovery file and forwards requests.
 *
 *   POST /mcp     one JSON-RPC message (or batch) → JSON-RPC response, 202 for notifications
 *   GET  /events  NDJSON stream of a run's significant events (?run=&since=; &all=1 for every event)
 *   GET  /wait    the next significant event of a run as one JSON line (?run=&since=&timeout=)
 *   POST /step    MCP of one step visit (header x-aide-step): its submit_result tool (see openResultChannel)
 *
 * Every request must carry the token and a registered project path. Same
 * guarantees as the hook server: localhost only, permanent 'error' listeners.
 */

export interface PipelineServerOptions {
  runtimeDir: string
  serverName: string
  serverVersion: string
  instructions: string | ((context: RequestContext) => string)
  /** The tools for the connection that asks; read for every request. */
  tools: (context: RequestContext) => ToolDefinition[]
  /** Why a tool missing from that list cannot be called (see ServerInfo.unavailableTool). */
  unavailableTool?: (name: string, context: RequestContext) => string | null
  /** Peer-to-peer inter-agent endpoints (GET /agents, POST /agents/message). */
  agentHandlers?: {
    list: () => AgentInfo[]
    send: (req: AgentDeliverRequest) => Promise<AgentSendResult>
  }
  /** Reverse channel for attached external apps (POST /apps/send with Bearer sendToken). */
  appSendHandler?: (authHeader: string | undefined, rawBody: string) => Promise<AppIncomingSendResult>
  /** Whitelisted control command channel for attached external apps (POST /apps/command with Bearer sendToken). */
  appCommandHandler?: (authHeader: string | undefined, rawBody: string) => Promise<AppIncomingCommandResult>
}

/** MCP server name of a step's result channel. */
export const RESULT_SERVER_NAME = 'aide_step'

export interface ResultChannel extends ResultTool {
  close(): void
}

interface OpenChannel {
  projectPath: string
  mcp: McpServer
}

function resultTool(schema: JsonSchema, record: (answer: unknown) => void): ToolDefinition {
  return {
    name: 'submit_result',
    description: 'Submit the final report of this pipeline step once all required work is finished. Its parameters are the required answer format. Call it once at the very end; if it reports validation errors, correct the parameters and call it again. Once accepted, do not call it again.',
    inputSchema: schema,
    handler: (args) => {
      const errors = validateAgainstSchema(args, schema)
      if (errors.length > 0) return { text: `The answer does not match the required format: ${errors.join('; ')}. Call submit_result again with a corrected answer.`, isError: true }
      record(args)
      return { text: 'Answer recorded. The step is complete: do not call submit_result or any other tool again, and end your turn now.' }
    }
  }
}

const MAX_BODY_BYTES = 8 * 1024 * 1024
const DEFAULT_WAIT_SEC = 600
const HEARTBEAT_MS = 30_000

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

/** Whether a JSON-RPC payload invokes an agent MCP tool (handshake/discovery and internal context hook calls do not mean the agent is busy). */
function hasToolCall(payload: unknown): boolean {
  return (Array.isArray(payload) ? payload : [payload]).some(
    (m) => !!m
      && typeof m === 'object'
      && (m as { method?: unknown }).method === 'tools/call'
      && (m as { params?: { name?: unknown } }).params?.name !== CODEX_SESSION_CONTEXT_TOOL
  )
}

export class PipelineServer {
  private server: http.Server | null = null
  private port = 0
  private token = ''
  private readonly projects = new Set<string>()
  private readonly openStreams = new Set<http.ServerResponse>()
  private readonly mcpNotificationStreams = new Map<string, Set<http.ServerResponse>>()
  private mcp: McpServer | null = null
  private options: PipelineServerOptions | null = null
  private readonly channels = new Map<string, OpenChannel>()

  async start(options: PipelineServerOptions): Promise<void> {
    if (this.server) return
    this.options = options
    this.token = randomBytes(24).toString('hex')
    this.mcp = new McpServer({ name: options.serverName, version: options.serverVersion, instructions: options.instructions, unavailableTool: options.unavailableTool }, options.tools)
    pruneStaleRuntimes(options.runtimeDir, isAlive)
    this.server = http.createServer((req, res) => { void this.handle(req, res) })
    await new Promise<void>((resolve, reject) => {
      const srv = this.server!
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        this.port = (srv.address() as { port: number }).port
        srv.removeListener('error', reject)
        // Permanent listeners: an 'error' event without one is thrown and would
        // take the whole main process down (see CLAUDE.md).
        srv.on('error', (err: NodeJS.ErrnoException) => {
          logEvent('pipeline-server-error', { code: err?.code ?? null, message: err?.message ?? String(err) }, 'warn')
        })
        srv.on('clientError', (err: NodeJS.ErrnoException, socket) => {
          logEvent('pipeline-server-client-error', { code: err?.code ?? null, message: err?.message ?? String(err) }, 'warn')
          socket.destroy()
        })
        resolve()
      })
    })
    for (const projectPath of this.projects) writeProjectRuntime(options.runtimeDir, projectPath, this.port, this.token)
  }

  getPort(): number { return this.port }

  isRunning(): boolean { return this.server !== null }

  /** Publish a discovery file so agents working in `projectPath` can reach this instance. */
  registerProject(projectPath: string): void {
    this.projects.add(projectPath)
    if (this.server && this.options) writeProjectRuntime(this.options.runtimeDir, projectPath, this.port, this.token)
  }

  unregisterProject(projectPath: string): void {
    this.projects.delete(projectPath)
    if (this.options) removeProjectRuntime(this.options.runtimeDir, projectPath)
  }

  /**
   * A result channel for one agent run: an MCP endpoint with a `submit_result`
   * tool whose parameters are `schema`. Null when the server does not run, the
   * project is not registered or the schema is not an object (a tool takes an object).
   */
  openResultChannel(projectPath: string, schema: JsonSchema): ResultChannel | null {
    if (!this.server || !this.projects.has(projectPath) || schema.type !== 'object') return null
    const id = randomUUID()
    let value: { answer: unknown } | null = null
    const tool = resultTool(schema, (answer) => { value = { answer } })
    const mcp = new McpServer({ name: RESULT_SERVER_NAME, version: this.options?.serverVersion ?? '', instructions: 'Submit the final answer of this pipeline step with submit_result.' }, () => [tool])
    this.channels.set(id, { projectPath, mcp })
    return {
      serverName: RESULT_SERVER_NAME,
      url: `http://127.0.0.1:${this.port}/step`,
      headers: { 'x-aide-token': this.token, 'x-aide-project': projectPath, 'x-aide-step': id },
      submitted: () => value?.answer,
      close: () => { this.channels.delete(id) }
    }
  }

  async stop(): Promise<void> {
    if (this.options) removeAllProjectRuntimes(this.options.runtimeDir, this.projects)
    for (const res of this.openStreams) res.end()
    this.openStreams.clear()
    this.mcpNotificationStreams.clear()
    const srv = this.server
    this.server = null
    if (srv) {
      srv.closeAllConnections?.()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }

  private authorized(req: http.IncomingMessage): string | null {
    const token = String(req.headers['x-aide-token'] ?? '')
    const expected = Buffer.from(this.token)
    const given = Buffer.from(token)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
    const encoded = req.headers['x-aide-project-b64']
    let project = ''
    if (typeof encoded === 'string' && encoded.length > 0) {
      project = Buffer.from(encoded, 'base64').toString('utf8')
    } else if (typeof req.headers['x-aide-project'] === 'string') {
      project = req.headers['x-aide-project']
    }
    return this.projects.has(project) ? project : null
  }

  /** Push a JSON-RPC server-initiated MCP notification to all open shim streams for a tab. */
  sendMcpNotification(projectPath: string, tabId: string, method: string, params: Record<string, unknown>): boolean {
    const key = `${projectPath}\n${tabId}`
    const streams = this.mcpNotificationStreams.get(key)
    if (!streams || streams.size === 0) return false
    const line = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'
    let delivered = false
    for (const res of streams) {
      if (res.destroyed || res.writableEnded) continue
      res.write(line)
      delivered = true
    }
    return delivered
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/apps/send') {
        await this.handleAppSend(req, res)
        return
      }
      if (req.method === 'POST' && url.pathname === '/apps/command') {
        await this.handleAppCommand(req, res)
        return
      }
      const projectPath = this.authorized(req)
      if (!projectPath) {
        res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
        return
      }
      const tabId = req.headers['x-aide-tab'] ? String(req.headers['x-aide-tab']) : null
      if (tabId) {
        orchestrators.touch(projectPath, tabId)
        // An agent calling the pipeline is working, whatever its PTY shows. Messages on /mcp are read first:
        // a notification (notifications/cancelled) means the agent stopped, not that it works.
        if (url.pathname !== '/mcp' && url.pathname !== '/mcp/notifications') tabActivity.markBusy(tabId)
      }
      if (req.method === 'POST' && url.pathname === '/mcp') await this.handleMcp(req, res, projectPath, this.mcp!)
      else if (req.method === 'GET' && url.pathname === '/mcp/notifications') this.handleMcpNotifications(res, projectPath, tabId)
      else if (req.method === 'POST' && url.pathname === '/step') {
        const channel = this.channels.get(String(req.headers['x-aide-step'] ?? ''))
        if (channel && channel.projectPath === projectPath) await this.handleMcp(req, res, projectPath, channel.mcp)
        else res.writeHead(404, { 'content-type': 'text/plain' }).end('No such step')
      }
      else if (req.method === 'GET' && url.pathname === '/events') this.handleEvents(url, res, projectPath)
      else if (req.method === 'GET' && url.pathname === '/wait') this.handleWait(url, res, projectPath)
      else if (req.method === 'GET' && url.pathname === '/agents') this.handleAgentsList(res)
      else if (req.method === 'POST' && url.pathname === '/agents/message') await this.handleAgentMessage(req, res)
      else res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
    } catch (err) {
      logEvent('pipeline-server-request-failed', { message: err instanceof Error ? err.message : String(err) }, 'warn')
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('Internal error')
    }
  }

  private async handleMcp(req: http.IncomingMessage, res: http.ServerResponse, projectPath: string, mcp: McpServer): Promise<void> {
    const connection = new AbortController()
    const handed: PipelineEvent[] = []
    const notDelivered = (): void => { for (const event of handed.splice(0)) pipelineEvents.undelivered(projectPath, event) }
    res.on('error', (err: NodeJS.ErrnoException) => logEvent('pipeline-server-response-error', { path: '/mcp', code: err?.code ?? null, message: err?.message ?? String(err) }, 'warn'))
    res.once('close', () => {
      if (res.writableFinished) return
      connection.abort('connection-closed')
      notDelivered()
    })
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'text/plain' }).end('Payload too large')
        return
      }
      chunks.push(chunk as Buffer)
    }
    let payload: unknown
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
      return
    }
    const tabId = req.headers['x-aide-tab'] ? String(req.headers['x-aide-tab']) : null
    if (tabId && hasToolCall(payload)) tabActivity.markBusy(tabId)
    const response = await mcp.handle(payload, {
      projectPath,
      connectionId: String(req.headers['x-aide-conn'] ?? ''),
      tabId,
      signal: connection.signal,
      onEventHandedOut: (event) => { handed.push(event) }
    })
    if (response === null) {
      notDelivered() // a cancelled call has no response to carry its event
      res.writeHead(202).end()
    } else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response))
  }

  private handleEvents(url: URL, res: http.ServerResponse, projectPath: string): void {
    const runId = url.searchParams.get('run')
    const since = Number(url.searchParams.get('since') ?? 0) || 0
    // Every line may become a notification in the orchestrator's context: by default only events that need it.
    const all = url.searchParams.get('all') === '1'
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' })
    this.openStreams.add(res)
    const covers = (event: PipelineEvent): boolean => inWaitScope(runId, event) && (all || isSignificant(event))
    const write = (event: PipelineEvent): void => {
      res.write(JSON.stringify(event) + '\n', (err) => { if (err) pipelineEvents.undelivered(projectPath, event) })
    }
    for (const event of pipelineEvents.since(projectPath, null, since)) {
      if (!covers(event)) continue
      pipelineEvents.handOut(projectPath, event.id)
      write(event)
    }
    const unsubscribe = pipelineEvents.subscribe(projectPath, {
      covers,
      deliver: (event) => {
        if (res.destroyed || res.writableEnded) return false
        write(event)
        return true
      }
    })
    // Keeps idle connections from being dropped by intermediaries and reveals dead peers.
    const heartbeat = setInterval(() => res.write('\n'), HEARTBEAT_MS)
    const cleanup = (): void => {
      clearInterval(heartbeat)
      unsubscribe()
      this.openStreams.delete(res)
    }
    res.on('close', () => {
      if (!res.writableEnded) logEvent('pipeline-wait-ended', { projectPath, runId, via: 'events', reason: 'connection-closed' })
      cleanup()
    })
    res.on('error', cleanup)
  }

  private handleMcpNotifications(res: http.ServerResponse, projectPath: string, tabId: string | null): void {
    if (!tabId) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('Missing x-aide-tab')
      return
    }
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache', connection: 'close' })
    this.openStreams.add(res)
    const key = `${projectPath}\n${tabId}`
    let set = this.mcpNotificationStreams.get(key)
    if (!set) {
      set = new Set()
      this.mcpNotificationStreams.set(key, set)
    }
    set.add(res)
    const heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write('\n')
    }, HEARTBEAT_MS)
    heartbeat.unref()
    const cleanup = (): void => {
      clearInterval(heartbeat)
      this.openStreams.delete(res)
      const current = this.mcpNotificationStreams.get(key)
      if (current) {
        current.delete(res)
        if (current.size === 0) this.mcpNotificationStreams.delete(key)
      }
    }
    res.on('close', cleanup)
    res.on('finish', cleanup)
    res.on('error', cleanup)
  }

  private handleWait(url: URL, res: http.ServerResponse, projectPath: string): void {
    const runId = url.searchParams.get('run')
    const since = Number(url.searchParams.get('since') ?? 0) || 0
    const timeoutSec = Math.min(Number(url.searchParams.get('timeout') ?? DEFAULT_WAIT_SEC) || DEFAULT_WAIT_SEC, 3600)
    const respond = (body: unknown): void => {
      if (!res.writableEnded) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body) + '\n')
    }
    let handed: PipelineEvent | null = null
    let waiting = true
    res.on('error', (err: NodeJS.ErrnoException) => logEvent('pipeline-server-response-error', { path: '/wait', code: err?.code ?? null, message: err?.message ?? String(err) }, 'warn'))
    res.on('close', () => {
      if (waiting) logEvent('pipeline-wait-ended', { projectPath, runId, via: 'wait', reason: 'connection-closed' })
      done()
      if (handed && !res.writableFinished) pipelineEvents.undelivered(projectPath, handed)
    })
    const covers = (event: PipelineEvent): boolean => inWaitScope(runId, event) && isSignificant(event)
    const pending = pipelineEvents.since(projectPath, null, since).find(covers)
    let unsubscribe = (): void => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (): void => { waiting = false; clearTimeout(timer); unsubscribe() }
    if (pending) {
      done()
      handed = pending
      pipelineEvents.handOut(projectPath, pending.id)
      respond(pending)
      return
    }
    unsubscribe = pipelineEvents.subscribe(projectPath, {
      covers,
      deliver: (event) => {
        if (res.destroyed || res.writableEnded) return false
        done()
        handed = event
        respond(event)
        return true
      }
    })
    timer = setTimeout(() => { done(); respond({ type: 'timeout', since }) }, timeoutSec * 1000)
  }

  private handleAgentsList(res: http.ServerResponse): void {
    const handlers = this.options?.agentHandlers
    if (!handlers) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not available')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ agents: handlers.list() }))
  }

  private async handleAgentMessage(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const handlers = this.options?.agentHandlers
    if (!handlers) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not available')
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'text/plain' }).end('Payload too large')
        return
      }
      chunks.push(chunk as Buffer)
    }
    let body: unknown
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('Invalid JSON')
      return
    }
    if (!body || typeof body !== 'object') {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('Invalid payload')
      return
    }
    const payload = body as Partial<AgentDeliverRequest>
    if (typeof payload.targetProjectPath !== 'string' || typeof payload.tabId !== 'string' || typeof payload.message !== 'string' || !payload.from || typeof payload.from !== 'object') {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('Missing required fields')
      return
    }
    const result = await handlers.send(payload as AgentDeliverRequest)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
  }

  private async handleAppSend(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    await this.handleAppCallback(req, res, this.options?.appSendHandler)
  }

  private async handleAppCommand(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    await this.handleAppCallback(req, res, this.options?.appCommandHandler)
  }

  private async handleAppCallback(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    handler: ((authHeader: string | undefined, rawBody: string) => Promise<{ httpStatus: number; body: unknown }>) | undefined
  ): Promise<void> {
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'External app endpoint is not available.' }))
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'Payload too large.' }))
        return
      }
      chunks.push(chunk as Buffer)
    }
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
    const result = await handler(authHeader, rawBody)
    res.writeHead(result.httpStatus, { 'content-type': 'application/json' }).end(JSON.stringify(result.body))
  }
}

export const pipelineServer = new PipelineServer()
