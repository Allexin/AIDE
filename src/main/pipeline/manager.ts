import { EventEmitter } from 'events'
import { existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import type { HistoryEntry } from '../pty/cliTools/types'
import type { CheckModelAllowedResult } from '../models/modelAllowlist'
import { logEvent } from '../diagnostics'
import { PipelineRun, compactEscalation, type EngineDeps, type RunReport } from './engine/runner'
import { RunStore, newRunId } from './engine/runStore'
import { loadLibrary, readRole, roleExists, validateParams, type LibraryEntry } from './engine/library'
import { validateMachine, type ValidationResult } from './engine/validate'
import { outdatedMessage } from './engine/compat'
import type { Actor, Escalation, EscalationAnswer, OrchestratorHandling, MachineDefinition, PlanTaskLink, RunState } from './engine/types'
import { machineUsesLessons, walkSteps, type AgentInputRecord } from '../../shared/pipelineMachine'
import type { CuratorConfig, LessonsSnapshot } from '../../shared/pipelineMemory'
import type { RunVisitInfo } from '../../shared/plan'
import type { HeadlessRun } from './headless/types'
import type { AgentRequest } from './engine/runner'
import { pipelineEvents, type PipelineEventType } from './events'
import { isAideRecordPath, type FileChange } from './git'
import type { ShadowStore } from './shadow'
import { GitConfigError, commitSkipReason, describeGitSetup, resolveCommitRepos, rootSetup, type GitSetup } from './gitConfig'
import { MemoryStore } from './memory/memoryStore'
import { PipelineCurator, resolveCuratorConfig } from './memory/curator'

/**
 * Owns pipeline runs per project: the machine library, the single active run,
 * recovery after an AIDE restart, and the bridge from engine events to the
 * orchestrator feed and the UI.
 *
 * Emits:
 *   'state'      (projectPath, snapshot)                 on every run state change
 *   'transcript' (projectPath, runId, node, visit, entry) streamed agent transcript entries
 *   'event'      (projectPath, runId, type, data, id, delivery)  pipeline events (id: the event id in the feed;
 *                delivery: which live waits covered the event and how many took it)
 */

export interface ManagerEnvironment {
  runsRoot(projectPath: string): string
  /** Per-user local memory directory (`.aide/users/<user>/memory`). Defaults to a sibling `memory` folder next to `runsRoot`. */
  memoryDir?(projectPath: string): string
  libraryDirs(projectPath: string): Array<{ dir: string; source: 'shared' | 'personal' }>
  headlessClis(): string[]
  /** Subset of `headlessClis` currently enabled in AIDE Settings. */
  enabledHeadlessClis?(): string[]
  /** Whether `model` is allowed for headless CLI `cli` under user-configured allowlists. */
  checkModelAllowed?(cli: string, model: string | undefined): CheckModelAllowedResult
  /** Engine dependencies except `emit`, `onStateChange`, `onTranscript`, `readRole`, which the manager supplies. */
  deps(projectPath: string): Pick<EngineDeps, 'startAgent' | 'runCheck' | 'git' | 'accountPool'> & { shadow?: ShadowStore }
  /**
   * The project's git setup (`resolveGitSetup`); throws `GitConfigError` on an invalid config.
   * Absent (tests): the project root's repo, as before git modes existed.
   */
  gitSetup?(projectPath: string): Promise<GitSetup>
  /** Optional Curator config override (`false` disables the async Curator). */
  curatorConfig?(projectPath: string): boolean | CuratorConfig | undefined
  /** Optional lookup for the plan's Orchestrator CLI used as Curator default. */
  planOrchestratorCli?(projectPath: string, planId?: string): string | undefined
  /** Why a run cannot start or resume now (e.g. project isolation mode switch in flight); null when allowed. */
  startRefusal?(projectPath: string): string | null
}

export type OutputStepType = 'check' | 'agent' | 'commit' | 'gate' | null

export interface StepOutputResult {
  runId: string
  step: string
  visit: number
  stepType: OutputStepType
  output: unknown
  artifactPath: string | null
}

export interface RunSnapshot {
  runId: string
  projectPath: string
  machine: MachineDefinition
  state: RunState
}

export interface MachineInfo {
  id: string
  name: string
  description: string
  params: MachineDefinition['params']
  source: 'shared' | 'personal'
  file: string
  validation: ValidationResult
}

export interface StartOptions {
  acceptOutdated?: boolean
  /** The plan task this run does. */
  planTask?: PlanTaskLink
  /** Started by the plan's autopilot. */
  auto?: boolean
  /** Shown to every step of the run, as instructions added at its start. */
  instructions?: string[]
  /** Final synchronous check right before PipelineRun.create(); returning a reason aborts the start. */
  shouldStart?(): string | null
  /** Called with the run id before the run takes its first step. */
  onCreated?(runId: string): void
}

/** What plans add to runs; set by the plan service. */
export interface PlanHooks {
  /** Refuses a link to an unknown plan or task. */
  checkLink(projectPath: string, link: PlanTaskLink): void
  /** A run is about to start that the autopilot did not start. */
  onOutsideStart(projectPath: string): void
  /** Mark the task done in the working tree (never staged); returns how to take it back. */
  planCommit(projectPath: string, link: PlanTaskLink, findings: string[]): Promise<() => void>
  /**
   * An escalation of a run is being announced. True when the plan's Orchestrator
   * takes it (it then answers it or passes it on): the Strategist is not woken.
   */
  claimEscalation(projectPath: string, run: RunState, escalation: Escalation): boolean
}

const SAFE_PLAN_ID_RE = /^[A-Za-z0-9_-]+$/

export class PipelineManager extends EventEmitter {
  private readonly active = new Map<string, PipelineRun>()
  /** Tracks a run in the startup window between registration and `run.run()` so intervening `pause`/`stop`/`resume` stay single-flight. */
  private readonly starting = new Map<string, { run: PipelineRun; paused: boolean; resumed: boolean }>()
  private planHooks: PlanHooks | null = null
  readonly curator: PipelineCurator

  constructor(private readonly env: ManagerEnvironment) {
    super()
    this.curator = new PipelineCurator({
      runStore: (projectPath) => this.store(projectPath),
      memoryStore: (projectPath) => this.memoryStore(projectPath),
      memoryDir: (projectPath) => this.memoryDirPath(projectPath),
      startAgent: (projectPath, request) => this.startAgent(projectPath, request),
      checkHeadlessCli: (cli) => this.checkHeadlessCli(cli),
      checkHeadlessModel: (cli, model) => this.checkHeadlessModel(cli, model),
      resolveConfig: (projectPath) => resolveCuratorConfig(projectPath, dirname(this.memoryDirPath(projectPath)), this.env.curatorConfig?.(projectPath)),
      planOrchestratorCli: (projectPath, planId) => this.resolvePlanOrchestratorCli(projectPath, planId),
      onMemoryChanged: (projectPath) => { this.emit('memory-changed', projectPath) }
    })
  }

  setPlanHooks(hooks: PlanHooks): void {
    this.planHooks = hooks
  }

  /** Start an agent CLI outside any run (the plan's Orchestrator). */
  startAgent(projectPath: string, request: AgentRequest): HeadlessRun {
    return this.env.deps(projectPath).startAgent(request)
  }

  /** Why a run of this machine could not start, or null. */
  machineProblem(projectPath: string, machineId: string): string | null {
    const entry = this.machineEntry(projectPath, machineId)
    if (!entry) return `Unknown machine "${machineId}".`
    const errors = this.validate(entry).errors
    if (errors.length) return `Machine "${machineId}" is invalid:\n- ${errors.join('\n- ')}`
    return outdatedMessage(entry.machine)
  }

  private store(projectPath: string): RunStore {
    return new RunStore(this.env.runsRoot(projectPath))
  }

  private memoryDirPath(projectPath: string): string {
    return this.env.memoryDir ? this.env.memoryDir(projectPath) : join(dirname(this.env.runsRoot(projectPath)), 'memory')
  }

  private memoryStore(projectPath: string): MemoryStore {
    return new MemoryStore(projectPath, this.memoryDirPath(projectPath))
  }

  private resolvePlanOrchestratorCli(projectPath: string, planId?: string): string | undefined {
    const provided = this.env.planOrchestratorCli?.(projectPath, planId)
    if (provided?.trim()) return provided.trim()
    let targetPlanId = planId
    if (!targetPlanId) {
      const activePath = join(dirname(this.memoryDirPath(projectPath)), 'plans', 'active.json')
      if (existsSync(activePath)) {
        try {
          const parsed = JSON.parse(readFileSync(activePath, 'utf8')) as { planId?: unknown }
          if (typeof parsed.planId === 'string' && parsed.planId.trim()) targetPlanId = parsed.planId.trim()
        } catch { /* ignore unreadable active plan marker */ }
      }
    }
    if (!targetPlanId || !SAFE_PLAN_ID_RE.test(targetPlanId)) return undefined
    const planPath = join(projectPath, 'aide', 'plans', `${targetPlanId}.json`)
    if (!existsSync(planPath)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(planPath, 'utf8')) as { orchestrator?: { cli?: unknown } }
      return typeof parsed.orchestrator?.cli === 'string' && parsed.orchestrator.cli.trim()
        ? parsed.orchestrator.cli.trim()
        : undefined
    } catch {
      return undefined
    }
  }

  private library(projectPath: string): LibraryEntry[] {
    return loadLibrary(this.env.libraryDirs(projectPath)).machines
  }

  machineEntry(projectPath: string, machineId: string): LibraryEntry | null {
    return this.library(projectPath).find((e) => e.machine.id === machineId) ?? null
  }

  /** The git setup a run started now would get; throws with the list of problems of an invalid config. */
  async gitSetup(projectPath: string): Promise<GitSetup> {
    try {
      return this.env.gitSetup ? await this.env.gitSetup(projectPath) : rootSetup(projectPath)
    } catch (err) {
      if (err instanceof GitConfigError) throw err
      throw new Error(`Could not resolve the project's git setup: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Project-level checks for pipeline_validate: the resolved git mode in one line, and the problems of an invalid git config. */
  async projectCheck(projectPath: string): Promise<{ git: string; errors: string[] }> {
    try {
      return { git: describeGitSetup(await this.gitSetup(projectPath)), errors: [] }
    } catch (err) {
      return { git: 'git: invalid config', errors: err instanceof GitConfigError ? err.problems.map((p) => `aide/config.json: ${p}`) : [err instanceof Error ? err.message : String(err)] }
    }
  }

  /** Why `cli` cannot be used for a headless step or plan Orchestrator, or null. */
  checkHeadlessCli(cli: string): string | null {
    if (!this.env.headlessClis().includes(cli)) return `CLI "${cli}" does not support headless runs.`
    const enabled = this.env.enabledHeadlessClis?.()
    if (enabled && !enabled.includes(cli)) {
      return `CLI "${cli}" is disabled in AIDE Settings (enabled headless CLIs: ${enabled.length ? enabled.join(', ') : 'none'}).`
    }
    return null
  }

  /** Why `model` cannot be used with headless CLI `cli`, or null. */
  checkHeadlessModel(cli: string, model: string | undefined): string | null {
    if (!model?.trim() || !this.env.checkModelAllowed) return null
    const result = this.env.checkModelAllowed(cli, model)
    return result.allowed ? null : result.reason
  }

  validate(entry: LibraryEntry): ValidationResult {
    return validateMachine(entry.machine, {
      headlessClis: this.env.headlessClis(),
      enabledHeadlessClis: this.env.enabledHeadlessClis?.(),
      ...(this.env.checkModelAllowed ? { checkModelAllowed: (cli, model) => this.env.checkModelAllowed!(cli, model) } : {}),
      roleExists: (role) => roleExists(entry.machineDir, role)
    })
  }

  listMachines(projectPath: string): { machines: MachineInfo[]; errors: Array<{ file: string; error: string }> } {
    const library = loadLibrary(this.env.libraryDirs(projectPath))
    return {
      machines: library.machines.map((entry) => ({
        id: entry.machine.id,
        name: entry.machine.name,
        description: entry.machine.description,
        params: entry.machine.params,
        source: entry.source,
        file: entry.file,
        validation: this.validate(entry)
      })),
      errors: library.errors
    }
  }

  activeRun(projectPath: string): PipelineRun | null {
    return this.active.get(projectPath) ?? null
  }

  snapshot(projectPath: string): RunSnapshot | null {
    const run = this.active.get(projectPath)
    return run ? this.toSnapshot(projectPath, run) : null
  }

  private toSnapshot(projectPath: string, run: PipelineRun): RunSnapshot {
    return { runId: run.runId, projectPath, machine: run.definition, state: run.state }
  }

  private engineDeps(projectPath: string, store: RunStore): EngineDeps {
    return {
      ...this.env.deps(projectPath),
      readRole,
      emit: (runId: string, type: PipelineEventType, rawData: Record<string, unknown>) => {
        // The end of a run the autopilot started goes to the autopilot; it wakes the Strategist when needed.
        const run = this.active.get(projectPath)
        const auto = (type === 'run_finished' || type === 'run_failed') && run?.runId === runId && run.state.planAuto === true
        // So may an escalation of such a run: the plan's Orchestrator answers it or passes it on.
        const escalation = type === 'escalation' && run?.runId === runId ? run.state.escalations.find((e) => e.id === rawData.escalationId && !e.answer) : undefined
        const claimed = !!escalation && rawData.forwarded !== true && !!this.planHooks?.claimEscalation(projectPath, run!.state, escalation)
        const { forwarded: _forwarded, ...plain } = rawData
        const data = auto || claimed ? { ...plain, quiet: true } : plain
        const { event, delivery } = pipelineEvents.publish(projectPath, runId, type, data)
        try { store.appendEvent(runId, event as unknown as Record<string, unknown>) } catch { /* run dir removed */ }
        this.emit('event', projectPath, runId, type, data, event.id, delivery)
        if (type === 'run_finished' || type === 'run_failed') {
          this.curator.enqueue(projectPath, runId)
        }
      },
      planCommit: (link, findings) => this.planHooks?.planCommit(projectPath, link, findings) ?? Promise.resolve(() => {}),
      onStateChange: (state: RunState) => {
        const run = this.active.get(projectPath)
        if (run && run.runId === state.runId) this.emit('state', projectPath, this.toSnapshot(projectPath, run))
      },
      onTranscript: (runId: string, node: string, visit: number, entry: HistoryEntry) => {
        this.emit('transcript', projectPath, runId, node, visit, entry)
      },
      onCheckOutput: (runId: string, node: string, visit: number, text: string) => {
        this.emit('check-output', projectPath, runId, node, visit, text)
      }
    }
  }

  /** Start a run. Returns the run id and non-fatal warnings, or throws with a readable message. */
  async start(projectPath: string, machineId: string, params: Record<string, unknown>, options: StartOptions = {}): Promise<{ runId: string; warnings: string[] }> {
    const initialRefusal = this.env.startRefusal?.(projectPath)
    if (initialRefusal) throw new Error(initialRefusal)
    const current = this.active.get(projectPath)
    if (current && !current.isFinal()) throw new Error(`Run ${current.runId} is still ${current.state.status}. Wait for it to finish, or abandon it first.${current.state.planAuto ? ' It is a step of a plan: plan_pause holds the plan after this step.' : ''}`)
    if (options.planTask) this.planHooks?.checkLink(projectPath, options.planTask)
    const entry = this.library(projectPath).find((e) => e.machine.id === machineId)
    if (!entry) throw new Error(`Unknown machine "${machineId}". Call pipeline_list for the available machines.`)
    const validation = this.validate(entry)
    if (validation.errors.length) throw new Error(`Machine "${machineId}" is invalid:\n- ${validation.errors.join('\n- ')}`)
    const paramErrors = validateParams(entry.machine.params, params)
    if (paramErrors.length) throw new Error(`Invalid params:\n- ${paramErrors.join('\n- ')}`)
    const outdated = outdatedMessage(entry.machine)
    if (outdated && !options.acceptOutdated) throw new Error(outdated)

    // The outdated warning was the reason for acceptOutdated; repeating it adds nothing.
    const warnings = validation.warnings.filter((w) => !outdated || !w.startsWith('Written for engine'))
    if (outdated) warnings.push(`Started although "${machineId}" was written for an older pipeline engine (acceptOutdated).`)
    // Resolved once: a config edit does not change a running run (an invalid config refuses the start with its problems).
    const git = await this.gitSetup(projectPath)
    const commitRepos = resolveCommitRepos(entry.machine.steps, params, git)
    if (commitRepos.problems.length) throw new Error(commitRepos.problems.join('\n'))
    const deps = this.env.deps(projectPath)
    // Without commits the shadow baseline keeps earlier changes out of the run's diff.
    if (!commitSkipReason(git)) {
      const dirty = await deps.git.status(git).catch(() => [])
      if (dirty.length) warnings.push(`The working tree has ${dirty.length} uncommitted change(s); they will mix into this run's diff and commits.`)
    }
    if (git.mode === 'none') warnings.push('The project is not a git repository AIDE uses (no-git mode): run.diff comes from a private snapshot, and commit steps are skipped.')

    // Evaluate lessons before the final synchronous start check so no async yield occurs between
    // `shouldStart()` and `this.active.set(...)`. Local usage is recorded once the run is created.
    let lessonsSnapshot: LessonsSnapshot | undefined
    const usesLessons = machineUsesLessons(entry.machine)
    const memory = usesLessons ? this.memoryStore(projectPath) : null
    if (memory) {
      try {
        lessonsSnapshot = (await memory.evaluateLessonsForRun(entry.machine.id, git)).snapshot
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        logEvent('pipeline.lessons_load_failed', { machineId, message }, 'warn')
        warnings.push(`Could not load project lessons (${message}); continuing without lessons for this run.`)
      }
    }

    // Checked again: the async calls above yield, and the autopilot may have started a step meanwhile.
    const postYieldRefusal = this.env.startRefusal?.(projectPath)
    if (postYieldRefusal) throw new Error(postYieldRefusal)
    const raced = this.active.get(projectPath)
    if (raced && !raced.isFinal()) throw new Error(`Run ${raced.runId} is still ${raced.state.status}. Wait for it to finish, or abandon it first.`)
    if (!options.auto) this.planHooks?.onOutsideStart(projectPath)
    const abortReason = options.shouldStart?.()
    if (abortReason) throw new Error(abortReason)
    const store = this.store(projectPath)
    // Run ids have a resolution of a second; two runs of a machine in one second must not share a directory.
    let runId = newRunId(machineId)
    for (let n = 2; store.exists(runId); n++) runId = `${newRunId(machineId)}-${n}`
    const run = PipelineRun.create({ machine: entry.machine, machineDir: entry.machineDir }, params, runId, projectPath, store, this.engineDeps(projectPath, store), { planTask: options.planTask, auto: options.auto, instructions: options.instructions, git, commitRepos: commitRepos.repos, lessonsSnapshot })
    const startGate = { run, paused: false, resumed: false }
    this.active.set(projectPath, run)
    this.starting.set(projectPath, startGate)
    try {
      options.onCreated?.(run.runId)
      this.emit('state', projectPath, this.toSnapshot(projectPath, run))
      if (memory && lessonsSnapshot?.lessons.length) {
        try {
          await memory.recordUsage(lessonsSnapshot.lessons.map((l) => l.id), run.runId, lessonsSnapshot.capturedAt)
          this.emit('memory-changed', projectPath)
        } catch (err) {
          logEvent('pipeline.lessons_usage_failed', { runId: run.runId, machineId, message: err instanceof Error ? err.message : String(err) }, 'warn')
        }
      }
      // Single-flight startup transition: respect intervening stop/pause/abandon/forget, and honor deferred resume once.
      if (this.active.get(projectPath) === run && !run.isFinal() && !startGate.paused) {
        if (run.state.status === 'paused') void run.run()
        else if (run.state.status === 'stopped' && startGate.resumed) void run.resume()
      }
    } finally {
      if (this.starting.get(projectPath) === startGate) this.starting.delete(projectPath)
    }
    return { runId: run.runId, warnings }
  }

  /** After an AIDE restart: reattach the newest unfinished run, paused, and drop the snapshots of every other run. */
  recover(projectPath: string): RunSnapshot | null {
    const snapshot = this.reattach(projectPath)
    const active = this.active.get(projectPath)
    void this.env.deps(projectPath).shadow?.removeLeftovers(active ? [active.runId] : [])
    return snapshot
  }

  private reattach(projectPath: string): RunSnapshot | null {
    if (this.active.has(projectPath)) return this.snapshot(projectPath)
    const store = this.store(projectPath)
    for (const runId of store.list()) {
      const loaded = store.load(runId)
      if (!loaded) continue
      const { state, stored, params } = loaded
      if (state.status === 'finished' || state.status === 'failed') return null
      const wasExecuting = state.status === 'running' || state.status === 'pausing'
      if (wasExecuting) {
        // The process that ran it is gone; an in-flight visit counts as interrupted.
        const last = state.history[state.history.length - 1]
        if (last && !last.finishedAt) {
          last.outcome = 'interrupted'
          last.finishedAt = new Date().toISOString()
          state.visits[last.node] = Math.max(0, (state.visits[last.node] ?? 1) - 1)
          // Retrying an unavailable CLI: the retry after the restart goes on with this record.
          if (state.unavailable?.node === last.node) last.pendingRetry = true
        }
        state.status = 'paused'
        store.saveState(state)
      }
      const deps = this.engineDeps(projectPath, store)
      const run = new PipelineRun(stored, params, state, store, deps)
      this.active.set(projectPath, run)
      // Event ids continue where the previous AIDE instance stopped, so an orchestrator
      // that resumes waiting with its last `since` gets the next events, not old ids.
      pipelineEvents.seed(projectPath, store.lastEventId(runId) + 1)
      // Re-announce what needs the orchestrator: a waiter from before the restart lost its call.
      const pending = run.pendingEscalation()
      if (wasExecuting && state.unavailable && !pending) {
        // It was retrying a CLI that was unavailable: keep retrying, in the same window
        // (an attempt after the window ends raises the escalation).
        void run.run()
      } else if (pending) deps.emit(runId, 'escalation', { ...compactEscalation(pending), summary: `AIDE restarted; still waiting for a decision at ${pending.node}` })
      else if (state.status === 'stopped' && state.limitResumeAt) {
        run.scheduleLimitResume()
        const quiet = !!state.limitCli && !!deps.accountPool?.(state.limitCli)
        deps.emit(runId, 'run_stopped', { next: state.current, reason: 'usage_limit', cli: state.limitCli ?? null, resumeAt: state.limitResumeAt, ...(quiet ? { quiet } : {}), summary: `AIDE restarted; the run waits for a CLI usage limit and resumes by itself at ${state.limitResumeAt} (or pipeline_resume)` })
      } else if (state.status === 'paused' || state.status === 'stopped') {
        deps.emit(runId, state.status === 'paused' ? 'run_paused' : 'run_stopped', {
          next: state.current,
          summary: `AIDE restarted; the run is ${state.status}${wasExecuting ? ` (interrupted during ${state.current ?? 'a step'})` : ''} — continue with pipeline_resume`
        })
      }
      return this.toSnapshot(projectPath, run)
    }
    return null
  }

  /** Before AIDE kills child processes on quit. */
  prepareShutdown(): void {
    this.curator.shutdown()
    for (const run of this.active.values()) run.markInterrupting()
  }

  forget(projectPath: string): void {
    this.curator.cancelProject(projectPath)
    const run = this.active.get(projectPath)
    if (run && (run.state.status === 'running' || run.state.status === 'pausing')) {
      // Closing the project: interrupt so state is saved consistently; it resumes as paused next time.
      void run.stop()
    }
    this.starting.delete(projectPath)
    this.active.delete(projectPath)
  }

  private require(projectPath: string, runId?: string): PipelineRun {
    const run = this.active.get(projectPath)
    if (!run || (runId && run.runId !== runId)) throw new Error(runId ? `Run ${runId} is not the active run of this project.` : 'No active run in this project.')
    return run
  }

  pause(projectPath: string, runId?: string): void {
    const run = this.require(projectPath, runId)
    const gate = this.starting.get(projectPath)
    if (gate && gate.run === run) {
      gate.paused = true
      gate.resumed = false
    }
    run.pause()
  }

  async stop(projectPath: string, runId?: string): Promise<void> {
    const run = this.require(projectPath, runId)
    const gate = this.starting.get(projectPath)
    if (gate && gate.run === run) gate.resumed = false
    await run.stop()
  }

  resume(projectPath: string, runId?: string): void {
    const refusal = this.env.startRefusal?.(projectPath)
    if (refusal) throw new Error(refusal)
    const run = this.require(projectPath, runId)
    if (run.state.status === 'waiting') throw new Error('The run is waiting for an escalation answer; use pipeline_answer.')
    if (run.isFinal()) throw new Error('The run has already ended.')
    pipelineEvents.resolve(projectPath, (e) => e.runId === run.runId && (e.type === 'run_paused' || e.type === 'run_stopped'))
    const gate = this.starting.get(projectPath)
    if (gate && gate.run === run) {
      // Defer resume through the active startup gate so exactly one caller starts `run.run()`.
      gate.paused = false
      gate.resumed = true
      return
    }
    void run.resume()
  }

  /** Record what the plan's Orchestrator does with an open escalation of the active run; false when it is no longer open. */
  setOrchestratorHandling(projectPath: string, runId: string, escalationId: string, handling: OrchestratorHandling): boolean {
    const run = this.active.get(projectPath)
    return !!run && run.runId === runId && run.setOrchestratorHandling(escalationId, handling)
  }

  /** The Orchestrator passed an escalation on, or could not decide: announce it to the Strategist. */
  forwardEscalation(projectPath: string, runId: string, escalationId: string, summary: string): boolean {
    const run = this.active.get(projectPath)
    return !!run && run.runId === runId && run.forwardEscalation(escalationId, summary)
  }

  /** The open escalation of the active run with this id, or null. */
  openEscalation(projectPath: string, runId: string, escalationId: string): Escalation | null {
    const run = this.active.get(projectPath)
    if (!run || run.runId !== runId) return null
    return run.state.escalations.find((e) => e.id === escalationId && !e.answer) ?? null
  }

  /** Record an event that happened to the run from outside the engine (the account pool). */
  announce(projectPath: string, type: PipelineEventType, data: Record<string, unknown>, runId?: string): void {
    this.require(projectPath, runId).announce(type, data)
  }

  /** Move the automatic resume of a run that waits for a usage limit; false when it does not wait for one. */
  setLimitResume(projectPath: string, at: string, summary: string, runId?: string): boolean {
    return this.require(projectPath, runId).setLimitResume(at, summary)
  }

  /** End a run for good. Returns the uncommitted changes left in the working tree (the run's partial work, and anything else uncommitted). */
  async abandon(projectPath: string, reason: string, runId?: string): Promise<string[]> {
    const run = this.require(projectPath, runId)
    if (run.state.status === 'running' || run.state.status === 'pausing') throw new Error('Stop the run before abandoning it.')
    await run.abandon(reason)
    const changes = await this.env.deps(projectPath).git.status(run.state.git ?? rootSetup(projectPath)).catch(() => [])
    return changes.map((c) => `${c.path} (${c.kind})`)
  }

  /**
   * Re-read the active run's machine file (`pipeline_reload`): later steps use the
   * edited definition. Role files need no reload — they are read at every visit.
   */
  reload(projectPath: string, runId?: string): string[] {
    const run = this.require(projectPath, runId)
    const entry = this.machineEntry(projectPath, run.definition.id)
    if (!entry) return [`The machine "${run.definition.id}" is no longer in the library.`]
    const validation = this.validate(entry)
    if (validation.errors.length) return validation.errors.map((e) => `Invalid: ${e}`)
    return run.reload({ machine: entry.machine, machineDir: entry.machineDir })
  }

  /** Add an instruction to the active run (`pipeline_amend`). */
  async amend(projectPath: string, text: string, by: Actor, runId?: string): Promise<'restarted' | 'noted'> {
    if (!text.trim()) throw new Error('The instruction is empty.')
    return this.require(projectPath, runId).amend(text.trim(), by)
  }

  async answer(projectPath: string, escalationId: string, answer: Omit<EscalationAnswer, 'at'>, runId?: string): Promise<void> {
    const run = this.require(projectPath, runId)
    const problem = await run.answer(escalationId, answer)
    if (problem) throw new Error(problem)
    pipelineEvents.resolve(projectPath, (e) => e.runId === run.runId && e.type === 'escalation' && e.data.escalationId === escalationId)
  }

  /** State of the active run, or of a finished run read from disk. */
  runState(projectPath: string, runId?: string): RunState | null {
    const active = this.active.get(projectPath)
    if (active && (!runId || active.runId === runId)) return active.state
    if (!runId) return null
    return this.store(projectPath).load(runId)?.state ?? null
  }

  /** Read-only params of the active run, or of a stored run from disk. */
  runParams(projectPath: string, runId?: string): Record<string, unknown> | null {
    const active = this.active.get(projectPath)
    if (active && (!runId || active.runId === runId)) return active.getParams()
    if (!runId) return null
    const params = this.store(projectPath).load(runId)?.params
    return params ? { ...params } : null
  }

  /**
   * Read-only sorted, unique project-relative changed file paths for the active
   * or stored run, excluding AIDE record directories (`aide/plans/`, etc.).
   * Returns `null` safely when no run state exists or git/shadow cannot be read.
   */
  async runChangedFiles(projectPath: string, runId?: string): Promise<string[] | null> {
    const state = this.runState(projectPath, runId)
    if (!state) return null
    try {
      const deps = this.env.deps(projectPath)
      const setup = state.git ?? rootSetup(state.projectPath)
      let changes: FileChange[]
      if (commitSkipReason(setup)) {
        if (!state.shadowDisabled && deps.shadow && state.shadow) {
          try {
            changes = await deps.shadow.changes({ runId: state.runId, projectPath: state.projectPath, setup }, state.shadow)
          } catch {
            if (setup.mode !== 'git') return null
            changes = await deps.git.status(setup)
          }
        } else if (setup.mode === 'git') {
          changes = await deps.git.status(setup)
        } else {
          return null
        }
      } else {
        changes = await deps.git.status(setup)
      }
      const normalized = changes
        .map((c) => c.path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, ''))
        .filter((p) => p.length > 0 && !isAideRecordPath(p))
      return [...new Set(normalized)].sort()
    } catch {
      return null
    }
  }

  report(projectPath: string, runId: string): (RunReport & { reason?: string | null; note?: string }) | null {
    const active = this.active.get(projectPath)
    if (active && active.runId === runId && !active.isFinal()) return { ...active.buildReport(), note: 'The run has not ended; this is an interim report.' }
    const stored = this.store(projectPath).readReport(runId) as RunReport | null
    // The run has just become final and its report is still being written (the report reads git).
    if (!stored && active?.runId === runId) return { ...active.buildReport(), note: 'The run has just ended; its final report is being written.' }
    return stored
  }

  /** The output of one step visit (default: its last visit) of the active or a stored run. */
  output(projectPath: string, step: string, visit?: number, runId?: string): StepOutputResult | null {
    const active = this.active.get(projectPath)
    let state: RunState | null = null
    let machine: MachineDefinition | null = null
    const store = this.store(projectPath)
    if (active && (!runId || active.runId === runId)) {
      state = active.state
      machine = active.definition
    } else if (runId) {
      const loaded = store.load(runId)
      if (loaded) {
        state = loaded.state
        machine = loaded.stored.machine
      }
    }
    if (!state) return null

    const visits = state.history.filter((h) => h.node === step)
    let chosen: number | undefined
    if (visit !== undefined) {
      if (typeof visit !== 'number' || !Number.isInteger(visit) || visit < 1) return null
      if (!visits.some((h) => h.visit === visit)) return null
      chosen = visit
    } else {
      chosen = visits[visits.length - 1]?.visit
    }
    if (chosen === undefined) return null

    let stepType: OutputStepType = null
    if (machine) {
      walkSteps(machine.steps, (s) => {
        if (s.id === step && (s.type === 'check' || s.type === 'agent' || s.type === 'commit' || s.type === 'gate')) {
          stepType = s.type
        }
      })
    }

    const chosenEntry = [...visits].reverse().find((h) => h.visit === chosen)
    const isCompletedVisit = (h: RunState['history'][number]): boolean =>
      h.finishedAt !== null && h.outcome !== null && h.outcome !== 'interrupted'
    const lastCompletedVisit = [...visits].reverse().find(isCompletedVisit)?.visit

    let output = store.readOutput(state.runId, step, chosen)
    if (output === undefined && chosenEntry && isCompletedVisit(chosenEntry) && chosen === lastCompletedVisit) {
      output = state.outputs[step]
    }
    if (output === undefined) {
      const log = store.readCheckLog(state.runId, step, chosen)
      if (log) output = { log }
    }
    if (output === undefined) return null

    let artifactPath: string | null = null
    try {
      const checkPath = store.checkLogPath(state.runId, step, chosen)
      const outputPath = store.outputPath(state.runId, step, chosen)
      if (stepType === 'check') {
        artifactPath = existsSync(checkPath) ? checkPath : (existsSync(outputPath) ? outputPath : null)
      } else {
        artifactPath = existsSync(outputPath) ? outputPath : (existsSync(checkPath) ? checkPath : null)
      }
    } catch {
      artifactPath = null
    }

    return { runId: state.runId, step, visit: chosen, stepType, output, artifactPath }
  }

  /** A run as views show it, active or stored: a plan task's past runs open like the current one. */
  runSnapshot(projectPath: string, runId: string): RunSnapshot | null {
    const active = this.active.get(projectPath)
    if (active?.runId === runId) return this.toSnapshot(projectPath, active)
    const stored = this.store(projectPath).load(runId)
    return stored ? { runId, projectPath, machine: stored.stored.machine, state: stored.state } : null
  }

  /** Every step visit of a run, active or stored: the history of a plan task. */
  runVisits(projectPath: string, runId: string): RunVisitInfo[] {
    const active = this.active.get(projectPath)
    const live = active?.runId === runId ? { state: active.state, machine: active.definition } : null
    const stored = live ? null : this.store(projectPath).load(runId)
    const state = live?.state ?? stored?.state
    const machine = live?.machine ?? stored?.stored.machine
    if (!state || !machine) return []
    const steps = new Map<string, { type: string; agent: boolean; cli: string | null }>()
    walkSteps(machine.steps, (step) => {
      if (step.type === 'agent') steps.set(step.id, { type: 'agent', agent: true, cli: step.cli ?? machine.defaults?.cli ?? null })
      else if (step.type === 'commit') {
        steps.set(step.id, { type: 'commit', agent: !!step.reviewer, cli: step.reviewer?.cli ?? machine.defaults?.cli ?? null })
        steps.set(step.prep.id, { type: 'agent', agent: true, cli: step.prep.cli ?? machine.defaults?.cli ?? null })
      } else steps.set(step.id, { type: step.type, agent: false, cli: null })
    })
    return state.history.map((h) => ({
      node: h.node,
      visit: h.visit,
      ...(steps.get(h.node) ?? { type: 'step', agent: false, cli: null }),
      outcome: h.outcome,
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      costUsd: h.costUsd,
      error: h.error
    }))
  }

  transcript(projectPath: string, runId: string, node: string, visit: number): HistoryEntry[] {
    return this.store(projectPath).readTranscript(runId, node, visit)
  }

  agentInputs(projectPath: string, runId: string, node: string, visit: number): AgentInputRecord[] {
    return this.store(projectPath).readAgentInputs(runId, node, visit)
  }

  checkLog(projectPath: string, runId: string, node: string, visit: number): string {
    return this.store(projectPath).readCheckLog(runId, node, visit)
  }

  runs(projectPath: string): Array<{ runId: string; machineId: string; status: string; result: string | null }> {
    const store = this.store(projectPath)
    return store.list().slice(0, 50).flatMap((runId) => {
      const state = store.load(runId)?.state
      return state ? [{ runId, machineId: state.machineId, status: state.status, result: state.result }] : []
    })
  }
}
