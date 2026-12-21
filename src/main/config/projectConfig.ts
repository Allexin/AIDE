import { join } from 'path'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs'
import { ensureProjectUserDirectory, getProjectUserPath } from './projectUserData'
import type { FeatureLayer } from '../../shared/features'
import type { GalleryMode } from '../../shared/mediaTypes'
import type { CuratorConfig } from '../../shared/pipelineMemory'
import type { WebViewMode } from '../../shared/webView'
import type { EditorSaveMode } from './appConfig'

export interface ProjectSettings {
  activePanelRatio: number
  /** Fixed editor share (0..1) used when global swapPanelsOnFocus is off. */
  editorSplitRatio?: number
  collapsedWidthPx: number
  fileTreeWidth: number
  /** Folder Gallery column visibility mode: hidden, shown, or auto (show when folder has media). */
  galleryMode?: GalleryMode
  /** Folder Gallery column width in pixels. */
  galleryWidth?: number
  /** Per-project save mode override; absent inherits global EditorConfig.saveMode. */
  editorSaveMode?: EditorSaveMode
  /** The personal layer of the feature switches (src/shared/features.ts); absent when it sets none. */
  features?: FeatureLayer
  /** Where the file viewer window was last placed (docs/file-viewer-spec.md). */
  viewerBounds?: ViewerBounds
  /** Where the floating Web View window was last placed. */
  webViewBounds?: ViewerBounds
  /** Preferred Web View presentation mode for this project (docked column vs floating window). */
  webViewMode?: WebViewMode
  /** Width in pixels of the docked Web View column. */
  webViewWidth?: number
  /** Last URL opened in this project's Web View. */
  webViewLastUrl?: string
  /** Per-user override for the async pipeline Curator (`false` disables it). */
  curator?: boolean | CuratorConfig
}

export interface ViewerBounds {
  x: number
  y: number
  width: number
  height: number
}

const DEFAULTS: ProjectSettings = {
  activePanelRatio: 0.75,
  collapsedWidthPx: 20,
  fileTreeWidth: 250
}

export function ensureAideDirectory(projectDir: string): void {
  mkdirSync(join(projectDir, '.aide'), { recursive: true })
  ensureProjectUserDirectory(projectDir)
}

export function readProjectSettings(projectDir: string): ProjectSettings {
  const settingsPath = getProjectUserPath(projectDir, 'settings.json')

  if (!existsSync(settingsPath)) {
    return { ...DEFAULTS }
  }

  try {
    const raw = readFileSync(settingsPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ProjectSettings>
    return { ...DEFAULTS, ...parsed }
  } catch {
    return { ...DEFAULTS }
  }
}

export function writeProjectSettings(projectDir: string, settings: ProjectSettings): void {
  const settingsPath = getProjectUserPath(projectDir, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8')
}

export function readSharedConfig(projectDir: string): Record<string, unknown> {
  const configPath = join(projectDir, 'aide', 'config.json')

  if (!existsSync(configPath)) {
    return {}
  }

  try {
    const raw = readFileSync(configPath, 'utf8')
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return {}
  }
}
