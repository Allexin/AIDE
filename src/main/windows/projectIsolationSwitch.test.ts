import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { RunStatus } from '../pipeline/engine/types'
import type { AutopilotState } from '../../shared/plan'
import {
  ensureIsolationDirectories,
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  writeProjectIsolationFlag,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import {
  PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE,
  isProjectIsolationSwitching
} from '../config/projectIsolationSwitchState'
import { tabActivity } from '../pty/tabActivity'
import { ThinkingWatcher } from '../thinking/thinkingWatcher'
import { SubagentService } from '../agents/subagents'
import { PipelineManager } from '../pipeline/manager'
import type { HeadlessResult, HeadlessRun } from '../pipeline/headless'

const hoisted = vi.hoisted(() => ({
  showMessageBox: vi.fn(async (..._args: unknown[]) => ({ response: 0, checkboxChecked: false }))
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: class {},
  shell: { openExternal: vi.fn() },
  dialog: {
    showMessageBox: (...args: unknown[]) => hoisted.showMessageBox(...args)
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

import {
  ISOLATED_TO_STANDARD_WARNING,
  PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE,
  PROJECT_ISOLATION_SWITCH_CLOSED_MESSAGE,
  PROJECT_ISOLATION_SWITCH_TIMEOUT_MESSAGE,
  STANDARD_TO_ISOLATED_WARNING,
  confirmProjectIsolationSwitch,
  getProjectIsolationSwitchBlocker,
  switchProjectIsolationMode,
  type ProjectIsolationBlockerDeps,
  type SwitchProjectIsolationDeps
} from './projectIsolationSwitch'
import {
  disposeCache as disposeSessionMetaCache,
  flush as flushSessionMetaCache,
  removeProjectEntriesFromGlobalCache,
  setCachedMeta
} from '../pty/cliTools/sessionMetaCache'
import {
  closeProjectHistoryViewerWindows,
  historyViewerDataMap,
  openHistoryViewerIfScopeUnchanged,
  subscribeToHistory,
  type HistoryViewerContext
} from './historyViewer'
import * as cliRegistry from '../pty/cliTools/registry'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMockEditorWindow(): {
  win: BrowserWindow
  sent: Array<{ channel: string; payload: unknown }>
} {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, payload?: unknown) => {
        sent.push({ channel, payload })
      }
    }
  } as unknown as BrowserWindow
  return { win, sent }
}

function makeIdleBlockerDeps(
  overrides: Partial<ProjectIsolationBlockerDeps> = {}
): ProjectIsolationBlockerDeps {
  return {
    getActivePipelineStatus: () => null,
    getPlanAutopilotStatus: () => null,
    getPlanAutopilotWorking: () => null,
    hasActiveSubagents: () => false,
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('getProjectIsolationSwitchBlocker', () => {
  it('refuses switching when pipeline run is running, pausing, or waiting', () => {
    for (const status of ['running', 'pausing', 'waiting'] as RunStatus[]) {
      const msg = getProjectIsolationSwitchBlocker(
        '/proj',
        makeIdleBlockerDeps({ getActivePipelineStatus: () => status })
      )
      expect(msg).toBe(PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE)
    }
  })

  it('allows switching when pipeline run is paused, stopped, finished, failed, or absent', () => {
    for (const status of ['paused', 'stopped', 'finished', 'failed', null] as Array<RunStatus | null>) {
      const msg = getProjectIsolationSwitchBlocker(
        '/proj',
        makeIdleBlockerDeps({ getActivePipelineStatus: () => status })
      )
      expect(msg).toBeNull()
    }
  })

  it('refuses switching when plan autopilot is running, deciding, or working', () => {
    for (const status of ['running', 'deciding'] as Array<AutopilotState['status']>) {
      expect(
        getProjectIsolationSwitchBlocker(
          '/proj',
          makeIdleBlockerDeps({ getPlanAutopilotStatus: () => status })
        )
      ).toBe(PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE)
    }
    expect(
      getProjectIsolationSwitchBlocker(
        '/proj',
        makeIdleBlockerDeps({ getPlanAutopilotWorking: () => 'plan-1' })
      )
    ).toBe(PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE)
  })

  it('allows switching when plan autopilot is idle, held, or finished and not working', () => {
    for (const status of ['idle', 'held', 'finished', null] as Array<AutopilotState['status'] | null>) {
      expect(
        getProjectIsolationSwitchBlocker(
          '/proj',
          makeIdleBlockerDeps({ getPlanAutopilotStatus: () => status })
        )
      ).toBeNull()
    }
  })

  it('refuses switching when a headless subagent is active in the project', () => {
    expect(
      getProjectIsolationSwitchBlocker(
        '/proj',
        makeIdleBlockerDeps({ hasActiveSubagents: () => true })
      )
    ).toBe(PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE)
  })
})

describe('confirmProjectIsolationSwitch', () => {
  it('displays the exact REQ-12 deletion warning for Isolated -> Standard', async () => {
    const { win } = makeMockEditorWindow()
    hoisted.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    const confirmed = await confirmProjectIsolationSwitch(win, false)
    expect(confirmed).toBe(true)
    expect(hoisted.showMessageBox).toHaveBeenCalledWith(
      win,
      expect.objectContaining({
        type: 'warning',
        detail: ISOLATED_TO_STANDARD_WARNING,
        defaultId: 1,
        cancelId: 1
      })
    )

    hoisted.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    expect(await confirmProjectIsolationSwitch(win, false)).toBe(false)
  })

  it('displays the exact REQ-12 global-transcripts warning for Standard -> Isolated', async () => {
    const { win } = makeMockEditorWindow()
    hoisted.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    const confirmed = await confirmProjectIsolationSwitch(win, true)
    expect(confirmed).toBe(true)
    expect(hoisted.showMessageBox).toHaveBeenCalledWith(
      win,
      expect.objectContaining({
        type: 'warning',
        detail: STANDARD_TO_ISOLATED_WARNING,
        defaultId: 1,
        cancelId: 1
      })
    )
  })
})

describe('switchProjectIsolationMode', () => {
  it('performs full Isolated -> Standard cleanup, preserves project/plan/user data, updates live state, and resets tabs', async () => {
    const projectPath = makeTempDir('aide-switch-i2s-')
    writeProjectIsolationFlag(projectPath, true)
    const oldIso = resolveProjectIsolationContext(projectPath, { isolated: true })
    ensureIsolationDirectories(oldIso)

    // Populate isolated artifacts that MUST be removed
    writeFileSync(join(oldIso.homeDir, 'transcript.jsonl'), 'secret\n', 'utf8')
    writeFileSync(oldIso.accountsDbPath, 'sqlite', 'utf8')
    writeFileSync(`${oldIso.accountsDbPath}-wal`, 'wal', 'utf8')
    writeFileSync(`${oldIso.accountsDbPath}-shm`, 'shm', 'utf8')
    writeFileSync(join(oldIso.hooksDir, 'hook.json'), '{}', 'utf8')
    writeFileSync(join(oldIso.headlessDir, 'run.json'), '{}', 'utf8')
    writeFileSync(join(oldIso.usageCacheDir, 'usage.json'), '{}', 'utf8')
    writeFileSync(oldIso.openSessionsPath, '{"tabs":[]}', 'utf8')
    writeFileSync(oldIso.sessionMetaCachePath, '{}', 'utf8')
    writeFileSync(`${oldIso.sessionMetaCachePath}.tmp`, '{}', 'utf8')
    writeFileSync(oldIso.shellHistoryPath, 'ls\n', 'utf8')

    // Populate project & user data that MUST be preserved
    const userDir = join(oldIso.homeDir, '..')
    mkdirSync(join(userDir, 'runs', 'run-1'), { recursive: true })
    writeFileSync(join(userDir, 'runs', 'run-1', 'state.json'), '{"ok":true}', 'utf8')
    mkdirSync(join(userDir, 'plans'), { recursive: true })
    writeFileSync(join(userDir, 'plans', 'active.json'), '{"planId":"p1"}', 'utf8')
    mkdirSync(join(userDir, 'memory'), { recursive: true })
    writeFileSync(join(userDir, 'memory', 'lessons.json'), '[]', 'utf8')
    writeFileSync(join(userDir, 'settings.json'), '{"fileTreeWidth":300}', 'utf8')
    writeFileSync(join(userDir, 'toolbar.json'), '{"buttons":[]}', 'utf8')
    mkdirSync(join(projectPath, 'aide', 'plans'), { recursive: true })
    writeFileSync(join(projectPath, 'aide', 'plans', 'p1.json'), '{"id":"p1"}', 'utf8')
    mkdirSync(join(projectPath, '.git'), { recursive: true })
    writeFileSync(join(projectPath, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    writeFileSync(join(projectPath, 'index.ts'), 'export const ok = true\n', 'utf8')

    const { win, sent } = makeMockEditorWindow()
    const order: string[] = []
    let liveWindowIso: ProjectIsolationContext = oldIso
    let livePtyIso: ProjectIsolationContext = oldIso

    const deps: SwitchProjectIsolationDeps = {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [
          { tabId: 'tab-1', sessionId: 's1', toolId: 'claude-code', toolName: 'Claude Code' },
          { tabId: 'tab-2', sessionId: 's2', toolId: 'codex', toolName: 'Codex' }
        ],
        setSwitchingLocked: vi.fn((locked) => {
          order.push(`pty:lock:${locked}`)
        }),
        disposeAllAndWaitExit: vi.fn(async () => {
          order.push('pty:disposeAllAndWaitExit')
          expect(isProjectIsolationSwitching(projectPath)).toBe(true)
          expect(existsSync(oldIso.accountsDbPath)).toBe(true)
          return true
        }),
        setIsolationContext: vi.fn((ctx) => {
          order.push(`pty:setIsolationContext:${ctx.isolated}`)
          livePtyIso = ctx
        }),
        createInitialTabs: vi.fn(async () => {
          order.push('pty:createInitialTabs')
          expect(livePtyIso.isolated).toBe(false)
          return {
            tabs: [{ tabId: 'tab-3', sessionId: null, toolId: 'claude-code', toolName: 'Claude Code' }],
            activeSessionId: null
          }
        }),
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => livePtyIso
      },
      thinkingWatcher: {
        stopAll: vi.fn(() => {
          order.push('thinking:stopAll')
        })
      },
      getWindowIsolation: () => liveWindowIso,
      setWindowIsolation: vi.fn((_w, ctx) => {
        order.push(`window:setIsolation:${ctx.isolated}`)
        liveWindowIso = ctx
      }),
      closeProjectAccountManagerWindow: vi.fn(() => {
        order.push('accountManager:close')
      }),
      closeProjectAccountStorage: vi.fn(() => {
        order.push('accountStorage:close')
        expect(existsSync(oldIso.accountsDbPath)).toBe(true)
      }),
      closeProjectHistoryViewerWindows: vi.fn(() => {
        order.push('historyViewer:close')
      }),
      closeProjectSessionPickerWindows: vi.fn(() => {
        order.push('sessionPicker:close')
      }),
      evictSessionMetaCacheWithoutFlush: vi.fn((p) => {
        order.push(`sessionMetaCache:evict:${p}`)
        expect(existsSync(oldIso.sessionMetaCachePath)).toBe(true)
      }),
      removeProjectEntriesFromGlobalCache: vi.fn(() => 0),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject: vi.fn(() => {
        order.push('appState:addRecentProject')
      }),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => ['claude-code'],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(() => {
        order.push('diagnostics:unregister')
      }),
      registerPipelineProject: vi.fn((_p, opts) => {
        order.push(`pipeline:register:${opts.isolated}`)
      }),
      rebuildMenu: vi.fn(() => {
        order.push('menu:rebuild')
      }),
      refreshRemoteProjects: vi.fn(() => {
        order.push('remote:refresh')
      }),
      broadcastAccountsChanged: vi.fn((iso) => {
        order.push(`accounts:broadcast:${iso?.isolated}`)
      }),
      broadcastSkillsChanged: vi.fn(() => {
        order.push('skills:broadcast')
      })
    }

    const res = await switchProjectIsolationMode(projectPath, false, deps)
    expect(res).toEqual({ ok: true, isolated: false })
    expect(isProjectIsolationSwitching(projectPath)).toBe(false)

    // Verify isolated artifacts are deleted
    expect(existsSync(oldIso.homeDir)).toBe(false)
    expect(existsSync(oldIso.accountsDbPath)).toBe(false)
    expect(existsSync(`${oldIso.accountsDbPath}-wal`)).toBe(false)
    expect(existsSync(`${oldIso.accountsDbPath}-shm`)).toBe(false)
    expect(existsSync(oldIso.hooksDir)).toBe(false)
    expect(existsSync(oldIso.headlessDir)).toBe(false)
    expect(existsSync(oldIso.usageCacheDir)).toBe(false)
    expect(existsSync(oldIso.openSessionsPath)).toBe(false)
    expect(existsSync(oldIso.sessionMetaCachePath)).toBe(false)
    expect(existsSync(`${oldIso.sessionMetaCachePath}.tmp`)).toBe(false)
    expect(existsSync(oldIso.shellHistoryPath)).toBe(false)

    // Verify preserved user & project data remains untouched
    expect(existsSync(join(userDir, 'runs', 'run-1', 'state.json'))).toBe(true)
    expect(existsSync(join(userDir, 'plans', 'active.json'))).toBe(true)
    expect(existsSync(join(userDir, 'memory', 'lessons.json'))).toBe(true)
    expect(existsSync(join(userDir, 'settings.json'))).toBe(true)
    expect(existsSync(join(userDir, 'toolbar.json'))).toBe(true)
    expect(existsSync(join(projectPath, 'aide', 'plans', 'p1.json'))).toBe(true)
    expect(existsSync(join(projectPath, '.git', 'HEAD'))).toBe(true)
    expect(existsSync(join(projectPath, 'index.ts'))).toBe(true)

    // Verify .aide/project.json flag cleared
    expect(readProjectIsolationFlag(projectPath)).toBe(false)
    expect(liveWindowIso.isolated).toBe(false)
    expect(livePtyIso.isolated).toBe(false)

    // Verify call ordering
    expect(order.indexOf('pty:lock:true')).toBeLessThan(order.indexOf('pty:disposeAllAndWaitExit'))
    expect(order.indexOf('pty:disposeAllAndWaitExit')).toBeLessThan(order.indexOf('thinking:stopAll'))
    expect(order.indexOf('thinking:stopAll')).toBeLessThan(order.indexOf('accountStorage:close'))
    expect(order.indexOf('accountStorage:close')).toBeLessThan(order.indexOf('window:setIsolation:false'))
    expect(order.indexOf('window:setIsolation:false')).toBeLessThan(order.indexOf('pty:createInitialTabs'))
    expect(order[order.length - 1]).toBe('pty:lock:false')
    expect(deps.closeProjectHistoryViewerWindows).toHaveBeenCalledWith(projectPath)
    expect(deps.closeProjectSessionPickerWindows).toHaveBeenCalledWith(win)
    expect(deps.evictSessionMetaCacheWithoutFlush).toHaveBeenCalledWith(oldIso.sessionMetaCachePath)
    expect(deps.addRecentProject).toHaveBeenCalledWith(projectPath, 20)
    expect(deps.registerPipelineProject).toHaveBeenCalledWith(projectPath, { isolated: false })
    expect(deps.unregisterIsolatedDiagnosticPath).toHaveBeenCalledWith(projectPath)
    expect(deps.rebuildMenu).toHaveBeenCalledTimes(1)
    expect(deps.refreshRemoteProjects).toHaveBeenCalledTimes(1)

    // Verify atomic terminal:reset-tabs and badge hidden
    expect(sent).toEqual([
      {
        channel: 'terminal:reset-tabs',
        payload: [{ tabId: 'tab-3', sessionId: null, toolId: 'claude-code', toolName: 'Claude Code' }]
      },
      { channel: 'editor:project-isolation-changed', payload: { isolated: false } }
    ])
  })

  it('performs full Standard -> Isolated scrubbing, git exclude, directory creation, live refresh, and fresh tab spawn', async () => {
    const projectPath = makeTempDir('aide-switch-s2i-')
    mkdirSync(join(projectPath, '.git', 'info'), { recursive: true })
    const oldIso = resolveProjectIsolationContext(projectPath, { isolated: false })

    const { win, sent } = makeMockEditorWindow()
    let liveWindowIso: ProjectIsolationContext = oldIso
    let livePtyIso: ProjectIsolationContext = oldIso

    const deps: SwitchProjectIsolationDeps = {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [
          { tabId: 'std-1', sessionId: 'std-s1', toolId: 'codex', toolName: 'Codex' }
        ],
        setSwitchingLocked: vi.fn(),
        disposeAllAndWaitExit: vi.fn(async () => true),
        setIsolationContext: vi.fn((ctx) => {
          livePtyIso = ctx
        }),
        createInitialTabs: vi.fn(async () => {
          expect(livePtyIso.isolated).toBe(true)
          return {
            tabs: [{ tabId: 'iso-1', sessionId: null, toolId: 'codex', toolName: 'Codex' }],
            activeSessionId: null
          }
        }),
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => livePtyIso
      },
      thinkingWatcher: {
        stopAll: vi.fn()
      },
      getWindowIsolation: () => liveWindowIso,
      setWindowIsolation: vi.fn((_w, ctx) => {
        liveWindowIso = ctx
      }),
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage: vi.fn(),
      closeProjectHistoryViewerWindows: vi.fn(),
      closeProjectSessionPickerWindows: vi.fn(),
      evictSessionMetaCacheWithoutFlush: vi.fn(),
      removeProjectEntriesFromGlobalCache: vi.fn(() => 2),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject: vi.fn(),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => ['codex'],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject: vi.fn(),
      rebuildMenu: vi.fn(),
      refreshRemoteProjects: vi.fn(),
      broadcastAccountsChanged: vi.fn(),
      broadcastSkillsChanged: vi.fn()
    }

    const res = await switchProjectIsolationMode(projectPath, true, deps)
    expect(res).toEqual({ ok: true, isolated: true })

    // Global state scrubbed & history/session pickers closed
    expect(deps.closeProjectHistoryViewerWindows).toHaveBeenCalledWith(projectPath)
    expect(deps.closeProjectSessionPickerWindows).toHaveBeenCalledWith(win)
    expect(deps.removeRecentProject).toHaveBeenCalledWith(projectPath)
    expect(deps.clearOpenSessions).toHaveBeenCalledWith(projectPath)
    expect(deps.removeProjectEntriesFromGlobalCache).toHaveBeenCalledWith(projectPath)

    // Isolation marker, git exclude, and isolated directories created
    expect(readProjectIsolationFlag(projectPath)).toBe(true)
    const excludeContent = readFileSync(join(projectPath, '.git', 'info', 'exclude'), 'utf8')
    expect(excludeContent).toContain('.aide/')
    expect(liveWindowIso.isolated).toBe(true)
    expect(existsSync(liveWindowIso.homeDir)).toBe(true)
    expect(existsSync(liveWindowIso.appDataDir)).toBe(true)
    expect(existsSync(liveWindowIso.localAppDataDir)).toBe(true)
    expect(existsSync(liveWindowIso.hooksDir)).toBe(true)
    expect(existsSync(liveWindowIso.headlessDir)).toBe(true)
    expect(existsSync(liveWindowIso.usageCacheDir)).toBe(true)

    // Diagnostics, pipeline runtime, menu, remote, and broadcasts updated
    expect(deps.registerIsolatedDiagnosticPath).toHaveBeenCalledWith(projectPath)
    expect(deps.registerPipelineProject).toHaveBeenCalledWith(projectPath, { isolated: true })
    expect(deps.broadcastAccountsChanged).toHaveBeenCalledWith(liveWindowIso)
    expect(deps.broadcastSkillsChanged).toHaveBeenCalledTimes(1)
    expect(deps.rebuildMenu).toHaveBeenCalledTimes(1)
    expect(deps.refreshRemoteProjects).toHaveBeenCalledTimes(1)

    // Renderer receives atomic tab reset and shows Isolated badge
    expect(sent).toEqual([
      {
        channel: 'terminal:reset-tabs',
        payload: [{ tabId: 'iso-1', sessionId: null, toolId: 'codex', toolName: 'Codex' }]
      },
      { channel: 'editor:project-isolation-changed', payload: { isolated: true } }
    ])
  })

  it('aborts safely on disposeAllAndWaitExit timeout without destructive cleanup or mode publication and restores a usable tab', async () => {
    const projectPath = makeTempDir('aide-switch-timeout-')
    writeProjectIsolationFlag(projectPath, true)
    const oldIso = resolveProjectIsolationContext(projectPath, { isolated: true })
    ensureIsolationDirectories(oldIso)
    writeFileSync(oldIso.accountsDbPath, 'keep-me', 'utf8')
    writeFileSync(join(oldIso.homeDir, 'keep.jsonl'), 'keep-me', 'utf8')

    const { win, sent } = makeMockEditorWindow()
    const setWindowIsolation = vi.fn()
    const setIsolationContext = vi.fn()
    const closeProjectAccountStorage = vi.fn()
    const evictCache = vi.fn()
    const registerPipelineProject = vi.fn()
    const createInitialTabs = vi.fn(async () => ({
      tabs: [{ tabId: 'recovered-1', sessionId: null, toolId: 'codex', toolName: 'Codex' }],
      activeSessionId: null
    }))

    const res = await switchProjectIsolationMode(projectPath, false, {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [{ tabId: 'hung-1', sessionId: 's1', toolId: 'codex', toolName: 'Codex' }],
        setSwitchingLocked: vi.fn(),
        disposeAllAndWaitExit: vi.fn(async () => false),
        setIsolationContext,
        createInitialTabs,
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => oldIso
      },
      thinkingWatcher: { stopAll: vi.fn() },
      getWindowIsolation: () => oldIso,
      setWindowIsolation,
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage,
      evictSessionMetaCacheWithoutFlush: evictCache,
      removeProjectEntriesFromGlobalCache: vi.fn(() => 0),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject: vi.fn(),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => ['codex'],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject,
      rebuildMenu: vi.fn()
    })

    expect(res).toEqual({
      ok: false,
      isolated: true,
      error: PROJECT_ISOLATION_SWITCH_TIMEOUT_MESSAGE
    })
    // Nothing was deleted or mutated on disk
    expect(readProjectIsolationFlag(projectPath)).toBe(true)
    expect(existsSync(oldIso.accountsDbPath)).toBe(true)
    expect(existsSync(join(oldIso.homeDir, 'keep.jsonl'))).toBe(true)
    expect(closeProjectAccountStorage).not.toHaveBeenCalled()
    expect(evictCache).not.toHaveBeenCalled()
    expect(setWindowIsolation).not.toHaveBeenCalled()
    expect(setIsolationContext).not.toHaveBeenCalled()
    expect(registerPipelineProject).not.toHaveBeenCalled()
    // Usable terminal restored in original scope, and NO isolation-changed broadcast sent
    expect(createInitialTabs).toHaveBeenCalledTimes(1)
    expect(sent).toEqual([
      {
        channel: 'terminal:reset-tabs',
        payload: [{ tabId: 'recovered-1', sessionId: null, toolId: 'codex', toolName: 'Codex' }]
      }
    ])
  })

  it('recovers cleanly on Standard -> Isolated filesystem failure (read-only git exclude) keeping disk, live state, and terminal consistent', async () => {
    const projectPath = makeTempDir('aide-switch-fsfail-')
    const stdIso = resolveProjectIsolationContext(projectPath, { isolated: false })

    const { win, sent } = makeMockEditorWindow()
    let liveWindowIso: ProjectIsolationContext = stdIso
    let livePtyIso: ProjectIsolationContext = stdIso
    const removeRecentProject = vi.fn()
    const clearOpenSessions = vi.fn()
    const removeFromGlobalCache = vi.fn(() => 0)
    const registerPipelineProject = vi.fn()
    const createInitialTabs = vi.fn(async () => ({
      tabs: [{ tabId: 'std-recovered', sessionId: null, toolId: 'codex', toolName: 'Codex' }],
      activeSessionId: null
    }))

    const res = await switchProjectIsolationMode(projectPath, true, {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [{ tabId: 'std-old', sessionId: 's1', toolId: 'codex', toolName: 'Codex' }],
        setSwitchingLocked: vi.fn(),
        disposeAllAndWaitExit: vi.fn(async () => true),
        setIsolationContext: vi.fn((ctx) => { livePtyIso = ctx }),
        createInitialTabs,
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => livePtyIso
      },
      thinkingWatcher: { stopAll: vi.fn() },
      getWindowIsolation: () => liveWindowIso,
      setWindowIsolation: vi.fn((_w, ctx) => { liveWindowIso = ctx }),
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage: vi.fn(),
      evictSessionMetaCacheWithoutFlush: vi.fn(),
      removeProjectEntriesFromGlobalCache: removeFromGlobalCache,
      removeRecentProject,
      clearOpenSessions,
      addRecentProject: vi.fn(),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => ['codex'],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject,
      rebuildMenu: vi.fn(),
      ensureGitExclude: () => {
        throw new Error('EACCES: read-only .git/info/exclude')
      }
    })

    expect(res).toEqual({
      ok: false,
      isolated: false,
      error: 'EACCES: read-only .git/info/exclude'
    })
    // Persisted flag and live scopes remain Standard; global state was NOT scrubbed
    expect(readProjectIsolationFlag(projectPath)).toBe(false)
    expect(liveWindowIso.isolated).toBe(false)
    expect(livePtyIso.isolated).toBe(false)
    expect(removeRecentProject).not.toHaveBeenCalled()
    expect(clearOpenSessions).not.toHaveBeenCalled()
    expect(removeFromGlobalCache).not.toHaveBeenCalled()
    expect(registerPipelineProject).toHaveBeenCalledWith(projectPath, { isolated: false })
    // Usable terminal restored in Standard mode and scope broadcasts emitted
    expect(createInitialTabs).toHaveBeenCalledTimes(1)
    expect(sent).toEqual([
      {
        channel: 'terminal:reset-tabs',
        payload: [{ tabId: 'std-recovered', sessionId: null, toolId: 'codex', toolName: 'Codex' }]
      },
      { channel: 'editor:project-isolation-changed', payload: { isolated: false } },
      { channel: 'accounts:changed', payload: undefined },
      { channel: 'skills:changed', payload: undefined }
    ])
  })

  it('rolls back persisted flag on real global cache write failure while preserving pre-existing files inside isolated-home', async () => {
    const projectPath = makeTempDir('aide-switch-rollback-')
    const userDataDir = makeTempDir('aide-switch-global-cache-')
    const globalCachePath = join(userDataDir, 'session-meta-cache.json')
    const stdIso = resolveProjectIsolationContext(projectPath, { isolated: false })
    const isoPreview = resolveProjectIsolationContext(projectPath, { isolated: true })

    // Seed pre-existing user files inside isolated-home and aide-accounts.db BEFORE the failed switch
    mkdirSync(isoPreview.homeDir, { recursive: true })
    const preexistingHomeFile = join(isoPreview.homeDir, 'preexisting-note.txt')
    writeFileSync(preexistingHomeFile, 'do not delete', 'utf8')
    writeFileSync(isoPreview.accountsDbPath, 'preexisting-db', 'utf8')

    // Populate real global session-meta-cache.json and block its `.tmp` path with a directory to force a real write failure
    setCachedMeta('codex', 'C:\\Users\\Me\\.codex\\sessions\\r1.jsonl', 1, 10, { sessionId: 's1', cwd: projectPath }, globalCachePath)
    flushSessionMetaCache(globalCachePath)
    const blockingTmpDir = `${globalCachePath}.tmp`
    mkdirSync(blockingTmpDir)

    const { win } = makeMockEditorWindow()
    let liveWindowIso: ProjectIsolationContext = stdIso
    let livePtyIso: ProjectIsolationContext = stdIso

    try {
      const res = await switchProjectIsolationMode(projectPath, true, {
        blocker: makeIdleBlockerDeps(),
        editorWin: win,
        ptyMgr: {
          getTabs: () => [],
          setSwitchingLocked: vi.fn(),
          disposeAllAndWaitExit: vi.fn(async () => true),
          setIsolationContext: vi.fn((ctx) => { livePtyIso = ctx }),
          createInitialTabs: vi.fn(async () => ({
            tabs: [{ tabId: 'rolled-back-tab', sessionId: null, toolId: 'codex', toolName: 'Codex' }],
            activeSessionId: null
          })),
          isGlobalProjectStateEnabled: () => true,
          getIsolationContext: () => livePtyIso
        },
        getWindowIsolation: () => liveWindowIso,
        setWindowIsolation: vi.fn((_w, ctx) => { liveWindowIso = ctx }),
        closeProjectAccountManagerWindow: vi.fn(),
        closeProjectAccountStorage: vi.fn(),
        evictSessionMetaCacheWithoutFlush: vi.fn(),
        removeProjectEntriesFromGlobalCache: (p) =>
          removeProjectEntriesFromGlobalCache(p, { cacheFilePath: globalCachePath }),
        removeRecentProject: vi.fn(),
        clearOpenSessions: vi.fn(),
        addRecentProject: vi.fn(),
        getMaxRecentProjects: () => 20,
        getActivatedTools: () => ['codex'],
        registerIsolatedDiagnosticPath: vi.fn(),
        unregisterIsolatedDiagnosticPath: vi.fn(),
        registerPipelineProject: vi.fn(),
        rebuildMenu: vi.fn()
      })

      expect(res.ok).toBe(false)
      expect(res.isolated).toBe(false)
      // Persisted flag rolled back and live state remains Standard
      expect(readProjectIsolationFlag(projectPath)).toBe(false)
      expect(liveWindowIso.isolated).toBe(false)
      expect(livePtyIso.isolated).toBe(false)
      // Newly created empty dirs (e.g. usage-cache, aide-hooks, headless) were cleaned up
      expect(existsSync(isoPreview.usageCacheDir)).toBe(false)
      expect(existsSync(isoPreview.hooksDir)).toBe(false)
      expect(existsSync(isoPreview.headlessDir)).toBe(false)
      // Pre-existing files inside isolated-home and aide-accounts.db SURVIVED rollback untouched!
      expect(existsSync(preexistingHomeFile)).toBe(true)
      expect(readFileSync(preexistingHomeFile, 'utf8')).toBe('do not delete')
      expect(existsSync(isoPreview.accountsDbPath)).toBe(true)
      expect(readFileSync(isoPreview.accountsDbPath, 'utf8')).toBe('preexisting-db')

      // A second consecutive switch attempt while the write obstacle is STILL present MUST also fail
      const retryWhileBlocked = await switchProjectIsolationMode(projectPath, true, {
        blocker: makeIdleBlockerDeps(),
        editorWin: win,
        ptyMgr: {
          getTabs: () => [],
          setSwitchingLocked: vi.fn(),
          disposeAllAndWaitExit: vi.fn(async () => true),
          setIsolationContext: vi.fn((ctx) => { livePtyIso = ctx }),
          createInitialTabs: vi.fn(async () => ({
            tabs: [{ tabId: 'rolled-back-tab-2', sessionId: null, toolId: 'codex', toolName: 'Codex' }],
            activeSessionId: null
          })),
          isGlobalProjectStateEnabled: () => true,
          getIsolationContext: () => livePtyIso
        },
        getWindowIsolation: () => liveWindowIso,
        setWindowIsolation: vi.fn((_w, ctx) => { liveWindowIso = ctx }),
        closeProjectAccountManagerWindow: vi.fn(),
        closeProjectAccountStorage: vi.fn(),
        evictSessionMetaCacheWithoutFlush: vi.fn(),
        removeProjectEntriesFromGlobalCache: (p) =>
          removeProjectEntriesFromGlobalCache(p, { cacheFilePath: globalCachePath }),
        removeRecentProject: vi.fn(),
        clearOpenSessions: vi.fn(),
        addRecentProject: vi.fn(),
        getMaxRecentProjects: () => 20,
        getActivatedTools: () => ['codex'],
        registerIsolatedDiagnosticPath: vi.fn(),
        unregisterIsolatedDiagnosticPath: vi.fn(),
        registerPipelineProject: vi.fn(),
        rebuildMenu: vi.fn()
      })
      expect(retryWhileBlocked.ok).toBe(false)
      expect(retryWhileBlocked.isolated).toBe(false)
      expect(readProjectIsolationFlag(projectPath)).toBe(false)
      // On-disk global cache still contains the project while the obstacle remains
      expect(readFileSync(globalCachePath, 'utf8')).toContain('r1.jsonl')

      // Once the write obstacle is cleared, the next switch succeeds and persists the scrubbed global cache
      rmSync(blockingTmpDir, { recursive: true, force: true })
      const retryAfterClear = await switchProjectIsolationMode(projectPath, true, {
        blocker: makeIdleBlockerDeps(),
        editorWin: win,
        ptyMgr: {
          getTabs: () => [],
          setSwitchingLocked: vi.fn(),
          disposeAllAndWaitExit: vi.fn(async () => true),
          setIsolationContext: vi.fn((ctx) => { livePtyIso = ctx }),
          createInitialTabs: vi.fn(async () => ({
            tabs: [{ tabId: 'iso-after-clear', sessionId: null, toolId: 'codex', toolName: 'Codex' }],
            activeSessionId: null
          })),
          isGlobalProjectStateEnabled: () => true,
          getIsolationContext: () => livePtyIso
        },
        getWindowIsolation: () => liveWindowIso,
        setWindowIsolation: vi.fn((_w, ctx) => { liveWindowIso = ctx }),
        closeProjectAccountManagerWindow: vi.fn(),
        closeProjectAccountStorage: vi.fn(),
        evictSessionMetaCacheWithoutFlush: vi.fn(),
        removeProjectEntriesFromGlobalCache: (p) =>
          removeProjectEntriesFromGlobalCache(p, { cacheFilePath: globalCachePath }),
        removeRecentProject: vi.fn(),
        clearOpenSessions: vi.fn(),
        addRecentProject: vi.fn(),
        getMaxRecentProjects: () => 20,
        getActivatedTools: () => ['codex'],
        registerIsolatedDiagnosticPath: vi.fn(),
        unregisterIsolatedDiagnosticPath: vi.fn(),
        registerPipelineProject: vi.fn(),
        rebuildMenu: vi.fn()
      })
      expect(retryAfterClear).toEqual({ ok: true, isolated: true })
      expect(readProjectIsolationFlag(projectPath)).toBe(true)
      expect(readFileSync(globalCachePath, 'utf8')).not.toContain('r1.jsonl')
    } finally {
      rmSync(blockingTmpDir, { recursive: true, force: true })
      disposeSessionMetaCache(globalCachePath)
    }
  })

  it('keeps the committed switch and never spawns a second overlapping terminal when a post-commit notification (rebuildMenu) throws', async () => {
    const projectPath = makeTempDir('aide-switch-notify-throw-')
    const stdIso = resolveProjectIsolationContext(projectPath, { isolated: false })

    const { win, sent } = makeMockEditorWindow()
    let liveWindowIso: ProjectIsolationContext = stdIso
    let livePtyIso: ProjectIsolationContext = stdIso
    const createInitialTabs = vi.fn(async () => ({
      tabs: [{ tabId: 'iso-fresh-1', sessionId: null, toolId: 'codex', toolName: 'Codex' }],
      activeSessionId: null
    }))
    const broadcastAccountsChanged = vi.fn()
    const broadcastSkillsChanged = vi.fn()
    const refreshRemoteProjects = vi.fn()
    const logEvent = vi.fn()

    const res = await switchProjectIsolationMode(projectPath, true, {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [{ tabId: 'std-old', sessionId: 's1', toolId: 'codex', toolName: 'Codex' }],
        setSwitchingLocked: vi.fn(),
        disposeAllAndWaitExit: vi.fn(async () => true),
        setIsolationContext: vi.fn((ctx) => { livePtyIso = ctx }),
        createInitialTabs,
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => livePtyIso
      },
      thinkingWatcher: { stopAll: vi.fn() },
      getWindowIsolation: () => liveWindowIso,
      setWindowIsolation: vi.fn((_w, ctx) => { liveWindowIso = ctx }),
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage: vi.fn(),
      evictSessionMetaCacheWithoutFlush: vi.fn(),
      removeProjectEntriesFromGlobalCache: vi.fn(() => 0),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject: vi.fn(),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => ['codex'],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject: vi.fn(),
      rebuildMenu: () => {
        throw new Error('Menu rebuild exploded')
      },
      refreshRemoteProjects,
      broadcastAccountsChanged,
      broadcastSkillsChanged,
      logEvent
    })

    // Switch stays committed in Isolated mode, with EXACTLY ONE replacement terminal spawned
    expect(res).toEqual({ ok: true, isolated: true })
    expect(readProjectIsolationFlag(projectPath)).toBe(true)
    expect(liveWindowIso.isolated).toBe(true)
    expect(livePtyIso.isolated).toBe(true)
    expect(createInitialTabs).toHaveBeenCalledTimes(1)
    // Other notifications still ran and the menu error was logged
    expect(broadcastAccountsChanged).toHaveBeenCalledTimes(1)
    expect(broadcastSkillsChanged).toHaveBeenCalledTimes(1)
    expect(refreshRemoteProjects).toHaveBeenCalledTimes(1)
    expect(logEvent).toHaveBeenCalledWith(
      'isolation-switch-notify-failed',
      expect.objectContaining({ step: 'menu', message: 'Menu rebuild exploded' }),
      'warn'
    )
    expect(sent).toEqual([
      {
        channel: 'terminal:reset-tabs',
        payload: [{ tabId: 'iso-fresh-1', sessionId: null, toolId: 'codex', toolName: 'Codex' }]
      },
      { channel: 'editor:project-isolation-changed', payload: { isolated: true } }
    ])
  })

  it('aborts cleanly without mutating disk or re-registering runtime when the editor closes while PTY exits are pending', async () => {
    const projectPath = makeTempDir('aide-switch-editor-closed-')
    writeProjectIsolationFlag(projectPath, true)
    const oldIso = resolveProjectIsolationContext(projectPath, { isolated: true })
    ensureIsolationDirectories(oldIso)
    writeFileSync(oldIso.accountsDbPath, 'keep-db', 'utf8')
    writeFileSync(join(oldIso.homeDir, 'keep.jsonl'), 'keep-transcript', 'utf8')

    let editorAlive = true
    let releaseDispose!: () => void
    const win = {
      isDestroyed: () => !editorAlive,
      webContents: { send: vi.fn() }
    } as unknown as BrowserWindow

    const registerPipelineProject = vi.fn()
    const setWindowIsolation = vi.fn()
    const setIsolationContext = vi.fn()
    const createInitialTabs = vi.fn(async () => ({ tabs: [], activeSessionId: null }))
    const closeProjectAccountStorage = vi.fn()
    const rebuildMenu = vi.fn()

    const switchPromise = switchProjectIsolationMode(projectPath, false, {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      isEditorStillActive: () => editorAlive,
      ptyMgr: {
        getTabs: () => [{ tabId: 't1', sessionId: 's1', toolId: 'codex', toolName: 'Codex' }],
        setSwitchingLocked: vi.fn(),
        disposeAllAndWaitExit: () =>
          new Promise<boolean>((resolve) => {
            releaseDispose = () => resolve(true)
          }),
        setIsolationContext,
        createInitialTabs,
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => oldIso
      },
      thinkingWatcher: { stopAll: vi.fn() },
      getWindowIsolation: () => oldIso,
      setWindowIsolation,
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage,
      evictSessionMetaCacheWithoutFlush: vi.fn(),
      removeProjectEntriesFromGlobalCache: vi.fn(() => 0),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject: vi.fn(),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => ['codex'],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject,
      rebuildMenu
    })

    await Promise.resolve()
    // Simulate closing the editor window while PTY exits are still pending
    editorAlive = false
    releaseDispose()

    const res = await switchPromise
    expect(res).toEqual({
      ok: false,
      isolated: true,
      error: PROJECT_ISOLATION_SWITCH_CLOSED_MESSAGE
    })
    // Zero destructive cleanup, zero flag writes, zero runtime re-registration or tab spawns
    expect(readProjectIsolationFlag(projectPath)).toBe(true)
    expect(existsSync(oldIso.accountsDbPath)).toBe(true)
    expect(existsSync(join(oldIso.homeDir, 'keep.jsonl'))).toBe(true)
    expect(closeProjectAccountStorage).not.toHaveBeenCalled()
    expect(registerPipelineProject).not.toHaveBeenCalled()
    expect(setWindowIsolation).not.toHaveBeenCalled()
    expect(setIsolationContext).not.toHaveBeenCalled()
    expect(createInitialTabs).not.toHaveBeenCalled()
    expect(rebuildMenu).not.toHaveBeenCalled()
  })

  it('clears stale renderer tabs and reports the committed isolated state when fresh-tab spawn rejects after mode commit', async () => {
    const projectPath = makeTempDir('aide-switch-spawn-fail-')
    const stdIso = resolveProjectIsolationContext(projectPath, { isolated: false })

    const { win, sent } = makeMockEditorWindow()
    let liveWindowIso: ProjectIsolationContext = stdIso
    let livePtyIso: ProjectIsolationContext = stdIso
    const broadcastAccountsChanged = vi.fn()
    const broadcastSkillsChanged = vi.fn()
    const rebuildMenu = vi.fn()

    const res = await switchProjectIsolationMode(projectPath, true, {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [{ tabId: 'old-std-tab', sessionId: 's1', toolId: 'codex', toolName: 'Codex' }],
        setSwitchingLocked: vi.fn(),
        disposeAllAndWaitExit: vi.fn(async () => true),
        setIsolationContext: vi.fn((ctx) => { livePtyIso = ctx }),
        createInitialTabs: vi.fn(async () => {
          throw new Error('PTY spawn failed')
        }),
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => livePtyIso
      },
      thinkingWatcher: { stopAll: vi.fn() },
      getWindowIsolation: () => liveWindowIso,
      setWindowIsolation: vi.fn((_w, ctx) => { liveWindowIso = ctx }),
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage: vi.fn(),
      evictSessionMetaCacheWithoutFlush: vi.fn(),
      removeProjectEntriesFromGlobalCache: vi.fn(() => 0),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject: vi.fn(),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => ['codex'],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject: vi.fn(),
      rebuildMenu,
      broadcastAccountsChanged,
      broadcastSkillsChanged
    })

    // Returns ok: false with the ACTUAL committed `isolated: true` state
    expect(res).toEqual({
      ok: false,
      isolated: true,
      error: 'Environment mode switched, but starting a fresh terminal tab failed: PTY spawn failed'
    })
    expect(readProjectIsolationFlag(projectPath)).toBe(true)
    expect(liveWindowIso.isolated).toBe(true)
    expect(livePtyIso.isolated).toBe(true)
    // Stale old-scope renderer tabs are STILL cleared via terminal:reset-tabs([])
    expect(sent).toEqual([
      { channel: 'terminal:reset-tabs', payload: [] },
      { channel: 'editor:project-isolation-changed', payload: { isolated: true } }
    ])
    expect(broadcastAccountsChanged).toHaveBeenCalledWith(liveWindowIso)
    expect(broadcastSkillsChanged).toHaveBeenCalledTimes(1)
    expect(rebuildMenu).toHaveBeenCalledTimes(1)
  })

  it('refuses transition immediately when active work exists without disposing PTYs or mutating disk', async () => {
    const projectPath = makeTempDir('aide-switch-blocked-')
    writeProjectIsolationFlag(projectPath, true)
    const oldIso = resolveProjectIsolationContext(projectPath, { isolated: true })
    ensureIsolationDirectories(oldIso)

    const { win } = makeMockEditorWindow()
    const disposeAllAndWaitExit = vi.fn(async () => true)
    const res = await switchProjectIsolationMode(projectPath, false, {
      blocker: makeIdleBlockerDeps({ getActivePipelineStatus: () => 'waiting' }),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [],
        disposeAllAndWaitExit,
        setIsolationContext: vi.fn(),
        createInitialTabs: vi.fn(async () => ({ tabs: [], activeSessionId: null })),
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => oldIso
      },
      getWindowIsolation: () => oldIso,
      setWindowIsolation: vi.fn(),
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage: vi.fn(),
      evictSessionMetaCacheWithoutFlush: vi.fn(),
      removeProjectEntriesFromGlobalCache: vi.fn(() => 0),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject: vi.fn(),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => [],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject: vi.fn(),
      rebuildMenu: vi.fn()
    })

    expect(res).toEqual({ ok: false, error: PROJECT_ISOLATION_SWITCH_BLOCKED_MESSAGE })
    expect(disposeAllAndWaitExit).not.toHaveBeenCalled()
    expect(existsSync(oldIso.homeDir)).toBe(true)
    expect(readProjectIsolationFlag(projectPath)).toBe(true)
  })

  it('skips addRecentProject on Isolated -> Standard when global project state is disabled', async () => {
    const projectPath = makeTempDir('aide-switch-noglobal-')
    writeProjectIsolationFlag(projectPath, true)
    const oldIso = resolveProjectIsolationContext(projectPath, { isolated: true })
    ensureIsolationDirectories(oldIso)

    const { win } = makeMockEditorWindow()
    const addRecentProject = vi.fn()
    const res = await switchProjectIsolationMode(projectPath, false, {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [],
        disposeAllAndWaitExit: vi.fn(async () => true),
        setIsolationContext: vi.fn(),
        createInitialTabs: vi.fn(async () => ({
          tabs: [{ tabId: 'tab-fresh', sessionId: null, toolId: 'plain-shell', toolName: 'Plain Shell' }],
          activeSessionId: null
        })),
        isGlobalProjectStateEnabled: () => false,
        getIsolationContext: () => oldIso
      },
      getWindowIsolation: () => oldIso,
      setWindowIsolation: vi.fn(),
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage: vi.fn(),
      evictSessionMetaCacheWithoutFlush: vi.fn(),
      removeProjectEntriesFromGlobalCache: vi.fn(() => 0),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject,
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => [],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject: vi.fn(),
      rebuildMenu: vi.fn()
    })

    expect(res).toEqual({ ok: true, isolated: false })
    expect(addRecentProject).not.toHaveBeenCalled()
  })

  it('blocks new subagents and stale pending history viewer opens while a switch is awaiting PTY exits', async () => {
    const projectPath = makeTempDir('aide-switch-concurrent-work-')
    const runRootDir = makeTempDir('aide-switch-subagent-root-')
    const stdIso = resolveProjectIsolationContext(projectPath, { isolated: false })

    let releaseDispose!: () => void
    const { win } = makeMockEditorWindow()
    let liveWindowIso: ProjectIsolationContext = stdIso
    let livePtyIso: ProjectIsolationContext = stdIso

    let releaseHistoryLoad!: (entries: []) => void
    const openWindowSpy = vi.fn((_ctx: HistoryViewerContext) => ({} as BrowserWindow))

    // Start a pending History Viewer load BEFORE the switch starts
    const pendingHistoryPromise = openHistoryViewerIfScopeUnchanged({
      projectPath,
      sessionId: 'global-sess-1',
      toolId: 'codex',
      title: 'Old Global Session',
      editorWin: win,
      getWindowIsolation: () => liveWindowIso,
      resolveIsolation: () => stdIso,
      loadEntries: () =>
        new Promise((resolve) => {
          releaseHistoryLoad = resolve
        }),
      openWindow: openWindowSpy
    })

    // Start Standard -> Isolated switch that pauses inside disposeAllAndWaitExit
    const switchPromise = switchProjectIsolationMode(projectPath, true, {
      blocker: makeIdleBlockerDeps(),
      editorWin: win,
      ptyMgr: {
        getTabs: () => [],
        setSwitchingLocked: vi.fn(),
        disposeAllAndWaitExit: () =>
          new Promise<boolean>((resolve) => {
            releaseDispose = () => resolve(true)
          }),
        setIsolationContext: (ctx) => { livePtyIso = ctx },
        createInitialTabs: async () => ({
          tabs: [{ tabId: 'iso-tab', sessionId: null, toolId: 'codex', toolName: 'Codex' }],
          activeSessionId: null
        }),
        isGlobalProjectStateEnabled: () => true,
        getIsolationContext: () => livePtyIso
      },
      getWindowIsolation: () => liveWindowIso,
      setWindowIsolation: (_w, ctx) => { liveWindowIso = ctx },
      closeProjectAccountManagerWindow: vi.fn(),
      closeProjectAccountStorage: vi.fn(),
      evictSessionMetaCacheWithoutFlush: vi.fn(),
      removeProjectEntriesFromGlobalCache: vi.fn(() => 0),
      removeRecentProject: vi.fn(),
      clearOpenSessions: vi.fn(),
      addRecentProject: vi.fn(),
      getMaxRecentProjects: () => 20,
      getActivatedTools: () => ['codex'],
      registerIsolatedDiagnosticPath: vi.fn(),
      unregisterIsolatedDiagnosticPath: vi.fn(),
      registerPipelineProject: vi.fn(),
      rebuildMenu: vi.fn()
    })

    await Promise.resolve()
    expect(isProjectIsolationSwitching(projectPath)).toBe(true)

    // Spawning a subagent during the switch is refused
    const subSvc = new SubagentService(
      () => runRootDir,
      () => ({
        result: Promise.resolve({
          ok: true,
          sessionId: null,
          structured: null,
          finalText: '',
          costUsd: null,
          warnings: [],
          error: null
        }),
        cancel: async () => {}
      }),
      () => {},
      () => ({ allowed: true })
    )
    expect(() =>
      subSvc.spawn({ projectPath, tabId: 'tab-1' }, { cli: 'codex', task: 'hi', timeoutMs: 5000 })
    ).toThrow(PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE)

    // Starting a pipeline run during the switch is refused via startRefusal
    const pipeMgr = new PipelineManager({
      runsRoot: () => runRootDir,
      libraryDirs: () => [],
      headlessClis: () => ['codex'],
      deps: () => ({
        startAgent: () => ({
          result: Promise.resolve({
            ok: true,
            sessionId: null,
            structured: null,
            finalText: '',
            costUsd: null,
            warnings: [],
            error: null
          }),
          cancel: async () => {}
        }),
        runCheck: () => ({
          pid: 1,
          done: Promise.resolve({
            exitCode: 0,
            signal: null,
            timedOut: false,
            cancelled: false,
            spawnError: null,
            stdoutTail: '',
            stderrTail: ''
          }),
          cancel: async () => {}
        }),
        git: {
          workingDiff: async () => '',
          stagedDiff: async () => '',
          status: async () => [],
          stagedRecordPaths: async () => [],
          headSha: async () => null,
          commitIndex: async () => ({ sha: 'abc', subject: 'test', message: 'test', files: [] }),
          checkRepos: async () => []
        }
      }),
      startRefusal: (p) =>
        isProjectIsolationSwitching(p) ? PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE : null
    })
    await expect(pipeMgr.start(projectPath, 'any-machine', {})).rejects.toThrow(
      PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE
    )

    // Finish the switch, then resolve the stale pending history request
    releaseDispose()
    const switchRes = await switchPromise
    expect(switchRes).toEqual({ ok: true, isolated: true })

    releaseHistoryLoad([])
    const viewerWin = await pendingHistoryPromise
    expect(viewerWin).toBeNull()
    expect(openWindowSpy).not.toHaveBeenCalled()
  })
})

describe('HistoryViewer cleanup', () => {
  it('closeProjectHistoryViewerWindows closes only matching project viewers and unsubscribes their live streams', () => {
    const unsubA = vi.fn()
    const unsubB = vi.fn()
    const spy = vi.spyOn(cliRegistry, 'getToolById').mockReturnValue({
      id: 'codex',
      subscribeToSessionHistory: (_proj: string, sid: string) => (sid === 'a' ? unsubA : unsubB)
    } as unknown as import('../pty/cliTools/types').CliTool)

    const closeA = vi.fn()
    const closeB = vi.fn()
    const winA = { isDestroyed: () => false, close: closeA, webContents: { send: vi.fn() } } as unknown as BrowserWindow
    const winB = { isDestroyed: () => false, close: closeB, webContents: { send: vi.fn() } } as unknown as BrowserWindow

    const ctxA = { projectPath: '/proj/alpha', sessionId: 'a', toolId: 'codex', title: 'A', entries: [] }
    const ctxB = { projectPath: '/proj/beta', sessionId: 'b', toolId: 'codex', title: 'B', entries: [] }
    historyViewerDataMap.set(winA, ctxA)
    historyViewerDataMap.set(winB, ctxB)
    subscribeToHistory(winA, ctxA)
    subscribeToHistory(winB, ctxB)

    try {
      closeProjectHistoryViewerWindows('/proj/alpha')
      expect(unsubA).toHaveBeenCalledTimes(1)
      expect(closeA).toHaveBeenCalledTimes(1)
      expect(historyViewerDataMap.has(winA)).toBe(false)

      // Unrelated project viewer stays open & subscribed
      expect(unsubB).not.toHaveBeenCalled()
      expect(closeB).not.toHaveBeenCalled()
      expect(historyViewerDataMap.has(winB)).toBe(true)
    } finally {
      closeProjectHistoryViewerWindows('/proj/beta')
      spy.mockRestore()
    }
  })
})

describe('ThinkingWatcher.stopAll and SubagentService.hasActiveSubagents', () => {
  it('ThinkingWatcher.stopAll clears tab watchers while preserving the tabActivity idle listener', () => {
    const dir = makeTempDir('aide-thinking-stopall-')
    const file1 = join(dir, 'tab1.jsonl')
    const file2 = join(dir, 'tab2.jsonl')
    writeFileSync(file1, '{"thinking":"one"}\n', 'utf8')
    writeFileSync(file2, '', 'utf8')

    const { win, sent } = makeMockEditorWindow()
    const watcher = new ThinkingWatcher(win)
    const parseThinkingBlocks = (line: string): string[] => {
      const parsed = JSON.parse(line) as { thinking?: string }
      return parsed.thinking ? [parsed.thinking] : []
    }
    const fakeTool = {
      id: 'claude-code',
      parseThinkingBlocks
    } as unknown as import('../pty/cliTools/types').CliTool

    const beforeListeners = tabActivity.listenerCount('idle')
    watcher.startWatching('tab-a', 'sess-a', dir, file1, fakeTool)
    expect(watcher.getBlock('tab-a', 'last')?.thinking).toBe('one')

    // stopAll clears tab watchers WITHOUT detaching tabActivity idle listener
    watcher.stopAll()
    expect(watcher.getBlock('tab-a', 'last')).toBeNull()
    expect(tabActivity.listenerCount('idle')).toBe(beforeListeners)

    // Subsequent tab still picks up appends on tabActivity 'idle'
    watcher.startWatching('tab-b', 'sess-b', dir, file2, fakeTool)
    writeFileSync(file2, '{"thinking":"after-switch"}\n', 'utf8')
    tabActivity.emit('idle', 'tab-b')
    expect(watcher.getBlock('tab-b', 'last')?.thinking).toBe('after-switch')
    expect(sent.some((m) => m.channel === 'thinking:update')).toBe(true)

    watcher.disposeAll()
    expect(tabActivity.listenerCount('idle')).toBe(beforeListeners - 1)
  })

  it('SubagentService.hasActiveSubagents matches projectPath via normalized comparison', async () => {
    const runRootDir = makeTempDir('aide-subagent-active-')
    let finishRun!: (res: HeadlessResult) => void
    const pendingRun: HeadlessRun = {
      result: new Promise<HeadlessResult>((resolve) => {
        finishRun = resolve
      }),
      cancel: async () => {}
    }

    const svc = new SubagentService(
      () => runRootDir,
      () => pendingRun,
      () => {},
      () => ({ allowed: true })
    )

    const projWin = 'C:\\Users\\Allex\\MyProj'
    expect(svc.hasActiveSubagents(projWin, 'win32')).toBe(false)

    svc.spawn({ projectPath: projWin, tabId: 'tab-1' }, { cli: 'codex', task: 'check', timeoutMs: 5000 })
    expect(svc.hasActiveSubagents('c:/users/allex/myproj/', 'win32')).toBe(true)
    expect(svc.hasActiveSubagents('C:\\Users\\Allex\\OtherProj', 'win32')).toBe(false)

    finishRun({
      ok: true,
      sessionId: null,
      structured: null,
      finalText: 'done',
      costUsd: null,
      warnings: [],
      error: null
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(svc.hasActiveSubagents(projWin, 'win32')).toBe(false)
  })
})
