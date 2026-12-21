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
  initAppConfig,
  sanitizeSkillsConfig,
  updateAppConfig
} from './appConfig'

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
