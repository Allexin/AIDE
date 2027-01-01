import { app } from 'electron'
import { randomBytes } from 'crypto'
import { dirname, join } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'fs'
import { normalizePathForCompare } from '../platform'
import {
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from './projectIsolation'

export interface RecentProject {
  path: string
  lastOpened: string // ISO 8601
}

export interface SavedSessionEntry {
  sessionId: string | null
  title: string
  toolId: string
}

export interface ProjectOpenSessions {
  tabs: SavedSessionEntry[]
}

export interface AppState {
  recentProjects: RecentProject[]
  openSessions: Record<string, ProjectOpenSessions>
  activatedTools: string[]
  defaultToolId: string | null
  onboardingCompleted: boolean
}

const DEFAULTS: AppState = {
  recentProjects: [],
  openSessions: {},
  activatedTools: [],
  defaultToolId: null,
  onboardingCompleted: false
}

let state: AppState = structuredClone(DEFAULTS)
let statePath = ''

export function initAppState(customStatePath?: string): void {
  statePath = customStatePath ?? join(app.getPath('userData'), 'aide-state.json')

  if (existsSync(statePath)) {
    try {
      const raw = readFileSync(statePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<AppState>
      // Existing installs created before onboardingCompleted was added already have tools or recent projects.
      const inferredCompleted =
        typeof parsed.onboardingCompleted === 'boolean'
          ? parsed.onboardingCompleted
          : (parsed.activatedTools?.length ?? 0) > 0 || (parsed.recentProjects?.length ?? 0) > 0
      state = { ...DEFAULTS, ...parsed, onboardingCompleted: inferredCompleted }
    } catch {
      state = structuredClone(DEFAULTS)
    }
  } else {
    state = structuredClone(DEFAULTS)
  }
}

export function getAppState(): AppState {
  return state
}

function saveAppState(): void {
  if (!statePath) return
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
}

export function addRecentProject(projectPath: string, maxRecent: number): void {
  // Defense-in-depth: isolated projects must never enter global aide-state.json (REQ-9).
  if (readProjectIsolationFlag(projectPath)) return
  state.recentProjects = [
    { path: projectPath, lastOpened: new Date().toISOString() },
    ...state.recentProjects.filter(p => p.path !== projectPath)
  ].slice(0, maxRecent)

  saveAppState()
}

export function removeRecentProject(
  projectPath: string,
  platform: NodeJS.Platform = process.platform
): void {
  const target = normalizePathForCompare(projectPath, platform)
  state.recentProjects = state.recentProjects.filter(
    (p) => normalizePathForCompare(p.path, platform) !== target
  )
  saveAppState()
}

export function saveOpenSessions(projectPath: string, data: ProjectOpenSessions): void {
  // Defense-in-depth: isolated projects store open sessions locally, never in global aide-state.json (REQ-9).
  if (readProjectIsolationFlag(projectPath)) return
  state.openSessions[projectPath] = data
  saveAppState()
}

export function loadOpenSessions(projectPath: string): ProjectOpenSessions | null {
  if (readProjectIsolationFlag(projectPath)) return null
  return state.openSessions[projectPath] ?? null
}

export function clearOpenSessions(
  projectPath: string,
  platform: NodeJS.Platform = process.platform
): void {
  const target = normalizePathForCompare(projectPath, platform)
  for (const key of Object.keys(state.openSessions)) {
    if (normalizePathForCompare(key, platform) === target) {
      delete state.openSessions[key]
    }
  }
  saveAppState()
}

function resolveIsolationForOpenSessions(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): ProjectIsolationContext {
  if (isolation) return isolation
  return resolveProjectIsolationContext(projectPath)
}

/**
 * Save tab restore state for a project:
 * - Isolated projects write atomically to `<project>/.aide/users/<userHash>/open-sessions.json`
 *   and never touch global `aide-state.json`.
 * - Standard projects write to global `aide-state.json` as before.
 */
export function saveProjectOpenSessions(
  projectPath: string,
  data: ProjectOpenSessions,
  isolation?: ProjectIsolationContext | null
): void {
  const ctx = resolveIsolationForOpenSessions(projectPath, isolation)
  if (!ctx.isolated) {
    saveOpenSessions(projectPath, data)
    return
  }
  const target = ctx.openSessionsPath
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, target)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

/**
 * Load tab restore state for a project:
 * - Isolated projects read `<project>/.aide/users/<userHash>/open-sessions.json`
 *   and never read global `aide-state.json`.
 * - Standard projects read global `aide-state.json` as before.
 */
export function loadProjectOpenSessions(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): ProjectOpenSessions | null {
  const ctx = resolveIsolationForOpenSessions(projectPath, isolation)
  if (!ctx.isolated) {
    return loadOpenSessions(projectPath)
  }
  if (!existsSync(ctx.openSessionsPath)) return null
  try {
    const raw = readFileSync(ctx.openSessionsPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ProjectOpenSessions>
    if (!parsed || !Array.isArray(parsed.tabs)) return null
    return { tabs: parsed.tabs }
  } catch {
    return null
  }
}

/** Clear saved open sessions for a project (local file when isolated, global state when standard). */
export function clearProjectOpenSessions(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): void {
  const ctx = resolveIsolationForOpenSessions(projectPath, isolation)
  if (!ctx.isolated) {
    clearOpenSessions(projectPath)
    return
  }
  try {
    rmSync(ctx.openSessionsPath, { force: true })
  } catch {
    // best-effort
  }
}

export function getActivatedTools(): string[] {
  return state.activatedTools
}

export function setActivatedTools(ids: string[]): void {
  state.activatedTools = ids
  if (state.defaultToolId && !ids.includes(state.defaultToolId)) {
    state.defaultToolId = null
  }
  saveAppState()
}

export function getDefaultToolId(): string | null {
  return state.defaultToolId && state.activatedTools.includes(state.defaultToolId)
    ? state.defaultToolId
    : null
}

export function setDefaultToolId(id: string | null): void {
  state.defaultToolId = id && state.activatedTools.includes(id) ? id : null
  saveAppState()
}

export function isOnboardingCompleted(): boolean {
  return state.onboardingCompleted
}

export function setOnboardingCompleted(completed: boolean): void {
  state.onboardingCompleted = completed
  saveAppState()
}
