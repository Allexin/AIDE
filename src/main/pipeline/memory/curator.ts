import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { dirname, isAbsolute, join } from 'path'
import { logEvent } from '../../diagnostics'
import { readSharedConfig } from '../../config/projectConfig'
import { machineUsesLessons, walkSteps } from '../../../shared/pipelineMachine'
import type {
  CuratorConfig,
  CuratorOutput,
  LessonCandidate,
  LessonLinkedFile,
  PipelineNote
} from '../../../shared/pipelineMemory'
import { clip } from '../events'
import { invalidOutputPrompt, outputContract } from '../engine/context'
import { evaluateCondition } from '../engine/expressions'
import type { AgentRequest, RunReport } from '../engine/runner'
import { RunStore } from '../engine/runStore'
import { validateAgainstSchema } from '../engine/schema'
import type {
  AgentStep,
  Escalation,
  JsonSchema,
  MachineDefinition,
  NodeVisit,
  RunState
} from '../engine/types'
import type { HeadlessRun } from '../headless/types'
import { MemoryStore } from './memoryStore'

/**
 * Asynchronous friction-driven Curator for completed pipeline runs
 * (docs/pipeline-lessons-and-hardening-spec.md §2.3).
 *
 * - Runs completely off the critical path on `run_finished` / `run_failed`.
 * - Detects friction deterministically from `state.history`, saved visit outputs,
 *   `state.escalations`, and `pipelineIssues` — never from `RunState.iterations`
 *   (which `clearNested()` resets on outer-loop repeats).
 * - Clean single-pass runs incur zero LLM calls and zero memory writes.
 * - Serializes work through a bounded FIFO queue (dropping oldest on overflow)
 *   with per-runId idempotency via `curated-runs.json`.
 * - Enforces a strict 3-outcome JSON schema (Codex / Claude / AGY compatible)
 *   and a hard deterministic confirmed-fix guardrail that rejects
 *   `LESSON_CANDIDATE` when the run did not end with a confirmed passing fix.
 * - Never writes `aide/memory/lessons.json` directly — only appends to local
 *   `candidates.jsonl` or `pipeline-notes.jsonl`.
 */

export const DEFAULT_CURATOR_QUEUE_SIZE = 5
export const DEFAULT_CURATOR_TIMEOUT_MS = 5 * 60_000
export const MIN_CURATOR_TIMEOUT_MS = 10_000
export const MAX_CURATOR_TIMEOUT_MS = 15 * 60_000
export const MAX_CURATOR_CONTEXT_CHARS = 24_000
export const FRICTION_MIN_STEP_VISITS = 3

const MAX_VISITS_IN_CONTEXT = 40
const MAX_TOUCHED_FILES = 50
const MAX_EXISTING_TITLES = 100
const MAX_LINKED_FILES = 20
const MAX_STEP_FILTERS = 20

/**
 * Strict 3-outcome JSON Schema compatible with OpenAI Codex (`additionalProperties: false`,
 * every property required, no nullable object unions), Claude Code (`--json-schema`),
 * and Google Antigravity (`--json-schema`).
 */
export const CURATOR_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'lesson', 'pipelineIssue'],
  properties: {
    outcome: {
      type: 'string',
      enum: ['NOOP', 'LESSON_CANDIDATE', 'PIPELINE_ISSUE'],
      description: 'NOOP when nothing reusable should be recorded; LESSON_CANDIDATE when a confirmed passing fix revealed a reusable project-specific rule; PIPELINE_ISSUE when a pipeline, machine, role, check, or tooling defect occurred.'
    },
    lesson: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'rule', 'steps', 'linkedFiles', 'reason'],
      description: 'Populated when outcome is LESSON_CANDIDATE; otherwise use empty strings and empty arrays.',
      properties: {
        title: { type: 'string', description: 'Short descriptive title of the lesson.' },
        rule: { type: 'string', description: 'Concrete, actionable project-specific rule for future runs.' },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Step ids this lesson applies to (empty array if it applies to any opt-in step).'
        },
        linkedFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Project-relative file paths this rule depends on (for staleness tracking).'
        },
        reason: { type: 'string', description: 'Concise justification tying the rule to the run friction and confirmed fix.' }
      }
    },
    pipelineIssue: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'suggestion', 'evidence'],
      description: 'Populated when outcome is PIPELINE_ISSUE; otherwise use empty strings.',
      properties: {
        summary: { type: 'string', description: 'One-sentence summary of the pipeline or tooling issue.' },
        suggestion: { type: 'string', description: 'Concrete fix or adjustment to the machine, role, check, or workflow.' },
        evidence: { type: 'string', description: 'Concise evidence from the run history, escalations, or step outputs.' }
      }
    }
  }
}

const CURATOR_ROLE = [
  'You are the asynchronous Pipeline Curator for AIDE. You inspect a completed pipeline run that experienced friction (multiple loop retries, escalations, reported pipeline issues, or run failure) and decide whether one compact, high-signal item should be proposed for the Strategist/user to review.',
  'You work in read-only mode. Do not modify any files. You may inspect referenced project files only if needed to verify exact file paths.',
  'Choose exactly one outcome:',
  '- NOOP: friction was routine task complexity, one-off ambiguity, or already covered by an existing lesson or pending candidate.',
  '- LESSON_CANDIDATE: ONLY when the run ended with a confirmed passing fix (`confirmedPassingFix: true`) AND the friction revealed a reusable, project-specific technical gotcha or convention that would prevent the same failure in future runs. Never propose generic software engineering advice, and never duplicate an existing lesson title.',
  '- PIPELINE_ISSUE: the friction came from a defect in the pipeline itself (machine definition, role prompt, check command, missing tool/input, flaky check, or workflow mismatch).',
  'If `confirmedPassingFix` is false, you MUST NOT return LESSON_CANDIDATE — choose PIPELINE_ISSUE if there is a pipeline/tooling problem, or NOOP otherwise.'
].join('\n\n')

export interface ResolvedCuratorConfig {
  /**
   * `true`: explicitly enabled (runs on any machine with friction).
   * `false`: explicitly disabled (never runs, even on lessons opt-in machines).
   * `undefined`: unconfigured (auto-enabled only for machines that opt into `lessons`).
   */
  enabled?: boolean
  cli?: string
  model?: string
  effort?: string
  timeoutMs: number
}

export interface FrictionPipelineIssue {
  step: string
  visit: number
  issue: string
}

export interface FrictionReport {
  hasFriction: boolean
  reasons: string[]
  finishedVisitsByStep: Record<string, number>
  highChurnSteps: Array<{ step: string; visits: number }>
  escalationsCount: number
  pipelineIssues: FrictionPipelineIssue[]
  runFailed: boolean
}

export interface ConfirmedFixAssessment {
  confirmed: boolean
  reason?: string
}

export interface CurationRunResult {
  status: 'disabled' | 'already_curated' | 'no_friction' | 'missing_run' | 'cancelled' | 'error' | 'completed'
  outcome?: CuratorOutput['outcome']
  guardrailRejected?: boolean
  guardrailReason?: string
}

export interface CuratorHost {
  runStore(projectPath: string): RunStore
  memoryStore(projectPath: string): MemoryStore
  memoryDir(projectPath: string): string
  startAgent(projectPath: string, request: AgentRequest): HeadlessRun
  checkHeadlessCli(cli: string): string | null
  checkHeadlessModel?(cli: string, model: string | undefined): string | null
  resolveConfig?(projectPath: string): ResolvedCuratorConfig
  planOrchestratorCli?(projectPath: string, planId?: string): string | undefined
  onMemoryChanged?(projectPath: string): void
}

export interface CuratorOptions {
  maxQueueSize?: number
  maxContextChars?: number
  defaultTimeoutMs?: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function clampTimeoutMs(timeoutMin: number | undefined, fallbackMs: number): number {
  if (typeof timeoutMin !== 'number' || !Number.isFinite(timeoutMin) || timeoutMin <= 0) {
    return Math.min(MAX_CURATOR_TIMEOUT_MS, Math.max(MIN_CURATOR_TIMEOUT_MS, fallbackMs))
  }
  const ms = Math.round(timeoutMin * 60_000)
  return Math.min(MAX_CURATOR_TIMEOUT_MS, Math.max(MIN_CURATOR_TIMEOUT_MS, ms))
}

function applyConfigLayer(target: { enabled?: boolean; cli?: string; model?: string; effort?: string; timeoutMin?: number }, raw: unknown): void {
  if (raw === false) {
    target.enabled = false
    return
  }
  if (raw === true) {
    target.enabled = true
    return
  }
  if (!isPlainObject(raw)) return
  if (typeof raw.enabled === 'boolean') target.enabled = raw.enabled
  if (typeof raw.cli === 'string' && raw.cli.trim()) target.cli = raw.cli.trim()
  if (typeof raw.model === 'string' && raw.model.trim()) target.model = raw.model.trim()
  if (typeof raw.effort === 'string' && raw.effort.trim()) target.effort = raw.effort.trim()
  if (typeof raw.timeoutMin === 'number' && Number.isFinite(raw.timeoutMin) && raw.timeoutMin > 0) {
    target.timeoutMin = raw.timeoutMin
  }
}

function readUserCuratorLayer(userSettingsDir: string | undefined): unknown {
  if (!userSettingsDir) return undefined
  const settingsPath = join(userSettingsDir, 'settings.json')
  if (!existsSync(settingsPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown> | null
    return isPlainObject(parsed) ? parsed.curator : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve Curator settings from layered config:
 * `aide/config.json` ("curator") < per-user `settings.json` ("curator") < host override.
 */
export function resolveCuratorConfig(
  projectPath: string,
  userSettingsDir?: string,
  override?: boolean | CuratorConfig,
  defaultTimeoutMs = DEFAULT_CURATOR_TIMEOUT_MS
): ResolvedCuratorConfig {
  const merged: { enabled?: boolean; cli?: string; model?: string; effort?: string; timeoutMin?: number } = {}
  const shared = readSharedConfig(projectPath)
  if (isPlainObject(shared)) applyConfigLayer(merged, shared.curator)
  applyConfigLayer(merged, readUserCuratorLayer(userSettingsDir))
  applyConfigLayer(merged, override)
  return {
    ...(merged.enabled !== undefined ? { enabled: merged.enabled } : {}),
    ...(merged.cli ? { cli: merged.cli } : {}),
    ...(merged.model ? { model: merged.model } : {}),
    ...(merged.effort ? { effort: merged.effort } : {}),
    timeoutMs: clampTimeoutMs(merged.timeoutMin, defaultTimeoutMs)
  }
}

/**
 * Whether automatic curation is enabled for `machine`:
 * - Explicit `false` disables curation for all machines.
 * - Explicit `true` enables curation for all machines.
 * - Unconfigured (`undefined`) enables curation only for machines that opt into `lessons`.
 */
export function isCuratorEnabledForMachine(config: ResolvedCuratorConfig, machine: MachineDefinition): boolean {
  if (config.enabled === false) return false
  if (config.enabled === true) return true
  return machineUsesLessons(machine)
}

export type VisitOutputCache = Map<string, unknown>

function readVisitOutput(
  state: RunState,
  store: RunStore,
  visit: NodeVisit,
  isLastForNode: boolean,
  cache?: VisitOutputCache
): unknown {
  const key = `${visit.node}#${visit.visit}`
  if (cache?.has(key)) return cache.get(key)
  const onDisk = store.readOutput(state.runId, visit.node, visit.visit)
  const value = onDisk !== undefined ? onDisk : (isLastForNode ? state.outputs[visit.node] : undefined)
  cache?.set(key, value)
  return value
}

function lastFinishedVisitIndexByNode(history: NodeVisit[]): Map<string, number> {
  const last = new Map<string, number>()
  for (let i = 0; i < history.length; i++) {
    const h = history[i]
    if (h.finishedAt && h.outcome !== 'interrupted') last.set(h.node, i)
  }
  return last
}

/**
 * Deterministic friction detector (§2.3).
 * Reads `state.history`, saved visit outputs on disk, `state.escalations`, and run result —
 * completely independent of `RunState.iterations` (which `clearNested()` resets on outer-loop repeats).
 */
export function detectFriction(state: RunState, store: RunStore, outputCache?: VisitOutputCache): FrictionReport {
  const finishedVisitsByStep: Record<string, number> = {}
  const lastIdxByNode = lastFinishedVisitIndexByNode(state.history)
  const pipelineIssues: FrictionPipelineIssue[] = []
  const seenIssues = new Set<string>()

  for (let i = 0; i < state.history.length; i++) {
    const h = state.history[i]
    if (!h.finishedAt || h.outcome === 'interrupted') continue
    finishedVisitsByStep[h.node] = (finishedVisitsByStep[h.node] ?? 0) + 1

    const output = readVisitOutput(state, store, h, lastIdxByNode.get(h.node) === i, outputCache)
    const rawIssues = isPlainObject(output) && Array.isArray(output.pipelineIssues) ? output.pipelineIssues : []
    for (const item of rawIssues) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || seenIssues.has(trimmed)) continue
      seenIssues.add(trimmed)
      pipelineIssues.push({ step: h.node, visit: h.visit, issue: trimmed })
    }
  }

  const highChurnSteps = Object.entries(finishedVisitsByStep)
    .filter(([, count]) => count >= FRICTION_MIN_STEP_VISITS)
    .map(([step, visits]) => ({ step, visits }))
  const escalationsCount = state.escalations.length
  const runFailed = state.status === 'failed' || state.result === 'failure'

  const reasons: string[] = []
  if (highChurnSteps.length > 0) {
    reasons.push(`high step churn (${highChurnSteps.map((s) => `${s.step}: ${s.visits} visits`).join(', ')})`)
  }
  if (escalationsCount > 0) {
    reasons.push(`${escalationsCount} escalation${escalationsCount === 1 ? '' : 's'}`)
  }
  if (pipelineIssues.length > 0) {
    reasons.push(`${pipelineIssues.length} reported pipeline issue${pipelineIssues.length === 1 ? '' : 's'}`)
  }
  if (runFailed) {
    reasons.push('run ended in failure')
  }

  return {
    hasFriction: reasons.length > 0,
    reasons,
    finishedVisitsByStep,
    highChurnSteps,
    escalationsCount,
    pipelineIssues,
    runFailed
  }
}

function didAgentVisitPass(
  state: RunState,
  store: RunStore,
  step: AgentStep,
  visit: NodeVisit,
  isLastForNode: boolean,
  params: Record<string, unknown>,
  outputCache?: VisitOutputCache
): boolean {
  if (visit.outcome !== 'ok' && visit.outcome !== 'warn') return false
  const output = readVisitOutput(state, store, visit, isLastForNode, outputCache)
  if (step.repeatIf) {
    const scope = {
      params,
      outputs: { ...state.outputs, [visit.node]: output },
      run: { id: state.runId, iteration: 1, iterations: {} }
    }
    if (evaluateCondition(step.repeatIf, scope)) return false
  }
  if (isPlainObject(output) && 'verdict' in output && output.verdict !== 'accept') {
    return false
  }
  return true
}

/**
 * Affirmative review verification requires BOTH:
 * - the step is a reviewer (uses the `reviewVerdict` schema or runs in `read-only` mode), AND
 * - the visit output explicitly carries an accepted review verdict (`verdict === 'accept'`)
 *   and does not trigger the step's `repeatIf` condition.
 *
 * A custom write-enabled or retry-only agent whose `repeatIf` merely evaluates to `false`
 * (e.g. `{ retry: false }`) does NOT count as passing verification.
 */
function hasAffirmativeReviewVerification(
  state: RunState,
  store: RunStore,
  step: AgentStep,
  visit: NodeVisit,
  isLastForNode: boolean,
  params: Record<string, unknown>,
  outputCache?: VisitOutputCache
): boolean {
  if (step.output !== 'reviewVerdict' && step.permissions !== 'read-only') return false
  if (!didAgentVisitPass(state, store, step, visit, isLastForNode, params, outputCache)) return false
  const output = readVisitOutput(state, store, visit, isLastForNode, outputCache)
  return isPlainObject(output) && output.verdict === 'accept'
}

function findEscalationHistoryCutoff(state: RunState, escalation: Escalation): number {
  if (escalation.source) {
    for (let i = state.history.length - 1; i >= 0; i--) {
      const h = state.history[i]
      if (h.node === escalation.source.step && h.visit === escalation.source.visit) return i
    }
  }
  const raisedMs = Date.parse(escalation.raisedAt)
  let cutoff = -1
  for (let i = 0; i < state.history.length; i++) {
    const h = state.history[i]
    const startedMs = Date.parse(h.startedAt)
    if (!Number.isNaN(raisedMs) && !Number.isNaN(startedMs) && startedMs <= raisedMs) {
      cutoff = i
    }
  }
  return cutoff
}

/**
 * Deterministic hard guardrail (§2.3): verifies whether the run ended with a
 * confirmed passing fix. Rejects `LESSON_CANDIDATE` when the run failed, when
 * any check/review/commit failed on its final visit, when an escalation
 * `continue` bypassed a loop or step without subsequent passing checks/review,
 * or when no affirmative passing check or review verdict occurred.
 */
export function assessConfirmedPassingFix(
  state: RunState,
  machine: MachineDefinition,
  store: RunStore,
  params: Record<string, unknown> = {},
  outputCache?: VisitOutputCache
): ConfirmedFixAssessment {
  if (state.status !== 'finished' || state.result !== 'success') {
    return {
      confirmed: false,
      reason: `Run did not finish successfully (status: ${state.status}, result: ${String(state.result)}).`
    }
  }

  const checkIds = new Set<string>()
  const agentSteps = new Map<string, AgentStep>()
  const reviewSteps = new Map<string, AgentStep>()
  const repeatAgents = new Map<string, AgentStep>()
  const implementationIds = new Set<string>()
  const commitIds = new Set<string>()
  walkSteps(machine.steps, (step, ancestors) => {
    if (step.type === 'check') checkIds.add(step.id)
    else if (step.type === 'agent') {
      agentSteps.set(step.id, step)
      const isCommitPrep = ancestors.some((a) => a.type === 'commit')
      const isReview = step.output === 'reviewVerdict' || step.permissions === 'read-only'
      if (isReview) {
        reviewSteps.set(step.id, step)
      }
      if (step.repeatIf) {
        repeatAgents.set(step.id, step)
      }
      // Write-enabled / implementation agent steps (excluding commit-block prep steps, which stage/commit after verification).
      if (!isCommitPrep && !isReview) {
        implementationIds.add(step.id)
      }
    } else if (step.type === 'commit') commitIds.add(step.id)
  })

  const lastIdxByNode = lastFinishedVisitIndexByNode(state.history)

  const isPassingVerificationAt = (index: number): boolean => {
    const h = state.history[index]
    if (!h || !h.finishedAt || h.outcome === 'interrupted') return false
    if (checkIds.has(h.node)) return h.outcome === 'ok'
    const reviewStep = reviewSteps.get(h.node)
    if (reviewStep) {
      return hasAffirmativeReviewVerification(state, store, reviewStep, h, lastIdxByNode.get(h.node) === index, params, outputCache)
    }
    return false
  }

  // Every check, review, repeating agent, and commit step that executed must have passed on its final visit.
  let passedVerificationCount = 0
  for (const checkId of checkIds) {
    const idx = lastIdxByNode.get(checkId)
    if (idx === undefined) continue
    if (state.history[idx].outcome !== 'ok') {
      return { confirmed: false, reason: `Check "${checkId}" did not pass on its final visit.` }
    }
    passedVerificationCount += 1
  }

  for (const [reviewId, step] of reviewSteps) {
    const idx = lastIdxByNode.get(reviewId)
    if (idx === undefined) continue
    if (!didAgentVisitPass(state, store, step, state.history[idx], true, params, outputCache)) {
      return { confirmed: false, reason: `Review step "${reviewId}" did not pass on its final visit.` }
    }
    if (hasAffirmativeReviewVerification(state, store, step, state.history[idx], true, params, outputCache)) {
      passedVerificationCount += 1
    } else if (step.output === 'reviewVerdict') {
      return { confirmed: false, reason: `Review step "${reviewId}" did not produce an accepted verdict on its final visit.` }
    }
  }

  for (const [agentId, step] of repeatAgents) {
    const idx = lastIdxByNode.get(agentId)
    if (idx === undefined) continue
    if (!didAgentVisitPass(state, store, step, state.history[idx], true, params, outputCache)) {
      return { confirmed: false, reason: `Step "${agentId}" still matched its repeat condition on its final visit.` }
    }
  }

  for (const commitId of commitIds) {
    const idx = lastIdxByNode.get(commitId)
    if (idx === undefined) continue
    if (state.history[idx].outcome !== 'ok') {
      return { confirmed: false, reason: `Commit step "${commitId}" did not succeed on its final visit.` }
    }
  }

  // Check escalations answered with `continue`: gate approvals and engine re-runs are valid,
  // while `limit` and `step` continues must be followed by passing checks/review.
  for (const escalation of state.escalations) {
    if (!escalation.answer) {
      return { confirmed: false, reason: `Escalation "${escalation.id}" at "${escalation.node}" has no recorded answer.` }
    }
    if (escalation.answer.action !== 'continue') continue
    if (escalation.kind === 'gate' || escalation.kind === 'engine') continue

    const cutoff = findEscalationHistoryCutoff(state, escalation)
    let passedVerificationAfter = false
    for (let i = cutoff + 1; i < state.history.length; i++) {
      if (isPassingVerificationAt(i)) {
        passedVerificationAfter = true
        break
      }
    }

    if (escalation.kind === 'limit') {
      if (escalation.source) {
        const srcStep = escalation.source.step
        const srcVisit = escalation.source.visit
        const laterSourcePassed = state.history.some((h, idx) =>
          idx > cutoff &&
          h.node === srcStep &&
          h.visit > srcVisit &&
          h.finishedAt !== null &&
          h.outcome !== 'interrupted' &&
          (checkIds.has(srcStep)
            ? h.outcome === 'ok'
            : reviewSteps.has(srcStep)
              ? hasAffirmativeReviewVerification(state, store, reviewSteps.get(srcStep)!, h, lastIdxByNode.get(srcStep) === idx, params, outputCache)
              : agentSteps.has(srcStep)
                ? didAgentVisitPass(state, store, agentSteps.get(srcStep)!, h, lastIdxByNode.get(srcStep) === idx, params, outputCache)
                : h.outcome === 'ok')
        )
        if (!laterSourcePassed) {
          return {
            confirmed: false,
            reason: `Loop/block "${escalation.node}" exited via escalation continue without passing "${srcStep}".`
          }
        }
      }
      if (!passedVerificationAfter) {
        return {
          confirmed: false,
          reason: `Loop/block "${escalation.node}" exited via escalation continue without subsequent passing checks or review.`
        }
      }
    } else if (escalation.kind === 'step') {
      if (checkIds.has(escalation.node)) {
        const srcVisit = escalation.source?.visit ?? 0
        const laterCheckPassed = state.history.some((h, idx) =>
          idx > cutoff &&
          h.node === escalation.node &&
          h.visit > srcVisit &&
          h.finishedAt !== null &&
          h.outcome === 'ok'
        )
        if (!laterCheckPassed) {
          return {
            confirmed: false,
            reason: `Failed check "${escalation.node}" was bypassed via escalation continue.`
          }
        }
      } else if (!passedVerificationAfter) {
        return {
          confirmed: false,
          reason: `Step "${escalation.node}" was bypassed via escalation continue without subsequent passing checks or review.`
        }
      }
    }
  }

  // Require positive verification evidence (at least one passing check or affirmatively accepted review).
  if (passedVerificationCount === 0) {
    return { confirmed: false, reason: 'No passing check or accepted review verdict verified the fix during the run.' }
  }

  // Locate the final finished non-commit-prep implementation visit in state.history, and require
  // at least one affirmative passing verification step AFTER it so stale preflight checks never count.
  let lastImplIdx = -1
  for (let i = 0; i < state.history.length; i++) {
    const h = state.history[i]
    if (!h.finishedAt || h.outcome === 'interrupted') continue
    if (implementationIds.has(h.node)) lastImplIdx = i
  }

  if (lastImplIdx >= 0) {
    let verifiedAfterFinalImpl = false
    for (let i = lastImplIdx + 1; i < state.history.length; i++) {
      if (isPassingVerificationAt(i)) {
        verifiedAfterFinalImpl = true
        break
      }
    }
    if (!verifiedAfterFinalImpl) {
      return {
        confirmed: false,
        reason: 'No passing check or accepted review verdict occurred after the final implementation visit.'
      }
    }
  }

  return { confirmed: true }
}

/** Validate structured Curator output against `CURATOR_OUTPUT_SCHEMA` and outcome-specific non-empty requirements. */
export function validateCuratorOutput(value: unknown): string[] {
  const errors = validateAgainstSchema(value, CURATOR_OUTPUT_SCHEMA)
  if (errors.length > 0) return errors
  const out = value as CuratorOutput
  if (out.outcome === 'LESSON_CANDIDATE') {
    if (!out.lesson.title.trim()) errors.push('$.lesson.title: must be non-empty for LESSON_CANDIDATE')
    if (!out.lesson.rule.trim()) errors.push('$.lesson.rule: must be non-empty for LESSON_CANDIDATE')
    if (!out.lesson.reason.trim()) errors.push('$.lesson.reason: must be non-empty for LESSON_CANDIDATE')
  } else if (out.outcome === 'PIPELINE_ISSUE') {
    if (!out.pipelineIssue.summary.trim()) errors.push('$.pipelineIssue.summary: must be non-empty for PIPELINE_ISSUE')
    if (!out.pipelineIssue.suggestion.trim()) errors.push('$.pipelineIssue.suggestion: must be non-empty for PIPELINE_ISSUE')
  }
  return errors
}

function sanitizeLinkedFiles(paths: string[]): LessonLinkedFile[] {
  const seen = new Set<string>()
  const out: LessonLinkedFile[] = []
  for (const raw of paths) {
    if (typeof raw !== 'string') continue
    const normalized = raw.trim().replace(/\\/g, '/')
    if (!normalized || isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('/')) continue
    const parts = normalized.split('/').filter((part) => part && part !== '.')
    if (parts.length === 0 || parts.some((part) => part === '..')) continue
    const clean = parts.join('/')
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push({ path: clean })
    if (out.length >= MAX_LINKED_FILES) break
  }
  return out
}

function sanitizeSteps(steps: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of steps) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_STEP_FILTERS) break
  }
  return out
}

function summarizeVisitOutput(output: unknown, outcome: NodeVisit['outcome']): string {
  if (!isPlainObject(output)) return ''
  const parts: string[] = []
  if (typeof output.status === 'string' && output.status) parts.push(`status=${output.status}`)
  if (typeof output.verdict === 'string' && output.verdict) parts.push(`verdict=${output.verdict}`)
  if (typeof output.exitCode === 'number') parts.push(`exitCode=${output.exitCode}`)
  if (typeof output.summary === 'string' && output.summary.trim()) {
    parts.push(`summary: ${clip(output.summary.trim(), 320)}`)
  }
  if (Array.isArray(output.blocking) && output.blocking.length > 0) {
    const items = output.blocking.filter((b): b is string => typeof b === 'string' && b.trim().length > 0).slice(0, 6)
    if (items.length > 0) parts.push(`blocking: ${clip(items.join(' | '), 400)}`)
  }
  if (Array.isArray(output.issues) && output.issues.length > 0) {
    const items = output.issues.filter((b): b is string => typeof b === 'string' && b.trim().length > 0).slice(0, 6)
    if (items.length > 0) parts.push(`issues: ${clip(items.join(' | '), 400)}`)
  }
  if (Array.isArray(output.failures) && output.failures.length > 0) {
    const items = output.failures.filter((b): b is string => typeof b === 'string' && b.trim().length > 0).slice(0, 6)
    if (items.length > 0) parts.push(`failures: ${clip(items.join(' | '), 400)}`)
  } else if (outcome === 'fail' && typeof output.output === 'string' && output.output.trim()) {
    parts.push(`tail: ${clip(output.output.trim().slice(-400), 400)}`)
  }
  if (typeof output.approved === 'boolean') {
    parts.push(`approved=${output.approved}${typeof output.answer === 'string' && output.answer.trim() ? ` (${clip(output.answer.trim(), 200)})` : ''}`)
  }
  if (Array.isArray(output.pipelineIssues) && output.pipelineIssues.length > 0) {
    const items = output.pipelineIssues.filter((b): b is string => typeof b === 'string' && b.trim().length > 0).slice(0, 4)
    if (items.length > 0) parts.push(`pipelineIssues: ${clip(items.join(' | '), 300)}`)
  }
  return parts.join('; ')
}

function collectTouchedFiles(
  state: RunState,
  store: RunStore,
  report: RunReport | null,
  outputCache?: VisitOutputCache
): string[] {
  const seen = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return
    const trimmed = value.trim().replace(/\\/g, '/')
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
  }

  for (const commit of report?.commits ?? []) {
    for (const file of commit.files ?? []) add(file)
  }
  for (const file of report?.uncommitted ?? []) add(file)

  const lastIdxByNode = lastFinishedVisitIndexByNode(state.history)
  for (let i = 0; i < state.history.length; i++) {
    const h = state.history[i]
    if (!h.finishedAt || h.outcome === 'interrupted') continue
    const output = readVisitOutput(state, store, h, lastIdxByNode.get(h.node) === i, outputCache)
    if (!isPlainObject(output)) continue
    if (Array.isArray(output.files)) for (const file of output.files) add(file)
    if (Array.isArray(output.docsChanged)) for (const file of output.docsChanged) add(file)
  }

  return [...seen].slice(0, MAX_TOUCHED_FILES)
}

export type StoredRunReport = RunReport & { reason?: string | null }

export interface FrictionContextInput {
  state: RunState
  machine: MachineDefinition
  store: RunStore
  friction: FrictionReport
  confirmedFix: ConfirmedFixAssessment
  existingLessonTitles: string[]
  pendingCandidateTitles?: string[]
  report?: StoredRunReport | null
  maxChars?: number
  outputCache?: VisitOutputCache
}

/** Build a compact, size-capped friction package for the read-only Curator CLI. */
export function buildFrictionContext(input: FrictionContextInput): string {
  const {
    state,
    machine,
    store,
    friction,
    confirmedFix,
    existingLessonTitles,
    pendingCandidateTitles = [],
    report = null,
    outputCache
  } = input
  const maxChars = Math.max(1000, input.maxChars ?? MAX_CURATOR_CONTEXT_CHARS)

  const summaryLines = [
    `- runId: ${state.runId}`,
    `- machine: ${machine.id} (${machine.name})`,
    `- status: ${state.status}, result: ${state.result ?? 'none'}`,
    `- confirmedPassingFix: ${confirmedFix.confirmed}${confirmedFix.reason ? ` (${confirmedFix.reason})` : ''}`,
    `- frictionTriggers: ${friction.reasons.join('; ')}`,
    ...(state.planTask ? [`- planTask: ${state.planTask.plan}/${state.planTask.task}`] : []),
    ...(report?.reason ? [`- endReason: ${clip(report.reason, 400)}`] : [])
  ]

  const lastIdxByNode = lastFinishedVisitIndexByNode(state.history)
  const finishedVisits = state.history
    .map((visit, index) => ({ visit, index }))
    .filter(({ visit }) => visit.finishedAt !== null && visit.outcome !== 'interrupted')
  const clippedVisits = finishedVisits.slice(-MAX_VISITS_IN_CONTEXT)
  const visitLines: string[] = []
  if (finishedVisits.length > clippedVisits.length) {
    visitLines.push(`(omitted ${finishedVisits.length - clippedVisits.length} earlier visits)`)
  }
  for (const { visit, index } of clippedVisits) {
    const output = readVisitOutput(state, store, visit, lastIdxByNode.get(visit.node) === index, outputCache)
    const details = summarizeVisitOutput(output, visit.outcome)
    const errPart = visit.error ? ` error=${clip(visit.error, 200)}` : ''
    visitLines.push(`- ${visit.node}#${visit.visit} [${visit.outcome ?? 'unknown'}]${errPart}${details ? `: ${details}` : ''}`)
  }

  const escalationLines = state.escalations.map((e) => {
    const ans = e.answer
      ? `${e.answer.action} by ${e.answer.by}${e.answer.text ? `: ${clip(e.answer.text, 240)}` : ''}`
      : 'unanswered'
    return `- ${e.node} (${e.kind}): ${clip(e.message, 320)} -> ${ans}`
  })

  const issueLines = friction.pipelineIssues.map((p) => `- ${p.step}#${p.visit}: ${clip(p.issue, 300)}`)
  const touchedFiles = collectTouchedFiles(state, store, report, outputCache)
  const existingTitles = existingLessonTitles.filter((t) => t.trim()).slice(0, MAX_EXISTING_TITLES)
  const pendingTitles = pendingCandidateTitles.filter((t) => t.trim()).slice(0, MAX_EXISTING_TITLES)

  const sections = [
    `## Run Summary\n\n${summaryLines.join('\n')}`,
    `## Step Visit Sequence (${finishedVisits.length} finished visits)\n\n${visitLines.length ? visitLines.join('\n') : '(none)'}`,
    escalationLines.length ? `## Escalations\n\n${escalationLines.join('\n')}` : '',
    issueLines.length ? `## Reported Pipeline Issues\n\n${issueLines.join('\n')}` : '',
    `## Touched Files\n\n${touchedFiles.length ? touchedFiles.map((f) => `- ${f}`).join('\n') : '(none recorded)'}`,
    `## Existing Lesson Titles (do not duplicate)\n\n${existingTitles.length ? existingTitles.map((t) => `- ${clip(t, 160)}`).join('\n') : '(none)'}`,
    pendingTitles.length ? `## Pending Candidate Titles (do not duplicate)\n\n${pendingTitles.map((t) => `- ${clip(t, 160)}`).join('\n')}` : ''
  ].filter(Boolean)

  const joined = sections.join('\n\n')
  if (joined.length <= maxChars) return joined
  const suffix = '\n\n[truncated to Curator context size cap]'
  return joined.slice(0, Math.max(0, maxChars - suffix.length)) + suffix
}

function firstAgentStepCli(machine: MachineDefinition): string | undefined {
  let found: string | undefined
  walkSteps(machine.steps, (step) => {
    if (found) return
    if (step.type === 'agent' && step.cli?.trim()) found = step.cli.trim()
    else if (step.type === 'commit' && step.prep.cli?.trim()) found = step.prep.cli.trim()
  })
  return found
}

interface QueueItem {
  key: string
  projectPath: string
  runId: string
}

interface ActiveJob {
  key: string
  projectPath: string
  runId: string
  cancelled: boolean
  cancelHandle: (() => Promise<void>) | null
}

/**
 * Bounded, serialized, idempotent asynchronous Curator runner (§2.3).
 */
export class PipelineCurator {
  private readonly maxQueueSize: number
  private readonly maxContextChars: number
  private readonly defaultTimeoutMs: number
  private readonly queue: QueueItem[] = []
  private active: ActiveJob | null = null
  private draining = false
  private drainScheduled = false
  private idleResolvers: Array<() => void> = []

  constructor(private readonly host: CuratorHost, options: CuratorOptions = {}) {
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULT_CURATOR_QUEUE_SIZE)
    this.maxContextChars = Math.max(1000, options.maxContextChars ?? MAX_CURATOR_CONTEXT_CHARS)
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_CURATOR_TIMEOUT_MS
  }

  pendingCount(): number {
    return this.queue.length
  }

  isActive(): boolean {
    return this.active !== null || this.draining || this.drainScheduled
  }

  /** Wait until all queued and active Curator jobs settle (event-driven, no polling). */
  waitForIdle(): Promise<void> {
    if (!this.active && !this.draining && !this.drainScheduled && this.queue.length === 0) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve)
    })
  }

  /**
   * Queue a finished/failed run for asynchronous curation. Never blocks and never throws.
   * Deduplicates against already-queued or active items, and drops the oldest pending item
   * if the bounded queue is full.
   */
  enqueue(projectPath: string, runId: string): void {
    const key = `${projectPath}\0${runId}`
    if (this.active?.key === key || this.queue.some((item) => item.key === key)) return
    if (this.queue.length >= this.maxQueueSize) {
      const dropped = this.queue.shift()!
      logEvent('pipeline-curator-dropped', {
        runId: dropped.runId,
        projectPath: dropped.projectPath,
        reason: 'queue_overflow',
        maxQueueSize: this.maxQueueSize
      }, 'warn')
    }
    this.queue.push({ key, projectPath, runId })
    this.scheduleDrain()
  }

  /** Drop queued work and cancel any active Curator CLI for a closed project. */
  cancelProject(projectPath: string): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].projectPath === projectPath) this.queue.splice(i, 1)
    }
    if (this.active && this.active.projectPath === projectPath) {
      this.cancelActiveJob(this.active)
    }
    this.notifyIdleIfDone()
  }

  /** Clear all pending work and cancel any active Curator CLI (called on AIDE shutdown). */
  shutdown(): void {
    this.queue.length = 0
    if (this.active) this.cancelActiveJob(this.active)
    this.notifyIdleIfDone()
  }

  private cancelActiveJob(job: ActiveJob): void {
    job.cancelled = true
    const stop = job.cancelHandle
    job.cancelHandle = null
    if (stop) {
      try {
        void Promise.resolve(stop()).catch(() => {})
      } catch { /* ignore cancellation errors */ }
    }
  }

  private scheduleDrain(): void {
    if (this.draining || this.drainScheduled) return
    this.drainScheduled = true
    queueMicrotask(() => {
      this.drainScheduled = false
      if (!this.draining) void this.drain()
    })
  }

  private notifyIdleIfDone(): void {
    if (this.active || this.draining || this.drainScheduled || this.queue.length > 0) return
    const resolvers = this.idleResolvers.splice(0)
    for (const resolve of resolvers) resolve()
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!
        const job: ActiveJob = {
          key: item.key,
          projectPath: item.projectPath,
          runId: item.runId,
          cancelled: false,
          cancelHandle: null
        }
        this.active = job
        try {
          await this.curateRun(job)
        } catch (err) {
          if (!job.cancelled) {
            logEvent('pipeline-curator-error', {
              runId: job.runId,
              projectPath: job.projectPath,
              message: err instanceof Error ? err.message : String(err)
            }, 'warn')
          }
        } finally {
          if (this.active === job) this.active = null
        }
      }
    } finally {
      this.draining = false
      if (this.queue.length > 0) this.scheduleDrain()
      else this.notifyIdleIfDone()
    }
  }

  private resolveConfig(projectPath: string): ResolvedCuratorConfig {
    if (this.host.resolveConfig) return this.host.resolveConfig(projectPath)
    const userSettingsDir = dirname(this.host.memoryDir(projectPath))
    return resolveCuratorConfig(projectPath, userSettingsDir, undefined, this.defaultTimeoutMs)
  }

  private resolveCli(
    projectPath: string,
    state: RunState,
    machine: MachineDefinition,
    config: ResolvedCuratorConfig
  ): { ok: true; cli: string } | { ok: false; error: string } {
    if (config.cli) {
      const problem = this.host.checkHeadlessCli(config.cli)
      if (problem) return { ok: false, error: `Configured Curator CLI "${config.cli}" is unavailable: ${problem}` }
      return { ok: true, cli: config.cli }
    }

    const candidates = [
      this.host.planOrchestratorCli?.(projectPath, state.planTask?.plan),
      machine.defaults?.cli,
      firstAgentStepCli(machine)
    ].filter((c): c is string => typeof c === 'string' && c.trim().length > 0)

    const unique = [...new Set(candidates)]
    const reasons: string[] = []
    for (const cli of unique) {
      const problem = this.host.checkHeadlessCli(cli)
      if (!problem) return { ok: true, cli }
      reasons.push(`${cli}: ${problem}`)
    }
    return {
      ok: false,
      error: reasons.length
        ? `No enabled headless CLI available for Curator (${reasons.join('; ')})`
        : 'No headless CLI configured for Curator (no plan orchestrator CLI or machine default CLI).'
    }
  }

  private hasExistingProposalForRun(memory: MemoryStore, runId: string): boolean {
    try {
      if (memory.readCandidates().some((c) => c.runId === runId)) return true
    } catch { /* ignore unreadable candidates */ }
    try {
      if (memory.readPipelineNotes().some((n) => n.runId === runId)) return true
    } catch { /* ignore unreadable notes */ }
    return false
  }

  private async curateRun(job: ActiveJob): Promise<CurationRunResult> {
    const { projectPath, runId } = job
    const config = this.resolveConfig(projectPath)
    if (config.enabled === false) return { status: 'disabled' }

    const store = this.host.runStore(projectPath)
    if (!store.exists(runId)) return { status: 'missing_run' }
    const loaded = store.load(runId)
    if (!loaded) return { status: 'missing_run' }

    const { state, stored, params } = loaded
    const machine = stored.machine

    if (!isCuratorEnabledForMachine(config, machine)) return { status: 'disabled' }

    const memory = this.host.memoryStore(projectPath)
    if (memory.hasCuratedRun(runId)) return { status: 'already_curated' }
    if (this.hasExistingProposalForRun(memory, runId)) {
      // Recover from a previous crash/error between proposal append and markRunCurated without re-running the CLI.
      await memory.markRunCurated(runId)
      return { status: 'already_curated' }
    }

    const outputCache: VisitOutputCache = new Map()
    const friction = detectFriction(state, store, outputCache)
    if (!friction.hasFriction) {
      // Clean runs incur zero LLM calls and write nothing to local memory.
      return { status: 'no_friction' }
    }

    const cliResolution = this.resolveCli(projectPath, state, machine, config)
    if (!cliResolution.ok) {
      logEvent('pipeline-curator-error', {
        runId,
        machineId: machine.id,
        projectPath,
        message: cliResolution.error
      }, 'warn')
      return { status: 'error' }
    }

    const modelProblem = this.host.checkHeadlessModel?.(cliResolution.cli, config.model) ?? null
    if (modelProblem) {
      logEvent('pipeline-curator-error', {
        runId,
        machineId: machine.id,
        projectPath,
        cli: cliResolution.cli,
        model: config.model,
        message: modelProblem
      }, 'warn')
      return { status: 'error' }
    }

    const confirmedFix = assessConfirmedPassingFix(state, machine, store, params, outputCache)

    let existingLessonTitles: string[] = []
    try {
      existingLessonTitles = memory.readLessons().lessons.map((l) => l.title)
    } catch { /* corrupt lessons.json must not prevent curation */ }

    let pendingCandidateTitles: string[] = []
    try {
      pendingCandidateTitles = memory.readCandidates()
        .filter((c) => c.status === 'pending')
        .map((c) => c.title)
    } catch { /* ignore unreadable candidates */ }

    let report: StoredRunReport | null = null
    try {
      report = store.readReport(runId) as StoredRunReport | null
    } catch { /* ignore unreadable report */ }

    const prompt = buildFrictionContext({
      state,
      machine,
      store,
      friction,
      confirmedFix,
      existingLessonTitles,
      pendingCandidateTitles,
      report,
      maxChars: this.maxContextChars,
      outputCache
    })
    const systemAppend = [
      CURATOR_ROLE,
      '## Output',
      outputContract('curatorReport', CURATOR_OUTPUT_SCHEMA)
    ].join('\n\n')

    const runDir = join(this.host.memoryDir(projectPath), 'curator-runs', runId)
    mkdirSync(runDir, { recursive: true })

    const runAttempt = async (attemptPrompt: string, resumeSessionId?: string) => {
      if (job.cancelled) return null
      const handle = this.host.startAgent(projectPath, {
        cli: cliResolution.cli,
        cwd: projectPath,
        runDir,
        prompt: attemptPrompt,
        systemAppend,
        permissions: 'read-only',
        outputSchema: CURATOR_OUTPUT_SCHEMA,
        model: config.model,
        effort: config.effort,
        resumeSessionId,
        timeoutMs: config.timeoutMs,
        label: `${cliResolution.cli}:curator`
      })
      job.cancelHandle = () => handle.cancel()
      if (job.cancelled) {
        this.cancelActiveJob(job)
        return null
      }
      try {
        const res = await handle.result
        if (job.cancelled || res.error?.code === 'cancelled') return null
        return res
      } finally {
        job.cancelHandle = null
      }
    }

    let result = await runAttempt(prompt)
    if (!result) return { status: 'cancelled' }
    if (!result.ok) {
      logEvent('pipeline-curator-error', {
        runId,
        machineId: machine.id,
        projectPath,
        cli: cliResolution.cli,
        code: result.error?.code ?? 'failed',
        message: result.error?.message ?? 'Curator CLI failed'
      }, 'warn')
      return { status: 'error' }
    }

    let errors = validateCuratorOutput(result.structured)
    if (errors.length > 0 && result.sessionId) {
      const retried = await runAttempt(invalidOutputPrompt(errors), result.sessionId)
      if (!retried) return { status: 'cancelled' }
      if (!retried.ok) {
        logEvent('pipeline-curator-error', {
          runId,
          machineId: machine.id,
          projectPath,
          cli: cliResolution.cli,
          code: retried.error?.code ?? 'failed',
          message: retried.error?.message ?? 'Curator retry failed'
        }, 'warn')
        return { status: 'error' }
      }
      result = retried
      errors = validateCuratorOutput(result.structured)
    }

    if (errors.length > 0) {
      logEvent('pipeline-curator-error', {
        runId,
        machineId: machine.id,
        projectPath,
        cli: cliResolution.cli,
        message: `Invalid Curator output: ${errors.join('; ')}`
      }, 'warn')
      return { status: 'error' }
    }

    if (job.cancelled) return { status: 'cancelled' }

    if (memory.hasCuratedRun(runId) || this.hasExistingProposalForRun(memory, runId)) {
      await memory.markRunCurated(runId)
      return { status: 'already_curated' }
    }

    const parsed = result.structured as CuratorOutput
    const now = new Date().toISOString()

    // Hard deterministic guardrail: reject LESSON_CANDIDATE when the run did not end with a confirmed passing fix.
    if (parsed.outcome === 'LESSON_CANDIDATE') {
      if (!confirmedFix.confirmed) {
        logEvent('pipeline-curator-guardrail', {
          runId,
          machineId: machine.id,
          projectPath,
          rejectedTitle: clip(parsed.lesson.title.trim(), 160),
          reason: confirmedFix.reason ?? 'Run did not end with a confirmed passing fix.'
        }, 'info')
        await memory.markRunCurated(runId)
        return {
          status: 'completed',
          outcome: 'NOOP',
          guardrailRejected: true,
          guardrailReason: confirmedFix.reason
        }
      }

      const steps = sanitizeSteps(parsed.lesson.steps)
      const linkedFiles = sanitizeLinkedFiles(parsed.lesson.linkedFiles)
      const candidate: LessonCandidate = {
        id: `cand-${randomUUID().slice(0, 8)}`,
        runId,
        machineId: machine.id,
        ...(steps.length === 1 ? { stepId: steps[0] } : {}),
        title: parsed.lesson.title.trim(),
        rule: parsed.lesson.rule.trim(),
        reason: parsed.lesson.reason.trim(),
        ...(linkedFiles.length > 0 ? { linkedFiles } : {}),
        ...(steps.length > 0 ? { steps } : {}),
        createdAt: now,
        status: 'pending'
      }
      await memory.appendCandidate(candidate)
      await memory.markRunCurated(runId)
      this.host.onMemoryChanged?.(projectPath)
      return { status: 'completed', outcome: 'LESSON_CANDIDATE' }
    }

    if (parsed.outcome === 'PIPELINE_ISSUE') {
      const note: PipelineNote = {
        id: `note-${randomUUID().slice(0, 8)}`,
        runId,
        machineId: machine.id,
        summary: parsed.pipelineIssue.summary.trim(),
        suggestion: parsed.pipelineIssue.suggestion.trim(),
        evidence: parsed.pipelineIssue.evidence.trim(),
        createdAt: now,
        status: 'open'
      }
      await memory.appendPipelineNote(note)
      await memory.markRunCurated(runId)
      this.host.onMemoryChanged?.(projectPath)
      return { status: 'completed', outcome: 'PIPELINE_ISSUE' }
    }

    await memory.markRunCurated(runId)
    return { status: 'completed', outcome: 'NOOP' }
  }
}
