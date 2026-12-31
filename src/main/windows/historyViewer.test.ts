import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { ProjectIsolationContext } from '../config/projectIsolation'
import { resolveProjectIsolationContext } from '../config/projectIsolation'
import type { CliTool, HistoryEntry } from '../pty/cliTools/types'

interface SimpleEmitter {
  on(event: string, listener: (...args: unknown[]) => void): void
  once(event: string, listener: (...args: unknown[]) => void): void
  emit(event: string, ...args: unknown[]): void
}

const hoisted = vi.hoisted(() => ({
  tools: new Map<string, CliTool>(),
  createdWindows: [] as Array<{
    win: SimpleEmitter & {
      isDestroyed: () => boolean
      setMenuBarVisibility: ReturnType<typeof vi.fn>
      loadURL: ReturnType<typeof vi.fn>
      loadFile: ReturnType<typeof vi.fn>
      webContents: SimpleEmitter & {
        send: ReturnType<typeof vi.fn>
        setWindowOpenHandler: ReturnType<typeof vi.fn>
      }
    }
  }>
}))

vi.mock('electron', () => {
  class MiniEmitter {
    private listeners = new Map<string, Array<{ fn: (...args: unknown[]) => void; once: boolean }>>()
    on(event: string, fn: (...args: unknown[]) => void): void {
      const list = this.listeners.get(event) ?? []
      list.push({ fn, once: false })
      this.listeners.set(event, list)
    }
    once(event: string, fn: (...args: unknown[]) => void): void {
      const list = this.listeners.get(event) ?? []
      list.push({ fn, once: true })
      this.listeners.set(event, list)
    }
    emit(event: string, ...args: unknown[]): void {
      const list = this.listeners.get(event) ?? []
      this.listeners.set(
        event,
        list.filter((entry) => !entry.once)
      )
      for (const entry of list) {
        entry.fn(...args)
      }
    }
  }

  class MockBrowserWindow extends MiniEmitter {
    isDestroyed = vi.fn(() => false)
    setMenuBarVisibility = vi.fn()
    loadURL = vi.fn()
    loadFile = vi.fn()
    webContents = Object.assign(new MiniEmitter(), {
      send: vi.fn(),
      setWindowOpenHandler: vi.fn()
    })

    constructor() {
      super()
      hoisted.createdWindows.push({ win: this })
    }
  }
  return {
    BrowserWindow: MockBrowserWindow,
    shell: { openExternal: vi.fn() }
  }
})

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

vi.mock('../pty/cliTools/registry', () => ({
  getToolById: (id: string) => hoisted.tools.get(id)
}))

import {
  createHistoryViewerWindow,
  historyViewerDataMap,
  subscribeToHistory,
  type HistoryViewerContext
} from './historyViewer'

function makeMockWindow(): {
  win: BrowserWindow
  sent: Array<{ channel: string; data: unknown }>
} {
  const sent: Array<{ channel: string; data: unknown }> = []
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, data: unknown) => sent.push({ channel, data })
    }
  } as unknown as BrowserWindow
  return { win, sent }
}

beforeEach(() => {
  hoisted.tools.clear()
  hoisted.createdWindows.length = 0
})

describe('historyViewer isolation threading', () => {
  it('passes context.isolation to tool.subscribeToSessionHistory and streams live entries', () => {
    const isoCtx = resolveProjectIsolationContext('/proj/iso', { isolated: true })
    const stdCtx = resolveProjectIsolationContext('/proj/std', { isolated: false })

    let activeCb: ((entry: HistoryEntry) => void) | undefined
    const cleanups: Array<ReturnType<typeof vi.fn>> = []
    const subscribeToSessionHistory = vi.fn(
      (
        _projectPath: string,
        _sessionId: string,
        onEntry: (entry: HistoryEntry) => void,
        _isolation?: ProjectIsolationContext
      ) => {
        activeCb = onEntry
        const cleanup = vi.fn()
        cleanups.push(cleanup)
        return cleanup
      }
    )

    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      subscribeToSessionHistory
    } as unknown as CliTool)

    const { win, sent } = makeMockWindow()

    // 1. Isolated context
    subscribeToHistory(win, {
      projectPath: '/proj/iso',
      sessionId: 'sess-iso',
      toolId: 'claude-code',
      title: 'Isolated Session',
      entries: [],
      isolation: isoCtx
    })

    expect(subscribeToSessionHistory).toHaveBeenLastCalledWith(
      '/proj/iso',
      'sess-iso',
      expect.any(Function),
      isoCtx
    )
    const entry: HistoryEntry = { role: 'assistant', blocks: [{ type: 'text', text: 'hello isolated' }] }
    activeCb?.(entry)
    expect(sent).toEqual([{ channel: 'history-viewer:new-entries', data: [entry] }])

    // 2. Explicit isolated:false context preserves Standard behavior and cleans up previous subscription
    subscribeToHistory(win, {
      projectPath: '/proj/std',
      sessionId: 'sess-std',
      toolId: 'claude-code',
      title: 'Standard Session',
      entries: [],
      isolation: stdCtx
    })
    expect(cleanups[0]).toHaveBeenCalledTimes(1)
    expect(subscribeToSessionHistory).toHaveBeenLastCalledWith(
      '/proj/std',
      'sess-std',
      expect.any(Function),
      stdCtx
    )

    // 3. Omitted isolation preserves Standard behavior
    subscribeToHistory(win, {
      projectPath: '/proj/std',
      sessionId: 'sess-omitted',
      toolId: 'claude-code',
      title: 'Omitted Isolation Session',
      entries: []
    })
    expect(cleanups[1]).toHaveBeenCalledTimes(1)
    expect(subscribeToSessionHistory).toHaveBeenLastCalledWith(
      '/proj/std',
      'sess-omitted',
      expect.any(Function),
      undefined
    )
  })

  it('stores isolation in historyViewerDataMap, subscribes with it on did-finish-load, and cleans up on close', () => {
    const isoCtx = resolveProjectIsolationContext('/proj/window-iso', { isolated: true })
    const cleanup = vi.fn()
    const subscribeToSessionHistory = vi.fn(() => cleanup)
    hoisted.tools.set('codex', {
      id: 'codex',
      name: 'Codex',
      subscribeToSessionHistory
    } as unknown as CliTool)

    const ctx: HistoryViewerContext = {
      projectPath: '/proj/window-iso',
      sessionId: 'sess-win-1',
      toolId: 'codex',
      title: 'Codex History',
      entries: [],
      isolation: isoCtx
    }

    const win = createHistoryViewerWindow(ctx)
    expect(historyViewerDataMap.get(win)).toBe(ctx)
    expect(subscribeToSessionHistory).not.toHaveBeenCalled()

    const mockWin = hoisted.createdWindows[0].win
    mockWin.webContents.emit('did-finish-load')
    expect(subscribeToSessionHistory).toHaveBeenCalledWith(
      '/proj/window-iso',
      'sess-win-1',
      expect.any(Function),
      isoCtx
    )

    mockWin.emit('closed')
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(historyViewerDataMap.has(win)).toBe(false)
  })
})
