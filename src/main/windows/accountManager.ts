import { BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import { rendererDevUrl } from '../devEnv'
import { appIconPath } from '../platform'

let accountManagerWin: BrowserWindow | null = null

export function createAccountManagerWindow(parentWin?: BrowserWindow): BrowserWindow {
  // If already open, just focus it
  if (accountManagerWin && !accountManagerWin.isDestroyed()) {
    accountManagerWin.focus()
    return accountManagerWin
  }

  const win = new BrowserWindow({
    width: 560,
    height: 460,
    resizable: true,
    title: 'Manage Accounts',
    icon: appIconPath(join(__dirname, '../..')),
    backgroundColor: '#1e1e1e',
    parent: parentWin,
    modal: false,
    webPreferences: {
      preload: join(__dirname, '../preload/accountManager.js'),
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

  if (is.dev && rendererDevUrl) {
    win.loadURL(rendererDevUrl + '/?window=account-manager')
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { window: 'account-manager' }
    })
  }

  accountManagerWin = win
  win.on('closed', () => {
    accountManagerWin = null
  })

  return win
}
