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
  getTerminalFontConfig,
  initAppConfig,
  sanitizeSkillsConfig,
  updateAppConfig,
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
