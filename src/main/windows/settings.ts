import { BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import { rendererDevUrl } from '../devEnv'
import { appIconPath } from '../platform'

const settingsWindows = new Map<BrowserWindow | null, BrowserWindow>()

export function createSettingsWindow(parentWin?: BrowserWindow): BrowserWindow {
  const key = parentWin && !parentWin.isDestroyed() ? parentWin : null
  const existing = settingsWindows.get(key)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized?.()) existing.restore?.()
    existing.focus()
    return existing
  }

  const title = 'AIDE Settings'
  const win = new BrowserWindow({
    width: 620,
    height: 560,
    minWidth: 480,
    minHeight: 400,
    resizable: true,
    title,
    icon: appIconPath(join(__dirname, '../..')),
    backgroundColor: '#1e1e1e',
    parent: key ?? undefined,
    modal: false,
    webPreferences: {
      preload: join(__dirname, '../preload/settings.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.setMenuBarVisibility(false)

  win.on('page-title-updated', (event) => {
    event.preventDefault()
  })
  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) win.setTitle(title)
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (is.dev && rendererDevUrl) {
    win.loadURL(rendererDevUrl + '/?window=settings')
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { window: 'settings' }
    })
  }

  settingsWindows.set(key, win)
  win.on('closed', () => {
    if (settingsWindows.get(key) === win) {
      settingsWindows.delete(key)
    }
  })

  return win
}
