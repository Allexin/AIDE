import { tmpdir } from 'os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import type { AccountScope, CliAccount, CliAccountInfo } from '../config/accountStorage'
import type { CliTool } from '../pty/cliTools/types'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
type SendHandler = (event: IpcMainEvent, ...args: unknown[]) => unknown

interface MockWindowBundle {
  win: BrowserWindow
  sender: WebContents
  sent: Array<{ channel: string; args: unknown[] }>
}

const hoisted = vi.hoisted(() => ({
  invokeHandlers: new Map<string, InvokeHandler>(),
  onHandlers: new Map<string, SendHandler>(),
  senderToWindow: new Map<WebContents, BrowserWindow>(),
  windowIsolation: new Map<BrowserWindow, ProjectIsolationContext>(),
  amIsolation: new Map<BrowserWindow, ProjectIsolationContext>(),
  amGlobalWindow: null as BrowserWindow | null,
  amWindowsByKey: new Map<string, BrowserWindow>(),
  tools: new Map<string, CliTool>(),
  currentAccountDisplay: vi.fn(),
  accountLoadedByUser: vi.fn(),
  offerRestartAfterAccountChange: vi.fn(),
  rebuildMenu: vi.fn(),
  notifyLogObservers: vi.fn(),
  maskEmails: false,
  viewerPagesStayInProject: false,
  viewerPagesNetwork: false,
  editorConfig: {
    swapPanelsOnFocus: true,
    saveMode: 'ask' as 'auto' | 'ask' | 'readonly',
    fontSize: 14,
    maxFileSizeMb: 5,
    fontFamily: 'Consolas',
    minimap: false,
    wordWrap: 'off',
    lineNumbers: 'on',
    tabSize: 2
  },
  terminalFontSize: 14,
  toolConfigs: {} as Record<string, Record<string, unknown>>,
  storageCalls: [] as Array<{ fn: string; args: unknown[] }>,
  listAccountsImpl: vi.fn((_toolId: string, _scope?: AccountScope): CliAccount[] => []),
  listAccountInfosImpl: vi.fn((_toolId: string, _now?: number, _scope?: AccountScope): CliAccountInfo[] => []),
  getActiveAccountImpl: vi.fn((_toolId: string, _scope?: AccountScope): string | null => null),
  setActiveAccountImpl: vi.fn(),
  saveAccountImpl: vi.fn((_toolId: string, name: string, identifier: string, _creds?: Record<string, unknown>, _scope?: AccountScope): CliAccountInfo => ({
    id: `saved-${name}`,
    name,
    identifier,
    savedAt: '2026-01-01T00:00:00.000Z',
    inPool: false,
    exhausted: false,
    exhaustedUntil: null
  })),
  updateAccountImpl: vi.fn((_toolId: string, accountId: string, identifier: string, _creds?: Record<string, unknown>, _rev?: number, _scope?: AccountScope): CliAccountInfo => ({
    id: accountId,
    name: 'Updated',
    identifier,
    savedAt: '2026-01-01T00:00:00.000Z',
    inPool: false,
    exhausted: false,
    exhaustedUntil: null
  })),
  deleteAccountImpl: vi.fn(),
  setAccountInPoolImpl: vi.fn(),
  moveAccountImpl: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false, on: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: InvokeHandler) => {
      hoisted.invokeHandlers.set(channel, handler)
    }),
    on: vi.fn((channel: string, handler: SendHandler) => {
      hoisted.onHandlers.set(channel, handler)
    })
  },
  dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
  session: { fromPartition: () => ({}), defaultSession: {} },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  nativeImage: { createFromPath: vi.fn() },
  clipboard: { readText: vi.fn(), writeText: vi.fn() },
  BrowserWindow: Object.assign(class {}, {
    fromWebContents: (sender: WebContents) => hoisted.senderToWindow.get(sender) ?? null,
    getAllWindows: () => []
  })
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

vi.mock('../windows/editor', () => ({
  getWindowIsolationContext: (win: BrowserWindow) => hoisted.windowIsolation.get(win) ?? null,
  openProjectAndTrack: vi.fn()
}))

vi.mock('../windows/accountManager', () => ({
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

vi.mock('../accounts/accountInfo', () => ({
  currentAccountDisplay: (...args: unknown[]) => hoisted.currentAccountDisplay(...args)
}))

vi.mock('../accounts/accountSwitch', () => ({
  accountLoadedByUser: (...args: unknown[]) => hoisted.accountLoadedByUser(...args)
}))

vi.mock('../pty/registry', () => ({
  ptyRegistry: new Map(),
  pickerEditorMap: new Map(),
  offerRestartAfterAccountChange: (...args: unknown[]) => hoisted.offerRestartAfterAccountChange(...args)
}))

vi.mock('../pty/cliTools/registry', () => ({
  assertToolAllowedInProject: () => ({ allowed: true }),
  getRegisteredTools: () => [...hoisted.tools.values()],
  getToolById: (id: string) => hoisted.tools.get(id),
  getDefaultTool: () => undefined,
  orderToolsWithDefault: (tools: CliTool[]) => tools
}))

vi.mock('../pty/cliTools/cliLogger', () => ({
  cliLog: vi.fn(),
  initCliLogger: vi.fn(),
  notifyLogObservers: (...args: unknown[]) => hoisted.notifyLogObservers(...args)
}))

vi.mock('../config/accountStorage', () => ({
  accountScopeFromIsolation: (iso?: ProjectIsolationContext | null): AccountScope =>
    iso?.isolated ? iso : 'global',
  listAccounts: (...args: [string, AccountScope?]) => hoisted.listAccountsImpl(...args),
  listAccountInfos: (...args: [string, number?, AccountScope?]) => hoisted.listAccountInfosImpl(...args),
  getActiveAccount: (...args: [string, AccountScope?]) => hoisted.getActiveAccountImpl(...args),
  setActiveAccount: (...args: unknown[]) => hoisted.setActiveAccountImpl(...args),
  saveAccount: (...args: [string, string, string, Record<string, unknown>, AccountScope?]) =>
    hoisted.saveAccountImpl(...args),
  updateAccount: (...args: [string, string, string, Record<string, unknown>, number, AccountScope?]) =>
    hoisted.updateAccountImpl(...args),
  deleteAccount: (...args: unknown[]) => hoisted.deleteAccountImpl(...args),
  setAccountInPool: (...args: unknown[]) => hoisted.setAccountInPoolImpl(...args),
  moveAccount: (...args: unknown[]) => hoisted.moveAccountImpl(...args)
}))

vi.mock('../config/appConfig', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/appConfig')>()
  return {
    ...actual,
    getAppConfig: () => ({
      ...actual.getAppConfig(),
      editor: { ...hoisted.editorConfig },
      terminal: { fontSize: hoisted.terminalFontSize },
      privacy: {
        maskEmails: hoisted.maskEmails,
        viewerPagesStayInProject: hoisted.viewerPagesStayInProject,
        viewerPagesNetwork: hoisted.viewerPagesNetwork
      }
    }),
    getToolConfig: (toolId: string) => hoisted.toolConfigs[toolId] ?? {},
    updateToolConfig: vi.fn((toolId: string, next: Record<string, unknown>) => {
      hoisted.toolConfigs[toolId] = { ...next }
    }),
    updateAppConfig: vi.fn((patch: {
      editor?: typeof hoisted.editorConfig
      terminal?: { fontSize: number }
      privacy?: {
        maskEmails?: boolean
        viewerPagesStayInProject?: boolean
        viewerPagesNetwork?: boolean
      }
    }) => {
      if (patch.editor) {
        hoisted.editorConfig = { ...hoisted.editorConfig, ...patch.editor }
      }
      if (patch.terminal) {
        hoisted.terminalFontSize = patch.terminal.fontSize
      }
      if (patch.privacy) {
        if (patch.privacy.maskEmails !== undefined) hoisted.maskEmails = patch.privacy.maskEmails
        if (patch.privacy.viewerPagesStayInProject !== undefined) {
          hoisted.viewerPagesStayInProject = patch.privacy.viewerPagesStayInProject
        }
        if (patch.privacy.viewerPagesNetwork !== undefined) {
          hoisted.viewerPagesNetwork = patch.privacy.viewerPagesNetwork
        }
      }
    })
  }
})

vi.mock('../config/appState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/appState')>()
  return {
    ...actual,
    getActivatedTools: () => [...hoisted.tools.keys()],
    getDefaultToolId: () => 'claude-code'
  }
})

vi.mock('../menu', () => ({
  setEditorFileOpen: vi.fn(),
  rebuildMenu: (...args: unknown[]) => hoisted.rebuildMenu(...args)
}))

import { setupIpcHandlers } from './index'
import {
  loadSettingsAccountIdentifiers,
  type SettingsAccountTool
} from '../../shared/settingsAccounts'
import {
  cloneSettingsValue,
  saveSettingsWithBaseline,
  type SettingsMergeApi
} from '../../shared/settingsMerge'
import { CLI_FONT_SCALE_KEY } from '../../shared/terminalFont'
import { EVENT_MESSAGES_KEY } from '../pipeline/eventRelay'

function makeWindow(parent?: BrowserWindow | null): MockWindowBundle {
  const sent: Array<{ channel: string; args: unknown[] }> = []
  const sender = {
    send: vi.fn((channel: string, ...args: unknown[]) => {
      sent.push({ channel, args })
    })
  } as unknown as WebContents
  const win = {
    isDestroyed: () => false,
    isFocused: () => true,
    getParentWindow: () => parent ?? null,
    webContents: sender
  } as unknown as BrowserWindow
  hoisted.senderToWindow.set(sender, win)
  return { win, sender, sent }
}

beforeEach(() => {
  hoisted.invokeHandlers.clear()
  hoisted.onHandlers.clear()
  hoisted.senderToWindow.clear()
  hoisted.windowIsolation.clear()
  hoisted.amIsolation.clear()
  hoisted.amWindowsByKey.clear()
  hoisted.amGlobalWindow = null
  hoisted.tools.clear()
  hoisted.maskEmails = false
  hoisted.viewerPagesStayInProject = false
  hoisted.viewerPagesNetwork = false
  hoisted.toolConfigs = {}
  hoisted.editorConfig = {
    swapPanelsOnFocus: true,
    saveMode: 'ask',
    fontSize: 14,
    maxFileSizeMb: 5,
    fontFamily: 'Consolas',
    minimap: false,
    wordWrap: 'off',
    lineNumbers: 'on',
    tabSize: 2
  }
  hoisted.terminalFontSize = 14
  vi.clearAllMocks()
})

describe('scoped accounts:* IPC handlers and broadcasts', () => {
  it('resolves Account Manager scope first, keeps global AM global, and lets Settings inherit parent editor isolation', async () => {
    const isoPathA = '/projects/ipc-iso-a'
    const stdPath = '/projects/ipc-std'
    const isoCtxA = resolveProjectIsolationContext(isoPathA, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(stdPath, { isolated: false })

    const stdEditor = makeWindow()
    const isoEditorA = makeWindow()
    hoisted.windowIsolation.set(stdEditor.win, stdCtx)
    hoisted.windowIsolation.set(isoEditorA.win, isoCtxA)

    // Isolated AM with NO parent resolves isoCtxA via getAccountManagerIsolation
    const isoAmA = makeWindow(null)
    hoisted.amIsolation.set(isoAmA.win, isoCtxA)
    hoisted.amWindowsByKey.set(isoPathA, isoAmA.win)

    // Global AM stays global even if parent were isolated
    const globalAm = makeWindow(isoEditorA.win)
    hoisted.amGlobalWindow = globalAm.win

    // Settings child of isolated editor resolves isolated logins via parent window
    const isoSettings = makeWindow(isoEditorA.win)
    const stdSettings = makeWindow(stdEditor.win)

    const getLoginIdentifier = vi.fn(async (iso?: ProjectIsolationContext) =>
      iso?.isolated ? `iso:${iso.projectPath}` : 'global@example.com'
    )
    const refreshAccountState = vi.fn(async () => {})
    const accountHint = vi.fn(async (iso?: ProjectIsolationContext) =>
      iso?.isolated ? 'isolated-hint' : 'global-hint'
    )
    hoisted.tools.set('opencode', {
      id: 'opencode',
      name: 'OpenCode',
      getLoginIdentifier,
      refreshAccountState,
      accountHint,
      isLoggedIn: vi.fn(async () => true)
    } as unknown as CliTool)

    const openProjects = new Map<string, BrowserWindow>([
      [stdPath, stdEditor.win],
      [isoPathA, isoEditorA.win]
    ])
    setupIpcHandlers(openProjects)

    const getLoginId = hoisted.invokeHandlers.get('accounts:get-login-identifier')!
    const getCurrentInfo = hoisted.invokeHandlers.get('accounts:get-current-info')!
    const refreshState = hoisted.invokeHandlers.get('accounts:refresh-state')!
    const getHint = hoisted.invokeHandlers.get('accounts:get-hint')!

    expect(await getLoginId({ sender: isoAmA.sender } as IpcMainInvokeEvent, 'opencode')).toBe(`iso:${isoPathA}`)
    expect(await getLoginId({ sender: globalAm.sender } as IpcMainInvokeEvent, 'opencode')).toBe('global@example.com')
    expect(await getLoginId({ sender: isoSettings.sender } as IpcMainInvokeEvent, 'opencode')).toBe(`iso:${isoPathA}`)
    expect(await getLoginId({ sender: stdSettings.sender } as IpcMainInvokeEvent, 'opencode')).toBe('global@example.com')

    await getCurrentInfo({ sender: isoEditorA.sender } as IpcMainInvokeEvent, 'opencode')
    expect(hoisted.currentAccountDisplay).toHaveBeenLastCalledWith('opencode', isoCtxA)

    await refreshState({ sender: isoAmA.sender } as IpcMainInvokeEvent, 'opencode')
    expect(refreshAccountState).toHaveBeenLastCalledWith(isoCtxA)

    expect(await getHint({ sender: isoAmA.sender } as IpcMainInvokeEvent, 'opencode')).toBe('isolated-hint')
    expect(accountHint).toHaveBeenLastCalledWith(isoCtxA)
    expect(await getHint({ sender: globalAm.sender } as IpcMainInvokeEvent, 'opencode')).toBe('global-hint')
    expect(accountHint).toHaveBeenLastCalledWith(undefined)
  })

  it('threads scope through list, save-current, get-active, set-in-pool, move, delete, update, load, and scopes broadcasts', async () => {
    const isoPathA = '/projects/ipc-scope-a'
    const isoPathB = '/projects/ipc-scope-b'
    const stdPath = '/projects/ipc-scope-std'
    const isoCtxA = resolveProjectIsolationContext(isoPathA, { isolated: true })
    const isoCtxB = resolveProjectIsolationContext(isoPathB, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(stdPath, { isolated: false })

    const stdEditor = makeWindow()
    const isoEditorA = makeWindow()
    const isoEditorB = makeWindow()
    hoisted.windowIsolation.set(stdEditor.win, stdCtx)
    hoisted.windowIsolation.set(isoEditorA.win, isoCtxA)
    hoisted.windowIsolation.set(isoEditorB.win, isoCtxB)

    const isoAmA = makeWindow(isoEditorA.win)
    hoisted.amIsolation.set(isoAmA.win, isoCtxA)
    hoisted.amWindowsByKey.set(isoPathA, isoAmA.win)

    const globalAm = makeWindow(stdEditor.win)
    hoisted.amGlobalWindow = globalAm.win

    const isLoggedIn = vi.fn(async () => true)
    const getLoginIdentifier = vi.fn(async (iso?: ProjectIsolationContext) =>
      iso?.isolated ? 'iso-a@example.com' : 'global@example.com'
    )
    const exportCredentials = vi.fn(async (iso?: ProjectIsolationContext) => ({
      token: iso?.isolated ? 'iso-token' : 'global-token'
    }))
    const importCredentials = vi.fn(async () => {})

    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      isLoggedIn,
      getLoginIdentifier,
      exportCredentials,
      importCredentials
    } as unknown as CliTool)

    const storedIsoAccount: CliAccount = {
      id: 'acc-iso-1',
      name: 'Work Iso',
      identifier: 'iso-a@example.com',
      savedAt: '2026-01-01T00:00:00.000Z',
      credentials: { token: 'iso-saved-token' },
      revision: 3
    }
    const storedIsoTarget: CliAccount = {
      id: 'acc-iso-2',
      name: 'Backup Iso',
      identifier: 'iso-a-2@example.com',
      savedAt: '2026-01-01T00:00:00.000Z',
      credentials: { token: 'iso-target-token' },
      revision: 1
    }

    hoisted.listAccountsImpl.mockImplementation((_toolId, scope) =>
      scope && scope !== 'global' ? [storedIsoAccount, storedIsoTarget] : []
    )
    hoisted.getActiveAccountImpl.mockImplementation((_toolId, scope) =>
      scope && scope !== 'global' ? 'acc-iso-1' : 'acc-global-1'
    )

    const openProjects = new Map<string, BrowserWindow>([
      [stdPath, stdEditor.win],
      [isoPathA, isoEditorA.win],
      [isoPathB, isoEditorB.win]
    ])
    setupIpcHandlers(openProjects)

    const isoEvent = { sender: isoAmA.sender } as IpcMainInvokeEvent
    const globalEvent = { sender: globalAm.sender } as IpcMainInvokeEvent

    // list
    hoisted.invokeHandlers.get('accounts:list')!(isoEvent, 'claude-code')
    expect(hoisted.listAccountInfosImpl).toHaveBeenLastCalledWith('claude-code', undefined, isoCtxA)

    // save-current (isolated) -> broadcasts ONLY to isoEditorA + isoAmA
    await hoisted.invokeHandlers.get('accounts:save-current')!(isoEvent, 'claude-code', 'NewIso')
    expect(exportCredentials).toHaveBeenLastCalledWith(isoCtxA)
    expect(getLoginIdentifier).toHaveBeenLastCalledWith(isoCtxA)
    expect(hoisted.saveAccountImpl).toHaveBeenLastCalledWith(
      'claude-code',
      'NewIso',
      'iso-a@example.com',
      { token: 'iso-token' },
      isoCtxA
    )
    expect(hoisted.setActiveAccountImpl).toHaveBeenLastCalledWith('claude-code', 'saved-NewIso', isoCtxA)
    expect(isoEditorA.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(isoAmA.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(stdEditor.sent).toEqual([])
    expect(isoEditorB.sent).toEqual([])
    expect(globalAm.sent).toEqual([])

    // get-active
    expect(await hoisted.invokeHandlers.get('accounts:get-active')!(isoEvent, 'claude-code')).toBe('acc-iso-1')
    expect(isLoggedIn).toHaveBeenLastCalledWith(isoCtxA)
    expect(hoisted.getActiveAccountImpl).toHaveBeenLastCalledWith('claude-code', isoCtxA)

    // set-in-pool & move
    hoisted.invokeHandlers.get('accounts:set-in-pool')!(isoEvent, 'claude-code', 'acc-iso-1', true)
    expect(hoisted.setAccountInPoolImpl).toHaveBeenLastCalledWith('claude-code', 'acc-iso-1', true, isoCtxA)

    hoisted.invokeHandlers.get('accounts:move')!(isoEvent, 'claude-code', 'acc-iso-1', 1)
    expect(hoisted.moveAccountImpl).toHaveBeenLastCalledWith('claude-code', 'acc-iso-1', 1, isoCtxA)

    // update
    await hoisted.invokeHandlers.get('accounts:update')!(isoEvent, 'claude-code', 'acc-iso-1')
    expect(hoisted.listAccountsImpl).toHaveBeenLastCalledWith('claude-code', isoCtxA)
    expect(hoisted.updateAccountImpl).toHaveBeenLastCalledWith(
      'claude-code',
      'acc-iso-1',
      'iso-a@example.com',
      { token: 'iso-token' },
      3,
      isoCtxA
    )
    expect(hoisted.setActiveAccountImpl).toHaveBeenLastCalledWith('claude-code', 'acc-iso-1', isoCtxA)

    // load (isolated) -> auto-saves current in isolated scope, imports with isoCtxA, marks loaded in isoCtxA, restarts isoCtxA
    isoEditorA.sent.length = 0
    stdEditor.sent.length = 0
    isoEditorB.sent.length = 0
    isoAmA.sent.length = 0
    globalAm.sent.length = 0

    const loaded = await hoisted.invokeHandlers.get('accounts:load')!(isoEvent, 'claude-code', 'acc-iso-2', 'check')
    expect(loaded).toBe(true)
    expect(importCredentials).toHaveBeenLastCalledWith({ token: 'iso-target-token' }, isoCtxA)
    expect(hoisted.setActiveAccountImpl).toHaveBeenLastCalledWith('claude-code', 'acc-iso-2', isoCtxA)
    expect(hoisted.accountLoadedByUser).toHaveBeenLastCalledWith('claude-code', 'acc-iso-2', isoCtxA)
    expect(hoisted.offerRestartAfterAccountChange).toHaveBeenLastCalledWith('claude-code', isoAmA.win, isoCtxA)
    expect(isoEditorA.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(isoAmA.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(stdEditor.sent).toEqual([])
    expect(isoEditorB.sent).toEqual([])
    expect(globalAm.sent).toEqual([])

    // delete (global) -> broadcasts ONLY to stdEditor + globalAm, never isolated windows
    isoEditorA.sent.length = 0
    isoAmA.sent.length = 0
    hoisted.invokeHandlers.get('accounts:delete')!(globalEvent, 'claude-code', 'acc-global-1')
    expect(hoisted.deleteAccountImpl).toHaveBeenLastCalledWith('claude-code', 'acc-global-1', 'global')
    expect(stdEditor.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(globalAm.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(isoEditorA.sent).toEqual([])
    expect(isoEditorB.sent).toEqual([])
    expect(isoAmA.sent).toEqual([])

    // settings:save-privacy (maskEmails toggle) broadcasts to ALL open editor windows (Standard and Isolated)
    stdEditor.sent.length = 0
    isoEditorA.sent.length = 0
    isoEditorB.sent.length = 0
    hoisted.invokeHandlers.get('settings:save-privacy')!(globalEvent, {
      maskEmails: true,
      viewerPagesStayInProject: true,
      viewerPagesNetwork: false
    })
    expect(stdEditor.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(isoEditorA.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
    expect(isoEditorB.sent.map((s) => s.channel)).toEqual(['accounts:changed'])
  })

  it('scopes accounts:refresh-state error logs without leaking isolated failures to global observers or other windows', async () => {
    const isoPath = '/projects/ipc-refresh-iso'
    const stdPath = '/projects/ipc-refresh-std'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(stdPath, { isolated: false })

    const stdEditor = makeWindow()
    const isoEditor = makeWindow()
    hoisted.windowIsolation.set(stdEditor.win, stdCtx)
    hoisted.windowIsolation.set(isoEditor.win, isoCtx)

    hoisted.tools.set('opencode', {
      id: 'opencode',
      name: 'OpenCode',
      refreshAccountState: vi.fn(async () => {
        throw new Error('boom')
      })
    } as unknown as CliTool)

    setupIpcHandlers(
      new Map<string, BrowserWindow>([
        [stdPath, stdEditor.win],
        [isoPath, isoEditor.win]
      ])
    )

    const refreshHandler = hoisted.invokeHandlers.get('accounts:refresh-state')!

    // Isolated failure -> only isoEditor gets cli:log, global observers NOT notified
    await refreshHandler({ sender: isoEditor.sender } as IpcMainInvokeEvent, 'opencode')
    expect(hoisted.notifyLogObservers).not.toHaveBeenCalled()
    expect(isoEditor.sent.map((s) => s.channel)).toEqual(['cli:log'])
    expect(stdEditor.sent).toEqual([])

    // Standard failure -> stdEditor + global observers notified, isoEditor untouched
    isoEditor.sent.length = 0
    await refreshHandler({ sender: stdEditor.sender } as IpcMainInvokeEvent, 'opencode')
    expect(hoisted.notifyLogObservers).toHaveBeenCalledTimes(1)
    expect(stdEditor.sent.map((s) => s.channel)).toEqual(['cli:log'])
    expect(isoEditor.sent).toEqual([])
  })

  it('autoSaveCurrentCredentials inside accounts:load detects mismatch and respects force/skip in isolated scope', async () => {
    const isoPath = '/projects/ipc-conflict-iso'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })

    const isoEditor = makeWindow()
    hoisted.windowIsolation.set(isoEditor.win, isoCtx)
    const isoAm = makeWindow(isoEditor.win)
    hoisted.amIsolation.set(isoAm.win, isoCtx)
    hoisted.amWindowsByKey.set(isoPath, isoAm.win)

    const exportCredentials = vi.fn(async () => ({ token: 'different-live-token' }))
    const getLoginIdentifier = vi.fn(async () => 'other-iso@example.com')
    const importCredentials = vi.fn(async () => {})

    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      exportCredentials,
      getLoginIdentifier,
      importCredentials
    } as unknown as CliTool)

    hoisted.listAccountsImpl.mockImplementation((_toolId, scope) =>
      scope && scope !== 'global'
        ? [
            {
              id: 'iso-a',
              name: 'Iso A',
              identifier: 'iso-a@example.com',
              savedAt: '2026-01-01T00:00:00.000Z',
              credentials: { token: 'a' },
              revision: 4
            },
            {
              id: 'iso-b',
              name: 'Iso B',
              identifier: 'iso-b@example.com',
              savedAt: '2026-01-01T00:00:00.000Z',
              credentials: { token: 'b' },
              revision: 1
            }
          ]
        : []
    )
    hoisted.getActiveAccountImpl.mockImplementation((_toolId, scope) =>
      scope && scope !== 'global' ? 'iso-a' : null
    )

    setupIpcHandlers(new Map<string, BrowserWindow>([[isoPath, isoEditor.win]]))
    const loadHandler = hoisted.invokeHandlers.get('accounts:load')!
    const isoEvent = { sender: isoAm.sender } as IpcMainInvokeEvent

    // check mode returns conflict without importing or overwriting
    const conflictRes = await loadHandler(isoEvent, 'claude-code', 'iso-b', 'check')
    expect(conflictRes).toEqual({
      conflict: {
        savedName: 'Iso A',
        savedIdentifier: 'iso-a@example.com',
        currentIdentifier: 'other-iso@example.com'
      }
    })
    expect(exportCredentials).toHaveBeenLastCalledWith(isoCtx)
    expect(getLoginIdentifier).toHaveBeenLastCalledWith(isoCtx)
    expect(importCredentials).not.toHaveBeenCalled()
    expect(hoisted.updateAccountImpl).not.toHaveBeenCalled()

    // force mode overwrites active isolated account and imports target in isolated scope
    const forceRes = await loadHandler(isoEvent, 'claude-code', 'iso-b', 'force')
    expect(forceRes).toBe(true)
    expect(hoisted.updateAccountImpl).toHaveBeenLastCalledWith(
      'claude-code',
      'iso-a',
      'other-iso@example.com',
      { token: 'different-live-token' },
      4,
      isoCtx
    )
    expect(importCredentials).toHaveBeenLastCalledWith({ token: 'b' }, isoCtx)
    expect(hoisted.offerRestartAfterAccountChange).toHaveBeenLastCalledWith('claude-code', isoAm.win, isoCtx)
  })

  it('end-to-end Settings data flow (accounts:get-tools -> loadSettingsAccountIdentifiers -> accounts:get-login-identifier) shows isolated logins for isolated Settings and global logins for standard Settings', async () => {
    const isoPath = '/projects/ipc-settings-iso'
    const stdPath = '/projects/ipc-settings-std'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(stdPath, { isolated: false })

    const isoEditor = makeWindow()
    const stdEditor = makeWindow()
    hoisted.windowIsolation.set(isoEditor.win, isoCtx)
    hoisted.windowIsolation.set(stdEditor.win, stdCtx)

    const isoSettings = makeWindow(isoEditor.win)
    const stdSettings = makeWindow(stdEditor.win)

    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      hasAccountSystem: () => true,
      getLoginIdentifier: vi.fn(async (iso?: ProjectIsolationContext) =>
        iso?.isolated ? 'claude-iso@example.com' : 'claude-global@example.com'
      )
    } as unknown as CliTool)
    hoisted.tools.set('antigravity', {
      id: 'antigravity',
      name: 'Antigravity',
      hasAccountSystem: () => false,
      getLoginIdentifier: vi.fn(async (iso?: ProjectIsolationContext) =>
        iso?.isolated ? 'agy-iso@example.com' : 'agy-global@example.com'
      )
    } as unknown as CliTool)
    hoisted.tools.set('plain-shell', {
      id: 'plain-shell',
      name: 'Shell',
      hasAccountSystem: () => false
    } as unknown as CliTool)

    setupIpcHandlers(
      new Map<string, BrowserWindow>([
        [stdPath, stdEditor.win],
        [isoPath, isoEditor.win]
      ])
    )

    const getToolsHandler = hoisted.invokeHandlers.get('accounts:get-tools')!
    const getLoginIdHandler = hoisted.invokeHandlers.get('accounts:get-login-identifier')!

    const tools = getToolsHandler({ sender: isoSettings.sender } as IpcMainInvokeEvent) as SettingsAccountTool[]
    expect(tools.map((t) => ({ id: t.id, hasAccountSystem: t.hasAccountSystem, hasLoginIdentifier: t.hasLoginIdentifier }))).toEqual([
      { id: 'claude-code', hasAccountSystem: true, hasLoginIdentifier: true },
      { id: 'antigravity', hasAccountSystem: false, hasLoginIdentifier: true },
      { id: 'plain-shell', hasAccountSystem: false, hasLoginIdentifier: false }
    ])

    const isoIds = await loadSettingsAccountIdentifiers(tools, (toolId) =>
      getLoginIdHandler({ sender: isoSettings.sender } as IpcMainInvokeEvent, toolId) as Promise<string | null>
    )
    expect(isoIds).toEqual({
      'claude-code': 'claude-iso@example.com',
      antigravity: 'agy-iso@example.com'
    })

    const stdIds = await loadSettingsAccountIdentifiers(tools, (toolId) =>
      getLoginIdHandler({ sender: stdSettings.sender } as IpcMainInvokeEvent, toolId) as Promise<string | null>
    )
    expect(stdIds).toEqual({
      'claude-code': 'claude-global@example.com',
      antigravity: 'agy-global@example.com'
    })
  })

  it('two open Settings windows preserve independent global preference saves (A enables maskEmails, B changes only font size)', async () => {
    const stdPathA = '/projects/ipc-two-settings-a'
    const stdPathB = '/projects/ipc-two-settings-b'
    const stdCtxA = resolveProjectIsolationContext(stdPathA, { isolated: false })
    const stdCtxB = resolveProjectIsolationContext(stdPathB, { isolated: false })

    const stdEditorA = makeWindow()
    const stdEditorB = makeWindow()
    hoisted.windowIsolation.set(stdEditorA.win, stdCtxA)
    hoisted.windowIsolation.set(stdEditorB.win, stdCtxB)

    const settingsWinA = makeWindow(stdEditorA.win)
    const settingsWinB = makeWindow(stdEditorB.win)

    setupIpcHandlers(
      new Map<string, BrowserWindow>([
        [stdPathA, stdEditorA.win],
        [stdPathB, stdEditorB.win]
      ])
    )

    const makeIpcSettingsApi = (sender: WebContents): SettingsMergeApi => {
      const ev = { sender } as IpcMainInvokeEvent
      return {
        saveEditorConfig: async (cfg) => {
          await hoisted.invokeHandlers.get('settings:save-editor')!(ev, cfg)
        },
        saveTerminalConfig: async (cfg) => {
          await hoisted.invokeHandlers.get('settings:save-terminal')!(ev, cfg)
        },
        saveReasoningConfig: async (cfg) => {
          await hoisted.invokeHandlers.get('settings:save-reasoning')!(ev, cfg)
        },
        savePrivacyConfig: async (cfg) => {
          await hoisted.invokeHandlers.get('settings:save-privacy')!(ev, cfg)
        },
        saveWorkInstruction: async (override) => {
          await hoisted.invokeHandlers.get('settings:save-work-instruction')!(ev, override)
        },
        saveUpdatesConfig: async (cfg) => {
          await hoisted.invokeHandlers.get('settings:save-updates')!(ev, cfg)
        },
        saveSkillsConfig: async (cfg) => {
          await hoisted.invokeHandlers.get('settings:save-skills')!(ev, cfg)
        },
        saveSessionsConfig: async (cfg) => {
          await hoisted.invokeHandlers.get('settings:save-sessions')!(ev, cfg)
        },
        saveRemoteConfig: async (cfg) => {
          await hoisted.invokeHandlers.get('settings:save-remote')!(ev, cfg)
        },
        updateToolSettings: async (toolId, patch) => {
          await hoisted.invokeHandlers.get('tool-settings:update')!(ev, toolId, patch)
        },
        saveFeatures: async (global, personal, opts) =>
          (await hoisted.invokeHandlers.get('settings:save-features')!(ev, global, personal, opts)) as string | null
      }
    }

    const loadIpcSnapshot = async (sender: WebContents) => {
      const ev = { sender } as IpcMainInvokeEvent
      return {
        editor: (await hoisted.invokeHandlers.get('settings:get-editor')!(ev)) as {
          swapPanelsOnFocus: boolean
          saveMode: 'auto' | 'ask' | 'readonly'
          fontSize: number
        },
        terminal: (await hoisted.invokeHandlers.get('settings:get-terminal')!(ev)) as { fontSize: number },
        privacy: (await hoisted.invokeHandlers.get('settings:get-privacy')!(ev)) as {
          maskEmails: boolean
          viewerPagesStayInProject: boolean
          viewerPagesNetwork: boolean
        }
      }
    }

    const apiA = makeIpcSettingsApi(settingsWinA.sender)
    const apiB = makeIpcSettingsApi(settingsWinB.sender)

    const baselineA = await loadIpcSnapshot(settingsWinA.sender)
    const baselineB = await loadIpcSnapshot(settingsWinB.sender)

    // 1. Sequential: Window A enables email masking and saves; Window B changes only font sizes and saves
    const draftA = cloneSettingsValue(baselineA)
    draftA.privacy.maskEmails = true
    await saveSettingsWithBaseline(apiA, baselineA, draftA)
    expect(hoisted.maskEmails).toBe(true)

    const draftB = cloneSettingsValue(baselineB)
    draftB.editor.fontSize = 18
    draftB.terminal.fontSize = 16
    await saveSettingsWithBaseline(apiB, baselineB, draftB)

    expect(hoisted.maskEmails).toBe(true)
    expect(hoisted.editorConfig.fontSize).toBe(18)
    expect(hoisted.terminalFontSize).toBe(16)

    // 2. Concurrent same-section privacy saves from the same baseline both persist atomically in main
    hoisted.maskEmails = false
    hoisted.viewerPagesStayInProject = false
    const sameBaselineA = await loadIpcSnapshot(settingsWinA.sender)
    const sameBaselineB = await loadIpcSnapshot(settingsWinB.sender)
    const concDraftA = cloneSettingsValue(sameBaselineA)
    concDraftA.privacy.maskEmails = true
    const concDraftB = cloneSettingsValue(sameBaselineB)
    concDraftB.privacy.viewerPagesStayInProject = true

    await Promise.all([
      saveSettingsWithBaseline(apiA, sameBaselineA, concDraftA),
      saveSettingsWithBaseline(apiB, sameBaselineB, concDraftB)
    ])

    expect(hoisted.maskEmails).toBe(true)
    expect(hoisted.viewerPagesStayInProject).toBe(true)
  })

  it('serializes concurrent tool-settings:update patches for the same CLI without losing independent keys', async () => {
    let toolState: Record<string, unknown> = { proxy: '', model: 'default' }
    let releaseFirst!: () => void
    let firstWrite = true
    const firstGate = new Promise<void>((r) => { releaseFirst = r })

    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      hasAccountSystem: () => true,
      getSettings: vi.fn(async () => ({ ...toolState })),
      updateSettings: vi.fn(async (next: Record<string, unknown>) => {
        if (firstWrite) {
          firstWrite = false
          await firstGate
        }
        toolState = { ...next }
      })
    } as unknown as CliTool)

    const stdEditor = makeWindow()
    setupIpcHandlers(new Map<string, BrowserWindow>([['/projects/tool-conc', stdEditor.win]]))
    const updateHandler = hoisted.invokeHandlers.get('tool-settings:update')!
    const ev = { sender: stdEditor.sender } as IpcMainInvokeEvent

    const p1 = updateHandler(ev, 'claude-code', { proxy: 'http://127.0.0.1:8080', [CLI_FONT_SCALE_KEY]: 120 }) as Promise<void>
    const p2 = updateHandler(ev, 'claude-code', { model: 'opus', [EVENT_MESSAGES_KEY]: false }) as Promise<void>
    releaseFirst()
    await Promise.all([p1, p2])

    expect(toolState).toEqual({ proxy: 'http://127.0.0.1:8080', model: 'opus' })
    expect(hoisted.toolConfigs['claude-code']).toEqual({
      [CLI_FONT_SCALE_KEY]: 120,
      [EVENT_MESSAGES_KEY]: false
    })
  })
})
