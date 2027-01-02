import { createHash } from 'crypto'
import { EventEmitter } from 'events'
import { readFileSync } from 'fs'
import { isAbsolute, relative, resolve } from 'path'
import type { AttentionKind, AutopilotState, DecisionRecord, EscalationDecision, JournalEntry, OrchestratorDecision, OrchestratorShiftState, PlanAttention, PlanFile, PlanOrchestrator, PlanSnapshot, PlanTask, RunVisitInfo, ShiftNoteRecord } from '../../../shared/plan'
import { DEFAULT_PERSISTENT_IDLE_TTL_MIN, DEFAULT_PERSISTENT_MAX_TURNS, formatPlanProgress, planProgress } from '../../../shared/plan'
import type { Escalation, OrchestratorHandling, ParamDefinition, PlanTaskLink, RunState } from '../engine/types'
import { compactEscalation } from '../engine/runner'
import { validateParams } from '../engine/library'
import { compactReport } from '../engine/reportView'
import { outputContract, invalidOutputPrompt } from '../engine/context'
import { validateAgainstSchema } from '../engine/schema'
import { clip, pipelineEvents } from '../events'
import type { PipelineManager } from '../manager'
import { applyOps, markDone, newPlan, nextTask, planDetail, planOutline, type PlanOp, type ReplacedAcceptance } from './planFile'
import { PlanStore } from './planStore'
import { analyzeScopeDrift, buildLoopIterations, computeLimitSignals, extractScopePatterns, formatLoopHistorySection, formatScopeSection, formatSignalsSection } from './limitContext'
import { rootSetup, type GitSetup } from '../gitConfig'
import { journalCommitsText, skippedLabel } from '../../../shared/pipelineCommits'

/**
 * Plans of the open projects: editing, the active plan, and the autopilot that
 * walks a plan task by task. See docs/plan-mode-spec.md.
 *
 * The autopilot's rule: code can only wake the Strategist, only the Orchestrator
 * (a fresh headless session with no memory of its own) can say continue. It never
 * changes the plan.
 *
 * Emits 'changed' (projectPath) whenever what a plan view shows may have changed,
 * and 'decision-entry' (projectPath, planId, decision, entry) for the transcript of
 * an Orchestrator call as it streams.
 */

/** Default verified CLI adapters whose headless resume semantics support persistent Orchestrator shifts. */
export const DEFAULT_PERSISTENT_ORCHESTRATOR_CLIS: readonly string[] = ['claude-code', 'codex', 'antigravity']

/** Whether `cli` is in the default verified allowlist for persistent Orchestrator shifts. */
export function defaultSupportsPersistentCli(cli: string): boolean {
  return DEFAULT_PERSISTENT_ORCHESTRATOR_CLIS.includes(cli)
}

export interface AccountSnapshot {
  accountId: string | null
  switchedAt: number | null
  reliable: boolean
}

/**
 * Capture the CLI's current account identity and switch generation.
 * Marks `reliable: false` if reading the account throws or if a switch occurred while reading.
 */
export async function readAccountSnapshot(
  cli: string,
  readCurrentAccount: (cli: string) => Promise<string | null>,
  readLastSwitch: (cli: string) => number | undefined
): Promise<AccountSnapshot> {
  const switchedBefore = readLastSwitch(cli) ?? null
  try {
    const accountId = await readCurrentAccount(cli)
    const switchedAfter = readLastSwitch(cli) ?? null
    return { accountId, switchedAt: switchedAfter, reliable: switchedBefore === switchedAfter }
  } catch {
    return { accountId: null, switchedAt: readLastSwitch(cli) ?? null, reliable: false }
  }
}

export interface PlanEnvironment {
  /** Per-user directory for the plans of this project. */
  userDir(projectPath: string): string
  /** HEAD of the repo at `cwd` (a repo of the run's git setup). */
  headSha(cwd: string): Promise<string | null>
  /** Commits of the repo at `cwd` after `since`, as "<short sha> <subject>". */
  commitsSince(cwd: string, since: string): Promise<string[]>
  /** Why the autopilot cannot start now (pipelines turned off in Settings); null when it can. */
  runRefusal?(projectPath: string): string | null
  /** Whether a CLI adapter's headless resume semantics are verified for persistent Orchestrator shifts. */
  supportsPersistentCli?(cli: string): boolean
  /** Current account identity and switch generation for a CLI in `projectPath`, used to detect account switches within that scope. */
  accountSnapshot?(cli: string, projectPath: string): Promise<AccountSnapshot>
}

export { DEFAULT_PERSISTENT_MAX_TURNS, DEFAULT_PERSISTENT_IDLE_TTL_MIN }
/** Deterministic character limit for saved `shiftNote` values. */
export const SHIFT_NOTE_MAX_CHARS = 800

const DEFAULT_MAX_UNREVIEWED = 5
const ORCHESTRATOR_TIMEOUT_MS = 15 * 60_000
const REPORT_CHARS = 20_000
const ESCALATION_MESSAGE_CHARS = 6_000
const SOURCE_OUTPUT_CHARS = 12_000
const JOURNAL_FOR_PROMPT = 12
const JOURNAL_FOR_VIEW = 200

export const ORCHESTRATOR_ROLE = [
  'You are the Orchestrator of a plan in AIDE. You wake when a step of the plan ends, in a new session, with no memory of earlier calls; what you need is below, and you may read the project\'s files (the specs the tasks point at) to judge.',
  'You decide one thing: whether the plan can go on to its next task now. Answer "next" to start it, or "wake" to hand over to the Strategist, the agent that owns the plan.',
  'Judge the step against the whole plan, not only the next task: did it meet its acceptance, does what it did or found change what a later task relies on, do the follow-ups show a recurring problem. If a required behavior or acceptance criterion from the task or plan spec was silently omitted, stubbed, or left uncovered by any remaining task or milestone, wake the Strategist. Tasks marked [milestone] in the plan outline are unexpanded future slices; do not treat their lack of a machine or leaf-level detail as a plan error (AIDE automatically holds for the Strategist when a milestone becomes next).',
  'You do not change the plan and you do not edit files. If you think the plan should change, answer "wake" and say what you propose in "proposal". If a completed step reveals a structural mismatch between codebase reality (ground truth) and the remaining tasks of the active slice or the spec, do not try to force stale tasks through via workarounds in "handoff" — answer "wake" and propose regenerating the remaining tail of the slice from ground truth. The checks and reviewers inside the step already did their work; do not repeat them. When you are in doubt, wake the Strategist: a needless wake costs little, a wrong step costs a lot.',
  'For "next", fill "params" for the machine that does the task (what the plan leaves open), and put what the next step must know from this one in "handoff"; it is your only way to pass anything on. For "wake", set every param to null.'
].join('\n\n')

const ESCALATION_ROLE = [
  'You are the Orchestrator of a plan in AIDE. A run that does a task of the plan stopped for a decision (an escalation), and you answer it before the Strategist, the agent that owns the plan, sees it. You work in a new session with no memory of earlier calls; what you need is below, and you may read the project\'s files (the specs, the step\'s output) to judge.',
  'Answer it yourself ("answer") when the plan, the task\'s spec and acceptance and this plan\'s instructions decide it. Pass it to the Strategist ("escalate") when it needs more: the plan or the task should change, requirements conflict, the user must decide, or you are not sure. Tasks marked [milestone] in the plan outline are unexpanded future slices; do not treat their lack of a machine or leaf-level detail as a plan error. If the escalation reveals a structural mismatch between codebase reality (ground truth) and the remaining tasks of the active slice or the spec, do not try to force stale tasks through via workarounds in "retry" text — answer "escalate" and propose regenerating the remaining tail of the slice from ground truth. A needless escalation costs a little; a wrong answer can cost a whole run.',
  'You cannot stop the run; when you think it should stop, escalate and say so in "proposal". You do not change the plan and you do not edit files.',
  'With "answer", choose one of the escalation\'s actions and write in "text" what every later step of the run reads. For a retry of a step, "text" is the instruction the step works by: concrete, within the task. Never give the step a way out ("if you cannot, report it"): steps take it at once.'
].join('\n\n')

/** Unified role used in persistent shift mode for both between-task decisions and in-run escalations. */
export const PERSISTENT_ORCHESTRATOR_ROLE = [
  'You are the Plan Orchestrator in AIDE, working in a bounded read-only session across a shift of tasks and escalations until AIDE starts a fresh shift. You may read the project\'s files (specs, step outputs) to judge.',
  'You never edit files, never modify the plan (propose plan changes in "proposal" and wake/escalate), and never stop a run (if a run should stop, escalate and say so in "proposal").',
  'On every turn, the user message specifies the current turn type ("between-task decision" vs "escalation inside a step"), the allowed actions, and the current output JSON schema, which take precedence over any previous turn\'s task or schema.',
  'Tasks marked [milestone] in the plan outline are unexpanded future slices; do not treat their lack of a machine or leaf-level detail as a plan error (AIDE automatically holds for the Strategist when a milestone becomes next). If a completed step or an escalation reveals a structural mismatch between codebase reality (ground truth) and the remaining tasks of the active slice or the spec, do not try to force stale tasks through via workarounds in "handoff" or "retry" text — answer "wake" or "escalate" and propose regenerating the remaining tail of the slice from ground truth.',
  'For a between-task decision: decide whether the plan can go on to its next task now ("next") or hand over to the Strategist ("wake"). Judge the step against the whole plan, not only the next task: did it meet its acceptance, does what it did or found change what a later task relies on, do the follow-ups show a recurring problem. If a required behavior or acceptance criterion from the task or plan spec was silently omitted, stubbed, or left uncovered by any remaining task or milestone, wake the Strategist. Checks and reviewers inside the step already did their work; do not repeat them. For "next", fill "params" for the machine (what the plan leaves open) and put what the next step must know in "handoff". For "wake", set every param to null. When in doubt, wake the Strategist.',
  'For an escalation inside a step: answer it yourself ("answer") when the plan, the task\'s spec and acceptance, and this plan\'s instructions decide it; otherwise pass it to the Strategist ("escalate"). With "answer", choose one of the allowed actions and write in "text" what every later step of the run reads. For a retry of a step, "text" is the instruction the step works by: concrete, within the task, never giving the step a way out ("if you cannot, report it"). When in doubt, escalate.',
  'On every turn, rewrite "shiftNote" from scratch (concise <= 800 characters, 3-5 short facts covering key codebase/spec observations, unresolved risks, and non-obvious decisions in this shift; never append blindly).'
].join('\n\n')

/** Dedicated guidance injected only on `kind === 'limit'` escalations (both stateless and persistent). */
export const LIMIT_ESCALATION_GUIDANCE = [
  '## Loop limit escalations',
  'Before deciding between "retry" and "escalate", compare the full `## Loop iteration history` (every prior reviewer `blocking[]` finding and every earlier `retry` instruction) against the latest rejection, along with `## Loop convergence signals` and `## Scope & changed files`.',
  'Choose `"answer"` with `"retry"` only when the loop is genuinely converging on a narrow, in-scope defect grounded in the spec and acceptance criteria; keep retry instructions concise, concrete, and strictly within `params.scope`.',
  'Choose `"escalate"` (waking the Strategist with a clear `"reason"` and actionable `"proposal"`) when the history shows any of the following:',
  '1. **Contradiction / flip-flop**: a reviewer rejects the direct consequence of its own or another reviewer\'s earlier requirement, or asks to revert/replace a previously requested design.',
  '2. **Complexity spiral**: recent retries are fixing defects introduced by previous retry workarounds rather than converging on the original task spec.',
  '3. **Synthetic / out-of-spec edge cases**: the blocking objection depends on hypothetical scenarios outside the task spec, acceptance criteria, or target runtime.',
  '4. **Scope creep**: resolving the objection requires editing files outside `params.scope` or widening acceptance criteria, or out-of-scope edits have already occurred.',
  '5. **Persistent reviewer divergence**: upstream reviewers repeatedly accept while one downstream reviewer repeatedly rejects with shifting or escalating demands.'
].join('\n\n')

/** Escalations of one step the Orchestrator answers in a run before the next goes to the Strategist. */
export const MAX_ORCHESTRATOR_ANSWERS_PER_STEP = 3

const SHIFT_NOTE_SCHEMA = {
  type: 'string',
  description: 'Concise <= 800 char rewritten summary of key observations, open risks, and decisions from this shift.'
} as const

function clipShiftNote(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= SHIFT_NOTE_MAX_CHARS ? trimmed : trimmed.slice(0, SHIFT_NOTE_MAX_CHARS)
}

function extractShiftNote(structured: unknown): string | null {
  if (!structured || typeof structured !== 'object') return null
  const raw = (structured as { shiftNote?: unknown }).shiftNote
  return typeof raw === 'string' ? clipShiftNote(raw) : null
}

/** Deterministic SHA-256 fingerprint of the canonical Orchestrator configuration. */
export function orchestratorConfigHash(config: PlanOrchestrator): string {
  const canonical = {
    cli: config.cli,
    model: config.model ?? null,
    effort: config.effort ?? null,
    prompt: config.prompt,
    escalations: config.escalations ? [...config.escalations] : null,
    shadow: config.shadow ?? false,
    persistent: config.persistent ?? false,
    maxTurns: config.maxTurns ?? DEFAULT_PERSISTENT_MAX_TURNS,
    idleTtlMin: config.idleTtlMin ?? DEFAULT_PERSISTENT_IDLE_TTL_MIN
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

/** Deterministic SHA-256 fingerprint of the project-relative spec file (stripping any `#anchor`), or null if absent. */
export function planSpecHash(projectPath: string, spec: string | undefined): string | null {
  if (!spec) return null
  const hashIdx = spec.indexOf('#')
  const rel = (hashIdx >= 0 ? spec.slice(0, hashIdx) : spec).trim()
  if (!rel || isAbsolute(rel)) return null
  const abs = resolve(projectPath, rel)
  const relFromRoot = relative(projectPath, abs)
  if (relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) return null
  try {
    return createHash('sha256').update(readFileSync(abs, 'utf8'), 'utf8').digest('hex')
  } catch {
    return null
  }
}

/** Deterministic SHA-256 fingerprint of `plan.goal ?? ''`. */
export function planGoalHash(goal: string | undefined): string {
  return createHash('sha256').update(goal ?? '', 'utf8').digest('hex')
}

function nullable(type: ParamDefinition['type']): Record<string, unknown> {
  if (type === 'string[]' || type === 'glob[]') return { type: ['array', 'null'], items: { type: 'string' } }
  if (type === 'number') return { type: ['number', 'null'] }
  if (type === 'boolean') return { type: ['boolean', 'null'] }
  return { type: ['string', 'null'] }
}

/** The answer's schema (strict, as Codex requires): the params are those the plan leaves open. */
export function decisionSchema(open: Record<string, ParamDefinition>, options?: { includeShiftNote?: boolean }): Record<string, unknown> {
  const properties = Object.fromEntries(Object.entries(open).map(([name, def]) => [name, { ...nullable(def.type), ...(def.description ? { description: def.description } : {}) }]))
  const required = ['verdict', 'reason', 'proposal', 'handoff', 'params']
  const topProps: Record<string, unknown> = {
    verdict: { type: 'string', enum: ['next', 'wake'] },
    reason: { type: 'string', description: 'Why, in a sentence or two.' },
    proposal: { type: 'string', description: 'For wake: what you propose the Strategist does. Otherwise empty.' },
    handoff: { type: 'string', description: 'For next: what the next step must know from this one. Empty when nothing.' },
    params: { type: 'object', additionalProperties: false, required: Object.keys(open), properties }
  }
  if (options?.includeShiftNote) {
    required.push('shiftNote')
    topProps.shiftNote = { ...SHIFT_NOTE_SCHEMA }
  }
  return {
    type: 'object',
    additionalProperties: false,
    required,
    properties: topProps
  }
}

/** The answer's schema for an escalation: the actions are the escalation's, without stop. */
export function escalationSchema(actions: string[], options?: { includeShiftNote?: boolean }): Record<string, unknown> {
  const required = ['verdict', 'action', 'text', 'reason', 'proposal']
  const properties: Record<string, unknown> = {
    verdict: { type: 'string', enum: ['answer', 'escalate'] },
    action: { type: ['string', 'null'], enum: [...actions, null], description: 'For answer: the action. For escalate: null.' },
    text: { type: 'string', description: 'For answer: what every later step of the run reads; for a retry, the instruction the step works by. Empty for escalate.' },
    reason: { type: 'string', description: 'Why, in a sentence or two.' },
    proposal: { type: 'string', description: 'For escalate: what you propose the Strategist answers. Otherwise empty.' }
  }
  if (options?.includeShiftNote) {
    required.push('shiftNote')
    properties.shiftNote = { ...SHIFT_NOTE_SCHEMA }
  }
  return {
    type: 'object',
    additionalProperties: false,
    required,
    properties
  }
}

/** The instructions every step of a task's run sees: the task as the plan describes it, and the handoff. */
export function taskInstructions(task: PlanTask, handoff: string): string[] {
  const parts = [`This run does the plan task "${task.id}": ${task.title}.`]
  if (task.spec) parts.push(`Described in ${task.spec}.`)
  if (task.acceptance?.length) parts.push(`Acceptance: ${task.acceptance.join('; ')}.`)
  return [parts.join(' '), ...(handoff.trim() ? [`From the previous step of the plan: ${handoff.trim()}`] : [])]
}

interface PersistentTurnState {
  shiftId: number
  taskId: string
  resumed: boolean
  resetReason?: string
  shift: OrchestratorShiftState
  preAccount: AccountSnapshot | null
  specHash: string | null
  goalHash: string
  usedFallback: boolean
}

interface PersistentConsultMeta {
  shiftId: number
  turn: number
  resumed: boolean
  resetReason?: string
  sessionId: string | null
  shiftNote: string | null
  accountDrifted: string | null
  shift: OrchestratorShiftState
  specHash: string | null
  goalHash: string
}

function emptyAutopilot(planId: string): AutopilotState {
  return { planId, status: 'idle', task: null, runId: null, lastCommits: {}, unreviewed: 0, attention: null, pending: null, decisions: 0, lastEventId: 0, updatedAt: new Date().toISOString() }
}

type OperationKind = 'decide' | 'escalation'
type OperationPhase = 'prompt' | 'cli' | 'starting'

interface OperationSlot {
  readonly gen: number
  readonly kind: OperationKind
  readonly planId: string
  readonly escalationId?: string
  phase: OperationPhase
  cancelled: boolean
  cancelHandle: (() => Promise<void>) | null
  cancelDone: Promise<void> | null
  readonly settled: Promise<void>
  markSettled(): void
  cancel(): void
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined)
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(objB, k) && deepEqual(objA[k], objB[k]))
}

function sameFixedParams(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  return deepEqual(a ?? {}, b ?? {})
}

const MAX_FOLLOWUPS_IN_HOLD = 5

function milestoneHoldReason(plan: PlanFile, task: PlanTask): string {
  const parts: string[] = [`Milestone "${task.id}" (${task.title}) reached.`]
  if (task.spec && plan.spec && task.spec !== plan.spec) {
    parts.push(`Spec: ${task.spec} (plan spec: ${plan.spec}).`)
  } else if (task.spec || plan.spec) {
    parts.push(`Spec: ${task.spec ?? plan.spec}.`)
  }
  if (task.acceptance?.length) {
    parts.push(`Acceptance to preserve across split: ${task.acceptance.join('; ')}.`)
  }
  if (plan.followups.length) {
    const shown = plan.followups.slice(0, MAX_FOLLOWUPS_IN_HOLD).map((f) => `${f.id} (${f.from}): ${f.text}`).join(' | ')
    const extra = plan.followups.length > MAX_FOLLOWUPS_IN_HOLD ? ` (+${plan.followups.length - MAX_FOLLOWUPS_IN_HOLD} more)` : ''
    parts.push(`Open follow-ups to triage (${plan.followups.length}): ${shown}${extra}.`)
  }
  parts.push('Inspect the current codebase (ground truth), verify every milestone acceptance item and open follow-up is accounted for, expand this milestone into concrete tasks with plan_edit (op "split") — or update/drop it — then call plan_run.')
  return parts.join(' ')
}

function finishedHoldReason(plan: PlanFile): string {
  const parts: string[] = ['Every task of the plan is done or dropped.']
  if (plan.followups.length) {
    parts.push(`${plan.followups.length} open follow-up${plan.followups.length === 1 ? '' : 's'} remain untriaged.`)
  }
  if (plan.spec) {
    parts.push(`Verify end-to-end coverage against ${plan.spec} if a final spec audit has not yet run.`)
  }
  return parts.join(' ')
}

export interface PlanEditResult {
  revision: number
  changed: PlanTask[]
  replacedAcceptance?: ReplacedAcceptance[]
  warnings?: string[]
}

export class PlanRevisionConflictError extends Error {
  constructor(
    message: string,
    readonly expectedRevision: number,
    readonly currentRevision: number
  ) {
    super(message)
    this.name = 'PlanRevisionConflictError'
  }
}

export class PlanService extends EventEmitter {
  /** Monotonic generation counter for per-project Orchestrator operations. */
  private nextOperationGen = 0
  /** Single shared per-project Orchestrator operation slot (decide or escalation, reserved synchronously before the first await). */
  private readonly activeOp = new Map<string, OperationSlot>()
  /** Bumped on forget() to invalidate any deferred callbacks from a closed project session. */
  private readonly forgetEpoch = new Map<string, number>()
  /** Bumped on run(), onOutsideStart(), forget(), and each new afterStep() to supersede in-flight step completions. */
  private readonly completionEpoch = new Map<string, number>()
  /** Current in-flight afterStep completionEpoch, per project. */
  private readonly inFlightAfterStep = new Map<string, number>()
  /** Deduplicates overlapping deferred recover() calls per project. */
  private readonly recoverSeq = new Map<string, number>()
  /** Escalation id currently deferred behind a cancelling operation, per project. */
  private readonly pendingEscalations = new Map<string, string>()
  /** Plan steps whose pause was asked for, per project. */
  private readonly pauseAfterStep = new Set<string>()

  constructor(private readonly manager: PipelineManager, private readonly env: PlanEnvironment) {
    super()
    manager.setPlanHooks({
      checkLink: (projectPath, link) => this.checkLink(projectPath, link),
      onOutsideStart: (projectPath) => this.onOutsideStart(projectPath),
      planCommit: (projectPath, link, findings) => this.planCommit(projectPath, link, findings),
      claimEscalation: (projectPath, run, escalation) => this.claimEscalation(projectPath, run, escalation)
    })
    manager.on('event', (projectPath: string, runId: string, type: string, data: Record<string, unknown>) => {
      if (type === 'run_finished' || type === 'run_failed') this.onRunEnded(projectPath, runId, type === 'run_finished', data)
    })
    manager.on('state', (projectPath: string) => this.emit('changed', projectPath))
  }

  /** Whether `cli` is verified for persistent Orchestrator shifts (env hook, defaulting to the allowlist). */
  supportsPersistentCli(cli: string): boolean {
    return this.env.supportsPersistentCli ? this.env.supportsPersistentCli(cli) : defaultSupportsPersistentCli(cli)
  }

  private store(projectPath: string): PlanStore {
    return new PlanStore(projectPath, this.env.userDir(projectPath))
  }

  private bumpCompletionEpoch(projectPath: string): number {
    const next = (this.completionEpoch.get(projectPath) ?? 0) + 1
    this.completionEpoch.set(projectPath, next)
    return next
  }

  /** Synchronously reserve the single per-project operation slot; returns null when already occupied. */
  private reserveOp(projectPath: string, kind: OperationKind, planId: string, phase: OperationPhase = 'prompt', escalationId?: string): OperationSlot | null {
    if (this.activeOp.has(projectPath)) return null
    const gen = ++this.nextOperationGen
    let resolveSettled!: () => void
    const settled = new Promise<void>((r) => { resolveSettled = r })
    let didSettle = false
    const slot: OperationSlot = {
      gen,
      kind,
      planId,
      ...(escalationId ? { escalationId } : {}),
      phase,
      cancelled: false,
      cancelHandle: null,
      cancelDone: null,
      settled,
      markSettled(): void {
        if (didSettle) return
        didSettle = true
        resolveSettled()
      },
      cancel(): void {
        if (slot.cancelled) return
        slot.cancelled = true
        const stop = slot.cancelHandle
        slot.cancelHandle = null
        if (stop) {
          try {
            slot.cancelDone = Promise.resolve(stop()).catch(() => {})
          } catch {
            slot.cancelDone = Promise.resolve()
          }
        }
      }
    }
    this.activeOp.set(projectPath, slot)
    return slot
  }

  /** True while `slot` has not been cancelled and still owns the project's operation slot. */
  private isSlotCurrent(projectPath: string, slot: OperationSlot): boolean {
    return !slot.cancelled && this.activeOp.get(projectPath)?.gen === slot.gen
  }

  /** Release `slot` only if the map still holds the exact same generation. */
  private releaseOp(projectPath: string, slot: OperationSlot, silent = false): void {
    if (this.activeOp.get(projectPath)?.gen === slot.gen) {
      this.activeOp.delete(projectPath)
      if (!silent) this.emit('changed', projectPath)
    }
  }

  /** Release `slot` (if still owner), resolve its `settled` promise, and notify listeners. */
  private finishOp(projectPath: string, slot: OperationSlot, silent = false): void {
    this.releaseOp(projectPath, slot, silent)
    slot.markSettled()
    this.emit('decision-settled', projectPath, slot.gen)
  }

  /**
   * Cancel the active slot for `projectPath`, optionally restricted to `kind`.
   * Prompt preparation has no live CLI process or in-flight run start, so its slot is removed
   * immediately to allow replacement; CLI and run-start phases stay reserved until they terminate.
   */
  private cancelOp(projectPath: string, kind?: OperationKind): OperationSlot | null {
    const slot = this.activeOp.get(projectPath) ?? null
    if (!slot || slot.cancelled || (kind && slot.kind !== kind)) return null
    slot.cancel()
    if (slot.phase === 'prompt') this.activeOp.delete(projectPath)
    return slot
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  snapshot(projectPath: string): PlanSnapshot {
    const store = this.store(projectPath)
    const activeId = store.activeId()
    const shown = activeId && store.exists(activeId) ? activeId : null
    return {
      plans: store.list(),
      activeId: shown,
      autopilot: shown ? store.readAutopilot(shown) : null,
      journal: shown ? store.readJournal(shown).slice(-JOURNAL_FOR_VIEW) : []
    }
  }

  list(projectPath: string): Array<{ id: string; title?: string; state?: string; done?: number; total?: number; milestones?: number; active: boolean; error?: string }> {
    const store = this.store(projectPath)
    const activeId = store.activeId()
    return store.list().map((entry) => entry.plan
      ? { id: entry.id, title: entry.plan.title, state: entry.plan.state, ...planProgress(entry.plan), active: entry.id === activeId }
      : { id: entry.id, active: entry.id === activeId, error: entry.error ?? 'unreadable' })
  }

  /** The plan, or the active one. */
  private resolveId(projectPath: string, planId?: string): string {
    const id = planId ?? this.store(projectPath).activeId()
    if (!id) throw new Error('No plan is active. Call plan_list, then plan_activate, or pass planId.')
    return id
  }

  get(projectPath: string, planId?: string, taskId?: string): unknown {
    const plan = this.store(projectPath).read(this.resolveId(projectPath, planId))
    if (!taskId) return plan
    const task = plan.tasks.find((t) => t.id === taskId)
    if (!task) throw new Error(`Unknown task "${taskId}" in plan "${plan.id}".`)
    return task
  }

  /** Counts, the next task, what the autopilot is doing: little enough for the Strategist's context. */
  status(projectPath: string, planId?: string): Record<string, unknown> {
    const id = this.resolveId(projectPath, planId)
    const store = this.store(projectPath)
    const plan = store.read(id)
    const auto = store.readAutopilot(id)
    const run = this.manager.activeRun(projectPath)
    const liveRun = run && !run.isFinal() && run.state.planTask?.plan === id ? { runId: run.runId, task: run.state.planTask.task, status: run.state.status, step: run.state.current } : null
    return {
      id,
      title: plan.title,
      state: plan.state,
      revision: plan.revision,
      active: store.activeId() === id,
      ...planProgress(plan),
      next: nextTask(plan)?.id ?? null,
      blocked: plan.tasks.filter((t) => t.status === 'blocked').map((t) => ({ id: t.id, reason: t.reason ?? null })),
      followups: plan.followups.length,
      autopilot: auto ? { status: auto.status, task: auto.task, unreviewed: auto.unreviewed, attention: auto.attention, pendingDecision: auto.pending, ...(auto.answering ? { orchestratorAnswering: auto.answering } : {}) } : null,
      run: liveRun
    }
  }

  /**
   * One line for a wait that timed out: enough for the Strategist to see all is
   * well without looking. Null when there is nothing to report on.
   */
  tickLine(projectPath: string): string | null {
    const run = this.manager.activeRun(projectPath)
    const live = run && !run.isFinal() ? run : null
    const runPart = live ? `${live.state.planTask ? live.state.planTask.task : live.definition.id}: ${live.state.current ?? 'starting'} (${live.state.status}), ${Math.round((Date.now() - Date.parse(live.state.startedAt)) / 60_000)} min` : null
    const store = this.store(projectPath)
    const id = store.activeId()
    if (!id || !store.exists(id)) return runPart
    try {
      const plan = store.read(id)
      const progress = formatPlanProgress(planProgress(plan))
      const auto = store.readAutopilot(id)
      return [`Plan ${plan.id} ${progress}`, runPart, auto?.status === 'deciding' ? 'Orchestrator deciding' : null, auto?.answering ? `Orchestrator answering the ${auto.answering.kind} escalation at ${auto.answering.node}` : null].filter(Boolean).join(', ')
    } catch {
      return runPart
    }
  }

  /**
   * The plan whose autopilot is working, or null: the Orchestrator deciding, or a step whose run
   * is running or pausing. A step whose run is paused, stopped or waiting for an answer does no work.
   */
  autopilotWorking(projectPath: string): string | null {
    const store = this.store(projectPath)
    const id = store.activeId()
    if (!id || !store.exists(id)) return null
    const status = store.readAutopilot(id)?.status
    if (this.activeOp.has(projectPath) || status === 'deciding') return id
    const live = this.manager.activeRun(projectPath)
    const stepWorking = live !== null && (live.state.status === 'running' || live.state.status === 'pausing')
    return status === 'running' && stepWorking ? id : null
  }

  /** The transcript, input and answer of one Orchestrator call. */
  decisionRecord(projectPath: string, planId: string, decision: number): DecisionRecord {
    return this.store(projectPath).readDecisionRecord(planId, decision)
  }

  /** Every step visit of one run of a task. */
  runVisits(projectPath: string, runId: string): RunVisitInfo[] {
    return this.manager.runVisits(projectPath, runId)
  }

  /** A task's past run, for the run view. */
  runSnapshot(projectPath: string, runId: string): ReturnType<PipelineManager['runSnapshot']> {
    return this.manager.runSnapshot(projectPath, runId)
  }

  /** What views do to plans; returns a readable error instead of throwing, for showing next to the button. */
  async control(projectPath: string, action: string, options: { planId?: string; note?: string; redecide?: boolean } = {}): Promise<string | null> {
    try {
      if (action === 'run') await this.run(projectPath, options)
      else if (action === 'pause') this.pause(projectPath, options.planId)
      else if (action === 'activate') this.activate(projectPath, options.planId ?? '')
      else return 'Unknown control.'
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  // ── Editing ───────────────────────────────────────────────────────────────

  create(projectPath: string, input: Record<string, unknown>): PlanFile {
    const plan = newPlan(input)
    if (plan.orchestrator?.cli) {
      const cliErr = this.manager.checkHeadlessCli(plan.orchestrator.cli)
      if (cliErr) throw new Error(cliErr)
      const modelErr = this.manager.checkHeadlessModel(plan.orchestrator.cli, plan.orchestrator.model)
      if (modelErr) throw new Error(modelErr)
    }
    const store = this.store(projectPath)
    if (store.exists(plan.id)) throw new Error(`Plan "${plan.id}" already exists; change it with plan_edit.`)
    store.write(plan)
    this.emit('changed', projectPath)
    return plan
  }

  /** The task a live run of this plan works on: it cannot be changed. */
  private lockedTask(projectPath: string, planId: string): string | null {
    const run = this.manager.activeRun(projectPath)
    return run && !run.isFinal() && run.state.planTask?.plan === planId ? run.state.planTask.task : null
  }

  edit(projectPath: string, planId: string | undefined, baseRevision: number, ops: PlanOp[], by: 'strategist' | 'user' = 'strategist'): PlanEditResult {
    const id = this.resolveId(projectPath, planId)
    const store = this.store(projectPath)
    const plan = store.read(id)
    if (baseRevision !== plan.revision) {
      throw new PlanRevisionConflictError(
        `The plan is at revision ${plan.revision}, not ${baseRevision}: it changed since you read it. Read it again with plan_get.`,
        baseRevision,
        plan.revision
      )
    }
    const { plan: edited, changed, replacedAcceptance, warnings } = applyOps(plan, ops, this.lockedTask(projectPath, id))
    if (ops.some((op) => op.op === 'set' && op.orchestrator !== undefined) && edited.orchestrator?.cli) {
      const cliErr = this.manager.checkHeadlessCli(edited.orchestrator.cli)
      if (cliErr) throw new Error(cliErr)
      const modelErr = this.manager.checkHeadlessModel(edited.orchestrator.cli, edited.orchestrator.model)
      if (modelErr) throw new Error(modelErr)
    }
    edited.revision = plan.revision + 1
    store.write(edited)
    store.appendJournal(id, { kind: 'note', at: new Date().toISOString(), text: `Revision ${edited.revision} by the ${by}: ${ops.map((op) => op.op).join(', ')}` })
    this.emit('changed', projectPath)
    return {
      revision: edited.revision,
      changed: edited.tasks.filter((t) => changed.includes(t.id)),
      ...(replacedAcceptance.length ? { replacedAcceptance } : {}),
      ...(warnings.length ? { warnings } : {})
    }
  }

  activate(projectPath: string, planId: string): void {
    const store = this.store(projectPath)
    const plan = store.read(planId)
    if (plan.state !== 'approved' && plan.state !== 'draft') {
      throw new Error(`Plan "${planId}" is ${plan.state}; done or dropped plans cannot be activated.`)
    }
    const current = store.activeId()
    if (current) {
      const auto = store.readAutopilot(current)
      if (this.activeOp.has(projectPath) || (auto && (auto.status === 'deciding' || auto.status === 'running'))) {
        throw new Error(`The autopilot of plan "${current}" is working; plan_pause it first.`)
      }
    }
    if (plan.state === 'draft') {
      store.write({ ...plan, state: 'approved', revision: plan.revision + 1 })
    }
    store.setActive(planId)
    this.emit('changed', projectPath)
  }

  // ── Runs linked to a task ─────────────────────────────────────────────────

  private checkLink(projectPath: string, link: PlanTaskLink): void {
    const plan = this.store(projectPath).read(link.plan)
    const task = plan.tasks.find((t) => t.id === link.task)
    if (!task) throw new Error(`Plan "${link.plan}" has no task "${link.task}".`)
    if (task.milestone) throw new Error(`Task "${link.task}" in plan "${link.plan}" is an unexpanded milestone; expand it with plan_edit (op "split") before starting a run.`)
  }

  /**
   * Marks the task done in the working tree before the task's commit. AIDE never
   * stages the plan file: which files a commit holds is the project's choice, and
   * many repositories forbid files of tools.
   */
  private async planCommit(projectPath: string, link: PlanTaskLink, findings: string[]): Promise<() => void> {
    const store = this.store(projectPath)
    const before = store.read(link.plan)
    store.write(markDone(before, link.task, findings))
    this.emit('changed', projectPath)
    return () => { store.write(before); this.emit('changed', projectPath) }
  }

  /** A run without the autopilot's knowledge: if the Orchestrator is deciding, its call is dropped and the plan holds. */
  private onOutsideStart(projectPath: string): void {
    const slot = this.cancelOp(projectPath, 'decide')
    const hadAfterStep = this.inFlightAfterStep.has(projectPath)
    if (hadAfterStep) this.bumpCompletionEpoch(projectPath)
    const store = this.store(projectPath)
    const id = store.activeId()
    const auto = id ? store.readAutopilot(id) : null
    if (!slot && !hadAfterStep && auto?.status !== 'deciding') return
    if (!auto) return
    const invalidated = this.invalidateShiftState(auto, 'outside_run')
    this.saveAutopilot(store, { ...invalidated, status: 'held', attention: { kind: 'outside_run', reason: 'A run outside the plan started; plan_run continues the plan after it.', at: new Date().toISOString() } })
    this.emit('changed', projectPath)
  }

  private onRunEnded(projectPath: string, runId: string, ok: boolean, data: Record<string, unknown>): void {
    // An Orchestrator answering an escalation of this run has nothing left to answer.
    this.cancelOp(projectPath, 'escalation')
    const state = this.manager.runState(projectPath, runId)
    const link = state?.planTask
    if (!link) return
    // The compact report of the end event: its commits carry `repo` only when the run has several repos.
    const report = data.report as { nonBlockingFindings?: string[]; commits?: Array<{ sha: string; repo?: string }>; costUsd?: number; commitsSkipped?: string } | undefined
    const store = this.store(projectPath)
    try {
      if (ok) {
        const plan = store.read(link.plan)
        // A machine without a commit, or whose last commit step did not run: the status stays in the working tree.
        if (plan.tasks.find((t) => t.id === link.task)?.status !== 'done') store.write(markDone(plan, link.task, report?.nonBlockingFindings ?? []))
      }
      const commits = report?.commits ?? []
      store.appendJournal(link.plan, {
        kind: 'run', at: new Date().toISOString(), task: link.task, runId, result: ok ? 'success' : 'failure', commits: commits.map((c) => c.sha), costUsd: report?.costUsd ?? 0,
        ...(commits.some((c) => c.repo) ? { repos: commits.map((c) => c.repo ?? '') } : {}),
        ...(report?.commitsSkipped ? { commitsSkipped: report.commitsSkipped } : {})
      })
    } catch { /* an unreadable plan file: the autopilot below reports it */ }
    this.emit('changed', projectPath)
    if (state?.planAuto) void this.afterStep(projectPath, link, runId, ok, typeof data.reason === 'string' ? data.reason : null)
  }

  // ── Autopilot ─────────────────────────────────────────────────────────────

  private saveAutopilot(store: PlanStore, state: AutopilotState): AutopilotState {
    const next = { ...state, updatedAt: new Date().toISOString() }
    store.writeAutopilot(next)
    return next
  }

  /** Start or continue the autopilot of the active plan. Throws when it cannot. */
  async run(projectPath: string, options: { planId?: string; note?: string; redecide?: boolean } = {}): Promise<string> {
    const refusal = this.env.runRefusal?.(projectPath) ?? null
    if (refusal) throw new Error(refusal)
    const id = this.resolveId(projectPath, options.planId)
    const store = this.store(projectPath)
    if (store.activeId() !== id) throw new Error(`Plan "${id}" is not active; plan_activate it first.`)
    let plan = store.read(id)
    if (plan.state !== 'approved' && plan.state !== 'draft') throw new Error(`Plan "${id}" is ${plan.state}, not approved.`)
    if (!plan.orchestrator) throw new Error(`Plan "${id}" has no orchestrator prompt; add one with plan_edit (op "set").`)
    const modelErr = this.manager.checkHeadlessModel(plan.orchestrator.cli, plan.orchestrator.model)
    if (modelErr) throw new Error(modelErr)
    const activeOp = this.activeOp.get(projectPath)
    if (activeOp) {
      throw new Error(activeOp.cancelled
        ? 'The autopilot is still stopping the previous Orchestrator call.'
        : activeOp.kind === 'escalation'
          ? 'The autopilot is already working: the Orchestrator is answering an escalation.'
          : 'The autopilot is already working: the Orchestrator is deciding.')
    }
    const live = this.manager.activeRun(projectPath)
    if (live && !live.isFinal()) throw new Error(`Run ${live.runId} is still ${live.state.status}; the plan continues when it ends${live.state.planAuto ? '' : ' (plan_run then)'}.`)

    if (plan.state === 'draft') {
      plan = { ...plan, state: 'approved', revision: plan.revision + 1 }
      store.write(plan)
    }

    const auto = store.readAutopilot(id) ?? emptyAutopilot(id)
    if (options.note?.trim()) store.appendJournal(id, { kind: 'note', at: new Date().toISOString(), text: options.note.trim() })
    this.bumpCompletionEpoch(projectPath)
    this.pauseAfterStep.delete(projectPath)
    // What the plan was holding for has been dealt with: a wait from an older since does not get it again.
    pipelineEvents.resolve(projectPath, (e) => e.runId === `plan:${id}` && e.type === 'plan_attention')
    // The Strategist acted: the count of tasks without it starts over.
    const pending = auto.pending
    const next = nextTask(plan)
    const carryPending = !!(pending && !options.redecide && pending.revision === plan.revision && next?.id === pending.task)
    let nextAuto: AutopilotState = { ...auto, unreviewed: 0, attention: null, pending: null, status: 'deciding' }
    if (options.redecide || (pending && !carryPending)) {
      const reason = options.redecide ? 'redecide' : 'shadow_superseded'
      nextAuto = this.invalidateShiftState(nextAuto, reason)
      if (nextAuto.shift && nextAuto.shift.endedReason === 'shadow') {
        nextAuto = { ...nextAuto, shift: { ...nextAuto.shift, endedReason: reason } }
      }
      if (nextAuto.lastShiftNote && nextAuto.shift && nextAuto.lastShiftNote.shiftId === nextAuto.shift.shiftId && nextAuto.lastShiftNote.endedReason === 'shadow') {
        nextAuto = { ...nextAuto, lastShiftNote: { ...nextAuto.lastShiftNote, endedReason: reason } }
      }
    }
    this.saveAutopilot(store, nextAuto)
    this.emit('changed', projectPath)

    if (carryPending && pending && next) {
      const slot = this.reserveOp(projectPath, 'decide', id, 'starting')
      if (!slot) throw new Error('The autopilot is already working: the Orchestrator is deciding.')
      try {
        await this.startStep(projectPath, plan, next, pending.decision, slot)
      } finally {
        this.finishOp(projectPath, slot)
      }
      return id
    }
    void this.decide(projectPath, id)
    return id
  }

  /** Hold the plan: at once when the Orchestrator is deciding, after the running step otherwise. */
  pause(projectPath: string, planId?: string): 'held' | 'after_step' | 'not_running' {
    const id = this.resolveId(projectPath, planId)
    const store = this.store(projectPath)
    const auto = store.readAutopilot(id)
    if (!auto || (auto.status !== 'deciding' && auto.status !== 'running')) return 'not_running'
    const activeOp = this.activeOp.get(projectPath)
    if (activeOp && activeOp.kind === 'decide' && activeOp.planId === id) {
      if (activeOp.phase === 'starting') {
        this.pauseAfterStep.add(projectPath)
        return 'after_step'
      }
      if (activeOp.cancelled) return 'not_running'
      this.cancelOp(projectPath, 'decide')
      const invalidated = this.invalidateShiftState(auto, 'paused')
      this.saveAutopilot(store, { ...invalidated, status: 'held', attention: { kind: 'paused', reason: 'Paused; plan_run continues.', at: new Date().toISOString() } })
      this.emit('changed', projectPath)
      return 'held'
    }
    if (auto.status === 'deciding') {
      const invalidated = this.invalidateShiftState(auto, 'paused')
      this.saveAutopilot(store, { ...invalidated, status: 'held', attention: { kind: 'paused', reason: 'Paused; plan_run continues.', at: new Date().toISOString() } })
      this.emit('changed', projectPath)
      return 'held'
    }
    this.pauseAfterStep.add(projectPath)
    return 'after_step'
  }

  /** The plan holds and someone must look. `silent`: whoever asked for it already knows. */
  private hold(projectPath: string, planId: string, kind: AttentionKind, reason: string, extra: { proposal?: string; task?: string; decision?: number; silent?: boolean; status?: AutopilotState['status'] } = {}): void {
    const store = this.store(projectPath)
    const auto = store.readAutopilot(planId) ?? emptyAutopilot(planId)
    const invalidated = this.invalidateShiftState(auto, kind)
    const attention: PlanAttention = { kind, reason, ...(extra.proposal ? { proposal: extra.proposal } : {}), ...(extra.task ? { task: extra.task } : {}), ...(extra.decision ? { decision: extra.decision } : {}), at: new Date().toISOString() }
    const saved = this.saveAutopilot(store, { ...invalidated, status: extra.status ?? 'held', attention })
    store.appendJournal(planId, { kind: 'attention', at: attention.at, attention })
    if (!extra.silent) this.announce(projectPath, saved, attention)
    this.emit('changed', projectPath)
  }

  /** Send the attention as an event of the project's feed, with the report of the last run when there is one. */
  private announce(projectPath: string, auto: AutopilotState, attention: PlanAttention): void {
    const report = auto.runId ? this.manager.report(projectPath, auto.runId) : null
    const data: Record<string, unknown> = {
      plan: auto.planId,
      kind: attention.kind,
      reason: clip(attention.reason, 1200),
      ...(attention.proposal ? { proposal: clip(attention.proposal, 800) } : {}),
      ...(attention.task ? { task: attention.task } : {}),
      ...(auto.pending ? { decision: auto.pending } : {}),
      ...(report ? { report: compactReport(report) } : {}),
      summary: `plan ${auto.planId}: ${attention.kind}: ${clip(attention.reason.split('\n')[0], 160)}`
    }
    const runId = `plan:${auto.planId}`
    const { event, delivery } = pipelineEvents.publish(projectPath, runId, 'plan_attention', data)
    this.saveAutopilot(this.store(projectPath), { ...auto, lastEventId: event.id })
    this.manager.emit('event', projectPath, runId, 'plan_attention', data, event.id, delivery)
  }

  private async afterStep(projectPath: string, link: PlanTaskLink, runId: string, ok: boolean, reason: string | null): Promise<void> {
    const epoch = this.forgetEpoch.get(projectPath) ?? 0
    const completionEpoch = this.bumpCompletionEpoch(projectPath)
    this.inFlightAfterStep.set(projectPath, completionEpoch)
    let applied = false
    try {
      const store = this.store(projectPath)
      const id = link.plan
      const initial = store.readAutopilot(id) ?? emptyAutopilot(id)
      const lastCommits = await this.lastCommits(projectPath, runId, initial.lastCommits)
      if ((this.forgetEpoch.get(projectPath) ?? 0) !== epoch || this.completionEpoch.get(projectPath) !== completionEpoch) return
      applied = true
      const latest = store.readAutopilot(id) ?? emptyAutopilot(id)
      const auto = this.saveAutopilot(store, { ...latest, runId, task: link.task, lastCommits, unreviewed: latest.unreviewed + 1, status: 'deciding' })
      this.emit('changed', projectPath)
      if (!ok) { this.hold(projectPath, id, 'run_failed', `The run of task "${link.task}" failed${reason ? `: ${reason}` : '.'}`, { task: link.task }); return }

      let plan: PlanFile
      try {
        plan = store.read(id)
      } catch (err) {
        this.hold(projectPath, id, 'stuck', err instanceof Error ? err.message : String(err))
        return
      }
      const limit = plan.orchestrator?.maxUnreviewed ?? DEFAULT_MAX_UNREVIEWED
      if (this.pauseAfterStep.delete(projectPath)) { this.hold(projectPath, id, 'paused', `Paused after task "${link.task}"; plan_run continues.`, { task: link.task, silent: true }); return }
      if (plan.tasks.find((t) => t.id === link.task)?.checkpoint) { this.hold(projectPath, id, 'checkpoint', `Checkpoint: task "${link.task}" ended.`, { task: link.task }); return }
      const upcoming = nextTask(plan)
      if (upcoming && !upcoming.milestone && auto.unreviewed >= limit) { this.hold(projectPath, id, 'review_due', `${auto.unreviewed} tasks ended since you last acted (limit ${limit}).`, { task: link.task }); return }
      this.startOrDeferDecide(projectPath, id, epoch)
    } finally {
      if (this.inFlightAfterStep.get(projectPath) === completionEpoch) this.inFlightAfterStep.delete(projectPath)
      this.emit('after-step-settled', projectPath, runId, applied)
    }
  }

  /**
   * Launch `decide()` immediately when the project slot is free, or wait until a cancelling
   * operation (e.g. an escalation CLI from the ended run) finishes terminating and re-verify state.
   */
  private startOrDeferDecide(projectPath: string, id: string, epoch: number): void {
    if ((this.forgetEpoch.get(projectPath) ?? 0) !== epoch) return
    const blocking = this.activeOp.get(projectPath)
    if (!blocking) {
      void this.decide(projectPath, id)
      return
    }
    if (!blocking.cancelled) return
    void blocking.settled.then(() => {
      if ((this.forgetEpoch.get(projectPath) ?? 0) !== epoch) return
      const store = this.store(projectPath)
      if (store.activeId() !== id) return
      if (store.readAutopilot(id)?.status !== 'deciding') return
      const live = this.manager.activeRun(projectPath)
      if (live && !live.isFinal()) return
      this.startOrDeferDecide(projectPath, id, epoch)
    })
  }

  /**
   * Re-verify the operation slot and the plan on disk right before applying a `next`
   * decision or saving a shadow `pending` decision. Returns the staleness reason, or null.
   */
  private staleDecisionReason(projectPath: string, store: PlanStore, plan: PlanFile, next: PlanTask, slot: OperationSlot): string | null {
    if (!this.isSlotCurrent(projectPath, slot)) return `operation generation ${slot.gen} is no longer current or was cancelled`
    const activeId = store.activeId()
    if (activeId !== plan.id) return `plan "${plan.id}" is no longer active (active: ${activeId ?? 'none'})`
    let currentPlan: PlanFile
    try {
      currentPlan = store.read(plan.id)
    } catch (err) {
      return `plan "${plan.id}" could not be read (${err instanceof Error ? err.message : String(err)})`
    }
    if (currentPlan.revision !== plan.revision) return `plan revision changed from ${plan.revision} to ${currentPlan.revision}`
    const currentNext = nextTask(currentPlan)
    if (currentNext?.id !== next.id) return `next task changed from "${next.id}" to ${currentNext ? `"${currentNext.id}"` : 'none'}`
    if (currentNext.machine !== next.machine) return `task "${next.id}" machine changed from "${next.machine ?? ''}" to "${currentNext.machine ?? ''}"`
    if (!sameFixedParams(currentNext.params, next.params)) return `task "${next.id}" fixed params changed`
    return null
  }

  /** Ask the Orchestrator about the next task, or hold when the code already knows it must. */
  private async decide(projectPath: string, id: string): Promise<void> {
    const slot = this.reserveOp(projectPath, 'decide', id)
    if (!slot) return
    try {
      const store = this.store(projectPath)
      let plan: PlanFile
      try {
        plan = store.read(id)
      } catch (err) {
        this.releaseOp(projectPath, slot, true)
        this.hold(projectPath, id, 'stuck', err instanceof Error ? err.message : String(err))
        return
      }
      const next = nextTask(plan)
      if (!next) {
        const open = plan.tasks.filter((t) => t.status === 'pending' || t.status === 'blocked')
        if (open.length) {
          this.releaseOp(projectPath, slot, true)
          this.hold(projectPath, id, 'stuck', `No task can start: ${open.map((t) => `${t.id} (${t.status}${t.reason ? `: ${t.reason}` : ''})`).join(', ')}.`)
          return
        }
        store.write({ ...plan, state: 'done' })
        this.releaseOp(projectPath, slot, true)
        this.hold(projectPath, id, 'finished', finishedHoldReason(plan), { status: 'finished' })
        return
      }
      if (next.milestone) {
        this.releaseOp(projectPath, slot, true)
        this.hold(projectPath, id, 'milestone', milestoneHoldReason(plan, next), { task: next.id })
        return
      }
      if (!next.machine) { this.releaseOp(projectPath, slot, true); this.hold(projectPath, id, 'no_machine', `Task "${next.id}" has no machine.`, { task: next.id }); return }
      const problem = this.manager.machineProblem(projectPath, next.machine)
      if (problem) { this.releaseOp(projectPath, slot, true); this.hold(projectPath, id, 'no_machine', `Task "${next.id}": ${problem}`, { task: next.id }); return }
      const orchestrator = plan.orchestrator
      if (!orchestrator) { this.releaseOp(projectPath, slot, true); this.hold(projectPath, id, 'orchestrator_failed', 'The plan has no orchestrator prompt.'); return }
      const modelErr = this.manager.checkHeadlessModel(orchestrator.cli, orchestrator.model)
      if (modelErr) { this.releaseOp(projectPath, slot, true); this.hold(projectPath, id, 'orchestrator_failed', modelErr, { task: next.id }); return }

      const startedAt = new Date().toISOString()
      const decision = await this.callOrchestrator(projectPath, plan, next, orchestrator, slot)
      if (!decision) return // cancelled
      if ('failure' in decision) {
        if (!this.isSlotCurrent(projectPath, slot)) return
        this.releaseOp(projectPath, slot, true)
        this.hold(projectPath, id, 'orchestrator_failed', decision.failure, { task: next.id, decision: decision.number })
        return
      }

      const at = new Date().toISOString()
      const shiftJournal = decision.persistent ? journalShiftFields(decision.persistent) : {}
      if (decision.verdict === 'wake') {
        if (!this.isSlotCurrent(projectPath, slot)) {
          if (decision.persistent) this.invalidateShiftOnDisk(store, id, 'cancelled', decision.number)
          return
        }
        if (decision.persistent) this.commitShift(store, id, decision.number, decision.persistent, { endReason: 'wake' })
        store.appendJournal(id, { kind: 'decision', at, startedAt, decision: decision.number, task: next.id, verdict: decision.verdict, reason: decision.reason, ...(decision.proposal ? { proposal: decision.proposal } : {}), ...(decision.handoff ? { handoff: decision.handoff } : {}), costUsd: decision.costUsd, ...(orchestrator.shadow ? { shadow: true } : {}), ...shiftJournal })
        this.releaseOp(projectPath, slot, true)
        this.hold(projectPath, id, 'wake', decision.reason, { proposal: decision.proposal, task: next.id, decision: decision.number })
        return
      }

      const stale = this.staleDecisionReason(projectPath, store, plan, next, slot)
      if (stale) {
        if (decision.persistent) this.invalidateShiftOnDisk(store, id, 'stale_decision', decision.number)
        const reason = `Discarded stale Orchestrator decision #${decision.number} for task "${next.id}": ${stale}.`
        store.appendJournal(id, { kind: 'note', at, text: reason })
        if (this.isSlotCurrent(projectPath, slot)) {
          this.releaseOp(projectPath, slot, true)
          const auto = store.readAutopilot(id)
          if (auto?.status === 'deciding') {
            this.saveAutopilot(store, { ...auto, status: 'held', attention: { kind: 'paused', reason, task: next.id, decision: decision.number, at } })
          }
          this.emit('changed', projectPath)
        }
        return
      }

      store.appendJournal(id, { kind: 'decision', at, startedAt, decision: decision.number, task: next.id, verdict: decision.verdict, reason: decision.reason, ...(decision.proposal ? { proposal: decision.proposal } : {}), ...(decision.handoff ? { handoff: decision.handoff } : {}), costUsd: decision.costUsd, ...(orchestrator.shadow ? { shadow: true } : {}), ...shiftJournal })
      if (orchestrator.shadow) {
        const { costUsd: _cost, number: _number, persistent: _persistent, shiftNote: _shiftNote, ...plain } = decision as OrchestratorDecision & { costUsd: number | null; number: number; persistent?: PersistentConsultMeta; shiftNote?: unknown }
        if (decision.persistent) {
          this.commitShift(store, id, decision.number, decision.persistent, {
            endReason: 'shadow',
            extraAuto: { pending: { task: next.id, decision: plain, revision: plan.revision } }
          })
        } else {
          const auto = store.readAutopilot(id) ?? emptyAutopilot(id)
          this.saveAutopilot(store, { ...auto, pending: { task: next.id, decision: plain, revision: plan.revision } })
        }
        this.releaseOp(projectPath, slot, true)
        this.hold(projectPath, id, 'shadow', `The Orchestrator would start task "${next.id}": ${decision.reason}`, { task: next.id, decision: decision.number })
        return
      }
      await this.startStep(projectPath, plan, next, decision, slot, decision.number, decision.persistent)
    } finally {
      this.finishOp(projectPath, slot)
    }
  }

  private async startStep(projectPath: string, plan: PlanFile, task: PlanTask, decision: OrchestratorDecision, slot: OperationSlot, decisionNumber?: number, persistentMeta?: PersistentConsultMeta): Promise<void> {
    const store = this.store(projectPath)
    const given = Object.fromEntries(Object.entries(decision.params).filter(([, value]) => value !== null))
    slot.phase = 'starting'
    try {
      await this.manager.start(projectPath, task.machine!, { ...given, ...(task.params ?? {}) }, {
        planTask: { plan: plan.id, task: task.id },
        auto: true,
        instructions: taskInstructions(task, decision.handoff),
        shouldStart: () => (this.isSlotCurrent(projectPath, slot) ? null : 'The autopilot operation was cancelled before the run started.'),
        onCreated: (runId) => {
          if (persistentMeta && decisionNumber !== undefined) {
            this.commitShift(store, plan.id, decisionNumber, persistentMeta, {
              extraAuto: { status: 'running', task: task.id, runId, attention: null }
            })
          } else {
            const auto = store.readAutopilot(plan.id) ?? emptyAutopilot(plan.id)
            this.saveAutopilot(store, { ...auto, status: 'running', task: task.id, runId, attention: null })
          }
          this.releaseOp(projectPath, slot, true)
        }
      })
      this.emit('changed', projectPath)
    } catch (err) {
      if (persistentMeta && decisionNumber !== undefined) this.invalidateShiftOnDisk(store, plan.id, 'start_failed', decisionNumber)
      if (!this.isSlotCurrent(projectPath, slot)) return
      this.pauseAfterStep.delete(projectPath)
      this.releaseOp(projectPath, slot, true)
      this.hold(projectPath, plan.id, 'no_machine', `Task "${task.id}" could not start: ${err instanceof Error ? err.message : String(err)}`, { task: task.id })
    }
  }

  // ── Persistent shift lifecycle ────────────────────────────────────────────

  /** Whether persistent mode is active for `config`; logs one deduplicated journal note on unverified CLI fallback. */
  private isPersistentActive(store: PlanStore, planId: string, config: PlanOrchestrator): boolean {
    if (!config.persistent) return false
    if (this.supportsPersistentCli(config.cli)) return true
    const text = `Persistent Orchestrator mode is disabled for CLI "${config.cli}" (unverified headless resume adapter); falling back to stateless mode.`
    if (!store.readJournal(planId).some((e) => e.kind === 'note' && e.text === text)) {
      store.appendJournal(planId, { kind: 'note', at: new Date().toISOString(), text })
    }
    return false
  }

  /** Clear `shift.sessionId` and `shift.inFlight` without touching `unreviewed` or creating `shift` for stateless plans. */
  private invalidateShiftState(auto: AutopilotState, reason: string, onlyDecision?: number): AutopilotState {
    if (!auto.shift) return auto
    if (onlyDecision !== undefined && auto.shift.inFlight?.decision !== onlyDecision) return auto
    const wasActive = auto.shift.sessionId !== null || auto.shift.inFlight != null
    const endedReason = wasActive ? reason : (auto.shift.endedReason ?? reason)
    const shift: OrchestratorShiftState = { ...auto.shift, sessionId: null, inFlight: null, endedReason }
    const lastShiftNote = auto.lastShiftNote && auto.lastShiftNote.shiftId === auto.shift.shiftId && !auto.lastShiftNote.endedReason
      ? { ...auto.lastShiftNote, endedReason: reason }
      : auto.lastShiftNote
    if (auto.shift.sessionId === null && (auto.shift.inFlight ?? null) === null && auto.shift.endedReason === endedReason && lastShiftNote === auto.lastShiftNote) return auto
    return { ...auto, shift, ...(lastShiftNote !== undefined ? { lastShiftNote } : {}) }
  }

  private invalidateShiftOnDisk(store: PlanStore, planId: string, reason: string, onlyDecision?: number): void {
    const auto = store.readAutopilot(planId)
    if (!auto?.shift) return
    const next = this.invalidateShiftState(auto, reason, onlyDecision)
    if (next !== auto) this.saveAutopilot(store, next)
  }

  /** Commit an accepted persistent turn's shift state and `lastShiftNote` (or destroy session on post-call account drift). */
  private commitShift(
    store: PlanStore,
    planId: string,
    decisionNumber: number,
    meta: PersistentConsultMeta,
    options: { endReason?: string | null; extraAuto?: Partial<AutopilotState> } = {}
  ): AutopilotState {
    const auto = store.readAutopilot(planId) ?? emptyAutopilot(planId)
    const now = new Date().toISOString()
    if (meta.accountDrifted) {
      const shift: OrchestratorShiftState = { ...meta.shift, sessionId: null, inFlight: null, endedReason: meta.accountDrifted }
      const existingNote = auto.lastShiftNote
      const lastShiftNote = existingNote && existingNote.shiftId === meta.shiftId && !existingNote.endedReason
        ? { ...existingNote, endedReason: meta.accountDrifted }
        : existingNote
      return this.saveAutopilot(store, { ...auto, ...(options.extraAuto ?? {}), shift, ...(lastShiftNote !== undefined ? { lastShiftNote } : {}) })
    }
    const becomingRunning = options.extraAuto?.status === 'running'
    const alreadyEnded = !becomingRunning && (auto.status === 'held' || auto.status === 'finished')
    const endedReason = options.endReason ?? (alreadyEnded ? (auto.attention?.kind ?? auto.status) : null)
    const sessionId = endedReason ? null : meta.sessionId
    const shift: OrchestratorShiftState = { ...meta.shift, sessionId, lastUsedAt: now, inFlight: null, endedReason }
    const lastShiftNote: ShiftNoteRecord | null = meta.shiftNote !== null
      ? {
          text: meta.shiftNote,
          shiftId: meta.shiftId,
          decision: decisionNumber,
          planRevision: meta.shift.planRevision,
          specHash: meta.specHash,
          goalHash: meta.goalHash,
          endedReason,
          savedAt: now
        }
      : (auto.lastShiftNote ?? null)
    return this.saveAutopilot(store, { ...auto, ...(options.extraAuto ?? {}), shift, lastShiftNote })
  }

  /** Evaluate all §3.2 pre-call hard reset rules and prepare the persistent turn state. */
  private async preparePersistentTurn(
    projectPath: string,
    store: PlanStore,
    plan: PlanFile,
    task: PlanTask,
    config: PlanOrchestrator,
    slot: OperationSlot
  ): Promise<{ turnState: PersistentTurnState; previousShiftNote: ShiftNoteRecord | null } | null> {
    const targetPhase = task.phase ?? null
    const configHash = orchestratorConfigHash(config)
    const specHash = planSpecHash(projectPath, plan.spec)
    const goalHash = planGoalHash(plan.goal)
    const preAccount = this.env.accountSnapshot ? await this.env.accountSnapshot(config.cli, projectPath) : null
    if (!this.isSlotCurrent(projectPath, slot)) return null

    let auto = store.readAutopilot(plan.id) ?? emptyAutopilot(plan.id)
    const existing = auto.shift ?? null
    const maxTurns = config.maxTurns ?? DEFAULT_PERSISTENT_MAX_TURNS
    const idleTtlMin = config.idleTtlMin ?? DEFAULT_PERSISTENT_IDLE_TTL_MIN
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()

    let resumed = false
    let resetReason: string | undefined
    let shift: OrchestratorShiftState

    if (existing?.sessionId) {
      if (existing.inFlight != null) resetReason = 'in_flight_recovery'
      else if (existing.planRevision !== plan.revision) resetReason = 'plan_revision_changed'
      else if (existing.configHash !== configHash) resetReason = 'config_changed'
      else if (existing.specHash !== specHash) resetReason = 'spec_changed'
      else if (existing.phase !== targetPhase) resetReason = 'phase_changed'
      else if (existing.turns >= maxTurns) resetReason = 'max_turns'
      else {
        const lastUsedMs = Date.parse(existing.lastUsedAt)
        if (!Number.isFinite(lastUsedMs) || nowMs - lastUsedMs > idleTtlMin * 60_000) resetReason = 'idle_ttl_expired'
        else if (preAccount) {
          if (!preAccount.reliable) resetReason = 'account_unreliable'
          else if (preAccount.accountId !== existing.accountId || preAccount.switchedAt !== existing.accountSwitchAt) resetReason = 'account_changed'
        }
      }

      if (!resetReason) {
        resumed = true
        shift = { ...existing }
      } else {
        if (auto.lastShiftNote && auto.lastShiftNote.shiftId === existing.shiftId && !auto.lastShiftNote.endedReason) {
          auto = this.saveAutopilot(store, { ...auto, lastShiftNote: { ...auto.lastShiftNote, endedReason: resetReason } })
        }
        shift = {
          shiftId: existing.shiftId + 1,
          sessionId: null,
          cli: config.cli,
          model: config.model ?? null,
          effort: config.effort ?? null,
          accountId: preAccount?.accountId ?? null,
          accountSwitchAt: preAccount?.switchedAt ?? null,
          planRevision: plan.revision,
          configHash,
          specHash,
          phase: targetPhase,
          turns: 0,
          startedAt: nowIso,
          lastUsedAt: nowIso,
          inFlight: null,
          endedReason: null
        }
      }
    } else {
      if (existing?.inFlight != null) resetReason = 'in_flight_recovery'
      else if (existing?.endedReason) resetReason = existing.endedReason
      else if (existing && auto.lastShiftNote && auto.lastShiftNote.shiftId === existing.shiftId && auto.lastShiftNote.endedReason) {
        resetReason = auto.lastShiftNote.endedReason
      }
      shift = {
        shiftId: (existing?.shiftId ?? 0) + 1,
        sessionId: null,
        cli: config.cli,
        model: config.model ?? null,
        effort: config.effort ?? null,
        accountId: preAccount?.accountId ?? null,
        accountSwitchAt: preAccount?.switchedAt ?? null,
        planRevision: plan.revision,
        configHash,
        specHash,
        phase: targetPhase,
        turns: 0,
        startedAt: nowIso,
        lastUsedAt: nowIso,
        inFlight: null,
        endedReason: null
      }
    }

    // Discard stale shiftNote whenever spec or goal changed.
    if (auto.lastShiftNote && (auto.lastShiftNote.specHash !== specHash || auto.lastShiftNote.goalHash !== goalHash)) {
      auto = this.saveAutopilot(store, { ...auto, lastShiftNote: null })
    }

    const previousShiftNote = auto.lastShiftNote && auto.lastShiftNote.specHash === specHash && auto.lastShiftNote.goalHash === goalHash
      ? auto.lastShiftNote
      : null

    return {
      turnState: {
        shiftId: shift.shiftId,
        taskId: task.id,
        resumed,
        ...(resetReason ? { resetReason } : {}),
        shift,
        preAccount,
        specHash,
        goalHash,
        usedFallback: false
      },
      previousShiftNote
    }
  }

  private async callOrchestrator(projectPath: string, plan: PlanFile, next: PlanTask, config: PlanOrchestrator, slot: OperationSlot): Promise<(OrchestratorDecision & { costUsd: number | null; number: number; persistent?: PersistentConsultMeta }) | { failure: string; number: number } | null> {
    const store = this.store(projectPath)
    const auto = this.saveAutopilot(store, { ...(store.readAutopilot(plan.id) ?? emptyAutopilot(plan.id)), status: 'deciding' })
    this.emit('changed', projectPath)
    const entry = this.manager.machineEntry(projectPath, next.machine!)
    const fixed = new Set(Object.keys(next.params ?? {}))
    const open = Object.fromEntries(Object.entries(entry?.machine.params ?? {}).filter(([name]) => !fixed.has(name)))
    const machineDescription = entry?.machine.description ?? ''
    const persistentActive = this.isPersistentActive(store, plan.id, config)

    if (!persistentActive) {
      if (auto.shift?.sessionId || auto.shift?.inFlight) this.invalidateShiftOnDisk(store, plan.id, 'config_changed')
      const schema = decisionSchema(open)
      const systemAppend = [ORCHESTRATOR_ROLE, '## This plan\'s instructions', config.prompt.trim(), '## Output', outputContract('orchestratorDecision', schema)].join('\n\n')
      const prompt = await this.orchestratorPrompt(projectPath, plan, next, auto, machineDescription)
      if (!this.isSlotCurrent(projectPath, slot)) return null
      const number = this.nextDecisionNumber(store, plan.id)
      const result = await this.consult(projectPath, plan.id, number, config, slot, { prompt, systemAppend, schema, errors: (value) => this.decisionErrors(value, schema, entry?.machine.params, next) })
      if (!result) return null
      if ('failure' in result) return { number, failure: result.failure }
      return { ...(result.structured as OrchestratorDecision), costUsd: result.costUsd, number }
    }

    const prepared = await this.preparePersistentTurn(projectPath, store, plan, next, config, slot)
    if (!prepared) return null
    const schema = decisionSchema(open, { includeShiftNote: true })
    const buildBootstrap = async (
      previousNote: ShiftNoteRecord | null,
      currentPlan: PlanFile,
      currentTask: PlanTask,
      currentConfig: PlanOrchestrator
    ): Promise<{ prompt: string; systemAppend: string } | null> => {
      if (currentTask.machine !== next.machine || !sameFixedParams(currentTask.params, next.params) || !!currentConfig.shadow !== !!config.shadow) return null
      const latestAuto = store.readAutopilot(currentPlan.id) ?? auto
      return {
        prompt: await this.persistentDecisionBootstrapPrompt(projectPath, currentPlan, currentTask, latestAuto, machineDescription, previousNote),
        systemAppend: [PERSISTENT_ORCHESTRATOR_ROLE, '## This plan\'s instructions', currentConfig.prompt.trim(), '## Output', outputContract('orchestratorDecision', schema)].join('\n\n')
      }
    }
    const builtInitial = prepared.turnState.resumed
      ? {
          prompt: await this.persistentDecisionResumedPrompt(projectPath, store, plan, next, store.readAutopilot(plan.id) ?? auto, machineDescription, prepared.turnState.shift.turns + 1, prepared.turnState.shift.lastUsedAt, schema),
          systemAppend: [PERSISTENT_ORCHESTRATOR_ROLE, '## This plan\'s instructions', config.prompt.trim()].join('\n\n')
        }
      : await buildBootstrap(prepared.previousShiftNote, plan, next, config)
    if (!builtInitial || !this.isSlotCurrent(projectPath, slot)) return null
    const { prompt, systemAppend } = builtInitial
    const number = this.nextDecisionNumber(store, plan.id)
    const result = await this.consult(projectPath, plan.id, number, config, slot, {
      prompt,
      systemAppend,
      schema,
      errors: (value) => this.decisionErrors(value, schema, entry?.machine.params, next),
      persistent: { state: prepared.turnState, buildBootstrap }
    })
    if (!result) return null
    if ('failure' in result) return { number, failure: result.failure }
    return { ...(result.structured as OrchestratorDecision), costUsd: result.costUsd, number, ...(result.persistent ? { persistent: result.persistent } : {}) }
  }

  /** Numbers Orchestrator calls of a plan, between tasks and on escalations alike. */
  private nextDecisionNumber(store: PlanStore, planId: string): number {
    const auto = store.readAutopilot(planId) ?? emptyAutopilot(planId)
    return this.saveAutopilot(store, { ...auto, decisions: auto.decisions + 1 }).decisions
  }

  /**
   * One Orchestrator call: a read-only session (fresh in stateless mode, or shift-scoped
   * in persistent mode with pre-call `inFlight` tracking, post-call account verification,
   * and at most one fresh-bootstrap fallback on resume failure / `prompt_too_large`), plus
   * one retry in the same session when the answer does not validate. Null when cancelled;
   * the caller owns reserving and releasing `slot` in `activeOp`.
   */
  private async consult(projectPath: string, planId: string, number: number, config: PlanOrchestrator, slot: OperationSlot,
    call: {
      prompt: string
      systemAppend: string
      schema: Record<string, unknown>
      errors(value: unknown): string[]
      persistent?: {
        state: PersistentTurnState
        buildBootstrap(previousNote: ShiftNoteRecord | null, currentPlan: PlanFile, currentTask: PlanTask, currentConfig: PlanOrchestrator): Promise<{ prompt: string; systemAppend: string } | null>
      }
    }): Promise<{ structured: unknown; costUsd: number | null; persistent?: PersistentConsultMeta } | { failure: string } | null> {
    if (!this.isSlotCurrent(projectPath, slot)) return null
    const store = this.store(projectPath)
    const { prompt, systemAppend, schema, persistent } = call
    const runDir = store.decisionDir(planId, number)
    let activeConfig = config

    const start = (text: string, sysAppend: string, resumeSessionId: string | undefined, kind: 'task' | 'retry'): ReturnType<PipelineManager['startAgent']> => {
      if (persistent) {
        persistent.state.shift = {
          ...persistent.state.shift,
          turns: persistent.state.shift.turns + 1,
          inFlight: { decision: number, startedAt: new Date().toISOString() },
          endedReason: null
        }
        const auto = store.readAutopilot(planId) ?? emptyAutopilot(planId)
        this.saveAutopilot(store, { ...auto, shift: persistent.state.shift })
      }
      store.appendDecisionInput(planId, number, { at: new Date().toISOString(), kind, cli: activeConfig.cli, model: activeConfig.model ?? null, effort: activeConfig.effort ?? null, permissions: 'read-only', resumeSessionId: resumeSessionId ?? null, prompt: text, systemAppend: sysAppend })
      return this.manager.startAgent(projectPath, {
        cli: activeConfig.cli,
        cwd: projectPath,
        runDir,
        prompt: text,
        systemAppend: sysAppend,
        permissions: 'read-only',
        outputSchema: schema,
        model: activeConfig.model,
        effort: activeConfig.effort,
        resumeSessionId,
        timeoutMs: ORCHESTRATOR_TIMEOUT_MS,
        label: `${activeConfig.cli}:plan-orchestrator`,
        onEntry: (e) => {
          store.appendDecisionTranscript(planId, number, e)
          this.emit('decision-entry', projectPath, planId, number, e)
        }
      })
    }

    const runAttempt = async (text: string, sysAppend: string, resumeSessionId: string | undefined, kind: 'task' | 'retry'): Promise<Awaited<ReturnType<PipelineManager['startAgent']>['result']> | null> => {
      if (!this.isSlotCurrent(projectPath, slot)) return null
      const handle = start(text, sysAppend, resumeSessionId, kind)
      slot.phase = 'cli'
      slot.cancelHandle = () => handle.cancel()
      if (!this.isSlotCurrent(projectPath, slot)) {
        const stop = slot.cancelHandle
        slot.cancelHandle = null
        if (stop) {
          try {
            await Promise.resolve(stop()).catch(() => {})
          } catch { /* ignore */ }
        }
        return null
      }
      this.emit('changed', projectPath)
      try {
        const res = await handle.result
        if (slot.cancelDone) await slot.cancelDone
        if (!this.isSlotCurrent(projectPath, slot)) return null
        return res
      } finally {
        slot.cancelHandle = null
        if (slot.cancelDone) await slot.cancelDone
        if (!slot.cancelled) slot.phase = 'prompt'
      }
    }

    let totalCost: number | null = null
    let costSeen = false
    const addCost = (c: number | null): void => {
      if (!costSeen) {
        totalCost = c
        costSeen = true
      } else {
        totalCost = (totalCost ?? 0) + (c ?? 0)
      }
    }

    const checkMidCallResumeReset = async (): Promise<{ cancelled: true } | { resetReason: string | null; account: AccountSnapshot | null }> => {
      if (!persistent) return { resetReason: null, account: null }
      const state = persistent.state
      const maxTurns = activeConfig.maxTurns ?? DEFAULT_PERSISTENT_MAX_TURNS
      const idleTtlMin = activeConfig.idleTtlMin ?? DEFAULT_PERSISTENT_IDLE_TTL_MIN
      if (state.shift.turns >= maxTurns) return { resetReason: 'max_turns', account: null }
      const lastUsedMs = Date.parse(state.shift.lastUsedAt)
      if (!Number.isFinite(lastUsedMs) || Date.now() - lastUsedMs > idleTtlMin * 60_000) return { resetReason: 'idle_ttl_expired', account: null }
      try {
        const currentPlan = store.read(planId)
        if (currentPlan.revision !== state.shift.planRevision) return { resetReason: 'plan_revision_changed', account: null }
        if (currentPlan.orchestrator && orchestratorConfigHash(currentPlan.orchestrator) !== state.shift.configHash) return { resetReason: 'config_changed', account: null }
        if (planSpecHash(projectPath, currentPlan.spec) !== state.shift.specHash) return { resetReason: 'spec_changed', account: null }
        const currentTask = currentPlan.tasks.find((t) => t.id === state.taskId)
        if (currentTask && (currentTask.phase ?? null) !== state.shift.phase) return { resetReason: 'phase_changed', account: null }
      } catch { /* ignore unreadable plan; caller handles staleness */ }
      if (this.env.accountSnapshot) {
        const snap = await this.env.accountSnapshot(activeConfig.cli, projectPath)
        if (!this.isSlotCurrent(projectPath, slot)) return { cancelled: true }
        const pre = state.preAccount
        if (!pre || !pre.reliable || !snap.reliable) return { resetReason: 'account_unreliable', account: snap }
        if (snap.accountId !== pre.accountId || snap.switchedAt !== pre.switchedAt) return { resetReason: 'account_changed', account: snap }
        return { resetReason: null, account: snap }
      }
      return { resetReason: null, account: null }
    }

    const startFreshFallbackShift = async (fallbackReason: string, knownAccount?: AccountSnapshot): Promise<{ prompt: string; systemAppend: string } | { abort: string } | null> => {
      if (!persistent) return null
      persistent.state.usedFallback = true
      this.invalidateShiftOnDisk(store, planId, fallbackReason, number)

      // Rebuild from one consistent snapshot of the current plan, task, and orchestrator config.
      let currentPlan: PlanFile
      try {
        currentPlan = store.read(planId)
      } catch (err) {
        return { abort: `The plan could not be read during fresh-shift fallback: ${err instanceof Error ? err.message : String(err)}` }
      }
      const currentConfig = currentPlan.orchestrator
      const currentTask = currentPlan.tasks.find((t) => t.id === persistent.state.taskId)
      if (!currentConfig || !currentTask) {
        return { abort: 'The plan task or orchestrator configuration changed during fresh-shift fallback.' }
      }
      if (!this.isPersistentActive(store, planId, currentConfig)) {
        return { abort: 'Persistent Orchestrator mode is no longer active for the updated configuration.' }
      }
      if (currentConfig.cli !== activeConfig.cli) {
        const cliErr = this.manager.checkHeadlessCli(currentConfig.cli)
        if (cliErr) return { abort: cliErr }
      }
      const modelErr = this.manager.checkHeadlessModel(currentConfig.cli, currentConfig.model)
      if (modelErr) return { abort: modelErr }

      const prevCli = activeConfig.cli
      const freshAccount = knownAccount !== undefined && currentConfig.cli === prevCli
        ? knownAccount
        : (this.env.accountSnapshot ? await this.env.accountSnapshot(currentConfig.cli, projectPath) : null)
      if (!this.isSlotCurrent(projectPath, slot)) {
        this.invalidateShiftOnDisk(store, planId, 'cancelled', number)
        return null
      }

      const nowIso = new Date().toISOString()
      const nextShiftId = persistent.state.shiftId + 1
      const nextConfigHash = orchestratorConfigHash(currentConfig)
      const nextSpecHash = planSpecHash(projectPath, currentPlan.spec)
      const nextGoalHash = planGoalHash(currentPlan.goal)
      const nextPhase = currentTask.phase ?? null

      let auto = store.readAutopilot(planId)
      if (auto?.lastShiftNote && (auto.lastShiftNote.specHash !== nextSpecHash || auto.lastShiftNote.goalHash !== nextGoalHash)) {
        auto = this.saveAutopilot(store, { ...auto, lastShiftNote: null })
      }
      const freshNote = auto?.lastShiftNote && auto.lastShiftNote.specHash === nextSpecHash && auto.lastShiftNote.goalHash === nextGoalHash
        ? auto.lastShiftNote
        : null
      const fresh = await persistent.buildBootstrap(freshNote, currentPlan, currentTask, currentConfig)
      if (!this.isSlotCurrent(projectPath, slot)) {
        this.invalidateShiftOnDisk(store, planId, 'cancelled', number)
        return null
      }
      if (!fresh) {
        return { abort: 'The plan task or orchestrator configuration changed incompatibly during fresh-shift fallback.' }
      }

      activeConfig = currentConfig
      persistent.state.shiftId = nextShiftId
      persistent.state.resumed = false
      persistent.state.resetReason = fallbackReason
      persistent.state.preAccount = freshAccount
      persistent.state.specHash = nextSpecHash
      persistent.state.goalHash = nextGoalHash
      persistent.state.shift = {
        ...persistent.state.shift,
        shiftId: nextShiftId,
        sessionId: null,
        cli: currentConfig.cli,
        model: currentConfig.model ?? null,
        effort: currentConfig.effort ?? null,
        accountId: freshAccount?.accountId ?? null,
        accountSwitchAt: freshAccount?.switchedAt ?? null,
        planRevision: currentPlan.revision,
        configHash: nextConfigHash,
        specHash: nextSpecHash,
        phase: nextPhase,
        turns: 0,
        startedAt: nowIso,
        lastUsedAt: nowIso,
        inFlight: null,
        endedReason: null
      }
      return fresh
    }

    const initialResumeId = persistent?.state.resumed ? (persistent.state.shift.sessionId ?? undefined) : undefined
    let activePrompt = prompt
    let activeSystemAppend = systemAppend
    let activeResumeId = initialResumeId
    let result: Awaited<ReturnType<PipelineManager['startAgent']>['result']> | null = null
    let errors: string[] = []
    let failure: string | null = null

    for (;;) {
      let attemptRes = await runAttempt(activePrompt, activeSystemAppend, activeResumeId, 'task')
      if (!attemptRes) {
        if (persistent) this.invalidateShiftOnDisk(store, planId, 'cancelled', number)
        return null
      }
      addCost(attemptRes.costUsd)
      let cliErr = !attemptRes.ok ? attemptRes.error : null
      let failedAttemptResumed = Boolean(activeResumeId)

      if (!cliErr) {
        errors = call.errors(attemptRes.structured)
        if (errors.length && attemptRes.sessionId) {
          if (persistent) {
            const check = await checkMidCallResumeReset()
            if ('cancelled' in check) {
              this.invalidateShiftOnDisk(store, planId, 'cancelled', number)
              return null
            }
            if (check.resetReason) {
              if (!persistent.state.usedFallback) {
                const fresh = await startFreshFallbackShift(check.resetReason, check.account ?? undefined)
                if (!fresh) return null
                if ('abort' in fresh) {
                  failure = fresh.abort
                  break
                }
                activePrompt = fresh.prompt
                activeSystemAppend = fresh.systemAppend
                activeResumeId = undefined
                continue
              }
              failure = `The Orchestrator's answer is unusable: ${errors.join('; ')}`
              break
            }
          }
          const retried = await runAttempt(invalidOutputPrompt(errors), activeSystemAppend, attemptRes.sessionId, 'retry')
          if (!retried) {
            if (persistent) this.invalidateShiftOnDisk(store, planId, 'cancelled', number)
            return null
          }
          addCost(retried.costUsd)
          if (!retried.ok) {
            cliErr = retried.error
            failedAttemptResumed = true
          } else {
            attemptRes = retried
            errors = call.errors(attemptRes.structured)
          }
        }
      }

      if (cliErr) {
        // §3.4: One automatic fresh-bootstrap retry on non-cancelled resume failure or prompt_too_large.
        if (persistent && failedAttemptResumed && !persistent.state.usedFallback && cliErr.code !== 'cancelled') {
          const fallbackReason = cliErr.code === 'prompt_too_large' ? 'prompt_too_large' : 'resume_failed'
          const fresh = await startFreshFallbackShift(fallbackReason)
          if (!fresh) return null
          if ('abort' in fresh) {
            failure = fresh.abort
            break
          }
          activePrompt = fresh.prompt
          activeSystemAppend = fresh.systemAppend
          activeResumeId = undefined
          continue
        }
        failure = `The Orchestrator failed (${cliErr.code}): ${cliErr.message}`
        break
      }

      if (errors.length) {
        failure = `The Orchestrator's answer is unusable: ${errors.join('; ')}`
        break
      }
      result = attemptRes
      break
    }

    if (failure) {
      if (persistent) this.invalidateShiftOnDisk(store, planId, 'orchestrator_failed', number)
      return { failure }
    }
    if (!result || !this.isSlotCurrent(projectPath, slot)) {
      if (persistent) this.invalidateShiftOnDisk(store, planId, 'cancelled', number)
      return null
    }

    let persistentMeta: PersistentConsultMeta | undefined
    if (persistent) {
      let accountDrifted: string | null = null
      if (this.env.accountSnapshot) {
        const postAccount = await this.env.accountSnapshot(activeConfig.cli, projectPath)
        if (!this.isSlotCurrent(projectPath, slot)) {
          this.invalidateShiftOnDisk(store, planId, 'cancelled', number)
          return null
        }
        const pre = persistent.state.preAccount
        if (!pre || !pre.reliable || !postAccount.reliable) accountDrifted = 'account_unreliable'
        else if (postAccount.accountId !== pre.accountId || postAccount.switchedAt !== pre.switchedAt) accountDrifted = 'account_changed'
      }
      persistentMeta = {
        shiftId: persistent.state.shiftId,
        turn: persistent.state.shift.turns,
        resumed: persistent.state.resumed,
        ...(persistent.state.resetReason ? { resetReason: persistent.state.resetReason } : {}),
        sessionId: result.sessionId,
        shiftNote: extractShiftNote(result.structured),
        accountDrifted,
        shift: { ...persistent.state.shift },
        specHash: persistent.state.specHash,
        goalHash: persistent.state.goalHash
      }
    }

    store.writeDecision(planId, number, result.structured)
    return { structured: result.structured, costUsd: totalCost, ...(persistentMeta ? { persistent: persistentMeta } : {}) }
  }

  private decisionErrors(value: unknown, schema: Record<string, unknown>, params: Record<string, ParamDefinition> | undefined, next: PlanTask): string[] {
    const errors = validateAgainstSchema(value, schema)
    if (errors.length) return errors
    const decision = value as OrchestratorDecision
    if (decision.verdict !== 'next') return []
    const given = Object.fromEntries(Object.entries(decision.params).filter(([, v]) => v !== null))
    return validateParams(params, { ...given, ...(next.params ?? {}) })
  }

  /**
   * The git setup a plan step's run worked with (the root repo for a run stored before `RunState.git`; the
   * project's current setup when there is no run), or null when commits are not AIDE's business there: no git,
   * `git.commits: false` or an invalid config (spec §6).
   */
  private async committingSetup(projectPath: string, runId: string | null): Promise<Extract<GitSetup, { mode: 'git' }> | null> {
    const state = runId ? this.manager.runState(projectPath, runId) : null
    const setup = state ? state.git ?? rootSetup(projectPath) : await this.manager.gitSetup(projectPath).catch(() => null)
    return setup?.mode === 'git' && setup.commits ? setup : null
  }

  /** HEAD of each repo of the run when its step ended; a repo whose HEAD cannot be read keeps its last known commit. */
  private async lastCommits(projectPath: string, runId: string, previous: Record<string, string>): Promise<Record<string, string>> {
    const setup = await this.committingSetup(projectPath, runId)
    const heads: Record<string, string> = {}
    for (const repo of setup?.repos ?? []) {
      const head = await this.env.headSha(repo.abs).catch(() => null) ?? previous[repo.id]
      if (head) heads[repo.id] = head
    }
    return heads
  }

  /** "Commits made outside the plan": per repo since the last step, lines prefixed `web: ` when there are several repos. */
  private async outsideCommits(projectPath: string, auto: AutopilotState): Promise<string[]> {
    const setup = await this.committingSetup(projectPath, auto.runId)
    if (!setup) return []
    const several = setup.repos.length > 1
    const lines: string[] = []
    for (const repo of setup.repos) {
      const since = auto.lastCommits[repo.id]
      if (!since) continue
      const commits = await this.env.commitsSince(repo.abs, since).catch(() => [])
      lines.push(...commits.map((c) => several ? `${repo.id}: ${c}` : c))
    }
    return lines
  }

  private async orchestratorPrompt(projectPath: string, plan: PlanFile, next: PlanTask, auto: AutopilotState, machineDescription: string): Promise<string> {
    const store = this.store(projectPath)
    const report = auto.runId ? this.manager.report(projectPath, auto.runId) : null
    const outside = await this.outsideCommits(projectPath, auto)
    const journal = store.readJournal(plan.id).filter((e) => e.kind !== 'attention').slice(-JOURNAL_FOR_PROMPT).map(journalLine)
    const nextText = [`${next.id}: ${next.title}`, next.spec ? `Spec: ${next.spec}` : '', next.acceptance?.length ? `Acceptance: ${next.acceptance.join('; ')}` : '', `Machine: ${next.machine} — ${machineDescription}`, next.params ? `Params the plan fixes: ${JSON.stringify(next.params)}` : ''].filter(Boolean).join('\n')
    return [
      planHeading(plan),
      `## Tasks\n\n${planDetail(plan, next.id)}`,
      `## Next task\n\n${nextText}`,
      report ? `## Report of the last step\n\n${clip(JSON.stringify(compactReport(report)), REPORT_CHARS)}` : '## Report of the last step\n\nNo step has run yet: the Strategist has just started this plan, so there is no result to check. Instructions about the last step do not apply to this call; decide whether the first task can start, and fill its params.',
      outside.length ? `## Commits made outside the plan since the last step\n\n${outside.join('\n')}` : '',
      journal.length ? `## Journal\n\n${journal.join('\n')}` : ''
    ].filter(Boolean).join('\n\n')
  }

  private async persistentDecisionBootstrapPrompt(projectPath: string, plan: PlanFile, next: PlanTask, auto: AutopilotState, machineDescription: string, previousNote: ShiftNoteRecord | null): Promise<string> {
    const full = await this.orchestratorPrompt(projectPath, plan, next, auto, machineDescription)
    const header = [
      '# Turn 1: Between-task decision',
      'Current turn type: between-task decision (allowed verdicts: "next", "wake").'
    ].join('\n\n')
    const noteSection = formatPreviousShiftNote(previousNote)
    return [header, full, noteSection].filter(Boolean).join('\n\n')
  }

  private async persistentDecisionResumedPrompt(
    projectPath: string,
    store: PlanStore,
    plan: PlanFile,
    next: PlanTask,
    auto: AutopilotState,
    machineDescription: string,
    turn: number,
    lastUsedAt: string,
    schema: Record<string, unknown>
  ): Promise<string> {
    const report = auto.runId ? this.manager.report(projectPath, auto.runId) : null
    const runState = auto.runId ? this.manager.runState(projectPath, auto.runId) : null
    const outside = await this.outsideCommits(projectPath, auto)
    const factual = factualRecordsSinceLastTurn(store, plan.id, runState, lastUsedAt)
    const nextText = [`${next.id}: ${next.title}`, next.spec ? `Spec: ${next.spec}` : '', next.acceptance?.length ? `Acceptance: ${next.acceptance.join('; ')}` : '', `Machine: ${next.machine} — ${machineDescription}`, next.params ? `Params the plan fixes: ${JSON.stringify(next.params)}` : ''].filter(Boolean).join('\n')
    return [
      `# Turn ${turn}: Between-task decision\n\nCurrent turn type: between-task decision (allowed verdicts: "next", "wake"). This turn's task, instructions, and output JSON schema supersede any previous turn's task or schema.`,
      compactPlanStateSection(plan, next.id),
      `## Next task\n\n${nextText}`,
      report ? `## Report of the last step\n\n${clip(JSON.stringify(compactReport(report)), REPORT_CHARS)}` : '## Report of the last step\n\nNo step has run yet: decide whether the next task can start, and fill its params.',
      outside.length ? `## Commits made outside the plan since the last step\n\n${outside.join('\n')}` : '',
      factual.length ? `## User and Strategist answers / notes since your last turn\n\n${factual.join('\n')}` : '',
      `## Output\n\n${outputContract('orchestratorDecision', schema)}`
    ].filter(Boolean).join('\n\n')
  }

  // ── Escalations inside a plan step ────────────────────────────────────────

  /**
   * Whether the plan's Orchestrator takes an escalation that is being announced:
   * a run the autopilot started, for the agents, of a kind the plan lets it
   * answer, that it has not passed on already. It then answers it or passes it on.
   */
  private claimEscalation(projectPath: string, run: RunState, escalation: Escalation): boolean {
    const link = run.planTask
    if (!run.planAuto || !link || escalation.to !== 'agent') return false
    if (escalation.orchestrator && escalation.orchestrator.status !== 'deciding') return false
    let config: PlanOrchestrator | undefined
    try { config = this.store(projectPath).read(link.plan).orchestrator } catch { return false }
    if (!config?.escalations?.includes(escalation.kind)) return false
    const answered = run.escalations.filter((e) => e.node === escalation.node && e.answer?.by === 'orchestrator').length
    if (answered >= MAX_ORCHESTRATOR_ANSWERS_PER_STEP) {
      // A step that keeps coming back needs more than another answer of the same kind.
      this.manager.setOrchestratorHandling(projectPath, run.runId, escalation.id, { status: 'escalated', reason: `The Orchestrator answered ${answered} escalations of "${escalation.node}" in this run already; AIDE passes this one on.` })
      return false
    }
    const existing = this.activeOp.get(projectPath)
    if (existing) {
      if (!existing.cancelled && existing.kind === 'escalation' && existing.escalationId === escalation.id) return true
      if (existing.cancelled) {
        this.deferEscalation(projectPath, run.runId, link, escalation.id, existing)
        return true
      }
      return false
    }
    void this.answerEscalation(projectPath, run.runId, link, escalation.id, config)
    return true
  }

  /** Wait for a cancelling operation to settle, then answer the escalation if it is still open. */
  private deferEscalation(projectPath: string, runId: string, link: PlanTaskLink, escalationId: string, blocking: OperationSlot): void {
    if (this.pendingEscalations.get(projectPath) === escalationId) return
    const epoch = this.forgetEpoch.get(projectPath) ?? 0
    this.pendingEscalations.set(projectPath, escalationId)
    void blocking.settled.then(() => {
      if (this.pendingEscalations.get(projectPath) === escalationId) this.pendingEscalations.delete(projectPath)
      if ((this.forgetEpoch.get(projectPath) ?? 0) !== epoch) return
      const escalation = this.manager.openEscalation(projectPath, runId, escalationId)
      if (!escalation) return
      const nextBlocking = this.activeOp.get(projectPath)
      if (nextBlocking) {
        if (!nextBlocking.cancelled && nextBlocking.kind === 'escalation' && nextBlocking.escalationId === escalationId) return
        if (nextBlocking.cancelled) {
          this.deferEscalation(projectPath, runId, link, escalationId, nextBlocking)
          return
        }
        this.manager.forwardEscalation(projectPath, runId, escalationId, `${escalation.kind} escalation at ${escalation.node}: the Orchestrator slot is busy`)
        return
      }
      let config: PlanOrchestrator | undefined
      try { config = this.store(projectPath).read(link.plan).orchestrator } catch { /* forward below */ }
      if (!config?.escalations?.includes(escalation.kind)) {
        this.manager.forwardEscalation(projectPath, runId, escalationId, `${escalation.kind} escalation at ${escalation.node}: plan no longer lets the Orchestrator answer it`)
        return
      }
      void this.answerEscalation(projectPath, runId, link, escalationId, config)
    })
  }

  private async answerEscalation(projectPath: string, runId: string, link: PlanTaskLink, escalationId: string, config: PlanOrchestrator): Promise<void> {
    const store = this.store(projectPath)
    const escalation = this.manager.openEscalation(projectPath, runId, escalationId)
    if (!escalation) return
    const slot = this.reserveOp(projectPath, 'escalation', link.plan, 'prompt', escalationId)
    if (!slot) return
    const forward = (handling: OrchestratorHandling, summary: string): void => {
      this.manager.setOrchestratorHandling(projectPath, runId, escalationId, handling)
      this.manager.forwardEscalation(projectPath, runId, escalationId, summary)
    }
    let number: number | null = null
    try {
      const plan = store.read(link.plan)
      const task = plan.tasks.find((t) => t.id === link.task)
      if (!task) throw new Error(`Plan "${plan.id}" has no task "${link.task}" any more.`)
      const modelErr = this.manager.checkHeadlessModel(config.cli, config.model)
      if (modelErr) {
        forward({ status: 'failed', reason: modelErr }, `${escalation.kind} escalation at ${escalation.node}: the Orchestrator could not answer it (${clip(modelErr, 120)})`)
        return
      }
      number = this.nextDecisionNumber(store, plan.id)
      this.manager.setOrchestratorHandling(projectPath, runId, escalationId, { status: 'deciding', decision: number })
      const currentAuto = this.saveAutopilot(store, { ...(store.readAutopilot(plan.id) ?? emptyAutopilot(plan.id)), answering: { decision: number, node: escalation.node, kind: escalation.kind } })
      const actions = (compactEscalation(escalation).actions as string[]).filter((a) => a !== 'stop')
      const persistentActive = this.isPersistentActive(store, plan.id, config)
      let schema: Record<string, unknown>
      let systemAppend: string
      let prompt: string
      let persistentCall: { state: PersistentTurnState; buildBootstrap(previousNote: ShiftNoteRecord | null, currentPlan: PlanFile, currentTask: PlanTask, currentConfig: PlanOrchestrator): Promise<{ prompt: string; systemAppend: string } | null> } | undefined

      const isLimit = escalation.kind === 'limit'
      if (!persistentActive) {
        if (currentAuto.shift?.sessionId || currentAuto.shift?.inFlight) this.invalidateShiftOnDisk(store, plan.id, 'config_changed')
        schema = escalationSchema(actions)
        systemAppend = [
          ESCALATION_ROLE,
          ...(isLimit ? [LIMIT_ESCALATION_GUIDANCE] : []),
          '## This plan\'s instructions',
          config.prompt.trim(),
          '## Output',
          outputContract('escalationDecision', schema)
        ].join('\n\n')
        prompt = await this.escalationPrompt(projectPath, plan, task, runId, escalation, actions)
        if (!this.isSlotCurrent(projectPath, slot)) return
      } else {
        const prepared = await this.preparePersistentTurn(projectPath, store, plan, task, config, slot)
        if (!prepared) return
        schema = escalationSchema(actions, { includeShiftNote: true })
        const buildBootstrap = async (
          previousNote: ShiftNoteRecord | null,
          currentPlan: PlanFile,
          currentTask: PlanTask,
          currentConfig: PlanOrchestrator
        ): Promise<{ prompt: string; systemAppend: string } | null> => {
          if (!currentConfig.escalations?.includes(escalation.kind) || !!currentConfig.shadow !== !!config.shadow) return null
          return {
            prompt: await this.persistentEscalationBootstrapPrompt(projectPath, currentPlan, currentTask, runId, escalation, actions, previousNote),
            systemAppend: [
              PERSISTENT_ORCHESTRATOR_ROLE,
              ...(isLimit ? [LIMIT_ESCALATION_GUIDANCE] : []),
              '## This plan\'s instructions',
              currentConfig.prompt.trim(),
              '## Output',
              outputContract('escalationDecision', schema)
            ].join('\n\n')
          }
        }
        if (prepared.turnState.resumed) {
          const latestAuto = store.readAutopilot(plan.id) ?? currentAuto
          prompt = await this.persistentEscalationResumedPrompt(projectPath, store, plan, task, latestAuto, runId, escalation, actions, prepared.turnState.shift.turns + 1, prepared.turnState.shift.lastUsedAt, schema)
          if (!this.isSlotCurrent(projectPath, slot)) return
          systemAppend = [
            PERSISTENT_ORCHESTRATOR_ROLE,
            ...(isLimit ? [LIMIT_ESCALATION_GUIDANCE] : []),
            '## This plan\'s instructions',
            config.prompt.trim()
          ].join('\n\n')
        } else {
          const built = await buildBootstrap(prepared.previousShiftNote, plan, task, config)
          if (!built || !this.isSlotCurrent(projectPath, slot)) return
          prompt = built.prompt
          systemAppend = built.systemAppend
        }
        persistentCall = { state: prepared.turnState, buildBootstrap }
      }

      const startedAt = new Date().toISOString()
      const result = await this.consult(projectPath, plan.id, number, config, slot, { prompt, systemAppend, schema, errors: (value) => escalationErrors(value, schema), ...(persistentCall ? { persistent: persistentCall } : {}) })
      if (!result || !this.isSlotCurrent(projectPath, slot)) {
        if (persistentCall) this.invalidateShiftOnDisk(store, plan.id, 'cancelled', number)
        return // the run ended, or AIDE is closing: a restart announces the escalation again
      }
      if (!this.manager.openEscalation(projectPath, runId, escalationId)) {
        if (persistentCall) this.invalidateShiftOnDisk(store, plan.id, 'escalation_race_lost', number)
        store.appendJournal(plan.id, { kind: 'note', at: new Date().toISOString(), text: `The ${escalation.kind} escalation at ${escalation.node} was answered by someone else while the Orchestrator decided (call ${number}).` })
        return
      }
      if ('failure' in result) {
        forward({ status: 'failed', decision: number, reason: result.failure }, `${escalation.kind} escalation at ${escalation.node}: the Orchestrator could not answer it (${clip(result.failure, 120)})`)
        return
      }
      const decision = result.structured as EscalationDecision
      const shadow = decision.verdict === 'answer' && !!config.shadow
      const shiftJournal = result.persistent ? journalShiftFields(result.persistent) : {}
      store.appendJournal(plan.id, {
        kind: 'decision', at: new Date().toISOString(), startedAt, decision: number, task: task.id, verdict: decision.verdict, reason: decision.reason,
        ...(decision.proposal ? { proposal: decision.proposal } : {}), costUsd: result.costUsd, ...(shadow ? { shadow: true } : {}), ...shiftJournal,
        escalation: { runId, id: escalationId, kind: escalation.kind, node: escalation.node, ...(decision.action ? { action: decision.action } : {}), ...(decision.text ? { text: decision.text } : {}) }
      })
      this.emit('changed', projectPath)
      if (decision.verdict === 'escalate') {
        if (result.persistent) this.commitShift(store, plan.id, number, result.persistent)
        forward({ status: 'escalated', decision: number, reason: decision.reason, ...(decision.proposal ? { proposal: decision.proposal } : {}) }, `${escalation.kind} escalation at ${escalation.node}, passed on by the Orchestrator: ${clip(decision.reason, 160)}`)
        return
      }
      const answer = { action: decision.action!, text: decision.text }
      if (shadow) {
        if (result.persistent) this.commitShift(store, plan.id, number, result.persistent, { endReason: 'shadow' })
        forward({ status: 'shadow', decision: number, reason: decision.reason, answer }, `${escalation.kind} escalation at ${escalation.node}; the Orchestrator would answer ${answer.action} (shadow mode)`)
        return
      }
      this.manager.setOrchestratorHandling(projectPath, runId, escalationId, { status: 'answered', decision: number, reason: decision.reason, answer })
      slot.phase = 'starting'
      try {
        await this.manager.answer(projectPath, escalationId, { ...answer, by: 'orchestrator' }, runId)
        if (result.persistent) {
          if (!this.isSlotCurrent(projectPath, slot)) {
            this.invalidateShiftOnDisk(store, plan.id, 'cancelled', number)
          } else {
            this.commitShift(store, plan.id, number, result.persistent)
          }
        }
      } catch (err) {
        if (result.persistent) this.invalidateShiftOnDisk(store, plan.id, 'answer_rejected', number)
        // Answered meanwhile, or the answer does not fit: the Strategist decides.
        if (this.manager.openEscalation(projectPath, runId, escalationId)) forward({ status: 'failed', decision: number, reason: err instanceof Error ? err.message : String(err) }, `${escalation.kind} escalation at ${escalation.node}: the Orchestrator's answer was refused`)
      }
    } catch (err) {
      if (number !== null) this.invalidateShiftOnDisk(store, link.plan, 'orchestrator_failed', number)
      if (this.manager.openEscalation(projectPath, runId, escalationId)) forward({ status: 'failed', ...(number !== null ? { decision: number } : {}), reason: err instanceof Error ? err.message : String(err) }, `${escalation.kind} escalation at ${escalation.node}: the Orchestrator could not answer it`)
    } finally {
      const auto = store.readAutopilot(link.plan)
      if (auto?.answering && (number === null || auto.answering.decision === number)) this.saveAutopilot(store, { ...auto, answering: null })
      this.finishOp(projectPath, slot, true)
      this.emit('changed', projectPath)
    }
  }

  private async buildEscalationContextSections(
    projectPath: string,
    runId: string,
    escalation: Escalation
  ): Promise<{ scopeSection: string; loopHistorySection: string; signalsSection: string }> {
    const snap = this.manager.runSnapshot(projectPath, runId)
    const state = snap?.state ?? this.manager.runState(projectPath, runId)
    const machine = snap?.machine ?? (state ? this.manager.machineEntry(projectPath, state.machineId)?.machine : undefined)
    const params = this.manager.runParams(projectPath, runId)
    const scopePatterns = extractScopePatterns(params)
    const isLimit = escalation.kind === 'limit'

    const changedFiles = (isLimit || scopePatterns.length > 0)
      ? await this.manager.runChangedFiles(projectPath, runId)
      : null
    const scopeAnalysis = changedFiles !== null ? analyzeScopeDrift(params, changedFiles) : null
    const scopeSection = formatScopeSection(scopeAnalysis, {
      scopePatterns,
      ...(isLimit ? { changedFiles } : {})
    })

    if (!isLimit || !state || !machine) {
      return { scopeSection, loopHistorySection: '', signalsSection: '' }
    }

    const { loopLeafOrder, passes } = buildLoopIterations(
      escalation.node,
      machine,
      state.history,
      state.escalations,
      (node, visit) => this.manager.output(projectPath, node, visit, runId)?.output
    )
    const orchestratorAnswersUsed = state.escalations.filter(
      (e) => e.node === escalation.node && e.answer?.by === 'orchestrator'
    ).length
    const signals = computeLimitSignals({
      blockId: escalation.node,
      passes,
      loopLeafOrder,
      scopeAnalysis,
      orchestratorAnswersUsed,
      maxOrchestratorAnswers: MAX_ORCHESTRATOR_ANSWERS_PER_STEP
    })

    return {
      scopeSection,
      loopHistorySection: formatLoopHistorySection(passes),
      signalsSection: formatSignalsSection(signals)
    }
  }

  private async escalationPrompt(projectPath: string, plan: PlanFile, task: PlanTask, runId: string, escalation: Escalation, actions: string[]): Promise<string> {
    const store = this.store(projectPath)
    const report = this.manager.report(projectPath, runId)
    const state = this.manager.runState(projectPath, runId)
    const machine = state ? this.manager.machineEntry(projectPath, state.machineId)?.machine : undefined
    const earlier = (state?.escalations ?? []).filter((e) => e.id !== escalation.id).map((e) => `- ${e.kind} at ${e.node}: ${clip(e.message.split('\n')[0], 200)} → ${e.answer ? `${e.answer.action} by the ${e.answer.by}${e.answer.text ? `: ${clip(e.answer.text, 300)}` : ''}` : 'open'}`)
    const source = escalation.source ? this.manager.output(projectPath, escalation.source.step, escalation.source.visit, runId) : null
    const journal = store.readJournal(plan.id).filter((e) => e.kind !== 'attention').slice(-JOURNAL_FOR_PROMPT).map(journalLine)
    const { scopeSection, loopHistorySection, signalsSection } = await this.buildEscalationContextSections(projectPath, runId, escalation)
    const taskText = [`${task.id}: ${task.title}`, task.spec ? `Spec: ${task.spec}` : '', task.acceptance?.length ? `Acceptance: ${task.acceptance.join('; ')}` : '', machine ? `Machine: ${machine.id} — ${machine.description}` : ''].filter(Boolean).join('\n')
    return [
      planHeading(plan),
      `## Tasks\n\n${planDetail(plan, null)}`,
      `## The task this run does\n\n${taskText}`,
      scopeSection,
      report ? `## The run so far\n\n${clip(JSON.stringify(compactReport(report)), REPORT_CHARS)}` : '',
      loopHistorySection,
      signalsSection,
      earlier.length ? `## Earlier decisions in this run\n\n${earlier.join('\n')}` : '',
      `## The escalation\n\nKind: ${escalation.kind}, at "${escalation.node}". Actions you can choose: ${actions.join(', ')}.\n\n${clip(escalation.message, ESCALATION_MESSAGE_CHARS)}`,
      source ? `## Output of "${source.step}" (visit ${source.visit}), which raised it\n\n${clip(typeof source.output === 'string' ? source.output : JSON.stringify(source.output, null, 2), SOURCE_OUTPUT_CHARS)}` : '',
      journal.length ? `## Journal\n\n${journal.join('\n')}` : ''
    ].filter(Boolean).join('\n\n')
  }

  private async persistentEscalationBootstrapPrompt(projectPath: string, plan: PlanFile, task: PlanTask, runId: string, escalation: Escalation, actions: string[], previousNote: ShiftNoteRecord | null): Promise<string> {
    const full = await this.escalationPrompt(projectPath, plan, task, runId, escalation, actions)
    const header = [
      `# Turn 1: Escalation inside task "${task.id}"`,
      `Current turn type: escalation inside a step (allowed verdicts: "answer", "escalate"; allowed actions: ${actions.join(', ')}).`
    ].join('\n\n')
    const noteSection = formatPreviousShiftNote(previousNote)
    return [header, full, noteSection].filter(Boolean).join('\n\n')
  }

  private async persistentEscalationResumedPrompt(
    projectPath: string,
    store: PlanStore,
    plan: PlanFile,
    task: PlanTask,
    auto: AutopilotState,
    runId: string,
    escalation: Escalation,
    actions: string[],
    turn: number,
    lastUsedAt: string,
    schema: Record<string, unknown>
  ): Promise<string> {
    const report = this.manager.report(projectPath, runId)
    const state = this.manager.runState(projectPath, runId)
    const machine = state ? this.manager.machineEntry(projectPath, state.machineId)?.machine : undefined
    const earlier = (state?.escalations ?? []).filter((e) => e.id !== escalation.id).map((e) => `- ${e.kind} at ${e.node}: ${clip(e.message.split('\n')[0], 200)} → ${e.answer ? `${e.answer.action} by the ${e.answer.by}${e.answer.text ? `: ${clip(e.answer.text, 300)}` : ''}` : 'open'}`)
    const source = escalation.source ? this.manager.output(projectPath, escalation.source.step, escalation.source.visit, runId) : null
    const outside = await this.outsideCommits(projectPath, auto)
    const factual = factualRecordsSinceLastTurn(store, plan.id, state, lastUsedAt, escalation.id)
    const { scopeSection, loopHistorySection, signalsSection } = await this.buildEscalationContextSections(projectPath, runId, escalation)
    const taskText = [`${task.id}: ${task.title}`, task.spec ? `Spec: ${task.spec}` : '', task.acceptance?.length ? `Acceptance: ${task.acceptance.join('; ')}` : '', machine ? `Machine: ${machine.id} — ${machine.description}` : ''].filter(Boolean).join('\n')
    return [
      `# Turn ${turn}: Escalation inside task "${task.id}"\n\nCurrent turn type: escalation inside a step (allowed verdicts: "answer", "escalate"; allowed actions: ${actions.join(', ')}). This turn's task, instructions, and output JSON schema supersede any previous turn's task or schema.`,
      compactPlanStateSection(plan, task.id),
      `## The task this run does\n\n${taskText}`,
      scopeSection,
      report ? `## The run so far\n\n${clip(JSON.stringify(compactReport(report)), REPORT_CHARS)}` : '',
      loopHistorySection,
      signalsSection,
      earlier.length ? `## Earlier decisions in this run\n\n${earlier.join('\n')}` : '',
      `## The escalation\n\nKind: ${escalation.kind}, at "${escalation.node}". Actions you can choose: ${actions.join(', ')}.\n\n${clip(escalation.message, ESCALATION_MESSAGE_CHARS)}`,
      source ? `## Output of "${source.step}" (visit ${source.visit}), which raised it\n\n${clip(typeof source.output === 'string' ? source.output : JSON.stringify(source.output, null, 2), SOURCE_OUTPUT_CHARS)}` : '',
      outside.length ? `## Commits made outside the plan since the last step\n\n${outside.join('\n')}` : '',
      factual.length ? `## User and Strategist answers / notes since your last turn\n\n${factual.join('\n')}` : '',
      escalation.kind === 'limit' ? LIMIT_ESCALATION_GUIDANCE : '',
      `## Output\n\n${outputContract('escalationDecision', schema)}`
    ].filter(Boolean).join('\n\n')
  }

  // ── Project lifecycle ─────────────────────────────────────────────────────

  /** After the project opens (and runs were recovered): pick up where the autopilot was. */
  recover(projectPath: string): void {
    const epoch = this.forgetEpoch.get(projectPath) ?? 0
    const seq = (this.recoverSeq.get(projectPath) ?? 0) + 1
    this.recoverSeq.set(projectPath, seq)
    const blocking = this.activeOp.get(projectPath)
    if (blocking?.cancelled) {
      void blocking.settled.then(() => {
        if ((this.forgetEpoch.get(projectPath) ?? 0) !== epoch || this.recoverSeq.get(projectPath) !== seq) return
        this.recoverNow(projectPath, epoch, seq)
      })
      return
    }
    this.recoverNow(projectPath, epoch, seq)
  }

  private recoverNow(projectPath: string, epoch: number, seq: number): void {
    const blocking = this.activeOp.get(projectPath)
    if (blocking?.cancelled) {
      void blocking.settled.then(() => {
        if ((this.forgetEpoch.get(projectPath) ?? 0) !== epoch || this.recoverSeq.get(projectPath) !== seq) return
        this.recoverNow(projectPath, epoch, seq)
      })
      return
    }
    const store = this.store(projectPath)
    const id = store.activeId()
    let auto = id ? store.readAutopilot(id) : null
    if (!id || !auto) return
    // §3.3: Never resume a shift session that was mid-flight when AIDE exited/crashed.
    if (auto.shift?.inFlight) {
      auto = this.saveAutopilot(store, this.invalidateShiftState(auto, 'in_flight_recovery'))
    }
    if (auto.lastEventId) pipelineEvents.seed(projectPath, auto.lastEventId + 1)
    if (auto.status === 'deciding') {
      const live = this.manager.activeRun(projectPath)
      if (!live || live.isFinal()) void this.decide(projectPath, id)
      return
    }
    if (auto.status === 'held' && auto.attention && auto.attention.kind !== 'paused' && auto.attention.kind !== 'outside_run') {
      this.announce(projectPath, auto, { ...auto.attention, reason: `AIDE restarted; still waiting: ${auto.attention.reason}` })
      return
    }
    if (auto.status === 'running' && auto.runId && auto.task) {
      const run = this.manager.runState(projectPath, auto.runId)
      // It ended while nobody was listening.
      if (run && (run.status === 'finished' || run.status === 'failed')) void this.afterStep(projectPath, { plan: id, task: auto.task }, auto.runId, run.status === 'finished', null)
    }
  }

  /** The project closes or AIDE quits: the call in progress dies, and the autopilot asks again next time. */
  forget(projectPath: string): void {
    this.forgetEpoch.set(projectPath, (this.forgetEpoch.get(projectPath) ?? 0) + 1)
    this.bumpCompletionEpoch(projectPath)
    this.inFlightAfterStep.delete(projectPath)
    this.pendingEscalations.delete(projectPath)
    this.cancelOp(projectPath)
    this.pauseAfterStep.delete(projectPath)
  }

  prepareShutdown(): void {
    for (const projectPath of new Set(this.activeOp.keys())) this.forget(projectPath)
  }
}

/** The plan's title, goal and the document of its intent: the big picture of every Orchestrator call. */
function planHeading(plan: PlanFile): string {
  return [`# Plan: ${plan.title}`, plan.goal ? `Goal: ${plan.goal}` : '', plan.spec ? `The intent of the whole plan is described in ${plan.spec}; read it when the decision depends on where the plan is going.` : ''].filter(Boolean).join('\n\n')
}

function journalShiftFields(meta: PersistentConsultMeta): { shiftId: number; turn: number; resumed: boolean; resetReason?: string } {
  return {
    shiftId: meta.shiftId,
    turn: meta.turn,
    resumed: meta.resumed,
    ...(meta.resetReason ? { resetReason: meta.resetReason } : {})
  }
}

function formatPreviousShiftNote(note: ShiftNoteRecord | null): string {
  if (!note || !note.text.trim()) return ''
  const why = note.endedReason ? ` (${note.endedReason})` : ''
  return `## Previous Orchestrator shift note\n\nShift #${note.shiftId} ended${why}:\n${note.text}`
}

function compactPlanStateSection(plan: PlanFile, currentId: string | null): string {
  const progress = formatPlanProgress(planProgress(plan))
  const lines = [
    '## Current plan state',
    '',
    `Plan: ${plan.title} (revision ${plan.revision}, state: ${plan.state}, progress: ${progress})`,
    planOutline(plan, currentId)
  ]
  if (plan.followups.length) {
    lines.push('', 'Open follow-ups:', ...plan.followups.map((f) => `- ${f.id} (from ${f.from}): ${f.text}`))
  }
  return lines.join('\n')
}

function factualRecordsSinceLastTurn(
  store: PlanStore,
  planId: string,
  runState: RunState | null,
  lastUsedAt: string,
  excludeEscalationId?: string
): string[] {
  const records: string[] = []
  const journal = store.readJournal(planId)
  let lastDecisionIdx = -1
  for (let i = journal.length - 1; i >= 0; i--) {
    if (journal[i].kind === 'decision') {
      lastDecisionIdx = i
      break
    }
  }
  const trailing = lastDecisionIdx >= 0 ? journal.slice(lastDecisionIdx + 1) : journal.filter((e) => e.at >= lastUsedAt)
  for (const entry of trailing) {
    if (entry.kind === 'note') records.push(`- [note ${entry.at}] ${clip(entry.text, 400)}`)
  }
  if (runState) {
    for (const esc of runState.escalations) {
      if (esc.id === excludeEscalationId) continue
      if (esc.answer && esc.answer.by !== 'orchestrator' && esc.answer.at >= lastUsedAt) {
        records.push(`- [escalation answer by ${esc.answer.by} at ${esc.answer.at}] ${esc.kind} at "${esc.node}" → ${esc.answer.action}${esc.answer.text ? `: ${clip(esc.answer.text, 400)}` : ''}`)
      }
    }
    for (const amendment of runState.amendments ?? []) {
      if (amendment.by !== 'orchestrator' && amendment.at >= lastUsedAt) {
        records.push(`- [amendment by ${amendment.by} at ${amendment.at}]${amendment.node ? ` (at "${amendment.node}")` : ''} ${clip(amendment.text, 400)}`)
      }
    }
  }
  return records
}

/** What is wrong with an answer to an escalation beyond its schema. */
function escalationErrors(value: unknown, schema: Record<string, unknown>): string[] {
  const errors = validateAgainstSchema(value, schema)
  if (errors.length) return errors
  const decision = value as EscalationDecision
  if (decision.verdict === 'answer' && !decision.action) return ['"action" is required with verdict "answer".']
  return []
}

function journalLine(entry: JournalEntry): string {
  switch (entry.kind) {
    case 'decision':
      if (entry.escalation) return `${entry.at} answer to the ${entry.escalation.kind} escalation at ${entry.escalation.node} in ${entry.task}: ${entry.verdict}${entry.escalation.action ? ` ${entry.escalation.action}` : ''}${entry.shadow ? ' (shadow)' : ''} — ${clip(entry.reason, 200)}`
      return `${entry.at} decision on ${entry.task}: ${entry.verdict} — ${clip(entry.reason, 200)}${entry.handoff ? ` Handoff: ${clip(entry.handoff, 200)}` : ''}`
    case 'run': return `${entry.at} run of ${entry.task}: ${entry.result}${entry.commits.length ? ` (${journalCommitsText(entry.commits, entry.repos)})` : entry.commitsSkipped ? ` (commits ${skippedLabel(entry.commitsSkipped)})` : ''}`
    case 'note': return `${entry.at} note: ${clip(entry.text, 400)}`
    case 'attention': return `${entry.at} attention: ${entry.attention.kind}`
  }
}
