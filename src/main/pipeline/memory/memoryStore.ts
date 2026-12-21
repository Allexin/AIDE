import { createHash, randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { hostname } from 'os'
import { dirname, isAbsolute, join, relative, resolve } from 'path'
import {
  LESSONS_FILE,
  LESSONS_SCHEMA_VERSION,
  MAX_INJECTED_CHARS,
  MAX_INJECTED_LESSONS,
  MEMORY_DIR,
  formatLessonLine,
  freezeLessonsSnapshot,
  type CuratedRunsFile,
  type LessonCandidate,
  type LessonLinkedFile,
  type LessonSnapshotItem,
  type LessonUsageMap,
  type LessonValidationEntry,
  type LessonValidationIssue,
  type LessonValidationMap,
  type LessonsFile,
  type LessonsSnapshot,
  type PipelineNote,
  type ProjectLesson
} from '../../../shared/pipelineMemory'
import type { GitSetup } from '../gitConfig'

export { LESSONS_FILE, MEMORY_DIR }

/**
 * Pipeline memory persistence (docs/pipeline-lessons-and-hardening-spec.md §2.1 & §2.2).
 *
 * Splits storage strictly into two locations:
 * 1. Committed shared knowledge: `<project>/aide/memory/lessons.json`
 *    (edited only on explicit Strategist/user actions; never touched by runtime stats).
 * 2. Per-user local state: `.aide/users/<user>/memory/`
 *    - `candidates.jsonl`
 *    - `pipeline-notes.jsonl`
 *    - `usage.json`
 *    - `validation.json`
 *    - `curated-runs.json`
 */

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype'])

const DEFAULT_LOCK_TIMEOUT_MS = 5_000
const CORRUPT_LOCK_GRACE_MS = 2_000

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)))
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code
}

/**
 * Returns true ONLY when the OS definitively reports the PID does not exist (`ESRCH`).
 * Never treats a live process (or `EPERM` from another user's live process) as dead.
 */
function isProcessDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return errorCode(err) === 'ESRCH'
  }
}

interface LockPayload {
  pid: number
  host: string
  token: string
  createdAt: number
}

function parseLockPayload(raw: string): LockPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LockPayload>
    if (
      typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 &&
      typeof parsed.host === 'string' && parsed.host.length > 0 &&
      typeof parsed.token === 'string' && parsed.token.length > 0 &&
      typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)
    ) {
      return parsed as LockPayload
    }
    return null
  } catch {
    return null
  }
}

function isStaleLockContent(raw: string, filePath: string, localHost: string): boolean {
  const parsed = parseLockPayload(raw)
  if (parsed) {
    // Never evict a live owner based on wall-clock age; only definitively dead same-host PIDs are stale.
    return parsed.host === localHost && isProcessDead(parsed.pid)
  }
  // Unparseable/empty lock (e.g., crash before payload flush): stale only after a brief write grace window.
  try {
    return Date.now() - statSync(filePath).mtimeMs > CORRUPT_LOCK_GRACE_MS
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false
    throw err
  }
}

/**
 * Serialize stale-lock reclamation behind an exclusive `<lockPath>.recover` lockfile (`wx`).
 * Re-reads `<lockPath>` while holding `.recover` to confirm the exact dead-owner payload
 * still matches before unlinking, preventing a contender from ever deleting a live replacement lock.
 */
function tryReclaimStaleLock(lockPath: string, observedRaw: string, localHost: string): boolean {
  const recoverPath = `${lockPath}.recover`
  const recoverPayload = JSON.stringify({
    pid: process.pid,
    host: localHost,
    token: randomUUID(),
    createdAt: Date.now()
  } satisfies LockPayload)

  let acquiredRecover = false
  try {
    writeFileSync(recoverPath, recoverPayload, { encoding: 'utf8', flag: 'wx' })
    acquiredRecover = true
  } catch (err) {
    if (errorCode(err) !== 'EEXIST') throw err
    // Fail closed: never unlink another contender's `.recover` file.
    // Only the holder that created `.recover` via `wx` removes it in its own `finally`.
    return false
  }

  try {
    let currentRaw: string
    try {
      currentRaw = readFileSync(lockPath, 'utf8')
    } catch (readErr) {
      if (errorCode(readErr) === 'ENOENT') return true
      throw readErr
    }
    // Only unlink if the lock still has the exact same dead-owner content we observed.
    if (currentRaw !== observedRaw) return false
    if (!isStaleLockContent(currentRaw, lockPath, localHost)) return false
    try {
      unlinkSync(lockPath)
      return true
    } catch (unlinkErr) {
      if (errorCode(unlinkErr) === 'ENOENT') return true
      throw unlinkErr
    }
  } finally {
    if (acquiredRecover) {
      try {
        if (readFileSync(recoverPath, 'utf8') === recoverPayload) unlinkSync(recoverPath)
      } catch { /* already gone or replaced */ }
    }
  }
}

export interface LockOptions {
  lockTimeoutMs?: number
  /** Optional notification fired when lock acquisition encounters contention and backs off. */
  onContended?: () => void
}

/**
 * Asynchronously serialize a read-check-write critical section across processes sharing
 * the same project or user memory folder via an exclusive-create lock file (`flag: 'wx'`).
 *
 * - Non-blocking async backoff (`setTimeout`), never freezing Electron's main process.
 * - Retries only transient contention/race errors (`EEXIST`, `ENOENT`, `EBUSY`);
 *   throws immediately on persistent filesystem errors (`EACCES`, `EISDIR`, `EPERM`, etc.).
 * - Enforces `lockTimeoutMs` on every iteration.
 * - Never evicts a live lock owner; dead-PID stale locks are reclaimed safely via `.recover`.
 */
async function withFileLock<T>(lockPath: string, fn: () => Promise<T> | T, options: LockOptions = {}): Promise<T> {
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const host = hostname()
  const payload = JSON.stringify({ pid: process.pid, host, token: randomUUID(), createdAt: Date.now() } satisfies LockPayload)
  const deadline = Date.now() + timeoutMs
  mkdirSync(dirname(lockPath), { recursive: true })

  let acquired = false
  let attempt = 0
  while (!acquired) {
    try {
      writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' })
      acquired = true
      break
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err
    }

    // Lock exists: inspect owner. Throw immediately on persistent read errors (e.g. EISDIR, EACCES, EPERM).
    let observedRaw: string | null = null
    try {
      observedRaw = readFileSync(lockPath, 'utf8')
    } catch (err) {
      const code = errorCode(err)
      if (code === 'ENOENT') {
        if (Date.now() >= deadline) {
          throw new LessonsConflictError(`Timed out waiting for lock "${lockPath}" after ${timeoutMs}ms.`)
        }
        attempt += 1
        continue
      }
      if (code !== 'EBUSY') throw err
    }

    if (observedRaw !== null && isStaleLockContent(observedRaw, lockPath, host)) {
      if (tryReclaimStaleLock(lockPath, observedRaw, host)) {
        if (Date.now() >= deadline) {
          throw new LessonsConflictError(`Timed out waiting for lock "${lockPath}" after ${timeoutMs}ms.`)
        }
        attempt += 1
        continue
      }
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new LessonsConflictError(`Timed out waiting for lock "${lockPath}" after ${timeoutMs}ms.`)
    }
    options.onContended?.()
    attempt += 1
    await sleepAsync(Math.min(remaining, Math.min(25, 5 + (attempt % 5) * 4)))
  }

  try {
    return await fn()
  } finally {
    try {
      if (readFileSync(lockPath, 'utf8') === payload) unlinkSync(lockPath)
    } catch { /* already gone or replaced */ }
  }
}

let atomicSeq = 0

async function writeAtomic(filePath: string, content: string | Buffer): Promise<void> {
  mkdirSync(dirname(filePath), { recursive: true })
  const temp = `${filePath}.${process.pid}.${Date.now()}.${++atomicSeq}.tmp`
  try {
    if (typeof content === 'string') writeFileSync(temp, content, 'utf8')
    else writeFileSync(temp, content)
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, filePath)
        return
      } catch (err) {
        const code = errorCode(err)
        if ((code === 'EPERM' || code === 'EBUSY') && attempt < 5) {
          await sleepAsync(10 * (attempt + 1))
          continue
        }
        throw err
      }
    }
  } catch (err) {
    try { rmSync(temp, { force: true }) } catch { /* ignore cleanup error */ }
    throw err
  }
}

function defineOwn<T, V extends T>(target: Record<string, T>, key: string, value: V): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true
  })
}

function sanitizeRecordMap<T>(raw: unknown): Record<string, T> {
  const out: Record<string, T> = {}
  if (!isPlainObject(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (!key || FORBIDDEN_IDS.has(key)) continue
    defineOwn(out, key, value as T)
  }
  return out
}

function sha256Buffer(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Lowercase hex SHA-256 of a file's raw bytes. */
export function computeFileSha256(absPath: string): string {
  return sha256Buffer(readFileSync(absPath))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim().length > 0)
}

function normalizeLinkedPath(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, '/')
  if (!trimmed || isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/')) return null
  const parts = trimmed.split('/').filter((part) => part && part !== '.')
  if (parts.length === 0 || parts.some((part) => part === '..')) return null
  return parts.join('/')
}

/**
 * Resolve a lesson's linked file against `projectPath` and the run's `GitSetup`.
 * Rejects absolute paths, traversal outside the repo/project, and unknown repo ids.
 */
export function resolveLinkedFilePath(
  projectPath: string,
  linked: LessonLinkedFile,
  gitSetup?: GitSetup
): { ok: true; abs: string; normalizedPath: string } | { ok: false; reason: string } {
  const normalizedPath = typeof linked.path === 'string' ? normalizeLinkedPath(linked.path) : null
  if (!normalizedPath) return { ok: false, reason: `Invalid linked file path "${String(linked.path ?? '')}".` }

  let baseDir = projectPath
  const repoId = typeof linked.repo === 'string' && linked.repo.trim() ? linked.repo.trim() : undefined
  if (repoId) {
    if (gitSetup?.mode === 'git') {
      const repo = gitSetup.repos.find((r) => r.id === repoId)
      if (repo) baseDir = repo.abs
      else if (repoId === 'root') baseDir = projectPath
      else return { ok: false, reason: `Unknown repository "${repoId}" for linked file "${normalizedPath}".` }
    } else if (repoId !== 'root') {
      return { ok: false, reason: `Unknown repository "${repoId}" for linked file "${normalizedPath}" (no-git mode).` }
    }
  }

  const baseAbs = resolve(baseDir)
  const targetAbs = resolve(baseAbs, normalizedPath)
  const rel = relative(baseAbs, targetAbs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, reason: `Linked file "${normalizedPath}" escapes its repository root.` }
  }
  return { ok: true, abs: targetAbs, normalizedPath }
}

export interface ValidatedLessonResult {
  id: string | null
  lesson: ProjectLesson | null
  validation: LessonValidationEntry | null
}

/**
 * Validate a single lesson entry structurally and against its `linkedFiles` on disk
 * (existence + optional SHA-256 content match).
 */
export function validateLessonEntry(
  raw: unknown,
  projectPath: string,
  gitSetup?: GitSetup,
  now: string = new Date().toISOString()
): ValidatedLessonResult {
  if (!isPlainObject(raw)) return { id: null, lesson: null, validation: null }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id || FORBIDDEN_IDS.has(id)) return { id: null, lesson: null, validation: null }

  const failStruct = (reason: string): ValidatedLessonResult => ({
    id,
    lesson: null,
    validation: { status: 'needs_review', checkedAt: now, reason }
  })

  if (typeof raw.title !== 'string' || !raw.title.trim()) return failStruct('Lesson is missing a valid "title".')
  if (typeof raw.rule !== 'string' || !raw.rule.trim()) return failStruct('Lesson is missing a valid "rule".')
  if (raw.machines !== undefined && !isNonEmptyStringArray(raw.machines)) return failStruct('Lesson has an invalid "machines" filter.')
  if (raw.steps !== undefined && !isNonEmptyStringArray(raw.steps)) return failStruct('Lesson has an invalid "steps" filter.')
  if (raw.linkedFiles !== undefined && !Array.isArray(raw.linkedFiles)) return failStruct('Lesson has an invalid "linkedFiles" list.')

  const normalizedLinked: LessonLinkedFile[] = []
  const issues: LessonValidationIssue[] = []
  const reasons: string[] = []

  for (const item of (raw.linkedFiles as unknown[] | undefined) ?? []) {
    if (!isPlainObject(item) || typeof item.path !== 'string') {
      issues.push({ path: String((item as { path?: unknown } | null)?.path ?? ''), kind: 'invalid_path' })
      reasons.push('Malformed linked file entry.')
      continue
    }
    if (item.repo !== undefined && typeof item.repo !== 'string') {
      issues.push({ path: item.path, kind: 'invalid_path' })
      reasons.push(`Linked file "${item.path}" has a non-string "repo".`)
      continue
    }
    if (item.sha256 !== undefined && typeof item.sha256 !== 'string') {
      issues.push({ repo: item.repo, path: item.path, kind: 'invalid_sha256' })
      reasons.push(`Linked file "${item.path}" has a non-string "sha256".`)
      continue
    }

    const normalizedSha = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : undefined
    const hasExplicitSha = normalizedSha !== undefined
    const linked: LessonLinkedFile = {
      ...(item.repo?.trim() ? { repo: item.repo.trim() } : {}),
      path: item.path,
      ...(normalizedSha !== undefined ? { sha256: normalizedSha } : {})
    }
    const resolved = resolveLinkedFilePath(projectPath, linked, gitSetup)
    if (!resolved.ok) {
      issues.push({ ...(linked.repo ? { repo: linked.repo } : {}), path: linked.path, kind: 'invalid_path' })
      reasons.push(resolved.reason)
      continue
    }

    let isFile = false
    try { isFile = statSync(resolved.abs).isFile() } catch { isFile = false }
    if (!isFile) {
      issues.push({ ...(linked.repo ? { repo: linked.repo } : {}), path: resolved.normalizedPath, kind: 'missing_file' })
      reasons.push(`Missing linked file: ${resolved.normalizedPath}`)
      continue
    }

    // Reserve existence-only validation strictly for omitted `sha256`; reject empty or malformed supplied hashes.
    if (hasExplicitSha) {
      if (!normalizedSha || !SHA256_HEX_RE.test(normalizedSha)) {
        issues.push({
          ...(linked.repo ? { repo: linked.repo } : {}),
          path: resolved.normalizedPath,
          kind: 'invalid_sha256',
          expectedSha256: normalizedSha ?? ''
        })
        reasons.push(`Invalid sha256 hash for linked file: ${resolved.normalizedPath}`)
        continue
      }
      let actual: string
      try {
        actual = computeFileSha256(resolved.abs)
      } catch {
        issues.push({ ...(linked.repo ? { repo: linked.repo } : {}), path: resolved.normalizedPath, kind: 'missing_file' })
        reasons.push(`Unreadable linked file: ${resolved.normalizedPath}`)
        continue
      }
      if (actual !== normalizedSha) {
        issues.push({
          ...(linked.repo ? { repo: linked.repo } : {}),
          path: resolved.normalizedPath,
          kind: 'sha256_mismatch',
          expectedSha256: normalizedSha,
          actualSha256: actual
        })
        reasons.push(`Linked file changed (sha256 mismatch): ${resolved.normalizedPath}`)
        continue
      }
    }

    normalizedLinked.push({
      ...(linked.repo ? { repo: linked.repo } : {}),
      path: resolved.normalizedPath,
      ...(normalizedSha !== undefined ? { sha256: normalizedSha } : {})
    })
  }

  if (issues.length > 0) {
    return {
      id,
      lesson: null,
      validation: {
        status: 'needs_review',
        checkedAt: now,
        reason: reasons.join('; '),
        issues
      }
    }
  }

  const lesson: ProjectLesson = {
    id,
    title: raw.title.trim(),
    rule: raw.rule.trim(),
    ...(raw.machines?.length ? { machines: raw.machines.map((m) => m.trim()) } : {}),
    ...(raw.steps?.length ? { steps: raw.steps.map((s) => s.trim()) } : {}),
    ...(normalizedLinked.length ? { linkedFiles: normalizedLinked } : {}),
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
    ...(raw.approvedBy === 'strategist' || raw.approvedBy === 'user' ? { approvedBy: raw.approvedBy } : {})
  }

  return {
    id,
    lesson,
    validation: { status: 'ok', checkedAt: now }
  }
}

/**
 * Build a bounded, deeply frozen `LessonsSnapshot` from validated lessons matching `machineId`.
 * Enforces `MAX_INJECTED_LESSONS` and `MAX_INJECTED_CHARS`.
 */
export function buildLessonsSnapshot(
  validLessons: ProjectLesson[],
  machineId: string,
  options: { capturedAt?: string; maxLessons?: number; maxChars?: number } = {}
): LessonsSnapshot {
  const capturedAt = options.capturedAt ?? new Date().toISOString()
  const maxLessons = options.maxLessons ?? MAX_INJECTED_LESSONS
  const maxChars = options.maxChars ?? MAX_INJECTED_CHARS
  const matching = validLessons.filter((lesson) => !lesson.machines?.length || lesson.machines.includes(machineId))

  const selected: LessonSnapshotItem[] = []
  let totalChars = 0
  let truncated = false

  for (const lesson of matching) {
    if (selected.length >= maxLessons) {
      truncated = true
      break
    }
    const item: LessonSnapshotItem = {
      id: lesson.id,
      title: lesson.title.trim(),
      rule: lesson.rule.trim(),
      ...(lesson.steps?.length ? { steps: [...lesson.steps] } : {})
    }
    const lineLen = formatLessonLine(item).length
    const sep = selected.length > 0 ? 1 : 0
    if (totalChars + sep + lineLen > maxChars) {
      truncated = true
      continue
    }
    selected.push(item)
    totalChars += sep + lineLen
  }

  return freezeLessonsSnapshot({
    capturedAt,
    totalMatched: matching.length,
    truncated,
    lessons: selected
  })
}

/** Raised when `aide/memory/lessons.json` changed on disk between read and write, or lock acquisition timed out. */
export class LessonsConflictError extends Error {
  constructor(
    message: string,
    readonly expectedRevision?: number,
    readonly actualRevision?: number
  ) {
    super(message)
    this.name = 'LessonsConflictError'
  }
}

export function lessonsRevision(file?: Pick<LessonsFile, 'revision'> | null): number {
  return typeof file?.revision === 'number' && Number.isInteger(file.revision) && file.revision >= 0 ? file.revision : 0
}

function serializeLessonsFile(file: LessonsFile): string {
  const out: LessonsFile = {
    version: LESSONS_SCHEMA_VERSION,
    ...(file.revision !== undefined ? { revision: file.revision } : {}),
    lessons: file.lessons.map((lesson) => ({
      id: lesson.id,
      title: lesson.title,
      rule: lesson.rule,
      ...(lesson.machines?.length ? { machines: [...lesson.machines] } : {}),
      ...(lesson.steps?.length ? { steps: [...lesson.steps] } : {}),
      ...(lesson.linkedFiles?.length
        ? {
            linkedFiles: lesson.linkedFiles.map((lf) => ({
              ...(lf.repo ? { repo: lf.repo } : {}),
              path: lf.path,
              // Preserve explicitly supplied sha256 (even empty string) so invalid hashes are never downgraded to existence-only.
              ...(lf.sha256 !== undefined ? { sha256: lf.sha256 } : {})
            }))
          }
        : {}),
      createdAt: lesson.createdAt,
      updatedAt: lesson.updatedAt,
      ...(lesson.approvedBy ? { approvedBy: lesson.approvedBy } : {})
    }))
  }
  return JSON.stringify(out, null, 2) + '\n'
}

function readJsonlFile<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as T] } catch { return [] }
  })
}

function serializeJsonl<T>(items: T[]): string {
  return items.length ? items.map((item) => JSON.stringify(item)).join('\n') + '\n' : ''
}

async function writeJsonlAtomic<T>(filePath: string, items: T[]): Promise<void> {
  await writeAtomic(filePath, serializeJsonl(items))
}

export interface RunLessonsEvaluation {
  snapshot: LessonsSnapshot
  validation: LessonValidationMap
  invalidCount: number
}

export type MemoryWriteTarget = 'lessons' | 'candidates' | 'notes' | 'validation'

export interface MemoryTransactionCommit {
  lessons?: {
    file: LessonsFile
    expectedRevision?: number
    expectedSha256?: string | null
  }
  candidates?: LessonCandidate[]
  notes?: PipelineNote[]
  validation?: LessonValidationMap
}

export interface MemoryTransactionOptions extends LockOptions {
  /** Optional hook invoked immediately before each target file write in `tx.commit`. */
  beforeWrite?: (target: MemoryWriteTarget, filePath: string) => Promise<void> | void
}

export interface MemoryTransactionContext {
  lessonsExist(): boolean
  validationExists(): boolean
  readLessonsWithMeta(): { file: LessonsFile; revision: number; sha256: string | null }
  readCandidates(): LessonCandidate[]
  readPipelineNotes(): PipelineNote[]
  readUsage(): LessonUsageMap
  readValidation(): LessonValidationMap
  /**
   * Persist all modified targets as an all-or-nothing batch under the active locks.
   * Snapshots every target's pre-image bytes beforehand and rolls back already-written
   * files in reverse order if any subsequent write fails.
   */
  commit(writes: MemoryTransactionCommit): Promise<{ lessonsFile?: LessonsFile }>
}

export class MemoryStore {
  constructor(
    private readonly projectPath: string,
    private readonly userDir: string,
    private readonly defaultLockOptions: LockOptions = {}
  ) {}

  /** Committed shared lessons file (`<project>/aide/memory/lessons.json`). */
  lessonsPath(): string {
    return join(this.projectPath, 'aide', 'memory', 'lessons.json')
  }

  /** Project-shared cross-process lock for committed `aide/memory/lessons.json` (kept inside `.aide/` so git stays clean). */
  lessonsLockPath(): string {
    return join(this.projectPath, '.aide', 'memory-lessons.lock')
  }

  /** Local per-user memory paths (`.aide/users/<user>/memory/...`). */
  candidatesPath(): string { return join(this.userDir, 'candidates.jsonl') }
  pipelineNotesPath(): string { return join(this.userDir, 'pipeline-notes.jsonl') }
  usagePath(): string { return join(this.userDir, 'usage.json') }
  validationPath(): string { return join(this.userDir, 'validation.json') }
  curatedRunsPath(): string { return join(this.userDir, 'curated-runs.json') }
  private localLockPath(): string { return join(this.userDir, '.memory-local.lock') }

  private lockOptions(override?: LockOptions): LockOptions {
    return { ...this.defaultLockOptions, ...override }
  }

  lessonsExist(): boolean {
    return existsSync(this.lessonsPath())
  }

  validationExists(): boolean {
    return existsSync(this.validationPath())
  }

  /**
   * Run an atomic read-modify-write transaction over per-user local memory files
   * and (when `lockLessons` is true) committed `aide/memory/lessons.json`.
   *
   * Lock order is always `lessonsLock` -> `localLock`, matching every other
   * `MemoryStore` method and serializing against concurrent Curator appends.
   */
  async runTransaction<T>(
    lockLessons: boolean,
    fn: (tx: MemoryTransactionContext) => Promise<T> | T,
    options?: MemoryTransactionOptions
  ): Promise<T> {
    const lockOpts = this.lockOptions(options)
    const beforeWrite = options?.beforeWrite
    const runInner = (): Promise<T> =>
      withFileLock(this.localLockPath(), async () => {
        const tx: MemoryTransactionContext = {
          lessonsExist: () => this.lessonsExist(),
          validationExists: () => this.validationExists(),
          readLessonsWithMeta: () => this.readLessonsWithMeta(),
          readCandidates: () => readJsonlFile<LessonCandidate>(this.candidatesPath()),
          readPipelineNotes: () => readJsonlFile<PipelineNote>(this.pipelineNotesPath()),
          readUsage: () => this.readUsage(),
          readValidation: () => this.readValidation(),
          commit: async (writes) => {
            interface PlannedWrite {
              target: MemoryWriteTarget
              filePath: string
              content: string
              cleanupEmptyParentDir?: string
            }
            interface FileBackup {
              filePath: string
              existed: boolean
              content: Buffer | null
              parentDirExisted: boolean
              cleanupEmptyParentDir?: string
            }

            const planned: PlannedWrite[] = []
            let nextLessonsFile: LessonsFile | undefined

            if (writes.lessons) {
              if (!lockLessons) {
                throw new Error('Cannot write lessons.json in a local-only memory transaction.')
              }
              const current = this.readLessonsWithMeta()
              if (writes.lessons.expectedRevision !== undefined && current.revision !== writes.lessons.expectedRevision) {
                throw new LessonsConflictError(
                  `${LESSONS_FILE} changed on disk (expected revision ${writes.lessons.expectedRevision}, found ${current.revision}). Reload and retry.`,
                  writes.lessons.expectedRevision,
                  current.revision
                )
              }
              if (writes.lessons.expectedSha256 !== undefined && current.sha256 !== writes.lessons.expectedSha256) {
                throw new LessonsConflictError(
                  `${LESSONS_FILE} changed on disk since it was read. Reload and retry.`,
                  writes.lessons.expectedRevision,
                  current.revision
                )
              }
              nextLessonsFile = {
                version: LESSONS_SCHEMA_VERSION,
                revision: current.revision + 1,
                lessons: writes.lessons.file.lessons
              }
              const lessonsFilePath = this.lessonsPath()
              planned.push({
                target: 'lessons',
                filePath: lessonsFilePath,
                content: serializeLessonsFile(nextLessonsFile),
                cleanupEmptyParentDir: dirname(lessonsFilePath)
              })
            }

            if (writes.candidates !== undefined) {
              planned.push({
                target: 'candidates',
                filePath: this.candidatesPath(),
                content: serializeJsonl(writes.candidates)
              })
            }
            if (writes.notes !== undefined) {
              planned.push({
                target: 'notes',
                filePath: this.pipelineNotesPath(),
                content: serializeJsonl(writes.notes)
              })
            }
            if (writes.validation !== undefined) {
              planned.push({
                target: 'validation',
                filePath: this.validationPath(),
                content: JSON.stringify(writes.validation, null, 2) + '\n'
              })
            }

            if (planned.length === 0) return {}

            // Capture exact byte pre-images before modifying any file so a mid-batch write failure can roll back cleanly.
            const backups: FileBackup[] = planned.map((entry) => {
              const existed = existsSync(entry.filePath)
              return {
                filePath: entry.filePath,
                existed,
                content: existed ? readFileSync(entry.filePath) : null,
                parentDirExisted: entry.cleanupEmptyParentDir ? existsSync(entry.cleanupEmptyParentDir) : true,
                cleanupEmptyParentDir: entry.cleanupEmptyParentDir
              }
            })

            const committed: FileBackup[] = []
            try {
              for (let i = 0; i < planned.length; i++) {
                const entry = planned[i]
                await beforeWrite?.(entry.target, entry.filePath)
                await writeAtomic(entry.filePath, entry.content)
                committed.push(backups[i])
              }
            } catch (writeErr) {
              const rollbackErrors: string[] = []
              for (let i = committed.length - 1; i >= 0; i--) {
                const backup = committed[i]
                try {
                  if (backup.existed && backup.content !== null) {
                    await writeAtomic(backup.filePath, backup.content)
                  } else {
                    rmSync(backup.filePath, { force: true })
                    if (backup.cleanupEmptyParentDir && !backup.parentDirExisted) {
                      try { rmdirSync(backup.cleanupEmptyParentDir) } catch { /* directory not empty or already gone */ }
                    }
                  }
                } catch (rbErr) {
                  rollbackErrors.push(`${backup.filePath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`)
                }
              }
              if (rollbackErrors.length > 0) {
                const origMsg = writeErr instanceof Error ? writeErr.message : String(writeErr)
                throw new Error(`Memory transaction failed (${origMsg}); rollback also encountered errors: ${rollbackErrors.join('; ')}`)
              }
              throw writeErr
            }

            return { ...(nextLessonsFile ? { lessonsFile: nextLessonsFile } : {}) }
          }
        }
        return fn(tx)
      }, lockOpts)

    if (!lockLessons) return runInner()
    return withFileLock(this.lessonsLockPath(), runInner, lockOpts)
  }

  /**
   * Read committed `aide/memory/lessons.json` with revision and raw content SHA-256 metadata.
   * Returns an empty `LessonsFile` (revision 0, sha256 null) when the file does not exist.
   * Throws when the file exists but is invalid JSON or has an unsupported top-level structure.
   */
  readLessonsWithMeta(): { file: LessonsFile; revision: number; sha256: string | null } {
    const filePath = this.lessonsPath()
    if (!existsSync(filePath)) {
      return { file: { version: LESSONS_SCHEMA_VERSION, lessons: [] }, revision: 0, sha256: null }
    }
    const rawText = readFileSync(filePath, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch (err) {
      throw new Error(`${LESSONS_FILE} is not valid JSON (${err instanceof Error ? err.message : String(err)}).`)
    }
    if (!isPlainObject(parsed)) throw new Error(`${LESSONS_FILE} must be a JSON object.`)
    if (parsed.version !== LESSONS_SCHEMA_VERSION) {
      throw new Error(`${LESSONS_FILE} has unsupported "version" ${JSON.stringify(parsed.version)} (expected ${LESSONS_SCHEMA_VERSION}).`)
    }
    if (!Array.isArray(parsed.lessons)) throw new Error(`${LESSONS_FILE} must contain a "lessons" array.`)
    if (parsed.revision !== undefined && (!Number.isInteger(parsed.revision) || (parsed.revision as number) < 0)) {
      throw new Error(`${LESSONS_FILE} has invalid "revision" (must be a non-negative integer).`)
    }
    const file = parsed as unknown as LessonsFile
    return { file, revision: lessonsRevision(file), sha256: sha256Buffer(rawText) }
  }

  readLessons(): LessonsFile {
    return this.readLessonsWithMeta().file
  }

  private async writeLessonsUnlocked(
    file: LessonsFile,
    options: { expectedRevision?: number; expectedSha256?: string | null } = {}
  ): Promise<LessonsFile> {
    const current = this.readLessonsWithMeta()
    if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
      throw new LessonsConflictError(
        `${LESSONS_FILE} changed on disk (expected revision ${options.expectedRevision}, found ${current.revision}). Reload and retry.`,
        options.expectedRevision,
        current.revision
      )
    }
    if (options.expectedSha256 !== undefined && current.sha256 !== options.expectedSha256) {
      throw new LessonsConflictError(
        `${LESSONS_FILE} changed on disk since it was read. Reload and retry.`,
        options.expectedRevision,
        current.revision
      )
    }
    const nextRevision = current.revision + 1
    const nextFile: LessonsFile = {
      version: LESSONS_SCHEMA_VERSION,
      revision: nextRevision,
      lessons: file.lessons
    }
    await writeAtomic(this.lessonsPath(), serializeLessonsFile(nextFile))
    return nextFile
  }

  /**
   * Atomically write committed `aide/memory/lessons.json` under a project-shared
   * cross-process lock, enforcing optional optimistic concurrency guards
   * (`expectedRevision` and/or `expectedSha256`) to prevent silent clobbering.
   */
  async writeLessons(
    file: LessonsFile,
    options: { expectedRevision?: number; expectedSha256?: string | null } & LockOptions = {}
  ): Promise<LessonsFile> {
    return withFileLock(this.lessonsLockPath(), () => this.writeLessonsUnlocked(file, options), this.lockOptions(options))
  }

  /** Serialized cross-process read-modify-write on committed `lessons.json` with revision and content-hash guards. */
  async updateLessons(
    mutate: (current: LessonsFile) => LessonsFile,
    options: { expectedRevision?: number } & LockOptions = {}
  ): Promise<LessonsFile> {
    return withFileLock(this.lessonsLockPath(), async () => {
      const before = this.readLessonsWithMeta()
      if (options.expectedRevision !== undefined && before.revision !== options.expectedRevision) {
        throw new LessonsConflictError(
          `${LESSONS_FILE} changed on disk (expected revision ${options.expectedRevision}, found ${before.revision}). Reload and retry.`,
          options.expectedRevision,
          before.revision
        )
      }
      const updated = mutate(structuredClone(before.file))
      return this.writeLessonsUnlocked(updated, { expectedRevision: before.revision, expectedSha256: before.sha256 })
    }, this.lockOptions(options))
  }

  // ── Per-user local state (`.aide/users/<user>/memory/`) ──────────────────

  readCandidates(): LessonCandidate[] {
    return readJsonlFile<LessonCandidate>(this.candidatesPath())
  }

  /** Atomically append a candidate record (heals any torn trailing line from an interrupted write). */
  async appendCandidate(candidate: LessonCandidate, options?: LockOptions): Promise<void> {
    await withFileLock(this.localLockPath(), async () => {
      const existing = readJsonlFile<LessonCandidate>(this.candidatesPath())
      await writeJsonlAtomic(this.candidatesPath(), [...existing, candidate])
    }, this.lockOptions(options))
  }

  async writeCandidates(candidates: LessonCandidate[], options?: LockOptions): Promise<void> {
    await withFileLock(this.localLockPath(), async () => {
      await writeJsonlAtomic(this.candidatesPath(), candidates)
    }, this.lockOptions(options))
  }

  readPipelineNotes(): PipelineNote[] {
    return readJsonlFile<PipelineNote>(this.pipelineNotesPath())
  }

  /** Atomically append a pipeline note (heals any torn trailing line from an interrupted write). */
  async appendPipelineNote(note: PipelineNote, options?: LockOptions): Promise<void> {
    await withFileLock(this.localLockPath(), async () => {
      const existing = readJsonlFile<PipelineNote>(this.pipelineNotesPath())
      await writeJsonlAtomic(this.pipelineNotesPath(), [...existing, note])
    }, this.lockOptions(options))
  }

  async writePipelineNotes(notes: PipelineNote[], options?: LockOptions): Promise<void> {
    await withFileLock(this.localLockPath(), async () => {
      await writeJsonlAtomic(this.pipelineNotesPath(), notes)
    }, this.lockOptions(options))
  }

  readUsage(): LessonUsageMap {
    const filePath = this.usagePath()
    if (!existsSync(filePath)) return {}
    try {
      return sanitizeRecordMap(JSON.parse(readFileSync(filePath, 'utf8')))
    } catch {
      return {}
    }
  }

  async writeUsage(usage: LessonUsageMap, options?: LockOptions): Promise<void> {
    await withFileLock(this.localLockPath(), async () => {
      await writeAtomic(this.usagePath(), JSON.stringify(usage, null, 2) + '\n')
    }, this.lockOptions(options))
  }

  /** Increment local hit counts and record `lastUsedRun` for lessons selected for a run. Never touches `aide/memory/lessons.json`. */
  async recordUsage(lessonIds: string[], runId: string, now: string = new Date().toISOString(), options?: LockOptions): Promise<LessonUsageMap> {
    return withFileLock(this.localLockPath(), async () => {
      const usage = this.readUsage()
      const unique = [...new Set(lessonIds)].filter((id) => id && !FORBIDDEN_IDS.has(id))
      for (const id of unique) {
        const prev = Object.hasOwn(usage, id) ? usage[id] : undefined
        defineOwn(usage, id, {
          hits: (typeof prev?.hits === 'number' && Number.isFinite(prev.hits) ? prev.hits : 0) + 1,
          lastUsedRun: runId,
          lastUsedAt: now
        })
      }
      await writeAtomic(this.usagePath(), JSON.stringify(usage, null, 2) + '\n')
      return usage
    }, this.lockOptions(options))
  }

  readValidation(): LessonValidationMap {
    const filePath = this.validationPath()
    if (!existsSync(filePath)) return {}
    try {
      return sanitizeRecordMap(JSON.parse(readFileSync(filePath, 'utf8')))
    } catch {
      return {}
    }
  }

  async writeValidation(validation: LessonValidationMap, options?: LockOptions): Promise<void> {
    await withFileLock(this.localLockPath(), async () => {
      await writeAtomic(this.validationPath(), JSON.stringify(validation, null, 2) + '\n')
    }, this.lockOptions(options))
  }

  readCuratedRuns(): Set<string> {
    const filePath = this.curatedRunsPath()
    if (!existsSync(filePath)) return new Set()
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<CuratedRunsFile>
      if (!Array.isArray(parsed?.runs)) return new Set()
      return new Set(parsed.runs.filter((r): r is string => typeof r === 'string' && r.length > 0))
    } catch {
      return new Set()
    }
  }

  hasCuratedRun(runId: string): boolean {
    return this.readCuratedRuns().has(runId)
  }

  async markRunCurated(runId: string, options?: LockOptions): Promise<void> {
    await withFileLock(this.localLockPath(), async () => {
      const runs = this.readCuratedRuns()
      runs.add(runId)
      const payload: CuratedRunsFile = { runs: [...runs] }
      await writeAtomic(this.curatedRunsPath(), JSON.stringify(payload, null, 2) + '\n')
    }, this.lockOptions(options))
  }

  // ── Run-start validation & immutable snapshot (§2.2) ─────────────────────

  /**
   * Validate `aide/memory/lessons.json`, persist local `validation.json`, and build
   * a bounded deeply frozen `LessonsSnapshot` matching `machineId` (without recording usage yet).
   * Runs under `lessonsLock` (and `localLock` only when lessons or a validation cache exist)
   * so an in-progress `memory_apply` transaction (including one that rolls back) can never
   * expose uncommitted lessons, while a clean run with no lessons never creates `userDir`.
   * Never writes to or creates `<project>/aide/memory/`.
   */
  async evaluateLessonsForRun(
    machineId: string,
    gitSetup?: GitSetup,
    options: { now?: string; maxLessons?: number; maxChars?: number } & LockOptions = {}
  ): Promise<RunLessonsEvaluation> {
    const now = options.now ?? new Date().toISOString()
    const lockOpts = this.lockOptions(options)
    return withFileLock(this.lessonsLockPath(), async () => {
      const hasLessonsFile = this.lessonsExist()
      const hasValidationFile = this.validationExists()
      if (!hasLessonsFile && !hasValidationFile) {
        return {
          snapshot: buildLessonsSnapshot([], machineId, {
            capturedAt: now,
            maxLessons: options.maxLessons,
            maxChars: options.maxChars
          }),
          validation: {},
          invalidCount: 0
        }
      }

      return withFileLock(this.localLockPath(), async () => {
        const { file } = this.readLessonsWithMeta()

        const validation: LessonValidationMap = {}
        const validLessons: ProjectLesson[] = []
        const seenIds = new Set<string>()
        let invalidCount = 0

        for (const raw of file.lessons) {
          const checked = validateLessonEntry(raw, this.projectPath, gitSetup, now)
          if (!checked.id) {
            invalidCount += 1
            continue
          }
          if (seenIds.has(checked.id)) {
            invalidCount += 1
            continue
          }
          seenIds.add(checked.id)
          if (checked.validation) defineOwn(validation, checked.id, checked.validation)
          if (checked.lesson && checked.validation?.status === 'ok') {
            validLessons.push(checked.lesson)
          } else {
            invalidCount += 1
          }
        }

        await writeAtomic(this.validationPath(), JSON.stringify(validation, null, 2) + '\n')

        const snapshot = buildLessonsSnapshot(validLessons, machineId, {
          capturedAt: now,
          maxLessons: options.maxLessons,
          maxChars: options.maxChars
        })

        return { snapshot, validation, invalidCount }
      }, lockOpts)
    }, lockOpts)
  }

  /**
   * Evaluate `aide/memory/lessons.json` once at run start, persist local `validation.json`,
   * build a bounded deeply frozen `LessonsSnapshot`, and record local usage in `usage.json`.
   * Never writes to or creates `<project>/aide/memory/`.
   */
  async prepareRunSnapshot(
    machineId: string,
    runId: string,
    gitSetup?: GitSetup,
    options: { now?: string; maxLessons?: number; maxChars?: number } & LockOptions = {}
  ): Promise<RunLessonsEvaluation> {
    const result = await this.evaluateLessonsForRun(machineId, gitSetup, options)
    if (result.snapshot.lessons.length > 0) {
      await this.recordUsage(result.snapshot.lessons.map((l) => l.id), runId, result.snapshot.capturedAt, options)
    }
    return result
  }
}
