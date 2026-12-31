import { dialog, type BrowserWindow } from 'electron'
import { existsSync, mkdirSync, readdirSync, rmdirSync } from 'fs'
import { basename, join, resolve } from 'path'
import {
  ensureAideGitExclude,
  ensureIsolationDirectories,
  hasAideProjectMarker,
  readProjectIsolationFlag,
  redactProjectPathForDiagnostics,
  resolveProjectIsolationContext,
  writeProjectIsolationFlag,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import { ensureAideDirectory } from '../config/projectConfig'

export type ProjectTrustDecision = 'standard' | 'isolated' | 'cancel'

export type ConfirmedProjectMode = 'standard' | 'isolated'

export interface ProjectTrustDialogContent {
  type: 'question'
  title: string
  message: string
  detail: string
  buttons: [string, string, string]
  defaultId: number
  cancelId: number
}

export type ProjectOpenDecision =
  | { proceed: false; canceled: true }
  | { proceed: false; canceled: false; error: string }
  | { proceed: true; isolated: boolean; isFirstOpen: boolean }

export interface ResolveProjectTrustOptions {
  /** Pre-confirmed mode from caller (skips prompting even when `.aide/` does not exist). */
  confirmedMode?: ConfirmedProjectMode
  /** Parent window for modal dialog presentation. */
  parentWindow?: BrowserWindow
  /** Injectable test hooks. */
  hasMarker?: (projectDir: string) => boolean
  readIsolationFlag?: (projectDir: string) => boolean
  hasInFlightMarker?: (projectDir: string) => boolean
  showDialog?: (
    content: ProjectTrustDialogContent,
    parentWindow?: BrowserWindow
  ) => Promise<ProjectTrustDecision>
}

export interface PrepareProjectOpenOptions {
  noGlobalState?: boolean
  confirmedMode?: ConfirmedProjectMode
  parentWindow?: BrowserWindow
}

export interface PrepareProjectOpenDeps {
  isAlreadyOpen: (projectPath: string) => boolean
  logEvent: (kind: string, data?: Record<string, unknown>) => void
  acquireLock: (projectDir: string) => { acquired: true } | { acquired: false; pid: number }
  releaseLock: (projectDir: string) => void
  ensureDefaultToolbar: (projectDir: string) => void
  removeLegacyProjectDocs: (projectDir: string) => void
  addRecentProject: (projectDir: string) => void
  rebuildMenu: () => void
  exists?: (path: string) => boolean
  hasMarker?: (projectDir: string) => boolean
  readIsolationFlag?: (projectDir: string) => boolean
  showDialog?: (
    content: ProjectTrustDialogContent,
    parentWindow?: BrowserWindow
  ) => Promise<ProjectTrustDecision>
  ensureAideDirectory?: (projectDir: string) => void
  createAideDirExclusive?: (projectDir: string) => void
  removeEmptyAideDir?: (projectDir: string) => void
  hasInFlightMarker?: (projectDir: string) => boolean
  isMidInitialization?: (projectDir: string) => boolean
  writeIsolationFlag?: (projectDir: string, isolated: boolean) => void
  ensureGitExclude?: (projectDir: string) => void
  resolveIsolationContext?: (projectDir: string, isolated: boolean) => ProjectIsolationContext
  ensureIsolationDirs?: (ctx: ProjectIsolationContext) => void
}

export type PrepareProjectOpenResult =
  | { status: 'error'; error: string; isolated?: boolean }
  | { status: 'already-open'; projectPath: string; error: string }
  | { status: 'canceled' }
  | {
      status: 'ready'
      projectPath: string
      isolated: boolean
      isFirstOpen: boolean
      isolationCtx: ProjectIsolationContext
      skipGlobalState: boolean
    }

export function buildProjectTrustDialogContent(projectPath: string): ProjectTrustDialogContent {
  const folderName = basename(projectPath) || projectPath
  return {
    type: 'question',
    title: 'Open New Project Folder',
    message: `Do you trust "${folderName}"?`,
    detail: [
      projectPath,
      '',
      'AIDE pre-trusts opened folders for AI CLIs and may run project toolbar commands. Only open folders you trust.',
      '',
      'Choose how AI CLIs store transcripts, caches, and logins for this folder:',
      '• Trust & Standard — uses your shared system CLI profiles and logins.',
      '• Trust & Isolated — keeps all CLI transcripts, logins, shell history, toolbar profiles, and AIDE session state inside this project folder (.aide/); starts with clean logins and does not appear in Recent Projects.',
      '• Cancel — do not open this folder.'
    ].join('\n'),
    buttons: ['Trust & Standard', 'Trust & Isolated', 'Cancel'],
    defaultId: 2,
    cancelId: 2
  }
}

export function mapTrustDialogResponse(response: number): ProjectTrustDecision {
  if (response === 0) return 'standard'
  if (response === 1) return 'isolated'
  return 'cancel'
}

async function defaultShowTrustDialog(
  content: ProjectTrustDialogContent,
  parentWindow?: BrowserWindow
): Promise<ProjectTrustDecision> {
  const dialogOptions: Electron.MessageBoxOptions = {
    type: content.type,
    title: content.title,
    message: content.message,
    detail: content.detail,
    buttons: [...content.buttons],
    defaultId: content.defaultId,
    cancelId: content.cancelId,
    noLink: true
  }
  const hasParent = parentWindow && !parentWindow.isDestroyed()
  const { response } = hasParent
    ? await dialog.showMessageBox(parentWindow, dialogOptions)
    : await dialog.showMessageBox(dialogOptions)
  return mapTrustDialogResponse(response)
}

const MID_INIT_ERROR =
  'This project is currently being initialized by another process. Please try opening it again.'

/**
 * Returns true if `<projectDir>/.aide/` contains an in-flight atomic marker
 * temp file (`project.json.*.tmp`) written by `writeProjectIsolationFlag`.
 */
export function hasInFlightIsolationMarker(projectDir: string): boolean {
  try {
    const entries = readdirSync(join(projectDir, '.aide'))
    return entries.some((name) => name.startsWith('project.json.') && name.endsWith('.tmp'))
  } catch {
    return false
  }
}

/**
 * Detects whether an existing `.aide/` directory appears to be mid-initialization
 * by another process (empty directory just created by `mkdir`, or an in-flight
 * atomic temp file `project.json.*.tmp` before rename completes).
 */
export function isAideMidInitialization(projectDir: string): boolean {
  try {
    const entries = readdirSync(join(projectDir, '.aide'))
    if (entries.length === 0) return true
    return entries.some((name) => name.startsWith('project.json.') && name.endsWith('.tmp'))
  } catch {
    return false
  }
}

/**
 * Determines whether a folder can be opened and in which environment mode.
 * Folders with an existing `.aide/` directory open directly without prompting,
 * unless an in-flight `project.json.*.tmp` marker indicates another process is
 * still finishing isolation initialization.
 * New folders prompt for Trust + Standard/Isolated unless `confirmedMode` is provided.
 */
export async function resolveProjectTrust(
  projectPath: string,
  options: ResolveProjectTrustOptions = {}
): Promise<ProjectOpenDecision> {
  const hasMarker = options.hasMarker ?? hasAideProjectMarker
  const readIsolationFlag = options.readIsolationFlag ?? readProjectIsolationFlag
  const hasInFlightMarker = options.hasInFlightMarker ?? hasInFlightIsolationMarker

  if (hasMarker(projectPath)) {
    // Check for an in-flight temp marker BEFORE reading `project.json` so an atomic
    // rename completing between the two checks cannot miss both the temp file and
    // the finalized marker.
    const inFlight = hasInFlightMarker(projectPath)
    const isolated = readIsolationFlag(projectPath)
    if (!isolated && inFlight) {
      return { proceed: false, canceled: false, error: MID_INIT_ERROR }
    }
    return {
      proceed: true,
      isolated,
      isFirstOpen: false
    }
  }

  if (options.confirmedMode) {
    return {
      proceed: true,
      isolated: options.confirmedMode === 'isolated',
      isFirstOpen: true
    }
  }

  const show = options.showDialog ?? defaultShowTrustDialog
  const content = buildProjectTrustDialogContent(projectPath)
  const decision = await show(content, options.parentWindow)

  if (decision === 'cancel') {
    return { proceed: false, canceled: true }
  }

  return {
    proceed: true,
    isolated: decision === 'isolated',
    isFirstOpen: true
  }
}

/**
 * Runs the full pre-window project-open flow: path validation, duplicate-open
 * check, first-open Trust & Environment Mode decision (before any disk, state,
 * or diagnostic writes), `.aide/` setup, lock acquisition, isolation setup,
 * toolbar/docs migration, and recent-projects tracking.
 */
export async function prepareProjectOpen(
  rawProjectPath: string,
  options: PrepareProjectOpenOptions,
  deps: PrepareProjectOpenDeps
): Promise<PrepareProjectOpenResult> {
  const projectPath = resolve(rawProjectPath)
  const exists = deps.exists ?? existsSync
  const readFlag = deps.readIsolationFlag ?? readProjectIsolationFlag

  if (!exists(projectPath)) {
    return { status: 'error', error: `Path does not exist: ${projectPath}` }
  }

  if (deps.isAlreadyOpen(projectPath)) {
    return {
      status: 'already-open',
      projectPath,
      error: 'Project is already open in this AIDE instance.'
    }
  }

  const decision = await resolveProjectTrust(projectPath, {
    confirmedMode: options.confirmedMode,
    parentWindow: options.parentWindow,
    hasMarker: deps.hasMarker,
    readIsolationFlag: readFlag,
    hasInFlightMarker: deps.hasInFlightMarker,
    showDialog: deps.showDialog
  })

  if (!decision.proceed) {
    if (decision.canceled) {
      return { status: 'canceled' }
    }
    return { status: 'error', error: decision.error, isolated: true }
  }

  // Re-check in case the same project was opened while the dialog was shown.
  if (deps.isAlreadyOpen(projectPath)) {
    return {
      status: 'already-open',
      projectPath,
      error: 'Project is already open in this AIDE instance.'
    }
  }

  const resolveContext =
    deps.resolveIsolationContext ??
    ((dir, flag) => resolveProjectIsolationContext(dir, { isolated: flag }))
  const ensureDir = deps.ensureAideDirectory ?? ensureAideDirectory
  const createAideDirExclusive =
    deps.createAideDirExclusive ??
    ((dir) => {
      mkdirSync(join(dir, '.aide'))
    })
  const removeEmptyAideDir =
    deps.removeEmptyAideDir ??
    ((dir) => {
      rmdirSync(join(dir, '.aide'))
    })
  const checkMidInit = deps.isMidInitialization ?? isAideMidInitialization
  const writeFlag = deps.writeIsolationFlag ?? writeProjectIsolationFlag

  let effectiveIsolated = decision.isolated
  let effectiveIsFirstOpen = decision.isFirstOpen
  let lockAcquired = false
  let createdAideDirExclusively = false
  let markerPersisted = !decision.isFirstOpen || !decision.isolated
  let deferOpeningLogUntilAfterLock = false

  try {
    if (decision.isFirstOpen) {
      // Atomically establish exclusive ownership of `.aide/` via non-recursive mkdir
      // BEFORE logging or initializing the environment. If another process created
      // `.aide/` while the async trust dialog was open, EEXIST tells us we do NOT
      // own `.aide/` and must reconcile against the persisted state instead of using
      // the stale dialog choice.
      try {
        createAideDirExclusive(projectPath)
        createdAideDirExclusively = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err
        }
      }

      if (createdAideDirExclusively) {
        // When we exclusively created `.aide/` for an Isolated project, persist the
        // isolation marker immediately before creating user dirs or acquiring the lock.
        // That way any later failure (including checkAndAcquireLock returning pid: 0 on
        // a filesystem write error) can never leave an unmarked `.aide/` that would
        // silently open as Standard on retry.
        if (effectiveIsolated) {
          writeFlag(projectPath, true)
          markerPersisted = true
        }
      } else {
        // Another process created `.aide/` while our trust dialog was open.
        // Enumerate mid-initialization markers BEFORE reading `project.json` so an
        // atomic rename completing between the two checks cannot miss both.
        const midInit = checkMidInit(projectPath)
        const persistedIsolated = readFlag(projectPath)
        if (!persistedIsolated && midInit) {
          return {
            status: 'error',
            error: MID_INIT_ERROR,
            isolated: true
          }
        }

        if (persistedIsolated) {
          // Persisted isolated mode always wins — even if the user clicked Standard
          // in the stale dialog — so the raw path is never logged or added to Recents.
          effectiveIsolated = true
          effectiveIsFirstOpen = false
          markerPersisted = true
        } else if (decision.isolated) {
          // User explicitly requested Isolated, but another process already created
          // `.aide/` without `isolated: true`. Abort safely without mutating or
          // deleting the concurrent directory and without downgrading to Standard.
          return {
            status: 'error',
            error:
              'This project was initialized by another process while the prompt was open. Please try opening it again.',
            isolated: true
          }
        } else {
          // Both the concurrent directory and the user's choice appear Standard;
          // defer logging until after lock acquisition and one final marker re-check
          // so a late-arriving `isolated: true` marker can never be logged unredacted.
          effectiveIsolated = false
          effectiveIsFirstOpen = false
          markerPersisted = true
          deferOpeningLogUntilAfterLock = true
        }
      }
    } else if (options.confirmedMode && !effectiveIsolated) {
      // Caller (e.g. current-window menu switch) confirmed first-open mode when `.aide/`
      // was absent, but `.aide/` appeared before reopen. Reconcile against the same
      // enumerate-before-read rules as EEXIST before logging or initializing.
      const midInit = checkMidInit(projectPath)
      const persistedIsolated = readFlag(projectPath)
      if (!persistedIsolated && midInit) {
        return {
          status: 'error',
          error: MID_INIT_ERROR,
          isolated: true
        }
      }

      if (persistedIsolated) {
        effectiveIsolated = true
      } else if (options.confirmedMode === 'isolated') {
        return {
          status: 'error',
          error:
            'This project was initialized by another process while the prompt was open. Please try opening it again.',
          isolated: true
        }
      } else {
        deferOpeningLogUntilAfterLock = true
      }
    }

    if (!deferOpeningLogUntilAfterLock) {
      deps.logEvent('project-opening', {
        path: redactProjectPathForDiagnostics(projectPath, effectiveIsolated),
        isolated: effectiveIsolated
      })
    }

    ensureDir(projectPath)

    const lockResult = deps.acquireLock(projectPath)
    if (!lockResult.acquired) {
      const lockedIsolated = effectiveIsolated || readFlag(projectPath)
      const error =
        lockResult.pid > 0
          ? `This project is already open in another AIDE instance (PID ${lockResult.pid}).`
          : 'Failed to acquire project lock.'
      return {
        status: 'error',
        error,
        isolated: lockedIsolated
      }
    }
    lockAcquired = true

    if (deferOpeningLogUntilAfterLock) {
      if (readFlag(projectPath)) {
        effectiveIsolated = true
      }
      deps.logEvent('project-opening', {
        path: redactProjectPathForDiagnostics(projectPath, effectiveIsolated),
        isolated: effectiveIsolated
      })
    }

    const isolationCtx = resolveContext(projectPath, effectiveIsolated)

    if (effectiveIsolated) {
      const ensureGitExclude = deps.ensureGitExclude ?? ensureAideGitExclude
      ensureGitExclude(projectPath)
      const ensureIsolationDirs = deps.ensureIsolationDirs ?? ensureIsolationDirectories
      ensureIsolationDirs(isolationCtx)
    }

    deps.ensureDefaultToolbar(projectPath)
    deps.removeLegacyProjectDocs(projectPath)

    const skipGlobalState = Boolean(options.noGlobalState || effectiveIsolated)
    if (!skipGlobalState) {
      deps.addRecentProject(projectPath)
      deps.rebuildMenu()
    }

    return {
      status: 'ready',
      projectPath,
      isolated: effectiveIsolated,
      isFirstOpen: effectiveIsFirstOpen,
      isolationCtx,
      skipGlobalState
    }
  } catch (err) {
    if (lockAcquired) {
      try {
        deps.releaseLock(projectPath)
      } catch {
        // Best-effort lock cleanup; surface the original setup error.
      }
    }
    if (createdAideDirExclusively && effectiveIsolated && !markerPersisted) {
      // Remove only an empty `.aide/` directory we exclusively created when writing
      // `.aide/project.json` failed, so retry prompts again instead of silently
      // opening in Standard mode, while never deleting any unrelated files.
      try {
        removeEmptyAideDir(projectPath)
      } catch {
        // ENOTEMPTY or cleanup failure: preserve any files and surface the original error.
      }
    }
    return {
      status: 'error',
      error: `Failed to initialize project: ${err instanceof Error ? err.message : String(err)}`,
      isolated: effectiveIsolated
    }
  }
}
