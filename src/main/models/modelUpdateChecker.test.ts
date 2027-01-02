import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

interface MockBrowserWindow {
  isDestroyed: () => boolean
  webContents: {
    isDestroyed?: () => boolean
    send: ReturnType<typeof vi.fn>
  }
}

const electronState = vi.hoisted(() => ({
  userDataDir: '',
  windows: [] as MockBrowserWindow[]
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userDataDir
  },
  BrowserWindow: {
    getAllWindows: () => electronState.windows
  }
}))

import type { CliModelSharingConfig } from '../config/appConfig'
import type { DiscoverCliModelsResult } from './cliModelDiscovery'
import {
  getCliModelCatalog,
  initModelCatalogStore,
  saveCliModelCatalogSuccess
} from './modelCatalogStore'
import {
  CLI_MODELS_STATUS_CHANGED_CHANNEL,
  MODEL_UPDATE_CHECK_INTERVAL_MS,
  broadcastCliModelsStatus,
  checkAutoEnabledCliModels,
  getCliModelsSummary,
  initModelUpdateChecker,
  markCliModelsSeen,
  refreshCliModels,
  stopModelUpdateChecker,
  type CliModelsSummary,
  type ModelUpdateCheckerTool
} from './modelUpdateChecker'

const root = mkdtempSync(join(tmpdir(), 'aide-model-update-checker-test-'))
let dirCounter = 0

function nextUserDataDir(): string {
  const dir = join(root, `u${++dirCounter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function makeTool(
  id: string,
  name: string,
  opts?: { headless?: boolean; installed?: boolean | (() => Promise<boolean>) }
): ModelUpdateCheckerTool {
  const headless = opts?.headless ?? true
  const installedOpt = opts?.installed ?? true
  return {
    id,
    name,
    ...(headless ? { headless: {} } : {}),
    isInstalled:
      typeof installedOpt === 'function' ? installedOpt : async () => installedOpt
  }
}

function makeSharing(partial?: Partial<CliModelSharingConfig>): CliModelSharingConfig {
  return {
    restrictModels: partial?.restrictModels ?? false,
    allowedModels: partial?.allowedModels ?? [],
    autoCheckModels: partial?.autoCheckModels ?? false
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  electronState.userDataDir = nextUserDataDir()
  electronState.windows = []
  initModelCatalogStore()
})

afterEach(() => {
  stopModelUpdateChecker()
  vi.useRealTimers()
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('modelUpdateChecker startup stale check and 24h interval', () => {
  it('checks missing and stale (>24h) opted-in CLIs on startup, skips fresh ones, and runs again on 24h interval until stopped', async () => {
    vi.useFakeTimers()
    const baseTime = 1_700_000_000_000
    vi.setSystemTime(baseTime)

    const tools = [
      makeTool('codex', 'Codex'),
      makeTool('open-code', 'OpenCode'),
      makeTool('devin', 'Devin'),
      makeTool('antigravity', 'Antigravity')
    ]
    const configs: Record<string, CliModelSharingConfig> = {
      codex: makeSharing({ autoCheckModels: true }),
      'open-code': makeSharing({ autoCheckModels: true }),
      devin: makeSharing({ autoCheckModels: true }),
      antigravity: makeSharing({ autoCheckModels: true })
    }

    // Seed caches:
    // - codex: never checked (missing) -> stale
    // - open-code: checked 24h + 1ms ago -> stale (>24h)
    // - devin: checked exactly 24h ago -> NOT strictly >24h (fresh)
    // - antigravity: checked 2h ago -> fresh
    saveCliModelCatalogSuccess('open-code', [{ id: 'opencode/m1' }], {
      source: 'cli',
      checkedAt: baseTime - MODEL_UPDATE_CHECK_INTERVAL_MS - 1
    })
    saveCliModelCatalogSuccess('devin', [{ id: 'devin-1' }], {
      source: 'cli',
      checkedAt: baseTime - MODEL_UPDATE_CHECK_INTERVAL_MS
    })
    saveCliModelCatalogSuccess('antigravity', [{ id: 'agy-1' }], {
      source: 'cli',
      checkedAt: baseTime - 2 * 60 * 60 * 1000
    })

    const discover = vi.fn(async (cliId: string): Promise<DiscoverCliModelsResult> => ({
      ok: true,
      models: [{ id: `${cliId}-model-1` }],
      source: cliId === 'codex' ? 'cache' : 'cli'
    }))

    initModelUpdateChecker({
      getRegisteredTools: () => tools,
      getActivatedTools: () => ['codex', 'open-code', 'devin', 'antigravity'],
      getCliModelSharingConfig: (id) => configs[id] ?? makeSharing(),
      discoverCliModels: discover,
      now: () => Date.now(),
      initCatalogStore: () => {}
    })

    await flushMicrotasks()

    expect(discover).toHaveBeenCalledTimes(2)
    expect(discover.mock.calls.map(([id]) => id).sort()).toEqual(['codex', 'open-code'])

    discover.mockClear()

    // Advancing just under 24h should not fire the interval
    await vi.advanceTimersByTimeAsync(MODEL_UPDATE_CHECK_INTERVAL_MS - 1000)
    expect(discover).not.toHaveBeenCalled()

    // Crossing the 24h mark triggers the interval check for all eligible opt-in CLIs
    await vi.advanceTimersByTimeAsync(1000)
    expect(discover).toHaveBeenCalledTimes(4)
    expect(discover.mock.calls.map(([id]) => id).sort()).toEqual([
      'antigravity',
      'codex',
      'devin',
      'open-code'
    ])

    // Stopping cancels the interval so further 24h ticks do nothing
    discover.mockClear()
    stopModelUpdateChecker()
    await vi.advanceTimersByTimeAsync(MODEL_UPDATE_CHECK_INTERVAL_MS * 2)
    expect(discover).not.toHaveBeenCalled()
  })

  it('replaces previous interval cleanly when initModelUpdateChecker is called again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const tools = [makeTool('codex', 'Codex')]
    const discover = vi.fn(async (): Promise<DiscoverCliModelsResult> => ({
      ok: true,
      models: [{ id: 'gpt-5-codex' }],
      source: 'cache'
    }))

    const deps = {
      getRegisteredTools: () => tools,
      getActivatedTools: () => ['codex'],
      getCliModelSharingConfig: () => makeSharing({ autoCheckModels: true }),
      discoverCliModels: discover,
      now: () => Date.now(),
      initCatalogStore: () => {}
    }

    initModelUpdateChecker(deps)
    await flushMicrotasks()
    initModelUpdateChecker(deps)
    await flushMicrotasks()

    discover.mockClear()
    await vi.advanceTimersByTimeAsync(MODEL_UPDATE_CHECK_INTERVAL_MS)
    expect(discover).toHaveBeenCalledTimes(1)
  })
})

describe('modelUpdateChecker opt-in & eligibility filtering', () => {
  it('auto-checks only activated, installed headless CLIs with supportsModelAutoCheck and autoCheckModels both true', async () => {
    const isInstalledThrows = vi.fn(async () => {
      throw new Error('probe failed')
    })

    const tools = [
      makeTool('codex', 'Codex', { installed: true }),
      makeTool('open-code', 'OpenCode', { installed: true }),
      makeTool('cursor-agent', 'Cursor Agent', { installed: false }),
      makeTool('devin', 'Devin', { installed: true }),
      makeTool('antigravity', 'Antigravity', { installed: isInstalledThrows }),
      makeTool('claude-code', 'Claude Code', { installed: true }),
      makeTool('qwen-code', 'Qwen Code', { headless: false, installed: true })
    ]

    const configs: Record<string, CliModelSharingConfig> = {
      codex: makeSharing({ autoCheckModels: true }),          // eligible!
      'open-code': makeSharing({ autoCheckModels: false }),   // opt-in off
      'cursor-agent': makeSharing({ autoCheckModels: true }), // not installed
      devin: makeSharing({ autoCheckModels: true }),          // not activated
      antigravity: makeSharing({ autoCheckModels: true }),    // isInstalled throws
      'claude-code': makeSharing({ autoCheckModels: true }),  // supportsModelAutoCheck === false
      'qwen-code': makeSharing({ autoCheckModels: true })     // not headless
    }

    const discover = vi.fn(async (cliId: string): Promise<DiscoverCliModelsResult> => ({
      ok: true,
      models: [{ id: `${cliId}-m1` }],
      source: 'cli'
    }))

    initModelUpdateChecker({
      getRegisteredTools: () => tools,
      getActivatedTools: () => [
        'codex',
        'open-code',
        'cursor-agent',
        'antigravity',
        'claude-code',
        'qwen-code'
      ],
      getCliModelSharingConfig: (id) => configs[id] ?? makeSharing(),
      discoverCliModels: discover,
      initCatalogStore: () => {}
    })

    await flushMicrotasks()

    expect(discover).toHaveBeenCalledTimes(1)
    expect(discover).toHaveBeenCalledWith('codex')
    expect(isInstalledThrows).toHaveBeenCalledTimes(1)
  })

  it('runs checkAutoEnabledCliModels({ force: true }) even when cache is fresh while preserving opt-in filters', async () => {
    const nowMs = 1_700_000_000_000
    saveCliModelCatalogSuccess('codex', [{ id: 'gpt-5' }], { source: 'cache', checkedAt: nowMs - 60_000 })
    saveCliModelCatalogSuccess('open-code', [{ id: 'opencode/m1' }], { source: 'cli', checkedAt: nowMs - 60_000 })

    const tools = [
      makeTool('codex', 'Codex'),
      makeTool('open-code', 'OpenCode')
    ]
    const configs: Record<string, CliModelSharingConfig> = {
      codex: makeSharing({ autoCheckModels: true }),
      'open-code': makeSharing({ autoCheckModels: false })
    }

    const discover = vi.fn(async (cliId: string): Promise<DiscoverCliModelsResult> => ({
      ok: true,
      models: [{ id: `${cliId}-refreshed` }],
      source: 'cli'
    }))

    initModelUpdateChecker({
      getRegisteredTools: () => tools,
      getActivatedTools: () => ['codex', 'open-code'],
      getCliModelSharingConfig: (id) => configs[id] ?? makeSharing(),
      discoverCliModels: discover,
      now: () => nowMs,
      initCatalogStore: () => {}
    })

    await flushMicrotasks()
    // Startup check skipped because codex cache is fresh
    expect(discover).not.toHaveBeenCalled()

    const results = await checkAutoEnabledCliModels({ force: true })
    expect(results).toHaveLength(1)
    expect(results[0].cliId).toBe('codex')
    expect(discover).toHaveBeenCalledTimes(1)
    expect(discover).toHaveBeenCalledWith('codex')
  })
})

describe('modelUpdateChecker concurrent deduplication', () => {
  it('deduplicates concurrent refreshCliModels calls for the same CLI while running different CLIs in parallel', async () => {
    let resolveOpenCode!: (res: DiscoverCliModelsResult) => void
    let resolveCodex!: (res: DiscoverCliModelsResult) => void

    const discover = vi.fn((cliId: string) => {
      if (cliId === 'open-code') {
        return new Promise<DiscoverCliModelsResult>((resolve) => {
          resolveOpenCode = resolve
        })
      }
      return new Promise<DiscoverCliModelsResult>((resolve) => {
        resolveCodex = resolve
      })
    })

    initModelUpdateChecker({
      getRegisteredTools: () => [
        makeTool('open-code', 'OpenCode'),
        makeTool('codex', 'Codex')
      ],
      getActivatedTools: () => ['open-code', 'codex'],
      getCliModelSharingConfig: () => makeSharing({ autoCheckModels: false }),
      discoverCliModels: discover,
      now: () => 5000,
      initCatalogStore: () => {}
    })

    const p1 = refreshCliModels('open-code')
    const p2 = refreshCliModels('  open-code  ')
    const p3 = refreshCliModels('codex')

    expect(p1).toBe(p2)
    expect(discover).toHaveBeenCalledTimes(2)
    expect(discover).toHaveBeenNthCalledWith(1, 'open-code')
    expect(discover).toHaveBeenNthCalledWith(2, 'codex')

    resolveOpenCode({ ok: true, models: [{ id: 'opencode/m1', provider: 'opencode' }], source: 'cli' })
    resolveCodex({ ok: true, models: [{ id: 'gpt-5-codex' }], source: 'cache' })

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toEqual(r2)
    expect(r1.ok).toBe(true)
    expect(r3.ok).toBe(true)

    // After settlement, a subsequent refresh triggers a new discovery call
    const p4 = refreshCliModels('open-code')
    expect(discover).toHaveBeenCalledTimes(3)
    resolveOpenCode({ ok: true, models: [{ id: 'opencode/m1', provider: 'opencode' }], source: 'cli' })
    expect((await p4).ok).toBe(true)
  })
})

describe('modelUpdateChecker first-fetch seeding, error preservation, summary, markSeen, and broadcasts', () => {
  it('seeds seenModelIds on first successful fetch without emitting new-model alerts, then detects subsequent additions', async () => {
    let clock = 10_000
    const broadcasts: Array<{ channel: string; payload: CliModelsSummary }> = []
    let modelsToReturn = [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }]

    initModelUpdateChecker({
      getRegisteredTools: () => [makeTool('codex', 'Codex')],
      getActivatedTools: () => ['codex'],
      getCliModelSharingConfig: () =>
        makeSharing({ restrictModels: true, allowedModels: ['gpt-5-codex'] }),
      discoverCliModels: async () => ({ ok: true, models: modelsToReturn, source: 'cache' }),
      now: () => clock,
      broadcast: (channel, payload) => broadcasts.push({ channel, payload }),
      initCatalogStore: () => {}
    })

    // First successful fetch seeds seenModelIds — zero new-model alerts
    const first = await refreshCliModels('codex')
    expect(first.ok).toBe(true)
    expect(first.entry?.seenModelIds).toEqual(['gpt-5-codex'])
    expect(first.diff).toEqual({ missingAllowedModels: [], newModelIds: [] })

    const summaryAfterFirst = getCliModelsSummary()
    expect(summaryAfterFirst.totalNewModelsCount).toBe(0)
    expect(summaryAfterFirst.totalMissingAllowedCount).toBe(0)
    expect(summaryAfterFirst.hasAlerts).toBe(false)
    expect(summaryAfterFirst.firstAffectedCliId).toBeNull()

    // Second fetch introduces a new model -> reported as unseen new model
    clock = 20_000
    modelsToReturn = [
      { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' }
    ]
    const second = await refreshCliModels('codex')
    expect(second.diff).toEqual({
      missingAllowedModels: [],
      newModelIds: ['gpt-5.3-codex']
    })

    const summaryAfterSecond = getCliModelsSummary()
    expect(summaryAfterSecond.totalNewModelsCount).toBe(1)
    expect(summaryAfterSecond.newModelCliIds).toEqual(['codex'])
    expect(summaryAfterSecond.firstAffectedCliId).toBe('codex')
    expect(summaryAfterSecond.hasAlerts).toBe(true)

    // markCliModelsSeen clears newModelIds and broadcasts status change
    const broadcastsBeforeMark = broadcasts.length
    const marked = markCliModelsSeen('codex')
    expect(marked?.seenModelIds).toEqual(['gpt-5-codex', 'gpt-5.3-codex'])
    expect(getCliModelsSummary().totalNewModelsCount).toBe(0)
    expect(getCliModelsSummary().hasAlerts).toBe(false)
    expect(broadcasts.length).toBe(broadcastsBeforeMark + 1)
    expect(broadcasts[broadcasts.length - 1].channel).toBe(CLI_MODELS_STATUS_CHANGED_CHANNEL)
    expect(broadcasts[broadcasts.length - 1].payload.totalNewModelsCount).toBe(0)

    // Calling markCliModelsSeen again when nothing is unseen does NOT broadcast
    const broadcastsAfterMark = broadcasts.length
    markCliModelsSeen('codex')
    markCliModelsSeen('non-existent')
    expect(broadcasts.length).toBe(broadcastsAfterMark)
  })

  it('records transient fetch errors in lastError without marking existing allowedModels missing or mutating selections', async () => {
    let clock = 10_000
    const userConfig = makeSharing({
      restrictModels: true,
      allowedModels: ['opencode/hy4-flash-free', 'opencode/custom-selected']
    })
    const logs: Array<{ kind: string; data?: Record<string, unknown>; level?: string }> = []

    let mode: 'ok' | 'error' | 'throw' = 'ok'

    initModelUpdateChecker({
      getRegisteredTools: () => [makeTool('open-code', 'OpenCode')],
      getActivatedTools: () => ['open-code'],
      getCliModelSharingConfig: () => userConfig,
      discoverCliModels: async () => {
        if (mode === 'ok') {
          return {
            ok: true,
            models: [{ id: 'opencode/hy4-flash-free', provider: 'opencode' }],
            source: 'cli'
          }
        }
        if (mode === 'error') {
          return { ok: false, error: 'OpenCode model discovery timed out after 20000ms' }
        }
        throw new Error('Unexpected spawn crash')
      },
      now: () => clock,
      log: (kind, data, level) => logs.push({ kind, data, level }),
      initCatalogStore: () => {}
    })

    // Initial success: custom-selected is missing because catalog succeeded and doesn't contain it
    const okRes = await refreshCliModels('open-code')
    expect(okRes.ok).toBe(true)
    expect(okRes.diff.missingAllowedModels).toEqual(['opencode/custom-selected'])

    // Transient error: records lastError, preserves cached models, NEVER reports missingAllowedModels, never unchecks selections
    clock = 20_000
    mode = 'error'
    const errRes = await refreshCliModels('open-code')
    expect(errRes.ok).toBe(false)
    expect(errRes.error).toBe('OpenCode model discovery timed out after 20000ms')
    expect(errRes.entry?.models).toEqual([{ id: 'opencode/hy4-flash-free', provider: 'opencode' }])
    expect(errRes.entry?.lastError).toBe('OpenCode model discovery timed out after 20000ms')
    expect(errRes.diff.missingAllowedModels).toEqual([])
    expect(userConfig.allowedModels).toEqual(['opencode/hy4-flash-free', 'opencode/custom-selected'])

    const summary = getCliModelsSummary()
    expect(summary.totalMissingAllowedCount).toBe(0)
    expect(summary.clis[0].lastError).toBe('OpenCode model discovery timed out after 20000ms')
    expect(summary.clis[0].missingAllowedModels).toEqual([])

    // Thrown error is also caught cleanly and recorded in lastError
    clock = 30_000
    mode = 'throw'
    const throwRes = await refreshCliModels('open-code')
    expect(throwRes.ok).toBe(false)
    expect(throwRes.error).toBe('Unexpected spawn crash')
    expect(getCliModelCatalog('open-code')?.models).toEqual([
      { id: 'opencode/hy4-flash-free', provider: 'opencode' }
    ])
    expect(logs.filter((l) => l.kind === 'cli-models-refresh-failed')).toHaveLength(2)
  })

  it('computes per-CLI and aggregate summary across activated headless CLIs, prioritizing missing-model CLIs for firstAffectedCliId', () => {
    const tools = [
      makeTool('codex', 'Codex'),
      makeTool('open-code', 'OpenCode'),
      makeTool('devin', 'Devin'),
      makeTool('qwen-code', 'Qwen Code', { headless: false })
    ]
    const configs: Record<string, CliModelSharingConfig> = {
      codex: makeSharing({ restrictModels: true, allowedModels: ['gpt-5-codex'] }),
      'open-code': makeSharing({
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free#high', 'opencode/removed-model']
      }),
      devin: makeSharing({ restrictModels: true, allowedModels: ['devin-missing'] })
    }

    // codex: 1 new model, 0 missing
    saveCliModelCatalogSuccess('codex', [{ id: 'gpt-5-codex' }], { source: 'cache', checkedAt: 1000 })
    saveCliModelCatalogSuccess(
      'codex',
      [{ id: 'gpt-5-codex' }, { id: 'gpt-5.4-codex' }],
      { source: 'cache', checkedAt: 2000 }
    )
    // open-code: 1 missing (hy4-flash-free#high matches base hy4-flash-free), 1 new
    saveCliModelCatalogSuccess(
      'open-code',
      [{ id: 'opencode/hy4-flash-free', provider: 'opencode' }],
      { source: 'cli', checkedAt: 1000 }
    )
    saveCliModelCatalogSuccess(
      'open-code',
      [
        { id: 'opencode/hy4-flash-free', provider: 'opencode' },
        { id: 'opencode/fresh-model', provider: 'opencode' }
      ],
      { source: 'cli', checkedAt: 2000 }
    )
    // devin: NOT activated, so must be excluded from summary
    saveCliModelCatalogSuccess('devin', [{ id: 'devin-v2' }], { source: 'cli', checkedAt: 1000 })

    initModelUpdateChecker({
      getRegisteredTools: () => tools,
      getActivatedTools: () => ['codex', 'open-code', 'qwen-code'],
      getCliModelSharingConfig: (id) => configs[id] ?? makeSharing(),
      initCatalogStore: () => {}
    })

    const summary = getCliModelsSummary()
    expect(summary.clis.map((c) => c.cliId)).toEqual(['codex', 'open-code'])
    expect(summary.totalMissingAllowedCount).toBe(1)
    expect(summary.totalNewModelsCount).toBe(2)
    expect(summary.missingCliIds).toEqual(['open-code'])
    expect(summary.newModelCliIds).toEqual(['codex', 'open-code'])
    // Missing allowed model alert takes priority over new-model-only CLI
    expect(summary.firstAffectedCliId).toBe('open-code')
    expect(summary.hasAlerts).toBe(true)

    const openCodeSummary = summary.clis.find((c) => c.cliId === 'open-code')
    expect(openCodeSummary?.missingAllowedModels).toEqual(['opencode/removed-model'])
    expect(openCodeSummary?.newModelIds).toEqual(['opencode/fresh-model'])
  })

  it('does not flag custom pinned claude-code slugs as missing or trigger alerts after Refresh (source: "aliases")', async () => {
    initModelUpdateChecker({
      getRegisteredTools: () => [makeTool('claude-code', 'Claude Code')],
      getActivatedTools: () => ['claude-code'],
      getCliModelSharingConfig: () =>
        makeSharing({
          restrictModels: true,
          allowedModels: ['opus', 'claude-sonnet-4-5-20250929', 'claude-opus-4-1-20250805'],
          autoCheckModels: false
        }),
      discoverCliModels: async () => ({
        ok: true,
        models: [
          { id: 'opus', name: 'Opus' },
          { id: 'sonnet', name: 'Sonnet' },
          { id: 'haiku', name: 'Haiku' }
        ],
        source: 'aliases'
      }),
      now: () => 1_700_000_000_000,
      initCatalogStore: () => {}
    })

    const refreshRes = await refreshCliModels('claude-code')
    expect(refreshRes.ok).toBe(true)
    expect(refreshRes.entry?.source).toBe('aliases')
    expect(refreshRes.diff).toEqual({
      missingAllowedModels: [],
      newModelIds: []
    })

    const summary = getCliModelsSummary()
    expect(summary.totalMissingAllowedCount).toBe(0)
    expect(summary.totalNewModelsCount).toBe(0)
    expect(summary.missingCliIds).toEqual([])
    expect(summary.firstAffectedCliId).toBeNull()
    expect(summary.hasAlerts).toBe(false)
    expect(summary.clis[0]).toMatchObject({
      cliId: 'claude-code',
      missingAllowedModels: [],
      newModelIds: []
    })
  })

  it('broadcasts cli-models:status-changed to all non-destroyed BrowserWindows and skips destroyed ones', () => {
    const winAlive1: MockBrowserWindow = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: vi.fn() }
    }
    const winDestroyed: MockBrowserWindow = {
      isDestroyed: () => true,
      webContents: { isDestroyed: () => false, send: vi.fn() }
    }
    const winWebContentsDestroyed: MockBrowserWindow = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => true, send: vi.fn() }
    }
    const winThrowing: MockBrowserWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(() => {
          throw new Error('Object has been destroyed')
        })
      }
    }
    const winAlive2: MockBrowserWindow = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: vi.fn() }
    }

    electronState.windows = [
      winAlive1,
      winDestroyed,
      winWebContentsDestroyed,
      winThrowing,
      winAlive2
    ]

    initModelUpdateChecker({
      getRegisteredTools: () => [makeTool('codex', 'Codex')],
      getActivatedTools: () => ['codex'],
      getCliModelSharingConfig: () => makeSharing({ autoCheckModels: false }),
      initCatalogStore: () => {}
    })

    const summary = broadcastCliModelsStatus()

    expect(winAlive1.webContents.send).toHaveBeenCalledTimes(1)
    expect(winAlive1.webContents.send).toHaveBeenCalledWith(
      CLI_MODELS_STATUS_CHANGED_CHANNEL,
      summary
    )
    expect(winAlive2.webContents.send).toHaveBeenCalledTimes(1)
    expect(winAlive2.webContents.send).toHaveBeenCalledWith(
      CLI_MODELS_STATUS_CHANGED_CHANNEL,
      summary
    )
    expect(winDestroyed.webContents.send).not.toHaveBeenCalled()
    expect(winWebContentsDestroyed.webContents.send).not.toHaveBeenCalled()
    expect(winThrowing.webContents.send).toHaveBeenCalledTimes(1)

    // onlyIfChanged suppresses an identical back-to-back broadcast
    broadcastCliModelsStatus({ onlyIfChanged: true })
    expect(winAlive1.webContents.send).toHaveBeenCalledTimes(1)
  })

  it('catches synchronous catalog persistence errors on both success and error paths and logs diagnostics warnings without rejecting background checks (f5)', async () => {
    const logs: Array<{ kind: string; data?: Record<string, unknown>; level?: string }> = []
    let discoveryMode: 'ok' | 'error' = 'ok'

    saveCliModelCatalogSuccess('codex', [{ id: 'gpt-6.3-astra' }], {
      source: 'cache',
      checkedAt: 1_000
    })

    initModelUpdateChecker({
      getRegisteredTools: () => [makeTool('codex', 'Codex')],
      getActivatedTools: () => ['codex'],
      getCliModelSharingConfig: () =>
        makeSharing({
          restrictModels: true,
          allowedModels: ['gpt-6.3-astra'],
          autoCheckModels: true
        }),
      discoverCliModels: async () =>
        discoveryMode === 'ok'
          ? { ok: true, models: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.4-new' }], source: 'cache' }
          : { ok: false, error: 'Temporary discovery timeout' },
      saveCatalogSuccess: () => {
        throw new Error('EPERM: operation not permitted, rename aide-cli-models.json')
      },
      saveCatalogError: () => {
        throw new Error('EPERM: operation not permitted, rename aide-cli-models.json')
      },
      now: () => 2_000 + MODEL_UPDATE_CHECK_INTERVAL_MS,
      log: (kind, data, level) => logs.push({ kind, data, level }),
      initCatalogStore: () => {}
    })

    await flushMicrotasks()

    // Success path: refreshCliModels and checkAutoEnabledCliModels resolve without rejecting
    logs.length = 0
    discoveryMode = 'ok'
    const successResults = await checkAutoEnabledCliModels({ force: true })
    expect(successResults).toHaveLength(1)
    expect(successResults[0].ok).toBe(false)
    expect(successResults[0].error).toContain('EPERM')
    expect(successResults[0].entry?.models).toEqual([{ id: 'gpt-6.3-astra' }])
    expect(logs).toContainEqual({
      kind: 'cli-models-catalog-save-failed',
      data: {
        cliId: 'codex',
        phase: 'success',
        error: 'EPERM: operation not permitted, rename aide-cli-models.json'
      },
      level: 'warn'
    })

    // Error path: saveCatalogError throwing synchronously is caught, logged as warn, and preserves discovery error
    logs.length = 0
    discoveryMode = 'error'
    const errorResults = await checkAutoEnabledCliModels({ force: true })
    expect(errorResults).toHaveLength(1)
    expect(errorResults[0].ok).toBe(false)
    expect(errorResults[0].error).toBe('Temporary discovery timeout')
    expect(logs).toContainEqual({
      kind: 'cli-models-catalog-save-failed',
      data: {
        cliId: 'codex',
        phase: 'error',
        error: 'EPERM: operation not permitted, rename aide-cli-models.json'
      },
      level: 'warn'
    })
    expect(logs).toContainEqual({
      kind: 'cli-models-refresh-failed',
      data: {
        cliId: 'codex',
        error: 'Temporary discovery timeout'
      },
      level: 'warn'
    })
  })
})
