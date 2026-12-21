import { describe, expect, it } from 'vitest'
import {
  activePersistentShift,
  DEFAULT_PERSISTENT_MAX_TURNS,
  formatDecisionShiftMeta,
  formatPlanPersistentStatus,
  formatPlanProgress,
  formatShiftResetReason,
  planProgress,
  planProgressPercent,
  SHIFT_RESET_LABELS,
  type OrchestratorShiftState
} from './plan'

function shift(overrides: Partial<OrchestratorShiftState> = {}): OrchestratorShiftState {
  return {
    shiftId: 2,
    sessionId: 'sess-2',
    cli: 'claude-code',
    model: null,
    effort: null,
    accountId: null,
    accountSwitchAt: null,
    planRevision: 3,
    configHash: 'cfg',
    specHash: null,
    phase: null,
    turns: 3,
    startedAt: '2026-12-21T10:00:00.000Z',
    lastUsedAt: '2026-12-21T10:05:00.000Z',
    inFlight: null,
    endedReason: null,
    ...overrides
  }
}

describe('formatShiftResetReason', () => {
  it('formats known reset reasons into human-readable English', () => {
    expect(formatShiftResetReason('plan_revision_changed')).toBe('plan revision changed')
    expect(formatShiftResetReason('idle_ttl_expired')).toBe('idle TTL expired')
    expect(formatShiftResetReason('in_flight_recovery')).toBe('in-flight recovery')
    expect(formatShiftResetReason('max_turns')).toBe('max turns reached')
    expect(formatShiftResetReason('account_unreliable')).toBe('account check unreliable')
    expect(formatShiftResetReason('prompt_too_large')).toBe('prompt too large')
    expect(SHIFT_RESET_LABELS.milestone).toBe('milestone reached')
    expect(formatShiftResetReason('milestone')).toBe('milestone reached')
  })

  it('falls back to replacing underscores with spaces for unknown codes', () => {
    expect(formatShiftResetReason('custom_reset_reason')).toBe('custom reset reason')
  })
})

describe('formatDecisionShiftMeta', () => {
  it('returns null when shift metadata is absent (stateless calls)', () => {
    expect(formatDecisionShiftMeta(null)).toBeNull()
    expect(formatDecisionShiftMeta(undefined)).toBeNull()
    expect(formatDecisionShiftMeta({})).toBeNull()
  })

  it('formats fresh, resumed, and reset shift metadata concisely in English', () => {
    expect(formatDecisionShiftMeta({ shiftId: 1, turn: 1, resumed: false })).toBe('shift #1 · turn 1')
    expect(formatDecisionShiftMeta({ shiftId: 2, turn: 3, resumed: true })).toBe('shift #2 · turn 3 (resumed)')
    expect(formatDecisionShiftMeta({ shiftId: 2, turn: 1, resumed: false, resetReason: 'plan_revision_changed' }))
      .toBe('shift #2 · turn 1 (reset: plan revision changed)')
    expect(formatDecisionShiftMeta({ shiftId: 4 })).toBe('shift #4')
  })
})

describe('activePersistentShift and formatPlanPersistentStatus', () => {
  const orch = (extra: Record<string, unknown> = {}) => ({ cli: 'claude-code', prompt: 'Check', ...extra })

  it('returns null for plans without persistent: true even if stale shift state exists', () => {
    const auto = { shift: shift() }
    expect(activePersistentShift({ orchestrator: orch() }, auto)).toBeNull()
    expect(activePersistentShift({ orchestrator: orch({ persistent: false }) }, auto)).toBeNull()
    expect(formatPlanPersistentStatus({ orchestrator: orch() }, auto)).toBeNull()
    expect(formatPlanPersistentStatus({ orchestrator: orch({ persistent: false }) }, auto)).toBeNull()
  })

  it('shows persistent without active shift when no session is alive', () => {
    const plan = { orchestrator: orch({ persistent: true }) }
    expect(activePersistentShift(plan, null)).toBeNull()
    expect(activePersistentShift(plan, { shift: null })).toBeNull()
    expect(activePersistentShift(plan, { shift: shift({ sessionId: null, inFlight: null, endedReason: 'checkpoint' }) })).toBeNull()
    expect(formatPlanPersistentStatus(plan, null)).toBe('persistent')
    expect(formatPlanPersistentStatus(plan, { shift: shift({ sessionId: null, inFlight: null }) })).toBe('persistent')
  })

  it('shows active shift id and turn counter against default or configured maxTurns', () => {
    const defaultPlan = { orchestrator: orch({ persistent: true }) }
    expect(activePersistentShift(defaultPlan, { shift: shift({ shiftId: 2, turns: 3 }) }))
      .toEqual({ shiftId: 2, turns: 3, maxTurns: DEFAULT_PERSISTENT_MAX_TURNS })
    expect(formatPlanPersistentStatus(defaultPlan, { shift: shift({ shiftId: 2, turns: 3 }) }))
      .toBe('persistent · shift #2 · 3/12 turns')

    const customPlan = { orchestrator: orch({ persistent: true, maxTurns: 6 }) }
    expect(formatPlanPersistentStatus(customPlan, { shift: shift({ shiftId: 1, turns: 2 }) }))
      .toBe('persistent · shift #1 · 2/6 turns')
  })

  it('treats an in-flight turn as an alive shift and marks resumed only when resuming a session', () => {
    const plan = { orchestrator: orch({ persistent: true, maxTurns: 8 }) }
    const freshInFlight = shift({ shiftId: 1, sessionId: null, turns: 1, inFlight: { decision: 1, startedAt: '2026-12-21T10:00:00.000Z' } })
    expect(activePersistentShift(plan, { shift: freshInFlight })).toEqual({ shiftId: 1, turns: 1, maxTurns: 8 })
    expect(formatPlanPersistentStatus(plan, { shift: freshInFlight })).toBe('persistent · shift #1 · 1/8 turns')

    const resumedInFlight = shift({ shiftId: 2, sessionId: 'sess-2', turns: 4, inFlight: { decision: 5, startedAt: '2026-12-21T10:10:00.000Z' } })
    expect(activePersistentShift(plan, { shift: resumedInFlight })).toEqual({ shiftId: 2, turns: 4, maxTurns: 8, resumed: true })
  })
})

describe('planProgress, formatPlanProgress, and planProgressPercent', () => {
  it('behaves identically to legacy progress when there are no milestones', () => {
    const progress = planProgress({
      tasks: [
        { id: 'a', title: 'A', status: 'done' },
        { id: 'b', title: 'B', status: 'pending' },
        { id: 'c', title: 'C', status: 'dropped' },
        { id: 'd', title: 'D', status: 'blocked', milestone: false }
      ]
    })
    expect(progress).toEqual({ done: 1, total: 3, milestones: 0 })
    expect(formatPlanProgress(progress)).toBe('1/3')
    expect(formatPlanProgress(progress, { compact: true })).toBe('1/3')
    expect(planProgressPercent(progress)).toBe(33)
  })

  it('excludes milestones from done/total and counts only open non-dropped non-done milestones', () => {
    const progress = planProgress({
      tasks: [
        { id: 'a', title: 'A', status: 'done' },
        { id: 'b', title: 'B', status: 'done' },
        { id: 'm1', title: 'Slice 2', status: 'pending', milestone: true },
        { id: 'm2', title: 'Slice 3', status: 'blocked', milestone: true },
        { id: 'm3', title: 'Dropped slice', status: 'dropped', milestone: true }
      ]
    })
    expect(progress).toEqual({ done: 2, total: 2, milestones: 2 })
    expect(formatPlanProgress(progress)).toBe('2/2 (+2 slices)')
    expect(formatPlanProgress(progress, { compact: true })).toBe('2/2 (+2)')
    expect(planProgressPercent(progress)).toBe(50)
  })

  it('uses singular slice label for 1 open milestone and handles empty plans safely', () => {
    const oneMilestone = { done: 1, total: 2, milestones: 1 }
    expect(formatPlanProgress(oneMilestone)).toBe('1/2 (+1 slice)')
    expect(formatPlanProgress(oneMilestone, { compact: true })).toBe('1/2 (+1)')
    expect(planProgressPercent(oneMilestone)).toBe(33)

    const empty = planProgress({ tasks: [] })
    expect(empty).toEqual({ done: 0, total: 0, milestones: 0 })
    expect(formatPlanProgress(empty)).toBe('0/0')
    expect(planProgressPercent(empty)).toBe(0)
  })

  it('caps progress at 99% when open milestones remain and preserves exact rounding without milestones', () => {
    // Rounding boundary: 199 / 200 = 99.5% -> Math.round gives 100, capped to 99 while a milestone is open.
    expect(planProgressPercent({ done: 199, total: 199, milestones: 1 })).toBe(99)
    expect(planProgressPercent({ done: 500, total: 500, milestones: 1 })).toBe(99)
    expect(planProgressPercent({ done: 0, total: 0, milestones: 1 })).toBe(0)

    // Without milestones, preserve exact Math.round(done * 100 / total).
    expect(planProgressPercent({ done: 199, total: 199, milestones: 0 })).toBe(100)
    expect(planProgressPercent({ done: 1, total: 1, milestones: 0 })).toBe(100)
    expect(planProgressPercent({ done: 2, total: 3, milestones: 0 })).toBe(67)
  })
})
