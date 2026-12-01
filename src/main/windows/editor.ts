import { BrowserWindow, shell, dialog } from 'electron'
import { join, basename } from 'path'
import { existsSync, appendFileSync } from 'fs'
import { is } from '@electron-toolkit/utils'
import { rendererDevUrl } from '../devEnv'
import { appIconPath } from '../platform'
import { checkAndAcquireLock, releaseLock } from '../lock'
import { ensureAideDirectory } from '../config/projectConfig'
import { ensureDefaultToolbar } from '../config/toolbarConfig'
import { removeLegacyProjectDocs } from '../config/legacyDocs'
import { addRecentProject, saveOpenSessions } from '../config/appState'
import { getAppConfig } from '../config/appConfig'
import { startProjectWatcher, stopProjectWatcher } from '../filetree/watcher'
import { logEvent } from '../diagnostics'
import { startProjectFileIndex, stopProjectFileIndex } from '../filetree/fileIndex'
import { PtyManager } from '../pty/ptyManager'
import { ptyRegistry } from '../pty/registry'
import { ThinkingWatcher } from '../thinking/thinkingWatcher'
import { thinkingRegistry } from '../thinking/thinkingRegistry'
import { getRunningCount, killAllProcesses, detachAllProcesses, disposeProcessManager } from '../toolbar/processManager'
import { startToolbarWatcher } from '../toolbar/toolbarWatcher'
import { rebuildMenu, removeEditorWindow } from '../menu'
import type { StartupTerminalOptions } from '../pty/ptyManager'
import { getProjectUserPath } from '../config/projectUserData'
import { attachPipelineProject, taskService } from '../pipeline'
import { viewerService } from '../viewer/viewerService'


/** Drop the task bindings of closed tabs; a failure to write them is recorded, never thrown into a close. */
function unbindTaskTabs(projectPath: string, tabIds: string[]): void {
  try {
    taskService.unbindTabs(projectPath, tabIds)
  } catch (err) {
    logEvent('task-unbind-failed', { projectPath, tabIds, message: err instanceof Error ? err.message : String(err) }, 'warn')
  }
}

export interface OpenProjectOptions {
  terminal?: StartupTerminalOptions
  noGlobalState?: boolean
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
      sandbox: false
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

export function openProjectAndTrack(
  projectPath: string,
  openProjects: Map<string, BrowserWindow>,
  onProjectsChanged?: () => void,
  options: OpenProjectOptions = {}
): { success: boolean; error?: string } {
  if (!existsSync(projectPath)) {
    return { success: false, error: `Path does not exist: ${projectPath}` }
  }

  if (openProjects.has(projectPath)) {
    openProjects.get(projectPath)!.focus()
    return { success: false, error: 'Project is already open in this AIDE instance.' }
  }

  // Logged here rather than at the call sites so that opening from the Picker,
  // the menu and the command line all leave the same breadcrumb.
  logEvent('project-opening', { path: projectPath })

  ensureAideDirectory(projectPath)

  const lockResult = checkAndAcquireLock(projectPath)
  if (!lockResult.acquired) {
    return {
      success: false,
      error: `This project is already open in another AIDE instance (PID ${lockResult.pid}).`
    }
  }

  ensureDefaultToolbar(projectPath)
  removeLegacyProjectDocs(projectPath)

  if (!options.noGlobalState) {
    addRecentProject(projectPath, getAppConfig().sessions.maxRecentProjects)
    // Rebuild menu so Open Recent submenu reflects the newly added project
    rebuildMenu()
  }

  const editorWin = createEditorWindow(projectPath)
  openProjects.set(projectPath, editorWin)
  const detachPipeline = attachPipelineProject(projectPath, editorWin)
  onProjectsChanged?.()

  // Create PTY manager for this window
  const ptyMgr = new PtyManager(editorWin, projectPath, options.terminal ?? {}, !options.noGlobalState)
  ptyRegistry.set(editorWin, ptyMgr)
  viewerService.attachProject(projectPath, editorWin, ptyMgr)

  // Create thinking watcher and wire it to PTY manager session lifecycle
  const thinkingWatcher = new ThinkingWatcher(editorWin)
  thinkingRegistry.set(editorWin, thinkingWatcher)
  ptyMgr.onSessionAssigned = (tabId, sessionId, tool, transcriptPath) => {
    // Prefer the authoritative transcript_path from a Claude Code hook; fall back
    // to reconstructing it from the sessionId for tools/paths without hooks.
    const filePath = transcriptPath ?? tool.getSessionFilePath?.(projectPath, sessionId) ?? null
    thinkingWatcher.startWatching(tabId, sessionId, projectPath, filePath, tool)
  }
  ptyMgr.onTabClosed = (tabId) => {
    thinkingWatcher.stopWatching(tabId)
    // A closed tab works on no task any more (task tracker §6).
    unbindTaskTabs(projectPath, [tabId])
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
    // The window's tabs close with it, so they work on no task any more.
    unbindTaskTabs(projectPath, ptyMgr.getTabs().map((tab) => tab.tabId))
    detachPipeline()
    viewerService.detachProject(projectPath)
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
      saveOpenSessions(projectPath, {
        tabs: toSave
      })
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
    openProjects.delete(projectPath)
    onProjectsChanged?.()
    removeEditorWindow(editorWin)
  })

  return { success: true }
}
