import { Menu, MenuItem, BrowserWindow, dialog, app } from 'electron'
import type { RemoteServer } from '../remote'
import { basename } from 'path'
import { existsSync } from 'fs'
import { getAppState, getDefaultToolId } from '../config/appState'
import { getAppConfig } from '../config/appConfig'
import { createPickerWindow } from '../windows/picker'
import {
  createAccountManagerWindow,
  getAccountManagerIsolation,
  getAccountManagerWindow,
  isAccountManagerWindow
} from '../windows/accountManager'
import { createSettingsWindow } from '../windows/settings'
import { openRemoteConnectWindow } from '../windows/remoteConnect'
import { openCliToolsWindow } from '../windows/cliTools'
import { getRunningCount, killAllProcesses } from '../toolbar/processManager'
import { registerCommand } from './commandRegistry'
import { getRegisteredTools, getToolById, orderToolsWithDefault } from '../pty/cliTools/registry'
import {
  accountScopeFromIsolation,
  accountScopeKey,
  listAccounts,
  updateAccount as updateStoredAccount,
  getActiveAccount,
  setActiveAccount
} from '../config/accountStorage'
import { offerRestartAfterAccountChange } from '../pty/registry'
import { getCommandLineArgumentsHelp } from '../startupArgs'
import { accountLoadedByUser } from '../accounts/accountSwitch'
import { accountText } from '../accounts/accountDisplay'
import { broadcastScopedAccountsChanged } from '../accounts/accountScopeBroadcast'
import { viewerService } from '../viewer/viewerService'
import { webViewService } from '../webView/webViewService'
import { featureEnabled } from '../config/features'
import { normalizePathForCompare } from '../platform'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import {
  getWindowIsolationContext,
  type OpenProjectOptions,
  type OpenProjectResult
} from '../windows/editor'
import {
  resolveMenuOriginatingProject,
  runMenuLoadAccount,
  runMenuLogoutAccount
} from './menuTarget'
import { resolveProjectTrust, type ConfirmedProjectMode } from '../windows/projectTrust'

// Injected by setupMenu — avoids circular dep with windows/editor.ts
type OpenProjectFn = (path: string, options?: OpenProjectOptions) => Promise<OpenProjectResult>
let openProjectsRef: Map<string, BrowserWindow> | null = null
let openProjectFn: OpenProjectFn | null = null
let remoteServerRef: RemoteServer | null = null

function findOpenWindow(projectPath: string): BrowserWindow | null {
  if (!openProjectsRef) return null
  const direct = openProjectsRef.get(projectPath)
  if (direct) return direct
  const normalized = normalizePathForCompare(projectPath)
  for (const [openPath, win] of openProjectsRef) {
    if (normalizePathForCompare(openPath) === normalized) return win
  }
  return null
}

export function setRemoteServer(server: RemoteServer): void {
  remoteServerRef = server
}

// Per-window: does this editor have a file open?
const editorFileOpenMap = new Map<BrowserWindow, boolean>()

// True while switching projects — suppresses window-all-closed → app.quit()
let switchingProject = false
export function isSwitchingProject(): boolean { return switchingProject }

// Stored refs to Edit submenu items for direct .enabled updates (no full rebuild)
const editMenuItems: MenuItem[] = []

// Account scope key reflected by the currently installed application menu
let lastMenuAccountScopeKey = 'global'

function resolveMenuIsolation(
  projectPath: string,
  win?: BrowserWindow
): ProjectIsolationContext {
  return (win ? getWindowIsolationContext(win) : null) ?? resolveProjectIsolationContext(projectPath)
}

function resolveMenuAccountIsolation(
  clickWindow?: BrowserWindow | null,
  focusedWindow?: BrowserWindow | null
): ProjectIsolationContext | undefined {
  for (const candidate of [clickWindow, focusedWindow]) {
    if (!candidate) continue
    const amIso = getAccountManagerIsolation(candidate)
    if (amIso) return amIso
    if (isAccountManagerWindow(candidate)) return undefined
  }
  const originating = resolveMenuOriginatingProject(openProjectsRef, clickWindow, focusedWindow)
  return originating ? resolveMenuIsolation(originating.projectPath, originating.win) : undefined
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function getEditorWindow(): BrowserWindow | null {
  if (!openProjectsRef) return null
  return openProjectsRef.values().next().value ?? null
}

// Cheap update — just flips .enabled on stored refs, no rebuild
function updateEditEnabled(): void {
  const win = getEditorWindow()
  const enabled = win ? (editorFileOpenMap.get(win) ?? false) : false
  for (const item of editMenuItems) {
    item.enabled = enabled
  }
}

function sendEditCommand(command: string): void {
  const win = getEditorWindow()
  if (!win) return
  if (!(editorFileOpenMap.get(win) ?? false)) return
  win.webContents.send('menu:edit-command', command)
}

async function checkRunningAndProceed(
  win: BrowserWindow,
  action: () => Promise<void>
): Promise<void> {
  const count = getRunningCount(win)
  if (count === 0) {
    await action()
    return
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    title: 'AIDE',
    message: `${count} process${count !== 1 ? 'es are' : ' is'} still running.`,
    detail: 'Close AIDE anyway?',
    buttons: ['Yes', 'No'],
    defaultId: 1,
    cancelId: 1
  })
  if (response === 0) {
    killAllProcesses(win)
    await action()
  }
}

function switchProject(
  newPath: string,
  currentWin: BrowserWindow,
  confirmedMode?: ConfirmedProjectMode
): void {
  if (!openProjectFn || !openProjectsRef) return
  switchingProject = true
  currentWin.once('closed', () => {
    setImmediate(() => {
      void (async () => {
        try {
          if (!openProjectFn || !openProjectsRef) return
          const result = await openProjectFn(newPath, { confirmedMode })
          if (!result.success) {
            if (!result.canceled && result.error) {
              dialog.showErrorBox('AIDE', result.error)
            }
            createPickerWindow()
          }
        } finally {
          switchingProject = false
        }
      })()
    })
  })
  currentWin.destroy()
}

async function askWhereToOpen(parentWin: BrowserWindow): Promise<'current' | 'new' | null> {
  const { response } = await dialog.showMessageBox(parentWin, {
    type: 'question',
    title: 'AIDE',
    message: 'Where to open the project?',
    buttons: ['This Window', 'New Window', 'Cancel'],
    defaultId: 0,
    cancelId: 2
  })
  if (response === 0) return 'current'
  if (response === 1) return 'new'
  return null
}

async function openInNewWindow(
  projectPath: string,
  parentWindow?: BrowserWindow,
  confirmedMode?: ConfirmedProjectMode
): Promise<OpenProjectResult> {
  if (!openProjectFn) return { success: false, error: 'Project opener unavailable.' }
  const result = await openProjectFn(projectPath, { parentWindow, confirmedMode })
  if (!result.success && !result.canceled) {
    if (result.error) {
      dialog.showErrorBox('AIDE', result.error)
    }
    if (BrowserWindow.getAllWindows().length === 0) {
      createPickerWindow()
    }
  }
  return result
}

async function handleOpenFolder(): Promise<void> {
  const focused = BrowserWindow.getFocusedWindow()
  if (!focused) return

  // Find focused editor window (not just the first one in the map)
  const focusedEditorWin = openProjectsRef
    ? [...openProjectsRef.values()].find((w) => w.id === focused.id) ?? null
    : null

  if (focusedEditorWin) {
    const result = await dialog.showOpenDialog(focusedEditorWin, { properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return
    const newPath = result.filePaths[0]
    // Already open → just focus
    const existingWin = findOpenWindow(newPath)
    if (existingWin) {
      existingWin.focus()
      return
    }
    const choice = await askWhereToOpen(focusedEditorWin)
    if (!choice) return
    if (choice === 'new') {
      await openInNewWindow(newPath, focusedEditorWin)
    } else {
      const trust = await resolveProjectTrust(newPath, { parentWindow: focusedEditorWin })
      if (!trust.proceed) {
        if (!trust.canceled) dialog.showErrorBox('AIDE', trust.error)
        return
      }
      const confirmedMode: ConfirmedProjectMode | undefined = trust.isFirstOpen
        ? trust.isolated
          ? 'isolated'
          : 'standard'
        : undefined
      await checkRunningAndProceed(focusedEditorWin, async () => {
        switchProject(newPath, focusedEditorWin, confirmedMode)
      })
    }
  } else {
    const result = await dialog.showOpenDialog(focused, { properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return
    const newPath = result.filePaths[0]
    const existingWin = findOpenWindow(newPath)
    if (existingWin) {
      existingWin.focus()
      return
    }
    const openResult = await openInNewWindow(newPath, focused)
    if (openResult.success && !focused.isDestroyed()) {
      focused.close()
    }
  }
}

async function handleOpenRecent(projectPath: string): Promise<void> {
  if (!existsSync(projectPath)) {
    dialog.showErrorBox('AIDE', `Path no longer exists:\n${projectPath}`)
    return
  }

  // Already open → just focus
  const existingWin = findOpenWindow(projectPath)
  if (existingWin) {
    existingWin.focus()
    return
  }

  const focused = BrowserWindow.getFocusedWindow()
  if (!focused) return

  // Find focused editor window (not just the first one in the map)
  const focusedEditorWin = openProjectsRef
    ? [...openProjectsRef.values()].find((w) => w.id === focused.id) ?? null
    : null

  if (focusedEditorWin) {
    const choice = await askWhereToOpen(focusedEditorWin)
    if (!choice) return
    if (choice === 'new') {
      await openInNewWindow(projectPath, focusedEditorWin)
    } else {
      const trust = await resolveProjectTrust(projectPath, { parentWindow: focusedEditorWin })
      if (!trust.proceed) {
        if (!trust.canceled) dialog.showErrorBox('AIDE', trust.error)
        return
      }
      const confirmedMode: ConfirmedProjectMode | undefined = trust.isFirstOpen
        ? trust.isolated
          ? 'isolated'
          : 'standard'
        : undefined
      await checkRunningAndProceed(focusedEditorWin, async () => {
        switchProject(projectPath, focusedEditorWin, confirmedMode)
      })
    }
  } else {
    const openResult = await openInNewWindow(projectPath, focused)
    if (openResult.success && !focused.isDestroyed()) {
      focused.close()
    }
  }
}

/**
 * Auto-save current credentials into the tracked active account before switching.
 * Returns false if the user cancelled due to an identifier mismatch.
 */
async function autoSaveCurrentCredentials(
  toolId: string,
  isolationCtx?: ProjectIsolationContext
): Promise<boolean> {
  const scope = accountScopeFromIsolation(isolationCtx)
  const activeId = getActiveAccount(toolId, scope)
  if (!activeId) return true

  const t = getToolById(toolId)
  if (!t?.exportCredentials || !t?.getLoginIdentifier) return true

  // Capture the revision before reading credentials. If another process
  // rotates this account's token afterwards, our stale snapshot cannot
  // overwrite it.
  const saved = listAccounts(toolId, scope).find((a) => a.id === activeId)
  if (!saved) return true

  const [creds, currentIdentifier] = await Promise.all([
    t.exportCredentials(isolationCtx),
    t.getLoginIdentifier(isolationCtx)
  ])
  if (!creds || !currentIdentifier) return true

  if (saved.identifier !== currentIdentifier) {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      title: 'Account mismatch',
      message: accountText(`Account "${saved.name}" was saved as ${saved.identifier}, but currently logged in as ${currentIdentifier}.\n\nOverwrite "${saved.name}" credentials with the current login?`),
      buttons: ['Overwrite', 'Skip', 'Cancel'],
      defaultId: 0,
      cancelId: 2
    })
    if (response === 2) return false // Cancel — abort the switch entirely
    if (response === 1) return true  // Skip — proceed without saving
  }

  updateStoredAccount(toolId, activeId, currentIdentifier, creds, saved.revision, scope)
  return true
}

function broadcastAccountsChanged(isolationCtx?: ProjectIsolationContext | null): void {
  broadcastScopedAccountsChanged(openProjectsRef, isolationCtx, getWindowIsolationContext, getAccountManagerWindow)
}

function showCommandLineArgumentsHelp(): void {
  const parent = BrowserWindow.getFocusedWindow() ?? getEditorWindow() ?? undefined
  const options: Electron.MessageBoxOptions = {
    type: 'info',
    title: 'Command Line Arguments',
    message: 'Command Line Arguments',
    detail: getCommandLineArgumentsHelp(),
    buttons: ['OK']
  }
  if (parent) {
    dialog.showMessageBox(parent, options)
  } else {
    dialog.showMessageBox(options)
  }
}

// ── Full rebuild — call only when menu content changes (Open Recent / account scope) ──

export function rebuildMenu(focusedOverride?: BrowserWindow | null): void {
  editMenuItems.length = 0

  const state = getAppState()
  const config = getAppConfig()
  const recentProjects = state.recentProjects.slice(0, config.sessions.maxRecentProjects)

  const recentSubmenu: Electron.MenuItemConstructorOptions[] =
    recentProjects.length > 0
      ? recentProjects.map((p) => ({
          label: basename(p.path),
          click: (): void => { handleOpenRecent(p.path) }
        }))
      : [{ label: 'No recent projects', enabled: false }]

  const win = getEditorWindow()
  const editEnabled = win ? (editorFileOpenMap.get(win) ?? false) : false

  const focusedWindow = focusedOverride ?? BrowserWindow.getFocusedWindow()
  const menuIsolation = resolveMenuAccountIsolation(null, focusedWindow)
  const menuScope = accountScopeFromIsolation(menuIsolation)
  lastMenuAccountScopeKey = accountScopeKey(menuScope)

  // Build "Load Account" submenu per tool for the focused editor's account scope
  const loadAccountSubmenu: Electron.MenuItemConstructorOptions[] = []
  for (const tool of orderToolsWithDefault(getRegisteredTools(), getDefaultToolId())) {
    const cliTool = getToolById(tool.id)
    if (cliTool && !cliTool.hasAccountSystem()) continue

    const accs = listAccounts(tool.id, menuScope)
    const toolSubmenu: Electron.MenuItemConstructorOptions[] = []

    // Logout item — clears credentials locally without revoking tokens
    if (cliTool?.clearCredentials) {
      toolSubmenu.push({
        label: 'Logout',
        click: async (_menuItem, browserWindow): Promise<void> => {
          try {
            await runMenuLogoutAccount({
              openProjects: openProjectsRef,
              clickWindow: browserWindow as BrowserWindow | undefined,
              focusedWindow: BrowserWindow.getFocusedWindow(),
              resolveIsolation: resolveMenuIsolation,
              clearCredentials: (isolationCtx) => cliTool.clearCredentials!(isolationCtx),
              setActiveAccount: (isolationCtx) =>
                setActiveAccount(tool.id, null, accountScopeFromIsolation(isolationCtx)),
              broadcastAccountsChanged: (isolationCtx) => broadcastAccountsChanged(isolationCtx),
              rebuildMenu: () => rebuildMenu(),
              offerRestart: (targetWin, isolationCtx) =>
                offerRestartAfterAccountChange(tool.id, targetWin ?? getEditorWindow(), isolationCtx)
            })
          } catch (err) {
            dialog.showErrorBox(`${tool.name}: logout failed`, err instanceof Error ? err.message : String(err))
          }
        }
      })
      toolSubmenu.push({ type: 'separator' })
    }

    if (accs.length === 0) {
      toolSubmenu.push({ label: 'No saved accounts', enabled: false })
    } else {
      for (const acc of accs) {
        toolSubmenu.push({
          label: accountText(acc.name),
          click: async (_menuItem, browserWindow): Promise<void> => {
            const t = getToolById(tool.id)
            if (!t?.importCredentials) return
            let result: { loaded: boolean; targetWin: BrowserWindow | null; isolationCtx?: ProjectIsolationContext }
            try {
              result = await runMenuLoadAccount({
                openProjects: openProjectsRef,
                clickWindow: browserWindow as BrowserWindow | undefined,
                focusedWindow: BrowserWindow.getFocusedWindow(),
                resolveIsolation: resolveMenuIsolation,
                hasAccount: (isolationCtx) =>
                  listAccounts(tool.id, accountScopeFromIsolation(isolationCtx)).some((a) => a.id === acc.id),
                autoSaveCurrent: (isolationCtx) => autoSaveCurrentCredentials(tool.id, isolationCtx),
                importCredentials: async (isolationCtx) => {
                  const stored = listAccounts(tool.id, accountScopeFromIsolation(isolationCtx)).find((a) => a.id === acc.id)
                  if (!stored) return false
                  await t.importCredentials!(stored.credentials, isolationCtx)
                  return true
                }
              })
            } catch (err) {
              dialog.showErrorBox(accountText(`${tool.name}: loading "${acc.name}" failed`), accountText(err instanceof Error ? err.message : String(err)))
              return
            }
            if (!result.loaded) return
            const scope = accountScopeFromIsolation(result.isolationCtx)
            setActiveAccount(tool.id, acc.id, scope)
            accountLoadedByUser(tool.id, acc.id, result.isolationCtx)
            broadcastAccountsChanged(result.isolationCtx)
            await offerRestartAfterAccountChange(tool.id, result.targetWin ?? getEditorWindow(), result.isolationCtx)
          }
        })
      }
    }

    loadAccountSubmenu.push({ label: tool.name, submenu: toolSubmenu })
  }

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'Remote Connect',
      click: (): void => {
        if (!getAppConfig().remote.enabled) {
          const parent = [...(openProjectsRef?.values() ?? [])].find((w) => !w.isDestroyed())
          dialog.showMessageBox({
            type: 'info',
            title: 'Remote Access Disabled',
            message: 'Remote access is disabled.',
            detail: 'Enable it in Settings → Remote Access.',
            buttons: ['Open Settings', 'Cancel'],
            defaultId: 0,
            cancelId: 1
          }).then(({ response }) => {
            if (response === 0) createSettingsWindow(parent)
          })
          return
        }
        if (!remoteServerRef) {
          dialog.showMessageBox({ type: 'info', title: 'AIDE', message: 'Remote server not available.' })
          return
        }
        openRemoteConnectWindow(remoteServerRef.getPort())
      }
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Window',    click: (): void => { createPickerWindow() } },
        { label: 'Open Folder...', click: (): void => { handleOpenFolder() } },
        { label: 'Open Recent',   submenu: recentSubmenu },
        { type: 'separator' },
        {
          label: 'File Viewer',
          click: (): void => {
            if (!openProjectsRef) return
            const focused = BrowserWindow.getFocusedWindow()
            const targetPath = (focused
              ? [...openProjectsRef.entries()].find(([, w]) => w.id === focused.id)?.[0]
              : undefined) ?? openProjectsRef.keys().next().value
            if (targetPath) viewerService.open(targetPath)
          }
        },
        {
          label: 'Web View',
          click: (): void => {
            if (!openProjectsRef) return
            const focused = BrowserWindow.getFocusedWindow()
            const targetPath = (focused
              ? [...openProjectsRef.entries()].find(([, w]) => w.id === focused.id)?.[0]
              : undefined) ?? openProjectsRef.keys().next().value
            if (!targetPath) return
            if (!featureEnabled(targetPath, 'webView')) {
              const parent = openProjectsRef.get(targetPath)
              void dialog.showMessageBox(parent && !parent.isDestroyed() ? parent : undefined as never, {
                type: 'info',
                title: 'Web View Disabled',
                message: 'Web View is turned off in Settings.',
                detail: 'Enable it in Settings → Features.',
                buttons: ['Open Settings', 'Cancel'],
                defaultId: 0,
                cancelId: 1
              }).then(({ response }) => {
                if (response === 0) createSettingsWindow(parent && !parent.isDestroyed() ? parent : undefined)
              })
              return
            }
            webViewService.openManual(targetPath)
          }
        },
        { type: 'separator' },
        { label: 'Exit',          click: (): void => { app.quit() } }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo',  enabled: editEnabled, click: (): void => sendEditCommand('undo') },
        { label: 'Redo',  enabled: editEnabled, click: (): void => sendEditCommand('redo') },
        { type: 'separator' },
        { label: 'Cut',   enabled: editEnabled, click: (): void => sendEditCommand('cut') },
        { label: 'Copy',  enabled: editEnabled, click: (): void => sendEditCommand('copy') },
        { label: 'Paste', enabled: editEnabled, click: (): void => sendEditCommand('paste') }
      ]
    },
    {
      label: 'CLI',
      submenu: [
        {
          label: 'Manage CLI Tools...',
          click: (): void => {
            const parent = getEditorWindow()
            if (parent) openCliToolsWindow(parent)
          }
        },
        { type: 'separator' },
        {
          label: 'Manage Accounts...',
          click: (_menuItem, browserWindow): void => {
            const originating = resolveMenuOriginatingProject(
              openProjectsRef,
              browserWindow as BrowserWindow | undefined,
              BrowserWindow.getFocusedWindow()
            )
            const isolationCtx = originating
              ? resolveMenuIsolation(originating.projectPath, originating.win)
              : undefined
            const parent = originating?.win ?? getEditorWindow() ?? undefined
            createAccountManagerWindow(parent, isolationCtx)
          }
        },
        { type: 'separator' },
        { label: 'Load Account', submenu: loadAccountSubmenu },
        { type: 'separator' },
        {
          label: 'Settings...',
          click: (_menuItem, browserWindow): void => {
            const originating = resolveMenuOriginatingProject(
              openProjectsRef,
              browserWindow as BrowserWindow | undefined,
              BrowserWindow.getFocusedWindow()
            )
            const parent = originating?.win ?? getEditorWindow() ?? undefined
            createSettingsWindow(parent)
          }
        }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Command Line Arguments',
          click: (): void => { showCommandLineArgumentsHelp() }
        }
      ]
    }
  ]

  const appMenu = Menu.buildFromTemplate(template)

  // Store Edit submenu item refs for future .enabled updates without rebuild
  const editMenu = appMenu.items.find((i) => i.label === 'Edit')
  if (editMenu?.submenu) {
    for (const item of editMenu.submenu.items) {
      if (item.type !== 'separator') editMenuItems.push(item)
    }
  }

  Menu.setApplicationMenu(appMenu)
}

// ── Public API ─────────────────────────────────────────────────────────────────

export function rebuildMenuIfAccountScopeChanged(
  isolationCtx?: ProjectIsolationContext | null,
  focusedWin?: BrowserWindow | null
): boolean {
  const nextKey = accountScopeKey(accountScopeFromIsolation(isolationCtx))
  if (nextKey === lastMenuAccountScopeKey) return false
  rebuildMenu(focusedWin)
  return true
}

export function setEditorFileOpen(win: BrowserWindow, hasFile: boolean): void {
  editorFileOpenMap.set(win, hasFile)
  updateEditEnabled()
}

export function removeEditorWindow(win: BrowserWindow): void {
  editorFileOpenMap.delete(win)
  updateEditEnabled()
}

export function setupMenu(
  openProjects: Map<string, BrowserWindow>,
  openProject: OpenProjectFn
): void {
  openProjectsRef = openProjects
  openProjectFn = openProject

  registerCommand('file.newWindow',  () => { createPickerWindow() })
  registerCommand('file.openFolder', () => handleOpenFolder())
  registerCommand('file.exit',       () => app.quit())
  registerCommand('edit.undo',       () => sendEditCommand('undo'))
  registerCommand('edit.redo',       () => sendEditCommand('redo'))
  registerCommand('edit.cut',        () => sendEditCommand('cut'))
  registerCommand('edit.copy',       () => sendEditCommand('copy'))
  registerCommand('edit.paste',      () => sendEditCommand('paste'))

  rebuildMenu()
}
