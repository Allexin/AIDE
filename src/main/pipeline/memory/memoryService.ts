import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { statSync } from 'fs'
import { readFile } from 'fs/promises'
import {
  LESSONS_SCHEMA_VERSION,
  type LessonApprover,
  type LessonLinkedFile,
  type LessonLinkedFileInput,
  type LessonValidationEntry,
  type LessonValidationMap,
  type LessonViewEntry,
  type MemoryApplyOp,
  type MemoryApplyOpResult,
  type MemoryApplyResult,
  type MemoryLessonsResult,
  type MemoryProposalsResult,
  type MemorySnapshot,
  type MemorySummary,
  type ProjectLesson
} from '../../../shared/pipelineMemory'
import type { GitSetup } from '../gitConfig'
import {
  LessonsConflictError,
  MemoryStore,
  computeFileSha256,
  resolveLinkedFilePath,
  validateLessonEntry,
  type LockOptions,
  type MemoryTransactionContext,
  type MemoryTransactionOptions,
  type MemoryWriteTarget
} from './memoryStore'

/**
 * High-level project lessons & pipeline memory service (docs/pipeline-lessons-and-hardening-spec.md §2.4).
 *
 * Used by both the Strategist MCP tools (`memory_list`, `memory_proposals`, `memory_apply`)
 * and the main-process IPC handlers backing the Pipeline/Plan tab's Lessons view.
 *
 * Emits:
 *   'changed' (projectPath: string) after any committed `apply()` mutation.
 */

export const DEFAULT_SUMMARY_TTL_MS = 5_000

export interface MemoryServiceEnvironment {
  memoryDir(projectPath: string): string
  gitSetup?(projectPath: string): Promise<GitSetup>
  lockOptions?: LockOptions
  /** TTL for `cachedSummary()` entries in ms (default: 5000). */
  summaryTtlMs?: number
  /** Clock for deterministic testing of `cachedSummary()` TTL. */
  now?: () => number
  /** Optional async UTF-8 file reader override for deterministic concurrency tests. */
  readFile?: (filePath: string) => Promise<string>
}

export interface MemoryApplyOptions {
  baseRevision?: number
  actor?: LessonApprover
  now?: string
  lockOptions?: LockOptions
  /** Optional hook invoked immediately before each target file write during commit (for rollback tests). */
  beforeWrite?: (target: MemoryWriteTarget, filePath: string) => Promise<void> | void
}

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_LESSON_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function defineOwn<T, V extends T>(target: Record<string, T>, key: string, value: V): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validateLessonId(raw: string): string {
  const id = raw.trim()
  if (!id || FORBIDDEN_IDS.has(id) || !VALID_LESSON_ID_RE.test(id)) {
    throw new Error(`Invalid lesson id "${raw}". Use 1-128 ASCII letters, digits, ".", "_", or "-" starting with a letter or digit.`)
  }
  return id
}

function slugifyLessonId(title: string, existingIds: ReadonlySet<string>): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  const root = base && !FORBIDDEN_IDS.has(base) && VALID_LESSON_ID_RE.test(base)
    ? base
    : `lesson-${randomUUID().slice(0, 8)}`
  if (!existingIds.has(root)) return root
  for (let suffix = 2; ; suffix++) {
    const candidate = `${root.slice(0, 120)}-${suffix}`
    if (!existingIds.has(candidate)) return candidate
  }
}

function normalizeFilterList(value: string[] | null | undefined, fieldName: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new Error(`"${fieldName}" must be an array of non-empty strings.`)
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`"${fieldName}" must contain only non-empty strings.`)
    }
    const trimmed = item.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out.length > 0 ? out : undefined
}

function normalizeLinkedInputs(
  inputs: ReadonlyArray<LessonLinkedFileInput | LessonLinkedFile> | null | undefined,
  fieldName: string
): LessonLinkedFile[] | undefined {
  if (inputs === undefined || inputs === null) return undefined
  if (!Array.isArray(inputs)) throw new Error(`"${fieldName}" must be an array of file paths or { repo?, path } objects.`)
  const out: LessonLinkedFile[] = []
  for (const item of inputs) {
    if (typeof item === 'string') {
      if (!item.trim()) throw new Error(`"${fieldName}" contains an empty file path.`)
      out.push({ path: item.trim() })
    } else if (isPlainObject(item) && typeof item.path === 'string' && item.path.trim()) {
      if (item.repo !== undefined && typeof item.repo !== 'string') {
        throw new Error(`"${fieldName}" entry for "${item.path}" has a non-string "repo".`)
      }
      const repo = typeof item.repo === 'string' && item.repo.trim() ? item.repo.trim() : undefined
      out.push({ ...(repo ? { repo } : {}), path: item.path.trim() })
    } else {
      throw new Error(`"${fieldName}" entries must be non-empty path strings or { repo?, path } objects.`)
    }
  }
  return out.length > 0 ? out : undefined
}

function resolveAndHashLinkedFiles(
  projectPath: string,
  inputs: ReadonlyArray<LessonLinkedFileInput | LessonLinkedFile> | null | undefined,
  gitSetup: GitSetup | undefined,
  fieldName: string = 'linkedFiles'
): LessonLinkedFile[] | undefined {
  const normalized = normalizeLinkedInputs(inputs, fieldName)
  if (!normalized?.length) return undefined

  const hashed: LessonLinkedFile[] = []
  const seen = new Set<string>()
  for (const entry of normalized) {
    const resolved = resolveLinkedFilePath(projectPath, entry, gitSetup)
    if (!resolved.ok) throw new Error(resolved.reason)
    let isFile = false
    try { isFile = statSync(resolved.abs).isFile() } catch { isFile = false }
    if (!isFile) throw new Error(`Linked file "${resolved.normalizedPath}" does not exist on disk.`)
    let sha256: string
    try {
      sha256 = computeFileSha256(resolved.abs)
    } catch (err) {
      throw new Error(`Could not read linked file "${resolved.normalizedPath}": ${err instanceof Error ? err.message : String(err)}`)
    }
    const key = `${entry.repo ?? ''}\0${resolved.normalizedPath}`
    if (seen.has(key)) continue
    seen.add(key)
    hashed.push({
      ...(entry.repo ? { repo: entry.repo } : {}),
      path: resolved.normalizedPath,
      sha256
    })
  }
  return hashed.length > 0 ? hashed : undefined
}

function coerceDisplayLesson(raw: unknown, fallbackId: string, now: string): ProjectLesson {
  const obj = isPlainObject(raw) ? raw : {}
  const machines = Array.isArray(obj.machines)
    ? obj.machines.filter((m): m is string => typeof m === 'string' && m.trim().length > 0).map((m) => m.trim())
    : []
  const steps = Array.isArray(obj.steps)
    ? obj.steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
    : []
  const linkedFiles: LessonLinkedFile[] = Array.isArray(obj.linkedFiles)
    ? obj.linkedFiles.flatMap((item) => {
        if (!isPlainObject(item) || typeof item.path !== 'string') return []
        return [{
          ...(typeof item.repo === 'string' && item.repo.trim() ? { repo: item.repo.trim() } : {}),
          path: item.path,
          ...(typeof item.sha256 === 'string' ? { sha256: item.sha256 } : {})
        }]
      })
    : []
  return {
    id: fallbackId,
    title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : fallbackId,
    rule: typeof obj.rule === 'string' ? obj.rule.trim() : '',
    ...(machines.length ? { machines } : {}),
    ...(steps.length ? { steps } : {}),
    ...(linkedFiles.length ? { linkedFiles } : {}),
    createdAt: typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : now,
    ...(obj.approvedBy === 'strategist' || obj.approvedBy === 'user' ? { approvedBy: obj.approvedBy } : {})
  }
}

export class MemoryService extends EventEmitter {
  private readonly summaryCache = new Map<string, { value: MemorySummary; expiresAt: number }>()
  private readonly summaryInFlight = new Map<string, { gen: string; promise: Promise<MemorySummary> }>()
  private readonly summaryProjectGen = new Map<string, number>()
  private summaryGlobalGen = 0

  constructor(private readonly env: MemoryServiceEnvironment) {
    super()
    this.on('changed', (projectPath: string) => {
      this.invalidateSummary(projectPath)
    })
  }

  store(projectPath: string): MemoryStore {
    return new MemoryStore(projectPath, this.env.memoryDir(projectPath), this.env.lockOptions)
  }

  private summaryGen(projectPath: string): string {
    return `${this.summaryGlobalGen}:${this.summaryProjectGen.get(projectPath) ?? 0}`
  }

  invalidateSummary(projectPath?: string): void {
    if (projectPath === undefined) {
      this.summaryGlobalGen++
      this.summaryCache.clear()
      this.summaryInFlight.clear()
      return
    }
    this.summaryProjectGen.set(projectPath, (this.summaryProjectGen.get(projectPath) ?? 0) + 1)
    this.summaryCache.delete(projectPath)
    this.summaryInFlight.delete(projectPath)
  }

  private async readTextSafe(filePath: string): Promise<string | null> {
    try {
      return this.env.readFile ? await this.env.readFile(filePath) : await readFile(filePath, 'utf8')
    } catch {
      return null
    }
  }

  private async readSummaryAsync(projectPath: string): Promise<MemorySummary> {
    const store = this.store(projectPath)
    const [candidatesRaw, notesRaw, validationRaw] = await Promise.all([
      this.readTextSafe(store.candidatesPath()),
      this.readTextSafe(store.pipelineNotesPath()),
      this.readTextSafe(store.validationPath())
    ])

    let pendingCandidates = 0
    if (candidatesRaw) {
      for (const line of candidatesRaw.split('\n')) {
        if (!line) continue
        try {
          const parsed = JSON.parse(line) as { status?: unknown }
          if (parsed?.status === 'pending') pendingCandidates++
        } catch {
          // Ignore malformed JSONL lines.
        }
      }
    }

    let openNotes = 0
    if (notesRaw) {
      for (const line of notesRaw.split('\n')) {
        if (!line) continue
        try {
          const parsed = JSON.parse(line) as { status?: unknown }
          if (parsed?.status === 'open') openNotes++
        } catch {
          // Ignore malformed JSONL lines.
        }
      }
    }

    let staleLessons = 0
    if (validationRaw) {
      try {
        const parsed = JSON.parse(validationRaw) as unknown
        if (isPlainObject(parsed)) {
          for (const [key, entry] of Object.entries(parsed)) {
            if (!key || FORBIDDEN_IDS.has(key)) continue
            if (isPlainObject(entry) && entry.status === 'needs_review') staleLessons++
          }
        }
      } catch {
        // Ignore malformed validation cache.
      }
    }

    return { pendingCandidates, openNotes, staleLessons }
  }

  /**
   * Non-blocking async cached counts of pending Curator candidates, open pipeline notes,
   * and stale (`needs_review`) lessons read strictly from lightweight per-user local files
   * (`candidates.jsonl`, `pipeline-notes.jsonl`, `validation.json`).
   *
   * Never blocks on synchronous filesystem I/O, acquires file locks, runs git,
   * reads `lessons.json`, or hashes files on disk. Generation tracking ensures
   * stale in-flight reads cannot repopulate an invalidated cache entry.
   */
  async cachedSummary(projectPath: string): Promise<MemorySummary> {
    const nowMs = this.env.now ? this.env.now() : Date.now()
    const cached = this.summaryCache.get(projectPath)
    if (cached && nowMs < cached.expiresAt) {
      return { ...cached.value }
    }

    const gen = this.summaryGen(projectPath)
    const inFlight = this.summaryInFlight.get(projectPath)
    if (inFlight && inFlight.gen === gen) {
      return { ...(await inFlight.promise) }
    }

    const promise = this.readSummaryAsync(projectPath)
    this.summaryInFlight.set(projectPath, { gen, promise })
    try {
      const value = await promise
      if (this.summaryGen(projectPath) === gen) {
        const completedMs = this.env.now ? this.env.now() : Date.now()
        const ttlMs = this.env.summaryTtlMs ?? DEFAULT_SUMMARY_TTL_MS
        this.summaryCache.set(projectPath, { value, expiresAt: completedMs + ttlMs })
      }
      return { ...value }
    } finally {
      const current = this.summaryInFlight.get(projectPath)
      if (current && current.promise === promise) {
        this.summaryInFlight.delete(projectPath)
      }
    }
  }

  private async resolveGitSetupSafe(projectPath: string): Promise<GitSetup | undefined> {
    if (!this.env.gitSetup) return undefined
    try {
      return await this.env.gitSetup(projectPath)
    } catch {
      return undefined
    }
  }

  private async readValidatedLessonsInTx(
    projectPath: string,
    tx: MemoryTransactionContext,
    gitSetup: GitSetup | undefined,
    now: string
  ): Promise<MemoryLessonsResult> {
    const hasLessonsFile = tx.lessonsExist()
    const { file, revision } = tx.readLessonsWithMeta()
    const usage = tx.readUsage()

    const validationMap: LessonValidationMap = {}
    const entries: LessonViewEntry[] = []
    const seenIds = new Set<string>()

    file.lessons.forEach((raw, index) => {
      const checked = validateLessonEntry(raw, projectPath, gitSetup, now)
      if (!checked.id) {
        const syntheticId = `(invalid-${index + 1})`
        entries.push({
          lesson: coerceDisplayLesson(raw, syntheticId, now),
          validation: { status: 'needs_review', checkedAt: now, reason: 'Lesson is missing a valid "id".' }
        })
        return
      }
      if (seenIds.has(checked.id)) {
        const dupValidation: LessonValidationEntry = {
          status: 'needs_review',
          checkedAt: now,
          reason: `Duplicate lesson id "${checked.id}".`
        }
        entries.push({
          lesson: coerceDisplayLesson(raw, checked.id, now),
          validation: dupValidation
        })
        return
      }
      seenIds.add(checked.id)
      const validation: LessonValidationEntry = checked.validation ?? {
        status: 'needs_review',
        checkedAt: now,
        reason: 'Lesson failed validation.'
      }
      defineOwn(validationMap, checked.id, validation)
      const lesson = checked.lesson ?? coerceDisplayLesson(raw, checked.id, now)
      const usageEntry = Object.hasOwn(usage, checked.id) ? usage[checked.id] : undefined
      entries.push({
        lesson,
        validation,
        ...(usageEntry ? { usage: usageEntry } : {})
      })
    })

    if (hasLessonsFile || tx.validationExists()) {
      await tx.commit({ validation: validationMap })
      this.invalidateSummary(projectPath)
    }

    return { revision, lessons: entries }
  }

  /**
   * List approved lessons from committed `aide/memory/lessons.json` enriched with
   * live staleness validation (`ok` / `needs_review`) and local usage stats.
   * Executes under `lessonsLock` -> `localLock` so an in-progress `apply()` cannot
   * expose uncommitted or rolled-back lessons.
   * Never modifies or creates committed `aide/memory/lessons.json`.
   */
  async listLessons(projectPath: string, options: { now?: string; lockOptions?: LockOptions } = {}): Promise<MemoryLessonsResult> {
    const store = this.store(projectPath)
    const now = options.now ?? new Date().toISOString()
    const gitSetup = await this.resolveGitSetupSafe(projectPath)
    return store.runTransaction(true, (tx) => this.readValidatedLessonsInTx(projectPath, tx, gitSetup, now), options.lockOptions)
  }

  /**
   * List Curator lesson candidates and pipeline health notes from per-user local memory
   * under `localLock` for consistent reads against concurrent Curator appends and `apply()`.
   * By default returns only `pending` candidates and `open` notes.
   */
  async listProposals(
    projectPath: string,
    options: { includeResolved?: boolean; lockOptions?: LockOptions } = {}
  ): Promise<MemoryProposalsResult> {
    const store = this.store(projectPath)
    return store.runTransaction(false, (tx) => {
      const allCandidates = tx.readCandidates()
      const allNotes = tx.readPipelineNotes()
      if (options.includeResolved) {
        return { candidates: allCandidates, notes: allNotes }
      }
      return {
        candidates: allCandidates.filter((c) => c.status === 'pending'),
        notes: allNotes.filter((n) => n.status === 'open')
      }
    }, options.lockOptions)
  }

  /**
   * Combined consistent snapshot for the Pipeline/Plan tab Lessons view.
   * Reads lessons, usage, candidates, and notes within a single `lessonsLock` -> `localLock`
   * critical section so in-progress transactions (including rolled-back ones) are never torn.
   */
  async snapshot(projectPath: string, options: { now?: string; lockOptions?: LockOptions } = {}): Promise<MemorySnapshot> {
    const store = this.store(projectPath)
    const now = options.now ?? new Date().toISOString()
    const gitSetup = await this.resolveGitSetupSafe(projectPath)
    return store.runTransaction(true, async (tx) => {
      const candidates = tx.readCandidates().filter((c) => c.status === 'pending')
      const notes = tx.readPipelineNotes().filter((n) => n.status === 'open')
      try {
        const { revision, lessons } = await this.readValidatedLessonsInTx(projectPath, tx, gitSetup, now)
        return { revision, lessons, candidates, notes }
      } catch (err) {
        return {
          revision: 0,
          lessons: [],
          candidates,
          notes,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }, options.lockOptions)
  }

  /**
   * Atomically validate and apply a batch of memory operations all-or-nothing.
   *
   * - Runs inside `MemoryStore.runTransaction()` so concurrent Curator appends to
   *   `candidates.jsonl` / `pipeline-notes.jsonl` are always preserved.
   * - Local-only batches (`dismiss_candidate`, `dismiss_note`) never write or create
   *   committed `aide/memory/lessons.json`.
   */
  async apply(
    projectPath: string,
    ops: MemoryApplyOp[],
    options: MemoryApplyOptions = {}
  ): Promise<MemoryApplyResult> {
    if (!Array.isArray(ops) || ops.length === 0) {
      throw new Error('"ops" must be a non-empty array.')
    }
    const actor: LessonApprover = options.actor ?? 'strategist'
    const now = options.now ?? new Date().toISOString()
    const mutatesLessons = ops.some((op) => op.op !== 'dismiss_candidate' && op.op !== 'dismiss_note')
    const lockLessons = mutatesLessons || options.baseRevision !== undefined
    const gitSetup = mutatesLessons ? await this.resolveGitSetupSafe(projectPath) : undefined
    const store = this.store(projectPath)

    const txOptions: MemoryTransactionOptions = {
      ...options.lockOptions,
      ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {})
    }

    const result = await store.runTransaction(lockLessons, async (tx) => {
      let beforeMeta: { file: { version: 1; revision?: number; lessons: ProjectLesson[] }; revision: number; sha256: string | null } | null = null
      if (lockLessons) {
        beforeMeta = tx.readLessonsWithMeta()
        if (options.baseRevision !== undefined && beforeMeta.revision !== options.baseRevision) {
          throw new LessonsConflictError(
            `aide/memory/lessons.json changed on disk (expected revision ${options.baseRevision}, found ${beforeMeta.revision}). Reload and retry.`,
            options.baseRevision,
            beforeMeta.revision
          )
        }
      }

      const lessons: ProjectLesson[] = beforeMeta ? structuredClone(beforeMeta.file.lessons) : []
      const candidates = tx.readCandidates().map((c) => structuredClone(c))
      const notes = tx.readPipelineNotes().map((n) => structuredClone(n))
      const validation: LessonValidationMap = structuredClone(tx.readValidation())

      let lessonsChanged = false
      let candidatesChanged = false
      let notesChanged = false
      let validationChanged = false
      const applied: MemoryApplyOpResult[] = []

      const existingLessonIds = (): Set<string> => new Set(
        lessons.map((l) => (typeof l?.id === 'string' ? l.id.trim() : '')).filter(Boolean)
      )

      const findUniqueLessonIndex = (id: string, prefix: string): number => {
        const matches: number[] = []
        for (let idx = 0; idx < lessons.length; idx++) {
          const entryId = typeof lessons[idx]?.id === 'string' ? lessons[idx].id.trim() : ''
          if (entryId === id) matches.push(idx)
        }
        if (matches.length === 0) throw new Error(`${prefix}: unknown lesson "${id}".`)
        if (matches.length > 1) {
          throw new Error(
            `${prefix}: ambiguous lesson id "${id}" (${matches.length} entries share this id in aide/memory/lessons.json). Fix duplicate ids in aide/memory/lessons.json before mutating this lesson.`
          )
        }
        return matches[0]
      }

      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]
        const prefix = `ops[${i}] (${op.op})`

        switch (op.op) {
          case 'approve_candidate': {
            const candidateId = typeof op.candidateId === 'string' ? op.candidateId.trim() : ''
            if (!candidateId) throw new Error(`${prefix}: "candidateId" is required.`)
            const candidate = candidates.find((c) => c.id === candidateId)
            if (!candidate) throw new Error(`${prefix}: unknown candidate "${candidateId}".`)
            if (candidate.status !== 'pending') {
              throw new Error(`${prefix}: candidate "${candidateId}" is already ${candidate.status}.`)
            }

            const title = (op.title !== undefined ? op.title : candidate.title).trim()
            const rule = (op.rule !== undefined ? op.rule : candidate.rule).trim()
            if (!title) throw new Error(`${prefix}: "title" must be non-empty.`)
            if (!rule) throw new Error(`${prefix}: "rule" must be non-empty.`)

            const ids = existingLessonIds()
            const id = op.lessonId !== undefined
              ? validateLessonId(op.lessonId)
              : slugifyLessonId(title, ids)
            if (ids.has(id)) throw new Error(`${prefix}: lesson id "${id}" already exists.`)

            const machines = normalizeFilterList(op.machines, 'machines')
            const defaultSteps = candidate.steps?.length
              ? candidate.steps
              : candidate.stepId
                ? [candidate.stepId]
                : undefined
            const steps = op.steps !== undefined
              ? normalizeFilterList(op.steps, 'steps')
              : normalizeFilterList(defaultSteps, 'steps')
            const linkedSource = op.linkedFiles !== undefined ? op.linkedFiles : candidate.linkedFiles
            const linkedFiles = resolveAndHashLinkedFiles(projectPath, linkedSource, gitSetup)

            const lesson: ProjectLesson = {
              id,
              title,
              rule,
              ...(machines ? { machines } : {}),
              ...(steps ? { steps } : {}),
              ...(linkedFiles ? { linkedFiles } : {}),
              createdAt: now,
              updatedAt: now,
              approvedBy: actor
            }
            lessons.push(lesson)
            candidate.status = 'approved'
            defineOwn(validation, id, { status: 'ok', checkedAt: now })
            lessonsChanged = true
            candidatesChanged = true
            validationChanged = true
            applied.push({ op: op.op, id, status: 'approved' })
            break
          }

          case 'dismiss_candidate': {
            const candidateId = typeof op.candidateId === 'string' ? op.candidateId.trim() : ''
            if (!candidateId) throw new Error(`${prefix}: "candidateId" is required.`)
            const candidate = candidates.find((c) => c.id === candidateId)
            if (!candidate) throw new Error(`${prefix}: unknown candidate "${candidateId}".`)
            if (candidate.status !== 'pending') {
              throw new Error(`${prefix}: candidate "${candidateId}" is already ${candidate.status}.`)
            }
            candidate.status = 'dismissed'
            candidatesChanged = true
            applied.push({ op: op.op, id: candidateId, status: 'dismissed' })
            break
          }

          case 'dismiss_note': {
            const noteId = typeof op.noteId === 'string' ? op.noteId.trim() : ''
            if (!noteId) throw new Error(`${prefix}: "noteId" is required.`)
            const note = notes.find((n) => n.id === noteId)
            if (!note) throw new Error(`${prefix}: unknown pipeline note "${noteId}".`)
            if (note.status !== 'open') {
              throw new Error(`${prefix}: pipeline note "${noteId}" is already ${note.status}.`)
            }
            note.status = 'dismissed'
            notesChanged = true
            applied.push({ op: op.op, id: noteId, status: 'dismissed' })
            break
          }

          case 'add_lesson': {
            const title = typeof op.title === 'string' ? op.title.trim() : ''
            const rule = typeof op.rule === 'string' ? op.rule.trim() : ''
            if (!title) throw new Error(`${prefix}: "title" is required.`)
            if (!rule) throw new Error(`${prefix}: "rule" is required.`)
            const ids = existingLessonIds()
            const id = op.id !== undefined ? validateLessonId(op.id) : slugifyLessonId(title, ids)
            if (ids.has(id)) throw new Error(`${prefix}: lesson id "${id}" already exists.`)

            const machines = normalizeFilterList(op.machines, 'machines')
            const steps = normalizeFilterList(op.steps, 'steps')
            const linkedFiles = resolveAndHashLinkedFiles(projectPath, op.linkedFiles, gitSetup)

            const lesson: ProjectLesson = {
              id,
              title,
              rule,
              ...(machines ? { machines } : {}),
              ...(steps ? { steps } : {}),
              ...(linkedFiles ? { linkedFiles } : {}),
              createdAt: now,
              updatedAt: now,
              approvedBy: actor
            }
            lessons.push(lesson)
            defineOwn(validation, id, { status: 'ok', checkedAt: now })
            lessonsChanged = true
            validationChanged = true
            applied.push({ op: op.op, id, status: 'added' })
            break
          }

          case 'update_lesson': {
            const id = typeof op.id === 'string' ? op.id.trim() : ''
            if (!id) throw new Error(`${prefix}: "id" is required.`)
            const idx = findUniqueLessonIndex(id, prefix)
            const hasField =
              op.title !== undefined ||
              op.rule !== undefined ||
              op.machines !== undefined ||
              op.steps !== undefined ||
              op.linkedFiles !== undefined
            if (!hasField) {
              throw new Error(`${prefix}: provide at least one field to update (title, rule, machines, steps, or linkedFiles).`)
            }

            const existing = lessons[idx]
            const title = op.title !== undefined ? op.title.trim() : existing.title
            const rule = op.rule !== undefined ? op.rule.trim() : existing.rule
            if (!title) throw new Error(`${prefix}: "title" must be non-empty.`)
            if (!rule) throw new Error(`${prefix}: "rule" must be non-empty.`)

            const machines = op.machines !== undefined ? normalizeFilterList(op.machines, 'machines') : existing.machines
            const steps = op.steps !== undefined ? normalizeFilterList(op.steps, 'steps') : existing.steps
            const linkedFiles = op.linkedFiles !== undefined
              ? resolveAndHashLinkedFiles(projectPath, op.linkedFiles, gitSetup)
              : existing.linkedFiles

            const updated: ProjectLesson = {
              id: existing.id,
              title,
              rule,
              ...(machines?.length ? { machines } : {}),
              ...(steps?.length ? { steps } : {}),
              ...(linkedFiles?.length ? { linkedFiles } : {}),
              createdAt: existing.createdAt,
              updatedAt: now,
              ...(existing.approvedBy ? { approvedBy: existing.approvedBy } : {})
            }
            lessons[idx] = updated
            const checked = validateLessonEntry(updated, projectPath, gitSetup, now)
            if (checked.validation) defineOwn(validation, id, checked.validation)
            lessonsChanged = true
            validationChanged = true
            applied.push({ op: op.op, id, status: 'updated' })
            break
          }

          case 'delete_lesson': {
            const id = typeof op.id === 'string' ? op.id.trim() : ''
            if (!id) throw new Error(`${prefix}: "id" is required.`)
            const idx = findUniqueLessonIndex(id, prefix)
            lessons.splice(idx, 1)
            if (Object.hasOwn(validation, id)) {
              delete validation[id]
              validationChanged = true
            }
            lessonsChanged = true
            applied.push({ op: op.op, id, status: 'deleted' })
            break
          }

          case 'revalidate_lesson': {
            const id = typeof op.id === 'string' ? op.id.trim() : ''
            if (!id) throw new Error(`${prefix}: "id" is required.`)
            const idx = findUniqueLessonIndex(id, prefix)

            const existing = lessons[idx]
            const title = typeof existing.title === 'string' ? existing.title.trim() : ''
            const rule = typeof existing.rule === 'string' ? existing.rule.trim() : ''
            if (!title) throw new Error(`${prefix}: lesson "${id}" is missing a valid "title".`)
            if (!rule) throw new Error(`${prefix}: lesson "${id}" is missing a valid "rule".`)
            const machines = normalizeFilterList(existing.machines, 'machines')
            const steps = normalizeFilterList(existing.steps, 'steps')
            const linkedFiles = resolveAndHashLinkedFiles(projectPath, existing.linkedFiles, gitSetup)

            lessons[idx] = {
              id: existing.id,
              title,
              rule,
              ...(machines ? { machines } : {}),
              ...(steps ? { steps } : {}),
              ...(linkedFiles ? { linkedFiles } : {}),
              createdAt: typeof existing.createdAt === 'string' && existing.createdAt ? existing.createdAt : now,
              updatedAt: now,
              ...(existing.approvedBy ? { approvedBy: existing.approvedBy } : {})
            }
            defineOwn(validation, id, { status: 'ok', checkedAt: now })
            lessonsChanged = true
            validationChanged = true
            applied.push({ op: op.op, id, status: 'revalidated' })
            break
          }
        }
      }

      let nextRevision = beforeMeta?.revision ?? 0
      if (!beforeMeta) {
        try { nextRevision = tx.readLessonsWithMeta().revision } catch { nextRevision = 0 }
      }

      const committed = await tx.commit({
        ...(lessonsChanged && beforeMeta
          ? {
              lessons: {
                file: { version: LESSONS_SCHEMA_VERSION, lessons },
                expectedRevision: beforeMeta.revision,
                expectedSha256: beforeMeta.sha256
              }
            }
          : {}),
        ...(candidatesChanged ? { candidates } : {}),
        ...(notesChanged ? { notes } : {}),
        ...(validationChanged && (lessonsChanged || tx.lessonsExist() || tx.validationExists())
          ? { validation }
          : {})
      })
      if (committed.lessonsFile) {
        nextRevision = committed.lessonsFile.revision ?? (beforeMeta?.revision ?? 0) + 1
      }

      return { revision: nextRevision, lessonsChanged, applied }
    }, txOptions)

    this.emit('changed', projectPath)
    return result
  }
}
