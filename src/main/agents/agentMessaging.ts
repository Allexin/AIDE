import http from 'http'
import { hostname } from 'os'
import { basename } from 'path'
import { logEvent } from '../diagnostics'
import { readProjectIsolationFlag } from '../config/projectIsolation'
import type { CliTool, AgentDeliverOutcome, AgentDeliverSender } from '../pty/cliTools/types'
import type { SessionTabInfo } from '../pty/ptyManager'
import { tabActivity } from '../pty/tabActivity'
import { listProjectRuntimes, projectRuntimeKey, type ProjectRuntime } from '../pipeline/server/runtimeFiles'
import { isValidPeerName, type OutboundPeer, type PeerStore } from '../remote/peerStore'
import {
  isValidRemoteAgentRecord,
  listRemotePeerAgents,
  sendRemotePeerMessage,
  type RemotePeerSendRequest
} from '../remote/peerClient'

/**
 * Inter-agent messaging across interactive CLI tabs in the current project,
 * across all open AIDE windows / processes on this machine, and across paired
 * remote AIDE peers on other machines.
 *
 * Local cross-process discovery reuses `<runtimeDir>/projects/*.json` written
 * by `PipelineServer`. Remote peers are configured in `remote-peers.json` and
 * queried over HTTP with Bearer authentication. Delivery calls
 * `CliTool.deliverMessage` when provided, otherwise falls back to PTY bracketed
 * paste (`PtyManager.submitText`), refusing when the user has unsent text in
 * the target tab's input box and queuing until idle when busy.
 */

export type AgentStatus = 'idle' | 'busy' | 'starting'

export interface AgentInfo {
  /** Globally unique address: `<projectKey>:<tabId>` locally, or `@<peerName>:<projectKey>:<tabId>` for remote peers. */
  id: string
  tabId: string
  projectPath: string
  projectName: string
  sameProject: boolean
  toolId: string
  toolName: string
  title: string
  status: AgentStatus
  hasUserDraft: boolean
  isSelf: boolean
  /** Paired remote peer name; absent for agents running on this machine. */
  host?: string
}

export interface UnreachablePeer {
  name: string
  error: string
}

export interface AgentListResult {
  agents: AgentInfo[]
  unreachablePeers: UnreachablePeer[]
}

export interface AgentSendResult {
  status: AgentDeliverOutcome['status']
  to: string
  reason?: string
}

export interface AgentDeliverRequest {
  targetProjectPath: string
  tabId: string
  from: AgentDeliverSender
  message: string
}

/** Minimal slice of PtyManager needed by AgentMessagingService (easy to fake in tests). */
export interface AgentPtyManager {
  getProjectPath(): string
  isIsolated?(): boolean
  getTabs(): SessionTabInfo[]
  getTabTool(tabId: string): CliTool | null
  isTabReady(tabId: string): boolean
  submitText(tabId: string, text: string): Promise<boolean>
}

export interface AgentActivitySource {
  isIdle(tabId: string): boolean
  hasUserDraft(tabId: string): boolean
  on(event: 'idle' | 'forget' | 'draft-cleared', listener: (tabId: string) => void): unknown
  off(event: 'idle' | 'forget' | 'draft-cleared', listener: (tabId: string) => void): unknown
}

export interface AgentMessagingDeps {
  managers: () => Iterable<AgentPtyManager>
  agentsEnabled: (projectPath: string) => boolean
  /** Optional isolation predicate; defaults to checking `mgr.isIsolated()` or `.aide/project.json`. */
  isProjectIsolated?: (projectPath: string) => boolean
  runtimeDir: () => string
  localPort?: () => number
  activity?: AgentActivitySource
  isAlive?: (pid: number) => boolean
  fetchRemoteAgents?: (runtime: ProjectRuntime) => Promise<AgentInfo[]>
  sendRemoteMessage?: (runtime: ProjectRuntime, req: AgentDeliverRequest) => Promise<AgentSendResult>
  /** Peer store used to look up configured outbound remote peers. */
  peerStore?: PeerStore
  /** Optional override for listing outbound remote peers (useful in unit tests). */
  listOutboundPeers?: () => OutboundPeer[]
  /** Optional override for fetching agents from a remote peer over HTTP. */
  fetchRemotePeerAgents?: (peer: OutboundPeer) => Promise<AgentInfo[]>
  /** Optional override for sending a message to a remote peer over HTTP. */
  sendRemotePeerMessage?: (peer: OutboundPeer, req: RemotePeerSendRequest) => Promise<AgentSendResult>
  /** Optional override for this machine's hostname (defaults to `os.hostname()`). */
  localHostname?: () => string
}

const PEER_TIMEOUT_MS = 3000
const MAX_MESSAGE_CHARS = 64 * 1024
const MAX_REMOTE_META_CHARS = 128

// Matches ANSI/VT escape sequences (OSC, CSI including bracketed-paste markers,
// DCS/SOS/PM/APC, and 2-byte ESC sequences) in both 7-bit and 8-bit forms.
// eslint-disable-next-line no-control-regex
const TERMINAL_ESCAPE_RE = /(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x9d[^\x07\x9c]*(?:\x07|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?|\x1b[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g
// eslint-disable-next-line no-control-regex
const SINGLELINE_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g

/**
 * Strip terminal escape sequences and C0/C1/DEL control characters from remote
 * message text before it can reach a PTY bracketed paste. Normalizes CR/CRLF
 * to LF and keeps only printable text, LF, and TAB.
 */
export function sanitizeRemoteTerminalText(text: string): string {
  return text
    .replace(TERMINAL_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(MULTILINE_CONTROL_RE, '')
}

/**
 * Strip terminal escape sequences, line breaks, and all control characters from
 * single-line remote sender metadata fields (`title`, `toolName`, `projectName`, `id`, `host`).
 */
export function sanitizeRemoteMetadata(value: string, maxChars = MAX_REMOTE_META_CHARS): string {
  return value
    .replace(TERMINAL_ESCAPE_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(SINGLELINE_CONTROL_RE, '')
    .trim()
    .slice(0, maxChars)
}

function sanitizeRemoteSender(from: AgentDeliverSender): AgentDeliverSender {
  const safeHost = from.host ? sanitizeRemoteMetadata(from.host, 64) : undefined
  const safeReplyTo = from.replyTo ? sanitizeRemoteMetadata(from.replyTo, 192) : undefined
  return {
    id: sanitizeRemoteMetadata(from.id, MAX_REMOTE_META_CHARS) || 'remote',
    projectName: sanitizeRemoteMetadata(from.projectName, MAX_REMOTE_META_CHARS) || 'remote',
    projectPath: from.projectPath,
    tabId: from.tabId ? (sanitizeRemoteMetadata(from.tabId, MAX_REMOTE_META_CHARS) || null) : null,
    toolId: from.toolId ? (sanitizeRemoteMetadata(from.toolId, 64) || null) : null,
    toolName: from.toolName ? (sanitizeRemoteMetadata(from.toolName, 64) || null) : null,
    title: from.title ? (sanitizeRemoteMetadata(from.title, MAX_REMOTE_META_CHARS) || null) : null,
    ...(safeHost ? { host: safeHost } : {}),
    ...(safeReplyTo ? { replyTo: safeReplyTo } : {})
  }
}

function defaultIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function formatAgentId(projectPath: string, tabId: string): string {
  return `${projectRuntimeKey(projectPath)}:${tabId}`
}

export function parseAgentTarget(to: string, callerProjectPath: string): { peer?: string; projectKey: string; tabId: string } | null {
  const trimmed = to.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('@')) {
    const rest = trimmed.slice(1)
    const firstColon = rest.indexOf(':')
    if (firstColon === -1) return null
    const peer = rest.slice(0, firstColon).trim()
    const afterPeer = rest.slice(firstColon + 1)
    const secondColon = afterPeer.indexOf(':')
    if (secondColon === -1) return null
    const projectKey = afterPeer.slice(0, secondColon).trim()
    const tabId = afterPeer.slice(secondColon + 1).trim()
    if (!peer || !isValidPeerName(peer) || !projectKey || !tabId) return null
    return { peer, projectKey, tabId }
  }
  const colon = trimmed.indexOf(':')
  if (colon !== -1) {
    const projectKey = trimmed.slice(0, colon).trim()
    const tabId = trimmed.slice(colon + 1).trim()
    if (!projectKey || !tabId) return null
    return { projectKey, tabId }
  }
  return { projectKey: projectRuntimeKey(callerProjectPath), tabId: trimmed }
}

export function formatAgentMessage(from: AgentDeliverSender, message: string): string {
  const who = from.title ? `"${from.title}"` : (from.toolName ?? 'agent')
  const meta = [
    from.toolName,
    from.host ? `host: ${from.host}` : null,
    `project: ${from.projectName}`,
    `from: ${from.id}`
  ].filter(Boolean).join(', ')

  let replyNote: string
  if (from.host) {
    if (from.replyTo) {
      replyNote = `Sent from remote host "${from.host}". To reply, use AIDE MCP agent_send with to="${from.replyTo}". If this message does not require a reply, do not reply.`
    } else {
      replyNote = `Sent from remote host "${from.host}". To reply, call agent_list(scope: "all") to check if this host is paired as a remote peer. If this message does not require a reply, do not reply.`
    }
  } else if (from.tabId) {
    replyNote = `To reply, use AIDE MCP agent_send with to="${from.id}". If this message does not require a reply, do not reply.`
  } else {
    replyNote = 'If this message does not require a reply, do not reply.'
  }

  return `[Message from agent ${who} (${meta})]:\n${message.trim()}\n(${replyNote})`
}

function peerRequest(
  runtime: ProjectRuntime,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const headers: Record<string, string | number> = {
      'x-aide-token': runtime.token,
      'x-aide-project': runtime.projectPath
    }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = payload.length
    }
    const req = http.request({ host: '127.0.0.1', port: runtime.port, path, method, headers, timeout: PEER_TIMEOUT_MS }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
    })
    req.on('timeout', () => { req.destroy(new Error('Peer request timed out')) })
    req.on('error', reject)
    if (payload) req.end(payload)
    else req.end()
  })
}

async function defaultFetchRemoteAgents(runtime: ProjectRuntime): Promise<AgentInfo[]> {
  const res = await peerRequest(runtime, 'GET', '/agents')
  if (res.status !== 200) return []
  const parsed = JSON.parse(res.text) as { agents?: AgentInfo[] }
  return Array.isArray(parsed.agents) ? parsed.agents : []
}

async function defaultSendRemoteMessage(runtime: ProjectRuntime, req: AgentDeliverRequest): Promise<AgentSendResult> {
  const res = await peerRequest(runtime, 'POST', '/agents/message', req)
  if (res.status === 200) {
    return JSON.parse(res.text) as AgentSendResult
  }
  return { status: 'failed', to: formatAgentId(req.targetProjectPath, req.tabId), reason: `Target AIDE instance returned HTTP ${res.status}.` }
}

export class AgentMessagingService {
  private readonly pending = new Map<string, { projectPath: string; messages: string[] }>()
  private readonly activity: AgentActivitySource
  private readonly isAlive: (pid: number) => boolean
  private readonly fetchRemote: (runtime: ProjectRuntime) => Promise<AgentInfo[]>
  private readonly sendRemote: (runtime: ProjectRuntime, req: AgentDeliverRequest) => Promise<AgentSendResult>
  private readonly fetchPeerAgents: (peer: OutboundPeer) => Promise<AgentInfo[]>
  private readonly sendPeerMsg: (peer: OutboundPeer, req: RemotePeerSendRequest) => Promise<AgentSendResult>
  private readonly localHostName: () => string

  constructor(private readonly deps: AgentMessagingDeps) {
    this.activity = deps.activity ?? tabActivity
    this.isAlive = deps.isAlive ?? defaultIsAlive
    this.fetchRemote = deps.fetchRemoteAgents ?? defaultFetchRemoteAgents
    this.sendRemote = deps.sendRemoteMessage ?? defaultSendRemoteMessage
    this.fetchPeerAgents = deps.fetchRemotePeerAgents ?? listRemotePeerAgents
    this.sendPeerMsg = deps.sendRemotePeerMessage ?? sendRemotePeerMessage
    this.localHostName = deps.localHostname ?? hostname
  }

  /** Subscribe to tab ready/idle, draft-cleared, and close events so queued messages flush automatically. */
  attach(): () => void {
    const onFlush = (tabId: string): void => { void this.flush(tabId) }
    const onForget = (tabId: string): void => { this.pending.delete(tabId) }
    this.activity.on('idle', onFlush)
    this.activity.on('draft-cleared', onFlush)
    this.activity.on('forget', onForget)
    return () => {
      this.activity.off('idle', onFlush)
      this.activity.off('draft-cleared', onFlush)
      this.activity.off('forget', onForget)
    }
  }

  private isProjectIsolated(projectPath: string, mgr?: AgentPtyManager | null): boolean {
    if (this.deps.isProjectIsolated) return this.deps.isProjectIsolated(projectPath)
    const targetMgr = mgr ?? this.findLocalManagerByPath(projectPath)
    if (targetMgr?.isIsolated) return targetMgr.isIsolated()
    return readProjectIsolationFlag(projectPath)
  }

  /**
   * List agent tabs open in this AIDE process.
   * - Cross-project / peer callers (`callerProjectPath === undefined`, used by `GET /agents`
   *   and `GET /api/peers/agents`) never see isolated projects (REQ-9).
   * - Callers inside an isolated project only see their own project's agents.
   * - Callers inside a standard project see standard projects and never isolated projects.
   */
  listLocal(callerProjectPath?: string, callerTabId?: string | null): AgentInfo[] {
    const result: AgentInfo[] = []
    const callerIsolated = callerProjectPath !== undefined ? this.isProjectIsolated(callerProjectPath) : false
    for (const mgr of this.deps.managers()) {
      const projectPath = mgr.getProjectPath()
      if (!this.deps.agentsEnabled(projectPath)) continue
      const isSame = callerProjectPath !== undefined && samePath(projectPath, callerProjectPath)
      const projectIsolated = this.isProjectIsolated(projectPath, mgr)
      if (callerProjectPath === undefined) {
        if (projectIsolated) continue
      } else if (callerIsolated) {
        if (!isSame) continue
      } else if (projectIsolated) {
        continue
      }
      const projectName = basename(projectPath) || projectPath
      for (const tab of mgr.getTabs()) {
        if (tab.toolId === 'plain-shell') continue
        const ready = mgr.isTabReady(tab.tabId)
        const status: AgentStatus = !ready ? 'starting' : this.activity.isIdle(tab.tabId) ? 'idle' : 'busy'
        result.push({
          id: formatAgentId(projectPath, tab.tabId),
          tabId: tab.tabId,
          projectPath,
          projectName,
          sameProject: isSame,
          toolId: tab.toolId,
          toolName: tab.toolName,
          title: tab.title?.trim() || tab.toolName,
          status,
          hasUserDraft: this.activity.hasUserDraft(tab.tabId),
          isSelf: isSame && !!callerTabId && tab.tabId === callerTabId
        })
      }
    }
    return result
  }

  /**
   * List all agents across every open AIDE window/process on THIS machine only.
   * Never queries outbound remote peers (used by `GET /api/peers/agents` to prevent loops).
   */
  async listMachineAgents(callerProjectPath?: string, callerTabId?: string | null): Promise<AgentInfo[]> {
    const local = this.listLocal(callerProjectPath, callerTabId)
    if (callerProjectPath !== undefined && this.isProjectIsolated(callerProjectPath)) {
      return local
    }
    const localPeers = await this.fetchLocalProcessPeers()
    return [...local, ...localPeers]
  }

  /**
   * List agents for an MCP caller (`scope`: 'project' by default, or 'all' across
   * all open AIDE windows on this machine plus configured outbound remote peers).
   * Isolated projects stay scoped to their own project and are excluded from
   * cross-project `scope: 'all'` discovery (REQ-9).
   * Returns unreachable remote peers separately without failing the call.
   */
  async listAgentsWithPeers(
    callerProjectPath: string,
    callerTabId: string | null,
    scope: 'project' | 'all' = 'project'
  ): Promise<AgentListResult> {
    const local = this.listLocal(callerProjectPath, callerTabId)
    if (scope === 'project' || this.isProjectIsolated(callerProjectPath)) {
      return { agents: local.filter((agent) => agent.sameProject), unreachablePeers: [] }
    }

    const outboundPeers = this.getOutboundPeers()
    const [localPeers, remoteResult] = await Promise.all([
      this.fetchLocalProcessPeers(),
      this.fetchOutboundPeerAgents(outboundPeers)
    ])

    return {
      agents: [...local, ...localPeers, ...remoteResult.agents],
      unreachablePeers: remoteResult.unreachablePeers
    }
  }

  /** List agents for an MCP caller (`scope`: 'project' by default, or 'all' across the machine and peers). */
  async listAgents(callerProjectPath: string, callerTabId: string | null, scope: 'project' | 'all' = 'project'): Promise<AgentInfo[]> {
    const { agents } = await this.listAgentsWithPeers(callerProjectPath, callerTabId, scope)
    return agents
  }

  /** Send a message from an MCP caller to a local, cross-process, or paired remote-peer agent tab. */
  async sendMessage(
    callerProjectPath: string,
    callerTabId: string | null,
    to: string,
    message: string
  ): Promise<AgentSendResult> {
    if (!message.trim()) {
      return { status: 'rejected', to, reason: 'Message must not be empty.' }
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      return { status: 'rejected', to, reason: `Message is too long (maximum ${MAX_MESSAGE_CHARS} characters).` }
    }
    const target = parseAgentTarget(to, callerProjectPath)
    if (!target) {
      return { status: 'rejected', to, reason: 'Invalid target agent id.' }
    }

    if (this.isProjectIsolated(callerProjectPath)) {
      if (target.peer || target.projectKey !== projectRuntimeKey(callerProjectPath)) {
        return {
          status: 'rejected',
          to,
          reason: 'Cross-project agent messaging is disabled for Isolated projects.'
        }
      }
    }

    const from = this.describeSender(callerProjectPath, callerTabId)

    if (target.peer) {
      return this.sendToRemotePeer(target.peer, `${target.projectKey}:${target.tabId}`, to, from, message)
    }

    return this.routeOnLocalMachine(target.projectKey, target.tabId, to, from, message)
  }

  /**
   * Deliver an incoming message from a paired remote peer (`POST /api/peers/send`).
   * Routes only to local AIDE processes on this machine (never forwards to another remote peer).
   */
  async deliverFromRemotePeer(
    req: RemotePeerSendRequest,
    authenticatedPeerName: string
  ): Promise<AgentSendResult> {
    const rawTarget = req.target
    if (req.message.length > MAX_MESSAGE_CHARS) {
      return { status: 'rejected', to: rawTarget, reason: `Message is too long (maximum ${MAX_MESSAGE_CHARS} characters).` }
    }
    const cleanMessage = sanitizeRemoteTerminalText(req.message)
    if (!cleanMessage.trim()) {
      return { status: 'rejected', to: rawTarget, reason: 'Message must not be empty.' }
    }

    const trimmedTarget = rawTarget.trim()
    if (!trimmedTarget) {
      return { status: 'rejected', to: rawTarget, reason: 'Invalid target agent id.' }
    }
    if (trimmedTarget.startsWith('@')) {
      return { status: 'rejected', to: rawTarget, reason: 'Forwarding remote peer messages to another remote peer is not allowed.' }
    }

    const colon = trimmedTarget.indexOf(':')
    if (colon === -1) {
      return { status: 'rejected', to: rawTarget, reason: 'Invalid target agent id.' }
    }
    const projectKey = trimmedTarget.slice(0, colon).trim()
    const tabId = trimmedTarget.slice(colon + 1).trim()
    if (!projectKey || !tabId) {
      return { status: 'rejected', to: rawTarget, reason: 'Invalid target agent id.' }
    }

    // Do not match client-supplied inbound names or sender-supplied hostnames
    // against outbound peer aliases to fabricate `@<outboundAlias>:` reply targets;
    // display the sender's hostname/metadata cleanly and let the agent look up
    // any paired peer via `agent_list(scope: "all")`.
    const remoteHost = sanitizeRemoteMetadata(req.from.host ?? '', 64)
      || sanitizeRemoteMetadata(authenticatedPeerName, 64)
      || 'remote'
    const senderId = sanitizeRemoteMetadata(req.from.id, MAX_REMOTE_META_CHARS) || 'remote'
    const senderColon = senderId.indexOf(':')

    const from: AgentDeliverSender = {
      id: senderId,
      projectName: sanitizeRemoteMetadata(req.from.projectName ?? '', MAX_REMOTE_META_CHARS) || 'remote',
      projectPath: '',
      tabId: senderColon !== -1 ? senderId.slice(senderColon + 1).trim() || null : null,
      toolId: null,
      toolName: req.from.toolName ? (sanitizeRemoteMetadata(req.from.toolName, 64) || null) : null,
      title: req.from.title ? (sanitizeRemoteMetadata(req.from.title, MAX_REMOTE_META_CHARS) || null) : null,
      host: remoteHost
    }

    return this.routeOnLocalMachine(projectKey, tabId, trimmedTarget, from, cleanMessage)
  }

  /** Deliver a message to a tab owned by this AIDE process (local call or POST /agents/message). */
  async deliverLocal(req: AgentDeliverRequest): Promise<AgentSendResult> {
    const to = formatAgentId(req.targetProjectPath, req.tabId)
    if (!this.deps.agentsEnabled(req.targetProjectPath)) {
      return { status: 'rejected', to, reason: 'Agent messaging is turned off in Settings for the target project.' }
    }
    const mgr = this.findLocalManagerByPath(req.targetProjectPath)
    if (!mgr) {
      return { status: 'rejected', to, reason: 'Target project is not open in this AIDE window.' }
    }
    if (this.isProjectIsolated(req.targetProjectPath, mgr)) {
      const sameLocalProject =
        !req.from.host &&
        Boolean(req.from.projectPath) &&
        samePath(req.from.projectPath, req.targetProjectPath)
      if (!sameLocalProject) {
        return {
          status: 'rejected',
          to,
          reason: `Target agent "${to}" is in an Isolated project and cannot receive cross-project messages.`
        }
      }
    }
    const tab = mgr.getTabs().find((t) => t.tabId === req.tabId)
    if (!tab || tab.toolId === 'plain-shell') {
      return { status: 'rejected', to, reason: `Target agent tab "${req.tabId}" was not found.` }
    }
    if (!req.from.host && req.from.tabId && req.from.tabId === req.tabId && samePath(req.from.projectPath, req.targetProjectPath)) {
      return { status: 'rejected', to, reason: 'Cannot send a message to yourself.' }
    }

    const effectiveFrom = req.from.host ? sanitizeRemoteSender(req.from) : req.from
    const effectiveMessage = req.from.host ? sanitizeRemoteTerminalText(req.message) : req.message
    if (req.from.host && !effectiveMessage.trim()) {
      return { status: 'rejected', to, reason: 'Message must not be empty.' }
    }

    const formattedText = formatAgentMessage(effectiveFrom, effectiveMessage)
    const deliverToPty = (text: string): Promise<AgentDeliverOutcome> =>
      this.deliverViaPty(mgr, tab.tabId, req.from.host ? sanitizeRemoteTerminalText(text) : text)

    const tool = mgr.getTabTool(tab.tabId)
    let outcome: AgentDeliverOutcome
    if (tool?.deliverMessage) {
      outcome = await tool.deliverMessage({
        tabId: tab.tabId,
        sessionId: tab.sessionId,
        projectPath: req.targetProjectPath,
        message: effectiveMessage,
        formattedText,
        from: effectiveFrom,
        deliverToPty
      })
    } else {
      outcome = await deliverToPty(formattedText)
    }

    return { status: outcome.status, to, ...(outcome.reason ? { reason: outcome.reason } : {}) }
  }

  private getOutboundPeers(): OutboundPeer[] {
    if (this.deps.listOutboundPeers) return this.deps.listOutboundPeers()
    if (!this.deps.peerStore) return []
    try {
      return this.deps.peerStore.listOutbound()
    } catch (err) {
      logEvent('agent-peer-store-read-failed', { message: err instanceof Error ? err.message : String(err) }, 'warn')
      return []
    }
  }

  private async fetchLocalProcessPeers(): Promise<AgentInfo[]> {
    const localKeys = new Set<string>()
    for (const mgr of this.deps.managers()) localKeys.add(projectRuntimeKey(mgr.getProjectPath()))
    const localPort = this.deps.localPort?.() ?? 0

    // Query each peer AIDE process once (deduplicated by port).
    const peerByPort = new Map<number, ProjectRuntime>()
    for (const runtime of listProjectRuntimes(this.deps.runtimeDir(), this.isAlive)) {
      if (runtime.pid === process.pid || (localPort > 0 && runtime.port === localPort)) continue
      if (localKeys.has(projectRuntimeKey(runtime.projectPath))) continue
      if (!peerByPort.has(runtime.port)) peerByPort.set(runtime.port, runtime)
    }

    if (peerByPort.size === 0) return []

    const settled = await Promise.allSettled(
      Array.from(peerByPort.values()).map((runtime) => this.fetchRemote(runtime))
    )
    const remote: AgentInfo[] = []
    for (const entry of settled) {
      if (entry.status === 'fulfilled') {
        for (const agent of entry.value) {
          remote.push({ ...agent, sameProject: false, isSelf: false })
        }
      } else {
        logEvent('agent-peer-list-failed', { message: entry.reason instanceof Error ? entry.reason.message : String(entry.reason) }, 'warn')
      }
    }
    return remote
  }

  private async fetchOutboundPeerAgents(
    peers: readonly OutboundPeer[]
  ): Promise<{ agents: AgentInfo[]; unreachablePeers: UnreachablePeer[] }> {
    if (peers.length === 0) return { agents: [], unreachablePeers: [] }

    // Validate and normalize each peer's response inside its own promise so a
    // malformed record from one peer is reported in `unreachablePeers` and can
    // never throw out of `Promise.allSettled` and discard healthy results.
    const settled = await Promise.allSettled(
      peers.map(async (peer): Promise<AgentInfo[]> => {
        const rawAgents = await this.fetchPeerAgents(peer)
        if (!Array.isArray(rawAgents)) {
          throw new Error('Remote peer returned invalid agent list')
        }
        const normalized: AgentInfo[] = []
        for (const agent of rawAgents) {
          if (!isValidRemoteAgentRecord(agent)) {
            throw new Error('Remote peer returned malformed agent record')
          }
          // Guard against accidental recursive fan-out from a misbehaving remote server.
          if (agent.host || agent.id.startsWith('@')) continue
          normalized.push({
            ...agent,
            id: `@${peer.name}:${agent.id}`,
            host: peer.name,
            sameProject: false,
            isSelf: false
          })
        }
        return normalized
      })
    )
    const agents: AgentInfo[] = []
    const unreachablePeers: UnreachablePeer[] = []

    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i]
      const entry = settled[i]
      if (entry.status === 'fulfilled') {
        agents.push(...entry.value)
      } else {
        const error = entry.reason instanceof Error ? entry.reason.message : String(entry.reason)
        logEvent('agent-remote-peer-list-failed', { peer: peer.name, message: error }, 'warn')
        unreachablePeers.push({ name: peer.name, error })
      }
    }

    return { agents, unreachablePeers }
  }

  private async sendToRemotePeer(
    peerName: string,
    remoteTarget: string,
    originalTo: string,
    from: AgentDeliverSender,
    message: string
  ): Promise<AgentSendResult> {
    const peer = this.getOutboundPeers().find((p) => p.name.toLowerCase() === peerName.toLowerCase())
    if (!peer) {
      return { status: 'rejected', to: originalTo, reason: `Remote peer "${peerName}" is not configured.` }
    }

    const canonicalTo = `@${peer.name}:${remoteTarget}`
    const req: RemotePeerSendRequest = {
      target: remoteTarget,
      message,
      from: {
        id: from.id,
        ...(from.title ? { title: from.title } : {}),
        ...(from.toolName ? { toolName: from.toolName } : {}),
        projectName: from.projectName,
        host: this.localHostName()
      }
    }

    try {
      const res = await this.sendPeerMsg(peer, req)
      return { ...res, to: canonicalTo }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      logEvent('agent-remote-peer-send-failed', { peer: peer.name, to: canonicalTo, message: errMsg }, 'warn')
      return { status: 'failed', to: canonicalTo, reason: `Could not reach remote peer "${peer.name}": ${errMsg}` }
    }
  }

  private async routeOnLocalMachine(
    projectKey: string,
    tabId: string,
    displayTo: string,
    from: AgentDeliverSender,
    message: string
  ): Promise<AgentSendResult> {
    const canonicalLocal = this.findLocalManagerByKey(projectKey)
    if (canonicalLocal) {
      return this.deliverLocal({
        targetProjectPath: canonicalLocal.getProjectPath(),
        tabId,
        from,
        message
      })
    }

    const peer = listProjectRuntimes(this.deps.runtimeDir(), this.isAlive)
      .find((r) => projectRuntimeKey(r.projectPath) === projectKey)
    if (!peer) {
      return { status: 'rejected', to: displayTo, reason: `Target agent "${displayTo}" was not found in any running AIDE window.` }
    }

    try {
      return await this.sendRemote(peer, {
        targetProjectPath: peer.projectPath,
        tabId,
        from,
        message
      })
    } catch (err) {
      logEvent('agent-peer-send-failed', { to: displayTo, message: err instanceof Error ? err.message : String(err) }, 'warn')
      return { status: 'failed', to: displayTo, reason: `Could not reach target AIDE instance: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  private async deliverViaPty(mgr: AgentPtyManager, tabId: string, text: string): Promise<AgentDeliverOutcome> {
    if (!mgr.getTabs().some((t) => t.tabId === tabId)) {
      return { status: 'failed', reason: 'Target agent tab is closed.' }
    }
    if (this.activity.hasUserDraft(tabId)) {
      return { status: 'rejected', reason: 'The target tab has unsent text in its input box. Wait for the user to finish first.' }
    }
    if (mgr.isTabReady(tabId)) {
      const sent = await mgr.submitText(tabId, text)
      return sent ? { status: 'delivered' } : { status: 'failed', reason: 'Target agent tab is closed.' }
    }

    const existing = this.pending.get(tabId)
    if (existing) existing.messages.push(text)
    else this.pending.set(tabId, { projectPath: mgr.getProjectPath(), messages: [text] })
    return {
      status: 'queued',
      reason: 'Target agent is still starting; message is queued and will be delivered once ready.'
    }
  }

  private async flush(tabId: string): Promise<void> {
    const entry = this.pending.get(tabId)
    if (!entry || entry.messages.length === 0) return
    // If the user started typing a draft while the agent was starting, hold off until they finish.
    if (this.activity.hasUserDraft(tabId)) return

    const mgr = this.findLocalManagerByPath(entry.projectPath)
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
      logEvent('agent-message-flush-failed', { tabId, message: err instanceof Error ? err.message : String(err) }, 'warn')
    }
  }

  private describeSender(projectPath: string, tabId: string | null): AgentDeliverSender {
    const projectName = basename(projectPath) || projectPath
    const mgr = this.findLocalManagerByPath(projectPath)
    const tab = tabId ? mgr?.getTabs().find((t) => t.tabId === tabId) : undefined
    return {
      id: tabId ? formatAgentId(projectPath, tabId) : projectRuntimeKey(projectPath),
      projectName,
      projectPath,
      tabId,
      toolId: tab?.toolId ?? null,
      toolName: tab?.toolName ?? null,
      title: tab?.title?.trim() || tab?.toolName || null
    }
  }

  private findLocalManagerByKey(projectKey: string): AgentPtyManager | null {
    for (const mgr of this.deps.managers()) {
      if (projectRuntimeKey(mgr.getProjectPath()) === projectKey) return mgr
    }
    return null
  }

  private findLocalManagerByPath(projectPath: string): AgentPtyManager | null {
    for (const mgr of this.deps.managers()) {
      if (samePath(mgr.getProjectPath(), projectPath)) return mgr
    }
    return null
  }
}
