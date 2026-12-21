import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PipelineManager } from '../manager'
import { claudeHeadless } from '../headless/claudeHeadless'
import { codexHeadless } from '../headless/codexHeadless'
import { antigravityHeadless } from '../headless/antigravityHeadless'
import type { HeadlessCapability } from '../headless/types'
import { getSessionsDir } from '../../pty/cliTools/claudeCodeScanner'
import { ENGINE_VERSION } from '../engine/compat'
import { parsePorcelain } from '../git'
import type { MachineDefinition } from '../engine/types'
import type { JournalEntry } from '../../../shared/plan'
import { PlanService, SHIFT_NOTE_MAX_CHARS } from './planService'

// Opt-in live persistence test against real CLIs: exercises
//   decision(machine A) -> escalation -> retry -> decision(machine B)
// inside one persistent Orchestrator shift.
// Run with one or more of:
//   AIDE_LIVE_CLAUDE=1 npx vitest run orchestratorPersistence.live
//   AIDE_LIVE_CODEX=1 npx vitest run orchestratorPersistence.live
//   AIDE_LIVE_ANTIGRAVITY=1 npx vitest run orchestratorPersistence.live
const claude = process.env.AIDE_LIVE_CLAUDE === '1'
const codex = process.env.AIDE_LIVE_CODEX === '1'
const antigravity = process.env.AIDE_LIVE_ANTIGRAVITY === '1'
if (claude || codex || antigravity) vi.setConfig({ testTimeout: 600_000 })

function makeMachineA(cli: string): MachineDefinition {
  return {
    id: 'machine-a',
    name: 'Machine A',
    description: 'Creates a greeting artifact with targetFile and optional mode',
    engineVersion: ENGINE_VERSION,
    params: {
      targetFile: { type: 'string', description: 'Output file path to create' },
      mode: { type: 'string', required: false, description: 'Optional mode label' }
    },
    defaults: { cli },
    steps: [
      {
        type: 'agent',
        id: 'implement',
        role: 'roles/implementer.md',
        summary: 'Implements task A',
        output: 'implementerReport',
        task: 'Create {{params.targetFile}}',
        escalateIf: "outputs.implement.status != 'done'",
        escalateMessage: 'The implementer stopped and asks for concrete retry guidance to complete the task.'
      },
      {
        type: 'commit',
        id: 'commit',
        review: 'algorithmic',
        prep: { type: 'agent', id: 'prep', role: 'roles/implementer.md', summary: 'Prepares commit', output: 'commitPrep', session: 'new' }
      }
    ]
  } as unknown as MachineDefinition
}

function makeMachineB(cli: string): MachineDefinition {
  const machineA = makeMachineA(cli)
  return {
    id: 'machine-b',
    name: 'Machine B',
    description: 'Verifies the artifact and writes a report using reportPath and strict flag',
    engineVersion: ENGINE_VERSION,
    params: {
      reportPath: { type: 'string', description: 'Path to verification report' },
      strict: { type: 'boolean', description: 'Whether to enable strict verification' }
    },
    defaults: { cli },
    steps: [
      {
        type: 'agent',
        id: 'implement',
        role: 'roles/implementer.md',
        summary: 'Verifies task B',
        output: 'implementerReport',
        task: 'Verify and write {{params.reportPath}}'
      },
      machineA.steps[1]
    ]
  } as unknown as MachineDefinition
}

describe.skipIf(!claude && !codex && !antigravity)('persistent Orchestrator shift (live)', () => {
  const dirs: string[] = []
  const claudeDirs: string[] = []

  afterAll(() => {
    for (const dir of claudeDirs) rmSync(getSessionsDir(dir), { recursive: true, force: true })
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  async function runPersistentScenario(
    cli: 'claude-code' | 'codex' | 'antigravity',
    adapter: HeadlessCapability,
    extra: { model?: string; effort?: string; maxBudgetUsd?: number } = {}
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), `aide-live-persist-${cli}-`))
    dirs.push(dir)
    if (cli === 'claude-code') claudeDirs.push(dir)

    mkdirSync(join(dir, 'aide', 'pipelines', 'roles'), { recursive: true })
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'aide', 'pipelines', 'machine-a.json'), JSON.stringify(makeMachineA(cli)))
    writeFileSync(join(dir, 'aide', 'pipelines', 'machine-b.json'), JSON.stringify(makeMachineB(cli)))
    writeFileSync(join(dir, 'aide', 'pipelines', 'roles', 'implementer.md'), 'role')
    writeFileSync(
      join(dir, 'docs', 'spec.md'),
      '# Demo Spec\n\n- Task A creates `greeting.txt` with content `hello persistent` (mode `"standard"`).\n- If Task A asks for confirmation on content, instruct it to retry and write `hello persistent`.\n- Task B verifies `greeting.txt` and writes `report.md` with `strict: true`.\n',
      'utf8'
    )

    let implCalls = 0
    let commitCount = 0
    const proxy = process.env.AIDE_LIVE_PROXY
    const env = proxy ? { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1' } : process.env

    const manager = new PipelineManager({
      runsRoot: (p) => join(p, '.aide', 'runs'),
      libraryDirs: (p) => [{ dir: join(p, 'aide', 'pipelines'), source: 'shared' }],
      headlessClis: () => [cli],
      deps: () => ({
        startAgent: (request) => {
          if (request.label.includes('plan-orchestrator')) {
            return adapter.run({
              ...request,
              env,
              ...(extra.maxBudgetUsd !== undefined ? { maxBudgetUsd: extra.maxBudgetUsd } : {})
            })
          }
          if (request.label.endsWith(':prep')) {
            return {
              result: Promise.resolve({
                ok: true,
                sessionId: `mock-prep-${commitCount + 1}`,
                structured: { commitMessage: 'Complete task\n\nCo-Authored-By: AIDE <aide@basov.link>', excluded: [], pipelineIssues: [] },
                finalText: null,
                costUsd: 0,
                warnings: [],
                error: null
              }),
              cancel: async () => {}
            }
          }
          implCalls++
          const structured = implCalls === 1
            ? { status: 'blocked', summary: 'Need confirmation on exact text to write to greeting.txt.', docsChanged: [], pipelineIssues: [] }
            : { status: 'done', summary: `Completed implement call #${implCalls}.`, docsChanged: [], pipelineIssues: [] }
          return {
            result: Promise.resolve({
              ok: true,
              sessionId: `mock-impl-${implCalls}`,
              structured,
              finalText: null,
              costUsd: 0,
              warnings: [],
              error: null
            }),
            cancel: async () => {}
          }
        },
        runCheck: () => { throw new Error('no checks') },
        git: {
          workingDiff: async () => '',
          stagedDiff: async () => '',
          status: async () => parsePorcelain('M  greeting.txt\0'),
          stagedRecordPaths: async () => [],
          headSha: async () => `head-${commitCount}`,
          commitIndex: async (_cwd, message) => {
            commitCount++
            return { sha: `sha-${commitCount}`, files: ['greeting.txt'], message }
          }
        }
      })
    })

    const plans = new PlanService(manager, {
      userDir: (p) => join(p, '.aide', 'plans'),
      headSha: async () => `head-${commitCount}`,
      commitsSince: async () => []
    })

    plans.create(dir, {
      id: 'persist-demo',
      title: 'Persistent Orchestrator Demo',
      goal: 'Create greeting.txt with Machine A and verify it with Machine B',
      spec: 'docs/spec.md',
      orchestrator: {
        cli,
        ...(extra.model ? { model: extra.model } : {}),
        ...(extra.effort ? { effort: extra.effort } : {}),
        persistent: true,
        escalations: ['step'],
        prompt: [
          'Always follow docs/spec.md.',
          'For task "create": answer verdict "next" with targetFile="greeting.txt" and mode="standard".',
          'When task "create" raises a step escalation asking what text to write: answer verdict "answer", action "retry", with text "Write hello persistent into greeting.txt and finish."',
          'For task "verify": answer verdict "next" with reportPath="report.md" and strict=true.'
        ].join(' ')
      },
      tasks: [
        { id: 'create', title: 'Create greeting artifact', machine: 'machine-a', spec: 'docs/spec.md', acceptance: ['Write greeting.txt with hello persistent'] },
        { id: 'verify', title: 'Verify greeting artifact', machine: 'machine-b', after: ['create'], spec: 'docs/spec.md', acceptance: ['Write report.md with strict verification'] }
      ]
    })
    plans.approve(dir, 'persist-demo')
    plans.activate(dir, 'persist-demo')
    await plans.run(dir)

    const deadline = Date.now() + 540_000
    for (;;) {
      const snap = plans.snapshot(dir)
      if (snap.autopilot?.status === 'finished' || snap.autopilot?.status === 'held') break
      if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(snap.autopilot)}`)
      await new Promise((r) => setTimeout(r, 500))
    }

    const snap = plans.snapshot(dir)
    expect(snap.autopilot?.status, JSON.stringify(snap.autopilot)).toBe('finished')
    const decisions = snap.journal.filter((e): e is Extract<JournalEntry, { kind: 'decision' }> => e.kind === 'decision')
    expect(decisions).toHaveLength(3)

    // Decision 1 (machine A): fresh bootstrap in shift #1.
    expect(decisions[0]).toMatchObject({ task: 'create', verdict: 'next', shiftId: 1, resumed: false })
    // Decision 2 (escalation): resumed in shift #1, answers retry.
    expect(decisions[1]).toMatchObject({ task: 'create', verdict: 'answer', shiftId: 1, resumed: true })
    expect(decisions[1].escalation?.action).toBe('retry')
    // Decision 3 (machine B): resumed in shift #1 with machine B's schema.
    expect(decisions[2]).toMatchObject({ task: 'verify', verdict: 'next', shiftId: 1, resumed: true })

    // Verify decisions 2 and 3 resumed the same real CLI session id.
    const rec2 = plans.decisionRecord(dir, 'persist-demo', 2)
    const rec3 = plans.decisionRecord(dir, 'persist-demo', 3)
    const resume2 = (rec2.inputs[0] as { resumeSessionId?: string | null })?.resumeSessionId
    const resume3 = (rec3.inputs[0] as { resumeSessionId?: string | null })?.resumeSessionId
    expect(resume2).toBeTruthy()
    expect(resume3).toBe(resume2)

    // Verify shift cleaned up on finish and shiftNote was saved and clipped.
    expect(snap.autopilot?.shift?.sessionId).toBeNull()
    expect(snap.autopilot?.shift?.inFlight).toBeNull()
    expect(snap.autopilot?.lastShiftNote?.text.length).toBeGreaterThan(0)
    expect(snap.autopilot?.lastShiftNote?.text.length).toBeLessThanOrEqual(SHIFT_NOTE_MAX_CHARS)
    expect(snap.autopilot?.lastShiftNote?.endedReason).toBe('finished')
  }

  it.runIf(claude)('Claude Code persists one shift across machine A -> escalation -> retry -> machine B', async () => {
    await runPersistentScenario('claude-code', claudeHeadless, { model: 'haiku', effort: 'low', maxBudgetUsd: 0.5 })
  })

  it.runIf(codex)('Codex persists one shift across machine A -> escalation -> retry -> machine B', async () => {
    await runPersistentScenario('codex', codexHeadless, { effort: 'low' })
  })

  it.runIf(antigravity)('Antigravity persists one shift across machine A -> escalation -> retry -> machine B', async () => {
    await runPersistentScenario('antigravity', antigravityHeadless, { effort: 'low' })
  })
})
