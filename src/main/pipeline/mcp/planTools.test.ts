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
})

describe('plan MCP tool pure JSON contracts (§4.2)', () => {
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
})
