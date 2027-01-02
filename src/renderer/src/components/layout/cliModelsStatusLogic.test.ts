import { describe, expect, it } from 'vitest'
import type {
  CliModelSharingConfig,
  CliModelsState,
  CliModelsStateEntry,
  CliModelsSummary
} from '../../../../shared/cliModelsTypes'
import {
  addCustomAllowedModel,
  buildSharedModelRows,
  formatCliModelsStatusSensor,
  formatModelLastChecked,
  groupModelRowsByProvider,
  mergeCliModelsStateSnapshot,
  toggleAllowedModelSelection
} from './cliModelsStatusLogic'

function makeSummary(overrides: Partial<CliModelsSummary> = {}): CliModelsSummary {
  return {
    clis: [],
    totalMissingAllowedCount: 0,
    totalNewModelsCount: 0,
    missingCliIds: [],
    newModelCliIds: [],
    firstAffectedCliId: null,
    hasAlerts: false,
    ...overrides
  }
}

function makeStateEntry(overrides: Partial<CliModelsStateEntry> = {}): CliModelsStateEntry {
  return {
    cliId: 'codex',
    cliName: 'Codex',
    supportsAutoCheck: true,
    config: {
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    },
    models: [],
    source: 'cli',
    lastCheckedAt: null,
    lastError: null,
    missingAllowedModels: [],
    newModelIds: [],
    ...overrides
  }
}

describe('formatCliModelsStatusSensor', () => {
  it('returns null when summary is null or has no alerts', () => {
    expect(formatCliModelsStatusSensor(null)).toBeNull()
    expect(formatCliModelsStatusSensor(undefined)).toBeNull()
    expect(formatCliModelsStatusSensor(makeSummary({ hasAlerts: false }))).toBeNull()
    expect(
      formatCliModelsStatusSensor(
        makeSummary({ hasAlerts: true, totalMissingAllowedCount: 0, totalNewModelsCount: 0 })
      )
    ).toBeNull()
  })

  it('formats warning sensor for missing allowed models with affected CLI details', () => {
    const sensor = formatCliModelsStatusSensor(
      makeSummary({
        hasAlerts: true,
        totalMissingAllowedCount: 2,
        missingCliIds: ['open-code', 'codex'],
        firstAffectedCliId: 'open-code',
        clis: [
          {
            cliId: 'open-code',
            cliName: 'OpenCode',
            restrictModels: true,
            allowedModelsCount: 2,
            autoCheckModels: true,
            supportsAutoCheck: true,
            lastCheckedAt: 1_700_000_000_000,
            lastError: null,
            modelCount: 10,
            missingAllowedModels: ['opencode/retired'],
            newModelIds: []
          },
          {
            cliId: 'codex',
            cliName: 'Codex',
            restrictModels: true,
            allowedModelsCount: 1,
            autoCheckModels: true,
            supportsAutoCheck: true,
            lastCheckedAt: 1_700_000_000_000,
            lastError: null,
            modelCount: 5,
            missingAllowedModels: ['gpt-4-old'],
            newModelIds: []
          }
        ]
      })
    )

    expect(sensor).toEqual({
      label: 'Models: 2 missing',
      tooltip: '2 missing allowed models (OpenCode: 1, Codex: 1). Click to review in CLI Settings.',
      severity: 'warning',
      targetCliId: 'open-code'
    })
  })

  it('formats info sensor for unseen new models only', () => {
    const sensor = formatCliModelsStatusSensor(
      makeSummary({
        hasAlerts: true,
        totalNewModelsCount: 3,
        newModelCliIds: ['antigravity'],
        firstAffectedCliId: 'antigravity',
        clis: [
          {
            cliId: 'antigravity',
            cliName: 'Antigravity',
            restrictModels: false,
            allowedModelsCount: 0,
            autoCheckModels: true,
            supportsAutoCheck: true,
            lastCheckedAt: 1_700_000_000_000,
            lastError: null,
            modelCount: 8,
            missingAllowedModels: [],
            newModelIds: ['m1', 'm2', 'm3']
          }
        ]
      })
    )

    expect(sensor).toEqual({
      label: 'Models: +3 new',
      tooltip: '3 new models available (Antigravity: 3). Click to review in CLI Settings.',
      severity: 'info',
      targetCliId: 'antigravity'
    })
  })

  it('gives warning priority when both missing allowed models and unseen new models exist', () => {
    const sensor = formatCliModelsStatusSensor(
      makeSummary({
        hasAlerts: true,
        totalMissingAllowedCount: 1,
        totalNewModelsCount: 2,
        missingCliIds: ['codex'],
        newModelCliIds: ['open-code'],
        firstAffectedCliId: 'codex',
        clis: [
          {
            cliId: 'codex',
            cliName: 'Codex',
            restrictModels: true,
            allowedModelsCount: 1,
            autoCheckModels: true,
            supportsAutoCheck: true,
            lastCheckedAt: 1_700_000_000_000,
            lastError: null,
            modelCount: 4,
            missingAllowedModels: ['gpt-4-old'],
            newModelIds: []
          },
          {
            cliId: 'open-code',
            cliName: 'OpenCode',
            restrictModels: false,
            allowedModelsCount: 0,
            autoCheckModels: true,
            supportsAutoCheck: true,
            lastCheckedAt: 1_700_000_000_000,
            lastError: null,
            modelCount: 12,
            missingAllowedModels: [],
            newModelIds: ['opencode/new-a', 'deepseek/new-b']
          }
        ]
      })
    )

    expect(sensor).toEqual({
      label: 'Models: 1 missing, +2 new',
      tooltip:
        '1 missing allowed model (Codex: 1). 2 new models available (OpenCode: 2). Click to review in CLI Settings.',
      severity: 'warning',
      targetCliId: 'codex'
    })
  })

  it('falls back to missingCliIds/newModelCliIds when clis detail array is empty', () => {
    const sensor = formatCliModelsStatusSensor(
      makeSummary({
        hasAlerts: true,
        totalNewModelsCount: 1,
        newModelCliIds: ['devin'],
        firstAffectedCliId: null
      })
    )

    expect(sensor).toEqual({
      label: 'Models: +1 new',
      tooltip: '1 new model available (devin). Click to review in CLI Settings.',
      severity: 'info',
      targetCliId: 'devin'
    })
  })
})

describe('buildSharedModelRows', () => {
  it('merges catalog models with unavailable allowed models and marks new models', () => {
    const entry = makeStateEntry({
      cliId: 'codex',
      config: {
        restrictModels: true,
        allowedModels: ['gpt-5-codex', 'gpt-4-retired'],
        autoCheckModels: true
      },
      models: [
        { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
        { id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex' }
      ],
      missingAllowedModels: ['gpt-4-retired'],
      newModelIds: ['gpt-5.2-codex']
    })

    const rows = buildSharedModelRows(entry)
    expect(rows).toEqual([
      {
        id: 'gpt-4-retired',
        provider: undefined,
        checked: true,
        isNew: false,
        unavailable: true
      },
      {
        id: 'gpt-5-codex',
        name: 'GPT-5 Codex',
        provider: undefined,
        checked: true,
        isNew: false,
        unavailable: false
      },
      {
        id: 'gpt-5.2-codex',
        name: 'GPT-5.2 Codex',
        provider: undefined,
        checked: false,
        isNew: true,
        unavailable: false
      }
    ])
  })

  it('never marks allowed models as unavailable when a transient fetch error is present', () => {
    const entry = makeStateEntry({
      cliId: 'codex',
      config: {
        restrictModels: true,
        allowedModels: ['gpt-5-codex', 'gpt-custom'],
        autoCheckModels: true
      },
      models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
      lastError: 'Timed out after 20s',
      missingAllowedModels: []
    })

    const rows = buildSharedModelRows(entry)
    expect(rows.find((r) => r.id === 'gpt-custom')).toEqual({
      id: 'gpt-custom',
      provider: undefined,
      checked: true,
      isNew: false,
      unavailable: false
    })
  })

  it('keeps claude-code custom pinned slugs visible without flagging them unavailable even after Refresh or stale missingAllowedModels', () => {
    const entry = makeStateEntry({
      cliId: 'claude-code',
      cliName: 'Claude Code',
      supportsAutoCheck: false,
      source: 'aliases',
      lastCheckedAt: 1_700_000_000_000,
      config: {
        restrictModels: true,
        allowedModels: ['opus', 'claude-sonnet-4-5-20250929'],
        autoCheckModels: false
      },
      models: [
        { id: 'opus', name: 'Opus' },
        { id: 'sonnet', name: 'Sonnet' }
      ],
      // Defense-in-depth: even if missingAllowedModels synthetically contained a custom slug on an alias catalog
      missingAllowedModels: ['claude-sonnet-4-5-20250929']
    })

    const rows = buildSharedModelRows(entry)
    expect(rows).toEqual([
      { id: 'opus', name: 'Opus', provider: undefined, checked: true, isNew: false, unavailable: false },
      { id: 'sonnet', name: 'Sonnet', provider: undefined, checked: false, isNew: false, unavailable: false },
      {
        id: 'claude-sonnet-4-5-20250929',
        provider: undefined,
        checked: true,
        isNew: false,
        unavailable: false
      }
    ])
  })

  it('handles OpenCode #variant allowed models whose base exists in catalog and infers provider', () => {
    const entry = makeStateEntry({
      cliId: 'open-code',
      cliName: 'OpenCode',
      config: {
        restrictModels: true,
        allowedModels: ['anthropic/claude-opus-4-5#high', 'deepseek/retired-r1'],
        autoCheckModels: true
      },
      models: [
        { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
        { id: 'anthropic/claude-opus-4-5', name: 'Claude Opus 4.5', provider: 'anthropic' }
      ],
      missingAllowedModels: ['deepseek/retired-r1']
    })

    const rows = buildSharedModelRows(entry)
    expect(rows.find((r) => r.id === 'deepseek/retired-r1')).toEqual({
      id: 'deepseek/retired-r1',
      provider: 'deepseek',
      checked: true,
      isNew: false,
      unavailable: true
    })
    expect(rows.find((r) => r.id === 'anthropic/claude-opus-4-5#high')).toEqual({
      id: 'anthropic/claude-opus-4-5#high',
      provider: 'anthropic',
      checked: true,
      isNew: false,
      unavailable: false
    })
  })

  it('filters case-insensitively and across separators over id, name, and provider', () => {
    const entry = makeStateEntry({
      cliId: 'open-code',
      cliName: 'OpenCode',
      models: [
        { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
        { id: 'zai-coding-plan/glm-4.7', name: 'GLM 4.7', provider: 'zai-coding-plan' },
        { id: 'deepseek/deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'deepseek' },
        { id: 'anthropic/claude-opus-4-5', name: 'Claude Opus 4.5', provider: 'anthropic' },
        { id: 'aitunnel/gpt-5-codex', name: 'GPT-5 Codex', provider: 'aitunnel' }
      ]
    })

    expect(buildSharedModelRows(entry, 'DEEPSEEK').map((r) => r.id)).toEqual([
      'deepseek/deepseek-reasoner'
    ])
    expect(buildSharedModelRows(entry, 'zai coding').map((r) => r.id)).toEqual([
      'zai-coding-plan/glm-4.7'
    ])
    expect(buildSharedModelRows(entry, 'claude 45').map((r) => r.id)).toEqual([
      'anthropic/claude-opus-4-5'
    ])
    expect(buildSharedModelRows(entry, 'aitunnel gpt5').map((r) => r.id)).toEqual([
      'aitunnel/gpt-5-codex'
    ])
    expect(buildSharedModelRows(entry, 'nonexistent')).toEqual([])
  })

  it('does not synthesize any fake Free property or badge metadata', () => {
    const entry = makeStateEntry({
      cliId: 'open-code',
      models: [{ id: 'zai-coding-plan/glm-4.7', name: 'GLM 4.7', provider: 'zai-coding-plan' }]
    })

    const [row] = buildSharedModelRows(entry)
    expect(Object.keys(row).sort()).toEqual([
      'checked',
      'id',
      'isNew',
      'name',
      'provider',
      'unavailable'
    ])
  })
})

describe('groupModelRowsByProvider', () => {
  it('returns empty array for empty input', () => {
    expect(groupModelRowsByProvider([])).toEqual([])
  })

  it('returns a single ungrouped entry when no rows have a provider', () => {
    const rows = [
      { id: 'gpt-5-codex', checked: true, isNew: false, unavailable: false },
      { id: 'gpt-5-mini', checked: false, isNew: true, unavailable: false }
    ]
    expect(groupModelRowsByProvider(rows)).toEqual([{ provider: null, rows }])
  })

  it('groups OpenCode rows by provider in first-seen order and puts providerless custom rows last', () => {
    const rows = [
      { id: 'opencode/hy4-flash-free', provider: 'opencode', checked: true, isNew: false, unavailable: false },
      { id: 'zai-coding-plan/glm-4.7', provider: 'zai-coding-plan', checked: false, isNew: false, unavailable: false },
      { id: 'opencode/qwen-3', provider: 'opencode', checked: false, isNew: true, unavailable: false },
      { id: 'deepseek/deepseek-chat', provider: 'deepseek', checked: false, isNew: false, unavailable: false },
      { id: 'anthropic/claude-opus-4-5', provider: 'anthropic', checked: true, isNew: false, unavailable: false },
      { id: 'aitunnel/gpt-5', provider: 'aitunnel', checked: false, isNew: false, unavailable: false },
      { id: 'custom-unprefixed-model', checked: true, isNew: false, unavailable: true }
    ]

    const groups = groupModelRowsByProvider(rows)
    expect(groups.map((g) => g.provider)).toEqual([
      'opencode',
      'zai-coding-plan',
      'deepseek',
      'anthropic',
      'aitunnel',
      null
    ])
    expect(groups[0].rows.map((r) => r.id)).toEqual(['opencode/hy4-flash-free', 'opencode/qwen-3'])
    expect(groups[5].rows.map((r) => r.id)).toEqual(['custom-unprefixed-model'])
  })
})

describe('toggleAllowedModelSelection & addCustomAllowedModel', () => {
  it('auto-enables restrictModels when checking a model while restrictModels is false', () => {
    const initial: CliModelSharingConfig = {
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: true
    }

    const next = toggleAllowedModelSelection(initial, 'gpt-5-codex', true)
    expect(next).toEqual({
      restrictModels: true,
      allowedModels: ['gpt-5-codex'],
      autoCheckModels: true
    })
  })

  it('deduplicates and trims model IDs when checking', () => {
    const initial: CliModelSharingConfig = {
      restrictModels: true,
      allowedModels: ['gpt-5-codex', 'gpt-5-codex'],
      autoCheckModels: false
    }

    const next = toggleAllowedModelSelection(initial, '  gpt-5-codex  ', true)
    expect(next).toEqual({
      restrictModels: true,
      allowedModels: ['gpt-5-codex'],
      autoCheckModels: false
    })
  })

  it('removes unchecked models while preserving restrictModels: true for default-only mode', () => {
    const initial: CliModelSharingConfig = {
      restrictModels: true,
      allowedModels: ['gpt-5-codex'],
      autoCheckModels: false
    }

    const next = toggleAllowedModelSelection(initial, 'gpt-5-codex', false)
    expect(next).toEqual({
      restrictModels: true,
      allowedModels: [],
      autoCheckModels: false
    })
  })

  it('ignores blank model IDs without enabling restrictModels', () => {
    const initial: CliModelSharingConfig = {
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    }

    expect(toggleAllowedModelSelection(initial, '   ', true)).toEqual(initial)
    expect(addCustomAllowedModel(initial, '   ')).toEqual({
      nextConfig: initial,
      addedId: null
    })
  })

  it('adds trimmed custom model ID and auto-enables restrictModels', () => {
    const initial: CliModelSharingConfig = {
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    }

    const res = addCustomAllowedModel(initial, '  claude-sonnet-4-5-20250929  ')
    expect(res).toEqual({
      addedId: 'claude-sonnet-4-5-20250929',
      nextConfig: {
        restrictModels: true,
        allowedModels: ['claude-sonnet-4-5-20250929'],
        autoCheckModels: false
      }
    })
  })
})

describe('formatModelLastChecked', () => {
  it('formats null timestamps cleanly in English', () => {
    expect(formatModelLastChecked(null)).toBe('Not checked yet')
    expect(formatModelLastChecked(null, 'aliases')).toBe('Using built-in aliases')
  })

  it('formats numeric timestamps with an English prefix', () => {
    const formatted = formatModelLastChecked(Date.UTC(2026, 4, 15, 14, 30))
    expect(formatted.startsWith('Last checked: ')).toBe(true)
    expect(formatted).toContain('2026')
  })
})

describe('mergeCliModelsStateSnapshot', () => {
  function makeCliModelsState(entries: CliModelsStateEntry[]): CliModelsState {
    return {
      clis: entries,
      summary: makeSummary()
    }
  }

  it('returns next state directly when prev is null', () => {
    const next = makeCliModelsState([makeStateEntry({ cliId: 'codex' })])
    expect(mergeCliModelsStateSnapshot(null, next, { codex: 1 }, { codex: 0 })).toBe(next)
  })

  it('preserves in-flight optimistic config while applying refreshed catalog metadata and updating completed CLIs', () => {
    const prev = makeCliModelsState([
      makeStateEntry({
        cliId: 'codex',
        config: { restrictModels: true, allowedModels: ['gpt-5-codex'], autoCheckModels: true },
        models: [{ id: 'gpt-5-codex' }],
        lastCheckedAt: 1000
      }),
      makeStateEntry({
        cliId: 'open-code',
        cliName: 'OpenCode',
        config: { restrictModels: false, allowedModels: [], autoCheckModels: false },
        models: [{ id: 'opencode/m1', provider: 'opencode' }],
        newModelIds: ['opencode/m2']
      })
    ])

    // Concurrent Refresh or Mark-as-seen returned stale pre-toggle config for codex,
    // fresh catalog models/timestamps for codex, and updated config/newModelIds for open-code.
    const next = makeCliModelsState([
      makeStateEntry({
        cliId: 'codex',
        config: { restrictModels: false, allowedModels: [], autoCheckModels: false },
        models: [{ id: 'gpt-5-codex' }, { id: 'gpt-5.3-codex' }],
        newModelIds: ['gpt-5.3-codex'],
        lastCheckedAt: 2000
      }),
      makeStateEntry({
        cliId: 'open-code',
        cliName: 'OpenCode',
        config: { restrictModels: true, allowedModels: ['opencode/m1'], autoCheckModels: true },
        models: [{ id: 'opencode/m1', provider: 'opencode' }],
        newModelIds: []
      })
    ])

    const merged = mergeCliModelsStateSnapshot(
      prev,
      next,
      { codex: 2, 'open-code': 1 },
      { codex: 1, 'open-code': 1 }
    )

    // codex has an in-flight update (2 > 1): keep optimistic config, adopt refreshed catalog & timestamp
    expect(merged.clis[0]).toMatchObject({
      cliId: 'codex',
      config: { restrictModels: true, allowedModels: ['gpt-5-codex'], autoCheckModels: true },
      models: [{ id: 'gpt-5-codex' }, { id: 'gpt-5.3-codex' }],
      newModelIds: ['gpt-5.3-codex'],
      lastCheckedAt: 2000
    })

    // open-code has no in-flight update (1 <= 1): adopt incoming entry as-is
    expect(merged.clis[1]).toEqual(next.clis[1])
  })
})
