import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const userDataState = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataState.dir
  }
}))

import {
  MODEL_CATALOG_FILENAME,
  computeCliModelDiff,
  getAllCliModelCatalogs,
  getCliModelCatalog,
  getModelCatalogStorePath,
  initModelCatalogStore,
  markCliModelCatalogSeen,
  saveCliModelCatalogError,
  saveCliModelCatalogSuccess,
  type CliModelCacheEntry
} from './modelCatalogStore'

const root = mkdtempSync(join(tmpdir(), 'aide-model-catalog-test-'))
let counter = 0

function nextUserDataDir(): string {
  const dir = join(root, `u${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

beforeEach(() => {
  userDataState.dir = nextUserDataDir()
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('modelCatalogStore persistence & corruption tolerance', () => {
  it('initializes cleanly when aide-cli-models.json is missing and resolves <userData>/aide-cli-models.json', () => {
    initModelCatalogStore()
    expect(getModelCatalogStorePath()).toBe(join(userDataState.dir, MODEL_CATALOG_FILENAME))
    expect(getCliModelCatalog('codex')).toBeNull()
    expect(getAllCliModelCatalogs()).toEqual({})
  })

  it('tolerates corrupt JSON and invalid root structures without throwing', () => {
    const filePath = join(userDataState.dir, MODEL_CATALOG_FILENAME)

    writeFileSync(filePath, '{not valid json', 'utf8')
    initModelCatalogStore()
    expect(getAllCliModelCatalogs()).toEqual({})

    writeFileSync(filePath, JSON.stringify({ version: 1, clis: ['bad'] }), 'utf8')
    initModelCatalogStore()
    expect(getAllCliModelCatalogs()).toEqual({})

    writeFileSync(filePath, JSON.stringify(null), 'utf8')
    initModelCatalogStore()
    expect(getAllCliModelCatalogs()).toEqual({})
  })

  it('sanitizes partially malformed persisted entries while keeping valid data', () => {
    const filePath = join(userDataState.dir, MODEL_CATALOG_FILENAME)
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        clis: {
          codex: {
            models: [
              { id: '  gpt-5-codex  ', name: ' GPT-5 Codex ', provider: ' openai ' },
              { id: 'gpt-5-codex', name: 'Duplicate' },
              { id: '' },
              null
            ],
            seenModelIds: ['gpt-5-codex', '  ', 123, 'gpt-5-codex'],
            lastCheckedAt: 1700000000000,
            lastError: '   ',
            source: 'cache'
          },
          broken: 'not-an-object',
          invalidSource: {
            models: [{ id: 'm1' }],
            seenModelIds: ['m1'],
            lastCheckedAt: 'bad',
            lastError: 'network failed',
            source: 'unknown-source'
          }
        }
      }),
      'utf8'
    )

    initModelCatalogStore()

    expect(getCliModelCatalog('codex')).toEqual({
      models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', provider: 'openai' }],
      seenModelIds: ['gpt-5-codex'],
      lastCheckedAt: 1700000000000,
      lastError: null,
      source: 'cache'
    })
    expect(getCliModelCatalog('broken')).toBeNull()
    expect(getCliModelCatalog('invalidSource')).toEqual({
      models: [{ id: 'm1' }],
      seenModelIds: ['m1'],
      lastCheckedAt: null,
      lastError: 'network failed'
    })
  })

  it('persists atomically and reloads cleanly across restarts, returning defensive copies', () => {
    initModelCatalogStore()

    const saved = saveCliModelCatalogSuccess(
      'open-code',
      [
        { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
        { id: 'anthropic/claude-opus-4-5', name: 'Claude Opus 4.5', provider: 'anthropic' }
      ],
      { source: 'cli', checkedAt: 123456 }
    )

    // Mutating returned object must not affect store
    saved.models.push({ id: 'mutated' })
    saved.seenModelIds.push('mutated')

    const filePath = join(userDataState.dir, MODEL_CATALOG_FILENAME)
    expect(existsSync(filePath)).toBe(true)
    const files = readdirSync(userDataState.dir)
    expect(files.filter((f) => f.endsWith('.tmp'))).toEqual([])

    const disk = JSON.parse(readFileSync(filePath, 'utf8'))
    expect(disk.version).toBe(1)
    expect(disk.clis['open-code'].models).toHaveLength(2)

    // Re-init from disk
    initModelCatalogStore()
    expect(getCliModelCatalog('open-code')).toEqual({
      models: [
        { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
        { id: 'anthropic/claude-opus-4-5', name: 'Claude Opus 4.5', provider: 'anthropic' }
      ],
      seenModelIds: ['opencode/hy4-flash-free', 'anthropic/claude-opus-4-5'],
      lastCheckedAt: 123456,
      lastError: null,
      source: 'cli'
    })
  })

  it('supports custom store path override', () => {
    const customPath = join(userDataState.dir, 'nested', 'custom-models.json')
    initModelCatalogStore(customPath)
    saveCliModelCatalogSuccess('claude-code', [{ id: 'opus', name: 'Opus' }], {
      source: 'aliases',
      checkedAt: 500
    })

    expect(existsSync(customPath)).toBe(true)
    expect(existsSync(join(userDataState.dir, MODEL_CATALOG_FILENAME))).toBe(false)
  })
})

describe('seenModelIds seeding, error preservation, and markSeen', () => {
  it('seeds seenModelIds on first successful discovery so initial setup reports no new models', () => {
    initModelCatalogStore()

    const first = saveCliModelCatalogSuccess(
      'codex',
      [{ id: 'gpt-5-codex' }, { id: 'gpt-5-mini' }],
      { source: 'cache', checkedAt: 1000 }
    )

    expect(first.seenModelIds).toEqual(['gpt-5-codex', 'gpt-5-mini'])
    expect(computeCliModelDiff(first, ['gpt-5-codex'])).toEqual({
      missingAllowedModels: [],
      newModelIds: []
    })
  })

  it('still seeds seenModelIds if an initial fetch failed before the first successful discovery', () => {
    initModelCatalogStore()

    const failed = saveCliModelCatalogError('codex', 'ENOENT', { checkedAt: 1000 })
    expect(failed.models).toEqual([])
    expect(failed.seenModelIds).toEqual([])
    expect(failed.lastError).toBe('ENOENT')

    const firstSuccess = saveCliModelCatalogSuccess(
      'codex',
      [{ id: 'gpt-5-codex' }, { id: 'gpt-5-mini' }],
      { source: 'cache', checkedAt: 2000 }
    )
    expect(firstSuccess.lastError).toBeNull()
    expect(firstSuccess.seenModelIds).toEqual(['gpt-5-codex', 'gpt-5-mini'])
    expect(computeCliModelDiff(firstSuccess, ['gpt-5-codex'])).toEqual({
      missingAllowedModels: [],
      newModelIds: []
    })
  })

  it('detects newly added models on subsequent fetches and clears them via markCliModelCatalogSeen', () => {
    initModelCatalogStore()

    saveCliModelCatalogSuccess('codex', [{ id: 'gpt-5-codex' }], { source: 'cache', checkedAt: 1000 })
    const second = saveCliModelCatalogSuccess(
      'codex',
      [{ id: 'gpt-5-codex' }, { id: 'gpt-5.2-codex' }],
      { source: 'cache', checkedAt: 2000 }
    )

    expect(second.seenModelIds).toEqual(['gpt-5-codex'])
    expect(computeCliModelDiff(second, ['gpt-5-codex'])).toEqual({
      missingAllowedModels: [],
      newModelIds: ['gpt-5.2-codex']
    })

    const marked = markCliModelCatalogSeen('codex')
    expect(marked?.seenModelIds).toEqual(['gpt-5-codex', 'gpt-5.2-codex'])
    expect(computeCliModelDiff(marked, ['gpt-5-codex'])).toEqual({
      missingAllowedModels: [],
      newModelIds: []
    })

    // Persisted on disk
    initModelCatalogStore()
    expect(getCliModelCatalog('codex')?.seenModelIds).toEqual(['gpt-5-codex', 'gpt-5.2-codex'])
    expect(markCliModelCatalogSeen('non-existent')).toBeNull()
  })

  it('preserves cached models and seenModelIds on fetch error and never marks allowed models missing', () => {
    initModelCatalogStore()

    saveCliModelCatalogSuccess(
      'open-code',
      [{ id: 'opencode/hy4-flash-free' }],
      { source: 'cli', checkedAt: 1000 }
    )

    const afterErr = saveCliModelCatalogError('open-code', 'Timed out after 20s', {
      checkedAt: 2000
    })

    expect(afterErr.models).toEqual([{ id: 'opencode/hy4-flash-free' }])
    expect(afterErr.seenModelIds).toEqual(['opencode/hy4-flash-free'])
    expect(afterErr.source).toBe('cli')
    expect(afterErr.lastError).toBe('Timed out after 20s')
    expect(afterErr.lastCheckedAt).toBe(2000)

    const userAllowed = ['opencode/hy4-flash-free', 'opencode/removed-model']
    const diff = computeCliModelDiff(afterErr, userAllowed, { cliId: 'open-code' })
    expect(diff.missingAllowedModels).toEqual([])
    // User's allowedModels array was not mutated
    expect(userAllowed).toEqual(['opencode/hy4-flash-free', 'opencode/removed-model'])
  })
})

describe('computeCliModelDiff', () => {
  it('returns empty diff for missing cache entry or empty catalog', () => {
    expect(computeCliModelDiff(null, ['gpt-5'])).toEqual({
      missingAllowedModels: [],
      newModelIds: []
    })
    expect(computeCliModelDiff(undefined, ['gpt-5'])).toEqual({
      missingAllowedModels: [],
      newModelIds: []
    })

    const emptySuccess: CliModelCacheEntry = {
      models: [],
      seenModelIds: [],
      lastCheckedAt: 1000,
      lastError: null
    }
    expect(computeCliModelDiff(emptySuccess, ['gpt-5'])).toEqual({
      missingAllowedModels: [],
      newModelIds: []
    })
  })

  it('computes missingAllowedModels and unseen newModelIds accurately for successful non-empty catalog', () => {
    const entry: CliModelCacheEntry = {
      models: [
        { id: 'opencode/hy4-flash-free' },
        { id: 'opencode/new-fast-model' }
      ],
      seenModelIds: ['opencode/hy4-flash-free'],
      lastCheckedAt: 5000,
      lastError: null,
      source: 'cli'
    }

    const diff = computeCliModelDiff(
      entry,
      [
        'opencode/hy4-flash-free',
        'opencode/hy4-flash-free#high',
        'opencode/deprecated-model',
        '  opencode/deprecated-model  ',
        ''
      ],
      { cliId: 'open-code' }
    )

    expect(diff).toEqual({
      missingAllowedModels: ['opencode/deprecated-model'],
      newModelIds: ['opencode/new-fast-model']
    })

    // For non-open-code CLIs, #variant is treated literally and flagged missing if absent
    const nonOpenCodeDiff = computeCliModelDiff(
      entry,
      ['opencode/hy4-flash-free#high'],
      { cliId: 'codex' }
    )
    expect(nonOpenCodeDiff.missingAllowedModels).toEqual(['opencode/hy4-flash-free#high'])
  })
})
