import { describe, expect, it } from 'vitest'
import type { PlanFile } from '../../../shared/plan'
import { applyOps, markDone, newPlan, nextTask, planDetail, planOutline, planProblems, serializePlan, type PlanOp } from './planFile'

function plan(): PlanFile {
  return newPlan({
    id: 'p',
    title: 'P',
    tasks: [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B', after: ['a'] },
      { id: 'c', title: 'C', after: ['b'] }
    ]
  })
}

describe('plan validation', () => {
  it('fills the defaults of a new plan', () => {
    const created = plan()
    expect(created).toMatchObject({ state: 'approved', revision: 1, followups: [] })
    expect(created.tasks[0].status).toBe('pending')
  })

  it('whitelists creation fields, ignores state/revision/followups overrides and activate, and keeps legacy draft readable', () => {
    const created = newPlan({
      id: 'p',
      title: 'P',
      goal: 'Ship it',
      spec: 'docs/spec.md',
      state: 'done',
      revision: 42,
      followups: [{ id: 'f1', text: 'injected', from: 'a', at: '2026-01-01T00:00:00.000Z' }],
      activate: true,
      unknownTopLevel: 'ignored',
      tasks: [{ id: 'a', title: 'A' }]
    })
    expect(created).toMatchObject({
      id: 'p',
      title: 'P',
      goal: 'Ship it',
      spec: 'docs/spec.md',
      state: 'approved',
      revision: 1,
      followups: []
    })
    expect('activate' in (created as unknown as Record<string, unknown>)).toBe(false)
    expect('unknownTopLevel' in (created as unknown as Record<string, unknown>)).toBe(false)
    const serialized = serializePlan(created)
    expect(serialized).not.toContain('"activate"')
    expect(serialized).not.toContain('"unknownTopLevel"')

    // Legacy draft plans on disk remain valid and readable.
    expect(planProblems({ id: 'legacy', title: 'Legacy', state: 'draft', revision: 1, tasks: [], followups: [] })).toEqual([])
  })

  it('refuses what cannot be walked', () => {
    expect(() => newPlan({ id: 'p', title: 'P', tasks: [{ id: 'a', title: 'A', after: ['x'] }] })).toThrow('unknown task "x"')
    expect(() => newPlan({ id: 'p', title: 'P', tasks: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] })).toThrow('appears twice')
    expect(() => newPlan({ id: 'p', title: 'P', tasks: [{ id: 'a', title: 'A', after: ['b'] }, { id: 'b', title: 'B', after: ['a'] }] })).toThrow('depend on each other')
    expect(planProblems({ id: 'p', title: 'P', state: 'nope', revision: 1, tasks: [], followups: [] })).toEqual([expect.stringContaining('"state"')])
  })

  it('refuses an unknown field, which would be lost or mean a typo', () => {
    expect(() => newPlan({ id: 'p', title: 'P', tasks: [{ id: 'a', title: 'A', acceptence: [] }] })).toThrow('unknown field "acceptence"')
  })

  it('serializes in a stable key order', () => {
    const created = plan()
    const shuffled: PlanFile = { ...created, tasks: [{ after: [], status: 'pending', title: 'T', id: 't' } as never] }
    const text = serializePlan(shuffled)
    expect(text.indexOf('"id": "t"')).toBeLessThan(text.indexOf('"title": "T"'))
    expect(JSON.parse(text).tasks[0].id).toBe('t')
    expect(text.endsWith('\n')).toBe(true)
  })

  it('validates persistent orchestrator fields (persistent, maxTurns, idleTtlMin)', () => {
    const valid = newPlan({
      id: 'p',
      title: 'P',
      orchestrator: { cli: 'claude-code', prompt: 'Check each step.', persistent: true, maxTurns: 12, idleTtlMin: 720 },
      tasks: [{ id: 'a', title: 'A' }]
    })
    expect(valid.orchestrator).toEqual({ cli: 'claude-code', prompt: 'Check each step.', persistent: true, maxTurns: 12, idleTtlMin: 720 })

    const explicitFalse = newPlan({
      id: 'p',
      title: 'P',
      orchestrator: { cli: 'claude-code', prompt: 'Check.', persistent: false, maxTurns: 1, idleTtlMin: 1 },
      tasks: [{ id: 'a', title: 'A' }]
    })
    expect(explicitFalse.orchestrator).toMatchObject({ persistent: false, maxTurns: 1, idleTtlMin: 1 })

    for (const bad of ['true', 1, null]) {
      expect(() => newPlan({ id: 'p', title: 'P', orchestrator: { cli: 'claude-code', prompt: 'Check.', persistent: bad }, tasks: [] })).toThrow('"persistent" must be a boolean')
    }
    for (const bad of [0, -1, 1.5, '12', Number.NaN, null]) {
      expect(() => newPlan({ id: 'p', title: 'P', orchestrator: { cli: 'claude-code', prompt: 'Check.', maxTurns: bad }, tasks: [] })).toThrow('"maxTurns" must be a positive integer')
      expect(() => newPlan({ id: 'p', title: 'P', orchestrator: { cli: 'claude-code', prompt: 'Check.', idleTtlMin: bad }, tasks: [] })).toThrow('"idleTtlMin" must be a positive integer')
    }
    expect(() => newPlan({ id: 'p', title: 'P', orchestrator: { cli: 'claude-code', prompt: 'Check.', persistant: true }, tasks: [] })).toThrow('unknown field "persistant"')
  })

  it('validates persistent orchestrator fields on set edits and serializes orchestrator keys stably', () => {
    const base = newPlan({
      id: 'p',
      title: 'P',
      orchestrator: { cli: 'claude-code', prompt: 'Check.' },
      tasks: [{ id: 'a', title: 'A' }]
    })
    // Plans without persistent fields omit them completely (byte-identical serialization).
    const plainText = serializePlan(base)
    expect(plainText).not.toContain('"persistent"')
    expect(plainText).not.toContain('"maxTurns"')
    expect(plainText).not.toContain('"idleTtlMin"')

    const { plan: edited } = applyOps(base, [{
      op: 'set',
      orchestrator: {
        idleTtlMin: 60,
        maxTurns: 8,
        persistent: true,
        escalations: ['step'],
        shadow: false,
        maxUnreviewed: 3,
        prompt: 'Check.',
        effort: 'medium',
        model: 'opus',
        cli: 'claude-code'
      }
    }])
    const serialized = serializePlan(edited)
    expect(Object.keys(JSON.parse(serialized).orchestrator)).toEqual([
      'cli', 'model', 'effort', 'prompt', 'maxUnreviewed', 'shadow', 'escalations', 'persistent', 'maxTurns', 'idleTtlMin'
    ])

    expect(() => applyOps(base, [{
      op: 'set',
      orchestrator: { cli: 'claude-code', prompt: 'Check.', maxTurns: 0 }
    }])).toThrow('"maxTurns" must be a positive integer')
  })

  it('validates milestone tasks and serializes milestone after checkpoint when present', () => {
    const valid = newPlan({
      id: 'p',
      title: 'P',
      tasks: [
        { id: 'a', title: 'A', machine: 'feature', milestone: false },
        { id: 'm1', title: 'Slice 2', phase: 'p2', after: ['a'], checkpoint: false, milestone: true },
        { id: 'm2', title: 'Blocked slice', status: 'blocked', reason: 'waiting', milestone: true },
        { id: 'm3', title: 'Dropped slice', status: 'dropped', reason: 'cut', milestone: true }
      ]
    })
    expect(valid.tasks[1].milestone).toBe(true)

    // Key order: milestone comes right after checkpoint; absent on legacy tasks.
    const serialized = serializePlan(valid)
    const keys = Object.keys(JSON.parse(serialized).tasks[1])
    expect(keys.indexOf('milestone')).toBe(keys.indexOf('checkpoint') + 1)
    expect(serializePlan(plan())).not.toContain('"milestone"')

    // Non-boolean milestone is rejected.
    for (const bad of ['true', 1, null]) {
      expect(() => newPlan({ id: 'p', title: 'P', tasks: [{ id: 'm', title: 'M', milestone: bad }] })).toThrow('"milestone" must be a boolean')
    }
    // machine, params, and status === 'done' are rejected when milestone === true.
    expect(() => newPlan({ id: 'p', title: 'P', tasks: [{ id: 'm', title: 'M', milestone: true, machine: 'feature' }] }))
      .toThrow('milestone task cannot set "machine" or "params"')
    expect(() => newPlan({ id: 'p', title: 'P', tasks: [{ id: 'm', title: 'M', milestone: true, params: { a: 1 } }] }))
      .toThrow('milestone task cannot set "machine" or "params"')
    expect(() => newPlan({ id: 'p', title: 'P', tasks: [{ id: 'm', title: 'M', milestone: true, status: 'done' }] }))
      .toThrow('milestone task cannot have status "done"')
  })
})

describe('plan edits', () => {
  it('adds, moves, updates and drops, reporting what changed', () => {
    const { plan: edited, changed } = applyOps(plan(), [
      { op: 'add', task: { id: 'n', title: 'N' }, before: 'b' },
      { op: 'update', id: 'c', fields: { title: 'C2' } },
      { op: 'move', id: 'c', before: 'n' },
      { op: 'drop', id: 'b', reason: 'not needed' }
    ])
    expect(edited.tasks.map((t) => t.id)).toEqual(['a', 'c', 'n', 'b'])
    expect(edited.tasks.find((t) => t.id === 'c')?.title).toBe('C2')
    expect(edited.tasks.find((t) => t.id === 'b')).toMatchObject({ status: 'dropped', reason: 'not needed' })
    expect(changed.sort()).toEqual(['b', 'c', 'n'])
  })

  it('splits a task: the parts inherit its dependencies, its dependants wait for the last part', () => {
    const { plan: edited } = applyOps(plan(), [{ op: 'split', id: 'b', into: [{ id: 'b1', title: 'B1' }, { id: 'b2', title: 'B2', after: ['b1'] }] }])
    expect(edited.tasks.map((t) => t.id)).toEqual(['a', 'b1', 'b2', 'c'])
    expect(edited.tasks[1].after).toEqual(['a'])
    // Every part, not only the first: a part listed with its own "after" keeps the task's too.
    expect(edited.tasks[2].after).toEqual(['a', 'b1'])
    expect(edited.tasks[3].after).toEqual(['b2'])
  })

  it('is all or nothing and leaves the input alone', () => {
    const before = plan()
    expect(() => applyOps(before, [{ op: 'add', task: { id: 'n', title: 'N' } }, { op: 'update', id: 'missing', fields: {} }])).toThrow('Unknown task "missing"')
    expect(() => applyOps(before, [{ op: 'update', id: 'a', fields: { after: ['c'] } }])).toThrow('invalid')
    expect(before.tasks).toHaveLength(3)
  })

  it('removes a field set to null', () => {
    const { plan: edited } = applyOps(plan(), [{ op: 'update', id: 'b', fields: { after: null } as never }])
    expect(edited.tasks[1].after).toBeUndefined()
  })

  it('does not touch the task a running step works on', () => {
    for (const op of [{ op: 'update', id: 'a', fields: { title: 'X' } }, { op: 'drop', id: 'a' }, { op: 'move', id: 'a' }, { op: 'split', id: 'a', into: [{ id: 'x', title: 'X' }] }] satisfies PlanOp[]) {
      expect(() => applyOps(plan(), [op], 'a')).toThrow('is running')
    }
    expect(applyOps(plan(), [{ op: 'update', id: 'b', fields: { title: 'X' } }], 'a').plan.tasks[1].title).toBe('X')
  })

  it('splits a milestone without copying milestone: true to children unless explicitly set, and rewires downstream after', () => {
    const base = newPlan({
      id: 'p',
      title: 'P',
      tasks: [
        { id: 'a', title: 'A', machine: 'feature' },
        { id: 'm2', title: 'Slice 2', phase: 'slice-2', after: ['a'], milestone: true },
        { id: 'm3', title: 'Slice 3', after: ['m2'], milestone: true }
      ]
    })

    const { plan: split } = applyOps(base, [{
      op: 'split',
      id: 'm2',
      into: [
        { id: 's2-1', title: 'Implement API', machine: 'feature' },
        { id: 's2-2', title: 'Implement UI', machine: 'feature', after: ['s2-1'] },
        { id: 's2-rest', title: 'Remaining slice 2', after: ['s2-2'], milestone: true }
      ]
    }])
    expect(split.tasks.map((t) => t.id)).toEqual(['a', 's2-1', 's2-2', 's2-rest', 'm3'])
    expect(split.tasks[1]).toMatchObject({ id: 's2-1', phase: 'slice-2', after: ['a'], machine: 'feature' })
    expect(split.tasks[1].milestone).toBeUndefined()
    expect(split.tasks[2]).toMatchObject({ id: 's2-2', phase: 'slice-2', after: ['a', 's2-1'], machine: 'feature' })
    expect(split.tasks[2].milestone).toBeUndefined()
    expect(split.tasks[3]).toMatchObject({ id: 's2-rest', phase: 'slice-2', after: ['a', 's2-2'], milestone: true })
    expect(split.tasks[4].after).toEqual(['s2-rest'])

    // Clearing milestone via update (null) converts a milestone into a concrete task cleanly.
    const { plan: converted } = applyOps(base, [{
      op: 'update',
      id: 'm2',
      fields: { milestone: null, machine: 'feature' } as never
    }])
    expect(converted.tasks[1].milestone).toBeUndefined()
    expect(converted.tasks[1].machine).toBe('feature')
  })

  it('inherits spec on split unless overridden, echoes replacedAcceptance, and warns only when children drop acceptance', () => {
    const base = newPlan({
      id: 'car',
      title: 'Car',
      spec: 'docs/car.md',
      tasks: [
        {
          id: 'cabin',
          title: 'Cabin slice',
          phase: 'Cabin',
          spec: 'docs/car.md#cabin',
          acceptance: ['Driver can sit comfortably', 'Seatbelts latch'],
          milestone: true
        }
      ]
    })

    // Splitting while dropping all acceptance emits both replacedAcceptance and a warning.
    const dropped = applyOps(base, [{
      op: 'split',
      id: 'cabin',
      into: [
        { id: 'dash', title: 'Dashboard', machine: 'feature' },
        { id: 'wheel', title: 'Steering wheel', spec: 'docs/car.md#steering', machine: 'feature', after: ['dash'] }
      ]
    }])
    expect(dropped.plan.tasks[0].spec).toBe('docs/car.md#cabin')
    expect(dropped.plan.tasks[1].spec).toBe('docs/car.md#steering')
    expect(dropped.replacedAcceptance).toEqual([{ id: 'cabin', acceptance: ['Driver can sit comfortably', 'Seatbelts latch'] }])
    expect(dropped.warnings).toHaveLength(1)
    expect(dropped.warnings[0]).toContain('Driver can sit comfortably')

    // Splitting with child acceptance still echoes replacedAcceptance for verification but emits no warning.
    const preserved = applyOps(base, [{
      op: 'split',
      id: 'cabin',
      into: [
        { id: 'seats', title: 'Seats & belts', machine: 'feature', acceptance: ['Driver can sit comfortably', 'Seatbelts latch'] }
      ]
    }])
    expect(preserved.replacedAcceptance).toEqual([{ id: 'cabin', acceptance: ['Driver can sit comfortably', 'Seatbelts latch'] }])
    expect(preserved.warnings).toEqual([])
  })
})

describe('what comes next', () => {
  it('goes in file order, waiting for dependencies; a dropped one no longer holds anything up', () => {
    const start = plan()
    expect(nextTask(start)?.id).toBe('a')
    const one = markDone(start, 'a')
    expect(nextTask(one)?.id).toBe('b')
    const dropped = applyOps(one, [{ op: 'drop', id: 'b' }]).plan
    expect(nextTask(dropped)?.id).toBe('c')
    expect(nextTask(markDone(dropped, 'c'))).toBeNull()
  })

  it('a blocked task holds up what depends on it', () => {
    const blocked = applyOps(plan(), [{ op: 'update', id: 'a', fields: { status: 'blocked', reason: 'no key' } }]).plan
    expect(nextTask(blocked)).toBeNull()
  })
})

describe('markDone', () => {
  it('clears the reason, adds new findings once, and is not a revision', () => {
    const blocked = applyOps(plan(), [{ op: 'update', id: 'a', fields: { reason: 'old' } }]).plan
    const done = markDone(blocked, 'a', ['nit', ' nit ', 'other'], '2026-01-01T00:00:00.000Z')
    expect(done.tasks[0]).toMatchObject({ status: 'done' })
    expect(done.tasks[0].reason).toBeUndefined()
    expect(done.followups.map((f) => [f.id, f.text, f.from])).toEqual([['f1', 'nit', 'a'], ['f2', 'other', 'a']])
    expect(done.revision).toBe(blocked.revision)
    expect(markDone(done, 'b', ['nit', 'third']).followups.map((f) => f.text)).toEqual(['nit', 'other', 'third'])
  })
})

describe('planOutline and planDetail for milestones', () => {
  it('renders [◇] for pending milestones, keeps [!] and [-] for blocked/dropped, and appends [milestone]', () => {
    const p = newPlan({
      id: 'p',
      title: 'P',
      tasks: [
        { id: 'a', title: 'Concrete', status: 'done', machine: 'feature' },
        { id: 'm1', title: 'Slice 2', phase: 'p2', after: ['a'], milestone: true },
        { id: 'm2', title: 'Blocked slice', status: 'blocked', reason: 'needs API', milestone: true },
        { id: 'm3', title: 'Dropped slice', status: 'dropped', reason: 'out of scope', milestone: true }
      ]
    })
    const outline = planOutline(p, 'm1').split('\n')
    expect(outline[0]).toBe('[x] a: Concrete')
    expect(outline[1]).toBe('[◇] m1: Slice 2 [milestone] (p2) after a ← next')
    expect(outline[2]).toBe('[!] m2: Blocked slice [milestone] — needs API')
    expect(outline[3]).toBe('[-] m3: Dropped slice [milestone] — out of scope')

    const detail = planDetail(p, 'm1')
    expect(detail).toContain('[◇] m1: Slice 2 [milestone] (p2) after a ← next')
  })
})
