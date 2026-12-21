import { describe, expect, it, vi } from 'vitest'
import type { SkillInfo, SkillsScanResult } from '../../../../shared/skillsTypes'
import {
  SKILLS_FOCUS_REFRESH_MS,
  createLatestScanRunner,
  formatSkillScopes,
  formatStaleSkillsLabel,
  formatStaleSkillsTooltip,
  parseStaleDaysInput,
  reconcileSkillSelection,
  resolveReviewCliTools,
  scheduleIdleScan,
  shouldRefreshSkillsOnFocus,
  shouldShowStaleSkillsSensor
} from './staleSkillsLogic'

function makeSkill(overrides: Partial<SkillInfo> & { realPath: string; name: string }): SkillInfo {
  return {
    scopes: ['project'],
    sources: ['Shared (.agents)'],
    mtimeMs: 1_700_000_000_000,
    ageDays: 100,
    isStale: true,
    ...overrides
  }
}

function makeScanResult(overrides: Partial<SkillsScanResult> = {}): SkillsScanResult {
  return {
    skills: [],
    staleCount: 0,
    staleDays: 90,
    scannedAt: 1_700_000_000_000,
    ...overrides
  }
}

describe('shouldShowStaleSkillsSensor', () => {
  it('hides when scan result is null, disabled (staleDays=0), or staleCount is 0', () => {
    expect(shouldShowStaleSkillsSensor(null)).toBe(false)
    expect(shouldShowStaleSkillsSensor(makeScanResult({ staleDays: 0, staleCount: 2 }))).toBe(false)
    expect(shouldShowStaleSkillsSensor(makeScanResult({ staleDays: 90, staleCount: 0 }))).toBe(false)
  })

  it('shows only when staleDays > 0 and staleCount > 0', () => {
    expect(shouldShowStaleSkillsSensor(makeScanResult({ staleDays: 90, staleCount: 1 }))).toBe(true)
    expect(shouldShowStaleSkillsSensor(makeScanResult({ staleDays: 30, staleCount: 4 }))).toBe(true)
  })
})

describe('formatStaleSkillsLabel & formatStaleSkillsTooltip', () => {
  it('formats singular and plural labels and tooltips in English', () => {
    expect(formatStaleSkillsLabel(1)).toBe('⚠ 1 stale skill')
    expect(formatStaleSkillsLabel(3)).toBe('⚠ 3 stale skills')
    expect(formatStaleSkillsTooltip(1, 90)).toBe(
      '1 skill has not been updated in over 90 days. Click to review.'
    )
    expect(formatStaleSkillsTooltip(5, 30)).toBe(
      '5 skills have not been updated in over 30 days. Click to review.'
    )
  })
})

describe('shouldRefreshSkillsOnFocus', () => {
  it('does not refresh before an initial scan has occurred', () => {
    expect(shouldRefreshSkillsOnFocus(0, 1_000_000)).toBe(false)
  })

  it('throttles focus refresh by 60,000 ms using timestamp comparison', () => {
    const start = 1_700_000_000_000
    expect(shouldRefreshSkillsOnFocus(start, start + SKILLS_FOCUS_REFRESH_MS - 1)).toBe(false)
    expect(shouldRefreshSkillsOnFocus(start, start + SKILLS_FOCUS_REFRESH_MS)).toBe(true)
    expect(shouldRefreshSkillsOnFocus(start, start + SKILLS_FOCUS_REFRESH_MS + 5_000)).toBe(true)
  })
})

describe('scheduleIdleScan', () => {
  it('uses requestIdleCallback when available and cancels it on cleanup', () => {
    const callbacks: Array<() => void> = []
    const cancelIdleCallback = vi.fn()
    const requestIdleCallback = vi.fn((cb: () => void) => {
      callbacks.push(cb)
      return 42
    })
    const task = vi.fn()

    const cancel = scheduleIdleScan(task, { requestIdleCallback, cancelIdleCallback })
    expect(requestIdleCallback).toHaveBeenCalledTimes(1)
    expect(task).not.toHaveBeenCalled()

    cancel()
    expect(cancelIdleCallback).toHaveBeenCalledWith(42)

    // Even if an idle callback fires late, cancellation prevents running the task
    callbacks[0]?.()
    expect(task).not.toHaveBeenCalled()
  })

  it('runs the idle callback when not cancelled', () => {
    const callbacks: Array<() => void> = []
    const requestIdleCallback = vi.fn((cb: () => void) => {
      callbacks.push(cb)
      return 7
    })
    const task = vi.fn()

    scheduleIdleScan(task, { requestIdleCallback })
    callbacks[0]?.()
    expect(task).toHaveBeenCalledTimes(1)
  })

  it('falls back to Promise microtask when requestIdleCallback is unavailable and respects cancel', async () => {
    const task1 = vi.fn()
    scheduleIdleScan(task1, {})
    expect(task1).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(task1).toHaveBeenCalledTimes(1)

    const task2 = vi.fn()
    const cancel = scheduleIdleScan(task2, {})
    cancel()
    await Promise.resolve()
    expect(task2).not.toHaveBeenCalled()
  })
})

describe('createLatestScanRunner', () => {
  it('prevents an older slow scan response from overwriting a newer scan result', async () => {
    const resolvers: Array<(value: SkillsScanResult) => void> = []
    const scan = vi.fn(
      () =>
        new Promise<SkillsScanResult>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const received: SkillsScanResult[] = []
    const runner = createLatestScanRunner(scan, (res) => received.push(res))

    const firstPromise = runner.run()
    const secondPromise = runner.run()

    const newerResult = makeScanResult({ staleCount: 0, scannedAt: 2000 })
    const olderResult = makeScanResult({ staleCount: 3, scannedAt: 1000 })

    // Second scan resolves first
    resolvers[1](newerResult)
    expect(await secondPromise).toEqual(newerResult)

    // First (older) scan resolves later — must be discarded
    resolvers[0](olderResult)
    expect(await firstPromise).toBeNull()

    expect(received).toEqual([newerResult])
  })

  it('ignores responses arriving after dispose', async () => {
    let resolveScan!: (value: SkillsScanResult) => void
    const scan = vi.fn(
      () =>
        new Promise<SkillsScanResult>((resolve) => {
          resolveScan = resolve
        })
    )
    const onResult = vi.fn()
    const runner = createLatestScanRunner(scan, onResult)

    const pending = runner.run()
    runner.dispose()
    resolveScan(makeScanResult({ staleCount: 1 }))

    expect(await pending).toBeNull()
    expect(onResult).not.toHaveBeenCalled()
  })
})

describe('reconcileSkillSelection', () => {
  it('checks all stale skills and unchecks up-to-date skills on initial load', () => {
    const skills = [
      makeSkill({ realPath: '/a/SKILL.md', name: 'a', isStale: true }),
      makeSkill({ realPath: '/b/SKILL.md', name: 'b', isStale: false })
    ]
    const state = reconcileSkillSelection(new Set(), new Map(), skills)
    expect([...state.selected]).toEqual(['/a/SKILL.md'])
  })

  it('preserves manual checkbox choices across refreshes when stale state is unchanged', () => {
    const skills = [
      makeSkill({ realPath: '/a/SKILL.md', name: 'a', isStale: true }),
      makeSkill({ realPath: '/b/SKILL.md', name: 'b', isStale: true }),
      makeSkill({ realPath: '/c/SKILL.md', name: 'c', isStale: false })
    ]
    const initial = reconcileSkillSelection(new Set(), new Map(), skills)

    // User manually unchecks stale skill A and manually checks up-to-date skill C
    const userSelected = new Set(initial.selected)
    userSelected.delete('/a/SKILL.md')
    userSelected.add('/c/SKILL.md')

    const afterRefresh = reconcileSkillSelection(userSelected, initial.staleByPath, skills)
    expect(afterRefresh.selected.has('/a/SKILL.md')).toBe(false)
    expect(afterRefresh.selected.has('/b/SKILL.md')).toBe(true)
    expect(afterRefresh.selected.has('/c/SKILL.md')).toBe(true)
  })

  it('unchecks a skill that moves from stale to up-to-date and checks newly stale skills', () => {
    const before = [
      makeSkill({ realPath: '/a/SKILL.md', name: 'a', isStale: true }),
      makeSkill({ realPath: '/b/SKILL.md', name: 'b', isStale: false }),
      makeSkill({ realPath: '/removed/SKILL.md', name: 'removed', isStale: true })
    ]
    const initial = reconcileSkillSelection(new Set(), new Map(), before)

    const after = [
      // A was marked up to date
      makeSkill({ realPath: '/a/SKILL.md', name: 'a', isStale: false }),
      // B became stale (e.g. threshold lowered)
      makeSkill({ realPath: '/b/SKILL.md', name: 'b', isStale: true }),
      // D is newly discovered and stale
      makeSkill({ realPath: '/d/SKILL.md', name: 'd', isStale: true })
    ]
    const next = reconcileSkillSelection(initial.selected, initial.staleByPath, after)
    expect(next.selected.has('/a/SKILL.md')).toBe(false)
    expect(next.selected.has('/b/SKILL.md')).toBe(true)
    expect(next.selected.has('/d/SKILL.md')).toBe(true)
    expect(next.selected.has('/removed/SKILL.md')).toBe(false)
  })
})

describe('resolveReviewCliTools', () => {
  const all = [
    { id: 'claude-code', name: 'Claude Code' },
    { id: 'codex', name: 'Codex' },
    { id: 'open-code', name: 'OpenCode' }
  ]

  it('filters to activated tools and picks the default tool index', () => {
    const resolved = resolveReviewCliTools(all, ['claude-code', 'open-code'], 'open-code')
    expect(resolved.tools).toEqual([
      { id: 'claude-code', name: 'Claude Code' },
      { id: 'open-code', name: 'OpenCode' }
    ])
    expect(resolved.defaultIndex).toBe(1)
  })

  it('returns empty list when no tools are activated', () => {
    expect(resolveReviewCliTools(all, [], 'claude-code')).toEqual({ tools: [], defaultIndex: 0 })
  })
})

describe('formatSkillScopes & parseStaleDaysInput', () => {
  it('formats scope combinations cleanly', () => {
    expect(formatSkillScopes(['project'])).toBe('Project')
    expect(formatSkillScopes(['global'])).toBe('Global')
    expect(formatSkillScopes(['project', 'global'])).toBe('Project + Global')
  })

  it('parses, floors, clamps, and falls back for staleDays input', () => {
    expect(parseStaleDaysInput('0', 90)).toBe(0)
    expect(parseStaleDaysInput('45', 90)).toBe(45)
    expect(parseStaleDaysInput('45.9', 90)).toBe(45)
    expect(parseStaleDaysInput('99999', 90)).toBe(3650)
    expect(parseStaleDaysInput('-10', 90)).toBe(90)
    expect(parseStaleDaysInput('', 90)).toBe(90)
    expect(parseStaleDaysInput('abc', 30)).toBe(30)
  })
})
