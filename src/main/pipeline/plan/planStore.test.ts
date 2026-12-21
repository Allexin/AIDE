import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { AutopilotState, JournalEntry, OrchestratorShiftState, ShiftNoteRecord } from '../../../shared/plan'
import { currentAutopilot, PlanStore } from './planStore'

const root = mkdtempSync(join(tmpdir(), 'aide-plan-store-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let seq = 0
function makeStore(): { projectDir: string; userDir: string; store: PlanStore } {
  const dir = join(root, `s${++seq}`)
  const projectDir = join(dir, 'project')
  const userDir = join(dir, 'user')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(userDir, { recursive: true })
  return { projectDir, userDir, store: new PlanStore(projectDir, userDir) }
}

function sampleShift(overrides: Partial<OrchestratorShiftState> = {}): OrchestratorShiftState {
  return {
    shiftId: 2,
    sessionId: 'sess-abc',
    cli: 'claude-code',
    model: 'sonnet',
    effort: 'medium',
    accountId: 'acc-1',
    accountSwitchAt: 1700000000000,
    planRevision: 4,
    configHash: 'cfg-hash',
    specHash: 'spec-hash',
    phase: 'core',
    turns: 3,
    startedAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:10:00.000Z',
    inFlight: null,
    ...overrides
  }
}

function sampleShiftNote(overrides: Partial<ShiftNoteRecord> = {}): ShiftNoteRecord {
  return {
    text: 'Key observation from shift #2.',
    shiftId: 2,
    decision: 5,
    planRevision: 4,
    specHash: 'spec-hash',
    goalHash: 'goal-hash',
    endedReason: 'checkpoint',
    savedAt: '2026-01-01T00:10:00.000Z',
    ...overrides
  }
}

function baseAutopilot(overrides: Partial<AutopilotState> = {}): AutopilotState {
  return {
    planId: 'p',
    status: 'held',
    task: 'a',
    runId: 'run-1',
    lastCommits: { root: 'sha-1' },
    unreviewed: 1,
    attention: null,
    pending: null,
    decisions: 2,
    lastEventId: 10,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('PlanStore autopilot persistence and legacy loading', () => {
  it('loads legacy autopilot.json with lastCommit and without shift/lastShiftNote cleanly', () => {
    const { userDir, store } = makeStore()
    const planDir = join(userDir, 'p')
    mkdirSync(planDir, { recursive: true })
    writeFileSync(join(planDir, 'autopilot.json'), JSON.stringify({
      planId: 'p',
      status: 'held',
      task: null,
      runId: null,
      lastCommit: 'legacy-sha',
      unreviewed: 0,
      attention: null,
      pending: null,
      decisions: 1,
      lastEventId: 3,
      updatedAt: '2026-01-01T00:00:00.000Z'
    }))

    const loaded = store.readAutopilot('p')
    expect(loaded).not.toBeNull()
    expect(loaded!.lastCommits).toEqual({ root: 'legacy-sha' })
    expect('lastCommit' in loaded!).toBe(false)
    expect(loaded!.shift).toBeUndefined()
    expect(loaded!.lastShiftNote).toBeUndefined()
  })

  it('loads pre-persistent autopilot.json (with lastCommits, no shift fields) without adding extra keys', () => {
    const { userDir, store } = makeStore()
    const planDir = join(userDir, 'p')
    mkdirSync(planDir, { recursive: true })
    const raw = baseAutopilot()
    writeFileSync(join(planDir, 'autopilot.json'), JSON.stringify(raw, null, 2))

    const loaded = store.readAutopilot('p')
    expect(loaded).toEqual(raw)
    expect('shift' in loaded!).toBe(false)
    expect('lastShiftNote' in loaded!).toBe(false)
  })

  it('round-trips shift (including inFlight and endedReason) and lastShiftNote through writeAutopilot/readAutopilot', () => {
    const { store } = makeStore()
    const state = baseAutopilot({
      shift: sampleShift({ inFlight: { decision: 6, startedAt: '2026-01-01T00:11:00.000Z' }, endedReason: 'in_flight_recovery' }),
      lastShiftNote: sampleShiftNote()
    })
    store.writeAutopilot(state)
    expect(store.readAutopilot('p')).toEqual(state)

    const cleared = baseAutopilot({ shift: null, lastShiftNote: null })
    store.writeAutopilot(cleared)
    expect(store.readAutopilot('p')).toEqual(cleared)
  })

  it('normalizes malformed shift or lastShiftNote records on disk to null', () => {
    const bad = currentAutopilot({
      ...baseAutopilot(),
      shift: { shiftId: 'not-a-number' } as unknown as OrchestratorShiftState,
      lastShiftNote: 'corrupt' as unknown as ShiftNoteRecord
    })
    expect(bad.shift).toBeNull()
    expect(bad.lastShiftNote).toBeNull()
    expect(bad.lastCommits).toEqual({ root: 'sha-1' })

    const badInFlight = currentAutopilot({
      ...baseAutopilot(),
      shift: sampleShift({ inFlight: { decision: 'oops' } as unknown as { decision: number; startedAt: string } })
    })
    expect(badInFlight.shift).toBeNull()

    const badEndedReason = currentAutopilot({
      ...baseAutopilot(),
      shift: sampleShift({ endedReason: 42 as unknown as string })
    })
    expect(badEndedReason.shift).toBeNull()
  })

  it('persists and reads decision journal entries with optional shift metadata alongside legacy entries', () => {
    const { store } = makeStore()
    const legacy: JournalEntry = {
      kind: 'decision',
      at: '2026-01-01T00:01:00.000Z',
      startedAt: '2026-01-01T00:00:00.000Z',
      decision: 1,
      task: 'a',
      verdict: 'next',
      reason: 'ok',
      costUsd: 0.01
    }
    const persistent: JournalEntry = {
      kind: 'decision',
      at: '2026-01-01T00:05:00.000Z',
      startedAt: '2026-01-01T00:04:00.000Z',
      decision: 2,
      task: 'b',
      verdict: 'next',
      reason: 'ok',
      costUsd: 0.02,
      shiftId: 1,
      turn: 2,
      resumed: true,
      resetReason: 'plan revision changed'
    }
    store.appendJournal('p', legacy)
    store.appendJournal('p', persistent)
    expect(store.readJournal('p')).toEqual([legacy, persistent])
  })
})
