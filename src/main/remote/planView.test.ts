import { describe, expect, it } from 'vitest'
import type { AutopilotState, JournalEntry, PlanFile, PlanSnapshot } from '../../shared/plan'
import { buildRemotePlanView, type RemotePlanView } from './planView'

function makePlan(orchestrator: PlanFile['orchestrator'] = { cli: 'claude-code', prompt: 'Check' }): PlanFile {
  return {
    id: 'p1',
    title: 'Plan One',
    state: 'approved',
    revision: 1,
    orchestrator,
    tasks: [{ id: 't1', title: 'First task', status: 'pending' }],
    followups: []
  }
}

function makeAutopilot(overrides: Partial<AutopilotState> = {}): AutopilotState {
  return {
    planId: 'p1',
    status: 'running',
    task: 't1',
    runId: 'run-1',
    lastCommits: {},
    unreviewed: 0,
    attention: null,
    pending: null,
    decisions: 2,
    lastEventId: 3,
    updatedAt: '2026-12-21T10:05:00.000Z',
    ...overrides
  }
}

describe('buildRemotePlanView persistent shift metadata', () => {
  it('omits persistent, shift, and decision shift fields for plans without persistent: true', () => {
    const plan = makePlan({ cli: 'claude-code', prompt: 'Check' })
    const journal: JournalEntry[] = [
      { kind: 'decision', at: '2026-12-21T10:00:00.000Z', startedAt: '2026-12-21T09:59:50.000Z', decision: 1, task: 't1', verdict: 'next', reason: 'Go', costUsd: 0.01 }
    ]
    const snapshot: PlanSnapshot = {
      plans: [{ id: plan.id, file: 'aide/plans/p1.json', plan, error: null }],
      activeId: plan.id,
      autopilot: makeAutopilot(),
      journal
    }
    const view = buildRemotePlanView(snapshot) as RemotePlanView
    expect(view.active).not.toBeNull()
    expect('persistent' in view.active!).toBe(false)
    expect('shift' in view.active!).toBe(false)
    const item = view.active!.tasks[0].history[0]
    expect(item.kind).toBe('decision')
    expect('shiftId' in item).toBe(false)
    expect('turn' in item).toBe(false)
    expect('resumed' in item).toBe(false)
    expect('resetReason' in item).toBe(false)
  })

  it('includes persistent flag, active shift summary, and separate per-decision shift metadata', () => {
    const plan = makePlan({ cli: 'claude-code', prompt: 'Check', persistent: true, maxTurns: 10 })
    const journal: JournalEntry[] = [
      { kind: 'decision', at: '2026-12-21T10:00:00.000Z', startedAt: '2026-12-21T09:59:50.000Z', decision: 1, task: 't1', verdict: 'next', reason: 'Fresh', costUsd: 0.01, shiftId: 1, turn: 1, resumed: false },
      { kind: 'decision', at: '2026-12-21T10:02:00.000Z', startedAt: '2026-12-21T10:01:50.000Z', decision: 2, task: 't1', verdict: 'answer', reason: 'Fix import', costUsd: 0.01, shiftId: 1, turn: 2, resumed: true, escalation: { runId: 'run-1', id: 'e1', kind: 'step', node: 'implement', action: 'retry', text: 'Use src/a.ts' } },
      { kind: 'decision', at: '2026-12-21T10:10:00.000Z', startedAt: '2026-12-21T10:09:50.000Z', decision: 3, task: 't1', verdict: 'next', reason: 'After edit', costUsd: 0.02, shiftId: 2, turn: 1, resumed: false, resetReason: 'plan_revision_changed' }
    ]
    const auto = makeAutopilot({
      decisions: 3,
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
        startedAt: '2026-12-21T10:10:00.000Z',
        lastUsedAt: '2026-12-21T10:12:00.000Z',
        inFlight: null,
        endedReason: null
      }
    })
    const snapshot: PlanSnapshot = {
      plans: [{ id: plan.id, file: 'aide/plans/p1.json', plan, error: null }],
      activeId: plan.id,
      autopilot: auto,
      journal
    }
    const view = buildRemotePlanView(snapshot) as RemotePlanView
    expect(view.active?.persistent).toBe(true)
    expect(view.active?.shift).toEqual({ shiftId: 2, turns: 3, maxTurns: 10 })
    const history = view.active!.tasks[0].history
    expect(history).toHaveLength(3)
    expect(history[0]).toMatchObject({ kind: 'decision', decision: 1, shiftId: 1, turn: 1, resumed: false })
    expect('resetReason' in history[0]).toBe(false)
    expect(history[1]).toMatchObject({ kind: 'decision', decision: 2, shiftId: 1, turn: 2, resumed: true })
    expect(history[2]).toMatchObject({ kind: 'decision', decision: 3, shiftId: 2, turn: 1, resumed: false, resetReason: 'plan_revision_changed' })
  })

  it('marks persistent without active shift when the shift session ended', () => {
    const plan = makePlan({ cli: 'claude-code', prompt: 'Check', persistent: true })
    const auto = makeAutopilot({
      status: 'held',
      runId: null,
      shift: {
        shiftId: 1,
        sessionId: null,
        cli: 'claude-code',
        model: null,
        effort: null,
        accountId: null,
        accountSwitchAt: null,
        planRevision: 1,
        configHash: 'cfg',
        specHash: null,
        phase: null,
        turns: 2,
        startedAt: '2026-12-21T10:00:00.000Z',
        lastUsedAt: '2026-12-21T10:05:00.000Z',
        inFlight: null,
        endedReason: 'checkpoint'
      }
    })
    const snapshot: PlanSnapshot = {
      plans: [{ id: plan.id, file: 'aide/plans/p1.json', plan, error: null }],
      activeId: plan.id,
      autopilot: auto,
      journal: []
    }
    const view = buildRemotePlanView(snapshot) as RemotePlanView
    expect(view.active?.persistent).toBe(true)
    expect('shift' in view.active!).toBe(false)
  })
})
