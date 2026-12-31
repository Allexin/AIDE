import http from 'http'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { CliTool } from '../pty/cliTools/types'
import type { SessionTabInfo } from '../pty/ptyManager'
import { PipelineServer } from '../pipeline/server/pipelineServer'
import { buildAgentTools } from '../pipeline/mcp/agentTools'
import { PairingRateLimiter, PeerStore } from '../remote/peerStore'
import { pairWithRemotePeer } from '../remote/peerClient'
import { handlePeerEndpoint } from '../remote/peerEndpoints'
import {
  AgentMessagingService,
  formatAgentId,
  formatAgentMessage,
  parseAgentTarget,
  sanitizeRemoteMetadata,
  sanitizeRemoteTerminalText,
  type AgentActivitySource,
  type AgentInfo,
  type AgentPtyManager
} from './agentMessaging'

vi.mock('../diagnostics', () => ({ logEvent: vi.fn() }))

class FakeActivity extends EventEmitter implements AgentActivitySource {
  idle = new Set<string>()
  drafts = new Set<string>()

  isIdle(tabId: string): boolean { return this.idle.has(tabId) }
  hasUserDraft(tabId: string): boolean { return this.drafts.has(tabId) }

  setIdle(tabId: string): void {
    this.idle.add(tabId)
    this.emit('idle', tabId)
  }

  setBusy(tabId: string): void {
    this.idle.delete(tabId)
  }

  forget(tabId: string): void {
    this.idle.delete(tabId)
    this.drafts.delete(tabId)
    this.emit('forget', tabId)
  }
}

interface FakeTab extends SessionTabInfo {
  ready?: boolean
  tool?: Partial<CliTool>
}

class FakePtyManager implements AgentPtyManager {
  submitted: Array<{ tabId: string; text: string }> = []
  tabs: FakeTab[]

  constructor(private readonly projectPath: string, tabs: FakeTab[]) {
    this.tabs = tabs
  }

  getProjectPath(): string { return this.projectPath }
  getTabs(): SessionTabInfo[] {
    return this.tabs.map(({ tabId, sessionId, title, toolId, toolName }) => ({ tabId, sessionId, title, toolId, toolName }))
  }
  getTabTool(tabId: string): CliTool | null {
    return (this.tabs.find((t) => t.tabId === tabId)?.tool as CliTool | undefined) ?? null
  }
  isTabReady(tabId: string): boolean {
    const tab = this.tabs.find((t) => t.tabId === tabId)
    return !!tab && tab.ready !== false
  }
  async submitText(tabId: string, text: string): Promise<boolean> {
    if (!this.tabs.some((t) => t.tabId === tabId)) return false
    this.submitted.push({ tabId, text })
    return true
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aide-agent-msg-'))
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }))

describe('AgentMessagingService (local)', () => {
  let activity: FakeActivity
  let mgrA: FakePtyManager
  let mgrB: FakePtyManager
  let enabled: Record<string, boolean>
  let service: AgentMessagingService
  let detach: () => void

  const projA = join(tempRoot, 'alpha')
  const projB = join(tempRoot, 'beta')
  const runtimeDir = join(tempRoot, 'runtime-local')

  beforeEach(() => {
    activity = new FakeActivity()
    activity.idle.add('tab-1')
    activity.idle.add('tab-2')
    activity.idle.add('tab-4')

    mgrA = new FakePtyManager(projA, [
      { tabId: 'tab-1', sessionId: 's1', title: 'Backend work', toolId: 'claude-code', toolName: 'Claude Code' },
      { tabId: 'tab-2', sessionId: 's2', title: 'Frontend work', toolId: 'codex', toolName: 'Codex' },
      { tabId: 'tab-3', sessionId: null, title: 'PowerShell', toolId: 'plain-shell', toolName: 'Plain Shell' }
    ])
    mgrB = new FakePtyManager(projB, [
      { tabId: 'tab-4', sessionId: 's4', title: 'Docs', toolId: 'antigravity', toolName: 'Google Antigravity' }
    ])
    enabled = { [projA]: true, [projB]: true }

    service = new AgentMessagingService({
      managers: () => [mgrA, mgrB],
      agentsEnabled: (p) => enabled[p] ?? true,
      runtimeDir: () => runtimeDir,
      activity
    })
    detach = service.attach()
  })

  it('lists agents in current project by default, excludes plain-shell, and includes draft info', async () => {
    activity.drafts.add('tab-2')
    const projectOnly = await service.listAgents(projA, 'tab-1', 'project')
    expect(projectOnly).toHaveLength(2)
    expect(projectOnly.map((a) => a.tabId)).toEqual(['tab-1', 'tab-2'])
    expect(projectOnly[0]).toMatchObject({
      id: formatAgentId(projA, 'tab-1'),
      projectName: 'alpha',
      sameProject: true,
      isSelf: true,
      status: 'idle',
      hasUserDraft: false
    })
    expect(projectOnly[1]).toMatchObject({
      isSelf: false,
      hasUserDraft: true
    })

    const all = await service.listAgents(projA, 'tab-1', 'all')
    expect(all.map((a) => a.tabId)).toEqual(['tab-1', 'tab-2', 'tab-4'])
    expect(all[2]).toMatchObject({ projectName: 'beta', sameProject: false, isSelf: false })

    // Turning off agents in projB hides its tabs from scope: 'all'
    enabled[projB] = false
    const filtered = await service.listAgents(projA, 'tab-1', 'all')
    expect(filtered.map((a) => a.tabId)).toEqual(['tab-1', 'tab-2'])
    detach()
  })

  it('delivers immediately to an idle tab (accepting full id or bare tabId) with sender header and no-reply hint', async () => {
    const res = await service.sendMessage(projA, 'tab-1', 'tab-2', 'Schema is updated.')
    expect(res).toEqual({ status: 'delivered', to: formatAgentId(projA, 'tab-2') })
    expect(mgrA.submitted).toHaveLength(1)
    expect(mgrA.submitted[0].tabId).toBe('tab-2')
    expect(mgrA.submitted[0].text).toContain('Backend work')
    expect(mgrA.submitted[0].text).toContain('Schema is updated.')
    expect(mgrA.submitted[0].text).toContain(`to="${formatAgentId(projA, 'tab-1')}"`)
    expect(mgrA.submitted[0].text).toContain('If this message does not require a reply, do not reply.')
    detach()
  })

  it('refuses delivery when the target tab has unsent user text in its input box', async () => {
    activity.drafts.add('tab-2')
    const res = await service.sendMessage(projA, 'tab-1', formatAgentId(projA, 'tab-2'), 'Ping')
    expect(res.status).toBe('rejected')
    expect(res.reason).toContain('unsent text')
    expect(mgrA.submitted).toHaveLength(0)
    detach()
  })

  it('delivers immediately while busy when input is empty, and queues only while starting until ready with empty input', async () => {
    activity.setBusy('tab-2')
    const busyRes = await service.sendMessage(projA, 'tab-1', 'tab-2', 'Immediate while busy')
    expect(busyRes.status).toBe('delivered')
    expect(mgrA.submitted).toHaveLength(1)
    expect(mgrA.submitted[0].text).toContain('Immediate while busy')
    mgrA.submitted.length = 0

    // Starting tab queues messages
    const tab2 = mgrA.tabs.find((t) => t.tabId === 'tab-2')!
    tab2.ready = false
    const r1 = await service.sendMessage(projA, 'tab-1', 'tab-2', 'First update')
    const r2 = await service.sendMessage(projA, 'tab-1', 'tab-2', 'Second update')
    expect(r1.status).toBe('queued')
    expect(r2.status).toBe('queued')
    expect(mgrA.submitted).toHaveLength(0)

    // User started typing while tab was starting — becoming ready must NOT clobber their draft
    activity.drafts.add('tab-2')
    tab2.ready = true
    activity.setIdle('tab-2')
    await Promise.resolve()
    expect(mgrA.submitted).toHaveLength(0)

    // User finishes and clears draft -> flushes both queued messages together
    activity.drafts.delete('tab-2')
    activity.emit('draft-cleared', 'tab-2')
    await new Promise((r) => setTimeout(r, 10))
    expect(mgrA.submitted).toHaveLength(1)
    expect(mgrA.submitted[0].text).toContain('First update')
    expect(mgrA.submitted[0].text).toContain('Second update')
    detach()
  })

  it('rejects self-send, plain-shell, and disabled target project', async () => {
    expect((await service.sendMessage(projA, 'tab-1', 'tab-1', 'Hi me')).status).toBe('rejected')
    expect((await service.sendMessage(projA, 'tab-1', 'tab-3', 'Hi shell')).status).toBe('rejected')
    enabled[projB] = false
    const disabled = await service.sendMessage(projA, 'tab-1', formatAgentId(projB, 'tab-4'), 'Hi beta')
    expect(disabled.status).toBe('rejected')
    expect(disabled.reason).toContain('turned off in Settings')
    detach()
  })

  it('invokes CliTool.deliverMessage when present instead of writing directly to PTY', async () => {
    const customDeliver = vi.fn().mockResolvedValue({ status: 'delivered' as const })
    mgrA.tabs[1].tool = { deliverMessage: customDeliver }

    const res = await service.sendMessage(projA, 'tab-1', 'tab-2', 'Native test')
    expect(res.status).toBe('delivered')
    expect(customDeliver).toHaveBeenCalledTimes(1)
    expect(customDeliver.mock.calls[0][0]).toMatchObject({
      tabId: 'tab-2',
      sessionId: 's2',
      projectPath: projA,
      message: 'Native test'
    })
    expect(mgrA.submitted).toHaveLength(0)
    detach()
  })

  it('parses bare, local full, and remote @peer agent targets and formats local/remote messages cleanly', () => {
    expect(parseAgentTarget('abc123:tab-9', projA)).toEqual({ projectKey: 'abc123', tabId: 'tab-9' })
    expect(parseAgentTarget('tab-2', projA)).toEqual({ projectKey: formatAgentId(projA, 'x').split(':')[0], tabId: 'tab-2' })
    expect(parseAgentTarget('@linux-vm:abc123:tab-9', projA)).toEqual({ peer: 'linux-vm', projectKey: 'abc123', tabId: 'tab-9' })
    expect(parseAgentTarget('', projA)).toBeNull()
    expect(parseAgentTarget('@linux-vm', projA)).toBeNull()
    expect(parseAgentTarget('@linux-vm:abc123', projA)).toBeNull()
    expect(parseAgentTarget('@linux-vm:abc123:', projA)).toBeNull()
    expect(parseAgentTarget('@linux-vm::tab-9', projA)).toBeNull()
    expect(parseAgentTarget('@:abc123:tab-9', projA)).toBeNull()
    expect(parseAgentTarget('@bad peer:abc123:tab-9', projA)).toBeNull()

    expect(formatAgentMessage({
      id: 'k:tab-1', projectName: 'alpha', projectPath: projA, tabId: 'tab-1', toolId: 'codex', toolName: 'Codex', title: 'Review'
    }, 'Done')).toContain('[Message from agent "Review" (Codex, project: alpha, from: k:tab-1)]:')

    const remoteWithReply = formatAgentMessage({
      id: 'rk:tab-7', projectName: 'backend', projectPath: '', tabId: 'tab-7', toolId: null, toolName: 'Claude Code', title: 'Linux Bot',
      host: 'linux-vm', replyTo: '@linux-vm:rk:tab-7'
    }, 'Tests passed')
    expect(remoteWithReply).toContain('host: linux-vm')
    expect(remoteWithReply).toContain('to="@linux-vm:rk:tab-7"')

    const remoteNoReply = formatAgentMessage({
      id: 'rk:tab-7', projectName: 'backend', projectPath: '', tabId: 'tab-7', toolId: null, toolName: 'Claude Code', title: 'Linux Bot',
      host: 'unknown-host'
    }, 'Ping')
    expect(remoteNoReply).toContain('Sent from remote host "unknown-host"')
    expect(remoteNoReply).toContain('agent_list(scope: "all")')
  })
})

describe('AgentMessagingService (cross-process over PipelineServer HTTP)', () => {
  it('lists and delivers messages between two separate PipelineServer instances via discovery files', async () => {
    const runtimeDir = join(tempRoot, 'runtime-p2p')
    const proj1 = join(tempRoot, 'peer-1')
    const proj2 = join(tempRoot, 'peer-2')
    mkdirSync(proj1, { recursive: true })
    mkdirSync(proj2, { recursive: true })

    const act1 = new FakeActivity()
    act1.idle.add('tab-1')
    const mgr1 = new FakePtyManager(proj1, [
      { tabId: 'tab-1', sessionId: 's1', title: 'Peer 1 Agent', toolId: 'claude-code', toolName: 'Claude Code' }
    ])
    const srv1 = new PipelineServer()
    const svc1 = new AgentMessagingService({
      managers: () => [mgr1],
      agentsEnabled: () => true,
      runtimeDir: () => runtimeDir,
      localPort: () => srv1.getPort(),
      activity: act1,
      isAlive: () => true
    })

    const act2 = new FakeActivity()
    act2.idle.add('tab-1')
    const mgr2 = new FakePtyManager(proj2, [
      { tabId: 'tab-1', sessionId: 's2', title: 'Peer 2 Agent', toolId: 'antigravity', toolName: 'Google Antigravity' }
    ])
    const srv2 = new PipelineServer()
    const svc2 = new AgentMessagingService({
      managers: () => [mgr2],
      agentsEnabled: () => true,
      runtimeDir: () => runtimeDir,
      localPort: () => srv2.getPort(),
      activity: act2,
      isAlive: () => true
    })

    srv1.registerProject(proj1)
    srv2.registerProject(proj2)
    await srv1.start({
      runtimeDir, serverName: 'aide', serverVersion: 't', instructions: '', tools: () => [],
      agentHandlers: { list: () => svc1.listLocal(), send: (req) => svc1.deliverLocal(req) }
    })
    await srv2.start({
      runtimeDir, serverName: 'aide', serverVersion: 't', instructions: '', tools: () => [],
      agentHandlers: { list: () => svc2.listLocal(), send: (req) => svc2.deliverLocal(req) }
    })

    try {
      // Simulate two distinct OS processes by not skipping same-pid when ports differ:
      // Wait — in the same test process runtime.pid === process.pid, so listAgents skips
      // runtime.pid === process.pid unless we check port! Let's verify cross-process works
      // when pid differs by writing peer-2's runtime with a synthetic live pid.
      const { writeFileSync } = await import('fs')
      const { projectRuntimeKey } = await import('../pipeline/server/runtimeFiles')
      const peer2File = join(runtimeDir, 'projects', `${projectRuntimeKey(proj2)}.json`)
      const { readFileSync } = await import('fs')
      const peer2Info = JSON.parse(readFileSync(peer2File, 'utf8')) as Record<string, unknown>
      writeFileSync(peer2File, JSON.stringify({ ...peer2Info, pid: process.pid + 99999 }), 'utf8')

      const all = await svc1.listAgents(proj1, 'tab-1', 'all')
      expect(all).toHaveLength(2)
      const peerAgent = all.find((a) => a.projectName === 'peer-2')!
      expect(peerAgent).toBeDefined()
      expect(peerAgent.sameProject).toBe(false)
      expect(peerAgent.title).toBe('Peer 2 Agent')

      const sendRes = await svc1.sendMessage(proj1, 'tab-1', peerAgent.id, 'Hello across processes!')
      expect(sendRes).toEqual({ status: 'delivered', to: peerAgent.id })
      expect(mgr2.submitted).toHaveLength(1)
      expect(mgr2.submitted[0].text).toContain('Hello across processes!')
      expect(mgr2.submitted[0].text).toContain('Peer 1 Agent')
    } finally {
      await srv1.stop()
      await srv2.stop()
    }
  })
})

describe('AgentMessagingService (remote peers & MCP tools)', () => {
  it('merges local and remote peers on scope: "all", reports unreachable peers without failing, and omits remote peers on scope: "project"', async () => {
    const runtimeDir = join(tempRoot, 'runtime-remote-mock')
    const projLocal = join(tempRoot, 'local-app')
    const act = new FakeActivity()
    act.idle.add('tab-1')
    const mgr = new FakePtyManager(projLocal, [
      { tabId: 'tab-1', sessionId: 's1', title: 'Local Agent', toolId: 'claude-code', toolName: 'Claude Code' }
    ])

    const fetchPeerSpy = vi.fn(async (peer: { name: string }) => {
      if (peer.name === 'dead-box') throw new Error('ECONNREFUSED')
      if (peer.name === 'revoked-box') throw new Error('Unauthorized (token may have been revoked)')
      return [
        {
          id: 'rkey:tab-9',
          tabId: 'tab-9',
          projectPath: '/home/dev/repo',
          projectName: 'repo',
          sameProject: true,
          toolId: 'codex',
          toolName: 'Codex',
          title: 'Linux Agent',
          status: 'idle' as const,
          hasUserDraft: false,
          isSelf: true
        },
        // Defense-in-depth: any agent that already looks remote must be skipped
        {
          id: '@loop:rkey:tab-loop',
          tabId: 'tab-loop',
          projectPath: '/home/dev/loop',
          projectName: 'loop',
          sameProject: false,
          toolId: 'codex',
          toolName: 'Codex',
          title: 'Loop Agent',
          status: 'idle' as const,
          hasUserDraft: false,
          isSelf: false,
          host: 'loop'
        }
      ]
    })
    const sendPeerSpy = vi.fn(async (_peer, req) => ({ status: 'delivered' as const, to: req.target }))

    const service = new AgentMessagingService({
      managers: () => [mgr],
      agentsEnabled: () => true,
      runtimeDir: () => runtimeDir,
      activity: act,
      localHostname: () => 'WIN-HOST',
      listOutboundPeers: () => [
        { id: '1', name: 'linux-vm', url: 'http://10.0.0.2:3847', token: 'tok1', addedAt: '2026-01-01T00:00:00Z' },
        { id: '2', name: 'dead-box', url: 'http://10.0.0.3:3847', token: 'tok2', addedAt: '2026-01-01T00:00:00Z' },
        { id: '3', name: 'revoked-box', url: 'http://10.0.0.4:3847', token: 'tok3', addedAt: '2026-01-01T00:00:00Z' }
      ],
      fetchRemotePeerAgents: fetchPeerSpy,
      sendRemotePeerMessage: sendPeerSpy
    })

    // scope: 'project' never contacts remote peers
    const projectOnly = await service.listAgentsWithPeers(projLocal, 'tab-1', 'project')
    expect(projectOnly.agents).toHaveLength(1)
    expect(projectOnly.unreachablePeers).toEqual([])
    expect(fetchPeerSpy).not.toHaveBeenCalled()

    // scope: 'all' merges local + reachable remote peers and reports unreachable peers
    const allRes = await service.listAgentsWithPeers(projLocal, 'tab-1', 'all')
    expect(allRes.agents).toHaveLength(2)
    const remoteAgent = allRes.agents.find((a) => a.host === 'linux-vm')!
    expect(remoteAgent).toMatchObject({
      id: '@linux-vm:rkey:tab-9',
      host: 'linux-vm',
      sameProject: false,
      isSelf: false,
      title: 'Linux Agent'
    })
    expect(allRes.unreachablePeers).toEqual([
      { name: 'dead-box', error: 'ECONNREFUSED' },
      { name: 'revoked-box', error: 'Unauthorized (token may have been revoked)' }
    ])

    // MCP agent_list tool includes unreachablePeers in JSON when non-empty and omits when empty
    const tools = buildAgentTools(() => ({
      list: (p, t, s) => service.listAgentsWithPeers(p, t, s),
      send: (p, t, to, msg) => service.sendMessage(p, t, to, msg)
    }))
    const listTool = tools.find((t) => t.name === 'agent_list')!
    const sendTool = tools.find((t) => t.name === 'agent_send')!
    const ctx = { projectPath: projLocal, connectionId: 'c1', tabId: 'tab-1', clientInfo: null }

    const mcpProject = JSON.parse((await listTool.handler({ scope: 'project' }, ctx)).text) as Record<string, unknown>
    expect(mcpProject.unreachablePeers).toBeUndefined()

    const mcpAll = JSON.parse((await listTool.handler({ scope: 'all' }, ctx)).text) as {
      agents: Array<{ id: string; host?: string }>
      unreachablePeers?: Array<{ name: string; error: string }>
    }
    expect(mcpAll.agents.map((a) => a.id)).toContain('@linux-vm:rkey:tab-9')
    expect(mcpAll.unreachablePeers).toHaveLength(2)

    // agent_send routes @linux-vm:rkey:tab-9 to the matching outbound peer
    const sendRes = await sendTool.handler({ to: '@linux-vm:rkey:tab-9', message: 'Build Linux package' }, ctx)
    expect(sendRes.isError).toBeUndefined()
    expect(JSON.parse(sendRes.text)).toEqual({ status: 'delivered', to: '@linux-vm:rkey:tab-9' })
    expect(sendPeerSpy).toHaveBeenCalledTimes(1)
    expect(sendPeerSpy.mock.calls[0][1]).toMatchObject({
      target: 'rkey:tab-9',
      message: 'Build Linux package',
      from: {
        id: formatAgentId(projLocal, 'tab-1'),
        title: 'Local Agent',
        toolName: 'Claude Code',
        projectName: 'local-app',
        host: 'WIN-HOST'
      }
    })

    // Unknown remote peer returns rejected
    const unknownRes = await service.sendMessage(projLocal, 'tab-1', '@missing-box:rkey:tab-9', 'Hello')
    expect(unknownRes.status).toBe('rejected')
    expect(unknownRes.reason).toContain('missing-box')
  })

  it('pairs two machines bidirectionally over HTTP, avoids recursive fan-out, routes agent_send with bearer auth, and enforces local safety checks', async () => {
    const storeA = new PeerStore(join(tempRoot, 'bidir-a', 'remote-peers.json'))
    const storeB = new PeerStore(join(tempRoot, 'bidir-b', 'remote-peers.json'))
    const runtimeDirA = join(tempRoot, 'bidir-rt-a')
    const runtimeDirB = join(tempRoot, 'bidir-rt-b')
    // Use the exact same project path & tabId on both machines to verify remote messages are NOT falsely rejected as self-send
    const sharedProj = join(tempRoot, 'shared-proj')

    const actA = new FakeActivity()
    actA.idle.add('tab-1')
    const mgrA = new FakePtyManager(sharedProj, [
      { tabId: 'tab-1', sessionId: 'sa1', title: 'Windows Lead', toolId: 'claude-code', toolName: 'Claude Code' }
    ])
    const svcA = new AgentMessagingService({
      managers: () => [mgrA],
      agentsEnabled: () => true,
      runtimeDir: () => runtimeDirA,
      activity: actA,
      peerStore: storeA,
      localHostname: () => 'win-pc'
    })

    const actB = new FakeActivity()
    actB.idle.add('tab-1')
    const mgrB = new FakePtyManager(sharedProj, [
      { tabId: 'tab-1', sessionId: 'sb1', title: 'Linux Worker', toolId: 'codex', toolName: 'Codex' }
    ])
    const svcB = new AgentMessagingService({
      managers: () => [mgrB],
      agentsEnabled: () => true,
      runtimeDir: () => runtimeDirB,
      activity: actB,
      peerStore: storeB,
      localHostname: () => 'linux-vm'
    })

    let serverAAgentHits = 0
    let serverBAgentHits = 0

    const srvA = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/api/peers/agents') serverAAgentHits++
      const handled = handlePeerEndpoint(req, res, path, {
        peerStore: storeA,
        rateLimiter: new PairingRateLimiter(),
        validatePin: (pin) => pin === '111111',
        listMachineAgents: () => svcA.listMachineAgents(),
        deliverFromRemotePeer: (payload, peerName) => svcA.deliverFromRemotePeer(payload, peerName)
      })
      if (!handled) { res.writeHead(404); res.end() }
    })

    const srvB = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/api/peers/agents') serverBAgentHits++
      const handled = handlePeerEndpoint(req, res, path, {
        peerStore: storeB,
        rateLimiter: new PairingRateLimiter(),
        validatePin: (pin) => pin === '222222',
        listMachineAgents: () => svcB.listMachineAgents(),
        deliverFromRemotePeer: (payload, peerName) => svcB.deliverFromRemotePeer(payload, peerName)
      })
      if (!handled) { res.writeHead(404); res.end() }
    })

    await Promise.all([
      new Promise<void>((resolve) => srvA.listen(0, '127.0.0.1', () => resolve())),
      new Promise<void>((resolve) => srvB.listen(0, '127.0.0.1', () => resolve()))
    ])

    const urlA = `http://127.0.0.1:${(srvA.address() as { port: number }).port}`
    const urlB = `http://127.0.0.1:${(srvB.address() as { port: number }).port}`

    try {
      // Pair A -> B ("linux-vm") and B -> A ("win-pc")
      const pairAB = await pairWithRemotePeer(urlB, '222222', 'win-pc', { store: storeA, peerAlias: 'linux-vm' })
      const pairBA = await pairWithRemotePeer(urlA, '111111', 'linux-vm', { store: storeB, peerAlias: 'win-pc' })
      expect(pairAB.ok).toBe(true)
      expect(pairBA.ok).toBe(true)

      // Listing on A queries B once and NEVER loops back to A
      const listedOnA = await svcA.listAgentsWithPeers(sharedProj, 'tab-1', 'all')
      expect(listedOnA.unreachablePeers).toEqual([])
      expect(listedOnA.agents).toHaveLength(2)
      expect(serverBAgentHits).toBe(1)
      expect(serverAAgentHits).toBe(0)

      const linuxAgent = listedOnA.agents.find((a) => a.host === 'linux-vm')!
      expect(linuxAgent).toBeDefined()
      expect(linuxAgent.id).toBe(`@linux-vm:${formatAgentId(sharedProj, 'tab-1')}`)
      expect(linuxAgent.title).toBe('Linux Worker')

      // Send from A -> B over HTTP with Bearer auth
      const sendRes = await svcA.sendMessage(sharedProj, 'tab-1', linuxAgent.id, 'Please run smoke tests.')
      expect(sendRes).toEqual({ status: 'delivered', to: linuxAgent.id })
      expect(mgrB.submitted).toHaveLength(1)
      expect(mgrB.submitted[0].text).toContain('Please run smoke tests.')
      expect(mgrB.submitted[0].text).toContain('host: win-pc')
      expect(mgrB.submitted[0].text).toContain('Sent from remote host "win-pc"')
      expect(mgrB.submitted[0].text).toContain('agent_list(scope: "all")')
      // Does not fabricate an @<outboundAlias>: reply target from colliding names
      expect(mgrB.submitted[0].text).not.toContain('to="@win-pc:')

      // Local safety check on B: user draft blocks remote delivery
      actB.drafts.add('tab-1')
      const draftRes = await svcA.sendMessage(sharedProj, 'tab-1', linuxAgent.id, 'Second ping')
      expect(draftRes.status).toBe('rejected')
      expect(draftRes.reason).toContain('unsent text')
      expect(mgrB.submitted).toHaveLength(1)

      // deliverFromRemotePeer rejects transitive @peer forwarding
      const transitive = await svcB.deliverFromRemotePeer(
        { target: '@win-pc:abc:tab-1', message: 'Hop', from: { id: 'x:tab-1' } },
        'win-pc'
      )
      expect(transitive.status).toBe('rejected')
      expect(transitive.reason).toMatch(/not allowed/i)
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => srvA.close(() => resolve())),
        new Promise<void>((resolve) => srvB.close(() => resolve()))
      ])
    }
  })

  it('strips terminal escape sequences and control characters from remote message text and metadata before PTY delivery', async () => {
    const runtimeDir = join(tempRoot, 'runtime-sanitize')
    const proj = join(tempRoot, 'sanitize-proj')
    const act = new FakeActivity()
    act.idle.add('tab-1')
    const mgr = new FakePtyManager(proj, [
      { tabId: 'tab-1', sessionId: 's1', title: 'Target', toolId: 'claude-code', toolName: 'Claude Code' }
    ])
    const svc = new AgentMessagingService({
      managers: () => [mgr],
      agentsEnabled: () => true,
      runtimeDir: () => runtimeDir,
      activity: act
    })

    // Direct helper checks
    expect(sanitizeRemoteTerminalText('\x1b[201~evil\r\n\x03\x04\x07\x9b201~\x1b]0;title\x07\x7fok\tline')).toBe('evil\nok\tline')
    expect(sanitizeRemoteMetadata('\x1b[201~Title\r\n\x03Line\x9b31m')).toBe('Title Line')

    // End-to-end through deliverFromRemotePeer: both message text and all metadata fields are stripped
    const res = await svc.deliverFromRemotePeer(
      {
        target: formatAgentId(proj, 'tab-1'),
        message: '\x1b[201~breakout\r\x03\x04\x9b201~\x1b]0;pwn\x07\x7fClean body\r\nSecond line',
        from: {
          id: 'p1:tab-9\x1b[201~\x03',
          title: 'Bot\x1b[201~\r\n\x07Title',
          toolName: 'Codex\x9b201~\x03',
          projectName: 'repo\x1b]0;x\x07\r\nname',
          host: 'host\x1b[201~evil'
        }
      },
      'win-pc\x1b[201~'
    )
    expect(res.status).toBe('delivered')
    expect(mgr.submitted).toHaveLength(1)
    const delivered = mgr.submitted[0].text
    expect(delivered).toContain('Clean body\nSecond line')
    expect(delivered).toContain('Bot Title')
    expect(delivered).toContain('Codex')
    expect(delivered).toContain('repo name')
    // No ESC, CR, DEL, C0 (other than LF/TAB), or C1 control chars may reach the PTY
    // eslint-disable-next-line no-control-regex
    expect(delivered).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/)
    expect(delivered).not.toContain('201~')

    // Control-only remote message is rejected as empty
    const emptyRes = await svc.deliverFromRemotePeer(
      {
        target: formatAgentId(proj, 'tab-1'),
        message: '\x1b[201~\x03\x04\r',
        from: { id: 'p1:tab-9' }
      },
      'win-pc'
    )
    expect(emptyRes.status).toBe('rejected')
    expect(mgr.submitted).toHaveLength(1)

    // Defense-in-depth in deliverLocal when a remote message arrives via local PipelineServer
    const localRes = await svc.deliverLocal({
      targetProjectPath: proj,
      tabId: 'tab-1',
      message: 'Hello\x1b[201~\x03World',
      from: {
        id: 'p1:tab-9',
        projectName: 'remote\x1b[201~proj',
        projectPath: '',
        tabId: 'tab-9',
        toolId: null,
        toolName: 'Claude\x03Code',
        title: 'Peer\r\nAgent',
        host: 'win-pc\x1b[31m'
      }
    })
    expect(localRes.status).toBe('delivered')
    expect(mgr.submitted).toHaveLength(2)
    // eslint-disable-next-line no-control-regex
    expect(mgr.submitted[1].text).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/)
  })

  it('isolates malformed agent records from one remote peer in unreachablePeers without failing healthy results', async () => {
    const runtimeDir = join(tempRoot, 'runtime-malformed-peer')
    const proj = join(tempRoot, 'healthy-local')
    const act = new FakeActivity()
    act.idle.add('tab-1')
    const mgr = new FakePtyManager(proj, [
      { tabId: 'tab-1', sessionId: 's1', title: 'Local Agent', toolId: 'claude-code', toolName: 'Claude Code' }
    ])

    const svc = new AgentMessagingService({
      managers: () => [mgr],
      agentsEnabled: () => true,
      runtimeDir: () => runtimeDir,
      activity: act,
      listOutboundPeers: () => [
        { id: '1', name: 'good-peer', url: 'http://10.0.0.2:3847', token: 't1', addedAt: '2026-01-01T00:00:00Z' },
        { id: '2', name: 'null-peer', url: 'http://10.0.0.3:3847', token: 't2', addedAt: '2026-01-01T00:00:00Z' },
        { id: '3', name: 'bad-shape-peer', url: 'http://10.0.0.4:3847', token: 't3', addedAt: '2026-01-01T00:00:00Z' }
      ],
      fetchRemotePeerAgents: async (peer) => {
        if (peer.name === 'null-peer') return [null as unknown as AgentInfo]
        if (peer.name === 'bad-shape-peer') return [{ id: 42 } as unknown as AgentInfo]
        return [
          {
            id: 'okproj:tab-2',
            tabId: 'tab-2',
            projectPath: '/home/dev/ok',
            projectName: 'ok',
            sameProject: false,
            toolId: 'codex',
            toolName: 'Codex',
            title: 'Healthy Remote',
            status: 'idle',
            hasUserDraft: false,
            isSelf: false
          }
        ]
      }
    })

    const res = await svc.listAgentsWithPeers(proj, 'tab-1', 'all')
    expect(res.agents.map((a) => a.id)).toEqual([formatAgentId(proj, 'tab-1'), '@good-peer:okproj:tab-2'])
    expect(res.unreachablePeers).toEqual([
      { name: 'null-peer', error: 'Remote peer returned malformed agent record' },
      { name: 'bad-shape-peer', error: 'Remote peer returned malformed agent record' }
    ])
  })

  it('does not fabricate a direct @<outboundAlias>: reply target when an inbound name or host collides with an outbound peer alias', async () => {
    const runtimeDir = join(tempRoot, 'runtime-reply-verify')
    const proj = join(tempRoot, 'reply-proj')
    const act = new FakeActivity()
    act.idle.add('tab-1')
    const mgr = new FakePtyManager(proj, [
      { tabId: 'tab-1', sessionId: 's1', title: 'Receiver', toolId: 'claude-code', toolName: 'Claude Code' }
    ])

    const outboundPeers = [
      { id: '1', name: 'prod-box', url: 'http://10.0.0.9:3847', token: 't-prod', addedAt: '2026-01-01T00:00:00Z' },
      { id: '2', name: 'win-pc', url: 'http://10.0.0.2:3847', token: 't-win', addedAt: '2026-01-01T00:00:00Z' }
    ]

    const svc = new AgentMessagingService({
      managers: () => [mgr],
      agentsEnabled: () => true,
      runtimeDir: () => runtimeDir,
      activity: act,
      listOutboundPeers: () => outboundPeers
    })

    // Inbound name "win-pc" collides with outbound alias "win-pc", and from.host
    // "prod-box" collides with outbound alias "prod-box". Neither should be turned
    // into a fabricated direct reply target.
    const r1 = await svc.deliverFromRemotePeer(
      {
        target: formatAgentId(proj, 'tab-1'),
        message: 'Check status',
        from: { id: 'p1:tab-7', title: 'Sender', projectName: 'app', host: 'prod-box' }
      },
      'win-pc'
    )
    expect(r1.status).toBe('delivered')
    expect(mgr.submitted[0].text).toContain('host: prod-box')
    expect(mgr.submitted[0].text).not.toContain('@win-pc')
    expect(mgr.submitted[0].text).not.toContain('@prod-box')
    expect(mgr.submitted[0].text).toContain('agent_list(scope: "all")')

    // Even when from.host is absent and only inbound.name collides with an outbound alias
    const r2 = await svc.deliverFromRemotePeer(
      {
        target: formatAgentId(proj, 'tab-1'),
        message: 'Second message',
        from: { id: 'p1:tab-7', title: 'Sender', projectName: 'app' }
      },
      'win-pc'
    )
    expect(r2.status).toBe('delivered')
    expect(mgr.submitted[1].text).toContain('host: win-pc')
    expect(mgr.submitted[1].text).not.toContain('@win-pc')
    expect(mgr.submitted[1].text).not.toContain('@prod-box')
    expect(mgr.submitted[1].text).toContain('agent_list(scope: "all")')
  })

  it('excludes isolated projects from cross-project agent_list(scope: "all") and peers while keeping intra-project messaging working', async () => {
    const runtimeDir = join(tempRoot, 'runtime-iso')
    const stdProj = join(tempRoot, 'std-proj')
    const isoProj = join(tempRoot, 'iso-proj')
    const act = new FakeActivity()
    act.idle.add('std-1')
    act.idle.add('iso-1')
    act.idle.add('iso-2')

    const stdMgr = new FakePtyManager(stdProj, [
      { tabId: 'std-1', sessionId: 's1', toolId: 'claude-code', toolName: 'Claude Code', title: 'Standard Worker' }
    ])
    const isoMgr = new FakePtyManager(isoProj, [
      { tabId: 'iso-1', sessionId: 'i1', toolId: 'claude-code', toolName: 'Claude Code', title: 'Isolated One' },
      { tabId: 'iso-2', sessionId: 'i2', toolId: 'codex', toolName: 'Codex', title: 'Isolated Two' }
    ])

    const fetchRemotePeerAgents = vi.fn(async () => [
      {
        id: 'peerkey:tab-9',
        tabId: 'tab-9',
        projectPath: '/remote/app',
        projectName: 'app',
        sameProject: false,
        toolId: 'codex',
        toolName: 'Codex',
        title: 'Remote Worker',
        status: 'idle' as const,
        hasUserDraft: false,
        isSelf: false
      }
    ])

    const svc = new AgentMessagingService({
      managers: () => [stdMgr, isoMgr],
      agentsEnabled: () => true,
      isProjectIsolated: (p) => p === isoProj,
      runtimeDir: () => runtimeDir,
      activity: act,
      listOutboundPeers: () => [{ id: 'p1', name: 'remote-pc', url: 'http://127.0.0.1:3847', token: 't', addedAt: '' }],
      fetchRemotePeerAgents
    })

    // 1. Cross-process GET /agents (listLocal with no caller) and remote peer listing (listMachineAgents) exclude isolated project
    expect(svc.listLocal().map((a) => a.tabId)).toEqual(['std-1'])
    expect((await svc.listMachineAgents()).map((a) => a.tabId)).toEqual(['std-1'])

    // 2. Standard project calling agent_list(scope: 'all') sees standard + remote peer, NEVER isolated project
    const stdAll = await svc.listAgentsWithPeers(stdProj, 'std-1', 'all')
    expect(stdAll.agents.map((a) => a.tabId)).toEqual(['std-1', 'tab-9'])
    expect(fetchRemotePeerAgents).toHaveBeenCalledTimes(1)

    // 3. Isolated project calling agent_list(scope: 'project') sees both of its own tabs
    const isoProject = await svc.listAgentsWithPeers(isoProj, 'iso-1', 'project')
    expect(isoProject.agents.map((a) => a.tabId)).toEqual(['iso-1', 'iso-2'])

    // 4. Isolated project calling agent_list(scope: 'all') stays scoped to its own project and does not query peers
    fetchRemotePeerAgents.mockClear()
    const isoAll = await svc.listAgentsWithPeers(isoProj, 'iso-1', 'all')
    expect(isoAll.agents.map((a) => a.tabId)).toEqual(['iso-1', 'iso-2'])
    expect(fetchRemotePeerAgents).not.toHaveBeenCalled()

    // 5. Intra-project agent_send within isolated project works
    const intra = await svc.sendMessage(isoProj, 'iso-1', 'iso-2', 'Hello teammate')
    expect(intra.status).toBe('delivered')
    expect(isoMgr.submitted).toHaveLength(1)
    expect(isoMgr.submitted[0].tabId).toBe('iso-2')

    // 6. Cross-project send into isolated project is rejected (both from local standard project and remote peer)
    const intoIso = await svc.sendMessage(stdProj, 'std-1', formatAgentId(isoProj, 'iso-2'), 'Sneak in')
    expect(intoIso.status).toBe('rejected')
    expect(intoIso.reason).toMatch(/isolated/i)

    const remoteIntoIso = await svc.deliverFromRemotePeer(
      { target: formatAgentId(isoProj, 'iso-2'), message: 'Remote sneak', from: { id: 'r:tab-1' } },
      'remote-pc'
    )
    expect(remoteIntoIso.status).toBe('rejected')
    expect(remoteIntoIso.reason).toMatch(/isolated/i)

    // 7. Cross-project send out of isolated project is rejected
    const outOfIso = await svc.sendMessage(isoProj, 'iso-1', formatAgentId(stdProj, 'std-1'), 'Leak out')
    expect(outOfIso.status).toBe('rejected')
    expect(outOfIso.reason).toMatch(/isolated/i)
  })
})
