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
  unregisterIsolatedDiagnosticPath: vi.fn(),
  saveProjectOpenSessions: vi.fn(),
  lastPtyMgr: null as null | {
    onSessionAssigned?: (
      tabId: string,
      sessionId: string,
      tool: { getSessionFilePath?: (...args: unknown[]) => string | null },
      transcriptPath?: string | null
    ) => void
    getActiveSessions: () => Array<{ tabId: string; sessionId: string | null; title: string; toolId: string }>
  },
  lastThinkingWatcher: null as null | {
    startWatching: ReturnType<typeof vi.fn>
    stopWatching: ReturnType<typeof vi.fn>
    disposeAll: ReturnType<typeof vi.fn>
  }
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
  saveProjectOpenSessions: (...args: unknown[]) => hoisted.saveProjectOpenSessions(...args)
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
    getActiveSessions = vi.fn(() => [
      { tabId: 'tab-1', sessionId: 'sess-1', title: 'Main', toolId: 'codex' }
    ])
    disposeAll = vi.fn()
    constructor() {
      hoisted.lastPtyMgr = this as unknown as typeof hoisted.lastPtyMgr
    }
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
    constructor() {
      hoisted.lastThinkingWatcher = this
    }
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

import { openProjectAndTrack, setWindowIsolationContext } from './editor'

beforeEach(() => {
  hoisted.tempDir = mkdtempSync(join(tmpdir(), 'aide-editor-test-'))
  hoisted.createdWindows.length = 0
  hoisted.preparedResult = null
  hoisted.lastPtyMgr = null
  hoisted.lastThinkingWatcher = null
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

  it('uses live window isolation context in onSessionAssigned, focus, and closed after switching Standard -> Isolated', async () => {
    const projectPath = '/projects/editor-switched'
    const stdCtx = resolveProjectIsolationContext(projectPath, { isolated: false })
    const isoCtx = resolveProjectIsolationContext(projectPath, { isolated: true })
    hoisted.preparedResult = {
      status: 'ok',
      projectPath,
      isolated: false,
      isolationCtx: stdCtx,
      skipGlobalState: false
    }

    const openProjects = new Map<string, BrowserWindow>()
    await openProjectAndTrack(projectPath, openProjects)

    const win = hoisted.createdWindows[0] as unknown as BrowserWindow & MockEditorWindowLike
    // Switch live isolation context in place (simulating Standard -> Isolated switch)
    setWindowIsolationContext(win, isoCtx)

    const getSessionFilePath = vi.fn(() => '/isolated/transcript.jsonl')
    hoisted.lastPtyMgr?.onSessionAssigned?.('tab-2', 'sess-2', { getSessionFilePath })

    expect(getSessionFilePath).toHaveBeenCalledWith(projectPath, 'sess-2', isoCtx)
    expect(hoisted.lastThinkingWatcher?.startWatching).toHaveBeenCalledWith(
      'tab-2',
      'sess-2',
      projectPath,
      '/isolated/transcript.jsonl',
      { getSessionFilePath },
      isoCtx
    )

    win.emit('focus')
    expect(hoisted.rebuildMenuIfAccountScopeChanged).toHaveBeenCalledWith(isoCtx, win)

    win.emit('closed')
    expect(hoisted.saveProjectOpenSessions).toHaveBeenCalledWith(
      projectPath,
      { tabs: [{ sessionId: 'sess-1', title: 'Main', toolId: 'codex' }] },
      isoCtx
    )
    expect(hoisted.disposeSessionMetaCache).toHaveBeenCalledWith(isoCtx.sessionMetaCachePath)
    expect(hoisted.closeProjectAccountManagerWindow).toHaveBeenCalledWith(projectPath)
    expect(hoisted.closeProjectAccountStorage).toHaveBeenCalledWith(projectPath)
    expect(hoisted.unregisterIsolatedDiagnosticPath).toHaveBeenCalledWith(projectPath)
  })

  it('uses live window isolation context in onSessionAssigned, focus, and closed after switching Isolated -> Standard', async () => {
    const projectPath = '/projects/editor-switched-to-std'
    const isoCtx = resolveProjectIsolationContext(projectPath, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(projectPath, { isolated: false })
    hoisted.preparedResult = {
      status: 'ok',
      projectPath,
      isolated: true,
      isolationCtx: isoCtx,
      skipGlobalState: true
    }

    const openProjects = new Map<string, BrowserWindow>()
    await openProjectAndTrack(projectPath, openProjects)

    const win = hoisted.createdWindows[0] as unknown as BrowserWindow & MockEditorWindowLike
    // Switch live isolation context in place (simulating Isolated -> Standard switch)
    setWindowIsolationContext(win, stdCtx)

    const getSessionFilePath = vi.fn(() => '/global/transcript.jsonl')
    hoisted.lastPtyMgr?.onSessionAssigned?.('tab-3', 'sess-3', { getSessionFilePath })

    expect(getSessionFilePath).toHaveBeenCalledWith(projectPath, 'sess-3', stdCtx)
    expect(hoisted.lastThinkingWatcher?.startWatching).toHaveBeenCalledWith(
      'tab-3',
      'sess-3',
      projectPath,
      '/global/transcript.jsonl',
      { getSessionFilePath },
      stdCtx
    )

    win.emit('focus')
    expect(hoisted.rebuildMenuIfAccountScopeChanged).toHaveBeenCalledWith(stdCtx, win)

    win.emit('closed')
    expect(hoisted.saveProjectOpenSessions).toHaveBeenCalledWith(
      projectPath,
      { tabs: [{ sessionId: 'sess-1', title: 'Main', toolId: 'codex' }] },
      stdCtx
    )
    expect(hoisted.disposeSessionMetaCache).not.toHaveBeenCalled()
    expect(hoisted.closeProjectAccountManagerWindow).not.toHaveBeenCalled()
    expect(hoisted.closeProjectAccountStorage).not.toHaveBeenCalled()
    expect(hoisted.unregisterIsolatedDiagnosticPath).not.toHaveBeenCalled()
  })
})
