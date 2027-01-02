import { clip } from '../events'
import { MachineTree } from '../engine/tree'
import type { Actor, Escalation, EscalationAnswer, MachineDefinition, NodeVisit, Outcome } from '../engine/types'

/**
 * Pure reconstruction, scope-drift analysis, convergence/divergence signal
 * computation, and prompt-section formatting for `kind === 'limit'` loop
 * escalations. See docs/orchestrator-limit-visibility-spec.md.
 */

export const LOOP_HISTORY_CHARS = 16_000
export const ESCALATION_TEXT_CHARS = 800

const SUMMARY_CHARS = 400
const FINDING_CHARS = 600
const FAILURE_LINE_CHARS = 300
const MAX_CHECK_FAILURES_PER_VISIT = 8
const MAX_INLINE_DRIFT_PATHS = 20
const MAX_LISTED_CHANGED_FILES = 50

export type LoopLeafKind = 'agent' | 'check' | 'commit' | 'gate' | 'repeat'

export interface LoopPassVisit {
  node: string
  visit: number
  kind: LoopLeafKind
  outputSchema?: string
  outcome: Outcome | null
  startedAt: string
  finishedAt: string | null
  error: string | null
  isReviewer: boolean
  verdict?: 'accept' | 'reject'
  blocking: string[]
  nonBlockingCount: number
  summary?: string
  failures: string[]
  exitCode?: number
  status?: string
  issues: string[]
}

export interface LoopPassEscalation {
  id: string
  node: string
  kind: Escalation['kind']
  by: Actor
  action: EscalationAnswer['action']
  text: string
  at: string
}

export interface LoopPass {
  iteration: number
  visits: LoopPassVisit[]
  escalations: LoopPassEscalation[]
}

export interface LoopIterationsResult {
  blockId: string
  loopLeafOrder: string[]
  passes: LoopPass[]
}

export interface ScopeAnalysis {
  scopePatterns: string[]
  changedFiles: string[]
  outOfScopeFiles: string[]
}

export interface ReviewerDivergenceSignal {
  rejector: string
  acceptors: string[]
  streak: number
}

export interface LimitSignals {
  blockId: string
  progress: { from: string; to: string } | null
  regression: { from: string; to: string } | null
  stagnation: { node: string; streak: number } | null
  reviewerDivergence: ReviewerDivergenceSignal | null
  scopeDrift: string[]
  orchestratorAnswersUsed: number
  maxOrchestratorAnswers: number
  lines: string[]
}

export interface LimitSignalsInput {
  blockId: string
  passes: LoopPass[]
  loopLeafOrder: string[]
  scopeAnalysis: ScopeAnalysis | null
  orchestratorAnswersUsed: number
  maxOrchestratorAnswers: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function nonEmptyStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

function extractVisitDetails(
  visit: NodeVisit,
  kind: LoopLeafKind,
  outputSchema: string | undefined,
  rawOutput: unknown
): LoopPassVisit {
  const obj = asRecord(rawOutput)
  const rawVerdict = obj?.verdict
  const verdict: 'accept' | 'reject' | undefined =
    rawVerdict === 'accept' || rawVerdict === 'reject' ? rawVerdict : undefined
  const isReviewer = verdict !== undefined || outputSchema === 'reviewVerdict'
  const blocking = nonEmptyStrings(obj?.blocking)
  const nonBlockingCount = nonEmptyStrings(obj?.non_blocking).length
  const summary = typeof obj?.summary === 'string' && obj.summary.trim() ? obj.summary.trim() : undefined
  const failures = nonEmptyStrings(obj?.failures)
  const exitCode = typeof obj?.exitCode === 'number' && Number.isFinite(obj.exitCode) ? obj.exitCode : undefined
  const status = typeof obj?.status === 'string' && obj.status.trim() ? obj.status.trim() : undefined
  const issues = nonEmptyStrings(obj?.issues)

  return {
    node: visit.node,
    visit: visit.visit,
    kind,
    ...(outputSchema ? { outputSchema } : {}),
    outcome: visit.outcome === 'interrupted' ? null : visit.outcome,
    startedAt: visit.startedAt,
    finishedAt: visit.finishedAt,
    error: visit.error,
    isReviewer,
    ...(verdict ? { verdict } : {}),
    blocking,
    nonBlockingCount,
    ...(summary ? { summary } : {}),
    failures,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(status ? { status } : {}),
    issues
  }
}

function passEarliestTimestamp(pass: LoopPass): string {
  let earliest = ''
  for (const v of pass.visits) {
    const ts = v.startedAt || v.finishedAt || ''
    if (ts && (!earliest || ts < earliest)) earliest = ts
  }
  return earliest
}

/**
 * Reconstruct ordered 1-based iterations (`Iteration 1..N`) for loop/commit
 * block `blockId` from `RunState.history`, machine leaf membership, per-visit
 * outputs, and answered escalations.
 */
export function buildLoopIterations(
  blockId: string,
  machine: MachineDefinition,
  history: NodeVisit[],
  escalations: Escalation[],
  readOutput: (node: string, visit: number) => unknown
): LoopIterationsResult {
  const tree = new MachineTree(machine)
  const block = tree.blocks.get(blockId)
  if (!block) return { blockId, loopLeafOrder: [], passes: [] }

  const loopLeafOrder = tree.leavesIn(block)
  const leafIndex = new Map<string, number>()
  const leafMeta = new Map<string, { kind: LoopLeafKind; outputSchema?: string }>()
  loopLeafOrder.forEach((id, index) => {
    leafIndex.set(id, index)
    const leaf = tree.leaf(id)
    if (!leaf) return
    const step = leaf.step
    const outputSchema = step.type === 'agent' ? (step.output ?? 'implementerReport') : undefined
    leafMeta.set(id, { kind: step.type, ...(outputSchema ? { outputSchema } : {}) })
  })

  const passes: LoopPass[] = []
  const passStartTimestamps: string[] = []
  let currentPass: LoopPass | null = null
  let prevIdx = -1
  let seenInPass = new Set<string>()
  let pendingPassStartTs: string | null = null

  for (const visit of history) {
    const idx = leafIndex.get(visit.node)
    if (idx === undefined) continue
    if (!visit.finishedAt || visit.outcome === null || visit.outcome === 'interrupted') {
      // Refunded engine-escalation attempts and unanswered gates do not complete a visit;
      // remember the earliest startedAt so a subsequent new pass keeps its true start time
      // for timestamp-based escalation matching.
      if (visit.startedAt && (!currentPass || idx <= prevIdx || seenInPass.has(visit.node))) {
        if (!pendingPassStartTs || visit.startedAt < pendingPassStartTs) {
          pendingPassStartTs = visit.startedAt
        }
      }
      continue
    }
    if (!currentPass || idx <= prevIdx || seenInPass.has(visit.node)) {
      currentPass = { iteration: passes.length + 1, visits: [], escalations: [] }
      passes.push(currentPass)
      const startTs = pendingPassStartTs && (!visit.startedAt || pendingPassStartTs < visit.startedAt)
        ? pendingPassStartTs
        : visit.startedAt
      passStartTimestamps.push(startTs)
      seenInPass = new Set<string>()
    }
    pendingPassStartTs = null
    const meta = leafMeta.get(visit.node) ?? { kind: 'agent' as LoopLeafKind }
    const rawOutput = readOutput(visit.node, visit.visit)
    currentPass.visits.push(extractVisitDetails(visit, meta.kind, meta.outputSchema, rawOutput))
    seenInPass.add(visit.node)
    prevIdx = idx
  }

  if (passes.length === 0) return { blockId, loopLeafOrder, passes }

  const relevantEscalations = escalations
    .filter((e): e is Escalation & { answer: EscalationAnswer } =>
      e.answer !== null && (e.node === blockId || leafIndex.has(e.node))
    )
    .sort((a, b) => (a.raisedAt || a.answer.at).localeCompare(b.raisedAt || b.answer.at))

  const passStarts = passes.map((pass, i) => {
    const earliest = passEarliestTimestamp(pass)
    const recorded = passStartTimestamps[i]
    return recorded && (!earliest || recorded < earliest) ? recorded : earliest
  })

  for (const esc of relevantEscalations) {
    let targetPassIdx = -1
    if (esc.source) {
      for (let i = passes.length - 1; i >= 0; i--) {
        if (passes[i].visits.some((v) => v.node === esc.source!.step && v.visit === esc.source!.visit)) {
          targetPassIdx = i
          break
        }
      }
    }
    if (targetPassIdx === -1) {
      const escTs = esc.raisedAt || esc.answer.at
      for (let i = 0; i < passStarts.length; i++) {
        if (passStarts[i] <= escTs) targetPassIdx = i
      }
      if (targetPassIdx === -1) targetPassIdx = 0
    }
    passes[targetPassIdx].escalations.push({
      id: esc.id,
      node: esc.node,
      kind: esc.kind,
      by: esc.answer.by,
      action: esc.answer.action,
      text: clip(esc.answer.text.trim(), ESCALATION_TEXT_CHARS),
      at: esc.answer.at
    })
  }

  return { blockId, loopLeafOrder, passes }
}

/** Normalize a relative path to forward slashes without leading `./` or trailing `/`; root `.` normalizes to `''`. */
export function normalizeRelativePath(path: string): string {
  const cleaned = path.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  return cleaned === '.' ? '' : cleaned
}

/** Extract trimmed non-empty `scope` patterns from `params.scope` (`string` or `string[]`). */
export function extractScopePatterns(params: Record<string, unknown> | null | undefined): string[] {
  const raw = params?.scope
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? [trimmed] : []
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

function globToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  let out = '^'
  for (let i = 0; i < pattern.length; ) {
    if (pattern.slice(i, i + 3) === '**/' && (i === 0 || pattern[i - 1] === '/')) {
      out += '(?:.+/)?'
      i += 3
      continue
    }
    if (pattern.slice(i, i + 2) === '**') {
      out += '.*'
      i += 2
      continue
    }
    const ch = pattern[i]
    if (ch === '*') {
      out += '[^/]*'
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += escapeRegexChar(ch)
    }
    i += 1
  }
  out += '$'
  return new RegExp(out, caseInsensitive ? 'i' : '')
}

function compileScopeMatcher(rawPattern: string, caseInsensitive: boolean): (normalizedFile: string) => boolean {
  const trimmed = rawPattern.trim().replace(/\\/g, '/')
  const hadTrailingSlash = trimmed.endsWith('/')
  const normalized = normalizeRelativePath(trimmed)
  // Root pattern (`.` / `./` / `/`) covers the whole workspace.
  if (!normalized) return () => true

  if (!normalized.includes('*') && !normalized.includes('?')) {
    const cmpPattern = caseInsensitive ? normalized.toLowerCase() : normalized
    const prefix = `${cmpPattern}/`
    return (normalizedFile: string): boolean => {
      const cmpFile = caseInsensitive ? normalizedFile.toLowerCase() : normalizedFile
      return hadTrailingSlash ? cmpFile.startsWith(prefix) : (cmpFile === cmpPattern || cmpFile.startsWith(prefix))
    }
  }

  const regex = globToRegExp(normalized, caseInsensitive)
  return (normalizedFile: string): boolean => regex.test(normalizedFile)
}

/**
 * Analyze changed files against `params.scope` (exact paths, directory
 * prefixes, and `*` / `**` / `?` globs). Returns `null` when `params.scope`
 * is absent or empty.
 */
export function analyzeScopeDrift(
  params: Record<string, unknown> | null | undefined,
  changedFiles: string[],
  options?: { caseInsensitive?: boolean }
): ScopeAnalysis | null {
  const scopePatterns = extractScopePatterns(params)
  if (scopePatterns.length === 0) return null

  const caseInsensitive = options?.caseInsensitive ?? (process.platform === 'win32')
  const matchers = scopePatterns.map((pattern) => compileScopeMatcher(pattern, caseInsensitive))
  const normalizedChanged = [...new Set(changedFiles.map(normalizeRelativePath).filter(Boolean))].sort()
  const outOfScopeFiles = normalizedChanged.filter((file) => !matchers.some((match) => match(file)))

  return { scopePatterns, changedFiles: normalizedChanged, outOfScopeFiles }
}

function failingVisitOfPass(pass: LoopPass): LoopPassVisit | null {
  for (let i = pass.visits.length - 1; i >= 0; i--) {
    const v = pass.visits[i]
    if (v.verdict === 'reject' || v.outcome === 'fail') return v
  }
  return null
}

/**
 * Compute objective loop convergence, reviewer divergence, scope drift, and
 * retry budget signals from reconstructed loop passes.
 */
export function computeLimitSignals(input: LimitSignalsInput): LimitSignals {
  const { blockId, passes, loopLeafOrder, scopeAnalysis, orchestratorAnswersUsed, maxOrchestratorAnswers } = input
  const leafIndex = new Map<string, number>()
  loopLeafOrder.forEach((id, index) => leafIndex.set(id, index))

  const failingSteps = passes.map(failingVisitOfPass)
  const lines: string[] = []

  let progress: { from: string; to: string } | null = null
  let regression: { from: string; to: string } | null = null
  let stagnation: { node: string; streak: number } | null = null

  if (failingSteps.length >= 2) {
    const latest = failingSteps[failingSteps.length - 1]
    const prev = failingSteps[failingSteps.length - 2]
    if (latest && prev) {
      const latestIdx = leafIndex.get(latest.node) ?? -1
      const prevIdx = leafIndex.get(prev.node) ?? -1
      if (latestIdx > prevIdx && prevIdx >= 0) {
        progress = { from: prev.node, to: latest.node }
        lines.push(`Progress: loop advanced further along the chain (${prev.node} -> ${latest.node}).`)
      } else if (latestIdx < prevIdx && latestIdx >= 0) {
        regression = { from: prev.node, to: latest.node }
        lines.push(`Regression: loop moved backward along the chain (${prev.node} -> ${latest.node}).`)
      } else if (latest.node === prev.node) {
        let streak = 0
        for (let i = failingSteps.length - 1; i >= 0; i--) {
          if (failingSteps[i]?.node === latest.node) streak++
          else break
        }
        if (streak >= 2) {
          stagnation = { node: latest.node, streak }
          lines.push(`Stagnation: loop stopped at the same step "${latest.node}" for ${streak} consecutive iterations.`)
        }
      }
    }
  }

  let reviewerDivergence: ReviewerDivergenceSignal | null = null
  if (passes.length >= 2) {
    const analyzePassDivergence = (pass: LoopPass): { rejector: string; acceptors: string[] } | null => {
      const reviewVisits = pass.visits.filter((v) => v.verdict === 'accept' || v.verdict === 'reject')
      const rejectors = reviewVisits.filter((v) => v.verdict === 'reject')
      if (rejectors.length !== 1) return null
      const rejector = rejectors[0]
      const rejectorIdx = leafIndex.get(rejector.node) ?? -1
      if (rejectorIdx < 0) return null
      const earlierReviews = reviewVisits.filter((v) => (leafIndex.get(v.node) ?? -1) < rejectorIdx)
      if (earlierReviews.length === 0) return null
      if (earlierReviews.some((v) => v.verdict !== 'accept')) return null
      return { rejector: rejector.node, acceptors: earlierReviews.map((v) => v.node) }
    }

    const latestDiv = analyzePassDivergence(passes[passes.length - 1])
    if (latestDiv) {
      let streak = 1
      const acceptorSet = new Set<string>(latestDiv.acceptors)
      for (let i = passes.length - 2; i >= 0; i--) {
        const prevDiv = analyzePassDivergence(passes[i])
        if (!prevDiv || prevDiv.rejector !== latestDiv.rejector) break
        streak++
        for (const acc of prevDiv.acceptors) acceptorSet.add(acc)
      }
      if (streak >= 2) {
        const orderedAcceptors = loopLeafOrder.filter((id) => acceptorSet.has(id))
        reviewerDivergence = { rejector: latestDiv.rejector, acceptors: orderedAcceptors, streak }
        lines.push(`Reviewer divergence: upstream reviewer(s) (${orderedAcceptors.join(', ')}) accepted while "${latestDiv.rejector}" rejected for ${streak} consecutive iterations.`)
      }
    }
  }

  const scopeDrift = scopeAnalysis?.outOfScopeFiles ?? []
  if (scopeDrift.length > 0) {
    const shown = scopeDrift.slice(0, MAX_INLINE_DRIFT_PATHS).join(', ')
    const extra = scopeDrift.length > MAX_INLINE_DRIFT_PATHS ? ` (+${scopeDrift.length - MAX_INLINE_DRIFT_PATHS} more)` : ''
    lines.push(`Scope drift: ${scopeDrift.length} changed file(s) are outside params.scope: ${shown}${extra}.`)
  }

  lines.push(`Orchestrator answers on "${blockId}" so far: ${orchestratorAnswersUsed} / ${maxOrchestratorAnswers}.`)

  return {
    blockId,
    progress,
    regression,
    stagnation,
    reviewerDivergence,
    scopeDrift,
    orchestratorAnswersUsed,
    maxOrchestratorAnswers,
    lines
  }
}

function formatVisitLines(visit: LoopPassVisit): string[] {
  const lines: string[] = []
  if (visit.isReviewer) {
    const verdictLabel = visit.verdict ? `verdict=${visit.verdict}` : (visit.outcome ?? 'unknown')
    const nb = visit.nonBlockingCount > 0 ? ` (${visit.nonBlockingCount} non-blocking)` : ''
    const summary = visit.summary ? ` — ${clip(visit.summary, SUMMARY_CHARS)}` : ''
    lines.push(`- ${visit.node} (visit ${visit.visit}): ${verdictLabel}${nb}${summary}`)
    for (const item of visit.blocking) {
      lines.push(`  - blocking: ${clip(item, FINDING_CHARS)}`)
    }
  } else if (visit.kind === 'check') {
    const exit = visit.exitCode !== undefined ? ` (exit ${visit.exitCode})` : ''
    lines.push(`- ${visit.node} (visit ${visit.visit}): ${visit.outcome ?? 'unknown'}${exit}`)
    const shown = visit.failures.slice(0, MAX_CHECK_FAILURES_PER_VISIT)
    for (const failure of shown) {
      lines.push(`  - failure: ${clip(failure, FAILURE_LINE_CHARS)}`)
    }
    if (visit.failures.length > shown.length) {
      lines.push(`  - (+${visit.failures.length - shown.length} more failure lines)`)
    }
  } else if (visit.kind === 'commit') {
    lines.push(`- ${visit.node} (visit ${visit.visit}): ${visit.outcome ?? 'unknown'}`)
    for (const issue of visit.issues) {
      lines.push(`  - issue: ${clip(issue, FINDING_CHARS)}`)
    }
  } else {
    const status = visit.status ? ` (status: ${visit.status})` : ''
    const summary = visit.summary ? ` — ${clip(visit.summary, SUMMARY_CHARS)}` : ''
    lines.push(`- ${visit.node} (visit ${visit.visit}): ${visit.outcome ?? 'unknown'}${status}${summary}`)
    for (const issue of visit.issues) {
      lines.push(`  - issue: ${clip(issue, FINDING_CHARS)}`)
    }
  }
  if (visit.error) {
    lines.push(`  - error: ${clip(visit.error, SUMMARY_CHARS)}`)
  }
  return lines
}

function formatPassBlock(pass: LoopPass): string {
  const lines: string[] = [`### Iteration ${pass.iteration}`]
  for (const visit of pass.visits) {
    lines.push(...formatVisitLines(visit))
  }
  for (const esc of pass.escalations) {
    const text = esc.text ? ` — ${clip(esc.text, ESCALATION_TEXT_CHARS)}` : ''
    lines.push(`- Escalation (${esc.kind} at "${esc.node}"): ${esc.by} answered ${esc.action}${text}`)
  }
  return lines.join('\n')
}

/**
 * Format reconstructed loop iterations into a `## Loop iteration history`
 * markdown section bounded to `maxChars`, dropping the oldest iterations first
 * so the newest passes remain intact.
 */
export function formatLoopHistorySection(passes: LoopPass[], maxChars = LOOP_HISTORY_CHARS): string {
  if (passes.length === 0) return ''
  const heading = '## Loop iteration history\n\n'
  const blocks = passes.map(formatPassBlock)
  const full = heading + blocks.join('\n\n')
  if (full.length <= maxChars) return full

  const kept: string[] = []
  let keptChars = 0
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    const omitted = i
    const notice = omitted > 0 ? `(Earlier iterations 1..${omitted} omitted for space)\n\n` : ''
    const sep = kept.length > 0 ? 2 : 0
    const candidateLen = heading.length + notice.length + keptChars + sep + block.length
    if (candidateLen <= maxChars) {
      kept.unshift(block)
      keptChars += sep + block.length
    } else {
      break
    }
  }

  if (kept.length === 0) {
    const omitted = blocks.length - 1
    const notice = omitted > 0 ? `(Earlier iterations 1..${omitted} omitted for space)\n\n` : ''
    const prefix = heading + notice
    const suffix = '… [truncated]'
    if (prefix.length >= maxChars) return prefix.slice(0, maxChars)
    const remaining = maxChars - prefix.length
    const latest = blocks[blocks.length - 1]
    if (latest.length <= remaining) return prefix + latest
    return remaining > suffix.length
      ? prefix + latest.slice(0, remaining - suffix.length) + suffix
      : prefix + latest.slice(0, remaining)
  }

  const omitted = blocks.length - kept.length
  const notice = omitted > 0 ? `(Earlier iterations 1..${omitted} omitted for space)\n\n` : ''
  return heading + notice + kept.join('\n\n')
}

/** Format `## Loop convergence signals` from computed limit signals. */
export function formatSignalsSection(signals: LimitSignals): string {
  if (signals.lines.length === 0) return ''
  return `## Loop convergence signals\n\n${signals.lines.map((line) => `- ${line}`).join('\n')}`
}

function formatFileList(files: string[]): string[] {
  const shown = files.slice(0, MAX_LISTED_CHANGED_FILES)
  const lines = shown.map((file) => `  - ${file}`)
  if (files.length > shown.length) {
    lines.push(`  - (+${files.length - shown.length} more)`)
  }
  return lines
}

/**
 * Format `## Scope & changed files` from a `ScopeAnalysis`, or from fallback
 * scope/changed-files metadata when one of them is unavailable.
 */
export function formatScopeSection(
  analysis: ScopeAnalysis | null,
  fallback?: { scopePatterns?: string[]; changedFiles?: string[] | null }
): string {
  if (analysis) {
    const lines: string[] = [
      '## Scope & changed files',
      '',
      `- params.scope: ${analysis.scopePatterns.join(', ')}`
    ]
    if (analysis.changedFiles.length === 0) {
      lines.push('- Changed files: (none)')
    } else {
      lines.push(`- Changed files (${analysis.changedFiles.length}):`, ...formatFileList(analysis.changedFiles))
    }
    if (analysis.outOfScopeFiles.length === 0) {
      lines.push('- Out-of-scope changed files: none (all changed files match params.scope).')
    } else {
      lines.push(`- Out-of-scope changed files (${analysis.outOfScopeFiles.length}):`, ...formatFileList(analysis.outOfScopeFiles))
    }
    return lines.join('\n')
  }

  const scopePatterns = fallback?.scopePatterns ?? []
  if (scopePatterns.length > 0) {
    return [
      '## Scope & changed files',
      '',
      `- params.scope: ${scopePatterns.join(', ')}`,
      '- Changed files: (unavailable)'
    ].join('\n')
  }

  if (fallback?.changedFiles !== undefined && fallback.changedFiles !== null) {
    const normalized = [...new Set(fallback.changedFiles.map(normalizeRelativePath).filter(Boolean))].sort()
    const lines = [
      '## Scope & changed files',
      '',
      '- params.scope: (not specified)'
    ]
    if (normalized.length === 0) {
      lines.push('- Changed files: (none)')
    } else {
      lines.push(`- Changed files (${normalized.length}):`, ...formatFileList(normalized))
    }
    return lines.join('\n')
  }

  return ''
}
