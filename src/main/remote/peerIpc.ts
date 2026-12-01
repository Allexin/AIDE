import { hostname } from 'os'
import { logEvent } from '../diagnostics'
import {
  isValidRemotePeerPin,
  type RemoteInboundPeerInfo,
  type RemoteOutboundPeerInfo,
  type RemotePeerActionResult,
  type RemotePeerPairInput,
  type RemotePeerPairResult,
  type RemotePeerPingResult,
  type RemotePeersListResult
} from '../../shared/remotePeers'
import type { AgentInfo } from '../agents/agentMessaging'
import { listRemotePeerAgents, pairWithRemotePeer, type PairResult, type PairWithRemotePeerOptions } from './peerClient'
import { isValidPeerName, normalizePeerUrl, type InboundPeer, type OutboundPeer, type PeerStore } from './peerStore'

const DEFAULT_PING_TIMEOUT_MS = 2500
const MAX_LOCAL_PEER_NAME_LEN = 64

const SAFE_STORE_MESSAGES = new Set([
  'Peer store file does not contain a valid JSON object.',
  'Peer store "outbound" field is not an array.',
  'Peer store "inbound" field is not an array.',
  'Timed out waiting for peer store lock.'
])

const SAFE_FS_CODES = new Set([
  'EACCES',
  'EPERM',
  'ENOENT',
  'EISDIR',
  'ENOTDIR',
  'ENOSPC',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'EROFS'
])

const SAFE_PAIR_MESSAGES = new Set([
  'Invalid PIN.',
  'Too many failed pairing attempts. Try again later.',
  'PIN must be exactly 6 digits.',
  'Peer name must be 1-32 characters using only letters, digits, ".", "_", or "-".',
  'Local peer name must be 1-64 printable characters.',
  'Peer URL must not be empty.',
  'Peer URL must not contain whitespace.',
  'Peer URL must not contain credentials.',
  'Remote peer returned an invalid response.',
  'Remote peer did not issue a valid pairing response.',
  ...SAFE_STORE_MESSAGES
])

const TLS_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'EPROTO'
])

export interface RemotePeersIpcDeps {
  peerStore: PeerStore
  localHostname?: () => string
  pairTimeoutMs?: number
  pingTimeoutMs?: number
  pairFn?: (
    url: string,
    pin: string,
    localPeerName: string,
    options: PairWithRemotePeerOptions
  ) => Promise<PairResult>
  listAgentsFn?: (peer: OutboundPeer, timeoutMs?: number) => Promise<AgentInfo[]>
}

export interface RemotePeersIpcHandlers {
  list: () => RemotePeersListResult
  pair: (input: unknown) => Promise<RemotePeerPairResult>
  removeOutbound: (input: unknown) => RemotePeerActionResult
  revokeInbound: (input: unknown) => RemotePeerActionResult
  ping: (input: unknown) => Promise<RemotePeerPingResult>
}

/**
 * Strip `token` (and any unknown fields) so plaintext outbound tokens never
 * cross IPC into the renderer process.
 */
export function toOutboundPeerInfo(peer: OutboundPeer): RemoteOutboundPeerInfo {
  return {
    id: peer.id,
    name: peer.name,
    url: peer.url,
    addedAt: peer.addedAt
  }
}

/**
 * Strip `tokenHash` (and any unknown fields) before sending inbound clients to
 * the renderer process.
 */
export function toInboundPeerInfo(peer: InboundPeer): RemoteInboundPeerInfo {
  return {
    id: peer.id,
    name: peer.name,
    pairedAt: peer.pairedAt,
    ...(peer.lastUsedAt !== undefined ? { lastUsedAt: peer.lastUsedAt } : {})
  }
}

/**
 * Normalize this machine's hostname for sending as `peerName` when pairing with
 * a remote AIDE aggregator (1-64 printable characters, fallback `'aide-peer'`).
 */
export function sanitizeLocalPeerName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_LOCAL_PEER_NAME_LEN)
  return cleaned || 'aide-peer'
}

/**
 * Map a PeerStore error to a safe message and error code so raw JSON parse
 * errors (which may quote fragments containing plaintext tokens) are never
 * exposed via IPC or diagnostics.
 */
export function formatSafeStoreError(err: unknown): { code: string; message: string } {
  if (err instanceof SyntaxError) {
    return { code: 'INVALID_JSON', message: 'Peer store file is corrupted and could not be parsed.' }
  }
  if (err instanceof Error && SAFE_STORE_MESSAGES.has(err.message)) {
    return { code: 'STORE_INVALID', message: err.message }
  }
  const code = typeof err === 'object' && err !== null && typeof (err as NodeJS.ErrnoException).code === 'string'
    ? (err as NodeJS.ErrnoException).code!
    : null
  if (code && SAFE_FS_CODES.has(code)) {
    return { code, message: `Could not access peer store (${code}).` }
  }
  return { code: 'STORE_ERROR', message: 'Could not access peer store.' }
}

function mapNetworkFailureMessage(code: string | null, rawMessage: string): string | null {
  if (code === 'ECONNREFUSED' || /\bECONNREFUSED\b/.test(rawMessage)) return 'Connection refused.'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /\b(?:ENOTFOUND|EAI_AGAIN)\b/.test(rawMessage)) return 'Host not found.'
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || /\b(?:EHOSTUNREACH|ENETUNREACH)\b/.test(rawMessage)) return 'Host unreachable.'
  if (code === 'ETIMEDOUT' || /\bETIMEDOUT\b/.test(rawMessage) || /^Request timed out after \d+ms$/i.test(rawMessage) || /timed out/i.test(rawMessage)) {
    return 'Connection timed out.'
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || /\b(?:ECONNRESET|EPIPE|ECONNABORTED)\b/.test(rawMessage)) {
    return 'Connection closed unexpectedly.'
  }
  if (code && TLS_ERROR_CODES.has(code)) {
    return 'TLS handshake or certificate verification failed.'
  }
  return null
}

/**
 * Map a ping failure to a safe renderer-facing message without forwarding
 * arbitrary remote HTTP response bodies (which could echo the Authorization
 * header or bearer token).
 */
export function formatSafePingError(err: unknown): string {
  const code = typeof err === 'object' && err !== null && typeof (err as NodeJS.ErrnoException).code === 'string'
    ? (err as NodeJS.ErrnoException).code!
    : null
  const rawMessage = err instanceof Error ? err.message : ''

  if (rawMessage === 'Unauthorized (token may have been revoked)') {
    return 'Unauthorized (token may have been revoked).'
  }
  if (
    rawMessage === 'Invalid JSON response from remote peer' ||
    rawMessage === 'Invalid agent list response from remote peer' ||
    rawMessage === 'Remote peer returned malformed agent record' ||
    rawMessage === 'Remote peer response exceeded size limit.'
  ) {
    return 'Remote peer returned an invalid response.'
  }
  const httpMatch = /^HTTP (\d{3})$/.exec(rawMessage)
  if (httpMatch) {
    return `Remote peer returned HTTP ${httpMatch[1]}.`
  }

  const networkMsg = mapNetworkFailureMessage(code, rawMessage)
  if (networkMsg) return networkMsg

  return 'Remote peer returned an error.'
}

/**
 * Map a pairing failure to a safe renderer-facing message without forwarding
 * arbitrary remote response bodies or raw store parse fragments.
 */
export function formatSafePairError(rawMessage: string): string {
  if (SAFE_PAIR_MESSAGES.has(rawMessage)) return rawMessage
  const httpMatch = /^Pairing failed \(HTTP (\d{3})\)\.$/.exec(rawMessage)
  if (httpMatch) return `Pairing failed (HTTP ${httpMatch[1]}).`
  if (rawMessage.startsWith('Unsupported peer URL protocol ')) {
    return 'Unsupported peer URL protocol. Use http:// or https://.'
  }
  if (rawMessage.startsWith('Invalid peer URL:')) {
    return 'Invalid peer URL.'
  }
  if (rawMessage.startsWith('Peer URL is missing a host:')) {
    return 'Peer URL is missing a host.'
  }
  if (rawMessage.startsWith('Could not read peer store:')) {
    const suffix = rawMessage.slice('Could not read peer store:'.length).trim()
    if (SAFE_STORE_MESSAGES.has(suffix)) return suffix
    return 'Peer store file is corrupted and could not be parsed.'
  }
  if (rawMessage.startsWith('Could not reach remote peer:')) {
    const suffix = rawMessage.slice('Could not reach remote peer:'.length).trim()
    const networkMsg = mapNetworkFailureMessage(null, suffix)
    return networkMsg ? `Could not reach remote peer: ${networkMsg}` : 'Could not reach remote peer.'
  }
  return 'Pairing failed on the remote peer.'
}

function extractId(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const id = (input as { id?: unknown }).id
  if (typeof id !== 'string') return null
  const trimmed = id.trim()
  return trimmed ? trimmed : null
}

function extractPairInput(input: unknown): RemotePeerPairInput | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const obj = input as { name?: unknown; url?: unknown; pin?: unknown }
  if (typeof obj.name !== 'string' || typeof obj.url !== 'string' || typeof obj.pin !== 'string') {
    return null
  }
  return { name: obj.name, url: obj.url, pin: obj.pin }
}

/**
 * Create the main-process handlers backing the `remote-peers:*` IPC channels.
 * Never returns plaintext tokens, token hashes, raw store parse fragments, or
 * arbitrary remote error bodies to callers.
 */
export function createRemotePeersIpcHandlers(deps: RemotePeersIpcDeps): RemotePeersIpcHandlers {
  const getHostname = deps.localHostname ?? (() => hostname())
  const doPair = deps.pairFn ?? pairWithRemotePeer
  const doListAgents = deps.listAgentsFn ?? listRemotePeerAgents
  const pingTimeoutMs = deps.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS
  const inFlightPairAliases = new Set<string>()

  return {
    list(): RemotePeersListResult {
      try {
        const data = deps.peerStore.load()
        return {
          outbound: data.outbound.map(toOutboundPeerInfo),
          inbound: data.inbound.map(toInboundPeerInfo)
        }
      } catch (err) {
        const safe = formatSafeStoreError(err)
        logEvent('remote-peers-list-failed', { code: safe.code, message: safe.message }, 'warn')
        throw new Error(safe.message)
      }
    },

    async pair(input: unknown): Promise<RemotePeerPairResult> {
      const parsed = extractPairInput(input)
      if (!parsed) {
        return { ok: false, error: 'Invalid pairing request.' }
      }

      const trimmedName = parsed.name.trim()
      if (!isValidPeerName(trimmedName)) {
        return { ok: false, error: 'Peer name must be 1-32 characters using only letters, digits, ".", "_", or "-".' }
      }

      let normalizedUrl: string
      try {
        normalizedUrl = normalizePeerUrl(parsed.url)
      } catch (err) {
        return { ok: false, error: formatSafePairError(err instanceof Error ? err.message : '') }
      }

      const trimmedPin = parsed.pin.trim()
      if (!isValidRemotePeerPin(trimmedPin)) {
        return { ok: false, error: 'PIN must be exactly 6 digits.' }
      }

      const aliasKey = trimmedName.toLowerCase()
      if (inFlightPairAliases.has(aliasKey)) {
        return { ok: false, error: `Pairing for "${trimmedName}" is already in progress.` }
      }

      try {
        if (deps.peerStore.findOutboundByName(trimmedName)) {
          return { ok: false, error: `A remote peer named "${trimmedName}" already exists.` }
        }
      } catch (err) {
        const safe = formatSafeStoreError(err)
        logEvent('remote-peer-pair-store-read-failed', { code: safe.code, message: safe.message }, 'warn')
        return { ok: false, error: safe.message }
      }

      inFlightPairAliases.add(aliasKey)
      let result: PairResult
      try {
        const localPeerName = sanitizeLocalPeerName(getHostname())
        result = await doPair(normalizedUrl, trimmedPin, localPeerName, {
          store: deps.peerStore,
          peerAlias: trimmedName,
          ...(deps.pairTimeoutMs !== undefined ? { timeoutMs: deps.pairTimeoutMs } : {})
        })
      } catch (err) {
        const safe = formatSafeStoreError(err)
        if (safe.code !== 'STORE_ERROR') {
          logEvent('remote-peer-pair-failed', { code: safe.code, message: safe.message }, 'warn')
          return { ok: false, error: safe.message }
        }
        return { ok: false, error: formatSafePairError(err instanceof Error ? err.message : '') }
      } finally {
        inFlightPairAliases.delete(aliasKey)
      }

      if (!result.ok) {
        try {
          if (deps.peerStore.findOutboundByName(trimmedName)) {
            return { ok: false, error: `A remote peer named "${trimmedName}" already exists.` }
          }
        } catch {
          // Ignore secondary lookup errors; fall through to safe pair error mapping.
        }
        return { ok: false, error: formatSafePairError(result.error) }
      }

      const safePeer = toOutboundPeerInfo(result.peer)
      logEvent('remote-peer-outbound-added', { id: safePeer.id, name: safePeer.name, url: safePeer.url })
      return { ok: true, peer: safePeer }
    },

    removeOutbound(input: unknown): RemotePeerActionResult {
      const id = extractId(input)
      if (!id) {
        return { ok: false, error: 'Invalid peer ID.' }
      }
      try {
        const removed = deps.peerStore.removeOutbound(id)
        if (removed) logEvent('remote-peer-outbound-removed', { id })
        return { ok: true, removed }
      } catch (err) {
        const safe = formatSafeStoreError(err)
        logEvent('remote-peer-outbound-remove-failed', { id, code: safe.code, message: safe.message }, 'warn')
        return { ok: false, error: safe.message }
      }
    },

    revokeInbound(input: unknown): RemotePeerActionResult {
      const id = extractId(input)
      if (!id) {
        return { ok: false, error: 'Invalid client ID.' }
      }
      try {
        const removed = deps.peerStore.revokeInbound(id)
        if (removed) logEvent('remote-peer-inbound-revoked', { id })
        return { ok: true, removed }
      } catch (err) {
        const safe = formatSafeStoreError(err)
        logEvent('remote-peer-inbound-revoke-failed', { id, code: safe.code, message: safe.message }, 'warn')
        return { ok: false, error: safe.message }
      }
    },

    async ping(input: unknown): Promise<RemotePeerPingResult> {
      const id = extractId(input)
      if (!id) {
        return { ok: false, error: 'Invalid peer ID.' }
      }

      let peer: OutboundPeer | undefined
      try {
        peer = deps.peerStore.findOutboundById(id)
      } catch (err) {
        const safe = formatSafeStoreError(err)
        logEvent('remote-peer-ping-store-failed', { id, code: safe.code, message: safe.message }, 'warn')
        return { ok: false, error: safe.message }
      }

      if (!peer) {
        return { ok: false, error: 'Remote peer not found.' }
      }

      try {
        const agents = await doListAgents(peer, pingTimeoutMs)
        return { ok: true, agentCount: agents.length }
      } catch (err) {
        return { ok: false, error: formatSafePingError(err) }
      }
    }
  }
}
