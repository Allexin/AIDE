import { tmpdir } from 'os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import type { CliTool } from '../pty/cliTools/types'
import { resolveImagePasteSequence } from '../pty/cliTools/types'
import { claudeCodeTool } from '../pty/cliTools/claudeCode'
import { qwenCodeTool } from '../pty/cliTools/qwenCode'
import { codexTool } from '../pty/cliTools/codex'
import { plainShellTool } from '../pty/cliTools/plainShell'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
type SendHandler = (event: IpcMainEvent, ...args: unknown[]) => unknown

const hoisted = vi.hoisted(() => ({
  invokeHandlers: new Map<string, InvokeHandler>(),
  onHandlers: new Map<string, SendHandler>(),
  senderToWindow: new Map<WebContents, BrowserWindow>()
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
  getWindowIsolationContext: () => null,
  setWindowIsolationContext: vi.fn(),
  openProjectAndTrack: vi.fn()
}))

vi.mock('../menu', () => ({
  setEditorFileOpen: vi.fn(),
  rebuildMenu: vi.fn()
}))

import { ptyRegistry } from '../pty/registry'
import type { PtyManager } from '../pty/ptyManager'
import { orchestrators } from '../pipeline/orchestrators'
import { tabActivity } from '../pty/tabActivity'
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

function makeFakePtyManager(tabTools: Record<string, CliTool | null>): {
  ptyMgr: PtyManager
  write: ReturnType<typeof vi.fn>
  getTabTool: ReturnType<typeof vi.fn>
} {
  const write = vi.fn()
  const getTabTool = vi.fn((tabId: string) => tabTools[tabId] ?? null)
  const ptyMgr = { write, getTabTool } as unknown as PtyManager
  return { ptyMgr, write, getTabTool }
}

let userInputSpy: ReturnType<typeof vi.spyOn>
let activityInputSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  hoisted.invokeHandlers.clear()
  hoisted.onHandlers.clear()
  hoisted.senderToWindow.clear()
  ptyRegistry.clear()
  userInputSpy = vi.spyOn(orchestrators, 'userInput').mockImplementation(() => {})
  activityInputSpy = vi.spyOn(tabActivity, 'input').mockImplementation(() => {})
})

afterEach(() => {
  ptyRegistry.clear()
  vi.restoreAllMocks()
})

describe('terminal:paste-image IPC handler', () => {
  it('writes the resolved per-CLI image paste sequence and records user input/activity', () => {
    const { win, sender } = makeWindowWithSender()
    const customTool = {
      id: 'custom-cli',
      name: 'Custom CLI',
      imagePasteSequence: () => '\x1bi'
    } as unknown as CliTool

    const { ptyMgr, write } = makeFakePtyManager({
      'tab-claude': claudeCodeTool,
      'tab-qwen': qwenCodeTool,
      'tab-codex': codexTool,
      'tab-custom': customTool
    })
    ptyRegistry.set(win, ptyMgr)

    const isTabLocked = vi.fn(() => false)
    setupIpcHandlers(new Map([['/proj', win]]), {
      forceReleaseTab: vi.fn(),
      isTabLocked
    })

    const handler = hoisted.onHandlers.get('terminal:paste-image')
    expect(handler).toBeDefined()

    const cases: Array<{ tabId: string; expected: string }> = [
      { tabId: 'tab-claude', expected: resolveImagePasteSequence(claudeCodeTool)! },
      { tabId: 'tab-qwen', expected: resolveImagePasteSequence(qwenCodeTool)! },
      { tabId: 'tab-codex', expected: '\x16' },
      { tabId: 'tab-custom', expected: '\x1bi' }
    ]

    for (const { tabId, expected } of cases) {
      write.mockClear()
      userInputSpy.mockClear()
      activityInputSpy.mockClear()

      handler!({ sender } as IpcMainEvent, tabId)

      expect(isTabLocked).toHaveBeenCalledWith(tabId)
      expect(write).toHaveBeenCalledTimes(1)
      expect(write).toHaveBeenCalledWith(tabId, expected)
      expect(userInputSpy).toHaveBeenCalledTimes(1)
      expect(userInputSpy).toHaveBeenCalledWith(tabId, expected)
      expect(activityInputSpy).toHaveBeenCalledTimes(1)
      expect(activityInputSpy).toHaveBeenCalledWith(tabId, expected)
    }
  })

  it('guards against invalid tabId values', () => {
    const { win, sender } = makeWindowWithSender()
    const { ptyMgr, write, getTabTool } = makeFakePtyManager({ 'tab-1': codexTool })
    ptyRegistry.set(win, ptyMgr)

    setupIpcHandlers(new Map([['/proj', win]]))
    const handler = hoisted.onHandlers.get('terminal:paste-image')!

    for (const invalidTabId of ['', null, undefined, 123, {}]) {
      handler({ sender } as IpcMainEvent, invalidTabId)
    }

    expect(getTabTool).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(userInputSpy).not.toHaveBeenCalled()
    expect(activityInputSpy).not.toHaveBeenCalled()
  })

  it('guards against unknown sender window and missing PtyManager', () => {
    const { win, sender } = makeWindowWithSender()
    const unknownSender = {} as WebContents

    setupIpcHandlers(new Map([['/proj', win]]))
    const handler = hoisted.onHandlers.get('terminal:paste-image')!

    // Unknown sender window
    handler({ sender: unknownSender } as IpcMainEvent, 'tab-1')
    // Known window without a registered PtyManager
    handler({ sender } as IpcMainEvent, 'tab-1')

    expect(userInputSpy).not.toHaveBeenCalled()
    expect(activityInputSpy).not.toHaveBeenCalled()
  })

  it('blocks remotely locked tabs', () => {
    const { win, sender } = makeWindowWithSender()
    const { ptyMgr, write, getTabTool } = makeFakePtyManager({ 'tab-locked': claudeCodeTool })
    ptyRegistry.set(win, ptyMgr)

    setupIpcHandlers(new Map([['/proj', win]]), {
      forceReleaseTab: vi.fn(),
      isTabLocked: (id) => id === 'tab-locked'
    })
    const handler = hoisted.onHandlers.get('terminal:paste-image')!

    handler({ sender } as IpcMainEvent, 'tab-locked')

    expect(getTabTool).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(userInputSpy).not.toHaveBeenCalled()
    expect(activityInputSpy).not.toHaveBeenCalled()
  })

  it('skips unknown tabs, plain-shell, and tools returning null or empty image paste sequence', () => {
    const { win, sender } = makeWindowWithSender()
    const nullTool = {
      id: 'no-image-cli',
      name: 'No Image CLI',
      imagePasteSequence: () => null
    } as unknown as CliTool
    const emptyTool = {
      id: 'empty-seq-cli',
      name: 'Empty Seq CLI',
      imagePasteSequence: () => ''
    } as unknown as CliTool

    const { ptyMgr, write } = makeFakePtyManager({
      'tab-shell': plainShellTool,
      'tab-null': nullTool,
      'tab-empty': emptyTool
    })
    ptyRegistry.set(win, ptyMgr)

    setupIpcHandlers(new Map([['/proj', win]]))
    const handler = hoisted.onHandlers.get('terminal:paste-image')!

    for (const tabId of ['tab-unknown', 'tab-shell', 'tab-null', 'tab-empty']) {
      handler({ sender } as IpcMainEvent, tabId)
    }

    expect(write).not.toHaveBeenCalled()
    expect(userInputSpy).not.toHaveBeenCalled()
    expect(activityInputSpy).not.toHaveBeenCalled()
  })

  it('keeps terminal:write wired through the same pty.write + userInput + tabActivity path', () => {
    const { win, sender } = makeWindowWithSender()
    const { ptyMgr, write } = makeFakePtyManager({ 'tab-1': codexTool })
    ptyRegistry.set(win, ptyMgr)

    setupIpcHandlers(new Map([['/proj', win]]))
    const writeHandler = hoisted.onHandlers.get('terminal:write')!

    writeHandler({ sender } as IpcMainEvent, 'tab-1', 'hello')

    expect(write).toHaveBeenCalledWith('tab-1', 'hello')
    expect(userInputSpy).toHaveBeenCalledWith('tab-1', 'hello')
    expect(activityInputSpy).toHaveBeenCalledWith('tab-1', 'hello')
  })
})
