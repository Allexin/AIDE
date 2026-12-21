import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { RunStore, assertSafeSegment, currentStartCommits } from './runStore'
import type { RunState } from './types'

const root = mkdtempSync(join(tmpdir(), 'aide-runstore-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A state as AIDE stored it before `startCommits` existed. */
const legacy = (extra: Record<string, unknown> = {}): RunState => ({
  runId: 'r', machineId: 'm', projectPath: '/p', actors: 2, status: 'finished', current: null, visits: {}, outputs: {}, history: [],
  escalations: [], sessions: {}, startCommit: 'abc123', result: 'success', startedAt: '', updatedAt: '', finishedAt: null, ...extra
} as unknown as RunState)

describe('currentStartCommits', () => {
  it('reads the old startCommit of a run without a stored setup as the root repo', () => {
    expect(currentStartCommits(legacy()).startCommits).toEqual({ root: 'abc123' })
    expect(currentStartCommits(legacy({ startCommit: null })).startCommits).toEqual({ root: null })
  })

  it('keys it by the first repo of a stored setup; a run without git has none', () => {
    const repos = { mode: 'git', repos: [{ id: 'web', path: 'frontend', abs: '/p/frontend' }, { id: 'api', path: 'api', abs: '/p/api' }], commits: true }
    expect(currentStartCommits(legacy({ git: repos })).startCommits).toEqual({ web: 'abc123' })
    expect(currentStartCommits(legacy({ git: { mode: 'none' }, startCommit: null })).startCommits).toEqual({})
  })

  it('leaves a current state alone', () => {
    const state = legacy({ startCommits: { web: 'x', api: null } })
    expect(currentStartCommits(state).startCommits).toEqual({ web: 'x', api: null })
  })
})

describe('RunStore.load', () => {
  it('loads a run stored before startCommits existed', () => {
    const store = new RunStore(root)
    const dir = store.dir('old-run')
    mkdirSync(dir, { recursive: true })
    const { actors: _actors, ...old } = legacy() as unknown as Record<string, unknown>
    writeFileSync(join(dir, 'state.json'), JSON.stringify(old))
    writeFileSync(join(dir, 'machine.json'), JSON.stringify({ machine: { id: 'm', name: 'M', steps: [] }, machineDir: root }))
    writeFileSync(join(dir, 'params.json'), '{}')
    const loaded = store.load('old-run')
    expect(loaded?.state.startCommit).toBe('abc123')
    expect(loaded?.state.startCommits).toEqual({ root: 'abc123' })
  })
})

describe('RunStore path containment and identifier validation', () => {
  it('rejects unsafe path segments across traversal, separators, and control characters', () => {
    for (const bad of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'foo..bar', 'run\x00id', 'run\nid', 'C:evil', 'trailing.', 'trailing ']) {
      expect(() => assertSafeSegment(bad, 'runId')).toThrow()
    }
    expect(assertSafeSegment('20261221T170721Z-code-feature', 'runId')).toBe('20261221T170721Z-code-feature')
    expect(assertSafeSegment('run.diff', 'input name')).toBe('run.diff')
  })

  it('throws on write/path builders and returns safe empty values on reads without touching external files', () => {
    const base = mkdtempSync(join(root, 'containment-'))
    const runsRoot = join(base, 'runs')
    mkdirSync(runsRoot, { recursive: true })
    // Place valid-looking JSON files outside runsRoot to prove traversal never reads them.
    writeFileSync(join(base, 'report.json'), JSON.stringify({ secret: true }))
    writeFileSync(join(base, 'state.json'), JSON.stringify(legacy()))
    writeFileSync(join(base, 'machine.json'), JSON.stringify({ machine: { id: 'm', name: 'M', steps: [] }, machineDir: base }))
    writeFileSync(join(base, 'params.json'), '{}')

    const store = new RunStore(runsRoot)
    const badIds = ['..', '../outside', 'a/b', 'a\\b', 'bad\x00id']

    for (const bad of badIds) {
      expect(() => store.dir(bad)).toThrow()
      expect(() => store.nodeRunDir(bad, 'step', 1)).toThrow()
      expect(() => store.writeOutput(bad, 'step', 1, {})).toThrow()
      expect(() => store.outputPath(bad, 'step', 1)).toThrow()
      expect(() => store.appendCheckLog(bad, 'step', 1, 'x')).toThrow()
      expect(() => store.checkLogPath(bad, 'step', 1)).toThrow()
      expect(() => store.writeReport(bad, {})).toThrow()

      expect(store.exists(bad)).toBe(false)
      expect(store.load(bad)).toBeNull()
      expect(store.readReport(bad)).toBeNull()
      expect(store.readOutput(bad, 'step', 1)).toBeUndefined()
      expect(store.readCheckLog(bad, 'step', 1)).toBe('')
      expect(store.readTranscript(bad, 'step', 1)).toEqual([])
      expect(store.readAgentInputs(bad, 'step', 1)).toEqual([])
      expect(store.lastEventId(bad)).toBe(0)
    }

    // Invalid node names and invalid visits are also rejected safely.
    expect(() => store.nodeRunDir('run-1', '../evil', 1)).toThrow()
    expect(() => store.writeOutput('run-1', 'a/b', 1, {})).toThrow()
    expect(() => store.checkLogPath('run-1', 'step', 0)).toThrow()
    expect(() => store.checkLogPath('run-1', 'step', -1)).toThrow()
    expect(() => store.checkLogPath('run-1', 'step', 1.5)).toThrow()
    expect(store.readOutput('run-1', '../evil', 1)).toBeUndefined()
    expect(store.readCheckLog('run-1', 'a\\b', 1)).toBe('')
    expect(store.readOutput('run-1', 'step', 0)).toBeUndefined()
  })

  it('rejects redirected symlink/junction run directories and subdirectories without accessing external files', () => {
    const base = mkdtempSync(join(root, 'junction-'))
    const runsRoot = join(base, 'runs')
    const outsideRun = join(base, 'outside-run')
    const outsideOutputs = join(base, 'outside-outputs')
    mkdirSync(runsRoot, { recursive: true })
    mkdirSync(outsideRun, { recursive: true })
    mkdirSync(outsideOutputs, { recursive: true })

    writeFileSync(join(outsideRun, 'report.json'), JSON.stringify({ secret: 'outside-report' }))
    writeFileSync(join(outsideRun, 'state.json'), JSON.stringify(legacy({ runId: 'linked-run' })))
    writeFileSync(join(outsideRun, 'machine.json'), JSON.stringify({ machine: { id: 'm', name: 'M', steps: [] }, machineDir: base }))
    writeFileSync(join(outsideRun, 'params.json'), '{}')
    writeFileSync(join(outsideOutputs, 'step-1.json'), JSON.stringify({ secret: 'outside-output' }))

    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(outsideRun, join(runsRoot, 'linked-run'), linkType)

    const realRunDir = join(runsRoot, 'real-run')
    mkdirSync(realRunDir, { recursive: true })
    symlinkSync(outsideOutputs, join(realRunDir, 'outputs'), linkType)

    const store = new RunStore(runsRoot)

    // Redirected run directory must be rejected for reads, writes, and listing.
    expect(() => store.dir('linked-run')).toThrow()
    expect(() => store.writeReport('linked-run', { overwritten: true })).toThrow()
    expect(store.exists('linked-run')).toBe(false)
    expect(store.load('linked-run')).toBeNull()
    expect(store.readReport('linked-run')).toBeNull()
    expect(store.list()).not.toContain('linked-run')
    expect(JSON.parse(readFileSync(join(outsideRun, 'report.json'), 'utf8'))).toEqual({ secret: 'outside-report' })

    // Redirected subdirectory inside an otherwise real run directory must also be rejected.
    expect(() => store.outputPath('real-run', 'step', 1)).toThrow()
    expect(() => store.writeOutput('real-run', 'step', 2, { leaked: true })).toThrow()
    expect(store.readOutput('real-run', 'step', 1)).toBeUndefined()
    expect(existsSync(join(outsideOutputs, 'step-2.json'))).toBe(false)
  })
})
