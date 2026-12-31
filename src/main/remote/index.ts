import http from 'http'
import { copyFileSync, createReadStream, readdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from 'fs'
import { spawn } from 'child_process'
import { join, basename, dirname, resolve, relative } from 'path'
import { randomUUID } from 'crypto'
import { WebSocket, WebSocketServer } from 'ws'
import { networkInterfaces } from 'os'
import { app, BrowserWindow } from 'electron'
import { is } from '@electron-toolkit/utils'
import QRCode from 'qrcode'
import { rendererDevUrl } from '../devEnv'
import { viewerService } from '../viewer/viewerService'
import {
  buildPreviewCspOrigins,
  buildRemoteViewerHtml,
  parseInstancePreviewRoute,
  parsePreviewRoute,
  resolveRendererAssetPath,
  serveRemotePreviewFile
} from './viewerRemote'
import type { PtyManager } from '../pty/ptyManager'
import { loadOrGeneratePin, regeneratePin, validatePin } from './auth'
import { PtyBridge, mapRemoteTabError, type RemoteTab } from './ptyBridge'
import { getAppConfig, type RemoteButtonRow } from '../config/appConfig'
import { getActivatedTools, getDefaultToolId } from '../config/appState'
import { resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'
import { assertToolAllowedInProject, getRegisteredTools, getToolById, orderToolsWithDefault } from '../pty/cliTools/registry'
import { getWindowIsolationContext } from '../windows/editor'
import { readToolbarButtons as readProjectToolbarButtons, type ToolbarButton, isSplitter } from '../config/toolbarConfig'
import { spawnButtonProcess, killButtonProcess, addProcessObserver, addOutputObserver, getRunningButtonIds } from '../toolbar/processManager'
import { addLogObserver } from '../pty/cliTools/cliLogger'
import { addFsChangeObserver, addGitStatusObserver } from '../filetree/watcher'
import { logEvent } from '../diagnostics'
import { runGitStatus } from '../filetree/gitStatus'
import type { HistoryEntry } from '../pty/cliTools/types'
import { agentMessaging, peerStore, pipelineView, planService } from '../pipeline'
import { PairingRateLimiter } from './peerStore'
import { checkSharedPinQuery, getClientIp, handlePeerEndpoint, handleSharedPinAuth, requireLoopback } from './peerEndpoints'
import { buildRemotePlanView } from './planView'
import type { RunSnapshot } from '../pipeline/manager'
import type { AnswerAction, RunControl } from '../pipeline/viewService'
import { buildRemoteRunView } from './pipelineRunView'
import { makePipelineHtml } from './pipelinePage'
import { HISTORY_RENDER_SCRIPT, HISTORY_STYLE } from './historyRender'
import { escapeHtml, safeJsJson } from './pageUtil'
import { currentAccountDisplay } from '../accounts/accountInfo'
import { machineClis } from '../../shared/pipelineMachine'

const AGGREGATOR_PORT = 3847
// Retry pacing while another process holds the aggregator port: doubles per attempt.
const AGGREGATOR_RETRY_MIN_MS = 500
const AGGREGATOR_RETRY_MAX_MS = 30_000
const SESSION_TTL = 24 * 60 * 60 * 1000  // 24 hours
const REMOTE_FILE_MAX_BYTES = 5 * 1024 * 1024
/** Usage data older than this is fetched again for the remote pipeline page (the editor's own focused refresh). */
const ACCOUNT_USAGE_MAX_AGE_MS = 5 * 60_000

export interface RemoteCliAccount {
  id: string
  name: string
  account: { label: string; saved: boolean } | null
  usage: { summary: string; tooltip: string; level: 'normal' | 'warn' | 'critical'; fetchedAt: number; hasLimit?: boolean } | null
}

async function pipelineAccounts(
  ids: string[],
  isolation?: ProjectIsolationContext | null
): Promise<RemoteCliAccount[]> {
  return Promise.all(ids.map(async (id): Promise<RemoteCliAccount> => {
    const tool = getToolById(id)
    const [account, usage] = await Promise.all([
      currentAccountDisplay(id, isolation ?? undefined).catch(() => null),
      Promise.resolve(tool?.getUsageInfo?.(ACCOUNT_USAGE_MAX_AGE_MS, isolation ?? undefined) ?? null).catch(() => null)
    ])
    return {
      id,
      name: tool?.name ?? id,
      account,
      usage: usage ? { summary: usage.summary, tooltip: usage.tooltip, level: usage.level, fetchedAt: usage.fetchedAt, hasLimit: usage.hasLimit } : null
    }
  }))
}

const RUN_CONTROLS: readonly string[] = ['pause', 'stop', 'resume', 'abandon'] satisfies RunControl[]
const ANSWER_ACTIONS: readonly string[] = ['continue', 'retry', 'reject', 'stop'] satisfies AnswerAction[]
// What the pipeline page gets of a step visit when it opens it: the end of a long transcript or check log.
const VISIT_ENTRIES_MAX = 300
const VISIT_LOG_MAX_CHARS = 200_000


interface RegistryEntry {
  port: number
  projectName: string
  projectPath: string
  pin: string
  lastSeen: number
}

interface RemoteSessionEntry {
  sessionId: string
  summary: string
  firstMessage: string
  title: string
  mtime: number
  toolId: string
}

interface RemoteTreeNode {
  name: string
  path: string
  relativePath: string
  type: 'file' | 'directory'
  size?: number
}

interface RemoteHistoryPage {
  entries: HistoryEntry[]
  nextBefore: number | null
  hasMore: boolean
  total: number
  toolName: string
  sessionId: string | null
  available: boolean
}

function getLocalIps(): string[] {
  const ips: string[] = []
  const nets = networkInterfaces()
  for (const ifaces of Object.values(nets)) {
    if (!ifaces) continue
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address)
    }
  }
  return ips
}

export class RemoteServer {
  // Own terminal server (OS-assigned port).
  private ownServer: http.Server | null = null
  private ownWss: WebSocketServer | null = null
  private ownPort = 0

  // Aggregator server (port 3847), only set when this instance wins the port.
  private aggregatorServer: http.Server | null = null
  private aggregatorWss: WebSocketServer | null = null
  private registry = new Map<string, RegistryEntry>()
  private sessions = new Map<string, number>()   // sessionToken → expiry timestamp
  private pairingLimiter = new PairingRateLimiter()
  private lastUnauthNotify = 0
  private cleanupInterval: ReturnType<typeof setInterval> | null = null
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null
  private aggregatorRetryMs = AGGREGATOR_RETRY_MIN_MS
  private toolbarWatchers = new Set<WebSocket>()
  private logBuf = new Map<string, string[]>()       // channel → last 500 lines
  private logWatchers = new Set<WebSocket>()
  private fileWatchers = new Map<WebSocket, string>()
  private unsubObservers: Array<() => void> = []

  private bridge: PtyBridge
  private pin = ''
  private pinPath: string

  constructor(
    private ptyRegistry: Map<BrowserWindow, PtyManager>,
    private openProjects: Map<string, BrowserWindow>
  ) {
    this.pinPath = join(app.getPath('userData'), 'remote-pin.txt')
    this.bridge = new PtyBridge(ptyRegistry)
    this.bridge.onLockChanged = (tabId, locked) => {
      for (const win of openProjects.values()) {
        if (!win.isDestroyed()) win.webContents.send('remote:tab-lock-changed', { tabId, locked })
      }
    }
  }

  start(): void {
    if (!getAppConfig().remote.enabled) return

    this.pin = loadOrGeneratePin(this.pinPath)

    // Mirror toolbar process events to web clients
    this.unsubObservers.push(
      addProcessObserver((win, event, buttonId, exitCode) => {
        if (![...this.openProjects.values()].includes(win)) return
        const msg = JSON.stringify({ type: 'toolbar-event', buttonId, event: event === 'started' ? 'started' : 'stopped', exitCode: exitCode ?? null })
        for (const w of this.toolbarWatchers) {
          if (w.readyState === WebSocket.OPEN) w.send(msg)
        }
      }),
      addOutputObserver((channelName, line) => {
        this.receiveLogLine(channelName, line)
      }),
      addLogObserver((channel, message) => {
        this.receiveLogLine(channel, message)
      }),
      addFsChangeObserver((projectPath, fullPath) => {
        this.receiveFileChange(projectPath, fullPath)
      }),
      addGitStatusObserver((projectPath, status) => {
        this.receiveGitStatus(projectPath, status)
      })
    )

    this.ownServer = http.createServer((req, res) => this.handleTerminalHttp(req, res))
    this.ownWss = new WebSocketServer({ server: this.ownServer })
    this.ownWss.on('connection', (ws, req) => this.handleConnection(ws, req))
    // Without these, an `'error'` event has no listener and is thrown instead —
    // in the main process that takes down every window at once.
    this.ownServer.on('error', (err: NodeJS.ErrnoException) => {
      logEvent('remote-own-server-error', { code: err?.code ?? null, message: err?.message ?? String(err) }, 'warn')
    })
    this.ownWss.on('error', (err: Error) => {
      logEvent('remote-own-wss-error', { message: err?.message ?? String(err) }, 'warn')
    })

    this.ownServer.listen(0, '127.0.0.1', () => {
      this.ownPort = (this.ownServer!.address() as { port: number }).port
      this.connectToAggregator()
    })
  }

  stop(): void {
    for (const unsub of this.unsubObservers) unsub()
    this.unsubObservers = []
    this.stopHeartbeat()
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null
    }
    if (this.aggregatorServer === null && this.ownPort > 0) {
      this.postUnregister().catch(() => {})
    }
    this.ownWss?.close()
    this.ownServer?.close()
    this.ownServer = null
    this.ownWss = null
    this.aggregatorWss?.close()
    this.aggregatorWss = null
    this.aggregatorServer?.close()
    this.aggregatorServer = null
  }

  // Always returns aggregator picker URLs — works regardless of which instance is aggregator.
  getConnectionUrls(): string[] {
    const ips = getLocalIps()
    const hosts = ips.length > 0 ? ips : ['localhost']
    return hosts.map((ip) => `http://${ip}:${AGGREGATOR_PORT}/`)
  }

  getPin(): string { return this.pin }
  // Returns own terminal server port (used by the connect BrowserWindow to load /connect).
  getPort(): number { return this.ownPort }

  forceReleaseTab(tabId: string): void {
    this.bridge.forceRelease(tabId)
  }

  /** Whether a remote client has taken the tab: its size is the client's then. */
  isTabLocked(tabId: string): boolean {
    return this.bridge.isLocked(tabId)
  }

  refreshProjects(): void {
    if (this.ownPort === 0) return
    if (this.aggregatorServer) {
      this.registerSelf()
    } else {
      this.postRegister().catch(() => {})
    }
  }

  private getProjectButtons(projectPath?: string): ToolbarButton[] {
    projectPath ??= [...this.openProjects.keys()][0]
    if (!projectPath) return []
    return readProjectToolbarButtons(projectPath).filter((item): item is ToolbarButton => !isSplitter(item))
  }

  private receiveLogLine(channel: string, line: string): void {
    if (!this.logBuf.has(channel)) {
      this.logBuf.set(channel, [])
      const msg = JSON.stringify({ type: 'log-channels', channels: [...this.logBuf.keys()] })
      for (const w of this.logWatchers) {
        if (w.readyState === WebSocket.OPEN) w.send(msg)
      }
    }
    const buf = this.logBuf.get(channel)!
    buf.push(line)
    if (buf.length > 500) buf.shift()
    const msg = JSON.stringify({ type: 'log-line', channel, line })
    for (const w of this.logWatchers) {
      if (w.readyState === WebSocket.OPEN) w.send(msg)
    }
  }

  private receiveFileChange(projectPath: string, fullPath: string): void {
    const relPath = relative(projectPath, fullPath).replace(/\\/g, '/')
    if (!relPath || relPath.startsWith('..') || relPath.split('/').some((part) => part.startsWith('.'))) return

    const msg = JSON.stringify({ type: 'file-changed', path: relPath })
    for (const [ws, watcherProjectPath] of this.fileWatchers) {
      if (watcherProjectPath === projectPath && ws.readyState === WebSocket.OPEN) ws.send(msg)
    }
  }

  private receiveGitStatus(projectPath: string, status: Awaited<ReturnType<typeof runGitStatus>>): void {
    const msg = JSON.stringify({ type: 'git-status-updated', status })
    for (const [ws, watcherProjectPath] of this.fileWatchers) {
      if (watcherProjectPath === projectPath && ws.readyState === WebSocket.OPEN) ws.send(msg)
    }
  }

  private getProjectName(projectPath: string): string {
    return basename(projectPath) || 'AIDE'
  }

  private getOpenProjectEntries(): Array<{ projectPath: string; projectName: string }> {
    return [...this.openProjects.keys()].map((projectPath) => ({
      projectPath,
      projectName: this.getProjectName(projectPath)
    }))
  }

  private findProjectWindow(projectPath: string | null | undefined): BrowserWindow | null {
    if (!projectPath) return null
    const win = this.openProjects.get(projectPath)
    return win && !win.isDestroyed() ? win : null
  }

  private getProjectTabs(projectPath: string): RemoteTab[] {
    const projectWin = this.findProjectWindow(projectPath)
    return projectWin ? this.bridge.getTabsForWindow(projectWin) : []
  }

  private getProjectIsolation(projectPath: string) {
    const win = this.findProjectWindow(projectPath)
    return (win ? getWindowIsolationContext(win) : null) ?? resolveProjectIsolationContext(projectPath)
  }

  private getActivatedToolEntries(projectPath: string): { tools: Array<{ id: string; name: string }>; defaultToolId: string | null } {
    const activated = getActivatedTools()
    const globalDefault = getDefaultToolId()
    const isolated = this.getProjectIsolation(projectPath).isolated
    const tools = orderToolsWithDefault(getRegisteredTools(), globalDefault)
      .filter((tool) => activated.includes(tool.id) && assertToolAllowedInProject(tool, isolated).allowed)
      .map((tool) => ({ id: tool.id, name: tool.name }))
    if (tools.length === 0) {
      const shellTool = getToolById('plain-shell')
      if (shellTool) tools.push({ id: shellTool.id, name: shellTool.name })
    }
    const defaultToolId = globalDefault && tools.some((tool) => tool.id === globalDefault)
      ? globalDefault
      : (tools[0]?.id ?? null)
    return { tools, defaultToolId }
  }

  private async getProjectSessions(projectPath: string, offset: number, limit: number): Promise<{ sessions: RemoteSessionEntry[]; total: number }> {
    const activated = getActivatedTools()
    const isolationCtx = this.getProjectIsolation(projectPath)
    const allSessions: RemoteSessionEntry[] = []

    for (const toolId of activated) {
      const tool = getToolById(toolId)
      if (!tool) continue
      if (!assertToolAllowedInProject(tool, isolationCtx.isolated).allowed) continue
      try {
        const toolSessions = await tool.scanSessions(projectPath, isolationCtx)
        for (const s of toolSessions) {
          allSessions.push({
            sessionId: s.sessionId,
            summary: s.summary ?? '',
            firstMessage: s.firstMessage ?? '',
            title: s.slug,
            mtime: s.lastModified.getTime(),
            toolId: tool.id
          })
        }
      } catch {}
    }

    allSessions.sort((a, b) => b.mtime - a.mtime)
    return { sessions: allSessions.slice(offset, offset + limit), total: allSessions.length }
  }

  private async getHistoryPage(projectPath: string, tabId: string, before: number | null, limit: number): Promise<RemoteHistoryPage> {
    const tab = this.getProjectTabs(projectPath).find((item) => item.tabId === tabId)
    if (!tab?.sessionId) {
      return { entries: [], nextBefore: null, hasMore: false, total: 0, toolName: tab?.toolName ?? '', sessionId: null, available: false }
    }

    const tool = getToolById(tab.toolId)
    if (!tool?.getSessionHistory) {
      return { entries: [], nextBefore: null, hasMore: false, total: 0, toolName: tab.toolName, sessionId: tab.sessionId, available: false }
    }

    const allEntries = await tool.getSessionHistory(
      projectPath,
      tab.sessionId,
      this.getProjectIsolation(projectPath)
    )
    const end = before === null ? allEntries.length : Math.max(0, Math.min(allEntries.length, before))
    const start = Math.max(0, end - limit)
    return {
      entries: allEntries.slice(start, end),
      nextBefore: start > 0 ? start : null,
      hasMore: start > 0,
      total: allEntries.length,
      toolName: tab.toolName,
      sessionId: tab.sessionId,
      available: true
    }
  }

  private resolveRemoteFilePath(projectPath: string, relPath: string): { fullPath: string; relativePath: string } | null {
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
    const parts = cleanRel.split('/').filter(Boolean)
    if (parts.some((part) => part === '..' || part.startsWith('.'))) return null

    const projectRoot = resolve(projectPath)
    const fullPath = resolve(projectRoot, ...parts)
    const relFromRoot = relative(projectRoot, fullPath)
    if (relFromRoot.startsWith('..') || relFromRoot === '' && cleanRel !== '' || resolve(relFromRoot) === relFromRoot) return null

    return {
      fullPath,
      relativePath: relFromRoot.replace(/\\/g, '/')
    }
  }

  private readRemoteDirectory(projectPath: string, relPath: string): { entries: RemoteTreeNode[] } | { error: string } {
    const safePath = this.resolveRemoteFilePath(projectPath, relPath)
    if (!safePath) return { error: 'invalid_path' }

    try {
      const stat = statSync(safePath.fullPath)
      if (!stat.isDirectory()) return { error: 'not_directory' }

      const entries = readdirSync(safePath.fullPath, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith('.'))
      const dirs = entries
        .filter((entry) => entry.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))
      const files = entries
        .filter((entry) => !entry.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))

      return {
        entries: [...dirs, ...files].map((entry) => {
          const childRel = safePath.relativePath ? `${safePath.relativePath}/${entry.name}` : entry.name
          const childFullPath = join(safePath.fullPath, entry.name)
          const child: RemoteTreeNode = {
            name: entry.name,
            path: childRel,
            relativePath: childRel,
            type: entry.isDirectory() ? 'directory' : 'file'
          }
          if (!entry.isDirectory()) {
            try { child.size = statSync(childFullPath).size } catch {}
          }
          return child
        })
      }
    } catch {
      return { error: 'not_found' }
    }
  }

  private readRemoteFile(projectPath: string, relPath: string): { content: string; mtime: number; size: number; isBinary: boolean; relativePath: string } | { error: string; size?: number } {
    const safePath = this.resolveRemoteFilePath(projectPath, relPath)
    if (!safePath || !safePath.relativePath) return { error: 'invalid_path' }

    try {
      const stat = statSync(safePath.fullPath)
      if (!stat.isFile()) return { error: 'not_file' }
      if (stat.size > REMOTE_FILE_MAX_BYTES) return { error: 'too_large', size: stat.size }

      const buf = readFileSync(safePath.fullPath)
      const probe = buf.subarray(0, 512)
      const isBinary = probe.includes(0)
      return {
        content: isBinary ? '' : buf.toString('utf-8'),
        mtime: stat.mtimeMs,
        size: stat.size,
        isBinary,
        relativePath: safePath.relativePath
      }
    } catch {
      return { error: 'not_found' }
    }
  }

  private readRemoteHeadFile(projectPath: string, relPath: string): Promise<{ content: string } | { error: string; size?: number }> {
    return new Promise((resolveResult) => {
      const proc = spawn('git', ['show', `HEAD:${relPath}`], { cwd: projectPath })
      const chunks: Buffer[] = []
      const errChunks: Buffer[] = []
      let total = 0
      let tooLarge = false

      proc.stdout.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > REMOTE_FILE_MAX_BYTES) {
          tooLarge = true
          proc.kill()
          return
        }
        chunks.push(chunk)
      })
      proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
      proc.on('close', (code) => {
        if (tooLarge) {
          resolveResult({ error: 'too_large', size: total })
          return
        }
        if (code !== 0) {
          const errMsg = Buffer.concat(errChunks).toString()
          if (
            errMsg.includes('exists on disk') ||
            errMsg.includes('did not match any') ||
            errMsg.includes('does not exist')
          ) {
            resolveResult({ error: 'untracked' })
          } else {
            resolveResult({ error: 'other' })
          }
          return
        }
        resolveResult({ content: Buffer.concat(chunks).toString('utf-8') })
      })
      proc.on('error', () => resolveResult({ error: 'other' }))
    })
  }

  private validateRemoteName(name: string): boolean {
    return Boolean(name) && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..' && !name.startsWith('.')
  }

  private mutateRemoteFile(projectPath: string, action: string, relPath: string, name?: string): { ok: true; path?: string } | { error: string } {
    try {
      if (action === 'new') {
        const parentPath = this.resolveRemoteFilePath(projectPath, relPath)
        if (!parentPath) return { error: 'invalid_path' }
        const parentStat = statSync(parentPath.fullPath)
        if (!parentStat.isDirectory()) return { error: 'not_directory' }
        if (!this.validateRemoteName(name ?? '')) return { error: 'invalid_name' }
        const target = join(parentPath.fullPath, name!)
        statSync(target)
        return { error: 'already_exists' }
      }
      const safePath = this.resolveRemoteFilePath(projectPath, relPath)
      if (!safePath || !safePath.relativePath) return { error: 'invalid_path' }
      const stat = statSync(safePath.fullPath)

      if (action === 'delete') {
        rmSync(safePath.fullPath, { recursive: stat.isDirectory(), force: false })
        return { ok: true }
      }

      if (action === 'rename') {
        if (!this.validateRemoteName(name ?? '')) return { error: 'invalid_name' }
        const target = join(dirname(safePath.fullPath), name!)
        statSync(target)
        return { error: 'already_exists' }
      }

      if (action === 'duplicate') {
        if (!stat.isFile()) return { error: 'not_file' }
        if (!this.validateRemoteName(name ?? '')) return { error: 'invalid_name' }
        const target = join(dirname(safePath.fullPath), name!)
        statSync(target)
        return { error: 'already_exists' }
      }

      return { error: 'unknown_action' }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') return { error: 'fs_error' }
    }

    try {
      if (action === 'new') {
        const parentPath = this.resolveRemoteFilePath(projectPath, relPath)
        if (!parentPath || !this.validateRemoteName(name ?? '')) return { error: 'invalid_path' }
        const target = join(parentPath.fullPath, name!)
        writeFileSync(target, '', 'utf-8')
        return { ok: true, path: parentPath.relativePath ? `${parentPath.relativePath}/${name}` : name }
      }

      const safePath = this.resolveRemoteFilePath(projectPath, relPath)
      if (!safePath || !safePath.relativePath) return { error: 'invalid_path' }

      if (action === 'rename') {
        if (!this.validateRemoteName(name ?? '')) return { error: 'invalid_name' }
        const target = join(dirname(safePath.fullPath), name!)
        renameSync(safePath.fullPath, target)
        const parentRel = dirname(safePath.relativePath).replace(/\\/g, '/')
        const newRel = parentRel === '.' ? name! : `${parentRel}/${name}`
        return { ok: true, path: newRel }
      }

      if (action === 'duplicate') {
        if (!this.validateRemoteName(name ?? '')) return { error: 'invalid_name' }
        const target = join(dirname(safePath.fullPath), name!)
        copyFileSync(safePath.fullPath, target)
        const parentRel = dirname(safePath.relativePath).replace(/\\/g, '/')
        const newRel = parentRel === '.' ? name! : `${parentRel}/${name}`
        return { ok: true, path: newRel }
      }

      return { error: 'unknown_action' }
    } catch {
      return { error: 'fs_error' }
    }
  }

  // --- Session management ---

  private isAuthenticated(req: http.IncomingMessage): boolean {
    const cookie = req.headers.cookie ?? ''
    const match = /aide-session=([^;]+)/.exec(cookie)
    if (!match) return false
    const expiry = this.sessions.get(match[1])
    if (expiry === undefined) return false
    if (Date.now() > expiry) { this.sessions.delete(match[1]); return false }
    return true
  }

  // --- Aggregator registration ---

  private connectToAggregator(): void {
    this.stopHeartbeat()
    this.postRegister()
      .then(() => {
        this.aggregatorRetryMs = AGGREGATOR_RETRY_MIN_MS
        this.startHeartbeat()
      })
      .catch(() => { this.tryBecomeAggregator() })
  }

  private tryBecomeAggregator(): void {
    const aggServer = http.createServer((req, res) => this.handleAggregatorHttp(req, res))
    aggServer.once('error', (err: NodeJS.ErrnoException) => {
      logEvent('aggregator-bind-error', { code: err?.code ?? null, message: err?.message ?? String(err) }, 'warn')
      if (err.code === 'EADDRINUSE') {
        // Another process holds the port: an instance that may not be serving yet, or
        // something else entirely. Retry registering with backoff instead of a fixed beat.
        const delay = this.aggregatorRetryMs
        this.aggregatorRetryMs = Math.min(delay * 2, AGGREGATOR_RETRY_MAX_MS)
        setTimeout(() => this.connectToAggregator(), delay)
      }
    })
    aggServer.listen(AGGREGATOR_PORT, () => {
      this.aggregatorRetryMs = AGGREGATOR_RETRY_MIN_MS
      this.aggregatorServer = aggServer
      // `once` above is consumed only on a failed bind; on this path it is still
      // attached, but it would fire at most once more. Runtime errors need a
      // permanent listener or they are thrown and kill the main process.
      aggServer.on('error', (err: NodeJS.ErrnoException) => {
        logEvent('aggregator-server-error', { code: err?.code ?? null, message: err?.message ?? String(err) }, 'warn')
      })
      const aggWss = new WebSocketServer({ server: aggServer })
      aggWss.on('connection', (ws, req) => this.handleAggWsConnection(ws, req))
      aggWss.on('error', (err: Error) => {
        logEvent('aggregator-wss-error', { message: err?.message ?? String(err) }, 'warn')
      })
      this.aggregatorWss = aggWss
      this.registerSelf()
      this.startCleanupLoop()
    })
  }

  private startHeartbeat(): void {
    this.heartbeatInterval = setInterval(() => {
      this.postRegister().catch(() => {
        this.stopHeartbeat()
        this.connectToAggregator()
      })
    }, 10000)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval)
      this.heartbeatInterval = null
    }
  }

  private startCleanupLoop(): void {
    this.cleanupInterval = setInterval(() => {
      this.registerSelf()  // keep own entry fresh
      const now = Date.now()
      for (const [key, entry] of this.registry) {
        if (now - entry.lastSeen > 30000) this.registry.delete(key)
      }
      for (const [token, expiry] of this.sessions) {
        if (now > expiry) this.sessions.delete(token)
      }
      this.pairingLimiter.cleanup()
    }, 15000)
  }

  private registerSelf(): void {
    this.removeRegistryEntriesForPort(this.ownPort)
    const now = Date.now()
    for (const project of this.getOpenProjectEntries()) {
      this.registry.set(this.registryKey(this.ownPort, project.projectPath), {
        port: this.ownPort,
        projectName: project.projectName,
        projectPath: project.projectPath,
        pin: this.pin,
        lastSeen: now
      })
    }
  }

  private postRegister(): Promise<void> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({
        port: this.ownPort,
        projects: this.getOpenProjectEntries(),
        pin: this.pin
      })
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: AGGREGATOR_PORT,
          path: '/api/register',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          timeout: 2000
        },
        (res) => {
          res.resume()
          if (res.statusCode === 200) resolve()
          else reject(new Error(`HTTP ${res.statusCode}`))
        }
      )
      req.on('timeout', () => { req.destroy() })
      req.on('error', reject)
      req.end(body)
    })
  }

  private postUnregister(): Promise<void> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ port: this.ownPort })
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: AGGREGATOR_PORT,
          path: '/api/unregister',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          timeout: 2000
        },
        (res) => { res.resume(); resolve() }
      )
      req.on('timeout', () => { req.destroy() })
      req.on('error', reject)
      req.end(body)
    })
  }

  private registryKey(port: number, projectPath: string): string {
    return `${port}:${projectPath}`
  }

  private removeRegistryEntriesForPort(port: number): void {
    for (const [key, entry] of this.registry) {
      if (entry.port === port) this.registry.delete(key)
    }
  }

  // --- Aggregator HTTP handler (port 3847) ---

  private createBrowserSession(): string {
    const token = randomUUID()
    this.sessions.set(token, Date.now() + SESSION_TTL)
    return token
  }

  private handleAggAuth(req: http.IncomingMessage, res: http.ServerResponse): void {
    handleSharedPinAuth(req, res, {
      rateLimiter: this.pairingLimiter,
      validatePin,
      createSession: () => this.createBrowserSession()
    })
  }

  private notifyUnauthAccess(): void {
    for (const win of this.openProjects.values()) {
      if (!win.isDestroyed()) win.webContents.send('remote:access-without-token')
    }
  }

  private isRegisteredPort(port: number): boolean {
    for (const entry of this.registry.values()) {
      if (entry.port === port) return true
    }
    return false
  }

  private proxyToInstance(port: number, path: string, res: http.ServerResponse): void {
    const proxyReq = http.request(
      { hostname: '127.0.0.1', port, path, method: 'GET', timeout: 3000 },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 200, {
          'Content-Type': proxyRes.headers['content-type'] ?? 'application/octet-stream'
        })
        proxyRes.pipe(res)
      }
    )
    proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end() } })
    proxyReq.on('timeout', () => { proxyReq.destroy() })
    proxyReq.end()
  }

  private proxyPreviewToInstance(
    port: number,
    token: string,
    relUrlPath: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    const headers: http.OutgoingHttpHeaders = {
      'x-preview-host': typeof req.headers.host === 'string' ? req.headers.host : '',
      'x-preview-port': String(port)
    }
    if (typeof req.headers.range === 'string') headers.range = req.headers.range
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: `/api/viewer/preview/${token}${relUrlPath}`,
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        timeout: 15000,
        headers
      },
      (proxyRes) => {
        const outHeaders: http.OutgoingHttpHeaders = {}
        const pass = [
          'content-type',
          'content-length',
          'content-range',
          'accept-ranges',
          'access-control-allow-origin',
          'cache-control',
          'content-security-policy'
        ]
        for (const key of pass) {
          const val = proxyRes.headers[key]
          if (val !== undefined) outHeaders[key] = val
        }
        res.writeHead(proxyRes.statusCode ?? 200, outHeaders)
        proxyRes.pipe(res)
      }
    )
    proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end() } })
    proxyReq.on('timeout', () => { proxyReq.destroy() })
    res.on('close', () => { if (!proxyReq.destroyed) proxyReq.destroy() })
    proxyReq.end()
  }

  private proxyRawJsonToInstance(
    port: number,
    path: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    maxBytes = 1024 * 1024
  ): void {
    const chunks: Buffer[] = []
    let total = 0
    let aborted = false
    req.on('data', (chunk: Buffer) => {
      if (aborted) return
      total += chunk.length
      if (total > maxBytes) {
        aborted = true
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Payload too large.' }))
        }
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (aborted) return
      const body = Buffer.concat(chunks)
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: 'POST',
          timeout: 15000,
          headers: { 'Content-Type': 'application/json', 'Content-Length': body.length }
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode ?? 200, {
            'Content-Type': proxyRes.headers['content-type'] ?? 'application/json'
          })
          proxyRes.pipe(res)
        }
      )
      proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end() } })
      proxyReq.on('timeout', () => { proxyReq.destroy() })
      proxyReq.end(body)
    })
  }

  private readJsonBody(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    maxBytes: number,
    onBody: (data: Record<string, unknown>) => void
  ): void {
    const chunks: Buffer[] = []
    let total = 0
    let aborted = false
    req.on('data', (chunk: Buffer) => {
      if (aborted) return
      total += chunk.length
      if (total > maxBytes) {
        aborted = true
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Payload too large.' }))
        }
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (aborted) return
      let data: Record<string, unknown> = {}
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>
      } catch {}
      onBody(data)
    })
  }

  private serveRemoteViewerPage(
    port: number,
    projectId: string,
    projectName: string,
    tabId: string,
    res: http.ServerResponse
  ): void {
    const respond = (baseHtml: string): void => {
      const html = buildRemoteViewerHtml({ port, projectId, projectName, tabId, baseHtml })
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
    }

    if (is.dev && rendererDevUrl) {
      const devUrl = new URL('/index.html', rendererDevUrl)
      const devReq = http.get(devUrl, (devRes) => {
        const chunks: Buffer[] = []
        devRes.on('data', (c: Buffer) => chunks.push(c))
        devRes.on('end', () => respond(Buffer.concat(chunks).toString('utf-8')))
      })
      devReq.on('error', () => {
        if (!res.headersSent) { res.writeHead(502); res.end('Renderer dev server unavailable') }
      })
      return
    }

    try {
      const baseHtml = readFileSync(join(__dirname, '../renderer/index.html'), 'utf-8')
      respond(baseHtml)
    } catch {
      res.writeHead(500)
      res.end('Viewer bundle not available')
    }
  }

  private serveRendererAsset(pathname: string, res: http.ServerResponse): void {
    const resolved = resolveRendererAssetPath(join(__dirname, '../renderer'), pathname)
    if (!resolved) { res.writeHead(404); res.end(); return }
    let size: number
    try {
      const st = statSync(resolved.filePath)
      if (!st.isFile()) { res.writeHead(404); res.end(); return }
      size = st.size
    } catch {
      res.writeHead(404); res.end(); return
    }
    res.writeHead(200, {
      'Content-Type': resolved.type,
      'Content-Length': String(size),
      'Cache-Control': 'public, max-age=86400'
    })
    const stream = createReadStream(resolved.filePath)
    stream.on('error', () => { if (!res.headersSent) { res.writeHead(500); res.end() } else res.destroy() })
    res.on('close', () => { if (!stream.destroyed) stream.destroy() })
    stream.pipe(res)
  }

  private proxyDevRenderer(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!rendererDevUrl) { res.writeHead(404); res.end(); return }
    const target = new URL(req.url ?? '/', rendererDevUrl)
    const proxyReq = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method: req.method ?? 'GET',
        timeout: 10000
      },
      (proxyRes) => {
        const headers: http.OutgoingHttpHeaders = {}
        if (proxyRes.headers['content-type']) headers['content-type'] = proxyRes.headers['content-type']
        if (proxyRes.headers['cache-control']) headers['cache-control'] = proxyRes.headers['cache-control']
        res.writeHead(proxyRes.statusCode ?? 200, headers)
        proxyRes.pipe(res)
      }
    )
    proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end() } })
    proxyReq.on('timeout', () => { proxyReq.destroy() })
    proxyReq.end()
  }

  private proxyJsonToInstance(port: number, path: string, body: object, res: http.ServerResponse): void {
    const raw = JSON.stringify(body)
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        timeout: 10000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 200, {
          'Content-Type': proxyRes.headers['content-type'] ?? 'application/json'
        })
        proxyRes.pipe(res)
      }
    )
    proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end() } })
    proxyReq.on('timeout', () => { proxyReq.destroy() })
    proxyReq.end(raw)
  }

  private handleAggregatorHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const urlObj = new URL(req.url ?? '/', 'http://x')
    const path = urlObj.pathname

    if (path === '/favicon.ico') { res.writeHead(204); res.end(); return }

    // Internal-only: called by local AIDE instances via 127.0.0.1, no auth needed.
    if (path === '/api/register' && req.method === 'POST') {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        try {
          const data = JSON.parse(body) as {
            port: number
            projectName?: string
            projectPath?: string
            projects?: Array<{ projectPath: string; projectName: string }>
            pin: string
          }
          this.removeRegistryEntriesForPort(data.port)
          const projects = data.projects ?? [{ projectPath: data.projectPath ?? String(data.port), projectName: data.projectName ?? 'AIDE' }]
          const now = Date.now()
          for (const project of projects) {
            this.registry.set(this.registryKey(data.port, project.projectPath), {
              port: data.port,
              projectName: project.projectName,
              projectPath: project.projectPath,
              pin: data.pin,
              lastSeen: now
            })
          }
          res.writeHead(200); res.end()
        } catch {
          res.writeHead(400); res.end()
        }
      })
      return
    }

    if (path === '/api/unregister' && req.method === 'POST') {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        try {
          const data = JSON.parse(body) as { port: number }
          this.removeRegistryEntriesForPort(data.port)
        } catch {}
        res.writeHead(200); res.end()
      })
      return
    }

    // Auth endpoint — no session required.
    if (path === '/api/auth' && req.method === 'POST') {
      this.handleAggAuth(req, res)
      return
    }

    // Remote peer pairing & authenticated cross-PC agent endpoints (PIN / Bearer auth).
    if (
      handlePeerEndpoint(req, res, path, {
        peerStore,
        rateLimiter: this.pairingLimiter,
        validatePin,
        listMachineAgents: () => agentMessaging.listMachineAgents(),
        deliverFromRemotePeer: (payload, peerName) => agentMessaging.deliverFromRemotePeer(payload, peerName)
      })
    ) {
      return
    }

    // PIN in URL (from QR code) → create session and serve picker immediately.
    // No redirect: SameSite=Strict cookies are blocked on follow-redirects
    // initiated from cross-site contexts (QR scan, external navigation).
    const pinParam = urlObj.searchParams.get('pin')
    if (
      checkSharedPinQuery(req, res, pinParam, {
        rateLimiter: this.pairingLimiter,
        validatePin,
        createSession: () => this.createBrowserSession(),
        pickerHtml: PICKER_HTML
      })
    ) {
      return
    }

    // Capability-token preview assets for view_show HTML pages, Markdown images, and 3D models.
    // Sandboxed iframes run in an opaque `null` origin and do not send cookies on subresource
    // fetches; the 128-bit per-project token (handed out only over authenticated WS/HTTP) gates access.
    const previewRoute = parsePreviewRoute(path)
    if (previewRoute) {
      if (!this.isRegisteredPort(previewRoute.port)) {
        res.writeHead(404); res.end('Not found'); return
      }
      this.proxyPreviewToInstance(previewRoute.port, previewRoute.token, previewRoute.relUrlPath, req, res)
      return
    }

    // Gate all other routes behind session auth.
    if (!this.isAuthenticated(req)) {
      // Notify AIDE when someone opens the page without a PIN — rate-limited to 5s.
      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/') {
        const now = Date.now()
        if (now - this.lastUnauthNotify > 5000) {
          this.lastUnauthNotify = now
          this.notifyUnauthAccess()
        }
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(LOGIN_HTML)
      } else {
        res.writeHead(401); res.end()
      }
      return
    }

    // --- Authenticated routes ---

    // Project list — port and name only, PIN never leaves the server.
    if (path === '/api/projects') {
      const projects = [...this.registry.values()].map((e) => ({
        port: e.port,
        projectName: e.projectName,
        projectId: e.projectPath
      }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(projects))
      return
    }

    if (path === '/api/tabs' && req.method === 'GET') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      this.proxyToInstance(port, `/api/tabs?project=${encodeURIComponent(projectId)}`, res)
      return
    }

    if (path === '/api/tabs/new' && req.method === 'POST') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        let data: { toolId?: string } = {}
        try { data = JSON.parse(body || '{}') as { toolId?: string } } catch {}
        this.proxyJsonToInstance(port, `/api/tabs/new?project=${encodeURIComponent(projectId)}`, data, res)
      })
      return
    }

    if (path === '/api/sessions' && req.method === 'GET') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      const offset = Math.max(0, Number(urlObj.searchParams.get('offset') ?? 0) || 0)
      const limit = Math.max(1, Math.min(100, Number(urlObj.searchParams.get('limit') ?? 30) || 30))
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      this.proxyToInstance(port, `/api/sessions?project=${encodeURIComponent(projectId)}&offset=${offset}&limit=${limit}`, res)
      return
    }

    if (path === '/api/history' && req.method === 'GET') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      const tabId = urlObj.searchParams.get('tab') ?? ''
      const before = urlObj.searchParams.has('before') ? Math.max(0, Number(urlObj.searchParams.get('before')) || 0) : null
      const limit = Math.max(1, Math.min(50, Number(urlObj.searchParams.get('limit') ?? 10) || 10))
      if (!port || !tabId || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project or tab not found'); return
      }
      const query = `/api/history?project=${encodeURIComponent(projectId)}&tab=${encodeURIComponent(tabId)}&limit=${limit}${before === null ? '' : `&before=${before}`}`
      this.proxyToInstance(port, query, res)
      return
    }

    if (path === '/api/sessions/resume' && req.method === 'POST') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        let data: { sessionId?: string; toolId?: string } = {}
        try { data = JSON.parse(body || '{}') as { sessionId?: string; toolId?: string } } catch {}
        this.proxyJsonToInstance(port, `/api/sessions/resume?project=${encodeURIComponent(projectId)}`, data, res)
      })
      return
    }

    if (path === '/api/tools' && req.method === 'GET') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(this.getActivatedToolEntries(projectId)))
      return
    }

    if (path.startsWith('/api/files/') && req.method === 'GET') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      const relPath = urlObj.searchParams.get('path') ?? ''
      const proxiedPath = `${path}?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(relPath)}`
      this.proxyToInstance(port, proxiedPath, res)
      return
    }

    if (path === '/api/files/action' && req.method === 'POST') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        let data: { action?: string; path?: string; name?: string } = {}
        try { data = JSON.parse(body || '{}') as { action?: string; path?: string; name?: string } } catch {}
        this.proxyJsonToInstance(port, `/api/files/action?project=${encodeURIComponent(projectId)}`, data, res)
      })
      return
    }

    if (path === '/api/git-status' && req.method === 'GET') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      this.proxyToInstance(port, `/api/git-status?project=${encodeURIComponent(projectId)}`, res)
      return
    }

    if (path === '/tabs') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      const entry = port ? this.registry.get(this.registryKey(port, projectId)) : undefined
      if (!entry) {
        res.writeHead(404); res.end('Project not found'); return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(makeTabPickerHtml(port, projectId, entry.projectName))
      return
    }

    // Terminal page — proxied through aggregator so only port 3847 is needed externally.
    if (path === '/terminal') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      const tabId = urlObj.searchParams.get('tab') ?? ''
      const entry = port ? this.registry.get(this.registryKey(port, projectId)) : undefined
      if (!entry) {
        res.writeHead(404); res.end('Project not found'); return
      }
      if (!tabId) {
        res.writeHead(302, { Location: `/tabs?port=${port}&project=${encodeURIComponent(projectId)}` })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(makeAggTerminalHtml(port, projectId, entry.projectName))
      return
    }

    // Pipeline page — the project's run, next to the terminal; `tab` is the terminal tab to go back to.
    if (path === '/pipeline') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      const entry = port ? this.registry.get(this.registryKey(port, projectId)) : undefined
      if (!entry) {
        res.writeHead(404); res.end('Project not found'); return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(makePipelineHtml(port, projectId, entry.projectName))
      return
    }

    // File viewer page — reuses FileViewerApp with a browser fileViewerApi shim over WS + HTTP.
    if (path === '/viewer') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      const tabId = urlObj.searchParams.get('tab') ?? ''
      const entry = port ? this.registry.get(this.registryKey(port, projectId)) : undefined
      if (!entry) {
        res.writeHead(404); res.end('Project not found'); return
      }
      this.serveRemoteViewerPage(port, projectId, entry.projectName, tabId, res)
      return
    }

    // Built renderer assets for /viewer (chunks, CSS, fonts).
    if (path.startsWith('/assets/') && req.method === 'GET') {
      this.serveRendererAsset(path, res)
      return
    }

    // Vite dev server proxy for /viewer during `electron-vite dev`.
    if (
      is.dev &&
      rendererDevUrl &&
      (path.startsWith('/@vite/') ||
        path === '/@react-refresh' ||
        path.startsWith('/src/') ||
        path.startsWith('/node_modules/') ||
        path.startsWith('/@fs/') ||
        path.startsWith('/@id/'))
    ) {
      this.proxyDevRenderer(req, res)
      return
    }

    if (path === '/api/viewer/state' && req.method === 'GET') {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      this.proxyToInstance(port, `/api/viewer/state?project=${encodeURIComponent(projectId)}`, res)
      return
    }

    if (
      (path === '/api/viewer/navigate' ||
        path === '/api/viewer/open-history' ||
        path === '/api/viewer/send' ||
        path === '/api/viewer/save-marks-image') &&
      req.method === 'POST'
    ) {
      const port = Number(urlObj.searchParams.get('port'))
      const projectId = urlObj.searchParams.get('project') ?? ''
      if (!port || !this.registry.has(this.registryKey(port, projectId))) {
        res.writeHead(404); res.end('Project not found'); return
      }
      const maxBytes = path === '/api/viewer/save-marks-image' ? 20 * 1024 * 1024 : 1024 * 1024
      this.proxyRawJsonToInstance(port, `${path}?project=${encodeURIComponent(projectId)}`, req, res, maxBytes)
      return
    }

    // Static assets — served directly, all instances share the same xterm files.
    if (path.startsWith('/static/')) {
      this.serveStatic(path.slice(8).split('?')[0], res)
      return
    }

    // Usage info — proxy to the specific instance.
    if (path.startsWith('/api/usage')) {
      const port = Number(urlObj.searchParams.get('port'))
      const tab = urlObj.searchParams.get('tab') ?? ''
      if (!port) { res.writeHead(400); res.end(); return }
      this.proxyToInstance(port, `/api/usage?tab=${encodeURIComponent(tab)}`, res)
      return
    }

    // Project picker — authenticated users land here.
    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(PICKER_HTML)
      return
    }

    res.writeHead(404); res.end()
  }

  // --- Aggregator WebSocket proxy ---

  private handleAggWsConnection(ws: WebSocket, req: http.IncomingMessage): void {
    if (!this.isAuthenticated(req)) { ws.close(1008, 'Unauthorized'); return }

    const urlObj = new URL(req.url ?? '/', 'http://x')
    const port = Number(urlObj.searchParams.get('port'))
    const projectId = urlObj.searchParams.get('project') ?? ''
    if (!port || !this.registry.has(this.registryKey(port, projectId))) { ws.close(1008, 'Unknown project'); return }

    const upstream = new WebSocket(`ws://127.0.0.1:${port}/ws?project=${encodeURIComponent(projectId)}`)
    let upstreamAuthed = false
    let clientAuthPending = false
    const clientQueue: string[] = []

    const sendToClient = (data: object) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data))
    }

    upstream.on('open', () => {
      // Authenticate with the instance transparently — client never sees the PIN.
      upstream.send(JSON.stringify({ type: 'auth', token: this.pin }))
    })

    upstream.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString()) as { type: string }
        if (msg.type === 'auth-ok') {
          upstreamAuthed = true
          if (clientAuthPending) {
            sendToClient({ type: 'auth-ok' })
            clientAuthPending = false
          }
          for (const queued of clientQueue) upstream.send(queued)
          clientQueue.length = 0
        } else if (msg.type === 'auth-fail') {
          ws.close(1011, 'Instance auth failed')
        } else {
          if (ws.readyState === WebSocket.OPEN) ws.send(data.toString())
        }
      } catch {}
    })

    ws.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString()) as { type: string }
        if (msg.type === 'auth') {
          // Client is already authenticated via session cookie — respond without forwarding.
          if (upstreamAuthed) sendToClient({ type: 'auth-ok' })
          else clientAuthPending = true
          return
        }
      } catch {}
      if (upstream.readyState === WebSocket.OPEN) {
        if (upstreamAuthed) upstream.send(data)
        else clientQueue.push(data.toString())
      }
    })

    upstream.on('close', () => { if (ws.readyState !== WebSocket.CLOSED) ws.close() })
    ws.on('close', () => { if (upstream.readyState !== WebSocket.CLOSED) upstream.close() })
    upstream.on('error', () => { if (ws.readyState !== WebSocket.CLOSED) ws.close() })
    ws.on('error', () => { if (upstream.readyState !== WebSocket.CLOSED) upstream.close() })
  }

  // --- Terminal HTTP handler (own server, OS-assigned port) ---

  private serveStatic(filename: string, res: http.ServerResponse): void {
    const STATIC_FILES: Record<string, { path: string; type: string }> = {
      'xterm.js':    { path: join(app.getAppPath(), 'node_modules/@xterm/xterm/lib/xterm.js'),        type: 'application/javascript' },
      'xterm.css':   { path: join(app.getAppPath(), 'node_modules/@xterm/xterm/css/xterm.css'),        type: 'text/css' },
      'addon-fit.js':{ path: join(app.getAppPath(), 'node_modules/@xterm/addon-fit/lib/addon-fit.js'), type: 'application/javascript' },
      'marked.js':   { path: join(app.getAppPath(), 'node_modules/marked/lib/marked.umd.js'),          type: 'application/javascript' },
      'purify.js':   { path: join(app.getAppPath(), 'node_modules/dompurify/dist/purify.min.js'),      type: 'application/javascript' },
    }
    const file = STATIC_FILES[filename]
    if (!file) { res.writeHead(404); res.end(); return }
    try {
      const content = readFileSync(file.path)
      res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'public, max-age=86400' })
      res.end(content)
    } catch {
      res.writeHead(404)
      res.end()
    }
  }

  private handleTerminalHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? '/'
    const urlObj = new URL(url, 'http://x')
    const path = urlObj.pathname

    if (url === '/favicon.ico') { res.writeHead(204); res.end(); return }

    if (url.startsWith('/static/')) {
      this.serveStatic(url.slice(8).split('?')[0], res)
      return
    }

    if (path === '/api/regenerate-pin' && req.method === 'POST') {
      if (!requireLoopback(req, res)) return
      this.pin = regeneratePin(this.pinPath)
      const urls = this.getConnectionUrls()
      Promise.all(
        urls.map((u) => QRCode.toDataURL(u, { width: 220, margin: 1, color: { dark: '#000000', light: '#ffffff' } }))
      ).then((qrDataUrls) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ urls, pin: this.pin, qrDataUrls }))
      }).catch(() => {
        res.writeHead(500)
        res.end()
      })
      return
    }

    if (path === '/connect') {
      if (!requireLoopback(req, res)) return
      const remoteHost = getAppConfig().remote.remoteHost.trim()
      const localUrls = this.getConnectionUrls()
      const baseUrls = remoteHost
        ? [...localUrls, `http://${remoteHost}/`]
        : localUrls
      // Embed PIN in QR URLs so scanning creates a session automatically.
      const allUrls = baseUrls.map((u) => `${u}?pin=${encodeURIComponent(this.pin)}`)
      Promise.all(
        allUrls.map((u) => QRCode.toDataURL(u, { width: 220, margin: 1, color: { dark: '#000000', light: '#ffffff' } }))
      ).then((qrDataUrls) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(makeConnectHtml(allUrls, this.pin, qrDataUrls, remoteHost))
      }).catch(() => {
        res.writeHead(500)
        res.end('QR generation failed')
      })
      return
    }

    if (path === '/api/tabs' && req.method === 'GET') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ tabs: this.getProjectTabs(projectPath) }))
      return
    }

    if (path === '/api/tabs/new' && req.method === 'POST') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      const win = this.findProjectWindow(projectPath)
      if (!win) { res.writeHead(404); res.end('Project not found'); return }
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        let data: { toolId?: string } = {}
        try { data = JSON.parse(body || '{}') as { toolId?: string } } catch {}
        const activated = getActivatedTools()
        const requestedToolId = typeof data.toolId === 'string' && data.toolId ? data.toolId : undefined
        const effectiveToolId = requestedToolId ?? (this.getProjectIsolation(projectPath).isolated ? undefined : (getDefaultToolId() ?? undefined))
        this.bridge.createTabForWindow(win, effectiveToolId, activated).then((tabInfo) => {
          if (!tabInfo) { res.writeHead(404); res.end('Project not found'); return }
          if (!win.isDestroyed()) win.webContents.send('terminal:new-tab', tabInfo)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ tab: { ...tabInfo, locked: false } }))
        }).catch((err: unknown) => {
          const mapped = mapRemoteTabError(err, 'Failed to create tab')
          res.writeHead(mapped.status)
          res.end(mapped.body)
        })
      })
      return
    }

    if (path === '/api/sessions' && req.method === 'GET') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      const offset = Math.max(0, Number(urlObj.searchParams.get('offset') ?? 0) || 0)
      const limit = Math.max(1, Math.min(100, Number(urlObj.searchParams.get('limit') ?? 30) || 30))
      this.getProjectSessions(projectPath, offset, limit).then(({ sessions, total }) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ sessions, total }))
      }).catch(() => {
        res.writeHead(500)
        res.end('Failed to load sessions')
      })
      return
    }

    if (path === '/api/history' && req.method === 'GET') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      const tabId = urlObj.searchParams.get('tab') ?? ''
      const before = urlObj.searchParams.has('before') ? Math.max(0, Number(urlObj.searchParams.get('before')) || 0) : null
      const limit = Math.max(1, Math.min(50, Number(urlObj.searchParams.get('limit') ?? 10) || 10))
      if (!this.findProjectWindow(projectPath) || !tabId) {
        res.writeHead(404); res.end('Project or tab not found'); return
      }
      this.getHistoryPage(projectPath, tabId, before, limit).then((page) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(page))
      }).catch(() => {
        res.writeHead(500); res.end('Failed to load history')
      })
      return
    }

    if (path === '/api/sessions/resume' && req.method === 'POST') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      const win = this.findProjectWindow(projectPath)
      if (!win) { res.writeHead(404); res.end('Project not found'); return }
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        let data: { sessionId?: string; toolId?: string } = {}
        try { data = JSON.parse(body || '{}') as { sessionId?: string; toolId?: string } } catch {}
        const sessionId = typeof data.sessionId === 'string' ? data.sessionId : ''
        const toolId = typeof data.toolId === 'string' && data.toolId ? data.toolId : undefined
        if (!sessionId) { res.writeHead(400); res.end('Missing sessionId'); return }
        this.bridge.resumeTabForWindow(win, sessionId, toolId, getActivatedTools()).then((tabInfo) => {
          if (!tabInfo) { res.writeHead(404); res.end('Project not found'); return }
          if (!win.isDestroyed()) win.webContents.send('terminal:new-tab', tabInfo)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ tab: { ...tabInfo, locked: false } }))
        }).catch((err: unknown) => {
          const mapped = mapRemoteTabError(err, 'Failed to resume session')
          res.writeHead(mapped.status)
          res.end(mapped.body)
        })
      })
      return
    }

    if (path === '/api/files/tree' && req.method === 'GET') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      const relPath = urlObj.searchParams.get('path') ?? ''
      const result = this.readRemoteDirectory(projectPath, relPath)
      res.writeHead('error' in result ? 400 : 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
      return
    }

    if (path === '/api/files/raw' && req.method === 'GET') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      const relPath = urlObj.searchParams.get('path') ?? ''
      const result = this.readRemoteFile(projectPath, relPath)
      res.writeHead('error' in result ? 400 : 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
      return
    }

    if (path === '/api/files/diff' && req.method === 'GET') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      const relPath = urlObj.searchParams.get('path') ?? ''
      const disk = this.readRemoteFile(projectPath, relPath)
      if ('error' in disk) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(disk))
        return
      }
      this.readRemoteHeadFile(projectPath, disk.relativePath).then((head) => {
        if ('error' in head && head.error !== 'untracked') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(head))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          relativePath: disk.relativePath,
          size: disk.size,
          mtime: disk.mtime,
          isBinary: disk.isBinary,
          diskContent: disk.content,
          headContent: 'content' in head ? head.content : null,
          headError: 'error' in head ? head.error : null
        }))
      }).catch(() => {
        res.writeHead(500)
        res.end('Failed to read diff')
      })
      return
    }

    if (path === '/api/files/action' && req.method === 'POST') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        let data: { action?: string; path?: string; name?: string } = {}
        try { data = JSON.parse(body || '{}') as { action?: string; path?: string; name?: string } } catch {}
        const result = this.mutateRemoteFile(projectPath, String(data.action ?? ''), String(data.path ?? ''), data.name)
        res.writeHead('error' in result ? 400 : 200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
      })
      return
    }

    if (path === '/api/git-status' && req.method === 'GET') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      runGitStatus(projectPath).then((status) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(status))
      }).catch(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ available: false, changed: [], deleted: [], untracked: [], branch: null }))
      })
      return
    }

    const instancePreview = parseInstancePreviewRoute(path)
    if (instancePreview) {
      const forwardedHost = typeof req.headers['x-preview-host'] === 'string' ? req.headers['x-preview-host'] : undefined
      const forwardedPort = Number(req.headers['x-preview-port'])
      const cspOrigins = buildPreviewCspOrigins(forwardedHost, forwardedPort, instancePreview.token)
      serveRemotePreviewFile(instancePreview.token, instancePreview.relUrlPath, req, res, cspOrigins)
      return
    }

    if (path === '/api/viewer/state' && req.method === 'GET') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(viewerService.getState(projectPath, true)))
      return
    }

    if (path === '/api/viewer/navigate' && req.method === 'POST') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      this.readJsonBody(req, res, 64 * 1024, (data) => {
        const direction = data.direction
        const result = direction === -1 || direction === 1
          ? viewerService.navigate(projectPath, direction)
          : { ok: false, error: 'Invalid direction.' }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
      })
      return
    }

    if (path === '/api/viewer/open-history' && req.method === 'POST') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      this.readJsonBody(req, res, 64 * 1024, (data) => {
        const relPath = typeof data.relPath === 'string' ? data.relPath : ''
        const result = relPath.trim()
          ? viewerService.openHistory(projectPath, relPath)
          : { ok: false, error: 'Invalid path.' }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
      })
      return
    }

    if (path === '/api/viewer/send' && req.method === 'POST') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      this.readJsonBody(req, res, 1024 * 1024, (data) => {
        const text = typeof data.text === 'string' ? data.text : ''
        void viewerService.sendComments(projectPath, text).then((result) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        }).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'Failed to send comments.' }))
          }
        })
      })
      return
    }

    if (path === '/api/viewer/save-marks-image' && req.method === 'POST') {
      const projectPath = urlObj.searchParams.get('project') ?? ''
      if (!this.findProjectWindow(projectPath)) { res.writeHead(404); res.end('Project not found'); return }
      this.readJsonBody(req, res, 20 * 1024 * 1024, (data) => {
        const dataUrl = typeof data.dataUrl === 'string' ? data.dataUrl : ''
        const savedPath = dataUrl ? viewerService.saveMarksImage(projectPath, dataUrl) : null
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ path: savedPath }))
      })
      return
    }

    if (url.startsWith('/api/usage')) {
      const tabId = new URL(url, 'http://x').searchParams.get('tab') ?? ''
      this.bridge.getUsageForTab(tabId).then((info) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(info ? { summary: info.summary, tooltip: info.tooltip, level: info.level } : { summary: null }))
      }).catch(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ summary: null }))
      })
      return
    }

    if (url === '/' || url.startsWith('/?') || url === '/terminal' || url.startsWith('/terminal?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(makeTerminalHtml())
      return
    }

    res.writeHead(404)
    res.end()
  }

  // --- WebSocket handler (own instance server) ---

  private handleConnection(ws: WebSocket, req: http.IncomingMessage): void {
    let authenticated = false
    let activeTabId: string | null = null
    let historyCleanup: (() => void) | null = null
    let pipelineCleanup: (() => void) | null = null
    let visitCleanup: (() => void) | null = null
    let viewerCleanup: (() => void) | null = null
    const projectPath = new URL(req.url ?? '/', 'http://x').searchParams.get('project') ?? ''

    const send = (data: object): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data))
    }

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>

        if (!authenticated) {
          const wsIp = getClientIp(req)
          const outcome = msg.type === 'auth'
            ? this.pairingLimiter.attempt(wsIp, () => validatePin(String(msg.token ?? '')))
            : 'invalid'
          if (outcome === 'allowed') {
            authenticated = true
            if (projectPath) this.fileWatchers.set(ws, projectPath)
            send({ type: 'auth-ok' })
          } else {
            send({ type: 'auth-fail' })
            ws.close()
          }
          return
        }

        switch (msg.type) {
          case 'list-tabs': {
            const projectWin = this.findProjectWindow(projectPath)
            send({ type: 'tabs', tabs: projectWin ? this.bridge.getTabsForWindow(projectWin) : this.bridge.getAllTabs() })
            break
          }
          case 'take-tab': {
            const tabId = String(msg.tabId ?? '')
            const cols = Number(msg.cols ?? 80)
            const rows = Number(msg.rows ?? 24)
            if (projectPath && !this.getProjectTabs(projectPath).some((tab) => tab.tabId === tabId)) {
              send({ type: 'error', message: 'Tab not found in project' })
              break
            }
            const tab = (projectPath ? this.getProjectTabs(projectPath) : this.bridge.getAllTabs()).find((t) => t.tabId === tabId)
            const ok = this.bridge.takeTab(ws, tabId, cols, rows)
            if (ok) {
              activeTabId = tabId
              send({ type: 'tab-taken', tabId, toolName: tab?.toolName ?? '', sessionId: tab?.sessionId ?? null, title: tab?.title ?? '' })
            } else {
              send({ type: 'error', message: 'Tab unavailable' })
            }
            break
          }
          case 'input':
            this.bridge.writeToTab(ws, String(msg.tabId ?? activeTabId ?? ''), String(msg.data ?? ''))
            break
          case 'resize':
            this.bridge.resizeTab(ws, String(msg.tabId ?? activeTabId ?? ''), Number(msg.cols), Number(msg.rows))
            break
          case 'release-tab':
            this.bridge.releaseTab(ws, String(msg.tabId ?? ''))
            if (activeTabId === msg.tabId) activeTabId = null
            break
          case 'file-context-insert': {
            const relPath = String(msg.path ?? '')
            const tabId = String(msg.tabId ?? activeTabId ?? '')
            const tab = (projectPath ? this.getProjectTabs(projectPath) : this.bridge.getAllTabs()).find((t) => t.tabId === tabId)
            const text = tab ? getToolById(tab.toolId)?.contextInsert?.(relPath) : null
            if (text && tabId) {
              this.bridge.writeToTab(ws, tabId, text + ' ')
              send({ type: 'file-context-inserted', path: relPath })
            } else {
              send({ type: 'error', message: 'Cannot add file to context' })
            }
            break
          }
          case 'toolbar-list': {
            const buttons = this.getProjectButtons(projectPath)
            const win = this.findProjectWindow(projectPath) ?? [...this.openProjects.values()][0]
            const runningIds = win && !win.isDestroyed() ? getRunningButtonIds(win) : []
            const safeButtons = buttons.map((b) => ({
              id: b.id,
              icon: (b.icon.startsWith('.') || b.icon.startsWith('/') || b.icon.startsWith('file://') || /^[A-Za-z]:[\\/]/.test(b.icon)) ? '▶' : b.icon,
              tooltip: b.tooltip
            }))
            send({ type: 'toolbar-buttons', buttons: safeButtons, runningIds })
            this.toolbarWatchers.add(ws)
            break
          }
          case 'toolbar-run': {
            const buttonId = String(msg.buttonId ?? '')
            const win = this.findProjectWindow(projectPath)
            if (win && !win.isDestroyed()) {
              const button = this.getProjectButtons(projectPath).find((b) => b.id === buttonId)
              if (button && projectPath) {
                spawnButtonProcess(win, button, projectPath, getWindowIsolationContext(win))
              }
            }
            break
          }
          case 'toolbar-kill': {
            const buttonId = String(msg.buttonId ?? '')
            const win = this.findProjectWindow(projectPath)
            if (win && !win.isDestroyed()) void killButtonProcess(win, buttonId)
            break
          }
          case 'log-subscribe': {
            send({ type: 'log-channels', channels: [...this.logBuf.keys()] })
            const ch = String(msg.channel ?? '')
            if (ch && this.logBuf.has(ch)) {
              for (const line of this.logBuf.get(ch)!) send({ type: 'log-line', channel: ch, line })
            } else {
              for (const [channel, lines] of this.logBuf) {
                for (const line of lines.slice(-100)) send({ type: 'log-line', channel, line })
              }
            }
            this.logWatchers.add(ws)
            break
          }
          case 'history-subscribe': {
            historyCleanup?.()
            historyCleanup = null
            const tabId = String(msg.tabId ?? activeTabId ?? '')
            const tab = (projectPath ? this.getProjectTabs(projectPath) : this.bridge.getAllTabs()).find((item) => item.tabId === tabId)
            const tool = tab ? getToolById(tab.toolId) : null
            if (!projectPath || !tab?.sessionId || !tool?.subscribeToSessionHistory) {
              send({ type: 'history-subscribed', tabId, available: false })
              break
            }
            historyCleanup = tool.subscribeToSessionHistory(
              projectPath,
              tab.sessionId,
              (entry) => {
                send({ type: 'history-entry', tabId, entry })
              },
              this.getProjectIsolation(projectPath)
            )
            send({ type: 'history-subscribed', tabId, available: true })
            break
          }
          case 'history-unsubscribe':
            historyCleanup?.()
            historyCleanup = null
            break
          // Pipeline run of the project: the pipeline page gets the whole view, the terminal page a brief one for its button.
          case 'pipeline-subscribe': {
            pipelineCleanup?.()
            pipelineCleanup = null
            const brief = msg.brief === true
            const push = (snapshot: RunSnapshot | null): void => send({ type: 'pipeline-run', run: snapshot ? buildRemoteRunView(snapshot, { brief }) : null })
            if (!projectPath) { push(null); break }
            const offRun = pipelineView.subscribe(projectPath, { onState: push })
            const pushPlan = (): void => send({ type: 'plan-view', plan: buildRemotePlanView(planService.snapshot(projectPath), { brief }) })
            const onPlanChanged = (path: string): void => { if (path === projectPath) pushPlan() }
            planService.on('changed', onPlanChanged)
            pipelineCleanup = () => { offRun(); planService.off('changed', onPlanChanged) }
            push(pipelineView.snapshot(projectPath))
            pushPlan()
            break
          }
          // The history of a plan task: the step visits of one of its runs, loaded when the task is opened.
          case 'plan-run-visits': {
            const runId = String(msg.runId ?? '')
            send({ type: 'plan-run-visits', runId, visits: projectPath && runId ? planService.runVisits(projectPath, runId) : [] })
            break
          }
          case 'plan-control': {
            const action = String(msg.action ?? '')
            if (!projectPath) { send({ type: 'plan-control-result', action, error: 'No project.' }); break }
            void planService.control(projectPath, action, { planId: typeof msg.planId === 'string' ? msg.planId : undefined, note: typeof msg.note === 'string' ? msg.note : undefined })
              .then((error) => send({ type: 'plan-control-result', action, error }))
            break
          }
          // The current account and limits of every CLI the run's machine uses, as the pipeline tab shows them.
          case 'pipeline-accounts': {
            const snapshot = projectPath ? pipelineView.snapshot(projectPath) : null
            const iso = projectPath ? this.getProjectIsolation(projectPath) : null
            void pipelineAccounts(snapshot ? machineClis(snapshot.machine) : [], iso).then((clis) => send({ type: 'pipeline-accounts', clis }))
            break
          }
          case 'pipeline-control': {
            const action = String(msg.action ?? '')
            if (!projectPath || !RUN_CONTROLS.includes(action)) { send({ type: 'pipeline-control-result', action, error: 'Unknown control.' }); break }
            void pipelineView.control(projectPath, action as RunControl).then((error) => send({ type: 'pipeline-control-result', action, error }))
            break
          }
          case 'pipeline-answer': {
            const escalationId = String(msg.escalationId ?? '')
            const action = String(msg.action ?? '')
            if (!projectPath || !ANSWER_ACTIONS.includes(action)) { send({ type: 'pipeline-answer-result', escalationId, error: 'Unknown answer.' }); break }
            void pipelineView.answer(projectPath, escalationId, action as AnswerAction, String(msg.text ?? ''))
              .then((error) => send({ type: 'pipeline-answer-result', escalationId, error }))
            break
          }
          case 'pipeline-report': {
            const runId = String(msg.runId ?? '')
            send({ type: 'pipeline-report', runId, report: projectPath && runId ? pipelineView.report(projectPath, runId) : null })
            break
          }
          // One step visit opened on the pipeline page: what it recorded so far, then its live transcript entries and check output.
          case 'pipeline-visit': {
            visitCleanup?.()
            visitCleanup = null
            const runId = String(msg.runId ?? '')
            const node = String(msg.node ?? '')
            const visit = Number(msg.visit)
            if (!projectPath || !runId || !node || !Number.isInteger(visit)) break
            // An Orchestrator call of a plan is shown like a step visit: run "plan:<id>", node "orchestrator", visit = call number.
            if (runId.startsWith('plan:')) {
              const planId = runId.slice('plan:'.length)
              const onEntry = (path: string, plan: string, decision: number, entry: unknown): void => {
                if (path === projectPath && plan === planId && decision === visit) send({ type: 'pipeline-visit-entry', runId, node, visit, entry })
              }
              planService.on('decision-entry', onEntry)
              visitCleanup = () => { planService.off('decision-entry', onEntry) }
              const record = planService.decisionRecord(projectPath, planId, visit)
              send({
                type: 'pipeline-visit', runId, node, visit,
                entries: record.entries.slice(-VISIT_ENTRIES_MAX), skippedEntries: Math.max(0, record.entries.length - VISIT_ENTRIES_MAX),
                log: '', skippedLog: false, output: record.decision
              })
              break
            }
            const same = (r: string, n: string, v: number): boolean => r === runId && n === node && v === visit
            visitCleanup = pipelineView.subscribe(projectPath, {
              onTranscript: (r, n, v, entry) => { if (same(r, n, v)) send({ type: 'pipeline-visit-entry', runId, node, visit, entry }) },
              onCheckOutput: (r, n, v, text) => { if (same(r, n, v)) send({ type: 'pipeline-visit-log', runId, node, visit, text }) }
            })
            const entries = pipelineView.transcript(projectPath, runId, node, visit)
            const log = pipelineView.checkLog(projectPath, runId, node, visit)
            send({
              type: 'pipeline-visit', runId, node, visit,
              entries: entries.slice(-VISIT_ENTRIES_MAX), skippedEntries: Math.max(0, entries.length - VISIT_ENTRIES_MAX),
              log: log.slice(-VISIT_LOG_MAX_CHARS), skippedLog: log.length > VISIT_LOG_MAX_CHARS,
              output: pipelineView.output(projectPath, runId, node, visit)
            })
            break
          }
          case 'pipeline-visit-close':
            visitCleanup?.()
            visitCleanup = null
            break
          case 'pipeline-agent-input': {
            const runId = String(msg.runId ?? '')
            const node = String(msg.node ?? '')
            const visit = Number(msg.visit)
            const records = !projectPath || !runId || !node || !Number.isInteger(visit) ? []
              : runId.startsWith('plan:') ? planService.decisionRecord(projectPath, runId.slice('plan:'.length), visit).inputs
                : pipelineView.agentInputs(projectPath, runId, node, visit)
            send({ type: 'pipeline-agent-input', runId, node, visit, records })
            break
          }
          case 'viewer-subscribe': {
            viewerCleanup?.()
            viewerCleanup = null
            if (!projectPath) break
            const brief = msg.brief === true
            if (brief) {
              send({ type: 'viewer-brief', brief: viewerService.getBrief(projectPath) })
              viewerCleanup = viewerService.subscribe(projectPath, {
                onShow: () => send({ type: 'viewer-brief', brief: viewerService.getBrief(projectPath), fresh: true }),
                onHistory: () => send({ type: 'viewer-brief', brief: viewerService.getBrief(projectPath) })
              })
            } else {
              viewerCleanup = viewerService.subscribe(projectPath, {
                onShow: (payload) => send({ type: 'viewer-show', payload }),
                onLive: (payload) => send({ type: 'viewer-live', payload }),
                onReply: (reply) => send({ type: 'viewer-reply', reply }),
                onPageChanged: (payload) => send({ type: 'viewer-page-changed', payload }),
                onHistory: (history) => send({ type: 'viewer-history', history })
              })
            }
            break
          }
          case 'viewer-unsubscribe':
            viewerCleanup?.()
            viewerCleanup = null
            break
        }
      } catch {}
    })

    ws.on('close', () => {
      this.bridge.releaseAll(ws)
      this.toolbarWatchers.delete(ws)
      this.logWatchers.delete(ws)
      this.fileWatchers.delete(ws)
      historyCleanup?.()
      historyCleanup = null
      pipelineCleanup?.()
      pipelineCleanup = null
      visitCleanup?.()
      visitCleanup = null
      viewerCleanup?.()
      viewerCleanup = null
    })
  }
}

// --- HTML template helpers ---

function parseEscServer(s: string): string {
  return s
    .replace(/\\x([0-9a-fA-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\r/g, '\r')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\\\/g, '\\')
}

function processButtonRows(rows: RemoteButtonRow[]): Array<{ buttons: Array<{ label: string; send: string }> }> {
  return rows.map((row) => ({
    buttons: row.buttons.map((btn) => ({ label: btn.label, send: parseEscServer(btn.send) }))
  }))
}

// --- HTML templates ---

function makeConnectHtml(urls: string[], pin: string, qrDataUrls: string[], remoteHost: string): string {
  const data = JSON.stringify({ urls, pin, qrDataUrls }).replace(/<\/script>/gi, '<\\/script>')
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Remote Connect</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #1e1e1e; color: #d4d4d4;
      display: flex; flex-direction: column; align-items: center;
      padding: 20px 16px; gap: 14px;
    }
    h3 { font-size: 13px; font-weight: 400; color: #858585; }
    #qr-wrap { background: #fff; border-radius: 8px; padding: 10px; line-height: 0; }
    .pin { font-size: 26px; letter-spacing: 8px; color: #4fc3f7; font-weight: 300; }
    .url-item {
      font-family: monospace; font-size: 11px; color: #858585;
      background: #2d2d2d; border: 1px solid #3d3d3d; border-radius: 4px;
      padding: 6px 10px; word-break: break-all; cursor: pointer;
      width: 100%; text-align: left; transition: border-color .15s;
    }
    .url-item.active { border-color: #4fc3f7; color: #ccc; }
    .url-item:hover { border-color: #666; }
    .hint { font-size: 11px; color: #555; }
    .urls { display: flex; flex-direction: column; gap: 6px; width: 100%; }
    .regen-btn {
      font-size: 11px; color: #858585; background: none; border: 1px solid #3d3d3d;
      border-radius: 4px; padding: 5px 12px; cursor: pointer; transition: border-color .15s;
    }
    .regen-btn:hover { border-color: #666; color: #ccc; }
    .regen-btn:disabled { opacity: .4; cursor: default; }
    .no-host { font-size: 11px; color: #4fc3f7; cursor: pointer; text-decoration: underline; text-align: center; }
    .no-host:hover { color: #81d4fa; }
  </style>
</head>
<body>
  <h3>Scan QR to open the project picker:</h3>
  <div id="qr-wrap"><img id="qr-img" alt="QR code" style="display:block;width:220px;height:220px;"></div>
  <div class="pin" id="pin-el"></div>
  <div class="urls" id="url-list"></div>
  <div class="hint">Scan QR &#8594; pick project &#8594; terminal opens in browser</div>
  ${remoteHost ? '' : '<div class="no-host" id="no-host-msg">No external host configured &#8594; local network only.<br>Click to configure in Settings.</div>'}
  <button class="regen-btn" id="regen-btn">New PIN</button>
  <script>
    var d = ${data}
    var noHostEl = document.getElementById('no-host-msg')
    if (noHostEl) {
      noHostEl.addEventListener('click', function() {
        if (window.remoteConnectApi) window.remoteConnectApi.openSettings()
      })
    }
    var activeIdx = 0
    document.getElementById('pin-el').textContent = d.pin
    function renderQr(i) {
      document.getElementById('qr-img').src = d.qrDataUrls[i]
    }
    function renderUrls() {
      document.getElementById('url-list').innerHTML = d.urls.map(function(u, i) {
        return '<button class="url-item' + (i === activeIdx ? ' active' : '') + '" onclick="sel(' + i + ')">' + u + '</button>'
      }).join('')
    }
    function sel(i) {
      activeIdx = i; renderQr(i); renderUrls()
      if (navigator.clipboard) {
        navigator.clipboard.writeText(d.urls[i]).then(function() {
          var btn = document.querySelectorAll('.url-item')[i]
          if (!btn) return
          var prev = btn.textContent
          btn.textContent = '\\u2713 Copied'
          setTimeout(function() { btn.textContent = prev }, 1400)
        }).catch(function() {})
      }
    }
    renderQr(0); renderUrls()
    document.getElementById('regen-btn').addEventListener('click', function() {
      var btn = document.getElementById('regen-btn')
      btn.disabled = true
      btn.textContent = 'Generating...'
      fetch('/api/regenerate-pin', { method: 'POST' })
        .then(function(r) { return r.json() })
        .then(function(newData) {
          d = newData
          activeIdx = 0
          document.getElementById('pin-el').textContent = d.pin
          renderQr(0)
          renderUrls()
          btn.textContent = 'New PIN'
          btn.disabled = false
        })
        .catch(function() {
          btn.textContent = 'New PIN'
          btn.disabled = false
        })
    })
  </script>
</body>
</html>`
}

// JSON.stringify escapes U+0000-U+001F but leaves U+007F (DEL) as a raw byte.
// A raw 0x7F in a JS string literal is a SyntaxError in browsers.
// We use split/join computed at runtime — esbuild would strip a DEL byte from a regex literal.
// Login page served at the aggregator when the client has no valid session.
const LOGIN_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AIDE Remote</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #1e1e1e; color: #d4d4d4;
      display: flex; flex-direction: column; align-items: center;
      justify-content: center; min-height: 100vh; gap: 16px; padding: 24px;
    }
    h2 { font-size: 15px; font-weight: 400; color: #858585; }
    .form { display: flex; flex-direction: column; gap: 10px; width: 100%; max-width: 260px; }
    input {
      padding: 10px 12px; font-size: 20px; letter-spacing: 6px; text-align: center;
      background: #2d2d2d; border: 1px solid #3d3d3d; border-radius: 6px;
      color: #d4d4d4; outline: none; width: 100%;
    }
    input:focus { border-color: #4fc3f7; }
    button {
      padding: 10px; font-size: 14px; background: #4fc3f7; color: #1e1e1e;
      border: none; border-radius: 6px; cursor: pointer; font-weight: 500;
    }
    button:hover { background: #81d4fa; }
    button:disabled { opacity: .5; cursor: default; }
    .err { font-size: 12px; color: #f44747; text-align: center; min-height: 16px; }
  </style>
</head>
<body>
  <h2>AIDE Remote</h2>
  <div class="form">
    <input type="text" id="pin" inputmode="numeric" placeholder="PIN" autocomplete="off" maxlength="6">
    <button id="btn">Connect</button>
    <div class="err" id="err"></div>
  </div>
  <script>
    var pin = document.getElementById('pin')
    var btn = document.getElementById('btn')
    var err = document.getElementById('err')
    function submit() {
      var val = pin.value.trim()
      if (!val) return
      btn.disabled = true
      err.textContent = ''
      fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: val })
      }).then(function(r) { return r.json() }).then(function(d) {
        if (d.ok) { window.location.replace('/') }
        else { err.textContent = 'Wrong PIN'; btn.disabled = false; pin.select() }
      }).catch(function() {
        err.textContent = 'Connection error'
        btn.disabled = false
      })
    }
    btn.addEventListener('click', submit)
    pin.addEventListener('keydown', function(e) { if (e.key === 'Enter') submit() })
    pin.focus()
  </script>
</body>
</html>`

// Project picker served at port 3847 after authentication.
// PIN is never sent to the client — Open links route through the aggregator.
const PICKER_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AIDE Remote</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #1e1e1e; color: #d4d4d4;
      padding: 28px 20px;
    }
    h2 { font-size: 15px; font-weight: 400; color: #858585; margin-bottom: 18px; }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .item {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      background: #2d2d2d; border: 1px solid #3d3d3d; border-radius: 6px;
      padding: 14px 16px;
    }
    .name { font-size: 14px; color: #d4d4d4; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .open {
      padding: 7px 18px; font-size: 13px; color: #1e1e1e; background: #4fc3f7;
      border: none; border-radius: 4px; cursor: pointer; white-space: nowrap; flex-shrink: 0;
      text-decoration: none; display: inline-block;
    }
    .open:hover { background: #81d4fa; }
    .empty { color: #555; font-size: 14px; }
    .footer { color: #444; font-size: 11px; margin-top: 20px; }
  </style>
</head>
<body>
  <h2>AIDE Remote &mdash; choose a project:</h2>
  <div class="list" id="list"><div class="empty">Loading…</div></div>
  <div class="footer" id="footer"></div>
  <script>
    function load() {
      fetch('/api/projects')
        .then(function(r) {
          if (r.status === 401) { window.location.replace('/'); return null }
          return r.json()
        })
        .then(function(projects) {
          if (!projects) return
          var list = document.getElementById('list')
          if (!projects.length) {
            list.innerHTML = '<div class="empty">No projects available.</div>'
          } else {
            list.innerHTML = projects.map(function(p) {
              var url = '/tabs?port=' + p.port + '&project=' + encodeURIComponent(p.projectId)
              return '<div class="item">' +
                '<span class="name">' + p.projectName.replace(/&/g,'&amp;').replace(/</g,'&lt;') + '</span>' +
                '<a class="open" href="' + url + '">Open</a>' +
              '</div>'
            }).join('')
          }
          document.getElementById('footer').textContent = 'Updated ' + new Date().toLocaleTimeString()
        })
        .catch(function() {
          document.getElementById('footer').textContent = 'Failed to load — retrying…'
        })
    }
    load()
    setInterval(load, 10000)
  </script>
</body>
</html>`

function makeTabPickerHtml(port: number, projectId: string, projectName: string): string {
  const projectIdJson = safeJsJson(projectId)
  const projectNameJson = safeJsJson(projectName)
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AIDE Remote Tabs</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #1e1e1e; color: #d4d4d4;
      padding: 24px 20px;
    }
    .top { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
    .back { color: #858585; text-decoration: none; font-size: 13px; }
    .pipeline-link { flex-shrink: 0; padding: 5px 10px; color: #4ec9b0; border: 1px solid #4ec9b0; border-radius: 4px; text-decoration: none; font-size: 13px; }
    .title { flex: 1; min-width: 0; }
    h2 { font-size: 15px; font-weight: 400; color: #858585; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .new-row { display: flex; gap: 8px; margin-bottom: 14px; }
    .tool-select {
      min-width: 0; flex: 1; padding: 7px 8px; color: #d4d4d4; background: #252526;
      border: 1px solid #3d3d3d; border-radius: 4px;
    }
    .filter-input {
      width: 100%; padding: 9px 10px; color: #d4d4d4; background: #252526;
      border: 1px solid #3d3d3d; border-radius: 5px; outline: none;
      font-size: 14px; margin-bottom: 2px;
    }
    .filter-input:focus { border-color: #4fc3f7; }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .section-title { margin: 18px 0 8px; font-size: 12px; color: #858585; text-transform: uppercase; letter-spacing: 0.04em; }
    .item {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      background: #2d2d2d; border: 1px solid #3d3d3d; border-radius: 6px;
      padding: 13px 14px;
    }
    .meta { min-width: 0; flex: 1; }
    .name { font-size: 14px; color: #d4d4d4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sub { margin-top: 3px; font-size: 11px; color: #777; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tool-line { margin-top: 3px; font-size: 10px; color: #555; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .open, .new-btn {
      padding: 7px 14px; font-size: 13px; color: #1e1e1e; background: #4fc3f7;
      border: none; border-radius: 4px; cursor: pointer; white-space: nowrap; flex-shrink: 0;
      text-decoration: none; display: inline-block;
    }
    .open:hover, .new-btn:hover { background: #81d4fa; }
    .open.disabled, .new-btn:disabled { color: #777; background: #3c3c3c; cursor: default; pointer-events: none; }
    .empty { color: #555; font-size: 14px; padding: 8px 0; }
    .load-more { margin-top: 10px; width: 100%; color: #ccc; background: #2d2d2d; border: 1px solid #3d3d3d; border-radius: 4px; padding: 8px; }
    .footer { color: #444; font-size: 11px; margin-top: 18px; }
  </style>
</head>
<body>
  <div class="top">
    <a class="back" href="/">&larr; Projects</a>
    <div class="title"><h2 id="heading"></h2></div>
    <a class="pipeline-link" id="viewer-link" style="color:#4fc3f7;border-color:#4fc3f7">Viewer</a>
    <a class="pipeline-link" id="pipeline-link">Pipeline</a>
  </div>
  <div class="new-row">
    <select class="tool-select" id="tool-select" style="display:none"></select>
    <button class="new-btn" id="new-btn">New session</button>
  </div>
  <input class="filter-input" id="filter-input" type="search" placeholder="Filter tabs and sessions..." autocomplete="off">
  <div class="section-title">Active tabs</div>
  <div class="list" id="tab-list"><div class="empty">Loading...</div></div>
  <div class="section-title">Previous sessions</div>
  <div class="list" id="session-list"><div class="empty">Loading...</div></div>
  <button class="load-more" id="more-btn" style="display:none">Load more</button>
  <div class="footer" id="footer"></div>
  <script>
    var port = ${port}
    var projectId = ${projectIdJson}
    var projectName = ${projectNameJson}
    document.getElementById('viewer-link').href = '/viewer?port=' + port + '&project=' + encodeURIComponent(projectId)
    document.getElementById('pipeline-link').href = '/pipeline?port=' + port + '&project=' + encodeURIComponent(projectId)
    var tools = []
    var defaultToolId = null
    var activeTabs = []
    var sessionEntries = []
    var filterText = ''
    var sessionOffset = 0
    var sessionTotal = 0
    var pageSize = 30
    var busy = false
    document.getElementById('heading').textContent = 'AIDE Remote — choose a tab: ' + projectName

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    }

    function terminalUrl(tabId) {
      return '/terminal?port=' + port + '&project=' + encodeURIComponent(projectId) + '&tab=' + encodeURIComponent(tabId)
    }

    function formatRelativeTime(mtime) {
      var diff = Date.now() - mtime
      var min = Math.floor(diff / 60000)
      var hour = Math.floor(diff / 3600000)
      var day = Math.floor(diff / 86400000)
      if (min < 1) return 'Just now'
      if (min < 60) return min + 'm ago'
      if (hour < 24) {
        var d = new Date(mtime)
        return 'Today ' + d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0')
      }
      if (day === 1) return 'Yesterday'
      if (day < 7) return day + ' days ago'
      return new Date(mtime).toLocaleDateString()
    }

    function toolNameFor(toolId) {
      for (var i = 0; i < tools.length; i++) {
        if (tools[i].id === toolId) return tools[i].name
      }
      return toolId
    }

    function openTabForSession(sessionId) {
      if (!sessionId) return null
      for (var i = 0; i < activeTabs.length; i++) {
        if (activeTabs[i].sessionId === sessionId) return activeTabs[i]
      }
      return null
    }

    function matchesFilter(parts) {
      if (!filterText) return true
      return parts.join(' ').toLowerCase().indexOf(filterText) >= 0
    }

    function renderTabs(tabs) {
      var list = document.getElementById('tab-list')
      var visible = tabs.filter(function(t) {
        return matchesFilter([t.title, t.toolName, t.toolId, t.tabId, t.sessionId])
      })
      if (!visible.length) {
        list.innerHTML = '<div class="empty">' + (filterText ? 'No matching active tabs.' : 'No tabs yet. Start a new session.') + '</div>'
        return
      }
      list.innerHTML = visible.map(function(t) {
        // The tab's terminal title, as on the desktop tab; the CLI name until the CLI sets one.
        var tool = t.toolName || t.toolId || t.tabId
        var title = t.title || tool
        var sub = (t.title ? tool + ' · ' : '') + (t.sessionId ? ('Session: ' + t.sessionId) : 'No session ID yet')
        var action = t.locked
          ? '<span class="open disabled">In use</span>'
          : '<a class="open" href="' + terminalUrl(t.tabId) + '">Open</a>'
        return '<div class="item">' +
          '<div class="meta">' +
            '<div class="name">' + esc(title) + '</div>' +
            '<div class="sub">' + esc(sub) + '</div>' +
          '</div>' +
          action +
        '</div>'
      }).join('')
    }

    function renderSessions(sessions, append) {
      sessionEntries = append ? sessionEntries.concat(sessions) : sessions
      var list = document.getElementById('session-list')
      var visible = sessionEntries.filter(function(s) {
        return matchesFilter([s.firstMessage, s.title, s.summary, s.sessionId, s.toolId, toolNameFor(s.toolId)])
      })
      if (!visible.length) {
        list.innerHTML = '<div class="empty">' + (filterText ? 'No matching previous sessions.' : 'No previous sessions found.') + '</div>'
      } else {
        var html = visible.map(function(s) {
          var openTab = openTabForSession(s.sessionId)
          var first = s.firstMessage || s.summary || s.title || s.sessionId
          var last = s.title && s.title !== s.firstMessage ? s.title : ''
          var toolLine = toolNameFor(s.toolId) + ' · ' + formatRelativeTime(s.mtime)
          var action = openTab
            ? (openTab.locked ? '<span class="open disabled">In use</span>' : '<a class="open" href="' + terminalUrl(openTab.tabId) + '">Open</a>')
            : '<button class="open" data-session="' + esc(s.sessionId) + '" data-tool="' + esc(s.toolId) + '">Resume</button>'
          return '<div class="item">' +
            '<div class="meta">' +
              '<div class="name">' + esc(first) + '</div>' +
              (last ? '<div class="sub">' + esc(last) + '</div>' : '') +
              '<div class="tool-line">' + esc(toolLine) + '</div>' +
            '</div>' +
            action +
          '</div>'
        }).join('')
        list.innerHTML = html
      }
      var buttons = list.querySelectorAll('button[data-session]')
      for (var i = 0; i < buttons.length; i++) {
        buttons[i].addEventListener('click', function(e) {
          resumeSession(e.currentTarget.getAttribute('data-session'), e.currentTarget.getAttribute('data-tool'))
        })
      }
      var more = document.getElementById('more-btn')
      more.style.display = sessionOffset < sessionTotal ? '' : 'none'
    }

    function loadTabs() {
      fetch('/api/tabs?port=' + port + '&project=' + encodeURIComponent(projectId))
        .then(function(r) { return r.json() })
        .then(function(d) {
          activeTabs = d.tabs || []
          renderTabs(activeTabs)
          if (sessionOffset > 0) renderSessions(sessionEntries, false)
          document.getElementById('footer').textContent = 'Updated ' + new Date().toLocaleTimeString()
        })
        .catch(function() {
          document.getElementById('footer').textContent = 'Failed to load tabs — retrying...'
        })
    }

    function loadSessions(append) {
      fetch('/api/sessions?port=' + port + '&project=' + encodeURIComponent(projectId) + '&offset=' + sessionOffset + '&limit=' + pageSize)
        .then(function(r) { return r.json() })
        .then(function(d) {
          sessionTotal = d.total || 0
          var sessions = d.sessions || []
          sessionOffset += sessions.length
          renderSessions(sessions, append)
        })
        .catch(function() {
          document.getElementById('session-list').innerHTML = '<div class="empty">Failed to load previous sessions.</div>'
        })
    }

    function renderTools() {
      var select = document.getElementById('tool-select')
      if (tools.length <= 1) {
        select.style.display = 'none'
        return
      }
      select.innerHTML = tools.map(function(t) {
        return '<option value="' + esc(t.id) + '">' + esc(t.name) + '</option>'
      }).join('')
      if (defaultToolId) select.value = defaultToolId
      select.style.display = ''
    }

    function loadTools() {
      fetch('/api/tools?port=' + port + '&project=' + encodeURIComponent(projectId))
        .then(function(r) { return r.json() })
        .then(function(d) {
          tools = d.tools || []
          defaultToolId = d.defaultToolId || (tools[0] && tools[0].id) || null
          renderTools()
        })
        .catch(function() {})
    }

    function createTab() {
      if (busy) return
      busy = true
      var btn = document.getElementById('new-btn')
      var select = document.getElementById('tool-select')
      var toolId = select.style.display === 'none' ? defaultToolId : select.value
      btn.disabled = true
      btn.textContent = 'Starting...'
      fetch('/api/tabs/new?port=' + port + '&project=' + encodeURIComponent(projectId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolId: toolId || undefined })
      })
        .then(function(r) { return r.json() })
        .then(function(d) {
          if (d.tab && d.tab.tabId) {
            window.location.href = terminalUrl(d.tab.tabId)
            return
          }
          throw new Error('No tab returned')
        })
        .catch(function() {
          busy = false
          btn.disabled = false
          btn.textContent = 'New session'
          document.getElementById('footer').textContent = 'Failed to start a new session.'
        })
    }

    function resumeSession(sessionId, toolId) {
      if (busy) return
      busy = true
      document.getElementById('footer').textContent = 'Resuming session...'
      fetch('/api/sessions/resume?port=' + port + '&project=' + encodeURIComponent(projectId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionId, toolId: toolId })
      })
        .then(function(r) { return r.json() })
        .then(function(d) {
          if (d.tab && d.tab.tabId) {
            window.location.href = terminalUrl(d.tab.tabId)
            return
          }
          throw new Error('No tab returned')
        })
        .catch(function() {
          busy = false
          document.getElementById('footer').textContent = 'Failed to resume session.'
        })
    }

    document.getElementById('filter-input').addEventListener('input', function(e) {
      filterText = e.target.value.trim().toLowerCase()
      renderTabs(activeTabs)
      renderSessions(sessionEntries, false)
    })

    document.getElementById('new-btn').addEventListener('click', createTab)
    document.getElementById('more-btn').addEventListener('click', function() { loadSessions(true) })
    loadTools()
    loadTabs()
    loadSessions(false)
    setInterval(loadTabs, 5000)
  </script>
</body>
</html>`
}

// Terminal page served by the aggregator. All traffic goes through port 3847 —
// the client never needs direct access to the instance's random port.
function makeAggTerminalHtml(port: number, projectId: string, projectName: string): string {
  const remote = getAppConfig().remote
  const btnConfigJson = safeJsJson({
    size: remote.buttonSize ?? 'medium',
    rows: processButtonRows(remote.buttonRows ?? [])
  })
  const projectIdJson = safeJsJson(projectId)
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <title>${escapeHtml(projectName)}</title>
  <link rel="stylesheet" href="/static/xterm.css">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; height: 100%; background: #1e1e1e; overflow: hidden; }
    body { display: flex; flex-direction: column; }
    #app-shell { flex: 1; min-height: 0; display: flex; position: relative; overflow: hidden; }
    #terminal-pane { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
    #status { flex-shrink: 0; padding: 5px 12px; font: 11px/1.4 monospace; color: #858585; background: #2d2d2d; border-bottom: 1px solid #3d3d3d; display: flex; align-items: center; gap: 8px; overflow: hidden; }
    #status-main { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #status-usage { flex-shrink: 0; white-space: nowrap; }
    #terminal { flex: 1; overflow: hidden; min-height: 0; }
    .xterm { height: 100%; }
    .xterm-viewport { overflow-y: auto !important; }
    #ctrl-bar { flex-shrink: 0; display: flex; align-items: center; gap: 4px; padding: 5px 8px; background: #252526; border-top: 1px solid #3d3d3d; overflow-x: auto; overflow-y: hidden; }
    #ctrl-bar::-webkit-scrollbar { display: none; }
    .cbtn { padding: 5px 10px; font: 12px/1 monospace; color: #ccc; background: #3c3c3c; border: 1px solid #555; border-radius: 4px; cursor: pointer; white-space: nowrap; flex-shrink: 0; touch-action: manipulation; -webkit-user-select: none; user-select: none; }
    .cbtn:active { background: #505050; }
    .kb-btn { color: #4fc3f7; border-color: #4fc3f7; margin-left: auto; }
    #tinput { flex: 1; min-width: 0; padding: 5px 8px; font: 13px/1.4 monospace; color: #d4d4d4; background: #1e1e1e; border: 1px solid #555; border-radius: 4px; outline: none; resize: none; overflow-y: auto; }
    #tinput:focus { border-color: #4fc3f7; }
    #toolbar-shutter { flex-shrink: 0; height: 0; overflow: hidden; background: #1e1e1e; display: flex; flex-direction: column; border-top: 2px solid #007acc; transition: height 0.2s ease; }
    #toolbar-shutter.open { height: 45vh; }
    #tb-head { display: flex; align-items: center; gap: 4px; padding: 5px 8px; background: #252526; border-bottom: 1px solid #3d3d3d; flex-shrink: 0; overflow-x: auto; }
    #tb-head::-webkit-scrollbar { display: none; }
    .tb-btn { padding: 5px 10px; font-size: 15px; line-height: 1; background: #3c3c3c; border: 1px solid #555; border-radius: 4px; cursor: pointer; color: #ccc; white-space: nowrap; flex-shrink: 0; touch-action: manipulation; -webkit-user-select: none; user-select: none; }
    .tb-btn.tb-running { border-color: #4fc3f7; color: #4fc3f7; }
    .tb-btn:active { background: #505050; }
    #tb-close-btn { flex-shrink: 0; background: none; border: none; color: #666; cursor: pointer; font-size: 16px; padding: 4px 8px; touch-action: manipulation; margin-left: auto; }
    #tb-tabs { flex-shrink: 0; display: flex; background: #252526; border-bottom: 1px solid #3d3d3d; overflow-x: auto; }
    #tb-tabs::-webkit-scrollbar { display: none; }
    .tb-tab { padding: 2px 12px; font: 11px/24px monospace; color: #666; background: none; border: none; border-bottom: 2px solid transparent; cursor: pointer; white-space: nowrap; flex-shrink: 0; }
    .tb-tab.tb-tab-active { color: #ccc; border-bottom-color: #007acc; }
    .tb-tab:hover:not(.tb-tab-active) { color: #aaa; }
    #tb-log { flex: 1; min-height: 0; overflow-y: auto; font: 11px/1.5 monospace; padding: 4px 8px; }
    #tb-log p { margin: 0; white-space: pre-wrap; word-break: break-all; color: #ccc; }
    #tb-log .tb-sep { color: #888; }
    #history-panel { display: none; position: absolute; inset: 0; z-index: 5; min-height: 0; flex-direction: column; background: #1e1e1e; }
    body.history-open #history-panel { display: flex; }
    #history-head { flex-shrink: 0; display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #252526; border-bottom: 1px solid #3d3d3d; }
    #history-title { flex: 1; min-width: 0; color: #d4d4d4; font: 13px/1.3 monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #history-new { display: none; flex-shrink: 0; padding: 4px 8px; color: #fff; background: #0e639c; border: 0; border-radius: 10px; font: 11px/1 monospace; cursor: pointer; }
    #history-close { background: none; border: 0; color: #999; font: 18px/1 monospace; cursor: pointer; padding: 2px 6px; }
    #history-view { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; color: #d4d4d4; font: 13px/1.5 system-ui, sans-serif; }
    .history-state { padding: 16px; color: #858585; font: 12px/1.5 monospace; text-align: center; }
${HISTORY_STYLE}
    body.size-small .cbtn, body.size-small .tb-btn { padding: 3px 7px; font-size: 11px; }
    .cbtn.pipeline-attention { color: #f0a500 !important; border-color: #f0a500 !important; animation: pipeline-blink 1s steps(2) infinite; }
    @keyframes pipeline-blink { 50% { opacity: 0.4; } }
    body.size-large .cbtn, body.size-large .tb-btn { padding: 7px 14px; font-size: 14px; }
    .tb-extra-row { flex-shrink: 0; display: flex; align-items: center; gap: 4px; padding: 4px 8px; background: #252526; border-bottom: 1px solid #3d3d3d; overflow-x: auto; }
    .tb-extra-row::-webkit-scrollbar { display: none; }
    #files-drawer { position: fixed; inset: 0 auto 0 0; z-index: 30; width: min(88vw, 520px); background: #1e1e1e; border-right: 1px solid #3d3d3d; transform: translateX(-100%); transition: transform 0.2s ease; display: flex; flex-direction: column; box-shadow: 2px 0 18px rgba(0,0,0,0.45); }
    body.files-open #files-drawer { transform: translateX(0); }
    #files-backdrop { display: none; position: fixed; inset: 0; z-index: 20; background: rgba(0,0,0,0.42); }
    body.files-open #files-backdrop { display: block; }
    #files-fab { position: fixed; left: 0; top: 50%; z-index: 25; transform: translateY(-50%); padding: 10px 7px; color: #ffffff; background: rgba(80, 80, 80, 0.55); border: 1px solid rgba(255,255,255,0.18); border-left: 0; border-radius: 0 8px 8px 0; font: 12px/1 monospace; writing-mode: vertical-rl; text-orientation: mixed; cursor: pointer; touch-action: manipulation; -webkit-user-select: none; user-select: none; backdrop-filter: blur(4px); }
    #files-fab:active { background: rgba(110, 110, 110, 0.75); }
    body.files-open #files-fab { opacity: 0; pointer-events: none; }
    #files-head { flex-shrink: 0; display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #252526; border-bottom: 1px solid #3d3d3d; }
    #files-title { flex: 1; min-width: 0; color: #d4d4d4; font: 13px/1.3 monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #files-close { background: none; border: 0; color: #999; font: 18px/1 monospace; cursor: pointer; padding: 2px 6px; }
    #files-tree { flex-shrink: 0; max-height: 34%; min-height: 120px; overflow: auto; padding: 6px 0; border-bottom: 1px solid #3d3d3d; font: 12px/1.35 monospace; }
    body.file-preview #files-tree { display: none; }
    .file-row { display: flex; gap: 5px; align-items: center; min-height: 24px; padding: 3px 10px; color: #cccccc; cursor: pointer; white-space: nowrap; overflow: hidden; touch-action: manipulation; }
    .file-row:hover, .file-row.selected { background: #2a2d2e; }
    .file-row.selected { color: #ffffff; }
    .file-indent { flex-shrink: 0; width: 0; }
    .file-icon { flex-shrink: 0; color: #858585; }
    .file-icon.changed { color: #73c991; }
    .file-name { overflow: hidden; text-overflow: ellipsis; }
    .file-empty, .file-error { color: #858585; padding: 10px; font: 12px/1.4 monospace; }
    .file-error { color: #f48771; }
    #file-context-menu { display: none; position: fixed; z-index: 60; min-width: 180px; padding: 4px 0; background: #252526; border: 1px solid #454545; border-radius: 4px; box-shadow: 0 2px 10px rgba(0,0,0,0.45); }
    #file-context-menu.open { display: block; }
    .ctx-item { display: block; width: 100%; padding: 7px 14px; color: #cccccc; background: transparent; border: 0; text-align: left; font: 12px/1.2 monospace; cursor: pointer; }
    .ctx-item:hover { background: #094771; color: #ffffff; }
    .ctx-sep { height: 1px; margin: 4px 0; background: #3d3d3d; }
    #file-viewer { flex: 1; min-height: 0; display: flex; flex-direction: column; }
    #viewer-head { flex-shrink: 0; display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: #252526; border-bottom: 1px solid #3d3d3d; }
    #files-back { display: none; padding: 4px 8px; color: #cccccc; background: #333; border: 1px solid #555; border-radius: 4px; font: 11px/1 monospace; cursor: pointer; }
    body.file-preview #files-back { display: block; }
    #viewer-path { flex: 1; min-width: 0; color: #cccccc; font: 12px/1.3 monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mode-btn { padding: 4px 8px; color: #cccccc; background: #333; border: 1px solid #555; border-radius: 4px; font: 11px/1 monospace; cursor: pointer; }
    .mode-btn.active { color: #ffffff; border-color: #007acc; background: #094771; }
    #viewer-body { flex: 1; min-height: 0; overflow: auto; color: #d4d4d4; background: #1e1e1e; }
    #viewer-body pre { margin: 0; padding: 10px; font: 12px/1.45 Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
    .viewer-placeholder { color: #858585; padding: 14px; font: 12px/1.5 monospace; }
    #file-toast { position: absolute; left: 12px; right: 12px; bottom: 12px; z-index: 3; padding: 8px 10px; color: #d4d4d4; background: rgba(45,45,45,0.96); border: 1px solid #555; border-radius: 6px; font: 12px/1.35 monospace; opacity: 0; transform: translateY(8px); pointer-events: none; transition: opacity 0.18s ease, transform 0.18s ease; box-shadow: 0 2px 10px rgba(0,0,0,0.35); }
    #file-toast.show { opacity: 1; transform: translateY(0); }
    #viewer-toast { position: fixed; left: 12px; right: 12px; bottom: 54px; z-index: 40; max-width: 440px; margin: 0 auto; padding: 8px 10px; color: #e0e0e0; background: rgba(37,37,38,0.97); border: 1px solid #4fc3f7; border-radius: 6px; font: 12px/1.35 system-ui, sans-serif; display: flex; align-items: center; gap: 8px; opacity: 0; transform: translateY(10px); pointer-events: none; transition: opacity 0.18s ease, transform 0.18s ease; box-shadow: 0 4px 16px rgba(0,0,0,0.5); }
    #viewer-toast.show { opacity: 1; transform: translateY(0); pointer-events: auto; }
    #viewer-toast-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #viewer-toast-open { flex-shrink: 0; padding: 4px 10px; color: #1e1e1e; background: #4fc3f7; border: 0; border-radius: 4px; font: 12px/1 system-ui, sans-serif; font-weight: 600; cursor: pointer; }
    .diff-row { display: flex; gap: 8px; padding: 0 10px; font: 12px/1.45 Consolas, monospace; white-space: pre-wrap; word-break: break-word; border-left: 3px solid transparent; }
    .diff-row.add { background: rgba(35, 134, 54, 0.18); border-left-color: #238636; }
    .diff-row.del { background: rgba(248, 81, 73, 0.18); border-left-color: #f85149; }
    .diff-mark { width: 14px; flex-shrink: 0; color: #858585; }
    .diff-text { flex: 1; min-width: 0; }
    @media (min-width: 900px) {
      #files-drawer { position: relative; z-index: 1; width: min(42vw, 560px); max-width: 560px; transform: none; box-shadow: none; flex-shrink: 0; }
      body:not(.files-open) #files-drawer { display: none; }
      body.files-open #files-backdrop { display: none; }
      body.files-open #files-fab { opacity: 0.35; pointer-events: auto; }
      #files-tree { max-height: 40%; }
    }
  </style>
</head>
<body>
  <div id="app-shell">
    <aside id="files-drawer">
      <div id="files-head">
        <div id="files-title">Files</div>
        <button id="files-close" title="Close">×</button>
      </div>
      <div id="files-tree"><div class="file-empty">Loading files...</div></div>
      <section id="file-viewer">
        <div id="viewer-head">
          <button id="files-back">Files</button>
          <div id="viewer-path">No file selected</div>
          <button id="mode-raw" class="mode-btn">Raw</button>
          <button id="mode-diff" class="mode-btn">Diff</button>
        </div>
        <div id="viewer-body"><div class="viewer-placeholder">Select a file to preview it.</div></div>
        <div id="file-toast"></div>
      </section>
      <section id="history-panel">
        <div id="history-head">
          <div id="history-title">History</div>
          <button id="history-new"></button>
          <button id="history-close" title="Close">×</button>
        </div>
        <div id="history-view"><div class="history-state">Open History to load messages.</div></div>
      </section>
    </aside>
    <div id="files-backdrop"></div>
    <div id="file-context-menu"></div>
    <button id="files-fab" title="Files">Files</button>
    <div id="viewer-toast"><span id="viewer-toast-text"></span><button id="viewer-toast-open">Open</button></div>
    <main id="terminal-pane">
      <div id="status"><span id="status-main">Connecting...</span><span id="status-usage"></span></div>
      <div id="terminal"></div>
      <div id="toolbar-shutter">
        <div id="tb-head">
          <div id="tb-btn-list" style="display:flex;gap:4px;flex:1;overflow-x:auto;min-width:0;"></div>
          <button id="tb-close-btn">&#x25BC;</button>
        </div>
        <div id="tb-extra-rows"></div>
        <div id="tb-tabs"></div>
        <div id="tb-log"></div>
      </div>
      <div id="ctrl-bar"></div>
    </main>
  </div>
  <script src="/static/xterm.js"></script>
  <script src="/static/addon-fit.js"></script>
  <script src="/static/marked.js"></script>
  <script src="/static/purify.js"></script>
  <script>
    var port = ${port}
    var projectId = ${projectIdJson}
    var params = new URLSearchParams(location.search)
    var activeTabId = params.get('tab') || null
    var wsReady = false
    var inputMode = false
    var btnConfig = ${btnConfigJson}

    var tbOpen = false
    var tbButtons = []
    var tbRunning = new Set()
    var logChannels = []
    var logBuf = {}
    var logActiveChannel = null
    var filesOpen = window.matchMedia && window.matchMedia('(min-width: 900px)').matches
    var historyOpen = false
    var historyRestoreFilesOpen = filesOpen
    var historyLoading = false
    var historyLoaded = false
    var historyBefore = null
    var historyHasMore = false
    var historyTotal = 0
    var historyToolName = ''
    var historyPending = []
    var historyNewCount = 0
    var historyRequest = 0
    var pipelineBrief = null
    var planBrief = null
    var viewerBrief = null
    var viewerUnread = false
    var viewerSeenKey = 'aide.remote.viewerSeen.' + projectId
    var viewerToastTimer = null
    // Status line once the tab is taken: its CLI and its title (the terminal title the CLI sets).
    var tabToolName = ''
    var tabTitle = ''
    var tabTaken = false
    var treeCache = {}
    var expandedDirs = new Set([''])
    var selectedFile = null
    var filePreviewOpen = false
    var gitStatus = null
    var viewerMode = localStorage.getItem('aide.remote.fileViewMode') || 'raw'
    var toastTimer = null
    var contextEntry = null
    var longPressTimer = null

    var statusMainEl = document.getElementById('status-main')
    var statusUsageEl = document.getElementById('status-usage')
    var ctrlBar = document.getElementById('ctrl-bar')
    var usagePollTimer = null
    var ws = null
    var reconnectTimer = null
    var reconnectDelay = 1000
    var shouldReconnect = true
    function setStatus(t) { statusMainEl.textContent = t }
    function isConnected() { return wsReady && ws && ws.readyState === WebSocket.OPEN }
    function updateInputState() {
      var inp = document.getElementById('tinput')
      if (inp) inp.disabled = !isConnected()
    }
    function sendWs(data) {
      if (!isConnected()) return false
      ws.send(JSON.stringify(data))
      return true
    }
    function fetchUsage() {
      if (!activeTabId) return
      fetch('/api/usage?port=' + port + '&tab=' + encodeURIComponent(activeTabId))
        .then(function(r) { return r.json() })
        .then(function(d) {
          if (!d.summary) { statusUsageEl.textContent = ''; return }
          var color = d.level === 'critical' ? '#f44747' : d.level === 'warn' ? '#cca700' : '#858585'
          statusUsageEl.textContent = d.summary
          statusUsageEl.style.color = color
          statusUsageEl.title = d.tooltip || ''
        })
        .catch(function() {})
    }
    function startUsagePoll() {
      fetchUsage()
      if (usagePollTimer) clearInterval(usagePollTimer)
      usagePollTimer = setInterval(fetchUsage, 10000)
    }
    function stopUsagePoll() {
      if (usagePollTimer) { clearInterval(usagePollTimer); usagePollTimer = null }
      statusUsageEl.textContent = ''
    }

    // --- Files drawer ---
    function esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      })
    }
    function fileApi(kind, path) {
      return '/api/files/' + kind + '?port=' + port + '&project=' + encodeURIComponent(projectId) + '&path=' + encodeURIComponent(path || '')
    }
    function gitStatusApi() {
      return '/api/git-status?port=' + port + '&project=' + encodeURIComponent(projectId)
    }
    function fileActionApi() {
      return '/api/files/action?port=' + port + '&project=' + encodeURIComponent(projectId)
    }
    function isWideLayout() {
      return window.matchMedia && window.matchMedia('(min-width: 900px)').matches
    }
    function applyFilesOpen() {
      document.body.classList.toggle('files-open', filesOpen)
      document.body.classList.toggle('file-preview', filePreviewOpen)
      document.body.classList.toggle('history-open', historyOpen)
      requestAnimationFrame(doResize)  // after the class change has been laid out
    }
    function showFileTree() {
      filePreviewOpen = false
      applyFilesOpen()
    }
    function loadGitStatus() {
      fetch(gitStatusApi())
        .then(function(r) { return r.json() })
        .then(function(status) {
          gitStatus = status
          renderTree()
        })
        .catch(function() {})
    }
    function isEntryChanged(entry) {
      if (!gitStatus || !gitStatus.available) return false
      var allChanged = (gitStatus.changed || []).concat(gitStatus.untracked || [])
      if (entry.type === 'directory') {
        return allChanged.some(function(p) { return p.indexOf(entry.relativePath + '/') === 0 })
      }
      return allChanged.indexOf(entry.relativePath) >= 0 ||
        (gitStatus.untracked || []).some(function(p) { return p.slice(-1) === '/' && entry.relativePath.indexOf(p) === 0 })
    }
    function closeFileContextMenu() {
      contextEntry = null
      document.getElementById('file-context-menu').classList.remove('open')
    }
    function copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function() {
          showFileToast('Path copied.')
        }).catch(function() {
          fallbackCopyText(text)
        })
      } else {
        fallbackCopyText(text)
      }
    }
    function fallbackCopyText(text) {
      var ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.left = '-9999px'
      document.body.appendChild(ta)
      ta.focus()
      ta.select()
      try {
        document.execCommand('copy')
        showFileToast('Path copied.')
      } catch (err) {
        showFileToast('Could not copy path.')
      }
      document.body.removeChild(ta)
    }
    function addSelectedFileToContext(path) {
      if (!activeTabId) {
        showFileToast('No terminal tab selected.')
        return
      }
      if (!sendWs({ type: 'file-context-insert', tabId: activeTabId, path: path })) {
        showFileToast('Terminal is not connected.')
      }
    }
    function defaultCopyName(filename) {
      var idx = filename.lastIndexOf('.')
      if (idx > 0) return filename.slice(0, idx) + '_Copy' + filename.slice(idx)
      return filename + '_Copy'
    }
    function runFileAction(action, path, name) {
      return fetch(fileActionApi(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: action, path: path, name: name })
      })
        .then(function(r) { return r.json().then(function(d) { d.ok = r.ok; return d }) })
        .then(function(data) {
          if (!data.ok || data.error) throw new Error(data.error || 'fs_error')
          return data
        })
    }
    function refreshAfterFileAction(path, newPath) {
      var oldParent = parentDir(path)
      var newParent = parentDir(newPath || path)
      delete treeCache[oldParent]
      delete treeCache[newParent]
      if (expandedDirs.has(oldParent) || oldParent === '') loadTree(oldParent)
      if (newParent !== oldParent && (expandedDirs.has(newParent) || newParent === '')) loadTree(newParent)
      loadGitStatus()
    }
    function formatFileActionError(err) {
      var message = err && err.message ? err.message : 'fs_error'
      if (message === 'already_exists') return 'A file with this name already exists.'
      if (message === 'invalid_name') return 'Invalid name.'
      if (message === 'invalid_path') return 'This path cannot be changed remotely.'
      return 'File operation failed.'
    }
    function createRemoteFile(parentPath) {
      var name = window.prompt('New file name')
      if (!name) return
      runFileAction('new', parentPath, name)
        .then(function(data) {
          showFileToast('File created.')
          refreshAfterFileAction(parentPath, data.path)
          if (data.path) selectFile(data.path)
        })
        .catch(function(err) { showFileToast(formatFileActionError(err)) })
    }
    function renameRemoteEntry(entry) {
      var name = window.prompt('Rename', entry.name)
      if (!name || name === entry.name) return
      runFileAction('rename', entry.relativePath, name)
        .then(function(data) {
          showFileToast('Renamed.')
          if (selectedFile === entry.relativePath) {
            selectedFile = data.path || null
            if (selectedFile) loadSelectedFile()
          }
          refreshAfterFileAction(entry.relativePath, data.path)
        })
        .catch(function(err) { showFileToast(formatFileActionError(err)) })
    }
    function duplicateRemoteFile(entry) {
      var name = window.prompt('Duplicate as', defaultCopyName(entry.name))
      if (!name) return
      runFileAction('duplicate', entry.relativePath, name)
        .then(function(data) {
          showFileToast('Duplicated.')
          refreshAfterFileAction(entry.relativePath, data.path)
        })
        .catch(function(err) { showFileToast(formatFileActionError(err)) })
    }
    function deleteRemoteEntry(entry) {
      if (!window.confirm('Delete ' + entry.relativePath + '?')) return
      runFileAction('delete', entry.relativePath)
        .then(function() {
          showFileToast('Deleted.')
          if (selectedFile === entry.relativePath || (entry.type === 'directory' && selectedFile && selectedFile.indexOf(entry.relativePath + '/') === 0)) {
            selectedFile = null
            filePreviewOpen = false
            document.getElementById('viewer-path').textContent = 'No file selected'
            renderViewerMessage('Select a file to preview it.', false)
          }
          expandedDirs.delete(entry.relativePath)
          refreshAfterFileAction(entry.relativePath)
          applyFilesOpen()
        })
        .catch(function(err) { showFileToast(formatFileActionError(err)) })
    }
    function openFileContextMenu(x, y, entry) {
      contextEntry = entry
      var menu = document.getElementById('file-context-menu')
      var isDir = entry.type === 'directory'
      var isRoot = isDir && entry.relativePath === ''
      // Keep this list in sync when adding file context menu actions: every action
      // needs both a menu item here and handling in runFileContextAction().
      var html = ''
      if (!isRoot) html += '<button class="ctx-item" data-action="open">' + (isDir ? (expandedDirs.has(entry.relativePath) ? 'Collapse' : 'Expand') : 'Open') + '</button>'
      if (!isDir) {
        html += '<button class="ctx-item" data-action="context">Add to context</button>'
        html += '<div class="ctx-sep"></div>'
        html += '<button class="ctx-item" data-action="raw">View Raw</button>'
        html += '<button class="ctx-item" data-action="diff">View Diff</button>'
        html += '<button class="ctx-item" data-action="duplicate">Duplicate</button>'
      }
      if (isDir) html += '<button class="ctx-item" data-action="new">New File</button>'
      if (!isRoot) {
        html += '<button class="ctx-item" data-action="rename">Rename</button>'
        html += '<button class="ctx-item" data-action="delete">Delete</button>'
        html += '<div class="ctx-sep"></div>'
        html += '<button class="ctx-item" data-action="copy">Copy Relative Path</button>'
      }
      menu.innerHTML = html
      menu.classList.add('open')
      var rect = menu.getBoundingClientRect()
      var left = Math.min(Math.max(4, x), window.innerWidth - rect.width - 4)
      var top = Math.min(Math.max(4, y), window.innerHeight - rect.height - 4)
      menu.style.left = left + 'px'
      menu.style.top = top + 'px'
    }
    function runFileContextAction(action) {
      if (!contextEntry) return
      var entry = contextEntry
      closeFileContextMenu()
      if (action === 'open') {
        if (entry.type === 'directory') toggleDir(entry.relativePath)
        else selectFile(entry.relativePath)
      } else if (action === 'context') {
        addSelectedFileToContext(entry.relativePath)
      } else if (action === 'raw') {
        viewerMode = 'raw'
        localStorage.setItem('aide.remote.fileViewMode', viewerMode)
        renderModeButtons()
        selectFile(entry.relativePath)
      } else if (action === 'diff') {
        viewerMode = 'diff'
        localStorage.setItem('aide.remote.fileViewMode', viewerMode)
        renderModeButtons()
        selectFile(entry.relativePath)
      } else if (action === 'copy') {
        copyText(entry.relativePath)
      } else if (action === 'new') {
        createRemoteFile(entry.relativePath)
      } else if (action === 'rename') {
        renameRemoteEntry(entry)
      } else if (action === 'duplicate') {
        duplicateRemoteFile(entry)
      } else if (action === 'delete') {
        deleteRemoteEntry(entry)
      }
    }
    function openFiles() {
      filesOpen = true
      applyFilesOpen()
      if (!treeCache['']) loadTree('')
      if (!inputMode) renderButtons()
    }
    function closeFiles() {
      if (historyOpen) {
        closeHistory()
        return
      }
      filesOpen = false
      applyFilesOpen()
      if (!inputMode) renderButtons()
    }

    // --- Session history drawer ---
    function historyApi(before) {
      var url = '/api/history?port=' + port + '&project=' + encodeURIComponent(projectId) + '&tab=' + encodeURIComponent(activeTabId || '') + '&limit=10'
      return before == null ? url : url + '&before=' + encodeURIComponent(before)
    }
${HISTORY_RENDER_SCRIPT}
    function makeHistoryEntry(entry) {
      var row = document.createElement('article')
      row.className = 'history-entry ' + (entry.role === 'user' ? 'user' : 'assistant')
      var role = document.createElement('div')
      role.className = 'history-role'
      role.textContent = entry.role === 'user' ? 'You' : (historyToolName || 'Assistant')
      var body = document.createElement('div')
      body.className = 'history-md'
      body.innerHTML = renderHistoryMarkdown(entry)
      Array.prototype.forEach.call(body.querySelectorAll('a'), function(link) {
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
      })
      row.appendChild(role)
      row.appendChild(body)
      return row
    }
    function setHistoryState(text) {
      var view = document.getElementById('history-view')
      view.innerHTML = ''
      var state = document.createElement('div')
      state.className = 'history-state'
      state.textContent = text
      view.appendChild(state)
    }
    function updateHistoryHeader() {
      var title = 'History'
      if (historyToolName) title += ' · ' + historyToolName
      if (historyLoaded) title += ' · ' + historyTotal
      document.getElementById('history-title').textContent = title
      var badge = document.getElementById('history-new')
      badge.style.display = historyNewCount > 0 ? 'block' : 'none'
      badge.textContent = historyNewCount + ' new'
    }
    function isHistoryNearBottom() {
      var view = document.getElementById('history-view')
      return view.scrollHeight - view.scrollTop - view.clientHeight < 80
    }
    function scrollHistoryToBottom() {
      var view = document.getElementById('history-view')
      view.scrollTop = view.scrollHeight
      historyNewCount = 0
      updateHistoryHeader()
    }
    function appendHistoryEntry(entry, forceBottom) {
      var view = document.getElementById('history-view')
      var nearBottom = forceBottom || isHistoryNearBottom()
      var state = view.querySelector('.history-state')
      if (state) state.remove()
      view.appendChild(makeHistoryEntry(entry))
      historyTotal += 1
      if (nearBottom) {
        requestAnimationFrame(scrollHistoryToBottom)
      } else {
        historyNewCount += 1
        updateHistoryHeader()
      }
    }
    function entryKey(entry) {
      try { return JSON.stringify(entry) } catch (err) { return String(entry) }
    }
    function flushPendingHistory(pageEntries) {
      var overlap = Math.min(pageEntries.length, historyPending.length)
      while (overlap > 0) {
        var matches = true
        for (var i = 0; i < overlap; i++) {
          if (entryKey(pageEntries[pageEntries.length - overlap + i]) !== entryKey(historyPending[i])) { matches = false; break }
        }
        if (matches) break
        overlap -= 1
      }
      var pending = historyPending.slice(overlap)
      historyPending = []
      pending.forEach(function(entry) { appendHistoryEntry(entry, true) })
    }
    function loadHistoryPage(before) {
      if (historyLoading || !activeTabId) return
      historyLoading = true
      var request = historyRequest
      var initial = before == null
      var view = document.getElementById('history-view')
      var anchor = initial ? null : view.firstElementChild
      var anchorTop = anchor ? anchor.offsetTop - view.scrollTop : 0
      if (initial) setHistoryState('Loading history...')
      fetch(historyApi(before))
        .then(function(response) {
          if (!response.ok) throw new Error('history request failed')
          return response.json()
        })
        .then(function(page) {
          if (request !== historyRequest || !historyOpen) throw new Error('stale history request')
          historyToolName = page.toolName || historyToolName
          historyBefore = page.nextBefore
          historyHasMore = !!page.hasMore
          historyTotal = page.total || 0
          if (initial) view.innerHTML = ''
          if (!page.available) {
            historyLoaded = true
            setHistoryState('History is not available for this session yet.')
            updateHistoryHeader()
            return
          }
          var fragment = document.createDocumentFragment()
          ;(page.entries || []).forEach(function(entry) { fragment.appendChild(makeHistoryEntry(entry)) })
          if (initial) view.appendChild(fragment)
          else view.insertBefore(fragment, view.firstChild)
          historyLoaded = true
          updateHistoryHeader()
          if (initial) {
            if (!page.entries || page.entries.length === 0) setHistoryState('No history entries yet.')
            else requestAnimationFrame(scrollHistoryToBottom)
            flushPendingHistory(page.entries || [])
          } else if (anchor) {
            view.scrollTop = anchor.offsetTop - anchorTop
          }
        })
        .catch(function() {
          if (request === historyRequest && historyOpen && initial) setHistoryState('Failed to load history.')
        })
        .finally(function() { if (request === historyRequest) historyLoading = false })
    }
    function subscribeHistory() {
      if (!isConnected() || !activeTabId) return
      historyRequest += 1
      historyLoading = false
      historyPending = []
      historyLoaded = false
      sendWs({ type: 'history-subscribe', tabId: activeTabId })
    }
    function openHistory() {
      if (!activeTabId) { setStatus('No tab selected'); return }
      if (tbOpen) closeShutter()
      historyRestoreFilesOpen = filesOpen
      historyOpen = true
      filesOpen = true
      historyLoading = false
      historyLoaded = false
      historyBefore = null
      historyHasMore = false
      historyTotal = 0
      historyToolName = ''
      historyPending = []
      historyNewCount = 0
      setHistoryState(isConnected() ? 'Subscribing...' : 'Waiting for connection...')
      updateHistoryHeader()
      applyFilesOpen()
      subscribeHistory()
      if (!inputMode) renderButtons()
    }
    function closeHistory() {
      if (!historyOpen) return
      sendWs({ type: 'history-unsubscribe' })
      historyRequest += 1
      historyLoading = false
      historyOpen = false
      filesOpen = historyRestoreFilesOpen
      applyFilesOpen()
      if (!inputMode) renderButtons()
    }
    function setViewerMode(mode) {
      viewerMode = mode === 'diff' ? 'diff' : 'raw'
      localStorage.setItem('aide.remote.fileViewMode', viewerMode)
      renderModeButtons()
      if (selectedFile) loadSelectedFile()
    }
    function renderModeButtons() {
      document.getElementById('mode-raw').classList.toggle('active', viewerMode === 'raw')
      document.getElementById('mode-diff').classList.toggle('active', viewerMode === 'diff')
    }
    function renderViewerMessage(text, isError) {
      document.getElementById('viewer-body').innerHTML = '<div class="' + (isError ? 'file-error' : 'viewer-placeholder') + '">' + esc(text) + '</div>'
    }
    function showFileToast(text) {
      var toast = document.getElementById('file-toast')
      toast.textContent = text
      toast.classList.add('show')
      if (toastTimer) clearTimeout(toastTimer)
      toastTimer = setTimeout(function() { toast.classList.remove('show') }, 2200)
    }
    function formatFileError(data) {
      if (!data || !data.error) return 'Failed to load file.'
      if (data.error === 'too_large') return 'File is larger than 5 MB and cannot be previewed.'
      if (data.error === 'untracked') return 'No HEAD version exists for this file.'
      if (data.error === 'not_file') return 'Selected path is not a file.'
      if (data.error === 'invalid_path') return 'This path cannot be opened remotely.'
      return 'Failed to load file: ' + data.error
    }
    function renderRaw(data) {
      if (data.isBinary) {
        renderViewerMessage('Binary file cannot be previewed.', true)
        return
      }
      document.getElementById('viewer-body').innerHTML = '<pre>' + esc(data.content || '') + '</pre>'
    }
    function splitLines(text) {
      return String(text || '').split(/\\r?\\n/)
    }
    function appendDiffRow(container, type, mark, text) {
      var row = document.createElement('div')
      row.className = 'diff-row ' + type
      var m = document.createElement('div')
      m.className = 'diff-mark'
      m.textContent = mark
      var t = document.createElement('div')
      t.className = 'diff-text'
      t.textContent = text
      row.appendChild(m)
      row.appendChild(t)
      container.appendChild(row)
    }
    function renderDiff(data) {
      if (data.isBinary) {
        renderViewerMessage('Binary file cannot be diffed.', true)
        return
      }
      if (data.headError === 'untracked' || data.headContent === null) {
        document.getElementById('viewer-body').innerHTML =
          '<div class="viewer-placeholder">Untracked file. Showing raw content.</div><pre>' + esc(data.diskContent || '') + '</pre>'
        return
      }
      var oldLines = splitLines(data.headContent)
      var newLines = splitLines(data.diskContent)
      var body = document.getElementById('viewer-body')
      body.innerHTML = ''
      var max = Math.max(oldLines.length, newLines.length)
      for (var i = 0; i < max; i++) {
        var oldLine = oldLines[i]
        var newLine = newLines[i]
        if (oldLine === newLine) {
          appendDiffRow(body, '', ' ', newLine == null ? '' : newLine)
        } else {
          if (oldLine != null) appendDiffRow(body, 'del', '-', oldLine)
          if (newLine != null) appendDiffRow(body, 'add', '+', newLine)
        }
      }
      if (max === 0) renderViewerMessage('No diff content.', false)
    }
    function loadSelectedFile(keepContent) {
      if (!selectedFile) return
      var bodyEl = document.getElementById('viewer-body')
      var previousScrollTop = bodyEl.scrollTop
      var previousScrollLeft = bodyEl.scrollLeft
      document.getElementById('viewer-path').textContent = selectedFile
      if (!keepContent) renderViewerMessage('Loading ' + selectedFile + '...', false)
      fetch(fileApi(viewerMode === 'diff' ? 'diff' : 'raw', selectedFile))
        .then(function(r) { return r.json().then(function(d) { d.ok = r.ok; return d }) })
        .then(function(data) {
          if (!data.ok || data.error) {
            renderViewerMessage(formatFileError(data), true)
            return
          }
          if (viewerMode === 'diff') renderDiff(data)
          else renderRaw(data)
          bodyEl.scrollTop = previousScrollTop
          bodyEl.scrollLeft = previousScrollLeft
        })
        .catch(function() { renderViewerMessage('Failed to load file.', true) })
    }
    function parentDir(path) {
      var idx = String(path || '').lastIndexOf('/')
      return idx > 0 ? path.slice(0, idx) : ''
    }
    function handleRemoteFileChanged(path) {
      delete treeCache[parentDir(path)]
      if (expandedDirs.has(parentDir(path))) loadTree(parentDir(path))
      if (selectedFile === path) {
        showFileToast('File changed. Preview refreshed.')
        loadSelectedFile(true)
      }
    }
    function selectFile(path) {
      selectedFile = path
      filePreviewOpen = true
      loadSelectedFile()
      renderTree()
      if (!isWideLayout()) {
        // Keep the drawer open on phones so the preview remains visible.
        filesOpen = true
        applyFilesOpen()
      }
    }
    function toggleDir(path) {
      if (expandedDirs.has(path)) expandedDirs.delete(path)
      else {
        expandedDirs.add(path)
        if (!treeCache[path]) loadTree(path)
      }
      renderTree()
    }
    function loadTree(path) {
      var key = path || ''
      treeCache[key] = treeCache[key] || { loading: true, entries: [] }
      renderTree()
      fetch(fileApi('tree', key))
        .then(function(r) { return r.json().then(function(d) { d.ok = r.ok; return d }) })
        .then(function(data) {
          if (!data.ok || data.error) treeCache[key] = { error: data.error || 'load_failed', entries: [] }
          else treeCache[key] = { entries: data.entries || [] }
          renderTree()
        })
        .catch(function() {
          treeCache[key] = { error: 'load_failed', entries: [] }
          renderTree()
        })
    }
    function renderTreeLevel(container, path, depth) {
      var state = treeCache[path || '']
      if (!state) return
      if (state.loading) {
        var loading = document.createElement('div')
        loading.className = 'file-empty'
        loading.textContent = 'Loading...'
        container.appendChild(loading)
        return
      }
      if (state.error) {
        var err = document.createElement('div')
        err.className = 'file-error'
        err.textContent = 'Failed to load: ' + state.error
        container.appendChild(err)
        return
      }
      if (depth === 0 && state.entries.length === 0) {
        var empty = document.createElement('div')
        empty.className = 'file-empty'
        empty.textContent = 'No files.'
        container.appendChild(empty)
      }
      state.entries.forEach(function(entry) {
        var changed = isEntryChanged(entry)
        var row = document.createElement('div')
        row.className = 'file-row' + (selectedFile === entry.relativePath ? ' selected' : '')
        row.title = entry.relativePath
        var indent = document.createElement('span')
        indent.className = 'file-indent'
        indent.style.width = (depth * 14) + 'px'
        var icon = document.createElement('span')
        icon.className = 'file-icon' + (changed ? ' changed' : '')
        icon.textContent = entry.type === 'directory'
          ? (expandedDirs.has(entry.relativePath) ? '▾' : '▸')
          : (changed ? '●' : '·')
        var name = document.createElement('span')
        name.className = 'file-name'
        name.textContent = entry.name
        row.appendChild(indent)
        row.appendChild(icon)
        row.appendChild(name)
        row.addEventListener('click', function() {
          if (entry.type === 'directory') toggleDir(entry.relativePath)
          else selectFile(entry.relativePath)
        })
        row.addEventListener('contextmenu', function(e) {
          e.preventDefault()
          openFileContextMenu(e.clientX, e.clientY, entry)
        })
        row.addEventListener('touchstart', function(e) {
          if (longPressTimer) clearTimeout(longPressTimer)
          var touch = e.touches[0]
          longPressTimer = setTimeout(function() {
            openFileContextMenu(touch.clientX, touch.clientY, entry)
          }, 550)
        }, { passive: true })
        row.addEventListener('touchmove', function() {
          if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null }
        }, { passive: true })
        row.addEventListener('touchend', function() {
          if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null }
        }, { passive: true })
        container.appendChild(row)
        if (entry.type === 'directory' && expandedDirs.has(entry.relativePath)) {
          renderTreeLevel(container, entry.relativePath, depth + 1)
        }
      })
    }
    function renderTree() {
      var root = document.getElementById('files-tree')
      root.innerHTML = ''
      renderTreeLevel(root, '', 0)
    }

    // --- Terminal ---
    var term = new Terminal({
      theme: {
        background: '#1e1e1e', foreground: '#d4d4d4',
        black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510',
        blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
        brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b',
        brightYellow: '#f5f543', brightBlue: '#3b8eea', brightMagenta: '#d670d6',
        brightCyan: '#29b8db', brightWhite: '#e5e5e5',
        cursor: '#d4d4d4', selectionBackground: '#264f78'
      },
      fontFamily: 'monospace', fontSize: 13, cursorBlink: true, scrollback: 10000
    })
    var fitAddon = new FitAddon.FitAddon()
    term.loadAddon(fitAddon)
    term.open(document.getElementById('terminal'))

    var xtermTA = document.querySelector('.xterm-helper-textarea')
    if (xtermTA) xtermTA.setAttribute('inputmode', 'none')

    ;(function() {
      var el = document.getElementById('terminal')
      var lastY = 0
      var acc = 0
      el.addEventListener('touchstart', function(e) {
        lastY = e.touches[0].clientY
        acc = 0
      }, { passive: true })
      el.addEventListener('touchmove', function(e) {
        var y = e.touches[0].clientY
        acc += lastY - y
        lastY = y
        var lineH = 16
        var lines = Math.trunc(acc / lineH)
        if (lines !== 0) { term.scrollLines(lines); acc -= lines * lineH }
      }, { passive: true })
    })()

    // --- WebSocket (through aggregator on same host/port) ---
    var proto = location.protocol === 'https:' ? 'wss' : 'ws'
    var wsUrl = proto + '://' + location.host + '/ws?port=' + port + '&project=' + encodeURIComponent(projectId)

    function sk(data) {
      if (!activeTabId) return false
      return sendWs({ type: 'input', tabId: activeTabId, data: data })
    }

    function openShutter() {
      tbOpen = true
      logChannels = []
      logBuf = {}
      logActiveChannel = null
      document.getElementById('tb-tabs').innerHTML = ''
      document.getElementById('tb-log').innerHTML = ''
      document.getElementById('toolbar-shutter').classList.add('open')
      if (isConnected()) {
        sendWs({ type: 'toolbar-list' })
        sendWs({ type: 'log-subscribe' })
      }
      if (!inputMode) renderButtons()
    }
    function closeShutter() {
      tbOpen = false
      document.getElementById('toolbar-shutter').classList.remove('open')
      if (!inputMode) renderButtons()
    }
    function renderTbButtons() {
      var list = document.getElementById('tb-btn-list')
      list.innerHTML = ''
      tbButtons.forEach(function(btn) {
        var b = document.createElement('button')
        b.className = 'tb-btn' + (tbRunning.has(btn.id) ? ' tb-running' : '')
        b.textContent = btn.icon
        b.title = btn.tooltip
        b.addEventListener('click', (function(id, tip) {
          return function() {
            if (tbRunning.has(id)) {
              sendWs({ type: 'toolbar-kill', buttonId: id })
            } else {
              sendWs({ type: 'toolbar-run', buttonId: id })
            }
          }
        })(btn.id, btn.tooltip))
        list.appendChild(b)
      })
    }
    function renderLogTabs() {
      var tabs = document.getElementById('tb-tabs')
      tabs.innerHTML = ''
      logChannels.forEach(function(ch) {
        var btn = document.createElement('button')
        btn.className = 'tb-tab' + (logActiveChannel === ch ? ' tb-tab-active' : '')
        btn.textContent = ch
        btn.addEventListener('click', (function(c) { return function() { switchLogChannel(c) } })(ch))
        tabs.appendChild(btn)
      })
    }
    function switchLogChannel(channel) {
      logActiveChannel = channel
      renderLogTabs()
      var log = document.getElementById('tb-log')
      log.innerHTML = ''
      var lines = logBuf[channel] || []
      lines.forEach(function(line) {
        var p = document.createElement('p')
        p.textContent = line
        log.appendChild(p)
      })
      log.scrollTop = log.scrollHeight
    }
    function appendLogLine(channel, line) {
      if (!logBuf[channel]) logBuf[channel] = []
      logBuf[channel].push(line)
      if (logBuf[channel].length > 500) logBuf[channel].shift()
      if (logActiveChannel === channel) {
        var log = document.getElementById('tb-log')
        var p = document.createElement('p')
        p.textContent = line
        log.appendChild(p)
        log.scrollTop = log.scrollHeight
        while (log.children.length > 500) log.removeChild(log.firstChild)
      }
    }
    document.getElementById('tb-close-btn').addEventListener('click', closeShutter)

    function makeKbBtn() {
      var b = document.createElement('button')
      b.className = 'cbtn kb-btn'
      b.textContent = '⌨'
      return b
    }

    function renderExtraRows() {
      var container = document.getElementById('tb-extra-rows')
      if (!container) return
      container.innerHTML = ''
      var rows = btnConfig.rows || []
      for (var i = 1; i < rows.length; i++) {
        var row = document.createElement('div')
        row.className = 'tb-extra-row'
        rows[i].buttons.forEach(function(btn) {
          var b = document.createElement('button')
          b.className = 'cbtn'
          b.textContent = btn.label
          b.title = btn.send
          b.addEventListener('click', (function(s) { return function() { sk(s) } })(btn.send))
          row.appendChild(b)
        })
        container.appendChild(row)
      }
    }
    function renderButtons() {
      inputMode = false
      ctrlBar.innerHTML = ''
      var tbTog = document.createElement('button')
      tbTog.className = 'cbtn'
      tbTog.style.color = '#4fc3f7'
      tbTog.title = 'Toolbar'
      tbTog.textContent = tbOpen ? '▼' : '▲'
      tbTog.addEventListener('click', function() { tbOpen ? closeShutter() : openShutter() })
      ctrlBar.appendChild(tbTog)
      var row0 = (btnConfig.rows && btnConfig.rows[0]) ? btnConfig.rows[0].buttons : []
      row0.forEach(function(btn) {
        var b = document.createElement('button')
        b.className = 'cbtn'
        b.textContent = btn.label
        b.addEventListener('click', (function(s) { return function() { sk(s) } })(btn.send))
        ctrlBar.appendChild(b)
      })
      var history = document.createElement('button')
      history.className = 'cbtn'
      history.style.color = historyOpen ? '#ffffff' : '#4ec9b0'
      history.style.borderColor = '#4ec9b0'
      history.textContent = 'History'
      history.addEventListener('click', function() { historyOpen ? closeHistory() : openHistory() })
      ctrlBar.appendChild(history)
      var viewer = document.createElement('button')
      viewer.id = 'viewer-btn'
      viewer.className = 'cbtn'
      viewer.addEventListener('click', openViewerPage)
      ctrlBar.appendChild(viewer)
      updateViewerButton()
      var pipeline = document.createElement('button')
      pipeline.id = 'pipeline-btn'
      pipeline.className = 'cbtn'
      pipeline.addEventListener('click', function() {
        var url = '/pipeline?port=' + port + '&project=' + encodeURIComponent(projectId) + '&tab=' + encodeURIComponent(activeTabId || '')
        leaveTab()
        location.href = url
      })
      ctrlBar.appendChild(pipeline)
      updatePipelineButton()
      var kb = makeKbBtn()
      kb.addEventListener('click', switchToInput)
      ctrlBar.appendChild(kb)
    }

    function openViewerPage() {
      if (viewerBrief && viewerBrief.seq > 0) {
        try { sessionStorage.setItem(viewerSeenKey, String(viewerBrief.seq)) } catch (e) {}
      }
      viewerUnread = false
      updateViewerButton()
      var url = '/viewer?port=' + port + '&project=' + encodeURIComponent(projectId) + '&tab=' + encodeURIComponent(activeTabId || '')
      leaveTab()
      location.href = url
    }

    function showViewerToast(relPath) {
      var el = document.getElementById('viewer-toast')
      var txt = document.getElementById('viewer-toast-text')
      if (!el || !txt) return
      txt.textContent = 'Viewer: ' + relPath
      el.classList.add('show')
      if (viewerToastTimer) clearTimeout(viewerToastTimer)
      viewerToastTimer = setTimeout(function() { el.classList.remove('show') }, 8000)
    }

    function updateViewerButton() {
      var button = document.getElementById('viewer-btn')
      if (!button) return
      button.style.display = viewerBrief ? '' : 'none'
      if (!viewerBrief) return
      button.textContent = viewerUnread ? 'Viewer !' : 'Viewer'
      button.title = viewerBrief.relPath || 'Viewer'
      button.classList.toggle('pipeline-attention', viewerUnread)
      button.style.color = '#4fc3f7'
      button.style.borderColor = '#4fc3f7'
    }

    // The project's pipeline run, if any: the button opens the pipeline page and blinks while a decision is pending.
    function updatePipelineButton() {
      var button = document.getElementById('pipeline-btn')
      if (!button) return
      button.style.display = pipelineBrief || planBrief ? '' : 'none'
      var planWaiting = !!(planBrief && planBrief.needsAttention)
      if (!pipelineBrief) {
        if (!planBrief) return
        button.textContent = planWaiting ? 'Pipeline !' : 'Pipeline'
        button.title = 'Plan: ' + planBrief.title
        button.classList.toggle('pipeline-attention', planWaiting)
        button.style.color = '#858585'
        button.style.borderColor = '#555'
        return
      }
      var waiting = !!pipelineBrief.pending || planWaiting
      button.textContent = waiting ? 'Pipeline !' : 'Pipeline'
      button.title = pipelineBrief.machineName + ' — ' + pipelineBrief.status
      button.classList.toggle('pipeline-attention', waiting)
      button.style.color = pipelineBrief.active ? '#4ec9b0' : '#858585'
      button.style.borderColor = pipelineBrief.active ? '#4ec9b0' : '#555'
    }

    function switchToInput() {
      inputMode = true
      ctrlBar.innerHTML = ''
      var inp = document.createElement('textarea')
      inp.id = 'tinput'
      inp.rows = 3
      inp.setAttribute('autocomplete', 'off')
      inp.setAttribute('autocorrect', 'off')
      inp.setAttribute('autocapitalize', 'off')
      inp.setAttribute('spellcheck', 'false')
      inp.placeholder = 'Type command... (Enter = newline, ⌨ = send)'
      inp.disabled = !isConnected()
      inp.addEventListener('focus', function() {
        // The virtual keyboard shrinks the visual viewport; scroll again once it has.
        ctrlBar.scrollIntoView(false)
        if (window.visualViewport) {
          window.visualViewport.addEventListener('resize', function() { ctrlBar.scrollIntoView(false) }, { once: true })
        }
      })
      ctrlBar.appendChild(inp)
      var kb = makeKbBtn()
      kb.addEventListener('click', sendAndClose)
      ctrlBar.appendChild(kb)
      inp.focus()
    }

    function sendAndClose() {
      var inp = document.getElementById('tinput')
      var LF = String.fromCharCode(10)
      var CR = String.fromCharCode(13)
      if (inp && inp.value && !sk(inp.value.split(LF).join(CR) + CR)) {
        setStatus('Disconnected — reconnecting...')
        updateInputState()
        return
      }
      renderButtons()
    }

    document.getElementById('terminal').addEventListener('click', function() {
      if (inputMode) {
        var inp = document.getElementById('tinput')
        if (inp) inp.focus()
      }
    })

    function connectWs() {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      wsReady = false
      updateInputState()
      setStatus(reconnectDelay === 1000 ? 'Connecting...' : 'Reconnecting...')
      ws = new WebSocket(wsUrl)
      ws.onopen = function() {
        ws.send(JSON.stringify({ type: 'auth', token: '' }))
      }
      ws.onmessage = handleWsMessage
      ws.onclose = function() {
        wsReady = false
        tabTaken = false
        stopUsagePoll()
        updateInputState()
        if (shouldReconnect) scheduleReconnect()
      }
      ws.onerror = function() {
        wsReady = false
        stopUsagePoll()
        updateInputState()
        setStatus('Connection error — reconnecting...')
      }
    }

    // Leaving the page gives the tab back at once: a page that is navigated away from does not
    // always close its socket right away, and until it does the tab stays taken for the next page.
    function leaveTab() {
      shouldReconnect = false
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      if (wsReady && activeTabId) ws.send(JSON.stringify({ type: 'release-tab', tabId: activeTabId }))
      ws.close()
    }
    window.addEventListener('pagehide', leaveTab)
    // Back to a page kept in the back/forward cache: its socket was closed when it was left.
    window.addEventListener('pageshow', function(e) {
      if (!e.persisted) return
      shouldReconnect = true
      reconnectDelay = 1000
      connectWs()
    })

    function scheduleReconnect() {
      if (reconnectTimer) return
      setStatus('Disconnected — reconnecting in ' + Math.round(reconnectDelay / 1000) + 's')
      reconnectTimer = setTimeout(function() {
        reconnectTimer = null
        reconnectDelay = Math.min(reconnectDelay * 2, 10000)
        connectWs()
      }, reconnectDelay)
    }

    function handleWsMessage(e) {
      var msg = JSON.parse(e.data)
      if (msg.type === 'auth-ok') {
        wsReady = true
        reconnectDelay = 1000
        updateInputState()
        if (activeTabId) {
          fitAddon.fit()
          sendWs({ type: 'take-tab', tabId: activeTabId, cols: term.cols, rows: term.rows })
          setStatus('Taking tab...')
          startUsagePoll()
        } else {
          setStatus('No tab selected — go back and choose a tab')
        }
        if (tbOpen) {
          sendWs({ type: 'toolbar-list' })
          sendWs({ type: 'log-subscribe' })
        }
        if (historyOpen) subscribeHistory()
        sendWs({ type: 'pipeline-subscribe', brief: true })
        sendWs({ type: 'viewer-subscribe', brief: true })
      } else if (msg.type === 'auth-fail') {
        shouldReconnect = false
        setStatus('Auth failed — session expired, reload the page')
      } else if (msg.type === 'tabs') {
        setStatus('No tab selected — go back and choose a tab')
      } else if (msg.type === 'plan-view') {
        planBrief = msg.plan
        updatePipelineButton()
      } else if (msg.type === 'pipeline-run') {
        pipelineBrief = msg.run
        updatePipelineButton()
      } else if (msg.type === 'viewer-brief') {
        viewerBrief = msg.brief || null
        var seenSeq = 0
        try { seenSeq = Number(sessionStorage.getItem(viewerSeenKey) || 0) } catch (e) {}
        if (viewerBrief && viewerBrief.seq > 0 && (msg.fresh || viewerBrief.seq > seenSeq)) {
          viewerUnread = true
          if (msg.fresh && viewerBrief.relPath) showViewerToast(viewerBrief.relPath)
        }
        updateViewerButton()
      } else if (msg.type === 'tab-taken') {
        tabToolName = msg.toolName || msg.tabId
        tabTitle = msg.title || ''
        tabTaken = true
        showTabStatus()
        startUsagePoll()
      } else if (msg.type === 'output') {
        term.write(msg.data)
      } else if (msg.type === 'error') {
        setStatus('Error: ' + msg.message)
      } else if (msg.type === 'tab-closed') {
        if (msg.tabId === activeTabId) setStatus('Session closed')
      } else if (msg.type === 'toolbar-buttons') {
        tbButtons = msg.buttons || []
        tbRunning = new Set(msg.runningIds || [])
        renderTbButtons()
      } else if (msg.type === 'toolbar-event') {
        if (msg.event === 'started') tbRunning.add(msg.buttonId)
        else tbRunning.delete(msg.buttonId)
        renderTbButtons()
      } else if (msg.type === 'log-channels') {
        var newChannels = msg.channels || []
        var hadChannels = logChannels.length > 0
        logChannels = newChannels
        renderLogTabs()
        if (!hadChannels && logChannels.length > 0) switchLogChannel(logChannels[0])
      } else if (msg.type === 'log-line') {
        if (logChannels.indexOf(msg.channel) < 0) {
          logChannels.push(msg.channel)
          renderLogTabs()
          if (logActiveChannel === null) switchLogChannel(msg.channel)
        }
        appendLogLine(msg.channel, msg.line)
      } else if (msg.type === 'history-subscribed') {
        if (!historyOpen || msg.tabId !== activeTabId) return
        if (msg.available) loadHistoryPage(null)
        else {
          historyLoaded = true
          setHistoryState('History is not available for this session yet.')
          updateHistoryHeader()
        }
      } else if (msg.type === 'history-entry') {
        if (!historyOpen || msg.tabId !== activeTabId || !msg.entry) return
        if (!historyLoaded) historyPending.push(msg.entry)
        else appendHistoryEntry(msg.entry, false)
      } else if (msg.type === 'file-changed') {
        handleRemoteFileChanged(msg.path || '')
      } else if (msg.type === 'file-context-inserted') {
        showFileToast('Added to context.')
      } else if (msg.type === 'git-status-updated') {
        gitStatus = msg.status || null
        renderTree()
      }
    }

    term.onData(function(data) { sk(data) })
    term.onTitleChange(function(title) {
      tabTitle = String(title || '').trim()
      if (tabTaken && isConnected()) showTabStatus()
    })
    function showTabStatus() {
      setStatus(tabTitle ? tabToolName + ' · ' + tabTitle : 'Connected: ' + tabToolName)
    }

    function doResize() {
      fitAddon.fit()
      if (!activeTabId) return
      sendWs({ type: 'resize', tabId: activeTabId, cols: term.cols, rows: term.rows })
    }
    function applyViewport() {
      var h = window.visualViewport ? window.visualViewport.height : window.innerHeight
      document.body.style.height = h + 'px'
      doResize()
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', applyViewport)
      window.visualViewport.addEventListener('scroll', applyViewport)
    } else {
      window.addEventListener('resize', applyViewport)
    }
    new ResizeObserver(doResize).observe(document.getElementById('terminal'))
    applyViewport()

    document.body.classList.add('size-' + (btnConfig.size || 'medium'))
    document.addEventListener('click', function(e) {
      if (!document.getElementById('file-context-menu').contains(e.target)) closeFileContextMenu()
    })
    document.getElementById('file-context-menu').addEventListener('click', function(e) {
      var target = e.target
      var action = target && target.getAttribute ? target.getAttribute('data-action') : null
      if (action) runFileContextAction(action)
    })
    document.getElementById('viewer-path').addEventListener('contextmenu', function(e) {
      if (!selectedFile) return
      e.preventDefault()
      openFileContextMenu(e.clientX, e.clientY, { name: selectedFile.split('/').pop(), relativePath: selectedFile, type: 'file' })
    })
    document.getElementById('files-tree').addEventListener('contextmenu', function(e) {
      if (e.target !== e.currentTarget) return
      e.preventDefault()
      openFileContextMenu(e.clientX, e.clientY, { name: 'Project', relativePath: '', type: 'directory' })
    })
    document.getElementById('files-fab').addEventListener('click', function() { filesOpen ? closeFiles() : openFiles() })
    document.getElementById('viewer-toast-open').addEventListener('click', openViewerPage)
    document.getElementById('files-back').addEventListener('click', showFileTree)
    document.getElementById('files-close').addEventListener('click', closeFiles)
    document.getElementById('files-backdrop').addEventListener('click', function() { historyOpen ? closeHistory() : closeFiles() })
    document.getElementById('history-close').addEventListener('click', closeHistory)
    document.getElementById('history-new').addEventListener('click', scrollHistoryToBottom)
    document.getElementById('history-view').addEventListener('scroll', function() {
      var view = document.getElementById('history-view')
      if (view.scrollTop < 48 && historyHasMore && !historyLoading) loadHistoryPage(historyBefore)
      if (isHistoryNearBottom() && historyNewCount > 0) {
        historyNewCount = 0
        updateHistoryHeader()
      }
    })
    document.getElementById('mode-raw').addEventListener('click', function() { setViewerMode('raw') })
    document.getElementById('mode-diff').addEventListener('click', function() { setViewerMode('diff') })
    window.addEventListener('resize', function() {
      if (isWideLayout() && !filesOpen) {
        filesOpen = true
        if (!treeCache['']) loadTree('')
      }
      applyFilesOpen()
      if (!inputMode) renderButtons()
    })
    renderModeButtons()
    applyFilesOpen()
    if (filesOpen) loadTree('')
    loadGitStatus()
    renderButtons()
    renderExtraRows()
    connectWs()
  </script>
</body>
</html>`
}

function makeTerminalHtml(): string {
  const remote = getAppConfig().remote
  const btnConfigJson = safeJsJson({
    size: remote.buttonSize ?? 'medium',
    rows: processButtonRows(remote.buttonRows ?? [])
  })
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <title>AIDE Terminal</title>
  <link rel="stylesheet" href="/static/xterm.css">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; height: 100%; background: #1e1e1e; overflow: hidden; }
    body { display: flex; flex-direction: column; }
    #status { flex-shrink: 0; padding: 5px 12px; font: 11px/1.4 monospace; color: #858585; background: #2d2d2d; border-bottom: 1px solid #3d3d3d; display: flex; align-items: center; gap: 8px; overflow: hidden; }
    #status-main { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #status-usage { flex-shrink: 0; white-space: nowrap; }
    #terminal { flex: 1; overflow: hidden; min-height: 0; }
    .xterm { height: 100%; }
    .xterm-viewport { overflow-y: auto !important; }
    #btn-rows { flex-shrink: 0; display: flex; flex-direction: column; background: #252526; border-top: 1px solid #3d3d3d; }
    .btn-row { display: flex; align-items: center; gap: 4px; padding: 5px 8px; overflow-x: auto; overflow-y: hidden; }
    .btn-row:not(:last-child) { border-bottom: 1px solid #3d3d3d; }
    .btn-row::-webkit-scrollbar { display: none; }
    .cbtn { padding: 5px 10px; font: 12px/1 monospace; color: #ccc; background: #3c3c3c; border: 1px solid #555; border-radius: 4px; cursor: pointer; white-space: nowrap; flex-shrink: 0; touch-action: manipulation; -webkit-user-select: none; user-select: none; }
    .cbtn:active { background: #505050; }
    .kb-btn { color: #4fc3f7; border-color: #4fc3f7; margin-left: auto; }
    #tinput { flex: 1; min-width: 0; padding: 5px 8px; font: 13px/1.4 monospace; color: #d4d4d4; background: #1e1e1e; border: 1px solid #555; border-radius: 4px; outline: none; resize: none; overflow-y: auto; }
    #tinput:focus { border-color: #4fc3f7; }
    body.size-small .cbtn { padding: 3px 7px; font-size: 11px; }
    body.size-large .cbtn { padding: 7px 14px; font-size: 14px; }
  </style>
</head>
<body>
  <div id="status"><span id="status-main">Connecting...</span><span id="status-usage"></span></div>
  <div id="terminal"></div>
  <div id="btn-rows"></div>
  <script src="/static/xterm.js"></script>
  <script src="/static/addon-fit.js"></script>
  <script>
    var params = new URLSearchParams(location.search)
    var token = params.get('token') || ''
    var activeTabId = params.get('tab') || null
    var wsReady = false
    var inputMode = false
    var btnConfig = ${btnConfigJson}

    var statusMainEl = document.getElementById('status-main')
    var statusUsageEl = document.getElementById('status-usage')
    var ctrlBar = document.getElementById('ctrl-bar')
    var usagePollTimer = null
    var ws = null
    var reconnectTimer = null
    var reconnectDelay = 1000
    var shouldReconnect = true
    function setStatus(t) { statusMainEl.textContent = t }
    function isConnected() { return wsReady && ws && ws.readyState === WebSocket.OPEN }
    function updateInputState() {
      var inp = document.getElementById('tinput')
      if (inp) inp.disabled = !isConnected()
    }
    function sendWs(data) {
      if (!isConnected()) return false
      ws.send(JSON.stringify(data))
      return true
    }
    function fetchUsage() {
      if (!activeTabId) return
      fetch('/api/usage?tab=' + encodeURIComponent(activeTabId))
        .then(function(r) { return r.json() })
        .then(function(d) {
          if (!d.summary) { statusUsageEl.textContent = ''; return }
          var color = d.level === 'critical' ? '#f44747' : d.level === 'warn' ? '#cca700' : '#858585'
          statusUsageEl.textContent = d.summary
          statusUsageEl.style.color = color
          statusUsageEl.title = d.tooltip || ''
        })
        .catch(function() {})
    }
    function startUsagePoll() {
      fetchUsage()
      if (usagePollTimer) clearInterval(usagePollTimer)
      usagePollTimer = setInterval(fetchUsage, 10000)
    }
    function stopUsagePoll() {
      if (usagePollTimer) { clearInterval(usagePollTimer); usagePollTimer = null }
      statusUsageEl.textContent = ''
    }

    // --- Terminal ---
    var term = new Terminal({
      theme: {
        background: '#1e1e1e', foreground: '#d4d4d4',
        black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510',
        blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
        brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b',
        brightYellow: '#f5f543', brightBlue: '#3b8eea', brightMagenta: '#d670d6',
        brightCyan: '#29b8db', brightWhite: '#e5e5e5',
        cursor: '#d4d4d4', selectionBackground: '#264f78'
      },
      fontFamily: 'monospace', fontSize: 13, cursorBlink: true, scrollback: 10000
    })
    var fitAddon = new FitAddon.FitAddon()
    term.loadAddon(fitAddon)
    term.open(document.getElementById('terminal'))

    // Prevent Android soft keyboard from popping when tapping the terminal
    var xtermTA = document.querySelector('.xterm-helper-textarea')
    if (xtermTA) xtermTA.setAttribute('inputmode', 'none')

    // Touch scroll: xterm captures touch events and blocks native scroll,
    // so we translate swipe delta into term.scrollLines() calls manually.
    ;(function() {
      var el = document.getElementById('terminal')
      var lastY = 0
      var acc = 0
      el.addEventListener('touchstart', function(e) {
        lastY = e.touches[0].clientY
        acc = 0
      }, { passive: true })
      el.addEventListener('touchmove', function(e) {
        var y = e.touches[0].clientY
        acc += lastY - y
        lastY = y
        var lineH = 16
        var lines = Math.trunc(acc / lineH)
        if (lines !== 0) { term.scrollLines(lines); acc -= lines * lineH }
      }, { passive: true })
    })()

    // --- WebSocket ---
    var proto = location.protocol === 'https:' ? 'wss' : 'ws'
    var wsUrl = proto + '://' + location.host + '/ws'

    function sk(data) {
      if (!activeTabId) return false
      return sendWs({ type: 'input', tabId: activeTabId, data: data })
    }

    // --- Button rows ---
    function makeKbBtn() {
      var b = document.createElement('button')
      b.className = 'cbtn kb-btn'
      b.textContent = '⌨'
      return b
    }

    function renderButtonRows() {
      inputMode = false
      var container = document.getElementById('btn-rows')
      container.innerHTML = ''
      var rows = btnConfig.rows || []
      if (rows.length === 0) {
        var emptyRow = document.createElement('div')
        emptyRow.className = 'btn-row'
        var kb = makeKbBtn()
        kb.addEventListener('click', switchToInput)
        emptyRow.appendChild(kb)
        container.appendChild(emptyRow)
        return
      }
      rows.forEach(function(rowData, rowIdx) {
        var row = document.createElement('div')
        row.className = 'btn-row'
        rowData.buttons.forEach(function(btn) {
          var b = document.createElement('button')
          b.className = 'cbtn'
          b.textContent = btn.label
          b.addEventListener('click', (function(s) { return function() { sk(s) } })(btn.send))
          row.appendChild(b)
        })
        if (rowIdx === rows.length - 1) {
          var kb = makeKbBtn()
          kb.addEventListener('click', switchToInput)
          row.appendChild(kb)
        }
        container.appendChild(row)
      })
    }

    function switchToInput() {
      inputMode = true
      var container = document.getElementById('btn-rows')
      container.innerHTML = ''
      var row = document.createElement('div')
      row.className = 'btn-row'
      var inp = document.createElement('textarea')
      inp.id = 'tinput'
      inp.rows = 3
      inp.setAttribute('autocomplete', 'off')
      inp.setAttribute('autocorrect', 'off')
      inp.setAttribute('autocapitalize', 'off')
      inp.setAttribute('spellcheck', 'false')
      inp.placeholder = 'Type command... (Enter = newline, ⌨ = send)'
      inp.disabled = !isConnected()
      inp.addEventListener('focus', function() {
        // The virtual keyboard shrinks the visual viewport; scroll again once it has.
        container.scrollIntoView(false)
        if (window.visualViewport) {
          window.visualViewport.addEventListener('resize', function() { container.scrollIntoView(false) }, { once: true })
        }
      })
      row.appendChild(inp)
      var kb = makeKbBtn()
      kb.addEventListener('click', sendAndClose)
      row.appendChild(kb)
      container.appendChild(row)
      inp.focus()
    }

    function sendAndClose() {
      var inp = document.getElementById('tinput')
      var LF = String.fromCharCode(10)
      var CR = String.fromCharCode(13)
      if (inp && inp.value && !sk(inp.value.split(LF).join(CR) + CR)) {
        setStatus('Disconnected — reconnecting...')
        updateInputState()
        return
      }
      renderButtonRows()
    }

    // Tapping terminal while in input mode re-focuses the input
    document.getElementById('terminal').addEventListener('click', function() {
      if (inputMode) {
        var inp = document.getElementById('tinput')
        if (inp) inp.focus()
      }
    })

    // --- WS handlers ---
    function connectWs() {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      wsReady = false
      updateInputState()
      setStatus(reconnectDelay === 1000 ? 'Connecting...' : 'Reconnecting...')
      ws = new WebSocket(wsUrl)
      ws.onopen = function() {
        ws.send(JSON.stringify({ type: 'auth', token: token }))
      }
      ws.onmessage = handleWsMessage
      ws.onclose = function() {
        wsReady = false
        stopUsagePoll()
        updateInputState()
        if (shouldReconnect) scheduleReconnect()
      }
      ws.onerror = function() {
        wsReady = false
        stopUsagePoll()
        updateInputState()
        setStatus('Connection error — reconnecting...')
      }
    }

    function scheduleReconnect() {
      if (reconnectTimer) return
      setStatus('Disconnected — reconnecting in ' + Math.round(reconnectDelay / 1000) + 's')
      reconnectTimer = setTimeout(function() {
        reconnectTimer = null
        reconnectDelay = Math.min(reconnectDelay * 2, 10000)
        connectWs()
      }, reconnectDelay)
    }

    function handleWsMessage(e) {
      var msg = JSON.parse(e.data)
      if (msg.type === 'auth-ok') {
        wsReady = true
        reconnectDelay = 1000
        updateInputState()
        if (activeTabId) {
          fitAddon.fit()
          sendWs({ type: 'take-tab', tabId: activeTabId, cols: term.cols, rows: term.rows })
          setStatus('Taking tab...')
          startUsagePoll()
        } else {
          sendWs({ type: 'list-tabs' })
        }
      } else if (msg.type === 'auth-fail') {
        shouldReconnect = false
        setStatus('Auth failed — check the URL and token')
      } else if (msg.type === 'tabs') {
        var available = msg.tabs.filter(function(t) { return !t.locked })
        var chosen = available[0] || msg.tabs[0]
        if (!chosen) { setStatus('No sessions available'); return }
        activeTabId = chosen.tabId
        fitAddon.fit()
        sendWs({ type: 'take-tab', tabId: activeTabId, cols: term.cols, rows: term.rows })
        setStatus('Connected: ' + (chosen.toolName || chosen.tabId))
        startUsagePoll()
      } else if (msg.type === 'tab-taken') {
        setStatus('Connected: ' + (msg.toolName || msg.tabId))
        startUsagePoll()
      } else if (msg.type === 'output') {
        term.write(msg.data)
      } else if (msg.type === 'error') {
        setStatus('Error: ' + msg.message)
      } else if (msg.type === 'tab-closed') {
        if (msg.tabId === activeTabId) setStatus('Session closed')
      }
    }

    // Desktop physical keyboard still works via xterm.onData
    term.onData(function(data) { sk(data) })

    // Refit terminal and notify server when visible area changes.
    // visualViewport tracks the real visible area on mobile (accounts for virtual keyboard).
    function doResize() {
      fitAddon.fit()
      if (!activeTabId) return
      sendWs({ type: 'resize', tabId: activeTabId, cols: term.cols, rows: term.rows })
    }
    function applyViewport() {
      var h = window.visualViewport ? window.visualViewport.height : window.innerHeight
      document.body.style.height = h + 'px'
      doResize()
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', applyViewport)
      window.visualViewport.addEventListener('scroll', applyViewport)
    } else {
      window.addEventListener('resize', applyViewport)
    }
    new ResizeObserver(doResize).observe(document.getElementById('terminal'))
    applyViewport()

    document.body.classList.add('size-' + (btnConfig.size || 'medium'))
    renderButtonRows()
    connectWs()
  </script>
</body>
</html>`
}
