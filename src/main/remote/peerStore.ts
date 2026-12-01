import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { dirname } from 'path'

export const REMOTE_PEERS_FILENAME = 'remote-peers.json'
export const DEFAULT_PEER_PORT = 3847
export const PEER_NAME_RE = /^[a-zA-Z0-9._-]{1,32}$/

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const MAX_INBOUND_NAME_LENGTH = 64
const LOCK_TIMEOUT_MS = 5000
const STALE_LOCK_MS = 15_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface OutboundPeer {
  id: string
  name: string
  url: string
  token: string
  addedAt: string
}

export interface InboundPeer {
  id: string
  name: string
  tokenHash: string
  pairedAt: string
  lastUsedAt?: string
}

export interface PeerStoreData {
  outbound: OutboundPeer[]
  inbound: InboundPeer[]
}

export function isValidPeerName(name: string): boolean {
  return PEER_NAME_RE.test(name)
}

export function isValidInboundPeerName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed.length > 0 && trimmed.length <= MAX_INBOUND_NAME_LENGTH && !/[\x00-\x1f\x7f]/.test(trimmed)
}

/**
 * Normalize a peer host/URL into `http://<host>:<port>` (or `https://<host>[:<port>]`).
 * Accepts bare `host:port` (e.g. `192.168.1.50:3847`), bare `host` (defaults to port 3847),
 * or full `http(s)://...` URLs. Strips paths, queries, fragments, and trailing slashes.
 */
export function normalizePeerUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Peer URL must not be empty.')
  if (/\s/.test(trimmed)) throw new Error('Peer URL must not contain whitespace.')

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
  const candidate = hasScheme ? trimmed : `http://${trimmed}`

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Invalid peer URL: "${raw}".`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported peer URL protocol "${parsed.protocol}". Use http:// or https://.`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Peer URL must not contain credentials.')
  }
  if (!parsed.hostname) {
    throw new Error(`Peer URL is missing a host: "${raw}".`)
  }

  // `URL` omits default ports (80 for http, 443 for https) from `parsed.port`.
  // Detect whether the caller explicitly specified `:80` on http://; if no port
  // was provided at all on http://, default to AIDE's aggregator port (3847).
  const authority = candidate.slice(parsed.protocol.length + 2).split(/[/?#]/, 1)[0]
  const explicitPortMatch = parsed.hostname.startsWith('[')
    ? /\]:(\d+)$/.exec(authority)
    : /:(\d+)$/.exec(authority)
  const port = parsed.port || explicitPortMatch?.[1] || (parsed.protocol === 'http:' ? String(DEFAULT_PEER_PORT) : '')

  const hostPart = parsed.hostname
  return port ? `${parsed.protocol}//${hostPart}:${port}` : `${parsed.protocol}//${hostPart}`
}

/** SHA-256 hex digest of a bearer token (never store inbound tokens in plaintext). */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** Generate a 256-bit cryptographically random bearer token (64 hex chars). */
export function generatePeerToken(): string {
  return randomBytes(32).toString('hex')
}

/**
 * Verify an HTTP `Authorization: Bearer <token>` header against stored inbound
 * peers using SHA-256 + `crypto.timingSafeEqual`. Returns the matched peer or null.
 */
export function verifyBearerToken(header: string | undefined, inboundList: readonly InboundPeer[]): InboundPeer | null {
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  if (!match) return null

  const candidateBuf = Buffer.from(hashToken(match[1]), 'hex')
  let matched: InboundPeer | null = null

  for (const peer of inboundList) {
    if (typeof peer.tokenHash !== 'string' || !SHA256_HEX_RE.test(peer.tokenHash)) continue
    const storedBuf = Buffer.from(peer.tokenHash, 'hex')
    if (storedBuf.length !== candidateBuf.length) continue
    if (timingSafeEqual(candidateBuf, storedBuf) && matched === null) {
      matched = peer
    }
  }

  return matched
}

export interface PeerStoreOptions {
  platform?: NodeJS.Platform
  /** Maximum time in ms to wait for the cross-process lock file (default 5000). */
  lockTimeoutMs?: number
  /** Age in ms after which a lock file is treated as stale (default 15000). */
  staleLockMs?: number
}

function emptyStore(): PeerStoreData {
  return { outbound: [], inbound: [] }
}

/**
 * File-backed store for paired remote AIDE peers (`remote-peers.json`).
 * Reads fresh from disk on every access so multiple AIDE processes on the same
 * machine see peer additions and revocations immediately, serializes all
 * read-modify-write mutations across processes via an atomic lock file, and
 * writes atomically with mode `0o600` on POSIX.
 */
export class PeerStore {
  private readonly platform: NodeJS.Platform
  private readonly lockTimeoutMs: number
  private readonly staleLockMs: number

  constructor(
    private readonly pathSpec: string | (() => string),
    options: PeerStoreOptions = {}
  ) {
    this.platform = options.platform ?? process.platform
    this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS
    this.staleLockMs = options.staleLockMs ?? STALE_LOCK_MS
  }

  getPath(): string {
    return typeof this.pathSpec === 'function' ? this.pathSpec() : this.pathSpec
  }

  private withLock<T>(fn: () => T): T {
    const filePath = this.getPath()
    const lockPath = `${filePath}.lock`
    mkdirSync(dirname(filePath), { recursive: true })

    const lockToken = randomUUID()
    const deadline = Date.now() + this.lockTimeoutMs
    let acquired = false

    while (!acquired) {
      try {
        const fd = openSync(lockPath, 'wx', 0o600)
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, token: lockToken, at: Date.now() }), 'utf8')
        } finally {
          closeSync(fd)
        }
        if (this.platform !== 'win32') {
          try { chmodSync(lockPath, 0o600) } catch {}
        }
        acquired = true
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        const isWin32Transient =
          this.platform === 'win32' &&
          (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
        if (code !== 'EEXIST' && !isWin32Transient) throw err

        if (code === 'EEXIST' && this.tryBreakStaleLock(lockPath)) {
          continue
        }
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for peer store lock.')
        }
        sleepSync(5 + (randomBytes(1)[0] % 12))
      }
    }

    try {
      return fn()
    } finally {
      this.releaseLockIfOwned(lockPath, lockToken)
    }
  }

  private releaseLockIfOwned(lockPath: string, lockToken: string): void {
    try {
      const raw = readFileSync(lockPath, 'utf8')
      const parsed = JSON.parse(raw) as { token?: unknown }
      if (parsed && typeof parsed === 'object' && parsed.token === lockToken) {
        unlinkSync(lockPath)
      }
    } catch {
      // Lock already removed or unreadable; never blindly delete another owner's lock.
    }
  }

  private inspectLockFile(
    lockPath: string
  ):
    | { state: 'missing' }
    | { state: 'live'; pid: number; token: string | null }
    | { state: 'dead'; pid: number; token: string | null }
    | { state: 'corrupt'; age: number } {
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(lockPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { state: 'missing' }
      }
      return { state: 'corrupt', age: 0 }
    }
    const age = Date.now() - st.mtimeMs

    let parsed: { pid?: unknown; token?: unknown } | null = null
    try {
      const raw = readFileSync(lockPath, 'utf8')
      const value = JSON.parse(raw) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as { pid?: unknown; token?: unknown }
      }
    } catch {
      // Unreadable or partially written lock file.
    }

    if (parsed && typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const token = typeof parsed.token === 'string' ? parsed.token : null
      if (isProcessAlive(parsed.pid)) {
        return { state: 'live', pid: parsed.pid, token }
      }
      return { state: 'dead', pid: parsed.pid, token }
    }

    return { state: 'corrupt', age }
  }

  private tryBreakStaleLock(lockPath: string): boolean {
    const initial = this.inspectLockFile(lockPath)
    if (initial.state === 'missing' || initial.state === 'live') {
      return false
    }
    if (initial.state === 'corrupt' && initial.age <= this.staleLockMs) {
      return false
    }

    // Serialize stale-lock reclamation with an exclusive `.reclaim` lock so two
    // contenders recovering the same dead lock can never unlink a newly acquired
    // live lock created by the winner.
    const reclaimPath = `${lockPath}.reclaim`
    const reclaimToken = randomUUID()
    try {
      const fd = openSync(reclaimPath, 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token: reclaimToken, at: Date.now() }), 'utf8')
      } finally {
        closeSync(fd)
      }
      if (this.platform !== 'win32') {
        try { chmodSync(reclaimPath, 0o600) } catch {}
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        // Reclaim an orphaned `.reclaim` file only if its owner is dead or corrupt past threshold.
        const reclaimState = this.inspectLockFile(reclaimPath)
        if (reclaimState.state === 'dead' || (reclaimState.state === 'corrupt' && reclaimState.age > this.staleLockMs)) {
          try { unlinkSync(reclaimPath) } catch {}
        }
      }
      return false
    }

    try {
      // Re-read the main lock file AFTER acquiring `.reclaim` and verify it
      // still belongs to the same dead/corrupt owner before unlinking.
      const current = this.inspectLockFile(lockPath)
      if (current.state === 'dead') {
        if (initial.state === 'dead' && initial.token !== null && current.token !== initial.token) {
          return false
        }
        try {
          unlinkSync(lockPath)
          return true
        } catch {
          return false
        }
      }
      if (current.state === 'corrupt' && current.age > this.staleLockMs) {
        try {
          unlinkSync(lockPath)
          return true
        } catch {
          return false
        }
      }
      return false
    } finally {
      this.releaseLockIfOwned(reclaimPath, reclaimToken)
    }
  }

  load(): PeerStoreData {
    const filePath = this.getPath()
    let raw: string
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptyStore()
      }
      throw err
    }

    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Peer store file does not contain a valid JSON object.')
    }
    const obj = parsed as Partial<PeerStoreData>
    if (obj.outbound !== undefined && !Array.isArray(obj.outbound)) {
      throw new Error('Peer store "outbound" field is not an array.')
    }
    if (obj.inbound !== undefined && !Array.isArray(obj.inbound)) {
      throw new Error('Peer store "inbound" field is not an array.')
    }
    const outbound = (obj.outbound ?? []).filter((p): p is OutboundPeer =>
      !!p &&
      typeof p.id === 'string' &&
      typeof p.name === 'string' &&
      typeof p.url === 'string' &&
      typeof p.token === 'string' &&
      typeof p.addedAt === 'string'
    )
    const inbound = (obj.inbound ?? []).filter((p): p is InboundPeer =>
      !!p &&
      typeof p.id === 'string' &&
      typeof p.name === 'string' &&
      typeof p.tokenHash === 'string' &&
      typeof p.pairedAt === 'string'
    )
    return { outbound, inbound }
  }

  save(data: PeerStoreData): void {
    this.withLock(() => this.saveUnlocked(data))
  }

  private saveUnlocked(data: PeerStoreData): void {
    const filePath = this.getPath()
    const dir = dirname(filePath)
    mkdirSync(dir, { recursive: true })

    // Strip any accidental extra properties from inbound entries so plaintext
    // tokens can never be persisted in the inbound section.
    const sanitized: PeerStoreData = {
      outbound: data.outbound.map(({ id, name, url, token, addedAt }) => ({ id, name, url, token, addedAt })),
      inbound: data.inbound.map(({ id, name, tokenHash, pairedAt, lastUsedAt }) => ({
        id,
        name,
        tokenHash,
        pairedAt,
        ...(lastUsedAt !== undefined ? { lastUsedAt } : {})
      }))
    }

    const content = JSON.stringify(sanitized, null, 2) + '\n'
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
      if (this.platform !== 'win32') {
        chmodSync(tmpPath, 0o600)
      }
      this.renameWithRetry(tmpPath, filePath)
    } catch (err) {
      try { unlinkSync(tmpPath) } catch {}
      throw err
    }
  }

  private renameWithRetry(src: string, dest: string): void {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(src, dest)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (attempt < 4 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
          sleepSync(5 * (attempt + 1))
          continue
        }
        throw err
      }
    }
  }

  listOutbound(): OutboundPeer[] {
    return this.load().outbound
  }

  listInbound(): InboundPeer[] {
    return this.load().inbound
  }

  findOutboundByName(name: string): OutboundPeer | undefined {
    const needle = name.toLowerCase()
    return this.load().outbound.find((p) => p.name.toLowerCase() === needle)
  }

  findOutboundById(id: string): OutboundPeer | undefined {
    return this.load().outbound.find((p) => p.id === id)
  }

  addOutbound(input: { name: string; url: string; token: string }): OutboundPeer {
    const name = input.name.trim()
    if (!isValidPeerName(name)) {
      throw new Error('Peer name must be 1-32 characters using only letters, digits, ".", "_", or "-".')
    }
    if (!input.token || typeof input.token !== 'string' || !input.token.trim()) {
      throw new Error('Peer token must not be empty.')
    }
    const url = normalizePeerUrl(input.url)

    return this.withLock(() => {
      const data = this.load()
      if (data.outbound.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        throw new Error(`A remote peer named "${name}" already exists.`)
      }

      const peer: OutboundPeer = {
        id: randomUUID(),
        name,
        url,
        token: input.token.trim(),
        addedAt: new Date().toISOString()
      }
      data.outbound.push(peer)
      this.saveUnlocked(data)
      return peer
    })
  }

  removeOutbound(id: string): boolean {
    return this.withLock(() => {
      const data = this.load()
      const next = data.outbound.filter((p) => p.id !== id)
      if (next.length === data.outbound.length) return false
      data.outbound = next
      this.saveUnlocked(data)
      return true
    })
  }

  issueInbound(name: string): { peer: InboundPeer; token: string } {
    const trimmed = name.trim()
    if (!isValidInboundPeerName(trimmed)) {
      throw new Error('Peer name must be 1-64 printable characters.')
    }
    const token = generatePeerToken()
    const peer: InboundPeer = {
      id: randomUUID(),
      name: trimmed,
      tokenHash: hashToken(token),
      pairedAt: new Date().toISOString()
    }
    this.withLock(() => {
      const data = this.load()
      data.inbound.push(peer)
      this.saveUnlocked(data)
    })
    return { peer, token }
  }

  revokeInbound(id: string): boolean {
    return this.withLock(() => {
      const data = this.load()
      const next = data.inbound.filter((p) => p.id !== id)
      if (next.length === data.inbound.length) return false
      data.inbound = next
      this.saveUnlocked(data)
      return true
    })
  }

  touchInboundLastUsed(id: string, at: string = new Date().toISOString()): boolean {
    return this.withLock(() => {
      const data = this.load()
      const peer = data.inbound.find((p) => p.id === id)
      if (!peer) return false
      peer.lastUsedAt = at
      this.saveUnlocked(data)
      return true
    })
  }

  verifyInbound(authHeader: string | undefined): InboundPeer | null {
    return verifyBearerToken(authHeader, this.load().inbound)
  }

  /**
   * Atomically verify a bearer token and update its `lastUsedAt` timestamp
   * under the store lock. Returns the matched peer or `null` if invalid or
   * revoked (including when revoked while waiting for the store lock).
   */
  verifyAndTouchInbound(
    authHeader: string | undefined,
    at: string = new Date().toISOString()
  ): InboundPeer | null {
    if (!authHeader || !/^Bearer\s+\S+$/i.test(authHeader.trim())) return null
    return this.withLock(() => {
      const data = this.load()
      const matched = verifyBearerToken(authHeader, data.inbound)
      if (!matched) return null
      matched.lastUsedAt = at
      this.saveUnlocked(data)
      return { ...matched }
    })
  }
}

export type PinAttemptOutcome = 'allowed' | 'invalid' | 'blocked'

/**
 * In-memory per-IP sliding-window rate limiter for PIN validation attempts.
 * Shared across all routes that accept the aggregator PIN so concurrent or
 * cross-endpoint attempts cannot bypass the per-IP budget.
 */
export class PairingRateLimiter {
  private readonly failures = new Map<string, number[]>()

  constructor(
    private readonly maxFailedAttempts = 5,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now()
  ) {}

  isBlocked(ip: string): boolean {
    return this.prune(ip).length >= this.maxFailedAttempts
  }

  /**
   * Atomically check the per-IP budget, run a synchronous PIN validator, and
   * record the outcome in a single JS turn so concurrent in-flight requests
   * cannot exceed `maxFailedAttempts`.
   */
  attempt(ip: string, verify: () => boolean): PinAttemptOutcome {
    if (this.isBlocked(ip)) return 'blocked'
    if (verify()) {
      this.recordSuccess(ip)
      return 'allowed'
    }
    this.recordFailure(ip)
    return 'invalid'
  }

  recordFailure(ip: string): void {
    const recent = this.prune(ip)
    recent.push(this.now())
    this.failures.set(ip, recent)
  }

  recordSuccess(ip: string): void {
    this.failures.delete(ip)
  }

  cleanup(): void {
    const cutoff = this.now() - this.windowMs
    for (const [ip, timestamps] of this.failures) {
      const kept = timestamps.filter((t) => t > cutoff)
      if (kept.length === 0) this.failures.delete(ip)
      else this.failures.set(ip, kept)
    }
  }

  private prune(ip: string): number[] {
    const cutoff = this.now() - this.windowMs
    const existing = this.failures.get(ip)
    if (!existing) return []
    const kept = existing.filter((t) => t > cutoff)
    if (kept.length === 0) this.failures.delete(ip)
    else this.failures.set(ip, kept)
    return kept
  }
}
