import { randomUUID } from 'crypto'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { clip } from '../pipeline/events'
import { failedRun } from '../pipeline/headless/common'
import type { HeadlessResult, HeadlessRun, HeadlessRunOptions, PermissionProfile } from '../pipeline/headless'
import { pageText, validatePagination } from '../pipeline/mcp/spill'
import { readProjectIsolationFlag } from '../config/projectIsolation'
import {
  isProjectIsolationSwitching,
  PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE
} from '../config/projectIsolationSwitchState'
import { normalizePathForCompare } from '../platform'
import { assertToolAllowedInProject, ToolIsolationError, type ToolIsolationCheck } from '../pty/cliTools/isolationGuard'
import { getToolById } from '../pty/cliTools/registry'
import type { CheckModelAllowedResult } from '../models/modelAllowlist'
import type { HistoryBlock, HistoryEntry } from '../pty/cliTools/types'
import type { SubagentState, SubagentUiItem, TabSubagentsState } from '../../shared/subagentTypes'

export interface SubagentOwner {
  projectPath: string
  tabId: string
}

export interface SubagentPagingOptions {
  offset?: number
  maxChars?: number
}

export interface SubagentSnapshot {
  id: string
  cli: string
  model?: string
  permissions: PermissionProfile
  state: SubagentState
  attemptId?: string
  elapsedSec: number
  latestActivity?: string
  canMessage: boolean
  canResume: boolean
  result?: string
  truncated?: boolean
  totalChars?: number
  offset?: number
  nextOffset?: number | null
  resultPath?: string
  resultPersistError?: string
  resultOmitted?: boolean
  error?: { code: string; message: string }
}

export interface SubagentLiveness {
  id: string
  cli: string
  model?: string
  state: SubagentState
  elapsedSec: number
  latestActivity?: string
}

export interface SubagentWaitDetailedResult {
  ready: SubagentSnapshot[]
  otherFinished: SubagentSnapshot[]
  missing: string[]
  stillRunning: SubagentLiveness[]
}

interface Subagent {
  id: string
  owner: SubagentOwner
  cli: string
  model?: string
  permissions: PermissionProfile
  timeoutMs: number
  state: SubagentState
  sessionId?: string
  run?: HeadlessRun
  runDir?: string
  attemptId?: string
  resultPath?: string
  resultPersistError?: string
  fullResult?: string
  error?: { code: string; message: string }
  latestThinking?: string
  latestActivity?: string
  startedAt: number
  finishedAt?: number
  notified: boolean
  listeners: Set<() => void>
}

export interface SubagentNotificationHooks {
  /** Emit a standard MCP notification (e.g. notifications/message) to the owner tab's MCP connection. */
  notifyMcp?: (owner: SubagentOwner, method: string, params: Record<string, unknown>) => void
  /** Whether the owner tab has finished startup and can accept PTY input. */
  isTabReady?: (owner: SubagentOwner) => boolean
  /** Whether the owner tab currently has non-whitespace user draft text in its input box. */
  hasUserDraft?: (tabId: string) => boolean
  /** Inject a notification message into the owner tab's PTY. Resolves true if submitted. */
  submitToTab?: (owner: SubagentOwner, text: string) => Promise<boolean>
  /** Called whenever the UI-visible subagent state of a tab changes. */
  onUiChange?: (projectPath: string, state: TabSubagentsState) => void
}

const MAX_RUNNING_PER_TAB = 8
export const MAX_RETAINED_PER_TAB = 32
const MAX_THINKING_CHARS = 240
export const DEFAULT_SUBAGENT_RESULT_MAX_CHARS = 8000
export const MAX_SUBAGENT_RESULT_MAX_CHARS = 50_000
const MAX_SHELL_ACTIVITY_CHARS = 40

const SUBCOMMAND_CLIS = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'cargo', 'go', 'dotnet',
  'docker', 'kubectl', 'gh', 'az', 'aws', 'gcloud', 'uv', 'pip', 'poetry',
  'helm', 'terraform', 'winget', 'choco', 'brew', 'apt', 'apt-get',
  'systemctl'
])
const SCRIPT_RUNNER_CLIS = new Set(['npm', 'pnpm', 'yarn'])
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/
const SUBCOMMAND_TOKEN_RE = /^[a-z][a-z0-9-]{0,20}$/
const SCRIPT_NAME_RE = /^[a-z][a-z0-9:-]{0,20}$/

interface ShellToken {
  text: string
  quoted: boolean
}

function active(agent: Subagent): boolean {
  return agent.run !== undefined
}

function elapsedSec(agent: Subagent): number {
  return Math.max(0, Math.round(((agent.finishedAt ?? Date.now()) - agent.startedAt) / 1000))
}

function snapshot(agent: Subagent, includeResult = true, paging?: SubagentPagingOptions): SubagentSnapshot {
  const base: SubagentSnapshot = {
    id: agent.id,
    cli: agent.cli,
    model: agent.model,
    permissions: agent.permissions,
    state: agent.state,
    ...(agent.attemptId ? { attemptId: agent.attemptId } : {}),
    elapsedSec: elapsedSec(agent),
    ...(active(agent) && agent.latestActivity ? { latestActivity: agent.latestActivity } : {}),
    canMessage: agent.state === 'running' && Boolean(agent.run?.sendMessage),
    canResume: !active(agent) && Boolean(agent.sessionId),
    error: agent.error
  }

  if (includeResult && agent.fullResult !== undefined) {
    const paged = pageText(agent.fullResult, {
      offset: paging?.offset ?? 0,
      maxChars: paging?.maxChars ?? DEFAULT_SUBAGENT_RESULT_MAX_CHARS,
      minMaxChars: 1,
      maxMaxChars: MAX_SUBAGENT_RESULT_MAX_CHARS
    })
    return {
      ...base,
      result: paged.text,
      truncated: paged.truncated,
      totalChars: paged.totalChars,
      offset: paged.offset,
      nextOffset: paged.nextOffset,
      ...(agent.resultPath ? { resultPath: agent.resultPath } : {}),
      ...(agent.resultPersistError ? { resultPersistError: agent.resultPersistError } : {})
    }
  }

  return includeResult ? { ...base, result: undefined } : base
}

function uiItem(agent: Subagent): SubagentUiItem {
  return {
    id: agent.id,
    cli: agent.cli,
    model: agent.model,
    state: agent.state,
    thinking: agent.latestThinking,
    activity: agent.latestActivity,
    startedAt: agent.startedAt,
    finishedAt: agent.finishedAt,
    notified: agent.notified
  }
}

/** Extract a clean single-line snippet from a thinking block. */
export function extractThinkingSnippet(raw: string): string | undefined {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, '').replace(/\*\*/g, '').trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return undefined
  const last = lines[lines.length - 1]
  return clip(last.replace(/\s+/g, ' '), MAX_THINKING_CHARS)
}

/**
 * Split a shell command line into unquoted statements and tokens without leaking quoted arguments.
 * Handles POSIX (`\"`) and PowerShell (`` `" ``, `""`, `''`) quote escapes, and returns `null`
 * (fail-closed to `'shell'`) on ambiguous constructs such as unclosed quotes, here-strings,
 * unquoted backticks, unquoted escaped whitespace/metacharacters, grouping/array syntax,
 * or `$(...)` subexpressions.
 */
function splitShellStatements(raw: string): ShellToken[][] | null {
  const statements: ShellToken[][] = []
  let currentStatement: ShellToken[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let tokenQuoted = false
  let hasToken = false

  const pushToken = (): void => {
    if (!hasToken) return
    currentStatement.push({ text: current, quoted: tokenQuoted })
    current = ''
    tokenQuoted = false
    hasToken = false
  }

  const pushStatement = (): void => {
    pushToken()
    if (currentStatement.length > 0) {
      statements.push(currentStatement)
      currentStatement = []
    }
  }

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inSingle) {
      if (ch === '\'' && raw[i + 1] === '\'') {
        current += raw[++i]
      } else if (ch === '\'') {
        inSingle = false
      } else {
        current += ch
      }
      continue
    }
    if (inDouble) {
      if (ch === '`' && i + 1 < raw.length) {
        current += raw[++i]
      } else if (ch === '$' && raw[i + 1] === '(') {
        return null
      } else if (ch === '\\' && raw[i + 1] === '"') {
        current += raw[++i]
      } else if (ch === '"' && raw[i + 1] === '"') {
        current += raw[++i]
      } else if (ch === '"') {
        inDouble = false
      } else {
        current += ch
      }
      continue
    }

    if (ch === '`' || ch === '(' || ch === ')' || ch === '{' || ch === '}') return null
    if (ch === '\\' && (i + 1 >= raw.length || /[\s;|&<>'"(){}\\\n\r]/.test(raw[i + 1]))) return null
    if (ch === '^' && (i + 1 >= raw.length || /[\s;|&<>'"(){}^\n\r]/.test(raw[i + 1]))) return null
    if (ch === '$' && raw[i + 1] === '(') return null
    if (ch === '@' && (raw[i + 1] === '"' || raw[i + 1] === '\'')) return null

    if (ch === '\'') {
      inSingle = true
      tokenQuoted = true
      hasToken = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      tokenQuoted = true
      hasToken = true
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushStatement()
      continue
    }
    if (ch === '|') {
      if (raw[i + 1] === '|') i++
      pushStatement()
      continue
    }
    if (ch === '&' && raw[i + 1] === '&') {
      i++
      pushStatement()
      continue
    }
    if (ch === '>' || ch === '<') {
      // Stop collecting tokens after redirections within this statement.
      pushStatement()
      // Skip until next statement separator.
      while (i + 1 < raw.length && raw[i + 1] !== ';' && raw[i + 1] !== '\n' && raw[i + 1] !== '\r' && raw[i + 1] !== '|') {
        if (raw[i + 1] === '&' && raw[i + 2] === '&') break
        i++
      }
      continue
    }
    if (/\s/.test(ch)) {
      pushToken()
      continue
    }
    current += ch
    hasToken = true
  }
  if (inSingle || inDouble) return null
  pushStatement()
  return statements
}

/**
 * Redact shell command arguments so only the executable (and a safe subcommand
 * for known subcommand CLIs, capped at 40 chars) is exposed in liveness activity.
 */
export function redactShellCommand(raw: string): string {
  const statements = splitShellStatements(raw)
  if (!statements) return 'shell'
  for (const tokens of statements) {
    let idx = 0
    // Skip PowerShell call operator (&) or dot-sourcing (.)
    while (idx < tokens.length && !tokens[idx].quoted && (tokens[idx].text === '&' || tokens[idx].text === '.')) {
      idx++
    }
    if (idx >= tokens.length) continue

    // Skip PowerShell variable assignments / expressions like `$env:TOKEN='a/b'` regardless of quoting
    if (tokens[idx].text.startsWith('$')) continue

    // Skip leading Unix env assignments (`KEY=VALUE ...` or `KEY="quoted/value" ...`) regardless of quoting
    while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx].text)) {
      idx++
    }
    if (idx >= tokens.length) continue

    // Skip `env` wrapper when followed by assignments and/or another command
    if (!tokens[idx].quoted && tokens[idx].text.toLowerCase() === 'env' && idx + 1 < tokens.length) {
      let nextIdx = idx + 1
      while (nextIdx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[nextIdx].text)) {
        nextIdx++
      }
      if (nextIdx < tokens.length) idx = nextIdx
    }

    const rawExec = tokens[idx].text.trim()
    if (!rawExec || rawExec.startsWith('$') || rawExec.includes('=') || rawExec.includes('://') || rawExec.includes('@')) continue
    const segments = rawExec.split(/[\\/]/).filter(Boolean)
    const basename = (segments[segments.length - 1] ?? rawExec).replace(/\.(exe|cmd|bat|com)$/i, '')
    if (!basename || /[=@$\s]/.test(basename)) continue

    const parts = [basename]
    const lower = basename.toLowerCase()
    if (SUBCOMMAND_CLIS.has(lower)) {
      const sub = tokens[idx + 1]
      if (sub && !sub.quoted && SUBCOMMAND_TOKEN_RE.test(sub.text)) {
        parts.push(sub.text)
        if (SCRIPT_RUNNER_CLIS.has(lower) && sub.text === 'run') {
          const script = tokens[idx + 2]
          if (script && !script.quoted && SCRIPT_NAME_RE.test(script.text)) {
            parts.push(script.text)
          }
        }
      }
    }
    const summary = parts.join(' ')
    return summary.length <= MAX_SHELL_ACTIVITY_CHARS
      ? summary
      : `${summary.slice(0, MAX_SHELL_ACTIVITY_CHARS - 1)}…`
  }
  return 'shell'
}

export function describeToolBlock(block: Extract<HistoryBlock, { type: 'tool_use' }>): string {
  const view = block.view
  if (view) {
    switch (view.kind) {
      case 'read': return `Read ${view.path}`
      case 'edit': return `Edit ${view.path}`
      case 'write': return `Write ${view.path}`
      case 'patch': return `Patch ${view.paths[0] ?? 'files'}`
      case 'shell': return `Run: ${redactShellCommand(view.command)}`
      case 'search': return `Search: ${clip(view.pattern, 80)}`
      case 'script': return view.summary ? clip(view.summary, 120) : `Script (${view.language})`
    }
  }
  return `Tool: ${block.name}`
}

export function formatSubagentCompletionMessage(finished: ReadonlyArray<Pick<Subagent, 'id' | 'cli' | 'model' | 'state' | 'error'>>): string {
  const lines = ['[AIDE subagent update] The following subagent(s) finished:']
  for (const agent of finished) {
    const label = agent.model ? `${agent.cli} / ${agent.model}` : agent.cli
    const detail = agent.error?.message ? `${agent.state}: ${clip(agent.error.message, 160)}` : agent.state
    lines.push(`- ${agent.id} (${label}): ${detail}`)
  }
  lines.push('Call subagent_status(id) to read the full result.')
  return lines.join('\n')
}

type RunOptions = Omit<HeadlessRunOptions, 'env'>

function defaultCheckCliAllowed(projectPath: string, cli: string): ToolIsolationCheck {
  const tool = getToolById(cli)
  if (!tool) return { allowed: true }
  return assertToolAllowedInProject(tool, readProjectIsolationFlag(projectPath))
}

export class SubagentService {
  private readonly agents = new Map<string, Subagent>()
  private readonly deliveringTabs = new Set<string>()
  private readonly waitingTabs = new Map<string, number>()
  private hooks: SubagentNotificationHooks = {}
  private readonly checkCliAllowed: (projectPath: string, cli: string) => ToolIsolationCheck
  private readonly checkModelAllowed?: (cli: string, model: string | undefined) => CheckModelAllowedResult

  constructor(
    private readonly runRoot: (projectPath: string) => string,
    private readonly start: (cli: string, options: RunOptions) => HeadlessRun,
    private readonly reportError: (error: unknown, id: string) => void,
    checkCliAllowed?: (projectPath: string, cli: string) => ToolIsolationCheck,
    checkModelAllowed?: (cli: string, model: string | undefined) => CheckModelAllowedResult
  ) {
    this.checkCliAllowed = checkCliAllowed ?? defaultCheckCliAllowed
    this.checkModelAllowed = checkModelAllowed
  }

  setNotificationHooks(hooks: SubagentNotificationHooks): void {
    this.hooks = hooks
  }

  spawn(owner: SubagentOwner, options: { cli: string; task: string; model?: string; permissions?: PermissionProfile; timeoutMs: number }): SubagentSnapshot {
    if (isProjectIsolationSwitching(owner.projectPath)) {
      throw new Error(PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE)
    }
    const allowed = this.checkCliAllowed(owner.projectPath, options.cli)
    if (!allowed.allowed) {
      throw new ToolIsolationError(allowed.reason)
    }
    const model = options.model?.trim() || undefined
    const modelAllowed = this.checkModelAllowed?.(options.cli, model)
    if (modelAllowed && !modelAllowed.allowed) {
      throw new Error(modelAllowed.reason)
    }
    this.checkCapacity(owner)
    const owned = this.owned(owner)
    if (owned.length >= MAX_RETAINED_PER_TAB) {
      const oldestIdle = owned.find((agent) => !active(agent))
      if (oldestIdle) {
        this.agents.delete(oldestIdle.id)
        this.cleanupAgentDir(oldestIdle)
      }
    }
    const agent: Subagent = {
      id: randomUUID(), owner, cli: options.cli, model,
      permissions: options.permissions ?? 'read-only', timeoutMs: options.timeoutMs,
      state: 'running', startedAt: Date.now(), notified: false, listeners: new Set()
    }
    this.agents.set(agent.id, agent)
    this.run(agent, options.task)
    this.emitUiState(owner)
    return snapshot(agent)
  }

  status(owner: SubagentOwner): SubagentSnapshot[]
  status(owner: SubagentOwner, id: undefined, paging?: SubagentPagingOptions): SubagentSnapshot[]
  status(owner: SubagentOwner, id: string, paging?: SubagentPagingOptions): SubagentSnapshot
  status(owner: SubagentOwner, id?: string, paging?: SubagentPagingOptions): SubagentSnapshot | SubagentSnapshot[] {
    if (paging !== undefined) {
      const checked = validatePagination(paging, {
        defaultMaxChars: DEFAULT_SUBAGENT_RESULT_MAX_CHARS,
        minMaxChars: 1,
        maxMaxChars: MAX_SUBAGENT_RESULT_MAX_CHARS
      })
      if (!checked.ok) throw new Error(checked.error)
    }
    if (id === undefined) return this.owned(owner).map((agent) => snapshot(agent, false))
    const agent = this.get(owner, id)
    if (!active(agent) && !agent.notified) {
      agent.notified = true
      this.emitUiState(owner)
    }
    return snapshot(agent, true, paging)
  }

  async message(owner: SubagentOwner, id: string, message: string) {
    const agent = this.get(owner, id)
    if (agent.state !== 'running' || !agent.run?.sendMessage) {
      return {
        status: 'unavailable',
        reason: agent.state === 'running'
          ? 'This CLI adapter does not support sending a message to the active turn. The subagent was not interrupted.'
          : 'The subagent is not accepting messages. Wait for it or use subagent_resume for a follow-up.'
      }
    }
    await agent.run.sendMessage(message)
    return { status: 'accepted' }
  }

  resume(owner: SubagentOwner, id: string, task: string): SubagentSnapshot {
    if (isProjectIsolationSwitching(owner.projectPath)) {
      throw new Error(PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE)
    }
    const agent = this.get(owner, id)
    if (active(agent)) throw new Error('The subagent is still active. Use subagent_wait or subagent_message.')
    if (!agent.sessionId) throw new Error('The subagent has no session to continue.')
    const allowed = this.checkCliAllowed(owner.projectPath, agent.cli)
    if (!allowed.allowed) throw new ToolIsolationError(allowed.reason)
    const modelAllowed = this.checkModelAllowed?.(agent.cli, agent.model)
    if (modelAllowed && !modelAllowed.allowed) throw new Error(modelAllowed.reason)
    this.checkCapacity(owner)
    this.run(agent, task)
    this.emitUiState(owner)
    return snapshot(agent, false)
  }

  stop(owner: SubagentOwner, id: string): SubagentSnapshot {
    const agent = this.get(owner, id)
    if (agent.run && agent.state !== 'stopping') {
      agent.state = 'stopping'
      this.emitUiState(owner)
      void agent.run.cancel().catch((error) => this.reportError(error, agent.id))
    }
    return snapshot(agent, false)
  }

  async wait(owner: SubagentOwner, ids: string[], timeoutMs: number, signal?: AbortSignal): Promise<SubagentSnapshot[]> {
    const { ready } = await this.waitDetailed(owner, ids, timeoutMs, signal)
    return ready
  }

  /** Wait for any of `ids` to finish, and also collect any other finished-but-unnotified
   *  subagents in the same tab so the caller learns about them without a PTY injection. */
  async waitDetailed(owner: SubagentOwner, ids: string[], timeoutMs: number, signal?: AbortSignal): Promise<SubagentWaitDetailedResult> {
    const uniqueIds = [...new Set(ids)]
    const idSet = new Set(uniqueIds)
    const agents: Subagent[] = []
    const missing: string[] = []
    for (const id of uniqueIds) {
      const agent = this.agents.get(id)
      if (agent && this.belongsTo(agent, owner)) agents.push(agent)
      else missing.push(id)
    }
    if (agents.length === 0) {
      throw new Error(missing.length === 1 ? 'No subagent with that id in this tab.' : 'None of the requested subagent ids exist in this tab.')
    }
    const ready = () => agents.filter((agent) => !active(agent))
    this.waitingTabs.set(owner.tabId, (this.waitingTabs.get(owner.tabId) ?? 0) + 1)
    try {
      if (!ready().length && !signal?.aborted) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', finish)
            for (const agent of agents) agent.listeners.delete(finish)
            resolve()
          }
          const timer = setTimeout(finish, timeoutMs)
          signal?.addEventListener('abort', finish, { once: true })
          for (const agent of agents) agent.listeners.add(finish)
        })
      }
      const done = ready()
      const stillRunning: SubagentLiveness[] = agents
        .filter(active)
        .map((agent) => ({
          id: agent.id,
          cli: agent.cli,
          ...(agent.model ? { model: agent.model } : {}),
          state: agent.state,
          elapsedSec: elapsedSec(agent),
          ...(agent.latestActivity ? { latestActivity: agent.latestActivity } : {})
        }))
      const otherFinished = this.owned(owner).filter(
        (agent) => !active(agent) && !agent.notified && !idSet.has(agent.id)
      )
      let changed = false
      for (const agent of [...done, ...otherFinished]) {
        if (!agent.notified) {
          agent.notified = true
          changed = true
        }
      }
      if (changed) this.emitUiState(owner)
      return {
        ready: done.map((agent) => snapshot(agent)),
        otherFinished: otherFinished.map((agent) => snapshot(agent, false)),
        missing,
        stillRunning
      }
    } finally {
      const remaining = (this.waitingTabs.get(owner.tabId) ?? 1) - 1
      if (remaining <= 0) this.waitingTabs.delete(owner.tabId)
      else this.waitingTabs.set(owner.tabId, remaining)
      if (remaining <= 0) {
        const unnotified = this.owned(owner).filter((a) => !active(a) && !a.notified)
        if (unnotified.length > 0) void this.tryNotifyTab(owner)
      }
    }
  }

  /** Restore finished subagents back to unnotified state if their completion could not be delivered. */
  requeueUnnotified(owner: SubagentOwner, ids: string[]): void {
    let changed = false
    for (const id of ids) {
      const agent = this.agents.get(id)
      if (!agent || !this.belongsTo(agent, owner) || active(agent) || !agent.notified) continue
      agent.notified = false
      changed = true
    }
    if (!changed) return
    this.emitUiState(owner)
    if ((this.waitingTabs.get(owner.tabId) ?? 0) <= 0) {
      void this.tryNotifyTab(owner)
    }
  }

  /** Whether any headless subagent owned by `projectPath` is currently active. */
  hasActiveSubagents(projectPath: string, platform: NodeJS.Platform = process.platform): boolean {
    if (!projectPath) return false
    const target = normalizePathForCompare(projectPath, platform)
    for (const agent of this.agents.values()) {
      if (active(agent) && normalizePathForCompare(agent.owner.projectPath, platform) === target) {
        return true
      }
    }
    return false
  }

  /** Return UI-visible state for a specific tab, or all tabs in a project. */
  getTabUiState(projectPath: string, tabId: string): TabSubagentsState {
    const owned = this.owned({ projectPath, tabId })
    const running = owned.filter(active).map(uiItem)
    const pendingFinished = owned.filter((agent) => !active(agent) && !agent.notified).map(uiItem)
    const notificationBlockedByDraft = pendingFinished.length > 0 && Boolean(this.hooks.hasUserDraft?.(tabId))
    return { tabId, running, pendingFinished, notificationBlockedByDraft }
  }

  getProjectUiStates(projectPath: string): TabSubagentsState[] {
    const tabIds = new Set<string>()
    for (const agent of this.agents.values()) {
      if (agent.owner.projectPath === projectPath) tabIds.add(agent.owner.tabId)
    }
    const states: TabSubagentsState[] = []
    for (const tabId of tabIds) {
      const state = this.getTabUiState(projectPath, tabId)
      if (state.running.length > 0 || state.pendingFinished.length > 0) states.push(state)
    }
    return states
  }

  /** Called when a tab's input draft clears or changes, or when a tab becomes ready. */
  onTabInputChanged(tabId: string): void {
    const owner = this.findOwnerByTab(tabId)
    if (!owner) return
    const pending = this.owned(owner).filter((a) => !active(a) && !a.notified)
    if (pending.length === 0) return
    this.emitUiState(owner)
    void this.tryNotifyTab(owner)
  }

  forgetTab(tabId: string): void {
    const owner = this.findOwnerByTab(tabId)
    this.waitingTabs.delete(tabId)
    const toForget: Subagent[] = []
    for (const agent of this.agents.values()) {
      if (agent.owner.tabId !== tabId) continue
      toForget.push(agent)
    }
    for (const agent of toForget) {
      this.stop(agent.owner, agent.id)
      this.agents.delete(agent.id)
      this.cleanupAgentDir(agent)
    }
    if (owner) {
      this.hooks.onUiChange?.(owner.projectPath, {
        tabId,
        running: [],
        pendingFinished: [],
        notificationBlockedByDraft: false
      })
    }
  }

  private cleanupAgentDir(agent: Subagent): void {
    const agentRoot = join(this.runRoot(agent.owner.projectPath), agent.id)
    try {
      rmSync(agentRoot, { recursive: true, force: true })
    } catch (error) {
      this.reportError(error, agent.id)
    }
  }

  private persistResult(agent: Subagent, text: string): void {
    if (!agent.runDir) {
      agent.resultPath = undefined
      agent.resultPersistError = 'No run directory was initialized for this attempt.'
      return
    }
    const resultPath = join(agent.runDir, 'result.txt')
    try {
      writeFileSync(resultPath, text, 'utf8')
      agent.resultPath = resultPath
      agent.resultPersistError = undefined
    } catch (error) {
      agent.resultPath = undefined
      agent.resultPersistError = error instanceof Error ? error.message : String(error)
      this.reportError(error, agent.id)
    }
  }

  private findOwnerByTab(tabId: string): SubagentOwner | undefined {
    for (const agent of this.agents.values()) {
      if (agent.owner.tabId === tabId) return agent.owner
    }
    return undefined
  }

  private owned(owner: SubagentOwner): Subagent[] {
    return [...this.agents.values()].filter((agent) => this.belongsTo(agent, owner))
  }

  private belongsTo(agent: Subagent, owner: SubagentOwner): boolean {
    return agent.owner.tabId === owner.tabId && agent.owner.projectPath === owner.projectPath
  }

  private get(owner: SubagentOwner, id: string): Subagent {
    const agent = this.agents.get(id)
    if (!agent || !this.belongsTo(agent, owner)) throw new Error('No subagent with that id in this tab.')
    return agent
  }

  private checkCapacity(owner: SubagentOwner): void {
    if (this.owned(owner).filter(active).length >= MAX_RUNNING_PER_TAB) {
      throw new Error(`This tab already has ${MAX_RUNNING_PER_TAB} running subagents.`)
    }
  }

  private handleEntry(agent: Subagent, entry: HistoryEntry): void {
    let changed = false
    for (const block of entry.blocks) {
      if (block.type === 'thinking') {
        const snippet = extractThinkingSnippet(block.thinking)
        if (snippet && snippet !== agent.latestThinking) {
          agent.latestThinking = snippet
          changed = true
        }
      } else if (block.type === 'tool_use') {
        const activity = describeToolBlock(block)
        if (activity !== agent.latestActivity) {
          agent.latestActivity = activity
          changed = true
        }
      }
    }
    if (changed) this.emitUiState(agent.owner)
  }

  private run(agent: Subagent, prompt: string): void {
    const attemptId = randomUUID()
    const runDir = join(this.runRoot(agent.owner.projectPath), agent.id, attemptId)
    agent.state = 'running'
    agent.attemptId = attemptId
    agent.runDir = runDir
    agent.fullResult = undefined
    agent.resultPath = undefined
    agent.resultPersistError = undefined
    agent.error = undefined
    agent.latestThinking = undefined
    agent.latestActivity = undefined
    agent.startedAt = Date.now()
    agent.finishedAt = undefined
    agent.notified = false
    let sessionId = agent.sessionId
    let run: HeadlessRun
    try {
      mkdirSync(runDir, { recursive: true })
      run = this.start(agent.cli, {
        cwd: agent.owner.projectPath,
        runDir,
        label: `subagent:${agent.cli}:${agent.id}`,
        prompt,
        permissions: agent.permissions,
        model: agent.model,
        timeoutMs: agent.timeoutMs,
        resumeSessionId: agent.sessionId,
        onSessionId: (id) => { sessionId = id },
        // Some CLIs reserve an id before startup; wait for output before advertising resume.
        onEntry: (entry) => {
          agent.sessionId = sessionId
          this.handleEntry(agent, entry)
        }
      })
    } catch (error) {
      this.reportError(error, agent.id)
      run = failedRun('spawn_failed', error instanceof Error ? error.message : String(error))
    }
    agent.run = run
    void this.finish(agent, run)
  }

  private async finish(agent: Subagent, run: HeadlessRun): Promise<void> {
    let outcome: HeadlessResult
    try {
      outcome = await run.result
    } catch (error) {
      this.reportError(error, agent.id)
      outcome = await failedRun('failed', 'The headless adapter failed unexpectedly.').result
    }
    const forgotten = !this.agents.has(agent.id)
    const wasStopped = agent.state === 'stopping' && outcome.error?.code === 'cancelled'
    agent.run = undefined
    agent.finishedAt = Date.now()
    if (outcome.ok && outcome.sessionId) agent.sessionId = outcome.sessionId
    agent.state = wasStopped ? 'stopped' : outcome.ok ? 'completed' : 'failed'

    if (forgotten) {
      this.notify(agent)
      this.cleanupAgentDir(agent)
      return
    }

    if (!wasStopped && outcome.error) {
      agent.error = { code: outcome.error.code, message: clip(outcome.error.message, 1000) }
    }
    if (outcome.finalText) {
      agent.fullResult = outcome.finalText
      this.persistResult(agent, outcome.finalText)
    }

    // Standard MCP server-initiated notification (notifications/message)
    this.hooks.notifyMcp?.(agent.owner, 'notifications/message', {
      level: 'notice',
      logger: 'aide.subagents',
      data: {
        event: 'subagent_finished',
        id: agent.id,
        cli: agent.cli,
        ...(agent.model ? { model: agent.model } : {}),
        state: agent.state,
        ...(agent.attemptId ? { attemptId: agent.attemptId } : {}),
        ...(agent.error ? { error: agent.error } : {})
      }
    })

    const hasWaiters = agent.listeners.size > 0
    if (hasWaiters) {
      agent.notified = true
      this.notify(agent)
      this.emitUiState(agent.owner)
      return
    }

    this.notify(agent)
    this.emitUiState(agent.owner)
    void this.tryNotifyTab(agent.owner)
  }

  private async tryNotifyTab(owner: SubagentOwner): Promise<void> {
    if (!this.hooks.submitToTab) return
    if ((this.waitingTabs.get(owner.tabId) ?? 0) > 0) return
    const pending = this.owned(owner).filter((a) => !active(a) && !a.notified)
    if (pending.length === 0) return
    if (this.deliveringTabs.has(owner.tabId)) return
    if (this.hooks.isTabReady && !this.hooks.isTabReady(owner)) return
    if (this.hooks.hasUserDraft?.(owner.tabId)) {
      this.emitUiState(owner)
      return
    }

    this.deliveringTabs.add(owner.tabId)
    for (const agent of pending) agent.notified = true
    this.emitUiState(owner)

    try {
      const ok = await this.hooks.submitToTab(owner, formatSubagentCompletionMessage(pending))
      if (!ok) {
        for (const agent of pending) {
          if (this.agents.has(agent.id)) agent.notified = false
        }
        this.emitUiState(owner)
      }
    } catch (error) {
      this.reportError(error, pending[0]?.id ?? owner.tabId)
      for (const agent of pending) {
        if (this.agents.has(agent.id)) agent.notified = false
      }
      this.emitUiState(owner)
    } finally {
      this.deliveringTabs.delete(owner.tabId)
      // If more subagents finished while we were submitting, deliver them too.
      const more = this.owned(owner).filter((a) => !active(a) && !a.notified)
      if (more.length > 0 && !this.hooks.hasUserDraft?.(owner.tabId)) {
        void this.tryNotifyTab(owner)
      }
    }
  }

  private emitUiState(owner: SubagentOwner): void {
    this.hooks.onUiChange?.(owner.projectPath, this.getTabUiState(owner.projectPath, owner.tabId))
  }

  private notify(agent: Subagent): void {
    for (const listener of agent.listeners) listener()
  }
}
