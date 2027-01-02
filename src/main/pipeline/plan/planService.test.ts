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
import { decisionSchema, DEFAULT_PERSISTENT_ORCHESTRATOR_CLIS, defaultSupportsPersistentCli, escalationSchema, LIMIT_ESCALATION_GUIDANCE, MAX_ORCHESTRATOR_ANSWERS_PER_STEP, ORCHESTRATOR_ROLE, orchestratorConfigHash, PERSISTENT_ORCHESTRATOR_ROLE, planGoalHash, PlanService, planSpecHash, readAccountSnapshot, SHIFT_NOTE_MAX_CHARS, type AccountSnapshot, type PlanEnvironment } from './planService'
import type { GitSetup } from '../gitConfig'
import type { AutopilotState, JournalEntry, OrchestratorDecision, PlanFile } from '../../../shared/plan'
import { checkModelAllowed, type CliModelSharingConfig } from '../../models/modelAllowlist'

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
  headlessClis?: string[]
  checkModelAllowed?: ManagerEnvironment['checkModelAllowed']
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
    headlessClis: () => options.headlessClis ?? ['claude-code'],
    ...(options.checkModelAllowed ? { checkModelAllowed: options.checkModelAllowed } : {}),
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
    ...(overrides.goal !== undefined ? { goal: overrides.goal } : {}),
    ...(overrides.spec !== undefined ? { spec: overrides.spec } : {}),
    orchestrator: { cli: 'claude-code', prompt: 'CHECK-THIS', ...((overrides.orchestrator as object) ?? {}) },
    tasks: overrides.tasks ?? [
      { id: 'one', title: 'First', machine: 'feature', spec: 'docs/x.md#one', acceptance: ['works'] },
      { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
    ]
  })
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
  it('newly created plans are approved; one plan is active and activating starts nothing; done and dropped cannot be activated', () => {
    const fx = fixture()
    const a = fx.plans.create(fx.dir, { id: 'a', title: 'A', tasks: [] })
    const b = fx.plans.create(fx.dir, { id: 'b', title: 'B', tasks: [] })
    expect(a.state).toBe('approved')
    expect(b.state).toBe('approved')
    fx.plans.activate(fx.dir, 'a')
    fx.plans.activate(fx.dir, 'b')
    expect(fx.plans.snapshot(fx.dir).activeId).toBe('b')
    expect(fx.plans.snapshot(fx.dir).autopilot).toBeNull()
    expect(fx.orchestratorPrompts).toHaveLength(0)

    for (const state of ['done', 'dropped'] as const) {
      writeFileSync(
        join(fx.dir, 'aide', 'plans', `p-${state}.json`),
        JSON.stringify({ id: `p-${state}`, title: state, state, revision: 2, tasks: [], followups: [] }, null, 2) + '\n'
      )
      expect(() => fx.plans.activate(fx.dir, `p-${state}`)).toThrow(`Plan "p-${state}" is ${state}`)
    }
  })

  it('activate() checks busy autopilot before mutating disk and auto-promotes legacy draft plans with a revision bump', async () => {
    const fx = fixture()
    let releaseImplement!: () => void
    fx.holdImplement = new Promise<void>((resolve) => { releaseImplement = resolve })
    approvedPlan(fx)

    const draftPath = join(fx.dir, 'aide', 'plans', 'legacy.json')
    writeFileSync(
      draftPath,
      JSON.stringify({ id: 'legacy', title: 'Legacy draft', state: 'draft', revision: 3, tasks: [], followups: [] }, null, 2) + '\n'
    )

    await fx.plans.run(fx.dir)
    await until(() => fx.plans.snapshot(fx.dir).autopilot?.status === 'running')

    // Busy autopilot must fail BEFORE mutating the legacy draft on disk.
    expect(() => fx.plans.activate(fx.dir, 'legacy')).toThrow('is working; plan_pause it first')
    const untouched = JSON.parse(readFileSync(draftPath, 'utf8')) as PlanFile
    expect(untouched.state).toBe('draft')
    expect(untouched.revision).toBe(3)
    expect(fx.plans.snapshot(fx.dir).activeId).toBe('p')

    // Once the active plan is paused and idle/held, activating legacy draft promotes it and increments revision.
    fx.plans.pause(fx.dir, 'p')
    releaseImplement()
    await until(() => fx.plans.snapshot(fx.dir).autopilot?.status === 'held')

    fx.plans.activate(fx.dir, 'legacy')
    const promoted = JSON.parse(readFileSync(draftPath, 'utf8')) as PlanFile
    expect(promoted.state).toBe('approved')
    expect(promoted.revision).toBe(4)
    expect(fx.plans.snapshot(fx.dir).activeId).toBe('legacy')
  })

  it('activate() also checks busy autopilot on same-ID activation of an active legacy draft without mutating disk', () => {
    const fx = fixture()
    mkdirSync(join(fx.dir, 'aide', 'plans'), { recursive: true })
    mkdirSync(join(fx.dir, '.aide', 'plans', 'same-draft'), { recursive: true })
    const draftPath = join(fx.dir, 'aide', 'plans', 'same-draft.json')
    writeFileSync(
      draftPath,
      JSON.stringify({ id: 'same-draft', title: 'Active legacy draft', state: 'draft', revision: 5, tasks: [], followups: [] }, null, 2) + '\n'
    )
    writeFileSync(join(fx.dir, '.aide', 'plans', 'active.json'), JSON.stringify({ planId: 'same-draft' }))
    writeFileSync(
      join(fx.dir, '.aide', 'plans', 'same-draft', 'autopilot.json'),
      JSON.stringify({
        planId: 'same-draft',
        status: 'deciding',
        task: null,
        runId: null,
        lastCommits: {},
        unreviewed: 0,
        attention: null,
        pending: null,
        decisions: 1,
        lastEventId: 0,
        updatedAt: '2026-12-21T10:00:00.000Z'
      })
    )

    expect(() => fx.plans.activate(fx.dir, 'same-draft')).toThrow('The autopilot of plan "same-draft" is working; plan_pause it first.')
    const untouched = JSON.parse(readFileSync(draftPath, 'utf8')) as PlanFile
    expect(untouched.state).toBe('draft')
    expect(untouched.revision).toBe(5)
  })

  it('run() handles active legacy draft plans cleanly and only promotes after passing refusal and busy checks', async () => {
    let refusal: string | null = 'Pipelines are turned off in Settings.'
    const fx = fixture({ runRefusal: () => refusal })
    mkdirSync(join(fx.dir, 'aide', 'plans'), { recursive: true })
    mkdirSync(join(fx.dir, '.aide', 'plans'), { recursive: true })
    const draftPath = join(fx.dir, 'aide', 'plans', 'legacy-run.json')
    writeFileSync(
      draftPath,
      JSON.stringify({
        id: 'legacy-run',
        title: 'Legacy active draft',
        state: 'draft',
        revision: 2,
        orchestrator: { cli: 'claude-code', prompt: 'CHECK-THIS' },
        tasks: [{ id: 'one', title: 'First', status: 'pending', machine: 'feature' }],
        followups: []
      }, null, 2) + '\n'
    )
    writeFileSync(join(fx.dir, '.aide', 'plans', 'active.json'), JSON.stringify({ planId: 'legacy-run' }))

    // Refused run must NOT mutate the legacy draft on disk.
    await expect(fx.plans.run(fx.dir)).rejects.toThrow('Pipelines are turned off')
    const beforeRun = JSON.parse(readFileSync(draftPath, 'utf8')) as PlanFile
    expect(beforeRun.state).toBe('draft')
    expect(beforeRun.revision).toBe(2)

    // Once allowed, run() auto-promotes the active legacy draft and walks the plan cleanly.
    refusal = null
    await fx.plans.run(fx.dir)
    const afterStart = JSON.parse(readFileSync(draftPath, 'utf8')) as PlanFile
    expect(afterStart.state).toBe('approved')
    expect(afterStart.revision).toBe(3)
    await until(() => attentionOf(fx)?.kind === 'finished')
    const finished = JSON.parse(readFileSync(draftPath, 'utf8')) as PlanFile
    expect(finished.state).toBe('done')
  })

  it('refuses an edit on an old revision, and names the current one', () => {
    const fx = fixture()
    approvedPlan(fx)
    const revision = fx.file().revision
    expect(fx.plans.edit(fx.dir, 'p', revision, [{ op: 'update', id: 'two', fields: { title: 'Changed' } }]).revision).toBe(revision + 1)
    expect(() => fx.plans.edit(fx.dir, 'p', revision, [{ op: 'drop', id: 'two' }])).toThrow(`revision ${revision + 1}`)
    let caught: unknown
    try {
      fx.plans.edit(fx.dir, 'p', revision, [{ op: 'drop', id: 'two' }])
    } catch (err) {
      caught = err
    }
    expect(caught).toMatchObject({ name: 'PlanRevisionConflictError', expectedRevision: revision, currentRevision: revision + 1 })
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
  it('creates approved plans with default/explicit activate, edits, reports, and removes plan_approve', async () => {
    const fx = fixture()
    expect(JSON.parse((await call(fx, 'plan_list')).text)).toEqual({ plans: [] })
    expect((await call(fx, 'aide_guide', { topic: 'plan' })).text).toBe('guide')
    const created = await call(fx, 'plan_create', { id: 'p', title: 'P', tasks: [{ id: 'a', title: 'A', machine: 'feature' }] })
    expect(created.isError).toBeUndefined()
    expect(JSON.parse(created.text)).toEqual({ id: 'p', state: 'approved', revision: 1, tasks: 1, active: true })
    const invalid = await call(fx, 'plan_create', { id: 'q', title: 'Q', tasks: [{ id: 'a', title: 'A', after: ['z'] }] })
    expect(invalid.isError).toBe(true)
    expect(existsSync(join(fx.dir, 'aide', 'plans', 'q.json'))).toBe(false)
    // plan_approve is completely removed (no hidden alias).
    const approveResp = await fx.server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'plan_approve', arguments: { planId: 'p' } } },
      { projectPath: fx.dir, connectionId: 'c', tabId: null }
    ) as { error?: { message: string } }
    expect(approveResp.error?.message).toContain('Unknown tool')
    // Second plan without explicit activate stays inactive because p is active.
    const second = await call(fx, 'plan_create', { id: 'p2', title: 'P2', tasks: [{ id: 'x', title: 'X' }] })
    expect(second.isError).toBeUndefined()
    expect(JSON.parse(second.text)).toEqual({ id: 'p2', state: 'approved', revision: 1, tasks: 1, active: false })
    expect(JSON.parse((await call(fx, 'plan_activate', { planId: 'p' })).text)).toEqual({ ok: true, planId: 'p' })
    expect(JSON.parse((await call(fx, 'plan_list')).text)).toEqual({
      plans: expect.arrayContaining([
        expect.objectContaining({ id: 'p', title: 'P', state: 'approved', active: true }),
        expect.objectContaining({ id: 'p2', title: 'P2', state: 'approved', active: false })
      ])
    })
    const edited = JSON.parse((await call(fx, 'plan_edit', { baseRevision: 1, ops: [{ op: 'add', task: { id: 'b', title: 'B' } }] })).text)
    expect(edited.revision).toBe(2)
    expect(edited.changed).toEqual([expect.objectContaining({ id: 'b' })])
    const conflict = await call(fx, 'plan_edit', { baseRevision: 1, ops: [{ op: 'drop', id: 'b', reason: 'stale' }] })
    expect(conflict.isError).toBe(true)
    expect(JSON.parse(conflict.text)).toEqual({
      error: expect.stringContaining('revision 2'),
      code: 'revision_conflict',
      expectedRevision: 1,
      currentRevision: 2
    })
    const status = JSON.parse((await call(fx, 'plan_status')).text)
    expect(status).toMatchObject({ id: 'p', active: true, done: 0, total: 2, next: 'a', revision: 2 })
    expect(JSON.parse((await call(fx, 'plan_get', { taskId: 'b' })).text).title).toBe('B')
    expect(JSON.parse((await call(fx, 'plan_pause')).text)).toEqual({ ok: true, outcome: 'not_running' })
    expect((await call(fx, 'plan_run')).isError).toBe(true) // no orchestrator prompt yet
  })

  it('plan_create with activate: true returns non-error partial-success JSON when another plan autopilot is busy', async () => {
    const fx = fixture()
    let releaseImplement!: () => void
    fx.holdImplement = new Promise<void>((resolve) => { releaseImplement = resolve })
    approvedPlan(fx)

    await fx.plans.run(fx.dir)
    await until(() => fx.plans.snapshot(fx.dir).autopilot?.status === 'running')

    const created = await call(fx, 'plan_create', {
      id: 'next-plan',
      title: 'Next Plan',
      tasks: [{ id: 't1', title: 'Task 1' }],
      activate: true
    })
    expect(created.isError).toBeUndefined()
    expect(JSON.parse(created.text)).toEqual({
      id: 'next-plan',
      state: 'approved',
      revision: 1,
      tasks: 1,
      active: false,
      activateError: expect.stringContaining('is working; plan_pause it first')
    })
    // Created file exists on disk without persisting `activate`.
    const onDisk = readFileSync(join(fx.dir, 'aide', 'plans', 'next-plan.json'), 'utf8')
    expect(onDisk).not.toContain('"activate"')
    expect(JSON.parse(onDisk)).toMatchObject({ id: 'next-plan', state: 'approved', revision: 1 })
    expect(fx.plans.snapshot(fx.dir).activeId).toBe('p')

    fx.plans.pause(fx.dir, 'p')
    releaseImplement()
    await until(() => fx.plans.snapshot(fx.dir).autopilot?.status === 'held')
  })

  it('pipeline_wait without runId covers the plan, and a timeout gives flat JSON with state', async () => {
    const fx = fixture()
    approvedPlan(fx)
    const tick = await call(fx, 'pipeline_wait', { timeoutSec: 0.01 })
    expect(JSON.parse(tick.text)).toEqual({
      type: 'timeout',
      since: 0,
      state: expect.stringContaining('Plan p 0/2'),
      action: 'wait_again',
      summary: expect.stringContaining('nothing needs checking')
    })
    const waiting = call(fx, 'plan_run', { wait: 5 })
    const result = await waiting
    expect(JSON.parse(result.text)).toMatchObject({
      ok: true,
      planId: 'p',
      since: 0,
      event: {
        type: 'plan_attention',
        data: { kind: 'finished' }
      }
    })
  })

  it('tells a waiter on a 5-minute cache to stop waiting with flat short_cache JSON', async () => {
    const fx = fixture()
    fx.server = new McpServer({ name: 'aide', version: '1', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: '1', launcherPath: 'x', manager: fx.manager, plans: fx.plans, cacheTtl: () => '5m' })))
    expect(JSON.parse((await call(fx, 'pipeline_wait', { timeoutSec: 0.01 })).text)).toEqual({
      type: 'short_cache',
      since: 0,
      action: 'stop_waiting',
      summary: expect.stringContaining('Stop waiting')
    })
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

describe('persistent orchestrator shift engine (§2 & §3)', () => {
  const pNext = (shiftNote = 'Shift note', extra: Record<string, unknown> = {}): Partial<HeadlessResult> => ({
    structured: { verdict: 'next', reason: 'fine', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null }, shiftNote, ...extra }
  })
  const pWake = (shiftNote = 'Wake note', extra: Record<string, unknown> = {}): Partial<HeadlessResult> => ({
    structured: { verdict: 'wake', reason: 'need strategist', proposal: 'adjust plan', handoff: '', params: { taskSpec: null, scope: null }, shiftNote, ...extra }
  })
  const pAnswer = (action: 'continue' | 'retry' | 'reject', text: string, shiftNote = 'Esc note'): Partial<HeadlessResult> => ({
    structured: { verdict: 'answer', action, text, reason: 'handled', proposal: '', shiftNote }
  })
  const pEscalate = (shiftNote = 'Escalated note'): Partial<HeadlessResult> => ({
    structured: { verdict: 'escalate', action: null, text: '', reason: 'needs strategist', proposal: 'approve', shiftNote }
  })

  const decisionsOf = (fx: Fixture): Array<Extract<JournalEntry, { kind: 'decision' }>> =>
    fx.plans.snapshot(fx.dir).journal.filter((e): e is Extract<JournalEntry, { kind: 'decision' }> => e.kind === 'decision')
  const journalNotesOf = (fx: Fixture): string[] =>
    fx.plans.snapshot(fx.dir).journal.filter((e): e is Extract<JournalEntry, { kind: 'note' }> => e.kind === 'note').map((e) => e.text)
  const autoPath = (fx: Fixture): string => join(fx.dir, '.aide', 'plans', 'p', 'autopilot.json')
  const readAuto = (fx: Fixture): AutopilotState => JSON.parse(readFileSync(autoPath(fx), 'utf8')) as AutopilotState

  const mkDeferred = <T>() => {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  /** Machine B with distinct params from `feature`/`guarded` to verify per-turn schema switching. */
  const writeMachineB = (fx: Fixture): void => {
    const machineB: MachineDefinition = {
      id: 'verify',
      name: 'Verify',
      description: 'Verifies output with distinct params',
      engineVersion: ENGINE_VERSION,
      params: { reportPath: { type: 'string', description: 'Report destination' }, strict: { type: 'boolean', required: false } },
      defaults: { cli: 'claude-code' },
      steps: [
        { type: 'agent', id: 'implement', role: 'roles/implementer.md', summary: 'Verifies', output: 'implementerReport', task: '{{params.reportPath}}' },
        MACHINE.steps[1]
      ]
    } as unknown as MachineDefinition
    writeFileSync(join(fx.dir, 'aide', 'pipelines', 'verify.json'), JSON.stringify(machineB))
  }

  it('decisionSchema and escalationSchema stay byte-identical without includeShiftNote and require shiftNote when enabled', () => {
    const plainDec = decisionSchema({ taskSpec: { type: 'string', description: 'What' } })
    expect(plainDec.required).toEqual(['verdict', 'reason', 'proposal', 'handoff', 'params'])
    expect((plainDec.properties as Record<string, unknown>).shiftNote).toBeUndefined()

    const shiftDec = decisionSchema({ taskSpec: { type: 'string', description: 'What' } }, { includeShiftNote: true })
    expect(shiftDec.required).toEqual(['verdict', 'reason', 'proposal', 'handoff', 'params', 'shiftNote'])
    expect((shiftDec.properties as Record<string, unknown>).shiftNote).toMatchObject({ type: 'string' })

    const plainEsc = escalationSchema(['continue', 'retry'])
    expect(plainEsc.required).toEqual(['verdict', 'action', 'text', 'reason', 'proposal'])
    expect((plainEsc.properties as Record<string, unknown>).shiftNote).toBeUndefined()

    const shiftEsc = escalationSchema(['continue', 'retry'], { includeShiftNote: true })
    expect(shiftEsc.required).toEqual(['verdict', 'action', 'text', 'reason', 'proposal', 'shiftNote'])
    expect((shiftEsc.properties as Record<string, unknown>).shiftNote).toMatchObject({ type: 'string' })
  })

  it('stateless plans (persistent absent or false) keep identical roles, schemas, prompts, and no shift metadata', async () => {
    const fxAbsent = fixture()
    approvedPlan(fxAbsent)
    await fxAbsent.plans.run(fxAbsent.dir)
    await until(() => attentionOf(fxAbsent)?.kind === 'finished')

    const fxFalse = fixture()
    approvedPlan(fxFalse, { orchestrator: { persistent: false } })
    await fxFalse.plans.run(fxFalse.dir)
    await until(() => attentionOf(fxFalse)?.kind === 'finished')

    expect(fxAbsent.orchestratorPrompts[0].systemAppend).toBe(fxFalse.orchestratorPrompts[0].systemAppend)
    expect(fxAbsent.orchestratorPrompts[0].systemAppend).toContain('with no memory of earlier calls')
    expect(fxAbsent.orchestratorPrompts[0].systemAppend).not.toContain('shiftNote')
    expect(fxAbsent.orchestratorPrompts[0].outputSchema).toEqual(fxFalse.orchestratorPrompts[0].outputSchema)
    expect(fxAbsent.orchestratorPrompts[0].prompt).toBe(fxFalse.orchestratorPrompts[0].prompt)
    expect(fxAbsent.orchestratorPrompts.every((p) => p.resumeSessionId === undefined)).toBe(true)
    expect(fxFalse.plans.snapshot(fxFalse.dir).autopilot?.shift).toBeUndefined()
    expect(fxFalse.plans.snapshot(fxFalse.dir).autopilot?.lastShiftNote).toBeUndefined()
    for (const d of decisionsOf(fxFalse)) {
      expect(d.shiftId).toBeUndefined()
      expect(d.turn).toBeUndefined()
      expect(d.resumed).toBeUndefined()
      expect(d.resetReason).toBeUndefined()
    }
  })

  it('unverified CLI with persistent: true falls back to stateless with a single deduplicated journal note', async () => {
    const fx = fixture({ supportsPersistentCli: () => false })
    approvedPlan(fx, { orchestrator: { persistent: true } })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    expect(fx.orchestratorPrompts).toHaveLength(2)
    expect(fx.orchestratorPrompts.every((p) => p.resumeSessionId === undefined)).toBe(true)
    expect(fx.orchestratorPrompts[0].systemAppend).toContain('with no memory of earlier calls')
    expect(fx.orchestratorPrompts[0].systemAppend).not.toContain('shiftNote')
    const fallbackNotes = journalNotesOf(fx).filter((n) => n.includes('unverified headless resume adapter'))
    expect(fallbackNotes).toHaveLength(1)
    expect(fx.plans.snapshot(fx.dir).autopilot?.shift).toBeUndefined()
    expect(decisionsOf(fx).every((d) => d.shiftId === undefined)).toBe(true)
  })

  it('persistent mode runs decision(machine A) -> escalation -> retry -> decision(machine B) in one shift with unified role, separate schemas, clipped shiftNote, and delta prompts', async () => {
    const fx = fixture()
    writeMachineB(fx)
    approvedPlan(fx, {
      goal: 'Ship feature and verify',
      orchestrator: { persistent: true, escalations: ['step'] },
      tasks: [
        { id: 'one', title: 'First', machine: 'guarded', spec: 'docs/x.md#one', acceptance: ['works'] },
        { id: 'two', title: 'Second', machine: 'verify', after: ['one'], acceptance: ['verified'] }
      ]
    })

    let implCalls = 0
    fx.implement = () => {
      implCalls++
      if (implCalls === 1) return { structured: { status: 'blocked', summary: 'need guidance', docsChanged: [], pipelineIssues: [] } }
      return { structured: { status: 'done', summary: 'did it', docsChanged: [], pipelineIssues: [] } }
    }

    const longNote = 'A'.repeat(SHIFT_NOTE_MAX_CHARS + 120)
    let orchCalls = 0
    fx.decide = () => {
      orchCalls++
      if (orchCalls === 1) return pNext('Note after turn 1')
      if (orchCalls === 2) return pAnswer('retry', 'Use fallback config and finish.', 'Note after escalation')
      return {
        structured: {
          verdict: 'next',
          reason: 'verify now',
          proposal: '',
          handoff: 'check output',
          params: { reportPath: 'out.md', strict: true },
          shiftNote: longNote
        }
      }
    }

    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    expect(fx.orchestratorPrompts).toHaveLength(3)
    const [p1, p2, p3] = fx.orchestratorPrompts

    // Turn 1: fresh bootstrap with unified role and machine A decisionSchema.
    expect(p1.resumeSessionId).toBeUndefined()
    expect(p1.systemAppend).toContain(PERSISTENT_ORCHESTRATOR_ROLE)
    expect(p1.systemAppend).not.toContain('with no memory of earlier calls')
    expect(p1.prompt).toContain('# Turn 1: Between-task decision')
    expect((p1.outputSchema as { required: string[] }).required).toContain('shiftNote')
    expect(Object.keys(((p1.outputSchema as { properties: { params: { properties: Record<string, unknown> } } }).properties.params.properties))).toEqual(['taskSpec', 'scope'])

    // Turn 2: resumed escalation in the same session with escalationSchema and delta prompt.
    expect(p2.resumeSessionId).toBe('s-1')
    expect(p2.systemAppend).toContain(PERSISTENT_ORCHESTRATOR_ROLE)
    expect(p2.prompt).toContain('# Turn 2: Escalation inside task "one"')
    expect(p2.prompt).toContain('supersede any previous turn')
    expect(p2.prompt).toContain('## Current plan state')
    expect(p2.prompt).toContain('## The escalation')
    expect(p2.prompt).toContain('## Output')
    expect((p2.outputSchema as { required: string[] }).required).toEqual(['verdict', 'action', 'text', 'reason', 'proposal', 'shiftNote'])

    // Turn 3: resumed between-task decision for machine B with machine B's distinct params schema.
    expect(p3.resumeSessionId).toBe('s-1')
    expect(p3.prompt).toContain('# Turn 3: Between-task decision')
    expect(p3.prompt).toContain('## Current plan state')
    expect(p3.prompt).toContain('[x] one: First')
    expect(p3.prompt).toContain('[ ] two: Second')
    expect(p3.prompt).toContain('## Output')
    expect(Object.keys(((p3.outputSchema as { properties: { params: { properties: Record<string, unknown> } } }).properties.params.properties))).toEqual(['reportPath', 'strict'])

    // Journal metadata records shift/turn/resumed accurately.
    const decs = decisionsOf(fx)
    expect(decs).toHaveLength(3)
    expect(decs[0]).toMatchObject({ decision: 1, task: 'one', verdict: 'next', shiftId: 1, turn: 1, resumed: false })
    expect(decs[0].resetReason).toBeUndefined()
    expect(decs[1]).toMatchObject({ decision: 2, task: 'one', verdict: 'answer', shiftId: 1, turn: 2, resumed: true })
    expect(decs[2]).toMatchObject({ decision: 3, task: 'two', verdict: 'next', shiftId: 1, turn: 3, resumed: true })

    // Finished hold clears sessionId and preserves clipped shiftNote (<= 800 chars).
    const finalAuto = fx.plans.snapshot(fx.dir).autopilot!
    expect(finalAuto.shift?.sessionId).toBeNull()
    expect(finalAuto.shift?.inFlight).toBeNull()
    expect(finalAuto.lastShiftNote?.text).toHaveLength(SHIFT_NOTE_MAX_CHARS)
    expect(finalAuto.lastShiftNote?.endedReason).toBe('finished')
  })

  it('includes explicit factual user/Strategist answers and notes since the last turn in resumed delta prompts', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      orchestrator: { persistent: true, escalations: ['step'] },
      tasks: [
        { id: 'one', title: 'First', machine: 'guarded' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })
    let implCalls = 0
    fx.implement = () => {
      implCalls++
      if (implCalls === 1) return { structured: { status: 'blocked', summary: 'need user choice', docsChanged: [], pipelineIssues: [] } }
      return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
    }
    let orchCalls = 0
    fx.decide = () => {
      orchCalls++
      if (orchCalls === 1) return pNext('Started task one')
      if (orchCalls === 2) return pEscalate('Need strategist call')
      return pNext('Started task two')
    }

    await fx.plans.run(fx.dir)
    // Wait for Orchestrator to escalate task one's escalation to the Strategist.
    await until(() => fx.manager.activeRun(fx.dir)?.pendingEscalation()?.orchestrator?.status === 'escalated')
    const run = fx.manager.activeRun(fx.dir)!
    const esc = run.pendingEscalation()!
    // Strategist amends and answers the escalation directly.
    await fx.manager.amend(fx.dir, 'Use strict mode for remaining steps', 'strategist', run.runId)
    await fx.manager.answer(fx.dir, esc.id, { action: 'retry', text: 'Proceed with option B', by: 'strategist' }, run.runId)

    await until(() => attentionOf(fx)?.kind === 'finished')
    expect(fx.orchestratorPrompts).toHaveLength(3)
    const resumedTurn3 = fx.orchestratorPrompts[2]
    expect(resumedTurn3.resumeSessionId).toBe('s-1')
    expect(resumedTurn3.prompt).toContain('## User and Strategist answers / notes since your last turn')
    expect(resumedTurn3.prompt).toContain('escalation answer by strategist')
    expect(resumedTurn3.prompt).toContain('Proceed with option B')
    expect(resumedTurn3.prompt).toContain('amendment by strategist')
    expect(resumedTurn3.prompt).toContain('Use strict mode for remaining steps')
  })

  it('persists pre-call inFlight marker during CLI execution and clears it on recover() without resetting unreviewed', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      orchestrator: { persistent: true },
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })

    // Hold decision #1 mid-CLI to inspect pre-call inFlight on disk.
    const started = mkDeferred<void>()
    const gate = mkDeferred<HeadlessResult>()
    let intercepted = false
    const origStart = fx.manager.startAgent.bind(fx.manager)
    fx.manager.startAgent = (projectPath, request) => {
      if (!intercepted && request.label.includes('plan-orchestrator')) {
        intercepted = true
        fx.orchestratorPrompts.push(request)
        started.resolve()
        return { result: gate.promise, cancel: async () => {} }
      }
      return origStart(projectPath, request)
    }

    await fx.plans.run(fx.dir)
    await started.promise

    const midCall = readAuto(fx)
    expect(midCall.shift?.inFlight).toMatchObject({ decision: 1 })
    expect(midCall.shift?.turns).toBe(1)

    // Complete task one normally, pausing cleanly after step one so we can simulate a crash mid-flight on decision #2.
    const implHold = mkDeferred<void>()
    fx.holdImplement = implHold.promise
    gate.resolve({ ok: true, sessionId: 's-1', structured: pNext('Note 1').structured, finalText: null, costUsd: 0.01, warnings: [], error: null })
    await until(() => fx.plans.snapshot(fx.dir).autopilot?.status === 'running')
    expect(fx.plans.pause(fx.dir)).toBe('after_step')
    fx.holdImplement = null
    implHold.resolve()
    await until(() => attentionOf(fx)?.kind === 'paused')

    // Simulate a process crash with live sessionId, inFlight set, and unreviewed === 1.
    const crashed = readAuto(fx)
    expect(crashed.unreviewed).toBe(1)
    writeFileSync(autoPath(fx), JSON.stringify({
      ...crashed,
      status: 'deciding',
      attention: null,
      shift: { ...crashed.shift!, sessionId: 's-crashed', inFlight: { decision: 2, startedAt: new Date().toISOString() } },
      lastShiftNote: { ...crashed.lastShiftNote!, endedReason: null }
    }, null, 2))

    fx.decide = () => pNext('Note 2')
    fx.plans.recover(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    // recover() invalidated s-crashed so decision #2 bootstrapped fresh into shift #2 without resetting unreviewed!
    expect(fx.orchestratorPrompts).toHaveLength(2)
    expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
    expect(fx.orchestratorPrompts[1].prompt).toContain('## Previous Orchestrator shift note')
    expect(fx.orchestratorPrompts[1].prompt).toContain('in_flight_recovery')
    expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'in_flight_recovery' })
    expect(readAuto(fx).unreviewed).toBe(2)
  })

  it('enforces hard resets on planRevision, configHash, specHash (+ stale shiftNote discard), phase, maxTurns (counting schema retries), and idleTtlMin without resetting unreviewed', async () => {
    // 1. Phase change resets shift without resetting unreviewed, and carries previous shiftNote.
    {
      const fx = fixture()
      approvedPlan(fx, {
        goal: 'Two phases',
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'Alpha task', phase: 'alpha', machine: 'feature' },
          { id: 'two', title: 'Beta task', phase: 'beta', machine: 'feature', after: ['one'] }
        ]
      })
      fx.decide = () => pNext('Alpha observation')
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[1].prompt).toContain('## Previous Orchestrator shift note')
      expect(fx.orchestratorPrompts[1].prompt).toContain('phase_changed')
      expect(fx.orchestratorPrompts[1].prompt).toContain('Alpha observation')
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'phase_changed' })
      expect(readAuto(fx).unreviewed).toBe(2)
    }

    // 2. maxTurns counts schema-validation retries and triggers hard reset without resetting unreviewed.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, maxTurns: 2 },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      let calls = 0
      fx.decide = () => {
        calls++
        // Attempt 1 omits shiftNote -> triggers schema-validation retry (turn 2 in same shift).
        if (calls === 1) return { structured: { verdict: 'next', reason: 'missing note', proposal: '', handoff: '', params: { taskSpec: 'x', scope: null } } }
        return pNext(`Note ${calls}`)
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      // Call 1 (turn 1) + Call 2 (schema retry, turn 2 -> hits maxTurns=2) + Call 3 (fresh shift #2, turn 1).
      expect(fx.orchestratorPrompts).toHaveLength(3)
      expect(fx.orchestratorPrompts[1].resumeSessionId).toBe('s-1')
      expect(fx.orchestratorPrompts[2].resumeSessionId).toBeUndefined()
      expect(decisionsOf(fx)[0]).toMatchObject({ shiftId: 1, turn: 2, resumed: false })
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'max_turns' })
      expect(readAuto(fx).unreviewed).toBe(2)
    }

    // 3. specHash change (stripping #anchor) resets shift AND discards stale lastShiftNote, preserving unreviewed.
    {
      const fx = fixture()
      mkdirSync(join(fx.dir, 'docs'), { recursive: true })
      const specPath = join(fx.dir, 'docs', 'spec.md')
      writeFileSync(specPath, '# Spec v1\nOriginal content.\n', 'utf8')
      approvedPlan(fx, {
        goal: 'Stable goal',
        spec: 'docs/spec.md#overview',
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      expect(planSpecHash(fx.dir, 'docs/spec.md#overview')).toBe(planSpecHash(fx.dir, 'docs/spec.md'))
      expect(planSpecHash(fx.dir, 'docs/missing.md')).toBeNull()

      fx.decide = () => pNext('Old spec note')
      let implCalls = 0
      fx.implement = () => {
        implCalls++
        if (implCalls === 1) {
          // Mutate the spec file while task one runs!
          writeFileSync(specPath, '# Spec v2\nRewritten spec.\n', 'utf8')
        }
        return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[1].prompt).not.toContain('## Previous Orchestrator shift note')
      expect(fx.orchestratorPrompts[1].prompt).not.toContain('Old spec note')
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'spec_changed' })
      expect(readAuto(fx).unreviewed).toBe(2)
    }

    // 4. planRevision change resets shift without resetting unreviewed (and goalHash change discards stale note).
    {
      const fx = fixture()
      approvedPlan(fx, {
        goal: 'Goal v1',
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      fx.decide = () => pNext('Goal v1 note')
      let edited = false
      fx.implement = () => {
        if (!edited) {
          edited = true
          const rev = fx.file().revision
          fx.plans.edit(fx.dir, 'p', rev, [{ op: 'set', goal: 'Goal v2 rewritten' }])
        }
        return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[1].prompt).not.toContain('Goal v1 note')
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'plan_revision_changed' })
      expect(readAuto(fx).unreviewed).toBe(2)
      expect(planGoalHash('Goal v1')).not.toBe(planGoalHash('Goal v2 rewritten'))
    }

    // 5. configHash change resets shift without bumping planRevision and preserves unreviewed.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, prompt: 'PROMPT-V1' },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      fx.decide = () => pNext('Config v1 note')
      let mutated = false
      fx.implement = () => {
        if (!mutated) {
          mutated = true
          const onDisk = fx.file()
          onDisk.orchestrator!.prompt = 'PROMPT-V2'
          writeFileSync(join(fx.dir, 'aide', 'plans', 'p.json'), JSON.stringify(onDisk, null, 2))
        }
        return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'config_changed' })
      expect(readAuto(fx).unreviewed).toBe(2)
      expect(orchestratorConfigHash({ cli: 'claude-code', prompt: 'A', persistent: true })).not.toBe(
        orchestratorConfigHash({ cli: 'claude-code', prompt: 'B', persistent: true })
      )
    }

    // 6. idleTtlMin expiration resets shift without resetting unreviewed.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, idleTtlMin: 10 },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      fx.decide = () => pNext('Before idle gap')
      let aged = false
      fx.implement = () => {
        if (!aged) {
          aged = true
          const auto = readAuto(fx)
          const oldIso = new Date(Date.now() - 15 * 60_000).toISOString()
          writeFileSync(autoPath(fx), JSON.stringify({ ...auto, shift: { ...auto.shift!, lastUsedAt: oldIso } }, null, 2))
        }
        return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'idle_ttl_expired' })
      expect(readAuto(fx).unreviewed).toBe(2)
    }
  })

  it('enforces pre-call and post-call account drift rules (destroys sessionId and never overwrites lastShiftNote on post-call switch)', async () => {
    // 1. Pre-call account change and unreliable snapshot reset shift without resetting unreviewed.
    {
      let snap: AccountSnapshot = { accountId: 'acc-1', switchedAt: 100, reliable: true }
      const snapshotCalls: Array<[string, string]> = []
      const fx = fixture({
        accountSnapshot: async (cli, projectPath) => {
          snapshotCalls.push([cli, projectPath])
          return snap
        }
      })
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] },
          { id: 'three', title: 'Third', machine: 'feature', after: ['two'] }
        ]
      })
      fx.decide = () => pNext('Account note')
      let implCount = 0
      fx.implement = () => {
        implCount++
        if (implCount === 1) snap = { accountId: 'acc-2', switchedAt: 200, reliable: true }
        if (implCount === 2) snap = { accountId: 'acc-2', switchedAt: 200, reliable: false }
        return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(snapshotCalls.length).toBeGreaterThanOrEqual(6)
      for (const [cli, projectPath] of snapshotCalls) {
        expect(cli).toBe('claude-code')
        expect(projectPath).toBe(fx.dir)
      }

      expect(fx.orchestratorPrompts[0].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[2].resumeSessionId).toBeUndefined()
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'account_changed' })
      expect(decisionsOf(fx)[2]).toMatchObject({ shiftId: 3, turn: 1, resumed: false, resetReason: 'account_unreliable' })
      expect(readAuto(fx).unreviewed).toBe(3)
    }

    // 2. Post-call account switch during CLI execution destroys sessionId and does NOT overwrite lastShiftNote.
    {
      let snap: AccountSnapshot = { accountId: 'acc-1', switchedAt: 100, reliable: true }
      const fx = fixture({ accountSnapshot: async () => snap })
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] },
          { id: 'three', title: 'Third', machine: 'feature', after: ['two'] }
        ]
      })
      let orchCalls = 0
      fx.decide = () => {
        orchCalls++
        if (orchCalls === 1) return pNext('Trusted note from turn 1')
        if (orchCalls === 2) {
          // Account switches DURING the Orchestrator CLI call!
          snap = { accountId: 'acc-2', switchedAt: 999, reliable: true }
          return pNext('DRIFTED NOTE MUST NOT BE SAVED')
        }
        return pNext('Fresh note under acc-2')
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      // Turn 2 resumed s-1, but post-call drift destroyed sessionId and did NOT overwrite lastShiftNote,
      // so turn 3 bootstrapped fresh with turn 1's trusted note (never the drifted note).
      expect(fx.orchestratorPrompts[1].resumeSessionId).toBe('s-1')
      expect(fx.orchestratorPrompts[2].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[2].prompt).toContain('Trusted note from turn 1')
      expect(fx.orchestratorPrompts[2].prompt).not.toContain('DRIFTED NOTE MUST NOT BE SAVED')
      expect(decisionsOf(fx)[2]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'account_changed' })
      expect(readAuto(fx).unreviewed).toBe(3)
    }
  })

  it('clears shift.sessionId on hold() (checkpoint, wake, shadow) and on plan_run redecide / superseded shadow without resetting unreviewed on hold', async () => {
    // 1. Checkpoint hold clears sessionId without clearing unreviewed; next plan_run starts a fresh shift with previous note.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature', checkpoint: true },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      fx.decide = () => pNext('Before checkpoint')
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'checkpoint')

      const held = readAuto(fx)
      expect(held.shift?.sessionId).toBeNull()
      expect(held.unreviewed).toBe(1)
      expect(held.lastShiftNote?.text).toBe('Before checkpoint')
      expect(held.lastShiftNote?.endedReason).toBe('checkpoint')

      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')
      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[1].prompt).toContain('Before checkpoint')
      expect(fx.orchestratorPrompts[1].prompt).toContain('checkpoint')
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'checkpoint' })
    }

    // 2. Wake hold saves accepted shiftNote with endedReason: 'wake' and clears sessionId.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      fx.decide = () => pWake('Wake insight')
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'wake')

      const held = readAuto(fx)
      expect(held.shift?.sessionId).toBeNull()
      expect(held.lastShiftNote?.text).toBe('Wake insight')
      expect(held.lastShiftNote?.endedReason).toBe('wake')
    }

    // 3. Shadow hold + redecide: true resets shift with endedReason 'redecide'.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, shadow: true },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      fx.decide = () => pNext('Shadow proposal note')
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'shadow')

      const held = readAuto(fx)
      expect(held.shift?.sessionId).toBeNull()
      expect(held.lastShiftNote?.endedReason).toBe('shadow')
      // Pending decision strips shiftNote cleanly.
      expect((held.pending?.decision as unknown as Record<string, unknown>).shiftNote).toBeUndefined()

      await fx.plans.run(fx.dir, { redecide: true })
      await until(() => fx.orchestratorPrompts.length === 2 && attentionOf(fx)?.kind === 'shadow')
      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'redecide' })
    }

    // 4. Superseded shadow (plan edited before plan_run) forces fresh shift with endedReason 'shadow_superseded'.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, shadow: true },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      fx.decide = () => pNext('Shadow v1')
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'shadow')

      const rev = fx.file().revision
      fx.plans.edit(fx.dir, 'p', rev, [{ op: 'update', id: 'one', fields: { title: 'Updated First' } }])
      await fx.plans.run(fx.dir)
      await until(() => fx.orchestratorPrompts.length === 2 && attentionOf(fx)?.kind === 'shadow')
      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(decisionsOf(fx)[1]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'shadow_superseded' })
    }
  })

  it('destroys sessionId and never overwrites lastShiftNote on cancelled call, staleDecisionReason, lost escalation race, and manager.answer failure', async () => {
    // 1. Cancelled call (pause mid-call) destroys sessionId and preserves prior lastShiftNote.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      const call2Ready = mkDeferred<void>()
      const call2Result = mkDeferred<HeadlessResult>()
      let calls = 0
      const origStart = fx.manager.startAgent.bind(fx.manager)
      fx.manager.startAgent = (projectPath, request) => {
        if (!request.label.includes('plan-orchestrator')) return origStart(projectPath, request)
        calls++
        fx.orchestratorPrompts.push(request)
        if (calls === 1) {
          return { result: Promise.resolve({ ok: true, sessionId: 's-1', structured: pNext('Accepted turn 1').structured, finalText: null, costUsd: 0.01, warnings: [], error: null }), cancel: async () => {} }
        }
        if (calls === 2) {
          call2Ready.resolve()
          return { result: call2Result.promise, cancel: async () => {} }
        }
        return origStart(projectPath, request)
      }

      await fx.plans.run(fx.dir)
      await call2Ready.promise
      expect(fx.orchestratorPrompts[1].resumeSessionId).toBe('s-1')

      const settled = new Promise<void>((r) => fx.plans.once('decision-settled', () => r()))
      expect(fx.plans.pause(fx.dir)).toBe('held')
      // Even if the cancelled CLI returns a structured result with a new shiftNote, it MUST NOT overwrite lastShiftNote!
      call2Result.resolve({ ok: true, sessionId: 's-1', structured: pNext('DISCARDED CANCELLED NOTE').structured, finalText: null, costUsd: 0.01, warnings: [], error: null })
      await settled

      const auto = readAuto(fx)
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.shift?.inFlight).toBeNull()
      expect(auto.lastShiftNote?.text).toBe('Accepted turn 1')
      expect(auto.unreviewed).toBe(1)
    }

    // 2. staleDecisionReason discards next decision, destroys sessionId, and never overwrites lastShiftNote.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      const call2Ready = mkDeferred<void>()
      const call2Result = mkDeferred<HeadlessResult>()
      let calls = 0
      const origStart = fx.manager.startAgent.bind(fx.manager)
      fx.manager.startAgent = (projectPath, request) => {
        if (!request.label.includes('plan-orchestrator')) return origStart(projectPath, request)
        calls++
        fx.orchestratorPrompts.push(request)
        if (calls === 1) {
          return { result: Promise.resolve({ ok: true, sessionId: 's-1', structured: pNext('Accepted before stale').structured, finalText: null, costUsd: 0.01, warnings: [], error: null }), cancel: async () => {} }
        }
        call2Ready.resolve()
        return { result: call2Result.promise, cancel: async () => {} }
      }

      await fx.plans.run(fx.dir)
      await call2Ready.promise
      const settled = new Promise<void>((r) => fx.plans.once('decision-settled', () => r()))
      // Edit plan while decision #2 is thinking -> triggers staleDecisionReason!
      const rev = fx.file().revision
      fx.plans.edit(fx.dir, 'p', rev, [{ op: 'update', id: 'two', fields: { title: 'Edited' } }])
      call2Result.resolve({ ok: true, sessionId: 's-1', structured: pNext('STALE NOTE MUST NOT SAVE').structured, finalText: null, costUsd: 0.01, warnings: [], error: null })
      await settled

      const auto = readAuto(fx)
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.shift?.inFlight).toBeNull()
      expect(auto.lastShiftNote?.text).toBe('Accepted before stale')
      expect(auto.lastShiftNote?.endedReason).toBe('stale_decision')
      expect(auto.unreviewed).toBe(1)
    }

    // 3. Lost escalation race destroys sessionId and never overwrites lastShiftNote.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, escalations: ['step'] },
        tasks: [
          { id: 'one', title: 'First', machine: 'guarded' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      let implCalls = 0
      fx.implement = () => {
        implCalls++
        if (implCalls === 1) return { structured: { status: 'blocked', summary: 'need answer', docsChanged: [], pipelineIssues: [] } }
        return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
      }
      const escReady = mkDeferred<void>()
      const escResult = mkDeferred<HeadlessResult>()
      let calls = 0
      const origStart = fx.manager.startAgent.bind(fx.manager)
      fx.manager.startAgent = (projectPath, request) => {
        if (!request.label.includes('plan-orchestrator')) return origStart(projectPath, request)
        calls++
        fx.orchestratorPrompts.push(request)
        if (calls === 1) {
          return { result: Promise.resolve({ ok: true, sessionId: 's-1', structured: pNext('Before escalation race').structured, finalText: null, costUsd: 0.01, warnings: [], error: null }), cancel: async () => {} }
        }
        if (calls === 2) {
          escReady.resolve()
          return { result: escResult.promise, cancel: async () => {} }
        }
        return { result: Promise.resolve({ ok: true, sessionId: 's-fresh', structured: pNext('After race').structured, finalText: null, costUsd: 0.01, warnings: [], error: null }), cancel: async () => {} }
      }

      await fx.plans.run(fx.dir)
      await escReady.promise
      // User answers the escalation first while Orchestrator is still thinking!
      const run = fx.manager.activeRun(fx.dir)!
      const esc = run.pendingEscalation()!
      // Hold implement visit 2 so the run doesn't finish before escResult resolves.
      const holdRetry = mkDeferred<void>()
      fx.holdImplement = holdRetry.promise
      await fx.manager.answer(fx.dir, esc.id, { action: 'retry', text: 'User won race', by: 'user' }, run.runId)

      const escSettled = new Promise<void>((r) => fx.plans.once('decision-settled', () => r()))
      escResult.resolve({ ok: true, sessionId: 's-1', structured: pAnswer('retry', 'late', 'LOST RACE NOTE').structured, finalText: null, costUsd: 0.01, warnings: [], error: null })
      await escSettled

      const midAuto = readAuto(fx)
      expect(midAuto.shift?.sessionId).toBeNull()
      expect(midAuto.shift?.inFlight).toBeNull()
      expect(midAuto.lastShiftNote?.text).toBe('Before escalation race')
      expect(midAuto.lastShiftNote?.endedReason).toBe('escalation_race_lost')

      fx.holdImplement = null
      holdRetry.resolve()
      await until(() => attentionOf(fx)?.kind === 'finished')
      // Next decision bootstrapped fresh in shift #2 carrying 'Before escalation race', never 'LOST RACE NOTE'.
      expect(fx.orchestratorPrompts[2].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[2].prompt).toContain('Before escalation race')
      expect(fx.orchestratorPrompts[2].prompt).not.toContain('LOST RACE NOTE')
    }

    // 4. manager.answer() rejection destroys sessionId and never overwrites lastShiftNote.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, escalations: ['step'] },
        tasks: [{ id: 'one', title: 'First', machine: 'guarded' }]
      })
      fx.implement = () => ({ structured: { status: 'blocked', summary: 'need answer', docsChanged: [], pipelineIssues: [] } })
      let orchCalls = 0
      fx.decide = () => {
        orchCalls++
        if (orchCalls === 1) return pNext('Accepted before answer fail')
        return pAnswer('retry', 'try again', 'REFUSED ANSWER NOTE')
      }
      const origAnswer = fx.manager.answer.bind(fx.manager)
      fx.manager.answer = async () => { throw new Error('answer rejected by engine') }

      await fx.plans.run(fx.dir)
      await until(() => fx.manager.activeRun(fx.dir)?.pendingEscalation()?.orchestrator?.status === 'failed')

      const auto = readAuto(fx)
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.shift?.inFlight).toBeNull()
      expect(auto.lastShiftNote?.text).toBe('Accepted before answer fail')
      expect(auto.lastShiftNote?.endedReason).toBe('answer_rejected')
      fx.manager.answer = origAnswer
    }
  })

  it('performs at most one automatic fresh-bootstrap retry on resumed prompt_too_large or resume failure', async () => {
    // 1. Resumed prompt_too_large falls back once to fresh bootstrap in the same decision directory and succeeds.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      let calls = 0
      fx.decide = (req) => {
        calls++
        if (calls === 1) return pNext('Turn 1 note before overflow')
        if (calls === 2) {
          expect(req.resumeSessionId).toBe('s-1')
          return { ok: false, error: { code: 'prompt_too_large', message: 'context limit exceeded' } }
        }
        expect(req.resumeSessionId).toBeUndefined()
        return pNext('Fresh bootstrap recovered')
      }

      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(fx.orchestratorPrompts).toHaveLength(3)
      // Fallback prompt is full bootstrap carrying the previous shift note with endedReason prompt_too_large.
      expect(fx.orchestratorPrompts[2].prompt).toContain('# Turn 1: Between-task decision')
      expect(fx.orchestratorPrompts[2].prompt).toContain('Turn 1 note before overflow')
      expect(fx.orchestratorPrompts[2].prompt).toContain('prompt_too_large')
      // Both attempts recorded in the same decisions/2/input.jsonl.
      const rec = fx.plans.decisionRecord(fx.dir, 'p', 2)
      expect(rec.inputs).toHaveLength(2)
      expect((rec.inputs[0] as { resumeSessionId: string | null }).resumeSessionId).toBe('s-1')
      expect((rec.inputs[1] as { resumeSessionId: string | null }).resumeSessionId).toBeNull()
      expect(decisionsOf(fx)[1]).toMatchObject({ decision: 2, shiftId: 2, turn: 1, resumed: false, resetReason: 'prompt_too_large' })
      expect(readAuto(fx).unreviewed).toBe(2)
    }

    // 2. Resumed failure where the fresh fallback ALSO fails stops after 1 retry and reports orchestrator_failed without overwriting lastShiftNote.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      let calls = 0
      fx.decide = () => {
        calls++
        if (calls === 1) return pNext('Turn 1 kept note')
        if (calls === 2) return { ok: false, error: { code: 'failed', message: 'session corrupt' } }
        return { ok: false, error: { code: 'failed', message: 'still broken' } }
      }

      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')

      // Exactly 1 initial + 1 failed resume + 1 failed fresh fallback = 3 calls (never retries a second time).
      expect(calls).toBe(3)
      const auto = readAuto(fx)
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.shift?.inFlight).toBeNull()
      expect(auto.lastShiftNote?.text).toBe('Turn 1 kept note')
      expect(auto.lastShiftNote?.endedReason).toBe('resume_failed')
      expect(auto.unreviewed).toBe(1)
    }

    // 3. Initial fresh bootstrap failure does NOT trigger a fallback retry.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      let calls = 0
      fx.decide = () => {
        calls++
        return { ok: false, error: { code: 'prompt_too_large', message: 'too big on turn 1' } }
      }

      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')
      expect(calls).toBe(1)
    }

    // 4. Resumed escalation prompt_too_large falls back once to fresh escalation bootstrap and succeeds.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, escalations: ['step'] },
        tasks: [{ id: 'one', title: 'First', machine: 'guarded' }]
      })
      let implCalls = 0
      fx.implement = () => {
        implCalls++
        if (implCalls === 1) return { structured: { status: 'blocked', summary: 'need retry', docsChanged: [], pipelineIssues: [] } }
        return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
      }
      let calls = 0
      fx.decide = (req) => {
        calls++
        if (calls === 1) return pNext('Note before esc overflow')
        if (calls === 2) {
          expect(req.resumeSessionId).toBe('s-1')
          return { ok: false, error: { code: 'prompt_too_large', message: 'too large during escalation' } }
        }
        expect(req.resumeSessionId).toBeUndefined()
        return pAnswer('retry', 'Finish with default setting', 'Recovered escalation')
      }

      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')
      expect(calls).toBe(3)
      expect(fx.orchestratorPrompts[2].prompt).toContain('# Turn 1: Escalation inside task "one"')
      expect(fx.orchestratorPrompts[2].prompt).toContain('Note before esc overflow')
      expect(decisionsOf(fx)[1]).toMatchObject({ decision: 2, shiftId: 2, turn: 1, resumed: false, resetReason: 'prompt_too_large' })
    }
  })

  it('clears shift.sessionId on review_due, run_failed, outside_run, and escalation shadow without resetting unreviewed', async () => {
    // 1. review_due hold clears sessionId while keeping unreviewed intact.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, maxUnreviewed: 1 },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      fx.decide = () => pNext('Before review_due')
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'review_due')
      const auto = readAuto(fx)
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.unreviewed).toBe(1)
      expect(auto.lastShiftNote?.endedReason).toBe('review_due')
    }

    // 2. run_failed hold clears sessionId without resetting unreviewed.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      fx.decide = () => pNext('Before run_failed')
      fx.failRun.on = 'commit'
      await fx.plans.run(fx.dir)
      await until(() => pipelineEvents.since(fx.dir, null, 0).some((e) => e.type === 'escalation'))
      await fx.manager.abandon(fx.dir, 'giving up')
      await until(() => attentionOf(fx)?.kind === 'run_failed')
      const auto = readAuto(fx)
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.unreviewed).toBe(1)
      expect(auto.lastShiftNote?.endedReason).toBe('run_failed')
    }

    // 3. outside_run hold clears sessionId and preserves unreviewed and prior lastShiftNote.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      const call2Ready = mkDeferred<void>()
      const call2Result = mkDeferred<HeadlessResult>()
      let calls = 0
      const origStart = fx.manager.startAgent.bind(fx.manager)
      fx.manager.startAgent = (projectPath, request) => {
        if (!request.label.includes('plan-orchestrator')) return origStart(projectPath, request)
        calls++
        fx.orchestratorPrompts.push(request)
        if (calls === 1) {
          return { result: Promise.resolve({ ok: true, sessionId: 's-1', structured: pNext('Before outside run').structured, finalText: null, costUsd: 0.01, warnings: [], error: null }), cancel: async () => {} }
        }
        call2Ready.resolve()
        return { result: call2Result.promise, cancel: async () => {} }
      }
      await fx.plans.run(fx.dir)
      await call2Ready.promise
      const settled = new Promise<void>((r) => fx.plans.once('decision-settled', () => r()))
      // Start an outside run (not linked to the plan) while Orchestrator is deciding task two.
      await fx.manager.start(fx.dir, 'feature', { taskSpec: 'ad-hoc' })
      call2Result.resolve({ ok: true, sessionId: 's-1', structured: pNext('DISCARDED OUTSIDE').structured, finalText: null, costUsd: 0.01, warnings: [], error: null })
      await settled
      const auto = readAuto(fx)
      expect(auto.attention?.kind).toBe('outside_run')
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.shift?.inFlight).toBeNull()
      expect(auto.unreviewed).toBe(1)
      expect(auto.lastShiftNote?.text).toBe('Before outside run')
      expect(auto.lastShiftNote?.endedReason).toBe('outside_run')
    }

    // 4. Escalation shadow clears sessionId and stamps endedReason: 'shadow'.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, shadow: true, escalations: ['step'] },
        tasks: [{ id: 'one', title: 'First', machine: 'guarded' }]
      })
      fx.implement = () => ({ structured: { status: 'blocked', summary: 'need answer', docsChanged: [], pipelineIssues: [] } })
      let calls = 0
      fx.decide = () => {
        calls++
        if (calls === 1) return pNext('Shadow step 1')
        return pAnswer('retry', 'Retry with defaults', 'Shadow escalation note')
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'shadow')
      // Approve shadow start for task one -> task one runs and hits escalation -> shadow escalation answer!
      await fx.plans.run(fx.dir)
      await until(() => fx.manager.activeRun(fx.dir)?.pendingEscalation()?.orchestrator?.status === 'shadow')
      const auto = readAuto(fx)
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.lastShiftNote?.text).toBe('Shadow escalation note')
      expect(auto.lastShiftNote?.endedReason).toBe('shadow')
    }
  })

  it('enforces hard reset rules (maxTurns=1 and account drift) before resuming for a schema-validation retry', async () => {
    // 1. maxTurns=1: invalid bootstrap response must NOT resume shift #1 for turn 2; resets to fresh shift #2.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, maxTurns: 1 },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      let calls = 0
      fx.decide = (req) => {
        calls++
        expect(req.resumeSessionId).toBeUndefined()
        if (calls === 1) return { structured: { verdict: 'next', reason: 'missing shiftNote', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null } } }
        return pNext('Fresh shift #2 valid note')
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(calls).toBe(2)
      expect(fx.orchestratorPrompts[0].resumeSessionId).toBeUndefined()
      expect(fx.orchestratorPrompts[1].resumeSessionId).toBeUndefined()
      expect(decisionsOf(fx)[0]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'max_turns' })
    }

    // 2. maxTurns=1 where BOTH bootstrap and fresh shift #2 return invalid output: stops cleanly after 1 fallback without resuming either shift.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, maxTurns: 1 },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      let calls = 0
      fx.decide = (req) => {
        calls++
        expect(req.resumeSessionId).toBeUndefined()
        return { structured: { verdict: 'next', reason: 'still missing shiftNote', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null } } }
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')

      expect(calls).toBe(2)
      expect(attentionOf(fx)?.reason).toContain('unusable')
      expect(readAuto(fx).shift?.sessionId).toBeNull()
      expect(readAuto(fx).shift?.inFlight).toBeNull()
    }

    // 3. Account drift between attempt 1 and schema-validation retry resets to a fresh shift under the new account instead of resuming.
    {
      let snap: AccountSnapshot = { accountId: 'acc-1', switchedAt: 100, reliable: true }
      const fx = fixture({ accountSnapshot: async () => snap })
      approvedPlan(fx, {
        orchestrator: { persistent: true, maxTurns: 5 },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      let calls = 0
      fx.decide = (req) => {
        calls++
        if (calls === 1) {
          expect(req.resumeSessionId).toBeUndefined()
          // Account switches while attempt 1 ran, and attempt 1 returns invalid JSON!
          snap = { accountId: 'acc-2', switchedAt: 200, reliable: true }
          return { structured: { verdict: 'next', reason: 'missing shiftNote', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null } } }
        }
        // Must NOT resume s-1 under acc-2; must bootstrap fresh in shift #2!
        expect(req.resumeSessionId).toBeUndefined()
        return pNext('Valid under acc-2')
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(calls).toBe(2)
      expect(decisionsOf(fx)[0]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'account_changed' })
      expect(readAuto(fx).shift?.accountId).toBe('acc-2')
      expect(readAuto(fx).lastShiftNote?.text).toBe('Valid under acc-2')
    }
  })

  it('triggers the single fresh-bootstrap fallback when a resumed schema-validation retry fails after a fresh bootstrap', async () => {
    // 1. Fresh bootstrap returns invalid output -> resumed schema retry fails with prompt_too_large -> falls back once to fresh shift #2 and succeeds.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      let calls = 0
      fx.decide = (req) => {
        calls++
        if (calls === 1) {
          expect(req.resumeSessionId).toBeUndefined()
          return { structured: { verdict: 'next', reason: 'missing shiftNote', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null } } }
        }
        if (calls === 2) {
          expect(req.resumeSessionId).toBe('s-1')
          return { ok: false, error: { code: 'prompt_too_large', message: 'retry exceeded window' } }
        }
        expect(req.resumeSessionId).toBeUndefined()
        return pNext('Recovered after retry overflow')
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(calls).toBe(3)
      expect(decisionsOf(fx)[0]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'prompt_too_large' })
      const rec = fx.plans.decisionRecord(fx.dir, 'p', 1)
      expect(rec.inputs).toHaveLength(3)
      expect((rec.inputs[0] as { resumeSessionId: string | null }).resumeSessionId).toBeNull()
      expect((rec.inputs[1] as { resumeSessionId: string | null }).resumeSessionId).toBe('s-1')
      expect((rec.inputs[2] as { resumeSessionId: string | null }).resumeSessionId).toBeNull()
    }

    // 2. If the fresh fallback's resumed retry ALSO fails, stops after 1 fallback without looping.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true },
        tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
      })
      let calls = 0
      fx.decide = () => {
        calls++
        if (calls === 1) return { structured: { verdict: 'next', reason: 'bad', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null } } }
        if (calls === 2) return { ok: false, error: { code: 'failed', message: 'resume broke' } }
        if (calls === 3) return { structured: { verdict: 'next', reason: 'bad again', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null } } }
        return { ok: false, error: { code: 'failed', message: 'second retry broke' } }
      }
      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')
      expect(calls).toBe(4)
      expect(readAuto(fx).shift?.sessionId).toBeNull()
      expect(readAuto(fx).shift?.inFlight).toBeNull()
    }
  })

  it('rechecks slot ownership after awaiting manager.answer() and does not restore sessionId or overwrite lastShiftNote when cancelled during answer', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      orchestrator: { persistent: true, escalations: ['step'] },
      tasks: [{ id: 'one', title: 'First', machine: 'guarded' }]
    })
    fx.implement = () => ({ structured: { status: 'blocked', summary: 'need answer', docsChanged: [], pipelineIssues: [] } })
    let orchCalls = 0
    fx.decide = () => {
      orchCalls++
      if (orchCalls === 1) return pNext('Trusted note before escalation')
      return pAnswer('retry', 'Try again', 'STALE NOTE DURING CANCELLED ANSWER')
    }

    const answerStarted = mkDeferred<void>()
    const answerGate = mkDeferred<void>()
    const origAnswer = fx.manager.answer.bind(fx.manager)
    fx.manager.answer = async (projectPath, escalationId, answer, runId) => {
      answerStarted.resolve()
      await answerGate.promise
      return origAnswer(projectPath, escalationId, answer, runId)
    }

    await fx.plans.run(fx.dir)
    await answerStarted.promise

    const settled = new Promise<void>((r) => fx.plans.once('decision-settled', () => r()))
    // Project closes while manager.answer() is suspended -> cancels the active escalation slot.
    fx.plans.forget(fx.dir)
    answerGate.resolve()
    await settled

    const auto = readAuto(fx)
    expect(auto.shift?.sessionId).toBeNull()
    expect(auto.shift?.inFlight).toBeNull()
    expect(auto.lastShiftNote?.text).toBe('Trusted note before escalation')
    expect(auto.lastShiftNote?.endedReason).toBe('cancelled')
  })

  it('includes outside commits since the last step in resumed escalation prompts', async () => {
    let commits: string[] = []
    const fx = fixture({
      headSha: async () => 'base-head-sha',
      commitsSince: async () => commits
    })
    approvedPlan(fx, {
      orchestrator: { persistent: true, escalations: ['step'] },
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'guarded', after: ['one'] }
      ]
    })
    let implCalls = 0
    fx.implement = () => {
      implCalls++
      if (implCalls === 2) {
        // Task two runs after task one established lastCommits; simulate an outside commit before escalation.
        commits = ['abc1234 hotfix outside the plan']
        return { structured: { status: 'blocked', summary: 'unexpected diff', docsChanged: [], pipelineIssues: [] } }
      }
      return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
    }
    let orchCalls = 0
    fx.decide = () => {
      orchCalls++
      if (orchCalls === 1) return pNext('Turn 1')
      if (orchCalls === 2) return pNext('Turn 2')
      return pAnswer('retry', 'Rebase onto abc1234 and finish', 'Turn 3')
    }

    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    expect(fx.orchestratorPrompts).toHaveLength(3)
    const resumedEsc = fx.orchestratorPrompts[2]
    expect(resumedEsc.resumeSessionId).toBe('s-1')
    expect(resumedEsc.prompt).toContain('# Turn 3: Escalation inside task "two"')
    expect(resumedEsc.prompt).toContain('## Commits made outside the plan since the last step')
    expect(resumedEsc.prompt).toContain('abc1234 hotfix outside the plan')
  })

  it('preserves original stateless cost accounting (0 when both schema-validation attempts report null cost)', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })
    let calls = 0
    fx.decide = () => {
      calls++
      if (calls === 1) return { costUsd: null, structured: { verdict: 'next', reason: 'bad', proposal: '', handoff: '', params: { taskSpec: null, scope: null } } }
      if (calls === 2) return { costUsd: null, structured: next().structured }
      return { costUsd: null, structured: next().structured }
    }
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    const decs = decisionsOf(fx)
    expect(decs).toHaveLength(2)
    // Decision 1 had 2 attempts both with null cost -> 0 (matching original stateless retry path).
    expect(decs[0].costUsd).toBe(0)
    // Decision 2 had 1 attempt with null cost -> null (unchanged).
    expect(decs[1].costUsd).toBeNull()
  })

  it('rebuilds fresh fallback from one consistent current plan/config snapshot when orchestrator config changes during a failed escalation', async () => {
    // 1. Prompt and model edited while escalation attempt 1 fails with prompt_too_large ->
    //    fallback runs with the NEW prompt & model and commits matching configHash/model/revision.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, prompt: 'OLD-PROMPT', model: 'sonnet', escalations: ['step'] },
        tasks: [
          { id: 'one', title: 'First', machine: 'guarded' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      let implCalls = 0
      fx.implement = () => {
        implCalls++
        if (implCalls === 1) return { structured: { status: 'blocked', summary: 'need guidance', docsChanged: [], pipelineIssues: [] } }
        return { structured: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: [] } }
      }

      let orchCalls = 0
      fx.decide = (req) => {
        orchCalls++
        if (orchCalls === 1) return pNext('Turn 1 note')
        if (orchCalls === 2) {
          // While escalation turn 2 runs, the Strategist updates orchestrator prompt & model!
          const rev = fx.file().revision
          fx.plans.edit(fx.dir, 'p', rev, [{
            op: 'set',
            orchestrator: { cli: 'claude-code', prompt: 'NEW-PROMPT', model: 'opus', persistent: true, escalations: ['step'] }
          }])
          return { ok: false, error: { code: 'prompt_too_large', message: 'overflow during escalation' } }
        }
        if (orchCalls === 3) {
          // Fallback must use the NEW prompt and model, NOT the old captured config!
          expect(req.resumeSessionId).toBeUndefined()
          expect(req.systemAppend).toContain('NEW-PROMPT')
          expect(req.systemAppend).not.toContain('OLD-PROMPT')
          expect(req.model).toBe('opus')
          return pAnswer('retry', 'Use new guidance', 'Fallback shift #2 note')
        }
        // Task two decision should seamlessly resume shift #2 because its committed configHash/model/revision match!
        expect(req.resumeSessionId).toBeTruthy()
        expect(req.model).toBe('opus')
        return pNext('Resumed shift #2 cleanly')
      }

      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'finished')

      expect(orchCalls).toBe(4)
      const decs = decisionsOf(fx)
      expect(decs[1]).toMatchObject({ decision: 2, shiftId: 2, turn: 1, resumed: false, resetReason: 'prompt_too_large' })
      expect(decs[2]).toMatchObject({ decision: 3, shiftId: 2, turn: 2, resumed: true })
      const finalAuto = readAuto(fx)
      expect(finalAuto.shift?.model).toBe('opus')
      expect(finalAuto.shift?.configHash).toBe(orchestratorConfigHash(fx.file().orchestrator!))
    }

    // 2. If orchestrator config disables persistent mode before fallback, fallback aborts cleanly without running stale config.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, prompt: 'OLD-PROMPT', escalations: ['step'] },
        tasks: [{ id: 'one', title: 'First', machine: 'guarded' }]
      })
      fx.implement = () => ({ structured: { status: 'blocked', summary: 'need guidance', docsChanged: [], pipelineIssues: [] } })

      let orchCalls = 0
      fx.decide = () => {
        orchCalls++
        if (orchCalls === 1) return pNext('Turn 1 note')
        const rev = fx.file().revision
        fx.plans.edit(fx.dir, 'p', rev, [{
          op: 'set',
          orchestrator: { cli: 'claude-code', prompt: 'STATELESS-NOW', persistent: false, escalations: ['step'] }
        }])
        return { ok: false, error: { code: 'prompt_too_large', message: 'overflow' } }
      }

      await fx.plans.run(fx.dir)
      await until(() => fx.manager.activeRun(fx.dir)?.pendingEscalation()?.orchestrator?.status === 'failed')
      expect(orchCalls).toBe(2)
      expect(readAuto(fx).shift?.sessionId).toBeNull()
      expect(readAuto(fx).shift?.inFlight).toBeNull()
    }

    // 3. Hand-editing shadow: true on disk without changing plan.revision during a failed resumed between-task decision
    //    must reject the incompatible shadow change and NOT start a run.
    {
      const fx = fixture()
      approvedPlan(fx, {
        orchestrator: { persistent: true, prompt: 'PROMPT-V1' },
        tasks: [
          { id: 'one', title: 'First', machine: 'feature' },
          { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
        ]
      })
      let orchCalls = 0
      fx.decide = (req) => {
        orchCalls++
        if (orchCalls === 1) return pNext('Turn 1 note')
        expect(req.resumeSessionId).toBe('s-1')
        // Hand-edit shadow: true on disk WITHOUT bumping plan.revision!
        const onDisk = fx.file()
        onDisk.orchestrator = { ...onDisk.orchestrator!, shadow: true }
        writeFileSync(join(fx.dir, 'aide', 'plans', 'p.json'), JSON.stringify(onDisk, null, 2))
        return { ok: false, error: { code: 'prompt_too_large', message: 'overflow during task two resume' } }
      }

      await fx.plans.run(fx.dir)
      await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')

      // Fallback aborted before spawning a fresh CLI or starting task two!
      expect(orchCalls).toBe(2)
      expect(fx.manager.runs(fx.dir)).toHaveLength(1)
      expect(fx.file().tasks.map((t) => t.status)).toEqual(['done', 'pending'])
      const auto = readAuto(fx)
      expect(auto.shift?.sessionId).toBeNull()
      expect(auto.shift?.inFlight).toBeNull()
      expect(auto.lastShiftNote?.text).toBe('Turn 1 note')
    }
  })

  it('does not let a delayed cancelled post-call accountSnapshot callback destroy a replacement decision that already committed', async () => {
    const postSnap1Started = mkDeferred<void>()
    const postSnap1Gate = mkDeferred<AccountSnapshot>()
    let snapCalls = 0
    const fx = fixture({
      accountSnapshot: async () => {
        snapCalls++
        // Call 1: pre-call snapshot for Decision #1.
        // Call 2: post-call snapshot for Decision #1 -> suspend here!
        // Calls 3+: pre/post snapshots for replacement Decision #2 -> resolve immediately.
        if (snapCalls === 2) {
          postSnap1Started.resolve()
          return postSnap1Gate.promise
        }
        return { accountId: 'acc-1', switchedAt: 100, reliable: true }
      }
    })
    approvedPlan(fx, {
      orchestrator: { persistent: true },
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })

    // Hold task one's implement step so replacement Decision #2 commits shift #2 while task one is running.
    const implHold = mkDeferred<void>()
    fx.holdImplement = implHold.promise
    let decideCalls = 0
    fx.decide = () => {
      decideCalls++
      return pNext(decideCalls === 1 ? 'Cancelled Decision 1 note' : 'Committed Decision 2 note')
    }

    await fx.plans.run(fx.dir)
    await postSnap1Started.promise

    // Decision #1 is suspended in post-call accountSnapshot (slot.phase === 'prompt').
    // Pause cancels Decision #1 and frees the slot; immediate plan_run starts replacement Decision #2.
    expect(fx.plans.pause(fx.dir)).toBe('held')
    const decision2Settled = new Promise<void>((r) => fx.plans.once('decision-settled', () => r()))
    await fx.plans.run(fx.dir)
    await decision2Settled
    expect(fx.plans.snapshot(fx.dir).autopilot?.status).toBe('running')

    const committedBeforeLateResolve = readAuto(fx)
    expect(committedBeforeLateResolve.shift?.sessionId).toBe('s-2')
    expect(committedBeforeLateResolve.shift?.inFlight).toBeNull()
    expect(committedBeforeLateResolve.lastShiftNote?.text).toBe('Committed Decision 2 note')

    // Now release Decision #1's delayed post-call accountSnapshot callback and await its decision-settled event.
    const decision1Settled = new Promise<void>((r) => fx.plans.once('decision-settled', () => r()))
    postSnap1Gate.resolve({ accountId: 'acc-1', switchedAt: 100, reliable: true })
    await decision1Settled

    // Replacement Decision #2's committed session and shiftNote MUST remain intact!
    const afterLateResolve = readAuto(fx)
    expect(afterLateResolve.shift?.sessionId).toBe('s-2')
    expect(afterLateResolve.shift?.inFlight).toBeNull()
    expect(afterLateResolve.lastShiftNote?.text).toBe('Committed Decision 2 note')
    expect(afterLateResolve.lastShiftNote?.endedReason).toBeNull()

    // Release task one and verify task two resumes s-2 cleanly.
    fx.holdImplement = null
    implHold.resolve()
    await until(() => attentionOf(fx)?.kind === 'finished')
    expect(fx.orchestratorPrompts[2].resumeSessionId).toBe('s-2')
  })

  it('preserves in_flight_recovery resetReason on journal metadata when recovery happens during the first bootstrap before any lastShiftNote exists', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      orchestrator: { persistent: true },
      tasks: [{ id: 'one', title: 'First', machine: 'feature' }]
    })

    // Seed a crashed first bootstrap turn (shift #1, inFlight set, sessionId: null, NO lastShiftNote, unreviewed: 2).
    const planDir = join(fx.dir, '.aide', 'plans', 'p')
    mkdirSync(planDir, { recursive: true })
    writeFileSync(autoPath(fx), JSON.stringify({
      planId: 'p',
      status: 'deciding',
      task: null,
      runId: null,
      lastCommits: {},
      unreviewed: 2,
      attention: null,
      pending: null,
      decisions: 1,
      lastEventId: 0,
      shift: {
        shiftId: 1,
        sessionId: null,
        cli: 'claude-code',
        model: null,
        effort: null,
        accountId: null,
        accountSwitchAt: null,
        planRevision: fx.file().revision,
        configHash: orchestratorConfigHash(fx.file().orchestrator!),
        specHash: null,
        phase: null,
        turns: 1,
        startedAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        inFlight: { decision: 1, startedAt: new Date().toISOString() }
      },
      lastShiftNote: null,
      updatedAt: new Date().toISOString()
    }, null, 2))

    fx.decide = () => pNext('Recovered first task note')
    fx.plans.recover(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    expect(fx.orchestratorPrompts).toHaveLength(1)
    expect(fx.orchestratorPrompts[0].resumeSessionId).toBeUndefined()
    expect(decisionsOf(fx)[0]).toMatchObject({
      shiftId: 2,
      turn: 1,
      resumed: false,
      resetReason: 'in_flight_recovery'
    })
    // Recovery never reset unreviewed (2 before + 1 finished task = 3).
    expect(readAuto(fx).unreviewed).toBe(3)
  })
})

describe('rolling-horizon milestones', () => {
  const pNext = (shiftNote = 'Shift note', extra: Partial<OrchestratorDecision> = {}): Partial<HeadlessResult> => ({
    structured: { verdict: 'next', reason: 'fine', proposal: '', handoff: '', params: { taskSpec: 'do it', scope: null }, shiftNote, ...extra }
  })

  it('holds immediately with kind "milestone" without calling the Orchestrator when a milestone becomes next', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      tasks: [
        { id: 'one', title: 'First concrete task', machine: 'feature' },
        { id: 'slice-2', title: 'Second vertical slice', after: ['one'], milestone: true }
      ]
    })

    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'milestone')

    // Orchestrator was called only for "one", never for "slice-2".
    expect(fx.orchestratorPrompts).toHaveLength(1)
    expect(fx.orchestratorPrompts[0].prompt).toContain('[◇] slice-2: Second vertical slice [milestone] after one')
    const attn = fx.plans.snapshot(fx.dir).autopilot?.attention
    expect(attn).toMatchObject({ kind: 'milestone', task: 'slice-2' })
    expect(attn?.reason).toContain('slice-2')
    expect(attn?.reason).toContain('split')

    // Also holds immediately without calling the Orchestrator when the very first task is a milestone.
    const fx2 = fixture()
    approvedPlan(fx2, {
      tasks: [{ id: 'm1', title: 'First slice', milestone: true }]
    })
    await fx2.plans.run(fx2.dir)
    await until(() => attentionOf(fx2)?.kind === 'milestone')
    expect(fx2.orchestratorPrompts).toHaveLength(0)
    expect(fx2.plans.snapshot(fx2.dir).autopilot?.attention).toMatchObject({ kind: 'milestone', task: 'm1' })
  })

  it('gives milestone attention precedence over review_due, while keeping checkpoint first', async () => {
    // When maxUnreviewed === 1 and the next task is a milestone, afterStep lets decide() hold with 'milestone'.
    const fx = fixture()
    approvedPlan(fx, {
      orchestrator: { maxUnreviewed: 1 },
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'slice-2', title: 'Slice 2', after: ['one'], milestone: true }
      ]
    })
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'milestone')
    expect(fx.orchestratorPrompts).toHaveLength(1)
    expect(fx.plans.snapshot(fx.dir).autopilot?.attention).toMatchObject({ kind: 'milestone', task: 'slice-2' })

    // Explicit checkpoint: true on the finished task still triggers 'checkpoint' before 'milestone'.
    const fxCp = fixture()
    approvedPlan(fxCp, {
      orchestrator: { maxUnreviewed: 1 },
      tasks: [
        { id: 'one', title: 'First', machine: 'feature', checkpoint: true },
        { id: 'slice-2', title: 'Slice 2', after: ['one'], milestone: true }
      ]
    })
    await fxCp.plans.run(fxCp.dir)
    await until(() => attentionOf(fxCp)?.kind === 'checkpoint')
    expect(fxCp.plans.snapshot(fxCp.dir).autopilot?.attention).toMatchObject({ kind: 'checkpoint', task: 'one' })

    // Continuing after checkpoint reaches the milestone immediately without calling the Orchestrator.
    await fxCp.plans.run(fxCp.dir)
    await until(() => attentionOf(fxCp)?.kind === 'milestone')
    expect(fxCp.orchestratorPrompts).toHaveLength(1)
    expect(fxCp.plans.snapshot(fxCp.dir).autopilot?.attention).toMatchObject({ kind: 'milestone', task: 'slice-2' })
  })

  it('refuses linking a manual pipeline run to a milestone task', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'slice-2', title: 'Slice 2', after: ['one'], milestone: true }
      ]
    })

    await expect(
      fx.manager.start(fx.dir, 'feature', { taskSpec: 'manual' }, { planTask: { plan: 'p', task: 'slice-2' } })
    ).rejects.toThrow(/milestone.*split/i)
  })

  it('reports milestones in list(), status(), tickLine(), and compactPlanStateSection() while preserving legacy output without milestones', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      orchestrator: { persistent: true },
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] },
        { id: 'slice-2', title: 'Slice 2', after: ['two'], milestone: true }
      ]
    })
    fx.decide = () => pNext('Observed slice 1')

    expect(fx.plans.list(fx.dir)[0]).toMatchObject({ id: 'p', done: 0, total: 2, milestones: 1 })
    expect(fx.plans.status(fx.dir, 'p')).toMatchObject({ done: 0, total: 2, milestones: 1, next: 'one' })
    expect(fx.plans.tickLine(fx.dir)).toBe('Plan p 0/2 (+1 slice)')

    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'milestone')

    // Turn 2 was a resumed persistent prompt using compactPlanStateSection() with formatPlanProgress().
    expect(fx.orchestratorPrompts).toHaveLength(2)
    expect(fx.orchestratorPrompts[1].resumeSessionId).toBeDefined()
    expect(fx.orchestratorPrompts[1].prompt).toContain('progress: 1/2 (+1 slice)')
    expect(fx.orchestratorPrompts[1].prompt).toContain('[◇] slice-2: Slice 2 [milestone] after two')

    // Holding on milestone reset the persistent shift with endedReason 'milestone' while keeping lastShiftNote.
    const heldAuto = fx.plans.snapshot(fx.dir).autopilot!
    expect(heldAuto.shift?.sessionId).toBeNull()
    expect(heldAuto.shift?.endedReason).toBe('milestone')
    expect(heldAuto.lastShiftNote?.text).toBe('Observed slice 1')
    expect(heldAuto.lastShiftNote?.endedReason).toBe('milestone')

    // Expand milestone with split and continue: fresh shift records resetReason 'milestone' and finishes.
    const rev = fx.file().revision
    fx.plans.edit(fx.dir, 'p', rev, [{
      op: 'split',
      id: 'slice-2',
      into: [{ id: 's2-a', title: 'Slice 2 Task A', machine: 'feature' }]
    }])
    expect(fx.plans.tickLine(fx.dir)).toBe('Plan p 2/3')
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    expect(fx.orchestratorPrompts).toHaveLength(3)
    expect(fx.orchestratorPrompts[2].resumeSessionId).toBeUndefined()
    const decisions = fx.plans.snapshot(fx.dir).journal.filter((e): e is Extract<JournalEntry, { kind: 'decision' }> => e.kind === 'decision')
    expect(decisions[2]).toMatchObject({ shiftId: 2, turn: 1, resumed: false, resetReason: 'milestone' })
  })

  it('includes milestone and structural-mismatch tail-regeneration guidance in ORCHESTRATOR_ROLE and PERSISTENT_ORCHESTRATOR_ROLE', () => {
    for (const role of [ORCHESTRATOR_ROLE, PERSISTENT_ORCHESTRATOR_ROLE]) {
      expect(role).toContain('[milestone]')
      expect(role).toMatch(/unexpanded future slices/i)
      expect(role).toMatch(/structural mismatch/i)
      expect(role).toMatch(/ground truth/i)
      expect(role).toMatch(/regenerat/i)
      expect(role).toMatch(/silently omitted|stubbed/i)
    }
  })

  it('surfaces milestone spec, acceptance, and open follow-ups in milestone hold, echoes replacedAcceptance on edit, and reminds on finish', async () => {
    const fx = fixture()
    approvedPlan(fx, {
      spec: 'docs/car-spec.md',
      tasks: [
        { id: 'chassis', title: 'Build chassis', machine: 'feature' },
        {
          id: 'cabin',
          title: 'Cabin slice',
          after: ['chassis'],
          spec: 'docs/car-spec.md#cabin',
          acceptance: ['Driver can sit comfortably', 'Seatbelts latch'],
          milestone: true
        }
      ]
    })

    // Seed 6 open follow-ups on disk to verify inline summary + "+1 more" truncation.
    const seeded = fx.file()
    seeded.followups = Array.from({ length: 6 }, (_, i) => ({
      id: `f${i + 1}`,
      text: `Finding ${i + 1}`,
      from: 'chassis',
      at: '2026-12-22T00:00:00.000Z'
    }))
    writeFileSync(join(fx.dir, 'aide', 'plans', 'p.json'), JSON.stringify(seeded, null, 2) + '\n')

    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'milestone')

    const milestoneAttn = fx.plans.snapshot(fx.dir).autopilot?.attention
    expect(milestoneAttn?.kind).toBe('milestone')
    expect(milestoneAttn?.reason).toContain('Spec: docs/car-spec.md#cabin (plan spec: docs/car-spec.md).')
    expect(milestoneAttn?.reason).toContain('Acceptance to preserve across split: Driver can sit comfortably; Seatbelts latch.')
    expect(milestoneAttn?.reason).toContain('Open follow-ups to triage (6):')
    expect(milestoneAttn?.reason).toContain('f1 (chassis): Finding 1')
    expect(milestoneAttn?.reason).toContain('(+1 more)')

    // Splitting without child acceptance surfaces both replacedAcceptance and warnings.
    const splitRes = fx.plans.edit(fx.dir, 'p', fx.file().revision, [{
      op: 'split',
      id: 'cabin',
      into: [{ id: 'seats', title: 'Install seats', machine: 'feature' }]
    }])
    expect(splitRes.replacedAcceptance).toEqual([{ id: 'cabin', acceptance: ['Driver can sit comfortably', 'Seatbelts latch'] }])
    expect(splitRes.warnings).toHaveLength(1)
    expect(splitRes.changed[0].spec).toBe('docs/car-spec.md#cabin')

    // Ordinary non-split edit omits replacedAcceptance and warnings.
    const updateRes = fx.plans.edit(fx.dir, 'p', fx.file().revision, [{
      op: 'update',
      id: 'seats',
      fields: { acceptance: ['Driver can sit comfortably', 'Seatbelts latch'] }
    }])
    expect(updateRes.replacedAcceptance).toBeUndefined()
    expect(updateRes.warnings).toBeUndefined()

    // Finishing with open follow-ups and a plan spec surfaces both in the finished attention reason.
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'finished')

    const finishAttn = fx.plans.snapshot(fx.dir).autopilot?.attention
    expect(finishAttn?.reason).toContain('Every task of the plan is done or dropped.')
    expect(finishAttn?.reason).toContain('6 open follow-ups remain untriaged.')
    expect(finishAttn?.reason).toContain('Verify end-to-end coverage against docs/car-spec.md')
  })
})

describe('PlanService orchestrator model allowlist enforcement (REQ-7)', () => {
  it('enforces allowlists in create(), edit(), and run() across allowed, disallowed, default-only, unrestricted, omitted, and OpenCode #variant models', async () => {
    const configs: Record<string, CliModelSharingConfig> = {
      'claude-code': { restrictModels: true, allowedModels: ['sonnet'], autoCheckModels: false },
      codex: { restrictModels: true, allowedModels: [], autoCheckModels: false },
      'open-code': { restrictModels: true, allowedModels: ['opencode/hy4-flash-free'], autoCheckModels: false },
      devin: { restrictModels: false, allowedModels: [], autoCheckModels: false }
    }
    const fx = fixture({
      headlessClis: ['claude-code', 'codex', 'open-code', 'devin'],
      checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, configs[cli])
    })

    // create() rejects disallowed model and default-only explicit model without writing plan to disk.
    expect(() => fx.plans.create(fx.dir, {
      id: 'bad-create',
      title: 'Bad',
      orchestrator: { cli: 'claude-code', model: 'opus', prompt: 'check' },
      tasks: [{ id: 't1', title: 'T1', machine: 'feature' }]
    })).toThrow(/Model "opus" is not allowed for CLI "claude-code"/)
    expect(existsSync(join(fx.dir, 'aide', 'plans', 'bad-create.json'))).toBe(false)

    expect(() => fx.plans.create(fx.dir, {
      id: 'bad-default-only',
      title: 'Bad default only',
      orchestrator: { cli: 'codex', model: 'gpt-5', prompt: 'check' },
      tasks: [{ id: 't1', title: 'T1', machine: 'feature' }]
    })).toThrow(/restricted to its default model only/)

    // create() allows: allowed model, omitted model on default-only CLI, OpenCode #variant, and unrestricted CLI.
    expect(fx.plans.create(fx.dir, {
      id: 'ok-default-only',
      title: 'Default only',
      orchestrator: { cli: 'codex', prompt: 'check' },
      tasks: [{ id: 't1', title: 'T1', machine: 'feature' }]
    }).id).toBe('ok-default-only')

    expect(fx.plans.create(fx.dir, {
      id: 'ok-variant',
      title: 'OpenCode variant',
      orchestrator: { cli: 'open-code', model: 'opencode/hy4-flash-free#high', prompt: 'check' },
      tasks: [{ id: 't1', title: 'T1', machine: 'feature' }]
    }).id).toBe('ok-variant')

    expect(fx.plans.create(fx.dir, {
      id: 'ok-unrestricted',
      title: 'Unrestricted',
      orchestrator: { cli: 'devin', model: 'any-model', prompt: 'check' },
      tasks: [{ id: 't1', title: 'T1', machine: 'feature' }]
    }).id).toBe('ok-unrestricted')

    approvedPlan(fx, { orchestrator: { cli: 'claude-code', model: 'sonnet', prompt: 'check' } })

    // edit() rejects disallowed model and leaves plan untouched on disk.
    const revBefore = fx.file().revision
    expect(() => fx.plans.edit(fx.dir, 'p', revBefore, [{
      op: 'set',
      orchestrator: { cli: 'claude-code', model: 'opus', prompt: 'check' }
    }])).toThrow(/Model "opus" is not allowed for CLI "claude-code"/)
    expect(fx.file().revision).toBe(revBefore)
    expect(fx.file().orchestrator?.model).toBe('sonnet')

    // edit() accepts OpenCode #variant and omitted model.
    const edited = fx.plans.edit(fx.dir, 'p', revBefore, [{
      op: 'set',
      orchestrator: { cli: 'open-code', model: 'opencode/hy4-flash-free#low', prompt: 'check' }
    }])
    expect(edited.revision).toBe(revBefore + 1)

    // run() rejects if allowlist is tightened after creation/edit (clear English error, no CLI call).
    configs['open-code'] = { restrictModels: true, allowedModels: [], autoCheckModels: false }
    await expect(fx.plans.run(fx.dir)).rejects.toThrow(/restricted to its default model only/)
    expect(fx.orchestratorPrompts).toHaveLength(0)
  })

  it('holds in decide() and forwards in answerEscalation() when the allowlist is tightened mid-plan', async () => {
    const configs: Record<string, CliModelSharingConfig> = {
      'claude-code': { restrictModels: true, allowedModels: ['sonnet'], autoCheckModels: false }
    }
    const fx = fixture({
      headlessClis: ['claude-code'],
      checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, configs[cli])
    })

    // 1. Mid-plan tightening between task 1 and task 2 -> decide() holds with orchestrator_failed without calling CLI.
    approvedPlan(fx, {
      orchestrator: { cli: 'claude-code', model: 'sonnet', prompt: 'check' },
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })
    fx.implement = () => {
      // Tighten allowlist while task 1 is executing so the next decide() sees a disallowed model.
      configs['claude-code'] = { restrictModels: true, allowedModels: [], autoCheckModels: false }
      return { structured: { status: 'done', summary: 'did one', docsChanged: [], pipelineIssues: [] } }
    }
    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')
    expect(attentionOf(fx)?.reason).toContain('Model "sonnet" is not allowed for CLI "claude-code"')
    // Only the initial decision for task 1 invoked the CLI; task 2's decision was blocked before startAgent.
    expect(fx.orchestratorPrompts).toHaveLength(1)

    // 2. Mid-run tightening before an escalation -> answerEscalation() forwards the escalation without calling CLI.
    configs['claude-code'] = { restrictModels: true, allowedModels: ['sonnet'], autoCheckModels: false }
    const fx2 = fixture({
      headlessClis: ['claude-code'],
      checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, configs[cli])
    })
    approvedPlan(fx2, {
      orchestrator: { cli: 'claude-code', model: 'sonnet', prompt: 'check', escalations: ['step'] },
      tasks: [{ id: 'one', title: 'First', machine: 'guarded' }]
    })
    fx2.implement = () => {
      configs['claude-code'] = { restrictModels: true, allowedModels: [], autoCheckModels: false }
      return { structured: { status: 'plan_wrong', summary: 'need decision', docsChanged: [], pipelineIssues: [] } }
    }
    await fx2.plans.run(fx2.dir)
    await until(() => {
      const esc = fx2.manager.activeRun(fx2.dir)?.state.escalations[0]
      return esc?.orchestrator?.status === 'failed'
    })
    const esc = fx2.manager.activeRun(fx2.dir)!.state.escalations[0]
    expect(esc.orchestrator?.status).toBe('failed')
    expect(esc.orchestrator?.reason).toContain('Model "sonnet" is not allowed for CLI "claude-code"')
    // Escalation was forwarded to the Strategist event feed and no second CLI call was made.
    const forwarded = pipelineEvents.since(fx2.dir, null, 0).filter((e) => e.type === 'escalation' && e.data.quiet !== true)
    expect(forwarded.length).toBeGreaterThanOrEqual(1)
    expect(fx2.orchestratorPrompts).toHaveLength(1)
    await fx2.manager.abandon(fx2.dir, 'cleanup')
  })

  it('aborts startFreshFallbackShift() when the allowlist disallows the reloaded orchestrator model', async () => {
    const configs: Record<string, CliModelSharingConfig> = {
      'claude-code': { restrictModels: true, allowedModels: ['sonnet'], autoCheckModels: false }
    }
    const fx = fixture({
      headlessClis: ['claude-code'],
      checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, configs[cli])
    })
    approvedPlan(fx, {
      orchestrator: { cli: 'claude-code', model: 'sonnet', prompt: 'check', persistent: true },
      tasks: [
        { id: 'one', title: 'First', machine: 'feature' },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })

    let orchCalls = 0
    fx.decide = (req) => {
      orchCalls += 1
      if (orchCalls === 1) {
        return { structured: { verdict: 'next', reason: 'ok', proposal: '', handoff: '', params: { taskSpec: 'one', scope: null }, shiftNote: 'shift 1' } }
      }
      // On turn 2 (resumed session), tighten the allowlist and fail the resumed call so startFreshFallbackShift() triggers.
      expect(req.resumeSessionId).toBeDefined()
      configs['claude-code'] = { restrictModels: true, allowedModels: [], autoCheckModels: false }
      return { ok: false, error: { code: 'failed', message: 'session expired' } }
    }

    await fx.plans.run(fx.dir)
    await until(() => attentionOf(fx)?.kind === 'orchestrator_failed')
    expect(attentionOf(fx)?.reason).toContain('Model "sonnet" is not allowed for CLI "claude-code"')
    // Only turn 1 + failed resumed turn 2 ran; the fresh fallback shift aborted before spawning a 3rd CLI call.
    expect(fx.orchestratorPrompts).toHaveLength(2)
  })
})

describe('Orchestrator loop-limit visibility & contradiction detection', () => {
  const MULTI_REVIEW_LOOP: MachineDefinition = {
    id: 'multi-review-loop',
    name: 'Multi Review Loop',
    description: 'Implements, runs checks, and runs two sequential reviewers',
    engineVersion: ENGINE_VERSION,
    params: { taskSpec: { type: 'string', description: 'What to do' }, scope: { type: 'string[]', required: false } },
    defaults: { cli: 'claude-code' },
    steps: [
      {
        type: 'loop',
        id: 'build',
        name: 'Implement and review',
        maxIterations: 2,
        steps: [
          { type: 'agent', id: 'implement', role: 'roles/implementer.md', summary: 'Implements', output: 'implementerReport', task: '{{params.taskSpec}}' },
          { type: 'check', id: 'checks', command: 'npm test', summary: 'Checks' },
          { type: 'agent', id: 'review_neon', role: 'roles/implementer.md', summary: 'Neon review', output: 'reviewVerdict', repeatIf: "outputs.review_neon.verdict != 'accept'" },
          { type: 'agent', id: 'review_opus', role: 'roles/implementer.md', summary: 'Opus review', output: 'reviewVerdict', repeatIf: "outputs.review_opus.verdict != 'accept'" }
        ]
      },
      { type: 'commit', id: 'commit', review: 'algorithmic', prep: { type: 'agent', id: 'prep', role: 'roles/implementer.md', summary: 'Prepares', output: 'commitPrep', session: 'new' } }
    ]
  } as unknown as MachineDefinition

  interface LoopFixture {
    dir: string
    manager: PipelineManager
    plans: PlanService
    orchestratorPrompts: AgentRequest[]
    changedFiles: string[]
    decide: (request: AgentRequest) => Partial<HeadlessResult>
    stepAgent: (request: AgentRequest) => Partial<HeadlessResult>
  }

  function loopFixture(): LoopFixture {
    const dir = join(root, `loop-${++counter}`)
    mkdirSync(join(dir, 'aide', 'pipelines', 'roles'), { recursive: true })
    writeFileSync(join(dir, 'aide', 'pipelines', 'multi-review-loop.json'), JSON.stringify(MULTI_REVIEW_LOOP))
    writeFileSync(join(dir, 'aide', 'pipelines', 'guarded.json'), JSON.stringify(GUARDED))
    writeFileSync(join(dir, 'aide', 'pipelines', 'feature.json'), JSON.stringify(MACHINE))
    writeFileSync(join(dir, 'aide', 'pipelines', 'roles', 'implementer.md'), 'role')

    const lfx: LoopFixture = {
      dir,
      orchestratorPrompts: [],
      changedFiles: ['src/in-scope.ts', 'src/out-of-scope.ts', 'aide/plans/p.json'],
      decide: () => next(),
      stepAgent: () => ({ structured: { status: 'done', summary: 'did it', docsChanged: [], pipelineIssues: [] } })
    } as unknown as LoopFixture

    let sessions = 0
    const env: ManagerEnvironment = {
      runsRoot: (p) => join(p, '.aide', 'runs'),
      libraryDirs: (p) => [{ dir: join(p, 'aide', 'pipelines'), source: 'shared' }],
      headlessClis: () => ['claude-code'],
      deps: () => ({
        startAgent: (request) => {
          const sessionId = request.resumeSessionId ?? `ls-${++sessions}`
          let partial: Partial<HeadlessResult>
          if (request.label.includes('plan-orchestrator')) {
            lfx.orchestratorPrompts.push(request)
            partial = lfx.decide(request)
          } else if (request.label.endsWith(':prep')) {
            partial = { structured: { commitMessage: 'Done\n\nCo-Authored-By: AIDE <aide@basov.link>', excluded: [], pipelineIssues: [] } }
          } else {
            partial = lfx.stepAgent(request)
          }
          return {
            result: Promise.resolve({ ok: true, sessionId, structured: null, finalText: null, costUsd: 0.01, warnings: [], error: null, ...partial }),
            cancel: async () => {}
          }
        },
        runCheck: (options) => {
          options.onOutput('checks ok\n')
          return {
            pid: 1,
            done: Promise.resolve({ exitCode: 0, signal: null, timedOut: false, cancelled: false, spawnError: null, stdoutTail: 'checks ok', stderrTail: '' }),
            cancel: async () => {}
          }
        },
        git: {
          workingDiff: async () => '+diff',
          stagedDiff: async () => '+diff',
          status: async () => lfx.changedFiles.map((path) => ({ path, kind: 'modified' as const, staged: true, unstaged: false })),
          stagedRecordPaths: async () => [],
          headSha: async () => 'head0',
          commitIndex: async (_cwd, message) => ({ sha: 'sha1', files: ['src/in-scope.ts'], message })
        }
      })
    }

    lfx.manager = new PipelineManager(env)
    lfx.plans = new PlanService(lfx.manager, {
      userDir: (p) => join(p, '.aide', 'plans'),
      headSha: async () => 'head0',
      commitsSince: async () => []
    })
    return lfx
  }

  const isEscalationReq = (request: AgentRequest): boolean => JSON.stringify(request.outputSchema ?? {}).includes('"escalate"')

  it('stateless limit escalation includes full loop iteration history, convergence/divergence signals, scope drift, 800-char retry text, LIMIT_ESCALATION_GUIDANCE, and keeps MAX_ORCHESTRATOR_ANSWERS_PER_STEP = 3', async () => {
    expect(MAX_ORCHESTRATOR_ANSWERS_PER_STEP).toBe(3)
    const lfx = loopFixture()
    lfx.plans.create(lfx.dir, {
      id: 'p',
      title: 'P',
      orchestrator: { cli: 'claude-code', prompt: 'CHECK-LIMIT', escalations: ['limit'] },
      tasks: [{ id: 'one', title: 'First', machine: 'multi-review-loop', params: { scope: ['src/in-scope.ts'] }, acceptance: ['works'] }]
    })
    lfx.plans.activate(lfx.dir, 'p')

    let opusVisits = 0
    lfx.stepAgent = (req) => {
      if (req.label.endsWith(':implement')) return { structured: { status: 'done', summary: `Impl visit ${opusVisits + 1}`, docsChanged: [], pipelineIssues: [] } }
      if (req.label.endsWith(':review_neon')) return { structured: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'Neon accepts', pipelineIssues: [] } }
      if (req.label.endsWith(':review_opus')) {
        opusVisits++
        return {
          structured: {
            verdict: 'reject',
            blocking: [`Opus blocking finding #${opusVisits}: flip-flop design demand`],
            non_blocking: [],
            summary: `Opus rejects #${opusVisits}`,
            pipelineIssues: []
          }
        }
      }
      return { structured: { status: 'done', summary: 'ok', docsChanged: [], pipelineIssues: [] } }
    }

    const longRetryInstruction = 'Keep changes strictly in src/in-scope.ts; ' + 'X'.repeat(550)
    let limitAnswers = 0
    lfx.decide = (req) => {
      if (!isEscalationReq(req)) {
        return { structured: { verdict: 'next', reason: 'start', proposal: '', handoff: '', params: { taskSpec: 'Do feature' } } }
      }
      limitAnswers++
      return {
        structured: {
          verdict: 'answer',
          action: 'retry',
          text: `${longRetryInstruction} [retry ${limitAnswers}]`,
          reason: `retry ${limitAnswers}`,
          proposal: ''
        }
      }
    }

    await lfx.plans.run(lfx.dir)
    // After 3 Orchestrator limit answers, the 4th limit escalation must be passed directly to the Strategist without a 4th Orchestrator call.
    await until(() => pipelineEvents.since(lfx.dir, null, 0).some((e) => e.type === 'escalation' && e.data.quiet !== true))

    const escCalls = lfx.orchestratorPrompts.filter(isEscalationReq)
    expect(escCalls).toHaveLength(3)

    // First limit escalation (after iterations 1 and 2)
    const first = escCalls[0]
    expect(first.systemAppend).toContain(LIMIT_ESCALATION_GUIDANCE)
    expect(first.systemAppend).toContain('## Loop limit escalations')
    expect(first.systemAppend).toContain('Contradiction / flip-flop')
    expect(first.systemAppend).toContain('Complexity spiral')
    expect(first.systemAppend).toContain('Synthetic / out-of-spec edge cases')
    expect(first.systemAppend).toContain('Scope creep')
    expect(first.systemAppend).toContain('Persistent reviewer divergence')

    expect(first.prompt).toContain('## Loop iteration history')
    expect(first.prompt).toContain('### Iteration 1')
    expect(first.prompt).toContain('### Iteration 2')
    expect(first.prompt).toContain('Opus blocking finding #1: flip-flop design demand')
    expect(first.prompt).toContain('Opus blocking finding #2: flip-flop design demand')
    expect(first.prompt).toContain('## Loop convergence signals')
    expect(first.prompt).toContain('Reviewer divergence: upstream reviewer(s) (review_neon) accepted while "review_opus" rejected for 2 consecutive iterations.')
    expect(first.prompt).toContain('Scope drift: 1 changed file(s) are outside params.scope: src/out-of-scope.ts.')
    expect(first.prompt).toContain('Orchestrator answers on "build" so far: 0 / 3.')
    expect(first.prompt).toContain('## Scope & changed files')
    expect(first.prompt).toContain('params.scope: src/in-scope.ts')
    expect(first.prompt).toContain('src/out-of-scope.ts')
    expect(first.prompt).not.toContain('aide/plans/p.json')

    // Second limit escalation (after iteration 3): preserves full >300-char prior retry instruction up to 800 chars and shows 1 / 3 answers used.
    const second = escCalls[1]
    expect(second.prompt).toContain('### Iteration 3')
    expect(second.prompt).toContain(`${longRetryInstruction} [retry 1]`)
    expect(second.prompt).toContain('Orchestrator answers on "build" so far: 1 / 3.')

    // Third limit escalation shows 2 / 3 answers used, and the 4th is forwarded automatically by AIDE.
    expect(escCalls[2].prompt).toContain('Orchestrator answers on "build" so far: 2 / 3.')
    const fourthEsc = lfx.manager.activeRun(lfx.dir)!.state.escalations.at(-1)!
    expect(fourthEsc.orchestrator).toMatchObject({ status: 'escalated', reason: expect.stringContaining('answered 3 escalations') })

    await lfx.manager.abandon(lfx.dir, 'cleanup')
  })

  it('keeps non-limit escalations free of LIMIT_ESCALATION_GUIDANCE and loop history/signals, while surfacing scope when params.scope is set', async () => {
    const lfx = loopFixture()
    lfx.plans.create(lfx.dir, {
      id: 'p',
      title: 'P',
      orchestrator: { cli: 'claude-code', prompt: 'CHECK-STEP', escalations: ['step'] },
      tasks: [{ id: 'one', title: 'First', machine: 'guarded', params: { scope: ['src/in-scope.ts'] } }]
    })
    lfx.plans.activate(lfx.dir, 'p')

    let visits = 0
    lfx.stepAgent = () => ({
      structured: { status: ++visits === 1 ? 'plan_wrong' : 'done', summary: visits === 1 ? 'blocked once' : 'done', docsChanged: [], pipelineIssues: [] }
    })
    lfx.decide = (req) => isEscalationReq(req)
      ? { structured: { verdict: 'answer', action: 'retry', text: 'Proceed', reason: 'ok', proposal: '' } }
      : { structured: { verdict: 'next', reason: 'go', proposal: '', handoff: '', params: { taskSpec: 'Do it' } } }

    await lfx.plans.run(lfx.dir)
    await until(() => lfx.plans.snapshot(lfx.dir).autopilot?.attention?.kind === 'finished')

    const escCall = lfx.orchestratorPrompts.find(isEscalationReq)!
    expect(escCall.systemAppend).not.toContain('## Loop limit escalations')
    expect(escCall.prompt).not.toContain('## Loop limit escalations')
    expect(escCall.prompt).not.toContain('## Loop iteration history')
    expect(escCall.prompt).not.toContain('## Loop convergence signals')
    expect(escCall.prompt).toContain('## Scope & changed files')
    expect(escCall.prompt).toContain('src/out-of-scope.ts')
  })

  it('wires loop history, signals, scope, and LIMIT_ESCALATION_GUIDANCE into persistent resumed and bootstrap limit escalations only', async () => {
    const lfx = loopFixture()
    lfx.plans.create(lfx.dir, {
      id: 'p',
      title: 'P',
      orchestrator: { cli: 'claude-code', prompt: 'CHECK-PERSISTENT', persistent: true, escalations: ['limit'] },
      tasks: [
        { id: 'one', title: 'First', machine: 'multi-review-loop', params: { scope: ['src/in-scope.ts'] }, acceptance: ['works'] },
        { id: 'two', title: 'Second', machine: 'feature', after: ['one'] }
      ]
    })
    lfx.plans.activate(lfx.dir, 'p')

    let opusVisits = 0
    lfx.stepAgent = (req) => {
      if (req.label.endsWith(':implement')) return { structured: { status: 'done', summary: 'implemented', docsChanged: [], pipelineIssues: [] } }
      if (req.label.endsWith(':review_neon')) return { structured: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'neon ok', pipelineIssues: [] } }
      if (req.label.endsWith(':review_opus')) {
        opusVisits++
        if (opusVisits <= 2) {
          return { structured: { verdict: 'reject', blocking: [`Persistent opus issue ${opusVisits}`], non_blocking: [], summary: 'opus reject', pipelineIssues: [] } }
        }
        return { structured: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'opus accept', pipelineIssues: [] } }
      }
      return { structured: { status: 'done', summary: 'ok', docsChanged: [], pipelineIssues: [] } }
    }

    let orchCalls = 0
    lfx.decide = (req) => {
      orchCalls++
      if (!isEscalationReq(req)) {
        return { structured: { verdict: 'next', reason: 'next', proposal: '', handoff: '', params: orchCalls === 1 ? { taskSpec: 'Task 1' } : { taskSpec: 'Task 2', scope: null }, shiftNote: `note ${orchCalls}` } }
      }
      return { structured: { verdict: 'answer', action: 'retry', text: 'Fix opus issue within src/in-scope.ts', reason: 'narrow fix', proposal: '', shiftNote: 'handled limit' } }
    }

    await lfx.plans.run(lfx.dir)
    await until(() => lfx.plans.snapshot(lfx.dir).autopilot?.attention?.kind === 'finished')

    expect(lfx.orchestratorPrompts).toHaveLength(3)
    const [turn1, turn2LimitResumed, turn3Next] = lfx.orchestratorPrompts

    // Turn 1 (between-task bootstrap): no limit guidance or loop history.
    expect(turn1.resumeSessionId).toBeUndefined()
    expect(turn1.systemAppend).not.toContain('## Loop limit escalations')
    expect(turn1.prompt).not.toContain('## Loop iteration history')

    // Turn 2 (resumed persistent limit escalation): includes history, signals, scope, and LIMIT_ESCALATION_GUIDANCE.
    expect(turn2LimitResumed.resumeSessionId).toBeDefined()
    expect(turn2LimitResumed.systemAppend).toContain(PERSISTENT_ORCHESTRATOR_ROLE)
    expect(turn2LimitResumed.systemAppend).toContain(LIMIT_ESCALATION_GUIDANCE)
    expect(turn2LimitResumed.prompt).toContain('## Loop iteration history')
    expect(turn2LimitResumed.prompt).toContain('Persistent opus issue 1')
    expect(turn2LimitResumed.prompt).toContain('Persistent opus issue 2')
    expect(turn2LimitResumed.prompt).toContain('## Loop convergence signals')
    expect(turn2LimitResumed.prompt).toContain('Reviewer divergence: upstream reviewer(s) (review_neon) accepted while "review_opus" rejected for 2 consecutive iterations.')
    expect(turn2LimitResumed.prompt).toContain('## Scope & changed files')
    expect(turn2LimitResumed.prompt).toContain(LIMIT_ESCALATION_GUIDANCE)

    // Turn 3 (resumed between-task decision): no limit guidance or loop history carried over.
    expect(turn3Next.resumeSessionId).toBe(turn2LimitResumed.resumeSessionId)
    expect(turn3Next.systemAppend).not.toContain('## Loop limit escalations')
    expect(turn3Next.prompt).not.toContain('## Loop limit escalations')
    expect(turn3Next.prompt).not.toContain('## Loop iteration history')
    expect(turn3Next.prompt).not.toContain('## Loop convergence signals')

    // Now test persistent BOOTSTRAP on a limit escalation (maxTurns: 1 forces fresh shift bootstrap on turn 2).
    const boot = loopFixture()
    boot.plans.create(boot.dir, {
      id: 'p',
      title: 'P',
      orchestrator: { cli: 'claude-code', prompt: 'CHECK-BOOT', persistent: true, maxTurns: 1, escalations: ['limit'] },
      tasks: [{ id: 'one', title: 'First', machine: 'multi-review-loop', params: { scope: ['src/in-scope.ts'] } }]
    })
    boot.plans.activate(boot.dir, 'p')
    let bootOpus = 0
    boot.stepAgent = (req) => {
      if (req.label.endsWith(':implement')) return { structured: { status: 'done', summary: 'impl', docsChanged: [], pipelineIssues: [] } }
      if (req.label.endsWith(':review_neon')) return { structured: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'neon ok', pipelineIssues: [] } }
      if (req.label.endsWith(':review_opus')) {
        bootOpus++
        return { structured: { verdict: 'reject', blocking: [`Bootstrap blocking #${bootOpus}`], non_blocking: [], summary: 'reject', pipelineIssues: [] } }
      }
      return { structured: { status: 'done', summary: 'ok', docsChanged: [], pipelineIssues: [] } }
    }
    boot.decide = (req) => isEscalationReq(req)
      ? { structured: { verdict: 'escalate', action: null, text: '', reason: 'divergent reviewer', proposal: 'stop and adjust spec', shiftNote: 'escalated' } }
      : { structured: { verdict: 'next', reason: 'go', proposal: '', handoff: '', params: { taskSpec: 'Task 1' }, shiftNote: 'started' } }

    await boot.plans.run(boot.dir)
    await until(() => pipelineEvents.since(boot.dir, null, 0).some((e) => e.type === 'escalation' && e.data.quiet !== true))

    const bootLimitCall = boot.orchestratorPrompts.find(isEscalationReq)!
    expect(bootLimitCall.resumeSessionId).toBeUndefined() // fresh bootstrap shift due to maxTurns: 1
    expect(bootLimitCall.systemAppend).toContain(PERSISTENT_ORCHESTRATOR_ROLE)
    expect(bootLimitCall.systemAppend).toContain(LIMIT_ESCALATION_GUIDANCE)
    expect(bootLimitCall.prompt).toContain('# Turn 1: Escalation inside task "one"')
    expect(bootLimitCall.prompt).toContain('## Loop iteration history')
    expect(bootLimitCall.prompt).toContain('Bootstrap blocking #1')
    expect(bootLimitCall.prompt).toContain('Bootstrap blocking #2')
    expect(bootLimitCall.prompt).toContain('## Loop convergence signals')
    expect(bootLimitCall.prompt).toContain('## Scope & changed files')
    await boot.manager.abandon(boot.dir, 'cleanup')
  })
})
