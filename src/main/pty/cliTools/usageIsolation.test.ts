import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storageMocks = vi.hoisted(() => ({
  getActiveAccount: vi.fn(() => 'acct-global-1'),
  getSubscriptionUsageCache: vi.fn(() => ({
    toolId: 'claude-code',
    accountId: 'acct-global-1',
    payload: {
      five_hour: { utilization: 42, resets_at: '2030-01-01T00:00:00Z' },
      seven_day: { utilization: 10, resets_at: '2030-01-07T00:00:00Z' },
      rate_limit: {
        primary_window: { used_percent: 42, limit_window_seconds: 5 * 3600 },
        secondary_window: { used_percent: 10, limit_window_seconds: 7 * 24 * 3600 }
      }
    },
    fetchedAtMs: Date.now(),
    source: 'aide'
  })),
  setSubscriptionUsageCache: vi.fn(),
  tryAcquireSubscriptionUsageRefresh: vi.fn(() => true),
  releaseSubscriptionUsageRefresh: vi.fn(),
  listAccounts: vi.fn(() => []),
  updateAccount: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  session: { fromPartition: vi.fn() }
}))

vi.mock('../../config/accountStorage', () => storageMocks)

import { claudeCodeTool } from './claudeCode'
import { codexTool } from './codex'
import { antigravityTool } from './antigravity'
import {
  getCachedAntigravityEmail,
  recordAntigravityEmail,
  recordAntigravityHookQuota
} from './antigravityUsage'
import { cursorAgentTool } from './cursorAgent'
import { qwenCodeTool } from './qwenCode'
import {
  ensureIsolationDirectories,
  resolveProjectIsolationContext,
  writeProjectIsolationFlag
} from '../../config/projectIsolation'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('CLI usage cache isolation (REQ-9)', () => {
  it('suppresses global SQLite/host usage cache access and reads strictly from project usageCacheDir when isolated', async () => {
    const isolatedProj = makeTempDir('aide-usage-iso-')
    writeProjectIsolationFlag(isolatedProj, true)
    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })
    ensureIsolationDirectories(ctx)

    // With empty isolated-home and empty usageCacheDir, none of the CLIs touch global SQLite
    // or leak host usage data into the isolated project.
    expect(await claudeCodeTool.getUsageInfo!(60_000, ctx)).toBeNull()
    expect(await codexTool.getUsageInfo!(60_000, ctx)).toBeNull()
    expect(await antigravityTool.getUsageInfo!(60_000, ctx)).toBeNull()
    expect(await cursorAgentTool.getUsageInfo!(60_000, ctx)).toBeNull()
    const qwenEmpty = await qwenCodeTool.getUsageInfo!(60_000, ctx)
    expect(qwenEmpty?.summary).toMatch(/^~0/)

    expect(storageMocks.getActiveAccount).not.toHaveBeenCalled()
    expect(storageMocks.getSubscriptionUsageCache).not.toHaveBeenCalled()
    expect(storageMocks.setSubscriptionUsageCache).not.toHaveBeenCalled()
    expect(storageMocks.tryAcquireSubscriptionUsageRefresh).not.toHaveBeenCalled()

    // Populating project-local caches under ctx.usageCacheDir serves isolated usage locally
    const now = Date.now()
    writeFileSync(
      join(ctx.usageCacheDir, 'claude-usage.json'),
      JSON.stringify({
        updatedAt: now,
        session: { percent: 25, resets: 'soon' },
        week: { percent: 12, resets: 'next week' }
      }),
      'utf8'
    )
    const claudeLocal = await claudeCodeTool.getUsageInfo!(60_000, ctx)
    expect(claudeLocal?.summary).toBe('25% / 12%')
    expect(storageMocks.setSubscriptionUsageCache).not.toHaveBeenCalled()

    writeFileSync(
      join(ctx.usageCacheDir, 'codex-usage.json'),
      JSON.stringify({
        rateLimits: {
          primary: { used_percent: 33, window_minutes: 300 },
          secondary: { used_percent: 15, window_minutes: 10080 }
        },
        sourceFile: 'local.jsonl',
        sourceMtime: now,
        observedAt: now,
        fetchedAt: now
      }),
      'utf8'
    )
    const codexLocal = await codexTool.getUsageInfo!(60_000, ctx)
    expect(codexLocal?.summary).toBe('33% / 15%')

    writeFileSync(
      join(ctx.usageCacheDir, 'antigravity-usage.json'),
      JSON.stringify({
        fetchedAt: now,
        buckets: [{ id: 'b1', name: 'Pro', remainingFraction: 0.8 }]
      }),
      'utf8'
    )
    const agyLocal = await antigravityTool.getUsageInfo!(60_000, ctx)
    expect(agyLocal).not.toBeNull()

    writeFileSync(
      join(ctx.usageCacheDir, 'cursor-agent-usage.json'),
      JSON.stringify({
        fetchedAt: now,
        account: null,
        summary: '18%',
        tooltip: 'Isolated Cursor usage',
        level: 'normal',
        hasLimit: true
      }),
      'utf8'
    )
    const cursorLocal = await cursorAgentTool.getUsageInfo!(60_000, ctx)
    expect(cursorLocal?.summary).toBe('18%')

    // Qwen writes its daily estimate cache inside ctx.usageCacheDir when isolated chats exist
    const qwenChatsDir = join(ctx.homeDir, '.qwen', 'projects', 'iso-slug', 'chats')
    mkdirSync(qwenChatsDir, { recursive: true })
    const today = new Date().toISOString().slice(0, 10)
    writeFileSync(
      join(qwenChatsDir, 'chat1.jsonl'),
      JSON.stringify({ type: 'assistant', timestamp: `${today}T01:00:00Z` }) + '\n',
      'utf8'
    )
    const qwenLocal = await qwenCodeTool.getUsageInfo!(60_000, ctx)
    expect(qwenLocal?.summary).toMatch(/^~1/)
    expect(existsSync(join(ctx.usageCacheDir, 'qwen-usage.json'))).toBe(true)

    // Still zero global SQLite calls throughout
    expect(storageMocks.getActiveAccount).not.toHaveBeenCalled()
    expect(storageMocks.getSubscriptionUsageCache).not.toHaveBeenCalled()
    expect(storageMocks.setSubscriptionUsageCache).not.toHaveBeenCalled()
  })

  it('routes Antigravity live hook email & quota updates to project usageCacheDir without polluting global cache', async () => {
    const isolatedProj = makeTempDir('aide-agy-hook-iso-')
    writeProjectIsolationFlag(isolatedProj, true)
    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })
    ensureIsolationDirectories(ctx)

    const beforeGlobalEmail = getCachedAntigravityEmail()
    recordAntigravityEmail('isolated-only@example.com', ctx)
    recordAntigravityHookQuota(
      { pro: { remaining_fraction: 0.65 } },
      'IsolatedTier',
      'isolated-only@example.com',
      ctx
    )

    expect(existsSync(join(ctx.usageCacheDir, 'antigravity-usage.json'))).toBe(true)
    const agyLocal = await antigravityTool.getUsageInfo!(60_000, ctx)
    expect(agyLocal?.summary).toBe('35%')
    expect(agyLocal?.tooltip).toContain('IsolatedTier')
    // Global memory/disk email was not overwritten by the isolated project's email
    expect(getCachedAntigravityEmail()).toBe(beforeGlobalEmail)
  })
})
