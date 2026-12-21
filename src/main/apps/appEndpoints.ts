import http from 'http'
import { existsSync, readdirSync, readFileSync, rmSync } from 'fs'
import { basename, join } from 'path'
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import { logEvent } from '../diagnostics'
import {
  formatAgentId,
  sanitizeRemoteMetadata,
  sanitizeRemoteTerminalText,
  type AgentPtyManager
} from '../agents/agentMessaging'
import { tabActivity, type CompactionSource } from '../pty/tabActivity'

/**
 * External App Access Points (docs/external-app-access-points.md).
 *
 * External desktop / local web apps advertise themselves by writing a manifest
 * JSON file under `<runtimeDir>/endpoints/<id>.json` and serving localhost HTTP
 * routes under `/aide/*`. Agents in AIDE terminal tabs discover them via
 * `app_list`, claim exclusive ownership with `app_attach`, invoke their actions
 * with `app_call`, and release them with `app_detach` (or automatically on tab
 * close / shutdown). Attached apps push user tasks back into the bound tab via
 * `POST <sendUrl>` authenticated with a per-session Bearer `sendToken`.
 */

const ENDPOINT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

const HEALTH_TIMEOUT_MS = 1000
const ATTACH_TIMEOUT_MS = 3000
const CALL_TIMEOUT_MS = 30_000
const DETACH_TIMEOUT_MS = 2000
const SHUTDOWN_DETACH_TIMEOUT_MS = 500
const STATUS_TIMEOUT_MS = 1000
const EVENT_TIMEOUT_MS = 1000
const DEFAULT_COMPACT_WARN_TIMEOUT_MS = 120_000
const DEFAULT_COMPACT_EXECUTION_TIMEOUT_MS = 180_000
const DEFAULT_COMPACT_IDLE_SETTLE_MS = 3000
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_INCOMING_TEXT_CHARS = 64 * 1024
const DEFAULT_COMPACT_WARN_TEXT =
  'Context compaction is about to run. Please save any important state or data now so you can continue smoothly after compaction.'

export interface AppManifest {
  version: number
  id: string
  name: string
  description?: string
  context?: unknown
  pid: number
  baseUrl: string
  secret: string
  startedAt?: string
}

export interface AppActionDefinition {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface AppAttachedBy {
  id: string
  title: string
  tool: string
  project: string
  isSelf: boolean
}

export interface AppEndpointInfo {
  id: string
  name: string
  description?: string
  context?: unknown
  status: 'free' | 'attached'
  attachedBy?: AppAttachedBy
}

export interface AppAttachResult {
  app: {
    id: string
    name: string
    description?: string
    context?: unknown
  }
  sessionId: string
  instructions?: string
  actions: AppActionDefinition[]
}

export interface AppCallResult {
  ok: boolean
  result?: unknown
  error?: string
}

export interface AppDetachResult {
  ok: boolean
  detached: string
}

export interface AppIncomingSendResult {
  httpStatus: number
  body: {
    ok: boolean
    status?: 'delivered' | 'queued' | 'rejected' | 'failed'
    reason?: string
    error?: string
  }
}

export type AppCommandName = 'compact'

export type CompactCancelReason = 'user_draft' | 'timeout' | 'unsupported'

export interface AppIncomingCommandResult {
  httpStatus: number
  body: {
    ok: boolean
    command?: AppCommandName
    status?: 'delivered' | 'scheduled' | 'rejected' | 'unsupported' | 'failed'
    phase?: 'warning' | 'compacting'
    reason?: string
    error?: string
  }
}

export type DetachReason = 'detached' | 'tab_closed' | 'force_reattach' | 'aide_shutdown'

export interface AppActivitySource {
  isIdle(tabId: string): boolean
  hasUserDraft(tabId: string): boolean
  isSingleBusyKeyDraft?(tabId: string): boolean
  on(event: 'idle' | 'busy' | 'forget' | 'draft-cleared', listener: (tabId: string) => void): unknown
  on(event: 'draft-changed', listener: (tabId: string, hasDraft: boolean) => void): unknown
  on(event: 'compacted', listener: (tabId: string, source: CompactionSource) => void): unknown
  off(event: 'idle' | 'busy' | 'forget' | 'draft-cleared', listener: (tabId: string) => void): unknown
  off(event: 'draft-changed', listener: (tabId: string, hasDraft: boolean) => void): unknown
  off(event: 'compacted', listener: (tabId: string, source: CompactionSource) => void): unknown
}

export interface AppEndpointDeps {
  managers: () => Iterable<AgentPtyManager>
  runtimeDir: () => string
  localPort: () => number
  activity?: AppActivitySource
  isAlive?: (pid: number) => boolean
  httpRequest?: AppHttpRequestFn
  /** Optional safety-bound overrides (primarily for fast unit tests). */
  compactWarnTimeoutMs?: number
  compactExecutionTimeoutMs?: number
  compactIdleSettleMs?: number
}

export type AppHttpRequestFn = (
  baseUrl: string,
  secret: string,
  method: 'GET' | 'POST',
  path: string,
  body: unknown | undefined,
  timeoutMs: number
) => Promise<{ status: number; text: string }>

interface HealthResponse {
  ok: boolean
  name?: string
  description?: string
  context?: unknown
  attached?: {
    sessionId?: string
    aidePid?: number
    agent?: {
      id?: string
      title?: string
      tool?: string
      project?: string
    }
  } | null
}

interface Attachment {
  appId: string
  appName: string
  baseUrl: string
  secret: string
  sessionId: string
  sendToken: string
  projectPath: string
  projectName: string
  tabId: string
  agentId: string
  agentTitle: string
  agentTool: string
}

interface ActiveCompact {
  tabId: string
  appId: string
  sessionId: string
  projectPath: string
  phase: 'warning' | 'compacting'
  /** Guards against stale idle notifications arriving while phase-1 paste is still echoing. */
  warningSubmitted: boolean
  warnTimer: ReturnType<typeof setTimeout> | null
  execTimer: ReturnType<typeof setTimeout> | null
  idleSettleTimer: ReturnType<typeof setTimeout> | null
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function isValidEndpointId(id: string): boolean {
  return ENDPOINT_ID_RE.test(id)
}

/** Validate and normalize a loopback-only HTTP base URL (no trailing slash). */
export function normalizeLoopbackBaseUrl(raw: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null
  if (!parsed.port) return null
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.protocol}//${parsed.host}${cleanPath}`
}

export function endpointsDir(runtimeDir: string): string {
  return join(runtimeDir, 'endpoints')
}

function safeRead(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

function parseManifest(raw: unknown, expectedId: string): AppManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || !isValidEndpointId(obj.id) || obj.id !== expectedId) return null
  if (typeof obj.name !== 'string' || !obj.name.trim()) return null
  if (typeof obj.pid !== 'number' || !Number.isInteger(obj.pid) || obj.pid <= 0) return null
  if (typeof obj.baseUrl !== 'string') return null
  const baseUrl = normalizeLoopbackBaseUrl(obj.baseUrl)
  if (!baseUrl) return null
  if (typeof obj.secret !== 'string' || !obj.secret.trim()) return null
  const version = typeof obj.version === 'number' && Number.isInteger(obj.version) ? obj.version : 1
  return {
    version,
    id: obj.id,
    name: obj.name.trim(),
    ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
    ...(obj.context !== undefined ? { context: obj.context } : {}),
    pid: obj.pid,
    baseUrl,
    secret: obj.secret,
    ...(typeof obj.startedAt === 'string' ? { startedAt: obj.startedAt } : {})
  }
}

/** Read and validate all live app manifests; deletes manifests whose owning PID is dead. */
export function readLiveManifests(runtimeDir: string, isAlive: (pid: number) => boolean = defaultIsAlive): AppManifest[] {
  const dir = endpointsDir(runtimeDir)
  if (!existsSync(dir)) return []
  const manifests: AppManifest[] = []
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return []
  }
  for (const name of files) {
    if (!name.endsWith('.json')) continue
    const filePath = join(dir, name)
    const stem = name.slice(0, -'.json'.length)
    let parsed: unknown
    try {
      parsed = JSON.parse(safeRead(filePath))
    } catch {
      continue
    }
    const manifest = parseManifest(parsed, stem)
    if (!manifest) continue
    if (!isAlive(manifest.pid)) {
      try { rmSync(filePath, { force: true }) } catch { /* ignore */ }
      continue
    }
    manifests.push(manifest)
  }
  return manifests
}

export function readManifestById(
  runtimeDir: string,
  appId: string,
  isAlive: (pid: number) => boolean = defaultIsAlive
): AppManifest | null {
  if (!isValidEndpointId(appId)) return null
  const filePath = join(endpointsDir(runtimeDir), `${appId}.json`)
  if (!existsSync(filePath)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(safeRead(filePath))
  } catch {
    return null
  }
  const manifest = parseManifest(parsed, appId)
  if (!manifest) return null
  if (!isAlive(manifest.pid)) {
    try { rmSync(filePath, { force: true }) } catch { /* ignore */ }
    return null
  }
  return manifest
}

export function defaultAppHttpRequest(
  baseUrl: string,
  secret: string,
  method: 'GET' | 'POST',
  path: string,
  body: unknown | undefined,
  timeoutMs: number
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(baseUrl + path)
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const headers: Record<string, string | number> = {
      authorization: `Bearer ${secret}`
    }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = payload.length
    }
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('App response exceeded maximum size'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error(`Request to external app timed out after ${timeoutMs}ms`))
    })
    req.on('error', reject)
    if (payload) req.end(payload)
    else req.end()
  })
}

export function formatAppMessage(appName: string, appId: string, text: string, contextLabel?: string): string {
  const safeName = sanitizeRemoteMetadata(appName, 80) || appId
  const safeCtx = contextLabel ? sanitizeRemoteMetadata(contextLabel, 128) : ''
  const header = safeCtx
    ? `[App: ${safeName} (${appId}) — ${safeCtx}]:`
    : `[App: ${safeName} (${appId})]:`
  return `${header}\n${text.trim()}`
}

function parseJsonSafe(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function normalizeActions(raw: unknown): AppActionDefinition[] {
  if (!Array.isArray(raw)) return []
  const actions: AppActionDefinition[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    if (typeof obj.name !== 'string' || !obj.name.trim()) continue
    actions.push({
      name: obj.name.trim(),
      ...(typeof obj.description === 'string' ? { description: obj.description } : {}),
      ...(obj.inputSchema && typeof obj.inputSchema === 'object' && !Array.isArray(obj.inputSchema)
        ? { inputSchema: obj.inputSchema as Record<string, unknown> }
        : {})
    })
  }
  return actions
}

export class AppEndpointService {
  /** Active local attachments indexed by appId. */
  private readonly byApp = new Map<string, Attachment>()
  /** Active local attachments indexed by sendToken. */
  private readonly byToken = new Map<string, Attachment>()
  /** Queued app messages for tabs that are still starting. */
  private readonly pending = new Map<string, { projectPath: string; messages: string[] }>()
  /** Active app-initiated compact operations indexed by tabId. */
  private readonly activeCompacts = new Map<string, ActiveCompact>()

  private readonly activity: AppActivitySource
  private readonly isAlive: (pid: number) => boolean
  private readonly request: AppHttpRequestFn
  private readonly compactWarnTimeoutMs: number
  private readonly compactExecutionTimeoutMs: number
  private readonly compactIdleSettleMs: number

  constructor(private readonly deps: AppEndpointDeps) {
    this.activity = deps.activity ?? tabActivity
    this.isAlive = deps.isAlive ?? defaultIsAlive
    this.request = deps.httpRequest ?? defaultAppHttpRequest
    this.compactWarnTimeoutMs = deps.compactWarnTimeoutMs ?? DEFAULT_COMPACT_WARN_TIMEOUT_MS
    this.compactExecutionTimeoutMs = deps.compactExecutionTimeoutMs ?? DEFAULT_COMPACT_EXECUTION_TIMEOUT_MS
    this.compactIdleSettleMs = deps.compactIdleSettleMs ?? DEFAULT_COMPACT_IDLE_SETTLE_MS
  }

  /** Subscribe to tab activity events for auto-detach, queue flush, status push, and compaction lifecycle. */
  attach(): () => void {
    const onIdle = (tabId: string): void => {
      void this.flush(tabId)
      this.pushStatusForTab(tabId, 'idle')
      void this.handleTabIdleForCompact(tabId)
    }
    const onBusy = (tabId: string): void => {
      this.pushStatusForTab(tabId, 'busy')
      const active = this.activeCompacts.get(tabId)
      if (active?.phase === 'compacting' && active.idleSettleTimer) {
        clearTimeout(active.idleSettleTimer)
        active.idleSettleTimer = null
      }
    }
    const onDraftCleared = (tabId: string): void => {
      void this.flush(tabId)
    }
    const onDraftChanged = (tabId: string, hasDraft: boolean): void => {
      if (!hasDraft) return
      const active = this.activeCompacts.get(tabId)
      if (
        active?.phase === 'warning' &&
        active.warningSubmitted &&
        !this.activity.isSingleBusyKeyDraft?.(tabId)
      ) {
        this.cancelScheduledCompact(tabId, 'user_draft', true)
      }
    }
    const onCompacted = (tabId: string, detectedSource: CompactionSource): void => {
      this.handleTabCompacted(tabId, detectedSource)
    }
    const onForget = (tabId: string): void => {
      this.clearActiveCompact(tabId)
      this.pending.delete(tabId)
      void this.detachTab(tabId, 'tab_closed')
    }
    this.activity.on('idle', onIdle)
    this.activity.on('busy', onBusy)
    this.activity.on('draft-cleared', onDraftCleared)
    this.activity.on('draft-changed', onDraftChanged)
    this.activity.on('compacted', onCompacted)
    this.activity.on('forget', onForget)
    return () => {
      this.activity.off('idle', onIdle)
      this.activity.off('busy', onBusy)
      this.activity.off('draft-cleared', onDraftCleared)
      this.activity.off('draft-changed', onDraftChanged)
      this.activity.off('compacted', onCompacted)
      this.activity.off('forget', onForget)
    }
  }

  /** List all live, healthy external app endpoints on this machine. */
  async listApps(callerProjectPath: string, callerTabId: string | null): Promise<AppEndpointInfo[]> {
    const manifests = readLiveManifests(this.deps.runtimeDir(), this.isAlive)
    if (manifests.length === 0) return []

    const settled = await Promise.allSettled(
      manifests.map(async (manifest): Promise<AppEndpointInfo | null> => {
        const health = await this.probeHealth(manifest)
        if (!health) return null

        const name = typeof health.name === 'string' && health.name.trim() ? health.name.trim() : manifest.name
        const description = typeof health.description === 'string' && health.description.trim()
          ? health.description.trim()
          : manifest.description
        const context = health.context !== undefined ? health.context : manifest.context

        const attachedBy = this.resolveAttachedBy(manifest.id, health, callerProjectPath, callerTabId)
        return {
          id: manifest.id,
          name,
          ...(description ? { description } : {}),
          ...(context !== undefined ? { context } : {}),
          status: attachedBy ? 'attached' : 'free',
          ...(attachedBy ? { attachedBy } : {})
        }
      })
    )

    const apps: AppEndpointInfo[] = []
    for (const entry of settled) {
      if (entry.status === 'fulfilled' && entry.value) apps.push(entry.value)
    }
    return apps
  }

  /** Attach an external app endpoint to the calling agent tab (idempotent for the current owner). */
  async attachApp(
    callerProjectPath: string,
    callerTabId: string | null,
    appId: string,
    force = false
  ): Promise<AppAttachResult> {
    if (!callerTabId) {
      throw new Error('app_attach must be called from a live AIDE terminal tab.')
    }
    const tabCtx = this.findLiveTab(callerProjectPath, callerTabId)
    if (!tabCtx) {
      throw new Error('Calling agent tab is not found in this AIDE instance.')
    }
    if (!isValidEndpointId(appId)) {
      throw new Error(`Invalid app id "${appId}".`)
    }
    const manifest = readManifestById(this.deps.runtimeDir(), appId, this.isAlive)
    if (!manifest) {
      throw new Error(`External app "${appId}" was not found or is no longer running. Call app_list to see available apps.`)
    }
    const health = await this.probeHealth(manifest)
    if (!health) {
      throw new Error(`External app "${appId}" did not respond to /aide/health.`)
    }

    const appName = typeof health.name === 'string' && health.name.trim() ? health.name.trim() : manifest.name
    const description = typeof health.description === 'string' && health.description.trim()
      ? health.description.trim()
      : manifest.description
    const context = health.context !== undefined ? health.context : manifest.context

    const existingLocal = this.byApp.get(appId)
    const isSameOwner = !!existingLocal
      && existingLocal.tabId === callerTabId
      && samePath(existingLocal.projectPath, callerProjectPath)

    let effectiveForce = force

    if (existingLocal && !isSameOwner) {
      if (!force) {
        throw new Error(
          `External app "${appId}" is already attached to "${existingLocal.agentTitle}" (${existingLocal.agentId}). ` +
          'Pass force: true to take over ownership.'
        )
      }
      // Detach previous local owner before re-attaching.
      this.removeAttachment(existingLocal)
      await this.sendDetachBestEffort(existingLocal, 'force_reattach', DETACH_TIMEOUT_MS)
    } else if (!existingLocal && health.attached) {
      const ownerPid = health.attached.aidePid
      const ownerAlive = typeof ownerPid === 'number' && ownerPid > 0 ? this.isAlive(ownerPid) : true
      if (!ownerAlive) {
        // Previous owning AIDE process died; cleanly take over.
        effectiveForce = true
      } else if (!force) {
        const who = health.attached.agent?.title || health.attached.agent?.id || 'another agent'
        throw new Error(
          `External app "${appId}" is already attached to ${who}. Pass force: true to take over ownership.`
        )
      }
    }

    const port = this.deps.localPort()
    if (port <= 0) {
      throw new Error('AIDE local server is not running.')
    }

    const sessionId = isSameOwner ? existingLocal.sessionId : randomUUID()
    const sendToken = isSameOwner ? existingLocal.sendToken : randomBytes(32).toString('hex')
    const sendUrl = `http://127.0.0.1:${port}/apps/send`
    const commandUrl = `http://127.0.0.1:${port}/apps/command`

    const nextAttachment: Attachment = {
      appId,
      appName,
      baseUrl: manifest.baseUrl,
      secret: manifest.secret,
      sessionId,
      sendToken,
      projectPath: tabCtx.projectPath,
      projectName: tabCtx.projectName,
      tabId: callerTabId,
      agentId: formatAgentId(tabCtx.projectPath, callerTabId),
      agentTitle: tabCtx.title,
      agentTool: tabCtx.toolName
    }

    // Register token before calling /aide/attach so an immediate callback from the app cannot race with 401.
    const previousAttachment = existingLocal && isSameOwner ? existingLocal : null
    this.setAttachment(nextAttachment)

    const status: 'idle' | 'busy' = this.activity.isIdle(callerTabId) ? 'idle' : 'busy'
    let res: { status: number; text: string }
    try {
      res = await this.request(
        manifest.baseUrl,
        manifest.secret,
        'POST',
        '/aide/attach',
        {
          sessionId,
          force: effectiveForce,
          aidePid: process.pid,
          agent: {
            id: nextAttachment.agentId,
            tabId: callerTabId,
            title: tabCtx.title,
            tool: tabCtx.toolName,
            toolId: tabCtx.toolId,
            project: tabCtx.projectName,
            projectPath: tabCtx.projectPath,
            status
          },
          callback: {
            sendUrl,
            commandUrl,
            sendToken
          }
        },
        ATTACH_TIMEOUT_MS
      )
    } catch (err) {
      this.rollbackAttachment(nextAttachment, previousAttachment)
      throw new Error(`Could not reach external app "${appId}": ${err instanceof Error ? err.message : String(err)}`)
    }

    const parsed = parseJsonSafe(res.text)
    if (res.status < 200 || res.status >= 300 || parsed?.ok === false) {
      this.rollbackAttachment(nextAttachment, previousAttachment)
      const errMsg = typeof parsed?.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : `App returned HTTP ${res.status}.`
      throw new Error(`External app "${appId}" rejected attach: ${errMsg}`)
    }

    const actions = normalizeActions(parsed?.actions)
    const instructions = typeof parsed?.instructions === 'string' && parsed.instructions.trim()
      ? parsed.instructions
      : undefined

    logEvent('app-endpoint-attached', { appId, tabId: callerTabId, sessionId, actions: actions.length })

    return {
      app: {
        id: appId,
        name: appName,
        ...(description ? { description } : {}),
        ...(context !== undefined ? { context } : {})
      },
      sessionId,
      ...(instructions ? { instructions } : {}),
      actions
    }
  }

  /** Invoke an action on an external app attached to the calling tab. */
  async callAction(
    callerProjectPath: string,
    callerTabId: string | null,
    action: string,
    args: Record<string, unknown> = {},
    appId?: string
  ): Promise<AppCallResult> {
    if (!callerTabId) {
      return { ok: false, error: 'app_call must be called from a live AIDE terminal tab.' }
    }
    const attachment = this.resolveOwnedAttachment(callerProjectPath, callerTabId, appId)
    if ('error' in attachment) {
      return { ok: false, error: attachment.error }
    }

    let res: { status: number; text: string }
    try {
      res = await this.request(
        attachment.baseUrl,
        attachment.secret,
        'POST',
        '/aide/call',
        {
          sessionId: attachment.sessionId,
          action,
          args
        },
        CALL_TIMEOUT_MS
      )
    } catch (err) {
      return {
        ok: false,
        error: `Failed to call "${action}" on "${attachment.appId}": ${err instanceof Error ? err.message : String(err)}`
      }
    }

    const parsed = parseJsonSafe(res.text)
    if (res.status < 200 || res.status >= 300) {
      const errMsg = typeof parsed?.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : `App returned HTTP ${res.status}.`
      return { ok: false, error: errMsg }
    }
    if (parsed && (parsed.ok === false || parsed.isError === true)) {
      const errMsg = typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : typeof parsed.result === 'string' && parsed.result.trim()
          ? parsed.result.trim()
          : 'App action failed.'
      return { ok: false, error: errMsg }
    }
    if (parsed && 'result' in parsed) {
      return { ok: true, result: parsed.result }
    }
    return { ok: true, result: parsed ?? res.text }
  }

  /** Detach an external app owned by the calling tab. */
  async detachApp(
    callerProjectPath: string,
    callerTabId: string | null,
    appId?: string
  ): Promise<AppDetachResult> {
    if (!callerTabId) {
      throw new Error('app_detach must be called from a live AIDE terminal tab.')
    }
    const attachment = this.resolveOwnedAttachment(callerProjectPath, callerTabId, appId)
    if ('error' in attachment) {
      throw new Error(attachment.error)
    }
    this.removeAttachment(attachment)
    await this.sendDetachBestEffort(attachment, 'detached', DETACH_TIMEOUT_MS)
    logEvent('app-endpoint-detached', { appId: attachment.appId, tabId: callerTabId, reason: 'detached' })
    return { ok: true, detached: attachment.appId }
  }

  /** Handle `POST /apps/send` from an attached external app. */
  async handleIncomingSend(authHeader: string | undefined, rawBody: string): Promise<AppIncomingSendResult> {
    const token = extractBearerToken(authHeader)
    if (!token) {
      return { httpStatus: 401, body: { ok: false, error: 'Missing Authorization Bearer token.' } }
    }
    const attachment = this.findAttachmentByToken(token)
    if (!attachment) {
      return { httpStatus: 401, body: { ok: false, error: 'Invalid or revoked token.' } }
    }

    const parsed = parseJsonSafe(rawBody)
    if (!parsed) {
      return { httpStatus: 400, body: { ok: false, error: 'Request body must be a JSON object.' } }
    }
    if (typeof parsed.text !== 'string') {
      return { httpStatus: 400, body: { ok: false, error: '"text" must be a string.' } }
    }
    if (parsed.text.length > MAX_INCOMING_TEXT_CHARS) {
      return { httpStatus: 400, body: { ok: false, error: `"text" exceeds maximum length of ${MAX_INCOMING_TEXT_CHARS} characters.` } }
    }
    const cleanText = sanitizeRemoteTerminalText(parsed.text)
    if (!cleanText.trim()) {
      return { httpStatus: 400, body: { ok: false, error: '"text" must not be empty.' } }
    }
    const contextLabel = typeof parsed.context === 'string' ? parsed.context : undefined

    const mgr = this.findManagerByPath(attachment.projectPath)
    if (!mgr || !mgr.getTabs().some((t) => t.tabId === attachment.tabId)) {
      this.removeAttachment(attachment)
      return { httpStatus: 410, body: { ok: false, status: 'failed', error: 'Attached agent tab is closed.' } }
    }

    if (this.activity.hasUserDraft(attachment.tabId)) {
      return {
        httpStatus: 409,
        body: {
          ok: false,
          status: 'rejected',
          error: 'The target tab has unsent text in its input box. Wait for the user to finish first.'
        }
      }
    }

    const formatted = formatAppMessage(attachment.appName, attachment.appId, cleanText, contextLabel)

    if (mgr.isTabReady(attachment.tabId)) {
      const sent = await mgr.submitText(attachment.tabId, formatted)
      if (!sent) {
        this.removeAttachment(attachment)
        return { httpStatus: 410, body: { ok: false, status: 'failed', error: 'Attached agent tab is closed.' } }
      }
      return { httpStatus: 200, body: { ok: true, status: 'delivered' } }
    }

    const existing = this.pending.get(attachment.tabId)
    if (existing) existing.messages.push(formatted)
    else this.pending.set(attachment.tabId, { projectPath: attachment.projectPath, messages: [formatted] })
    return {
      httpStatus: 202,
      body: {
        ok: true,
        status: 'queued',
        reason: 'Target agent tab is still starting; message is queued and will be delivered once ready.'
      }
    }
  }

  /** Handle `POST /apps/command` from an attached external app (whitelisted control commands). */
  async handleIncomingCommand(authHeader: string | undefined, rawBody: string): Promise<AppIncomingCommandResult> {
    const token = extractBearerToken(authHeader)
    if (!token) {
      return { httpStatus: 401, body: { ok: false, error: 'Missing Authorization Bearer token.' } }
    }
    const attachment = this.findAttachmentByToken(token)
    if (!attachment) {
      return { httpStatus: 401, body: { ok: false, error: 'Invalid or revoked token.' } }
    }

    const parsed = parseJsonSafe(rawBody)
    if (!parsed) {
      return { httpStatus: 400, body: { ok: false, error: 'Request body must be a JSON object.' } }
    }
    if (typeof parsed.command !== 'string' || !parsed.command.trim()) {
      return { httpStatus: 400, body: { ok: false, error: '"command" must be a non-empty string.' } }
    }
    const command = parsed.command.trim()
    if (command !== 'compact') {
      return {
        httpStatus: 400,
        body: { ok: false, error: `Unsupported command "${command}". Supported commands: compact.` }
      }
    }
    if (parsed.warnAgent !== undefined && typeof parsed.warnAgent !== 'boolean') {
      return { httpStatus: 400, body: { ok: false, command, error: '"warnAgent" must be a boolean.' } }
    }
    if (parsed.warnText !== undefined && typeof parsed.warnText !== 'string') {
      return { httpStatus: 400, body: { ok: false, command, error: '"warnText" must be a string.' } }
    }
    if (typeof parsed.warnText === 'string' && parsed.warnText.length > MAX_INCOMING_TEXT_CHARS) {
      return {
        httpStatus: 400,
        body: { ok: false, command, error: `"warnText" exceeds maximum length of ${MAX_INCOMING_TEXT_CHARS} characters.` }
      }
    }

    const mgr = this.findManagerByPath(attachment.projectPath)
    const tab = mgr?.getTabs().find((t) => t.tabId === attachment.tabId)
    if (!mgr || !tab) {
      this.removeAttachment(attachment)
      return { httpStatus: 410, body: { ok: false, command, status: 'failed', error: 'Attached agent tab is closed.' } }
    }

    const tool = mgr.getTabTool(attachment.tabId)
    const compactCmd = tool?.compactCommand?.()
    if (!compactCmd) {
      return {
        httpStatus: 501,
        body: {
          ok: false,
          command,
          status: 'unsupported',
          error: `CLI "${tab.toolName}" does not support the "compact" command.`
        }
      }
    }

    if (!mgr.isTabReady(attachment.tabId)) {
      return {
        httpStatus: 409,
        body: {
          ok: false,
          command,
          status: 'rejected',
          error: 'Attached agent tab is still starting. Retry once ready.'
        }
      }
    }

    if (this.activity.hasUserDraft(attachment.tabId)) {
      return {
        httpStatus: 409,
        body: {
          ok: false,
          command,
          status: 'rejected',
          error: 'The target tab has unsent text in its input box. Wait for the user to finish first.'
        }
      }
    }

    if (this.activeCompacts.has(attachment.tabId)) {
      return {
        httpStatus: 409,
        body: {
          ok: false,
          command,
          status: 'rejected',
          error: 'A compact operation is already in progress for this tab.'
        }
      }
    }

    const warnAgent = parsed.warnAgent === true
    if (!warnAgent) {
      const active = this.startCompactingPhase(attachment)
      const sent = await mgr.submitText(attachment.tabId, compactCmd)
      if (!sent) {
        if (this.activeCompacts.get(attachment.tabId) === active) this.clearActiveCompact(attachment.tabId)
        this.removeAttachment(attachment)
        return { httpStatus: 410, body: { ok: false, command, status: 'failed', error: 'Attached agent tab is closed.' } }
      }
      logEvent('app-endpoint-compact-started', { appId: attachment.appId, tabId: attachment.tabId, warnAgent: false })
      return {
        httpStatus: 200,
        body: { ok: true, command, status: 'delivered', phase: 'compacting' }
      }
    }

    const customWarn = typeof parsed.warnText === 'string' ? sanitizeRemoteTerminalText(parsed.warnText).trim() : ''
    const warnBody = customWarn || DEFAULT_COMPACT_WARN_TEXT
    const formattedWarn = formatAppMessage(attachment.appName, attachment.appId, warnBody, 'Compact Notice')

    const active: ActiveCompact = {
      tabId: attachment.tabId,
      appId: attachment.appId,
      sessionId: attachment.sessionId,
      projectPath: attachment.projectPath,
      phase: 'warning',
      warningSubmitted: false,
      warnTimer: null,
      execTimer: null,
      idleSettleTimer: null
    }
    active.warnTimer = setTimeout(() => {
      if (this.activeCompacts.get(attachment.tabId) === active) {
        this.cancelScheduledCompact(attachment.tabId, 'timeout', true)
      }
    }, this.compactWarnTimeoutMs)
    this.activeCompacts.set(attachment.tabId, active)

    const sent = await mgr.submitText(attachment.tabId, formattedWarn)
    if (!sent) {
      if (this.activeCompacts.get(attachment.tabId) === active) this.clearActiveCompact(attachment.tabId)
      this.removeAttachment(attachment)
      return { httpStatus: 410, body: { ok: false, command, status: 'failed', error: 'Attached agent tab is closed.' } }
    }
    if (this.activeCompacts.get(attachment.tabId) === active) {
      active.warningSubmitted = true
    }
    logEvent('app-endpoint-compact-started', { appId: attachment.appId, tabId: attachment.tabId, warnAgent: true })
    return {
      httpStatus: 202,
      body: { ok: true, command, status: 'scheduled', phase: 'warning' }
    }
  }

  /** Detach all apps attached to a specific tab (called on tab close). */
  async detachTab(tabId: string, reason: DetachReason = 'tab_closed'): Promise<void> {
    const owned = [...this.byApp.values()].filter((a) => a.tabId === tabId)
    if (owned.length === 0) return
    for (const a of owned) this.removeAttachment(a)
    await Promise.allSettled(owned.map((a) => this.sendDetachBestEffort(a, reason, DETACH_TIMEOUT_MS)))
  }

  /** Detach all apps attached to any tab in a project (called when project closes). */
  async detachProject(projectPath: string): Promise<void> {
    const owned = [...this.byApp.values()].filter((a) => samePath(a.projectPath, projectPath))
    if (owned.length === 0) return
    for (const a of owned) {
      this.pending.delete(a.tabId)
      this.removeAttachment(a)
    }
    await Promise.allSettled(owned.map((a) => this.sendDetachBestEffort(a, 'tab_closed', DETACH_TIMEOUT_MS)))
  }

  /** Detach all active apps cleanly on AIDE shutdown. */
  async shutdown(): Promise<void> {
    for (const tabId of [...this.activeCompacts.keys()]) {
      this.clearActiveCompact(tabId)
    }
    const all = [...this.byApp.values()]
    this.byApp.clear()
    this.byToken.clear()
    this.pending.clear()
    if (all.length === 0) return
    await Promise.allSettled(all.map((a) => this.sendDetachBestEffort(a, 'aide_shutdown', SHUTDOWN_DETACH_TIMEOUT_MS)))
  }

  private async probeHealth(manifest: AppManifest): Promise<HealthResponse | null> {
    try {
      const res = await this.request(manifest.baseUrl, manifest.secret, 'GET', '/aide/health', undefined, HEALTH_TIMEOUT_MS)
      if (res.status < 200 || res.status >= 300) return null
      const parsed = parseJsonSafe(res.text)
      if (!parsed || parsed.ok === false) return null
      return parsed as unknown as HealthResponse
    } catch {
      return null
    }
  }

  private resolveAttachedBy(
    appId: string,
    health: HealthResponse,
    callerProjectPath: string,
    callerTabId: string | null
  ): AppAttachedBy | undefined {
    const local = this.byApp.get(appId)
    if (local) {
      return {
        id: local.agentId,
        title: local.agentTitle,
        tool: local.agentTool,
        project: local.projectName,
        isSelf: !!callerTabId && local.tabId === callerTabId && samePath(local.projectPath, callerProjectPath)
      }
    }
    if (health.attached && typeof health.attached === 'object') {
      const ownerPid = health.attached.aidePid
      if (typeof ownerPid === 'number' && ownerPid > 0 && !this.isAlive(ownerPid)) {
        return undefined
      }
      const ag = health.attached.agent
      return {
        id: typeof ag?.id === 'string' ? ag.id : 'unknown',
        title: typeof ag?.title === 'string' ? ag.title : 'External session',
        tool: typeof ag?.tool === 'string' ? ag.tool : 'unknown',
        project: typeof ag?.project === 'string' ? ag.project : 'unknown',
        isSelf: false
      }
    }
    return undefined
  }

  private resolveOwnedAttachment(
    callerProjectPath: string,
    callerTabId: string,
    appId?: string
  ): Attachment | { error: string } {
    const owned = [...this.byApp.values()].filter(
      (a) => a.tabId === callerTabId && samePath(a.projectPath, callerProjectPath)
    )
    if (appId !== undefined && appId.trim()) {
      const target = owned.find((a) => a.appId === appId.trim())
      if (!target) {
        return {
          error: `External app "${appId.trim()}" is not attached to this tab. Call app_attach(id: "${appId.trim()}") first.`
        }
      }
      return target
    }
    if (owned.length === 0) {
      return { error: 'No external app is attached to this tab. Call app_list and app_attach first.' }
    }
    if (owned.length > 1) {
      const ids = owned.map((a) => a.appId).join(', ')
      return { error: `Multiple external apps are attached to this tab (${ids}). Specify "appId".` }
    }
    return owned[0]
  }

  private setAttachment(attachment: Attachment): void {
    const prev = this.byApp.get(attachment.appId)
    if (prev) this.byToken.delete(prev.sendToken)
    this.byApp.set(attachment.appId, attachment)
    this.byToken.set(attachment.sendToken, attachment)
  }

  private removeAttachment(attachment: Attachment): void {
    const active = this.activeCompacts.get(attachment.tabId)
    if (active && active.sessionId === attachment.sessionId && active.phase === 'warning') {
      this.clearActiveCompact(attachment.tabId)
    }
    if (this.byApp.get(attachment.appId) === attachment) {
      this.byApp.delete(attachment.appId)
    }
    this.byToken.delete(attachment.sendToken)
  }

  private rollbackAttachment(attempted: Attachment, previous: Attachment | null): void {
    this.removeAttachment(attempted)
    if (previous) this.setAttachment(previous)
  }

  private findAttachmentByToken(token: string): Attachment | null {
    const given = Buffer.from(token, 'utf8')
    let matched: Attachment | null = null
    for (const [storedToken, attachment] of this.byToken.entries()) {
      const expected = Buffer.from(storedToken, 'utf8')
      if (given.length === expected.length && timingSafeEqual(given, expected)) {
        matched = attachment
      }
    }
    return matched
  }

  private pushStatusForTab(tabId: string, status: 'idle' | 'busy'): void {
    const owned = [...this.byApp.values()].filter((a) => a.tabId === tabId)
    if (owned.length === 0) return
    const hasUserDraft = this.activity.hasUserDraft(tabId)
    for (const attachment of owned) {
      void this.request(
        attachment.baseUrl,
        attachment.secret,
        'POST',
        '/aide/status',
        { sessionId: attachment.sessionId, status, hasUserDraft },
        STATUS_TIMEOUT_MS
      ).catch(() => {
        // Optional endpoint on the app side: ignore 404/network errors silently.
      })
    }
  }

  private pushEventToAttachment(attachment: Attachment, payload: Record<string, unknown>): void {
    void this.request(
      attachment.baseUrl,
      attachment.secret,
      'POST',
      '/aide/event',
      { sessionId: attachment.sessionId, ...payload },
      EVENT_TIMEOUT_MS
    ).catch(() => {
      // Optional endpoint on the app side: ignore 404/network errors silently.
    })
  }

  private startCompactingPhase(attachment: Attachment): ActiveCompact {
    const active: ActiveCompact = {
      tabId: attachment.tabId,
      appId: attachment.appId,
      sessionId: attachment.sessionId,
      projectPath: attachment.projectPath,
      phase: 'compacting',
      warningSubmitted: true,
      warnTimer: null,
      execTimer: null,
      idleSettleTimer: null
    }
    active.execTimer = setTimeout(() => {
      if (this.activeCompacts.get(attachment.tabId) === active) {
        this.clearActiveCompact(attachment.tabId)
      }
    }, this.compactExecutionTimeoutMs)
    this.activeCompacts.set(attachment.tabId, active)
    return active
  }

  private clearActiveCompact(tabId: string): ActiveCompact | undefined {
    const active = this.activeCompacts.get(tabId)
    if (!active) return undefined
    if (active.warnTimer) clearTimeout(active.warnTimer)
    if (active.execTimer) clearTimeout(active.execTimer)
    if (active.idleSettleTimer) clearTimeout(active.idleSettleTimer)
    this.activeCompacts.delete(tabId)
    return active
  }

  private cancelScheduledCompact(tabId: string, reason: CompactCancelReason, notifyApp: boolean): void {
    const active = this.clearActiveCompact(tabId)
    if (!active) return
    logEvent('app-endpoint-compact-cancelled', { appId: active.appId, tabId, phase: active.phase, reason })
    if (!notifyApp) return
    const attachment = this.byApp.get(active.appId)
    if (attachment && attachment.sessionId === active.sessionId) {
      this.pushEventToAttachment(attachment, {
        event: 'compact_cancelled',
        reason,
        timestamp: new Date().toISOString()
      })
    }
  }

  private async handleTabIdleForCompact(tabId: string): Promise<void> {
    const active = this.activeCompacts.get(tabId)
    if (!active) return

    if (active.phase === 'warning') {
      if (!active.warningSubmitted) return
      if (this.activity.hasUserDraft(tabId)) {
        this.cancelScheduledCompact(tabId, 'user_draft', true)
        return
      }
      const mgr = this.findManagerByPath(active.projectPath)
      if (!mgr || !mgr.getTabs().some((t) => t.tabId === tabId)) {
        this.clearActiveCompact(tabId)
        return
      }
      const compactCmd = mgr.getTabTool(tabId)?.compactCommand?.()
      if (!compactCmd) {
        this.cancelScheduledCompact(tabId, 'unsupported', true)
        return
      }

      if (active.warnTimer) {
        clearTimeout(active.warnTimer)
        active.warnTimer = null
      }
      active.phase = 'compacting'
      active.execTimer = setTimeout(() => {
        if (this.activeCompacts.get(tabId) === active) {
          this.clearActiveCompact(tabId)
        }
      }, this.compactExecutionTimeoutMs)

      try {
        const sent = await mgr.submitText(tabId, compactCmd)
        if (!sent && this.activeCompacts.get(tabId) === active) {
          this.clearActiveCompact(tabId)
        }
      } catch (err) {
        logEvent('app-endpoint-compact-submit-failed', { tabId, message: err instanceof Error ? err.message : String(err) }, 'warn')
        if (this.activeCompacts.get(tabId) === active) {
          this.clearActiveCompact(tabId)
        }
      }
      return
    }

    // phase === 'compacting': if the CLI returned to idle without emitting a compacted
    // signal (e.g. user cancelled /compact or conversation had nothing to compact),
    // release the in-progress lock after a brief settle window without sending a false event.
    if (active.idleSettleTimer) clearTimeout(active.idleSettleTimer)
    active.idleSettleTimer = setTimeout(() => {
      if (this.activeCompacts.get(tabId) === active) {
        this.clearActiveCompact(tabId)
      }
    }, this.compactIdleSettleMs)
  }

  private handleTabCompacted(tabId: string, detectedSource: CompactionSource): void {
    const active = this.activeCompacts.get(tabId)
    let source: CompactionSource = detectedSource
    if (active) {
      if (active.phase === 'compacting') {
        source = 'app'
      }
      // Whether phase was 'compacting' (expected completion) or 'warning' (auto/manual
      // compaction preempted phase 2), clear the pending compact state so we never double-compact.
      this.clearActiveCompact(tabId)
    }

    const owned = [...this.byApp.values()].filter((a) => a.tabId === tabId)
    if (owned.length === 0) return

    const timestamp = new Date().toISOString()
    logEvent('app-endpoint-compacted', { tabId, source, apps: owned.length })
    for (const attachment of owned) {
      this.pushEventToAttachment(attachment, {
        event: 'compacted',
        source,
        timestamp
      })
    }
  }

  private async sendDetachBestEffort(attachment: Attachment, reason: DetachReason, timeoutMs: number): Promise<void> {
    try {
      await this.request(
        attachment.baseUrl,
        attachment.secret,
        'POST',
        '/aide/detach',
        { sessionId: attachment.sessionId, reason },
        timeoutMs
      )
    } catch {
      // Best-effort notification: local token is already revoked.
    }
  }

  private async flush(tabId: string): Promise<void> {
    const entry = this.pending.get(tabId)
    if (!entry || entry.messages.length === 0) return
    if (this.activity.hasUserDraft(tabId)) return

    const mgr = this.findManagerByPath(entry.projectPath)
    if (!mgr || !mgr.getTabs().some((t) => t.tabId === tabId)) {
      this.pending.delete(tabId)
      return
    }
    if (!mgr.isTabReady(tabId)) return

    const batch = entry.messages.splice(0)
    this.pending.delete(tabId)
    try {
      await mgr.submitText(tabId, batch.join('\n\n'))
    } catch (err) {
      logEvent('app-message-flush-failed', { tabId, message: err instanceof Error ? err.message : String(err) }, 'warn')
    }
  }

  private findManagerByPath(projectPath: string): AgentPtyManager | null {
    for (const mgr of this.deps.managers()) {
      if (samePath(mgr.getProjectPath(), projectPath)) return mgr
    }
    return null
  }

  private findLiveTab(projectPath: string, tabId: string): {
    projectPath: string
    projectName: string
    toolId: string
    toolName: string
    title: string
  } | null {
    const mgr = this.findManagerByPath(projectPath)
    if (!mgr) return null
    const tab = mgr.getTabs().find((t) => t.tabId === tabId)
    if (!tab || tab.toolId === 'plain-shell') return null
    const actualProjectPath = mgr.getProjectPath()
    return {
      projectPath: actualProjectPath,
      projectName: basename(actualProjectPath) || actualProjectPath,
      toolId: tab.toolId,
      toolName: tab.toolName,
      title: tab.title?.trim() || tab.toolName
    }
  }
}

function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match && match[1].trim() ? match[1].trim() : null
}
