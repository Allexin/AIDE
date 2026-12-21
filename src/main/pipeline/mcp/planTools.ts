import type { ToolContext, ToolDefinition, ToolResult } from './protocol'
import { PlanRevisionConflictError, type PlanService } from '../plan/planService'
import type { PlanOp } from '../plan/planFile'
import type { MemoryService } from '../memory/memoryService'
import { enabledClisSection, type EnabledCliInfo, type WaitPayload } from './tools'

/**
 * Plan MCP tools: the Strategist's interface to plans (docs/plan-mode-spec.md).
 * As with the pipeline tools, results are compact: what a call changed, not the
 * whole plan, since everything returned stays in the caller's context.
 */

export interface PlanToolEnvironment {
  plans?: PlanService
  memory?: MemoryService
  /** Whether the pipelines feature is enabled for the project (default: true). */
  pipelinesEnabled?: boolean
  guide?: () => string
  /** Headless CLIs currently enabled in AIDE Settings. */
  enabledClis?: () => EnabledCliInfo[]
  /** Block until the project's next event after `since`; returns the flat wait payload. */
  waitAfter(context: ToolContext, since: number, seconds: unknown): Promise<WaitPayload>
  /** The id of the project's last event, to wait from. */
  lastEvent(projectPath: string): number
}

const OBJECT = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> =>
  ({ type: 'object', properties, required, additionalProperties: false })

const PLAN_ID = { type: 'string', description: 'Plan id; defaults to the active plan.' }

const TASK_SCHEMA = OBJECT({
  id: { type: 'string' },
  title: { type: 'string' },
  status: { type: 'string', enum: ['pending', 'done', 'blocked', 'dropped'], description: 'Default pending.' },
  reason: { type: 'string', description: 'Why it is blocked or dropped.' },
  phase: { type: 'string' },
  after: { type: 'array', items: { type: 'string' }, description: 'Tasks that must be done or dropped first.' },
  machine: { type: 'string', description: 'The machine that does this task under the autopilot.' },
  params: { type: 'object', description: 'Machine params fixed by the plan; the Orchestrator fills the rest.' },
  spec: { type: 'string', description: 'Where the task is described, e.g. docs/x.md#csp. Long text belongs there, not here.' },
  acceptance: { type: 'array', items: { type: 'string' } },
  checkpoint: { type: 'boolean', description: 'Wake the Strategist after this task.' },
  milestone: { type: 'boolean', description: 'Unexpanded future slice placeholder (no machine/params). Autopilot holds with attention "milestone" when reached so you read ground truth and expand it with plan_edit (op "split").' }
}, ['id', 'title'])

const ORCHESTRATOR_SCHEMA = OBJECT({
  cli: { type: 'string', description: 'Enabled AIDE CLI id (see plan_guide for the enabled list).' },
  model: { type: 'string' },
  effort: { type: 'string' },
  prompt: { type: 'string', description: 'What the Orchestrator checks after each step and when it wakes you.' },
  maxUnreviewed: { type: 'number', description: 'Tasks in a row without you before you are woken anyway. Default 5.' },
  shadow: { type: 'boolean', description: 'Decisions are shown to you instead of being carried out.' },
  escalations: { type: 'array', items: { type: 'string', enum: ['step', 'gate', 'limit', 'engine'] }, description: 'Kinds of escalation inside a plan step the Orchestrator answers before you see them; it passes on what it cannot decide, and never stops a run. Absent: all come to you.' },
  persistent: { type: 'boolean', description: 'Keep one read-only Orchestrator CLI session across a bounded shift of tasks and escalations (verified adapters only). Default false.' },
  maxTurns: { type: 'integer', minimum: 1, description: 'Maximum actual CLI invocations (including retries and escalation answers) inside one persistent shift before AIDE starts a fresh shift. Default 12.' },
  idleTtlMin: { type: 'integer', minimum: 1, description: 'Maximum idle gap in minutes between turns of the same persistent shift before AIDE starts a fresh shift. Default 720.' }
}, ['cli', 'prompt'])

const OPS_SCHEMA = {
  type: 'array',
  description: 'Applied in order, all or nothing.',
  items: {
    type: 'object',
    required: ['op'],
    properties: {
      op: { type: 'string', enum: ['add', 'update', 'move', 'split', 'drop', 'set', 'dismiss'] },
      id: { type: 'string', description: 'The task (update, move, split, drop) or follow-up (dismiss).' },
      task: { ...TASK_SCHEMA, description: 'add: the new task.' },
      before: { type: 'string', description: 'add, move: the task to go before; the end when absent.' },
      fields: { type: 'object', description: 'update: fields to change, null removes one. Includes status: mark work done by hand this way.' },
      into: { type: 'array', items: TASK_SCHEMA, description: 'split: the tasks that replace it; each inherits its dependencies (besides its own "after"), and tasks that waited for it wait for the last one.' },
      reason: { type: 'string', description: 'drop: why.' },
      title: { type: 'string', description: 'set' },
      goal: { type: 'string', description: 'set' },
      spec: { type: 'string', description: 'set: the document that describes the intent of the whole plan.' },
      orchestrator: { ...ORCHESTRATOR_SCHEMA, description: 'set' }
    }
  }
}

function ok(text: string): ToolResult {
  return { text }
}

function fail(err: unknown): ToolResult {
  return { text: err instanceof Error ? err.message : String(err), isError: true }
}

function optional(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function buildPlanTools(env: () => PlanToolEnvironment): ToolDefinition[] {
  const plans = (): PlanService => {
    const service = env().plans
    if (!service) throw new Error('Plans are not available in this AIDE instance.')
    return service
  }
  /** A handler whose errors are readable results, not protocol failures. */
  const guarded = (body: ToolDefinition['handler']): ToolDefinition['handler'] => async (args, context) => {
    try { return await body(args, context) } catch (err) { return fail(err) }
  }
  return [
    {
      name: 'plan_guide',
      description: 'How plans work in AIDE: the format, how to write tasks and the Orchestrator\'s prompt, the autopilot. Read it before writing a plan. When the user asks for a plan, or a piece of work needs several steps tracked over sessions, make it an AIDE plan, whatever way of planning your own client has.',
      inputSchema: OBJECT({}),
      handler: () => {
        const guide = env().guide?.()
        if (!guide) return fail('The plan guide is not available.')
        const clis = env().enabledClis?.()
        const header = clis ? `${enabledClisSection(clis)}\n\n` : ''
        return ok(`${header}${guide}`)
      }
    },
    {
      name: 'plan_list',
      description: 'The plans of this project: id, title, state, progress, which one is active.',
      inputSchema: OBJECT({}),
      handler: guarded((_args, { projectPath }) => {
        const list = plans().list(projectPath)
        return ok(JSON.stringify({ plans: list }))
      })
    },
    {
      name: 'plan_create',
      description: 'Create a plan in aide/plans/<id>.json, ready to use (state "approved"). Show it to the user before calling plan_run. Optional "activate" controls activation (defaults to true when no plan is currently active, false otherwise).',
      inputSchema: OBJECT({
        id: { type: 'string' },
        title: { type: 'string' },
        goal: { type: 'string' },
        spec: { type: 'string', description: 'The document that describes the intent of the whole plan; the Orchestrator reads it for the big picture.' },
        orchestrator: ORCHESTRATOR_SCHEMA,
        tasks: { type: 'array', items: TASK_SCHEMA },
        activate: { type: 'boolean', description: 'Activate this plan immediately. Defaults to true when no plan is currently active, false otherwise.' }
      }, ['id', 'title', 'tasks']),
      handler: guarded((args, { projectPath }) => {
        if (args.activate !== undefined && typeof args.activate !== 'boolean') {
          return fail('"activate" must be a boolean.')
        }
        const { activate, ...createInput } = args
        const service = plans()
        const hadActive = activate === undefined ? Boolean(service.snapshot?.(projectPath)?.activeId) : false
        const plan = service.create(projectPath, createInput)
        const shouldActivate = activate ?? !hadActive
        if (!shouldActivate) {
          return ok(JSON.stringify({ id: plan.id, state: plan.state, revision: plan.revision, tasks: plan.tasks.length, active: false }))
        }
        try {
          service.activate(projectPath, plan.id)
          return ok(JSON.stringify({ id: plan.id, state: plan.state, revision: plan.revision, tasks: plan.tasks.length, active: true }))
        } catch (err) {
          const activateError = err instanceof Error ? err.message : String(err)
          return ok(JSON.stringify({ id: plan.id, state: plan.state, revision: plan.revision, tasks: plan.tasks.length, active: false, activateError }))
        }
      })
    },
    {
      name: 'plan_get',
      description: 'A plan as it is on disk, or one of its tasks. Ask for one task when that is enough: the whole plan stays in your context.',
      inputSchema: OBJECT({ planId: PLAN_ID, taskId: { type: 'string' } }),
      handler: guarded((args, { projectPath }) => ok(JSON.stringify(plans().get(projectPath, optional(args.planId), optional(args.taskId)))))
    },
    {
      name: 'plan_edit',
      description: 'Change a plan: a batch of operations, validated at once and applied all or nothing. Use this, never edit the file. The task a running step works on cannot be changed. Only the Strategist and the user change a plan; the Orchestrator does not.',
      inputSchema: OBJECT({ planId: PLAN_ID, baseRevision: { type: 'number', description: 'The revision you read; refused when the plan has changed since.' }, ops: OPS_SCHEMA }, ['baseRevision', 'ops']),
      handler: guarded((args, { projectPath }) => {
        if (!Array.isArray(args.ops) || args.ops.length === 0) return fail('"ops" must be a non-empty array.')
        if (typeof args.baseRevision !== 'number' || !Number.isInteger(args.baseRevision) || args.baseRevision < 0) {
          return fail('"baseRevision" must be a non-negative integer.')
        }
        try {
          return ok(JSON.stringify(plans().edit(projectPath, optional(args.planId), args.baseRevision, args.ops as PlanOp[])))
        } catch (err) {
          if (err instanceof PlanRevisionConflictError) {
            return {
              text: JSON.stringify({
                error: err.message,
                code: 'revision_conflict',
                expectedRevision: err.expectedRevision,
                currentRevision: err.currentRevision
              }),
              isError: true
            }
          }
          throw err
        }
      })
    },
    {
      name: 'plan_activate',
      description: 'Make a plan the active one: the one views show and plan_run walks. Starts nothing. Other plans keep their progress. Auto-promotes legacy draft plans to approved; refuses done or dropped plans, or while the current plan\'s autopilot is working.',
      inputSchema: OBJECT({ planId: { type: 'string' } }, ['planId']),
      handler: guarded((args, { projectPath }) => {
        const planId = String(args.planId)
        plans().activate(projectPath, planId)
        return ok(JSON.stringify({ ok: true, planId }))
      })
    },
    {
      name: 'plan_status',
      description: 'Progress of a plan in a few fields: counts, next task, blocked tasks, what the autopilot and the run are doing, what the plan is waiting for.',
      inputSchema: OBJECT({ planId: PLAN_ID }),
      handler: guarded(async (args, { projectPath }) => {
        const status = plans().status(projectPath, optional(args.planId))
        const current = env()
        if (current.pipelinesEnabled !== false && current.memory) {
          const summary = await current.memory.cachedSummary(projectPath)
          if (summary.pendingCandidates > 0 || summary.openNotes > 0 || summary.staleLessons > 0) {
            return ok(JSON.stringify({ ...status, memory: summary }))
          }
        }
        return ok(JSON.stringify(status))
      })
    },
    {
      name: 'plan_run',
      description: 'Start or continue the autopilot of the active plan: after each task a new Orchestrator session checks the result and starts the next task, or wakes you. Your note reaches the Orchestrator, so when it woke you and you changed nothing, say why it can go on. A decision made in shadow mode is carried out, unless the plan changed since or redecide is true. With wait, then blocks like pipeline_wait.',
      inputSchema: OBJECT({ planId: PLAN_ID, note: { type: 'string', description: 'For the Orchestrator: your answer to what it woke you for.' }, redecide: { type: 'boolean' }, wait: { type: 'number', description: 'Then block up to this many seconds for the next event that needs you.' } }),
      handler: guarded(async (args, context) => {
        const { projectPath } = context
        // Taken before the plan moves, so an event that comes right away is not missed.
        const since = env().lastEvent(projectPath)
        const requestedPlanId = optional(args.planId)
        const service = plans()
        const startedId = await service.run(projectPath, { planId: requestedPlanId, note: optional(args.note), redecide: args.redecide === true })
        const planId = startedId ?? requestedPlanId ?? service.snapshot?.(projectPath)?.activeId ?? null
        if (args.wait !== undefined) {
          const event = await env().waitAfter(context, since, args.wait)
          return ok(JSON.stringify({ ok: true, planId, since, event }))
        }
        return ok(JSON.stringify({ ok: true, planId, since }))
      })
    },
    {
      name: 'plan_pause',
      description: 'Hold the autopilot: after the running step, or at once if the Orchestrator is deciding. plan_run continues. To run a machine for something outside the plan while its autopilot is on, pause first, then pipeline_start without planTask.',
      inputSchema: OBJECT({ planId: PLAN_ID }),
      handler: guarded((args, { projectPath }) => {
        const outcome = plans().pause(projectPath, optional(args.planId))
        return ok(JSON.stringify({ ok: true, outcome }))
      })
    }
  ]
}
