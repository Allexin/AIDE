import * as fs from 'fs'
import * as path from 'path'

/** Default ceiling on per-directory watches to avoid exhausting Linux inotify limits. */
export const DEFAULT_MAX_WATCHES = 4096

/**
 * Heavy build, dependency, and cache directories skipped on Linux so
 * `fs.inotify.max_user_watches` is not exhausted. Dot-prefixed directories
 * (`.git`, `.aide`, `.vscode`, `.next`, `.venv`, etc.) are always skipped as well.
 */
export const IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'out',
  'build',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  'Intermediate',
  'Binaries',
  'Saved',
  'DerivedDataCache',
  'Library',
  'Temp',
  'Obj'
])

export type WatcherLimitReason = 'max-watches' | 'ENOSPC' | 'EMFILE'

export interface WatcherLimitInfo {
  reason: WatcherLimitReason
  watchedDirs: number
  maxWatches: number
  dirPath: string
  message?: string
}

export type WatchFn = (
  filename: fs.PathLike,
  options: { recursive?: boolean },
  listener: fs.WatchListener<string>
) => fs.FSWatcher

export interface FilteredTreeWatcherOptions {
  /** Maximum number of directory watches allowed (default: 4096). */
  maxWatches?: number
  /** Extra directory names to ignore in addition to dot-prefixed and IGNORED_DIR_NAMES. */
  ignoredDirNames?: ReadonlySet<string>
  /** Invoked at most once when maxWatches is reached or the OS returns ENOSPC/EMFILE. */
  onLimit?: (reason: WatcherLimitReason, info: WatcherLimitInfo) => void
  /** Invoked for non-fatal watcher or readdir errors (excluding benign ENOENT races). */
  onError?: (err: NodeJS.ErrnoException, dirPath: string) => void
  /** Injectable fs.watch implementation for deterministic testing. */
  watchFn?: WatchFn
}

export interface FilteredTreeWatcher {
  close(): void
  watchedDirCount(): number
  readonly limitHit: boolean
}

export type TreeChangeListener = (eventType: fs.WatchEventType, relativePath: string) => void

/** Returns true if a directory name should never be descended into or watched. */
export function isIgnoredDirName(name: string, extraIgnored?: ReadonlySet<string>): boolean {
  if (!name || name.startsWith('.')) return true
  if (IGNORED_DIR_NAMES.has(name)) return true
  if (extraIgnored?.has(name)) return true
  return false
}

function lstatSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath)
  } catch {
    return null
  }
}

function isLimitErrorCode(code: string | undefined): code is 'ENOSPC' | 'EMFILE' {
  return code === 'ENOSPC' || code === 'EMFILE'
}

/**
 * Watches `rootDir` and its non-ignored subdirectories using one non-recursive
 * `fs.watch` per directory. Designed for Linux where `fs.watch(..., { recursive: true })`
 * attaches inotify watches inside `node_modules`, `.git`, build outputs, etc.
 *
 * Pure Node (`fs` + `path`) so it can be exercised and unit-tested on any OS.
 */
export function createFilteredTreeWatcher(
  rootDir: string,
  options: FilteredTreeWatcherOptions,
  onChange: TreeChangeListener
): FilteredTreeWatcher {
  const resolvedRoot = path.resolve(rootDir)
  const maxWatches = options.maxWatches ?? DEFAULT_MAX_WATCHES
  const extraIgnored = options.ignoredDirNames
  const watchFn: WatchFn = options.watchFn ?? ((dir, opts, cb) => fs.watch(dir, opts, cb))

  const dirWatchers = new Map<string, fs.FSWatcher>()
  let limitHit = false
  let closed = false

  function triggerLimit(reason: WatcherLimitReason, dirPath: string, message?: string): void {
    if (limitHit) return
    limitHit = true
    const info: WatcherLimitInfo = {
      reason,
      watchedDirs: dirWatchers.size,
      maxWatches,
      dirPath,
      ...(message ? { message } : {})
    }
    options.onLimit?.(reason, info)
  }

  function removeWatch(dirPath: string): void {
    const watcher = dirWatchers.get(dirPath)
    if (!watcher) return
    dirWatchers.delete(dirPath)
    try {
      watcher.close()
    } catch {
      // Ignore close errors on already-dead handles.
    }
  }

  function pruneSubtreeWatches(removedDir: string): void {
    const prefix = removedDir.endsWith(path.sep) ? removedDir : removedDir + path.sep
    for (const watchedDir of [...dirWatchers.keys()]) {
      if (watchedDir.startsWith(prefix)) {
        removeWatch(watchedDir)
      }
    }
  }

  function hasDescendantWatch(dirPath: string): boolean {
    const prefix = dirPath.endsWith(path.sep) ? dirPath : dirPath + path.sep
    for (const watchedDir of dirWatchers.keys()) {
      if (watchedDir.startsWith(prefix)) return true
    }
    return false
  }

  function attachWatch(dirPath: string): boolean {
    if (closed || limitHit || dirWatchers.has(dirPath)) return false
    if (dirWatchers.size >= maxWatches) {
      triggerLimit('max-watches', dirPath)
      return false
    }

    let watcher: fs.FSWatcher
    try {
      watcher = watchFn(dirPath, { recursive: false }, (eventType, rawFilename) => {
        handleEvent(dirPath, eventType, rawFilename)
      })
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (isLimitErrorCode(e?.code)) {
        triggerLimit(e.code, dirPath, e.message)
        return false
      }
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
        // Subdirectories can disappear mid-walk; only report when rootDir itself fails.
        if (dirPath === resolvedRoot) options.onError?.(e, dirPath)
        return false
      }
      options.onError?.(e, dirPath)
      return false
    }

    dirWatchers.set(dirPath, watcher)

    // Permanent 'error' listener — an unhandled watcher error in main crashes the process.
    watcher.on('error', (err: NodeJS.ErrnoException) => {
      removeWatch(dirPath)
      pruneSubtreeWatches(dirPath)
      if (closed) return
      const code = err?.code
      if (isLimitErrorCode(code)) {
        triggerLimit(code, dirPath, err.message)
        return
      }
      // ENOENT (and EPERM on Windows when a watched dir is deleted) are expected on removal.
      if (code === 'ENOENT' || (code === 'EPERM' && !lstatSafe(dirPath))) {
        return
      }
      options.onError?.(err, dirPath)
    })

    return true
  }

  /** Breadth-first walk so shallow project directories claim watch budget before deep trees. */
  function walkAndWatch(startDir: string): void {
    const queue: string[] = [startDir]
    let head = 0

    while (head < queue.length && !closed && !limitHit) {
      const current = queue[head++]
      if (!dirWatchers.has(current)) {
        if (!attachWatch(current)) {
          if (limitHit || closed) break
          continue
        }
      }

      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(current, { withFileTypes: true })
      } catch (err) {
        const e = err as NodeJS.ErrnoException
        if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') {
          options.onError?.(e, current)
        }
        continue
      }

      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        if (!entry.isDirectory()) continue
        if (isIgnoredDirName(entry.name, extraIgnored)) continue
        queue.push(path.join(current, entry.name))
      }
    }
  }

  function handleEvent(
    dirPath: string,
    eventType: fs.WatchEventType,
    rawFilename: string | Buffer | null
  ): void {
    if (closed) return

    if (!rawFilename) {
      if (!lstatSafe(dirPath)) {
        removeWatch(dirPath)
        pruneSubtreeWatches(dirPath)
      }
      return
    }

    const name = rawFilename.toString()
    if (!name) return

    const segments = name.split(/[/\\]/).filter(Boolean)
    if (segments.length === 0) return

    // Skip dot-prefixed entries entirely (.git, .aide, .env, etc.).
    if (segments.some((seg) => seg.startsWith('.'))) return

    const fullPath = path.join(dirPath, name)
    const stat = lstatSafe(fullPath)

    // Skip ignored directory names (never watch them; also suppress directory-level
    // events such as parent mtime updates or mkdir/rmdir on ignored directories).
    const matchesIgnoredName = segments.some(
      (seg) => IGNORED_DIR_NAMES.has(seg) || Boolean(extraIgnored?.has(seg))
    )
    if (matchesIgnoredName) {
      if (!stat || stat.isDirectory() || stat.isSymbolicLink() || segments.length > 1) {
        return
      }
    }

    if (stat) {
      if (!stat.isSymbolicLink() && stat.isDirectory()) {
        if (!dirWatchers.has(fullPath) && !limitHit) {
          walkAndWatch(fullPath)
        }
      }
    } else if (dirWatchers.has(fullPath) || hasDescendantWatch(fullPath)) {
      removeWatch(fullPath)
      pruneSubtreeWatches(fullPath)
    }

    const relPath = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/')
    if (!relPath || relPath.startsWith('..')) return

    onChange(eventType, relPath)
  }

  function close(): void {
    if (closed) return
    closed = true
    for (const watcher of dirWatchers.values()) {
      try {
        watcher.close()
      } catch {
        // Ignore errors during teardown.
      }
    }
    dirWatchers.clear()
  }

  walkAndWatch(resolvedRoot)

  return {
    close,
    watchedDirCount: () => dirWatchers.size,
    get limitHit(): boolean {
      return limitHit
    }
  }
}
