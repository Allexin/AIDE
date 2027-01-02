import { randomUUID } from 'crypto'
import type { HistoryEntry } from '../../pty/cliTools/types'
import type { HeadlessRun, HeadlessRunOptions } from '../headless/types'
import type { ProcessHandle } from '../processRunner'
import type { CommitIndexOptions, CommitResult, FileChange, IndexCommit } from '../git'
import { checkCommitCoverage } from '../git'
import { commitSkipReason, resolveCommitRepos, rootSetup, type GitSetup } from '../gitConfig'
import { unavailableDiff, type ShadowStore, type ShadowTarget } from '../shadow'
import { logEvent } from '../../diagnostics'
import { clip, type PipelineEventType } from '../events'
import { inputRef, type AgentInputRecord } from '../../../shared/pipelineMachine'
import { walkSteps } from '../../../shared/pipelineMachine'
import { skippedCommitReason } from '../../../shared/pipelineCommits'
import { freezeLessonsSnapshot, type LessonsSnapshot } from '../../../shared/pipelineMemory'
import type { Actor, AgentStep, Amendment, CheckStep, EscalationTo, OrchestratorHandling, CommitStep, Escalation, EscalationAnswer, LoopFeedback, MachineDefinition, NodeVisit, Outcome, PlanTaskLink, RunState } from './types'
import { evaluateCondition, renderCommand, stringifyValue, templateRefs, type Scope } from './expressions'
import { resolveSchema, validateAgainstSchema, BUILTIN_SCHEMAS } from './schema'
import { DEFAULT_TIMEOUT_MIN, actorName, buildLessonsSection, buildPipelineContext, buildSystemAppend, buildTaskPrompt, describeCondition, feedbackSections, invalidOutputPrompt, outputContract, stepSummary, stepSwitchPrompt } from './context'
import { MachineTree, blockLimit, type DescendContext, type TreeBlock, type TreeLeaf, type TreeNode } from './tree'
import { currentStartCommits, lockLessonsSnapshot, type RunStore, type StoredMachine } from './runStore'
import { compactReport } from './reportView'
import { checkFailureLines, limitResetTime } from './failures'
import { validateParams } from './library'

/**
 * Deterministic executor of one pipeline run (plan §1, §3, §4).
 *
 * The run walks the machine's step tree top to bottom. A step inside a loop can
 * send control back to the start of an enclosing loop (a failed check, a
 * rejected gate, a `repeatIf`, commit review problems); the loop then starts its
 * next iteration with that feedback, up to its limit. Agent failures (crash,
 * limit, timeout, unusable output) are not part of the flow: they raise an engine
 * escalation that the orchestrator or the user answers with retry or stop.
 */

export interface AgentRequest extends Omit<HeadlessRunOptions, 'env'> {
  cli: string
}

export interface EngineDeps {
  startAgent(request: AgentRequest): HeadlessRun
  runCheck(options: { commandLine: string; cwd: string; timeoutMs: number; label: string; onOutput(text: string): void }): ProcessHandle
  /**
   * Reads take the run's git setup (`RunState.git`) and span its repos, or the one
   * named by `repoId`, with project-relative paths; `headSha` and `commitIndex` run in one repo.
   */
  git: {
    workingDiff(scope: GitSetup): Promise<string>
    stagedDiff(scope: GitSetup, repoId?: string): Promise<string>
    status(scope: GitSetup, repoId?: string): Promise<FileChange[]>
    stagedRecordPaths(scope: GitSetup, repoId?: string): Promise<string[]>
    headSha(cwd: string): Promise<string | null>
    commitIndex(cwd: string, message: string, options?: CommitIndexOptions): Promise<IndexCommit>
    /** Problems with the run's repos (gone, no longer a work-tree top level); checked when a run resumes. */
    checkRepos?(scope: GitSetup, projectPath: string): Promise<string[]>
  }
  /** Snapshots for runs without commits (no git, `commits: false`). Absent: such a run has the "diff unavailable" note. */
  shadow?: Pick<ShadowStore, 'snapshot' | 'diff' | 'changes' | 'remove'>
  readRole(machineDir: string, rolePath: string): string
  /** Pipeline event for the orchestrator feed and the UI. */
  emit(runId: string, type: PipelineEventType, data: Record<string, unknown>): void
  onStateChange?(state: RunState): void
  onTranscript?(runId: string, node: string, visit: number, entry: HistoryEntry): void
  /** Whether the account pool switches this CLI to another account on a usage limit: the orchestrator is not told then. */
  accountPool?(cli: string): boolean
  /** Output of a running check, after it is appended to the visit's check log. */
  onCheckOutput?(runId: string, node: string, visit: number, text: string): void
  /**
   * Called right before the last commit of a run linked to a plan task: marks the
   * task done and stages the plan file, so the status goes in with the work.
   * Returns how to take it back if the commit fails.
   */
  planCommit?(link: PlanTaskLink, findings: string[]): Promise<() => void>
}

const CHECK_OUTPUT_TAIL = 8000

type NodeResult =
  | { kind: 'done'; outcome: Outcome; output: unknown; sessionId?: string | null; costUsd?: number | null }
  | { kind: 'escalate'; message: string }
  | { kind: 'interrupted' }
  /** The CLI hit its usage limit: the run holds and resumes later, keeping the session. */
  | { kind: 'limited'; message: string; cli: string }
  /** The CLI is temporarily unavailable (model at capacity, overloaded, network): the engine retries the step. */
  | { kind: 'unavailable'; message: string; cli: string }

/** How often a step whose CLI is unavailable is retried, and for how long before the orchestrator is asked. */
export const UNAVAILABLE_RETRY_MS = 60_000
export const UNAVAILABLE_WINDOW_MS = 20 * 60_000

export interface RunReport {
  runId: string
  machine: { id: string; name: string }
  params: Record<string, unknown>
  result: 'success' | 'failure' | 'stopped'
  startedAt: string
  finishedAt: string
  startCommit: string | null
  /** HEAD of each repo when the run started; present only when the run has several repos (its keys are the repo ids, in config order). */
  startCommits?: Record<string, string | null>
  /** Why commit blocks were skipped (no git, `git.commits: false`); present only when the run skipped one. */
  commitsSkipped?: string
  /** Final iteration of every loop / commit block entered. */
  loops: Record<string, number>
  visits: Array<{ node: string; visit: number; outcome: string | null; durationMs: number | null; costUsd: number | null; error: string | null }>
  commits: CommitResult[]
  /** The last summary of each agent step, ordered by when that visit ended (visit and at absent in older reports). */
  summaries: Array<{ node: string; visit?: number; at?: string; summary: string }>
  nonBlockingFindings: string[]
  /** Every check step that ran: the command and its last result (absent in reports from before it existed). */
  checks?: Array<{ node: string; command: string; passed: boolean; runs: number }>
  /** Project-relative paths still changed in any repo when the run ended: work no commit step took (absent in interim and older reports, or when git could not be read). */
  uncommitted?: string[]
  /** Problems with the pipeline itself that agents reported (`pipelineIssues`), every visit. */
  pipelineIssues: Array<{ step: string; visit: number; issue: string }>
  amendments: Amendment[]
  escalations: Escalation[]
  /** What the CLIs reported; agent visits whose CLI reports no cost (Codex, Cursor, Devin) are not in it. */
  costUsd: number
  /** Agent visits without a reported cost (absent in older reports). */
  uncostedVisits?: number
}

const ESCALATION_ACTIONS: Record<Escalation['kind'], string[]> = {
  step: ['continue', 'retry', 'stop'],
  gate: ['continue', 'reject', 'stop'],
  limit: ['retry', 'continue', 'stop'],
  engine: ['retry', 'stop']
}

/** What the orchestrator gets about an escalation: the decision to make, not the whole log. */
export function compactEscalation(e: Escalation): Record<string, unknown> {
  return {
    escalationId: e.id,
    node: e.node,
    kind: e.kind,
    to: e.to,
    message: clip(e.message, 1200),
    actions: ESCALATION_ACTIONS[e.kind],
    ...(e.source ? { source: e.source, more: `pipeline_output step "${e.source.step}" visit ${e.source.visit}` } : {}),
    ...(e.orchestrator ? { orchestrator: { status: e.orchestrator.status, ...(e.orchestrator.reason ? { reason: clip(e.orchestrator.reason, 800) } : {}), ...(e.orchestrator.proposal ? { proposal: clip(e.orchestrator.proposal, 800) } : {}), ...(e.orchestrator.answer ? { wouldAnswer: { action: e.orchestrator.answer.action, text: clip(e.orchestrator.answer.text, 800) } } : {}) } } : {}),
    summary: `${e.kind} escalation at ${e.node}: ${clip(e.message.split('\n')[0], 160)}`
  }
}

export class PipelineRun {
  private machine: MachineDefinition
  private machineDir: string
  private tree: MachineTree
  private active: { cancel(): Promise<void> } | null = null
  private loop: Promise<void> | null = null
  private interruptRequested = false
  /** The current interruption is an amendment: the step restarts at once, without a run_stopped event. */
  private amending = false
  private limitTimer: ReturnType<typeof setTimeout> | null = null
  /** Ends the wait before the next attempt at an unavailable CLI when the run is paused. */
  private retryWake: (() => void) | null = null
  private readonly commits: CommitResult[] = []
  /** Settles when the report of a finished run is written and announced. */
  private ended: Promise<void> = Promise.resolve()
  /** Why the run ended, for a report built before the final one is written. */
  private endReason: string | null = null

  constructor(
    stored: StoredMachine,
    private readonly params: Record<string, unknown>,
    readonly state: RunState,
    private readonly store: RunStore,
    private readonly deps: EngineDeps
  ) {
    this.machine = stored.machine
    this.machineDir = stored.machineDir
    this.tree = new MachineTree(stored.machine)
    state.iterations ??= {}
    state.bonus ??= {}
    state.feedback ??= {}
    state.iterationStart ??= {}
    state.amendments ??= []
    state.commitRepos ??= resolveCommitRepos(stored.machine.steps, params, this.gitSetup()).repos
    currentStartCommits(state)
    lockLessonsSnapshot(state)
  }

  static create(stored: StoredMachine, params: Record<string, unknown>, runId: string, projectPath: string, store: RunStore, deps: EngineDeps, plan: { planTask?: PlanTaskLink; auto?: boolean; instructions?: string[]; git?: GitSetup; commitRepos?: Record<string, string>; lessonsSnapshot?: LessonsSnapshot } = {}): PipelineRun {
    const now = new Date().toISOString()
    const state: RunState = {
      runId,
      machineId: stored.machine.id,
      projectPath,
      ...(plan.planTask ? { planTask: plan.planTask } : {}),
      ...(plan.auto ? { planAuto: true } : {}),
      actors: 2,
      status: 'paused',
      current: null,
      visits: {},
      iterations: {},
      bonus: {},
      feedback: {},
      iterationStart: {},
      amendments: (plan.instructions ?? []).map((text) => ({ node: null, text, by: (plan.auto ? 'orchestrator' : 'strategist') as Actor, at: now })),
      limitResumeAt: null,
      outputs: {},
      history: [],
      escalations: [],
      sessions: {},
      git: plan.git ?? rootSetup(projectPath),
      ...(plan.commitRepos ? { commitRepos: plan.commitRepos } : {}),
      ...(plan.lessonsSnapshot ? { lessonsSnapshot: freezeLessonsSnapshot(plan.lessonsSnapshot) } : {}),
      startCommit: null,
      startCommits: {},
      result: null,
      startedAt: now,
      updatedAt: now,
      finishedAt: null
    }
    const run = new PipelineRun(stored, params, state, store, deps)
    state.current = run.tree.first(run.descendContext())
    store.create(state, stored, params)
    return run
  }

  get runId(): string { return this.state.runId }

  get definition(): MachineDefinition { return this.machine }

  /** Shallow copy of the run's current params (including any updates from escalation answers). */
  getParams(): Record<string, unknown> { return { ...this.params } }

  isActive(): boolean {
    return this.state.status === 'running' || this.state.status === 'pausing' || this.state.status === 'paused' || this.state.status === 'waiting' || this.state.status === 'stopped'
  }

  isFinal(): boolean {
    return this.state.status === 'finished' || this.state.status === 'failed'
  }

  /** Start (or continue after pause/stop) executing. Resolves when the loop yields. */
  async run(): Promise<void> {
    if (this.loop) return this.loop
    if (this.isFinal() || this.state.status === 'waiting') return
    const pending = this.pendingEscalation()
    if (pending) {
      // Stopped while an escalation was open: it still needs its answer.
      this.setStatus('waiting')
      this.deps.emit(this.runId, 'escalation', { ...compactEscalation(pending), summary: `still waiting for a decision at ${pending.node}` })
      return
    }
    this.clearLimitTimer()
    this.state.limitResumeAt = null
    this.state.limitCli = null
    if (this.state.history.length > 0 && this.state.current) {
      // Resuming: the repos the run started with must still be there.
      const problems = await this.deps.git.checkRepos?.(this.gitSetup(), this.state.projectPath).catch(() => []) ?? []
      if (problems.length) {
        this.raiseEngineEscalation(this.state.current, `The run's git repositories changed since it started:\n- ${problems.join('\n- ')}\n\nRestore them and retry, or stop the run.`)
        return
      }
    }
    if (this.state.startCommit === null && this.state.history.length === 0) {
      const setup = this.gitSetup()
      const starts: Record<string, string | null> = {}
      if (setup.mode === 'git') for (const repo of setup.repos) starts[repo.id] = await this.deps.git.headSha(repo.abs).catch(() => null)
      this.state.startCommits = starts
      this.state.startCommit = setup.mode === 'git' ? starts[setup.repos[0].id] ?? null : null
    }
    this.setStatus('running')
    this.loop = this.execute().finally(() => { this.loop = null })
    await this.loop
    // Not part of `loop`: a run that yields at an escalation must be free to continue at once.
    return this.ended
  }

  /** Finish the current step, then stop before the next one. */
  pause(): void {
    if (this.state.status === 'running') this.setStatus('pausing')
    this.retryWake?.()
  }

  /** Continue by hand (pipeline_resume): a CLI that was unavailable gets a new retry window. */
  resume(): Promise<void> {
    if (this.state.status !== 'running' && this.state.status !== 'pausing') this.state.unavailable = null
    return this.run()
  }

  /** Interrupt the current step now; the run can be resumed later from that step. */
  async stop(): Promise<void> {
    if (this.state.status === 'running' || this.state.status === 'pausing') {
      this.interruptRequested = true
      await this.active?.cancel()
      await this.loop
    } else if (this.state.status === 'paused' || this.state.status === 'waiting') {
      this.setStatus('stopped')
      this.deps.emit(this.runId, 'run_stopped', { node: this.state.current, summary: 'run stopped; resume with pipeline_resume' })
    }
  }

  /** AIDE is quitting and kills the running process: treat its result as an interruption, not a failure. */
  markInterrupting(): void {
    if (this.state.status === 'running' || this.state.status === 'pausing') this.interruptRequested = true
  }

  /** End the run for good (after stop or an escalation answered with stop). Resolves when its report is written. */
  async abandon(reason: string): Promise<void> {
    if (!this.isFinal()) this.finish('failure', `abandoned: ${reason}`)
    await this.ended
  }

  /**
   * Add an instruction to the run. A running agent step is interrupted and
   * resumed in its own session with the instruction; every later step sees it
   * in its context. Returns what happened.
   */
  async amend(text: string, by: Amendment['by']): Promise<'restarted' | 'noted'> {
    if (this.isFinal()) throw new Error('The run has already ended.')
    this.state.amendments!.push({ node: this.state.current, text, by, at: new Date().toISOString() })
    this.save()
    const step = this.tree.leaf(this.state.current)?.step
    if ((this.state.status !== 'running' && this.state.status !== 'pausing') || step?.type !== 'agent' || !this.active) return 'noted'
    const pausing = this.state.status === 'pausing'
    this.amending = true
    this.interruptRequested = true
    try {
      await this.active.cancel()
      await this.loop
    } finally {
      this.amending = false
    }
    void this.run()
    if (pausing) this.pause()
    return 'restarted'
  }

  /**
   * Switch to an edited machine file between steps (`pipeline_reload`). The run
   * keeps its position and loop state, so the steps and blocks it has state for
   * must still exist with the same kind. Returns the problems, empty on success.
   */
  reload(stored: StoredMachine): string[] {
    if (this.state.status === 'running' || this.state.status === 'pausing') return ['The run is executing a step; pause or stop it first (or reload while it waits on an escalation).']
    if (this.isFinal()) return ['The run has already ended.']
    const tree = new MachineTree(stored.machine)
    const problems: string[] = []
    const kindOf = (t: MachineTree, id: string): string | undefined => t.leaves.get(id)?.step.type ?? t.blocks.get(id)?.kind
    const ids = new Set([...(this.state.current ? [this.state.current] : []), ...Object.keys(this.state.iterations), ...this.state.escalations.filter((e) => !e.answer).map((e) => e.node)])
    for (const id of ids) {
      const before = kindOf(this.tree, id)
      const after = kindOf(tree, id)
      if (!after) problems.push(`"${id}" is part of the run's state but is no longer in the machine.`)
      else if (before && before !== after) problems.push(`"${id}" changed from ${before} to ${after}.`)
    }
    const commitRepos = resolveCommitRepos(stored.machine.steps, this.params, this.gitSetup())
    problems.push(...commitRepos.problems)
    if (problems.length) return problems
    this.state.commitRepos = commitRepos.repos
    this.machine = stored.machine
    this.machineDir = stored.machineDir
    this.tree = tree
    this.store.writeMachine(this.runId, stored)
    this.save()
    return []
  }

  /** Record an event that happened to the run from outside the engine (the account pool). */
  announce(type: PipelineEventType, data: Record<string, unknown>): void {
    this.deps.emit(this.runId, type, data)
  }

  /** Record what the plan's Orchestrator does with an open escalation. False when it is no longer open. */
  setOrchestratorHandling(escalationId: string, handling: OrchestratorHandling): boolean {
    const escalation = this.state.escalations.find((e) => e.id === escalationId)
    if (!escalation || escalation.answer) return false
    escalation.orchestrator = handling
    this.save()
    return true
  }

  /** Hand an open escalation to the Strategist after the Orchestrator passed it on (or could not decide). */
  forwardEscalation(escalationId: string, summary: string): boolean {
    const escalation = this.state.escalations.find((e) => e.id === escalationId)
    if (!escalation || escalation.answer) return false
    this.deps.emit(this.runId, 'escalation', { ...compactEscalation(escalation), forwarded: true, summary })
    return true
  }

  /**
   * Move the automatic resume of a run that waits for a usage limit — the account
   * pool switched the CLI to the account that is available soonest. Returns false
   * when the run is not waiting for a limit.
   */
  setLimitResume(at: string, summary: string): boolean {
    if (this.state.status !== 'stopped' || !this.state.limitCli) return false
    this.state.limitResumeAt = at
    this.save()
    this.scheduleLimitResume()
    // Only the account pool reschedules: it goes on with the run, the orchestrator is not told.
    this.deps.emit(this.runId, 'run_stopped', { next: this.state.current, reason: 'usage_limit', cli: this.state.limitCli, resumeAt: at, rescheduled: true, quiet: true, summary })
    return true
  }

  /** Re-arm the automatic resume after a usage limit (after an AIDE restart). */
  scheduleLimitResume(): void {
    this.clearLimitTimer()
    const at = this.state.limitResumeAt ? Date.parse(this.state.limitResumeAt) : NaN
    if (Number.isNaN(at) || this.state.status !== 'stopped') return
    // A minute of slack: limits reset on the minute and clocks differ.
    this.limitTimer = setTimeout(() => {
      this.limitTimer = null
      if (this.state.status === 'stopped' && this.state.limitResumeAt) void this.run()
    }, Math.max(0, at - Date.now()) + 60_000)
    this.limitTimer.unref?.()
  }

  private clearLimitTimer(): void {
    if (this.limitTimer) clearTimeout(this.limitTimer)
    this.limitTimer = null
  }

  pendingEscalation(): Escalation | null {
    return this.state.escalations.find((e) => e.answer === null) ?? null
  }

  async answer(escalationId: string, answer: Omit<EscalationAnswer, 'at'>): Promise<string | null> {
    const escalation = this.state.escalations.find((e) => e.id === escalationId)
    if (!escalation) return `Unknown escalation ${escalationId}.`
    if (escalation.answer) return `Escalation ${escalationId} was already answered.`
    if (answer.params && Object.keys(answer.params).length && answer.action !== 'stop') {
      const merged = { ...this.params, ...answer.params }
      const errors = validateParams(this.machine.params, merged)
      // A commit step's "repo" may come from the params.
      const commitRepos = resolveCommitRepos(this.machine.steps, merged, this.gitSetup())
      errors.push(...commitRepos.problems)
      if (errors.length) return `Invalid params:\n- ${errors.join('\n- ')}`
      Object.assign(this.params, answer.params)
      this.state.commitRepos = commitRepos.repos
      this.store.writeParams(this.runId, this.params)
    }
    escalation.answer = { ...answer, at: new Date().toISOString() }
    const node = escalation.node
    if (answer.action === 'stop') {
      this.save()
      this.finish('failure', `stopped at escalation: ${answer.text}`)
      await this.ended
      return null
    }
    const leaf = this.tree.leaf(node)
    switch (escalation.kind) {
      case 'engine':
        // retry (continue is treated the same): run the failed step again.
        this.state.current = node
        break
      case 'step':
        if (answer.action === 'retry' || !leaf) this.state.current = node
        else this.state.current = this.tree.next(leaf, this.descendContext())
        break
      case 'gate': {
        const approved = answer.action !== 'reject'
        this.state.outputs[node] = { approved, answer: answer.text, by: answer.by }
        this.store.writeOutput(this.runId, node, this.state.visits[node] ?? 1, this.state.outputs[node])
        const visit = [...this.state.history].reverse().find((h) => h.node === node)
        if (visit && !visit.finishedAt) { visit.outcome = approved ? 'ok' : 'fail'; visit.finishedAt = new Date().toISOString() }
        if (!leaf) break
        if (approved) { this.state.current = this.tree.next(leaf, this.descendContext()); break }
        const target = this.repeatTarget(leaf, leaf.step.type === 'gate' ? leaf.step.repeatLoop : undefined)
        if (!target) {
          // Outside a loop there is nothing to repeat: hold the run at the gate. Resume asks again; abandon ends it.
          this.state.visits[node] = Math.max(0, (this.state.visits[node] ?? 1) - 1)
          this.state.current = node
          this.setStatus('stopped')
          this.deps.emit(this.runId, 'run_stopped', { node, summary: `the gate "${node}" was rejected; the run holds there — pipeline_resume asks it again, abandon ends the run` })
          return null
        }
        this.repeat(target, { from: node, reason: `the gate "${node}" was rejected by ${actorName(answer.by)}`, details: answer.text })
        break
      }
      case 'limit': {
        const block = this.tree.blocks.get(node)
        if (!block) break
        if (answer.action === 'retry') {
          this.state.bonus[node] = (this.state.bonus[node] ?? 0) + 1
          this.repeat(block, this.state.feedback[node] ?? { from: node, reason: `${actorName(answer.by)} asked for another iteration`, details: answer.text })
        } else {
          this.state.current = this.tree.next(block, this.descendContext())
        }
        break
      }
    }
    // A repeat may have hit a loop limit and raised a new escalation.
    if (this.isFinal()) { await this.ended; return null }
    if (this.pendingEscalation()) return null
    if (this.state.current === null) { this.finish('success', null); await this.ended; return null }
    this.setStatus('paused')
    void this.run()
    return null
  }

  // ── Loop ──────────────────────────────────────────────────────────────────

  private async execute(): Promise<void> {
    if (!(await this.ensureBaseline())) return
    while (this.state.status === 'running' || this.state.status === 'pausing') {
      const id = this.state.current
      if (!id) { this.finish('success', null); return }
      const leaf = this.tree.leaf(id)
      if (!leaf) { this.finish('failure', `unknown step "${id}"`); return }
      const step = leaf.step
      // A run that already stood on a commit prep when commits became skipped (a stored run) goes on to the commit action.
      if (commitSkipReason(this.gitSetup()) && leaf.parent.kind === 'commit' && step.type === 'agent') { this.state.current = leaf.parent.id; continue }
      const visits = (this.state.visits[id] ?? 0) + 1
      this.state.visits[id] = visits

      if (step.type === 'gate') {
        this.recordVisit(id, visits, null)
        this.raise({ node: id, kind: 'gate', to: target(step.to), message: step.question })
        return
      }
      if (step.type === 'repeat') {
        // The feedback is the output of the step that ran before (usually the one the `if` tested).
        const previous = [...this.state.history].reverse().find((h) => h.finishedAt && h.node !== id)
        this.recordVisit(id, visits, 'ok')
        const target = this.tree.blocks.get(step.loop)
        if (!target) { this.finish('failure', `repeat step "${id}" names no loop "${step.loop}"`); return }
        this.repeat(target, { from: id, reason: step.reason ?? `step "${id}" started "${step.loop}" over`, details: previous ? stringifyValue(this.state.outputs[previous.node]) : '' })
        if (this.state.status !== 'running' && this.state.status !== 'pausing') return
        this.save()
        continue
      }

      // A visit cut off by an unavailable CLI or a usage limit goes on as the same record.
      const cut = [...this.state.history].reverse().find((h) => h.node === id)
      let visit: NodeVisit
      if (cut?.pendingRetry && cut.visit === visits) {
        visit = cut
        visit.outcome = null
        visit.finishedAt = null
        delete visit.pendingRetry
      } else {
        visit = { node: id, visit: visits, outcome: null, startedAt: new Date().toISOString(), finishedAt: null, sessionId: null, costUsd: null, error: null }
        this.state.history.push(visit)
      }
      this.save()
      this.deps.emit(this.runId, 'node_started', { node: id, visit: visits, type: step.type, summary: `${id} started (visit ${visits})` })

      let result: Exclude<NodeResult, { kind: 'unavailable' }>
      let paused = false
      for (;;) {
        let attempt: NodeResult
        try {
          attempt = step.type === 'agent' ? await this.runAgent(id, step, visit)
            : step.type === 'check' ? await this.runCheck(id, step, visit)
              : await this.runCommit(id, step, visit)
        } catch (err) {
          attempt = { kind: 'escalate', message: err instanceof Error ? err.message : String(err) }
        }
        if (attempt.kind !== 'unavailable') {
          result = attempt
          if (result.kind !== 'interrupted') this.state.unavailable = null
          break
        }
        if (this.interruptRequested) { visit.pendingRetry = true; result = { kind: 'interrupted' }; break }
        const unavailable = this.noteUnavailable(id, visit, attempt)
        if (unavailable) { result = { kind: 'escalate', message: unavailable }; break }
        visit.pendingRetry = true
        const next = await this.waitBeforeRetry()
        if (next === 'stop') { result = { kind: 'interrupted' }; break }
        if (next === 'pause') { result = { kind: 'interrupted' }; paused = true; break }
        delete visit.pendingRetry
      }
      if (paused) {
        visit.finishedAt = new Date().toISOString()
        visit.outcome = 'interrupted'
        this.state.visits[id] = visits - 1
        this.setStatus('paused')
        this.deps.emit(this.runId, 'run_paused', { next: id, summary: `run paused while ${id} waited for its CLI to become available; resume with pipeline_resume` })
        return
      }
      this.active = null

      visit.finishedAt = new Date().toISOString()
      if (result.kind === 'interrupted' || this.interruptRequested) {
        this.interruptRequested = false
        visit.outcome = 'interrupted'
        this.state.visits[id] = visits - 1 // an interrupted visit does not count
        this.setStatus('stopped')
        if (!this.amending) this.deps.emit(this.runId, 'run_stopped', { node: id, visit: visits, summary: `run stopped during ${id}; resume with pipeline_resume` })
        return
      }
      if (result.kind === 'limited') {
        visit.outcome = 'interrupted'
        visit.error = result.message
        visit.pendingRetry = true
        this.state.visits[id] = visits - 1
        this.holdForLimit(id, result.message, result.cli, visit.startedAt)
        return
      }
      if (result.kind === 'escalate') {
        visit.error = result.message
        this.raiseEngineEscalation(id, result.message, true)
        return
      }

      // What cut the visit off before (an unavailable CLI, a usage limit) has passed; `retries` keeps the count.
      visit.error = null
      if (result.sessionId) { visit.sessionId = result.sessionId; this.state.sessions[id] = result.sessionId }
      if (result.costUsd !== undefined) visit.costUsd = result.costUsd ?? null
      this.state.outputs[id] = result.output
      this.store.writeOutput(this.runId, id, visits, result.output)
      const outcome: Outcome = step.type === 'agent' ? this.agentOutcome(step, result.output) : result.outcome
      visit.outcome = outcome
      this.deps.emit(this.runId, 'node_finished', { node: id, visit: visits, outcome, summary: `${id} finished: ${outcome}` })
      if (step.type === 'check' && outcome === 'fail') this.deps.emit(this.runId, 'check_failed', { node: id, visit: visits, summary: `check ${id} failed (visit ${visits})` })
      if (step.type === 'agent') this.notePipelineIssues(id, visits, result.output)

      this.afterLeaf(leaf, outcome, result.output)
      if (this.state.status !== 'running' && this.state.status !== 'pausing') return
      if (this.state.current === null) { this.finish('success', null); return }
      this.save()
      if (this.state.status === 'pausing') {
        this.setStatus('paused')
        this.deps.emit(this.runId, 'run_paused', { next: this.state.current, summary: `run paused before ${this.state.current}; resume with pipeline_resume` })
        return
      }
    }
  }

  /**
   * The shadow baseline, before the first step: changes made before the run stay
   * out of its diff. Returns false when a stop or pause came in meanwhile; the run
   * then holds before its first step.
   */
  private async ensureBaseline(): Promise<boolean> {
    if (!commitSkipReason(this.gitSetup()) || this.state.shadow || this.state.shadowDisabled) return true
    await this.takeShadow('baseline')
    if (this.interruptRequested) {
      this.interruptRequested = false
      this.setStatus('stopped')
      if (!this.amending) this.deps.emit(this.runId, 'run_stopped', { node: this.state.current, summary: 'run stopped before its first step; resume with pipeline_resume' })
      return false
    }
    if (this.state.status === 'pausing') {
      this.setStatus('paused')
      this.deps.emit(this.runId, 'run_paused', { next: this.state.current, summary: `run paused before ${this.state.current}; resume with pipeline_resume` })
      return false
    }
    return true
  }

  private shadowTarget(): ShadowTarget {
    return { runId: this.runId, projectPath: this.state.projectPath, setup: this.gitSetup() }
  }

  /** Records the work tree as the checkpoint `run.diff` compares with; returns its sha, null with the shadow off. */
  private async takeShadow(label: string): Promise<string | null> {
    if (this.state.shadowDisabled) return null
    try {
      if (!this.deps.shadow) throw new Error('shadow snapshots are not available')
      this.state.shadow = await this.deps.shadow.snapshot(this.shadowTarget(), label)
      this.save()
      return Object.values(this.state.shadow)[0] ?? null
    } catch (err) {
      this.disableShadow(err)
      return null
    }
  }

  /** The shadow failed or hit a limit: the run goes on without a diff. */
  private disableShadow(err: unknown): void {
    this.state.shadowDisabled = (err instanceof Error ? err.message : String(err)).split('\n')[0]
    this.save()
    logEvent('pipeline.shadow_disabled', { runId: this.runId, reason: this.state.shadowDisabled }, 'warn')
  }

  /** Semantic outcome of a completed agent step: escalateIf → warn, repeatIf → fail, else inspect output fields. */
  private agentOutcome(step: AgentStep, output: unknown): Outcome {
    if (step.escalateIf && evaluateCondition(step.escalateIf, this.scope({}))) return 'warn'
    if (step.repeatIf && evaluateCondition(step.repeatIf, this.scope({}))) return 'fail'
    return agentOutputOutcome(output)
  }

  /** Where control goes after a leaf completed: an escalation, a loop repeat, or the next step. */
  private afterLeaf(leaf: TreeLeaf, outcome: Outcome, output: unknown): void {
    const step = leaf.step
    const id = leaf.id
    if (step.type === 'agent') {
      if (step.escalateIf && evaluateCondition(step.escalateIf, this.scope({}))) {
        const summary = (output as { summary?: unknown } | null)?.summary
        const message = (step.escalateMessage ?? `Step "${id}" asks for a decision (${describeCondition(step.escalateIf)}).`) + (typeof summary === 'string' && summary ? `\n\n${summary}` : '')
        this.raise({ node: id, kind: 'step', to: target(step.escalateTo), message: `${message}\n\nContinue goes on with the next step; retry runs "${id}" again.`, source: { step: id, visit: this.state.visits[id] ?? 1 } })
        return
      }
      if (step.repeatIf && evaluateCondition(step.repeatIf, this.scope({}))) {
        const target = this.repeatTarget(leaf, step.repeatLoop)
        if (target) { this.repeat(target, { from: id, reason: `step "${id}" reported that ${describeCondition(step.repeatIf)}`, details: stringifyValue(output) }); return }
      }
    }
    if (step.type === 'check' && outcome === 'fail') {
      const result = output as CheckOutput
      const command = result.command ?? step.command
      const target = this.repeatTarget(leaf, step.repeatLoop)
      if (target) this.repeat(target, { from: id, reason: `the check "${id}" (\`${command}\`) failed`, details: checkFeedback(result) })
      else this.raise({ node: id, kind: 'step', to: 'agent', message: `Check "${id}" (\`${command}\`) failed outside any loop. Continue ignores the failure; retry runs the check again.\n\n${checkFeedback(result, 2000)}`, source: { step: id, visit: this.state.visits[id] ?? 1 } })
      return
    }
    if (step.type === 'commit' && outcome === 'fail') {
      const issues = ((output as { issues?: string[] }).issues ?? []).map((issue) => `- ${issue}`).join('\n')
      this.repeat(leaf.parent, { from: id, reason: 'the commit review found problems with the prepared commit', details: issues })
      return
    }
    this.state.current = this.tree.next(leaf, this.descendContext())
  }

  private repeatTarget(leaf: TreeLeaf, loopId: string | undefined): TreeBlock | null {
    if (loopId) return this.tree.blocks.get(loopId) ?? null
    return this.tree.repeatable(leaf)[0] ?? null
  }

  /** Start the next iteration of a loop/commit block, or handle its limit. */
  private repeat(block: TreeBlock, feedback: Omit<LoopFeedback, 'iteration'>): void {
    const next = (this.state.iterations[block.id] ?? 1) + 1
    const limit = blockLimit(block) + (this.state.bonus[block.id] ?? 0)
    this.state.feedback[block.id] = { ...feedback, iteration: next }
    const unit = block.kind === 'commit' ? 'attempt' : 'iteration'
    if (next > limit) {
      const onLimit = block.step?.type === 'loop' || block.step?.type === 'commit' ? block.step.onLimit ?? 'escalate' : 'escalate'
      const message = `${block.kind === 'commit' ? 'Commit' : 'Loop'} "${block.id}" did not pass in ${limit} ${unit}${limit === 1 ? '' : 's'}. The last pass was repeated because ${feedback.reason}.`
      if (onLimit === 'fail') { this.finish('failure', message); return }
      const what = block.kind === 'commit' ? 'commit step' : 'loop'
      const source = this.state.visits[feedback.from] ? { step: feedback.from, visit: this.state.visits[feedback.from] } : undefined
      this.raise({ node: block.id, kind: 'limit', to: 'agent', message: `${message}\n\n${feedback.details.slice(-3000)}\n\nRetry grants one more ${unit}; continue leaves the ${what} as if it passed.`, source })
      return
    }
    this.state.iterations[block.id] = next
    this.state.iterationStart![block.id] = this.state.history.length
    this.clearNested(block)
    this.state.current = this.tree.restart(block, this.descendContext())
    this.deps.emit(this.runId, 'loop_repeated', { loop: block.id, iteration: next, from: feedback.from, summary: `${block.id} → ${unit} ${next}: ${clip(feedback.reason, 200)}` })
  }

  /** Nested loops start from scratch whenever an outer loop starts an iteration. */
  private clearNested(block: TreeBlock): void {
    for (const nested of this.tree.nestedLoops(block)) {
      delete this.state.iterations[nested.id]
      delete this.state.feedback[nested.id]
      delete this.state.bonus[nested.id]
      delete this.state.iterationStart![nested.id]
    }
  }

  private descendContext(): DescendContext {
    return {
      enterLoop: (block) => {
        this.state.iterations[block.id] = 1
        this.state.iterationStart![block.id] = this.state.history.length
        delete this.state.feedback[block.id]
        delete this.state.bonus[block.id]
        this.clearNested(block)
      },
      evaluate: (condition, block) => evaluateCondition(condition, this.scope({}, block)),
      skipCommits: () => commitSkipReason(this.gitSetup()) !== null
    }
  }

  /**
   * Values for conditions and templates. `run.iteration` is the iteration of the
   * innermost loop around `at` (default: the current step) — while descending
   * into a block, the current step is still the one that ran before it.
   */
  private scope(run: Record<string, unknown>, at?: TreeNode): Scope {
    const node = at ?? this.tree.leaf(this.state.current)
    const loop = node ? this.tree.repeatable(node)[0] : undefined
    return { params: this.params, outputs: this.state.outputs, run: { id: this.runId, iteration: loop ? this.state.iterations[loop.id] ?? 1 : 1, iterations: { ...this.state.iterations }, ...run } }
  }

  /** The run's git setup; runs stored before it existed worked in the project root's repo. */
  private gitSetup(): GitSetup {
    return this.state.git ?? rootSetup(this.state.projectPath)
  }

  /** Compute the `run.*` values an agent step actually references. */
  private async runValues(refs: string[]): Promise<Record<string, unknown>> {
    const wanted = new Set(refs.filter((r) => r.startsWith('run.')).map((r) => r.split('.')[1]))
    const values: Record<string, unknown> = {}
    const setup = this.gitSetup()
    if (commitSkipReason(setup)) {
      if (wanted.has('diff')) values.diff = await this.shadowDiff()
      if (wanted.has('stagedDiff')) values.stagedDiff = ''
      if (wanted.has('changedFiles')) values.changedFiles = (await this.shadowChanges()).map((c) => `${c.path} (${c.kind}${c.staged ? ', staged' : ''})`)
      return values
    }
    if (wanted.has('diff')) values.diff = await this.deps.git.workingDiff(setup)
    if (wanted.has('stagedDiff')) values.stagedDiff = await this.deps.git.stagedDiff(setup)
    if (wanted.has('changedFiles')) values.changedFiles = (await this.deps.git.status(setup)).map((c) => `${c.path} (${c.kind}${c.staged ? ', staged' : ''})`)
    return values
  }

  /** The changes since the last checkpoint, or the note when the shadow is off. */
  private async shadowDiff(): Promise<string> {
    if (!this.state.shadowDisabled) {
      try {
        if (!this.deps.shadow || !this.state.shadow) throw new Error('shadow snapshots are not available')
        return await this.deps.shadow.diff(this.shadowTarget(), this.state.shadow)
      } catch (err) {
        this.disableShadow(err)
      }
    }
    return unavailableDiff(this.state.shadowDisabled ?? 'unknown reason')
  }

  /** The files `shadowDiff` shows; with the shadow off, what git can tell (nothing in a project without git). */
  private async shadowChanges(): Promise<FileChange[]> {
    if (!this.state.shadowDisabled) {
      try {
        if (!this.deps.shadow || !this.state.shadow) throw new Error('shadow snapshots are not available')
        return await this.deps.shadow.changes(this.shadowTarget(), this.state.shadow)
      } catch (err) {
        this.disableShadow(err)
      }
    }
    return this.deps.git.status(this.gitSetup()).catch(() => [])
  }

  // ── Step kinds ────────────────────────────────────────────────────────────

  private async runAgent(id: string, node: AgentStep, visit: NodeVisit): Promise<NodeResult> {
    const cli = node.cli ?? this.machine.defaults?.cli
    if (!cli) return { kind: 'escalate', message: `Step "${id}" has no CLI.` }
    const schemaName = node.output ?? 'implementerReport'
    const schema = resolveSchema(schemaName, this.machine.schemas) ?? BUILTIN_SCHEMAS.implementerReport

    const refs = [...(node.inputs ?? []).map(inputRef), ...templateRefs(node.task ?? '')]
    const scope = this.scope(await this.runValues(refs))
    const context = buildPipelineContext(this.machine, id, this.state, this.params)
    const roleText = this.deps.readRole(this.machineDir, node.role)
    const contract = outputContract(schemaName, schema)
    const lessonsSection = buildLessonsSection(this.machine, node, this.state)
    const extraSections = lessonsSection ? [lessonsSection] : []
    const runDir = this.store.nodeRunDir(this.runId, id, visit.visit)
    let prompt = buildTaskPrompt(node, scope, feedbackSections(this.machine, id, this.state), (name, text) => this.store.writeInputFile(this.runId, id, visit.visit, name, text))

    // keep (default): continue this step's own session from its previous visit.
    // continue:<step>: continue that step's session (then our own, once we have one).
    let resumeSessionId: string | undefined
    const session = node.session ?? 'keep'
    if (session === 'keep') resumeSessionId = this.state.sessions[id]
    else if (session.startsWith('continue:')) {
      const target = session.slice('continue:'.length)
      resumeSessionId = this.state.sessions[id] ?? this.state.sessions[target]
      if (!resumeSessionId) return { kind: 'escalate', message: `Step "${id}" continues the session of "${target}", which has none yet.` }
    }
    // An earlier attempt at this same visit (stopped, amended, usage limit, or an
    // engine failure answered with retry) continues in its own session. The session
    // already holds the task, so only the continuation is sent: resending the task
    // made agents redo work they had finished (staging, bookkeeping).
    // The visit itself is the earlier attempt when its CLI was unavailable and it is being retried.
    const earlier = visit.error && visit.sessionId ? visit
      : [...this.state.history].reverse().find((h) => h !== visit && h.node === id && h.visit === visit.visit && (h.outcome === 'interrupted' || h.error))
    let lessonsInPrompt = false
    if (earlier?.sessionId) {
      resumeSessionId = earlier.sessionId
      const why = earlier.outcome === 'interrupted' ? 'was interrupted' : `ended with an error (${clip(earlier.error ?? '', 300)})`
      const added = (this.state.amendments ?? []).filter((a) => a.at >= earlier.startedAt).map((a) => `- ${a.text}`)
      prompt = [
        `Your previous attempt at this step ${why}. Continue from where you stopped: the work you already did is in the working tree, so check it and do not redo it.`,
        ...(added.length ? [`New instructions from ${actorName(this.state.amendments!.at(-1)!.by)}; they take precedence over the task where they conflict:`, ...added] : []),
        'Finish the step and give the final answer in the required format.'
      ].join('\n')
    } else if (resumeSessionId) {
      // The resumed conversation still carries the previous step's instructions, and
      // they outweigh a fresh system append (seen live: commit prep refused to stage
      // because the implement step had said "do not stage"). Restate the step in the
      // user message, which the agent reads last.
      const previous = [...this.state.history].reverse().find((h) => h.sessionId === resumeSessionId && h.finishedAt)
      if (previous && previous.node !== id) {
        prompt = stepSwitchPrompt(previous.node, id, stepSummary(node), roleText, context, contract, extraSections) + '\n\n' + prompt
        lessonsInPrompt = extraSections.length > 0
      }
    }
    // Include lessons once per request: when stepSwitchPrompt already carries them in `prompt`,
    // omit them from `systemAppend` so adapters that concatenate both (e.g. Codex) do not duplicate them.
    const systemAppend = buildSystemAppend(roleText, context, contract, lessonsInPrompt ? [] : extraSections)

    const timeoutMs = (node.timeoutMin ?? this.machine.defaults?.timeoutMin ?? DEFAULT_TIMEOUT_MIN) * 60_000
    const attempt = (attemptPrompt: string, sessionId: string | undefined, kind: AgentInputRecord['kind']): HeadlessRun => this.startAgent(id, visit.visit, kind, {
      cli,
      cwd: this.state.projectPath,
      runDir,
      prompt: attemptPrompt,
      systemAppend,
      permissions: node.permissions ?? 'write',
      outputSchema: schema,
      model: node.model ?? this.machine.defaults?.model,
      effort: node.effort ?? this.machine.defaults?.effort,
      resumeSessionId: sessionId,
      timeoutMs,
      label: `${cli}:${id}`,
      onSessionId: (sid) => { visit.sessionId = sid; this.save() },
      onEntry: (entry) => {
        this.store.appendTranscript(this.runId, id, visit.visit, entry)
        this.deps.onTranscript?.(this.runId, id, visit.visit, entry)
      }
    })

    let handle = attempt(prompt, resumeSessionId, earlier?.sessionId ? 'continuation' : 'task')
    this.active = handle
    let result = await handle.result
    if (result.error?.code === 'cancelled' || this.interruptRequested) return { kind: 'interrupted' }
    if (result.error?.code === 'limit') return { kind: 'limited', message: `${cli}: ${result.error.message}`, cli: String(cli) }
    if (result.error?.code === 'unavailable') return { kind: 'unavailable', message: `${cli}: ${result.error.message}`, cli: String(cli) }
    if (!result.ok) return { kind: 'escalate', message: `${cli} failed (${result.error?.code}): ${result.error?.message}` }

    let errors = validateAgainstSchema(result.structured, schema)
    if (errors.length > 0 && result.sessionId) {
      handle = attempt(invalidOutputPrompt(errors), result.sessionId, 'retry')
      this.active = handle
      result = await handle.result
      if (result.error?.code === 'cancelled' || this.interruptRequested) return { kind: 'interrupted' }
      if (result.error?.code === 'limit') return { kind: 'limited', message: `${cli}: ${result.error.message}`, cli: String(cli) }
      if (result.error?.code === 'unavailable') return { kind: 'unavailable', message: `${cli}: ${result.error.message}`, cli: String(cli) }
      if (!result.ok) return { kind: 'escalate', message: `${cli} failed (${result.error?.code}): ${result.error?.message}` }
      errors = validateAgainstSchema(result.structured, schema)
    }
    if (errors.length > 0) return { kind: 'escalate', message: `Output of "${id}" does not match "${schemaName}": ${errors.join('; ')}` }
    return { kind: 'done', outcome: 'ok', output: result.structured, sessionId: result.sessionId, costUsd: result.costUsd }
  }

  /** Start an agent CLI and keep what it was sent, for the run view. */
  private startAgent(node: string, visit: number, kind: AgentInputRecord['kind'], options: AgentRequest): HeadlessRun {
    this.store.appendAgentInput(this.runId, node, visit, {
      at: new Date().toISOString(),
      kind,
      cli: options.cli,
      model: options.model ?? null,
      effort: options.effort ?? null,
      permissions: options.permissions,
      resumeSessionId: options.resumeSessionId ?? null,
      prompt: options.prompt,
      systemAppend: options.systemAppend ?? ''
    })
    return this.deps.startAgent(options)
  }

  private async runCheck(id: string, node: CheckStep, visit: NodeVisit): Promise<NodeResult> {
    let output = ''
    let commandLine: string
    try {
      commandLine = renderCommand(node.command, this.scope({}))
    } catch (err) {
      return { kind: 'escalate', message: `Check "${id}": ${err instanceof Error ? err.message : String(err)}` }
    }
    const timeoutMs = (node.timeoutMin ?? this.machine.defaults?.timeoutMin ?? DEFAULT_TIMEOUT_MIN) * 60_000
    const handle = this.deps.runCheck({
      commandLine,
      cwd: this.state.projectPath,
      timeoutMs,
      label: `check:${id}`,
      onOutput: (text) => {
        output += text
        if (output.length > CHECK_OUTPUT_TAIL * 4) output = output.slice(-CHECK_OUTPUT_TAIL * 2)
        this.store.appendCheckLog(this.runId, id, visit.visit, text)
        this.deps.onCheckOutput?.(this.runId, id, visit.visit, text)
      }
    })
    this.active = handle
    const exit = await handle.done
    if (exit.cancelled || this.interruptRequested) return { kind: 'interrupted' }
    if (exit.spawnError) return { kind: 'escalate', message: `Check "${id}" could not start: ${exit.spawnError}` }
    const tail = output.slice(-CHECK_OUTPUT_TAIL)
    const note = exit.timedOut ? `\n(timed out after ${timeoutMs / 60_000} min)` : ''
    const passed = exit.exitCode === 0 && !exit.timedOut
    const result: CheckOutput = { exitCode: exit.exitCode, output: tail + note, log: this.store.checkLogPath(this.runId, id, visit.visit) }
    if (commandLine !== node.command) result.command = commandLine
    if (!passed) result.failures = checkFailureLines(this.store.readCheckLog(this.runId, id, visit.visit))
    return { kind: 'done', outcome: passed ? 'ok' : 'fail', output: result }
  }

  private async runCommit(id: string, node: CommitStep, visit: NodeVisit): Promise<NodeResult> {
    const prep = (this.state.outputs[node.prep.id] ?? {}) as { commitMessage?: string; excluded?: Array<{ path: string; reason: string }> }
    const message = prep.commitMessage ?? ''
    const excluded = prep.excluded ?? []
    const setup = this.gitSetup()
    const skip = commitSkipReason(setup)
    if (skip) return this.skipCommit(id, skip)
    const { repos } = setup as Extract<GitSetup, { mode: 'git' }>
    const repo = repos.find((r) => r.id === this.state.commitRepos?.[id])
    if (!repo) return { kind: 'escalate', message: `Commit step "${id}" has no repository: the project has several (${repos.map((r) => r.id).join(', ')}) and the step names none. Add "repo" to the step and reload the machine, or stop the run.` }
    // Coverage, staged AIDE record checks, and the staged diff are this repo's, paths project-relative; changes in other repos are not this step's business.
    const stagedRecords = await this.deps.git.stagedRecordPaths(setup, repo.id)
    const hasHead = stagedRecords.length > 0 ? (await this.deps.git.headSha(repo.abs).catch(() => null)) !== null : true
    const coverage = checkCommitCoverage(await this.deps.git.status(setup, repo.id), message, excluded.map((e) => e.path))
    const issues = [...stagedRecordIssues(stagedRecords, repo.path, hasHead), ...coverage.issues]
    if (issues.length) return { kind: 'done', outcome: 'fail', output: { issues } }

    if (node.review === 'agent' && node.reviewer) {
      const reviewer = node.reviewer
      const cli = reviewer.cli ?? this.machine.defaults?.cli
      if (!cli) return { kind: 'escalate', message: `Commit reviewer of "${id}" has no CLI.` }
      const stagedDiff = await this.deps.git.stagedDiff(setup, repo.id)
      const prompt = [
        'Review the prepared commit. Check that the index contains no junk (build output, temporary files, unrelated changes), that the excluded files are justified, and that the message describes the change.',
        `## Commit message\n\n${message}`,
        `## Excluded files\n\n${excluded.length ? excluded.map((e) => `- ${e.path}: ${e.reason}`).join('\n') : '(none)'}`,
        `## Staged diff\n\n${stagedDiff}`
      ].join('\n\n')
      const handle = this.startAgent(id, visit.visit, 'review', {
        cli,
        cwd: this.state.projectPath,
        runDir: this.store.nodeRunDir(this.runId, id, visit.visit),
        prompt,
        systemAppend: buildSystemAppend(this.deps.readRole(this.machineDir, reviewer.role), buildPipelineContext(this.machine, id, this.state, this.params), outputContract('commitReview', BUILTIN_SCHEMAS.commitReview)),
        permissions: 'read-only',
        outputSchema: BUILTIN_SCHEMAS.commitReview,
        model: reviewer.model ?? this.machine.defaults?.model,
        effort: reviewer.effort ?? this.machine.defaults?.effort,
        timeoutMs: (reviewer.timeoutMin ?? DEFAULT_TIMEOUT_MIN) * 60_000,
        label: `${cli}:${id}:review`,
        onEntry: (entry) => {
          this.store.appendTranscript(this.runId, id, visit.visit, entry)
          this.deps.onTranscript?.(this.runId, id, visit.visit, entry)
        }
      })
      this.active = handle
      const result = await handle.result
      if (result.error?.code === 'cancelled' || this.interruptRequested) return { kind: 'interrupted' }
      if (result.error?.code === 'limit') return { kind: 'limited', message: `${cli}: ${result.error.message}`, cli: String(cli) }
      if (result.error?.code === 'unavailable') return { kind: 'unavailable', message: `${cli}: ${result.error.message}`, cli: String(cli) }
      if (!result.ok) return { kind: 'escalate', message: `Commit reviewer failed (${result.error?.code}): ${result.error?.message}` }
      const errors = validateAgainstSchema(result.structured, BUILTIN_SCHEMAS.commitReview)
      if (errors.length) return { kind: 'escalate', message: `Commit review output invalid: ${errors.join('; ')}` }
      const verdict = result.structured as { verdict: string; issues: string[] }
      if (verdict.verdict !== 'accept') return { kind: 'done', outcome: 'fail', output: { issues: verdict.issues }, costUsd: result.costUsd }

      // Re-check immediately before committing in case an AIDE record file was staged while the reviewer ran.
      const lateRecords = await this.deps.git.stagedRecordPaths(setup, repo.id)
      if (lateRecords.length) {
        const lateHasHead = (await this.deps.git.headSha(repo.abs).catch(() => null)) !== null
        return { kind: 'done', outcome: 'fail', output: { issues: stagedRecordIssues(lateRecords, repo.path, lateHasHead) }, costUsd: result.costUsd }
      }
    }

    // The last commit of a run on a plan task marks the task done (in the working tree) and carries the Plan-Task trailer.
    const link = this.state.planTask
    const undo = link && this.isLastCommit(id) ? await this.deps.planCommit?.(link, this.nonBlockingFindings()) : undefined
    const commitMessage = link ? withPlanTrailer(message, link) : message
    let made: IndexCommit
    try {
      made = repo.path === '.'
        ? await this.deps.git.commitIndex(repo.abs, commitMessage)
        : await this.deps.git.commitIndex(repo.abs, commitMessage, { prefix: `${repo.path}/` })
    } catch (err) {
      undo?.()
      throw err
    }
    const commit: CommitResult = { ...made, repo: repo.id, files: repo.path === '.' ? made.files : made.files.map((file) => `${repo.path}/${file}`) }
    this.commits.push(commit)
    const several = repos.length > 1
    this.deps.emit(this.runId, 'commit_done', { node: id, sha: commit.sha, ...(several ? { repo: repo.id } : {}), summary: `committed ${several ? `in ${repo.id} ` : ''}${commit.sha.slice(0, 10)} ${commit.message.split('\n')[0]} (${commit.files.length} files)` })
    return { kind: 'done', outcome: 'ok', output: { ...commit, issues: [] } }
  }

  /**
   * A commit block where AIDE does not commit (spec §4): the task of the last one
   * is marked done as usual, and a checkpoint keeps this work out of the next `run.diff`.
   */
  private async skipCommit(id: string, reason: 'commits disabled' | 'no git'): Promise<NodeResult> {
    const link = this.state.planTask
    if (link && this.isLastCommit(id)) await this.deps.planCommit?.(link, this.nonBlockingFindings())
    const checkpoint = await this.takeShadow(`checkpoint ${id}`)
    this.deps.emit(this.runId, 'commit_skipped', { node: id, reason, checkpoint, summary: 'commit skipped: the project does not let AIDE commit' })
    return { kind: 'done', outcome: 'ok', output: { skipped: reason, checkpoint, issues: [] } }
  }

  /** Whether no commit step follows this one in the machine. */
  private isLastCommit(id: string): boolean {
    let last: string | null = null
    walkSteps(this.machine.steps, (step) => { if (step.type === 'commit') last = step.id })
    return last === id
  }

  private nonBlockingFindings(): string[] {
    return Object.values(this.state.outputs).flatMap((output) => {
      const findings = (output as { non_blocking?: unknown } | null)?.non_blocking
      return Array.isArray(findings) ? findings.filter((f): f is string => typeof f === 'string') : []
    })
  }

  // ── State transitions ─────────────────────────────────────────────────────

  /** A CLI usage limit: hold the run, keep the session, resume by itself when the limit resets (if the message says when). */
  private holdForLimit(node: string, message: string, cli: string, visitStartedAt: string): void {
    const resumeAt = limitResetTime(message, new Date())
    this.state.limitResumeAt = resumeAt?.toISOString() ?? null
    this.state.limitCli = cli
    this.setStatus('stopped')
    this.deps.emit(this.runId, 'run_stopped', {
      node,
      reason: 'usage_limit',
      cli,
      visitStartedAt,
      resumeAt: this.state.limitResumeAt,
      ...(this.deps.accountPool?.(cli) ? { quiet: true } : {}),
      message: clip(message, 400),
      summary: resumeAt
        ? `${node} hit a CLI usage limit; the run resumes by itself at ${resumeAt.toISOString()} (or earlier with pipeline_resume)`
        : `${node} hit a CLI usage limit; resume with pipeline_resume once it resets (the session is kept)`
    })
    this.scheduleLimitResume()
  }

  /**
   * A failed attempt because the CLI is unavailable. Returns the escalation message
   * once the retry window since the first such failure is over, else null (retry).
   */
  private noteUnavailable(node: string, visit: NodeVisit, result: { message: string; cli: string }): string | null {
    const now = Date.now()
    const previous = this.state.unavailable
    const unavailable = previous && previous.node === node
      ? previous
      : { node, cli: result.cli, since: new Date(now).toISOString(), attempts: 0, lastError: '' }
    unavailable.attempts += 1
    unavailable.lastError = clip(result.message, 400)
    this.state.unavailable = unavailable
    visit.error = result.message
    visit.retries = (visit.retries ?? 0) + 1
    this.save()
    const elapsed = now - Date.parse(unavailable.since)
    if (elapsed >= UNAVAILABLE_WINDOW_MS) {
      return `${result.cli} has been unavailable for ${Math.round(elapsed / 60_000)} min (${unavailable.attempts} attempts, retried every ${UNAVAILABLE_RETRY_MS / 60_000} min). Last error: ${result.message}`
    }
    this.deps.emit(this.runId, 'step_retrying', {
      node,
      visit: visit.visit,
      cli: result.cli,
      attempt: unavailable.attempts,
      since: unavailable.since,
      message: clip(result.message, 400),
      summary: `${node}: ${result.cli} is unavailable; retrying in ${UNAVAILABLE_RETRY_MS / 60_000} min (attempt ${unavailable.attempts})`
    })
    return null
  }

  /** Wait before the next attempt at an unavailable CLI; stop and pause end the wait at once. */
  private waitBeforeRetry(): Promise<'retry' | 'stop' | 'pause'> {
    if (this.state.status === 'pausing') return Promise.resolve('pause')
    return new Promise((resolve) => {
      const finish = (how: 'retry' | 'stop' | 'pause'): void => {
        clearTimeout(timer)
        this.active = null
        this.retryWake = null
        resolve(how)
      }
      const timer = setTimeout(() => finish('retry'), UNAVAILABLE_RETRY_MS)
      this.active = { cancel: async () => finish('stop') }
      this.retryWake = () => finish('pause')
    })
  }

  /** Pipeline issues an agent reported, as an event the UI and the event log keep (not sent to the orchestrator's wait). */
  private notePipelineIssues(node: string, visit: number, output: unknown): void {
    const issues = (output as { pipelineIssues?: unknown } | null)?.pipelineIssues
    if (Array.isArray(issues) && issues.some((i) => typeof i === 'string' && i.trim())) {
      this.deps.emit(this.runId, 'pipeline_issue', { node, visit, issues, summary: `${node} reported ${issues.length} pipeline issue(s)` })
    }
  }

  private recordVisit(id: string, visit: number, outcome: Outcome | null): void {
    const now = new Date().toISOString()
    this.state.history.push({ node: id, visit, outcome, startedAt: now, finishedAt: outcome ? now : null, sessionId: null, costUsd: null, error: null })
  }

  private raise(escalation: Omit<Escalation, 'id' | 'raisedAt' | 'answer'>): void {
    const entry: Escalation = { ...escalation, id: randomUUID().slice(0, 8), raisedAt: new Date().toISOString(), answer: null }
    this.state.escalations.push(entry)
    this.setStatus('waiting')
    this.deps.emit(this.runId, 'escalation', compactEscalation(entry))
  }

  /** Engine-level problem at `node`. `refundVisit` gives the failed visit back so a retry keeps the numbering. */
  private raiseEngineEscalation(node: string, message: string, refundVisit = false): void {
    if (refundVisit && this.state.visits[node]) this.state.visits[node] -= 1
    this.state.current = node
    this.raise({ node, kind: 'engine', to: 'agent', message })
  }

  private finish(result: 'success' | 'failure', reason: string | null): void {
    this.clearLimitTimer()
    this.state.limitResumeAt = null
    this.endReason = reason
    this.state.result = result
    this.state.finishedAt = new Date().toISOString()
    if (result === 'success') this.state.current = null
    this.setStatus(result === 'success' ? 'finished' : 'failed')
    this.ended = this.publishEnd(result, reason)
  }

  /** Write the report and announce the end. Follows the final state because the report's `uncommitted` list reads git. */
  private async publishEnd(result: 'success' | 'failure', reason: string | null): Promise<void> {
    let uncommitted: string[] | undefined
    try {
      uncommitted = (await this.deps.git.status(this.gitSetup())).map((c) => c.path)
    } catch { /* a report without the list is still the report */ }
    const report = this.buildReport(reason, uncommitted)
    this.store.writeReport(this.runId, report)
    this.deps.emit(this.runId, result === 'success' ? 'run_finished' : 'run_failed', {
      result,
      reason: reason ? clip(reason, 600) : null,
      summary: `run ${result}${reason ? `: ${clip(reason, 200)}` : ''}`,
      // Everything the orchestrator needs to update the plan; pipeline_report is only for more detail.
      report: compactReport(report)
    })
    // The run is over: nothing compares with its snapshots any more (a stopped or waiting run keeps them).
    if (commitSkipReason(this.gitSetup())) {
      try {
        await this.deps.shadow?.remove(this.runId)
      } catch (err) {
        logEvent('pipeline.shadow_remove_failed', { runId: this.runId, message: err instanceof Error ? err.message : String(err) }, 'warn')
      }
    }
  }

  buildReport(reason: string | null = this.endReason, uncommitted?: string[]): RunReport & { reason: string | null } {
    const durations = this.state.history.map((h) => ({
      node: h.node,
      visit: h.visit,
      outcome: h.outcome,
      durationMs: h.finishedAt ? Date.parse(h.finishedAt) - Date.parse(h.startedAt) : null,
      costUsd: h.costUsd,
      error: h.error
    }))
    const nonBlocking: string[] = []
    for (const output of Object.values(this.state.outputs)) {
      const o = output as Record<string, unknown> | null
      if (o && Array.isArray(o.non_blocking)) for (const f of o.non_blocking) if (typeof f === 'string') nonBlocking.push(f)
    }
    // The last summary of each agent step, in the order those visits ended: a later step's word supersedes an earlier one's.
    const lastVisit = new Map<string, NodeVisit>()
    for (const h of this.state.history) if (h.finishedAt && h.outcome !== 'interrupted') { lastVisit.delete(h.node); lastVisit.set(h.node, h) }
    const summaries: RunReport['summaries'] = []
    for (const [node, h] of lastVisit) {
      const o = this.state.outputs[node] as Record<string, unknown> | null | undefined
      if (o && typeof o.summary === 'string' && this.tree.leaf(node)?.step.type === 'agent') summaries.push({ node, visit: h.visit, at: h.finishedAt!, summary: o.summary })
    }
    // Pipeline issues from every visit, not only the last one of each step.
    const pipelineIssues: RunReport['pipelineIssues'] = []
    const seen = new Set<string>()
    for (const h of this.state.history) {
      if (!h.finishedAt || this.tree.leaf(h.node)?.step.type !== 'agent') continue
      const o = this.store.readOutput(this.runId, h.node, h.visit) as { pipelineIssues?: unknown } | undefined
      for (const issue of Array.isArray(o?.pipelineIssues) ? o.pipelineIssues : []) {
        if (typeof issue !== 'string' || !issue.trim() || seen.has(issue.trim())) continue
        seen.add(issue.trim())
        pipelineIssues.push({ step: h.node, visit: h.visit, issue: issue.trim() })
      }
    }
    const setup = this.gitSetup()
    let commitsSkipped: string | undefined
    for (const h of this.state.history) {
      if (this.tree.leaf(h.node)?.step.type !== 'commit' || h.outcome !== 'ok') continue
      commitsSkipped = skippedCommitReason(this.store.readOutput(this.runId, h.node, h.visit) ?? this.state.outputs[h.node]) ?? commitsSkipped
    }
    const checks = new Map<string, NonNullable<RunReport['checks']>[number]>()
    for (const h of this.state.history) {
      const step = this.tree.leaf(h.node)?.step
      if (step?.type !== 'check' || !h.finishedAt || (h.outcome !== 'ok' && h.outcome !== 'fail')) continue
      const output = this.store.readOutput(this.runId, h.node, h.visit) as CheckOutput | undefined
      const runs = (checks.get(h.node)?.runs ?? 0) + 1
      checks.delete(h.node) // keep the order of the last runs
      checks.set(h.node, { node: h.node, command: output?.command ?? step.command, passed: h.outcome === 'ok', runs })
    }
    return {
      runId: this.runId,
      machine: { id: this.machine.id, name: this.machine.name },
      params: this.params,
      result: this.state.result ?? 'stopped',
      reason,
      startedAt: this.state.startedAt,
      finishedAt: this.state.finishedAt ?? new Date().toISOString(),
      startCommit: this.state.startCommit,
      ...(setup.mode === 'git' && setup.repos.length > 1 ? { startCommits: this.state.startCommits } : {}),
      ...(commitsSkipped ? { commitsSkipped } : {}),
      loops: this.state.iterations,
      visits: durations,
      commits: this.commits.length ? this.commits : this.state.history.flatMap((h) => {
        const out = this.state.outputs[h.node] as { sha?: string; files?: string[]; message?: string; repo?: string } | undefined
        return this.tree.leaf(h.node)?.step.type === 'commit' && out?.sha ? [{ sha: out.sha, files: out.files ?? [], message: out.message ?? '', repo: out.repo ?? 'root' }] : []
      }),
      summaries,
      nonBlockingFindings: nonBlocking,
      checks: [...checks.values()],
      ...(uncommitted ? { uncommitted } : {}),
      pipelineIssues,
      amendments: this.state.amendments ?? [],
      escalations: this.state.escalations,
      costUsd: this.state.history.reduce((sum, h) => sum + (h.costUsd ?? 0), 0),
      uncostedVisits: this.state.history.filter((h) => h.finishedAt && h.costUsd === null && this.isAgentVisit(h.node)).length
    }
  }

  /** A visit that ran an agent CLI (an agent step, or a commit block with a reviewer). */
  private isAgentVisit(node: string): boolean {
    const step = this.tree.leaf(node)?.step
    return step?.type === 'agent' || (step?.type === 'commit' && !!step.reviewer)
  }

  /** Short status for the orchestrator; outputs are fetched separately (`pipeline_output`). */
  describe(): Record<string, unknown> {
    const current = this.state.current
    const leaf = this.tree.leaf(current)
    const pending = this.pendingEscalation()
    return {
      runId: this.runId,
      machine: this.machine.id,
      status: this.state.status,
      current,
      currentSummary: leaf ? stepSummary(leaf.step) : null,
      loops: this.state.iterations,
      visits: this.state.visits,
      pendingEscalation: pending ? compactEscalation(pending) : null,
      ...(this.state.limitResumeAt ? { limitResumeAt: this.state.limitResumeAt } : {}),
      ...(this.state.unavailable ? { unavailable: this.state.unavailable } : {}),
      result: this.state.result
    }
  }

  private setStatus(status: RunState['status']): void {
    this.state.status = status
    this.save()
  }

  private save(): void {
    this.state.updatedAt = new Date().toISOString()
    this.store.saveState(this.state)
    this.deps.onStateChange?.(this.state)
  }
}

/** Where a machine sends a decision; "orchestrator" is the pre-engine-6 name of "agent". */
function target(to: EscalationTo | undefined): Escalation['to'] {
  return to === 'user' ? 'user' : 'agent'
}

function hasNonEmptyStrings(value: unknown): boolean {
  return Array.isArray(value) && value.some((item) => typeof item === 'string' && item.trim().length > 0)
}

/** Semantic outcome of a completed agent output when neither `escalateIf` nor `repeatIf` fired. */
export function agentOutputOutcome(output: unknown): Outcome {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return 'ok'
  const record = output as Record<string, unknown>
  if (record.verdict === 'reject' || hasNonEmptyStrings(record.blocking)) return 'fail'
  if (hasNonEmptyStrings(record.non_blocking)) return 'warn'
  return 'ok'
}

function quoteGitArg(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value
}

function unstageRecordCommand(projectRelPath: string, repoPath: string, hasHead: boolean): string {
  const unstage = hasHead ? 'reset HEAD --' : 'rm --cached --'
  if (!repoPath || repoPath === '.') return `git ${unstage} ${quoteGitArg(projectRelPath)}`
  const prefix = `${repoPath}/`
  const repoRel = projectRelPath.startsWith(prefix) ? projectRelPath.slice(prefix.length) : projectRelPath
  return `git -C ${quoteGitArg(repoPath)} ${unstage} ${quoteGitArg(repoRel)}`
}

/** Actionable commit-review issues for AIDE record files staged in the target repository. */
function stagedRecordIssues(paths: string[], repoPath: string, hasHead = true): string[] {
  return paths.map((path) => `${path} is an AIDE record file and must not be committed; unstage it with \`${unstageRecordCommand(path, repoPath, hasHead)}\`.`)
}

/** The commit message with the plan task as a trailer, in the message's trailer block when it ends with one. */
export function withPlanTrailer(message: string, link: PlanTaskLink): string {
  // The trailer is AIDE's: a prep agent that copied it from earlier commits in the log does not get it twice.
  const trimmed = message.split('\n').filter((line) => !/^Plan-Task:/i.test(line.trim())).join('\n').trimEnd()
  const lastParagraph = trimmed.split(/\n\s*\n/).pop() ?? ''
  const hasBody = /\n\s*\n/.test(trimmed)
  const isTrailers = hasBody && lastParagraph.split('\n').every((line) => /^[A-Za-z0-9-]+: /.test(line))
  return `${trimmed}${isTrailers ? '\n' : '\n\n'}Plan-Task: ${link.plan}/${link.task}\n`
}

/** Output of a check visit. */
interface CheckOutput {
  exitCode: number | null
  /** Tail of the output. */
  output: string
  /** The full log on disk. */
  log: string
  /** The command as run, when it had `{{refs}}`. */
  command?: string
  /** Lines that look like failures (failing tests, panics, compiler errors), from the whole log. */
  failures?: string[]
}

/** What a failed check feeds back: the failure lines from the whole log, the log path, the tail. */
function checkFeedback(result: CheckOutput, maxTail = CHECK_OUTPUT_TAIL): string {
  const parts = [`Exit code ${result.exitCode ?? 'none'}. Full log: ${result.log}`]
  if (result.failures?.length) parts.push(`Failure lines from the log:\n${result.failures.join('\n')}`)
  const tail = result.output.trim()
  parts.push(tail ? `Last output:\n${tail.slice(-maxTail)}` : 'The command printed nothing.')
  return parts.join('\n\n')
}
