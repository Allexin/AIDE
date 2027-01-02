import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import * as diagnostics from '../../diagnostics'
import { PipelineManager, type ManagerEnvironment } from '../manager'
import { PipelineRun, type AgentRequest, type EngineDeps } from '../engine/runner'
import { RunStore } from '../engine/runStore'
import { strictSchemaProblems } from '../engine/schema'
import { ENGINE_VERSION } from '../engine/compat'
import { parsePorcelain } from '../git'
import type { MachineDefinition, NodeVisit, RunState } from '../engine/types'
import type { HeadlessResult } from '../headless/types'
import type { CuratorOutput } from '../../../shared/pipelineMemory'
import { MemoryStore } from './memoryStore'
import { checkModelAllowed, type CliModelSharingConfig } from '../../models/modelAllowlist'
import {
  CURATOR_OUTPUT_SCHEMA,
  MAX_CURATOR_TIMEOUT_MS,
  MIN_CURATOR_TIMEOUT_MS,
  PipelineCurator,
  assessConfirmedPassingFix,
  buildFrictionContext,
  detectFriction,
  isCuratorEnabledForMachine,
  resolveCuratorConfig,
  validateCuratorOutput
} from './curator'

const root = mkdtempSync(join(tmpdir(), 'aide-curator-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let seq = 0
function makeDir(prefix: string): string {
  const dir = join(root, `${prefix}-${++seq}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function baseMachine(overrides: Partial<MachineDefinition> = {}): MachineDefinition {
  return {
    id: 'code-feature',
    name: 'Code feature',
    description: 'Implement and review a feature',
    engineVersion: ENGINE_VERSION,
    defaults: { cli: 'codex' },
    params: {
      taskSpec: { type: 'string' }
    },
    steps: [
      {
        type: 'loop',
        id: 'build',
        maxIterations: 3,
        steps: [
          {
            type: 'agent',
            id: 'implement',
            summary: 'Implements the task',
            role: 'roles/implementer.md',
            output: 'implementerReport',
            escalateIf: "outputs.implement.status != 'done'"
          },
          {
            type: 'check',
            id: 'checks',
            command: 'npm test'
          },
          {
            type: 'agent',
            id: 'review',
            summary: 'Reviews the diff',
            role: 'roles/reviewer.md',
            output: 'reviewVerdict',
            repeatIf: "outputs.review.verdict != 'accept'"
          }
        ]
      }
    ],
    ...overrides
  }
}

function optInMachine(overrides: Partial<MachineDefinition> = {}): MachineDefinition {
  return baseMachine({ lessons: true, ...overrides })
}

function nestedLoopsMachine(overrides: Partial<MachineDefinition> = {}): MachineDefinition {
  return {
    id: 'nested-feature',
    name: 'Nested loops feature',
    description: 'Outer integration loop around inner build loop',
    engineVersion: ENGINE_VERSION,
    defaults: { cli: 'codex' },
    params: { taskSpec: { type: 'string' } },
    steps: [
      {
        type: 'loop',
        id: 'outer',
        maxIterations: 3,
        steps: [
          {
            type: 'loop',
            id: 'inner',
            maxIterations: 3,
            steps: [
              { type: 'agent', id: 'implement', summary: 'Implements the task', role: 'roles/implementer.md', output: 'implementerReport' },
              { type: 'check', id: 'unit', command: 'npm test' }
            ]
          },
          {
            type: 'agent',
            id: 'integrate',
            summary: 'Reviews integration',
            role: 'roles/reviewer.md',
            output: 'reviewVerdict',
            repeatIf: "outputs.integrate.verdict != 'accept'",
            repeatLoop: 'outer'
          }
        ]
      }
    ],
    ...overrides
  }
}

function makeVisit(node: string, visit: number, outcome: NodeVisit['outcome'] = 'ok', offsetSec = 0): NodeVisit {
  const start = new Date(Date.parse('2026-12-21T12:00:00.000Z') + offsetSec * 1000).toISOString()
  const finish = new Date(Date.parse('2026-12-21T12:00:05.000Z') + offsetSec * 1000).toISOString()
  return {
    node,
    visit,
    outcome,
    startedAt: start,
    finishedAt: finish,
    sessionId: null,
    costUsd: 0.01,
    error: null
  }
}

function createStoredRun(
  projectPath: string,
  runId: string,
  machine: MachineDefinition,
  stateOverrides: Partial<RunState>,
  visitOutputs: Array<{ node: string; visit: number; output: unknown }> = []
): { store: RunStore; state: RunState } {
  const store = new RunStore(join(projectPath, '.aide', 'runs'))
  const state: RunState = {
    runId,
    machineId: machine.id,
    projectPath,
    actors: 2,
    status: 'finished',
    current: null,
    visits: {},
    iterations: {},
    bonus: {},
    feedback: {},
    iterationStart: {},
    amendments: [],
    outputs: {},
    history: [],
    escalations: [],
    sessions: {},
    startCommit: 'base',
    startCommits: { root: 'base' },
    result: 'success',
    startedAt: '2026-12-21T12:00:00.000Z',
    updatedAt: '2026-12-21T12:05:00.000Z',
    finishedAt: '2026-12-21T12:05:00.000Z',
    ...stateOverrides
  }
  store.create(state, { machine, machineDir: join(projectPath, 'aide', 'pipelines') }, { taskSpec: 'Do X' })
  for (const item of visitOutputs) {
    store.writeOutput(runId, item.node, item.visit, item.output)
  }
  return { store, state }
}

function lessonOutput(overrides: Partial<CuratorOutput['lesson']> = {}): CuratorOutput {
  return {
    outcome: 'LESSON_CANDIDATE',
    lesson: {
      title: 'Keep preload interface and literal in sync',
      rule: 'When adding an IPC method in src/preload/editor.ts, update both the EditorAPI interface and the exported object literal.',
      steps: ['implement'],
      linkedFiles: ['src/preload/editor.ts'],
      reason: 'Two review passes failed because only the interface was updated.',
      ...overrides
    },
    pipelineIssue: { summary: '', suggestion: '', evidence: '' }
  }
}

function issueOutput(overrides: Partial<CuratorOutput['pipelineIssue']> = {}): CuratorOutput {
  return {
    outcome: 'PIPELINE_ISSUE',
    lesson: { title: '', rule: '', steps: [], linkedFiles: [], reason: '' },
    pipelineIssue: {
      summary: 'Check step ran stale build cache',
      suggestion: 'Pass --no-cache to the check command in code-feature.json.',
      evidence: 'checks failed twice with cached type errors before passing.',
      ...overrides
    }
  }
}

function noopOutput(): CuratorOutput {
  return {
    outcome: 'NOOP',
    lesson: { title: '', rule: '', steps: [], linkedFiles: [], reason: '' },
    pipelineIssue: { summary: '', suggestion: '', evidence: '' }
  }
}

describe('CURATOR_OUTPUT_SCHEMA & validation', () => {
  it('satisfies Codex / Claude / AGY strict JSON schema rules with zero problems', () => {
    expect(strictSchemaProblems(CURATOR_OUTPUT_SCHEMA)).toEqual([])
  })

  it('validates all three outcomes and rejects malformed or incomplete payloads', () => {
    expect(validateCuratorOutput(noopOutput())).toEqual([])
    expect(validateCuratorOutput(lessonOutput())).toEqual([])
    expect(validateCuratorOutput(issueOutput())).toEqual([])

    expect(validateCuratorOutput({ ...noopOutput(), extra: 1 })).not.toEqual([])
    expect(validateCuratorOutput({ ...noopOutput(), outcome: 'UNKNOWN' })).not.toEqual([])
    expect(validateCuratorOutput(lessonOutput({ title: '   ' }))).toContain('$.lesson.title: must be non-empty for LESSON_CANDIDATE')
    expect(validateCuratorOutput(lessonOutput({ rule: '' }))).toContain('$.lesson.rule: must be non-empty for LESSON_CANDIDATE')
    expect(validateCuratorOutput(issueOutput({ summary: '' }))).toContain('$.pipelineIssue.summary: must be non-empty for PIPELINE_ISSUE')
    expect(validateCuratorOutput(issueOutput({ suggestion: ' ' }))).toContain('$.pipelineIssue.suggestion: must be non-empty for PIPELINE_ISSUE')
  })
})

describe('detectFriction', () => {
  it('does not trigger on clean 1-pass or 2-pass runs, and ignores interrupted visits', () => {
    const dir = makeDir('friction-clean')
    const machine = baseMachine()

    const onePass = createStoredRun(dir, 'run-1', machine, {
      history: [
        makeVisit('implement', 1, 'ok', 0),
        makeVisit('checks', 1, 'ok', 10),
        makeVisit('review', 1, 'ok', 20)
      ],
      outputs: {
        implement: { status: 'done', summary: 'ok', docsChanged: [], pipelineIssues: [] },
        review: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'ok', pipelineIssues: [] }
      }
    })
    expect(detectFriction(onePass.state, onePass.store).hasFriction).toBe(false)

    // 2 finished visits + 2 interrupted visits still equals only 2 finished visits (< 3).
    const twoPassWithInterrupts = createStoredRun(dir, 'run-2', machine, {
      history: [
        makeVisit('implement', 1, 'interrupted', 0),
        makeVisit('implement', 1, 'interrupted', 5),
        makeVisit('implement', 1, 'ok', 10),
        makeVisit('checks', 1, 'fail', 20),
        makeVisit('implement', 2, 'ok', 30),
        makeVisit('checks', 2, 'ok', 40),
        makeVisit('review', 1, 'ok', 50)
      ],
      outputs: {
        implement: { status: 'done', summary: 'fixed', docsChanged: [], pipelineIssues: [] },
        review: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'ok', pipelineIssues: [] }
      }
    })
    const report2 = detectFriction(twoPassWithInterrupts.state, twoPassWithInterrupts.store)
    expect(report2.hasFriction).toBe(false)
    expect(report2.finishedVisitsByStep.implement).toBe(2)
  })

  it('detects >= 3 step visits from state.history even after clearNested() resets RunState.iterations', async () => {
    const dir = makeDir('friction-clear-nested')
    const machine = nestedLoopsMachine()
    const store = new RunStore(join(dir, '.aide', 'runs'))

    // Execute a real PipelineRun where inner loop runs twice (unit fails once, then passes),
    // outer integration review rejects once -> clearNested() wipes `state.iterations.inner` back to 1!
    // On outer iteration 2, `implement` runs a 3rd time and succeeds.
    let unitRuns = 0
    let integrateRuns = 0
    const deps: EngineDeps = {
      startAgent: (req) => {
        if (req.label.endsWith(':integrate')) {
          integrateRuns += 1
          return {
            result: Promise.resolve({
              ok: true,
              sessionId: `int-${integrateRuns}`,
              structured: {
                verdict: integrateRuns === 1 ? 'reject' : 'accept',
                blocking: integrateRuns === 1 ? ['integration mismatch'] : [],
                non_blocking: [],
                summary: integrateRuns === 1 ? 'retry outer' : 'ok',
                pipelineIssues: []
              },
              finalText: null,
              costUsd: 0.01,
              warnings: [],
              error: null
            }),
            cancel: async () => {}
          }
        }
        return {
          result: Promise.resolve({
            ok: true,
            sessionId: 'impl-s',
            structured: { status: 'done', summary: 'implemented', docsChanged: [], pipelineIssues: [] },
            finalText: null,
            costUsd: 0.01,
            warnings: [],
            error: null
          }),
          cancel: async () => {}
        }
      },
      runCheck: () => {
        unitRuns += 1
        const exitCode = unitRuns === 1 ? 1 : 0
        return {
          pid: 1,
          done: Promise.resolve({ exitCode, signal: null, timedOut: false, cancelled: false, spawnError: null, stdoutTail: '', stderrTail: '' }),
          cancel: async () => {}
        }
      },
      git: {
        workingDiff: async () => '',
        stagedDiff: async () => '',
        status: async () => [],
        stagedRecordPaths: async () => [],
        headSha: async () => 'base',
        commitIndex: async (_cwd, message) => ({ sha: 'abc', files: [], message })
      },
      readRole: () => 'role',
      emit: () => {}
    }

    const run = PipelineRun.create(
      { machine, machineDir: join(dir, 'aide', 'pipelines') },
      { taskSpec: 'Nested work' },
      'run-nested-1',
      dir,
      store,
      deps
    )
    await run.run()

    // Confirm clearNested() left inner iteration at 1 and outer at 2 (both < 3).
    expect(run.state.result).toBe('success')
    expect(run.state.iterations.inner).toBe(1)
    expect(run.state.iterations.outer).toBe(2)

    // Friction detector reads state.history (not cleared iterations) and sees 3 finished visits for `implement` and `unit`.
    const friction = detectFriction(run.state, store)
    expect(friction.hasFriction).toBe(true)
    expect(friction.finishedVisitsByStep.implement).toBe(3)
    expect(friction.finishedVisitsByStep.unit).toBe(3)
    expect(friction.highChurnSteps).toEqual(expect.arrayContaining([
      { step: 'implement', visits: 3 },
      { step: 'unit', visits: 3 }
    ]))
  })

  it('detects pipelineIssues from an earlier saved visit output even after a later visit clears state.outputs', () => {
    const dir = makeDir('friction-early-issue')
    const machine = baseMachine()
    const { store, state } = createStoredRun(
      dir,
      'run-issue',
      machine,
      {
        history: [
          makeVisit('implement', 1, 'ok', 0),
          makeVisit('checks', 1, 'fail', 10),
          makeVisit('implement', 2, 'ok', 20),
          makeVisit('checks', 2, 'ok', 30),
          makeVisit('review', 1, 'ok', 40)
        ],
        outputs: {
          implement: { status: 'done', summary: 'v2', docsChanged: [], pipelineIssues: [] },
          review: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'ok', pipelineIssues: [] }
        }
      },
      [
        { node: 'implement', visit: 1, output: { status: 'done', summary: 'v1', docsChanged: [], pipelineIssues: ['Missing fixture path in role prompt'] } },
        { node: 'implement', visit: 2, output: { status: 'done', summary: 'v2', docsChanged: [], pipelineIssues: [] } },
        { node: 'review', visit: 1, output: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'ok', pipelineIssues: [] } }
      ]
    )

    const friction = detectFriction(state, store)
    expect(friction.hasFriction).toBe(true)
    expect(friction.pipelineIssues).toEqual([
      { step: 'implement', visit: 1, issue: 'Missing fixture path in role prompt' }
    ])
  })

  it('detects friction on escalations and on run failure', () => {
    const dir = makeDir('friction-esc-fail')
    const machine = baseMachine()

    const escalated = createStoredRun(dir, 'run-esc', machine, {
      history: [makeVisit('implement', 1, 'ok', 0), makeVisit('checks', 1, 'ok', 10), makeVisit('review', 1, 'ok', 20)],
      escalations: [{
        id: 'e1',
        node: 'implement',
        kind: 'step',
        to: 'agent',
        message: 'blocked',
        raisedAt: '2026-12-21T12:00:06.000Z',
        answer: { action: 'retry', text: 'proceed', by: 'strategist', at: '2026-12-21T12:00:08.000Z' }
      }]
    })
    expect(detectFriction(escalated.state, escalated.store)).toMatchObject({
      hasFriction: true,
      escalationsCount: 1,
      runFailed: false
    })

    const failed = createStoredRun(dir, 'run-fail', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })
    expect(detectFriction(failed.state, failed.store)).toMatchObject({
      hasFriction: true,
      runFailed: true
    })
  })
})

describe('assessConfirmedPassingFix guardrail', () => {
  it('rejects failed runs', () => {
    const dir = makeDir('guardrail-fail')
    const machine = baseMachine()
    const { store, state } = createStoredRun(dir, 'r-fail', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0), makeVisit('checks', 1, 'fail', 10)]
    })
    expect(assessConfirmedPassingFix(state, machine, store).confirmed).toBe(false)
  })

  it('accepts runs whose final review passed with non-blocking findings (warn outcome)', () => {
    const dir = makeDir('guardrail-review-warn')
    const machine = baseMachine()
    const { store, state } = createStoredRun(dir, 'r-warn', machine, {
      history: [
        makeVisit('implement', 1, 'ok', 0),
        makeVisit('checks', 1, 'ok', 10),
        makeVisit('review', 1, 'fail', 20),
        makeVisit('implement', 2, 'ok', 30),
        makeVisit('checks', 2, 'ok', 40),
        makeVisit('review', 2, 'warn', 50)
      ],
      outputs: {
        implement: { status: 'done', summary: 'fixed', docsChanged: [], pipelineIssues: [] },
        review: { verdict: 'accept', blocking: [], non_blocking: ['minor style nit'], summary: 'accepted', pipelineIssues: [] }
      }
    })
    expect(assessConfirmedPassingFix(state, machine, store)).toMatchObject({ confirmed: true })
  })

  it('rejects loop limit escalation continue when checks or review did not pass', () => {
    const dir = makeDir('guardrail-limit-continue')
    const machine = baseMachine()

    // Case 1: checks failed 3 times, limit escalation answered continue.
    const failedChecks = createStoredRun(dir, 'r-limit-checks', machine, {
      history: [
        makeVisit('implement', 1, 'ok', 0),
        makeVisit('checks', 1, 'fail', 10),
        makeVisit('implement', 2, 'ok', 20),
        makeVisit('checks', 2, 'fail', 30),
        makeVisit('implement', 3, 'ok', 40),
        makeVisit('checks', 3, 'fail', 50)
      ],
      escalations: [{
        id: 'e-lim',
        node: 'build',
        kind: 'limit',
        to: 'agent',
        message: 'Loop build exhausted',
        source: { step: 'checks', visit: 3 },
        raisedAt: '2026-12-21T12:01:00.000Z',
        answer: { action: 'continue', text: 'ship anyway', by: 'strategist', at: '2026-12-21T12:01:10.000Z' }
      }]
    })
    expect(assessConfirmedPassingFix(failedChecks.state, machine, failedChecks.store).confirmed).toBe(false)

    // Case 2: checks passed, review rejected 3 times, limit escalation answered continue.
    const failedReview = createStoredRun(
      dir,
      'r-limit-review',
      machine,
      {
        history: [
          makeVisit('implement', 1, 'ok', 0),
          makeVisit('checks', 1, 'ok', 10),
          makeVisit('review', 1, 'ok', 20)
        ],
        outputs: {
          review: { verdict: 'reject', blocking: ['bug'], non_blocking: [], summary: 'no', pipelineIssues: [] }
        },
        escalations: [{
          id: 'e-rev',
          node: 'build',
          kind: 'limit',
          to: 'agent',
          message: 'Loop build exhausted',
          source: { step: 'review', visit: 1 },
          raisedAt: '2026-12-21T12:00:30.000Z',
          answer: { action: 'continue', text: 'override review', by: 'user', at: '2026-12-21T12:00:35.000Z' }
        }]
      },
      [{ node: 'review', visit: 1, output: { verdict: 'reject', blocking: ['bug'], non_blocking: [], summary: 'no', pipelineIssues: [] } }]
    )
    expect(assessConfirmedPassingFix(failedReview.state, machine, failedReview.store).confirmed).toBe(false)
  })

  it('rejects step escalation continue without subsequent passing checks or review', () => {
    const dir = makeDir('guardrail-step-continue')
    const singleStepMachine = baseMachine({
      steps: [
        { type: 'agent', id: 'implement', role: 'roles/implementer.md', output: 'implementerReport', escalateIf: "outputs.implement.status != 'done'" }
      ]
    })
    const { store, state } = createStoredRun(dir, 'r-step-cont', singleStepMachine, {
      history: [makeVisit('implement', 1, 'ok', 0)],
      outputs: { implement: { status: 'plan_wrong', summary: 'bad', docsChanged: [], pipelineIssues: [] } },
      escalations: [{
        id: 'e-step',
        node: 'implement',
        kind: 'step',
        to: 'agent',
        message: 'plan_wrong',
        source: { step: 'implement', visit: 1 },
        raisedAt: '2026-12-21T12:00:06.000Z',
        answer: { action: 'continue', text: 'ignore', by: 'strategist', at: '2026-12-21T12:00:08.000Z' }
      }]
    })
    expect(assessConfirmedPassingFix(state, singleStepMachine, store).confirmed).toBe(false)

    // Failed check outside a loop bypassed with continue.
    const outsideCheckMachine = baseMachine({
      steps: [
        { type: 'agent', id: 'implement', role: 'roles/implementer.md', output: 'implementerReport' },
        { type: 'check', id: 'checks', command: 'npm test' }
      ]
    })
    const bypassedCheck = createStoredRun(dir, 'r-check-cont', outsideCheckMachine, {
      history: [makeVisit('implement', 1, 'ok', 0), makeVisit('checks', 1, 'fail', 10)],
      escalations: [{
        id: 'e-chk',
        node: 'checks',
        kind: 'step',
        to: 'agent',
        message: 'check failed',
        source: { step: 'checks', visit: 1 },
        raisedAt: '2026-12-21T12:00:16.000Z',
        answer: { action: 'continue', text: 'skip failed check', by: 'strategist', at: '2026-12-21T12:00:18.000Z' }
      }]
    })
    expect(assessConfirmedPassingFix(bypassedCheck.state, outsideCheckMachine, bypassedCheck.store).confirmed).toBe(false)
  })

  it('accepts a confirmed passing fix after retries or approved gate', () => {
    const dir = makeDir('guardrail-confirmed')
    const machine = baseMachine({
      steps: [
        { type: 'gate', id: 'approve', question: 'Proceed?' },
        ...baseMachine().steps
      ]
    })
    const { store, state } = createStoredRun(
      dir,
      'r-ok',
      machine,
      {
        history: [
          makeVisit('approve', 1, 'ok', 0),
          makeVisit('implement', 1, 'ok', 10),
          makeVisit('checks', 1, 'fail', 20),
          makeVisit('implement', 2, 'ok', 30),
          makeVisit('checks', 2, 'ok', 40),
          makeVisit('review', 1, 'ok', 50),
          makeVisit('implement', 3, 'ok', 60),
          makeVisit('checks', 3, 'ok', 70),
          makeVisit('review', 2, 'ok', 80)
        ],
        outputs: {
          review: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'clean', pipelineIssues: [] }
        },
        escalations: [{
          id: 'e-gate',
          node: 'approve',
          kind: 'gate',
          to: 'user',
          message: 'Proceed?',
          raisedAt: '2026-12-21T12:00:01.000Z',
          answer: { action: 'continue', text: 'yes', by: 'user', at: '2026-12-21T12:00:05.000Z' }
        }]
      },
      [
        { node: 'review', visit: 1, output: { verdict: 'reject', blocking: ['fix'], non_blocking: [], summary: 'no', pipelineIssues: [] } },
        { node: 'review', visit: 2, output: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'clean', pipelineIssues: [] } }
      ]
    )
    expect(assessConfirmedPassingFix(state, machine, store)).toEqual({ confirmed: true })
  })

  it('rejects successful agent-only runs with no checks or reviews even when pipelineIssues were reported', () => {
    const dir = makeDir('guardrail-agent-only')
    const agentOnlyMachine = optInMachine({
      steps: [
        { type: 'agent', id: 'implement', summary: 'Implements the task', role: 'roles/implementer.md', output: 'implementerReport' }
      ]
    })
    const { store, state } = createStoredRun(
      dir,
      'r-agent-only',
      agentOnlyMachine,
      {
        history: [makeVisit('implement', 1, 'ok', 0)],
        outputs: {
          implement: { status: 'done', summary: 'did X', docsChanged: [], pipelineIssues: ['missing context'] }
        }
      },
      [
        { node: 'implement', visit: 1, output: { status: 'done', summary: 'did X', docsChanged: [], pipelineIssues: ['missing context'] } }
      ]
    )
    expect(detectFriction(state, store).hasFriction).toBe(true)
    expect(assessConfirmedPassingFix(state, agentOnlyMachine, store)).toMatchObject({
      confirmed: false,
      reason: expect.stringContaining('No passing check or accepted review verdict')
    })
  })

  it('rejects a custom retry-only agent whose repeatIf evaluates false without independent passing verification', async () => {
    const dir = makeDir('guardrail-retry-only-agent')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const retryOnlyMachine = optInMachine({
      schemas: {
        generateResult: {
          type: 'object',
          additionalProperties: false,
          required: ['retry', 'pipelineIssues'],
          properties: {
            retry: { type: 'boolean' },
            pipelineIssues: { type: 'array', items: { type: 'string' } }
          }
        }
      },
      steps: [
        {
          type: 'loop',
          id: 'genLoop',
          maxIterations: 3,
          steps: [
            {
              type: 'agent',
              id: 'generate',
              summary: 'Generates output',
              role: 'roles/implementer.md',
              permissions: 'write',
              output: 'generateResult',
              repeatIf: 'outputs.generate.retry == true'
            }
          ]
        }
      ]
    })

    const output = { retry: false, pipelineIssues: ['missing fixture'] }
    const { store, state } = createStoredRun(
      dir,
      'r-retry-only',
      retryOnlyMachine,
      {
        status: 'finished',
        result: 'success',
        history: [makeVisit('generate', 1, 'ok', 0)],
        outputs: { generate: output }
      },
      [{ node: 'generate', visit: 1, output }]
    )

    expect(detectFriction(state, store).hasFriction).toBe(true)
    expect(assessConfirmedPassingFix(state, retryOnlyMachine, store)).toMatchObject({
      confirmed: false,
      reason: expect.stringContaining('No passing check or accepted review verdict')
    })

    // End-to-end through PipelineCurator: LESSON_CANDIDATE must be rejected by the guardrail.
    const logSpy = vi.spyOn(diagnostics, 'logEvent')
    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: () => ({
        result: Promise.resolve({
          ok: true,
          sessionId: 'cur-retry-only',
          structured: lessonOutput(),
          finalText: null,
          costUsd: 0.01,
          warnings: [],
          error: null
        }),
        cancel: async () => {}
      })
    })
    curator.enqueue(dir, 'r-retry-only')
    await curator.waitForIdle()

    const memory = new MemoryStore(dir, userMemDir)
    expect(memory.readCandidates()).toEqual([])
    expect(memory.hasCuratedRun('r-retry-only')).toBe(true)
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-guardrail',
      expect.objectContaining({ runId: 'r-retry-only' }),
      'info'
    )
  })

  it('rejects LESSON_CANDIDATE when a passing preflight check ran before the final implementation visit with no subsequent verification', async () => {
    const dir = makeDir('guardrail-preflight-only')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const preflightMachine = optInMachine({
      steps: [
        { type: 'check', id: 'preflight', command: 'npm run lint' },
        {
          type: 'agent',
          id: 'implement',
          summary: 'Implements the task',
          role: 'roles/implementer.md',
          permissions: 'write',
          output: 'implementerReport'
        }
      ]
    })
    const implOut = { status: 'done', summary: 'changed files', docsChanged: [], pipelineIssues: ['missing fixture'] }
    const { store, state } = createStoredRun(
      dir,
      'r-preflight-only',
      preflightMachine,
      {
        status: 'finished',
        result: 'success',
        history: [
          makeVisit('preflight', 1, 'ok', 0),
          makeVisit('implement', 1, 'ok', 10)
        ],
        outputs: { implement: implOut }
      },
      [
        { node: 'preflight', visit: 1, output: { exitCode: 0, output: 'ok', log: 'preflight.log' } },
        { node: 'implement', visit: 1, output: implOut }
      ]
    )

    expect(detectFriction(state, store).hasFriction).toBe(true)
    expect(assessConfirmedPassingFix(state, preflightMachine, store)).toMatchObject({
      confirmed: false,
      reason: expect.stringContaining('after the final implementation visit')
    })

    const logSpy = vi.spyOn(diagnostics, 'logEvent')
    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: () => ({
        result: Promise.resolve({
          ok: true,
          sessionId: 'cur-preflight',
          structured: lessonOutput(),
          finalText: null,
          costUsd: 0.01,
          warnings: [],
          error: null
        }),
        cancel: async () => {}
      })
    })
    curator.enqueue(dir, 'r-preflight-only')
    await curator.waitForIdle()

    const memory = new MemoryStore(dir, userMemDir)
    expect(memory.readCandidates()).toEqual([])
    expect(memory.hasCuratedRun('r-preflight-only')).toBe(true)
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-guardrail',
      expect.objectContaining({ runId: 'r-preflight-only' }),
      'info'
    )
  })

  it('accepts LESSON_CANDIDATE when write-enabled implementer is followed by passing verification and then commitPrep/commit', async () => {
    const dir = makeDir('guardrail-verified-then-commit')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const withCommitMachine = optInMachine({
      steps: [
        ...baseMachine().steps,
        {
          type: 'commit',
          id: 'commit',
          review: 'algorithmic',
          maxAttempts: 3,
          prep: {
            type: 'agent',
            id: 'commitPrep',
            summary: 'Stages changes and writes commit message',
            role: 'roles/commit-prep.md',
            permissions: 'write',
            output: 'commitPrep'
          }
        }
      ]
    })

    const { store, state } = createStoredRun(
      dir,
      'r-verified-commit',
      withCommitMachine,
      {
        status: 'finished',
        result: 'success',
        history: [
          makeVisit('implement', 1, 'ok', 0),
          makeVisit('checks', 1, 'fail', 10),
          makeVisit('implement', 2, 'ok', 20),
          makeVisit('checks', 2, 'fail', 30),
          makeVisit('implement', 3, 'ok', 40),
          makeVisit('checks', 3, 'ok', 50),
          makeVisit('review', 1, 'ok', 60),
          makeVisit('commitPrep', 1, 'ok', 70),
          makeVisit('commit', 1, 'ok', 80)
        ],
        outputs: {
          implement: { status: 'done', summary: 'fixed', docsChanged: [], pipelineIssues: [] },
          review: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'clean', pipelineIssues: [] },
          commitPrep: { commitMessage: 'Fix X', excluded: [], pipelineIssues: [] },
          commit: { sha: 'abc123', files: ['src/preload/editor.ts'], message: 'Fix X', issues: [] }
        }
      },
      [
        { node: 'review', visit: 1, output: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'clean', pipelineIssues: [] } },
        { node: 'commitPrep', visit: 1, output: { commitMessage: 'Fix X', excluded: [], pipelineIssues: [] } },
        { node: 'commit', visit: 1, output: { sha: 'abc123', files: ['src/preload/editor.ts'], message: 'Fix X', issues: [] } }
      ]
    )

    expect(detectFriction(state, store).hasFriction).toBe(true)
    expect(assessConfirmedPassingFix(state, withCommitMachine, store)).toEqual({ confirmed: true })

    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: () => ({
        result: Promise.resolve({
          ok: true,
          sessionId: 'cur-verified-commit',
          structured: lessonOutput(),
          finalText: null,
          costUsd: 0.01,
          warnings: [],
          error: null
        }),
        cancel: async () => {}
      })
    })
    curator.enqueue(dir, 'r-verified-commit')
    await curator.waitForIdle()

    const memory = new MemoryStore(dir, userMemDir)
    expect(memory.hasCuratedRun('r-verified-commit')).toBe(true)
    expect(memory.readCandidates()).toHaveLength(1)
    expect(memory.readCandidates()[0]).toMatchObject({
      runId: 'r-verified-commit',
      title: 'Keep preload interface and literal in sync',
      status: 'pending'
    })
  })
})

describe('PipelineCurator queue, idempotency, config, guardrail & error isolation', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('skips unconfigured friction runs for non-opt-in machines unless explicitly enabled, and respects explicit disable on opt-in machines', async () => {
    const dir = makeDir('curator-opt-in-gating')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const plainMachine = baseMachine() // no lessons opt-in
    const lessonsMachine = optInMachine()
    const { store } = createStoredRun(dir, 'run-plain-friction', plainMachine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })
    createStoredRun(dir, 'run-optin-friction', lessonsMachine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })

    expect(isCuratorEnabledForMachine(resolveCuratorConfig(dir, join(dir, '.aide', 'users', 'alice')), plainMachine)).toBe(false)
    expect(isCuratorEnabledForMachine(resolveCuratorConfig(dir, join(dir, '.aide', 'users', 'alice')), lessonsMachine)).toBe(true)

    const calls: string[] = []
    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: (_p, req) => {
        const id = /runId: (\S+)/.exec(req.prompt)?.[1] ?? 'unknown'
        calls.push(id)
        return {
          result: Promise.resolve({ ok: true, sessionId: `s-${id}`, structured: noopOutput(), finalText: null, costUsd: 0.01, warnings: [], error: null }),
          cancel: async () => {}
        }
      }
    })

    // Unconfigured non-opt-in friction run makes zero CLI calls and zero local writes.
    curator.enqueue(dir, 'run-plain-friction')
    await curator.waitForIdle()
    expect(calls).toEqual([])
    expect(existsSync(userMemDir)).toBe(false)

    // Explicit disable blocks even an opt-in machine.
    mkdirSync(join(dir, 'aide'), { recursive: true })
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ curator: false }), 'utf8')
    curator.enqueue(dir, 'run-optin-friction')
    await curator.waitForIdle()
    expect(calls).toEqual([])

    // Explicit enable runs Curator even for a non-opt-in machine.
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ curator: true }), 'utf8')
    curator.enqueue(dir, 'run-plain-friction')
    await curator.waitForIdle()
    expect(calls).toEqual(['run-plain-friction'])
  })

  it('enforces idempotency via curated-runs.json across calls and across restarts, caches visit reads, and never writes lessons.json', async () => {
    const dir = makeDir('curator-idempotent')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const machine = optInMachine()
    const { store } = createStoredRun(
      dir,
      'run-idem',
      machine,
      {
        history: [
          makeVisit('implement', 1, 'ok', 0),
          makeVisit('checks', 1, 'fail', 10),
          makeVisit('implement', 2, 'ok', 20),
          makeVisit('checks', 2, 'fail', 30),
          makeVisit('implement', 3, 'ok', 40),
          makeVisit('checks', 3, 'ok', 50),
          makeVisit('review', 1, 'ok', 60)
        ],
        outputs: {
          implement: { status: 'done', summary: 'fixed preload', docsChanged: ['src/preload/editor.ts'], pipelineIssues: [] },
          review: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'good', pipelineIssues: [] }
        }
      },
      [
        { node: 'review', visit: 1, output: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'good', pipelineIssues: [] } }
      ]
    )

    const readOutputSpy = vi.spyOn(store, 'readOutput')
    const requests: AgentRequest[] = []
    const makeCurator = () => new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: (_p, req) => {
        requests.push(req)
        return {
          result: Promise.resolve({
            ok: true,
            sessionId: 'cur-1',
            structured: lessonOutput({ linkedFiles: ['src/preload/editor.ts', '../outside.ts', 'C:\\abs.ts'] }),
            finalText: null,
            costUsd: 0.01,
            warnings: [],
            error: null
          }),
          cancel: async () => {}
        }
      }
    })

    const curator1 = makeCurator()
    curator1.enqueue(dir, 'run-idem')
    curator1.enqueue(dir, 'run-idem') // duplicate while queued/active
    await curator1.waitForIdle()

    expect(requests).toHaveLength(1)
    // Each of the 7 finished visits is read from disk at most once thanks to per-run visit-output caching.
    expect(readOutputSpy).toHaveBeenCalledTimes(7)
    expect(requests[0].permissions).toBe('read-only')
    expect(requests[0].outputSchema).toEqual(CURATOR_OUTPUT_SCHEMA)
    expect(requests[0].timeoutMs).toBeGreaterThanOrEqual(MIN_CURATOR_TIMEOUT_MS)
    expect(requests[0].timeoutMs).toBeLessThanOrEqual(MAX_CURATOR_TIMEOUT_MS)

    const memory = new MemoryStore(dir, userMemDir)
    expect(memory.hasCuratedRun('run-idem')).toBe(true)
    expect(existsSync(memory.lessonsPath())).toBe(false) // never writes aide/memory/lessons.json
    const candidates = memory.readCandidates()
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      runId: 'run-idem',
      machineId: 'code-feature',
      stepId: 'implement',
      steps: ['implement'],
      title: 'Keep preload interface and literal in sync',
      linkedFiles: [{ path: 'src/preload/editor.ts' }],
      status: 'pending'
    })

    // Re-enqueuing in the same curator OR a brand new curator instance (simulating restart) triggers zero LLM calls.
    curator1.enqueue(dir, 'run-idem')
    await curator1.waitForIdle()
    const curator2 = makeCurator()
    curator2.enqueue(dir, 'run-idem')
    await curator2.waitForIdle()
    expect(requests).toHaveLength(1)
    expect(memory.readCandidates()).toHaveLength(1)
  })

  it('recovers without re-running CLI or duplicating proposals when markRunCurated fails after append', async () => {
    const dir = makeDir('curator-append-mark-crash')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const machine = optInMachine()
    const { store } = createStoredRun(
      dir,
      'run-crash-cand',
      machine,
      {
        history: [
          makeVisit('implement', 1, 'ok', 0),
          makeVisit('checks', 1, 'fail', 10),
          makeVisit('implement', 2, 'ok', 20),
          makeVisit('checks', 2, 'fail', 30),
          makeVisit('implement', 3, 'ok', 40),
          makeVisit('checks', 3, 'ok', 50),
          makeVisit('review', 1, 'ok', 60)
        ],
        outputs: {
          review: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'good', pipelineIssues: [] }
        }
      },
      [{ node: 'review', visit: 1, output: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'good', pipelineIssues: [] } }]
    )
    createStoredRun(dir, 'run-crash-note', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })

    const origMark = MemoryStore.prototype.markRunCurated
    let failFirstTwoMarks = 0
    const markSpy = vi.spyOn(MemoryStore.prototype, 'markRunCurated').mockImplementation(async function (this: MemoryStore, ...args) {
      if (failFirstTwoMarks < 2) {
        failFirstTwoMarks += 1
        throw new Error('simulated markRunCurated failure')
      }
      return origMark.apply(this, args)
    })

    let cliCalls = 0
    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: (_p, req) => {
        cliCalls += 1
        const isNote = req.prompt.includes('run-crash-note')
        return {
          result: Promise.resolve({
            ok: true,
            sessionId: `s-${cliCalls}`,
            structured: isNote ? issueOutput() : lessonOutput(),
            finalText: null,
            costUsd: 0.01,
            warnings: [],
            error: null
          }),
          cancel: async () => {}
        }
      }
    })

    try {
      // First pass: both proposals append, then markRunCurated throws on each.
      curator.enqueue(dir, 'run-crash-cand')
      curator.enqueue(dir, 'run-crash-note')
      await curator.waitForIdle()

      const memory = new MemoryStore(dir, userMemDir)
      expect(cliCalls).toBe(2)
      expect(memory.readCandidates()).toHaveLength(1)
      expect(memory.readPipelineNotes()).toHaveLength(1)
      expect(memory.hasCuratedRun('run-crash-cand')).toBe(false)
      expect(memory.hasCuratedRun('run-crash-note')).toBe(false)

      // Replay both runs after markRunCurated recovers: zero extra CLI calls, zero duplicates, curated-runs.json healed.
      curator.enqueue(dir, 'run-crash-cand')
      curator.enqueue(dir, 'run-crash-note')
      await curator.waitForIdle()

      expect(cliCalls).toBe(2)
      expect(memory.readCandidates()).toHaveLength(1)
      expect(memory.readPipelineNotes()).toHaveLength(1)
      expect(memory.hasCuratedRun('run-crash-cand')).toBe(true)
      expect(memory.hasCuratedRun('run-crash-note')).toBe(true)
    } finally {
      markSpy.mockRestore()
    }
  })

  it('rejects LESSON_CANDIDATE via confirmed-fix guardrail on failed and unverified agent-only runs while allowing PIPELINE_ISSUE', async () => {
    const dir = makeDir('curator-guardrail')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const machine = optInMachine()
    const agentOnlyMachine = optInMachine({
      steps: [{ type: 'agent', id: 'implement', summary: 'Implements the task', role: 'roles/implementer.md', output: 'implementerReport' }]
    })
    const { store } = createStoredRun(dir, 'run-failed-1', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0), makeVisit('checks', 1, 'fail', 10)]
    })
    createStoredRun(dir, 'run-failed-2', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0), makeVisit('checks', 1, 'fail', 10)]
    })
    createStoredRun(
      dir,
      'run-agent-only-unverified',
      agentOnlyMachine,
      {
        status: 'finished',
        result: 'success',
        history: [makeVisit('implement', 1, 'ok', 0)],
        outputs: { implement: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: ['missing fixture'] } }
      },
      [{ node: 'implement', visit: 1, output: { status: 'done', summary: 'done', docsChanged: [], pipelineIssues: ['missing fixture'] } }]
    )

    const logSpy = vi.spyOn(diagnostics, 'logEvent')
    let callNum = 0
    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: () => {
        callNum += 1
        return {
          result: Promise.resolve({
            ok: true,
            sessionId: `cur-${callNum}`,
            // Run 1 (failed) and Run 3 (agent-only with no checks/review) try to propose LESSON_CANDIDATE -> must be rejected!
            // Run 2 (failed) proposes PIPELINE_ISSUE -> must be accepted!
            structured: callNum === 2 ? issueOutput() : lessonOutput(),
            finalText: null,
            costUsd: 0.01,
            warnings: [],
            error: null
          }),
          cancel: async () => {}
        }
      }
    })

    curator.enqueue(dir, 'run-failed-1')
    curator.enqueue(dir, 'run-failed-2')
    curator.enqueue(dir, 'run-agent-only-unverified')
    await curator.waitForIdle()

    const memory = new MemoryStore(dir, userMemDir)
    expect(memory.readCandidates()).toEqual([])
    expect(memory.readPipelineNotes()).toHaveLength(1)
    expect(memory.readPipelineNotes()[0]).toMatchObject({
      runId: 'run-failed-2',
      machineId: 'code-feature',
      summary: 'Check step ran stale build cache',
      status: 'open'
    })
    expect(memory.hasCuratedRun('run-failed-1')).toBe(true)
    expect(memory.hasCuratedRun('run-failed-2')).toBe(true)
    expect(memory.hasCuratedRun('run-agent-only-unverified')).toBe(true)
    expect(existsSync(memory.lessonsPath())).toBe(false)
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-guardrail',
      expect.objectContaining({ runId: 'run-failed-1' }),
      'info'
    )
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-guardrail',
      expect.objectContaining({ runId: 'run-agent-only-unverified' }),
      'info'
    )
  })

  it('serializes jobs in a bounded queue and drops the oldest pending item on overflow', async () => {
    const dir = makeDir('curator-queue')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const machine = optInMachine()
    const store = new RunStore(join(dir, '.aide', 'runs'))
    for (let i = 1; i <= 5; i++) {
      createStoredRun(dir, `run-q-${i}`, machine, {
        status: 'failed',
        result: 'failure',
        history: [makeVisit('implement', 1, 'ok', 0)]
      })
    }

    const logSpy = vi.spyOn(diagnostics, 'logEvent')
    const started: string[] = []
    let concurrent = 0
    let maxConcurrent = 0
    const firstGate = deferred<void>()
    const firstStarted = deferred<void>()

    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: (_p, req) => {
        const match = /runId: (\S+)/.exec(req.prompt)
        const id = match?.[1] ?? 'unknown'
        started.push(id)
        concurrent += 1
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        if (id === 'run-q-1') firstStarted.resolve()
        const done = (id === 'run-q-1' ? firstGate.promise : Promise.resolve()).then((): HeadlessResult => {
          concurrent -= 1
          return {
            ok: true,
            sessionId: `s-${id}`,
            structured: noopOutput(),
            finalText: null,
            costUsd: 0.01,
            warnings: [],
            error: null
          }
        })
        return { result: done, cancel: async () => {} }
      }
    }, { maxQueueSize: 2 })

    // Start run-q-1 and wait until it is actively running.
    curator.enqueue(dir, 'run-q-1')
    await firstStarted.promise

    // Queue 4 more while maxQueueSize = 2 -> run-q-2 and run-q-3 are dropped oldest-first; run-q-4 and run-q-5 remain.
    curator.enqueue(dir, 'run-q-2')
    curator.enqueue(dir, 'run-q-3')
    curator.enqueue(dir, 'run-q-4')
    curator.enqueue(dir, 'run-q-5')
    expect(curator.pendingCount()).toBe(2)

    firstGate.resolve()
    await curator.waitForIdle()

    expect(maxConcurrent).toBe(1)
    expect(started).toEqual(['run-q-1', 'run-q-4', 'run-q-5'])
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-dropped',
      expect.objectContaining({ runId: 'run-q-2', reason: 'queue_overflow' }),
      'warn'
    )
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-dropped',
      expect.objectContaining({ runId: 'run-q-3', reason: 'queue_overflow' }),
      'warn'
    )
  })

  it('respects layered project/user config, disabling, timeout bounds, CLI fallback, and context size cap', async () => {
    const dir = makeDir('curator-config')
    const userDir = join(dir, '.aide', 'users', 'alice')
    const userMemDir = join(userDir, 'memory')
    mkdirSync(join(dir, 'aide'), { recursive: true })
    mkdirSync(userDir, { recursive: true })

    // Project config sets cli and excessive timeout; personal settings override model and clamp timeout.
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({
      curator: { enabled: true, cli: 'claude-code', model: 'haiku', timeoutMin: 999 }
    }), 'utf8')
    writeFileSync(join(userDir, 'settings.json'), JSON.stringify({
      curator: { model: 'sonnet', effort: 'low', timeoutMin: 0.001 }
    }), 'utf8')

    const resolved = resolveCuratorConfig(dir, userDir)
    expect(resolved).toEqual({
      enabled: true,
      cli: 'claude-code',
      model: 'sonnet',
      effort: 'low',
      timeoutMs: MIN_CURATOR_TIMEOUT_MS
    })

    // Upper bound clamping.
    writeFileSync(join(userDir, 'settings.json'), JSON.stringify({ curator: { timeoutMin: 120 } }), 'utf8')
    expect(resolveCuratorConfig(dir, userDir).timeoutMs).toBe(MAX_CURATOR_TIMEOUT_MS)

    // Personal disable overrides project enable.
    writeFileSync(join(userDir, 'settings.json'), JSON.stringify({ curator: false }), 'utf8')
    expect(resolveCuratorConfig(dir, userDir).enabled).toBe(false)

    const machine = baseMachine()
    const { store, state } = createStoredRun(dir, 'run-disabled', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })
    let calls = 0
    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: () => {
        calls += 1
        return { result: Promise.resolve({ ok: true, sessionId: 'x', structured: noopOutput(), finalText: null, costUsd: 0, warnings: [], error: null }), cancel: async () => {} }
      }
    })
    curator.enqueue(dir, 'run-disabled')
    await curator.waitForIdle()
    expect(calls).toBe(0)

    // Context size cap test.
    const huge = buildFrictionContext({
      state,
      machine,
      store,
      friction: detectFriction(state, store),
      confirmedFix: { confirmed: false, reason: 'failed' },
      existingLessonTitles: Array.from({ length: 100 }, (_, i) => `Existing lesson title #${i} ${'x'.repeat(120)}`),
      maxChars: 1500
    })
    expect(huge.length).toBeLessThanOrEqual(1500)
    expect(huge).toContain('[truncated to Curator context size cap]')
  })

  it('logs async errors with logEvent("pipeline-curator-error") without throwing or stalling later jobs', async () => {
    const dir = makeDir('curator-errors')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const machine = optInMachine()
    const { store } = createStoredRun(dir, 'run-err-1', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })
    createStoredRun(dir, 'run-err-2', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })
    createStoredRun(dir, 'run-err-3', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })

    const logSpy = vi.spyOn(diagnostics, 'logEvent')
    let calls = 0
    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: () => {
        calls += 1
        if (calls === 1) throw new Error('sync boom')
        if (calls === 2) {
          return {
            result: Promise.resolve({
              ok: false,
              sessionId: null,
              structured: null,
              finalText: null,
              costUsd: null,
              warnings: [],
              error: { code: 'timeout', message: 'Curator timed out' }
            }),
            cancel: async () => {}
          }
        }
        return {
          result: Promise.resolve({
            ok: true,
            sessionId: 'cur-ok',
            structured: issueOutput(),
            finalText: null,
            costUsd: 0.01,
            warnings: [],
            error: null
          }),
          cancel: async () => {}
        }
      }
    })

    curator.enqueue(dir, 'run-err-1')
    curator.enqueue(dir, 'run-err-2')
    curator.enqueue(dir, 'run-err-3')
    await curator.waitForIdle()

    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-error',
      expect.objectContaining({ runId: 'run-err-1', message: 'sync boom' }),
      'warn'
    )
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-error',
      expect.objectContaining({ runId: 'run-err-2', code: 'timeout', message: 'Curator timed out' }),
      'warn'
    )
    // Third job still ran cleanly and persisted its pipeline note.
    const memory = new MemoryStore(dir, userMemDir)
    expect(memory.hasCuratedRun('run-err-1')).toBe(false)
    expect(memory.hasCuratedRun('run-err-2')).toBe(false)
    expect(memory.hasCuratedRun('run-err-3')).toBe(true)
    expect(memory.readPipelineNotes()).toHaveLength(1)
  })

  it('retries once on invalid structured output in the same session, and logs an error if still invalid', async () => {
    const dir = makeDir('curator-schema-retry')
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const machine = optInMachine()
    const { store } = createStoredRun(dir, 'run-retry-ok', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })
    createStoredRun(dir, 'run-retry-bad', machine, {
      status: 'failed',
      result: 'failure',
      history: [makeVisit('implement', 1, 'ok', 0)]
    })

    const logSpy = vi.spyOn(diagnostics, 'logEvent')
    const seenResumes: Array<string | undefined> = []
    let attempt = 0
    const curator = new PipelineCurator({
      runStore: () => store,
      memoryStore: (p) => new MemoryStore(p, userMemDir),
      memoryDir: () => userMemDir,
      checkHeadlessCli: () => null,
      startAgent: (_p, req) => {
        attempt += 1
        seenResumes.push(req.resumeSessionId)
        if (attempt === 1) {
          return {
            result: Promise.resolve({ ok: true, sessionId: 'sess-1', structured: { bad: true }, finalText: null, costUsd: 0.01, warnings: [], error: null }),
            cancel: async () => {}
          }
        }
        if (attempt === 2) {
          return {
            result: Promise.resolve({ ok: true, sessionId: 'sess-1', structured: issueOutput(), finalText: null, costUsd: 0.01, warnings: [], error: null }),
            cancel: async () => {}
          }
        }
        return {
          result: Promise.resolve({ ok: true, sessionId: 'sess-2', structured: { stillBad: true }, finalText: null, costUsd: 0.01, warnings: [], error: null }),
          cancel: async () => {}
        }
      }
    })

    curator.enqueue(dir, 'run-retry-ok')
    curator.enqueue(dir, 'run-retry-bad')
    await curator.waitForIdle()

    expect(seenResumes).toEqual([undefined, 'sess-1', undefined, 'sess-2'])
    const memory = new MemoryStore(dir, userMemDir)
    expect(memory.hasCuratedRun('run-retry-ok')).toBe(true)
    expect(memory.readPipelineNotes()).toHaveLength(1)
    expect(memory.hasCuratedRun('run-retry-bad')).toBe(false)
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-error',
      expect.objectContaining({ runId: 'run-retry-bad', message: expect.stringContaining('Invalid Curator output') }),
      'warn'
    )
  })
})

describe('PipelineManager async Curator integration', () => {
  function setupProject(name: string, machine: MachineDefinition): string {
    const dir = makeDir(name)
    mkdirSync(join(dir, 'aide', 'pipelines', 'roles'), { recursive: true })
    writeFileSync(join(dir, 'aide', 'pipelines', `${machine.id}.json`), JSON.stringify(machine, null, 2))
    writeFileSync(join(dir, 'aide', 'pipelines', 'roles', 'implementer.md'), 'implementer role')
    writeFileSync(join(dir, 'aide', 'pipelines', 'roles', 'reviewer.md'), 'reviewer role')
    return dir
  }

  function makeEnv(
    userMemDir: string,
    agentFn: (req: AgentRequest) => Partial<HeadlessResult>,
    checkFn?: () => number
  ): ManagerEnvironment {
    let sessions = 0
    return {
      runsRoot: (p) => join(p, '.aide', 'runs'),
      memoryDir: () => userMemDir,
      libraryDirs: (p) => [{ dir: join(p, 'aide', 'pipelines'), source: 'shared' }],
      headlessClis: () => ['codex', 'claude-code'],
      deps: () => ({
        startAgent: (req) => {
          const sessionId = req.resumeSessionId ?? `s-${++sessions}`
          const result: HeadlessResult = {
            ok: true,
            sessionId,
            structured: null,
            finalText: null,
            costUsd: 0.01,
            warnings: [],
            error: null,
            ...agentFn(req)
          }
          return { result: Promise.resolve(result), cancel: async () => {} }
        },
        runCheck: () => ({
          pid: 1,
          done: Promise.resolve({
            exitCode: checkFn ? checkFn() : 0,
            signal: null,
            timedOut: false,
            cancelled: false,
            spawnError: null,
            stdoutTail: '',
            stderrTail: ''
          }),
          cancel: async () => {}
        }),
        git: {
          workingDiff: async () => '+x',
          stagedDiff: async () => '+x',
          status: async () => parsePorcelain('M  src/a.ts\0'),
          stagedRecordPaths: async () => [],
          headSha: async () => 'base',
          commitIndex: async (_cwd, message) => ({ sha: 'abc', files: ['src/a.ts'], message })
        }
      })
    }
  }

  it('triggers zero Curator calls on an unconfigured friction run for a non-opt-in machine', async () => {
    const failMachine = baseMachine({
      steps: [
        {
          type: 'loop',
          id: 'build',
          maxIterations: 1,
          onLimit: 'fail',
          steps: [
            { type: 'agent', id: 'implement', summary: 'Implements the task', role: 'roles/implementer.md', output: 'implementerReport' },
            { type: 'check', id: 'checks', command: 'npm test' }
          ]
        }
      ]
    })
    const dir = setupProject('mgr-unconfigured-friction', failMachine)
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const curatorCalls: AgentRequest[] = []
    const manager = new PipelineManager(makeEnv(userMemDir, (req) => {
      if (req.label.endsWith(':curator')) {
        curatorCalls.push(req)
        return { structured: issueOutput() }
      }
      return { structured: { status: 'done', summary: 'impl', docsChanged: [], pipelineIssues: [] } }
    }, () => 1))

    const failed = deferred<void>()
    manager.on('event', (_p, _r, type) => { if (type === 'run_failed') failed.resolve() })
    await manager.start(dir, 'code-feature', { taskSpec: 'Unconfigured friction' })
    await failed.promise
    await manager.curator.waitForIdle()

    expect(curatorCalls).toEqual([])
    expect(existsSync(userMemDir)).toBe(false)
  })

  it('triggers zero Curator calls on a clean 1-pass run even for a lessons opt-in machine', async () => {
    const dir = setupProject('mgr-clean', optInMachine())
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const curatorCalls: AgentRequest[] = []
    const manager = new PipelineManager(makeEnv(userMemDir, (req) => {
      if (req.label.endsWith(':curator')) {
        curatorCalls.push(req)
        return { structured: lessonOutput() }
      }
      if (req.label.endsWith(':review')) return { structured: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'ok', pipelineIssues: [] } }
      return { structured: { status: 'done', summary: 'ok', docsChanged: [], pipelineIssues: [] } }
    }))

    const ended = deferred<void>()
    manager.on('event', (_p, _r, type) => { if (type === 'run_finished') ended.resolve() })
    await manager.start(dir, 'code-feature', { taskSpec: 'Clean work' })
    await ended.promise
    await manager.curator.waitForIdle()

    expect(curatorCalls).toEqual([])
    expect(existsSync(userMemDir)).toBe(false)
  })

  it('runs Curator asynchronously off the critical path after run_finished on friction runs and uses plan orchestrator CLI default', async () => {
    const dir = setupProject('mgr-friction', nestedLoopsMachine({ lessons: true }))
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    // Plan declares claude-code as its orchestrator CLI while machine defaults to codex.
    mkdirSync(join(dir, 'aide', 'plans'), { recursive: true })
    writeFileSync(join(dir, 'aide', 'plans', 'p1.json'), JSON.stringify({
      id: 'p1',
      title: 'Plan 1',
      state: 'approved',
      revision: 1,
      orchestrator: { cli: 'claude-code', prompt: 'check' },
      tasks: [{ id: 't1', title: 'T1', status: 'pending' }],
      followups: []
    }), 'utf8')
    mkdirSync(join(dir, '.aide', 'users', 'alice', 'plans'), { recursive: true })
    writeFileSync(join(dir, '.aide', 'users', 'alice', 'plans', 'active.json'), JSON.stringify({ planId: 'p1' }), 'utf8')

    let unitCount = 0
    let integrateCount = 0
    let curatorCalledDuringEvent = false
    const curatorCalls: AgentRequest[] = []
    const curatorGate = deferred<void>()
    const curatorStarted = deferred<void>()

    const baseEnv = makeEnv(userMemDir, (req) => {
      if (req.label.endsWith(':integrate')) {
        integrateCount += 1
        return {
          structured: {
            verdict: integrateCount === 1 ? 'reject' : 'accept',
            blocking: integrateCount === 1 ? ['mismatch'] : [],
            non_blocking: [],
            summary: 'integrate',
            pipelineIssues: []
          }
        }
      }
      return { structured: { status: 'done', summary: 'impl', docsChanged: [], pipelineIssues: [] } }
    }, () => (++unitCount === 1 ? 1 : 0))

    const manager = new PipelineManager({
      ...baseEnv,
      deps: (p) => {
        const d = baseEnv.deps(p)
        return {
          ...d,
          startAgent: (req) => {
            if (req.label.endsWith(':curator')) {
              curatorCalls.push(req)
              curatorStarted.resolve()
              return {
                result: curatorGate.promise.then(() => ({
                  ok: true,
                  sessionId: 'cur-s',
                  structured: lessonOutput(),
                  finalText: null,
                  costUsd: 0.01,
                  warnings: [],
                  error: null
                })),
                cancel: async () => {}
              }
            }
            return d.startAgent(req)
          }
        }
      }
    })

    const ended = deferred<void>()
    manager.on('event', (_p, _r, type) => {
      if (type === 'run_finished') {
        // Curator must NOT have executed synchronously before run_finished listeners return.
        curatorCalledDuringEvent = curatorCalls.length > 0
        ended.resolve()
      }
    })

    const { runId } = await manager.start(dir, 'nested-feature', { taskSpec: 'Nested task' })
    await ended.promise
    expect(curatorCalledDuringEvent).toBe(false)
    expect(manager.activeRun(dir)?.state.status).toBe('finished')

    await curatorStarted.promise
    expect(curatorCalls).toHaveLength(1)
    expect(curatorCalls[0].cli).toBe('claude-code')
    expect(curatorCalls[0].permissions).toBe('read-only')

    curatorGate.resolve()
    await manager.curator.waitForIdle()

    const memory = new MemoryStore(dir, userMemDir)
    expect(memory.hasCuratedRun(runId)).toBe(true)
    expect(memory.readCandidates()).toHaveLength(1)
    expect(existsSync(memory.lessonsPath())).toBe(false)
  })

  it('handles run_failed asynchronously and logs Curator failures without altering run state', async () => {
    const failMachine = optInMachine({
      steps: [
        {
          type: 'loop',
          id: 'build',
          maxIterations: 1,
          onLimit: 'fail',
          steps: [
            { type: 'agent', id: 'implement', summary: 'Implements the task', role: 'roles/implementer.md', output: 'implementerReport' },
            { type: 'check', id: 'checks', command: 'npm test' }
          ]
        }
      ]
    })
    const dir = setupProject('mgr-failed', failMachine)
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const logSpy = vi.spyOn(diagnostics, 'logEvent')

    const manager = new PipelineManager(makeEnv(userMemDir, (req) => {
      if (req.label.endsWith(':curator')) {
        return { ok: false, error: { code: 'spawn_failed', message: 'CLI missing' } }
      }
      return { structured: { status: 'done', summary: 'impl', docsChanged: [], pipelineIssues: [] } }
    }, () => 1))

    const failed = deferred<void>()
    manager.on('event', (_p, _r, type) => { if (type === 'run_failed') failed.resolve() })
    const { runId } = await manager.start(dir, 'code-feature', { taskSpec: 'Fail' })
    await failed.promise
    await manager.curator.waitForIdle()

    expect(manager.activeRun(dir)?.state.status).toBe('failed')
    expect(manager.activeRun(dir)?.state.result).toBe('failure')
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-error',
      expect.objectContaining({ runId, message: 'CLI missing' }),
      'warn'
    )
    // Verify committed lessons.json was never created or written.
    expect(existsSync(join(dir, 'aide', 'memory', 'lessons.json'))).toBe(false)
    // Verify no stale curator state was persisted into state.json.
    const savedState = JSON.parse(readFileSync(join(dir, '.aide', 'runs', runId, 'state.json'), 'utf8')) as RunState
    expect(savedState.status).toBe('failed')
    expect(savedState.result).toBe('failure')
  })

  it('cancels active Curator CLI when forget() closes a project', async () => {
    const failMachine = optInMachine({
      steps: [
        {
          type: 'loop',
          id: 'build',
          maxIterations: 1,
          onLimit: 'fail',
          steps: [
            { type: 'agent', id: 'implement', summary: 'Implements the task', role: 'roles/implementer.md', output: 'implementerReport' },
            { type: 'check', id: 'checks', command: 'npm test' }
          ]
        }
      ]
    })
    const dir = setupProject('mgr-forget', failMachine)
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const curatorStarted = deferred<void>()
    const curatorResult = deferred<HeadlessResult>()
    let cancelCalled = false

    const baseEnv = makeEnv(userMemDir, () => ({ structured: { status: 'done', summary: 'impl', docsChanged: [], pipelineIssues: [] } }), () => 1)
    const manager = new PipelineManager({
      ...baseEnv,
      deps: (p) => {
        const d = baseEnv.deps(p)
        return {
          ...d,
          startAgent: (req) => {
            if (req.label.endsWith(':curator')) {
              curatorStarted.resolve()
              return {
                result: curatorResult.promise,
                cancel: async () => {
                  cancelCalled = true
                  curatorResult.resolve({
                    ok: false,
                    sessionId: null,
                    structured: null,
                    finalText: null,
                    costUsd: null,
                    warnings: [],
                    error: { code: 'cancelled', message: 'cancelled' }
                  })
                }
              }
            }
            return d.startAgent(req)
          }
        }
      }
    })

    const failed = deferred<void>()
    manager.on('event', (_p, _r, type) => { if (type === 'run_failed') failed.resolve() })
    await manager.start(dir, 'code-feature', { taskSpec: 'Forget' })
    await failed.promise
    await curatorStarted.promise

    manager.forget(dir)
    await manager.curator.waitForIdle()
    expect(cancelCalled).toBe(true)
  })

  it('keeps run completion successful and logs pipeline-curator-error when curatorConfig throws', async () => {
    const dir = setupProject('mgr-throwing-config', optInMachine())
    const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const logSpy = vi.spyOn(diagnostics, 'logEvent')

    const baseEnv = makeEnv(userMemDir, (req) => {
      if (req.label.endsWith(':review')) {
        return { structured: { verdict: 'accept', blocking: [], non_blocking: [], summary: 'ok', pipelineIssues: [] } }
      }
      return { structured: { status: 'done', summary: 'ok', docsChanged: [], pipelineIssues: [] } }
    })

    const manager = new PipelineManager({
      ...baseEnv,
      curatorConfig: () => {
        throw new Error('broken curator config provider')
      }
    })

    const ended = deferred<void>()
    manager.on('event', (_p, _r, type) => { if (type === 'run_finished') ended.resolve() })
    const { runId } = await manager.start(dir, 'code-feature', { taskSpec: 'Config error isolation' })
    await ended.promise
    await manager.curator.waitForIdle()

    // Run completion and persisted report/state are completely unaffected by the throwing Curator config provider.
    expect(manager.activeRun(dir)?.state.status).toBe('finished')
    expect(manager.activeRun(dir)?.state.result).toBe('success')
    expect(manager.report(dir, runId)).toMatchObject({ result: 'success' })
    expect(logSpy).toHaveBeenCalledWith(
      'pipeline-curator-error',
      expect.objectContaining({ runId, projectPath: dir, message: 'broken curator config provider' }),
      'warn'
    )
  })

  it('enforces model allowlists on Curator resolved CLI and configured model (REQ-7)', async () => {
    const configs: Record<string, CliModelSharingConfig> = {
      codex: { restrictModels: true, allowedModels: ['gpt-5'], autoCheckModels: false },
      'claude-code': { restrictModels: true, allowedModels: [], autoCheckModels: false },
      'open-code': { restrictModels: true, allowedModels: ['opencode/hy4-flash-free'], autoCheckModels: false },
      devin: { restrictModels: false, allowedModels: [], autoCheckModels: false }
    }

    const logSpy = vi.spyOn(diagnostics, 'logEvent')
    try {
      // 1. Disallowed explicit model on resolved CLI (inherited from machine.defaults.cli = 'codex') blocks Curator before startAgent.
      const dir1 = makeDir('curator-model-disallowed')
      const memDir1 = join(dir1, '.aide', 'memory')
      const runId1 = 'run-disallowed'
      createStoredRun(
        dir1,
        runId1,
        optInMachine({ defaults: { cli: 'codex' } }),
        { status: 'failed', result: 'failure', history: [makeVisit('implement', 1, 'fail')] }
      )
      const startSpy1 = vi.fn()
      const curator1 = new PipelineCurator({
        runStore: (p) => new RunStore(join(p, '.aide', 'runs')),
        memoryStore: (p) => new MemoryStore(p, memDir1),
        memoryDir: () => memDir1,
        startAgent: startSpy1,
        checkHeadlessCli: () => null,
        checkHeadlessModel: (cli, model) => {
          const res = checkModelAllowed(cli, model, configs[cli])
          return res.allowed ? null : res.reason
        },
        resolveConfig: () => ({ enabled: true, model: 'o3-disallowed', timeoutMs: MIN_CURATOR_TIMEOUT_MS })
      })
      curator1.enqueue(dir1, runId1)
      await curator1.waitForIdle()
      expect(startSpy1).not.toHaveBeenCalled()
      expect(logSpy).toHaveBeenCalledWith(
        'pipeline-curator-error',
        expect.objectContaining({
          runId: runId1,
          cli: 'codex',
          model: 'o3-disallowed',
          message: expect.stringContaining('Model "o3-disallowed" is not allowed for CLI "codex"')
        }),
        'warn'
      )

      // 2. Default-only CLI rejects explicit model, but allows omitted model.
      const dir2 = makeDir('curator-model-default-only')
      const memDir2 = join(dir2, '.aide', 'memory')
      createStoredRun(
        dir2,
        'run-default-only-bad',
        optInMachine({ defaults: { cli: 'claude-code' } }),
        { status: 'failed', result: 'failure', history: [makeVisit('implement', 1, 'fail')] }
      )
      const startSpy2 = vi.fn()
      const curator2 = new PipelineCurator({
        runStore: (p) => new RunStore(join(p, '.aide', 'runs')),
        memoryStore: (p) => new MemoryStore(p, memDir2),
        memoryDir: () => memDir2,
        startAgent: startSpy2,
        checkHeadlessCli: () => null,
        checkHeadlessModel: (cli, model) => {
          const res = checkModelAllowed(cli, model, configs[cli])
          return res.allowed ? null : res.reason
        },
        resolveConfig: () => ({ enabled: true, cli: 'claude-code', model: 'sonnet', timeoutMs: MIN_CURATOR_TIMEOUT_MS })
      })
      curator2.enqueue(dir2, 'run-default-only-bad')
      await curator2.waitForIdle()
      expect(startSpy2).not.toHaveBeenCalled()

      // 3. Allowed cases wired through PipelineManager: omitted model on default-only CLI, OpenCode #variant, and unrestricted CLI all invoke Curator.
      const cases: Array<{ name: string; cli: string; model?: string }> = [
        { name: 'default-only-omitted', cli: 'claude-code', model: undefined },
        { name: 'opencode-variant', cli: 'open-code', model: 'opencode/hy4-flash-free#high' },
        { name: 'unrestricted', cli: 'devin', model: 'any-model' }
      ]
      for (const tc of cases) {
        const failMachine = optInMachine({
          defaults: { cli: 'codex' },
          steps: [
            {
              type: 'loop',
              id: 'build',
              maxIterations: 1,
              onLimit: 'fail',
              steps: [
                { type: 'agent', id: 'implement', summary: 'Implements', role: 'roles/implementer.md', output: 'implementerReport' },
                { type: 'check', id: 'checks', command: 'npm test' }
              ]
            }
          ]
        })
        const dir = setupProject(`mgr-curator-model-${tc.name}`, failMachine)
        const userMemDir = join(dir, '.aide', 'users', 'alice', 'memory')
        const curatorRequests: AgentRequest[] = []
        const baseEnv = makeEnv(userMemDir, (req) => {
          if (req.label.endsWith(':curator')) {
            curatorRequests.push(req)
            const out: CuratorOutput = {
              outcome: 'NOOP',
              lesson: { title: '', rule: '', steps: [], linkedFiles: [], reason: '' },
              pipelineIssue: { summary: '', suggestion: '', evidence: '' }
            }
            return { structured: out }
          }
          return { structured: { status: 'done', summary: 'impl', docsChanged: [], pipelineIssues: [] } }
        }, () => 1)
        const manager = new PipelineManager({
          ...baseEnv,
          headlessClis: () => ['codex', 'claude-code', 'open-code', 'devin'],
          checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, configs[cli]),
          curatorConfig: () => ({ enabled: true, cli: tc.cli, ...(tc.model ? { model: tc.model } : {}) })
        })
        const failed = deferred<void>()
        manager.on('event', (_p, _r, type) => { if (type === 'run_failed') failed.resolve() })
        await manager.start(dir, 'code-feature', { taskSpec: tc.name })
        await failed.promise
        await manager.curator.waitForIdle()
        expect(curatorRequests).toHaveLength(1)
        expect(curatorRequests[0].cli).toBe(tc.cli)
        expect(curatorRequests[0].model).toBe(tc.model)
      }
    } finally {
      logSpy.mockRestore()
    }
  })
})
