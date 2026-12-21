import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'fs'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import type { HistoryEntry } from '../../pty/cliTools/types'
import type { AgentInputRecord } from '../../../shared/pipelineMachine'
import { freezeLessonsSnapshot } from '../../../shared/pipelineMemory'
import type { MachineDefinition, RunState } from './types'

const UNSAFE_SEGMENT_RE = /[<>:"/\\|?*\u0000-\u001f\u007f]/

/**
 * Validate a single path segment (runId, node id, input file name).
 * Rejects empty values, `.`, `..`, embedded `..`, path separators, control chars,
 * Windows-reserved characters, and trailing dots/spaces.
 */
export function assertSafeSegment(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value === '.' ||
    value === '..' ||
    value.includes('..') ||
    UNSAFE_SEGMENT_RE.test(value) ||
    /[. ]$/.test(value)
  ) {
    throw new Error(`Invalid ${label}: "${String(value)}"`)
  }
  return value
}

function assertSafeVisit(visit: number): number {
  if (typeof visit !== 'number' || !Number.isInteger(visit) || visit < 1) {
    throw new Error(`Invalid visit: "${String(visit)}"`)
  }
  return visit
}

/**
 * On-disk layout of a run (plan §7):
 *
 * <runsRoot>/<runId>/
 *   machine.json      snapshot of the definition at start (+ machineDir)
 *   params.json
 *   state.json        written atomically after every transition
 *   events.jsonl      append-only event log
 *   nodes/<node>-<visit>/        run dir handed to the agent CLI (schema, last message)
 *   nodes/<node>-<visit>.jsonl   normalized transcript of that visit
 *   nodes/<node>-<visit>.input.jsonl  what the agent was sent, per CLI invocation
 *   outputs/<node>-<visit>.json  output of that visit (agent JSON, check exit code + log tail, commit result)
 *   checks/<node>-<visit>.log    output of a check node
 *   report.json
 */

export interface StoredMachine {
  machine: MachineDefinition
  /** Directory the machine file was loaded from (role paths are relative to it). */
  machineDir: string
}

function isLexicallyContained(resolvedRoot: string, resolvedTarget: string): boolean {
  const rel = relative(resolvedRoot, resolvedTarget)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel)
}

export class RunStore {
  private readonly resolvedRoot: string

  constructor(readonly runsRoot: string) {
    this.resolvedRoot = resolve(runsRoot)
  }

  private resolveInside(...segments: string[]): string {
    const target = resolve(this.resolvedRoot, ...segments)
    if (!isLexicallyContained(this.resolvedRoot, target)) {
      throw new Error(`Path escapes runs root: ${segments.join('/')}`)
    }
    let rootExists = false
    try {
      const rootStat = lstatSync(this.resolvedRoot)
      if (rootStat.isSymbolicLink()) {
        throw new Error(`Runs root must not be a symbolic link or junction: ${this.resolvedRoot}`)
      }
      rootExists = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    if (!rootExists) return target

    const realRoot = realpathSync(this.resolvedRoot)
    const rel = relative(this.resolvedRoot, target)
    const parts = rel.split(/[\\/]/).filter(Boolean)
    let current = this.resolvedRoot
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
        throw new Error(`Path traverses a symbolic link or junction: ${current}`)
      }
      const realCurrent = realpathSync(current)
      if (!isLexicallyContained(realRoot, realCurrent)) {
        throw new Error(`Resolved path escapes runs root: ${current}`)
      }
    }
    return target
  }

  dir(runId: string): string {
    return this.resolveInside(assertSafeSegment(runId, 'runId'))
  }

  exists(runId: string): boolean {
    try {
      return existsSync(this.dir(runId))
    } catch {
      return false
    }
  }

  create(state: RunState, stored: StoredMachine, params: Record<string, unknown>): void {
    const safeRun = assertSafeSegment(state.runId, 'runId')
    const nodesDir = this.resolveInside(safeRun, 'nodes')
    const checksDir = this.resolveInside(safeRun, 'checks')
    const machinePath = this.resolveInside(safeRun, 'machine.json')
    const paramsPath = this.resolveInside(safeRun, 'params.json')
    mkdirSync(nodesDir, { recursive: true })
    mkdirSync(checksDir, { recursive: true })
    writeFileSync(machinePath, JSON.stringify(stored, null, 2), 'utf8')
    writeFileSync(paramsPath, JSON.stringify(params, null, 2), 'utf8')
    this.saveState(state)
  }

  /** Params changed by an escalation answer. */
  writeParams(runId: string, params: Record<string, unknown>): void {
    const path = this.resolveInside(assertSafeSegment(runId, 'runId'), 'params.json')
    writeFileSync(path, JSON.stringify(params, null, 2), 'utf8')
  }

  /** Replace the machine snapshot (`pipeline_reload`). */
  writeMachine(runId: string, stored: StoredMachine): void {
    const path = this.resolveInside(assertSafeSegment(runId, 'runId'), 'machine.json')
    writeFileSync(path, JSON.stringify(stored, null, 2), 'utf8')
  }

  saveState(state: RunState): void {
    const safeRun = assertSafeSegment(state.runId, 'runId')
    const path = this.resolveInside(safeRun, 'state.json')
    const temp = this.resolveInside(safeRun, 'state.json.tmp')
    writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8')
    renameSync(temp, path)
  }

  appendEvent(runId: string, event: Record<string, unknown>): void {
    const path = this.resolveInside(assertSafeSegment(runId, 'runId'), 'events.jsonl')
    appendFileSync(path, JSON.stringify(event) + '\n', 'utf8')
  }

  /** Id of the last event logged for a run (0 when none). */
  lastEventId(runId: string): number {
    let path: string
    try {
      path = this.resolveInside(assertSafeSegment(runId, 'runId'), 'events.jsonl')
    } catch {
      return 0
    }
    if (!existsSync(path)) return 0
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i--) {
      try { return Number((JSON.parse(lines[i]) as { id?: unknown }).id) || 0 } catch { /* torn last line */ }
    }
    return 0
  }

  private nodePath(runId: string, node: string, visit: number, suffix: string = ''): string {
    const safeRun = assertSafeSegment(runId, 'runId')
    const safeNode = assertSafeSegment(node, 'node')
    const safeVisit = assertSafeVisit(visit)
    return this.resolveInside(safeRun, 'nodes', `${safeNode}-${safeVisit}${suffix}`)
  }

  nodeRunDir(runId: string, node: string, visit: number): string {
    const dir = this.nodePath(runId, node, visit)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  /** An input too large for the prompt, saved for the agent to read; returns its path. */
  writeInputFile(runId: string, node: string, visit: number, name: string, text: string): string {
    const safeRun = assertSafeSegment(runId, 'runId')
    const safeNode = assertSafeSegment(node, 'node')
    const safeVisit = assertSafeVisit(visit)
    const safeName = assertSafeSegment(name, 'input name')
    const dir = this.resolveInside(safeRun, 'nodes', `${safeNode}-${safeVisit}`, 'inputs')
    const path = this.resolveInside(safeRun, 'nodes', `${safeNode}-${safeVisit}`, 'inputs', `${safeName}.txt`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, text, 'utf8')
    return path
  }

  /** What an agent was sent, one record per CLI invocation of the visit. */
  appendAgentInput(runId: string, node: string, visit: number, input: AgentInputRecord): void {
    appendFileSync(this.nodePath(runId, node, visit, '.input.jsonl'), JSON.stringify(input) + '\n', 'utf8')
  }

  readAgentInputs(runId: string, node: string, visit: number): AgentInputRecord[] {
    let path: string
    try {
      path = this.nodePath(runId, node, visit, '.input.jsonl')
    } catch {
      return []
    }
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line) as AgentInputRecord] } catch { return [] }
    })
  }

  appendTranscript(runId: string, node: string, visit: number, entry: HistoryEntry): void {
    appendFileSync(this.nodePath(runId, node, visit, '.jsonl'), JSON.stringify(entry) + '\n', 'utf8')
  }

  readTranscript(runId: string, node: string, visit: number): HistoryEntry[] {
    let path: string
    try {
      path = this.nodePath(runId, node, visit, '.jsonl')
    } catch {
      return []
    }
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line) as HistoryEntry] } catch { return [] }
    })
  }

  outputPath(runId: string, node: string, visit: number): string {
    const safeRun = assertSafeSegment(runId, 'runId')
    const safeNode = assertSafeSegment(node, 'node')
    const safeVisit = assertSafeVisit(visit)
    return this.resolveInside(safeRun, 'outputs', `${safeNode}-${safeVisit}.json`)
  }

  writeOutput(runId: string, node: string, visit: number, output: unknown): void {
    const path = this.outputPath(runId, node, visit)
    const dir = this.resolveInside(assertSafeSegment(runId, 'runId'), 'outputs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, JSON.stringify(output ?? null, null, 2), 'utf8')
  }

  readOutput(runId: string, node: string, visit: number): unknown {
    let path: string
    try {
      path = this.outputPath(runId, node, visit)
    } catch {
      return undefined
    }
    if (!existsSync(path)) return undefined
    try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
  }

  appendCheckLog(runId: string, node: string, visit: number, text: string): void {
    appendFileSync(this.checkLogPath(runId, node, visit), text, 'utf8')
  }

  checkLogPath(runId: string, node: string, visit: number): string {
    const safeRun = assertSafeSegment(runId, 'runId')
    const safeNode = assertSafeSegment(node, 'node')
    const safeVisit = assertSafeVisit(visit)
    return this.resolveInside(safeRun, 'checks', `${safeNode}-${safeVisit}.log`)
  }

  readCheckLog(runId: string, node: string, visit: number): string {
    let path: string
    try {
      path = this.checkLogPath(runId, node, visit)
    } catch {
      return ''
    }
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  }

  writeReport(runId: string, report: unknown): void {
    writeFileSync(this.resolveInside(assertSafeSegment(runId, 'runId'), 'report.json'), JSON.stringify(report, null, 2), 'utf8')
  }

  readReport(runId: string): unknown {
    let path: string
    try {
      path = this.resolveInside(assertSafeSegment(runId, 'runId'), 'report.json')
    } catch {
      return null
    }
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
  }

  load(runId: string): { state: RunState; stored: StoredMachine; params: Record<string, unknown> } | null {
    try {
      const safeRun = assertSafeSegment(runId, 'runId')
      const statePath = this.resolveInside(safeRun, 'state.json')
      const machinePath = this.resolveInside(safeRun, 'machine.json')
      const paramsPath = this.resolveInside(safeRun, 'params.json')
      return {
        state: lockLessonsSnapshot(currentStartCommits(currentActors(JSON.parse(readFileSync(statePath, 'utf8')) as RunState))),
        stored: JSON.parse(readFileSync(machinePath, 'utf8')) as StoredMachine,
        params: JSON.parse(readFileSync(paramsPath, 'utf8')) as Record<string, unknown>
      }
    } catch {
      return null
    }
  }

  /** Run ids, newest first. */
  list(): string[] {
    try {
      const rootStat = lstatSync(this.resolvedRoot)
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return []
    } catch {
      return []
    }
    return readdirSync(this.resolvedRoot).filter((name) => {
      try {
        return existsSync(this.resolveInside(assertSafeSegment(name, 'runId'), 'state.json'))
      } catch {
        return false
      }
    }).sort().reverse()
  }
}

export function newRunId(machineId: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `${stamp}-${machineId.replace(/[^A-Za-z0-9_-]/g, '_')}`
}

/**
 * A run from before the plan's Orchestrator could answer escalations said
 * "orchestrator" for the Strategist: its escalations go to "agent" and its
 * decisions are the Strategist's.
 */
export function currentActors(state: RunState): RunState {
  if (state.actors === 2) return state
  const legacy = state as unknown as { escalations?: Array<{ to: string; answer: { by: string } | null }>; amendments?: Array<{ by: string }> }
  for (const e of legacy.escalations ?? []) {
    if (e.to === 'orchestrator') e.to = 'agent'
    if (e.answer?.by === 'orchestrator') e.answer.by = 'strategist'
  }
  for (const a of legacy.amendments ?? []) if (a.by === 'orchestrator') a.by = 'strategist'
  state.actors = 2
  return state
}

/**
 * A run stored before `startCommits` existed had only `startCommit`, the HEAD of
 * its first repo: `{ root: startCommit }` (docs/pipeline-git-modes-spec.md §6),
 * or keyed by the first repo of a stored setup; empty for a run without git.
 */
export function currentStartCommits(state: RunState): RunState {
  if (state.startCommits && typeof state.startCommits === 'object') return state
  const setup = state.git
  state.startCommit ??= null
  state.startCommits = !setup ? { root: state.startCommit }
    : setup.mode === 'git' && setup.repos.length ? { [setup.repos[0].id]: state.startCommit }
      : {}
  return state
}

/** Deep-freeze `state.lessonsSnapshot` and lock the property against reassignment. */
export function lockLessonsSnapshot(state: RunState): RunState {
  if (!state.lessonsSnapshot) return state
  const desc = Object.getOwnPropertyDescriptor(state, 'lessonsSnapshot')
  if (desc && desc.configurable === false && desc.writable === false && Object.isFrozen(state.lessonsSnapshot)) return state
  const frozen = freezeLessonsSnapshot(state.lessonsSnapshot)
  Object.defineProperty(state, 'lessonsSnapshot', {
    value: frozen,
    writable: false,
    enumerable: true,
    configurable: false
  })
  return state
}
