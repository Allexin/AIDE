import { describe, expect, it } from 'vitest'
import type { AutopilotState, JournalEntry, PlanFile, PlanSnapshot } from '../../../../shared/plan'
import { canActivatePlanState, decisionShiftMetaFromSnapshot, planNeedsAttention, planSensorTitle, taskRowVisual } from './PlanView'

function makePlan(persistent?: boolean): PlanFile {
  return {
    id: 'demo',
    title: 'Demo plan',
    state: 'approved',
    revision: 2,
    orchestrator: { cli: 'claude-code', prompt: 'Check', ...(persistent !== undefined ? { persistent } : {}) },
    tasks: [{ id: 't1', title: 'Task 1', status: 'pending' }],
    followups: []
  }
}

function makeSnapshot(journal: JournalEntry[], autopilot: AutopilotState | null = null, persistent = true): PlanSnapshot {
  const plan = makePlan(persistent)
  return {
    plans: [{ id: plan.id, file: 'aide/plans/demo.json', plan, error: null }],
    activeId: plan.id,
    autopilot,
    journal
  }
}

describe('decisionShiftMetaFromSnapshot', () => {
  it('returns null when snapshot is absent, for another plan, or for stateless decisions', () => {
    expect(decisionShiftMetaFromSnapshot(null, 'demo', 1)).toBeNull()
    const stateless = makeSnapshot([
      { kind: 'decision', at: '2026-12-21T10:00:00.000Z', startedAt: '2026-12-21T09:59:50.000Z', decision: 1, task: 't1', verdict: 'next', reason: 'Start', costUsd: 0.01 }
    ], null, false)
    expect(decisionShiftMetaFromSnapshot(stateless, 'demo', 1)).toBeNull()
    expect(decisionShiftMetaFromSnapshot(stateless, 'other', 1)).toBeNull()
  })

  it('keeps individual numbered decisions separate with their own shift metadata', () => {
    const snap = makeSnapshot([
      { kind: 'decision', at: '2026-12-21T10:00:00.000Z', startedAt: '2026-12-21T09:59:50.000Z', decision: 1, task: 't1', verdict: 'next', reason: 'First', costUsd: 0.01, shiftId: 1, turn: 1, resumed: false },
      { kind: 'decision', at: '2026-12-21T10:05:00.000Z', startedAt: '2026-12-21T10:04:50.000Z', decision: 2, task: 't1', verdict: 'answer', reason: 'Retry', costUsd: 0.01, shiftId: 1, turn: 2, resumed: true },
      { kind: 'decision', at: '2026-12-21T10:15:00.000Z', startedAt: '2026-12-21T10:14:50.000Z', decision: 3, task: 't1', verdict: 'next', reason: 'After edit', costUsd: 0.01, shiftId: 2, turn: 1, resumed: false, resetReason: 'plan_revision_changed' }
    ])
    expect(decisionShiftMetaFromSnapshot(snap, 'demo', 1)).toBe('shift #1 · turn 1')
    expect(decisionShiftMetaFromSnapshot(snap, 'demo', 2)).toBe('shift #1 · turn 2 (resumed)')
    expect(decisionShiftMetaFromSnapshot(snap, 'demo', 3)).toBe('shift #2 · turn 1 (reset: plan revision changed)')
    expect(decisionShiftMetaFromSnapshot(snap, 'demo', 99)).toBeNull()
  })

  it('resolves live shift metadata from inFlight autopilot state before the decision is journaled', () => {
    const baseAuto: AutopilotState = {
      planId: 'demo',
      status: 'deciding',
      task: null,
      runId: null,
      lastCommits: {},
      unreviewed: 0,
      attention: null,
      pending: null,
      decisions: 4,
      lastEventId: 1,
      updatedAt: '2026-12-21T10:20:00.000Z',
      shift: {
        shiftId: 2,
        sessionId: 'sess-2',
        cli: 'claude-code',
        model: null,
        effort: null,
        accountId: null,
        accountSwitchAt: null,
        planRevision: 2,
        configHash: 'cfg',
        specHash: null,
        phase: null,
        turns: 3,
        startedAt: '2026-12-21T10:15:00.000Z',
        lastUsedAt: '2026-12-21T10:20:00.000Z',
        inFlight: { decision: 4, startedAt: '2026-12-21T10:20:00.000Z' },
        endedReason: null
      }
    }
    expect(decisionShiftMetaFromSnapshot(makeSnapshot([], baseAuto), 'demo', 4)).toBe('shift #2 · turn 3 (resumed)')

    const freshInFlight: AutopilotState = {
      ...baseAuto,
      decisions: 1,
      shift: { ...baseAuto.shift!, shiftId: 1, sessionId: null, turns: 1, inFlight: { decision: 1, startedAt: '2026-12-21T10:00:00.000Z' } }
    }
    expect(decisionShiftMetaFromSnapshot(makeSnapshot([], freshInFlight), 'demo', 1)).toBe('shift #1 · turn 1')
  })
})

describe('milestone Desktop UI helpers', () => {
  it('treats milestone attention as non-quiet', () => {
    expect(planNeedsAttention({ kind: 'milestone', reason: 'Expand slice 2', task: 'm2', at: '2026-12-21T10:00:00.000Z' })).toBe(true)
    expect(planNeedsAttention({ kind: 'paused', reason: 'Paused', at: '2026-12-21T10:00:00.000Z' })).toBe(false)
    expect(planNeedsAttention({ kind: 'finished', reason: 'Done', at: '2026-12-21T10:00:00.000Z' })).toBe(false)
  })

  it('includes open milestone count in PlanSensor tooltip only when milestones > 0', () => {
    expect(planSensorTitle('Demo plan', 0, 'running')).toBe('Plan: Demo plan — Running')
    expect(planSensorTitle('Demo plan', 1, 'held')).toBe('Plan: Demo plan · 1 open slice — Held')
    expect(planSensorTitle('Demo plan', 2, 'idle')).toBe('Plan: Demo plan · 2 open slices — Autopilot off')
    expect(planSensorTitle('Demo plan', 1)).toBe('Plan: Demo plan · 1 open slice')
  })

  it('renders pending milestones with ◇ in #9cdcfe and slice expansion hint while preserving dropped/blocked icons', () => {
    expect(taskRowVisual({ status: 'pending', milestone: true }, false)).toEqual({
      icon: '◇',
      color: '#9cdcfe',
      emptyHint: 'Milestone: unexpanded slice — expand with plan_edit (split) when ready.'
    })
    expect(taskRowVisual({ status: 'blocked', milestone: true }, false)).toEqual({
      icon: '!',
      color: '#f48771',
      emptyHint: 'Milestone: unexpanded slice — expand with plan_edit (split) when ready.'
    })
    expect(taskRowVisual({ status: 'dropped', milestone: true }, false)).toEqual({
      icon: '–',
      color: '#666',
      emptyHint: 'Milestone: unexpanded slice — expand with plan_edit (split) when ready.'
    })
    expect(taskRowVisual({ status: 'pending' }, false)).toEqual({
      icon: '○',
      color: '#666',
      emptyHint: 'Not started yet.'
    })
  })

  it('allows Activate and Run plan on both approved plans and legacy draft plans, rejecting done and dropped', () => {
    expect(canActivatePlanState('approved')).toBe(true)
    expect(canActivatePlanState('draft')).toBe(true)
    expect(canActivatePlanState('done')).toBe(false)
    expect(canActivatePlanState('dropped')).toBe(false)
    expect(canActivatePlanState(null)).toBe(false)
    expect(canActivatePlanState(undefined)).toBe(false)
  })
})
