import { afterAll, describe, expect, it } from 'vitest'
import { spawn } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  LESSONS_SCHEMA_VERSION,
  MAX_INJECTED_CHARS,
  MAX_INJECTED_LESSONS,
  type LessonCandidate,
  type LessonsFile,
  type PipelineNote,
  type ProjectLesson
} from '../../../shared/pipelineMemory'
import type { GitSetup } from '../gitConfig'
import {
  LessonsConflictError,
  MemoryStore,
  buildLessonsSnapshot,
  computeFileSha256,
  resolveLinkedFilePath,
  validateLessonEntry
} from './memoryStore'

const root = mkdtempSync(join(tmpdir(), 'aide-memory-store-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let seq = 0
function sandbox(files: Record<string, string> = {}): { projectPath: string; userDir: string; store: MemoryStore } {
  const projectPath = join(root, `proj-${++seq}`)
  mkdirSync(projectPath, { recursive: true })
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(projectPath, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, text, 'utf8')
  }
  const userDir = join(projectPath, '.aide', 'users', 'alice', 'memory')
  return { projectPath, userDir, store: new MemoryStore(projectPath, userDir) }
}

function makeLesson(id: string, overrides: Partial<ProjectLesson> = {}): ProjectLesson {
  return {
    id,
    title: `Title ${id}`,
    rule: `Rule for ${id}`,
    createdAt: '2026-12-21T12:00:00.000Z',
    updatedAt: '2026-12-21T12:00:00.000Z',
    approvedBy: 'strategist',
    ...overrides
  }
}

interface LockHolderHandle {
  done: Promise<void>
  release: () => void
  payload: string
}

/**
 * Spawn a separate OS process that acquires `lockPath` (`flag: 'wx'`), emits `LOCKED`,
 * waits for `RELEASE` on stdin, optionally commits a lesson update, and releases the lock
 * only if its own token still matches (throwing non-zero if another process deleted its lock).
 *
 * Returns a plain object `{ done, release, payload }` (never a raw Promise) so callers
 * synchronize on lock acquisition while the child is still actively holding the lock.
 */
function spawnLockHolder(options: {
  lockPath: string
  lessonsPath?: string
  lessonId?: string
  createdAt?: number
}): Promise<LockHolderHandle> {
  const script = `
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const [lockPath, lessonsPath, lessonId, createdAtArg] = process.argv.slice(1);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const createdAt = createdAtArg ? Number(createdAtArg) : Date.now();
    const payload = JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'child-' + process.pid + '-' + Math.random().toString(36).slice(2), createdAt });
    fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
    process.stdout.write('LOCKED:' + payload + '\\n');
    const safety = setTimeout(() => process.exit(2), 10000);
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      if (!buf.includes('RELEASE')) return;
      clearTimeout(safety);
      if (lessonsPath && lessonId) {
        const cur = JSON.parse(fs.readFileSync(lessonsPath, 'utf8'));
        cur.revision = (cur.revision || 0) + 1;
        cur.lessons.push({
          id: lessonId,
          title: 'Title ' + lessonId,
          rule: 'Rule for ' + lessonId,
          createdAt: '2026-12-21T12:00:00.000Z',
          updatedAt: '2026-12-21T12:00:00.000Z'
        });
        const tmp = lessonsPath + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(cur, null, 2) + '\\n', 'utf8');
        fs.renameSync(tmp, lessonsPath);
      }
      // Verify our live lock was NOT evicted or overwritten by any contender.
      const current = fs.readFileSync(lockPath, 'utf8');
      if (current !== payload) {
        process.stderr.write('LOCK_STOLEN\\n');
        process.exit(3);
      }
      fs.unlinkSync(lockPath);
      process.exit(0);
    });
    process.stdin.resume();
  `
  return new Promise((resolveLocked, rejectLocked) => {
    const child = spawn(
      process.execPath,
      ['-e', script, options.lockPath, options.lessonsPath ?? '', options.lessonId ?? '', options.createdAt !== undefined ? String(options.createdAt) : ''],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    )
    let stderr = ''
    let stdoutBuf = ''
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    const done = new Promise<void>((resolveDone, rejectDone) => {
      child.on('exit', (code) => code === 0 ? resolveDone() : rejectDone(new Error(`holder exited ${code}: ${stderr}`)))
      child.on('error', rejectDone)
    })
    let resolved = false
    child.stdout.on('data', (chunk) => {
      stdoutBuf += String(chunk)
      const nl = stdoutBuf.indexOf('\n')
      if (!resolved && nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim()
        if (line.startsWith('LOCKED:')) {
          resolved = true
          resolveLocked({
            done,
            payload: line.slice('LOCKED:'.length),
            release: () => { child.stdin.end('RELEASE\n') }
          })
        }
      }
    })
    child.on('error', (err) => { if (!resolved) rejectLocked(err) })
    child.on('exit', (code) => { if (!resolved) rejectLocked(new Error(`holder exited early (${code}): ${stderr}`)) })
  })
}

async function createDeadPidLock(lockPath: string): Promise<string> {
  const deadScript = `
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const lockPath = process.argv[1];
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const payload = JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'dead-' + process.pid, createdAt: Date.now() });
    fs.writeFileSync(lockPath, payload, { flag: 'wx' });
    process.stdout.write(payload);
  `
  return new Promise((resolvePayload, reject) => {
    const child = spawn(process.execPath, ['-e', deadScript, lockPath], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => { out += String(c) })
    child.stderr.on('data', (c) => { err += String(c) })
    child.on('exit', (code) => code === 0 ? resolvePayload(out) : reject(new Error(`dead-lock child exited ${code}: ${err}`)))
    child.on('error', reject)
  })
}

describe('MemoryStore storage split & atomic writes (§2.1)', () => {
  it('returns empty lessons when aide/memory/lessons.json is absent without creating aide/memory/', () => {
    const { projectPath, store } = sandbox()
    expect(store.lessonsExist()).toBe(false)
    expect(store.readLessons()).toEqual({ version: LESSONS_SCHEMA_VERSION, lessons: [] })
    expect(existsSync(join(projectPath, 'aide', 'memory'))).toBe(false)
  })

  it('separates committed aide/memory/lessons.json from local .aide/users/<user>/memory/ files with atomic writes', async () => {
    const { projectPath, userDir, store } = sandbox()
    const lesson = makeLesson('preload-dual-update')
    const written = await store.writeLessons({ version: 1, lessons: [lesson] })
    expect(written.revision).toBe(1)
    expect(existsSync(join(projectPath, 'aide', 'memory', 'lessons.json'))).toBe(true)
    const lessonsBefore = readFileSync(store.lessonsPath(), 'utf8')

    // Local per-user state files live strictly in .aide/users/<user>/memory/.
    const candidate: LessonCandidate = {
      id: 'cand-1',
      runId: 'run-1',
      machineId: 'code-feature',
      stepId: 'implement',
      title: 'Candidate 1',
      rule: 'Do X',
      reason: 'Failed twice',
      createdAt: '2026-12-21T12:00:00.000Z',
      status: 'pending'
    }
    await store.appendCandidate(candidate)
    expect(store.readCandidates()).toEqual([candidate])
    await store.writeCandidates([{ ...candidate, status: 'dismissed' }])
    expect(store.readCandidates()).toEqual([{ ...candidate, status: 'dismissed' }])

    const note: PipelineNote = {
      id: 'note-1',
      runId: 'run-1',
      machineId: 'code-feature',
      summary: 'Check step timed out',
      suggestion: 'Increase timeoutMin',
      evidence: 'checks visit 1 timed out',
      createdAt: '2026-12-21T12:01:00.000Z',
      status: 'open'
    }
    await store.appendPipelineNote(note)
    expect(store.readPipelineNotes()).toEqual([note])
    await store.writePipelineNotes([{ ...note, status: 'dismissed' }])
    expect(store.readPipelineNotes()).toEqual([{ ...note, status: 'dismissed' }])

    await store.recordUsage(['preload-dual-update'], 'run-1', '2026-12-21T12:02:00.000Z')
    await store.recordUsage(['preload-dual-update'], 'run-2', '2026-12-21T12:05:00.000Z')
    expect(store.readUsage()).toEqual({
      'preload-dual-update': { hits: 2, lastUsedRun: 'run-2', lastUsedAt: '2026-12-21T12:05:00.000Z' }
    })

    await store.writeValidation({ 'preload-dual-update': { status: 'ok', checkedAt: '2026-12-21T12:02:00.000Z' } })
    expect(store.readValidation()).toEqual({ 'preload-dual-update': { status: 'ok', checkedAt: '2026-12-21T12:02:00.000Z' } })

    expect(store.hasCuratedRun('run-1')).toBe(false)
    await store.markRunCurated('run-1')
    await store.markRunCurated('run-1')
    expect(store.hasCuratedRun('run-1')).toBe(true)
    expect([...store.readCuratedRuns()]).toEqual(['run-1'])

    // Verify exact file layout and zero leftover .tmp or .lock files in either directory.
    expect(readdirSync(join(projectPath, 'aide', 'memory'))).toEqual(['lessons.json'])
    expect(readdirSync(userDir).sort()).toEqual([
      'candidates.jsonl',
      'curated-runs.json',
      'pipeline-notes.jsonl',
      'usage.json',
      'validation.json'
    ])
    // Committed lessons.json was never dirtied by local runtime updates.
    expect(readFileSync(store.lessonsPath(), 'utf8')).toBe(lessonsBefore)
  })

  it('guards committed lessons.json against stale revision and concurrent hand-edits', async () => {
    const { store } = sandbox()
    const first = await store.writeLessons({ version: 1, lessons: [makeLesson('a')] })
    expect(first.revision).toBe(1)

    const meta = store.readLessonsWithMeta()
    expect(meta.revision).toBe(1)
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/)

    // Concurrent write bumps revision to 2.
    await store.writeLessons({ version: 1, lessons: [makeLesson('a'), makeLesson('b')] }, { expectedRevision: 1 })
    await expect(
      store.writeLessons({ version: 1, lessons: [makeLesson('c')] }, { expectedRevision: 1 })
    ).rejects.toThrow(LessonsConflictError)

    // Hand-edit that does not change revision is caught by expectedSha256.
    const meta2 = store.readLessonsWithMeta()
    const handEdited: LessonsFile = { ...meta2.file, lessons: [makeLesson('hand')] }
    writeFileSync(store.lessonsPath(), JSON.stringify(handEdited, null, 2) + '\n', 'utf8')
    await expect(
      store.writeLessons({ version: 1, lessons: [makeLesson('d')] }, { expectedRevision: meta2.revision, expectedSha256: meta2.sha256 })
    ).rejects.toThrow(LessonsConflictError)

    // updateLessons checks expectedRevision and applies cleanly when current.
    const updated = await store.updateLessons((cur) => ({ ...cur, lessons: [...cur.lessons, makeLesson('e')] }), { expectedRevision: 2 })
    expect(updated.revision).toBe(3)
    expect(updated.lessons.map((l) => l.id)).toEqual(['hand', 'e'])
  })

  it('serializes genuinely overlapping cross-process writers via project lock without losing updates', async () => {
    const { store } = sandbox()
    await store.writeLessons({ version: 1, lessons: [makeLesson('base')] })

    // Case 1: Parent starts writeLessons(expectedRevision: 1) WHILE child is actively holding the lock.
    const holder1 = await spawnLockHolder({
      lockPath: store.lessonsLockPath(),
      lessonsPath: store.lessonsPath(),
      lessonId: 'child-win'
    })
    let resolveContended1!: () => void
    const contended1 = new Promise<void>((r) => { resolveContended1 = r })
    let parent1Settled = false
    const parent1 = store
      .writeLessons(
        { version: 1, lessons: [makeLesson('base'), makeLesson('parent-stale')] },
        { expectedRevision: 1, onContended: () => resolveContended1() }
      )
      .finally(() => { parent1Settled = true })

    // Wait on explicit contention event (not a timer) proving parent hit EEXIST against child's live lock.
    await contended1
    expect(parent1Settled).toBe(false)

    holder1.release()
    await expect(parent1).rejects.toThrow(LessonsConflictError)
    await holder1.done
    expect(store.readLessonsWithMeta().revision).toBe(2)
    expect(store.readLessons().lessons.map((l) => l.id)).toEqual(['base', 'child-win'])

    // Case 2: Parent starts updateLessons() WHILE child holds lock; parent merges cleanly on top of child's commit.
    const holder2 = await spawnLockHolder({
      lockPath: store.lessonsLockPath(),
      lessonsPath: store.lessonsPath(),
      lessonId: 'child-second'
    })
    let resolveContended2!: () => void
    const contended2 = new Promise<void>((r) => { resolveContended2 = r })
    let parent2Settled = false
    const parent2 = store
      .updateLessons(
        (cur) => ({ ...cur, lessons: [...cur.lessons, makeLesson('parent-merged')] }),
        { onContended: () => resolveContended2() }
      )
      .finally(() => { parent2Settled = true })

    await contended2
    expect(parent2Settled).toBe(false)

    holder2.release()
    const merged = await parent2
    await holder2.done
    expect(merged.revision).toBe(4)
    expect(merged.lessons.map((l) => l.id)).toEqual(['base', 'child-win', 'child-second', 'parent-merged'])

    // Case 3: Concurrent in-process async updates also serialize cleanly with zero lost updates.
    await Promise.all([
      store.updateLessons((cur) => ({ ...cur, lessons: [...cur.lessons, makeLesson('p-a')] })),
      store.updateLessons((cur) => ({ ...cur, lessons: [...cur.lessons, makeLesson('p-b')] })),
      store.updateLessons((cur) => ({ ...cur, lessons: [...cur.lessons, makeLesson('p-c')] }))
    ])
    expect(store.readLessonsWithMeta().revision).toBe(7)
    expect(new Set(store.readLessons().lessons.map((l) => l.id))).toEqual(
      new Set(['base', 'child-win', 'child-second', 'parent-merged', 'p-a', 'p-b', 'p-c'])
    )
    expect(existsSync(store.lessonsLockPath())).toBe(false)
  })

  it('recovers dead-PID stale locks safely under competition without ever deleting a live replacement lock', async () => {
    const { store } = sandbox()
    await store.writeLessons({ version: 1, lessons: [makeLesson('init')] })

    // Subcase A: Multiple contenders race to recover the same dead-PID lock; both updates survive.
    await createDeadPidLock(store.lessonsLockPath())
    expect(existsSync(store.lessonsLockPath())).toBe(true)
    await Promise.all([
      store.updateLessons((cur) => ({ ...cur, lessons: [...cur.lessons, makeLesson('race-1')] })),
      store.updateLessons((cur) => ({ ...cur, lessons: [...cur.lessons, makeLesson('race-2')] }))
    ])
    expect(store.readLessonsWithMeta().revision).toBe(3)
    expect(new Set(store.readLessons().lessons.map((l) => l.id))).toEqual(new Set(['init', 'race-1', 'race-2']))
    expect(existsSync(store.lessonsLockPath())).toBe(false)

    // Subcase B: Fully event-synchronized swap where swapper holds `.recover`, parent contends on the dead lock,
    // swapper replaces dead lock with a LIVE lock and emits LIVE_LOCKED, parent contends again against the LIVE lock
    // without deleting it, and only then parent signals COMMIT to swapper.
    await createDeadPidLock(store.lessonsLockPath())
    const recoverPath = `${store.lessonsLockPath()}.recover`
    const swapScript = `
      const fs = require('fs');
      const os = require('os');
      const [lockPath, recoverPath, lessonsPath] = process.argv.slice(1);
      const recoverPayload = JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'rec-' + process.pid, createdAt: Date.now() });
      fs.writeFileSync(recoverPath, recoverPayload, { flag: 'wx' });
      process.stdout.write('RECOVER_HELD\\n');
      const safety = setTimeout(() => process.exit(2), 10000);
      let livePayload = '';
      let swapped = false;
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\\n')) !== -1) {
          const cmd = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (cmd === 'SWAP' && !swapped) {
            swapped = true;
            livePayload = JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live-' + process.pid, createdAt: Date.now() });
            const preparedPath = lockPath + '.live-' + process.pid;
            fs.writeFileSync(preparedPath, livePayload, 'utf8');
            fs.renameSync(preparedPath, lockPath);
            fs.unlinkSync(recoverPath);
            process.stdout.write('LIVE_LOCKED:' + livePayload + '\\n');
          } else if (cmd === 'COMMIT' && swapped) {
            clearTimeout(safety);
            const cur = JSON.parse(fs.readFileSync(lessonsPath, 'utf8'));
            cur.revision = (cur.revision || 0) + 1;
            cur.lessons.push({ id: 'live-replacement', title: 'Live', rule: 'Rule', createdAt: '2026-12-21T12:00:00.000Z', updatedAt: '2026-12-21T12:00:00.000Z' });
            const tmp = lessonsPath + '.' + process.pid + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(cur, null, 2) + '\\n', 'utf8');
            fs.renameSync(tmp, lessonsPath);
            if (fs.readFileSync(lockPath, 'utf8') !== livePayload) {
              process.stderr.write('LIVE_REPLACEMENT_DELETED\\n');
              process.exit(3);
            }
            fs.unlinkSync(lockPath);
            process.exit(0);
          }
        }
      });
      process.stdin.resume();
    `
    const swapper = await new Promise<{
      done: Promise<void>
      swapAndWaitLive: () => Promise<string>
      commit: () => void
    }>((resolveReady, rejectReady) => {
      const child = spawn(process.execPath, ['-e', swapScript, store.lessonsLockPath(), recoverPath, store.lessonsPath()], {
        stdio: ['pipe', 'pipe', 'pipe']
      })
      let err = ''
      let outBuf = ''
      let resolveLive: ((payload: string) => void) | null = null
      child.stderr.on('data', (c) => { err += String(c) })
      const done = new Promise<void>((res, rej) => {
        child.on('exit', (code) => code === 0 ? res() : rej(new Error(`swapper exited ${code}: ${err}`)))
        child.on('error', rej)
      })
      let ready = false
      child.stdout.on('data', (c) => {
        outBuf += String(c)
        let nl: number
        while ((nl = outBuf.indexOf('\n')) !== -1) {
          const line = outBuf.slice(0, nl).trim()
          outBuf = outBuf.slice(nl + 1)
          if (!ready && line === 'RECOVER_HELD') {
            ready = true
            resolveReady({
              done,
              swapAndWaitLive: () =>
                new Promise<string>((res) => {
                  resolveLive = res
                  child.stdin.write('SWAP\n')
                }),
              commit: () => { child.stdin.end('COMMIT\n') }
            })
          } else if (line.startsWith('LIVE_LOCKED:') && resolveLive) {
            const cb = resolveLive
            resolveLive = null
            cb(line.slice('LIVE_LOCKED:'.length))
          }
        }
      })
      child.on('error', (e) => { if (!ready) rejectReady(e) })
    })

    // Step 1: Parent enters lock loop while dead lock is present and `.recover` is held; wait for explicit contention event.
    let nextContended: (() => void) | null = null
    const waitContended = (): Promise<void> => new Promise((r) => { nextContended = r })
    const firstContention = waitContended()
    let parentSettled = false
    const parentAfterSwap = store
      .updateLessons(
        (cur) => ({ ...cur, lessons: [...cur.lessons, makeLesson('after-swap')] }),
        {
          onContended: () => {
            if (nextContended) {
              const cb = nextContended
              nextContended = null
              cb()
            }
          }
        }
      )
      .finally(() => { parentSettled = true })
    await firstContention

    // Step 2: Swapper replaces dead lock with its LIVE lock and releases `.recover`, acknowledging via LIVE_LOCKED.
    const livePayload = await swapper.swapAndWaitLive()

    // Step 3: Wait for parent to contend again AFTER LIVE_LOCKED, proving parent observed the live lock and did NOT delete it.
    await waitContended()
    expect(parentSettled).toBe(false)
    expect(readFileSync(store.lessonsLockPath(), 'utf8')).toBe(livePayload)

    // Step 4: Signal swapper to commit and verify its live lock token was untouched; then parent merges on top.
    swapper.commit()
    const finalState = await parentAfterSwap
    await swapper.done
    expect(finalState.revision).toBe(5)
    expect(finalState.lessons.map((l) => l.id)).toContain('live-replacement')
    expect(finalState.lessons.map((l) => l.id)).toContain('after-swap')
    expect(existsSync(store.lessonsLockPath())).toBe(false)
    expect(existsSync(recoverPath)).toBe(false)

    // Subcase C: Fail-closed recovery — a pre-existing `.recover` lock is never unlinked by another contender.
    const deadPayload = await createDeadPidLock(store.lessonsLockPath())
    const preexistingRecover = JSON.stringify({ pid: 999999, host: 'other-or-dead', token: 'existing-recover', createdAt: 1 })
    writeFileSync(recoverPath, preexistingRecover, { flag: 'wx' })
    await expect(
      store.writeLessons({ version: 1, lessons: [makeLesson('fail-closed')] }, { lockTimeoutMs: 100 })
    ).rejects.toThrow(LessonsConflictError)
    expect(readFileSync(recoverPath, 'utf8')).toBe(preexistingRecover)
    expect(readFileSync(store.lessonsLockPath(), 'utf8')).toBe(deadPayload)
    rmSync(recoverPath, { force: true })
    rmSync(store.lessonsLockPath(), { force: true })
  })

  it('never evicts a live owner lock regardless of wall-clock age', async () => {
    const { store } = sandbox()
    await store.writeLessons({ version: 1, lessons: [makeLesson('init')] })

    // Live child holds lock with a timestamp backdated 1 hour ago.
    const holder = await spawnLockHolder({
      lockPath: store.lessonsLockPath(),
      createdAt: Date.now() - 3_600_000
    })

    await expect(
      store.writeLessons({ version: 1, lessons: [makeLesson('should-not-evict')] }, { lockTimeoutMs: 120 })
    ).rejects.toThrow(LessonsConflictError)

    // Live child's exact lock payload must still be untouched on disk.
    expect(readFileSync(store.lessonsLockPath(), 'utf8')).toBe(holder.payload)

    holder.release()
    await holder.done
    expect(store.readLessons().lessons.map((l) => l.id)).toEqual(['init'])
  })

  it('throws promptly on persistent lock-read failure instead of spinning', async () => {
    const { store } = sandbox()
    // Create a directory at the lock path: open(wx) fails with EEXIST and readFileSync fails persistently with EISDIR.
    mkdirSync(store.lessonsLockPath(), { recursive: true })

    const started = Date.now()
    await expect(
      store.writeLessons({ version: 1, lessons: [makeLesson('x')] }, { lockTimeoutMs: 5_000 })
    ).rejects.toThrow(/EISDIR|EPERM|EACCES/)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('atomically heals interrupted/torn trailing JSONL records on appendCandidate and appendPipelineNote', async () => {
    const { userDir, store } = sandbox()
    mkdirSync(userDir, { recursive: true })
    const c1: LessonCandidate = {
      id: 'cand-1',
      runId: 'run-1',
      machineId: 'code-feature',
      title: 'Candidate 1',
      rule: 'Rule 1',
      reason: 'Reason 1',
      createdAt: '2026-12-21T12:00:00.000Z',
      status: 'pending'
    }
    const c2: LessonCandidate = { ...c1, id: 'cand-2', title: 'Candidate 2' }
    // Simulate a crash mid-write leaving a truncated record without a trailing newline.
    writeFileSync(store.candidatesPath(), JSON.stringify(c1) + '\n{"id":"torn-cand","runId":"r', 'utf8')
    await store.appendCandidate(c2)
    expect(store.readCandidates()).toEqual([c1, c2])
    expect(readFileSync(store.candidatesPath(), 'utf8').endsWith('\n')).toBe(true)

    const n1: PipelineNote = {
      id: 'note-1',
      runId: 'run-1',
      machineId: 'code-feature',
      summary: 'Note 1',
      suggestion: 'Fix 1',
      evidence: 'Ev 1',
      createdAt: '2026-12-21T12:00:00.000Z',
      status: 'open'
    }
    const n2: PipelineNote = { ...n1, id: 'note-2', summary: 'Note 2' }
    writeFileSync(store.pipelineNotesPath(), JSON.stringify(n1) + '\n{"id":"torn-note', 'utf8')
    await store.appendPipelineNote(n2)
    expect(store.readPipelineNotes()).toEqual([n1, n2])
    expect(readFileSync(store.pipelineNotesPath(), 'utf8').endsWith('\n')).toBe(true)

    // No leftover temp or lock files.
    expect(readdirSync(userDir).sort()).toEqual(['candidates.jsonl', 'pipeline-notes.jsonl'])
  })

  it('preserves explicitly empty sha256 on serialization so invalid hashes are never downgraded to existence-only', async () => {
    const { store } = sandbox({ 'src/a.ts': 'a\n' })
    await store.writeLessons({
      version: 1,
      lessons: [
        makeLesson('empty-sha', {
          linkedFiles: [{ repo: 'root', path: 'src/a.ts', sha256: '' }]
        })
      ]
    })
    const disk = JSON.parse(readFileSync(store.lessonsPath(), 'utf8')) as LessonsFile
    expect(disk.lessons[0].linkedFiles?.[0].sha256).toBe('')

    const { snapshot, validation } = await store.prepareRunSnapshot('code-feature', 'run-1')
    expect(snapshot.lessons).toEqual([])
    expect(validation['empty-sha']?.status).toBe('needs_review')
    expect(validation['empty-sha']?.issues?.[0].kind).toBe('invalid_sha256')
  })

  it('throws readable errors on corrupt lessons.json', () => {
    const { store } = sandbox({ 'aide/memory/lessons.json': '{not valid json' })
    expect(() => store.readLessons()).toThrow(/not valid JSON/)

    writeFileSync(store.lessonsPath(), JSON.stringify({ version: 99, lessons: [] }), 'utf8')
    expect(() => store.readLessons()).toThrow(/unsupported "version"/)
  })
})

describe('linkedFiles validation and SHA-256 staleness (§2.2)', () => {
  it('validates file existence, SHA-256 match/mismatch, multi-repo paths, and rejects path traversal', () => {
    const { projectPath } = sandbox({
      'src/preload/editor.ts': 'export interface EditorAPI {}\n',
      'frontend/src/app.tsx': 'export const App = () => null\n',
      'src/dir/file.txt': 'nested\n'
    })
    const editorSha = computeFileSha256(join(projectPath, 'src/preload/editor.ts'))
    const appSha = computeFileSha256(join(projectPath, 'frontend/src/app.tsx'))
    const multiRepo: GitSetup = {
      mode: 'git',
      repos: [
        { id: 'root', path: '.', abs: projectPath },
        { id: 'web', path: 'frontend', abs: join(projectPath, 'frontend') }
      ],
      commits: true
    }

    // Matching sha256 (case-insensitive) passes.
    const okRes = validateLessonEntry(
      makeLesson('ok-1', {
        linkedFiles: [
          { repo: 'root', path: 'src/preload/editor.ts', sha256: editorSha.toUpperCase() },
          { repo: 'web', path: 'src/app.tsx', sha256: appSha }
        ]
      }),
      projectPath,
      multiRepo,
      '2026-12-21T12:00:00.000Z'
    )
    expect(okRes.validation).toEqual({ status: 'ok', checkedAt: '2026-12-21T12:00:00.000Z' })
    expect(okRes.lesson?.id).toBe('ok-1')

    // Existence-only check (omitted sha256) passes for existing file; empty/whitespace/malformed sha256 is rejected.
    const existOnly = validateLessonEntry(
      makeLesson('exists-only', { linkedFiles: [{ path: 'src/preload/editor.ts' }] }),
      projectPath,
      multiRepo
    )
    expect(existOnly.validation?.status).toBe('ok')

    for (const badHash of ['', '   ', 'not-a-valid-sha256']) {
      const badHashRes = validateLessonEntry(
        makeLesson('bad-hash', { linkedFiles: [{ path: 'src/preload/editor.ts', sha256: badHash }] }),
        projectPath,
        multiRepo
      )
      expect(badHashRes.lesson).toBeNull()
      expect(badHashRes.validation?.status).toBe('needs_review')
      expect(badHashRes.validation?.issues?.[0].kind).toBe('invalid_sha256')
    }

    // Modified file fails with sha256_mismatch.
    writeFileSync(join(projectPath, 'src/preload/editor.ts'), 'export interface EditorAPI { v: 2 }\n', 'utf8')
    const staleRes = validateLessonEntry(
      makeLesson('stale-1', { linkedFiles: [{ repo: 'root', path: 'src/preload/editor.ts', sha256: editorSha }] }),
      projectPath,
      multiRepo
    )
    expect(staleRes.lesson).toBeNull()
    expect(staleRes.validation?.status).toBe('needs_review')
    expect(staleRes.validation?.reason).toContain('sha256 mismatch')
    expect(staleRes.validation?.issues?.[0]).toMatchObject({
      repo: 'root',
      path: 'src/preload/editor.ts',
      kind: 'sha256_mismatch',
      expectedSha256: editorSha,
      actualSha256: computeFileSha256(join(projectPath, 'src/preload/editor.ts'))
    })

    // Missing file and directory-not-file fail with missing_file.
    const missingRes = validateLessonEntry(
      makeLesson('missing-1', { linkedFiles: [{ path: 'src/does-not-exist.ts' }, { path: 'src/dir' }] }),
      projectPath,
      multiRepo
    )
    expect(missingRes.lesson).toBeNull()
    expect(missingRes.validation?.status).toBe('needs_review')
    expect(missingRes.validation?.issues?.map((i) => i.kind)).toEqual(['missing_file', 'missing_file'])

    // Path traversal and unknown repo fail with invalid_path.
    expect(resolveLinkedFilePath(projectPath, { path: '../escape.ts' }, multiRepo).ok).toBe(false)
    expect(resolveLinkedFilePath(projectPath, { path: '/etc/passwd' }, multiRepo).ok).toBe(false)
    expect(resolveLinkedFilePath(projectPath, { repo: 'unknown', path: 'a.ts' }, multiRepo).ok).toBe(false)
    const badPathRes = validateLessonEntry(
      makeLesson('bad-path', { linkedFiles: [{ path: '../escape.ts' }] }),
      projectPath,
      multiRepo
    )
    expect(badPathRes.lesson).toBeNull()
    expect(badPathRes.validation?.status).toBe('needs_review')
    expect(badPathRes.validation?.issues?.[0].kind).toBe('invalid_path')
  })

  it('skips structurally invalid lessons and duplicate ids cleanly in prepareRunSnapshot', async () => {
    const { projectPath, store } = sandbox({ 'src/a.ts': 'a\n' })
    const aSha = computeFileSha256(join(projectPath, 'src/a.ts'))
    mkdirSync(join(projectPath, 'aide', 'memory'), { recursive: true })
    writeFileSync(
      store.lessonsPath(),
      JSON.stringify({
        version: 1,
        lessons: [
          { id: '', title: 'No id', rule: 'ignored' },
          { id: '__proto__', title: 'Proto pollution attempt', rule: 'ignored' },
          { id: 'constructor', title: 'Constructor key attempt', rule: 'ignored' },
          { id: 'no-rule', title: 'Missing rule', rule: '   ' },
          makeLesson('valid-1', { machines: ['code-feature'], linkedFiles: [{ path: 'src/a.ts', sha256: aSha }] }),
          makeLesson('valid-1', { title: 'Duplicate id should be skipped' }),
          makeLesson('stale-1', { machines: ['code-feature'], linkedFiles: [{ path: 'src/a.ts', sha256: '0'.repeat(64) }] }),
          makeLesson('other-machine', { machines: ['docs-only'] })
        ]
      }, null, 2),
      'utf8'
    )
    const rawBefore = readFileSync(store.lessonsPath(), 'utf8')

    const { snapshot, validation, invalidCount } = await store.prepareRunSnapshot('code-feature', 'run-42', undefined, {
      now: '2026-12-21T13:00:00.000Z'
    })

    expect(invalidCount).toBe(6) // empty id + __proto__ + constructor + no-rule + duplicate valid-1 + stale-1
    expect(Object.hasOwn(validation, '__proto__')).toBe(false)
    expect(Object.hasOwn(validation, 'constructor')).toBe(false)
    expect(snapshot).toEqual({
      capturedAt: '2026-12-21T13:00:00.000Z',
      totalMatched: 1,
      truncated: false,
      lessons: [{ id: 'valid-1', title: 'Title valid-1', rule: 'Rule for valid-1' }]
    })
    expect(validation['valid-1']).toEqual({ status: 'ok', checkedAt: '2026-12-21T13:00:00.000Z' })
    expect(validation['no-rule']?.status).toBe('needs_review')
    expect(validation['stale-1']?.status).toBe('needs_review')
    expect(validation['other-machine']?.status).toBe('ok')
    expect(store.readValidation()).toEqual(validation)
    expect(store.readUsage()).toEqual({
      'valid-1': { hits: 1, lastUsedRun: 'run-42', lastUsedAt: '2026-12-21T13:00:00.000Z' }
    })
    // Committed lessons.json is completely untouched.
    expect(readFileSync(store.lessonsPath(), 'utf8')).toBe(rawBefore)
  })
})

describe('buildLessonsSnapshot bounds (§2.2)', () => {
  it('enforces MAX_INJECTED_LESSONS (12) and MAX_INJECTED_CHARS (4000)', () => {
    const many = Array.from({ length: 16 }, (_, i) => makeLesson(`l-${i + 1}`))
    const cappedByCount = buildLessonsSnapshot(many, 'code-feature', { capturedAt: '2026-12-21T12:00:00.000Z' })
    expect(cappedByCount.totalMatched).toBe(16)
    expect(cappedByCount.truncated).toBe(true)
    expect(cappedByCount.lessons).toHaveLength(MAX_INJECTED_LESSONS)
    expect(cappedByCount.lessons.map((l) => l.id)).toEqual(Array.from({ length: 12 }, (_, i) => `l-${i + 1}`))

    const bigLessons = Array.from({ length: 6 }, (_, i) => makeLesson(`big-${i + 1}`, { rule: 'x'.repeat(1200) }))
    const cappedByChars = buildLessonsSnapshot(bigLessons, 'code-feature', { capturedAt: '2026-12-21T12:00:00.000Z' })
    expect(cappedByChars.totalMatched).toBe(6)
    expect(cappedByChars.truncated).toBe(true)
    expect(cappedByChars.lessons.length).toBe(3)
    const renderedLength = cappedByChars.lessons.map((l) => `- **${l.title}** (${l.id}): ${l.rule}`).join('\n').length
    expect(renderedLength).toBeLessThanOrEqual(MAX_INJECTED_CHARS)

    // Snapshot and nested arrays/items are deeply frozen against in-memory mutation.
    const withSteps = buildLessonsSnapshot([makeLesson('l-1', { steps: ['implement'] })], 'code-feature')
    expect(Object.isFrozen(withSteps)).toBe(true)
    expect(Object.isFrozen(withSteps.lessons)).toBe(true)
    expect(Object.isFrozen(withSteps.lessons[0])).toBe(true)
    expect(Object.isFrozen(withSteps.lessons[0].steps)).toBe(true)
    expect(() => { (withSteps as { truncated: boolean }).truncated = true }).toThrow(TypeError)
    expect(() => { (withSteps.lessons as unknown[]).push(withSteps.lessons[0]) }).toThrow(TypeError)
    expect(() => { (withSteps.lessons[0] as { rule: string }).rule = 'mutated' }).toThrow(TypeError)
    expect(() => { (withSteps.lessons[0].steps as string[]).push('review') }).toThrow(TypeError)
  })
})
