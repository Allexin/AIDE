/**
 * Plan files (`aide/plans/<id>.json`) and the autopilot's state, shared with the
 * renderer. See docs/plan-mode-spec.md.
 */

export type PlanState = 'draft' | 'approved' | 'done' | 'dropped'
export type PlanTaskStatus = 'pending' | 'done' | 'blocked' | 'dropped'

export interface PlanTask {
  id: string
  title: string
  status: PlanTaskStatus
  /** Why it is blocked or dropped. */
  reason?: string
  /** Groups tasks in views; tasks of a phase need not be adjacent. */
  phase?: string
  /** Tasks that must be done or dropped first. */
  after?: string[]
  /** The machine that does this task under the autopilot. */
  machine?: string
  /** Machine params fixed by the plan; the Orchestrator fills the rest. */
  params?: Record<string, unknown>
  /** Where the task is described, e.g. `docs/x.md#csp`. */
  spec?: string
  acceptance?: string[]
  /** The Strategist is woken after this task, whatever the Orchestrator would say. */
  checkpoint?: boolean
  /**
   * Unexpanded coarse slice/milestone placeholder (rolling-horizon planning).
   * Autopilot holds with `milestone` attention when it becomes the next task so
   * the Strategist reads ground truth and expands it with `plan_edit` (`split`).
   */
  milestone?: boolean
}

export interface PlanFollowup {
  id: string
  text: string
  /** The task whose run found it. */
  from: string
  at: string
}

export interface PlanOrchestrator {
  cli: string
  model?: string
  effort?: string
  /** What to check and when to wake the Strategist. */
  prompt: string
  /** Tasks in a row without the Strategist before it is woken anyway (default 5). */
  maxUnreviewed?: number
  /** Decisions are shown to the Strategist instead of being carried out. */
  shadow?: boolean
  /**
   * Kinds of escalation inside a plan step that the Orchestrator answers before the
   * Strategist sees them; it may still pass one on. Absent: all go to the Strategist.
   */
  escalations?: EscalationKind[]
  /** Enables shift-scoped session persistence for this plan's Orchestrator (default false). */
  persistent?: boolean
  /** Maximum actual CLI invocations (including retries and escalation answers) inside one shift (default 12). */
  maxTurns?: number
  /** Maximum idle gap in minutes between turns of the same shift (default 720). */
  idleTtlMin?: number
}

export type EscalationKind = 'step' | 'gate' | 'limit' | 'engine'
export const ESCALATION_KINDS: readonly EscalationKind[] = ['step', 'gate', 'limit', 'engine']

export interface PlanFile {
  id: string
  title: string
  goal?: string
  /** Where the intent of the whole plan is described: the Orchestrator reads it for the big picture. */
  spec?: string
  state: PlanState
  /** Counts edits by the Strategist and the user. */
  revision: number
  orchestrator?: PlanOrchestrator
  tasks: PlanTask[]
  followups: PlanFollowup[]
}

export type AutopilotStatus = 'idle' | 'deciding' | 'running' | 'held' | 'finished'

export type AttentionKind = 'run_failed' | 'wake' | 'checkpoint' | 'review_due' | 'no_machine' | 'stuck' | 'finished' | 'shadow' | 'orchestrator_failed' | 'paused' | 'outside_run' | 'milestone'

export interface PlanAttention {
  kind: AttentionKind
  reason: string
  proposal?: string
  task?: string
  /** The Orchestrator call behind it, when there was one. */
  decision?: number
  at: string
}

export interface OrchestratorDecision {
  verdict: 'next' | 'wake'
  reason: string
  proposal: string
  handoff: string
  params: Record<string, unknown>
}

/** The Orchestrator on an escalation inside a plan step. */
export interface EscalationDecision {
  verdict: 'answer' | 'escalate'
  /** For answer: one of the escalation's actions except stop. */
  action: 'continue' | 'retry' | 'reject' | null
  /** For answer: what every later step of the run reads; for retry, the instruction the step works by. */
  text: string
  reason: string
  /** For escalate: what it proposes the Strategist answers. */
  proposal: string
}

export interface OrchestratorShiftState {
  /** Monotonic shift counter per plan (1, 2, 3, ...). */
  shiftId: number
  /** Active CLI session id to resume, or null when the next call must bootstrap fresh. */
  sessionId: string | null
  cli: string
  model: string | null
  effort: string | null
  /** Account identity and lastAccountSwitch timestamp captured when the session started. */
  accountId: string | null
  accountSwitchAt: number | null
  /** Fingerprints bound to this session. */
  planRevision: number
  configHash: string
  specHash: string | null
  /** Phase of the active slice (null when the current/next task has no phase). */
  phase: string | null
  /** Actual CLI invocations made in this shift (including schema-validation retries). */
  turns: number
  startedAt: string
  lastUsedAt: string
  /** Set BEFORE launching a CLI call and cleared ONLY after AIDE commits the outcome. */
  inFlight?: { decision: number; startedAt: string } | null
  /** Why this shift ended when `sessionId` was cleared, preserved even without an accepted `lastShiftNote`. */
  endedReason?: string | null
}

export interface ShiftNoteRecord {
  text: string
  shiftId: number
  decision: number
  planRevision: number
  specHash: string | null
  goalHash: string
  endedReason: string | null
  savedAt: string
}

export interface AutopilotState {
  planId: string
  status: AutopilotStatus
  /** The task of the current or last run. */
  task: string | null
  runId: string | null
  /**
   * HEAD of each repo (by repo id) when the last plan step ended; commits after them were made outside the plan.
   * Empty when AIDE does not commit in the project (no git, `git.commits: false`). An old `lastCommit` is read as `{ root }`.
   */
  lastCommits: Record<string, string>
  /** Tasks ended since the Strategist last acted. */
  unreviewed: number
  attention: PlanAttention | null
  /** A shadow decision waiting for `plan_run`, and the revision it was made on. */
  pending: { task: string; decision: OrchestratorDecision; revision: number } | null
  decisions: number
  /** The Orchestrator call on an escalation of the running step, while it decides. */
  answering?: { decision: number; node: string; kind: EscalationKind } | null
  /** Active persistent Orchestrator shift state, or null/absent when stateless or not started. */
  shift?: OrchestratorShiftState | null
  /** Last accepted shift note, stored separately from `shift.sessionId` so it survives session resets. */
  lastShiftNote?: ShiftNoteRecord | null
  /** Id of the last plan event, so numbering continues after an AIDE restart. */
  lastEventId: number
  updatedAt: string
}

export type JournalEntry =
  | { kind: 'decision'; at: string; startedAt: string; decision: number; task: string; verdict: 'next' | 'wake' | 'answer' | 'escalate'; reason: string; proposal?: string; handoff?: string; costUsd: number | null; shadow?: boolean
      /** Persistent shift metadata, present when the Orchestrator ran in persistent mode. */
      shiftId?: number; turn?: number; resumed?: boolean; resetReason?: string
      /** An answer to an escalation inside the task's run, rather than a decision between tasks. */
      escalation?: { runId: string; id: string; kind: EscalationKind; node: string; action?: string; text?: string } }
  | { kind: 'run'; at: string; task: string; runId: string; result: string; commits: string[]; costUsd: number
      /** The repo of each commit (same order), when the run has several repos. */
      repos?: string[]
      /** Why the run's commit blocks were skipped, when they were. */
      commitsSkipped?: string }
  | { kind: 'attention'; at: string; attention: PlanAttention }
  | { kind: 'note'; at: string; text: string }

/** A plan as views see it: the file, or why it cannot be read. */
export interface PlanListEntry {
  id: string
  file: string
  plan: PlanFile | null
  error: string | null
}

export interface PlanSnapshot {
  plans: PlanListEntry[]
  activeId: string | null
  autopilot: AutopilotState | null
  journal: JournalEntry[]
}

/** One step visit of a run, for the history of a task. */
export interface RunVisitInfo {
  node: string
  visit: number
  type: string
  /** It has a transcript and an input. */
  agent: boolean
  cli: string | null
  outcome: string | null
  startedAt: string
  finishedAt: string | null
  costUsd: number | null
  error: string | null
}

/** What one Orchestrator call recorded. */
export interface DecisionRecord {
  entries: unknown[]
  inputs: unknown[]
  decision: unknown
}

/** Default maximum CLI invocations inside one persistent Orchestrator shift. */
export const DEFAULT_PERSISTENT_MAX_TURNS = 12
/** Default maximum idle gap in minutes between turns of one persistent Orchestrator shift. */
export const DEFAULT_PERSISTENT_IDLE_TTL_MIN = 720

/** Human-readable English labels for persistent Orchestrator shift reset reasons. */
export const SHIFT_RESET_LABELS: Readonly<Record<string, string>> = {
  in_flight_recovery: 'in-flight recovery',
  plan_revision_changed: 'plan revision changed',
  config_changed: 'orchestrator config changed',
  spec_changed: 'spec changed',
  phase_changed: 'phase changed',
  max_turns: 'max turns reached',
  idle_ttl_expired: 'idle TTL expired',
  account_unreliable: 'account check unreliable',
  account_changed: 'account changed',
  prompt_too_large: 'prompt too large',
  resume_failed: 'resume failed',
  outside_run: 'outside run',
  paused: 'paused',
  cancelled: 'cancelled',
  stale_decision: 'stale decision',
  shadow: 'shadow mode',
  shadow_superseded: 'shadow superseded',
  redecide: 'redecide requested',
  wake: 'woke Strategist',
  checkpoint: 'checkpoint',
  review_due: 'review due',
  run_failed: 'run failed',
  no_machine: 'no machine',
  stuck: 'plan stuck',
  finished: 'plan finished',
  orchestrator_failed: 'orchestrator failed',
  milestone: 'milestone reached',
  escalation_race_lost: 'escalation already answered',
  answer_rejected: 'escalation answer rejected'
}

export interface DecisionShiftMeta {
  shiftId?: number
  turn?: number
  resumed?: boolean
  resetReason?: string
}

export interface ActiveShiftInfo {
  shiftId: number
  turns: number
  maxTurns: number
  /** True while a resumed turn of this shift is currently in flight. */
  resumed?: boolean
}

/** Human-readable English label for a persistent shift reset reason. */
export function formatShiftResetReason(reason: string): string {
  return SHIFT_RESET_LABELS[reason] ?? reason.replace(/_/g, ' ')
}

/**
 * Compact shift metadata for one numbered Orchestrator call, e.g.
 * `shift #2 · turn 3 (resumed)` or `shift #2 · turn 1 (reset: plan revision changed)`.
 * Returns null for stateless calls.
 */
export function formatDecisionShiftMeta(meta: DecisionShiftMeta | null | undefined): string | null {
  if (!meta || typeof meta.shiftId !== 'number') return null
  let text = `shift #${meta.shiftId}`
  if (typeof meta.turn === 'number') text += ` · turn ${meta.turn}`
  const tags: string[] = []
  if (meta.resumed) tags.push('resumed')
  if (meta.resetReason) tags.push(`reset: ${formatShiftResetReason(meta.resetReason)}`)
  if (tags.length) text += ` (${tags.join(', ')})`
  return text
}

/** Active persistent shift summary when the plan uses persistent mode and a shift session is alive. */
export function activePersistentShift(
  plan: Pick<PlanFile, 'orchestrator'> | null | undefined,
  auto: Pick<AutopilotState, 'shift'> | null | undefined
): ActiveShiftInfo | null {
  if (plan?.orchestrator?.persistent !== true) return null
  const shift = auto?.shift
  if (!shift || (shift.sessionId === null && shift.inFlight == null)) return null
  const maxTurns = plan.orchestrator.maxTurns ?? DEFAULT_PERSISTENT_MAX_TURNS
  return {
    shiftId: shift.shiftId,
    turns: shift.turns,
    maxTurns,
    ...(shift.inFlight != null && shift.sessionId !== null ? { resumed: true } : {})
  }
}

/**
 * Plan header persistent-mode label: `persistent` when enabled, plus
 * `shift #N · M/K turns` when a shift session is alive. Null when persistent mode is off.
 */
export function formatPlanPersistentStatus(
  plan: Pick<PlanFile, 'orchestrator'> | null | undefined,
  auto: Pick<AutopilotState, 'shift'> | null | undefined
): string | null {
  if (plan?.orchestrator?.persistent !== true) return null
  const active = activePersistentShift(plan, auto)
  if (!active) return 'persistent'
  return `persistent · shift #${active.shiftId} · ${active.turns}/${active.maxTurns} turns`
}

export interface PlanProgress {
  done: number
  total: number
  milestones: number
}

/** Done and dropped concrete tasks count as finished; open milestones are counted separately. */
export function planProgress(plan: Pick<PlanFile, 'tasks'>): PlanProgress {
  const live = plan.tasks.filter((t) => t.milestone !== true && t.status !== 'dropped')
  const milestones = plan.tasks.filter((t) => t.milestone === true && t.status !== 'dropped' && t.status !== 'done').length
  return { done: live.filter((t) => t.status === 'done').length, total: live.length, milestones }
}

/** Format progress as `done/total`, adding `+N slice(s)` (or `+N` when compact) when open milestones exist. */
export function formatPlanProgress(progress: PlanProgress, options?: { compact?: boolean }): string {
  const base = `${progress.done}/${progress.total}`
  if (progress.milestones <= 0) return base
  if (options?.compact) return `${base} (+${progress.milestones})`
  return `${base} (+${progress.milestones} ${progress.milestones === 1 ? 'slice' : 'slices'})`
}

/**
 * Completion percentage using `total + milestones` as denominator, capped at 99%
 * while open milestones remain so rounding boundaries never display 100%.
 */
export function planProgressPercent(progress: PlanProgress): number {
  const denom = progress.total + progress.milestones
  if (denom <= 0) return 0
  const pct = Math.round((progress.done * 100) / denom)
  return progress.milestones > 0 ? Math.min(99, pct) : pct
}

/** Who an escalation of a run waits for, as views say it. */
export function escalationAudience(e: { to: string; orchestrator?: { status: string; answer?: { action: string } } }): string {
  if (e.to === 'user') return 'the user'
  switch (e.orchestrator?.status) {
    case 'deciding': return 'the Orchestrator, deciding now'
    case 'shadow': return `the Strategist; the Orchestrator would answer ${e.orchestrator.answer?.action ?? '?'}`
    case 'escalated': return 'the Strategist, passed on by the Orchestrator'
    case 'failed': return 'the Strategist; the Orchestrator could not answer'
    default: return 'the Strategist'
  }
}
