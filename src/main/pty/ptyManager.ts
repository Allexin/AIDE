import * as nodePty from 'node-pty'
import { tabActivity } from './tabActivity'
import { BrowserWindow } from 'electron'
import { join } from 'path'
import { appendFileSync } from 'fs'
import type { CliTool, LaunchAdditions, LaunchMcpServer } from './cliTools/types'
import { assertToolAllowedInProject, ToolIsolationError, getToolById, getDefaultTool } from './cliTools/registry'
import { cliLog } from './cliTools/cliLogger'
import { getHookServer } from '../hooks/hookServer'
import type { HookBinding } from '../hooks/hookServer'
import {
  defaultShell,
  ensurePosixLocalBinInPath,
  waitForPosixShellPathHydration,
  type EnsurePosixLocalBinOptions
} from '../platform'
import { getDefaultToolId, type SavedSessionEntry } from '../config/appState'
import { getAppConfig } from '../config/appConfig'
import {
  applyIsolationEnvOverrides,
  buildBaseIsolationEnv,
  ensureIsolationDirectories,
  redactProjectPathForDiagnostics,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import {
  isProjectIsolationSwitching,
  PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE
} from '../config/projectIsolationSwitchState'
import { logEvent, countPtyData } from '../diagnostics'
import { getProjectUserPath } from '../config/projectUserData'
import {
  PASTE_ECHO_TIMEOUT_MS,
  deliverBracketedPaste,
  normalizeNewlines,
  shouldSpillToFile,
  spillTextToFile
} from './pasteDelivery'


export interface SessionTabInfo {
  tabId: string
  sessionId: string | null
  title?: string
  toolId: string
  toolName: string
}

export interface StartupTerminalOptions {
  noRestore?: boolean
  toolId?: string
}

interface PtyTab extends SessionTabInfo {
  pty: nodePty.IPty
  tool: CliTool
  exited?: boolean
  exitPromise: Promise<void>
}

interface HealthCheck {
  buf: string
  startTime: number
  resolved: boolean
  silent: boolean
  onResult: ((result: StartupResult) => void) | null
}

/** 'unknown': the CLI gave neither a ready nor a dead signal in time. */
type StartupResult = 'ok' | 'dead' | 'unknown'

/** Safety limits on event waits — never a guess that the event has happened. */
const READY_TIMEOUT_MS = 15000
const EXIT_TIMEOUT_MS = 5000

/** Fixed-window IPC coalescing for outgoing `terminal:data` chunks per tab. */
export const PTY_DATA_FLUSH_MS = 8
export const PTY_DATA_FLUSH_MAX_BYTES = 64 * 1024

let tabIdCounter = 0
function nextTabId(): string {
  return `tab-${++tabIdCounter}`
}

/** The MCP servers AIDE gives a CLI tab at launch; set by the AIDE MCP server once it runs. */
let launchMcpProvider: ((tool: CliTool, tabId: string, projectPath: string) => LaunchMcpServer[]) | null = null

export function setLaunchMcpProvider(provider: typeof launchMcpProvider): void {
  launchMcpProvider = provider
}

/** Build the environment passed to `node-pty` for a terminal tab launch. */
export function buildPtyLaunchEnv(
  baseEnv: NodeJS.ProcessEnv,
  tabId: string,
  projectPath: string,
  toolEnv?: Record<string, string>,
  launchEnv?: Record<string, string>,
  platformOpts?: EnsurePosixLocalBinOptions,
  isolationCtx?: ProjectIsolationContext | null,
  toolIsolationEnv?: Record<string, string | undefined>
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value
  }
  // Lets the pipeline MCP shim, started by the agent in this tab, identify the tab.
  env.AIDE_TAB_ID = tabId
  // AIDE's own PWD (inherited from whatever started it) would win over the PTY's cwd
  // for CLIs that read PWD, such as OpenCode; PowerShell does not set it.
  env.PWD = projectPath
  const platform = platformOpts?.platform ?? process.platform
  if (isolationCtx?.isolated) {
    Object.assign(env, buildBaseIsolationEnv(isolationCtx, platform))
    // Redirect POSIX interactive shell history inside `.aide/users/<userHash>/`
    // (bash/zsh honor `HISTFILE`; fish honors `fish_private_mode=1`).
    if (isolationCtx.shellHistoryPath) {
      env.HISTFILE = isolationCtx.shellHistoryPath
    }
    env.fish_private_mode = '1'
  }
  if (toolEnv) Object.assign(env, toolEnv)
  if (isolationCtx?.isolated && toolIsolationEnv) {
    applyIsolationEnvOverrides(env, toolIsolationEnv)
  }
  if (launchEnv) Object.assign(env, launchEnv)
  const resolved = ensurePosixLocalBinInPath(env, platformOpts)
  if (platform !== 'win32') {
    resolved.AIDE_PTY_PATH = resolved.PATH
  }
  return resolved
}

export class PtyManager {
  private tabs = new Map<string, PtyTab>()
  private readonly win: BrowserWindow
  private readonly projectPath: string
  private startupOptions: StartupTerminalOptions
  private readonly globalProjectStateEnabled: boolean
  private isolationCtx: ProjectIsolationContext
  private activatedTools: string[] = []
  private switchingLocked = false
  private disposing = false
  private spawnGeneration = 0

  private titleBufs = new Map<string, string>()
  private healthChecks = new Map<string, HealthCheck>()
  private toolWatchers = new Map<string, () => void>()
  private sessionAssignQueue: Promise<void> = Promise.resolve()
  private titleCache = new Map<string, string>()
  private prevTitleCache = new Map<string, string>()
  private outputListeners = new Map<string, Set<(data: string) => void>>()
  private submitQueues = new Map<string, Promise<void>>()
  private pendingData = new Map<string, string>()
  private pendingDataTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Last transcript_path a hook bound for a tab — used to rebind only on change. */
  private hookBoundPath = new Map<string, string>()
  /** Closed/killed PTYs whose `onExit` has not yet fired, retained so retries never
   *  treat a still-running CLI process as exited after a timeout. */
  private pendingExits = new Map<string, Promise<void>>()

  onSessionAssigned?: (
    tabId: string,
    sessionId: string,
    tool: CliTool,
    transcriptPath?: string | null
  ) => void
  onTabClosed?: (tabId: string) => void
  rawLogEnabled = false

  constructor(
    win: BrowserWindow,
    projectPath: string,
    startupOptions: StartupTerminalOptions = {},
    globalProjectStateEnabled = true,
    isolationCtx?: ProjectIsolationContext
  ) {
    this.win = win
    this.projectPath = projectPath
    this.startupOptions = startupOptions
    this.globalProjectStateEnabled = globalProjectStateEnabled
    this.isolationCtx = isolationCtx ?? resolveProjectIsolationContext(projectPath)
  }

  consumeStartupOptions(): StartupTerminalOptions {
    const options = this.startupOptions
    this.startupOptions = {}
    return options
  }

  isGlobalProjectStateEnabled(): boolean {
    return this.globalProjectStateEnabled
  }

  isIsolated(): boolean {
    return this.isolationCtx.isolated
  }

  getIsolationContext(): ProjectIsolationContext {
    return this.isolationCtx
  }

  setIsolationContext(ctx: ProjectIsolationContext): void {
    this.isolationCtx = ctx
  }

  /** Lock or unlock external tab creation during a project isolation mode switch.
   *  Locking advances `spawnGeneration` so any in-flight async launch aborts before spawning. */
  setSwitchingLocked(locked: boolean): void {
    this.switchingLocked = locked
    if (locked) {
      this.spawnGeneration += 1
    }
  }

  private assertCanSpawn(bypassSwitchLock = false): void {
    if (this.disposing) {
      throw new Error(PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE)
    }
    if (!bypassSwitchLock && (this.switchingLocked || isProjectIsolationSwitching(this.projectPath))) {
      throw new Error(PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE)
    }
  }

  private assertLaunchStillValid(generation: number, bypassSwitchLock = false): void {
    this.assertCanSpawn(bypassSwitchLock)
    if (this.spawnGeneration !== generation) {
      throw new Error(PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE)
    }
  }

  private debugLog(msg: string): void {
    try {
      const dbg = getProjectUserPath(this.projectPath, 'session-debug.log')
      appendFileSync(dbg, `${new Date().toISOString()} ${msg}\n`)
    } catch {}
  }

  async createInitialTabs(
    selectedSessions: SavedSessionEntry[] = [],
    newToolId: string | undefined,
    activatedTools: string[] = [],
    options?: { bypassSwitchLock?: boolean }
  ): Promise<{ tabs: SessionTabInfo[]; activeSessionId: string | null }> {
    const bypass = Boolean(options?.bypassSwitchLock)
    this.assertCanSpawn(bypass)
    const gen = this.spawnGeneration
    await waitForPosixShellPathHydration()
    this.assertLaunchStillValid(gen, bypass)
    this.activatedTools = activatedTools
    const restorable = selectedSessions.filter((entry) => !!entry.sessionId)
    if (restorable.length > 0) {
      this.debugLog(`=== USER RESTORE: ${restorable.length} selected ===`)
      for (const entry of restorable) this.debugLog(`  selected: ${entry.sessionId} "${entry.title}" tool=${entry.toolId}`)

      const valid = restorable.filter((entry) => {
        const tool = getToolById(entry.toolId)
        if (!tool) return false
        if (tool.id !== 'plain-shell' && !activatedTools.includes(tool.id)) return false
        return assertToolAllowedInProject(tool, this.isolationCtx.isolated).allowed
      })
      if (valid.length > 0) {
        const tabInfos: SessionTabInfo[] = []
        const restoreTabIds: string[] = []

        const toolsPrepared = new Set<string>()
        for (const entry of valid) {
          const tool = getToolById(entry.toolId)!
          if (!toolsPrepared.has(tool.id)) {
            toolsPrepared.add(tool.id)
            await tool.prepareProject?.(this.projectPath, this.isolationCtx)
            this.assertLaunchStillValid(gen, bypass)
          }
        }

        for (const entry of valid) {
          this.assertLaunchStillValid(gen, bypass)
          const tool = getToolById(entry.toolId)!
          try {
            const info = this.spawnResumeTab(entry.sessionId!, true, tool, bypass)
            this.debugLog(`  spawned ${info.tabId} for session ${entry.sessionId}`)
            tabInfos.push({ ...info, title: entry.title })
            restoreTabIds.push(info.tabId)
          } catch (err) {
            if (!this.isolationCtx.isolated) throw err
            const message = err instanceof Error ? err.message : String(err)
            cliLog('PTY', `${tool.name}: failed to restore session ${entry.sessionId}: ${message}`)
            logEvent(
              'pty-restore-launch-failed',
              {
                toolId: tool.id,
                isolated: true,
                cwd: redactProjectPathForDiagnostics(this.projectPath, true)
              },
              'warn'
            )
          }
        }

        if (tabInfos.length > 0) {
          this.handleRestoreDeadSessions(restoreTabIds, activatedTools)
          return { tabs: tabInfos, activeSessionId: tabInfos[0].sessionId }
        }
      }
    }

    const defaultTool = this.resolveInitialTool(newToolId, activatedTools)
    await defaultTool.prepareProject?.(this.projectPath, this.isolationCtx)
    this.assertLaunchStillValid(gen, bypass)
    try {
      const info = this.spawnNewSessionTab(defaultTool, bypass)
      return { tabs: [info], activeSessionId: null }
    } catch (err) {
      if (!this.isolationCtx.isolated) throw err
      const message = err instanceof Error ? err.message : String(err)
      cliLog('PTY', `${defaultTool.name}: failed to launch initial tab: ${message}`)
      logEvent(
        'pty-initial-launch-failed',
        {
          toolId: defaultTool.id,
          isolated: true,
          cwd: redactProjectPathForDiagnostics(this.projectPath, true)
        },
        'warn'
      )
      const fallback = getToolById('plain-shell')
      if (defaultTool.id !== 'plain-shell' && fallback) {
        await fallback.prepareProject?.(this.projectPath, this.isolationCtx)
        this.assertLaunchStillValid(gen, bypass)
        const info = this.spawnNewSessionTab(fallback, bypass)
        return { tabs: [info], activeSessionId: null }
      }
      throw err
    }
  }

  private resolveInitialTool(toolId: string | undefined, activatedTools: string[]): CliTool {
    if (toolId) {
      const tool = getToolById(toolId)
      if (tool) {
        const check = assertToolAllowedInProject(tool, this.isolationCtx.isolated)
        if (check.allowed) return tool
        cliLog('startup', `${check.reason} Falling back to the first supported CLI or plain-shell.`)
      } else {
        cliLog('startup', `Unknown CLI tool id "${toolId}". Falling back to the default CLI.`)
      }
    }
    return getDefaultTool(activatedTools, getDefaultToolId(), this.isolationCtx.isolated)
  }

  private resolveExplicitOrDefaultTool(toolId: string | undefined, activatedTools: string[]): CliTool {
    if (toolId) {
      const tool = getToolById(toolId)
      if (tool) {
        const check = assertToolAllowedInProject(tool, this.isolationCtx.isolated)
        if (!check.allowed) throw new ToolIsolationError(check.reason)
        return tool
      }
    }
    const fallback = getDefaultTool(activatedTools, getDefaultToolId(), this.isolationCtx.isolated)
    const check = assertToolAllowedInProject(fallback, this.isolationCtx.isolated)
    if (!check.allowed) throw new ToolIsolationError(check.reason)
    return fallback
  }

  private handleRestoreDeadSessions(tabIds: string[], activatedTools: string[]): void {
    const pending = new Set(tabIds)
    const dead = new Set<string>()
    const generation = this.spawnGeneration

    const check = (): void => {
      if (pending.size > 0) return
      if (this.disposing || this.switchingLocked || this.spawnGeneration !== generation) return

      for (const tabId of dead) {
        this.closeTab(tabId)
        this.send('terminal:tab-closed', { tabId })
      }

      if (dead.size === tabIds.length) {
        const defaultTool = getDefaultTool(activatedTools, getDefaultToolId(), this.isolationCtx.isolated)
        if (!this.isolationCtx.isolated) {
          const info = this.spawnNewSessionTab(defaultTool)
          this.send('terminal:new-tab', { tabId: info.tabId, sessionId: info.sessionId, toolId: info.toolId, toolName: info.toolName })
          return
        }
        let info: SessionTabInfo | null = null
        try {
          info = this.spawnNewSessionTab(defaultTool)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          cliLog('PTY', `${defaultTool.name}: fallback launch after dead restore failed: ${message}`)
          logEvent(
            'pty-restore-fallback-failed',
            {
              toolId: defaultTool.id,
              isolated: true,
              cwd: redactProjectPathForDiagnostics(this.projectPath, true)
            },
            'warn'
          )
          const plainShell = getToolById('plain-shell')
          if (defaultTool.id !== 'plain-shell' && plainShell) {
            try {
              info = this.spawnNewSessionTab(plainShell)
            } catch (fallbackErr) {
              const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
              cliLog('PTY', `Plain Shell: fallback launch failed: ${fbMsg}`)
              logEvent(
                'pty-restore-fallback-failed',
                {
                  toolId: 'plain-shell',
                  isolated: true,
                  cwd: redactProjectPathForDiagnostics(this.projectPath, true)
                },
                'warn'
              )
            }
          }
        }
        if (info) {
          this.send('terminal:new-tab', { tabId: info.tabId, sessionId: info.sessionId, toolId: info.toolId, toolName: info.toolName })
        }
      }
    }

    for (const tabId of tabIds) {
      const hc = this.healthChecks.get(tabId)
      if (!hc) {
        pending.delete(tabId)
        continue
      }

      const origOnResult = hc.onResult
      hc.onResult = (result) => {
        origOnResult?.(result)
        pending.delete(tabId)
        if (result === 'dead') dead.add(tabId)
        check()
      }
    }

    check()
  }

  async createNewSessionTab(toolId?: string, activatedTools: string[] = []): Promise<SessionTabInfo> {
    this.assertCanSpawn()
    const gen = this.spawnGeneration
    await waitForPosixShellPathHydration()
    this.assertLaunchStillValid(gen)
    const tool = this.resolveExplicitOrDefaultTool(toolId, activatedTools)
    await tool.prepareProject?.(this.projectPath, this.isolationCtx)
    this.assertLaunchStillValid(gen)
    return this.spawnNewSessionTab(tool)
  }

  async resumeSessionTab(sessionId: string, toolId?: string, activatedTools: string[] = []): Promise<SessionTabInfo> {
    this.assertCanSpawn()
    const gen = this.spawnGeneration
    await waitForPosixShellPathHydration()
    this.assertLaunchStillValid(gen)
    const tool = this.resolveExplicitOrDefaultTool(toolId, activatedTools)
    await tool.prepareProject?.(this.projectPath, this.isolationCtx)
    this.assertLaunchStillValid(gen)
    return this.spawnResumeTab(sessionId, false, tool)
  }

  async createNewSessionWithPrompt(prompt: string, toolId?: string, activatedTools: string[] = []): Promise<SessionTabInfo> {
    this.assertCanSpawn()
    const gen = this.spawnGeneration
    await waitForPosixShellPathHydration()
    this.assertLaunchStillValid(gen)
    const tool = this.resolveExplicitOrDefaultTool(toolId, activatedTools)
    await tool.prepareProject?.(this.projectPath, this.isolationCtx)
    this.assertLaunchStillValid(gen)
    const tabInfo = this.spawnNewSessionTab(tool)

    this.waitForReady(tabInfo.tabId).then((result) => {
      if (!this.tabs.has(tabInfo.tabId)) return
      if (result === 'ok') {
        void this.submitPastedInput(tabInfo.tabId, prompt, { flattenSingleLine: true })
      } else if (result === 'unknown') {
        cliLog('startup', `${tool.name} did not report ready within ${READY_TIMEOUT_MS / 1000}s; the prompt was not sent.`)
      }
    })

    return tabInfo
  }

  getProjectPath(): string {
    return this.projectPath
  }

  getTabTool(tabId: string): CliTool | null {
    return this.tabs.get(tabId)?.tool ?? null
  }

  isTabReady(tabId: string): boolean {
    if (!this.tabs.has(tabId)) return false
    return !this.healthChecks.has(tabId)
  }

  getTabs(): SessionTabInfo[] {
    return Array.from(this.tabs.values()).map((t) => ({
      tabId: t.tabId,
      sessionId: t.sessionId,
      toolId: t.toolId,
      toolName: t.toolName,
      title: this.titleCache.get(t.tabId)
    }))
  }

  write(tabId: string, data: string): void {
    try {
      this.tabs.get(tabId)?.pty.write(data)
    } catch {}
  }

  /** Bracketed-paste text into the CLI (spilling oversized payloads to a file first)
   *  and submit once PTY output settles after `\x1b[201~`. Serialized per tab so
   *  concurrent injections never interleave their paste frames. */
  private async submitPastedInput(
    tabId: string,
    rawText: string,
    options?: { flattenSingleLine?: boolean }
  ): Promise<void> {
    const prev = this.submitQueues.get(tabId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(() => this.runPastedInput(tabId, rawText, options))
    this.submitQueues.set(tabId, run)
    try {
      await run
    } finally {
      if (this.submitQueues.get(tabId) === run) {
        this.submitQueues.delete(tabId)
      }
    }
  }

  private async runPastedInput(
    tabId: string,
    rawText: string,
    options?: { flattenSingleLine?: boolean }
  ): Promise<void> {
    const tab = this.tabs.get(tabId)
    if (!tab) return

    const normalized = normalizeNewlines(rawText).trim()
    if (!normalized) return

    let payload = normalized
    if (shouldSpillToFile(normalized)) {
      const spilled = spillTextToFile(this.projectPath, normalized, {
        onError: (err) => {
          logEvent(
            'pty-paste-spill-failed',
            { tabId, message: err instanceof Error ? err.message : String(err) },
            'warn'
          )
        }
      })
      if (spilled) {
        payload = spilled.referenceText
      }
    } else if (options?.flattenSingleLine) {
      payload = normalized.replace(/\n+/g, ' ').trim()
    }

    tabActivity.markBusy(tabId)
    const res = await deliverBracketedPaste(
      {
        write: (chunk) => {
          try { this.tabs.get(tabId)?.pty.write(chunk) } catch {}
        },
        subscribeOutput: (cb) => this.subscribeToOutput(tabId, cb),
        isAlive: () => this.tabs.has(tabId),
        submitSequence: tab.tool.interactiveSubmitSequence?.() ?? '\r',
        postPasteSubmitDelayMs: tab.tool.postPasteSubmitDelayMs?.()
      },
      payload
    )
    if (res.timedOut) {
      cliLog('startup', `${tab.toolName} did not render the pasted prompt within ${PASTE_ECHO_TIMEOUT_MS / 1000}s; submitting anyway.`)
    }
  }

  resize(tabId: string, cols: number, rows: number): void {
    try {
      if (cols > 0 && rows > 0) {
        this.tabs.get(tabId)?.pty.resize(cols, rows)
      }
    } catch {}
  }

  closeTab(tabId: string): void {
    const tab = this.tabs.get(tabId)
    if (!tab) return
    if (!tab.exited) {
      this.pendingExits.set(tabId, tab.exitPromise)
    }
    tab.tool.deregisterTab?.(tabId)
    this.unwireHooks(tabId)
    this.titleBufs.delete(tabId)
    this.titleCache.delete(tabId)
    this.prevTitleCache.delete(tabId)
    this.healthChecks.delete(tabId)
    this.outputListeners.delete(tabId)
    this.submitQueues.delete(tabId)
    this.clearPendingTerminalData(tabId)
    tabActivity.forget(tabId)
    try {
      tab.pty.kill()
    } catch {}
    this.tabs.delete(tabId)
    this.onTabClosed?.(tabId)
  }

  private waitForExitWithTimeout(exitPromise: Promise<void>, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(false)
      }, timeoutMs)
      void exitPromise.then(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  /** Close a tab and resolve once its process has exited — a CLI refuses to resume a session
   *  that is still running. Resolves false if the process outlives the timeout; the unresolved
   *  exit remains tracked in `pendingExits` until `pty.onExit` actually fires. */
  private closeTabAndWaitExit(tabId: string, timeoutMs = EXIT_TIMEOUT_MS): Promise<boolean> {
    const tab = this.tabs.get(tabId)
    if (!tab) {
      const pending = this.pendingExits.get(tabId)
      return pending ? this.waitForExitWithTimeout(pending, timeoutMs) : Promise.resolve(true)
    }
    if (tab.exited) {
      this.closeTab(tabId)
      return Promise.resolve(true)
    }
    const exitPromise = tab.exitPromise
    this.closeTab(tabId)
    return this.waitForExitWithTimeout(exitPromise, timeoutMs)
  }

  /** Restart the tool's tabs the way a user would — close the tab, then open its session again —
   *  leaving other tools' tabs untouched. The renderer is told about the replacement before the
   *  old tab goes, because it never drops its last tab. */
  async restartToolTabs(toolId: string): Promise<Array<{ oldTabId: string; newTabId: string }>> {
    this.assertCanSpawn()
    const gen = this.spawnGeneration
    await waitForPosixShellPathHydration()
    this.assertLaunchStillValid(gen)
    const old = [...this.tabs.values()].filter((t) => t.tool.id === toolId)
    if (old.length === 0) return []

    const tool = old[0].tool
    await tool.prepareProject?.(this.projectPath, this.isolationCtx)
    this.assertLaunchStillValid(gen)

    const replaced: Array<{ oldTabId: string; newTabId: string }> = []
    for (const tab of old) {
      this.assertLaunchStillValid(gen)
      const title = this.titleCache.get(tab.tabId)
      if (!(await this.closeTabAndWaitExit(tab.tabId))) {
        logEvent('pty-restart-exit-timeout', { tabId: tab.tabId, toolId }, 'warn')
      }
      this.assertLaunchStillValid(gen)
      const info = tab.sessionId
        ? this.spawnResumeTab(tab.sessionId, false, tool)
        : this.spawnNewSessionTab(tool)
      this.send('terminal:new-tab', { ...info, title })
      this.send('terminal:tab-closed', { tabId: tab.tabId })
      replaced.push({ oldTabId: tab.tabId, newTabId: info.tabId })
    }
    return replaced
  }

  /** Submit a message to a tab's CLI once it reports ready; false if it never did. */
  async submitWhenReady(tabId: string, text: string): Promise<boolean> {
    if ((await this.waitForReady(tabId)) !== 'ok' || !this.tabs.has(tabId)) return false
    await this.submitPastedInput(tabId, text, { flattenSingleLine: true })
    return this.tabs.has(tabId)
  }

  /** Paste a multi-line message into a tab's CLI and submit it (the file viewer's Send); false when the tab is gone. */
  async submitText(tabId: string, text: string): Promise<boolean> {
    if (!this.tabs.has(tabId)) return false
    await this.submitPastedInput(tabId, text)
    return this.tabs.has(tabId)
  }

  subscribeToOutput(tabId: string, cb: (data: string) => void): () => void {
    let set = this.outputListeners.get(tabId)
    if (!set) { set = new Set(); this.outputListeners.set(tabId, set) }
    set.add(cb)
    return () => { this.outputListeners.get(tabId)?.delete(cb) }
  }

  /** Number of open tabs that use the given tool. */
  countToolTabs(toolId: string): number {
    return [...this.tabs.values()].filter((t) => t.tool.id === toolId).length
  }

  /** Stop all session watchers, close every open tab, and await each PTY exit
   *  (including any still-lingering exits from an earlier timed-out disposal)
   *  so OS handles (such as SQLite WAL locks on Windows) release before cleanup.
   *  Rejects concurrent tab spawns while awaiting exits so no unmanaged PTY can
   *  slip in. Resolves true only when every PTY has actually exited within `timeoutMs`. */
  async disposeAllAndWaitExit(timeoutMs = EXIT_TIMEOUT_MS): Promise<boolean> {
    this.disposing = true
    this.spawnGeneration += 1
    try {
      for (const unsub of this.toolWatchers.values()) unsub()
      this.toolWatchers.clear()
      let allExited = true
      const waited = new Set<Promise<void>>()
      while (this.tabs.size > 0) {
        const tabIds = [...this.tabs.keys()]
        for (const tabId of tabIds) {
          const tab = this.tabs.get(tabId)
          if (tab) waited.add(tab.exitPromise)
        }
        const results = await Promise.all(
          tabIds.map((tabId) => this.closeTabAndWaitExit(tabId, timeoutMs))
        )
        if (!results.every(Boolean)) allExited = false
      }
      const lingering = [...this.pendingExits.values()].filter((p) => !waited.has(p))
      if (lingering.length > 0) {
        const results = await Promise.all(
          lingering.map((p) => this.waitForExitWithTimeout(p, timeoutMs))
        )
        if (!results.every(Boolean)) allExited = false
      }
      this.titleBufs.clear()
      this.titleCache.clear()
      this.prevTitleCache.clear()
      this.healthChecks.clear()
      this.outputListeners.clear()
      this.submitQueues.clear()
      this.clearAllPendingTerminalData()
      this.hookBoundPath.clear()
      return allExited && this.pendingExits.size === 0
    } finally {
      this.disposing = false
    }
  }

  disposeAll(): void {
    for (const unsub of this.toolWatchers.values()) unsub()
    this.toolWatchers.clear()
    for (const tab of this.tabs.values()) {
      if (!tab.exited) {
        this.pendingExits.set(tab.tabId, tab.exitPromise)
      }
      tab.tool.deregisterTab?.(tab.tabId)
      this.unwireHooks(tab.tabId)
      this.titleBufs.delete(tab.tabId)
      this.prevTitleCache.delete(tab.tabId)
      this.healthChecks.delete(tab.tabId)
      tabActivity.forget(tab.tabId)
      try {
        tab.pty.kill()
      } catch {}
    }
    this.tabs.clear()
    this.titleCache.clear()
    this.outputListeners.clear()
    this.submitQueues.clear()
    this.clearAllPendingTerminalData()
  }

  getActiveSessions(): { tabId: string; sessionId: string | null; title: string; toolId: string }[] {
    return Array.from(this.tabs.values()).map((t) => ({
      tabId: t.tabId,
      sessionId: t.sessionId,
      title: this.titleCache.get(t.tabId) ?? t.tool.name,
      toolId: t.tool.id
    }))
  }

  private ensureToolWatcher(tool: CliTool): void {
    if (this.toolWatchers.has(tool.id)) return
    const unsub = tool.watchForNewSessions(
      this.projectPath,
      (session) => {
        this.sessionAssignQueue = this.sessionAssignQueue.then(() =>
          this.assignNewSession(session.sessionId, tool)
        )
      },
      this.isolationCtx
    )
    this.toolWatchers.set(tool.id, unsub)
  }

  private async assignNewSession(sessionId: string, tool: CliTool): Promise<void> {
    // Only consider tabs belonging to this specific tool
    const tabsArr = Array.from(this.tabs.values()).filter((t) => t.tool.id === tool.id)
    if (tabsArr.length === 0) return

    // If a tab already owns this session (typically via fast hook binding before
    // the filesystem/SQLite watcher catches up), never assign it a second time to
    // another waiting tab.
    if (tabsArr.some((t) => t.sessionId === sessionId)) return

    // Fast path: if exactly one tab has no session yet, assign to it directly.
    // This avoids relying on WMI process-tree queries which can lag by 1-2 s on
    // Windows, causing the new session to be misassigned to a tab that already
    // has a session but whose claude.exe happens to be the only one visible.
    const waitingTabs = tabsArr.filter((t) => t.sessionId === null)
    if (waitingTabs.length === 1) {
      const tab = waitingTabs[0]
      this.debugLog(`assignNewSession: ${sessionId} → ${tab.tabId} (sole waiting tab)`)
      tab.sessionId = sessionId
      this.send('terminal:tab-session-id', { tabId: tab.tabId, sessionId })
      this.onSessionAssigned?.(tab.tabId, sessionId, tab.tool)
      return
    }

    // Ambiguous case (0 or >1 waiting tabs): deterministic binding is handled by
    // Claude Code hooks (handleHookBinding), which carry the authoritative
    // tabId + transcript_path. We no longer walk the process tree here — that
    // heuristic mis-assigned under concurrency and was Windows-only.
    this.debugLog(`assignNewSession: ${sessionId} — deferring to hook binding (${waitingTabs.length} waiting tabs)`)
  }

  /** Authoritative binding from a CLI hook. Rebinds only when the session or
   *  transcript actually changes (so a same-session Stop is a no-op). Also
   *  forwards the payload to `tool.onHookEvent` when implemented. */
  private handleHookBinding(b: HookBinding): string | void {
    const tab = this.tabs.get(b.tabId)
    if (!tab) return

    // Let the tool process the payload first (and normalize any tool-specific
    // transcript_path quirks before ThinkingWatcher binds to it).
    const reply = tab.tool.onHookEvent?.(b)

    if (b.sessionId) {
      const prevPath = this.hookBoundPath.get(b.tabId)
      const changed = tab.sessionId !== b.sessionId || prevPath !== (b.transcriptPath ?? undefined)
      if (changed) {
        if (tab.sessionId !== b.sessionId) {
          tab.sessionId = b.sessionId
          this.send('terminal:tab-session-id', { tabId: b.tabId, sessionId: b.sessionId })
        }
        if (b.transcriptPath) this.hookBoundPath.set(b.tabId, b.transcriptPath)
        this.debugLog(`hook bind: ${b.event} ${b.tabId} → ${b.sessionId} @ ${b.transcriptPath ?? '?'}`)
        this.onSessionAssigned?.(b.tabId, b.sessionId, tab.tool, b.transcriptPath)
      }
    }

    return reply
  }

  /** Register a tab with the hook server and ask the tool what to add to its launch:
   *  the hook wiring (e.g. ` --settings "<file>"`) and the MCP servers AIDE gives it. */
  private prepareLaunch(tabId: string, tool: CliTool): LaunchAdditions {
    if (!tool.prepareLaunch) return {}
    const hs = getHookServer()
    const hook = hs && hs.getPort() !== 0 ? { port: hs.getPort(), token: hs.getToken() } : null
    if (hs && hook) hs.register(tabId, (b) => this.handleHookBinding(b))
    const mcpServers = launchMcpProvider?.(tool, tabId, this.projectPath) ?? []
    try {
      return tool.prepareLaunch({
        tabId,
        projectPath: this.projectPath,
        hook,
        mcpServers,
        isolation: this.isolationCtx
      })
    } catch (err) {
      cliLog('PTY', `${tool.name}: preparing the launch of ${tabId} failed: ${err instanceof Error ? err.message : String(err)}`)
      if (this.isolationCtx.isolated) {
        this.unwireHooks(tabId)
        throw err
      }
      return {}
    }
  }

  private unwireHooks(tabId: string): void {
    getHookServer()?.unregister(tabId)
    this.hookBoundPath.delete(tabId)
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private rollbackFailedTabSpawn(tabId: string, tool: CliTool, pty?: nodePty.IPty): void {
    const tab = this.tabs.get(tabId)
    const targetPty = tab?.pty ?? pty
    this.tabs.delete(tabId)
    this.healthChecks.delete(tabId)
    this.titleBufs.delete(tabId)
    this.titleCache.delete(tabId)
    this.prevTitleCache.delete(tabId)
    this.outputListeners.delete(tabId)
    this.submitQueues.delete(tabId)
    this.clearPendingTerminalData(tabId)
    tabActivity.forget(tabId)
    this.unwireHooks(tabId)
    try {
      tool.deregisterTab?.(tabId)
    } catch {}
    if (targetPty) {
      try {
        targetPty.kill()
      } catch {}
    }
    if (tab) {
      try {
        this.onTabClosed?.(tabId)
      } catch {}
    }
  }

  private spawnNewSessionTab(tool: CliTool, bypassSwitchLock = false): SessionTabInfo {
    this.assertCanSpawn(bypassSwitchLock)
    const tabId = nextTabId()
    const additions = this.prepareLaunch(tabId, tool)
    let pty: nodePty.IPty | undefined
    try {
      const spawned = this.spawnPty(tabId, tool, this.launchCommand(tool, tool.newSessionCommand(), additions), additions.env)
      pty = spawned.pty
      const tab: PtyTab = { tabId, sessionId: null, pty, tool, toolId: tool.id, toolName: tool.name, exitPromise: spawned.exitPromise }
      this.tabs.set(tabId, tab)

      this.ensureToolWatcher(tool)
      this.startHealthCheck(tabId)

      return { tabId, sessionId: null, toolId: tool.id, toolName: tool.name }
    } catch (err) {
      this.rollbackFailedTabSpawn(tabId, tool, pty)
      throw err
    }
  }

  private spawnResumeTab(sessionId: string, silent = false, tool: CliTool, bypassSwitchLock = false): SessionTabInfo {
    this.assertCanSpawn(bypassSwitchLock)
    const tabId = nextTabId()
    const additions = this.prepareLaunch(tabId, tool)
    let pty: nodePty.IPty | undefined
    try {
      const spawned = this.spawnPty(tabId, tool, this.launchCommand(tool, tool.resumeCommand(sessionId), additions), additions.env)
      pty = spawned.pty
      const tab: PtyTab = { tabId, sessionId, pty, tool, toolId: tool.id, toolName: tool.name, exitPromise: spawned.exitPromise }
      this.tabs.set(tabId, tab)

      this.ensureToolWatcher(tool)
      this.onSessionAssigned?.(tabId, sessionId, tool)
      this.startHealthCheck(tabId, silent)

      return { tabId, sessionId, toolId: tool.id, toolName: tool.name }
    } catch (err) {
      this.rollbackFailedTabSpawn(tabId, tool, pty)
      throw err
    }
  }

  private extractTitle(tabId: string, data: string): void {
    if (!this.titleBufs.has(tabId) && !data.includes('\x1b]')) return

    const buf = (this.titleBufs.get(tabId) ?? '') + data

    const m = /\x1b\](?:0|2);([^\x07\x1b]*)\x07/.exec(buf)
           ?? /\x1b\](?:0|2);([^\x1b]*)\x1b\\/.exec(buf)

    if (m?.[1]) {
      const title = m[1].trim()
      if (title) {
        const prev = this.prevTitleCache.get(tabId) ?? null
        if (title === prev) {
          this.titleBufs.delete(tabId)
          return
        }
        const tab = this.tabs.get(tabId)
        this.prevTitleCache.set(tabId, title)
        this.titleCache.set(tabId, title)
        this.send('terminal:tab-title', { tabId, title })
        tab?.tool.detectTitleEvent?.(tabId, prev, title)
      }
      this.titleBufs.delete(tabId)
    } else {
      const oscStart = buf.lastIndexOf('\x1b]')
      if (oscStart !== -1 && buf.length - oscStart < 512) {
        this.titleBufs.set(tabId, buf.slice(oscStart))
      } else {
        this.titleBufs.delete(tabId)
      }
    }
  }

  private enqueueTerminalData(tabId: string, data: string): void {
    if (data.length === 0 || !this.tabs.has(tabId)) return
    const next = (this.pendingData.get(tabId) ?? '') + data
    this.pendingData.set(tabId, next)
    if (next.length >= PTY_DATA_FLUSH_MAX_BYTES) {
      this.flushTerminalData(tabId)
    } else if (!this.pendingDataTimers.has(tabId)) {
      const timer = setTimeout(() => this.flushTerminalData(tabId), PTY_DATA_FLUSH_MS)
      this.pendingDataTimers.set(tabId, timer)
    }
  }

  private flushTerminalData(tabId: string): void {
    const timer = this.pendingDataTimers.get(tabId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.pendingDataTimers.delete(tabId)
    }
    const buffered = this.pendingData.get(tabId)
    if (buffered === undefined) return
    this.pendingData.delete(tabId)
    if (buffered.length > 0) {
      this.send('terminal:data', { tabId, data: buffered })
    }
  }

  private clearPendingTerminalData(tabId: string): void {
    const timer = this.pendingDataTimers.get(tabId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.pendingDataTimers.delete(tabId)
    }
    this.pendingData.delete(tabId)
  }

  private clearAllPendingTerminalData(): void {
    for (const timer of this.pendingDataTimers.values()) {
      clearTimeout(timer)
    }
    this.pendingDataTimers.clear()
    this.pendingData.clear()
  }

  /** The CLI's command line with what AIDE adds to the launch, or undefined for a plain shell. */
  private launchCommand(tool: CliTool, cmd: string, additions: LaunchAdditions): string | undefined {
    if (!cmd) return undefined
    const isolationArgs = this.isolationCtx.isolated
      ? (tool.getIsolationExtraArgs?.(this.isolationCtx) ?? '')
      : ''
    return `${cmd}${isolationArgs}${additions.args ?? ''}`
  }

  private spawnPty(
    tabId: string,
    tool?: CliTool,
    command?: string,
    launchEnv?: Record<string, string>
  ): { pty: nodePty.IPty; exitPromise: Promise<void> } {
    if (this.isolationCtx.isolated) {
      ensureIsolationDirectories(this.isolationCtx)
    }
    const toolIsolationEnv =
      this.isolationCtx.isolated ? tool?.getIsolationEnvOverrides?.(this.isolationCtx) : undefined
    const env = buildPtyLaunchEnv(
      process.env,
      tabId,
      this.projectPath,
      tool?.getEnvOverrides?.(),
      launchEnv,
      undefined,
      this.isolationCtx,
      toolIsolationEnv
    )

    // Register per-tab signal handler so the tool can emit events (e.g. 'completeAndWait')
    tool?.registerSignalHandler?.(tabId, (event) => {
      if (event === 'completeAndWait') tabActivity.markIdle(tabId)
      this.send('terminal:tab-event', { tabId, event })
    })

    const { file: shellFile, args: shellArgs } = defaultShell(
      command,
      this.isolationCtx.isolated ? { shellHistoryPath: this.isolationCtx.shellHistoryPath } : {}
    )
    const pty = nodePty.spawn(shellFile, shellArgs, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: this.projectPath,
      env
    })

    pty.onData((data) => {
      countPtyData(data.length)
      this.feedHealthCheck(tabId, data)
      this.extractTitle(tabId, data)
      tool?.onPtyActivity?.(tabId)
      this.outputListeners.get(tabId)?.forEach((cb) => cb(data))
      this.enqueueTerminalData(tabId, data)
      if (this.rawLogEnabled) {
        const escaped = data.replace(/[^\x20-\x7e\t\n]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
        this.send('cli:log', { channel: `pty-raw[${tabId}]`, message: escaped })
      }
    })
    logEvent('pty-spawn', {
      tabId,
      shell: shellFile,
      cwd: redactProjectPathForDiagnostics(this.projectPath, this.isolationCtx.isolated),
      pid: pty.pid
    })
    let resolveExit!: () => void
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    pty.onExit(({ exitCode, signal }) => {
      this.flushTerminalData(tabId)
      const tab = this.tabs.get(tabId)
      if (tab) tab.exited = true
      this.pendingExits.delete(tabId)
      resolveExit()
      // An exit code or signal here is the difference between "the CLI finished"
      // and "the CLI was killed", which the tab-exited event alone cannot tell.
      logEvent(
        'pty-exit',
        { tabId, pid: pty.pid, exitCode, signal: signal ?? null },
        exitCode === 0 ? 'info' : 'warn'
      )
      this.send('terminal:tab-exited', { tabId })
    })

    return { pty, exitPromise }
  }

  private startHealthCheck(tabId: string, silent = false): void {
    const tab = this.tabs.get(tabId)
    if (!tab?.tool.checkStartupHealth) return
    const hc: HealthCheck = {
      buf: '',
      startTime: Date.now(),
      resolved: false,
      silent,
      onResult: null
    }
    this.healthChecks.set(tabId, hc)
    // No verdict in time is reported as 'unknown' — never as a guessed 'ok'.
    setTimeout(() => {
      if (this.healthChecks.get(tabId) !== hc || hc.resolved) return
      hc.resolved = true
      this.debugLog(`  healthCheck ${tabId}: unknown (no verdict within ${READY_TIMEOUT_MS}ms)`)
      hc.onResult?.('unknown')
      this.healthChecks.delete(tabId)
    }, READY_TIMEOUT_MS)
  }

  private feedHealthCheck(tabId: string, data: string): void {
    const hc = this.healthChecks.get(tabId)
    const tab = this.tabs.get(tabId)
    if (!hc || hc.resolved || !tab?.tool.checkStartupHealth) return

    hc.buf += data
    const elapsed = Date.now() - hc.startTime
    const result = tab.tool.checkStartupHealth(hc.buf)

    if (result === 'pending') return

    hc.resolved = true
    this.debugLog(`  healthCheck ${tabId}: ${result} (elapsed=${elapsed}ms, silent=${hc.silent})`)
    if (result === 'dead') {
      this.debugLog(`  DEAD session: tabId=${tabId} sessionId=${tab?.sessionId} buf_start="${hc.buf.slice(0, 200).replace(/\n/g, '\\n')}"`)
    }
    if (result === 'ok') {
      if (tab.tool.onTabReady) {
        void Promise.resolve(tab.tool.onTabReady({
          tabId,
          projectPath: this.projectPath,
          write: (seq) => { try { this.tabs.get(tabId)?.pty.write(seq) } catch {} },
          subscribeOutput: (cb) => this.subscribeToOutput(tabId, cb),
          hasUserDraft: () => tabActivity.hasUserDraft(tabId),
          isClosed: () => !this.tabs.has(tabId)
        })).catch((err) => {
          cliLog('startup', `${tab.toolName} onTabReady failed for ${tabId}: ${err instanceof Error ? err.message : String(err)}`)
        }).finally(() => {
          this.healthChecks.delete(tabId)
          if (!this.tabs.has(tabId)) {
            hc.onResult?.('dead')
            return
          }
          tabActivity.markIdle(tabId, true)
          this.send('terminal:tab-ready', { tabId })
          hc.onResult?.('ok')
        })
        return
      }
      tabActivity.markIdle(tabId)
      this.send('terminal:tab-ready', { tabId })
    } else if (!hc.silent) {
      this.send('terminal:dead-session', { tabId, sessionId: tab?.sessionId ?? null })
    }
    hc.onResult?.(result)
    this.healthChecks.delete(tabId)
  }

  /** The tab's startup verdict. A tool without a health check has nothing to wait for. */
  private waitForReady(tabId: string): Promise<StartupResult> {
    const hc = this.healthChecks.get(tabId)
    if (!hc) return Promise.resolve('ok')
    return new Promise((resolve) => { hc.onResult = resolve })
  }

  private send(channel: string, data: unknown): void {
    if (!this.win.isDestroyed()) {
      this.win.webContents.send(channel, data)
    }
  }
}
