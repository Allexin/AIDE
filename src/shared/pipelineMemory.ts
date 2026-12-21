/**
 * Project lessons and pipeline memory types (docs/pipeline-lessons-and-hardening-spec.md §2).
 *
 * Committed shared knowledge lives in `<project>/aide/memory/lessons.json`.
 * Per-user local runtime state (candidates, pipeline notes, usage stats,
 * validation cache, curated run ids) lives in `.aide/users/<user>/memory/`.
 */

export const MEMORY_DIR = 'aide/memory'
export const LESSONS_FILE = `${MEMORY_DIR}/lessons.json`
export const LESSONS_SCHEMA_VERSION = 1

export const MAX_INJECTED_LESSONS = 12
export const MAX_INJECTED_CHARS = 4000

export interface LessonLinkedFile {
  /** Repo id from `aide/config.json` (`"root"` or omitted for project-root relative). */
  repo?: string
  /** Repo-relative (or project-relative when `repo` is omitted/`"root"`) path with forward slashes. */
  path: string
  /** Lowercase hex SHA-256 of the file contents when approved or last revalidated. */
  sha256?: string
}

export type LessonApprover = 'strategist' | 'user'

export interface ProjectLesson {
  id: string
  title: string
  rule: string
  /** Optional machine id filter; absent or empty means any opt-in machine. */
  machines?: string[]
  /** Optional step id filter; absent or empty means any opt-in step. */
  steps?: string[]
  linkedFiles?: LessonLinkedFile[]
  createdAt: string
  updatedAt: string
  approvedBy?: LessonApprover
}

export interface LessonsFile {
  version: 1
  /** Optional optimistic-concurrency revision bumped on writes; absent in hand-authored files (treated as 0). */
  revision?: number
  lessons: ProjectLesson[]
}

/** Frozen subset of a validated lesson kept inside `RunState.lessonsSnapshot` for the lifetime of a run. */
export interface LessonSnapshotItem {
  readonly id: string
  readonly title: string
  readonly rule: string
  /** Optional step id filter carried into prompt composition (`!steps?.length || steps.includes(step.id)`). */
  readonly steps?: readonly string[]
}

export interface LessonsSnapshot {
  readonly capturedAt: string
  /** Number of valid machine-matching lessons before injection caps were applied. */
  readonly totalMatched: number
  /** Whether hard injection caps (`MAX_INJECTED_LESSONS` / `MAX_INJECTED_CHARS`) omitted additional lessons. */
  readonly truncated: boolean
  readonly lessons: readonly LessonSnapshotItem[]
}

/** Return a deep-frozen clone of a `LessonsSnapshot` so callers cannot mutate it in memory. */
export function freezeLessonsSnapshot(snapshot: LessonsSnapshot): LessonsSnapshot {
  const lessons = Object.freeze(
    snapshot.lessons.map((item) => {
      const steps = item.steps?.length ? Object.freeze([...item.steps]) : undefined
      return Object.freeze({
        id: item.id,
        title: item.title,
        rule: item.rule,
        ...(steps ? { steps } : {})
      })
    })
  )
  return Object.freeze({
    capturedAt: snapshot.capturedAt,
    totalMatched: snapshot.totalMatched,
    truncated: snapshot.truncated,
    lessons
  })
}

// ── Per-user local state (`.aide/users/<user>/memory/`) ──────────────────────

export type CandidateStatus = 'pending' | 'approved' | 'dismissed'

export interface LessonCandidate {
  id: string
  runId: string
  machineId: string
  stepId?: string
  title: string
  rule: string
  reason: string
  linkedFiles?: LessonLinkedFile[]
  steps?: string[]
  createdAt: string
  status: CandidateStatus
}

export type PipelineNoteStatus = 'open' | 'dismissed'

export interface PipelineNote {
  id: string
  runId: string
  machineId: string
  summary: string
  suggestion: string
  evidence: string
  createdAt: string
  status: PipelineNoteStatus
}

export interface LessonUsageEntry {
  hits: number
  lastUsedRun: string
  lastUsedAt?: string
}

export type LessonUsageMap = Record<string, LessonUsageEntry>

export type LessonValidationStatus = 'ok' | 'needs_review'

export interface LessonValidationIssue {
  repo?: string
  path: string
  kind: 'missing_file' | 'sha256_mismatch' | 'invalid_path' | 'invalid_sha256'
  expectedSha256?: string
  actualSha256?: string
}

export interface LessonValidationEntry {
  status: LessonValidationStatus
  checkedAt: string
  reason?: string
  issues?: LessonValidationIssue[]
}

export type LessonValidationMap = Record<string, LessonValidationEntry>

export interface CuratedRunsFile {
  runs: string[]
}

// ── Async Curator config & output contract (§2.3) ────────────────────────────

export interface CuratorConfig {
  /** Enable/disable the asynchronous friction-driven Curator (omitted: auto-enabled only for lessons opt-in machines). */
  enabled?: boolean
  /** Headless CLI id to invoke (defaults to plan orchestrator CLI or machine default CLI). */
  cli?: string
  /** Optional model override for the Curator CLI. */
  model?: string
  /** Optional reasoning effort override for the Curator CLI. */
  effort?: string
  /** Bounded execution timeout in minutes (default: 5, clamped to 15 max). */
  timeoutMin?: number
}

export type CuratorOutcome = 'NOOP' | 'LESSON_CANDIDATE' | 'PIPELINE_ISSUE'

export interface CuratorLessonProposal {
  title: string
  rule: string
  steps: string[]
  linkedFiles: string[]
  reason: string
}

export interface CuratorPipelineIssueProposal {
  summary: string
  suggestion: string
  evidence: string
}

export interface CuratorOutput {
  outcome: CuratorOutcome
  lesson: CuratorLessonProposal
  pipelineIssue: CuratorPipelineIssueProposal
}

/** Canonical single-line rendering of a lesson bullet used for both budget checks and prompt injection. */
export function formatLessonLine(lesson: Pick<LessonSnapshotItem, 'id' | 'title' | 'rule'>): string {
  return `- **${lesson.title.trim()}** (${lesson.id.trim()}): ${lesson.rule.trim()}`
}

// ── Strategist MCP tools & Pipeline tab Lessons UI (§2.4) ────────────────────

/** Input form for a linked file in MCP/IPC operations (`string` path or `{ repo?, path }`). */
export type LessonLinkedFileInput = string | { repo?: string; path: string }

/** Approved lesson paired with its local validation status and optional local usage stats. */
export interface LessonViewEntry {
  lesson: ProjectLesson
  validation: LessonValidationEntry
  usage?: LessonUsageEntry
}

/** Result of `memory_list`. */
export interface MemoryLessonsResult {
  revision: number
  lessons: LessonViewEntry[]
}

/** Result of `memory_proposals`. */
export interface MemoryProposalsResult {
  candidates: LessonCandidate[]
  notes: PipelineNote[]
}

/** Lightweight non-blocking counts of pending/open/stale memory items. */
export interface MemorySummary {
  pendingCandidates: number
  openNotes: number
  staleLessons: number
}

/** Combined snapshot shown in the Pipeline/Plan tab Lessons view. */
export interface MemorySnapshot {
  revision: number
  lessons: LessonViewEntry[]
  candidates: LessonCandidate[]
  notes: PipelineNote[]
  error?: string
}

/** Atomic batch operations accepted by `memory_apply` and UI actions. */
export type MemoryApplyOp =
  | {
      op: 'approve_candidate'
      candidateId: string
      lessonId?: string
      title?: string
      rule?: string
      machines?: string[] | null
      steps?: string[] | null
      linkedFiles?: LessonLinkedFileInput[] | null
    }
  | {
      op: 'dismiss_candidate'
      candidateId: string
    }
  | {
      op: 'dismiss_note'
      noteId: string
    }
  | {
      op: 'add_lesson'
      id?: string
      title: string
      rule: string
      machines?: string[]
      steps?: string[]
      linkedFiles?: LessonLinkedFileInput[]
    }
  | {
      op: 'update_lesson'
      id: string
      title?: string
      rule?: string
      machines?: string[] | null
      steps?: string[] | null
      linkedFiles?: LessonLinkedFileInput[] | null
    }
  | {
      op: 'delete_lesson'
      id: string
    }
  | {
      op: 'revalidate_lesson'
      id: string
    }

export interface MemoryApplyOpResult {
  op: MemoryApplyOp['op']
  id: string
  status: string
}

export interface MemoryApplyResult {
  revision: number
  lessonsChanged: boolean
  applied: MemoryApplyOpResult[]
}

export type MemoryApplyResponse =
  | { ok: true; result: MemoryApplyResult }
  | { ok: false; error: string }
