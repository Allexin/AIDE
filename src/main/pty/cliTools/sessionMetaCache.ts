import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { readProjectIsolationFlag, resolveProjectIsolationContext, type ProjectIsolationContext } from '../../config/projectIsolation'

/**
 * Persistent cache of per-transcript metadata.
 *
 * Answering "which sessions belong to this project?" means knowing each
 * transcript's session id and working directory. Those live in the file's first
 * record and never change afterwards, but finding them still costs a read per
 * file — and Codex keeps every session for every project in one flat directory
 * (277 files on this machine, and each `/compact` adds another).
 *
 * Caching in memory only helps within a single run. Persisting means a cold
 * start examines just the files it has never seen: everything else is answered
 * by a `stat`.
 *
 * Entries are keyed by absolute path and validated against mtime and size, so a
 * rewritten file is re-read rather than trusted.
 *
 * Standard projects share `<userData>/session-meta-cache.json`. Isolated
 * projects keep their own `<project>/.aide/users/<userHash>/session-meta-cache.json`
 * and never read or write the global cache file (REQ-9).
 */

interface CacheEntry {
  mtimeMs: number
  size: number
  data: Record<string, string>
}

/** namespace -> filePath -> entry. The namespace keeps tools from colliding. */
type CacheShape = Record<string, Record<string, CacheEntry>>

interface CacheStore {
  path: string
  cache: CacheShape
  dirty: boolean
  persistTimer: ReturnType<typeof setTimeout> | null
}

const PERSIST_DEBOUNCE_MS = 2000

const stores = new Map<string, CacheStore>()

function defaultGlobalCachePath(): string {
  return join(app.getPath('userData'), 'session-meta-cache.json')
}

function storeKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.replace(/\\/g, '/').toLowerCase() : filePath
}

/**
 * Resolve the session-meta-cache file path for a project:
 * returns `<project>/.aide/users/<userHash>/session-meta-cache.json` for isolated
 * projects, or `undefined` (global cache) for standard projects.
 */
export function resolveSessionMetaCachePath(
  projectPath?: string,
  isolation?: ProjectIsolationContext | null
): string | undefined {
  if (isolation?.isolated && isolation.sessionMetaCachePath) {
    return isolation.sessionMetaCachePath
  }
  if (!isolation && projectPath && readProjectIsolationFlag(projectPath)) {
    return resolveProjectIsolationContext(projectPath, { isolated: true }).sessionMetaCachePath
  }
  return undefined
}

function getOrLoadStore(cacheFilePath?: string): CacheStore {
  const path = cacheFilePath || defaultGlobalCachePath()
  const key = storeKey(path)
  const existing = stores.get(key)
  if (existing) return existing

  let parsedCache: CacheShape = {}
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf-8'))
      if (parsed && typeof parsed === 'object') {
        parsedCache = parsed as CacheShape
      }
    }
  } catch {
    // A corrupt cache is not worth failing over — start clean.
  }

  const store: CacheStore = {
    path,
    cache: parsedCache,
    dirty: false,
    persistTimer: null
  }
  stores.set(key, store)
  return store
}

function flushStore(store: CacheStore): void {
  if (store.persistTimer) {
    clearTimeout(store.persistTimer)
    store.persistTimer = null
  }
  if (!store.dirty) return
  store.dirty = false
  try {
    const dir = dirname(store.path)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    // Write via a temp file so a crash mid-write cannot leave a truncated cache.
    const tmp = `${store.path}.tmp`
    writeFileSync(tmp, JSON.stringify(store.cache), 'utf-8')
    renameSync(tmp, store.path)
  } catch {
    // Losing the cache costs a slow scan, nothing more.
  }
}

function schedulePersist(store: CacheStore): void {
  store.dirty = true
  if (store.persistTimer) return
  store.persistTimer = setTimeout(() => {
    store.persistTimer = null
    flushStore(store)
  }, PERSIST_DEBOUNCE_MS)
  store.persistTimer.unref?.()
}

/** Write the cache out now. When `cacheFilePath` is omitted, flushes every dirty cache store. */
export function flush(cacheFilePath?: string): void {
  if (cacheFilePath) {
    const store = stores.get(storeKey(cacheFilePath))
    if (store) flushStore(store)
    return
  }
  for (const store of stores.values()) {
    flushStore(store)
  }
}

/** Flush and evict a specific cache store from memory (e.g. when an isolated project closes). */
export function disposeCache(cacheFilePath: string): void {
  const key = storeKey(cacheFilePath)
  const store = stores.get(key)
  if (!store) return
  flushStore(store)
  stores.delete(key)
}

/**
 * Look up metadata for a file. Returns null when the file has never been seen
 * or has changed since it was recorded.
 */
export function getCachedMeta(
  namespace: string,
  filePath: string,
  mtimeMs: number,
  size: number,
  cacheFilePath?: string
): Record<string, string> | null {
  const store = getOrLoadStore(cacheFilePath)
  const entry = store.cache[namespace]?.[filePath]
  if (!entry) return null
  if (entry.mtimeMs !== mtimeMs || entry.size !== size) return null
  return entry.data
}

export function setCachedMeta(
  namespace: string,
  filePath: string,
  mtimeMs: number,
  size: number,
  data: Record<string, string>,
  cacheFilePath?: string
): void {
  const store = getOrLoadStore(cacheFilePath)
  if (!store.cache[namespace]) store.cache[namespace] = {}
  store.cache[namespace][filePath] = { mtimeMs, size, data }
  schedulePersist(store)
}

/**
 * Drop entries for files that no longer exist.
 *
 * `scopePrefix` bounds what the caller is claiming to have enumerated. A tool
 * that keeps every session in one global directory scans all of it and can pass
 * no prefix; a tool with a directory per project has only enumerated that
 * project, and pruning without a scope would delete every other project's
 * entries. Getting this wrong is silent — it just makes the cache useless.
 */
export function pruneCache(
  namespace: string,
  livePaths: Set<string>,
  scopePrefix?: string,
  cacheFilePath?: string
): void {
  const store = getOrLoadStore(cacheFilePath)
  const ns = store.cache[namespace]
  if (!ns) return
  const prefix = scopePrefix ? normalize(scopePrefix) : null
  let removed = 0
  for (const path of Object.keys(ns)) {
    if (prefix && !normalize(path).startsWith(prefix)) continue
    if (!livePaths.has(path)) {
      delete ns[path]
      removed += 1
    }
  }
  if (removed > 0) schedulePersist(store)
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase()
}
