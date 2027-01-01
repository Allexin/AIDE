import { tmpdir } from 'os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import type { CliTool, HistoryEntry } from '../pty/cliTools/types'
import type { HistoryViewerContext } from '../windows/historyViewer'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
type SendHandler = (event: IpcMainEvent, ...args: unknown[]) => unknown

const hoisted = vi.hoisted(() => ({
  invokeHandlers: new Map<string, InvokeHandler>(),
  onHandlers: new Map<string, SendHandler>(),
  senderToWindow: new Map<WebContents, BrowserWindow>(),
  windowIsolation: new Map<BrowserWindow, ProjectIsolationContext>(),
  tools: new Map<string, CliTool>(),
  openedHistoryViewers: [] as HistoryViewerContext[]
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
  setWindowIsolationContext: vi.fn(),
  openProjectAndTrack: vi.fn()
}))

vi.mock('../windows/historyViewer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../windows/historyViewer')>()
  const mockCreate = vi.fn((ctx: HistoryViewerContext) => {
    hoisted.openedHistoryViewers.push(ctx)
    return {} as BrowserWindow
  })
  return {
    ...actual,
    historyViewerDataMap: new Map<BrowserWindow, HistoryViewerContext>(),
    createHistoryViewerWindow: mockCreate,
    openHistoryViewerIfScopeUnchanged: (
      params: Parameters<typeof actual.openHistoryViewerIfScopeUnchanged>[0]
    ) => actual.openHistoryViewerIfScopeUnchanged({ ...params, openWindow: mockCreate })
  }
})

vi.mock('../pty/cliTools/registry', () => ({
  assertToolAllowedInProject: () => ({ allowed: true }),
  getRegisteredTools: () => [...hoisted.tools.values()],
  getToolById: (id: string) => hoisted.tools.get(id),
  getDefaultTool: () => undefined,
  orderToolsWithDefault: (tools: CliTool[]) => tools
}))

vi.mock('../menu', () => ({
  setEditorFileOpen: vi.fn(),
  rebuildMenu: vi.fn()
}))

import { pickerEditorMap } from '../pty/registry'
import { setupIpcHandlers } from './index'

function makeWindowWithSender(): { win: BrowserWindow; sender: WebContents } {
  const sender = {} as WebContents
  const win = {
    isDestroyed: () => false,
    isFocused: () => true,
    webContents: sender
  } as unknown as BrowserWindow
  hoisted.senderToWindow.set(sender, win)
  return { win, sender }
}

beforeEach(() => {
  hoisted.invokeHandlers.clear()
  hoisted.onHandlers.clear()
  hoisted.senderToWindow.clear()
  hoisted.windowIsolation.clear()
  hoisted.tools.clear()
  hoisted.openedHistoryViewers.length = 0
  pickerEditorMap.clear()
})

describe('IPC isolation threading (login status & history viewer)', () => {
  it('passes sender editor window isolation context to accounts:is-logged-in and accounts:get-login-identifier while preserving Standard/global behavior', async () => {
    const isoPath = '/projects/ipc-iso'
    const stdPath = '/projects/ipc-std'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(stdPath, { isolated: false })

    const isoEditor = makeWindowWithSender()
    const stdEditor = makeWindowWithSender()
    const accountManagerWin = makeWindowWithSender()

    hoisted.windowIsolation.set(isoEditor.win, isoCtx)
    hoisted.windowIsolation.set(stdEditor.win, stdCtx)

    const isLoggedIn = vi.fn(async (isolation?: ProjectIsolationContext) => Boolean(isolation?.isolated))
    const getLoginIdentifier = vi.fn(async (isolation?: ProjectIsolationContext) =>
      isolation?.isolated ? 'iso-user@example.com' : 'global-user@example.com'
    )
    hoisted.tools.set('codex', {
      id: 'codex',
      name: 'Codex',
      isLoggedIn,
      getLoginIdentifier
    } as unknown as CliTool)

    const openProjects = new Map<string, BrowserWindow>([
      [isoPath, isoEditor.win],
      [stdPath, stdEditor.win]
    ])
    setupIpcHandlers(openProjects)

    const isLoggedInHandler = hoisted.invokeHandlers.get('accounts:is-logged-in')!
    const getLoginIdHandler = hoisted.invokeHandlers.get('accounts:get-login-identifier')!
    expect(isLoggedInHandler).toBeDefined()
    expect(getLoginIdHandler).toBeDefined()

    // 1. Isolated editor window receives its isolated ProjectIsolationContext
    expect(await isLoggedInHandler({ sender: isoEditor.sender } as IpcMainInvokeEvent, 'codex')).toBe(true)
    expect(isLoggedIn).toHaveBeenLastCalledWith(isoCtx)

    expect(await getLoginIdHandler({ sender: isoEditor.sender } as IpcMainInvokeEvent, 'codex')).toBe(
      'iso-user@example.com'
    )
    expect(getLoginIdentifier).toHaveBeenLastCalledWith(isoCtx)

    // 2. Standard editor window receives its isolated:false context (Standard behavior preserved)
    expect(await isLoggedInHandler({ sender: stdEditor.sender } as IpcMainInvokeEvent, 'codex')).toBe(false)
    expect(isLoggedIn).toHaveBeenLastCalledWith(stdCtx)

    expect(await getLoginIdHandler({ sender: stdEditor.sender } as IpcMainInvokeEvent, 'codex')).toBe(
      'global-user@example.com'
    )
    expect(getLoginIdentifier).toHaveBeenLastCalledWith(stdCtx)

    // 3. Non-editor window (e.g. Account Manager) receives undefined (global/Standard behavior preserved)
    expect(await isLoggedInHandler({ sender: accountManagerWin.sender } as IpcMainInvokeEvent, 'codex')).toBe(false)
    expect(isLoggedIn).toHaveBeenLastCalledWith(undefined)

    expect(await getLoginIdHandler({ sender: accountManagerWin.sender } as IpcMainInvokeEvent, 'codex')).toBe(
      'global-user@example.com'
    )
    expect(getLoginIdentifier).toHaveBeenLastCalledWith(undefined)
  })

  it('passes isolation context into createHistoryViewerWindow from both terminal:open-history and session-picker:open-history', async () => {
    const isoPath = '/projects/ipc-history-iso'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })

    const isoEditor = makeWindowWithSender()
    const pickerWin = makeWindowWithSender()
    hoisted.windowIsolation.set(isoEditor.win, isoCtx)
    pickerEditorMap.set(pickerWin.win, isoEditor.win)

    const entries: HistoryEntry[] = [{ role: 'user', blocks: [{ type: 'text', text: 'hello' }] }]
    const getSessionHistory = vi.fn(async () => entries)
    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      getSessionHistory
    } as unknown as CliTool)

    const openProjects = new Map<string, BrowserWindow>([[isoPath, isoEditor.win]])
    setupIpcHandlers(openProjects)

    const openFromTerminal = hoisted.onHandlers.get('terminal:open-history')!
    const openFromPicker = hoisted.onHandlers.get('session-picker:open-history')!

    await openFromTerminal(
      { sender: isoEditor.sender } as IpcMainEvent,
      'sess-term',
      'claude-code',
      'Terminal History'
    )
    expect(getSessionHistory).toHaveBeenLastCalledWith(isoPath, 'sess-term', isoCtx)
    expect(hoisted.openedHistoryViewers[0]).toEqual({
      projectPath: isoPath,
      sessionId: 'sess-term',
      toolId: 'claude-code',
      title: 'Terminal History',
      entries,
      isolation: isoCtx
    })

    await openFromPicker(
      { sender: pickerWin.sender } as IpcMainEvent,
      'sess-picker',
      'claude-code',
      'Picker History'
    )
    expect(getSessionHistory).toHaveBeenLastCalledWith(isoPath, 'sess-picker', isoCtx)
    expect(hoisted.openedHistoryViewers[1]).toEqual({
      projectPath: isoPath,
      sessionId: 'sess-picker',
      toolId: 'claude-code',
      title: 'Picker History',
      entries,
      isolation: isoCtx
    })
  })
})
