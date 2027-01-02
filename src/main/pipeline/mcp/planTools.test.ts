import { describe, expect, it, vi } from 'vitest'
import { buildPlanTools } from './planTools'
import { PlanRevisionConflictError } from '../plan/planService'
import type { ToolContext } from './protocol'
import type { WaitPayload } from './tools'

interface SchemaObj {
  type?: string
  properties?: Record<string, SchemaObj>
  required?: string[]
  additionalProperties?: boolean
  minimum?: number
  items?: SchemaObj
}

const dummyWait = async (): Promise<WaitPayload> => ({
  type: 'timeout',
  since: 0,
  state: null,
  action: 'wait_again',
  summary: 'No event.'
})

function getToolSchema(name: string): SchemaObj {
  const tools = buildPlanTools(() => ({
    waitAfter: dummyWait,
    lastEvent: () => 0
  }))
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`Tool "${name}" not found`)
  return tool.inputSchema as SchemaObj
}

describe('plan MCP tool schemas', () => {
  it('exposes optional persistent, maxTurns, and idleTtlMin on plan_create orchestrator schema', () => {
    const schema = getToolSchema('plan_create')
    const orch = schema.properties?.orchestrator
    expect(orch).toBeDefined()
    expect(orch?.additionalProperties).toBe(false)
    expect(orch?.required).toEqual(['cli', 'prompt'])
    expect(orch?.properties?.persistent).toMatchObject({ type: 'boolean' })
    expect(orch?.properties?.maxTurns).toMatchObject({ type: 'integer', minimum: 1 })
    expect(orch?.properties?.idleTtlMin).toMatchObject({ type: 'integer', minimum: 1 })
  })

  it('exposes optional persistent, maxTurns, and idleTtlMin on plan_edit set.orchestrator schema', () => {
    const schema = getToolSchema('plan_edit')
    const orch = schema.properties?.ops?.items?.properties?.orchestrator
    expect(orch).toBeDefined()
    expect(orch?.additionalProperties).toBe(false)
    expect(orch?.required).toEqual(['cli', 'prompt'])
    expect(orch?.properties?.persistent).toMatchObject({ type: 'boolean' })
    expect(orch?.properties?.maxTurns).toMatchObject({ type: 'integer', minimum: 1 })
    expect(orch?.properties?.idleTtlMin).toMatchObject({ type: 'integer', minimum: 1 })
  })

  it('exposes optional milestone boolean on plan_create and plan_edit task schemas', () => {
    const createSchema = getToolSchema('plan_create')
    const createTask = createSchema.properties?.tasks?.items
    expect(createTask?.properties?.milestone).toMatchObject({ type: 'boolean' })
    expect(createTask?.required).toEqual(['id', 'title'])

    const editSchema = getToolSchema('plan_edit')
    const opProps = editSchema.properties?.ops?.items?.properties
    expect(opProps?.task?.properties?.milestone).toMatchObject({ type: 'boolean' })
    expect(opProps?.into?.items?.properties?.milestone).toMatchObject({ type: 'boolean' })
  })
  it('exposes optional boolean activate on plan_create and removes plan_approve and plan_guide completely', () => {
    const tools = buildPlanTools(() => ({
      waitAfter: dummyWait,
      lastEvent: () => 0
    }))
    expect(tools.find((t) => t.name === 'plan_approve')).toBeUndefined()
    expect(tools.find((t) => t.name === 'plan_guide')).toBeUndefined()
    const createTool = tools.find((t) => t.name === 'plan_create')!
    expect(createTool.description).toContain('approved')
    expect(createTool.description).toContain('plan_run')
    expect((createTool.inputSchema as SchemaObj).properties?.activate).toMatchObject({ type: 'boolean' })
    const orchCliDesc = ((createTool.inputSchema as SchemaObj).properties?.orchestrator?.properties?.cli as { description?: string } | undefined)?.description
    expect(orchCliDesc).toContain('aide_guide(topic: "plan")')
  })
})

describe('plan MCP tool pure JSON contracts (§4.2 & §5)', () => {
  const ctx: ToolContext = { projectPath: '/projects/plan-json', connectionId: 'c1', tabId: null, clientInfo: null }

  it('plan_list returns { plans: [] } when empty and { plans: [...] } when populated', async () => {
    let entries: Array<{ id: string; title: string; state: string; active: boolean }> = []
    const tool = buildPlanTools(() => ({
      plans: { list: () => entries } as never,
      waitAfter: dummyWait,
      lastEvent: () => 0
    })).find((t) => t.name === 'plan_list')!

    expect(JSON.parse((await tool.handler({}, ctx)).text)).toEqual({ plans: [] })

    entries = [{ id: 'p1', title: 'Plan 1', state: 'approved', active: true }]
    expect(JSON.parse((await tool.handler({}, ctx)).text)).toEqual({ plans: entries })
  })

  it('plan_run, plan_pause, and plan_activate return pure single-object JSON with consistent since', async () => {
    const waitEvent: WaitPayload = {
      id: 19,
      runId: 'plan:p1',
      type: 'plan_attention',
      at: '2026-12-21T10:00:00.000Z',
      data: { plan: 'p1', kind: 'wake' }
    }
    let lastEventId = 18
    const waitAfter = vi.fn(async () => waitEvent)
    let pauseOutcome: 'held' | 'after_step' | 'not_running' = 'held'
    const plans = {
      run: vi.fn(async (_p: string, opts?: { planId?: string }) => opts?.planId ?? 'p1'),
      pause: vi.fn(() => pauseOutcome),
      activate: vi.fn(),
      snapshot: () => ({ activeId: 'p1' })
    }
    const tools = buildPlanTools(() => ({
      plans: plans as never,
      waitAfter,
      lastEvent: () => lastEventId
    }))
    const byName = (name: string) => tools.find((t) => t.name === name)!

    // plan_activate
    const activated = await byName('plan_activate').handler({ planId: 'p1' }, ctx)
    expect(activated.isError).toBeUndefined()
    expect(JSON.parse(activated.text)).toEqual({ ok: true, planId: 'p1' })

    // plan_run without wait
    const runNoWait = await byName('plan_run').handler({}, ctx)
    expect(runNoWait.isError).toBeUndefined()
    expect(JSON.parse(runNoWait.text)).toEqual({ ok: true, planId: 'p1', since: 18 })
    expect(waitAfter).not.toHaveBeenCalled()

    // plan_run with wait
    lastEventId = 18
    const runWithWait = await byName('plan_run').handler({ wait: 30 }, ctx)
    expect(runWithWait.isError).toBeUndefined()
    expect(JSON.parse(runWithWait.text)).toEqual({ ok: true, planId: 'p1', since: 18, event: waitEvent })
    expect(waitAfter).toHaveBeenCalledWith(ctx, 18, 30)

    // plan_pause for each outcome
    for (const outcome of ['held', 'after_step', 'not_running'] as const) {
      pauseOutcome = outcome
      const paused = await byName('plan_pause').handler({}, ctx)
      expect(paused.isError).toBeUndefined()
      expect(JSON.parse(paused.text)).toEqual({ ok: true, outcome })
    }
  })

  it('plan_edit returns structured revision_conflict JSON matching memory_apply convention', async () => {
    const plans = {
      edit: vi.fn((_p: string, _id: string | undefined, baseRevision: number) => {
        if (baseRevision !== 4) {
          throw new PlanRevisionConflictError(
            `The plan is at revision 4, not ${baseRevision}: it changed since you read it. Read it again with plan_get.`,
            baseRevision,
            4
          )
        }
        return { revision: 5, changed: [] }
      })
    }
    const tool = buildPlanTools(() => ({
      plans: plans as never,
      waitAfter: dummyWait,
      lastEvent: () => 0
    })).find((t) => t.name === 'plan_edit')!

    const conflict = await tool.handler({ baseRevision: 2, ops: [{ op: 'drop', id: 't1', reason: 'done' }] }, ctx)
    expect(conflict.isError).toBe(true)
    expect(JSON.parse(conflict.text)).toEqual({
      error: 'The plan is at revision 4, not 2: it changed since you read it. Read it again with plan_get.',
      code: 'revision_conflict',
      expectedRevision: 2,
      currentRevision: 4
    })

    const badRev = await tool.handler({ baseRevision: -1, ops: [{ op: 'drop', id: 't1', reason: 'done' }] }, ctx)
    expect(badRev.isError).toBe(true)

    const okEdit = await tool.handler({ baseRevision: 4, ops: [{ op: 'drop', id: 't1', reason: 'done' }] }, ctx)
    expect(okEdit.isError).toBeUndefined()
    expect(JSON.parse(okEdit.text)).toEqual({ revision: 5, changed: [] })
  })

  it('plan_create validates activate, strips it from create(), defaults activation when none active, and returns non-error partial-success JSON', async () => {
    let activeId: string | null = null
    let activateErr: Error | null = null
    const create = vi.fn((_p: string, input: Record<string, unknown>) => ({
      id: String(input.id),
      title: String(input.title),
      state: 'approved',
      revision: 1,
      tasks: Array.isArray(input.tasks) ? input.tasks : [],
      followups: []
    }))
    const activate = vi.fn((_p: string, planId: string) => {
      if (activateErr) throw activateErr
      activeId = planId
    })
    const tool = buildPlanTools(() => ({
      plans: {
        create,
        activate,
        snapshot: () => ({ activeId })
      } as never,
      waitAfter: dummyWait,
      lastEvent: () => 0
    })).find((t) => t.name === 'plan_create')!

    // Invalid activate type is rejected before create().
    const badActivate = await tool.handler({ id: 'p0', title: 'P0', tasks: [], activate: 'yes' }, ctx)
    expect(badActivate.isError).toBe(true)
    expect(badActivate.text).toContain('"activate" must be a boolean')
    expect(create).not.toHaveBeenCalled()

    // Omitted activate when no plan is active -> auto-activates.
    const first = await tool.handler({ id: 'p1', title: 'P1', tasks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] }, ctx)
    expect(first.isError).toBeUndefined()
    expect(JSON.parse(first.text)).toEqual({ id: 'p1', state: 'approved', revision: 1, tasks: 2, active: true })
    expect(create).toHaveBeenCalledWith(ctx.projectPath, { id: 'p1', title: 'P1', tasks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] })
    expect(activate).toHaveBeenCalledWith(ctx.projectPath, 'p1')

    // Omitted activate when a plan is already active -> leaves active: false.
    activate.mockClear()
    const second = await tool.handler({ id: 'p2', title: 'P2', tasks: [{ id: 'a', title: 'A' }] }, ctx)
    expect(second.isError).toBeUndefined()
    expect(JSON.parse(second.text)).toEqual({ id: 'p2', state: 'approved', revision: 1, tasks: 1, active: false })
    expect(activate).not.toHaveBeenCalled()

    // Explicit activate: false when no plan is active -> leaves active: false and strips activate.
    activeId = null
    create.mockClear()
    const explicitFalse = await tool.handler({ id: 'p3', title: 'P3', tasks: [], activate: false }, ctx)
    expect(explicitFalse.isError).toBeUndefined()
    expect(JSON.parse(explicitFalse.text)).toEqual({ id: 'p3', state: 'approved', revision: 1, tasks: 0, active: false })
    expect(create).toHaveBeenCalledWith(ctx.projectPath, { id: 'p3', title: 'P3', tasks: [] })
    expect(activate).not.toHaveBeenCalled()

    // Explicit activate: true when activation fails -> non-error JSON with active: false and activateError.
    activeId = 'p1'
    activateErr = new Error('The autopilot of plan "p1" is working; plan_pause it first.')
    const partial = await tool.handler({ id: 'p4', title: 'P4', tasks: [{ id: 'x', title: 'X' }], activate: true }, ctx)
    expect(partial.isError).toBeUndefined()
    expect(JSON.parse(partial.text)).toEqual({
      id: 'p4',
      state: 'approved',
      revision: 1,
      tasks: 1,
      active: false,
      activateError: 'The autopilot of plan "p1" is working; plan_pause it first.'
    })
  })

  it('plan_create, plan_edit, and plan_run surface orchestrator model allowlist errors as isError results (REQ-7)', async () => {
    const modelErr = 'Model "opus" is not allowed for CLI "claude-code". Allowed models: sonnet. Omit "model" to use the CLI default.'
    const tools = buildPlanTools(() => ({
      plans: {
        create: () => { throw new Error(modelErr) },
        edit: () => { throw new Error(modelErr) },
        run: async () => { throw new Error(modelErr) },
        snapshot: () => ({ activeId: 'p1' })
      } as never,
      waitAfter: dummyWait,
      lastEvent: () => 0
    }))
    const byName = (name: string) => tools.find((t) => t.name === name)!

    const createRes = await byName('plan_create').handler({
      id: 'p1',
      title: 'P1',
      orchestrator: { cli: 'claude-code', model: 'opus', prompt: 'check' },
      tasks: []
    }, ctx)
    expect(createRes.isError).toBe(true)
    expect(createRes.text).toContain(modelErr)

    const editRes = await byName('plan_edit').handler({
      baseRevision: 1,
      ops: [{ op: 'set', orchestrator: { cli: 'claude-code', model: 'opus', prompt: 'check' } }]
    }, ctx)
    expect(editRes.isError).toBe(true)
    expect(editRes.text).toContain(modelErr)

    const runRes = await byName('plan_run').handler({ planId: 'p1' }, ctx)
    expect(runRes.isError).toBe(true)
    expect(runRes.text).toContain(modelErr)
  })
})
