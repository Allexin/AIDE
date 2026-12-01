import http from 'http'
import https from 'https'
import type { AgentInfo, AgentSendResult } from '../agents/agentMessaging'
import {
  isValidInboundPeerName,
  isValidPeerName,
  normalizePeerUrl,
  type OutboundPeer,
  type PeerStore
} from './peerStore'

const DEFAULT_PAIR_TIMEOUT_MS = 5000
const DEFAULT_LIST_TIMEOUT_MS = 2500
const DEFAULT_SEND_TIMEOUT_MS = 4000
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

export interface RemotePeerSendRequest {
  target: string
  message: string
  from: {
    id: string
    title?: string
    toolName?: string
    projectName?: string
    host?: string
  }
}

export type PairResult =
  | { ok: true; peer: OutboundPeer }
  | { ok: false; error: string }

export interface PairWithRemotePeerOptions {
  /** Peer store where the paired outbound peer is persisted. */
  store: PeerStore
  /** Local alias for this remote peer (defaults to `localPeerName` when omitted). */
  peerAlias?: string
  /** Request timeout in ms (default 5000). */
  timeoutMs?: number
}

interface HttpResponse {
  status: number
  text: string
}

function requestJson(
  baseUrl: string,
  path: string,
  method: 'GET' | 'POST',
  options: {
    headers?: Record<string, string>
    body?: unknown
    timeoutMs: number
  }
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(path, baseUrl)
    } catch {
      reject(new Error(`Invalid remote peer URL "${baseUrl}".`))
      return
    }

    const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : null
    const headers: Record<string, string | number> = {
      ...(options.headers ?? {})
    }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = payload.length
    }

    const transport = parsedUrl.protocol === 'https:' ? https : http
    let settled = false
    const finish = (err: Error | null, res?: HttpResponse): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(res!)
    }

    const req = transport.request(
      parsedUrl,
      {
        method,
        headers,
        timeout: options.timeoutMs
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('Remote peer response exceeded size limit.'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          finish(null, { status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        })
        res.on('error', (err) => finish(err))
      }
    )

    const timer = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`))
    }, options.timeoutMs)

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`))
    })
    req.on('error', (err) => finish(err))

    if (payload) req.end(payload)
    else req.end()
  })
}

function parseErrorFromBody(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const err = (parsed as { error?: unknown }).error
    return typeof err === 'string' && err.trim() ? err.trim() : null
  } catch {
    return null
  }
}

/**
 * Pair with a remote AIDE aggregator (`POST <url>/api/peers/pair`) using its 6-digit PIN
 * and save the issued bearer token as an outbound peer.
 */
export async function pairWithRemotePeer(
  url: string,
  pin: string,
  localPeerName: string,
  options: PairWithRemotePeerOptions
): Promise<PairResult> {
  let normalizedUrl: string
  try {
    normalizedUrl = normalizePeerUrl(url)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  const trimmedPin = pin.trim()
  if (!trimmedPin) {
    return { ok: false, error: 'PIN must not be empty.' }
  }

  const senderName = localPeerName.trim()
  if (!isValidInboundPeerName(senderName)) {
    return { ok: false, error: 'Local peer name must be 1-64 printable characters.' }
  }

  const outboundName = (options.peerAlias ?? localPeerName).trim()
  if (!isValidPeerName(outboundName)) {
    return { ok: false, error: 'Peer name must be 1-32 characters using only letters, digits, ".", "_", or "-".' }
  }
  try {
    if (options.store.findOutboundByName(outboundName)) {
      return { ok: false, error: `A remote peer named "${outboundName}" already exists.` }
    }
  } catch (err) {
    return { ok: false, error: `Could not read peer store: ${err instanceof Error ? err.message : String(err)}` }
  }

  let res: HttpResponse
  try {
    res = await requestJson(normalizedUrl, '/api/peers/pair', 'POST', {
      body: { pin: trimmedPin, peerName: senderName },
      timeoutMs: options.timeoutMs ?? DEFAULT_PAIR_TIMEOUT_MS
    })
  } catch (err) {
    return { ok: false, error: `Could not reach remote peer: ${err instanceof Error ? err.message : String(err)}` }
  }

  if (res.status === 429) {
    return { ok: false, error: parseErrorFromBody(res.text) ?? 'Too many failed pairing attempts. Try again later.' }
  }
  if (res.status === 401) {
    return { ok: false, error: parseErrorFromBody(res.text) ?? 'Invalid PIN.' }
  }
  if (res.status !== 200) {
    return { ok: false, error: parseErrorFromBody(res.text) ?? `Pairing failed (HTTP ${res.status}).` }
  }

  let rawParsed: unknown
  try {
    rawParsed = JSON.parse(res.text) as unknown
  } catch {
    return { ok: false, error: 'Remote peer returned an invalid response.' }
  }

  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    return { ok: false, error: 'Remote peer returned an invalid response.' }
  }
  const parsed = rawParsed as { ok?: unknown; id?: unknown; token?: unknown; error?: unknown }

  if (
    parsed.ok !== true ||
    typeof parsed.id !== 'string' ||
    !parsed.id.trim() ||
    typeof parsed.token !== 'string' ||
    !parsed.token.trim()
  ) {
    return {
      ok: false,
      error: typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : 'Remote peer did not issue a valid pairing response.'
    }
  }

  try {
    const peer = options.store.addOutbound({
      name: outboundName,
      url: normalizedUrl,
      token: parsed.token
    })
    return { ok: true, peer }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

const VALID_AGENT_STATUSES = new Set(['idle', 'busy', 'starting'])

/** Validate a single untrusted AgentInfo record received from a remote peer. */
export function isValidRemoteAgentRecord(value: unknown): value is AgentInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (typeof rec.id !== 'string' || !rec.id.trim()) return false
  if (typeof rec.tabId !== 'string' || !rec.tabId.trim()) return false
  if (typeof rec.projectPath !== 'string') return false
  if (typeof rec.projectName !== 'string') return false
  if (typeof rec.toolId !== 'string') return false
  if (typeof rec.toolName !== 'string') return false
  if (typeof rec.title !== 'string') return false
  if (typeof rec.status !== 'string' || !VALID_AGENT_STATUSES.has(rec.status)) return false
  if (typeof rec.hasUserDraft !== 'boolean') return false
  if (rec.host !== undefined && typeof rec.host !== 'string') return false
  if (rec.task !== undefined) {
    if (!rec.task || typeof rec.task !== 'object' || Array.isArray(rec.task)) return false
    const task = rec.task as Record<string, unknown>
    if (typeof task.id !== 'string' || typeof task.title !== 'string') return false
  }
  return true
}

/**
 * Fetch running local agents from a paired remote AIDE peer (`GET /api/peers/agents`).
 * Validates the response shape and every agent record so malformed peer data
 * fails only this peer's promise and is reported in `unreachablePeers`.
 */
export async function listRemotePeerAgents(
  peer: OutboundPeer,
  timeoutMs = DEFAULT_LIST_TIMEOUT_MS
): Promise<AgentInfo[]> {
  const res = await requestJson(peer.url, '/api/peers/agents', 'GET', {
    headers: { authorization: `Bearer ${peer.token}` },
    timeoutMs
  })

  if (res.status === 401) {
    throw new Error('Unauthorized (token may have been revoked)')
  }
  if (res.status !== 200) {
    throw new Error(parseErrorFromBody(res.text) ?? `HTTP ${res.status}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(res.text) as unknown
  } catch {
    throw new Error('Invalid JSON response from remote peer')
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid agent list response from remote peer')
  }
  const rawAgents = (parsed as { agents?: unknown }).agents
  if (!Array.isArray(rawAgents)) {
    throw new Error('Invalid agent list response from remote peer')
  }
  const agents: AgentInfo[] = []
  for (const item of rawAgents) {
    if (!isValidRemoteAgentRecord(item)) {
      throw new Error('Remote peer returned malformed agent record')
    }
    agents.push(item)
  }
  return agents
}

const VALID_DELIVER_STATUSES = new Set<AgentSendResult['status']>(['delivered', 'queued', 'rejected', 'failed'])

/**
 * Deliver an inter-agent message to a paired remote AIDE peer (`POST /api/peers/send`).
 */
export async function sendRemotePeerMessage(
  peer: OutboundPeer,
  req: RemotePeerSendRequest,
  timeoutMs = DEFAULT_SEND_TIMEOUT_MS
): Promise<AgentSendResult> {
  const canonicalTo = `@${peer.name}:${req.target}`
  const res = await requestJson(peer.url, '/api/peers/send', 'POST', {
    headers: { authorization: `Bearer ${peer.token}` },
    body: req,
    timeoutMs
  })

  if (res.status === 401) {
    return {
      status: 'failed',
      to: canonicalTo,
      reason: `Remote peer "${peer.name}" rejected authentication (token may have been revoked).`
    }
  }
  if (res.status !== 200) {
    return {
      status: 'failed',
      to: canonicalTo,
      reason: parseErrorFromBody(res.text) ?? `Remote peer "${peer.name}" returned HTTP ${res.status}.`
    }
  }

  let rawParsed: unknown
  try {
    rawParsed = JSON.parse(res.text) as unknown
  } catch {
    return {
      status: 'failed',
      to: canonicalTo,
      reason: `Remote peer "${peer.name}" returned an invalid response.`
    }
  }

  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    return {
      status: 'failed',
      to: canonicalTo,
      reason: `Remote peer "${peer.name}" returned an invalid response.`
    }
  }

  const record = rawParsed as { status?: unknown; to?: unknown; reason?: unknown }
  if (
    typeof record.status !== 'string' ||
    !VALID_DELIVER_STATUSES.has(record.status as AgentSendResult['status']) ||
    (record.to !== undefined && typeof record.to !== 'string') ||
    (record.reason !== undefined && typeof record.reason !== 'string')
  ) {
    return {
      status: 'failed',
      to: canonicalTo,
      reason: `Remote peer "${peer.name}" returned an invalid response.`
    }
  }

  return {
    status: record.status as AgentSendResult['status'],
    to: typeof record.to === 'string' && record.to.trim() ? record.to : canonicalTo,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {})
  }
}
