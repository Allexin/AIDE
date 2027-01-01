import { EventEmitter } from 'events'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'

interface MockEditorWindowLike extends EventEmitter {
  destroyed: boolean
  isDestroyed(): boolean
}

const hoisted = vi.hoisted(() => ({
  tempDir: '',
  createdWindows: [] as MockEditorWindowLike[],
  preparedResult: null as null | {
    status: 'ok'
    projectPath: string
    isolated: boolean
    isolationCtx: ProjectIsolationContext
    skipGlobalState: boolean
  },
  rebuildMenu: vi.fn(),
  rebuildMenuIfAccountScopeChanged: vi.fn(),
  removeEditorWindow: vi.fn(),
  closeProjectAccountManagerWindow: vi.fn(),
  closeProjectAccountStorage: vi.fn(),
  disposeSessionMetaCache: vi.fn(),
  unregisterIsolatedDiagnosticPath: vi.fn()
}))

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('events')
  class MockEditorWindow extends EE {
    destroyed = false
    webContents = Object.assign(new EE(), {
      setWindowOpenHandler: vi.fn(),
      send: vi.fn()
    })

    constructor() {
      super()
      hoisted.createdWindows.push(this)
    }

    isDestroyed(): boolean {
      return this.destroyed
    }

    setTitle = vi.fn()
    loadURL = vi.fn()
    loadFile = vi.fn()
    focus = vi.fn()
    close = vi.fn()
    destroy = vi.fn()
  }
  return {
    BrowserWindow: MockEditorWindow,
    shell: { openExternal: vi.fn() },
    dialog: { showMessageBox: vi.fn() }
  }
})

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('../lock', () => ({ checkAndAcquireLock: vi.fn(), releaseLock: vi.fn() }))
vi.mock('../config/toolbarConfig', () => ({ ensureDefaultToolbar: vi.fn() }))
vi.mock('../config/legacyDocs', () => ({ removeLegacyProjectDocs: vi.fn() }))
vi.mock('../config/appState', () => ({
  addRecentProject: vi.fn(),
  saveProjectOpenSessions: vi.fn()
}))
vi.mock('../config/appConfig', () => ({
  getAppConfig: () => ({ sessions: { maxRecentProjects: 10 } })
}))
vi.mock('../config/accountStorage', () => ({
  closeProjectAccountStorage: (...args: unknown[]) => hoisted.closeProjectAccountStorage(...args)
}))
vi.mock('./accountManager', () => ({
  closeProjectAccountManagerWindow: (...args: unknown[]) => hoisted.closeProjectAccountManagerWindow(...args)
}))
vi.mock('../filetree/watcher', () => ({
  startProjectWatcher: vi.fn(),
  stopProjectWatcher: vi.fn()
}))
vi.mock('../diagnostics', () => ({
  logEvent: vi.fn(),
  registerIsolatedDiagnosticPath: vi.fn(),
  unregisterIsolatedDiagnosticPath: (...args: unknown[]) => hoisted.unregisterIsolatedDiagnosticPath(...args)
}))
vi.mock('../pty/cliTools/sessionMetaCache', () => ({
  disposeCache: (...args: unknown[]) => hoisted.disposeSessionMetaCache(...args)
}))
vi.mock('../filetree/fileIndex', () => ({
  startProjectFileIndex: vi.fn(),
  stopProjectFileIndex: vi.fn()
}))
vi.mock('../pty/ptyManager', () => ({
  PtyManager: class {
    onSessionAssigned?: unknown
    onTabClosed?: unknown
    getActiveSessions(): unknown[] { return [] }
    disposeAll = vi.fn()
  }
}))
vi.mock('../pty/registry', () => ({
  ptyRegistry: new Map()
}))
vi.mock('../thinking/thinkingWatcher', () => ({
  ThinkingWatcher: class {
    startWatching = vi.fn()
    stopWatching = vi.fn()
    disposeAll = vi.fn()
  }
}))
vi.mock('../thinking/thinkingRegistry', () => ({
  thinkingRegistry: new Map()
}))
vi.mock('../toolbar/processManager', () => ({
  getRunningCount: () => 0,
  killAllProcesses: vi.fn(),
  detachAllProcesses: vi.fn(),
  disposeProcessManager: vi.fn()
}))
vi.mock('../toolbar/toolbarWatcher', () => ({
  startToolbarWatcher: () => vi.fn()
}))
vi.mock('../menu', () => ({
  rebuildMenu: (...args: unknown[]) => hoisted.rebuildMenu(...args),
  rebuildMenuIfAccountScopeChanged: (...args: unknown[]) =>
    hoisted.rebuildMenuIfAccountScopeChanged(...args),
  removeEditorWindow: (...args: unknown[]) => hoisted.removeEditorWindow(...args)
}))
vi.mock('../config/projectUserData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/projectUserData')>()
  return {
    ...actual,
    getProjectUserPath: (_p: string, f: string) => join(hoisted.tempDir, f)
  }
})
vi.mock('../pipeline', () => ({
  attachPipelineProject: () => vi.fn()
}))
vi.mock('../viewer/viewerService', () => ({
  viewerService: {
    attachProject: vi.fn(),
    detachProject: vi.fn(),
    tabClosed: vi.fn(),
    pendingComments: () => 0
  }
}))
vi.mock('../webView/webViewService', () => ({
  webViewService: {
    attachProject: vi.fn(),
    detachProject: vi.fn()
  }
}))
vi.mock('./projectTrust', () => ({
  prepareProjectOpen: vi.fn(async () => hoisted.preparedResult)
}))

import { openProjectAndTrack } from './editor'

beforeEach(() => {
  hoisted.tempDir = mkdtempSync(join(tmpdir(), 'aide-editor-test-'))
  hoisted.createdWindows.length = 0
  hoisted.preparedResult = null
  vi.clearAllMocks()
})

afterEach(() => {
  if (hoisted.tempDir) {
    rmSync(hoisted.tempDir, { recursive: true, force: true })
    hoisted.tempDir = ''
  }
})

describe('editor window account-scope lifecycle', () => {
  it('rebuilds menu on focus scope change and closes project Account Manager + account DB when an isolated editor closes', async () => {
    const isoPath = '/projects/editor-iso'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })
    hoisted.preparedResult = {
      status: 'ok',
      projectPath: isoPath,
      isolated: true,
      isolationCtx: isoCtx,
      skipGlobalState: true
    }

    const openProjects = new Map<string, BrowserWindow>()
    const res = await openProjectAndTrack(isoPath, openProjects)
    expect(res.success).toBe(true)

    const win = hoisted.createdWindows[0]
    expect(win).toBeDefined()

    // Focus triggers scope-aware menu sync with the live isolation context
    win.emit('focus')
    expect(hoisted.rebuildMenuIfAccountScopeChanged).toHaveBeenCalledWith(isoCtx, win)

    // Closing an isolated editor closes its Account Manager window, DB handle, and refreshes menu
    win.emit('closed')
    expect(hoisted.closeProjectAccountManagerWindow).toHaveBeenCalledWith(isoPath)
    expect(hoisted.closeProjectAccountStorage).toHaveBeenCalledWith(isoPath)
    expect(hoisted.rebuildMenu).toHaveBeenCalledTimes(1)
    expect(hoisted.unregisterIsolatedDiagnosticPath).toHaveBeenCalledWith(isoPath)
  })

  it('does not close project Account Manager or project account DB when a standard editor closes', async () => {
    const stdPath = '/projects/editor-std'
    const stdCtx = resolveProjectIsolationContext(stdPath, { isolated: false })
    hoisted.preparedResult = {
      status: 'ok',
      projectPath: stdPath,
      isolated: false,
      isolationCtx: stdCtx,
      skipGlobalState: false
    }

    const openProjects = new Map<string, BrowserWindow>()
    await openProjectAndTrack(stdPath, openProjects)

    const win = hoisted.createdWindows[0]
    win.emit('focus')
    expect(hoisted.rebuildMenuIfAccountScopeChanged).toHaveBeenCalledWith(stdCtx, win)

    win.emit('closed')
    expect(hoisted.closeProjectAccountManagerWindow).not.toHaveBeenCalled()
    expect(hoisted.closeProjectAccountStorage).not.toHaveBeenCalled()
    expect(hoisted.rebuildMenu).not.toHaveBeenCalled()
  })
})
