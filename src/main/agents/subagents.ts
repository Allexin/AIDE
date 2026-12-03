import { randomUUID } from 'crypto'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { clip } from '../pipeline/events'
import { failedRun } from '../pipeline/headless/common'
import type { HeadlessResult, HeadlessRun, HeadlessRunOptions, PermissionProfile } from '../pipeline/headless'
import type { HistoryBlock, HistoryEntry } from '../pty/cliTools/types'
import type { SubagentState, SubagentUiItem, TabSubagentsState } from '../../shared/subagentTypes'

export interface SubagentOwner {
  projectPath: string
  tabId: string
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
  result?: string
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
const MAX_RETAINED_PER_TAB = 32
const MAX_THINKING_CHARS = 240

function active(agent: Subagent): boolean {
  return agent.run !== undefined
}

function snapshot(agent: Subagent, includeResult = true) {
  return {
    id: agent.id,
    cli: agent.cli,
    model: agent.model,
    permissions: agent.permissions,
    state: agent.state,
    canMessage: agent.state === 'running' && Boolean(agent.run?.sendMessage),
    canResume: !active(agent) && Boolean(agent.sessionId),
    ...(includeResult ? { result: agent.result } : {}),
    error: agent.error
  }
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

function describeToolBlock(block: Extract<HistoryBlock, { type: 'tool_use' }>): string {
  const view = block.view
  if (view) {
    switch (view.kind) {
      case 'read': return `Read ${view.path}`
      case 'edit': return `Edit ${view.path}`
      case 'write': return `Write ${view.path}`
      case 'patch': return `Patch ${view.paths[0] ?? 'files'}`
      case 'shell': return `Run: ${clip(view.command.replace(/\s+/g, ' ').trim(), 120)}`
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
  lines.push('Call agent_status(id) to read the full result.')
  return lines.join('\n')
}

type RunOptions = Omit<HeadlessRunOptions, 'env'>

export class SubagentService {
  private readonly agents = new Map<string, Subagent>()
  private readonly deliveringTabs = new Set<string>()
  private readonly waitingTabs = new Map<string, number>()
  private hooks: SubagentNotificationHooks = {}

  constructor(
    private readonly runRoot: (projectPath: string) => string,
    private readonly start: (cli: string, options: RunOptions) => HeadlessRun,
    private readonly reportError: (error: unknown, id: string) => void
  ) {}

  setNotificationHooks(hooks: SubagentNotificationHooks): void {
    this.hooks = hooks
  }

  spawn(owner: SubagentOwner, options: { cli: string; task: string; model?: string; permissions?: PermissionProfile; timeoutMs: number }) {
    this.checkCapacity(owner)
    const owned = this.owned(owner)
    if (owned.length >= MAX_RETAINED_PER_TAB) {
      const oldestIdle = owned.find((agent) => !active(agent))
      if (oldestIdle) this.agents.delete(oldestIdle.id)
    }
    const agent: Subagent = {
      id: randomUUID(), owner, cli: options.cli, model: options.model,
      permissions: options.permissions ?? 'read-only', timeoutMs: options.timeoutMs,
      state: 'running', startedAt: Date.now(), notified: false, listeners: new Set()
    }
    this.agents.set(agent.id, agent)
    this.run(agent, options.task)
    this.emitUiState(owner)
    return snapshot(agent)
  }

  status(owner: SubagentOwner, id?: string) {
    if (id === undefined) return this.owned(owner).map((agent) => snapshot(agent, false))
    const agent = this.get(owner, id)
    if (!active(agent) && !agent.notified) {
      agent.notified = true
      this.emitUiState(owner)
    }
    return snapshot(agent)
  }

  async message(owner: SubagentOwner, id: string, message: string) {
    const agent = this.get(owner, id)
    if (agent.state !== 'running' || !agent.run?.sendMessage) {
      return {
        status: 'unavailable',
        reason: agent.state === 'running'
          ? 'This CLI adapter does not support sending a message to the active turn. The subagent was not interrupted.'
          : 'The subagent is not accepting messages. Wait for it or use agent_resume for a follow-up.'
      }
    }
    await agent.run.sendMessage(message)
    return { status: 'accepted' }
  }

  resume(owner: SubagentOwner, id: string, task: string) {
    const agent = this.get(owner, id)
    if (active(agent)) throw new Error('The subagent is still active. Use agent_wait or agent_message.')
    if (!agent.sessionId) throw new Error('The subagent has no session to continue.')
    this.checkCapacity(owner)
    this.run(agent, task)
    this.emitUiState(owner)
    return snapshot(agent, false)
  }

  stop(owner: SubagentOwner, id: string) {
    const agent = this.get(owner, id)
    if (agent.run && agent.state !== 'stopping') {
      agent.state = 'stopping'
      this.emitUiState(owner)
      void agent.run.cancel().catch((error) => this.reportError(error, agent.id))
    }
    return snapshot(agent, false)
  }

  async wait(owner: SubagentOwner, ids: string[], timeoutMs: number, signal?: AbortSignal) {
    const { ready } = await this.waitDetailed(owner, ids, timeoutMs, signal)
    return ready
  }

  /** Wait for any of `ids` to finish, and also collect any other finished-but-unnotified
   *  subagents in the same tab so the caller learns about them without a PTY injection. */
  async waitDetailed(owner: SubagentOwner, ids: string[], timeoutMs: number, signal?: AbortSignal) {
    const uniqueIds = [...new Set(ids)]
    const idSet = new Set(uniqueIds)
    const agents = uniqueIds.map((id) => this.get(owner, id))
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
        otherFinished: otherFinished.map((agent) => snapshot(agent, false))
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
    for (const agent of this.agents.values()) {
      if (agent.owner.tabId !== tabId) continue
      this.stop(agent.owner, agent.id)
      this.agents.delete(agent.id)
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
    agent.state = 'running'
    agent.result = undefined
    agent.error = undefined
    agent.latestThinking = undefined
    agent.latestActivity = undefined
    agent.startedAt = Date.now()
    agent.finishedAt = undefined
    agent.notified = false
    let sessionId = agent.sessionId
    let run: HeadlessRun
    try {
      const runDir = join(this.runRoot(agent.owner.projectPath), agent.id, randomUUID())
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
    const wasStopped = agent.state === 'stopping' && outcome.error?.code === 'cancelled'
    agent.run = undefined
    agent.finishedAt = Date.now()
    if (outcome.ok && outcome.sessionId) agent.sessionId = outcome.sessionId
    agent.state = wasStopped ? 'stopped' : outcome.ok ? 'completed' : 'failed'
    if (!wasStopped) {
      if (outcome.finalText) agent.result = clip(outcome.finalText, 8000)
      if (outcome.error) agent.error = { code: outcome.error.code, message: clip(outcome.error.message, 1000) }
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
