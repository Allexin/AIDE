import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const userDataState = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataState.dir
  }
}))

import {
  DEFAULT_SKILLS_STALE_DAYS,
  MAX_SKILLS_STALE_DAYS,
  getAppConfig,
  getCliModelSharingConfig,
  getTerminalFontConfig,
  initAppConfig,
  sanitizeCliModelSharingConfig,
  sanitizeSkillsConfig,
  updateAppConfig,
  updateCliModelSharingConfig,
  updateToolConfig
} from './appConfig'
import { CLI_FONT_SCALE_KEY } from '../../shared/terminalFont'

const root = mkdtempSync(join(tmpdir(), 'aide-appconfig-test-'))
let counter = 0

function nextUserDataDir(): string {
  const dir = join(root, `u${++counter}`)
  return dir
}

beforeEach(() => {
  userDataState.dir = nextUserDataDir()
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('AppConfig skills configuration', () => {
  it('sanitizes staleDays to a non-negative integer bounded by MAX_SKILLS_STALE_DAYS, defaulting to 90', () => {
    expect(DEFAULT_SKILLS_STALE_DAYS).toBe(90)
    expect(sanitizeSkillsConfig(undefined)).toEqual({ staleDays: 90 })
    expect(sanitizeSkillsConfig(null)).toEqual({ staleDays: 90 })
    expect(sanitizeSkillsConfig({})).toEqual({ staleDays: 90 })
    expect(sanitizeSkillsConfig({ staleDays: -1 })).toEqual({ staleDays: 90 })
    expect(sanitizeSkillsConfig({ staleDays: Number.NaN })).toEqual({ staleDays: 90 })
    expect(sanitizeSkillsConfig({ staleDays: Number.POSITIVE_INFINITY })).toEqual({ staleDays: 90 })
    expect(sanitizeSkillsConfig({ staleDays: '30' as unknown as number })).toEqual({ staleDays: 90 })
    expect(sanitizeSkillsConfig({ staleDays: 0 })).toEqual({ staleDays: 0 })
    expect(sanitizeSkillsConfig({ staleDays: 45.9 })).toEqual({ staleDays: 45 })
    expect(sanitizeSkillsConfig({ staleDays: MAX_SKILLS_STALE_DAYS + 500 })).toEqual({
      staleDays: MAX_SKILLS_STALE_DAYS
    })
  })

  it('defaults skills.staleDays to 90 on fresh init and sanitizes persisted values on load and save', async () => {
    const fs = await import('fs')
    fs.mkdirSync(userDataState.dir, { recursive: true })

    initAppConfig()
    expect(getAppConfig().skills).toEqual({ staleDays: 90 })

    // Invalid persisted value falls back to 90 on init
    writeFileSync(
      join(userDataState.dir, 'aide-config.json'),
      JSON.stringify({ skills: { staleDays: -15 } }),
      'utf8'
    )
    initAppConfig()
    expect(getAppConfig().skills).toEqual({ staleDays: 90 })

    // 0 explicitly disables warnings and persists cleanly
    updateAppConfig({ skills: { staleDays: 0 } })
    expect(getAppConfig().skills).toEqual({ staleDays: 0 })
    const saved = JSON.parse(readFileSync(join(userDataState.dir, 'aide-config.json'), 'utf8'))
    expect(saved.skills).toEqual({ staleDays: 0 })

    // Floats and over-max values are sanitized on updateAppConfig
    updateAppConfig({ skills: { staleDays: 120.7 } })
    expect(getAppConfig().skills).toEqual({ staleDays: 120 })
  })
})

describe('AppConfig editor and terminal font size configuration', () => {
  it('defaults editor.fontSize and terminal.fontSize to 14 on fresh init', async () => {
    const fs = await import('fs')
    fs.mkdirSync(userDataState.dir, { recursive: true })

    initAppConfig()
    expect(getAppConfig().editor.fontSize).toBe(14)
    expect(getAppConfig().terminal).toEqual({ fontSize: 14 })
    expect(getTerminalFontConfig()).toEqual({ fontSize: 14, toolScales: {} })
  })

  it('sanitizes persisted editor.fontSize and terminal.fontSize on load and save', async () => {
    const fs = await import('fs')
    fs.mkdirSync(userDataState.dir, { recursive: true })

    writeFileSync(
      join(userDataState.dir, 'aide-config.json'),
      JSON.stringify({
        editor: { fontSize: 99 },
        terminal: { fontSize: 4 },
        toolConfigs: {
          'claude-code': { [CLI_FONT_SCALE_KEY]: 115 },
          codex: { [CLI_FONT_SCALE_KEY]: 999 }
        }
      }),
      'utf8'
    )
    initAppConfig()
    expect(getAppConfig().editor.fontSize).toBe(32)
    expect(getAppConfig().terminal).toEqual({ fontSize: 8 })
    expect(getTerminalFontConfig()).toEqual({
      fontSize: 8,
      toolScales: { 'claude-code': 115, codex: 200 }
    })

    // Invalid (non-numeric) persisted values fall back to 14
    writeFileSync(
      join(userDataState.dir, 'aide-config.json'),
      JSON.stringify({
        editor: { fontSize: 'bad' },
        terminal: { fontSize: null }
      }),
      'utf8'
    )
    initAppConfig()
    expect(getAppConfig().editor.fontSize).toBe(14)
    expect(getAppConfig().terminal).toEqual({ fontSize: 14 })

    // Updating persists sanitized values to disk
    updateAppConfig({
      editor: { ...getAppConfig().editor, fontSize: 16.6 },
      terminal: { fontSize: 12.2 }
    })
    expect(getAppConfig().editor.fontSize).toBe(17)
    expect(getAppConfig().terminal).toEqual({ fontSize: 12 })

    updateToolConfig('claude-code', { [CLI_FONT_SCALE_KEY]: 90 })
    expect(getTerminalFontConfig()).toEqual({
      fontSize: 12,
      toolScales: { 'claude-code': 90 }
    })

    const saved = JSON.parse(readFileSync(join(userDataState.dir, 'aide-config.json'), 'utf8'))
    expect(saved.editor.fontSize).toBe(17)
    expect(saved.terminal).toEqual({ fontSize: 12 })
    expect(saved.toolConfigs['claude-code'][CLI_FONT_SCALE_KEY]).toBe(90)

    // Out-of-range and NaN updates are sanitized
    updateAppConfig({
      editor: { ...getAppConfig().editor, fontSize: Number.NaN },
      terminal: { fontSize: 500 }
    })
    expect(getAppConfig().editor.fontSize).toBe(14)
    expect(getAppConfig().terminal).toEqual({ fontSize: 32 })
  })
})

describe('AppConfig cliModels sharing configuration', () => {
  it('sanitizes CliModelSharingConfig inputs cleanly', () => {
    expect(sanitizeCliModelSharingConfig(undefined)).toEqual({
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    })
    expect(sanitizeCliModelSharingConfig(null)).toEqual({
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    })
    expect(
      sanitizeCliModelSharingConfig({
        restrictModels: 'yes' as unknown as boolean,
        autoCheckModels: 1 as unknown as boolean,
        allowedModels: ['  gpt-5  ', '', '  ', 'gpt-5', 42 as unknown as string, 'o3']
      })
    ).toEqual({
      restrictModels: false,
      allowedModels: ['gpt-5', 'o3'],
      autoCheckModels: false
    })
    expect(
      sanitizeCliModelSharingConfig({
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free'],
        autoCheckModels: true
      })
    ).toEqual({
      restrictModels: true,
      allowedModels: ['opencode/hy4-flash-free'],
      autoCheckModels: true
    })
  })

  it('preserves backwards compatibility with existing aide-config.json without cliModels and tolerates malformed cliModels', async () => {
    const fs = await import('fs')
    fs.mkdirSync(userDataState.dir, { recursive: true })

    // Existing config file with no cliModels key
    writeFileSync(
      join(userDataState.dir, 'aide-config.json'),
      JSON.stringify({ editor: { fontSize: 15 } }),
      'utf8'
    )
    initAppConfig()
    expect(getAppConfig().editor.fontSize).toBe(15)
    expect(getAppConfig().cliModels).toBeUndefined()
    expect(getCliModelSharingConfig('codex')).toEqual({
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    })

    // Malformed cliModels values in aide-config.json
    writeFileSync(
      join(userDataState.dir, 'aide-config.json'),
      JSON.stringify({ cliModels: ['bad'] }),
      'utf8'
    )
    initAppConfig()
    expect(getAppConfig().cliModels).toBeUndefined()
    expect(getCliModelSharingConfig('codex')).toEqual({
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    })

    // Partially malformed per-CLI entry
    writeFileSync(
      join(userDataState.dir, 'aide-config.json'),
      JSON.stringify({
        cliModels: {
          codex: { restrictModels: true, allowedModels: ['gpt-5', 'gpt-5', '  '], autoCheckModels: 'nope' },
          broken: 'invalid'
        }
      }),
      'utf8'
    )
    initAppConfig()
    expect(getCliModelSharingConfig('codex')).toEqual({
      restrictModels: true,
      allowedModels: ['gpt-5'],
      autoCheckModels: false
    })
    expect(getCliModelSharingConfig('broken')).toEqual({
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    })
  })

  it('persists partial updates via updateCliModelSharingConfig and returns defensive copies', async () => {
    const fs = await import('fs')
    fs.mkdirSync(userDataState.dir, { recursive: true })
    initAppConfig()

    const first = updateCliModelSharingConfig('open-code', {
      restrictModels: true,
      allowedModels: ['opencode/hy4-flash-free', '  anthropic/claude-opus-4-5  ']
    })
    expect(first).toEqual({
      restrictModels: true,
      allowedModels: ['opencode/hy4-flash-free', 'anthropic/claude-opus-4-5'],
      autoCheckModels: false
    })

    // Mutating returned array does not affect stored config
    first.allowedModels.push('mutated')
    expect(getCliModelSharingConfig('open-code').allowedModels).toEqual([
      'opencode/hy4-flash-free',
      'anthropic/claude-opus-4-5'
    ])

    // Partial patch preserves existing fields and other CLIs
    const second = updateCliModelSharingConfig('open-code', { autoCheckModels: true })
    expect(second).toEqual({
      restrictModels: true,
      allowedModels: ['opencode/hy4-flash-free', 'anthropic/claude-opus-4-5'],
      autoCheckModels: true
    })

    updateCliModelSharingConfig('codex', { restrictModels: true, allowedModels: [] })

    const saved = JSON.parse(readFileSync(join(userDataState.dir, 'aide-config.json'), 'utf8'))
    expect(saved.cliModels).toEqual({
      'open-code': {
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free', 'anthropic/claude-opus-4-5'],
        autoCheckModels: true
      },
      codex: {
        restrictModels: true,
        allowedModels: [],
        autoCheckModels: false
      }
    })

    // Reload from disk reproduces identical values
    initAppConfig()
    expect(getCliModelSharingConfig('open-code')).toEqual({
      restrictModels: true,
      allowedModels: ['opencode/hy4-flash-free', 'anthropic/claude-opus-4-5'],
      autoCheckModels: true
    })
    expect(getCliModelSharingConfig('codex')).toEqual({
      restrictModels: true,
      allowedModels: [],
      autoCheckModels: false
    })

    // updateAppConfig sanitizes cliModels as well
    updateAppConfig({
      cliModels: {
        devin: { restrictModels: false, allowedModels: ['devin-1', 'devin-1'], autoCheckModels: true }
      }
    })
    expect(getCliModelSharingConfig('devin')).toEqual({
      restrictModels: false,
      allowedModels: ['devin-1'],
      autoCheckModels: true
    })
  })

  it('trims toolId in getCliModelSharingConfig and updateCliModelSharingConfig to match sanitizeCliModelsMap', async () => {
    const fs = await import('fs')
    fs.mkdirSync(userDataState.dir, { recursive: true })
    initAppConfig()

    // Update with surrounding whitespace stores under trimmed key
    const updated = updateCliModelSharingConfig('  codex  ', {
      restrictModels: true,
      allowedModels: ['gpt-5-codex']
    })
    expect(updated).toEqual({
      restrictModels: true,
      allowedModels: ['gpt-5-codex'],
      autoCheckModels: false
    })

    // Both trimmed and padded lookups resolve the same entry
    expect(getCliModelSharingConfig('codex')).toEqual(updated)
    expect(getCliModelSharingConfig('\tcodex\n')).toEqual(updated)

    // Subsequent update with trimmed key merges with the same entry (no duplicate keys)
    updateCliModelSharingConfig('codex', { autoCheckModels: true })
    expect(getCliModelSharingConfig('  codex  ')).toEqual({
      restrictModels: true,
      allowedModels: ['gpt-5-codex'],
      autoCheckModels: true
    })

    // Blank/whitespace toolId is ignored and does not create an empty key
    expect(updateCliModelSharingConfig('   ', { restrictModels: true })).toEqual({
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    })
    expect(getCliModelSharingConfig('   ')).toEqual({
      restrictModels: false,
      allowedModels: [],
      autoCheckModels: false
    })

    const saved = JSON.parse(readFileSync(join(userDataState.dir, 'aide-config.json'), 'utf8'))
    expect(Object.keys(saved.cliModels)).toEqual(['codex'])
  })
})
