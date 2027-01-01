import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

let mockUserDataDir = tmpdir()
vi.mock('electron', () => ({
  app: { getPath: () => mockUserDataDir }
}))

import {
  addRecentProject,
  clearOpenSessions,
  clearProjectOpenSessions,
  getAppState,
  initAppState,
  loadOpenSessions,
  loadProjectOpenSessions,
  removeRecentProject,
  saveOpenSessions,
  saveProjectOpenSessions
} from './appState'
import {
  resolveProjectIsolationContext,
  writeProjectIsolationFlag
} from './projectIsolation'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('appState host-leak guards and project-local open-sessions.json', () => {
  it('never writes isolated projects to global aide-state.json recentProjects or openSessions', () => {
    const userData = makeTempDir('aide-state-userdata-')
    const isolatedProj = makeTempDir('aide-state-isolated-')
    mockUserDataDir = userData
    writeProjectIsolationFlag(isolatedProj, true)

    const statePath = join(userData, 'aide-state.json')
    initAppState(statePath)

    addRecentProject(isolatedProj, 10)
    saveOpenSessions(isolatedProj, {
      tabs: [{ sessionId: 'sess-1', title: 'Secret tab', toolId: 'claude-code' }]
    })

    expect(getAppState().recentProjects).toEqual([])
    expect(getAppState().openSessions).toEqual({})
    expect(loadOpenSessions(isolatedProj)).toBeNull()
    expect(existsSync(statePath)).toBe(false)
  })

  it('stores and restores isolated open sessions strictly in .aide/users/<user>/open-sessions.json', () => {
    const userData = makeTempDir('aide-state-userdata-')
    const isolatedProj = makeTempDir('aide-state-isolated-')
    mockUserDataDir = userData
    writeProjectIsolationFlag(isolatedProj, true)
    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })

    const statePath = join(userData, 'aide-state.json')
    initAppState(statePath)

    const payload = {
      tabs: [
        { sessionId: 'iso-1', title: 'Isolated Tab', toolId: 'claude-code' },
        { sessionId: null, title: 'Terminal', toolId: 'plain-shell' }
      ]
    }
    saveProjectOpenSessions(isolatedProj, payload, ctx)

    // Global aide-state.json was never touched
    expect(existsSync(statePath)).toBe(false)
    expect(getAppState().openSessions).toEqual({})

    // Local open-sessions.json exists and round-trips
    expect(existsSync(ctx.openSessionsPath)).toBe(true)
    const raw = JSON.parse(readFileSync(ctx.openSessionsPath, 'utf8'))
    expect(raw).toEqual(payload)
    expect(loadProjectOpenSessions(isolatedProj, ctx)).toEqual(payload)
    // Auto-detection via .aide/project.json without explicit ctx also reads local file
    expect(loadProjectOpenSessions(isolatedProj)).toEqual(payload)

    clearProjectOpenSessions(isolatedProj, ctx)
    expect(existsSync(ctx.openSessionsPath)).toBe(false)
    expect(loadProjectOpenSessions(isolatedProj, ctx)).toBeNull()
  })

  it('preserves Standard project behavior in global aide-state.json', () => {
    const userData = makeTempDir('aide-state-userdata-')
    const standardProj = makeTempDir('aide-state-standard-')
    mockUserDataDir = userData

    const statePath = join(userData, 'aide-state.json')
    initAppState(statePath)

    addRecentProject(standardProj, 10)
    const payload = {
      tabs: [{ sessionId: 'std-1', title: 'Standard Tab', toolId: 'codex' }]
    }
    saveProjectOpenSessions(standardProj, payload)

    expect(getAppState().recentProjects.map((r) => r.path)).toEqual([standardProj])
    expect(loadProjectOpenSessions(standardProj)).toEqual(payload)
    expect(existsSync(statePath)).toBe(true)
    const persisted = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(persisted.openSessions[standardProj]).toEqual(payload)

    clearProjectOpenSessions(standardProj)
    expect(loadProjectOpenSessions(standardProj)).toBeNull()
  })

  it('removes recentProjects and openSessions case-insensitively across slash variants on Windows', () => {
    const userData = makeTempDir('aide-state-win-case-')
    mockUserDataDir = userData
    const statePath = join(userData, 'aide-state.json')
    initAppState(statePath)

    const targetWin = 'E:\\Projects\\MyApp'
    const otherWin = 'E:\\Projects\\MyAppTwo'
    addRecentProject(targetWin, 10)
    addRecentProject(otherWin, 10)
    saveOpenSessions(targetWin, {
      tabs: [{ sessionId: 's1', title: 'One', toolId: 'codex' }]
    })
    saveOpenSessions(otherWin, {
      tabs: [{ sessionId: 's2', title: 'Two', toolId: 'codex' }]
    })

    // Remove using lowercase + forward slashes + trailing slash on win32
    removeRecentProject('e:/projects/myapp/', 'win32')
    clearOpenSessions('e:/projects/myapp/', 'win32')

    expect(getAppState().recentProjects.map((r) => r.path)).toEqual([otherWin])
    expect(Object.keys(getAppState().openSessions)).toEqual([otherWin])

    const persisted = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(persisted.recentProjects.map((r: { path: string }) => r.path)).toEqual([otherWin])
    expect(Object.keys(persisted.openSessions)).toEqual([otherWin])
  })
})
