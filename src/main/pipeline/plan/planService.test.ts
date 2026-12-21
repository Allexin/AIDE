import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PipelineManager, type ManagerEnvironment } from '../manager'
import { McpServer } from '../mcp/protocol'
import { buildPipelineTools } from '../mcp/tools'
import type { HeadlessResult } from '../headless/types'
import type { AgentRequest } from '../engine/runner'
import type { MachineDefinition } from '../engine/types'
import { ENGINE_VERSION } from '../engine/compat'
import { parsePorcelain } from '../git'
import { pipelineEvents } from '../events'
import { buildRemotePlanView } from '../../remote/planView'
import { decisionSchema, DEFAULT_PERSISTENT_ORCHESTRATOR_CLIS, defaultSupportsPersistentCli, PlanService, readAccountSnapshot, type PlanEnvironment } from './planService'
import type { GitSetup } from '../gitConfig'
import type { OrchestratorDecision, PlanFile } from '../../../shared/plan'

const root = mkdtempSync(join(tmpdir(), 'aide-plan-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const MACHINE: MachineDefinition = {
  id: 'feature',
  name: 'Feature',
  description: 'Does a task',
  engineVersion: ENGINE_VERSION,
  params: { taskSpec: { type: 'string', description: 'What to do' }, scope: { type: 'string[]', required: false } },
  defaults: { cli: 'claude-code' },
  steps: [
    { type: 'agent', id: 'implement', role: 'roles/implementer.md', summary: 'Implements', output: 'implementerReport', task: '{{params.taskSpec}}' },
    { type: 'commit', id: 'commit', review: 'algorithmic', prep: { type: 'agent', id: 'prep', role: 'roles/implementer.md', summary: 'Prepares', output: 'commitPrep', session: 'new' } }
  ]
} as unknown as MachineDefinition

/** The implementer may stop the run for a decision. */
const GUARDED: MachineDefinition = {
  ...MACHINE,
  id: 'guarded',
  steps: [
    { type: 'agent', id: 'implement', role: 'roles/implementer.md', summary: 'Implements', output: 'implementerReport', task: '{{params.taskSpec}}', escalateIf: "outputs.implement.status != 'done'", escalateMessage: 'The implementer says the task cannot be done as written.' },
    MACHINE.steps[1]
  ]
} as unknown as MachineDefinition

/** Commits in the repo "web" of a project with several repos. */
const WEB: MachineDefinition = {
  ...MACHINE,
  id: 'web',
  steps: [MACHINE.steps[0], { ...(MACHINE.steps[1] as object), repo: 'web' }]
} as unknown as MachineDefinition

let counter = 0
let lastFixture: Fixture | null = null

interface Fixture {
  dir: string
  manager: PipelineManager
  plans: PlanService
  server: McpServer
  committed: string[]
  orchestratorPrompts: AgentRequest[]
  stepInstructions: () => string[]
  decide: (request: AgentRequest) => Partial<HeadlessResult>
  /** The implementer's answer to each visit. */
  implement: (request: AgentRequest) => Partial<HeadlessResult>
  failRun: { on: string | null }
  holdImplement: Promise<void> | null
  file: () => PlanFile
}

const next = (extra: Partial<OrchestratorDecision> = {}): Partial<HeadlessResult> => ({ structured: { verdict: 'next', reason: 'fine', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null }, ...extra } })

interface FixtureOptions {
  /** The project's git setup (default: the root repo). */
  gitSetup?: (dir: string) => GitSetup | Promise<GitSetup>
  headSha?: PlanEnvironment['headSha']
  commitsSince?: PlanEnvironment['commitsSince']
  runRefusal?: PlanEnvironment['runRefusal']
  supportsPersistentCli?: PlanEnvironment['supportsPersistentCli']
  accountSnapshot?: PlanEnvironment['accountSnapshot']
}

function fixture(options: FixtureOptions = {}): Fixture {
  const dir = join(root, `p${++counter}`)
  mkdirSync(join(dir, 'aide', 'pipelines', 'roles'), { recursive: true })
  writeFileSync(join(dir, 'aide', 'pipelines', 'feature.json'), JSON.stringify(MACHINE))
  writeFileSync(join(dir, 'aide', 'pipelines', 'guarded.json'), JSON.stringify(GUARDED))
  writeFileSync(join(dir, 'aide', 'pipelines', 'web.json'), JSON.stringify(WEB))
  writeFileSync(join(dir, 'aide', 'pipelines', 'roles', 'implementer.md'), 'role')
  const fx: Fixture = {
    dir,
    committed: [],
    orchestratorPrompts: [],
    stepInstructions: () => [],
    decide: () => next(),
    implement: () => ({ structured: { status: 'done', summary: 'did it', docsChanged: [], pipelineIssues: [] } }),
    failRun: { on: null },
    holdImplement: null,
    file: () => JSON.parse(readFileSync(join(dir, 'aide', 'plans', 'p.json'), 'utf8')) as PlanFile
  } as unknown as Fixture
  let sessions = 0
  const env: ManagerEnvironment = {
    runsRoot: (p) => join(p, '.aide', 'runs'),
    libraryDirs: (p) => [{ dir: join(p, 'aide', 'pipelines'), source: 'shared' }],
    headlessClis: () => ['claude-code'],
    ...(options.gitSetup ? { gitSetup: async (p: string) => options.gitSetup!(p) } : {}),
    deps: () => ({
      startAgent: (request) => {
        const sessionId = request.resumeSessionId ?? `s-${++sessions}`
        let partial: Partial<HeadlessResult>
        if (request.label.includes('plan-orchestrator')) {
          fx.orchestratorPrompts.push(request)
          partial = fx.decide(request)
        } else if (request.label.endsWith(':prep')) {
          partial = { structured: { commitMessage: 'Do it\n\nBody.\n\nCo-Authored-By: X <x@y>', excluded: [], pipelineIssues: [] } }
        } else {
          partial = fx.implement(request)
        }
        const hold = request.label.endsWith(':implement') ? fx.holdImplement : null
        const result: HeadlessResult = { ok: true, sessionId, structured: null, finalText: null, costUsd: 0.01, warnings: [], error: null, ...partial }
        return { result: hold ? hold.then(() => result) : Promise.resolve(result), cancel: async () => {} }
      },
      runCheck: () => { throw new Error('no checks') },
      git: {
        workingDiff: async () => '',
        stagedDiff: async () => '',
        status: async () => parsePorcelain('M  src/a.ts\0'),
        stagedRecordPaths: async () => [],
        headSha: async () => `head${fx.committed.length}`,
        commitIndex: async (_cwd, message) => {
          if (fx.failRun.on === 'commit') throw new Error('hook failed')
          fx.committed.push(message)
          return { sha: `sha${fx.committed.length}`, files: ['src/a.ts'], message }
        }
      }
    })
  }
  fx.manager = new PipelineManager(env)
  fx.plans = new PlanService(fx.manager, {
    userDir: (p) => join(p, '.aide', 'plans'),
    headSha: options.headSha ?? (async () => `head${fx.committed.length}`),
    commitsSince: options.commitsSince ?? (async () => []),
    ...(options.runRefusal ? { runRefusal: options.runRefusal } : {}),
    ...(options.supportsPersistentCli ? { supportsPersistentCli: options.supportsPersistentCli } : {}),
    ...(options.accountSnapshot ? { accountSnapshot: options.accountSnapshot } : {})
  })
  fx.server = new McpServer({ name: 'aide', version: '1', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: '1', launcherPath: 'x', manager: fx.manager, plans: fx.plans, planGuide: () => 'guide' })))
  lastFixture = fx
  return fx
}

function approvedPlan(fx: Fixture, overrides: Record<string, unknown> = {}): void {
  fx.plans.create(fx.dir, {
    id: 'p',
    title: 'P',
    orchestrator: { cli: 'claude-code', prompt: 'CHECK-THIS', ...((overrides.orchestrator as object) ?? {}) },
    tasks: overrides.tasks ?? [
      { id: 'one', title: 'First', machine: 'feature', spec: 'docs/x.md#one', acceptance: ['works'] },
      { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
    ]
  })
  fx.plans.approve(fx.dir, 'p')
  fx.plans.activate(fx.dir, 'p')
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise((r) => setTimeout(r, 5))
  if (!condition()) throw new Error(`timed out; plan state: ${JSON.stringify(lastFixture?.plans.snapshot(lastFixture.dir).autopilot?.attention ?? null)}`)
}

const attentionOf = (fx: Fixture): { kind: string; reason: string; proposal?: string } | null | undefined => fx.plans.snapshot(fx.dir).autopilot?.attention
const events = (fx: Fixture): Array<Record<string, unknown>> => pipelineEvents.since(fx.dir, null, 0).filter((e) => e.type === 'plan_attention').map((e) => e.data)

async function call(fx: Fixture, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError?: boolean }> {
  const response = await fx.server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { projectPath: fx.dir, connectionId: 'c', tabId: null }) as { result: { content: Array<{ text: string }>; isError?: boolean } }
  return { text: response.result.content[0].text, isError: response.result.isError }
}

describe('plan lifecycle', () => {
  it('a draft cannot be activated; one plan is active and activating starts nothing', () => {
    const fx = fixture()
    fx.plans.create(fx.dir, { id: 'a', title: 'A', tasks: [] })
    fx.plans.create(fx.dir, { id: 'b', title: 'B', tasks: [] })
    expect(() => fx.plans.activate(fx.dir, 'a')).toThrow('only an approved plan')
    fx.plans.approve(fx.dir, 'a')
    fx.plans.approve(fx.dir, 'b')
    fx.plans.activate(fx.dir, 'a')
    fx.plans.activate(fx.dir, 'b')
    expect(fx.plans.snapshot(fx.dir).activeId).toBe('b')
    expect(fx.plans.snapshot(fx.dir).autopilot).toBeNull()
    expect(fx.orchestratorPrompts).toHaveLength(0)
  })

  it('refuses an edit on an old revision, and names the current one', () => {
    const fx = fixture()
    approvedPlan(fx)
    const revision = fx.file().revision
    expect(fx.plans.edit(fx.dir, 'p', revision, [{ op: 'update', id: 'two', fields: { title: 'Changed' } }]).revision).toBe(revision + 1)
    expect(() => fx.plans.edit(fx.dir, 'p', revision, [{ op: 'drop', id: 'two' }])).toThrow(`revision ${revision + 1}`)
  })

  it('an invalid file is reported, not overwritten', () => {
    const fx = fixture()
    approvedPlan(fx)
    writeFileSync(join(fx.dir, 'aide', 'plans', 'p.json'), '<<<<<<< HEAD')
    expect(() => fx.plans.edit(fx.dir, 'p', 1, [{ op: 'drop', id: 'two' }])).toThrow('not valid JSON')
    expect(readFileSync(join(fx.dir, 'aide', 'plans', 'p.json'), 'utf8')).toBe('<<<<<<< HEAD')
    expect(fx.plans.snapshot(fx.dir).plans[0].error).toContain('not valid JSON')
  })
})

describe('autopilot', () => {
  it('walks the plan: the Orchestrator starts each task, the commit marks it done, and the Strategist hears only the end', async () => {
    const fx = fixture()
    approvedPlan(fx)
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    // Each task: an Orchestrator call in a new session, read-only, with the plan's prompt.
    expect(fx.orchestratorPrompts).toHaveLength(2)
    expect(fx.orchestratorPrompts[0]).toMatchObject({ permissions: 'read-only', cwd: fx.dir })
    expect(fx.orchestratorPrompts[0].resumeSessionId).toBeUndefined()
    expect(fx.orchestratorPrompts[0].systemAppend).toContain('CHECK-THIS')
    expect(fx.orchestratorPrompts[0].prompt).toContain('No step has run yet')
    expect(fx.orchestratorPrompts[1].prompt).toContain('did it')

    // Statuses are marked by AIDE in the working tree; AIDE never stages the plan file.
    expect(fx.file().tasks.map((t) => t.status)).toEqual(['done', 'done'])
    expect(fx.file().state).toBe('done')
    expect(fx.committed[0]).toContain('Plan-Task: p/one')
    // In the message's trailer block, not a paragraph of its own.
    expect(fx.committed[0]).toContain('Co-Authored-By: X <x@y>\nPlan-Task: p/one')

    // The end of a step does not wake the Strategist; the end of the plan does.
    const kinds = pipelineEvents.since(fx.dir, null, 0).filter((e) => e.data.quiet !== true && ['run_finished', 'run_failed', 'plan_attention'].includes(e.type)).map((e) => e.type)
    expect(kinds).toEqual(['plan_attention'])
    expect(events(fx)[0]).toMatchObject({ plan: 'p', kind: 'finished' })
  })

  it('hands the task, its spec and the handoff to every step of the run', async () => {
    const fx = fixture()
    approvedPlan(fx)
    let calls = 0
    fx.decide = () => next(++calls === 2 ? { handoff: 'The handler moved.' } : {})
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    const runs = fx.manager.runs(fx.dir)
    const second = runs[0].runId
    const amendments = fx.manager.runState(fx.dir, second)!.amendments!.map((a) => a.text)
    expect(amendments.join('\n')).toContain('The handler moved.')
    const first = fx.manager.runState(fx.dir, runs[1].runId)!.amendments!.map((a) => a.text).join('\n')
    expect(first).toContain('docs/x.md#one')
    expect(first).toContain('works')
  })

  it('a param fixed in the plan wins over the Orchestrator', async () => {
    const fx = fixture()
    approvedPlan(fx, { tasks: [{ id: 'one', title: 'First', machine: 'feature', params: { taskSpec: 'FROM-PLAN' } }] })
    fx.decide = () => ({ structured: { verdict: 'next', reason: 'ok', proposal: '', handoff: '', params: { scope: null } } })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    expect(fx.orchestratorPrompts[0].outputSchema).toMatchObject({ properties: { params: { required: ['scope'] } } })
    expect(fx.manager.report(fx.dir, fx.manager.runs(fx.dir)[0].runId)?.params).toEqual({ taskSpec: 'FROM-PLAN' })
  })

  it('wake holds the plan with the reason and proposal, and does not change the plan', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const before = fx.file()
    fx.decide = () => ({ structured: { verdict: 'wake', reason: 'It splits in two', proposal: 'Split one', handoff: '', params: { taskSpec: null, scope: null } } })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'wake')
    expect(attentionOf(fx)).toMatchObject({ reason: 'It splits in two', proposal: 'Split one' })
    expect(events(fx)[0]).toMatchObject({ proposal: 'Split one', task: 'one' })
    expect(fx.file()).toEqual(before)
    expect(fx.manager.runs(fx.dir)).toEqual([])

    // The Strategist answers with a note; the next Orchestrator reads it.
    fx.decide = () => next()
    await fx.plans.run(fx.dir, { note: 'One piece is fine, go on.' })
    await until(() => attentionOf(fx)?.kind === 'finished')
    expect(fx.orchestratorPrompts[1].prompt).toContain('One piece is fine, go on.')
  })

  it('a useless answer gets one retry in its session, then wakes the Strategist; only the model can say continue', async () => {
    const fx = fixture()
    approvedPlan(fx)
    fx.decide = () => ({ structured: { verdict: 'perhaps' } })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')
    expect(fx.orchestratorPrompts).toHaveLength(2)
    expect(fx.orchestratorPrompts[1].resumeSessionId).toBeTruthy()
    expect(fx.manager.runs(fx.dir)).toEqual([])
    const decision = fx.plans.snapshot(fx.dir).autopilot!.decisions
    expect(fx.plans.decisionRecord(fx.dir, 'p', decision).inputs).toHaveLength(2)
  })

  it('params that do not fit the machine count as a useless answer', async () => {
    const fx = fixture()
    approvedPlan(fx)
    fx.decide = () => ({ structured: { verdict: 'next', reason: 'ok', proposal: '', handoff: '', params: { taskSpec: null, scope: null } } })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')
    expect(attentionOf(fx)?.reason).toContain('taskSpec')
  })

  it('wakes the Strategist without a model call when the next task has no machine', async () => {
    const fx = fixture()
    approvedPlan(fx, { tasks: [{ id: 'one', title: 'First' }] })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'no_machine')
    expect(fx.orchestratorPrompts).toHaveLength(0)
  })

  it('wakes the Strategist at a checkpoint and at the unreviewed limit', async () => {
    const fx = fixture()
    approvedPlan(fx, { tasks: [{ id: 'one', title: 'First', machine: 'feature', checkpoint: true }, { id: 'two', title: 'Second', machine: 'feature' }] })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'checkpoint')
    expect(fx.orchestratorPrompts).toHaveLength(1)
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    const limited = fixture()
    approvedPlan(limited, { orchestrator: { maxUnreviewed: 1 } })
    await limited.plans.run(limited.dir)
    await until(() => attentionOf(limited)?.kind === 'review_due')
    expect(limited.file().tasks[1].status).toBe('pending')
  })

  it('a stuck plan says what holds it', async () => {
    const fx = fixture()
    approvedPlan(fx, { tasks: [{ id: 'one', title: 'First', machine: 'feature', status: 'blocked', reason: 'no key' }] })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'stuck')
    expect(attentionOf(fx)?.reason).toContain('no key')
    expect(fx.file().state).toBe('approved')
  })

  it('shadow mode shows the decision and carries it out on plan_run, without asking again', async () => {
    const fx = fixture()
    approvedPlan(fx, { orchestrator: { shadow: true } })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'shadow')
    expect(fx.manager.runs(fx.dir)).toEqual([])
    expect(events(fx)[0].decision).toMatchObject({ task: 'one' })
    await fx.plans.run(fx.dir)
    await until(() => fx.file().tasks[0].status === 'done' && attentionOf(fx)?.kind === 'shadow')
    expect(fx.orchestratorPrompts).toHaveLength(2) // one per task: the first decision was not asked again
  })

  it('shadow mode asks again when the plan changed since', async () => {
    const fx = fixture()
    approvedPlan(fx, { orchestrator: { shadow: true } })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'shadow')
    fx.plans.edit(fx.dir, 'p', fx.file().revision, [{ op: 'update', id: 'one', fields: { title: 'Changed' } }])
    await fx.plans.run(fx.dir)
    await until(() => fx.orchestratorPrompts.length === 2)
    expect(fx.manager.runs(fx.dir)).toEqual([])
  })

  it('a failed commit takes the status back', async () => {
    const fx = fixture()
    approvedPlan(fx)
    fx.failRun.on = 'commit'
    await fx.plans.run(fx.dir)
    await until(() => pipelineEvents.since(fx.dir, null, 0).some((e) => e.type === 'escalation'))
    expect(fx.file().tasks[0].status).toBe('pending')
  })

  it('run_failed reaches the Strategist as the plan holding', async () => {
    const fx = fixture()
    approvedPlan(fx)
    fx.failRun.on = 'commit'
    await fx.plans.run(fx.dir)
    await until(() => pipelineEvents.since(fx.dir, null, 0).some((e) => e.type === 'escalation'))
    await fx.manager.abandon(fx.dir, 'giving up')
    await until(() => attentionOf(fx)?.kind === 'run_failed')
    expect(attentionOf(fx)?.reason).toContain('giving up')
  })

  it('does not change the task a running step works on, and holds after the step when paused', async () => {
    const fx = fixture()
    approvedPlan(fx)
    let release: () => void = () => {}
    fx.holdImplement = new Promise<void>((r) => { release = r })
    await fx.plans.run(fx.dir)
    await until(() => fx.plans.snapshot(fx.dir).autopilot?.status === 'running' && fx.manager.activeRun(fx.dir)?.state.current === 'implement')
    const revision = fx.file().revision
    expect(() => fx.plans.edit(fx.dir, 'p', revision, [{ op: 'update', id: 'one', fields: { title: 'X' } }])).toThrow('is running')
    expect(fx.plans.edit(fx.dir, 'p', revision, [{ op: 'update', id: 'two', fields: { title: 'Y' } }]).revision).toBe(revision + 1)
    await expect(fx.manager.start(fx.dir, 'feature', { taskSpec: 'x' })).rejects.toThrow('plan_pause')
    expect(fx.plans.pause(fx.dir)).toBe('after_step')
    fx.holdImplement = null
    release()
    await until(() => attentionOf(fx)?.kind === 'paused')
    expect(fx.file().tasks[0].status).toBe('done')
    expect(fx.orchestratorPrompts).toHaveLength(1)
    expect(events(fx)).toEqual([])
  })

  it('says the autopilot is working while the Orchestrator decides or a step runs', async () => {
    const fx = fixture()
    approvedPlan(fx)
    expect(fx.plans.autopilotWorking(fx.dir)).toBeNull()
    let release: () => void = () => {}
    fx.holdImplement = new Promise<void>((r) => { release = r })
    await fx.plans.run(fx.dir)
    await until(() => fx.manager.activeRun(fx.dir)?.state.current === 'implement')
    expect(fx.plans.autopilotWorking(fx.dir)).toBe('p')
    // Pausing the run: working while the step ends (pausing), not once the run is paused.
    fx.manager.pause(fx.dir)
    expect(fx.plans.autopilotWorking(fx.dir)).toBe('p')
    fx.holdImplement = null
    release()
    await until(() => fx.manager.activeRun(fx.dir)?.state.status === 'paused')
    expect(fx.plans.autopilotWorking(fx.dir)).toBeNull()
    fx.manager.resume(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    expect(fx.plans.autopilotWorking(fx.dir)).toBeNull()
  })

  it('with pipelines turned off the autopilot does not start and says why; the plan stays as it was', async () => {
    const reason = 'Plans run through pipelines, which are off.'
    const fx = fixture({ runRefusal: () => reason })
    approvedPlan(fx)
    await expect(fx.plans.run(fx.dir)).rejects.toThrow(reason)
    expect(await fx.plans.control(fx.dir, 'run')).toBe(reason)
    expect(fx.plans.snapshot(fx.dir).autopilot).toBeNull()
    expect(fx.orchestratorPrompts).toHaveLength(0)
    // The other plan actions work.
    expect(fx.plans.status(fx.dir).next).toBe('one')
  })
})

describe('runs outside the plan', () => {
  it('pipeline_start without planTask touches nothing in the plan', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const before = fx.file()
    const { runId } = await fx.manager.start(fx.dir, 'feature', { taskSpec: 'hotfix' })
    await until(() => fx.manager.activeRun(fx.dir)?.isFinal() === true)
    expect(fx.file()).toEqual(before)
    expect(fx.committed[0]).not.toContain('Plan-Task')
    // Its end does reach the Strategist, as it always did.
    expect(pipelineEvents.since(fx.dir, runId, 0).find((e) => e.type === 'run_finished')?.data.quiet).toBeUndefined()
  })

  it('a run with planTask marks the task done without the autopilot, and the Strategist gets its end', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const { runId } = await fx.manager.start(fx.dir, 'feature', { taskSpec: 'x' }, { planTask: { plan: 'p', task: 'two' } })
    await until(() => fx.manager.activeRun(fx.dir)?.isFinal() === true)
    expect(fx.file().tasks[1].status).toBe('done')
    expect(fx.committed[0]).toContain('Plan-Task: p/two')
    expect(pipelineEvents.since(fx.dir, runId, 0).find((e) => e.type === 'run_finished')?.data.quiet).toBeUndefined()
    expect(fx.orchestratorPrompts).toHaveLength(0)
  })

  it('refuses a link to a task that does not exist', async () => {
    const fx = fixture()
    approvedPlan(fx)
    await expect(fx.manager.start(fx.dir, 'feature', { taskSpec: 'x' }, { planTask: { plan: 'p', task: 'nope' } })).rejects.toThrow('no task "nope"')
  })

  it('a run started while the Orchestrator decides drops its call and holds the plan until plan_run', async () => {
    const fx = fixture()
    approvedPlan(fx)
    let finishDecision: (result: HeadlessResult) => void = () => {}
    const deciding = new Promise<HeadlessResult>((resolve) => { finishDecision = resolve })
    const startAgent = fx.manager.startAgent.bind(fx.manager)
    let cancelled = false
    fx.manager.startAgent = (projectPath, request) => {
      if (!request.label.includes('plan-orchestrator')) return startAgent(projectPath, request)
      return { result: deciding, cancel: async () => { cancelled = true } }
    }
    await fx.plans.run(fx.dir)
    await until(() => fx.plans.snapshot(fx.dir).autopilot?.status === 'deciding' && cancelled === false && fx.plans.snapshot(fx.dir).autopilot!.decisions === 1)
    await new Promise((r) => setTimeout(r, 5))
    await fx.manager.start(fx.dir, 'feature', { taskSpec: 'hotfix' })
    expect(cancelled).toBe(true)
    expect(attentionOf(fx)?.kind).toBe('outside_run')
    expect(events(fx)).toEqual([]) // whoever started the run knows
    finishDecision({ ok: true, sessionId: 's', structured: next().structured, finalText: null, costUsd: 0, warnings: [], error: null })
    await until(() => fx.manager.activeRun(fx.dir)?.isFinal() === true)
    await new Promise((r) => setTimeout(r, 20))
    expect(fx.manager.runs(fx.dir)).toHaveLength(1)
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
  })
})

describe('tools', () => {
  it('creates, approves, activates, edits and reports a plan', async () => {
    const fx = fixture()
    expect((await call(fx, 'plan_list')).text).toContain('No plans yet')
    expect((await call(fx, 'plan_guide')).text).toBe('guide')
    expect((await call(fx, 'plan_create', { id: 'p', title: 'P', tasks: [{ id: 'a', title: 'A', machine: 'feature' }] })).text).toContain('draft')
    const invalid = await call(fx, 'plan_create', { id: 'q', title: 'Q', tasks: [{ id: 'a', title: 'A', after: ['z'] }] })
    expect(invalid.isError).toBe(true)
    expect(existsSync(join(fx.dir, 'aide', 'plans', 'q.json'))).toBe(false)
    expect((await call(fx, 'plan_activate', { planId: 'p' })).isError).toBe(true)
    await call(fx, 'plan_approve', { planId: 'p' })
    await call(fx, 'plan_activate', { planId: 'p' })
    const edited = JSON.parse((await call(fx, 'plan_edit', { baseRevision: 2, ops: [{ op: 'add', task: { id: 'b', title: 'B' } }] })).text)
    expect(edited.revision).toBe(3)
    expect(edited.changed).toEqual([expect.objectContaining({ id: 'b' })])
    const status = JSON.parse((await call(fx, 'plan_status')).text)
    expect(status).toMatchObject({ id: 'p', active: true, done: 0, total: 2, next: 'a', revision: 3 })
    expect(JSON.parse((await call(fx, 'plan_get', { taskId: 'b' })).text).title).toBe('B')
    expect((await call(fx, 'plan_run')).isError).toBe(true) // no orchestrator prompt yet
  })

  it('pipeline_wait without runId covers the plan, and a timeout gives one line of state', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const tick = await call(fx, 'pipeline_wait', { timeoutSec: 0.01 })
    expect(tick.text).toContain('Plan p 0/2')
    expect(tick.text).toContain('nothing needs checking')
    const waiting = call(fx, 'plan_run', { wait: 5 })
    const result = await waiting
    expect(result.text).toContain('plan_attention')
    expect(result.text).toContain('"kind":"finished"')
  })

  it('tells a waiter on a 5-minute cache to stop waiting', async () => {
    const fx = fixture()
    fx.server = new McpServer({ name: 'aide', version: '1', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: '1', launcherPath: 'x', manager: fx.manager, plans: fx.plans, cacheTtl: () => '5m' })))
    expect((await call(fx, 'pipeline_wait', { timeoutSec: 0.01 })).text).toContain('Stop waiting')
  })
})

describe('decision schema', () => {
  it('is strict: every open param required and nullable', () => {
    const schema = decisionSchema({ a: { type: 'string' }, b: { type: 'string[]', required: false } }) as { properties: { params: { required: string[]; properties: Record<string, { type: unknown }> } } }
    expect(schema.properties.params.required).toEqual(['a', 'b'])
    expect(schema.properties.params.properties.a.type).toEqual(['string', 'null'])
    expect(schema.properties.params.properties.b.type).toEqual(['array', 'null'])
  })
})

describe('remote plan view', () => {
  it('shows the tasks with their history; the brief says when the plan needs someone', async () => {
    const fx = fixture()
    approvedPlan(fx)
    expect(buildRemotePlanView({ plans: [], activeId: null, autopilot: null, journal: [] })).toBeNull()
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    const snapshot = fx.plans.snapshot(fx.dir)
    const view = buildRemotePlanView(snapshot) as Exclude<ReturnType<typeof buildRemotePlanView>, null> & { active: { tasks: Array<{ id: string; history: Array<{ kind: string; decision?: number; runId?: string }> }> } }
    const history = view.active.tasks[0].history
    expect(history.map((h) => h.kind)).toEqual(['decision', 'run'])
    expect(history[0].decision).toBe(1)
    const runId = history[1].runId!
    // The history goes down to every step visit, and the Orchestrator's call keeps its input and answer.
    expect(fx.plans.runVisits(fx.dir, runId).map((v) => [v.node, v.agent])).toEqual([['implement', true], ['prep', true], ['commit', false]])
    const record = fx.plans.decisionRecord(fx.dir, 'p', 1)
    expect(record.inputs).toHaveLength(1)
    expect(record.decision).toMatchObject({ verdict: 'next' })
    expect(buildRemotePlanView(snapshot, { brief: true })).toEqual({ title: 'P', needsAttention: false })
  })
})

describe('the Orchestrator on escalations inside a step', () => {
  const isEscalationCall = (request: AgentRequest): boolean => JSON.stringify(request.outputSchema ?? {}).includes('"escalate"')
  const blockedOnce = (fx: Fixture): void => {
    let visits = 0
    fx.implement = () => ({ structured: { status: ++visits === 1 ? 'plan_wrong' : 'done', summary: visits === 1 ? 'The spec names a file that does not exist.' : 'did it', docsChanged: [], pipelineIssues: [] } })
  }
  const guardedPlan = (fx: Fixture, orchestrator: Record<string, unknown>): void => approvedPlan(fx, {
    orchestrator,
    tasks: [{ id: 'one', title: 'First', machine: 'guarded', spec: 'docs/x.md#one', acceptance: ['works'] }]
  })
  const escalationEvents = (fx: Fixture): Array<Record<string, unknown>> => pipelineEvents.since(fx.dir, null, 0).filter((e) => e.type === 'escalation' && e.data.quiet !== true).map((e) => e.data)

  it('answers a kind the plan lets it answer; the Strategist is not woken and the answer reaches the step', async () => {
    const fx = fixture()
    guardedPlan(fx, { escalations: ['step'] })
    blockedOnce(fx)
    const instructions: string[] = []
    fx.decide = (request) => {
      if (!isEscalationCall(request)) return next()
      return { structured: { verdict: 'answer', action: 'retry', text: 'Create the file; the spec means src/new.ts.', reason: 'The spec decides it.', proposal: '' } }
    }
    const implement = fx.implement
    fx.implement = (request) => { instructions.push(request.prompt + request.systemAppend); return implement(request) }
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    const escalationCall = fx.orchestratorPrompts.find(isEscalationCall)!
    expect(escalationCall).toMatchObject({ permissions: 'read-only' })
    expect(escalationCall.prompt).toContain('The implementer says the task cannot be done as written.')
    expect(escalationCall.prompt).toContain('The spec names a file that does not exist.')
    // The whole plan, not just the task.
    expect(escalationCall.prompt).toContain('acceptance: works')
    expect(JSON.stringify(escalationCall.outputSchema)).not.toContain('"stop"')

    expect(escalationEvents(fx)).toEqual([])
    const state = fx.manager.runState(fx.dir, fx.manager.runs(fx.dir)[0].runId)!
    expect(state.escalations[0].answer).toMatchObject({ action: 'retry', by: 'orchestrator', text: 'Create the file; the spec means src/new.ts.' })
    expect(state.escalations[0].orchestrator).toMatchObject({ status: 'answered' })
    expect(instructions[1]).toContain('Create the file; the spec means src/new.ts.')
    const journal = fx.plans.snapshot(fx.dir).journal.filter((e) => e.kind === 'decision')
    expect(journal.map((e) => e.kind === 'decision' && e.verdict)).toEqual(['next', 'answer'])
    expect(fx.plans.snapshot(fx.dir).autopilot?.answering ?? null).toBeNull()
  })

  it('passes on what it cannot decide, with its reason and proposal', async () => {
    const fx = fixture()
    guardedPlan(fx, { escalations: ['step'] })
    blockedOnce(fx)
    fx.decide = (request) => isEscalationCall(request)
      ? { structured: { verdict: 'escalate', action: null, text: '', reason: 'The task conflicts with task two.', proposal: 'Drop the file from the spec.' } }
      : next()
    await fx.plans.run(fx.dir)
    await until(() => escalationEvents(fx).length === 1)
    expect(escalationEvents(fx)[0]).toMatchObject({ orchestrator: { status: 'escalated', reason: 'The task conflicts with task two.', proposal: 'Drop the file from the spec.' } })
    const waited = await call(fx, 'pipeline_wait', { since: 0, timeoutSec: 1 })
    expect(waited.text).toContain('passed on by the Orchestrator')

    // The Strategist answers; a wait from an older since does not get the escalation again.
    const pending = fx.manager.activeRun(fx.dir)!.pendingEscalation()!
    await call(fx, 'pipeline_answer', { escalationId: pending.id, action: 'retry', text: 'Go on without the file.' })
    await until(() => attentionOf(fx)?.kind === 'finished')
    const again = await call(fx, 'pipeline_wait', { since: 0, timeoutSec: 1 })
    expect(again.text).toContain('finished')
    expect(fx.manager.runState(fx.dir, fx.manager.runs(fx.dir)[0].runId)!.escalations[0].answer?.by).toBe('strategist')
  })

  it('in shadow mode shows the answer it would give instead of giving it', async () => {
    const fx = fixture()
    guardedPlan(fx, { escalations: ['step'], shadow: false })
    fx.plans.edit(fx.dir, 'p', fx.file().revision, [{ op: 'set', orchestrator: { cli: 'claude-code', prompt: 'CHECK-THIS', escalations: ['step'], shadow: true } }])
    blockedOnce(fx)
    fx.decide = (request) => isEscalationCall(request)
      ? { structured: { verdict: 'answer', action: 'continue', text: 'Fine as it is.', reason: 'Nothing to do.', proposal: '' } }
      : next()
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'shadow')
    await fx.plans.run(fx.dir)
    await until(() => escalationEvents(fx).length === 1)
    expect(escalationEvents(fx)[0]).toMatchObject({ orchestrator: { status: 'shadow', wouldAnswer: { action: 'continue', text: 'Fine as it is.' } } })
    expect(fx.manager.activeRun(fx.dir)!.pendingEscalation()).not.toBeNull()
  })

  it('leaves kinds the plan does not name, and decisions for the user, to them', async () => {
    const fx = fixture()
    guardedPlan(fx, { escalations: ['limit'] })
    blockedOnce(fx)
    await fx.plans.run(fx.dir)
    await until(() => escalationEvents(fx).length === 1)
    expect(fx.orchestratorPrompts.filter(isEscalationCall)).toHaveLength(0)
    expect(escalationEvents(fx)[0].orchestrator).toBeUndefined()
  })

  it('a plan attention the Strategist dealt with is not handed out again to a wait without since', async () => {
    const fx = fixture()
    approvedPlan(fx, { orchestrator: { shadow: true } })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'shadow')
    expect((await call(fx, 'pipeline_wait', { timeoutSec: 1 })).text).toContain('shadow')
    fx.plans.pause(fx.dir)
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'shadow' && events(fx).length === 2)
    const waited = await call(fx, 'pipeline_wait', { timeoutSec: 1 })
    // The first shadow attention was carried out; only the second one is handed out.
    expect(pipelineEvents.since(fx.dir, null, 0).filter((e) => e.type === 'plan_attention' && e.data.resolved !== true)).toHaveLength(1)
    expect(waited.text).toContain('two')
  })
})

describe('commits made outside the plan', () => {
  const twoTasks = (machine: string): Record<string, unknown> => ({ tasks: [
    { id: 'one', title: 'First', machine },
    { id: 'two', title: 'Second', machine, after: ['one'] }
  ] })
  const section = (prompt: string): string | null => /## Commits made outside the plan since the last step\n\n([\s\S]*?)(\n\n## |$)/.exec(prompt)?.[1] ?? null

  it('with one repo lists them as before, without a repo prefix', async () => {
    const since: string[] = []
    const fx = fixture({ headSha: async (cwd) => `${cwd}@head`, commitsSince: async (cwd, from) => { since.push(`${cwd} ${from}`); return ['ccc3333 Hand fix'] } })
    approvedPlan(fx)
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    expect(section(fx.orchestratorPrompts[1].prompt)).toBe('ccc3333 Hand fix')
    expect(since).toEqual([`${fx.dir} ${fx.dir}@head`])
    expect(fx.plans.snapshot(fx.dir).autopilot?.lastCommits).toEqual({ root: `${fx.dir}@head` })
  })

  it('with several repos asks each repo since its own commit and prefixes the lines', async () => {
    const fx = fixture({
      gitSetup: (dir) => ({ mode: 'git', repos: [{ id: 'web', path: 'frontend', abs: join(dir, 'frontend') }, { id: 'api', path: 'api', abs: join(dir, 'api') }], commits: true }),
      headSha: async (cwd) => `${cwd.endsWith('frontend') ? 'web' : 'api'}-head`,
      commitsSince: async (cwd, from) => [`${from === 'web-head' && cwd.endsWith('frontend') ? 'aaa1111' : 'bbb2222'} Hand fix`]
    })
    approvedPlan(fx, twoTasks('web'))
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    expect(section(fx.orchestratorPrompts[1].prompt)).toBe('web: aaa1111 Hand fix\napi: bbb2222 Hand fix')
    expect(fx.plans.snapshot(fx.dir).autopilot?.lastCommits).toEqual({ web: 'web-head', api: 'api-head' })
    // The journal keeps the repo of each commit: the Orchestrator's journal lines and the plan views label them.
    const runs = fx.plans.snapshot(fx.dir).journal.filter((e) => e.kind === 'run')
    expect(runs.map((e) => e.kind === 'run' ? { commits: e.commits, repos: e.repos } : null)).toEqual([{ commits: ['sha1'], repos: ['web'] }, { commits: ['sha2'], repos: ['web'] }])
    expect(fx.orchestratorPrompts[1].prompt).toContain('run of one: success (web sha1)')
    const view = buildRemotePlanView(fx.plans.snapshot(fx.dir)) as unknown as { active: { tasks: Array<{ id: string; history: Array<{ kind: string; repos?: string[] }> }> } }
    expect(view.active.tasks.find((t) => t.id === 'one')?.history.find((h) => h.kind === 'run')).toMatchObject({ repos: ['web'] })
  })

  it('a single-repo run journals its commits without repos', async () => {
    const fx = fixture()
    approvedPlan(fx)
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    const run = fx.plans.snapshot(fx.dir).journal.find((e) => e.kind === 'run')
    expect(run).toMatchObject({ commits: ['sha1'] })
    expect(run && 'repos' in run).toBe(false)
    expect(fx.orchestratorPrompts[1].prompt).toContain('run of one: success (sha1)')
  })

  it('is left out when AIDE does not commit in the project', async () => {
    const fx = fixture({
      gitSetup: (dir) => ({ mode: 'git', repos: [{ id: 'root', path: '.', abs: dir }], commits: false }),
      commitsSince: async () => ['ccc3333 Hand fix']
    })
    approvedPlan(fx)
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    expect(fx.orchestratorPrompts[1].prompt).not.toContain('Commits made outside the plan')
    expect(fx.plans.snapshot(fx.dir).autopilot?.lastCommits).toEqual({})
  })

  it('reads the old lastCommit of an autopilot state as the root repo', async () => {
    const since: string[] = []
    const fx = fixture({ commitsSince: async (cwd, from) => { since.push(`${cwd} ${from}`); return [] } })
    approvedPlan(fx)
    const file = join(fx.dir, '.aide', 'plans', 'p', 'autopilot.json')
    mkdirSync(join(fx.dir, '.aide', 'plans', 'p'), { recursive: true })
    writeFileSync(file, JSON.stringify({ planId: 'p', status: 'held', task: null, runId: null, lastCommit: 'old-sha', unreviewed: 0, attention: null, pending: null, decisions: 0, lastEventId: 0, updatedAt: new Date().toISOString() }))
    const auto = fx.plans.snapshot(fx.dir).autopilot
    expect(auto?.lastCommits).toEqual({ root: 'old-sha' })
    expect(auto && 'lastCommit' in auto).toBe(false)
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')
    // The first decision already reads the migrated commit.
    expect(since[0]).toBe(`${fx.dir} old-sha`)
  })
})

describe('pipeline_hello', () => {
  it("reports the project's git mode in one line", async () => {
    const fx = fixture()
    expect((await call(fx, 'pipeline_hello')).text).toContain('\nProject git: root repo; commits on.\n')
    const repos = fixture({ gitSetup: (dir) => ({ mode: 'git', repos: [{ id: 'web', path: 'frontend', abs: join(dir, 'frontend') }, { id: 'api', path: 'services/api', abs: join(dir, 'services/api') }], commits: false }) })
    expect((await call(repos, 'pipeline_hello')).text).toContain('\nProject git: repos web=frontend, api=services/api; commits off.\n')
  })
})

describe('hardening: orchestrator races & pre-apply freshness', () => {
  interface Deferred<T> {
    promise: Promise<T>
    resolve: (value: T) => void
  }
  const deferred = <T,>(): Deferred<T> => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => { resolve = r })
    return { promise, resolve }
  }
  const nextSettled = (fx: Fixture): Promise<number> => new Promise((resolve) => {
    const onSettled = (projectPath: string, gen: number): void => {
      if (projectPath !== fx.dir) return
      fx.plans.off('decision-settled', onSettled)
      resolve(gen)
    }
    fx.plans.on('decision-settled', onSettled)
  })
  const waitChanged = (fx: Fixture, predicate: () => boolean): Promise<void> => {
    if (predicate()) return Promise.resolve()
    return new Promise((resolve) => {
      const onChanged = (projectPath: string): void => {
        if (projectPath !== fx.dir || !predicate()) return
        fx.plans.off('changed', onChanged)
        resolve()
      }
      fx.plans.on('changed', onChanged)
    })
  }
  const seedLastCommit = (fx: Fixture, sha = 'base-sha'): void => {
    const dir = join(fx.dir, '.aide', 'plans', 'p')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'autopilot.json'), JSON.stringify({
      planId: 'p', status: 'held', task: null, runId: null, lastCommits: { root: sha }, unreviewed: 0,
      attention: null, pending: null, decisions: 0, lastEventId: 0, updatedAt: new Date().toISOString()
    }))
  }
  const holdOrchestrator = (fx: Fixture): {
    ready: Promise<void>
    finish: (partial?: Partial<HeadlessResult>) => void
    cancelled: () => boolean
  } => {
    let isCancelled = false
    const readyDef = deferred<void>()
    const resultDef = deferred<HeadlessResult>()
    const startAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (!request.label.includes('plan-orchestrator')) return startAgent(projectPath, request)
      fx.orchestratorPrompts.push(request)
      readyDef.resolve()
      return { result: resultDef.promise, cancel: async () => { isCancelled = true } }
    }
    return {
      ready: readyDef.promise,
      finish: (partial = next()) => resultDef.resolve({ ok: true, sessionId: 's-held', structured: null, finalText: null, costUsd: 0.01, warnings: [], error: null, ...partial }),
      cancelled: () => isCancelled
    }
  }
  const notesOf = (fx: Fixture, planId = 'p'): string[] => {
    const file = join(fx.dir, '.aide', 'plans', planId, 'journal.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { kind: string; text?: string })
      .filter((e) => e.kind === 'note' && typeof e.text === 'string')
      .map((e) => e.text!)
  }

  it('reserves the orchestrator slot synchronously before the first await so concurrent plan_run and decide calls cannot overlap', async () => {
    const promptStarted = deferred<void>()
    const promptGate = deferred<string[]>()
    let commitsCalls = 0
    const fx = fixture({
      commitsSince: async () => {
        if (++commitsCalls === 1) {
          promptStarted.resolve()
          return promptGate.promise
        }
        return []
      }
    })
    approvedPlan(fx)
    seedLastCommit(fx)

    // First plan_run starts decide() and synchronously reserves the slot before any await.
    await fx.plans.run(fx.dir)
    expect(fx.orchestratorPrompts).toHaveLength(0)
    expect(fx.plans.autopilotWorking(fx.dir)).toBe('p')

    // A concurrent plan_run immediately sees the synchronously reserved slot and refuses.
    await expect(fx.plans.run(fx.dir)).rejects.toThrow('Orchestrator is deciding')
    await promptStarted.promise
    // A concurrent recover() (which invokes decide() directly) is also a no-op.
    fx.plans.recover(fx.dir)
    expect(commitsCalls).toBe(1)

    const finished = waitChanged(fx, () => attentionOf(fx)?.kind === 'finished')
    promptGate.resolve([])
    await finished
    // Exactly one Orchestrator call per task (no overlapping duplicate for task one).
    expect(fx.orchestratorPrompts).toHaveLength(2)
  })

  it('plan_pause during async prompt preparation cancels the slot and exits without spawning the CLI or writing results', async () => {
    const promptStarted = deferred<void>()
    const promptGate = deferred<string[]>()
    const fx = fixture({
      commitsSince: async () => {
        promptStarted.resolve()
        return promptGate.promise
      }
    })
    approvedPlan(fx)
    seedLastCommit(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await promptStarted.promise
    expect(fx.orchestratorPrompts).toHaveLength(0)
    expect(fx.plans.pause(fx.dir)).toBe('held')
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(attentionOf(fx)?.kind).toBe('paused')

    promptGate.resolve(['abc1234 outside commit'])
    await settled

    expect(fx.orchestratorPrompts).toHaveLength(0)
    expect(fx.plans.snapshot(fx.dir).autopilot?.decisions).toBe(0)
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(fx.manager.runs(fx.dir)).toEqual([])
  })

  it('an outside run started during async prompt preparation cancels the slot without spawning the CLI', async () => {
    const promptStarted = deferred<void>()
    const promptGate = deferred<string[]>()
    const fx = fixture({
      commitsSince: async () => {
        promptStarted.resolve()
        return promptGate.promise
      }
    })
    approvedPlan(fx)
    seedLastCommit(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await promptStarted.promise
    expect(fx.orchestratorPrompts).toHaveLength(0)

    const outsideDone = waitChanged(fx, () => fx.manager.activeRun(fx.dir)?.isFinal() === true)
    await fx.manager.start(fx.dir, 'feature', { taskSpec: 'hotfix' })
    expect(attentionOf(fx)?.kind).toBe('outside_run')
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')

    promptGate.resolve([])
    await Promise.all([settled, outsideDone])

    expect(fx.orchestratorPrompts).toHaveLength(0)
    expect(fx.plans.snapshot(fx.dir).autopilot?.decisions).toBe(0)
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(fx.manager.runs(fx.dir)).toHaveLength(1)
  })

  it('forget (project close) during async prompt preparation cancels the slot without spawning the CLI', async () => {
    const promptStarted = deferred<void>()
    const promptGate = deferred<string[]>()
    const fx = fixture({
      commitsSince: async () => {
        promptStarted.resolve()
        return promptGate.promise
      }
    })
    approvedPlan(fx)
    seedLastCommit(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await promptStarted.promise
    expect(fx.orchestratorPrompts).toHaveLength(0)

    fx.plans.forget(fx.dir)
    promptGate.resolve([])
    await settled

    expect(fx.orchestratorPrompts).toHaveLength(0)
    expect(fx.plans.snapshot(fx.dir).autopilot?.decisions).toBe(0)
    expect(fx.manager.runs(fx.dir)).toEqual([])
  })

  it('generation id prevents a cancelled earlier decide() from releasing or clobbering a newer decide() slot', async () => {
    const started1 = deferred<void>()
    const started2 = deferred<void>()
    const gate1 = deferred<string[]>()
    const gate2 = deferred<string[]>()
    let calls = 0
    const fx = fixture({
      commitsSince: async () => {
        calls++
        if (calls === 1) { started1.resolve(); return gate1.promise }
        if (calls === 2) { started2.resolve(); return gate2.promise }
        return []
      }
    })
    approvedPlan(fx)
    seedLastCommit(fx)

    // Gen 1 enters prompt prep (suspends in commitsSince #1), then is paused.
    const settled1 = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await started1.promise
    expect(fx.plans.pause(fx.dir)).toBe('held')

    // Gen 2 immediately starts and enters prompt prep (suspends in commitsSince #2) before Gen 1 resolves.
    await fx.plans.run(fx.dir)
    await started2.promise

    // Gen 1 now resolves: wait for Gen 1's decide() to settle completely.
    gate1.resolve([])
    await settled1
    expect(fx.orchestratorPrompts).toHaveLength(0)
    // Gen 1 must NOT have deleted Gen 2's slot.
    await expect(fx.plans.run(fx.dir)).rejects.toThrow('Orchestrator is deciding')

    // Gen 2 resolves and finishes the plan normally.
    const finished = waitChanged(fx, () => attentionOf(fx)?.kind === 'finished')
    gate2.resolve([])
    await finished
    expect(fx.orchestratorPrompts).toHaveLength(2)
  })

  it('keeps the project reserved during deferred CLI cancellation so immediate plan_run cannot spawn an overlapping CLI', async () => {
    const fx = fixture()
    approvedPlan(fx, { tasks: [{ id: 'one', title: 'First', machine: 'feature' }] })

    const cliStarted = deferred<void>()
    const resultGate = deferred<HeadlessResult>()
    const cancelGate = deferred<void>()
    let cancelCalled = false
    let orchestratorCalls = 0
    const origStartAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (!request.label.includes('plan-orchestrator')) return origStartAgent(projectPath, request)
      orchestratorCalls++
      fx.orchestratorPrompts.push(request)
      if (orchestratorCalls === 1) {
        cliStarted.resolve()
        return {
          result: resultGate.promise,
          cancel: async () => {
            cancelCalled = true
            await cancelGate.promise
          }
        }
      }
      return origStartAgent(projectPath, request)
    }

    const settled1 = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await cliStarted.promise

    // Pause initiates async process cancellation.
    expect(fx.plans.pause(fx.dir)).toBe('held')
    expect(cancelCalled).toBe(true)
    expect(fx.plans.autopilotWorking(fx.dir)).toBe('p')

    // Immediate plan_run while the first CLI is still terminating must be refused.
    await expect(fx.plans.run(fx.dir)).rejects.toThrow('still stopping')
    expect(orchestratorCalls).toBe(1)

    // Even if handle.result settles before handle.cancel() finishes killing the process tree,
    // the slot must stay reserved until handle.cancel() completes.
    resultGate.resolve({ ok: false, sessionId: null, structured: null, finalText: null, costUsd: 0, warnings: [], error: { code: 'cancelled', message: 'killed' } })
    await Promise.resolve()
    await expect(fx.plans.run(fx.dir)).rejects.toThrow('still stopping')
    expect(orchestratorCalls).toBe(1)

    // Once cancellation completes, the slot releases and a subsequent plan_run succeeds.
    cancelGate.resolve()
    await settled1
    expect(fx.plans.autopilotWorking(fx.dir)).toBeNull()

    const finished = waitChanged(fx, () => attentionOf(fx)?.kind === 'finished')
    await fx.plans.run(fx.dir)
    await finished
    expect(orchestratorCalls).toBe(2)
  })

  it('pausing while startStep awaits deferred gitSetup keeps exclusive ownership and enforces after_step', async () => {
    let blockStart = false
    const startEntered = deferred<void>()
    const startGate = deferred<GitSetup>()
    const fx = fixture({
      gitSetup: async (dir) => {
        const setup: GitSetup = { mode: 'git', repos: [{ id: 'root', path: '.', abs: dir }], commits: true }
        if (blockStart) {
          startEntered.resolve()
          return startGate.promise
        }
        return setup
      }
    })
    approvedPlan(fx)

    // Let Orchestrator finish task "one" cleanly, then pause inside startStep()'s manager.start() -> gitSetup().
    const origStartAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (request.label.includes('plan-orchestrator')) blockStart = true
      return origStartAgent(projectPath, request)
    }

    await fx.plans.run(fx.dir)
    await startEntered.promise

    // Pause while manager.start() is in flight: must report 'after_step', not 'held'.
    expect(fx.plans.pause(fx.dir)).toBe('after_step')
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('deciding')
    // Exclusive ownership is preserved through run creation: a concurrent plan_run cannot enter.
    await expect(fx.plans.run(fx.dir)).rejects.toThrow('Orchestrator is deciding')

    const paused = waitChanged(fx, () => attentionOf(fx)?.kind === 'paused')
    blockStart = false
    startGate.resolve({ mode: 'git', repos: [{ id: 'root', path: '.', abs: fx.dir }], commits: true })
    await paused

    // Task one completed and the plan paused cleanly before task two without a second Orchestrator call.
    expect(fx.file().tasks.map((t) => t.status)).toEqual(['done', 'pending'])
    expect(fx.orchestratorPrompts).toHaveLength(1)
  })

  it('concurrent plan_run and pause while starting a shadow pending step preserve exclusive ownership and enforce after_step', async () => {
    let blockStart = false
    const startEntered = deferred<void>()
    const startGate = deferred<GitSetup>()
    const fx = fixture({
      gitSetup: async (dir) => {
        const setup: GitSetup = { mode: 'git', repos: [{ id: 'root', path: '.', abs: dir }], commits: true }
        if (blockStart) {
          startEntered.resolve()
          return startGate.promise
        }
        return setup
      }
    })
    approvedPlan(fx, { orchestrator: { shadow: true } })

    const shadowHeld = waitChanged(fx, () => attentionOf(fx)?.kind === 'shadow')
    await fx.plans.run(fx.dir)
    await shadowHeld
    expect(fx.orchestratorPrompts).toHaveLength(1)

    blockStart = true
    const first = fx.plans.run(fx.dir)
    await startEntered.promise
    // Second concurrent plan_run must be refused while startStep awaits manager.start().
    await expect(fx.plans.run(fx.dir)).rejects.toThrow('Orchestrator is deciding')
    // Pausing during shadow startStep must also report and enforce 'after_step'.
    expect(fx.plans.pause(fx.dir)).toBe('after_step')

    const paused = waitChanged(fx, () => attentionOf(fx)?.kind === 'paused')
    blockStart = false
    startGate.resolve({ mode: 'git', repos: [{ id: 'root', path: '.', abs: fx.dir }], commits: true })
    await first
    await paused
    // Shadow pending decision ran task one, then paused cleanly before task two with no overlapping Orchestrator call.
    expect(fx.file().tasks.map((t) => t.status)).toEqual(['done', 'pending'])
    expect(fx.orchestratorPrompts).toHaveLength(1)
  })

  it('afterStep re-reads AutopilotState after awaiting lastCommits and merges only step-completion fields', async () => {
    const headGate = deferred<string | null>()
    const headStarted = deferred<void>()
    const fx = fixture({
      headSha: async () => {
        headStarted.resolve()
        return headGate.promise
      }
    })
    approvedPlan(fx, {
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })

    await fx.plans.run(fx.dir)
    await headStarted.promise

    // Ask to pause after the step (silent hold so announce() does not overwrite lastEventId).
    expect(fx.plans.pause(fx.dir)).toBe('after_step')

    // Simulate concurrent AutopilotState updates while afterStep is suspended on headSha.
    const autoPath = join(fx.dir, '.aide', 'plans', 'p', 'autopilot.json')
    const current = JSON.parse(readFileSync(autoPath, 'utf8')) as Record<string, unknown>
    writeFileSync(autoPath, JSON.stringify({
      ...current,
      decisions: 42,
      lastEventId: 99,
      unreviewed: 3,
      answering: null,
      pending: { task: 'two', decision: next().structured, revision: 2 }
    }, null, 2))

    const paused = waitChanged(fx, () => attentionOf(fx)?.kind === 'paused')
    headGate.resolve('head-after-one')
    await paused

    const saved = fx.plans.snapshot(fx.dir).autopilot!
    // Step-completion fields merged cleanly:
    expect(saved.task).toBe('one')
    expect(saved.runId).toBe(fx.manager.runs(fx.dir)[0].runId)
    expect(saved.lastCommits).toEqual({ root: 'head-after-one' })
    expect(saved.unreviewed).toBe(4) // incremented from latest (3), not stale (0)
    // Concurrent updates preserved (not clobbered by pre-await snapshot):
    expect(saved.decisions).toBe(42)
    expect(saved.lastEventId).toBe(99)
    expect(saved.answering ?? null).toBeNull()
    expect(saved.pending?.task).toBe('two')
  })

  it('discards a stale non-shadow decision with a journal note when plan.revision changes while the Orchestrator thinks', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const held = holdOrchestrator(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await held.ready

    const rev = fx.file().revision
    fx.plans.edit(fx.dir, 'p', rev, [{ op: 'update', id: 'two', fields: { title: 'Edited while deciding' } }])

    held.finish()
    await settled

    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(fx.manager.runs(fx.dir)).toEqual([])
    expect(fx.plans.autopilotWorking(fx.dir)).toBeNull()
    expect(notesOf(fx).some((n) => n.includes('Discarded stale Orchestrator decision') && n.includes(`revision changed from ${rev} to ${rev + 1}`))).toBe(true)
  })

  it('discards a stale shadow decision without saving pending or emitting shadow attention when plan.revision changes', async () => {
    const fx = fixture()
    approvedPlan(fx, { orchestrator: { shadow: true } })
    const held = holdOrchestrator(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await held.ready

    const rev = fx.file().revision
    fx.plans.edit(fx.dir, 'p', rev, [{ op: 'update', id: 'one', fields: { title: 'Changed' } }])

    held.finish()
    await settled

    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(fx.plans.snapshot(fx.dir).autopilot?.pending).toBeNull()
    expect(attentionOf(fx)?.kind).not.toBe('shadow')
    expect(events(fx)).toEqual([])
    expect(fx.manager.runs(fx.dir)).toEqual([])
    expect(notesOf(fx).some((n) => n.includes('Discarded stale Orchestrator decision') && n.includes('revision changed'))).toBe(true)
  })

  it('discards a stale decision when the plan is no longer active', async () => {
    const fx = fixture()
    approvedPlan(fx)
    fx.plans.create(fx.dir, { id: 'q', title: 'Q', tasks: [{ id: 'a', title: 'A', machine: 'feature' }] })
    fx.plans.approve(fx.dir, 'q')
    const held = holdOrchestrator(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await held.ready

    // Switch active plan on disk while p's Orchestrator is still thinking.
    writeFileSync(join(fx.dir, '.aide', 'plans', 'active.json'), JSON.stringify({ planId: 'q' }))

    held.finish()
    await settled

    const autoP = JSON.parse(readFileSync(join(fx.dir, '.aide', 'plans', 'p', 'autopilot.json'), 'utf8')) as { status: string }
    expect(autoP.status).toBe('held')
    expect(fx.manager.runs(fx.dir)).toEqual([])
    expect(notesOf(fx, 'p').some((n) => n.includes('no longer active'))).toBe(true)
  })

  it('discards a stale decision when nextTask changes even without a revision bump', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const held = holdOrchestrator(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await held.ready

    // Mark task "one" done on disk without incrementing revision so nextTask becomes "two".
    const plan = fx.file()
    plan.tasks[0].status = 'done'
    writeFileSync(join(fx.dir, 'aide', 'plans', 'p.json'), JSON.stringify(plan, null, 2))

    held.finish()
    await settled

    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(fx.manager.runs(fx.dir)).toEqual([])
    expect(notesOf(fx).some((n) => n.includes('next task changed from "one" to "two"'))).toBe(true)
  })

  it('discards a stale decision when the task machine changes even without a revision bump', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const held = holdOrchestrator(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await held.ready

    const plan = fx.file()
    plan.tasks[0].machine = 'guarded'
    writeFileSync(join(fx.dir, 'aide', 'plans', 'p.json'), JSON.stringify(plan, null, 2))

    held.finish()
    await settled

    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(fx.manager.runs(fx.dir)).toEqual([])
    expect(notesOf(fx).some((n) => n.includes('machine changed from "feature" to "guarded"'))).toBe(true)
  })

  it('discards a stale decision when task fixed params change, but accepts identical params with reordered keys', async () => {
    const fxChanged = fixture()
    approvedPlan(fxChanged, { tasks: [{ id: 'one', title: 'First', machine: 'feature', params: { taskSpec: 'FROM-PLAN-1' } }] })
    const heldChanged = holdOrchestrator(fxChanged)

    const settledChanged = nextSettled(fxChanged)
    await fxChanged.plans.run(fxChanged.dir)
    await heldChanged.ready

    const planChanged = fxChanged.file()
    planChanged.tasks[0].params = { taskSpec: 'FROM-PLAN-2' }
    writeFileSync(join(fxChanged.dir, 'aide', 'plans', 'p.json'), JSON.stringify(planChanged, null, 2))

    heldChanged.finish({ structured: { verdict: 'next', reason: 'ok', proposal: '', handoff: '', params: { scope: null } } })
    await settledChanged

    expect(fxChanged.plans.snapshot(fxChanged.dir).autopilot?.status).toBe('held')
    expect(fxChanged.manager.runs(fxChanged.dir)).toEqual([])
    expect(notesOf(fxChanged).some((n) => n.includes('fixed params changed'))).toBe(true)

    // Key-order-only change with equal values is still fresh and proceeds.
    const fxReordered = fixture()
    approvedPlan(fxReordered, { tasks: [{ id: 'one', title: 'First', machine: 'feature', params: { taskSpec: 'FROM-PLAN', scope: ['a'] } }] })
    const heldReordered = holdOrchestrator(fxReordered)

    await fxReordered.plans.run(fxReordered.dir)
    await heldReordered.ready

    const planReordered = fxReordered.file()
    planReordered.tasks[0].params = { scope: ['a'], taskSpec: 'FROM-PLAN' }
    writeFileSync(join(fxReordered.dir, 'aide', 'plans', 'p.json'), JSON.stringify(planReordered, null, 2))

    const finished = waitChanged(fxReordered, () => attentionOf(fxReordered)?.kind === 'finished')
    heldReordered.finish({ structured: { verdict: 'next', reason: 'ok', proposal: '', handoff: '', params: {} } })
    await finished
    expect(fxReordered.manager.runs(fxReordered.dir)).toHaveLength(1)
  })

  it('discards a decision if its operation generation is cancelled between consult() resolving and decide() applying', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const held = holdOrchestrator(fx)

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await held.ready

    // Resolve the CLI handle, wait for runAttempt + consult() to finish writing decision.json,
    // then cancel via pause() before decide() resumes from callOrchestrator() to apply it.
    held.finish()
    await Promise.resolve()
    await Promise.resolve()
    expect(existsSync(join(fx.dir, '.aide', 'plans', 'p', 'decisions', '1', 'decision.json'))).toBe(true)
    const pauseResult = fx.plans.pause(fx.dir)
    await settled

    expect(pauseResult).toBe('held')
    expect(fx.manager.runs(fx.dir)).toEqual([])
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(attentionOf(fx)?.kind).toBe('paused')
    expect(notesOf(fx).some((n) => n.includes('operation generation') && n.includes('no longer current or was cancelled'))).toBe(true)
  })

  it('prevents a cancelled startStep from creating a run when an outside run starts and finishes during deferred gitSetup', async () => {
    let blockStart = false
    const startEntered = deferred<void>()
    const startGate = deferred<GitSetup>()
    const fx = fixture({
      gitSetup: async (dir) => {
        const setup: GitSetup = { mode: 'git', repos: [{ id: 'root', path: '.', abs: dir }], commits: true }
        if (blockStart) {
          startEntered.resolve()
          return startGate.promise
        }
        return setup
      }
    })
    approvedPlan(fx)

    const origStartAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (request.label.includes('plan-orchestrator')) blockStart = true
      return origStartAgent(projectPath, request)
    }

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await startEntered.promise

    // Allow the outside run's own gitSetup to resolve immediately and run to completion
    // while startStep's manager.start() is still suspended on startGate.
    blockStart = false
    const outsideDone = waitChanged(fx, () => fx.manager.activeRun(fx.dir)?.isFinal() === true)
    await fx.manager.start(fx.dir, 'feature', { taskSpec: 'hotfix' })
    await outsideDone
    expect(attentionOf(fx)?.kind).toBe('outside_run')

    // Now startStep's gitSetup resolves after the outside run already finished:
    // shouldStart() must abort before PipelineRun.create() and preserve the outside_run hold.
    startGate.resolve({ mode: 'git', repos: [{ id: 'root', path: '.', abs: fx.dir }], commits: true })
    await settled

    expect(fx.manager.runs(fx.dir)).toHaveLength(1)
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(attentionOf(fx)?.kind).toBe('outside_run')
    expect(fx.file().tasks[0].status).toBe('pending')
  })

  it('prevents a cancelled startStep from launching a run after forget() during deferred gitSetup', async () => {
    let blockStart = false
    const startEntered = deferred<void>()
    const startGate = deferred<GitSetup>()
    const fx = fixture({
      gitSetup: async (dir) => {
        const setup: GitSetup = { mode: 'git', repos: [{ id: 'root', path: '.', abs: dir }], commits: true }
        if (blockStart) {
          startEntered.resolve()
          return startGate.promise
        }
        return setup
      }
    })
    approvedPlan(fx)

    const origStartAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (request.label.includes('plan-orchestrator')) blockStart = true
      return origStartAgent(projectPath, request)
    }

    const settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await startEntered.promise

    // Close the project while startStep awaits gitSetup.
    fx.plans.forget(fx.dir)
    blockStart = false
    startGate.resolve({ mode: 'git', repos: [{ id: 'root', path: '.', abs: fx.dir }], commits: true })
    await settled

    expect(fx.manager.runs(fx.dir)).toEqual([])
    expect(fx.file().tasks[0].status).toBe('pending')
  })

  it('coordinates escalation and decision slots so deferred escalation cancellation blocks afterStep and plan_run until settled', async () => {
    const isEsc = (request: AgentRequest): boolean => JSON.stringify(request.outputSchema ?? {}).includes('"escalate"')
    const headCalled = deferred<void>()
    let headCount = 0
    const fx = fixture({
      headSha: async () => {
        if (++headCount === 1) headCalled.resolve()
        return `head-${headCount}`
      }
    })
    approvedPlan(fx, {
      orchestrator: { escalations: ['step'] },
      tasks: [
        { id: 'one', title: 'First', machine: 'guarded' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })
    let implementVisits = 0
    fx.implement = () => ({ structured: { status: ++implementVisits === 1 ? 'plan_wrong' : 'done', summary: 'step', docsChanged: [], pipelineIssues: [] } })

    const escStarted = deferred<void>()
    const escResultGate = deferred<HeadlessResult>()
    const escCancelGate = deferred<void>()
    let escCancelCalled = false
    let orchestratorCalls = 0
    const origStartAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (!request.label.includes('plan-orchestrator')) return origStartAgent(projectPath, request)
      orchestratorCalls++
      fx.orchestratorPrompts.push(request)
      if (isEsc(request)) {
        escStarted.resolve()
        return {
          result: escResultGate.promise,
          cancel: async () => {
            escCancelCalled = true
            await escCancelGate.promise
          }
        }
      }
      return origStartAgent(projectPath, request)
    }

    await fx.plans.run(fx.dir)
    await escStarted.promise
    await fx.manager.activeRun(fx.dir)!.run()
    expect(orchestratorCalls).toBe(2) // task one decide + escalation

    // Answer the escalation directly so task one finishes while its escalation CLI is still running;
    // onRunEnded initiates deferred cancellation of the escalation CLI and triggers afterStep().
    const openEsc = fx.manager.activeRun(fx.dir)!.pendingEscalation()!
    await fx.manager.answer(fx.dir, openEsc.id, { action: 'continue', text: 'proceed', by: 'strategist' })
    await headCalled.promise
    await waitChanged(fx, () => fx.plans.snapshot(fx.dir).autopilot?.status === 'deciding')

    expect(escCancelCalled).toBe(true)
    // Neither afterStep nor an explicit plan_run may spawn task two's CLI while the escalation CLI is still stopping.
    expect(orchestratorCalls).toBe(2)
    await expect(fx.plans.run(fx.dir)).rejects.toThrow('still stopping')

    // Once the escalation CLI finishes terminating, afterStep resumes and finishes task two cleanly.
    const finished = waitChanged(fx, () => attentionOf(fx)?.kind === 'finished')
    escResultGate.resolve({ ok: false, sessionId: null, structured: null, finalText: null, costUsd: 0, warnings: [], error: { code: 'cancelled', message: 'killed' } })
    escCancelGate.resolve()
    await finished

    expect(orchestratorCalls).toBe(3)
    expect(fx.file().tasks.map((t) => t.status)).toEqual(['done', 'done'])
  })

  it('defers a subsequent escalation behind a cancelling escalation CLI instead of silently swallowing it', async () => {
    const isEsc = (request: AgentRequest): boolean => JSON.stringify(request.outputSchema ?? {}).includes('"escalate"')
    const fx = fixture()
    approvedPlan(fx, {
      orchestrator: { escalations: ['step'] },
      tasks: [{ id: 'one', title: 'First', machine: 'guarded' }]
    })
    let implementVisits = 0
    fx.implement = () => ({ structured: { status: ++implementVisits === 1 ? 'plan_wrong' : 'done', summary: 'step', docsChanged: [], pipelineIssues: [] } })

    const esc1Started = deferred<void>()
    const esc1ResultGate = deferred<HeadlessResult>()
    const esc1CancelGate = deferred<void>()
    let escCalls = 0
    const origStartAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (!request.label.includes('plan-orchestrator') || !isEsc(request)) return origStartAgent(projectPath, request)
      escCalls++
      fx.orchestratorPrompts.push(request)
      if (escCalls === 1) {
        esc1Started.resolve()
        return {
          result: esc1ResultGate.promise,
          cancel: async () => { await esc1CancelGate.promise }
        }
      }
      return {
        result: Promise.resolve({
          ok: true, sessionId: 's-esc-2',
          structured: { verdict: 'answer', action: 'retry', text: 'do it now', reason: 'retry', proposal: '' },
          finalText: null, costUsd: 0.01, warnings: [], error: null
        }),
        cancel: async () => {}
      }
    }

    await fx.plans.run(fx.dir)
    await esc1Started.promise
    expect(escCalls).toBe(1)

    // Close and immediately reopen the project while escalation CLI #1 is still terminating.
    // manager.recover() re-announces the open escalation before CLI #1 has exited.
    fx.plans.forget(fx.dir)
    fx.manager.forget(fx.dir)
    fx.manager.recover(fx.dir)
    fx.plans.recover(fx.dir)

    // No overlapping escalation CLI is spawned while #1 is still stopping.
    expect(escCalls).toBe(1)

    // Once #1 finishes terminating, the deferred escalation runs #2, retries the step, and finishes the plan.
    const finished = waitChanged(fx, () => attentionOf(fx)?.kind === 'finished')
    esc1ResultGate.resolve({ ok: false, sessionId: null, structured: null, finalText: null, costUsd: 0, warnings: [], error: { code: 'cancelled', message: 'killed' } })
    esc1CancelGate.resolve()
    await finished

    expect(escCalls).toBe(2)
    expect(fx.file().tasks[0].status).toBe('done')
  })

  it('defers recover() across forget/reopen while a cancelled CLI is terminating and rechecks state before resuming', async () => {
    // Case A: forget -> immediate recover while CLI #1 is still terminating -> resumes once CLI #1 settles.
    const fx = fixture()
    approvedPlan(fx, { tasks: [{ id: 'one', title: 'First', machine: 'feature' }] })

    const cli1Started = deferred<void>()
    const cli1ResultGate = deferred<HeadlessResult>()
    const cli1CancelGate = deferred<void>()
    let orchestratorCalls = 0
    const origStartAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (!request.label.includes('plan-orchestrator')) return origStartAgent(projectPath, request)
      orchestratorCalls++
      fx.orchestratorPrompts.push(request)
      if (orchestratorCalls === 1) {
        cli1Started.resolve()
        return {
          result: cli1ResultGate.promise,
          cancel: async () => { await cli1CancelGate.promise }
        }
      }
      return origStartAgent(projectPath, request)
    }

    await fx.plans.run(fx.dir)
    await cli1Started.promise
    expect(orchestratorCalls).toBe(1)

    fx.plans.forget(fx.dir)
    fx.plans.recover(fx.dir)
    // Must not spawn CLI #2 while CLI #1 is still terminating.
    expect(orchestratorCalls).toBe(1)

    const finished = waitChanged(fx, () => attentionOf(fx)?.kind === 'finished')
    cli1ResultGate.resolve({ ok: false, sessionId: null, structured: null, finalText: null, costUsd: 0, warnings: [], error: { code: 'cancelled', message: 'killed' } })
    cli1CancelGate.resolve()
    await finished

    expect(orchestratorCalls).toBe(2)
    expect(fx.file().tasks[0].status).toBe('done')

    // Case B: forget -> recover -> forget again before CLI #1 settles -> must NOT resume on a closed project.
    const fxClosed = fixture()
    approvedPlan(fxClosed, { tasks: [{ id: 'one', title: 'First', machine: 'feature' }] })

    const closedStarted = deferred<void>()
    const closedResultGate = deferred<HeadlessResult>()
    const closedCancelGate = deferred<void>()
    let closedCalls = 0
    const origClosedStart = fxClosed.manager.startAgent.bind(fxClosed.manager)
    fxClosed.manager.startAgent = (projectPath, request) => {
      if (!request.label.includes('plan-orchestrator')) return origClosedStart(projectPath, request)
      closedCalls++
      if (closedCalls === 1) {
        closedStarted.resolve()
        return {
          result: closedResultGate.promise,
          cancel: async () => { await closedCancelGate.promise }
        }
      }
      return origClosedStart(projectPath, request)
    }

    const settledClosed = nextSettled(fxClosed)
    await fxClosed.plans.run(fxClosed.dir)
    await closedStarted.promise

    fxClosed.plans.forget(fxClosed.dir)
    fxClosed.plans.recover(fxClosed.dir)
    fxClosed.plans.forget(fxClosed.dir)

    closedResultGate.resolve({ ok: false, sessionId: null, structured: null, finalText: null, costUsd: 0, warnings: [], error: { code: 'cancelled', message: 'killed' } })
    closedCancelGate.resolve()
    await settledClosed
    await Promise.resolve()

    expect(closedCalls).toBe(1)
    expect(fxClosed.manager.runs(fxClosed.dir)).toEqual([])
  })

  it('discards an obsolete afterStep after close/reopen so unreviewed increments once and recovered state stays intact', async () => {
    const head1Started = deferred<void>()
    const head1Gate = deferred<string | null>()
    let headCalls = 0
    const fx = fixture({
      headSha: async () => {
        if (++headCalls === 1) {
          head1Started.resolve()
          return head1Gate.promise
        }
        return 'recovered-head'
      }
    })
    approvedPlan(fx, {
      tasks: [
        { id: 'one', title: 'First', machine: 'feature', checkpoint: true },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })

    const nextAfterStepSettled = (): Promise<boolean> => new Promise((resolve) => {
      const onSettled = (projectPath: string, _runId: string, applied: boolean): void => {
        if (projectPath !== fx.dir) return
        fx.plans.off('after-step-settled', onSettled)
        resolve(applied)
      }
      fx.plans.on('after-step-settled', onSettled)
    })

    await fx.plans.run(fx.dir)
    await head1Started.promise

    // Close and reopen the project while the original afterStep is suspended on headSha #1.
    fx.plans.forget(fx.dir)
    fx.manager.forget(fx.dir)
    fx.manager.recover(fx.dir)

    // Recovery runs a fresh afterStep for the finished run and reaches the checkpoint hold.
    const recoveredSettled = nextAfterStepSettled()
    const checkpointHeld = waitChanged(fx, () => attentionOf(fx)?.kind === 'checkpoint')
    fx.plans.recover(fx.dir)
    expect(await recoveredSettled).toBe(true)
    await checkpointHeld

    const afterRecovery = fx.plans.snapshot(fx.dir).autopilot!
    expect(afterRecovery.unreviewed).toBe(1)
    expect(afterRecovery.status).toBe('held')
    expect(afterRecovery.attention?.kind).toBe('checkpoint')
    expect(afterRecovery.lastCommits).toEqual({ root: 'recovered-head' })

    // Now release the obsolete headSha #1 from before forget(): it must discard without
    // writing state, double-incrementing unreviewed, or overwriting the checkpoint hold.
    const obsoleteSettled = nextAfterStepSettled()
    head1Gate.resolve('stale-head')
    expect(await obsoleteSettled).toBe(false)

    const finalState = fx.plans.snapshot(fx.dir).autopilot!
    expect(finalState.unreviewed).toBe(1)
    expect(finalState.status).toBe('held')
    expect(finalState.attention?.kind).toBe('checkpoint')
    expect(finalState.lastCommits).toEqual({ root: 'recovered-head' })
    expect(fx.orchestratorPrompts).toHaveLength(1)
  })

  it('discards an afterStep superseded by concurrent plan_run and plan_pause so held status stays intact and no second decision starts', async () => {
    const head1Started = deferred<void>()
    const head1Gate = deferred<string | null>()
    const fx = fixture({
      headSha: async () => {
        head1Started.resolve()
        return head1Gate.promise
      }
    })
    approvedPlan(fx, {
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })

    const nextAfterStepSettled = (): Promise<boolean> => new Promise((resolve) => {
      const onSettled = (projectPath: string, _runId: string, applied: boolean): void => {
        if (projectPath !== fx.dir) return
        fx.plans.off('after-step-settled', onSettled)
        resolve(applied)
      }
      fx.plans.on('after-step-settled', onSettled)
    })

    // Hold the second Orchestrator decision (started by concurrent plan_run) so plan_pause can cancel it.
    const decide2Started = deferred<void>()
    const decide2Result = deferred<HeadlessResult>()
    let orchestratorCalls = 0
    const origStartAgent = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (!request.label.includes('plan-orchestrator')) return origStartAgent(projectPath, request)
      orchestratorCalls++
      if (orchestratorCalls === 2) {
        fx.orchestratorPrompts.push(request)
        decide2Started.resolve()
        return {
          result: decide2Result.promise,
          cancel: async () => {
            decide2Result.resolve({ ok: false, sessionId: null, structured: null, finalText: null, costUsd: 0, warnings: [], error: { code: 'cancelled', message: 'paused' } })
          }
        }
      }
      return origStartAgent(projectPath, request)
    }

    // Step one completes and enters afterStep(), suspending on deferred headSha.
    await fx.plans.run(fx.dir)
    await head1Started.promise
    expect(orchestratorCalls).toBe(1)

    // While lastCommits is pending, a concurrent plan_run starts decision #2 and plan_pause cancels it.
    const decide2Settled = nextSettled(fx)
    await fx.plans.run(fx.dir)
    await decide2Started.promise
    expect(orchestratorCalls).toBe(2)

    expect(fx.plans.pause(fx.dir)).toBe('held')
    await decide2Settled
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('held')
    expect(attentionOf(fx)?.kind).toBe('paused')

    // Now release the deferred headSha from step one: the superseded afterStep must discard itself
    // without overwriting the held status or starting another decision.
    const afterStepSettled = nextAfterStepSettled()
    head1Gate.resolve('stale-head')
    expect(await afterStepSettled).toBe(false)

    const finalState = fx.plans.snapshot(fx.dir).autopilot!
    expect(finalState.status).toBe('held')
    expect(finalState.attention?.kind).toBe('paused')
    expect(finalState.unreviewed).toBe(0)
    expect(orchestratorCalls).toBe(2)
    expect(fx.file().tasks.map((t) => t.status)).toEqual(['done', 'pending'])
  })
})

describe('persistent orchestrator config, adapter gate, and accountSnapshot', () => {
  it('uses the §1.2 verified CLI allowlist by default and respects PlanEnvironment.supportsPersistentCli', () => {
    expect(DEFAULT_PERSISTENT_ORCHESTRATOR_CLIS).toEqual(['claude-code', 'codex', 'antigravity'])
    for (const cli of ['claude-code', 'codex', 'antigravity']) expect(defaultSupportsPersistentCli(cli)).toBe(true)
    for (const cli of ['cursor-agent', 'open-code', 'devin', 'qwen-code', 'unknown']) expect(defaultSupportsPersistentCli(cli)).toBe(false)

    const defaultFx = fixture()
    expect(defaultFx.plans.supportsPersistentCli('claude-code')).toBe(true)
    expect(defaultFx.plans.supportsPersistentCli('codex')).toBe(true)
    expect(defaultFx.plans.supportsPersistentCli('antigravity')).toBe(true)
    expect(defaultFx.plans.supportsPersistentCli('open-code')).toBe(false)

    const customFx = fixture({ supportsPersistentCli: (cli) => cli === 'open-code' })
    expect(customFx.plans.supportsPersistentCli('open-code')).toBe(true)
    expect(customFx.plans.supportsPersistentCli('claude-code')).toBe(false)
  })

  it('readAccountSnapshot captures accountId/switchedAt and detects concurrent switches or probe errors', async () => {
    expect(await readAccountSnapshot('claude-code', async () => 'acc-1', () => 1700000000000)).toEqual({
      accountId: 'acc-1',
      switchedAt: 1700000000000,
      reliable: true
    })

    expect(await readAccountSnapshot('antigravity', async () => null, () => undefined)).toEqual({
      accountId: null,
      switchedAt: null,
      reliable: true
    })

    let switched: number | undefined = 100
    const racing = await readAccountSnapshot(
      'codex',
      async () => {
        switched = 200
        return 'acc-old'
      },
      () => switched
    )
    expect(racing).toEqual({ accountId: 'acc-old', switchedAt: 200, reliable: false })

    const failed = await readAccountSnapshot(
      'claude-code',
      async () => { throw new Error('keychain locked') },
      () => 500
    )
    expect(failed).toEqual({ accountId: null, switchedAt: 500, reliable: false })
  })

  it('plan_create and plan_edit accept and validate persistent orchestrator fields via MCP', async () => {
    const fx = fixture()
    const created = await call(fx, 'plan_create', {
      id: 'p',
      title: 'P',
      orchestrator: { cli: 'claude-code', prompt: 'Check steps.', persistent: true, maxTurns: 10, idleTtlMin: 120 },
      tasks: [{ id: 'a', title: 'A', machine: 'feature' }]
    })
    expect(created.isError).toBeUndefined()
    expect(fx.file().orchestrator).toEqual({ cli: 'claude-code', prompt: 'Check steps.', persistent: true, maxTurns: 10, idleTtlMin: 120 })

    const badCreate = await call(fx, 'plan_create', {
      id: 'q',
      title: 'Q',
      orchestrator: { cli: 'claude-code', prompt: 'Check.', maxTurns: 0 },
      tasks: [{ id: 'a', title: 'A' }]
    })
    expect(badCreate.isError).toBe(true)
    expect(badCreate.text).toContain('"maxTurns" must be a positive integer')

    const edited = await call(fx, 'plan_edit', {
      planId: 'p',
      baseRevision: 1,
      ops: [{ op: 'set', orchestrator: { cli: 'claude-code', prompt: 'Check steps.', persistent: false, maxTurns: 6, idleTtlMin: 60 } }]
    })
    expect(edited.isError).toBeUndefined()
    expect(fx.file().orchestrator).toEqual({ cli: 'claude-code', prompt: 'Check steps.', persistent: false, maxTurns: 6, idleTtlMin: 60 })

    const badEdit = await call(fx, 'plan_edit', {
      planId: 'p',
      baseRevision: 2,
      ops: [{ op: 'set', orchestrator: { cli: 'claude-code', prompt: 'Check steps.', idleTtlMin: -5 } }]
    })
    expect(badEdit.isError).toBe(true)
    expect(badEdit.text).toContain('"idleTtlMin" must be a positive integer')
  })
})
