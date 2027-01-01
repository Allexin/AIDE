import { BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import { rendererDevUrl } from '../devEnv'
import { appIconPath, normalizePathForCompare } from '../platform'
import type { ProjectIsolationContext } from '../config/projectIsolation'
import {
  getProjectIsolationSwitchEpoch,
  isProjectIsolationSwitching
} from '../config/projectIsolationSwitchState'
import type { HistoryEntry } from '../pty/cliTools/types'
import { getToolById } from '../pty/cliTools/registry'

export interface HistoryViewerContext {
  projectPath: string
  sessionId: string
  toolId: string
  title: string
  entries: HistoryEntry[]
  isolation?: ProjectIsolationContext
}

export const historyViewerDataMap = new Map<BrowserWindow, HistoryViewerContext>()

/** Active subscriptions: window → cleanup function */
const historySubscriptions = new Map<BrowserWindow, () => void>()

/** Start subscribing to live history updates for the given tool/session. */
export function subscribeToHistory(win: BrowserWindow, context: HistoryViewerContext): void {
  // Clean up any existing subscription
  stopSubscribing(win)

  const tool = getToolById(context.toolId)
  if (!tool?.subscribeToSessionHistory) return

  const cleanup = tool.subscribeToSessionHistory(
    context.projectPath,
    context.sessionId,
    (entry: HistoryEntry) => {
      if (!win.isDestroyed()) {
        win.webContents.send('history-viewer:new-entries', [entry])
      }
    },
    context.isolation
  )

  historySubscriptions.set(win, cleanup)
}

/** Stop any active subscription for the given window. */
function stopSubscribing(win: BrowserWindow): void {
  const cleanup = historySubscriptions.get(win)
  if (cleanup) {
    cleanup()
    historySubscriptions.delete(win)
  }
}

/** Close all History Viewer windows belonging to `projectPath` and tear down their live subscriptions. */
export function closeProjectHistoryViewerWindows(projectPath: string): void {
  if (!projectPath) return
  const target = normalizePathForCompare(projectPath)
  for (const [win, ctx] of [...historyViewerDataMap.entries()]) {
    if (normalizePathForCompare(ctx.projectPath) !== target) continue
    stopSubscribing(win)
    historyViewerDataMap.delete(win)
    if (!win.isDestroyed()) {
      win.close()
    }
  }
}

export interface OpenScopedHistoryViewerParams {
  projectPath: string
  sessionId: string
  toolId: string
  title: string
  editorWin: BrowserWindow
  getWindowIsolation: (win: BrowserWindow) => ProjectIsolationContext | null
  resolveIsolation: (projectPath: string) => ProjectIsolationContext
  loadEntries: (
    projectPath: string,
    sessionId: string,
    isolation: ProjectIsolationContext
  ) => Promise<HistoryEntry[]>
  openWindow?: (context: HistoryViewerContext) => BrowserWindow
}

/**
 * Load session history for `editorWin`'s current isolation scope and open a
 * History Viewer only if no isolation switch began or completed while loading.
 */
export async function openHistoryViewerIfScopeUnchanged(
  params: OpenScopedHistoryViewerParams
): Promise<BrowserWindow | null> {
  const { projectPath, sessionId, toolId, title, editorWin } = params
  if (editorWin.isDestroyed() || isProjectIsolationSwitching(projectPath)) {
    return null
  }
  const epochBefore = getProjectIsolationSwitchEpoch(projectPath)
  const isolationCtx =
    params.getWindowIsolation(editorWin) ?? params.resolveIsolation(projectPath)

  const entries = await params.loadEntries(projectPath, sessionId, isolationCtx)

  if (
    editorWin.isDestroyed() ||
    isProjectIsolationSwitching(projectPath) ||
    getProjectIsolationSwitchEpoch(projectPath) !== epochBefore
  ) {
    return null
  }
  const liveIso = params.getWindowIsolation(editorWin)
  if (liveIso && liveIso.isolated !== isolationCtx.isolated) {
    return null
  }

  const openFn = params.openWindow ?? createHistoryViewerWindow
  return openFn({
    projectPath,
    sessionId,
    toolId,
    title: title || 'Session History',
    entries,
    isolation: isolationCtx
  })
}

export function createHistoryViewerWindow(context: HistoryViewerContext): BrowserWindow {
  const win = new BrowserWindow({
    width: 780,
    height: 640,
    minWidth: 480,
    minHeight: 400,
    resizable: true,
    title: context.title || 'Session History',
    icon: appIconPath(join(__dirname, '../..')),
    backgroundColor: '#1e1e1e',
    modal: false,
    webPreferences: {
      preload: join(__dirname, '../preload/historyViewer.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.setMenuBarVisibility(false)

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  historyViewerDataMap.set(win, context)
  win.on('closed', () => {
    historyViewerDataMap.delete(win)
    stopSubscribing(win)
  })

  // Start live subscription only after the renderer has loaded its IPC listeners,
  // and only if this viewer was not invalidated/closed by a mode switch in the meantime.
  win.webContents.once('did-finish-load', () => {
    if (!win.isDestroyed() && historyViewerDataMap.get(win) === context) {
      subscribeToHistory(win, context)
    }
  })

  if (is.dev && rendererDevUrl) {
    win.loadURL(rendererDevUrl + '/?window=history-viewer')
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { window: 'history-viewer' }
    })
  }

  return win
}
