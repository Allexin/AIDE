import http from 'http'
import { spawn } from 'child_process'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { logEvent } from '../diagnostics'
import {
  PairingRateLimiter,
  PeerStore,
  hashToken,
  isValidPeerName,
  normalizePeerUrl,
  verifyBearerToken
} from './peerStore'
import {
  listRemotePeerAgents,
  pairWithRemotePeer,
  sendRemotePeerMessage
} from './peerClient'
import {
  checkSharedPinQuery,
  handlePeerEndpoint,
  handleSharedPinAuth,
  isLoopbackAddress,
  requireLoopback
} from './peerEndpoints'
import type { AgentInfo, AgentSendResult } from '../agents/agentMessaging'

vi.mock('../diagnostics', () => ({ logEvent: vi.fn() }))

const tempRoot = mkdtempSync(join(tmpdir(), 'aide-peer-store-'))
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }))

describe('peerStore helpers', () => {
  it('validates peer names strictly for outbound addressing', () => {
    expect(isValidPeerName('linux-vm')).toBe(true)
    expect(isValidPeerName('PC_01.local')).toBe(true)
    expect(isValidPeerName('a')).toBe(true)
    expect(isValidPeerName('a'.repeat(32))).toBe(true)

    expect(isValidPeerName('')).toBe(false)
    expect(isValidPeerName('a'.repeat(33))).toBe(false)
    expect(isValidPeerName('has space')).toBe(false)
    expect(isValidPeerName('has:colon')).toBe(false)
    expect(isValidPeerName('@linux')).toBe(false)
    expect(isValidPeerName('foo/bar')).toBe(false)
  })

  it('normalizes peer URLs and rejects invalid or credentialed URLs', () => {
    expect(normalizePeerUrl('192.168.1.50:3847')).toBe('http://192.168.1.50:3847')
    expect(normalizePeerUrl('192.168.1.50')).toBe('http://192.168.1.50:3847')
    expect(normalizePeerUrl('http://192.168.1.50:3847/')).toBe('http://192.168.1.50:3847')
    expect(normalizePeerUrl('http://192.168.1.50:3847/some/path?x=1')).toBe('http://192.168.1.50:3847')
    expect(normalizePeerUrl('http://192.168.1.50:80/')).toBe('http://192.168.1.50:80')
    expect(normalizePeerUrl('https://box.tailnet.ts.net:8443/')).toBe('https://box.tailnet.ts.net:8443')
    expect(normalizePeerUrl('https://box.tailnet.ts.net/')).toBe('https://box.tailnet.ts.net')
    expect(normalizePeerUrl('[::1]:3847')).toBe('http://[::1]:3847')

    expect(() => normalizePeerUrl('')).toThrow()
    expect(() => normalizePeerUrl('   ')).toThrow()
    expect(() => normalizePeerUrl('ftp://192.168.1.50:3847')).toThrow()
    expect(() => normalizePeerUrl('http://user:pass@192.168.1.50:3847')).toThrow()
    expect(() => normalizePeerUrl('http://host with spaces:3847')).toThrow()
  })

  it('verifies bearer tokens with SHA-256 + timingSafeEqual and ignores malformed hashes', () => {
    const token = 'a'.repeat(64)
    const inbound = [
      { id: 'bad', name: 'corrupt', tokenHash: 'not-a-valid-hash', pairedAt: '2026-01-01T00:00:00Z' },
      { id: 'p1', name: 'linux-vm', tokenHash: hashToken(token), pairedAt: '2026-01-01T00:00:00Z' }
    ]

    expect(verifyBearerToken(`Bearer ${token}`, inbound)?.id).toBe('p1')
    expect(verifyBearerToken(`bearer ${token}`, inbound)?.id).toBe('p1')
    expect(verifyBearerToken(`Bearer ${'b'.repeat(64)}`, inbound)).toBeNull()
    expect(verifyBearerToken(`Basic ${token}`, inbound)).toBeNull()
    expect(verifyBearerToken('Bearer ', inbound)).toBeNull()
    expect(verifyBearerToken(`Bearer ${token} extra`, inbound)).toBeNull()
    expect(verifyBearerToken(undefined, inbound)).toBeNull()
  })
})

describe('PeerStore persistence, hashing, and revocation', () => {
  it('round-trips outbound and inbound peers, never persists plaintext inbound tokens, and revokes immediately', () => {
    const filePath = join(tempRoot, 'roundtrip', 'remote-peers.json')
    const store = new PeerStore(filePath)

    expect(store.load()).toEqual({ outbound: [], inbound: [] })

    const out = store.addOutbound({ name: 'linux-vm', url: '192.168.1.50:3847', token: 'out-secret-token' })
    expect(out.name).toBe('linux-vm')
    expect(out.url).toBe('http://192.168.1.50:3847')
    expect(out.token).toBe('out-secret-token')

    const { peer: inPeer, token: inToken } = store.issueInbound('windows-pc')
    expect(inToken).toMatch(/^[0-9a-f]{64}$/)
    expect(inPeer.tokenHash).toBe(hashToken(inToken))

    // Raw file on disk must never contain the inbound plaintext token
    const rawDisk = readFileSync(filePath, 'utf8')
    expect(rawDisk).not.toContain(inToken)
    expect(rawDisk).toContain(inPeer.tokenHash)
    expect(rawDisk).toContain('out-secret-token')

    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }

    // Separate PeerStore instance on the same file sees everything immediately
    const reader = new PeerStore(filePath)
    expect(reader.listOutbound()).toHaveLength(1)
    expect(reader.findOutboundByName('LINUX-VM')?.id).toBe(out.id)
    expect(reader.verifyInbound(`Bearer ${inToken}`)?.id).toBe(inPeer.id)

    // Updating lastUsedAt persists
    expect(reader.touchInboundLastUsed(inPeer.id, '2026-12-01T10:00:00.000Z')).toBe(true)
    expect(store.listInbound()[0].lastUsedAt).toBe('2026-12-01T10:00:00.000Z')

    // Revocation invalidates the bearer token immediately
    expect(store.revokeInbound(inPeer.id)).toBe(true)
    expect(store.revokeInbound(inPeer.id)).toBe(false)
    expect(reader.verifyInbound(`Bearer ${inToken}`)).toBeNull()

    // Removing outbound peer
    expect(store.removeOutbound(out.id)).toBe(true)
    expect(store.removeOutbound(out.id)).toBe(false)
    expect(reader.listOutbound()).toEqual([])
  })

  it('rejects duplicate (case-insensitive) and invalid outbound peer names', () => {
    const store = new PeerStore(join(tempRoot, 'dupes', 'remote-peers.json'))
    store.addOutbound({ name: 'Linux-Box', url: '10.0.0.2:3847', token: 'tok1' })

    expect(() => store.addOutbound({ name: 'linux-box', url: '10.0.0.3:3847', token: 'tok2' })).toThrow(/already exists/i)
    expect(() => store.addOutbound({ name: 'bad name', url: '10.0.0.3:3847', token: 'tok2' })).toThrow(/Peer name/)
    expect(() => store.addOutbound({ name: 'bad:name', url: '10.0.0.3:3847', token: 'tok2' })).toThrow(/Peer name/)
    expect(() => store.addOutbound({ name: 'valid', url: '10.0.0.3:3847', token: '   ' })).toThrow(/token/i)
  })
})

describe('PairingRateLimiter', () => {
  it('blocks an IP after 5 failed attempts within the window and resets on expiry or success', () => {
    let clock = 1_000_000
    const limiter = new PairingRateLimiter(5, 60_000, () => clock)

    for (let i = 0; i < 4; i++) {
      limiter.recordFailure('192.168.1.10')
      expect(limiter.isBlocked('192.168.1.10')).toBe(false)
    }
    limiter.recordFailure('192.168.1.10')
    expect(limiter.isBlocked('192.168.1.10')).toBe(true)
    // Other IPs remain unaffected
    expect(limiter.isBlocked('192.168.1.20')).toBe(false)

    // After sliding window passes, IP is unblocked
    clock += 60_001
    expect(limiter.isBlocked('192.168.1.10')).toBe(false)

    // Success clears prior failures
    limiter.recordFailure('192.168.1.30')
    limiter.recordFailure('192.168.1.30')
    limiter.recordSuccess('192.168.1.30')
    for (let i = 0; i < 4; i++) limiter.recordFailure('192.168.1.30')
    expect(limiter.isBlocked('192.168.1.30')).toBe(false)
    limiter.recordFailure('192.168.1.30')
    expect(limiter.isBlocked('192.168.1.30')).toBe(true)

    clock += 60_001
    limiter.cleanup()
    expect(limiter.isBlocked('192.168.1.30')).toBe(false)
  })
})

describe('Peer HTTP endpoints and peerClient end-to-end', () => {
  it('pairs via PIN with rate limiting, authenticates agents/send with bearer token, and respects revocation', async () => {
    const serverStore = new PeerStore(join(tempRoot, 'e2e-server', 'remote-peers.json'))
    const clientStore = new PeerStore(join(tempRoot, 'e2e-client', 'remote-peers.json'))
    let clock = 10_000
    const limiter = new PairingRateLimiter(5, 60_000, () => clock)
    const validPin = '654321'

    const localAgents: AgentInfo[] = [
      {
        id: 'proj1:tab-1',
        tabId: 'tab-1',
        projectPath: '/home/dev/app',
        projectName: 'app',
        sameProject: false,
        toolId: 'claude-code',
        toolName: 'Claude Code',
        title: 'Linux Worker',
        status: 'idle',
        hasUserDraft: false,
        isSelf: false
      }
    ]
    const receivedSends: Array<{ target: string; message: string; peerName: string; host?: string }> = []

    const srv = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handled = handlePeerEndpoint(req, res, path, {
        peerStore: serverStore,
        rateLimiter: limiter,
        validatePin: (pin) => pin === validPin,
        listMachineAgents: async () => localAgents,
        deliverFromRemotePeer: async (payload, peerName): Promise<AgentSendResult> => {
          receivedSends.push({ target: payload.target, message: payload.message, peerName, host: payload.from.host })
          return { status: 'delivered', to: payload.target }
        }
      })
      if (!handled) {
        res.writeHead(404)
        res.end()
      }
    })

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      // 5 wrong PINs return 401; 6th attempt (even with valid PIN!) returns 429
      for (let i = 0; i < 5; i++) {
        const bad = await pairWithRemotePeer(baseUrl, '000000', 'win-pc', { store: clientStore, peerAlias: 'linux-vm' })
        expect(bad.ok).toBe(false)
        if (!bad.ok) expect(bad.error).toContain('Invalid PIN')
      }
      const blocked = await pairWithRemotePeer(baseUrl, validPin, 'win-pc', { store: clientStore, peerAlias: 'linux-vm' })
      expect(blocked.ok).toBe(false)
      if (!blocked.ok) expect(blocked.error).toMatch(/too many/i)

      // Advance clock past rate-limit window -> pairing succeeds
      clock += 60_001
      const paired = await pairWithRemotePeer(baseUrl, validPin, 'win-pc', { store: clientStore, peerAlias: 'linux-vm' })
      expect(paired.ok).toBe(true)
      if (!paired.ok) return

      expect(paired.peer.name).toBe('linux-vm')
      expect(paired.peer.url).toBe(baseUrl)
      expect(serverStore.listInbound()).toHaveLength(1)
      expect(serverStore.listInbound()[0].name).toBe('win-pc')
      expect(serverStore.listInbound()[0].lastUsedAt).toBeUndefined()

      // Duplicate alias fails before hitting server
      const dup = await pairWithRemotePeer(baseUrl, validPin, 'win-pc', { store: clientStore, peerAlias: 'LINUX-VM' })
      expect(dup.ok).toBe(false)
      expect(serverStore.listInbound()).toHaveLength(1)

      // Unauthenticated GET /api/peers/agents -> 401
      await expect(
        listRemotePeerAgents({ ...paired.peer, token: 'wrong-token' })
      ).rejects.toThrow(/Unauthorized/i)

      // Authenticated GET /api/peers/agents -> returns local agents and updates lastUsedAt
      const listed = await listRemotePeerAgents(paired.peer)
      expect(listed).toEqual(localAgents)
      expect(serverStore.listInbound()[0].lastUsedAt).toBeDefined()

      // Authenticated POST /api/peers/send -> routes to deliverFromRemotePeer
      const sendRes = await sendRemotePeerMessage(paired.peer, {
        target: 'proj1:tab-1',
        message: 'Run Linux tests',
        from: { id: 'winproj:tab-2', title: 'Windows Lead', toolName: 'Claude Code', projectName: 'AIDE', host: 'DESKTOP-WIN' }
      })
      expect(sendRes).toEqual({ status: 'delivered', to: 'proj1:tab-1' })
      expect(receivedSends).toEqual([
        { target: 'proj1:tab-1', message: 'Run Linux tests', peerName: 'win-pc', host: 'DESKTOP-WIN' }
      ])

      // Revoke inbound peer on server -> subsequent list and send immediately fail with 401
      serverStore.revokeInbound(serverStore.listInbound()[0].id)
      await expect(listRemotePeerAgents(paired.peer)).rejects.toThrow(/Unauthorized/i)
      const sendAfterRevoke = await sendRemotePeerMessage(paired.peer, {
        target: 'proj1:tab-1',
        message: 'After revoke',
        from: { id: 'winproj:tab-2' }
      })
      expect(sendAfterRevoke.status).toBe('failed')
      expect(sendAfterRevoke.reason).toMatch(/authentication|revoked/i)
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('enforces the per-IP pairing limit under concurrent requests and shares the PIN budget across /api/auth, ?pin=, and /api/peers/pair', async () => {
    const serverStore = new PeerStore(join(tempRoot, 'concurrent-limit', 'remote-peers.json'))
    const limiter = new PairingRateLimiter(5, 60_000)
    const validPin = '777888'
    const validateSpy = vi.fn((pin: string) => pin === validPin)

    const srv = http.createServer((req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = urlObj.pathname
      if (path === '/api/auth' && req.method === 'POST') {
        handleSharedPinAuth(req, res, {
          rateLimiter: limiter,
          validatePin: validateSpy,
          createSession: () => 'sess-1'
        })
        return
      }
      if (
        handlePeerEndpoint(req, res, path, {
          peerStore: serverStore,
          rateLimiter: limiter,
          validatePin: validateSpy,
          listMachineAgents: async () => [],
          deliverFromRemotePeer: async () => ({ status: 'delivered', to: 'x:1' })
        })
      ) {
        return
      }
      if (
        checkSharedPinQuery(req, res, urlObj.searchParams.get('pin'), {
          rateLimiter: limiter,
          validatePin: validateSpy,
          createSession: () => 'sess-2',
          pickerHtml: '<html>picker</html>'
        })
      ) {
        return
      }
      res.writeHead(401)
      res.end()
    })

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port

    const rawReq = (method: 'GET' | 'POST', path: string, body?: object): Promise<{ status: number; text: string }> =>
      new Promise((resolve, reject) => {
        const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}
          },
          (res) => {
            let text = ''
            res.setEncoding('utf8')
            res.on('data', (c) => { text += c })
            res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
          }
        )
        req.on('error', reject)
        if (payload) req.end(payload)
        else req.end()
      })

    try {
      // 12 concurrent invalid pairing requests must validate at most 5 PINs and block the rest with 429
      const concurrent = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          rawReq('POST', '/api/peers/pair', { pin: `00000${i}`.slice(-6), peerName: `p-${i}` })
        )
      )
      const statuses = concurrent.map((r) => r.status)
      expect(statuses.filter((s) => s === 401)).toHaveLength(5)
      expect(statuses.filter((s) => s === 429)).toHaveLength(7)
      expect(validateSpy).toHaveBeenCalledTimes(5)

      // Reset limiter and verify shared budget across /api/auth, ?pin=, and /api/peers/pair
      limiter.recordSuccess('127.0.0.1')
      limiter.recordSuccess('::ffff:127.0.0.1')
      validateSpy.mockClear()

      // 2 invalid attempts on POST /api/auth + 2 invalid attempts on ?pin= + 1 invalid attempt on /api/peers/pair = 5
      expect((await rawReq('POST', '/api/auth', { pin: '111111' })).status).toBe(200)
      expect((await rawReq('POST', '/api/auth', { pin: '222222' })).status).toBe(200)
      expect((await rawReq('GET', '/?pin=333333')).status).toBe(401)
      expect((await rawReq('GET', '/?pin=444444')).status).toBe(401)
      expect((await rawReq('POST', '/api/peers/pair', { pin: '555555', peerName: 'pc' })).status).toBe(401)
      expect(validateSpy).toHaveBeenCalledTimes(5)

      // 6th attempt — even with the VALID PIN — is blocked with 429 on ALL three routes without calling validatePin
      expect((await rawReq('POST', '/api/peers/pair', { pin: validPin, peerName: 'pc' })).status).toBe(429)
      expect((await rawReq('POST', '/api/auth', { pin: validPin })).status).toBe(429)
      expect((await rawReq('GET', `/?pin=${validPin}`)).status).toBe(429)
      expect(validateSpy).toHaveBeenCalledTimes(5)
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('re-checks bearer authorization before dispatching POST /api/peers/send if token is revoked mid-upload', async () => {
    const serverStore = new PeerStore(join(tempRoot, 'mid-upload-revoke', 'remote-peers.json'))
    const { peer: inPeer, token } = serverStore.issueInbound('win-pc')
    const deliverSpy = vi.fn(async (): Promise<AgentSendResult> => ({ status: 'delivered', to: 'p:tab-1' }))

    let firstChunkSeen!: () => void
    const firstChunkPromise = new Promise<void>((resolve) => { firstChunkSeen = resolve })

    const srv = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      req.once('data', () => firstChunkSeen())
      const handled = handlePeerEndpoint(req, res, path, {
        peerStore: serverStore,
        rateLimiter: new PairingRateLimiter(),
        validatePin: () => false,
        listMachineAgents: async () => [],
        deliverFromRemotePeer: deliverSpy
      })
      if (!handled) { res.writeHead(404); res.end() }
    })

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port

    try {
      const fullPayload = JSON.stringify({
        target: 'proj1:tab-1',
        message: 'Should be rejected after mid-upload revocation',
        from: { id: 'win:tab-1' }
      })
      const half = Math.floor(fullPayload.length / 2)

      const responsePromise = new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/peers/send',
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json'
            }
          },
          (res) => {
            let text = ''
            res.setEncoding('utf8')
            res.on('data', (c) => { text += c })
            res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
          }
        )
        req.on('error', reject)
        // Send first chunk, wait for server to receive it, revoke token, then finish upload
        req.write(fullPayload.slice(0, half))
        void firstChunkPromise.then(() => {
          serverStore.revokeInbound(inPeer.id)
          req.end(fullPayload.slice(half))
        })
      })

      const res = await responsePromise
      expect(res.status).toBe(401)
      expect(deliverSpy).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('catches store write failures during pairing, logs without credentials, and returns HTTP 500', async () => {
    const serverStore = new PeerStore(join(tempRoot, 'pair-store-fail', 'remote-peers.json'))
    vi.spyOn(serverStore, 'issueInbound').mockImplementation(() => {
      throw new Error('EACCES: permission denied')
    })
    const logSpy = vi.mocked(logEvent)
    logSpy.mockClear()

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)

    const validPin = '918273'
    const srv = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handled = handlePeerEndpoint(req, res, path, {
        peerStore: serverStore,
        rateLimiter: new PairingRateLimiter(),
        validatePin: (pin) => pin === validPin,
        listMachineAgents: async () => [],
        deliverFromRemotePeer: async () => ({ status: 'delivered', to: 'x:1' })
      })
      if (!handled) { res.writeHead(404); res.end() }
    })

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port

    try {
      const clientStore = new PeerStore(join(tempRoot, 'pair-store-fail-client', 'remote-peers.json'))
      const res = await pairWithRemotePeer(`http://127.0.0.1:${port}`, validPin, 'win-pc', {
        store: clientStore,
        peerAlias: 'linux-vm'
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error).toContain('Failed to save paired peer')
      expect(unhandled).toEqual([])

      const failureLog = logSpy.mock.calls.find(([kind]) => kind === 'remote-peer-pair-store-failed')
      expect(failureLog).toBeDefined()
      expect(JSON.stringify(failureLog)).not.toContain(validPin)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('serializes cross-process store mutations so concurrent lastUsedAt updates never resurrect a revoked token', async () => {
    const filePath = join(tempRoot, 'cross-proc-lock', 'remote-peers.json')
    const store = new PeerStore(filePath)
    const { peer: inPeer, token } = store.issueInbound('win-pc')

    // Spawn a separate OS process that acquires the exact same lock file,
    // reads the store, holds the lock briefly while updating lastUsedAt,
    // writes atomically, and releases the lock.
    const childScript = `
      const fs = require('fs');
      const filePath = process.argv[1];
      const peerId = process.argv[2];
      const lockPath = filePath + '.lock';
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      process.stdout.write('LOCKED\\n');
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        sleep(120);
        const found = data.inbound.find((p) => p.id === peerId);
        if (found) {
          found.lastUsedAt = '2026-12-01T12:00:00.000Z';
          const tmp = filePath + '.child.tmp';
          fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\\n', 'utf8');
          fs.renameSync(tmp, filePath);
        }
      } finally {
        try { fs.unlinkSync(lockPath); } catch {}
      }
    `

    const child = spawn(process.execPath, ['-e', childScript, filePath, inPeer.id], { stdio: ['ignore', 'pipe', 'pipe'] })
    const lockedPromise = new Promise<void>((resolve, reject) => {
      let out = ''
      child.stdout!.on('data', (c: Buffer) => {
        out += c.toString('utf8')
        if (out.includes('LOCKED')) resolve()
      })
      child.once('error', reject)
      child.once('exit', (code) => { if (code !== 0) reject(new Error(`child exited ${code}`)) })
    })
    const childDone = new Promise<number | null>((resolve) => child.once('exit', resolve))

    await lockedPromise
    // Revoke runs while child holds the lock: it must wait for child's update to
    // finish and then apply revocation on top of it, never being overwritten.
    expect(store.revokeInbound(inPeer.id)).toBe(true)
    expect(await childDone).toBe(0)

    expect(store.verifyInbound(`Bearer ${token}`)).toBeNull()
    expect(store.listInbound()).toEqual([])

    // Also verify stale lock recovery from a dead PID
    const staleLockPath = `${filePath}.lock`
    writeFileSync(staleLockPath, JSON.stringify({ pid: 999999, token: 'dead-owner', at: Date.now() - 20_000 }), 'utf8')
    const storeFastStale = new PeerStore(filePath, { staleLockMs: 10 })
    const reissued = storeFastStale.issueInbound('recovered-pc')
    expect(storeFastStale.verifyInbound(`Bearer ${reissued.token}`)?.id).toBe(reissued.peer.id)
  })

  it('never evicts a live writer lock past staleLockMs and only reclaims corrupt locks past threshold', async () => {
    const filePath = join(tempRoot, 'live-lock-ownership', 'remote-peers.json')
    const lockPath = `${filePath}.lock`
    const store = new PeerStore(filePath, { staleLockMs: 15, lockTimeoutMs: 100 })
    store.issueInbound('seed')

    // Simulate a live writer stalled longer than staleLockMs
    const livePayload = JSON.stringify({ pid: process.pid, token: 'live-owner-token', at: Date.now() - 60_000 })
    writeFileSync(lockPath, livePayload, 'utf8')
    await new Promise((r) => setTimeout(r, 30))

    expect(() => store.issueInbound('contender')).toThrow(/Timed out waiting for peer store lock/i)
    // Live owner's lock must remain intact
    expect(existsSync(lockPath)).toBe(true)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: process.pid, token: 'live-owner-token' })

    // Corrupt/unreadable lock past staleLockMs IS reclaimed
    writeFileSync(lockPath, '{not valid json', 'utf8')
    await new Promise((r) => setTimeout(r, 30))
    const created = store.issueInbound('after-corrupt')
    expect(store.verifyInbound(`Bearer ${created.token}`)?.id).toBe(created.peer.id)
    expect(existsSync(lockPath)).toBe(false)
  })

  it('prevents two contenders recovering the same stale lock from unlinking a newly acquired live lock', async () => {
    const filePath = join(tempRoot, 'stale-reclaim-race', 'remote-peers.json')
    const lockPath = `${filePath}.lock`
    const reclaimPath = `${lockPath}.reclaim`
    const store = new PeerStore(filePath, { staleLockMs: 50, lockTimeoutMs: 3000 })
    const { peer: inPeer, token } = store.issueInbound('win-pc')

    // Plant a dead-PID stale lock that both contenders observe simultaneously.
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'dead-owner-token', at: Date.now() - 60_000 }), 'utf8')

    // Contender 1 (child process) wins the `.reclaim` lock, verifies the dead lock,
    // replaces it with its OWN live lock, releases `.reclaim`, holds the live lock
    // while updating `lastUsedAt`, and then releases its live lock.
    // Contender 2 (parent `store.revokeInbound`) starts simultaneously: it must NOT
    // unlink Contender 1's newly acquired live lock, must wait for Contender 1 to
    // finish, and must then cleanly revoke `inPeer` without losing the revocation.
    const childScript = `
      const fs = require('fs');
      const filePath = process.argv[1];
      const peerId = process.argv[2];
      const lockPath = filePath + '.lock';
      const reclaimPath = lockPath + '.reclaim';
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const myToken = 'contender-1-live';
      const reclaimToken = 'contender-1-reclaim';

      // Step 1: Acquire .reclaim exclusively and remove the dead lock.
      const rfd = fs.openSync(reclaimPath, 'wx', 0o600);
      fs.writeFileSync(rfd, JSON.stringify({ pid: process.pid, token: reclaimToken, at: Date.now() }));
      fs.closeSync(rfd);
      process.stdout.write('RECLAIMING\\n');
      try {
        sleep(40);
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (cur.token === 'dead-owner-token') {
          fs.unlinkSync(lockPath);
        }
        // Acquire the main lock as a live owner BEFORE releasing .reclaim.
        const lfd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(lfd, JSON.stringify({ pid: process.pid, token: myToken, at: Date.now() }));
        fs.closeSync(lfd);
      } finally {
        try { fs.unlinkSync(reclaimPath); } catch {}
      }

      // Hold the live lock while performing a slow read-modify-write update.
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        sleep(80);
        // Assert our live lock was NOT unlinked by Contender 2!
        const stillMine = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (stillMine.token !== myToken) {
          process.stderr.write('LIVE_LOCK_STOLEN:' + stillMine.token + '\\n');
          process.exit(2);
        }
        const found = data.inbound.find((p) => p.id === peerId);
        if (found) {
          found.lastUsedAt = '2026-12-01T15:00:00.000Z';
          const tmp = filePath + '.c1.tmp';
          fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\\n', 'utf8');
          fs.renameSync(tmp, filePath);
        }
      } finally {
        try {
          const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (cur.token === myToken) fs.unlinkSync(lockPath);
        } catch {}
      }
    `

    const child = spawn(process.execPath, ['-e', childScript, filePath, inPeer.id], { stdio: ['ignore', 'pipe', 'pipe'] })
    const reclaiming = new Promise<void>((resolve, reject) => {
      let out = ''
      child.stdout!.on('data', (c: Buffer) => {
        out += c.toString('utf8')
        if (out.includes('RECLAIMING')) resolve()
      })
      child.once('error', reject)
      child.once('exit', (code) => { if (code !== 0) reject(new Error(`child exited ${code}`)) })
    })
    let childErr = ''
    child.stderr!.on('data', (c: Buffer) => { childErr += c.toString('utf8') })
    const childDone = new Promise<number | null>((resolve) => child.once('exit', resolve))

    await reclaiming
    // Contender 2 races on the same stale lock while Contender 1 is reclaiming & acquiring it
    expect(store.revokeInbound(inPeer.id)).toBe(true)
    expect(await childDone, childErr).toBe(0)

    expect(store.verifyInbound(`Bearer ${token}`)).toBeNull()
    expect(store.listInbound()).toEqual([])
    expect(existsSync(lockPath)).toBe(false)
    expect(existsSync(reclaimPath)).toBe(false)
  })

  it('aborts mutations and preserves the file when remote-peers.json is corrupt or unreadable (non-ENOENT)', async () => {
    const filePath = join(tempRoot, 'corrupt-store', 'remote-peers.json')
    mkdirSync(join(tempRoot, 'corrupt-store'), { recursive: true })
    const corruptRaw = '{corrupt peer credentials'
    writeFileSync(filePath, corruptRaw, 'utf8')

    const store = new PeerStore(filePath)
    expect(() => store.load()).toThrow()
    expect(() => store.issueInbound('new-pc')).toThrow()
    expect(() => store.addOutbound({ name: 'linux-vm', url: '10.0.0.2:3847', token: 'tok' })).toThrow()
    expect(() => store.revokeInbound('any-id')).toThrow()

    // File must remain completely untouched on disk
    expect(readFileSync(filePath, 'utf8')).toBe(corruptRaw)

    // pairWithRemotePeer returns clean error without overwriting corrupt store
    const pairRes = await pairWithRemotePeer('http://127.0.0.1:3847', '123456', 'win-pc', {
      store,
      peerAlias: 'linux-vm'
    })
    expect(pairRes.ok).toBe(false)
    expect(readFileSync(filePath, 'utf8')).toBe(corruptRaw)

    // Non-object JSON (null / array) also throws and preserves the file
    writeFileSync(filePath, 'null', 'utf8')
    expect(() => store.load()).toThrow(/valid JSON object/i)
    expect(() => store.issueInbound('new-pc')).toThrow(/valid JSON object/i)
    expect(readFileSync(filePath, 'utf8')).toBe('null')

    // Non-ENOENT read error (path is a directory -> EISDIR) also throws instead of returning empty store
    const dirAsFile = join(tempRoot, 'dir-as-peer-file')
    mkdirSync(dirAsFile, { recursive: true })
    const dirStore = new PeerStore(dirAsFile)
    expect(() => dirStore.load()).toThrow()
  })

  it('rejects POST /api/peers/send with 401 when token is revoked during store lock contention', async () => {
    const filePath = join(tempRoot, 'send-lock-revoke', 'remote-peers.json')
    const serverStore = new PeerStore(filePath)
    const { peer: inPeer, token } = serverStore.issueInbound('win-pc')
    const deliverSpy = vi.fn(async (): Promise<AgentSendResult> => ({ status: 'delivered', to: 'proj1:tab-1' }))

    // Child process holds the lock until explicitly signaled on stdin ("REVOKE\n")
    // right as handleSend enters verifyAndTouchInbound, deterministically proving
    // pre-body auth saw the valid token while atomic verify+touch caught revocation.
    const childScript = `
      const fs = require('fs');
      const filePath = process.argv[1];
      const peerId = process.argv[2];
      const lockPath = filePath + '.lock';
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: 'child-revoke', at: Date.now() }));
      fs.closeSync(fd);
      process.stdout.write('LOCKED\\n');
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        if (!buf.includes('REVOKE')) return;
        try {
          const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          data.inbound = data.inbound.filter((p) => p.id !== peerId);
          const tmp = filePath + '.revoke.tmp';
          fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\\n', 'utf8');
          fs.renameSync(tmp, filePath);
        } finally {
          try { fs.unlinkSync(lockPath); } catch {}
          process.exit(0);
        }
      });
    `

    const child = spawn(process.execPath, ['-e', childScript, filePath, inPeer.id], { stdio: ['pipe', 'pipe', 'pipe'] })
    const lockedPromise = new Promise<void>((resolve, reject) => {
      let out = ''
      child.stdout!.on('data', (c: Buffer) => {
        out += c.toString('utf8')
        if (out.includes('LOCKED')) resolve()
      })
      child.once('error', reject)
      child.once('exit', (code) => { if (code !== 0) reject(new Error(`child exited ${code}`)) })
    })
    const childDone = new Promise<number | null>((resolve) => child.once('exit', resolve))

    const verifyInboundSpy = vi.spyOn(serverStore, 'verifyInbound')
    const realVerifyAndTouch = serverStore.verifyAndTouchInbound.bind(serverStore)
    const verifyAndTouchSpy = vi.spyOn(serverStore, 'verifyAndTouchInbound').mockImplementation((authHeader, at) => {
      // Trigger the child to revoke and release the lock ONLY once handleSend
      // has passed pre-body auth, read the body, and entered the atomic check.
      child.stdin!.write('REVOKE\n')
      return realVerifyAndTouch(authHeader, at)
    })

    const srv = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handled = handlePeerEndpoint(req, res, path, {
        peerStore: serverStore,
        rateLimiter: new PairingRateLimiter(),
        validatePin: () => false,
        listMachineAgents: async () => [],
        deliverFromRemotePeer: deliverSpy
      })
      if (!handled) { res.writeHead(404); res.end() }
    })

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port

    try {
      await lockedPromise
      const res = await sendRemotePeerMessage(
        { id: '1', name: 'linux-vm', url: `http://127.0.0.1:${port}`, token, addedAt: '2026-01-01T00:00:00Z' },
        { target: 'proj1:tab-1', message: 'During lock contention', from: { id: 'win:tab-1' } }
      )
      expect(await childDone).toBe(0)
      // Pre-body verifyInbound succeeded (token was valid on request arrival),
      // and atomic verifyAndTouchInbound caught the concurrent revocation under lock.
      expect(verifyInboundSpy).toHaveBeenCalledTimes(1)
      expect(verifyInboundSpy.mock.results[0].value).not.toBeNull()
      expect(verifyAndTouchSpy).toHaveBeenCalledTimes(1)
      expect(verifyAndTouchSpy.mock.results[0].value).toBeNull()
      expect(res.status).toBe('failed')
      expect(res.reason).toMatch(/authentication|revoked/i)
      expect(deliverSpy).not.toHaveBeenCalled()
    } finally {
      if (child.exitCode === null) child.kill()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('rejects non-loopback clients on desktop-only PIN routes (/connect, /api/regenerate-pin)', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('192.168.1.50')).toBe(false)
    expect(isLoopbackAddress('10.0.0.5')).toBe(false)
    expect(isLoopbackAddress('::ffff:192.168.1.50')).toBe(false)
    expect(isLoopbackAddress(undefined)).toBe(false)

    const makeMockRes = () => {
      const state = { status: 0, body: '', headersSent: false }
      const res = {
        get headersSent() { return state.headersSent },
        writeHead(status: number) { state.status = status; state.headersSent = true; return res },
        end(chunk?: string) { state.body = chunk ?? ''; return res }
      } as unknown as http.ServerResponse
      return { res, state }
    }

    for (const remoteAddress of ['192.168.1.50', '::ffff:10.0.0.2', undefined]) {
      const req = { socket: { remoteAddress } } as unknown as http.IncomingMessage
      const { res, state } = makeMockRes()
      expect(requireLoopback(req, res)).toBe(false)
      expect(state.status).toBe(403)
    }

    for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const req = { socket: { remoteAddress } } as unknown as http.IncomingMessage
      const { res, state } = makeMockRes()
      expect(requireLoopback(req, res)).toBe(true)
      expect(state.status).toBe(0)
    }
  })

  it('returns clean error results on null and malformed 200 JSON responses in pairWithRemotePeer and sendRemotePeerMessage', async () => {
    let rawBody = 'null'
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(rawBody)
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${port}`
    const clientStore = new PeerStore(join(tempRoot, 'malformed-200', 'remote-peers.json'))
    const peer = { id: '1', name: 'weird-peer', url: baseUrl, token: 'tok', addedAt: '2026-01-01T00:00:00Z' }

    try {
      for (const body of ['null', '[]', '"ok"', '{"ok":true,"token":"abc"}', '{"ok":true,"id":"p1"}', '{"ok":false}']) {
        rawBody = body
        const res = await pairWithRemotePeer(baseUrl, '123456', 'win-pc', { store: clientStore, peerAlias: 'weird-peer' })
        expect(res.ok).toBe(false)
      }
      expect(clientStore.listOutbound()).toEqual([])

      for (const body of ['null', '[]', '{}', '{"status":"unknown"}', '{"status":"delivered","reason":123}']) {
        rawBody = body
        const res = await sendRemotePeerMessage(peer, {
          target: 'proj:tab-1',
          message: 'Hi',
          from: { id: 'a:tab-1' }
        })
        expect(res.status).toBe('failed')
        expect(res.to).toBe('@weird-peer:proj:tab-1')
        expect(res.reason).toMatch(/invalid response/i)
      }
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('rejects malformed remote agent list responses in listRemotePeerAgents', async () => {
    let payload: unknown = { agents: [null] }
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port
    const peer = { id: '1', name: 'bad-peer', url: `http://127.0.0.1:${port}`, token: 'tok', addedAt: '2026-01-01T00:00:00Z' }

    try {
      payload = { agents: [null] }
      await expect(listRemotePeerAgents(peer)).rejects.toThrow(/malformed agent record/i)

      payload = { agents: [{ id: 123 }] }
      await expect(listRemotePeerAgents(peer)).rejects.toThrow(/malformed agent record/i)

      payload = { agents: 'not-an-array' }
      await expect(listRemotePeerAgents(peer)).rejects.toThrow(/invalid agent list/i)
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('supports IPv6 loopback URLs ([::1]) in pairWithRemotePeer and listRemotePeerAgents', async () => {
    const serverStore = new PeerStore(join(tempRoot, 'ipv6-server', 'remote-peers.json'))
    const clientStore = new PeerStore(join(tempRoot, 'ipv6-client', 'remote-peers.json'))
    const srv = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://[::1]').pathname
      const handled = handlePeerEndpoint(req, res, path, {
        peerStore: serverStore,
        rateLimiter: new PairingRateLimiter(),
        validatePin: (pin) => pin === '123456',
        listMachineAgents: async () => [],
        deliverFromRemotePeer: async () => ({ status: 'delivered', to: 'x:1' })
      })
      if (!handled) { res.writeHead(404); res.end() }
    })

    const bound = await new Promise<boolean>((resolve) => {
      srv.once('error', () => resolve(false))
      srv.listen(0, '::1', () => resolve(true))
    })
    if (!bound) return

    const port = (srv.address() as { port: number }).port
    try {
      const paired = await pairWithRemotePeer(`[::1]:${port}`, '123456', 'win-pc', {
        store: clientStore,
        peerAlias: 'ipv6-box'
      })
      expect(paired.ok).toBe(true)
      if (!paired.ok) return
      expect(paired.peer.url).toBe(`http://[::1]:${port}`)
      expect(await listRemotePeerAgents(paired.peer)).toEqual([])
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })
})
