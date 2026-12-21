import { describe, expect, it } from 'vitest'
import type { AutopilotState, JournalEntry, PlanFile, PlanSnapshot } from '../../../../shared/plan'
import { decisionShiftMetaFromSnapshot } from './PlanView'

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
