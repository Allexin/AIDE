import { BrowserWindow, screen, shell } from 'electron'
import { basename, join } from 'path'
import { is } from '@electron-toolkit/utils'
import { rendererDevUrl } from '../devEnv'
import { appIconPath } from '../platform'
import { readProjectSettings, writeProjectSettings, type ViewerBounds } from '../config/projectConfig'

/**
 * Floating Web View window: owned by its editor window (`parent: editorWin`),
 * so it stays above that window only and minimizes and closes with it.
 * Closing it unloads the page and destroys the window (freeing audio/mic/WebSocket).
 */

function defaultBounds(parent: BrowserWindow): ViewerBounds {
  const area = screen.getDisplayMatching(parent.getBounds()).workArea
  const width = Math.min(1040, Math.floor(area.width / 2))
  const height = Math.min(860, area.height - 40)
  return { x: area.x + area.width - width - 24, y: area.y + 24, width, height }
}

/** Saved bounds when they are still visible on a display, else the default. */
function initialBounds(parent: BrowserWindow, projectPath: string): ViewerBounds {
  const saved = readProjectSettings(projectPath).webViewBounds
  if (saved) {
    const area = screen.getDisplayMatching(saved).workArea
    const visible =
      saved.x < area.x + area.width - 50 &&
      saved.x + saved.width > area.x + 50 &&
      saved.y >= area.y - 10 &&
      saved.y < area.y + area.height - 50
    if (visible) return saved
  }
  return defaultBounds(parent)
}

export function saveWebViewBounds(win: BrowserWindow, projectPath: string): void {
  if (win.isDestroyed() || win.isMinimized() || win.isMaximized()) return
  try {
    writeProjectSettings(projectPath, {
      ...readProjectSettings(projectPath),
      webViewBounds: win.getBounds()
    })
  } catch {
    /* bounds are a convenience */
  }
}

export function createWebViewWindow(
  parent: BrowserWindow,
  projectPath: string,
  onUserClose: () => void
): BrowserWindow {
  const win = new BrowserWindow({
    ...initialBounds(parent, projectPath),
    minWidth: 400,
    minHeight: 300,
    parent,
    modal: false,
    show: false,
    title: `Web View — ${basename(projectPath)}`,
    icon: appIconPath(join(__dirname, '../..')),
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: join(__dirname, '../preload/webView.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true
    }
  })
  win.setMenuBarVisibility(false)

  // Outer chrome window never navigates away; external links open in system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
  })

  const persistBounds = (): void => saveWebViewBounds(win, projectPath)
  win.on('moved', persistBounds)
  win.on('resized', persistBounds)

  win.on('close', (event) => {
    persistBounds()
    if (parent.isDestroyed()) return
    event.preventDefault()
    onUserClose()
  })

  if (is.dev && rendererDevUrl) {
    void win.loadURL(rendererDevUrl + '/?window=web-view')
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'), { query: { window: 'web-view' } })
  }

  return win
}
