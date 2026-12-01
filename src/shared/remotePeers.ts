/** Strict 6-digit pairing PIN format (string comparison preserves leading zeros). */
export const REMOTE_PEER_PIN_RE = /^\d{6}$/

export function isValidRemotePeerPin(pin: string): boolean {
  return REMOTE_PEER_PIN_RE.test(pin)
}

/** Renderer-safe view of a paired outbound remote peer (never includes plaintext token). */
export interface RemoteOutboundPeerInfo {
  id: string
  name: string
  url: string
  addedAt: string
}

/** Renderer-safe view of a paired inbound remote client (never includes tokenHash). */
export interface RemoteInboundPeerInfo {
  id: string
  name: string
  pairedAt: string
  lastUsedAt?: string
}

export interface RemotePeersListResult {
  outbound: RemoteOutboundPeerInfo[]
  inbound: RemoteInboundPeerInfo[]
}

export interface RemotePeerPairInput {
  name: string
  url: string
  pin: string
}

export type RemotePeerPairResult =
  | { ok: true; peer: RemoteOutboundPeerInfo }
  | { ok: false; error: string }

export type RemotePeerActionResult =
  | { ok: true; removed: boolean }
  | { ok: false; error: string }

export type RemotePeerPingResult =
  | { ok: true; agentCount: number }
  | { ok: false; error: string }
