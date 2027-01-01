import { BrowserWindow, dialog } from 'electron'
import { existsSync, readdirSync, rmdirSync, rmSync } from 'fs'
import { basename, dirname, join } from 'path'
import type { AutopilotState } from '../../shared/plan'
import type { RunStatus } from '../pipeline/engine/types'
import {
  ensureAideGitExclude,
  ensureIsolationDirectories,
  readProjectIsolationFlag,
  redactProjectPathForDiagnostics,
  resolveProjectIsolationContext,
  writeProjectIsolationFlag,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import {
  beginProjectIsolationSwitch,
  bumpProjectIsolationSwitchEpoch
} from '../config/projectIsolationSwitchState'
import type { PtyManager } from '../pty/ptyManager'
import type { ThinkingWatcher } from '../thinking/thinkingWatcher'

export const PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE =
  'Cannot change project isolation mode while a pipeline run, plan autopilot, or subagent is active.'

export const PROJECT_ISOLATION_SWITCH_TIMEOUT_MESSAGE =
  'Timed out waiting for terminal processes to exit. Environment mode was not changed; close running CLI processes and try again.'

export const PROJECT_ISOLATION_SWITCH_CLOSED_MESSAGE =
  'Project window closed while switching environment mode.'

export const ISOLATED_TO_STANDARD_WARNING =
  "Switching to Standard mode will permanently delete all locally stored CLI transcripts, session history, cached state, and local logins/accounts inside this project's .aide/ folder. Your project files, git repository, and plans will not be touched."

export const STANDARD_TO_ISOLATED_WARNING =
  "Switching to Isolated mode creates a clean, self-contained environment inside .aide/. Existing CLI transcripts and sessions will no longer be visible in this project and you will need to sign in again. Existing transcripts will remain in your system's global CLI directories because AIDE cannot cleanly remove individual project entries from third-party CLI databases."

const ACTIVE_PIPELINE_STATUSES: ReadonlySet<RunStatus> = new Set([
  'running',
  'pausing',
  'waiting'
])

const ACTIVE_AUTOPILOT_STATUSES: ReadonlySet<AutopilotState['status']> = new Set([
  'running',
  'deciding'
])

export interface ProjectIsolationBlockerDeps {
  getActivePipelineStatus: (projectPath: string) => RunStatus | null
  getPlanAutopilotStatus: (projectPath: string) => AutopilotState['status'] | null
  getPlanAutopilotWorking: (projectPath: string) => string | null
  hasActiveSubagents: (projectPath: string) => boolean
}

export interface SwitchProjectIsolationDeps {
  blocker: ProjectIsolationBlockerDeps
  editorWin: BrowserWindow
  /** Returns false if `editorWin` closed or no longer owns `projectPath` (e.g. closed/reopened during async waits). */
  isEditorStillActive?: () => boolean
  ptyMgr: Pick<
    PtyManager,
    | 'getTabs'
    | 'disposeAllAndWaitExit'
    | 'setIsolationContext'
    | 'createInitialTabs'
    | 'isGlobalProjectStateEnabled'
    | 'getIsolationContext'
  > & {
    setSwitchingLocked?: (locked: boolean) => void
  }
  thinkingWatcher?: Pick<ThinkingWatcher, 'stopAll'> | null
  getWindowIsolation: (win: BrowserWindow) => ProjectIsolationContext | null
  setWindowIsolation: (win: BrowserWindow, ctx: ProjectIsolationContext) => void
  closeProjectAccountManagerWindow: (projectPath: string) => void
  closeProjectAccountStorage: (projectPath: string) => void
  closeProjectHistoryViewerWindows?: (projectPath: string) => void
  closeProjectSessionPickerWindows?: (editorWin: BrowserWindow) => void
  evictSessionMetaCacheWithoutFlush: (cacheFilePath: string) => void
  removeProjectEntriesFromGlobalCache: (projectPath: string) => number
  removeRecentProject: (projectPath: string) => void
  clearOpenSessions: (projectPath: string) => void
  addRecentProject: (projectPath: string, maxRecent: number) => void
  getMaxRecentProjects: () => number
  getActivatedTools: () => string[]
  registerIsolatedDiagnosticPath: (projectPath: string) => void
  unregisterIsolatedDiagnosticPath: (projectPath: string) => void
  registerPipelineProject: (projectPath: string, options: { isolated: boolean }) => void
  rebuildMenu: () => void
  refreshRemoteProjects?: () => void
  broadcastAccountsChanged?: (iso: ProjectIsolationContext | null) => void
  broadcastSkillsChanged?: () => void
  logEvent?: (
    kind: string,
    data?: Record<string, unknown>,
    level?: 'info' | 'warn' | 'fatal'
  ) => void
  resolveIsolationContext?: (
    projectPath: string,
    opts?: { isolated?: boolean }
  ) => ProjectIsolationContext
  readIsolationFlag?: (projectPath: string) => boolean
  writeIsolationFlag?: (projectPath: string, isolated: boolean) => void
  ensureGitExclude?: (projectPath: string) => void
  ensureIsolationDirs?: (ctx: ProjectIsolationContext) => void
  ptyExitTimeoutMs?: number
}

export type SwitchProjectIsolationResult =
  | { ok: true; isolated: boolean }
  | { ok: false; isolated?: boolean; cancelled?: boolean; error?: string }

/**
 * Returns a clear English error message when switching isolation mode must be
 * refused due to active work in `projectPath`, or `null` when switching is safe.
 */
export function getProjectIsolationSwitchBlocker(
  projectPath: string,
  deps: ProjectIsolationBlockerDeps
): string | null {
  const runStatus = deps.getActivePipelineStatus(projectPath)
  if (runStatus && ACTIVE_PIPELINE_STATUSES.has(runStatus)) {
    return PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE
  }

  const autopilotStatus = deps.getPlanAutopilotStatus(projectPath)
  if (autopilotStatus && ACTIVE_AUTOPILOT_STATUSES.has(autopilotStatus)) {
    return PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE
  }

  if (deps.getPlanAutopilotWorking(projectPath) !== null) {
    return PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE
  }

  if (deps.hasActiveSubagents(projectPath)) {
    return PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE
  }

  return null
}

/**
 * Show the explicit REQ-12 confirmation dialog for switching a project between
 * Standard and Isolated modes. Returns `true` only when the user confirms.
 */
export async function confirmProjectIsolationSwitch(
  parentWin: BrowserWindow | null | undefined,
  targetIsolated: boolean
): Promise<boolean> {
  const options: Electron.MessageBoxOptions = targetIsolated
    ? {
        type: 'warning',
        title: 'Switch to Isolated Mode',
        message: 'Switch this project to Isolated mode?',
        detail: STANDARD_TO_ISOLATED_WARNING,
        buttons: ['Switch to Isolated', 'Cancel'],
        defaultId: 1,
        cancelId: 1
      }
    : {
        type: 'warning',
        title: 'Switch to Standard Mode',
        message: 'Switch this project to Standard mode?',
        detail: ISOLATED_TO_STANDARD_WARNING,
        buttons: ['Delete Local Data & Switch', 'Cancel'],
        defaultId: 1,
        cancelId: 1
      }

  const { response } =
    parentWin && !parentWin.isDestroyed()
      ? await dialog.showMessageBox(parentWin, options)
      : await dialog.showMessageBox(options)

  return response === 0
}

/**
 * Remove all local CLI and isolation artifacts under `<project>/.aide/users/<userHash>/`
 * while preserving user project data (`runs/`, `plans/`, `memory/`, `settings.json`,
 * `toolbar.json`, `scripts/`, `locks/`, project files, `.git/`, and `aide/plans/`).
 */
export function removeIsolatedProjectArtifacts(oldIso: ProjectIsolationContext): void {
  const targets = new Set<string>()
  const addIfNonEmpty = (p: string): void => {
    if (p) targets.add(p)
  }

  addIfNonEmpty(oldIso.homeDir)
  addIfNonEmpty(oldIso.hooksDir)
  addIfNonEmpty(oldIso.headlessDir)
  addIfNonEmpty(oldIso.usageCacheDir)
  addIfNonEmpty(oldIso.openSessionsPath)
  addIfNonEmpty(oldIso.shellHistoryPath)

  if (oldIso.accountsDbPath) {
    targets.add(oldIso.accountsDbPath)
    targets.add(`${oldIso.accountsDbPath}-wal`)
    targets.add(`${oldIso.accountsDbPath}-shm`)
    targets.add(`${oldIso.accountsDbPath}-journal`)
  }
  if (oldIso.sessionMetaCachePath) {
    targets.add(oldIso.sessionMetaCachePath)
    targets.add(`${oldIso.sessionMetaCachePath}.tmp`)
  }

  const userDir = oldIso.homeDir ? dirname(oldIso.homeDir) : ''
  const accountsBase = oldIso.accountsDbPath ? basename(oldIso.accountsDbPath) : 'aide-accounts.db'
  const metaBase = oldIso.sessionMetaCachePath
    ? basename(oldIso.sessionMetaCachePath)
    : 'session-meta-cache.json'
  const openSessionsBase = oldIso.openSessionsPath
    ? basename(oldIso.openSessionsPath)
    : 'open-sessions.json'

  if (userDir && existsSync(userDir)) {
    try {
      for (const entry of readdirSync(userDir)) {
        if (
          entry.startsWith(accountsBase) ||
          entry.startsWith(metaBase) ||
          entry.startsWith(`${openSessionsBase}.`)
        ) {
          targets.add(join(userDir, entry))
        }
      }
    } catch {
      // Fall back to explicit targets list below.
    }
  }

  for (const targetPath of targets) {
    rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

/**
 * Snapshot which directories `ensureIsolationDirectories(ctx)` would create so a
 * failed `Standard -> Isolated` attempt can remove ONLY newly-created empty
 * directories without ever deleting pre-existing user files.
 */
function snapshotMissingIsolationDirs(ctx: ProjectIsolationContext): string[] {
  if (!ctx.isolated || !ctx.homeDir) return []
  const userDir = dirname(ctx.homeDir)
  const roots = [
    ctx.homeDir,
    ctx.appDataDir,
    ctx.localAppDataDir,
    ctx.xdgDataHome,
    ctx.xdgConfigHome,
    ctx.xdgCacheHome,
    ctx.xdgStateHome,
    ctx.tmpDir,
    ctx.hooksDir,
    ctx.headlessDir,
    ctx.usageCacheDir
  ]
  const missing = new Set<string>()
  for (const dir of roots) {
    if (!dir) continue
    let cur = dir
    while (cur && !existsSync(cur)) {
      missing.add(cur)
      if (cur === userDir) break
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return [...missing]
}

/** Remove only empty directories that did not exist before this switch attempt. */
function removeNewlyCreatedEmptyDirs(dirs: readonly string[]): void {
  const deepestFirst = [...dirs].sort((a, b) => b.length - a.length)
  for (const dir of deepestFirst) {
    try {
      if (existsSync(dir) && readdirSync(dir).length === 0) {
        rmdirSync(dir)
      }
    } catch {
      // Best-effort rollback of newly created empty directories; never delete pre-existing files.
    }
  }
}

async function resetRendererTabsAndSpawnFresh(
  projectPath: string,
  effectiveIso: ProjectIsolationContext,
  deps: SwitchProjectIsolationDeps
): Promise<string | null> {
  if (deps.editorWin.isDestroyed()) return null
  try {
    const initial = await deps.ptyMgr.createInitialTabs(
      [],
      undefined,
      deps.getActivatedTools(),
      { bypassSwitchLock: true }
    )
    if (!deps.editorWin.isDestroyed()) {
      deps.editorWin.webContents.send('terminal:reset-tabs', initial.tabs)
    }
    return null
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    deps.logEvent?.(
      'isolation-switch-initial-tab-failed',
      {
        path: redactProjectPathForDiagnostics(projectPath, effectiveIso.isolated),
        isolated: effectiveIso.isolated,
        message
      },
      'warn'
    )
    // Always clear stale old-scope renderer tabs even when spawning the replacement fails.
    if (!deps.editorWin.isDestroyed()) {
      deps.editorWin.webContents.send('terminal:reset-tabs', [])
    }
    return message
  }
}

function publishLiveScope(
  projectPath: string,
  effectiveIso: ProjectIsolationContext,
  deps: SwitchProjectIsolationDeps
): void {
  deps.setWindowIsolation(deps.editorWin, effectiveIso)
  deps.ptyMgr.setIsolationContext(effectiveIso)
  if (effectiveIso.isolated) {
    deps.registerIsolatedDiagnosticPath(projectPath)
    deps.registerPipelineProject(projectPath, { isolated: true })
  } else {
    deps.unregisterIsolatedDiagnosticPath(projectPath)
    if (deps.ptyMgr.isGlobalProjectStateEnabled()) {
      deps.addRecentProject(projectPath, deps.getMaxRecentProjects())
    }
    deps.registerPipelineProject(projectPath, { isolated: false })
  }
}

function runBestEffortNotification(
  step: string,
  projectPath: string,
  effectiveIso: ProjectIsolationContext,
  deps: SwitchProjectIsolationDeps,
  fn: () => void
): void {
  try {
    fn()
  } catch (err) {
    deps.logEvent?.(
      'isolation-switch-notify-failed',
      {
        step,
        path: redactProjectPathForDiagnostics(projectPath, effectiveIso.isolated),
        isolated: effectiveIso.isolated,
        message: err instanceof Error ? err.message : String(err)
      },
      'warn'
    )
  }
}

function broadcastScopeChange(
  projectPath: string,
  effectiveIso: ProjectIsolationContext,
  deps: SwitchProjectIsolationDeps
): void {
  runBestEffortNotification('editor-event', projectPath, effectiveIso, deps, () => {
    if (!deps.editorWin.isDestroyed()) {
      deps.editorWin.webContents.send('editor:project-isolation-changed', {
        isolated: effectiveIso.isolated
      })
    }
  })
  runBestEffortNotification('accounts', projectPath, effectiveIso, deps, () => {
    if (deps.broadcastAccountsChanged) {
      deps.broadcastAccountsChanged(effectiveIso)
    } else if (!deps.editorWin.isDestroyed()) {
      deps.editorWin.webContents.send('accounts:changed')
    }
  })
  runBestEffortNotification('skills', projectPath, effectiveIso, deps, () => {
    if (deps.broadcastSkillsChanged) {
      deps.broadcastSkillsChanged()
    } else if (!deps.editorWin.isDestroyed()) {
      deps.editorWin.webContents.send('skills:changed')
    }
  })
  runBestEffortNotification('menu', projectPath, effectiveIso, deps, () => {
    deps.rebuildMenu()
  })
  runBestEffortNotification('remote', projectPath, effectiveIso, deps, () => {
    deps.refreshRemoteProjects?.()
  })
}

/**
 * Orchestrates a live `Isolated ↔ Standard` environment switch for an open project
 * according to REQ-12 (docs/project-isolation-and-trust-spec.md §6.3).
 */
export async function switchProjectIsolationMode(
  projectPath: string,
  targetIsolated: boolean,
  deps: SwitchProjectIsolationDeps
): Promise<SwitchProjectIsolationResult> {
  const blocker = getProjectIsolationSwitchBlocker(projectPath, deps.blocker)
  if (blocker) {
    return { ok: false, error: blocker }
  }

  const resolveCtx = deps.resolveIsolationContext ?? resolveProjectIsolationContext
  const readFlag = deps.readIsolationFlag ?? readProjectIsolationFlag
  const writeFlag = deps.writeIsolationFlag ?? writeProjectIsolationFlag
  const ensureExclude = deps.ensureGitExclude ?? ensureAideGitExclude
  const ensureDirs = deps.ensureIsolationDirs ?? ensureIsolationDirectories

  const currentIso =
    deps.getWindowIsolation(deps.editorWin) ?? deps.ptyMgr.getIsolationContext()
  if (currentIso.isolated === targetIsolated) {
    return { ok: true, isolated: targetIsolated }
  }

  const switchLock = beginProjectIsolationSwitch(projectPath)
  if (!switchLock) {
    return { ok: false, error: 'A project environment switch is already in progress.' }
  }

  deps.ptyMgr.setSwitchingLocked?.(true)

  const isOwnerActive = (): boolean => {
    if (deps.editorWin.isDestroyed()) return false
    if (deps.isEditorStillActive && !deps.isEditorStillActive()) return false
    return true
  }

  let flagWritten = false
  let newlyCreatedDirs: string[] = []
  let committedIso: ProjectIsolationContext | null = null

  try {
    try {
      // 1. Await all PTY exits so Windows releases SQLite WAL and file locks.
      //    External tab creation & active work are locked out while awaiting.
      const allExited = await deps.ptyMgr.disposeAllAndWaitExit(deps.ptyExitTimeoutMs)

      // Revalidate editor ownership after awaiting PTY exits: if the editor closed
      // (or was replaced by a reopened window) during teardown, abort without touching
      // disk or re-registering runtime state.
      if (!isOwnerActive()) {
        return {
          ok: false,
          isolated: currentIso.isolated,
          error: PROJECT_ISOLATION_SWITCH_CLOSED_MESSAGE
        }
      }

      if (!allExited) {
        deps.logEvent?.(
          'isolation-switch-pty-exit-timeout',
          {
            path: redactProjectPathForDiagnostics(projectPath, currentIso.isolated || targetIsolated),
            targetIsolated
          },
          'warn'
        )
        // Abort safely without destructive cleanup or mode publication; restore a usable tab in the unchanged scope.
        deps.thinkingWatcher?.stopAll()
        await resetRendererTabsAndSpawnFresh(projectPath, currentIso, deps)
        return {
          ok: false,
          isolated: currentIso.isolated,
          error: PROJECT_ISOLATION_SWITCH_TIMEOUT_MESSAGE
        }
      }

      // Re-check active work after awaiting exits in case an async operation crossed before lock acquisition.
      const postDrainBlocker = getProjectIsolationSwitchBlocker(projectPath, deps.blocker)
      if (postDrainBlocker) {
        deps.thinkingWatcher?.stopAll()
        await resetRendererTabsAndSpawnFresh(projectPath, currentIso, deps)
        return {
          ok: false,
          isolated: currentIso.isolated,
          error: postDrainBlocker
        }
      }

      // 2. Stop ThinkingWatcher for all tabs (preserving its tabActivity idle listener)
      //    and close scope-bound History Viewer & Session Picker windows.
      deps.thinkingWatcher?.stopAll()
      deps.closeProjectHistoryViewerWindows?.(projectPath)
      deps.closeProjectSessionPickerWindows?.(deps.editorWin)

      let nextIso: ProjectIsolationContext

      if (!targetIsolated) {
        // ── Isolated → Standard ───────────────────────────────────────────────
        deps.closeProjectAccountManagerWindow(projectPath)
        deps.closeProjectAccountStorage(projectPath)

        if (currentIso.sessionMetaCachePath) {
          deps.evictSessionMetaCacheWithoutFlush(currentIso.sessionMetaCachePath)
        }

        removeIsolatedProjectArtifacts(currentIso)
        writeFlag(projectPath, false)
        flagWritten = true

        nextIso = resolveCtx(projectPath, { isolated: false })
      } else {
        // ── Standard → Isolated ───────────────────────────────────────────────
        // Perform fallible filesystem setup BEFORE persisting `isolated: true` or
        // scrubbing global state so a read-only `.git/info/exclude` or mkdir failure
        // leaves persisted and live Standard state completely intact.
        nextIso = resolveCtx(projectPath, { isolated: true })
        ensureExclude(projectPath)
        newlyCreatedDirs = snapshotMissingIsolationDirs(nextIso)
        ensureDirs(nextIso)

        writeFlag(projectPath, true)
        flagWritten = true

        deps.removeRecentProject(projectPath)
        deps.clearOpenSessions(projectPath)
        deps.removeProjectEntriesFromGlobalCache(projectPath)
      }

      // 3. Commit live editor, PTY, diagnostics, runtime, and recent-projects state.
      if (!isOwnerActive()) {
        return {
          ok: false,
          isolated: nextIso.isolated,
          error: PROJECT_ISOLATION_SWITCH_CLOSED_MESSAGE
        }
      }
      publishLiveScope(projectPath, nextIso, deps)
      bumpProjectIsolationSwitchEpoch(projectPath)
      committedIso = nextIso
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)

      // Pre-commit failure recovery: keep persisted `.aide/project.json` and live
      // editor/PTY/runtime scopes completely consistent, and restore a usable terminal
      // tab without ever deleting pre-existing user files.
      let recoveredIsolated = currentIso.isolated
      if (flagWritten) {
        try {
          writeFlag(projectPath, currentIso.isolated)
          recoveredIsolated = currentIso.isolated
        } catch {
          // Rollback write failed — reconcile live state with whatever is actually on disk.
          recoveredIsolated = readFlag(projectPath)
        }
      } else {
        recoveredIsolated = readFlag(projectPath)
      }

      // Undo ONLY empty directories newly created during this failed Standard -> Isolated attempt.
      if (!recoveredIsolated && newlyCreatedDirs.length > 0) {
        removeNewlyCreatedEmptyDirs(newlyCreatedDirs)
      }

      const recoveredIso =
        recoveredIsolated === currentIso.isolated
          ? currentIso
          : resolveCtx(projectPath, { isolated: recoveredIsolated })

      if (recoveredIso.isolated) {
        try {
          ensureDirs(recoveredIso)
        } catch {
          // Best-effort directory restoration for recovered isolated scope.
        }
      }

      if (isOwnerActive()) {
        publishLiveScope(projectPath, recoveredIso, deps)
        bumpProjectIsolationSwitchEpoch(projectPath)
        await resetRendererTabsAndSpawnFresh(projectPath, recoveredIso, deps)
        if (isOwnerActive()) {
          broadcastScopeChange(projectPath, recoveredIso, deps)
        }
      }

      return {
        ok: false,
        isolated: recoveredIso.isolated,
        error: message
      }
    }

    // Post-commit phase (separated from pre-commit rollback so a notification error
    // after the replacement PTY has started NEVER rolls back or spawns a second PTY).
    // 4. Spawn a fresh initial session tab and atomically replace renderer tabs.
    //    If spawning fails, stale old-scope tabs are still cleared.
    const tabSpawnError = await resetRendererTabsAndSpawnFresh(projectPath, committedIso, deps)

    // 5. Best-effort refresh of renderer badge, accounts, skills, native menu, and remote projects.
    if (isOwnerActive()) {
      broadcastScopeChange(projectPath, committedIso, deps)
    }

    if (tabSpawnError) {
      return {
        ok: false,
        isolated: committedIso.isolated,
        error: `Environment mode switched, but starting a fresh terminal tab failed: ${tabSpawnError}`
      }
    }

    return { ok: true, isolated: committedIso.isolated }
  } finally {
    deps.ptyMgr.setSwitchingLocked?.(false)
    switchLock.release()
  }
}
