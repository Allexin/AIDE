import type { SkillInfo, SkillScope, SkillsScanResult } from '../../../../shared/skillsTypes'

export const SKILLS_FOCUS_REFRESH_MS = 60_000
export const DEFAULT_STALE_DAYS = 90
export const MAX_STALE_DAYS = 3650

export interface IdleScheduleEnv {
  requestIdleCallback?: (cb: () => void) => number
  cancelIdleCallback?: (handle: number) => void
}

export interface LatestScanRunner<T> {
  run: () => Promise<T | null>
  dispose: () => void
}

export interface CliToolOption {
  id: string
  name: string
  disabledInProject?: boolean
}

export function shouldShowStaleSkillsSensor(result: SkillsScanResult | null): boolean {
  return Boolean(result && result.staleDays > 0 && result.staleCount > 0)
}

export function formatStaleSkillsLabel(staleCount: number): string {
  return `⚠ ${staleCount} stale ${staleCount === 1 ? 'skill' : 'skills'}`
}

export function formatStaleSkillsTooltip(staleCount: number, staleDays: number): string {
  const nounVerb = staleCount === 1 ? 'skill has' : 'skills have'
  return `${staleCount} ${nounVerb} not been updated in over ${staleDays} days. Click to review.`
}

export function shouldRefreshSkillsOnFocus(
  lastScanAt: number,
  nowMs: number,
  minIntervalMs = SKILLS_FOCUS_REFRESH_MS
): boolean {
  return lastScanAt > 0 && nowMs - lastScanAt >= minIntervalMs
}

/**
 * Schedule non-blocking background work after initial render using
 * requestIdleCallback when available, with a Promise microtask fallback.
 * Returns a cancellation callback safe to invoke on unmount.
 */
export function scheduleIdleScan(task: () => void, env?: IdleScheduleEnv): () => void {
  const target: IdleScheduleEnv =
    env ?? (typeof window !== 'undefined' ? (window as unknown as IdleScheduleEnv) : {})

  let cancelled = false
  if (typeof target.requestIdleCallback === 'function') {
    const handle = target.requestIdleCallback(() => {
      if (!cancelled) task()
    })
    return () => {
      cancelled = true
      if (typeof target.cancelIdleCallback === 'function') {
        target.cancelIdleCallback(handle)
      }
    }
  }

  void Promise.resolve().then(() => {
    if (!cancelled) task()
  })
  return () => {
    cancelled = true
  }
}

/**
 * Guard async scan state updates with a monotonic generation counter so an
 * older in-flight scan response can never overwrite a newer refresh.
 */
export function createLatestScanRunner<T>(
  scan: () => Promise<T>,
  onResult: (result: T) => void,
  onError?: (err: unknown) => void
): LatestScanRunner<T> {
  let generation = 0
  let disposed = false

  return {
    async run(): Promise<T | null> {
      if (disposed) return null
      const gen = ++generation
      try {
        const result = await scan()
        if (disposed || gen !== generation) return null
        onResult(result)
        return result
      } catch (err) {
        if (!disposed && gen === generation && onError) {
          onError(err)
        }
        return null
      }
    },
    dispose(): void {
      disposed = true
      generation++
    }
  }
}

export function formatSkillScopes(scopes: readonly SkillScope[]): string {
  const labels = scopes.map((scope) => (scope === 'project' ? 'Project' : 'Global'))
  return labels.length > 0 ? labels.join(' + ') : 'Unknown'
}

/**
 * Reconcile checkbox selection across skill scan refreshes:
 * - Newly discovered skills are checked iff they are stale.
 * - Skills that remain in the same stale/up-to-date bucket preserve the user's
 *   manual checkbox choice.
 * - Skills transitioning from stale to up-to-date (e.g. after "Mark up to date"
 *   or raising staleDays) are unchecked so they are not silently included.
 * - Skills transitioning from up-to-date to stale (e.g. after lowering staleDays)
 *   are checked by default.
 * - Removed skills are dropped.
 */
export function reconcileSkillSelection(
  prevSelected: ReadonlySet<string>,
  prevStaleByPath: ReadonlyMap<string, boolean>,
  nextSkills: readonly SkillInfo[]
): { selected: Set<string>; staleByPath: Map<string, boolean> } {
  const selected = new Set<string>()
  const staleByPath = new Map<string, boolean>()

  for (const skill of nextSkills) {
    staleByPath.set(skill.realPath, skill.isStale)
    const prevWasStale = prevStaleByPath.get(skill.realPath)
    if (prevWasStale === undefined) {
      if (skill.isStale) selected.add(skill.realPath)
    } else if (prevWasStale === skill.isStale) {
      if (prevSelected.has(skill.realPath)) selected.add(skill.realPath)
    } else if (skill.isStale) {
      selected.add(skill.realPath)
    }
  }

  return { selected, staleByPath }
}

export function resolveReviewCliTools(
  allTools: readonly CliToolOption[],
  activatedIds: readonly string[],
  defaultToolId: string | null
): { tools: CliToolOption[]; defaultIndex: number } {
  const activatedSet = new Set(activatedIds)
  const tools = allTools.filter((tool) => activatedSet.has(tool.id) && !tool.disabledInProject)
  if (tools.length === 0) return { tools: [], defaultIndex: 0 }

  if (defaultToolId) {
    const idx = tools.findIndex((tool) => tool.id === defaultToolId)
    if (idx >= 0) return { tools, defaultIndex: idx }
  }
  return { tools, defaultIndex: 0 }
}

export function parseStaleDaysInput(raw: string, fallback = DEFAULT_STALE_DAYS): number {
  const trimmed = raw.trim()
  if (trimmed === '') return fallback
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.min(MAX_STALE_DAYS, Math.floor(parsed))
}
