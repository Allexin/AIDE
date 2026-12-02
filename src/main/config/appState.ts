import { app } from 'electron'
import { join } from 'path'
import { readFileSync, writeFileSync, existsSync } from 'fs'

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

export function initAppState(): void {
  statePath = join(app.getPath('userData'), 'aide-state.json')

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
  }
}

export function getAppState(): AppState {
  return state
}

function saveAppState(): void {
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
}

export function addRecentProject(projectPath: string, maxRecent: number): void {
  state.recentProjects = [
    { path: projectPath, lastOpened: new Date().toISOString() },
    ...state.recentProjects.filter(p => p.path !== projectPath)
  ].slice(0, maxRecent)

  saveAppState()
}

export function removeRecentProject(projectPath: string): void {
  state.recentProjects = state.recentProjects.filter(p => p.path !== projectPath)
  saveAppState()
}

export function saveOpenSessions(projectPath: string, data: ProjectOpenSessions): void {
  state.openSessions[projectPath] = data
  saveAppState()
}

export function loadOpenSessions(projectPath: string): ProjectOpenSessions | null {
  return state.openSessions[projectPath] ?? null
}

export function clearOpenSessions(projectPath: string): void {
  delete state.openSessions[projectPath]
  saveAppState()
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
