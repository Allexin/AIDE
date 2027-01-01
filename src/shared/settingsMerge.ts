import {
  applyFeatureLayerPatch,
  FEATURE_NAMES,
  type FeatureLayer,
  type FeatureLayerPatch,
  type FeatureSettings
} from './features'
import type { SkillsConfig } from './skillsTypes'

export interface SettingsEditorSnapshot {
  swapPanelsOnFocus: boolean
  saveMode: 'auto' | 'ask' | 'readonly'
  fontSize: number
}

export interface SettingsTerminalSnapshot {
  fontSize: number
}

export interface SettingsReasoningSnapshot {
  showPanel: boolean
}

export interface SettingsPrivacySnapshot {
  maskEmails: boolean
  viewerPagesStayInProject: boolean
  viewerPagesNetwork: boolean
}

export interface SettingsUpdatesSnapshot {
  notifyFrequency: 'never' | 'daily' | 'weekly' | 'monthly'
}

export interface SettingsSessionsSnapshot {
  maxSessionsInPicker: number
  maxRecentProjects: number
}

export interface SettingsRemoteSnapshot {
  enabled: boolean
  remoteHost: string
  buttonSize: 'small' | 'medium' | 'large'
  buttonRows: Array<{ buttons: Array<{ label: string; send: string }> }>
}

export interface SettingsToolSnapshot {
  toolId: string
  values: Record<string, unknown>
}

export interface SettingsSnapshot {
  editor?: SettingsEditorSnapshot
  terminal?: SettingsTerminalSnapshot
  reasoning?: SettingsReasoningSnapshot
  privacy?: SettingsPrivacySnapshot
  workInstructionOverride?: string | null
  updates?: SettingsUpdatesSnapshot
  skills?: SkillsConfig
  sessions?: SettingsSessionsSnapshot
  remote?: SettingsRemoteSnapshot
  toolSettings?: SettingsToolSnapshot[]
  features?: FeatureSettings | null
}

export interface SettingsCommittedPatches {
  editor?: Partial<SettingsEditorSnapshot>
  terminal?: Partial<SettingsTerminalSnapshot>
  reasoning?: Partial<SettingsReasoningSnapshot>
  privacy?: Partial<SettingsPrivacySnapshot>
  workInstructionOverride?: string | null
  updates?: Partial<SettingsUpdatesSnapshot>
  skills?: Partial<SkillsConfig>
  sessions?: Partial<SettingsSessionsSnapshot>
  remote?: Partial<SettingsRemoteSnapshot>
  toolSettings?: Array<{ toolId: string; patch: Record<string, unknown> }>
  features?: {
    global: FeatureLayerPatch
    personal: FeatureLayerPatch | null
  }
}

export interface SettingsMergeApi {
  saveEditorConfig: (patch: Partial<SettingsEditorSnapshot>) => Promise<void>
  saveTerminalConfig: (patch: Partial<SettingsTerminalSnapshot>) => Promise<void>
  saveReasoningConfig: (patch: Partial<SettingsReasoningSnapshot>) => Promise<void>
  savePrivacyConfig: (patch: Partial<SettingsPrivacySnapshot>) => Promise<void>
  saveWorkInstruction: (override: string | null) => Promise<void>
  saveUpdatesConfig: (patch: Partial<SettingsUpdatesSnapshot>) => Promise<void>
  saveSkillsConfig: (patch: Partial<SkillsConfig>) => Promise<void>
  saveSessionsConfig: (patch: Partial<SettingsSessionsSnapshot>) => Promise<void>
  saveRemoteConfig: (patch: Partial<SettingsRemoteSnapshot>) => Promise<void>
  updateToolSettings: (toolId: string, patch: Record<string, unknown>) => Promise<void>
  saveFeatures: (
    global: FeatureLayerPatch,
    personal: FeatureLayerPatch | null,
    options?: { patch?: boolean }
  ) => Promise<string | null>
}

export interface SaveSettingsMergeResult {
  refusal: string | null
  committed: SettingsCommittedPatches
  nextBaseline: SettingsSnapshot
}

export function cloneSettingsValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => cloneSettingsValue(item)) as unknown as T
  const copy: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    copy[k] = cloneSettingsValue(v)
  }
  return copy as T
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined)
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false
    if (!deepEqual(objA[k], objB[k])) return false
  }
  return true
}

/** Return only the keys in `draft` whose value differs from `baseline`. */
export function diffRecordFields<T extends object>(
  baseline: T,
  draft: T
): { changed: boolean; patch: Partial<T> } {
  const baseObj = baseline as Record<string, unknown>
  const draftObj = draft as Record<string, unknown>
  const keys = new Set([...Object.keys(baseObj), ...Object.keys(draftObj)])
  const patch: Record<string, unknown> = {}
  let changed = false
  for (const key of keys) {
    if (!deepEqual(baseObj[key], draftObj[key])) {
      patch[key] = cloneSettingsValue(draftObj[key])
      changed = true
    }
  }
  return { changed, patch: patch as Partial<T> }
}

/** Compute an IPC-safe patch between two feature layers (`null` denotes deletion). */
export function diffFeatureLayer(
  baseline: FeatureLayer,
  draft: FeatureLayer
): { changed: boolean; patch: FeatureLayerPatch } {
  const patch: FeatureLayerPatch = {}
  let changed = false
  for (const name of FEATURE_NAMES) {
    if (baseline[name] !== draft[name]) {
      patch[name] = draft[name] === undefined ? null : draft[name]
      changed = true
    }
  }
  return { changed, patch }
}

function mergeRecordWithPatch<T extends object>(base: T, patch: Partial<T>): T {
  const result: Record<string, unknown> = cloneSettingsValue(base) as Record<string, unknown>
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === undefined) {
      delete result[key]
    } else {
      result[key] = cloneSettingsValue(value)
    }
  }
  return result as T
}

/**
 * Advance a Settings window's baseline snapshot with ONLY the patches that were
 * actually committed by a save — never overwriting the live form state, so edits
 * made while an async save is in flight remain dirty and preserved.
 */
export function applyCommittedPatches(
  baseline: SettingsSnapshot,
  committed: SettingsCommittedPatches
): SettingsSnapshot {
  const next: SettingsSnapshot = cloneSettingsValue(baseline)
  if (committed.editor && next.editor) {
    next.editor = mergeRecordWithPatch(next.editor, committed.editor)
  }
  if (committed.terminal && next.terminal) {
    next.terminal = mergeRecordWithPatch(next.terminal, committed.terminal)
  }
  if (committed.reasoning && next.reasoning) {
    next.reasoning = mergeRecordWithPatch(next.reasoning, committed.reasoning)
  }
  if (committed.privacy && next.privacy) {
    next.privacy = mergeRecordWithPatch(next.privacy, committed.privacy)
  }
  if (committed.workInstructionOverride !== undefined) {
    next.workInstructionOverride = committed.workInstructionOverride
  }
  if (committed.updates && next.updates) {
    next.updates = mergeRecordWithPatch(next.updates, committed.updates)
  }
  if (committed.skills && next.skills) {
    next.skills = mergeRecordWithPatch(next.skills, committed.skills)
  }
  if (committed.sessions && next.sessions) {
    next.sessions = mergeRecordWithPatch(next.sessions, committed.sessions)
  }
  if (committed.remote && next.remote) {
    next.remote = mergeRecordWithPatch(next.remote, committed.remote)
  }
  if (committed.toolSettings && next.toolSettings) {
    const patchById = new Map(committed.toolSettings.map((t) => [t.toolId, t.patch]))
    next.toolSettings = next.toolSettings.map((entry) => {
      const patch = patchById.get(entry.toolId)
      return patch ? { toolId: entry.toolId, values: mergeRecordWithPatch(entry.values, patch) } : entry
    })
  }
  if (committed.features && next.features) {
    next.features = {
      global: applyFeatureLayerPatch(next.features.global, committed.features.global),
      project: next.features.project
        ? {
            ...next.features.project,
            personal: committed.features.personal
              ? applyFeatureLayerPatch(next.features.project.personal, committed.features.personal)
              : next.features.project.personal
          }
        : null
    }
  }
  return next
}

/**
 * Send ONLY field-level patches changed by this Settings window relative to its
 * `baseline` snapshot. Main-process handlers merge each patch atomically against
 * the latest persisted configuration, preventing both sequential and concurrent
 * lost updates across simultaneous per-parent Settings windows.
 */
export async function saveSettingsWithBaseline(
  api: SettingsMergeApi,
  baseline: SettingsSnapshot,
  draft: SettingsSnapshot
): Promise<SaveSettingsMergeResult> {
  const committed: SettingsCommittedPatches = {}
  const saves: Promise<void>[] = []

  const queueSection = <K extends 'editor' | 'terminal' | 'reasoning' | 'privacy' | 'updates' | 'skills' | 'sessions' | 'remote'>(
    key: K,
    saveFn: (patch: Partial<NonNullable<SettingsSnapshot[K]>>) => Promise<void>
  ): void => {
    const baseSection = baseline[key]
    const draftSection = draft[key]
    if (!baseSection || !draftSection) return
    const { changed, patch } = diffRecordFields(baseSection, draftSection)
    if (!changed) return
    saves.push(
      saveFn(patch).then(() => {
        committed[key] = cloneSettingsValue(patch) as SettingsCommittedPatches[K]
      })
    )
  }

  queueSection('editor', api.saveEditorConfig)
  queueSection('terminal', api.saveTerminalConfig)
  queueSection('reasoning', api.saveReasoningConfig)
  queueSection('privacy', api.savePrivacyConfig)
  queueSection('updates', api.saveUpdatesConfig)
  queueSection('skills', api.saveSkillsConfig)
  queueSection('sessions', api.saveSessionsConfig)
  queueSection('remote', api.saveRemoteConfig)

  if (
    baseline.workInstructionOverride !== undefined &&
    draft.workInstructionOverride !== undefined &&
    draft.workInstructionOverride !== baseline.workInstructionOverride
  ) {
    const nextOverride = draft.workInstructionOverride
    saves.push(
      api.saveWorkInstruction(nextOverride).then(() => {
        committed.workInstructionOverride = nextOverride
      })
    )
  }

  if (baseline.toolSettings && draft.toolSettings) {
    const committedTools: Array<{ toolId: string; patch: Record<string, unknown> }> = []
    for (const entry of draft.toolSettings) {
      const baseEntry = baseline.toolSettings.find((e) => e.toolId === entry.toolId)
      if (!baseEntry) continue
      const { changed, patch } = diffRecordFields(baseEntry.values, entry.values)
      if (!changed) continue
      saves.push(
        api.updateToolSettings(entry.toolId, patch).then(() => {
          committedTools.push({ toolId: entry.toolId, patch: cloneSettingsValue(patch) })
        })
      )
    }
    if (saves.length > 0) {
      committed.toolSettings = committedTools
    }
  }

  let featurePromise: Promise<string | null> = Promise.resolve(null)
  if (baseline.features && draft.features) {
    const globalDiff = diffFeatureLayer(baseline.features.global, draft.features.global)
    const personalDiff =
      baseline.features.project && draft.features.project
        ? diffFeatureLayer(baseline.features.project.personal, draft.features.project.personal)
        : { changed: false, patch: {} as FeatureLayerPatch }
    if (globalDiff.changed || personalDiff.changed) {
      const personalPatch = baseline.features.project && draft.features.project ? personalDiff.patch : null
      featurePromise = api.saveFeatures(globalDiff.patch, personalPatch, { patch: true }).then((refusal) => {
        if (!refusal) {
          committed.features = {
            global: cloneSettingsValue(globalDiff.patch),
            personal: personalPatch ? cloneSettingsValue(personalPatch) : null
          }
        }
        return refusal
      })
    }
  }

  const [refusal] = await Promise.all([featurePromise, ...saves])
  if (committed.toolSettings && committed.toolSettings.length === 0) {
    delete committed.toolSettings
  }

  return {
    refusal,
    committed,
    nextBaseline: applyCommittedPatches(baseline, committed)
  }
}

export interface SettingsSaveController {
  readonly isSaving: boolean
  getBaseline: () => SettingsSnapshot
  setBaselineSection: <K extends keyof SettingsSnapshot>(key: K, value: SettingsSnapshot[K]) => void
  save: (api: SettingsMergeApi, draft: SettingsSnapshot) => Promise<SaveSettingsMergeResult | null>
}

/**
 * Per-window Settings save controller: holds the loaded baseline snapshot,
 * ignores re-entrant saves while one is in flight (returning `null`), and
 * advances only committed fields in the baseline once a save completes.
 */
export function createSettingsSaveController(
  initialBaseline: SettingsSnapshot = {}
): SettingsSaveController {
  let baseline: SettingsSnapshot = cloneSettingsValue(initialBaseline)
  let saving = false

  return {
    get isSaving(): boolean {
      return saving
    },
    getBaseline(): SettingsSnapshot {
      return baseline
    },
    setBaselineSection<K extends keyof SettingsSnapshot>(key: K, value: SettingsSnapshot[K]): void {
      baseline[key] = cloneSettingsValue(value)
    },
    async save(api: SettingsMergeApi, draft: SettingsSnapshot): Promise<SaveSettingsMergeResult | null> {
      if (saving) return null
      saving = true
      try {
        const result = await saveSettingsWithBaseline(api, baseline, draft)
        baseline = applyCommittedPatches(baseline, result.committed)
        return result
      } finally {
        saving = false
      }
    }
  }
}
