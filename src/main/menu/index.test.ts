import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import type { AccountScope, CliAccount } from '../config/accountStorage'
import type { CliTool } from '../pty/cliTools/types'

interface MockWindowBundle {
  win: BrowserWindow
  sent: Array<{ channel: string; args: unknown[] }>
}

const hoisted = vi.hoisted(() => ({
  focusedWindow: null as BrowserWindow | null,
  lastTemplate: [] as MenuItemConstructorOptions[],
  buildCount: 0,
  windowIsolation: new Map<BrowserWindow, ProjectIsolationContext>(),
  amIsolation: new Map<BrowserWindow, ProjectIsolationContext>(),
  amGlobalWindow: null as BrowserWindow | null,
  amWindowsByKey: new Map<string, BrowserWindow>(),
  tools: new Map<string, CliTool>(),
  accountsByScope: new Map<string, CliAccount[]>(),
  activeByScope: new Map<string, string | null>(),
  createAccountManagerWindow: vi.fn(),
  createSettingsWindow: vi.fn(),
  offerRestartAfterAccountChange: vi.fn(),
  accountLoadedByUser: vi.fn(),
  updateStoredAccount: vi.fn(),
  setActiveAccount: vi.fn()
}))

function scopeKey(scope?: AccountScope | null): string {
  if (!scope || scope === 'global' || !scope.isolated) return 'global'
  return `project:${scope.projectPath}`
}

vi.mock('electron', () => ({
  app: { quit: vi.fn() },
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn(async () => ({ response: 0 })) },
  Menu: {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => {
      hoisted.lastTemplate = template
      hoisted.buildCount += 1
      return { items: [] }
    }),
    setApplicationMenu: vi.fn()
  },
  MenuItem: class {},
  BrowserWindow: Object.assign(class {}, {
    getFocusedWindow: () => hoisted.focusedWindow,
    getAllWindows: () => []
  })
}))

vi.mock('../config/appState', () => ({
  getAppState: () => ({ recentProjects: [] }),
  getDefaultToolId: () => 'claude-code'
}))

vi.mock('../config/appConfig', () => ({
  getAppConfig: () => ({
    sessions: { maxRecentProjects: 10 },
    remote: { enabled: false },
    privacy: { maskEmails: false }
  })
}))

vi.mock('../windows/picker', () => ({ createPickerWindow: vi.fn() }))
vi.mock('../windows/remoteConnect', () => ({ openRemoteConnectWindow: vi.fn() }))
vi.mock('../windows/cliTools', () => ({ openCliToolsWindow: vi.fn() }))
vi.mock('../windows/projectTrust', () => ({ resolveProjectTrust: vi.fn() }))
vi.mock('../toolbar/processManager', () => ({ getRunningCount: () => 0, killAllProcesses: vi.fn() }))
vi.mock('./commandRegistry', () => ({ registerCommand: vi.fn() }))
vi.mock('../viewer/viewerService', () => ({ viewerService: { open: vi.fn() } }))
vi.mock('../webView/webViewService', () => ({ webViewService: { openManual: vi.fn() } }))
vi.mock('../config/features', () => ({ featureEnabled: () => true }))
vi.mock('../startupArgs', () => ({ getCommandLineArgumentsHelp: () => '' }))

vi.mock('../windows/editor', () => ({
  getWindowIsolationContext: (win: BrowserWindow) => hoisted.windowIsolation.get(win) ?? null
}))

vi.mock('../windows/accountManager', () => ({
  createAccountManagerWindow: (...args: unknown[]) => hoisted.createAccountManagerWindow(...args),
  getAccountManagerIsolation: (win: BrowserWindow) => hoisted.amIsolation.get(win) ?? null,
  isAccountManagerWindow: (win: BrowserWindow) =>
    win === hoisted.amGlobalWindow || hoisted.amIsolation.has(win),
  getAccountManagerWindow: (iso?: ProjectIsolationContext | null) => {
    if (iso?.isolated && iso.projectPath) {
      return hoisted.amWindowsByKey.get(iso.projectPath) ?? null
    }
    return hoisted.amGlobalWindow
  }
}))

vi.mock('../windows/settings', () => ({
  createSettingsWindow: (...args: unknown[]) => hoisted.createSettingsWindow(...args)
}))

vi.mock('../pty/cliTools/registry', () => ({
  getRegisteredTools: () => [...hoisted.tools.values()],
  getToolById: (id: string) => hoisted.tools.get(id),
  orderToolsWithDefault: (tools: CliTool[]) => tools
}))

vi.mock('../config/accountStorage', () => ({
  accountScopeFromIsolation: (iso?: ProjectIsolationContext | null): AccountScope =>
    iso?.isolated ? iso : 'global',
  accountScopeKey: (scope?: AccountScope | null) => scopeKey(scope),
  listAccounts: (_toolId: string, scope?: AccountScope) =>
    hoisted.accountsByScope.get(scopeKey(scope)) ?? [],
  getActiveAccount: (_toolId: string, scope?: AccountScope) =>
    hoisted.activeByScope.get(scopeKey(scope)) ?? null,
  setActiveAccount: (toolId: string, accountId: string | null, scope?: AccountScope) => {
    hoisted.activeByScope.set(scopeKey(scope), accountId)
    hoisted.setActiveAccount(toolId, accountId, scope)
  },
  updateAccount: (...args: unknown[]) => hoisted.updateStoredAccount(...args)
}))

vi.mock('../pty/registry', () => ({
  offerRestartAfterAccountChange: (...args: unknown[]) => hoisted.offerRestartAfterAccountChange(...args)
}))

vi.mock('../accounts/accountSwitch', () => ({
  accountLoadedByUser: (...args: unknown[]) => hoisted.accountLoadedByUser(...args)
}))

import {
  rebuildMenu,
  rebuildMenuIfAccountScopeChanged,
  setupMenu
} from './index'

function makeWindow(parent?: BrowserWindow | null): MockWindowBundle {
  const sent: Array<{ channel: string; args: unknown[] }> = []
  const win = {
    isDestroyed: () => false,
    getParentWindow: () => parent ?? null,
    webContents: {
      send: vi.fn((channel: string, ...args: unknown[]) => {
        sent.push({ channel, args })
      })
    }
  } as unknown as BrowserWindow
  return { win, sent }
}

function findCliSubmenu(): MenuItemConstructorOptions[] {
  const cli = hoisted.lastTemplate.find((item) => item.label === 'CLI')
  return (cli?.submenu as MenuItemConstructorOptions[]) ?? []
}

function findToolLoadSubmenu(toolName: string): MenuItemConstructorOptions[] {
  const loadAccount = findCliSubmenu().find((item) => item.label === 'Load Account')
  const tools = (loadAccount?.submenu as MenuItemConstructorOptions[]) ?? []
  const toolItem = tools.find((item) => item.label === toolName)
  return (toolItem?.submenu as MenuItemConstructorOptions[]) ?? []
}

beforeEach(() => {
  hoisted.focusedWindow = null
  hoisted.lastTemplate = []
  hoisted.buildCount = 0
  hoisted.windowIsolation.clear()
  hoisted.amIsolation.clear()
  hoisted.amWindowsByKey.clear()
  hoisted.amGlobalWindow = null
  hoisted.tools.clear()
  hoisted.accountsByScope.clear()
  hoisted.activeByScope.clear()
  vi.clearAllMocks()
})

describe('focus-aware CLI menu account scope', () => {
  it('rebuilds Load Account from focused editor scope, gates focus-change rebuilds by scope key, and scopes Manage Accounts / Settings / Load / Logout', async () => {
    const stdPathA = '/projects/menu-std-a'
    const stdPathB = '/projects/menu-std-b'
    const isoPath = '/projects/menu-iso'
    const stdCtxA = resolveProjectIsolationContext(stdPathA, { isolated: false })
    const stdCtxB = resolveProjectIsolationContext(stdPathB, { isolated: false })
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })

    const stdWinA = makeWindow()
    const stdWinB = makeWindow()
    const isoWin = makeWindow()
    const isoAm = makeWindow(isoWin.win)
    const globalAm = makeWindow(stdWinA.win)

    hoisted.windowIsolation.set(stdWinA.win, stdCtxA)
    hoisted.windowIsolation.set(stdWinB.win, stdCtxB)
    hoisted.windowIsolation.set(isoWin.win, isoCtx)
    hoisted.amIsolation.set(isoAm.win, isoCtx)
    hoisted.amWindowsByKey.set(isoPath, isoAm.win)
    hoisted.amGlobalWindow = globalAm.win

    const exportCredentials = vi.fn(async (iso?: ProjectIsolationContext) => ({
      token: iso?.isolated ? 'iso-current-token' : 'global-current-token'
    }))
    const getLoginIdentifier = vi.fn(async (iso?: ProjectIsolationContext) =>
      iso?.isolated ? 'iso-1@example.com' : 'global-1@example.com'
    )
    const importCredentials = vi.fn(async () => {})
    const clearCredentials = vi.fn(async () => {})

    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      hasAccountSystem: () => true,
      exportCredentials,
      getLoginIdentifier,
      importCredentials,
      clearCredentials
    } as unknown as CliTool)

    hoisted.accountsByScope.set('global', [
      {
        id: 'g-1',
        name: 'Global Personal',
        identifier: 'global-1@example.com',
        savedAt: '2026-01-01T00:00:00.000Z',
        credentials: { token: 'global-1' },
        revision: 1
      }
    ])
    hoisted.accountsByScope.set(`project:${isoPath}`, [
      {
        id: 'iso-1',
        name: 'Iso Active',
        identifier: 'iso-1@example.com',
        savedAt: '2026-01-01T00:00:00.000Z',
        credentials: { token: 'iso-1' },
        revision: 2
      },
      {
        id: 'iso-2',
        name: 'Iso Secondary',
        identifier: 'iso-2@example.com',
        savedAt: '2026-01-01T00:00:00.000Z',
        credentials: { token: 'iso-2' },
        revision: 1
      }
    ])
    hoisted.activeByScope.set(`project:${isoPath}`, 'iso-1')

    // Standard opened first, Isolated opened second
    const openProjects = new Map<string, BrowserWindow>([
      [stdPathA, stdWinA.win],
      [stdPathB, stdWinB.win],
      [isoPath, isoWin.win]
    ])
    hoisted.focusedWindow = stdWinA.win
    setupMenu(openProjects, vi.fn())

    // Initial menu shows global accounts
    expect(findToolLoadSubmenu('Claude Code').map((i) => i.label)).toContain('Global Personal')
    expect(findToolLoadSubmenu('Claude Code').map((i) => i.label)).not.toContain('Iso Secondary')

    // Switching focus between two Standard windows does NOT rebuild menu
    const countBeforeStdSwitch = hoisted.buildCount
    hoisted.focusedWindow = stdWinB.win
    expect(rebuildMenuIfAccountScopeChanged(stdCtxB, stdWinB.win)).toBe(false)
    expect(hoisted.buildCount).toBe(countBeforeStdSwitch)

    // Switching focus to Isolated window rebuilds menu with Isolated accounts
    hoisted.focusedWindow = isoWin.win
    expect(rebuildMenuIfAccountScopeChanged(isoCtx, isoWin.win)).toBe(true)
    expect(hoisted.buildCount).toBe(countBeforeStdSwitch + 1)
    expect(findToolLoadSubmenu('Claude Code').map((i) => i.label)).toContain('Iso Secondary')
    expect(findToolLoadSubmenu('Claude Code').map((i) => i.label)).not.toContain('Global Personal')

    // Re-focusing the same Isolated window does NOT rebuild menu again
    expect(rebuildMenuIfAccountScopeChanged(isoCtx, isoWin.win)).toBe(false)
    expect(hoisted.buildCount).toBe(countBeforeStdSwitch + 1)

    // CLI -> Manage Accounts... passes focused isolated window and its isolation context
    const manageAccountsItem = findCliSubmenu().find((i) => i.label === 'Manage Accounts...')!
    manageAccountsItem.click!(undefined as never, undefined as never, undefined as never)
    expect(hoisted.createAccountManagerWindow).toHaveBeenLastCalledWith(isoWin.win, isoCtx)

    // CLI -> Settings... passes focused isolated window (not first open window stdWinA)
    const settingsItem = findCliSubmenu().find((i) => i.label === 'Settings...')!
    settingsItem.click!(undefined as never, undefined as never, undefined as never)
    expect(hoisted.createSettingsWindow).toHaveBeenLastCalledWith(isoWin.win)

    // CLI -> Load Account -> Claude Code -> Iso Secondary loads strictly in isolated scope
    const loadIso2 = findToolLoadSubmenu('Claude Code').find((i) => i.label === 'Iso Secondary')!
    await (loadIso2.click as unknown as (m: unknown, w: unknown) => Promise<void>)(undefined, isoWin.win)

    expect(exportCredentials).toHaveBeenLastCalledWith(isoCtx)
    expect(getLoginIdentifier).toHaveBeenLastCalledWith(isoCtx)
    expect(hoisted.updateStoredAccount).toHaveBeenLastCalledWith(
      'claude-code',
      'iso-1',
      'iso-1@example.com',
      { token: 'iso-current-token' },
      2,
      isoCtx
    )
    expect(importCredentials).toHaveBeenLastCalledWith({ token: 'iso-2' }, isoCtx)
    expect(hoisted.setActiveAccount).toHaveBeenLastCalledWith('claude-code', 'iso-2', isoCtx)
    expect(hoisted.accountLoadedByUser).toHaveBeenLastCalledWith('claude-code', 'iso-2', isoCtx)
    expect(hoisted.offerRestartAfterAccountChange).toHaveBeenLastCalledWith('claude-code', isoWin.win, isoCtx)
    expect(isoWin.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(isoAm.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(stdWinA.sent).toEqual([])
    expect(stdWinB.sent).toEqual([])
    expect(globalAm.sent).toEqual([])

    // CLI -> Load Account -> Claude Code -> Logout clears strictly in isolated scope
    isoWin.sent.length = 0
    isoAm.sent.length = 0
    const logoutItem = findToolLoadSubmenu('Claude Code').find((i) => i.label === 'Logout')!
    await (logoutItem.click as unknown as (m: unknown, w: unknown) => Promise<void>)(undefined, isoWin.win)

    expect(clearCredentials).toHaveBeenLastCalledWith(isoCtx)
    expect(hoisted.setActiveAccount).toHaveBeenLastCalledWith('claude-code', null, isoCtx)
    expect(hoisted.offerRestartAfterAccountChange).toHaveBeenLastCalledWith('claude-code', isoWin.win, isoCtx)
    expect(isoWin.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(isoAm.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(stdWinA.sent).toEqual([])
    expect(globalAm.sent).toEqual([])

    // Switching focus back to Standard window rebuilds menu with global accounts
    hoisted.focusedWindow = stdWinA.win
    expect(rebuildMenuIfAccountScopeChanged(stdCtxA, stdWinA.win)).toBe(true)
    expect(findToolLoadSubmenu('Claude Code').map((i) => i.label)).toContain('Global Personal')

    // Logout from Standard window clears global scope and broadcasts only to non-isolated windows
    stdWinA.sent.length = 0
    stdWinB.sent.length = 0
    isoWin.sent.length = 0
    isoAm.sent.length = 0
    globalAm.sent.length = 0
    const stdLogout = findToolLoadSubmenu('Claude Code').find((i) => i.label === 'Logout')!
    await (stdLogout.click as unknown as (m: unknown, w: unknown) => Promise<void>)(undefined, stdWinA.win)

    expect(clearCredentials).toHaveBeenLastCalledWith(stdCtxA)
    expect(hoisted.setActiveAccount).toHaveBeenLastCalledWith('claude-code', null, 'global')
    expect(hoisted.offerRestartAfterAccountChange).toHaveBeenLastCalledWith('claude-code', stdWinA.win, stdCtxA)
    expect(stdWinA.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(stdWinB.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(globalAm.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(isoWin.sent).toEqual([])
    expect(isoAm.sent).toEqual([])

    // Rebuilding while global Account Manager is focused keeps global accounts even if isolated window exists
    hoisted.focusedWindow = globalAm.win
    rebuildMenu()
    expect(findToolLoadSubmenu('Claude Code').map((i) => i.label)).toContain('Global Personal')
  })

  it('aborts cleanly without recording active account, broadcasting, or offering restart if the target account is deleted during async auto-save', async () => {
    const isoPath = '/projects/menu-deleted-mid-autosave'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })
    const isoWin = makeWindow()
    hoisted.windowIsolation.set(isoWin.win, isoCtx)

    const importCredentials = vi.fn(async () => {})
    const exportCredentials = vi.fn(async () => {
      // Simulate another window deleting iso-2 while autoSaveCurrentCredentials awaits
      hoisted.accountsByScope.set(`project:${isoPath}`, [
        {
          id: 'iso-1',
          name: 'Iso Active',
          identifier: 'iso-1@example.com',
          savedAt: '2026-01-01T00:00:00.000Z',
          credentials: { token: 'iso-1' },
          revision: 1
        }
      ])
      return { token: 'fresh-iso-1' }
    })

    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      hasAccountSystem: () => true,
      exportCredentials,
      getLoginIdentifier: vi.fn(async () => 'iso-1@example.com'),
      importCredentials
    } as unknown as CliTool)

    hoisted.accountsByScope.set(`project:${isoPath}`, [
      {
        id: 'iso-1',
        name: 'Iso Active',
        identifier: 'iso-1@example.com',
        savedAt: '2026-01-01T00:00:00.000Z',
        credentials: { token: 'iso-1' },
        revision: 1
      },
      {
        id: 'iso-2',
        name: 'Iso Vanishing',
        identifier: 'iso-2@example.com',
        savedAt: '2026-01-01T00:00:00.000Z',
        credentials: { token: 'iso-2' },
        revision: 1
      }
    ])
    hoisted.activeByScope.set(`project:${isoPath}`, 'iso-1')

    const openProjects = new Map<string, BrowserWindow>([[isoPath, isoWin.win]])
    hoisted.focusedWindow = isoWin.win
    setupMenu(openProjects, vi.fn())

    const loadVanishing = findToolLoadSubmenu('Claude Code').find((i) => i.label === 'Iso Vanishing')!
    await (loadVanishing.click as unknown as (m: unknown, w: unknown) => Promise<void>)(undefined, isoWin.win)

    expect(importCredentials).not.toHaveBeenCalled()
    expect(hoisted.setActiveAccount).not.toHaveBeenCalled()
    expect(hoisted.accountLoadedByUser).not.toHaveBeenCalled()
    expect(hoisted.offerRestartAfterAccountChange).not.toHaveBeenCalled()
    expect(isoWin.sent).toEqual([])
  })
})
