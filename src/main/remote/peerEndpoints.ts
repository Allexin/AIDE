import type http from 'http'
import { logEvent } from '../diagnostics'
import type { AgentInfo, AgentSendResult } from '../agents/agentMessaging'
import type { RemotePeerSendRequest } from './peerClient'
import { isValidInboundPeerName, type PairingRateLimiter, type PeerStore } from './peerStore'

const MAX_PAIR_BODY_BYTES = 16 * 1024
const MAX_SEND_BODY_BYTES = 256 * 1024

export interface PeerEndpointDeps {
  peerStore: PeerStore
  rateLimiter: PairingRateLimiter
  validatePin: (pin: string) => boolean
  /** Returns local machine agents only (all local AIDE processes, never outbound remote peers). */
  listMachineAgents: () => Promise<AgentInfo[]>
  /** Delivers an incoming message from a paired remote peer to a local agent on this machine. */
  deliverFromRemotePeer: (req: RemotePeerSendRequest, authenticatedPeerName: string) => Promise<AgentSendResult>
}

export interface SharedPinAuthDeps {
  rateLimiter: PairingRateLimiter
  validatePin: (pin: string) => boolean
  /** Create and return a new browser session cookie value. */
  createSession: () => string
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent) return
  res.writeHead(status, { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) })
  res.end(JSON.stringify(body))
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false

    const finish = (result: { ok: true; text: string } | { ok: false; status: number; error: string }): void => {
      if (done) return
      done = true
      resolve(result)
    }

    req.on('data', (chunk: Buffer) => {
      if (done) return
      size += chunk.length
      if (size > maxBytes) {
        finish({ ok: false, status: 413, error: 'Payload too large.' })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') }))
    req.on('error', () => finish({ ok: false, status: 400, error: 'Request stream error.' }))
    req.on('aborted', () => finish({ ok: false, status: 400, error: 'Request aborted.' }))
  })
}

export function getClientIp(req: http.IncomingMessage): string {
  return req.socket?.remoteAddress || 'unknown'
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1'
}

/**
 * Restrict desktop-only routes (`/connect`, `/api/regenerate-pin`) to loopback
 * clients. Returns `true` if allowed, or writes HTTP 403 and returns `false`.
 */
export function requireLoopback(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (isLoopbackAddress(req.socket?.remoteAddress)) return true
  if (!res.headersSent) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
  }
  return false
}

/**
 * Rate-limited handler for browser `POST /api/auth` sharing the same per-IP PIN
 * budget as `POST /api/peers/pair`.
 */
export function handleSharedPinAuth(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: SharedPinAuthDeps
): void {
  const clientIp = getClientIp(req)
  if (deps.rateLimiter.isBlocked(clientIp)) {
    logEvent('remote-pin-auth-rate-limited', { ip: clientIp, route: '/api/auth' }, 'warn')
    sendJson(res, 429, { ok: false, error: 'Too many failed PIN attempts. Try again later.' })
    return
  }

  void readBody(req, MAX_PAIR_BODY_BYTES).then((raw) => {
    if (!raw.ok) {
      sendJson(res, raw.status, { ok: false, error: raw.error })
      return
    }

    let data: { pin?: unknown }
    try {
      const parsed = JSON.parse(raw.text) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        res.writeHead(400)
        res.end()
        return
      }
      data = parsed as { pin?: unknown }
    } catch {
      res.writeHead(400)
      res.end()
      return
    }

    const pin = String(data.pin ?? '')
    const outcome = deps.rateLimiter.attempt(clientIp, () => deps.validatePin(pin))
    if (outcome === 'blocked') {
      logEvent('remote-pin-auth-rate-limited', { ip: clientIp, route: '/api/auth' }, 'warn')
      sendJson(res, 429, { ok: false, error: 'Too many failed PIN attempts. Try again later.' })
      return
    }
    if (outcome === 'allowed') {
      const token = deps.createSession()
      sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `aide-session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`
      })
      return
    }
    sendJson(res, 200, { ok: false })
  }).catch((err: unknown) => {
    logEvent('remote-pin-auth-error', { message: err instanceof Error ? err.message : String(err) }, 'warn')
    sendJson(res, 500, { ok: false, error: 'Internal server error.' })
  })
}

/**
 * Rate-limited handler for QR/URL `?pin=<pin>` authentication sharing the same
 * per-IP PIN budget as `POST /api/peers/pair`.
 * Returns `true` if the response has been sent (valid PIN -> 200, or blocked -> 429),
 * or `false` if the PIN was absent or invalid (caller should continue to login gate).
 */
export function checkSharedPinQuery(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pinParam: string | null,
  deps: SharedPinAuthDeps & { pickerHtml: string }
): boolean {
  if (!pinParam) return false

  const clientIp = getClientIp(req)
  const outcome = deps.rateLimiter.attempt(clientIp, () => deps.validatePin(pinParam))
  if (outcome === 'blocked') {
    logEvent('remote-pin-auth-rate-limited', { ip: clientIp, route: '?pin' }, 'warn')
    res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Too many failed PIN attempts. Try again later.')
    return true
  }
  if (outcome === 'allowed') {
    const sessionToken = deps.createSession()
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': `aide-session=${sessionToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`
    })
    res.end(deps.pickerHtml)
    return true
  }
  return false
}

async function handlePair(req: http.IncomingMessage, res: http.ServerResponse, deps: PeerEndpointDeps): Promise<void> {
  const clientIp = getClientIp(req)
  if (deps.rateLimiter.isBlocked(clientIp)) {
    logEvent('remote-peer-pair-rate-limited', { ip: clientIp }, 'warn')
    sendJson(res, 429, { ok: false, error: 'Too many failed pairing attempts. Try again later.' })
    return
  }

  const raw = await readBody(req, MAX_PAIR_BODY_BYTES)
  if (!raw.ok) {
    sendJson(res, raw.status, { ok: false, error: raw.error })
    return
  }

  let data: { pin?: unknown; peerName?: unknown }
  try {
    const parsed = JSON.parse(raw.text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body.' })
      return
    }
    data = parsed as { pin?: unknown; peerName?: unknown }
  } catch {
    sendJson(res, 400, { ok: false, error: 'Invalid JSON body.' })
    return
  }

  const pin = typeof data.pin === 'string' ? data.pin.trim() : ''
  // Enforce the per-IP limit atomically right at PIN validation so concurrent
  // in-flight requests cannot bypass the budget while awaiting their bodies.
  const outcome = deps.rateLimiter.attempt(clientIp, () => Boolean(pin) && deps.validatePin(pin))
  if (outcome === 'blocked') {
    logEvent('remote-peer-pair-rate-limited', { ip: clientIp }, 'warn')
    sendJson(res, 429, { ok: false, error: 'Too many failed pairing attempts. Try again later.' })
    return
  }
  if (outcome === 'invalid') {
    logEvent('remote-peer-pair-failed', { ip: clientIp }, 'warn')
    sendJson(res, 401, { ok: false, error: 'Invalid PIN.' })
    return
  }

  const peerName = typeof data.peerName === 'string' ? data.peerName.trim() : ''
  if (!isValidInboundPeerName(peerName)) {
    sendJson(res, 400, { ok: false, error: 'Invalid peerName.' })
    return
  }

  let issued: { peer: { id: string; name: string }; token: string }
  try {
    issued = deps.peerStore.issueInbound(peerName)
  } catch (err) {
    logEvent('remote-peer-pair-store-failed', {
      name: peerName,
      message: err instanceof Error ? err.message : String(err)
    }, 'warn')
    sendJson(res, 500, { ok: false, error: 'Failed to save paired peer.' })
    return
  }

  logEvent('remote-peer-paired', { id: issued.peer.id, name: issued.peer.name, ip: clientIp })
  sendJson(res, 200, { ok: true, id: issued.peer.id, token: issued.token })
}

async function handleAgents(req: http.IncomingMessage, res: http.ServerResponse, deps: PeerEndpointDeps): Promise<void> {
  let inbound: ReturnType<PeerStore['verifyAndTouchInbound']>
  try {
    inbound = deps.peerStore.verifyAndTouchInbound(req.headers.authorization)
  } catch (err) {
    logEvent('remote-peer-auth-failed', { route: '/api/peers/agents', message: err instanceof Error ? err.message : String(err) }, 'warn')
    sendJson(res, 500, { error: 'Failed to verify peer credentials.' })
    return
  }
  if (!inbound) {
    sendJson(res, 401, { error: 'Unauthorized' })
    return
  }

  try {
    const agents = await deps.listMachineAgents()
    sendJson(res, 200, { agents })
  } catch (err) {
    logEvent('remote-peer-agents-failed', { message: err instanceof Error ? err.message : String(err) }, 'warn')
    sendJson(res, 500, { error: 'Failed to list agents.' })
  }
}

async function handleSend(req: http.IncomingMessage, res: http.ServerResponse, deps: PeerEndpointDeps): Promise<void> {
  // Reject unauthenticated callers before buffering the request body.
  let initialInbound: ReturnType<PeerStore['verifyInbound']>
  try {
    initialInbound = deps.peerStore.verifyInbound(req.headers.authorization)
  } catch (err) {
    logEvent('remote-peer-auth-failed', { route: '/api/peers/send', message: err instanceof Error ? err.message : String(err) }, 'warn')
    sendJson(res, 500, { status: 'failed', to: '', reason: 'Failed to verify peer credentials.' })
    return
  }
  if (!initialInbound) {
    sendJson(res, 401, { error: 'Unauthorized' })
    return
  }

  const raw = await readBody(req, MAX_SEND_BODY_BYTES)
  if (!raw.ok) {
    sendJson(res, raw.status, { status: 'rejected', to: '', reason: raw.error })
    return
  }

  let body: unknown
  try {
    body = JSON.parse(raw.text) as unknown
  } catch {
    sendJson(res, 400, { status: 'rejected', to: '', reason: 'Invalid JSON body.' })
    return
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendJson(res, 400, { status: 'rejected', to: '', reason: 'Invalid request body.' })
    return
  }

  const payload = body as Partial<RemotePeerSendRequest>
  if (
    typeof payload.target !== 'string' ||
    !payload.target.trim() ||
    typeof payload.message !== 'string' ||
    !payload.from ||
    typeof payload.from !== 'object' ||
    Array.isArray(payload.from) ||
    typeof payload.from.id !== 'string'
  ) {
    sendJson(res, 400, { status: 'rejected', to: typeof payload.target === 'string' ? payload.target : '', reason: 'Missing required fields (target, message, from.id).' })
    return
  }

  // Atomically re-verify authorization and update lastUsedAt under the store
  // lock right before dispatch so a token revoked during upload or lock
  // contention cannot deliver a message.
  let inbound: ReturnType<PeerStore['verifyAndTouchInbound']>
  try {
    inbound = deps.peerStore.verifyAndTouchInbound(req.headers.authorization)
  } catch (err) {
    logEvent('remote-peer-auth-failed', { route: '/api/peers/send', message: err instanceof Error ? err.message : String(err) }, 'warn')
    sendJson(res, 500, { status: 'failed', to: payload.target, reason: 'Failed to verify peer credentials.' })
    return
  }
  if (!inbound) {
    sendJson(res, 401, { error: 'Unauthorized' })
    return
  }

  try {
    const result = await deps.deliverFromRemotePeer(
      {
        target: payload.target,
        message: payload.message,
        from: {
          id: payload.from.id,
          ...(typeof payload.from.title === 'string' ? { title: payload.from.title } : {}),
          ...(typeof payload.from.toolName === 'string' ? { toolName: payload.from.toolName } : {}),
          ...(typeof payload.from.projectName === 'string' ? { projectName: payload.from.projectName } : {}),
          ...(typeof payload.from.host === 'string' ? { host: payload.from.host } : {})
        }
      },
      inbound.name
    )
    sendJson(res, 200, result)
  } catch (err) {
    logEvent('remote-peer-send-failed', { message: err instanceof Error ? err.message : String(err) }, 'warn')
    sendJson(res, 500, { status: 'failed', to: payload.target, reason: 'Internal error while delivering message.' })
  }
}

/**
 * Dispatch `/api/peers/*` requests on the RemoteServer aggregator (port 3847).
 * Returns `true` if the path matched a peer API route (handled asynchronously),
 * or `false` if the caller should continue routing.
 */
export function handlePeerEndpoint(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
  deps: PeerEndpointDeps
): boolean {
  const run = (handler: () => Promise<void>): void => {
    handler().catch((err: unknown) => {
      logEvent('remote-peer-endpoint-error', { path, message: err instanceof Error ? err.message : String(err) }, 'warn')
      sendJson(res, 500, { error: 'Internal server error.' })
    })
  }

  if (path === '/api/peers/pair') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' })
      return true
    }
    run(() => handlePair(req, res, deps))
    return true
  }

  if (path === '/api/peers/agents') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' })
      return true
    }
    run(() => handleAgents(req, res, deps))
    return true
  }

  if (path === '/api/peers/send') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' })
      return true
    }
    run(() => handleSend(req, res, deps))
    return true
  }

  return false
}
