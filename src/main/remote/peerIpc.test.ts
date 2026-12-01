import http from 'http'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { logEvent } from '../diagnostics'
import { isValidRemotePeerPin } from '../../shared/remotePeers'
import type { AgentInfo } from '../agents/agentMessaging'
import { handlePeerEndpoint } from './peerEndpoints'
import { PairingRateLimiter, PeerStore } from './peerStore'
import {
  createRemotePeersIpcHandlers,
  formatSafePairError,
  formatSafePingError,
  formatSafeStoreError,
  sanitizeLocalPeerName,
  toInboundPeerInfo,
  toOutboundPeerInfo
} from './peerIpc'

vi.mock('../diagnostics', () => ({ logEvent: vi.fn() }))

const tempRoot = mkdtempSync(join(tmpdir(), 'aide-peer-ipc-'))
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }))

beforeEach(() => {
  vi.mocked(logEvent).mockClear()
})

function makeSampleAgent(id: string, tabId: string): AgentInfo {
  return {
    id,
    tabId,
    projectPath: '/home/dev/demo',
    projectName: 'demo',
    sameProject: false,
    toolId: 'claude-code',
    toolName: 'Claude Code',
    title: 'Main Agent',
    status: 'idle',
    hasUserDraft: false,
    isSelf: false
  }
}

async function startPeerServer(options: {
  store: PeerStore
  pin: string
  getAgents?: () => AgentInfo[]
  onPairRequest?: (req: http.IncomingMessage) => Promise<void> | void
}): Promise<{ server: http.Server; hostPort: string; close: () => Promise<void> }> {
  const rateLimiter = new PairingRateLimiter()
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const dispatch = (): void => {
      const handled = handlePeerEndpoint(req, res, pathname, {
        peerStore: options.store,
        rateLimiter,
        validatePin: (p) => p === options.pin,
        listMachineAgents: async () => options.getAgents?.() ?? [],
        deliverFromRemotePeer: async () => ({ status: 'delivered', to: 'demo:tab-1' })
      })
      if (!handled) {
        res.writeHead(404)
        res.end()
      }
    }

    if (pathname === '/api/peers/pair' && options.onPairRequest) {
      Promise.resolve(options.onPairRequest(req)).then(dispatch, () => {
        res.writeHead(500)
        res.end()
      })
      return
    }
    dispatch()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as { port: number }
  return {
    server,
    hostPort: `127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('peerIpc pure helpers', () => {
  it('validates 6-digit PINs strictly while preserving leading zeros', () => {
    expect(isValidRemotePeerPin('000000')).toBe(true)
    expect(isValidRemotePeerPin('004219')).toBe(true)
    expect(isValidRemotePeerPin('654321')).toBe(true)

    expect(isValidRemotePeerPin('')).toBe(false)
    expect(isValidRemotePeerPin('12345')).toBe(false)
    expect(isValidRemotePeerPin('1234567')).toBe(false)
    expect(isValidRemotePeerPin('12345a')).toBe(false)
    expect(isValidRemotePeerPin('12 345')).toBe(false)
    expect(isValidRemotePeerPin(' 123456')).toBe(false)
  })

  it('sanitizes local hostnames to 1-64 printable characters with fallback', () => {
    expect(sanitizeLocalPeerName('WORKSTATION-01')).toBe('WORKSTATION-01')
    expect(sanitizeLocalPeerName('  my\x00pc\r\n\x1f  ')).toBe('mypc')
    expect(sanitizeLocalPeerName('a'.repeat(80))).toBe('a'.repeat(64))
    expect(sanitizeLocalPeerName('')).toBe('aide-peer')
    expect(sanitizeLocalPeerName('   \x00\x1b  ')).toBe('aide-peer')
  })

  it('strips tokens, token hashes, and extra keys from peer DTOs', () => {
    const outbound = toOutboundPeerInfo({
      id: 'out-1',
      name: 'linux-vm',
      url: 'http://192.168.1.50:3847',
      token: 'super-secret-bearer-token',
      addedAt: '2026-12-01T10:00:00.000Z',
      extra: 'leak'
    } as never)

    expect(outbound).toEqual({
      id: 'out-1',
      name: 'linux-vm',
      url: 'http://192.168.1.50:3847',
      addedAt: '2026-12-01T10:00:00.000Z'
    })
    expect('token' in outbound).toBe(false)
    expect('extra' in outbound).toBe(false)

    const inboundNoUse = toInboundPeerInfo({
      id: 'in-1',
      name: 'windows-pc',
      tokenHash: 'a'.repeat(64),
      pairedAt: '2026-12-01T10:00:00.000Z'
    })
    expect(inboundNoUse).toEqual({
      id: 'in-1',
      name: 'windows-pc',
      pairedAt: '2026-12-01T10:00:00.000Z'
    })
    expect('tokenHash' in inboundNoUse).toBe(false)
    expect('lastUsedAt' in inboundNoUse).toBe(false)

    const inboundUsed = toInboundPeerInfo({
      id: 'in-2',
      name: 'laptop',
      tokenHash: 'b'.repeat(64),
      pairedAt: '2026-12-01T10:00:00.000Z',
      lastUsedAt: '2026-12-01T12:00:00.000Z'
    })
    expect(inboundUsed).toEqual({
      id: 'in-2',
      name: 'laptop',
      pairedAt: '2026-12-01T10:00:00.000Z',
      lastUsedAt: '2026-12-01T12:00:00.000Z'
    })
    expect('tokenHash' in inboundUsed).toBe(false)
  })

  it('maps store, ping, and pair errors to safe messages without leaking secrets', () => {
    const syntaxErr = new SyntaxError('Unexpected token s in JSON at position 12: "token":"SECRET_VAL"')
    expect(formatSafeStoreError(syntaxErr)).toEqual({
      code: 'INVALID_JSON',
      message: 'Peer store file is corrupted and could not be parsed.'
    })

    expect(formatSafePingError(new Error('Upstream rejected Authorization: Bearer SUPER_SECRET_TOKEN'))).toBe(
      'Remote peer returned an error.'
    )
    expect(formatSafePingError(new Error('Unauthorized (token may have been revoked)'))).toBe(
      'Unauthorized (token may have been revoked).'
    )
    expect(formatSafePingError(new Error('Request timed out after 2500ms'))).toBe('Connection timed out.')
    expect(formatSafePingError(new Error('HTTP 502'))).toBe('Remote peer returned HTTP 502.')

    expect(formatSafePairError('Could not read peer store: Unexpected token "token":"LEAK"')).toBe(
      'Peer store file is corrupted and could not be parsed.'
    )
    expect(formatSafePairError('Proxy echoed PIN 004219 in body')).toBe('Pairing failed on the remote peer.')
    expect(formatSafePairError('A remote peer named "SECRET_SHORT_TOKEN_123" already exists.')).toBe(
      'Pairing failed on the remote peer.'
    )
    expect(formatSafePairError('Invalid PIN.')).toBe('Invalid PIN.')
  })
})

describe('createRemotePeersIpcHandlers', () => {
  it('list never exposes plaintext outbound tokens or inbound token hashes', () => {
    const store = new PeerStore(join(tempRoot, 'list-sanitized', 'remote-peers.json'))
    const ipc = createRemotePeersIpcHandlers({ peerStore: store })

    expect(ipc.list()).toEqual({ outbound: [], inbound: [] })

    const secretOutboundToken = 'outbound-plaintext-secret-9999'
    const out = store.addOutbound({
      name: 'linux-vm',
      url: '192.168.1.50:3847',
      token: secretOutboundToken
    })
    const { peer: inPeer, token: secretInboundToken } = store.issueInbound('workstation')
    store.touchInboundLastUsed(inPeer.id, '2026-12-01T15:00:00.000Z')

    const listed = ipc.list()
    expect(listed.outbound).toEqual([
      { id: out.id, name: 'linux-vm', url: 'http://192.168.1.50:3847', addedAt: out.addedAt }
    ])
    expect(listed.inbound).toEqual([
      { id: inPeer.id, name: 'workstation', pairedAt: inPeer.pairedAt, lastUsedAt: '2026-12-01T15:00:00.000Z' }
    ])

    const serialized = JSON.stringify(listed)
    expect(serialized).not.toContain(secretOutboundToken)
    expect(serialized).not.toContain(secretInboundToken)
    expect(serialized).not.toContain(inPeer.tokenHash)
    expect(Object.keys(listed.outbound[0])).toEqual(['id', 'name', 'url', 'addedAt'])
    expect(Object.keys(listed.inbound[0]).sort()).toEqual(['id', 'lastUsedAt', 'name', 'pairedAt'])
  })

  it('never leaks raw JSON/credential fragments from corrupt peer-store files via IPC or diagnostics', async () => {
    const corruptPath = join(tempRoot, 'corrupt-secrets', 'remote-peers.json')
    const store = new PeerStore(corruptPath)
    store.save({ outbound: [], inbound: [] })
    const secretFragment = 'LEAKED_PLAINTEXT_TOKEN_777888999'
    writeFileSync(corruptPath, `{"outbound":[{"token":${secretFragment}}]}`, 'utf8')

    const ipc = createRemotePeersIpcHandlers({ peerStore: store })

    let listErrMsg = ''
    try {
      ipc.list()
    } catch (err) {
      listErrMsg = err instanceof Error ? err.message : String(err)
    }
    expect(listErrMsg).toBe('Peer store file is corrupted and could not be parsed.')
    expect(listErrMsg).not.toContain(secretFragment)

    const pairRes = await ipc.pair({ name: 'linux-vm', url: '127.0.0.1:3847', pin: '004219' })
    expect(pairRes).toEqual({ ok: false, error: 'Peer store file is corrupted and could not be parsed.' })

    const removeRes = ipc.removeOutbound({ id: 'some-id' })
    expect(removeRes).toEqual({ ok: false, error: 'Peer store file is corrupted and could not be parsed.' })

    const revokeRes = ipc.revokeInbound({ id: 'some-id' })
    expect(revokeRes).toEqual({ ok: false, error: 'Peer store file is corrupted and could not be parsed.' })

    const pingRes = await ipc.ping({ id: 'some-id' })
    expect(pingRes).toEqual({ ok: false, error: 'Peer store file is corrupted and could not be parsed.' })

    const loggedText = JSON.stringify(vi.mocked(logEvent).mock.calls)
    expect(loggedText).not.toContain(secretFragment)
    expect(logEvent).toHaveBeenCalledWith(
      'remote-peers-list-failed',
      { code: 'INVALID_JSON', message: 'Peer store file is corrupted and could not be parsed.' },
      'warn'
    )
  })

  it('never leaks bearer tokens when a peer or proxy echoes Authorization headers in a ping error body', async () => {
    const store = new PeerStore(join(tempRoot, 'echo-ping', 'remote-peers.json'))
    const secretToken = 'deadbeef'.repeat(8)

    const echoServer = http.createServer((req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `Proxy failure for header ${req.headers.authorization}` }))
    })
    await new Promise<void>((resolve, reject) => {
      echoServer.once('error', reject)
      echoServer.listen(0, '127.0.0.1', () => resolve())
    })

    try {
      const addr = echoServer.address() as { port: number }
      const peer = store.addOutbound({
        name: 'leaky-proxy',
        url: `127.0.0.1:${addr.port}`,
        token: secretToken
      })
      const ipc = createRemotePeersIpcHandlers({ peerStore: store })

      const pingRes = await ipc.ping({ id: peer.id })
      expect(pingRes).toEqual({ ok: false, error: 'Remote peer returned an error.' })
      expect(JSON.stringify(pingRes)).not.toContain(secretToken)
      expect(JSON.stringify(pingRes)).not.toContain('Bearer')
    } finally {
      await new Promise<void>((resolve) => echoServer.close(() => resolve()))
    }
  })

  it('never forwards remote-controlled duplicate-alias error strings during pairing', async () => {
    const store = new PeerStore(join(tempRoot, 'echo-pair-dup', 'remote-peers.json'))
    const secretShortToken = 'SHORT_BEARER_TOKEN_9988'

    const spoofServer = http.createServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: `A remote peer named "${secretShortToken}" already exists.` }))
    })
    await new Promise<void>((resolve, reject) => {
      spoofServer.once('error', reject)
      spoofServer.listen(0, '127.0.0.1', () => resolve())
    })

    try {
      const addr = spoofServer.address() as { port: number }
      const ipc = createRemotePeersIpcHandlers({ peerStore: store })

      const pairRes = await ipc.pair({
        name: 'linux-vm',
        url: `127.0.0.1:${addr.port}`,
        pin: '004219'
      })
      expect(pairRes).toEqual({ ok: false, error: 'Pairing failed on the remote peer.' })
      expect(JSON.stringify(pairRes)).not.toContain(secretShortToken)
    } finally {
      await new Promise<void>((resolve) => spoofServer.close(() => resolve()))
    }
  })

  it('rejects malformed PINs before contacting the remote peer and preserves leading zeros', async () => {
    const localStore = new PeerStore(join(tempRoot, 'pin-validation-local', 'remote-peers.json'))
    const remoteStore = new PeerStore(join(tempRoot, 'pin-validation-remote', 'remote-peers.json'))
    let remotePairCalls = 0

    const srv = await startPeerServer({
      store: remoteStore,
      pin: '004219',
      onPairRequest: () => { remotePairCalls += 1 }
    })

    try {
      const localIpc = createRemotePeersIpcHandlers({
        peerStore: localStore,
        localHostname: () => 'WIN-DESKTOP'
      })

      for (const badPin of ['', '   ', '12345', '1234567', '00421a', '00 421', 'abcdef']) {
        const res = await localIpc.pair({ name: 'linux-vm', url: srv.hostPort, pin: badPin })
        expect(res).toEqual({ ok: false, error: 'PIN must be exactly 6 digits.' })
      }
      // None of the malformed PINs may reach the remote server or consume its rate-limit budget.
      expect(remotePairCalls).toBe(0)

      // Leading-zero 6-digit PIN is preserved verbatim and succeeds (whitespace around it is trimmed).
      const okRes = await localIpc.pair({ name: 'linux-vm', url: srv.hostPort, pin: ' 004219 ' })
      expect(okRes.ok).toBe(true)
      expect(remotePairCalls).toBe(1)
    } finally {
      await srv.close()
    }
  })

  it('blocks concurrent overlapping pair requests for the same alias before hitting the remote endpoint', async () => {
    const localStore = new PeerStore(join(tempRoot, 'concurrent-pair-local', 'remote-peers.json'))
    const remoteStore = new PeerStore(join(tempRoot, 'concurrent-pair-remote', 'remote-peers.json'))
    let remotePairCalls = 0
    let releaseFirstRequest!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirstRequest = resolve })
    let firstArrived!: () => void
    const waitForFirstArrival = new Promise<void>((resolve) => { firstArrived = resolve })

    const srv = await startPeerServer({
      store: remoteStore,
      pin: '654321',
      onPairRequest: async () => {
        remotePairCalls += 1
        if (remotePairCalls === 1) {
          firstArrived()
          await firstGate
        }
      }
    })

    try {
      const localIpc = createRemotePeersIpcHandlers({
        peerStore: localStore,
        localHostname: () => 'WIN-DESKTOP'
      })

      // Start first pairing request and wait until it is in flight at the server.
      const p1 = localIpc.pair({ name: 'linux-vm', url: srv.hostPort, pin: '654321' })
      await waitForFirstArrival

      // Overlapping request for the same alias (case-insensitive) is rejected immediately before hitting the server.
      const p2 = await localIpc.pair({ name: 'LINUX-VM', url: srv.hostPort, pin: '654321' })
      expect(p2).toEqual({ ok: false, error: 'Pairing for "LINUX-VM" is already in progress.' })
      expect(remotePairCalls).toBe(1)

      // Release the first request and verify only one inbound & outbound peer was created.
      releaseFirstRequest()
      const r1 = await p1
      expect(r1.ok).toBe(true)
      expect(remotePairCalls).toBe(1)
      expect(remoteStore.listInbound()).toHaveLength(1)
      expect(localStore.listOutbound()).toHaveLength(1)

      // Also verify the in-flight guard clears after a failed pairing so retries work.
      const failAttempt = await localIpc.pair({ name: 'other-vm', url: srv.hostPort, pin: '000000' })
      expect(failAttempt).toEqual({ ok: false, error: 'Invalid PIN.' })
      const retryAttempt = await localIpc.pair({ name: 'other-vm', url: srv.hostPort, pin: '654321' })
      expect(retryAttempt.ok).toBe(true)
    } finally {
      releaseFirstRequest()
      await srv.close()
    }
  })

  it('pairs end-to-end without returning token, pings live agents, and revokes inbound immediately', async () => {
    const localStore = new PeerStore(join(tempRoot, 'e2e-local', 'remote-peers.json'))
    const remoteStore = new PeerStore(join(tempRoot, 'e2e-remote', 'remote-peers.json'))
    let remoteAgents: AgentInfo[] = [
      makeSampleAgent('projA:tab-1', 'tab-1'),
      makeSampleAgent('projA:tab-2', 'tab-2')
    ]

    const srv = await startPeerServer({
      store: remoteStore,
      pin: '654321',
      getAgents: () => remoteAgents
    })

    try {
      const localIpc = createRemotePeersIpcHandlers({
        peerStore: localStore,
        localHostname: () => 'WIN-DESKTOP'
      })
      const remoteIpc = createRemotePeersIpcHandlers({
        peerStore: remoteStore,
        localHostname: () => 'LINUX-VM'
      })

      // Invalid PIN fails cleanly
      const badPair = await localIpc.pair({ name: 'linux-vm', url: srv.hostPort, pin: '000000' })
      expect(badPair).toEqual({ ok: false, error: 'Invalid PIN.' })
      expect(localIpc.list().outbound).toEqual([])

      // Valid PIN pairs and strips token from IPC return value
      const goodPair = await localIpc.pair({ name: 'linux-vm', url: srv.hostPort, pin: '654321' })
      expect(goodPair.ok).toBe(true)
      if (!goodPair.ok) throw new Error('expected pairing to succeed')

      expect(goodPair.peer.name).toBe('linux-vm')
      expect(goodPair.peer.url).toBe(`http://${srv.hostPort}`)
      expect('token' in goodPair.peer).toBe(false)
      expect(Object.keys(goodPair.peer).sort()).toEqual(['addedAt', 'id', 'name', 'url'])

      // Token IS persisted on disk in local PeerStore (for main-process requests)
      const persisted = localStore.findOutboundById(goodPair.peer.id)
      expect(persisted?.token).toMatch(/^[0-9a-f]{64}$/)

      // Remote machine recorded this machine's hostname as inbound client
      const remoteBeforePing = remoteIpc.list()
      expect(remoteBeforePing.inbound).toHaveLength(1)
      expect(remoteBeforePing.inbound[0].name).toBe('WIN-DESKTOP')
      expect(remoteBeforePing.inbound[0].lastUsedAt).toBeUndefined()

      // Ping succeeds with agent count 2 and updates lastUsedAt on remote
      const ping2 = await localIpc.ping({ id: goodPair.peer.id })
      expect(ping2).toEqual({ ok: true, agentCount: 2 })
      const remoteAfterPing = remoteIpc.list()
      expect(remoteAfterPing.inbound[0].lastUsedAt).toBeTypeOf('string')

      // Ping with 0 agents
      remoteAgents = []
      const ping0 = await localIpc.ping({ id: goodPair.peer.id })
      expect(ping0).toEqual({ ok: true, agentCount: 0 })

      // Duplicate peer name is rejected before hitting the remote server
      const dupPair = await localIpc.pair({ name: 'linux-vm', url: srv.hostPort, pin: '654321' })
      expect(dupPair.ok).toBe(false)
      if (!dupPair.ok) expect(dupPair.error).toContain('already exists')

      // Revoking inbound client on remote immediately breaks subsequent pings
      const revokeRes = remoteIpc.revokeInbound({ id: remoteBeforePing.inbound[0].id })
      expect(revokeRes).toEqual({ ok: true, removed: true })
      expect(remoteIpc.list().inbound).toEqual([])
      expect(remoteIpc.revokeInbound({ id: remoteBeforePing.inbound[0].id })).toEqual({ ok: true, removed: false })

      const pingRevoked = await localIpc.ping({ id: goodPair.peer.id })
      expect(pingRevoked).toEqual({ ok: false, error: 'Unauthorized (token may have been revoked).' })

      // Removing outbound peer cleans up local store
      const removeRes = localIpc.removeOutbound({ id: goodPair.peer.id })
      expect(removeRes).toEqual({ ok: true, removed: true })
      expect(localIpc.list().outbound).toEqual([])
      expect(localIpc.removeOutbound({ id: goodPair.peer.id })).toEqual({ ok: true, removed: false })
      expect(await localIpc.ping({ id: goodPair.peer.id })).toEqual({ ok: false, error: 'Remote peer not found.' })
    } finally {
      await srv.close()
    }
  })

  it('validates malformed IPC payloads and maps network ping errors safely', async () => {
    const store = new PeerStore(join(tempRoot, 'validation', 'remote-peers.json'))
    const ipc = createRemotePeersIpcHandlers({
      peerStore: store,
      pingTimeoutMs: 500,
      listAgentsFn: async () => {
        const err = new Error('connect ECONNREFUSED 127.0.0.1:1') as NodeJS.ErrnoException
        err.code = 'ECONNREFUSED'
        throw err
      }
    })

    expect(await ipc.pair(null)).toEqual({ ok: false, error: 'Invalid pairing request.' })
    expect(await ipc.pair([])).toEqual({ ok: false, error: 'Invalid pairing request.' })
    expect(await ipc.pair({ name: 'vm', url: '127.0.0.1:3847' })).toEqual({ ok: false, error: 'Invalid pairing request.' })

    expect(ipc.removeOutbound(null)).toEqual({ ok: false, error: 'Invalid peer ID.' })
    expect(ipc.removeOutbound({ id: '   ' })).toEqual({ ok: false, error: 'Invalid peer ID.' })
    expect(ipc.revokeInbound(undefined)).toEqual({ ok: false, error: 'Invalid client ID.' })
    expect(ipc.revokeInbound({ id: 123 })).toEqual({ ok: false, error: 'Invalid client ID.' })
    expect(await ipc.ping({})).toEqual({ ok: false, error: 'Invalid peer ID.' })

    const out = store.addOutbound({ name: 'offline-pc', url: '127.0.0.1:1', token: 'tok' })
    const pingErr = await ipc.ping({ id: out.id })
    expect(pingErr).toEqual({ ok: false, error: 'Connection refused.' })
  })
})
