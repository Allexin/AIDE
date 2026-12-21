import crypto from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { readFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getProjectUserPath } from '../../config/projectUserData'
import type { LessonCandidate, PipelineNote } from '../../../shared/pipelineMemory'
import { MemoryService } from './memoryService'
import { LessonsConflictError, computeFileSha256 } from './memoryStore'

const tempDirs: string[] = []

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'aide-memory-service-'))
  tempDirs.push(root)
  const projectPath = join(root, 'project')
  const memoryDir = join(root, 'user-memory')
  mkdirSync(projectPath, { recursive: true })
  const service = new MemoryService({ memoryDir: () => memoryDir })
  const store = service.store(projectPath)
  return { projectPath, memoryDir, service, store }
}

function writeProjectFile(projectPath: string, relPath: string, content: string): string {
  const abs = join(projectPath, relPath)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content, 'utf8')
  return abs
}

function makeCandidate(overrides: Partial<LessonCandidate> = {}): LessonCandidate {
  return {
    id: 'cand-1',
    runId: 'run-100',
    machineId: 'code-feature',
    stepId: 'implement',
    title: 'Update preload interface and literal together',
    rule: 'Update both EditorAPI and editorApi in src/preload/editor.ts plus env.d.ts.',
    reason: 'Review loop caught missing literal property.',
    linkedFiles: [{ path: 'src/preload/editor.ts' }],
    steps: ['implement'],
    createdAt: '2026-12-21T10:00:00.000Z',
    status: 'pending',
    ...overrides
  }
}

function makeNote(overrides: Partial<PipelineNote> = {}): PipelineNote {
  return {
    id: 'note-1',
    runId: 'run-101',
    machineId: 'code-feature',
    summary: 'Vitest check timed out on Windows CI',
    suggestion: 'Increase check timeout to 180s.',
    evidence: 'check step timed out at 60s on visit 1.',
    createdAt: '2026-12-21T10:05:00.000Z',
    status: 'open',
    ...overrides
  }
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('MemoryService', () => {
  it('adds, updates, revalidates, and deletes lessons with live sha256 validation and usage stats', async () => {
    const { projectPath, service, store } = makeEnv()
    const fileAbs = writeProjectFile(projectPath, 'src/preload/editor.ts', 'export const v = 1\n')
    const hash1 = computeFileSha256(fileAbs)

    const changedProjects: string[] = []
    service.on('changed', (p: string) => changedProjects.push(p))

    const added = await service.apply(projectPath, [
      {
        op: 'add_lesson',
        id: 'preload-dual',
        title: 'Preload dual update',
        rule: 'Update both interface and literal.',
        machines: ['code-feature'],
        steps: ['implement'],
        linkedFiles: ['src/preload/editor.ts']
      }
    ], { actor: 'strategist' })

    expect(added.lessonsChanged).toBe(true)
    expect(added.revision).toBe(1)
    expect(added.applied).toEqual([{ op: 'add_lesson', id: 'preload-dual', status: 'added' }])
    expect(changedProjects).toEqual([projectPath])

    await store.recordUsage(['preload-dual'], 'run-50')

    const initial = await service.listLessons(projectPath)
    expect(initial.revision).toBe(1)
    expect(initial.lessons).toHaveLength(1)
    expect(initial.lessons[0].lesson.linkedFiles).toEqual([{ path: 'src/preload/editor.ts', sha256: hash1 }])
    expect(initial.lessons[0].validation.status).toBe('ok')
    expect(initial.lessons[0].usage).toMatchObject({ hits: 1, lastUsedRun: 'run-50' })

    // Modify linked file on disk -> live listLessons reports needs_review without mutating lessons.json.
    writeFileSync(fileAbs, 'export const v = 2\n', 'utf8')
    const hash2 = computeFileSha256(fileAbs)
    const stale = await service.listLessons(projectPath)
    expect(stale.lessons[0].validation.status).toBe('needs_review')
    expect(stale.lessons[0].validation.issues?.[0].kind).toBe('sha256_mismatch')
    expect(stale.revision).toBe(1)

    // Update rule only -> keeps existing stale sha256 (does not silently mask staleness).
    const updated = await service.apply(projectPath, [
      { op: 'update_lesson', id: 'preload-dual', rule: 'Update both interface and literal plus env.d.ts.', machines: null }
    ], { baseRevision: 1 })
    expect(updated.revision).toBe(2)
    const afterUpdate = await service.listLessons(projectPath)
    expect(afterUpdate.lessons[0].lesson.machines).toBeUndefined()
    expect(afterUpdate.lessons[0].validation.status).toBe('needs_review')

    // Revalidate lesson -> recomputes sha256 and flips validation back to ok.
    const revalidated = await service.apply(projectPath, [
      { op: 'revalidate_lesson', id: 'preload-dual' }
    ], { baseRevision: 2, actor: 'user' })
    expect(revalidated.revision).toBe(3)
    const afterRevalidate = await service.listLessons(projectPath)
    expect(afterRevalidate.lessons[0].validation.status).toBe('ok')
    expect(afterRevalidate.lessons[0].lesson.linkedFiles).toEqual([{ path: 'src/preload/editor.ts', sha256: hash2 }])

    // Delete lesson -> removes from lessons.json and cleans up validation.json.
    const deleted = await service.apply(projectPath, [{ op: 'delete_lesson', id: 'preload-dual' }], { baseRevision: 3 })
    expect(deleted.revision).toBe(4)
    expect((await service.listLessons(projectPath)).lessons).toEqual([])
    expect(store.readValidation()).toEqual({})
  })

  it('approves candidates with overrides and sha256 computation, and dismisses proposals without touching lessons.json', async () => {
    const { projectPath, service, store } = makeEnv()
    const fileAbs = writeProjectFile(projectPath, 'src/preload/editor.ts', 'export interface EditorAPI {}\n')
    const expectedHash = computeFileSha256(fileAbs)

    await store.appendCandidate(makeCandidate({ id: 'cand-a' }))
    await store.appendCandidate(makeCandidate({ id: 'cand-b', title: 'Dismiss me', linkedFiles: undefined }))
    await store.appendPipelineNote(makeNote({ id: 'note-a' }))

    // Dismissing candidate and note must NOT create aide/memory/lessons.json.
    const dismissRes = await service.apply(projectPath, [
      { op: 'dismiss_candidate', candidateId: 'cand-b' },
      { op: 'dismiss_note', noteId: 'note-a' }
    ])
    expect(dismissRes.lessonsChanged).toBe(false)
    expect(existsSync(store.lessonsPath())).toBe(false)

    // Only pending candidates and open notes are listed by default.
    const pendingOnly = await service.listProposals(projectPath)
    expect(pendingOnly.candidates.map((c) => c.id)).toEqual(['cand-a'])
    expect(pendingOnly.notes).toEqual([])
    const allProposals = await service.listProposals(projectPath, { includeResolved: true })
    expect(allProposals.candidates).toHaveLength(2)
    expect(allProposals.notes).toHaveLength(1)

    // Approve candidate with overrides.
    const approveRes = await service.apply(projectPath, [
      {
        op: 'approve_candidate',
        candidateId: 'cand-a',
        title: 'Preload API dual update',
        machines: ['code-feature']
      }
    ], { actor: 'strategist' })
    expect(approveRes.lessonsChanged).toBe(true)
    expect(approveRes.applied).toEqual([{ op: 'approve_candidate', id: 'preload-api-dual-update', status: 'approved' }])

    const list = await service.listLessons(projectPath)
    expect(list.lessons).toHaveLength(1)
    expect(list.lessons[0].lesson).toMatchObject({
      id: 'preload-api-dual-update',
      title: 'Preload API dual update',
      machines: ['code-feature'],
      steps: ['implement'],
      approvedBy: 'strategist',
      linkedFiles: [{ path: 'src/preload/editor.ts', sha256: expectedHash }]
    })
    expect((await service.listProposals(projectPath)).candidates).toEqual([])
  })

  it('applies batches all-or-nothing and enforces baseRevision optimistic concurrency', async () => {
    const { projectPath, service, store } = makeEnv()
    writeProjectFile(projectPath, 'src/a.ts', 'const a = 1\n')
    await store.appendCandidate(makeCandidate({ id: 'cand-1', linkedFiles: [{ path: 'src/a.ts' }] }))
    await store.appendPipelineNote(makeNote({ id: 'note-1' }))

    // Second op fails (unknown note) -> first op must NOT be persisted.
    await expect(service.apply(projectPath, [
      { op: 'approve_candidate', candidateId: 'cand-1' },
      { op: 'dismiss_note', noteId: 'does-not-exist' }
    ])).rejects.toThrow('unknown pipeline note')

    expect(existsSync(store.lessonsPath())).toBe(false)
    expect((await service.listProposals(projectPath)).candidates).toHaveLength(1)

    // Add one lesson to bump revision to 1, then fail on stale baseRevision 0.
    await service.apply(projectPath, [{ op: 'add_lesson', id: 'l1', title: 'One', rule: 'Rule one.' }])
    await expect(service.apply(projectPath, [
      { op: 'delete_lesson', id: 'l1' }
    ], { baseRevision: 0 })).rejects.toBeInstanceOf(LessonsConflictError)
    expect((await service.listLessons(projectPath)).lessons).toHaveLength(1)
  })

  it('rejects revalidation when a linked file is missing on disk', async () => {
    const { projectPath, service } = makeEnv()
    const abs = writeProjectFile(projectPath, 'src/temp.ts', 'export const x = 1\n')
    await service.apply(projectPath, [
      { op: 'add_lesson', id: 'temp-rule', title: 'Temp rule', rule: 'Keep temp.', linkedFiles: ['src/temp.ts'] }
    ])
    rmSync(abs)

    const stale = await service.listLessons(projectPath)
    expect(stale.lessons[0].validation.status).toBe('needs_review')
    expect(stale.lessons[0].validation.issues?.[0].kind).toBe('missing_file')

    await expect(service.apply(projectPath, [{ op: 'revalidate_lesson', id: 'temp-rule' }]))
      .rejects.toThrow('does not exist on disk')
  })

  it('preserves concurrent Curator appends when approving or dismissing proposals', async () => {
    const { projectPath, service, store } = makeEnv()
    writeProjectFile(projectPath, 'src/preload/editor.ts', 'export const ok = true\n')

    await store.appendCandidate(makeCandidate({ id: 'cand-approve' }))
    await store.appendCandidate(makeCandidate({ id: 'cand-dismiss', linkedFiles: undefined }))
    await store.appendPipelineNote(makeNote({ id: 'note-dismiss' }))

    // Run Strategist/UI apply calls concurrently with Curator appends.
    await Promise.all([
      service.apply(projectPath, [{ op: 'approve_candidate', candidateId: 'cand-approve' }]),
      store.appendCandidate(makeCandidate({ id: 'cand-concurrent-1', title: 'Concurrent 1', linkedFiles: undefined })),
      service.apply(projectPath, [{ op: 'dismiss_candidate', candidateId: 'cand-dismiss' }]),
      store.appendCandidate(makeCandidate({ id: 'cand-concurrent-2', title: 'Concurrent 2', linkedFiles: undefined })),
      service.apply(projectPath, [{ op: 'dismiss_note', noteId: 'note-dismiss' }]),
      store.appendPipelineNote(makeNote({ id: 'note-concurrent-1', summary: 'Concurrent note' }))
    ])

    const all = await service.listProposals(projectPath, { includeResolved: true })
    const byCandId = new Map(all.candidates.map((c) => [c.id, c.status]))
    expect(byCandId.get('cand-approve')).toBe('approved')
    expect(byCandId.get('cand-dismiss')).toBe('dismissed')
    expect(byCandId.get('cand-concurrent-1')).toBe('pending')
    expect(byCandId.get('cand-concurrent-2')).toBe('pending')

    const byNoteId = new Map(all.notes.map((n) => [n.id, n.status]))
    expect(byNoteId.get('note-dismiss')).toBe('dismissed')
    expect(byNoteId.get('note-concurrent-1')).toBe('open')

    expect((await service.listLessons(projectPath)).lessons).toHaveLength(1)
  })

  it('returns snapshot error gracefully when aide/memory/lessons.json is invalid JSON', async () => {
    const { projectPath, service, store } = makeEnv()
    mkdirSync(join(projectPath, 'aide', 'memory'), { recursive: true })
    writeFileSync(store.lessonsPath(), '{ bad json', 'utf8')
    await store.appendPipelineNote(makeNote({ id: 'note-keep' }))

    const snap = await service.snapshot(projectPath)
    expect(snap.error).toContain('not valid JSON')
    expect(snap.lessons).toEqual([])
    expect(snap.notes.map((n) => n.id)).toEqual(['note-keep'])
  })

  it('rolls back newly created lessons.json when writing candidates fails after first write', async () => {
    const { projectPath, service, store } = makeEnv()
    writeProjectFile(projectPath, 'src/preload/editor.ts', 'export const x = 1\n')
    await store.appendCandidate(makeCandidate({ id: 'cand-rb-1' }))

    const changedEvents: string[] = []
    service.on('changed', (p: string) => changedEvents.push(p))

    let sawLessonsWrittenBeforeFailure = false
    await expect(
      service.apply(
        projectPath,
        [{ op: 'approve_candidate', candidateId: 'cand-rb-1' }],
        {
          beforeWrite: (target) => {
            if (target === 'candidates') {
              sawLessonsWrittenBeforeFailure = existsSync(store.lessonsPath())
              throw new Error('injected candidates write failure')
            }
          }
        }
      )
    ).rejects.toThrow('injected candidates write failure')

    expect(sawLessonsWrittenBeforeFailure).toBe(true)
    expect(existsSync(store.lessonsPath())).toBe(false)
    expect(existsSync(join(projectPath, 'aide', 'memory'))).toBe(false)
    expect((await service.listProposals(projectPath)).candidates.map((c) => `${c.id}:${c.status}`)).toEqual(['cand-rb-1:pending'])
    expect(existsSync(store.validationPath())).toBe(false)
    expect(changedEvents).toEqual([])
  })

  it('prevents concurrent evaluateLessonsForRun and MCP/UI reads from observing a rolled-back approval', async () => {
    const { projectPath, service, store } = makeEnv()
    writeProjectFile(projectPath, 'src/preload/editor.ts', 'export const x = 1\n')
    await service.apply(projectPath, [
      { op: 'add_lesson', id: 'existing-ok', title: 'Existing lesson', rule: 'Keep existing.', linkedFiles: ['src/preload/editor.ts'] }
    ])
    await store.appendCandidate(makeCandidate({ id: 'cand-race', title: 'Rolled back approval' }))

    let evalPromise: ReturnType<typeof store.evaluateLessonsForRun> | null = null
    let snapshotPromise: ReturnType<typeof service.snapshot> | null = null
    let listPromise: ReturnType<typeof service.listLessons> | null = null
    let evalSettled = false
    let snapshotSettled = false
    let listSettled = false
    let sawUncommittedOnDisk = false

    await expect(
      service.apply(
        projectPath,
        [{ op: 'approve_candidate', candidateId: 'cand-race', lessonId: 'uncommitted-lesson' }],
        {
          baseRevision: 1,
          beforeWrite: async (target) => {
            if (target !== 'candidates') return
            // First write (lessons.json) has already landed on disk with the uncommitted approval.
            const rawOnDisk = JSON.parse(readFileSync(store.lessonsPath(), 'utf8')) as { lessons: Array<{ id: string }> }
            sawUncommittedOnDisk = rawOnDisk.lessons.some((l) => l.id === 'uncommitted-lesson')

            let resolveEvalContended!: () => void
            let resolveSnapContended!: () => void
            let resolveListContended!: () => void
            const evalContended = new Promise<void>((r) => { resolveEvalContended = r })
            const snapContended = new Promise<void>((r) => { resolveSnapContended = r })
            const listContended = new Promise<void>((r) => { resolveListContended = r })

            evalPromise = store
              .evaluateLessonsForRun('code-feature', undefined, { onContended: () => resolveEvalContended() })
              .finally(() => { evalSettled = true })
            snapshotPromise = service
              .snapshot(projectPath, { lockOptions: { onContended: () => resolveSnapContended() } })
              .finally(() => { snapshotSettled = true })
            listPromise = service
              .listLessons(projectPath, { lockOptions: { onContended: () => resolveListContended() } })
              .finally(() => { listSettled = true })

            // Wait on explicit contention events (no timers) proving all three readers attempted to read
            // while lessons.json contained the uncommitted approval and blocked on the lock.
            await Promise.all([evalContended, snapContended, listContended])
            expect(evalSettled).toBe(false)
            expect(snapshotSettled).toBe(false)
            expect(listSettled).toBe(false)

            throw new Error('simulated EBUSY failure on candidates write')
          }
        }
      )
    ).rejects.toThrow('simulated EBUSY failure on candidates write')

    expect(sawUncommittedOnDisk).toBe(true)
    const [evalRes, snapRes, listRes] = await Promise.all([evalPromise!, snapshotPromise!, listPromise!])

    // None of the concurrent readers ever observed the failed/rolled-back approval.
    expect(evalRes.snapshot.lessons.map((l) => l.id)).toEqual(['existing-ok'])
    expect(snapRes.revision).toBe(1)
    expect(snapRes.lessons.map((l) => l.lesson.id)).toEqual(['existing-ok'])
    expect(snapRes.candidates.map((c) => `${c.id}:${c.status}`)).toEqual(['cand-race:pending'])
    expect(listRes.revision).toBe(1)
    expect(listRes.lessons.map((l) => l.lesson.id)).toEqual(['existing-ok'])
  })

  it('rolls back lessons, candidates, and notes byte-for-byte when a later write fails', async () => {
    const { projectPath, service, store } = makeEnv()
    writeProjectFile(projectPath, 'src/preload/editor.ts', 'export const x = 1\n')

    await service.apply(projectPath, [
      { op: 'add_lesson', id: 'orig', title: 'Original', rule: 'Original rule.', linkedFiles: ['src/preload/editor.ts'] }
    ])
    await store.appendCandidate(makeCandidate({ id: 'cand-rb-2' }))
    await store.appendPipelineNote(makeNote({ id: 'note-rb-2' }))

    const lessonsBefore = readFileSync(store.lessonsPath(), 'utf8')
    const candidatesBefore = readFileSync(store.candidatesPath(), 'utf8')
    const notesBefore = readFileSync(store.pipelineNotesPath(), 'utf8')
    const validationBefore = readFileSync(store.validationPath(), 'utf8')

    let sawAllThreeMutatedBeforeFailure = false
    await expect(
      service.apply(
        projectPath,
        [
          { op: 'approve_candidate', candidateId: 'cand-rb-2', lessonId: 'promoted' },
          { op: 'dismiss_note', noteId: 'note-rb-2' }
        ],
        {
          baseRevision: 1,
          beforeWrite: (target) => {
            if (target === 'validation') {
              sawAllThreeMutatedBeforeFailure =
                readFileSync(store.lessonsPath(), 'utf8') !== lessonsBefore &&
                readFileSync(store.candidatesPath(), 'utf8') !== candidatesBefore &&
                readFileSync(store.pipelineNotesPath(), 'utf8') !== notesBefore
              throw new Error('injected validation write failure')
            }
          }
        }
      )
    ).rejects.toThrow('injected validation write failure')

    expect(sawAllThreeMutatedBeforeFailure).toBe(true)
    expect(readFileSync(store.lessonsPath(), 'utf8')).toBe(lessonsBefore)
    expect(readFileSync(store.candidatesPath(), 'utf8')).toBe(candidatesBefore)
    expect(readFileSync(store.pipelineNotesPath(), 'utf8')).toBe(notesBefore)
    expect(readFileSync(store.validationPath(), 'utf8')).toBe(validationBefore)
  })

  it('rejects ambiguous mutations on duplicate lesson IDs while allowing unique lessons to be mutated', async () => {
    const { projectPath, service, store } = makeEnv()
    mkdirSync(join(projectPath, 'aide', 'memory'), { recursive: true })
    writeFileSync(
      store.lessonsPath(),
      JSON.stringify(
        {
          version: 1,
          revision: 3,
          lessons: [
            {
              id: 'dup-id',
              title: 'Valid original',
              rule: 'Keep this original rule.',
              createdAt: '2026-12-21T10:00:00.000Z',
              updatedAt: '2026-12-21T10:00:00.000Z'
            },
            {
              id: ' dup-id ',
              title: 'Duplicate entry',
              rule: 'Accidental hand-edited duplicate.',
              createdAt: '2026-12-21T11:00:00.000Z',
              updatedAt: '2026-12-21T11:00:00.000Z'
            },
            {
              id: 'unique-id',
              title: 'Unique lesson',
              rule: 'Safe to update.',
              createdAt: '2026-12-21T12:00:00.000Z',
              updatedAt: '2026-12-21T12:00:00.000Z'
            }
          ]
        },
        null,
        2
      ) + '\n',
      'utf8'
    )

    const listed = await service.listLessons(projectPath)
    expect(listed.lessons).toHaveLength(3)
    expect(listed.lessons[0].validation.status).toBe('ok')
    expect(listed.lessons[1].validation.status).toBe('needs_review')
    expect(listed.lessons[1].validation.reason).toContain('Duplicate lesson id "dup-id"')

    // All three mutating operations on the duplicated id must be rejected without touching the original.
    await expect(service.apply(projectPath, [{ op: 'delete_lesson', id: 'dup-id' }])).rejects.toThrow('ambiguous lesson id "dup-id"')
    await expect(service.apply(projectPath, [{ op: 'update_lesson', id: 'dup-id', title: 'Changed' }])).rejects.toThrow('ambiguous lesson id "dup-id"')
    await expect(service.apply(projectPath, [{ op: 'revalidate_lesson', id: 'dup-id' }])).rejects.toThrow('ambiguous lesson id "dup-id"')

    const afterRejected = store.readLessons()
    expect(afterRejected.lessons).toHaveLength(3)
    expect(afterRejected.lessons[0].title).toBe('Valid original')

    // Mutating an unrelated unique lesson still works normally.
    const updated = await service.apply(projectPath, [{ op: 'update_lesson', id: 'unique-id', title: 'Updated unique' }])
    expect(updated.revision).toBe(4)
    expect(store.readLessons().lessons[2].title).toBe('Updated unique')
  })

  it('cachedSummary reads lightweight local files asynchronously with per-project TTL and changed-event invalidation without git, locks, or hashing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aide-memory-summary-'))
    tempDirs.push(root)
    const projectA = join(root, 'project-a')
    const projectB = join(root, 'project-b')
    const memA = join(root, 'mem-a')
    const memB = join(root, 'mem-b')
    mkdirSync(projectA, { recursive: true })
    mkdirSync(projectB, { recursive: true })

    let nowMs = 1_000_000
    let gitCalls = 0
    const service = new MemoryService({
      memoryDir: (p) => (p === projectA ? memA : memB),
      gitSetup: async () => {
        gitCalls++
        throw new Error('gitSetup must not be called by cachedSummary')
      },
      summaryTtlMs: 5_000,
      now: () => nowMs
    })

    // Missing local files return zeros without creating directories or lock files.
    expect(await service.cachedSummary(projectA)).toEqual({ pendingCandidates: 0, openNotes: 0, staleLessons: 0 })
    expect(existsSync(memA)).toBe(false)
    expect(existsSync(join(projectA, '.aide'))).toBe(false)
    expect(gitCalls).toBe(0)

    // Write local files directly (simulating Curator + validation cache) without invalidating cache yet.
    const storeA = service.store(projectA)
    await storeA.appendCandidate(makeCandidate({ id: 'c1', status: 'pending' }))
    await storeA.appendCandidate(makeCandidate({ id: 'c2', status: 'dismissed' }))
    await storeA.appendPipelineNote(makeNote({ id: 'n1', status: 'open' }))
    await storeA.appendPipelineNote(makeNote({ id: 'n2', status: 'dismissed' }))
    await storeA.writeValidation({
      l1: { status: 'needs_review', checkedAt: '2026-12-21T10:00:00.000Z', reason: 'changed' },
      l2: { status: 'ok', checkedAt: '2026-12-21T10:00:00.000Z' }
    })

    // Still within TTL -> returns cached zeros.
    nowMs += 4_999
    expect(await service.cachedSummary(projectA)).toEqual({ pendingCandidates: 0, openNotes: 0, staleLessons: 0 })

    // Project B has an independent cache entry.
    const storeB = service.store(projectB)
    await storeB.appendPipelineNote(makeNote({ id: 'nb1', status: 'open' }))
    expect(await service.cachedSummary(projectB)).toEqual({ pendingCandidates: 0, openNotes: 1, staleLessons: 0 })

    // After TTL expires -> re-reads fresh counts for project A (still zero git calls).
    nowMs += 1
    expect(await service.cachedSummary(projectA)).toEqual({ pendingCandidates: 1, openNotes: 1, staleLessons: 1 })
    expect(gitCalls).toBe(0)

    // Mutate local files and emit 'changed' -> immediate invalidation without waiting for TTL.
    await storeA.appendCandidate(makeCandidate({ id: 'c3', status: 'pending' }))
    expect(await service.cachedSummary(projectA)).toEqual({ pendingCandidates: 1, openNotes: 1, staleLessons: 1 })
    service.emit('changed', projectA)
    expect(await service.cachedSummary(projectA)).toEqual({ pendingCandidates: 2, openNotes: 1, staleLessons: 1 })

    // Applying a dismissal via MemoryService.apply() automatically emits 'changed' and invalidates cache.
    await service.apply(projectA, [{ op: 'dismiss_candidate', candidateId: 'c1' }])
    expect(await service.cachedSummary(projectA)).toEqual({ pendingCandidates: 1, openNotes: 1, staleLessons: 1 })
    expect(gitCalls).toBe(0)
  })

  it('prevents stale in-flight async cachedSummary reads from repopulating invalidated cache entries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aide-memory-summary-race-'))
    tempDirs.push(root)
    const projectPath = join(root, 'project')
    const memDir = join(root, 'mem')
    mkdirSync(projectPath, { recursive: true })

    let resolveStarted!: () => void
    const firstReadStarted = new Promise<void>((resolve) => { resolveStarted = resolve })
    let releaseFirstRead!: () => void
    const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve })
    let firstReadBlocked = false
    const readFileSpy = vi.fn(async (filePath: string) => {
      if (!firstReadBlocked && filePath.endsWith('candidates.jsonl')) {
        firstReadBlocked = true
        resolveStarted()
        await firstReadGate
        return ''
      }
      return readFile(filePath, 'utf8')
    })

    const service = new MemoryService({
      memoryDir: () => memDir,
      summaryTtlMs: 60_000,
      readFile: readFileSpy
    })

    // Start first async summary read while candidates.jsonl is empty; it pauses in flight.
    const stalePromise = service.cachedSummary(projectPath)
    await firstReadStarted

    // While first read is in flight, a candidate is appended and the cache is invalidated.
    await service.store(projectPath).appendCandidate(makeCandidate({ id: 'c-new', status: 'pending' }))
    service.emit('changed', projectPath)

    // Complete the stale read first: it must NOT repopulate the invalidated cache.
    releaseFirstRead()
    expect(await stalePromise).toEqual({ pendingCandidates: 0, openNotes: 0, staleLessons: 0 })

    // Subsequent call must observe the fresh state instead of stale cached zeros.
    expect(await service.cachedSummary(projectPath)).toEqual({ pendingCandidates: 1, openNotes: 0, staleLessons: 0 })
  })

  it('cachedSummary with production getProjectUserPath resolver performs no SHA-256 hashing on cache misses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aide-memory-prod-path-'))
    tempDirs.push(root)
    const projectPath = join(root, 'project')
    mkdirSync(projectPath, { recursive: true })

    const service = new MemoryService({
      memoryDir: (p) => getProjectUserPath(p, 'memory'),
      summaryTtlMs: 5_000
    })

    await service.store(projectPath).appendCandidate(makeCandidate({ id: 'c-prod', status: 'pending' }))
    await service.store(projectPath).appendPipelineNote(makeNote({ id: 'n-prod', status: 'open' }))

    const hashSpy = vi.spyOn(crypto, 'createHash')
    try {
      const summary = await service.cachedSummary(projectPath)
      expect(summary).toEqual({ pendingCandidates: 1, openNotes: 1, staleLessons: 0 })
      expect(hashSpy).not.toHaveBeenCalled()

      // Even after invalidation (second cache miss), still zero hashing.
      service.invalidateSummary(projectPath)
      const second = await service.cachedSummary(projectPath)
      expect(second).toEqual({ pendingCandidates: 1, openNotes: 1, staleLessons: 0 })
      expect(hashSpy).not.toHaveBeenCalled()
    } finally {
      hashSpy.mockRestore()
    }
  })
})
