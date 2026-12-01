import { describe, it, expect, afterEach, vi } from 'vitest'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  createFilteredTreeWatcher,
  isIgnoredDirName,
  IGNORED_DIR_NAMES,
  type FilteredTreeWatcher,
  type WatchFn,
  type WatcherLimitReason
} from './linuxWatcher'

class FakeFSWatcher extends EventEmitter {
  closed = false
  listener: fs.WatchListener<string>
  constructor(listener: fs.WatchListener<string>) {
    super()
    this.listener = listener
  }
  close(): void {
    this.closed = true
  }
  emitChange(eventType: fs.WatchEventType, filename: string | null): void {
    if (this.closed) return
    this.listener(eventType, filename as string)
  }
  ref(): this {
    return this
  }
  unref(): this {
    return this
  }
}

/** Event-driven collector for watcher callbacks — resolves immediately on matching event, bounded by a timeout. */
class EventCollector {
  readonly paths: string[] = []
  private readonly waiters = new Set<() => void>()

  push = (_event: fs.WatchEventType, relPath: string): void => {
    this.paths.push(relPath)
    for (const notify of [...this.waiters]) notify()
  }

  waitFor(predicate: (paths: readonly string[]) => boolean, timeoutMs = 4000): Promise<void> {
    if (predicate(this.paths)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const check = (): void => {
        if (!predicate(this.paths)) return
        clearTimeout(timer)
        this.waiters.delete(check)
        resolve()
      }
      const timer = setTimeout(() => {
        this.waiters.delete(check)
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for FS event. Seen: ${JSON.stringify(this.paths)}`))
      }, timeoutMs)
      this.waiters.add(check)
    })
  }
}

function createDirSymlink(target: string, linkPath: string): void {
  // 'junction' works on Windows without elevated privileges and is reported as isSymbolicLink() === true.
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  fs.symlinkSync(target, linkPath, type)
}

describe('isIgnoredDirName', () => {
  it('ignores dot-prefixed directories and all configured heavy directories', () => {
    for (const name of ['.git', '.aide', '.vscode', '.next', '.venv', '.cache']) {
      expect(isIgnoredDirName(name)).toBe(true)
    }
    for (const name of IGNORED_DIR_NAMES) {
      expect(isIgnoredDirName(name)).toBe(true)
    }
    expect(isIgnoredDirName('')).toBe(true)
  })

  it('allows normal project directories and respects extraIgnored', () => {
    for (const name of ['src', 'docs', 'aide', 'components', 'scripts']) {
      expect(isIgnoredDirName(name)).toBe(false)
    }
    expect(isIgnoredDirName('custom_cache', new Set(['custom_cache']))).toBe(true)
  })
})

describe('createFilteredTreeWatcher', () => {
  const tempDirs: string[] = []
  const activeWatchers: FilteredTreeWatcher[] = []

  function makeTempDir(prefix = 'aide-linux-watcher-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  function track(w: FilteredTreeWatcher): FilteredTreeWatcher {
    activeWatchers.push(w)
    return w
  }

  afterEach(() => {
    while (activeWatchers.length > 0) {
      activeWatchers.pop()?.close()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips dot-prefixed dirs, heavy ignored dirs, and directory symlinks', async () => {
    const root = makeTempDir()
    const externalTarget = makeTempDir('aide-symlink-target-')

    // Non-ignored directories (root + 4 subdirs = 5 watched dirs)
    fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true })
    fs.mkdirSync(path.join(root, 'aide', 'tasks'), { recursive: true })

    // Ignored directories
    for (const ignored of [
      '.git/objects',
      '.aide/users',
      'node_modules/pkg',
      'dist/chunks',
      'build/out',
      'out/main',
      'target/debug',
      '__pycache__/mod',
      'venv/lib'
    ]) {
      fs.mkdirSync(path.join(root, ignored), { recursive: true })
    }

    // Symlinks: one external target and one cyclic link to root
    createDirSymlink(externalTarget, path.join(root, 'ext-link'))
    createDirSymlink(root, path.join(root, 'src', 'cycle-link'))

    const watchedDirs: string[] = []
    const collector = new EventCollector()
    const spyWatch: WatchFn = (dir, opts, listener) => {
      watchedDirs.push(path.resolve(dir.toString()))
      return fs.watch(dir, opts, listener)
    }

    const watcher = track(createFilteredTreeWatcher(root, { watchFn: spyWatch }, collector.push))

    expect(watcher.watchedDirCount()).toBe(5)
    expect(watcher.limitHit).toBe(false)

    const watchedRelative = watchedDirs
      .map((d) => path.relative(root, d).replace(/\\/g, '/') || '.')
      .sort()
    expect(watchedRelative).toEqual(['.', 'aide', 'aide/tasks', 'src', 'src/nested'])

    // Write files inside ignored dirs and symlink target — none should emit events
    fs.writeFileSync(path.join(root, '.git', 'objects', 'a.txt'), 'git')
    fs.writeFileSync(path.join(root, '.aide', 'users', 'b.txt'), 'aide')
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'mod')
    fs.writeFileSync(path.join(root, 'dist', 'chunks', 'app.js'), 'dist')
    fs.writeFileSync(path.join(externalTarget, 'outside.txt'), 'external')

    // Write sentinel in a watched dir so we synchronize on real FS delivery
    fs.writeFileSync(path.join(root, 'src', 'nested', 'sentinel.ts'), 'ok')
    await collector.waitFor((paths) => paths.includes('src/nested/sentinel.ts'))

    expect(collector.paths.some((p) => p.includes('.git') || p.includes('.aide'))).toBe(false)
    expect(collector.paths.some((p) => p.includes('node_modules') || p.includes('dist'))).toBe(false)
    expect(collector.paths.some((p) => p.includes('outside.txt') || p.includes('ext-link'))).toBe(false)
  })

  it('emits relative paths for changes in root and nested non-ignored directories', async () => {
    const root = makeTempDir()
    fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true })
    fs.mkdirSync(path.join(root, 'aide'), { recursive: true })

    const collector = new EventCollector()
    track(createFilteredTreeWatcher(root, {}, collector.push))

    fs.writeFileSync(path.join(root, 'root.txt'), 'hello')
    fs.writeFileSync(path.join(root, 'src', 'deep', 'file.ts'), 'export const x = 1')
    fs.writeFileSync(path.join(root, 'aide', 'config.json'), '{}')

    await collector.waitFor(
      (paths) =>
        paths.includes('root.txt') &&
        paths.includes('src/deep/file.ts') &&
        paths.includes('aide/config.json')
    )

    expect(collector.paths).toContain('root.txt')
    expect(collector.paths).toContain('src/deep/file.ts')
    expect(collector.paths).toContain('aide/config.json')
  })

  it('dynamically watches newly created non-ignored subdirs and ignores newly created ignored dirs and symlinks', async () => {
    const root = makeTempDir()
    const externalTarget = makeTempDir('aide-dyn-symlink-')
    const collector = new EventCollector()

    const watcher = track(createFilteredTreeWatcher(root, {}, collector.push))
    expect(watcher.watchedDirCount()).toBe(1)

    // Create a new non-ignored subdir — watch is attached before onChange fires for 'feature'
    const dynDir = path.join(root, 'feature')
    fs.mkdirSync(dynDir)
    await collector.waitFor((paths) => paths.includes('feature'))
    expect(watcher.watchedDirCount()).toBe(2)

    // Create a file inside the newly watched subdir
    fs.writeFileSync(path.join(dynDir, 'index.ts'), 'export {}')
    await collector.waitFor((paths) => paths.includes('feature/index.ts'))

    // Create newly added ignored dirs and symlink — watch count must stay 2
    fs.mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true })
    fs.mkdirSync(path.join(root, '.secret'), { recursive: true })
    createDirSymlink(externalTarget, path.join(root, 'linked'))

    fs.writeFileSync(path.join(root, 'node_modules', 'dep', 'x.js'), 'x')
    fs.writeFileSync(path.join(root, '.secret', 'y.txt'), 'y')
    fs.writeFileSync(path.join(externalTarget, 'z.txt'), 'z')
    fs.writeFileSync(path.join(dynDir, 'after.ts'), 'done')

    await collector.waitFor((paths) => paths.includes('feature/after.ts'))

    expect(watcher.watchedDirCount()).toBe(2)
    expect(
      collector.paths.some((p) => p.includes('node_modules') || p.includes('.secret') || p.includes('z.txt'))
    ).toBe(false)
  })

  it('cleans up watches when a watched directory is removed', () => {
    const root = makeTempDir()
    const sub = path.join(root, 'removable')
    const child = path.join(sub, 'child')
    fs.mkdirSync(child, { recursive: true })

    const fakeWatchers = new Map<string, FakeFSWatcher>()
    const fakeWatchFn: WatchFn = (dir, _opts, listener) => {
      const w = new FakeFSWatcher(listener)
      fakeWatchers.set(path.resolve(dir.toString()), w)
      return w as unknown as fs.FSWatcher
    }

    const watcher = track(createFilteredTreeWatcher(root, { watchFn: fakeWatchFn }, () => {}))
    expect(watcher.watchedDirCount()).toBe(3)

    // Remove directory on disk and simulate parent rename event
    fs.rmSync(sub, { recursive: true, force: true })
    fakeWatchers.get(path.resolve(root))?.emitChange('rename', 'removable')

    expect(watcher.watchedDirCount()).toBe(1)
    expect(fakeWatchers.get(path.resolve(sub))?.closed).toBe(true)
    expect(fakeWatchers.get(path.resolve(child))?.closed).toBe(true)
    expect(fakeWatchers.get(path.resolve(root))?.closed).toBe(false)
  })

  it('respects maxWatches cap during initial walk, invokes onLimit once, and keeps existing watches working', async () => {
    const root = makeTempDir()
    for (const name of ['a', 'b', 'c', 'd']) {
      fs.mkdirSync(path.join(root, name))
    }

    const limitReasons: WatcherLimitReason[] = []
    const collector = new EventCollector()

    const watcher = track(
      createFilteredTreeWatcher(
        root,
        {
          maxWatches: 2,
          onLimit: (reason) => limitReasons.push(reason)
        },
        collector.push
      )
    )

    expect(watcher.watchedDirCount()).toBe(2)
    expect(watcher.limitHit).toBe(true)
    expect(limitReasons).toEqual(['max-watches'])

    // Creating yet another directory must not invoke onLimit again or throw
    fs.mkdirSync(path.join(root, 'e'))
    fs.writeFileSync(path.join(root, 'still-works.txt'), 'yes')
    await collector.waitFor((paths) => paths.includes('still-works.txt'))

    expect(watcher.watchedDirCount()).toBe(2)
    expect(limitReasons).toEqual(['max-watches'])
  })

  it('transitions limitHit to true when dynamic subdir creation exceeds maxWatches', async () => {
    const root = makeTempDir()
    fs.mkdirSync(path.join(root, 'first'))

    const onLimit = vi.fn()
    const collector = new EventCollector()
    const watcher = track(
      createFilteredTreeWatcher(root, { maxWatches: 2, onLimit }, collector.push)
    )

    expect(watcher.watchedDirCount()).toBe(2)
    expect(watcher.limitHit).toBe(false)
    expect(onLimit).not.toHaveBeenCalled()

    fs.mkdirSync(path.join(root, 'second'))
    await collector.waitFor((paths) => paths.includes('second'))

    expect(watcher.watchedDirCount()).toBe(2)
    expect(watcher.limitHit).toBe(true)
    expect(onLimit).toHaveBeenCalledTimes(1)
    expect(onLimit).toHaveBeenCalledWith(
      'max-watches',
      expect.objectContaining({ reason: 'max-watches', watchedDirs: 2, maxWatches: 2 })
    )
  })

  it('handles ENOSPC during watch attachment without throwing or tearing down existing watches', () => {
    const root = makeTempDir()
    fs.mkdirSync(path.join(root, 'dir1'))
    fs.mkdirSync(path.join(root, 'dir2'))

    const fakeWatchers = new Map<string, FakeFSWatcher>()
    let calls = 0
    const fakeWatchFn: WatchFn = (dir, _opts, listener) => {
      calls += 1
      if (calls >= 2) {
        const err = Object.assign(new Error('ENOSPC: System limit for number of file watchers reached'), {
          code: 'ENOSPC'
        })
        throw err
      }
      const w = new FakeFSWatcher(listener)
      fakeWatchers.set(path.resolve(dir.toString()), w)
      return w as unknown as fs.FSWatcher
    }

    const onLimit = vi.fn()
    const onError = vi.fn()
    const events: string[] = []

    const watcher = track(
      createFilteredTreeWatcher(root, { watchFn: fakeWatchFn, onLimit, onError }, (_ev, relPath) => {
        events.push(relPath)
      })
    )

    expect(watcher.limitHit).toBe(true)
    expect(watcher.watchedDirCount()).toBe(1)
    expect(onLimit).toHaveBeenCalledTimes(1)
    expect(onLimit).toHaveBeenCalledWith(
      'ENOSPC',
      expect.objectContaining({ reason: 'ENOSPC', watchedDirs: 1 })
    )
    expect(onError).not.toHaveBeenCalled()

    // Root watcher must still be alive and emit events
    const rootFake = fakeWatchers.get(path.resolve(root))!
    expect(rootFake.closed).toBe(false)
    rootFake.emitChange('change', 'alive.txt')
    expect(events).toEqual(['alive.txt'])
  })

  it('handles async EMFILE error event on a watcher without throwing and calls onLimit once', () => {
    const root = makeTempDir()
    const sub = path.join(root, 'sub')
    fs.mkdirSync(sub)

    const fakeWatchers = new Map<string, FakeFSWatcher>()
    const fakeWatchFn: WatchFn = (dir, _opts, listener) => {
      const w = new FakeFSWatcher(listener)
      fakeWatchers.set(path.resolve(dir.toString()), w)
      return w as unknown as fs.FSWatcher
    }

    const onLimit = vi.fn()
    const watcher = track(
      createFilteredTreeWatcher(root, { watchFn: fakeWatchFn, onLimit }, () => {})
    )

    expect(watcher.watchedDirCount()).toBe(2)
    expect(watcher.limitHit).toBe(false)

    const emfile = Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
    fakeWatchers.get(path.resolve(sub))!.emit('error', emfile)
    // A second limit error must not fire onLimit again
    fakeWatchers.get(path.resolve(root))!.emit('error', emfile)

    expect(watcher.limitHit).toBe(true)
    expect(onLimit).toHaveBeenCalledTimes(1)
    expect(onLimit).toHaveBeenCalledWith('EMFILE', expect.objectContaining({ reason: 'EMFILE' }))
  })

  it('close() closes every underlying watcher and stops further callbacks', () => {
    const root = makeTempDir()
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true })

    const fakeWatchers: FakeFSWatcher[] = []
    const fakeWatchFn: WatchFn = (_dir, _opts, listener) => {
      const w = new FakeFSWatcher(listener)
      fakeWatchers.push(w)
      return w as unknown as fs.FSWatcher
    }

    const events: string[] = []
    const watcher = createFilteredTreeWatcher(root, { watchFn: fakeWatchFn }, (_ev, relPath) => {
      events.push(relPath)
    })

    expect(watcher.watchedDirCount()).toBe(3)
    expect(fakeWatchers).toHaveLength(3)

    watcher.close()
    watcher.close() // idempotent

    expect(watcher.watchedDirCount()).toBe(0)
    expect(fakeWatchers.every((w) => w.closed)).toBe(true)

    // Even if a stale listener fired after close(), onChange must not run
    fakeWatchers[0].listener('change', 'late.txt')
    expect(events).toEqual([])
  })
})
