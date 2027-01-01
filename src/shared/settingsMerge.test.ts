import { describe, expect, it, vi } from 'vitest'
import {
  applyCommittedPatches,
  cloneSettingsValue,
  createSettingsSaveController,
  saveSettingsWithBaseline,
  type SettingsMergeApi,
  type SettingsSnapshot
} from './settingsMerge'
import {
  applyFeatureLayerPatch,
  type FeatureLayer,
  type FeatureLayerPatch,
  type FeatureSettings
} from './features'

interface PersistedState {
  editor: NonNullable<SettingsSnapshot['editor']>
  terminal: NonNullable<SettingsSnapshot['terminal']>
  reasoning: NonNullable<SettingsSnapshot['reasoning']>
  privacy: NonNullable<SettingsSnapshot['privacy']>
  workInstructionOverride: string | null
  updates: NonNullable<SettingsSnapshot['updates']>
  skills: NonNullable<SettingsSnapshot['skills']>
  sessions: NonNullable<SettingsSnapshot['sessions']>
  remote: NonNullable<SettingsSnapshot['remote']>
  toolSettings: NonNullable<SettingsSnapshot['toolSettings']>
  featuresGlobal: FeatureLayer
  featuresPersonalByProject: Record<string, FeatureLayer>
}

function makeInitialPersisted(): PersistedState {
  return {
    editor: { swapPanelsOnFocus: true, saveMode: 'ask', fontSize: 14 },
    terminal: { fontSize: 14 },
    reasoning: { showPanel: false },
    privacy: { maskEmails: false, viewerPagesStayInProject: false, viewerPagesNetwork: false },
    workInstructionOverride: null,
    updates: { notifyFrequency: 'daily' },
    skills: { staleDays: 30 },
    sessions: { maxSessionsInPicker: 20, maxRecentProjects: 20 },
    remote: { enabled: false, remoteHost: '', buttonSize: 'medium', buttonRows: [] },
    toolSettings: [
      { toolId: 'claude-code', values: { terminalFontScale: 100, eventMessages: true } },
      { toolId: 'codex', values: { terminalFontScale: 100, noDaemon: false } }
    ],
    featuresGlobal: {},
    featuresPersonalByProject: {
      '/projects/std-a': {},
      '/projects/std-b': {}
    }
  }
}

function createAtomicMainApi(
  store: PersistedState,
  projectPath: string,
  options?: {
    featureRefusal?: () => string | null
    beforeSave?: (channel: string) => Promise<void> | void
  }
): {
  api: SettingsMergeApi
  calls: Record<string, ReturnType<typeof vi.fn>>
  loadSnapshot: () => SettingsSnapshot
} {
  const calls = {
    saveEditorConfig: vi.fn(async (patch) => {
      await options?.beforeSave?.('editor')
      store.editor = { ...store.editor, ...cloneSettingsValue(patch) }
    }),
    saveTerminalConfig: vi.fn(async (patch) => {
      await options?.beforeSave?.('terminal')
      store.terminal = { ...store.terminal, ...cloneSettingsValue(patch) }
    }),
    saveReasoningConfig: vi.fn(async (patch) => {
      await options?.beforeSave?.('reasoning')
      store.reasoning = { ...store.reasoning, ...cloneSettingsValue(patch) }
    }),
    savePrivacyConfig: vi.fn(async (patch) => {
      await options?.beforeSave?.('privacy')
      store.privacy = { ...store.privacy, ...cloneSettingsValue(patch) }
    }),
    saveWorkInstruction: vi.fn(async (next) => {
      await options?.beforeSave?.('workInstruction')
      store.workInstructionOverride = next
    }),
    saveUpdatesConfig: vi.fn(async (patch) => {
      await options?.beforeSave?.('updates')
      store.updates = { ...store.updates, ...cloneSettingsValue(patch) }
    }),
    saveSkillsConfig: vi.fn(async (patch) => {
      await options?.beforeSave?.('skills')
      store.skills = { ...store.skills, ...cloneSettingsValue(patch) }
    }),
    saveSessionsConfig: vi.fn(async (patch) => {
      await options?.beforeSave?.('sessions')
      store.sessions = { ...store.sessions, ...cloneSettingsValue(patch) }
    }),
    saveRemoteConfig: vi.fn(async (patch) => {
      await options?.beforeSave?.('remote')
      store.remote = { ...store.remote, ...cloneSettingsValue(patch) }
    }),
    updateToolSettings: vi.fn(async (toolId: string, patch: Record<string, unknown>) => {
      await options?.beforeSave?.(`tool:${toolId}`)
      const target = store.toolSettings.find((e) => e.toolId === toolId)
      if (target) target.values = { ...target.values, ...cloneSettingsValue(patch) }
    }),
    saveFeatures: vi.fn(async (global: FeatureLayerPatch, personal: FeatureLayerPatch | null, opts?: { patch?: boolean }) => {
      await options?.beforeSave?.('features')
      const refusal = options?.featureRefusal?.() ?? null
      if (refusal) return refusal
      store.featuresGlobal = opts?.patch
        ? applyFeatureLayerPatch(store.featuresGlobal, global)
        : applyFeatureLayerPatch({}, global)
      if (personal) {
        store.featuresPersonalByProject[projectPath] = opts?.patch
          ? applyFeatureLayerPatch(store.featuresPersonalByProject[projectPath] ?? {}, personal)
          : applyFeatureLayerPatch({}, personal)
      }
      return null
    })
  }

  const getFeatures = (): FeatureSettings => ({
    global: cloneSettingsValue(store.featuresGlobal),
    project: {
      path: projectPath,
      config: {},
      personal: cloneSettingsValue(store.featuresPersonalByProject[projectPath] ?? {})
    }
  })

  const api: SettingsMergeApi = {
    saveEditorConfig: calls.saveEditorConfig,
    saveTerminalConfig: calls.saveTerminalConfig,
    saveReasoningConfig: calls.saveReasoningConfig,
    savePrivacyConfig: calls.savePrivacyConfig,
    saveWorkInstruction: calls.saveWorkInstruction,
    saveUpdatesConfig: calls.saveUpdatesConfig,
    saveSkillsConfig: calls.saveSkillsConfig,
    saveSessionsConfig: calls.saveSessionsConfig,
    saveRemoteConfig: calls.saveRemoteConfig,
    updateToolSettings: calls.updateToolSettings,
    saveFeatures: calls.saveFeatures
  }

  const loadSnapshot = (): SettingsSnapshot => ({
    editor: cloneSettingsValue(store.editor),
    terminal: cloneSettingsValue(store.terminal),
    reasoning: cloneSettingsValue(store.reasoning),
    privacy: cloneSettingsValue(store.privacy),
    workInstructionOverride: store.workInstructionOverride,
    updates: cloneSettingsValue(store.updates),
    skills: cloneSettingsValue(store.skills),
    sessions: cloneSettingsValue(store.sessions),
    remote: cloneSettingsValue(store.remote),
    toolSettings: cloneSettingsValue(store.toolSettings),
    features: getFeatures()
  })

  return { api, calls, loadSnapshot }
}

describe('saveSettingsWithBaseline atomic field patches across simultaneous Settings windows', () => {
  it('preserves email masking saved by window A when window B only changes font size and saves', async () => {
    const store = makeInitialPersisted()
    const winA = createAtomicMainApi(store, '/projects/std-a')
    const winB = createAtomicMainApi(store, '/projects/std-b')

    const baselineA = winA.loadSnapshot()
    const baselineB = winB.loadSnapshot()

    const draftB = cloneSettingsValue(baselineB)
    draftB.editor!.fontSize = 18

    const draftA = cloneSettingsValue(baselineA)
    draftA.privacy!.maskEmails = true
    const resA = await saveSettingsWithBaseline(winA.api, baselineA, draftA)
    expect(resA.refusal).toBeNull()
    expect(store.privacy.maskEmails).toBe(true)
    expect(winA.calls.savePrivacyConfig).toHaveBeenCalledWith({ maskEmails: true })
    expect(winA.calls.saveEditorConfig).not.toHaveBeenCalled()

    const resB = await saveSettingsWithBaseline(winB.api, baselineB, draftB)
    expect(resB.refusal).toBeNull()
    expect(winB.calls.saveEditorConfig).toHaveBeenCalledWith({ fontSize: 18 })
    expect(winB.calls.savePrivacyConfig).not.toHaveBeenCalled()

    expect(store.privacy.maskEmails).toBe(true)
    expect(store.editor.fontSize).toBe(18)
  })

  it('preserves both changes when two windows concurrently save different fields in the same section from the same baseline', async () => {
    const store = makeInitialPersisted()
    let releaseA!: () => void
    let releaseB!: () => void
    const gateA = new Promise<void>((r) => { releaseA = r })
    const gateB = new Promise<void>((r) => { releaseB = r })

    const winA = createAtomicMainApi(store, '/projects/std-a', {
      beforeSave: async (ch) => { if (ch === 'privacy') await gateA }
    })
    const winB = createAtomicMainApi(store, '/projects/std-b', {
      beforeSave: async (ch) => { if (ch === 'privacy') await gateB }
    })

    const baselineA = winA.loadSnapshot()
    const baselineB = winB.loadSnapshot()

    const draftA = cloneSettingsValue(baselineA)
    draftA.privacy!.maskEmails = true
    draftA.editor!.swapPanelsOnFocus = false
    draftA.toolSettings![0].values.terminalFontScale = 120
    draftA.features!.global.webView = false

    const draftB = cloneSettingsValue(baselineB)
    draftB.privacy!.viewerPagesStayInProject = true
    draftB.editor!.fontSize = 20
    draftB.toolSettings![0].values.eventMessages = false
    draftB.features!.global.pipelines = false
    draftB.features!.project!.personal.plans = false

    // Start both saves concurrently before either resolves
    const pA = saveSettingsWithBaseline(winA.api, baselineA, draftA)
    const pB = saveSettingsWithBaseline(winB.api, baselineB, draftB)

    // Resolve B first, then A — atomic field patches mean neither overwrites the other
    releaseB()
    await Promise.resolve()
    releaseA()

    const [resA, resB] = await Promise.all([pA, pB])
    expect(resA.refusal).toBeNull()
    expect(resB.refusal).toBeNull()

    expect(store.privacy).toEqual({
      maskEmails: true,
      viewerPagesStayInProject: true,
      viewerPagesNetwork: false
    })
    expect(store.editor).toEqual({ swapPanelsOnFocus: false, saveMode: 'ask', fontSize: 20 })
    expect(store.toolSettings[0].values).toEqual({ terminalFontScale: 120, eventMessages: false })
    expect(store.featuresGlobal).toEqual({ webView: false, pipelines: false })
    expect(store.featuresPersonalByProject['/projects/std-b']).toEqual({ plans: false })
  })

  it('preserves user edits made while an async save is pending and saves them on the next save', async () => {
    const store = makeInitialPersisted()
    let releaseFirstSave!: () => void
    let firstSaveBlocked = true
    const firstSaveGate = new Promise<void>((r) => { releaseFirstSave = r })

    const win = createAtomicMainApi(store, '/projects/std-a', {
      beforeSave: async () => {
        if (firstSaveBlocked) {
          firstSaveBlocked = false
          await firstSaveGate
        }
      }
    })

    // Simulate SettingsApp live form state + baselineRef
    let baseline = win.loadSnapshot()
    const liveForm = cloneSettingsValue(baseline)

    // User changes fontSize to 18 and clicks Save (in-flight)
    liveForm.editor!.fontSize = 18
    const submitted1 = cloneSettingsValue(liveForm)
    const pendingSave1 = saveSettingsWithBaseline(win.api, baseline, submitted1)

    // While Save #1 is still pending, user keeps editing:
    // 1) modifies the same field (fontSize -> 22)
    // 2) modifies another field in the same section (swapPanelsOnFocus -> false)
    // 3) modifies another section (privacy.maskEmails -> true)
    liveForm.editor!.fontSize = 22
    liveForm.editor!.swapPanelsOnFocus = false
    liveForm.privacy!.maskEmails = true

    // Save #1 finishes and updates ONLY the baseline (never overwriting liveForm)
    releaseFirstSave()
    const res1 = await pendingSave1
    baseline = applyCommittedPatches(baseline, res1.committed)

    // Live form still holds every edit made while Save #1 was pending
    expect(liveForm.editor).toEqual({ swapPanelsOnFocus: false, saveMode: 'ask', fontSize: 22 })
    expect(liveForm.privacy!.maskEmails).toBe(true)
    // Baseline only advanced for the committed field (fontSize: 18)
    expect(baseline.editor).toEqual({ swapPanelsOnFocus: true, saveMode: 'ask', fontSize: 18 })
    expect(baseline.privacy!.maskEmails).toBe(false)

    // Clicking Save #2 diffs liveForm against updated baseline and persists all post-submission edits
    win.calls.saveEditorConfig.mockClear()
    win.calls.savePrivacyConfig.mockClear()
    const res2 = await saveSettingsWithBaseline(win.api, baseline, cloneSettingsValue(liveForm))
    baseline = applyCommittedPatches(baseline, res2.committed)

    expect(win.calls.saveEditorConfig).toHaveBeenCalledWith({ swapPanelsOnFocus: false, fontSize: 22 })
    expect(win.calls.savePrivacyConfig).toHaveBeenCalledWith({ maskEmails: true })
    expect(store.editor).toEqual({ swapPanelsOnFocus: false, saveMode: 'ask', fontSize: 22 })
    expect(store.privacy.maskEmails).toBe(true)

    // A third Save with no further edits is a clean no-op
    win.calls.saveEditorConfig.mockClear()
    win.calls.savePrivacyConfig.mockClear()
    await saveSettingsWithBaseline(win.api, baseline, cloneSettingsValue(liveForm))
    expect(win.calls.saveEditorConfig).not.toHaveBeenCalled()
    expect(win.calls.savePrivacyConfig).not.toHaveBeenCalled()
  })

  it('keeps baseline features unchanged when saveFeatures returns a refusal', async () => {
    const store = makeInitialPersisted()
    const winA = createAtomicMainApi(store, '/projects/std-a', {
      featureRefusal: () => 'A pipeline run is active.'
    })

    const baselineA = winA.loadSnapshot()
    const draftA = cloneSettingsValue(baselineA)
    draftA.features!.global.pipelines = false

    const res = await saveSettingsWithBaseline(winA.api, baselineA, draftA)
    expect(res.refusal).toBe('A pipeline run is active.')
    expect(store.featuresGlobal).toEqual({})
    expect(res.nextBaseline.features!.global).toEqual({})
  })

  it('ignores re-entrant saves while pending so toggling maskEmails true -> save -> false -> save persists false once first resolves', async () => {
    const store = makeInitialPersisted()
    let releaseFirst!: () => void
    let blockFirst = true
    const firstGate = new Promise<void>((r) => { releaseFirst = r })

    const win = createAtomicMainApi(store, '/projects/std-a', {
      beforeSave: async (ch) => {
        if (ch === 'privacy' && blockFirst) {
          blockFirst = false
          await firstGate
        }
      }
    })

    const initial = win.loadSnapshot()
    const controller = createSettingsSaveController(initial)
    const liveForm = cloneSettingsValue(initial)

    // 1. Enable maskEmails and start Save #1 (held pending)
    liveForm.privacy!.maskEmails = true
    const save1 = controller.save(win.api, cloneSettingsValue(liveForm))
    expect(controller.isSaving).toBe(true)

    // 2. While Save #1 is in flight, user toggles maskEmails back to false and triggers a re-entrant Save
    liveForm.privacy!.maskEmails = false
    const reentrantRes = await controller.save(win.api, cloneSettingsValue(liveForm))
    expect(reentrantRes).toBeNull()
    expect(controller.isSaving).toBe(true)
    expect(win.calls.savePrivacyConfig).toHaveBeenCalledTimes(1)

    // 3. Save #1 completes: baseline advances to maskEmails=true, lock releases, liveForm still holds false
    releaseFirst()
    const res1 = await save1
    expect(res1?.refusal).toBeNull()
    expect(controller.isSaving).toBe(false)
    expect(store.privacy.maskEmails).toBe(true)
    expect(controller.getBaseline().privacy!.maskEmails).toBe(true)
    expect(liveForm.privacy!.maskEmails).toBe(false)

    // 4. User saves again: diff against updated baseline (true -> false) sends { maskEmails: false } and persists false
    const res2 = await controller.save(win.api, cloneSettingsValue(liveForm))
    expect(res2?.refusal).toBeNull()
    expect(win.calls.savePrivacyConfig).toHaveBeenLastCalledWith({ maskEmails: false })
    expect(store.privacy.maskEmails).toBe(false)
    expect(controller.getBaseline().privacy!.maskEmails).toBe(false)
  })

  it('releases the saving lock in finally when an IPC save rejects so the user can retry', async () => {
    const store = makeInitialPersisted()
    let failOnce = true
    const win = createAtomicMainApi(store, '/projects/std-a', {
      beforeSave: () => {
        if (failOnce) {
          failOnce = false
          throw new Error('disk full')
        }
      }
    })

    const initial = win.loadSnapshot()
    const controller = createSettingsSaveController(initial)
    const liveForm = cloneSettingsValue(initial)
    liveForm.privacy!.maskEmails = true

    await expect(controller.save(win.api, cloneSettingsValue(liveForm))).rejects.toThrow('disk full')
    expect(controller.isSaving).toBe(false)
    // Baseline was not falsely advanced on failure
    expect(controller.getBaseline().privacy!.maskEmails).toBe(false)

    // Retrying succeeds and persists the edit
    const retryRes = await controller.save(win.api, cloneSettingsValue(liveForm))
    expect(retryRes?.refusal).toBeNull()
    expect(store.privacy.maskEmails).toBe(true)
    expect(controller.getBaseline().privacy!.maskEmails).toBe(true)
  })
})
