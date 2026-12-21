import { randomUUID } from 'crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'fs'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { getProjectUserPath } from '../../config/projectUserData'

/**
 * Shared pagination and spill-file helpers for MCP tool outputs
 * (docs/mcp-tools-redesign-spec.md §3.1).
 */

export const DEFAULT_SPILL_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_SPILL_MAX_BYTES = 20 * 1024 * 1024

export interface PageTextOptions {
  /** Non-negative integer UTF-16 code-unit offset. Omit with `keep: 'tail'` to read the tail. */
  offset?: number
  /** Positive integer max UTF-16 code units to return. */
  maxChars?: number
  /** Slice strategy when `offset` is omitted: `'head'` (default) or `'tail'`. */
  keep?: 'head' | 'tail'
  /** Default `maxChars` when omitted. Default: 4000. */
  defaultMaxChars?: number
  /** Lower inclusive bound for `maxChars`. Default: 1. */
  minMaxChars?: number
  /** Upper inclusive bound for `maxChars`. Default: Number.MAX_SAFE_INTEGER. */
  maxMaxChars?: number
}

export interface PagedText {
  text: string
  truncated: boolean
  totalChars: number
  offset: number
  nextOffset: number | null
}

export interface PaginationLimits {
  defaultMaxChars: number
  minMaxChars?: number
  maxMaxChars: number
}

export type ValidatedPagination =
  | { ok: true; offset: number | undefined; maxChars: number }
  | { ok: false; error: string }

/**
 * Validate raw MCP tool pagination arguments (`offset`, `maxChars`) strictly,
 * returning an actionable error instead of coercing garbage inputs.
 */
export function validatePagination(
  raw: { offset?: unknown; maxChars?: unknown },
  limits: PaginationLimits
): ValidatedPagination {
  const min = limits.minMaxChars ?? 1
  const max = limits.maxMaxChars
  let offset: number | undefined
  if (raw.offset !== undefined) {
    if (typeof raw.offset !== 'number' || !Number.isInteger(raw.offset) || raw.offset < 0) {
      return { ok: false, error: '"offset" must be a non-negative integer.' }
    }
    offset = raw.offset
  }
  let maxChars = limits.defaultMaxChars
  if (raw.maxChars !== undefined) {
    if (typeof raw.maxChars !== 'number' || !Number.isInteger(raw.maxChars) || raw.maxChars < min || raw.maxChars > max) {
      return { ok: false, error: `"maxChars" must be an integer between ${min} and ${max}.` }
    }
    maxChars = raw.maxChars
  }
  return { ok: true, offset, maxChars }
}

/**
 * Slice a string into a bounded page using JS UTF-16 code units with explicit
 * `{ text, truncated, totalChars, offset, nextOffset }` metadata.
 *
 * When `keep === 'tail'` and `offset === undefined`, returns the last `maxChars`
 * chars with `offset = Math.max(0, totalChars - maxChars)` and `nextOffset = null`.
 */
export function pageText(text: string, options: PageTextOptions = {}): PagedText {
  const minMaxChars = options.minMaxChars ?? 1
  const maxMaxChars = options.maxMaxChars ?? Number.MAX_SAFE_INTEGER
  const defaultMaxChars = options.defaultMaxChars ?? 4000
  if (!Number.isInteger(minMaxChars) || minMaxChars < 1) {
    throw new RangeError('"minMaxChars" must be a positive integer.')
  }
  if (!Number.isInteger(maxMaxChars) || maxMaxChars < minMaxChars) {
    throw new RangeError('"maxMaxChars" must be an integer >= minMaxChars.')
  }

  const maxChars = options.maxChars ?? defaultMaxChars
  if (typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < minMaxChars || maxChars > maxMaxChars) {
    throw new RangeError(`"maxChars" must be an integer between ${minMaxChars} and ${maxMaxChars}.`)
  }
  if (options.offset !== undefined) {
    if (typeof options.offset !== 'number' || !Number.isInteger(options.offset) || options.offset < 0) {
      throw new RangeError('"offset" must be a non-negative integer.')
    }
  }
  const keep = options.keep ?? 'head'
  if (keep !== 'head' && keep !== 'tail') {
    throw new RangeError('"keep" must be "head" or "tail".')
  }

  const totalChars = text.length
  if (keep === 'tail' && options.offset === undefined) {
    const start = Math.max(0, totalChars - maxChars)
    const slice = text.slice(start)
    return {
      text: slice,
      truncated: slice.length < totalChars,
      totalChars,
      offset: start,
      nextOffset: null
    }
  }

  const offset = options.offset ?? 0
  const end = offset + maxChars
  const slice = text.slice(offset, end)
  const nextOffset = end < totalChars ? end : null
  return {
    text: slice,
    truncated: slice.length < totalChars,
    totalChars,
    offset,
    nextOffset
  }
}

const UNSAFE_PREFIX_RE = /[^A-Za-z0-9_-]+/g
const SAFE_FILENAME_RE = /^[A-Za-z0-9_-]+\.(txt|json)$/

export function sanitizeSpillPrefix(prefix: string): string {
  const cleaned = prefix
    .replace(UNSAFE_PREFIX_RE, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return cleaned || 'spill'
}

export function isPathContained(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootDir)
  const resolvedCandidate = resolve(candidatePath)
  const rel = relative(resolvedRoot, resolvedCandidate)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel)
}

/**
 * Verify both lexical and real-filesystem containment under `resolvedRoot`:
 * rejects if `resolvedRoot` itself is a symlink/junction, or if any existing
 * segment between `resolvedRoot` and `candidatePath` is a symlink/junction or
 * resolves outside `realpathSync(resolvedRoot)`.
 */
function assertFilesystemContained(resolvedRoot: string, candidatePath: string): string {
  const resolvedCandidate = resolve(candidatePath)
  if (!isPathContained(resolvedRoot, resolvedCandidate)) {
    throw new Error('Resolved spill path escapes spill directory.')
  }
  let rootExists = false
  try {
    const rootStat = lstatSync(resolvedRoot)
    if (rootStat.isSymbolicLink()) {
      throw new Error('Spill directory must not be a symbolic link or junction.')
    }
    rootExists = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }
  if (!rootExists) return resolvedCandidate

  const realRoot = realpathSync(resolvedRoot)
  const rel = relative(resolvedRoot, resolvedCandidate)
  const parts = rel.split(/[\\/]/).filter(Boolean)
  let current = resolvedRoot
  for (const part of parts) {
    current = join(current, part)
    let stat
    try {
      stat = lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break
      throw err
    }
    if (stat.isSymbolicLink()) {
      throw new Error('Spill path traverses a symbolic link or junction.')
    }
    const realCurrent = realpathSync(current)
    if (!isPathContained(realRoot, realCurrent)) {
      throw new Error('Resolved spill path escapes spill directory.')
    }
  }
  return resolvedCandidate
}

export interface SpillStoreOptions {
  /** Max file age in ms before pruning on write. Default: 24 hours. */
  ttlMs?: number
  /** Max total bytes retained in the spill directory. Default: 20 MB. */
  maxTotalBytes?: number
  /** Clock for deterministic testing. Default: Date.now. */
  now?: () => number
}

export type SpillWriteResult =
  | { path: string; bytes: number; persistError?: undefined }
  | { path: null; bytes: 0; persistError: string }

/**
 * Immutable per-user spill file storage under `.aide/users/<user>/mcp-spill/`.
 *
 * Writes immutable `<prefix>-<timestamp>-<uuid>.<ext>` files, enforces path
 * containment, prunes files older than TTL and oldest files exceeding the total
 * byte cap on write, and returns `{ path: null, persistError }` instead of
 * throwing on disk write failure.
 */
export class SpillStore {
  readonly rootDir: string
  private readonly ttlMs: number
  private readonly maxTotalBytes: number
  private readonly now: () => number

  constructor(rootDir: string, options: SpillStoreOptions = {}) {
    this.rootDir = resolve(rootDir)
    this.ttlMs = options.ttlMs ?? DEFAULT_SPILL_TTL_MS
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_SPILL_MAX_BYTES
    this.now = options.now ?? (() => Date.now())
  }

  static forProject(projectPath: string, options: SpillStoreOptions = {}): SpillStore {
    return new SpillStore(getProjectUserPath(projectPath, 'mcp-spill'), options)
  }

  contains(candidatePath: string): boolean {
    try {
      assertFilesystemContained(this.rootDir, candidatePath)
      return true
    } catch {
      return false
    }
  }

  writeText(prefix: string, text: string, ext: 'txt' | 'json' = 'txt'): SpillWriteResult {
    try {
      if (ext !== 'txt' && ext !== 'json') {
        return { path: null, bytes: 0, persistError: `Unsupported spill extension "${String(ext)}".` }
      }
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > this.maxTotalBytes) {
        return {
          path: null,
          bytes: 0,
          persistError: `Spill content (${bytes} bytes) exceeds maximum spill capacity (${this.maxTotalBytes} bytes).`
        }
      }
      try {
        const rootStat = lstatSync(this.rootDir)
        if (rootStat.isSymbolicLink()) {
          return { path: null, bytes: 0, persistError: 'Spill directory must not be a symbolic link or junction.' }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      }
      mkdirSync(this.rootDir, { recursive: true })
      const safePrefix = sanitizeSpillPrefix(prefix)
      const nowMs = this.now()
      const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
      const filename = `${safePrefix}-${stamp}-${randomUUID()}.${ext}`
      if (!SAFE_FILENAME_RE.test(filename)) {
        return { path: null, bytes: 0, persistError: `Invalid spill filename "${filename}".` }
      }
      const filePath = assertFilesystemContained(this.rootDir, join(this.rootDir, filename))
      writeFileSync(filePath, text, { encoding: 'utf8', flag: 'wx' })
      try {
        this.cleanup(filePath)
      } catch {
        // Best-effort cleanup must never invalidate a completed write.
      }
      return { path: filePath, bytes }
    } catch (err) {
      return {
        path: null,
        bytes: 0,
        persistError: err instanceof Error ? err.message : String(err)
      }
    }
  }

  writeJson(prefix: string, value: unknown): SpillWriteResult {
    try {
      const serialized = JSON.stringify(value, null, 2)
      return this.writeText(prefix, serialized, 'json')
    } catch (err) {
      return {
        path: null,
        bytes: 0,
        persistError: err instanceof Error ? err.message : String(err)
      }
    }
  }

  /**
   * Prune expired spill files (> ttlMs) and oldest files until total directory
   * size is within `maxTotalBytes`. Never deletes `keepPath` (the file just written,
   * which is already guaranteed <= `maxTotalBytes`). Refuses to operate if `rootDir`
   * itself is a symlink/junction or an entry resolves outside `rootDir`.
   */
  cleanup(keepPath?: string): { removed: number; freedBytes: number } {
    let realRoot: string
    try {
      const rootStat = lstatSync(this.rootDir)
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { removed: 0, freedBytes: 0 }
      realRoot = realpathSync(this.rootDir)
    } catch {
      return { removed: 0, freedBytes: 0 }
    }

    const resolvedKeep = keepPath ? resolve(keepPath) : null
    let names: string[]
    try {
      names = readdirSync(this.rootDir)
    } catch {
      return { removed: 0, freedBytes: 0 }
    }

    const nowMs = this.now()
    const entries: Array<{ path: string; name: string; size: number; mtimeMs: number }> = []
    for (const name of names) {
      const fullPath = resolve(this.rootDir, name)
      if (!isPathContained(this.rootDir, fullPath)) continue
      try {
        const stat = lstatSync(fullPath)
        if (stat.isSymbolicLink() || !stat.isFile()) continue
        const realPath = realpathSync(fullPath)
        if (!isPathContained(realRoot, realPath)) continue
        entries.push({ path: fullPath, name, size: stat.size, mtimeMs: stat.mtimeMs })
      } catch {
        // Ignore vanished or unreadable entries.
      }
    }

    let removed = 0
    let freedBytes = 0
    const surviving: typeof entries = []

    // 1. TTL eviction
    for (const entry of entries) {
      const isKept = resolvedKeep !== null && entry.path === resolvedKeep
      const expired = nowMs - entry.mtimeMs > this.ttlMs
      if (!isKept && expired) {
        try {
          unlinkSync(entry.path)
          removed++
          freedBytes += entry.size
        } catch {
          surviving.push(entry)
        }
      } else {
        surviving.push(entry)
      }
    }

    // 2. Total byte cap eviction (oldest first)
    let totalBytes = surviving.reduce((sum, e) => sum + e.size, 0)
    if (totalBytes > this.maxTotalBytes) {
      surviving.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name))
      for (const entry of surviving) {
        if (totalBytes <= this.maxTotalBytes) break
        if (resolvedKeep !== null && entry.path === resolvedKeep) continue
        try {
          unlinkSync(entry.path)
          totalBytes -= entry.size
          removed++
          freedBytes += entry.size
        } catch {
          // Best-effort eviction; continue with next oldest entry.
        }
      }
    }

    return { removed, freedBytes }
  }
}
