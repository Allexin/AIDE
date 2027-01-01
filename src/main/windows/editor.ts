import { BrowserWindow, shell, dialog } from 'electron'
import { join, basename } from 'path'
import { appendFileSync } from 'fs'
import { is } from '@electron-toolkit/utils'
import { rendererDevUrl } from '../devEnv'
import { appIconPath, normalizePathForCompare } from '../platform'
import { checkAndAcquireLock, releaseLock } from '../lock'
import { ensureDefaultToolbar } from '../config/toolbarConfig'
import { removeLegacyProjectDocs } from '../config/legacyDocs'
import { addRecentProject, saveProjectOpenSessions } from '../config/appState'
import { getAppConfig } from '../config/appConfig'
import { closeProjectAccountStorage } from '../config/accountStorage'
import type { ProjectIsolationContext } from '../config/projectIsolation'
import { startProjectWatcher, stopProjectWatcher } from '../filetree/watcher'
import {
  logEvent,
  registerIsolatedDiagnosticPath,
  unregisterIsolatedDiagnosticPath
} from '../diagnostics'
import { disposeCache as disposeSessionMetaCache } from '../pty/cliTools/sessionMetaCache'
import { startProjectFileIndex, stopProjectFileIndex } from '../filetree/fileIndex'
import { PtyManager } from '../pty/ptyManager'
import { ptyRegistry } from '../pty/registry'
import { ThinkingWatcher } from '../thinking/thinkingWatcher'
import { thinkingRegistry } from '../thinking/thinkingRegistry'
import { getRunningCount, killAllProcesses, detachAllProcesses, disposeProcessManager } from '../toolbar/processManager'
import { startToolbarWatcher } from '../toolbar/toolbarWatcher'
import { rebuildMenu, rebuildMenuIfAccountScopeChanged, removeEditorWindow } from '../menu'
import { closeProjectAccountManagerWindow } from './accountManager'
import type { StartupTerminalOptions } from '../pty/ptyManager'
import { getProjectUserPath } from '../config/projectUserData'
import { attachPipelineProject } from '../pipeline'
import { viewerService } from '../viewer/viewerService'
import { webViewService } from '../webView/webViewService'
import { prepareProjectOpen, type ConfirmedProjectMode } from './projectTrust'


export interface OpenProjectOptions {
  terminal?: StartupTerminalOptions
  noGlobalState?: boolean
  confirmedMode?: ConfirmedProjectMode
  parentWindow?: BrowserWindow
}

export interface OpenProjectResult {
  success: boolean
  error?: string
  canceled?: boolean
  isolated?: boolean
}

const windowIsolationMap = new Map<BrowserWindow, ProjectIsolationContext>()

export function getWindowIsolationContext(win: BrowserWindow): ProjectIsolationContext | null {
  return windowIsolationMap.get(win) ?? null
}

/** Update an open editor window's live isolation context in place (used on mode switch). */
export function setWindowIsolationContext(
  win: BrowserWindow,
  ctx: ProjectIsolationContext
): void {
  if (!win.isDestroyed()) {
    windowIsolationMap.set(win, ctx)
  }
}

function findOpenProjectWindow(
  openProjects: Map<string, BrowserWindow>,
  projectPath: string
): BrowserWindow | null {
  const direct = openProjects.get(projectPath)
  if (direct) return direct
  const normalized = normalizePathForCompare(projectPath)
  for (const [openPath, win] of openProjects) {
    if (normalizePathForCompare(openPath) === normalized) return win
  }
  return null
}

export function createEditorWindow(projectPath: string): BrowserWindow {
  const folderName = basename(projectPath)

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    resizable: true,
    title: `AIDE — ${folderName}`,
    icon: appIconPath(join(__dirname, '../..')),
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: join(__dirname, '../preload/editor.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true
    }
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  const windowTitle = `AIDE — ${folderName}(${projectPath})`
  win.webContents.on('did-finish-load', () => win.setTitle(windowTitle))

  if (is.dev && rendererDevUrl) {
    win.loadURL(rendererDevUrl + '/?window=editor')
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { window: 'editor' }
    })
  }

  return win
}

export async function openProjectAndTrack(
  rawProjectPath: string,
  openProjects: Map<string, BrowserWindow>,
  onProjectsChanged?: () => void,
  options: OpenProjectOptions = {}
): Promise<OpenProjectResult> {
  const prepared = await prepareProjectOpen(
    rawProjectPath,
    {
      noGlobalState: options.noGlobalState,
      confirmedMode: options.confirmedMode,
      parentWindow: options.parentWindow
    },
    {
      isAlreadyOpen: (p) => findOpenProjectWindow(openProjects, p) !== null,
      logEvent: (kind, data) => logEvent(kind, data),
      acquireLock: checkAndAcquireLock,
      releaseLock,
      ensureDefaultToolbar,
      removeLegacyProjectDocs,
      addRecentProject: (p) => addRecentProject(p, getAppConfig().sessions.maxRecentProjects),
      rebuildMenu
    }
  )

  if (prepared.status === 'already-open') {
    const existingWin = findOpenProjectWindow(openProjects, prepared.projectPath)
    existingWin?.focus()
    return {
      success: false,
      error: prepared.error,
      isolated: existingWin ? Boolean(getWindowIsolationContext(existingWin)?.isolated) : false
    }
  }
  if (prepared.status === 'canceled') {
    return { success: false, canceled: true }
  }
  if (prepared.status === 'error') {
    return { success: false, error: prepared.error, isolated: prepared.isolated }
  }

  const { projectPath, isolated, isolationCtx, skipGlobalState } = prepared

  if (isolated) {
    registerIsolatedDiagnosticPath(projectPath)
  }

  const editorWin = createEditorWindow(projectPath)
  openProjects.set(projectPath, editorWin)
  windowIsolationMap.set(editorWin, isolationCtx)
  const detachPipeline = attachPipelineProject(projectPath, editorWin, isolationCtx)
  onProjectsChanged?.()

  // Create PTY manager for this window
  const ptyMgr = new PtyManager(
    editorWin,
    projectPath,
    options.terminal ?? {},
    !options.noGlobalState,
    isolationCtx
  )
  ptyRegistry.set(editorWin, ptyMgr)
  viewerService.attachProject(projectPath, editorWin, ptyMgr)
  webViewService.attachProject(projectPath, editorWin)

  // Create thinking watcher and wire it to PTY manager session lifecycle
  const thinkingWatcher = new ThinkingWatcher(editorWin)
  thinkingRegistry.set(editorWin, thinkingWatcher)
  ptyMgr.onSessionAssigned = (tabId, sessionId, tool, transcriptPath) => {
    const liveIsolation = getWindowIsolationContext(editorWin) ?? isolationCtx
    // Prefer the authoritative transcript_path from a Claude Code hook; fall back
    // to reconstructing it from the sessionId for tools/paths without hooks.
    const filePath = transcriptPath ?? tool.getSessionFilePath?.(projectPath, sessionId, liveIsolation) ?? null
    thinkingWatcher.startWatching(tabId, sessionId, projectPath, filePath, tool, liveIsolation)
  }
  ptyMgr.onTabClosed = (tabId) => {
    thinkingWatcher.stopWatching(tabId)
    viewerService.tabClosed(projectPath, tabId)
  }

  // Start filesystem watcher after the window is ready to receive IPC events
  editorWin.webContents.once('did-finish-load', () => {
    startProjectWatcher(projectPath, editorWin)
    startProjectFileIndex(projectPath, editorWin)
  })

  // Watch toolbar config files for hot reload
  const stopToolbarWatcher = startToolbarWatcher(projectPath, (buttons) => {
    if (!editorWin.isDestroyed()) {
      editorWin.webContents.send('toolbar:config-updated', buttons)
    }
  })

  // Rebuild application menu whenever focus moves between different account scopes
  editorWin.on('focus', () => {
    const liveIsolation = getWindowIsolationContext(editorWin) ?? isolationCtx
    rebuildMenuIfAccountScopeChanged(liveIsolation, editorWin)
  })


  // Intercept close to check for running toolbar processes
  // Unsent comments in the file viewer are asked about first (docs/file-viewer-spec.md).
  let viewerCommentsConfirmed = false
  editorWin.on('close', (event) => {
    const pending = viewerCommentsConfirmed ? 0 : viewerService.pendingComments(projectPath)
    if (pending > 0) {
      event.preventDefault()
      void dialog
        .showMessageBox(editorWin, {
          type: 'question',
          title: 'AIDE',
          message: `${pending} comment${pending !== 1 ? 's are' : ' is'} not sent from the viewer.`,
          detail: 'Close the project and lose them?',
          buttons: ['Close', 'Cancel'],
          defaultId: 1,
          cancelId: 1
        })
        .then(({ response }) => {
          if (response !== 0 || editorWin.isDestroyed()) return
          viewerCommentsConfirmed = true
          editorWin.close()
        })
      return
    }
    const count = getRunningCount(editorWin)
    if (count > 0) {
      event.preventDefault()
      dialog
        .showMessageBox(editorWin, {
          type: 'question',
          title: 'AIDE',
          message: `${count} process${count !== 1 ? 'es are' : ' is'} still running.`,
          detail: 'What would you like to do?',
          buttons: ['Close everything', 'Close editor only', 'Cancel'],
          defaultId: 2,
          cancelId: 2
        })
        .then(({ response }) => {
          if (response === 0) {
            killAllProcesses(editorWin)
            editorWin.destroy()
          } else if (response === 1) {
            detachAllProcesses(editorWin)
            editorWin.destroy()
          }
        })
    }
  })

  editorWin.on('closed', () => {
    const liveIsolation = getWindowIsolationContext(editorWin) ?? isolationCtx
    detachPipeline()
    viewerService.detachProject(projectPath)
    webViewService.detachProject(projectPath)
    // Save active sessions before disposing (must be before disposeAll clears tabs)
    const sessions = ptyMgr.getActiveSessions()
    const toSave = sessions.map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      toolId: s.toolId
    }))

    // DEBUG: log what we're saving
    const dbg = getProjectUserPath(projectPath, 'session-debug.log')
    try {
      appendFileSync(dbg, `\n=== SAVE ${new Date().toISOString()} ===\nall tabs: ${JSON.stringify(sessions, null, 2)}\ntoSave: ${JSON.stringify(toSave, null, 2)}\n`)
    } catch {}

    if (!options.noGlobalState && toSave.length > 0) {
      saveProjectOpenSessions(
        projectPath,
        {
          tabs: toSave
        },
        liveIsolation
      )
    }
    if (liveIsolation.isolated && liveIsolation.sessionMetaCachePath) {
      disposeSessionMetaCache(liveIsolation.sessionMetaCachePath)
    }
    if (liveIsolation.isolated) {
      closeProjectAccountManagerWindow(projectPath)
      closeProjectAccountStorage(projectPath)
    }

    stopToolbarWatcher()
    disposeProcessManager(editorWin)
    ptyMgr.disposeAll()
    ptyRegistry.delete(editorWin)
    thinkingWatcher.disposeAll()
    thinkingRegistry.delete(editorWin)
    stopProjectWatcher(projectPath)
    stopProjectFileIndex(projectPath)
    releaseLock(projectPath)
    windowIsolationMap.delete(editorWin)
    openProjects.delete(projectPath)
    onProjectsChanged?.()
    removeEditorWindow(editorWin)
    if (liveIsolation.isolated) {
      rebuildMenu()
      unregisterIsolatedDiagnosticPath(projectPath)
    }
  })

  return { success: true, isolated }
}
