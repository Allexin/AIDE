import { BrowserWindow, shell } from 'electron'
import { basename, join } from 'path'
import { is } from '@electron-toolkit/utils'
import { rendererDevUrl } from '../devEnv'
import { appIconPath, normalizePathForCompare } from '../platform'
import type { ProjectIsolationContext } from '../config/projectIsolation'

const accountManagerWindows = new Map<string, BrowserWindow>()
const accountManagerIsolation = new Map<BrowserWindow, ProjectIsolationContext>()

function projectAccountManagerKey(projectPath: string): string {
  return `project:${normalizePathForCompare(projectPath)}`
}

function accountManagerKey(isolationCtx?: ProjectIsolationContext | null): string {
  if (isolationCtx?.isolated && isolationCtx.projectPath) {
    return projectAccountManagerKey(isolationCtx.projectPath)
  }
  return 'global'
}

export function getAccountManagerIsolation(win: BrowserWindow): ProjectIsolationContext | null {
  return accountManagerIsolation.get(win) ?? null
}

export function isAccountManagerWindow(win: BrowserWindow): boolean {
  for (const existing of accountManagerWindows.values()) {
    if (existing === win) return true
  }
  return false
}

export function getAccountManagerWindow(
  isolationCtx?: ProjectIsolationContext | null
): BrowserWindow | null {
  const win = accountManagerWindows.get(accountManagerKey(isolationCtx))
  if (!win || win.isDestroyed()) return null
  return win
}

export function closeProjectAccountManagerWindow(projectPath: string): void {
  if (!projectPath) return
  const key = projectAccountManagerKey(projectPath)
  const win = accountManagerWindows.get(key)
  if (!win) return
  accountManagerWindows.delete(key)
  accountManagerIsolation.delete(win)
  if (!win.isDestroyed()) {
    win.close()
  }
}

export function createAccountManagerWindow(
  parentWin?: BrowserWindow,
  isolationCtx?: ProjectIsolationContext | null
): BrowserWindow {
  const isIsolated = Boolean(isolationCtx?.isolated && isolationCtx.projectPath)
  const key = accountManagerKey(isolationCtx)

  // If already open for this scope, just focus it
  const existing = accountManagerWindows.get(key)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized?.()) existing.restore?.()
    existing.focus()
    return existing
  }

  const title = isIsolated
    ? `Account Manager — ${basename(isolationCtx!.projectPath)} [Isolated]`
    : 'Manage Accounts'

  const win = new BrowserWindow({
    width: 560,
    height: 460,
    resizable: true,
    title,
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
    win.loadURL(rendererDevUrl + '/?window=account-manager')
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { window: 'account-manager' }
    })
  }

  accountManagerWindows.set(key, win)
  if (isIsolated && isolationCtx) {
    accountManagerIsolation.set(win, isolationCtx)
  }

  win.on('closed', () => {
    if (accountManagerWindows.get(key) === win) {
      accountManagerWindows.delete(key)
    }
    accountManagerIsolation.delete(win)
  })

  return win
}
