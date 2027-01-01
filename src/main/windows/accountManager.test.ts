import { EventEmitter } from 'events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { resolveProjectIsolationContext } from '../config/projectIsolation'

interface MockBrowserWindowLike extends EventEmitter {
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
  }
  setTitle(next: string): void
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  focus(): void
  close(): void
}

interface CreatedWindowRecord {
  options: Record<string, unknown>
  win: MockBrowserWindowLike
}

const hoisted = vi.hoisted(() => {
  const created: CreatedWindowRecord[] = []
  return { created }
})

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('events')
  class MockBrowserWindow extends EE {
    destroyed = false
    minimized = false
    focusCount = 0
    restoreCount = 0
    closeCount = 0
    title: string
    parent: unknown
    webContents = Object.assign(new EE(), {
      setWindowOpenHandler: vi.fn(),
      send: vi.fn()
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
    BrowserWindow: MockBrowserWindow,
    shell: { openExternal: vi.fn() }
  }
})

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

import {
  closeProjectAccountManagerWindow,
  createAccountManagerWindow,
  getAccountManagerIsolation,
  getAccountManagerWindow,
  isAccountManagerWindow
} from './accountManager'

function closeAllCreated(): void {
  for (const { win } of [...hoisted.created]) {
    if (!win.isDestroyed()) win.close()
  }
  hoisted.created.length = 0
}

beforeEach(() => {
  closeAllCreated()
})

describe('keyed Account Manager windows', () => {
  it('creates and reuses a single global window titled "Manage Accounts" for omitted and non-isolated contexts', () => {
    const stdParent = { id: 'std-parent' } as unknown as BrowserWindow
    const stdCtx = resolveProjectIsolationContext('/projects/standard-app', { isolated: false })

    const globalWin = createAccountManagerWindow(stdParent)
    expect(hoisted.created).toHaveLength(1)
    expect(hoisted.created[0].options.title).toBe('Manage Accounts')
    expect(hoisted.created[0].options.parent).toBe(stdParent)
    expect(getAccountManagerIsolation(globalWin)).toBeNull()
    expect(isAccountManagerWindow(globalWin)).toBe(true)
    expect(getAccountManagerWindow()).toBe(globalWin)
    expect(getAccountManagerWindow(stdCtx)).toBe(globalWin)

    // Opening again with isolated: false focuses the same global window instead of creating another
    ;(globalWin as unknown as MockBrowserWindowLike).minimized = true
    const sameWin = createAccountManagerWindow(stdParent, stdCtx)
    expect(sameWin).toBe(globalWin)
    expect(hoisted.created).toHaveLength(1)
    expect((globalWin as unknown as MockBrowserWindowLike).restoreCount).toBe(1)
    expect((globalWin as unknown as MockBrowserWindowLike).focusCount).toBe(1)
  })

  it('maintains separate windows per isolated project alongside global and keys them by normalized project path', () => {
    const isoCtxA = resolveProjectIsolationContext('/projects/Alpha', { isolated: true })
    const isoCtxB = resolveProjectIsolationContext('/projects/Beta', { isolated: true })
    const parentA = { id: 'iso-a' } as unknown as BrowserWindow
    const parentB = { id: 'iso-b' } as unknown as BrowserWindow

    const globalWin = createAccountManagerWindow()
    const winA = createAccountManagerWindow(parentA, isoCtxA)
    const winB = createAccountManagerWindow(parentB, isoCtxB)

    expect(hoisted.created).toHaveLength(3)
    expect(hoisted.created[0].options.title).toBe('Manage Accounts')
    expect(hoisted.created[1].options.title).toBe('Account Manager — Alpha [Isolated]')
    expect(hoisted.created[2].options.title).toBe('Account Manager — Beta [Isolated]')

    expect(getAccountManagerIsolation(globalWin)).toBeNull()
    expect(getAccountManagerIsolation(winA)).toBe(isoCtxA)
    expect(getAccountManagerIsolation(winB)).toBe(isoCtxB)

    expect(getAccountManagerWindow()).toBe(globalWin)
    expect(getAccountManagerWindow(isoCtxA)).toBe(winA)
    expect(getAccountManagerWindow(isoCtxB)).toBe(winB)

    // Re-opening Alpha focuses existing Alpha window without touching Beta or global
    const refocusedA = createAccountManagerWindow(parentA, isoCtxA)
    expect(refocusedA).toBe(winA)
    expect(hoisted.created).toHaveLength(3)
    expect((winA as unknown as MockBrowserWindowLike).focusCount).toBe(1)

    // Unknown window is neither isolated nor an Account Manager window
    const unrelated = { id: 'other' } as unknown as BrowserWindow
    expect(getAccountManagerIsolation(unrelated)).toBeNull()
    expect(isAccountManagerWindow(unrelated)).toBe(false)
  })

  it('closeProjectAccountManagerWindow closes only the matching isolated project window and cleans up lookups', () => {
    const isoCtxA = resolveProjectIsolationContext('/projects/alpha-close', { isolated: true })
    const isoCtxB = resolveProjectIsolationContext('/projects/beta-stay', { isolated: true })

    const globalWin = createAccountManagerWindow()
    const winA = createAccountManagerWindow(undefined, isoCtxA)
    const winB = createAccountManagerWindow(undefined, isoCtxB)

    closeProjectAccountManagerWindow('/projects/alpha-close')

    expect((winA as unknown as MockBrowserWindowLike).closeCount).toBe(1)
    expect(getAccountManagerIsolation(winA)).toBeNull()
    expect(isAccountManagerWindow(winA)).toBe(false)
    expect(getAccountManagerWindow(isoCtxA)).toBeNull()

    // Global and Beta remain open and tracked
    expect((globalWin as unknown as MockBrowserWindowLike).closeCount).toBe(0)
    expect((winB as unknown as MockBrowserWindowLike).closeCount).toBe(0)
    expect(getAccountManagerWindow()).toBe(globalWin)
    expect(getAccountManagerWindow(isoCtxB)).toBe(winB)
    expect(getAccountManagerIsolation(winB)).toBe(isoCtxB)

    // Re-opening Alpha creates a brand new window after close
    const reopenedA = createAccountManagerWindow(undefined, isoCtxA)
    expect(reopenedA).not.toBe(winA)
    expect(getAccountManagerIsolation(reopenedA)).toBe(isoCtxA)
  })

  it('cleans up map entries when a window emits closed directly', () => {
    const isoCtx = resolveProjectIsolationContext('/projects/gamma', { isolated: true })
    const win = createAccountManagerWindow(undefined, isoCtx)
    expect(isAccountManagerWindow(win)).toBe(true)

    ;(win as unknown as MockBrowserWindowLike).destroyed = true
    ;(win as unknown as MockBrowserWindowLike).emit('closed')

    expect(isAccountManagerWindow(win)).toBe(false)
    expect(getAccountManagerIsolation(win)).toBeNull()
    expect(getAccountManagerWindow(isoCtx)).toBeNull()
  })

  it('preserves global and isolated native titles after loading index.html (page-title-updated and did-finish-load)', () => {
    const isoCtx = resolveProjectIsolationContext('/projects/Delta', { isolated: true })
    const globalWin = createAccountManagerWindow() as unknown as MockBrowserWindowLike
    const isoWin = createAccountManagerWindow(undefined, isoCtx) as unknown as MockBrowserWindowLike

    for (const [win, expectedTitle] of [
      [globalWin, 'Manage Accounts'],
      [isoWin, 'Account Manager — Delta [Isolated]']
    ] as const) {
      // Simulate Electron firing page-title-updated with index.html's <title>AIDE</title>
      let prevented = false
      win.emit('page-title-updated', { preventDefault: () => { prevented = true } }, 'AIDE')
      expect(prevented).toBe(true)

      // Even if title were mutated before did-finish-load, did-finish-load restores the scoped title
      win.title = 'AIDE'
      win.webContents.emit('did-finish-load')
      expect(win.title).toBe(expectedTitle)
    }
  })
})
