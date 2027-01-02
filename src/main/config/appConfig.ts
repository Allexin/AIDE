import { app } from 'electron'
import { join } from 'path'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import type { FeatureLayer } from '../../shared/features'
import type { GalleryMode } from '../../shared/mediaTypes'
import type { SkillsConfig } from '../../shared/skillsTypes'
import {
  DEFAULT_EDITOR_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  extractToolFontScales,
  sanitizeFontSize,
  type TerminalFontConfig
} from '../../shared/terminalFont'
export type { SkillsConfig, TerminalFontConfig }

export const DEFAULT_SKILLS_STALE_DAYS = 90
export const MAX_SKILLS_STALE_DAYS = 3650

export function sanitizeSkillsConfig(input: Partial<SkillsConfig> | null | undefined): SkillsConfig {
  const raw = input?.staleDays
  const staleDays =
    typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
      ? Math.min(MAX_SKILLS_STALE_DAYS, Math.floor(raw))
      : DEFAULT_SKILLS_STALE_DAYS
  return { staleDays }
}

export type EditorSaveMode = 'auto' | 'ask' | 'readonly'

export interface EditorConfig {
  maxFileSizeMb: number
  fontFamily: string
  fontSize: number
  minimap: boolean
  wordWrap: 'off' | 'on' | 'wordWrapColumn' | 'bounded'
  lineNumbers: 'on' | 'off' | 'relative' | 'interval'
  tabSize: number
  /** Swap editor/terminal widths when focus moves between them. */
  swapPanelsOnFocus: boolean
  /** Default save mode when the project does not override it. */
  saveMode: EditorSaveMode
}

export interface TerminalConfig {
  fontSize: number
}

export interface UiConfig {
  fileTreeWidthPx: number
  logPanelExpandedHeightPx: number
  galleryMode: GalleryMode
}

export interface SessionsConfig {
  maxSessionsInPicker: number
  maxRecentProjects: number
}

export interface GitConfig {
  addBatchSize: number // files per `git add` call in commit dialog
}

export interface SoundNote {
  freq: number   // Hz, e.g. 523 = C5
  dur: number    // note duration, ms
  delay: number  // offset from playback start, ms
}

export interface ToolbarSoundsConfig {
  complete: SoundNote[]
  error: SoundNote[]
  completeAndWait: SoundNote[]
}

export interface ToolbarAppConfig {
  sounds: ToolbarSoundsConfig
}

export interface ReasoningConfig {
  showPanel: boolean
}

export interface PrivacyConfig {
  maskEmails: boolean // hide account emails everywhere but the Account Manager
  /** Frames of HTML pages in the viewer may not navigate to websites (docs/file-viewer-spec.md). */
  viewerPagesStayInProject: boolean
  /** The Network button of an HTML page in the viewer starts on: the page may load from https. */
  viewerPagesNetwork: boolean
}

export interface AgentsConfig {
  /** The user's override of AIDE's work instruction for agents; null uses AIDE's. */
  workInstructionOverride: string | null
}

export interface UpdatesConfig {
  notifyFrequency: 'never' | 'daily' | 'weekly' | 'monthly'
}

export interface RemoteCustomButton {
  label: string
  send: string  // escape-sequence notation: \r, \n, \t, \x03, \x1b, etc.
}

export interface RemoteButtonRow {
  buttons: RemoteCustomButton[]
}

export interface RemoteConfig {
  enabled: boolean
  remoteHost: string // external host:port or hostname shown in connect QR dialog
  buttonSize: 'small' | 'medium' | 'large'
  buttonRows: RemoteButtonRow[]
}

export interface CliModelSharingConfig {
  restrictModels: boolean
  allowedModels: string[]
  autoCheckModels: boolean
}

export function sanitizeCliModelSharingConfig(
  input: Partial<CliModelSharingConfig> | null | undefined
): CliModelSharingConfig {
  const restrictModels = typeof input?.restrictModels === 'boolean' ? input.restrictModels : false
  const autoCheckModels = typeof input?.autoCheckModels === 'boolean' ? input.autoCheckModels : false
  const allowedModels: string[] = []
  if (Array.isArray(input?.allowedModels)) {
    const seen = new Set<string>()
    for (const entry of input.allowedModels) {
      if (typeof entry !== 'string') continue
      const trimmed = entry.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      allowedModels.push(trimmed)
    }
  }
  return { restrictModels, allowedModels, autoCheckModels }
}

function sanitizeCliModelsMap(
  input: unknown
): Record<string, CliModelSharingConfig> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined
  }
  const result: Record<string, CliModelSharingConfig> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const toolId = key.trim()
    if (!toolId) continue
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      result[toolId] = sanitizeCliModelSharingConfig(value as Partial<CliModelSharingConfig>)
    }
  }
  return result
}

export interface AppConfig {
  editor: EditorConfig
  terminal: TerminalConfig
  ui: UiConfig
  sessions: SessionsConfig
  git: GitConfig
  toolbar: ToolbarAppConfig
  reasoning: ReasoningConfig
  privacy: PrivacyConfig
  agents: AgentsConfig
  updates: UpdatesConfig
  skills: SkillsConfig
  remote: RemoteConfig
  /** The global layer of the feature switches (src/shared/features.ts); a missing key leaves the built-in default. */
  features: FeatureLayer
  toolConfigs: Record<string, Record<string, unknown>>
  /** Per-CLI shared model allowlist and auto-check settings (docs/cli-model-allowlist-spec.md). */
  cliModels?: Record<string, CliModelSharingConfig>
}

const DEFAULTS: AppConfig = {
  editor: {
    maxFileSizeMb: 5,
    fontFamily: 'Cascadia Code, Consolas, monospace',
    fontSize: DEFAULT_EDITOR_FONT_SIZE,
    minimap: false,
    wordWrap: 'off',
    lineNumbers: 'on',
    tabSize: 2,
    swapPanelsOnFocus: true,
    saveMode: 'ask'
  },
  terminal: {
    fontSize: DEFAULT_TERMINAL_FONT_SIZE
  },
  ui: {
    fileTreeWidthPx: 220,
    logPanelExpandedHeightPx: 200,
    galleryMode: 'auto'
  },
  sessions: {
    maxSessionsInPicker: 20,
    maxRecentProjects: 20
  },
  git: {
    addBatchSize: 10
  },
  reasoning: {
    showPanel: false
  },
  privacy: {
    maskEmails: false,
    viewerPagesStayInProject: false,
    viewerPagesNetwork: true
  },
  agents: {
    workInstructionOverride: null
  },
  updates: {
    notifyFrequency: 'daily'
  },
  skills: {
    staleDays: DEFAULT_SKILLS_STALE_DAYS
  },
  remote: {
    enabled: false,
    remoteHost: '',
    buttonSize: 'medium',
    buttonRows: [
      {
        buttons: [
          { label: 'Ctrl+C', send: '\\x03' },
          { label: 'Esc',    send: '\\x1b' },
          { label: '↑',      send: '\\x1b[A' },
          { label: '↓',      send: '\\x1b[B' },
          { label: 'Tab',    send: '\\t' },
          { label: 'Del',    send: '\\x1b[3~' },
          { label: '⌫',      send: '\\x7f' },
          { label: '↵',      send: '\\r' }
        ]
      }
    ]
  },
  features: {},
  toolConfigs: {},
  toolbar: {
    sounds: {
      complete: [
        { freq: 1047, dur: 120, delay: 0   },
        { freq: 1319, dur: 120, delay: 150 },
        { freq: 1568, dur: 220, delay: 300 }
      ],
      error: [
        { freq: 880, dur: 180, delay: 0   },
        { freq: 698, dur: 300, delay: 200 }
      ],
      completeAndWait: [
        { freq: 988,  dur: 80,  delay: 0   },
        { freq: 1319, dur: 150, delay: 110 }
      ]
    }
  }
}

let config: AppConfig = structuredClone(DEFAULTS)
let configPath = ''

export function initAppConfig(): void {
  configPath = join(app.getPath('userData'), 'aide-config.json')

  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<AppConfig>
      const sanitizedCliModels = sanitizeCliModelsMap(parsed.cliModels)
      config = {
        ...DEFAULTS,
        ...parsed,
        editor: {
          ...DEFAULTS.editor,
          ...(parsed.editor ?? {}),
          fontSize: sanitizeFontSize(parsed.editor?.fontSize, DEFAULT_EDITOR_FONT_SIZE)
        },
        terminal: {
          ...DEFAULTS.terminal,
          ...(parsed.terminal ?? {}),
          fontSize: sanitizeFontSize(parsed.terminal?.fontSize, DEFAULT_TERMINAL_FONT_SIZE)
        },
        ui: { ...DEFAULTS.ui, ...(parsed.ui ?? {}) },
        sessions: { ...DEFAULTS.sessions, ...(parsed.sessions ?? {}) },
        git: { ...DEFAULTS.git, ...(parsed.git ?? {}) },
        reasoning: { ...DEFAULTS.reasoning, ...(parsed.reasoning ?? {}) },
        privacy: { ...DEFAULTS.privacy, ...(parsed.privacy ?? {}) },
        agents: { ...DEFAULTS.agents, ...(parsed.agents ?? {}) },
        updates: { ...DEFAULTS.updates, ...(parsed.updates ?? {}) },
        skills: sanitizeSkillsConfig(parsed.skills),
        remote: { ...DEFAULTS.remote, ...(parsed.remote ?? {}) },
        features: parsed.features && typeof parsed.features === 'object' ? parsed.features : {},
        toolConfigs: { ...DEFAULTS.toolConfigs, ...(parsed.toolConfigs ?? {}) },
        toolbar: {
          sounds: {
            complete: parsed.toolbar?.sounds?.complete ?? DEFAULTS.toolbar.sounds.complete,
            error: parsed.toolbar?.sounds?.error ?? DEFAULTS.toolbar.sounds.error,
            completeAndWait: parsed.toolbar?.sounds?.completeAndWait ?? DEFAULTS.toolbar.sounds.completeAndWait
          }
        }
      }
      if (sanitizedCliModels !== undefined) {
        config.cliModels = sanitizedCliModels
      } else {
        delete config.cliModels
      }
    } catch {
      config = structuredClone(DEFAULTS)
    }
  } else {
    config = structuredClone(DEFAULTS)
  }
}

export function getAppConfig(): AppConfig {
  return config
}

export function getTerminalFontConfig(): TerminalFontConfig {
  return {
    fontSize: sanitizeFontSize(config.terminal.fontSize, DEFAULT_TERMINAL_FONT_SIZE),
    toolScales: extractToolFontScales(config.toolConfigs)
  }
}

export function updateAppConfig(partial: Partial<AppConfig>): void {
  const next: Partial<AppConfig> = { ...partial }
  if (partial.skills !== undefined) {
    next.skills = sanitizeSkillsConfig(partial.skills)
  }
  if (partial.editor !== undefined) {
    next.editor = {
      ...config.editor,
      ...partial.editor,
      fontSize: sanitizeFontSize(partial.editor.fontSize, DEFAULT_EDITOR_FONT_SIZE)
    }
  }
  if (partial.terminal !== undefined) {
    next.terminal = {
      ...config.terminal,
      ...partial.terminal,
      fontSize: sanitizeFontSize(partial.terminal.fontSize, DEFAULT_TERMINAL_FONT_SIZE)
    }
  }
  if ('cliModels' in partial) {
    const sanitized = sanitizeCliModelsMap(partial.cliModels)
    if (sanitized !== undefined) {
      next.cliModels = sanitized
    } else {
      delete next.cliModels
    }
  }
  config = { ...config, ...next }
  if ('cliModels' in partial && next.cliModels === undefined) {
    delete config.cliModels
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
}

export function getToolConfig(toolId: string): Record<string, unknown> {
  return config.toolConfigs[toolId] ?? {}
}

export function updateToolConfig(toolId: string, values: Record<string, unknown>): void {
  config.toolConfigs = { ...config.toolConfigs, [toolId]: values }
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
}

export function getCliModelSharingConfig(toolId: string): CliModelSharingConfig {
  const normalizedId = toolId.trim()
  const existing = normalizedId ? config.cliModels?.[normalizedId] : undefined
  const sanitized = sanitizeCliModelSharingConfig(existing)
  return {
    ...sanitized,
    allowedModels: [...sanitized.allowedModels]
  }
}

export function updateCliModelSharingConfig(
  toolId: string,
  patch: Partial<CliModelSharingConfig>
): CliModelSharingConfig {
  const normalizedId = toolId.trim()
  if (!normalizedId) {
    return sanitizeCliModelSharingConfig(undefined)
  }
  const current = getCliModelSharingConfig(normalizedId)
  const merged = sanitizeCliModelSharingConfig({
    ...current,
    ...patch
  })
  config.cliModels = {
    ...(config.cliModels ?? {}),
    [normalizedId]: merged
  }
  if (configPath) {
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
  }
  return {
    ...merged,
    allowedModels: [...merged.allowedModels]
  }
}

