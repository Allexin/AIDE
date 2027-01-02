import { EventEmitter } from 'events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

interface MockSettingsWindowLike extends EventEmitter {
  destroyed: boolean
  minimized: boolean
  focusCount: number
  restoreCount: number
  closeCount: number
  title: string
  parent: unknown
  webContents: EventEmitter & {
    setWindowOpenHandler: ReturnType<typeof vi.fn>
    send: ReturnType<typeof vi.fn>
    isLoading: ReturnType<typeof vi.fn>
  }
  setTitle(next: string): void
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  focus(): void
  close(): void
}

interface CreatedSettingsRecord {
  options: Record<string, unknown>
  win: MockSettingsWindowLike
}

const hoisted = vi.hoisted(() => ({
  created: [] as CreatedSettingsRecord[]
}))

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('events')
  class MockSettingsWindow extends EE {
    destroyed = false
    minimized = false
    focusCount = 0
    restoreCount = 0
    closeCount = 0
    title: string
    parent: unknown
    webContents = Object.assign(new EE(), {
      setWindowOpenHandler: vi.fn(),
      send: vi.fn(),
      isLoading: vi.fn(() => false)
    })

    constructor(options: Record<string, unknown>) {
      super()
      this.title = String(options.title ?? '')
      this.parent = options.parent
      hoisted.created.push({ options, win: this })
    }

    setTitle(next: string): void {
      this.title = next
    }

    isDestroyed(): boolean {
      return this.destroyed
    }

    isMinimized(): boolean {
      return this.minimized
    }

    restore(): void {
      this.minimized = false
      this.restoreCount += 1
    }

    focus(): void {
      this.focusCount += 1
    }

    setMenuBarVisibility = vi.fn()
    loadURL = vi.fn()
    loadFile = vi.fn()

    close(): void {
      this.closeCount += 1
      if (!this.destroyed) {
        this.destroyed = true
        this.emit('closed')
      }
    }
  }
  return {
    BrowserWindow: MockSettingsWindow,
    shell: { openExternal: vi.fn() }
  }
})

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

import { createSettingsWindow } from './settings'

function makeParent(id: string): BrowserWindow {
  return {
    id,
    isDestroyed: () => false
  } as unknown as BrowserWindow
}

beforeEach(() => {
  for (const { win } of [...hoisted.created]) {
    if (!win.isDestroyed()) win.close()
  }
  hoisted.created.length = 0
})

describe('keyed Settings windows', () => {
  it('focuses the existing Settings window when reopened from the same parent editor', () => {
    const stdParent = makeParent('std')

    const first = createSettingsWindow(stdParent) as unknown as MockSettingsWindowLike
    first.minimized = true

    const second = createSettingsWindow(stdParent) as unknown as MockSettingsWindowLike
    expect(second).toBe(first)
    expect(hoisted.created).toHaveLength(1)
    expect(first.restoreCount).toBe(1)
    expect(first.focusCount).toBe(1)
  })

  it('preserves unsaved Settings windows across two standard editors, isolated editors, and global Settings', () => {
    const stdParentA = makeParent('std-a')
    const stdParentB = makeParent('std-b')
    const isoParentA = makeParent('iso-a')
    const isoParentB = makeParent('iso-b')

    const stdSettingsA = createSettingsWindow(stdParentA) as unknown as MockSettingsWindowLike
    expect(stdSettingsA.parent).toBe(stdParentA)

    // Opening Settings from a second standard editor keeps stdSettingsA open (preserving unsaved edits)
    const stdSettingsB = createSettingsWindow(stdParentB) as unknown as MockSettingsWindowLike
    expect(stdSettingsB).not.toBe(stdSettingsA)
    expect(stdSettingsA.closeCount).toBe(0)
    expect(stdSettingsA.isDestroyed()).toBe(false)
    expect(stdSettingsB.parent).toBe(stdParentB)

    // Opening Settings from an isolated editor creates an isolated-parented window without closing standard drafts
    const isoSettingsA = createSettingsWindow(isoParentA) as unknown as MockSettingsWindowLike
    expect(isoSettingsA).not.toBe(stdSettingsA)
    expect(isoSettingsA).not.toBe(stdSettingsB)
    expect(stdSettingsA.closeCount).toBe(0)
    expect(stdSettingsB.closeCount).toBe(0)
    expect(isoSettingsA.parent).toBe(isoParentA)

    // Opening Settings from a second isolated editor keeps isoSettingsA open too
    const isoSettingsB = createSettingsWindow(isoParentB) as unknown as MockSettingsWindowLike
    expect(isoSettingsB).not.toBe(isoSettingsA)
    expect(isoSettingsA.closeCount).toBe(0)
    expect(isoSettingsB.parent).toBe(isoParentB)

    // Opening global Settings (no parent) does not close any project Settings windows
    const globalSettings = createSettingsWindow() as unknown as MockSettingsWindowLike
    expect(globalSettings.parent).toBeUndefined()
    expect(stdSettingsA.closeCount).toBe(0)
    expect(stdSettingsB.closeCount).toBe(0)
    expect(isoSettingsA.closeCount).toBe(0)
    expect(isoSettingsB.closeCount).toBe(0)

    // Reopening from any existing parent focuses that exact window (with its unsaved edits intact)
    expect(createSettingsWindow(stdParentA)).toBe(stdSettingsA)
    expect(stdSettingsA.focusCount).toBe(1)
    expect(createSettingsWindow(isoParentA)).toBe(isoSettingsA)
    expect(isoSettingsA.focusCount).toBe(1)
    expect(createSettingsWindow()).toBe(globalSettings)
    expect(globalSettings.focusCount).toBe(1)

    // Closing one Settings window removes only its own entry so reopening creates a fresh one
    isoSettingsA.close()
    const reopenedIsoA = createSettingsWindow(isoParentA) as unknown as MockSettingsWindowLike
    expect(reopenedIsoA).not.toBe(isoSettingsA)
    expect(reopenedIsoA.parent).toBe(isoParentA)
    expect(stdSettingsA.isDestroyed()).toBe(false)
    expect(isoSettingsB.isDestroyed()).toBe(false)
  })

  it('preserves the native "AIDE Settings" title after loading index.html', () => {
    const win = createSettingsWindow() as unknown as MockSettingsWindowLike
    let prevented = false
    win.emit('page-title-updated', { preventDefault: () => { prevented = true } }, 'AIDE')
    expect(prevented).toBe(true)

    win.title = 'AIDE'
    win.webContents.emit('did-finish-load')
    expect(win.title).toBe('AIDE Settings')
  })

  it('passes navigation query params when opening at Project Environment and sends settings:navigate when already open', () => {
    const parentA = makeParent('proj-a')
    const parentB = makeParent('proj-b')

    // Opening a brand-new per-parent Settings window with navigation target passes query params
    const winA = createSettingsWindow(parentA, {
      tab: 'general',
      section: 'project-environment'
    }) as unknown as MockSettingsWindowLike & { loadFile: ReturnType<typeof vi.fn> }

    expect(winA.loadFile).toHaveBeenCalledWith(
      expect.stringContaining('index.html'),
      {
        query: {
          window: 'settings',
          tab: 'general',
          section: 'project-environment'
        }
      }
    )

    // Opening a second parent's Settings window keeps parentA's window open
    const winB = createSettingsWindow(parentB) as unknown as MockSettingsWindowLike
    expect(winB).not.toBe(winA)
    expect(winA.closeCount).toBe(0)

    // Clicking the badge on parentA again focuses parentA's existing Settings window and sends settings:navigate
    const focused = createSettingsWindow(parentA, {
      tab: 'general',
      section: 'project-environment'
    }) as unknown as MockSettingsWindowLike

    expect(focused).toBe(winA)
    expect(winA.focusCount).toBe(1)
    expect(winA.webContents.send).toHaveBeenCalledWith('settings:navigate', {
      tab: 'general',
      section: 'project-environment'
    })
    expect(winB.closeCount).toBe(0)
  })

  it('supports navigating to a specific CLI section via query params and settings:navigate IPC', () => {
    const parent = makeParent('cli-nav')

    // Initial creation with { tab: 'cli', section: cliId } passes query params
    const win = createSettingsWindow(parent, {
      tab: 'cli',
      section: 'open-code'
    }) as unknown as MockSettingsWindowLike & { loadFile: ReturnType<typeof vi.fn> }

    expect(win.loadFile).toHaveBeenCalledWith(
      expect.stringContaining('index.html'),
      {
        query: {
          window: 'settings',
          tab: 'cli',
          section: 'open-code'
        }
      }
    )

    // Subsequent navigation on an already-open Settings window sends settings:navigate IPC immediately
    const reopened = createSettingsWindow(parent, {
      tab: 'cli',
      section: 'codex'
    }) as unknown as MockSettingsWindowLike

    expect(reopened).toBe(win)
    expect(win.focusCount).toBe(1)
    expect(win.webContents.send).toHaveBeenCalledWith('settings:navigate', {
      tab: 'cli',
      section: 'codex'
    })

    // While loading, settings:navigate waits for did-finish-load before sending
    win.webContents.send.mockClear()
    win.webContents.isLoading.mockReturnValue(true)
    createSettingsWindow(parent, { tab: 'cli', section: 'antigravity' })
    expect(win.webContents.send).not.toHaveBeenCalled()
    win.webContents.emit('did-finish-load')
    expect(win.webContents.send).toHaveBeenCalledWith('settings:navigate', {
      tab: 'cli',
      section: 'antigravity'
    })
  })
})
