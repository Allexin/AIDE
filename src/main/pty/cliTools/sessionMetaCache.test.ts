import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

let mockUserDataDir = tmpdir()
vi.mock('electron', () => ({
  app: { getPath: () => mockUserDataDir }
}))

import {
  disposeCache,
  evictCacheWithoutFlush,
  flush,
  getCachedMeta,
  pruneCache,
  removeProjectEntriesFromGlobalCache,
  resolveSessionMetaCachePath,
  setCachedMeta
} from './sessionMetaCache'
import {
  getCodexSessionsRoot,
  listCodexSessionRefs,
  scanCodexSessionIdsSync,
  watchCodexSessions
} from './codexScanner'
import {
  resolveProjectIsolationContext,
  writeProjectIsolationFlag
} from '../../config/projectIsolation'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  flush()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('sessionMetaCache per-project isolation', () => {
  it('resolves isolated cache path under .aide/users/<user>/ and undefined for standard projects', () => {
    const isolatedProj = makeTempDir('aide-meta-iso-')
    const standardProj = makeTempDir('aide-meta-std-')
    writeProjectIsolationFlag(isolatedProj, true)

    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })
    expect(resolveSessionMetaCachePath(isolatedProj, ctx)).toBe(ctx.sessionMetaCachePath)
    expect(resolveSessionMetaCachePath(isolatedProj)).toBe(ctx.sessionMetaCachePath)
    expect(resolveSessionMetaCachePath(standardProj)).toBeUndefined()
  })

  it('writes and prunes isolated metadata strictly in project-local cache without touching global cache', () => {
    const userData = makeTempDir('aide-meta-userdata-')
    const isolatedProj = makeTempDir('aide-meta-iso-')
    mockUserDataDir = userData
    writeProjectIsolationFlag(isolatedProj, true)
    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })

    const globalCachePath = join(userData, 'session-meta-cache.json')
    const fileA = join(isolatedProj, 'transcript-a.jsonl')
    const fileB = join(isolatedProj, 'transcript-b.jsonl')

    setCachedMeta('claude-code', fileA, 1000, 200, { title: 'Secret A' }, ctx.sessionMetaCachePath)
    setCachedMeta('claude-code', fileB, 1000, 300, { title: 'Secret B' }, ctx.sessionMetaCachePath)
    pruneCache('claude-code', new Set([fileA]), isolatedProj, ctx.sessionMetaCachePath)
    flush(ctx.sessionMetaCachePath)

    expect(existsSync(globalCachePath)).toBe(false)
    expect(existsSync(ctx.sessionMetaCachePath)).toBe(true)

    const persisted = JSON.parse(readFileSync(ctx.sessionMetaCachePath, 'utf8'))
    expect(Object.keys(persisted['claude-code'])).toEqual([fileA])

    // Reload from disk after eviction to confirm persistence
    disposeCache(ctx.sessionMetaCachePath)
    expect(getCachedMeta('claude-code', fileA, 1000, 200, ctx.sessionMetaCachePath)).toEqual({
      title: 'Secret A'
    })
    expect(getCachedMeta('claude-code', fileB, 1000, 300, ctx.sessionMetaCachePath)).toBeNull()
    expect(existsSync(globalCachePath)).toBe(false)
  })

  it('scopes codexScanner session root and prevents mixed-project cache leaks across isolated and standard scans', async () => {
    const userData = makeTempDir('aide-codex-meta-userdata-')
    const standardProj = makeTempDir('aide-codex-std-')
    const isolatedProj = makeTempDir('aide-codex-iso-')
    const hostSessionsRoot = makeTempDir('aide-codex-host-sessions-')
    mockUserDataDir = userData
    writeProjectIsolationFlag(isolatedProj, true)

    const isoCtx = resolveProjectIsolationContext(isolatedProj, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(standardProj, { isolated: false })
    const globalCachePath = join(userData, 'session-meta-cache.json')

    // Host sessions dir has both a standard-project transcript and a stray transcript referencing isolatedProj
    const hostStdFile = join(hostSessionsRoot, 'rollout-std.jsonl')
    const hostIsoRefFile = join(hostSessionsRoot, 'rollout-stray-iso.jsonl')
    writeFileSync(
      hostStdFile,
      JSON.stringify({ type: 'session_meta', payload: { id: 'std-sess-1', cwd: standardProj } }) + '\n',
      'utf8'
    )
    writeFileSync(
      hostIsoRefFile,
      JSON.stringify({ type: 'session_meta', payload: { id: 'stray-iso-1', cwd: isolatedProj } }) + '\n',
      'utf8'
    )

    // Isolated project has its own transcript strictly inside isolated-home/.codex/sessions
    const isoSessionsRoot = getCodexSessionsRoot(isoCtx)
    expect(isoSessionsRoot).toBe(join(isoCtx.homeDir, '.codex', 'sessions'))
    mkdirSync(isoSessionsRoot, { recursive: true })
    const isoFile = join(isoSessionsRoot, 'rollout-iso.jsonl')
    writeFileSync(
      isoFile,
      JSON.stringify({ type: 'session_meta', payload: { id: 'iso-sess-1', cwd: isolatedProj } }) + '\n',
      'utf8'
    )

    // 1. Isolated scan reads ONLY isolated-home/.codex/sessions and writes ONLY to isolated cache
    const isoRefs = await listCodexSessionRefs(isolatedProj, isoCtx)
    flush(isoCtx.sessionMetaCachePath)
    expect(isoRefs.map((r) => r.sessionId)).toEqual(['iso-sess-1'])
    expect(existsSync(globalCachePath)).toBe(false)
    const isoCacheRaw = readFileSync(isoCtx.sessionMetaCachePath, 'utf8')
    expect(isoCacheRaw).toContain('iso-sess-1')
    expect(isoCacheRaw).not.toContain('std-sess-1')
    expect(isoCacheRaw).not.toContain(standardProj)

    // 2. Standard scan against hostSessionsRoot NEVER persists isolatedProj's path into global cache
    const stdRefs = await listCodexSessionRefs(standardProj, stdCtx, hostSessionsRoot)
    flush()
    expect(stdRefs.map((r) => r.sessionId)).toEqual(['std-sess-1'])
    expect(existsSync(globalCachePath)).toBe(true)
    const globalCacheRaw = readFileSync(globalCachePath, 'utf8')
    expect(globalCacheRaw).toContain('std-sess-1')
    expect(globalCacheRaw).not.toContain('stray-iso-1')
    expect(globalCacheRaw).not.toContain(isolatedProj)

    disposeCache(isoCtx.sessionMetaCachePath)
    disposeCache(globalCachePath)
  })

  it('baselines existing isolated Codex transcripts and emits only genuinely new isolated sessions', async () => {
    const userData = makeTempDir('aide-codex-watch-userdata-')
    const isolatedProj = makeTempDir('aide-codex-watch-iso-')
    mockUserDataDir = userData
    writeProjectIsolationFlag(isolatedProj, true)

    const isoCtx = resolveProjectIsolationContext(isolatedProj, { isolated: true })
    const isoSessionsRoot = getCodexSessionsRoot(isoCtx)
    mkdirSync(isoSessionsRoot, { recursive: true })
    const globalCachePath = join(userData, 'session-meta-cache.json')

    // Pre-existing isolated transcript present before the watcher starts
    writeFileSync(
      join(isoSessionsRoot, 'rollout-existing.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'iso-existing-1', cwd: isolatedProj } }) + '\n',
      'utf8'
    )

    const knownIds = scanCodexSessionIdsSync(isolatedProj, isoCtx)
    expect(knownIds.has('iso-existing-1')).toBe(true)

    const discovered: string[] = []
    let resolveNewSession: ((id: string) => void) | null = null
    const newSessionPromise = new Promise<string>((resolve) => {
      resolveNewSession = resolve
    })

    const unsub = watchCodexSessions(
      isolatedProj,
      knownIds,
      (session) => {
        discovered.push(session.sessionId)
        resolveNewSession?.(session.sessionId)
      },
      isoCtx,
      { pollIntervalMs: 30, debounceMs: 15 }
    )

    try {
      // Allow initial poll cycles to run — pre-existing isolated transcript must NOT fire onNew
      await new Promise((r) => setTimeout(r, 120))
      expect(discovered).toEqual([])

      // Now write a genuinely new isolated transcript
      writeFileSync(
        join(isoSessionsRoot, 'rollout-new.jsonl'),
        JSON.stringify({ type: 'session_meta', payload: { id: 'iso-new-2', cwd: isolatedProj } }) + '\n',
        'utf8'
      )

      const firedId = await Promise.race([
        newSessionPromise,
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for new isolated Codex session')), 3000)
        )
      ])
      expect(firedId).toBe('iso-new-2')
      expect(discovered).toEqual(['iso-new-2'])
      expect(existsSync(globalCachePath)).toBe(false)
    } finally {
      unsub()
      disposeCache(isoCtx.sessionMetaCachePath)
    }
  })

  it('evictCacheWithoutFlush cancels pending debounce timer so a deleted isolated cache is never recreated', () => {
    vi.useFakeTimers()
    try {
      const dir = makeTempDir('aide-meta-evict-')
      const isoCachePath = join(dir, 'session-meta-cache.json')
      setCachedMeta('codex', join(dir, 'r1.jsonl'), 1000, 50, { sessionId: 's1', cwd: dir }, isoCachePath)

      // Timer is pending; evict without flushing before the debounce fires
      evictCacheWithoutFlush(isoCachePath)
      vi.advanceTimersByTime(5000)

      expect(existsSync(isoCachePath)).toBe(false)
      expect(getCachedMeta('codex', join(dir, 'r1.jsonl'), 1000, 50, isoCachePath)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('removeProjectEntriesFromGlobalCache scrubs matching codex cwd and claude-code project entries immediately', () => {
    const dir = makeTempDir('aide-meta-scrub-')
    const globalCachePath = join(dir, 'session-meta-cache.json')

    const targetProject = 'E:\\Projects\\SecretRepo'
    const similarProject = 'E:\\Projects\\SecretRepoTwo'
    const otherProject = 'E:\\Projects\\OtherRepo'

    // Codex entries: one matching with different casing/slashes, one prefix-similar, one other
    setCachedMeta('codex', 'C:\\Users\\Me\\.codex\\sessions\\r-target.jsonl', 1, 10, { sessionId: 'c1', cwd: 'e:/projects/secretrepo/' }, globalCachePath)
    setCachedMeta('codex', 'C:\\Users\\Me\\.codex\\sessions\\r-similar.jsonl', 1, 10, { sessionId: 'c2', cwd: similarProject }, globalCachePath)
    setCachedMeta('codex', 'C:\\Users\\Me\\.codex\\sessions\\r-other.jsonl', 1, 10, { sessionId: 'c3', cwd: otherProject }, globalCachePath)

    // Claude Code entries: encoded project dir matching case-insensitively, plus similar & other
    setCachedMeta('claude-code', 'C:\\Users\\Me\\.claude\\projects\\e--projects-secretrepo\\s1.jsonl', 1, 10, { title: 'secret' }, globalCachePath)
    setCachedMeta('claude-code', 'C:\\Users\\Me\\.claude\\projects\\E--Projects-SecretRepoTwo\\s2.jsonl', 1, 10, { title: 'similar' }, globalCachePath)
    setCachedMeta('claude-code', 'C:\\Users\\Me\\.claude\\projects\\E--Projects-OtherRepo\\s3.jsonl', 1, 10, { title: 'other' }, globalCachePath)
    flush(globalCachePath)

    const removed = removeProjectEntriesFromGlobalCache(targetProject, {
      cacheFilePath: globalCachePath,
      platform: 'win32'
    })
    expect(removed).toBe(2)

    const persisted = JSON.parse(readFileSync(globalCachePath, 'utf8'))
    expect(Object.keys(persisted.codex)).toEqual([
      'C:\\Users\\Me\\.codex\\sessions\\r-similar.jsonl',
      'C:\\Users\\Me\\.codex\\sessions\\r-other.jsonl'
    ])
    expect(Object.keys(persisted['claude-code'])).toEqual([
      'C:\\Users\\Me\\.claude\\projects\\E--Projects-SecretRepoTwo\\s2.jsonl',
      'C:\\Users\\Me\\.claude\\projects\\E--Projects-OtherRepo\\s3.jsonl'
    ])
    disposeCache(globalCachePath)
  })

  it('propagates real write/rename persistence errors from removeProjectEntriesFromGlobalCache and keeps store dirty', () => {
    const dir = makeTempDir('aide-meta-flush-fail-')
    const globalCachePath = join(dir, 'session-meta-cache.json')
    const targetProject = 'E:\\Projects\\FailFlushRepo'
    const otherProject = 'E:\\Projects\\KeepRepo'

    setCachedMeta('codex', 'C:\\Users\\Me\\.codex\\sessions\\r-target.jsonl', 1, 10, { sessionId: 'c1', cwd: targetProject }, globalCachePath)
    setCachedMeta('codex', 'C:\\Users\\Me\\.codex\\sessions\\r-other.jsonl', 1, 10, { sessionId: 'c2', cwd: otherProject }, globalCachePath)
    flush(globalCachePath)

    // Block atomic temp-file write with a real directory at `<cache>.tmp` (triggers EISDIR on all platforms)
    const blockingTmpDir = `${globalCachePath}.tmp`
    mkdirSync(blockingTmpDir)

    expect(() =>
      removeProjectEntriesFromGlobalCache(targetProject, {
        cacheFilePath: globalCachePath,
        platform: 'win32'
      })
    ).toThrow()

    // A second consecutive scrub attempt while the write obstacle is STILL present MUST also fail
    // (even though matching entries were already deleted in memory and even after a best-effort flush)
    flush(globalCachePath)
    expect(() =>
      removeProjectEntriesFromGlobalCache(targetProject, {
        cacheFilePath: globalCachePath,
        platform: 'win32'
      })
    ).toThrow()

    // On-disk file still contains the target entry (scrub was NOT persisted)
    const onDiskAfterFail = JSON.parse(readFileSync(globalCachePath, 'utf8'))
    expect(Object.keys(onDiskAfterFail.codex)).toContain('C:\\Users\\Me\\.codex\\sessions\\r-target.jsonl')

    // Once the obstacle is cleared, the next scrub attempt succeeds and persists the scrubbed cache
    rmSync(blockingTmpDir, { recursive: true, force: true })
    expect(() =>
      removeProjectEntriesFromGlobalCache(targetProject, {
        cacheFilePath: globalCachePath,
        platform: 'win32'
      })
    ).not.toThrow()
    const onDiskAfterRetry = JSON.parse(readFileSync(globalCachePath, 'utf8'))
    expect(Object.keys(onDiskAfterRetry.codex)).toEqual(['C:\\Users\\Me\\.codex\\sessions\\r-other.jsonl'])
    disposeCache(globalCachePath)
  })
})
