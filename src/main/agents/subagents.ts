import { randomUUID } from 'crypto'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { clip } from '../pipeline/events'
import { failedRun } from '../pipeline/headless/common'
import type { HeadlessResult, HeadlessRun, HeadlessRunOptions, PermissionProfile } from '../pipeline/headless'

export interface SubagentOwner {
  projectPath: string
  tabId: string
}

type State = 'running' | 'stopping' | 'completed' | 'failed' | 'stopped'

interface Subagent {
  id: string
  owner: SubagentOwner
  cli: string
  model?: string
  permissions: PermissionProfile
  timeoutMs: number
  state: State
  sessionId?: string
  run?: HeadlessRun
  result?: string
  error?: { code: string; message: string }
  listeners: Set<() => void>
}

const MAX_RUNNING_PER_TAB = 4
const MAX_RETAINED_PER_TAB = 32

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

type RunOptions = Omit<HeadlessRunOptions, 'env'>

export class SubagentService {
  private readonly agents = new Map<string, Subagent>()

  constructor(
    private readonly runRoot: (projectPath: string) => string,
    private readonly start: (cli: string, options: RunOptions) => HeadlessRun,
    private readonly reportError: (error: unknown, id: string) => void
  ) {}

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
      state: 'running', listeners: new Set()
    }
    this.agents.set(agent.id, agent)
    this.run(agent, options.task)
    return snapshot(agent)
  }

  status(owner: SubagentOwner, id?: string) {
    return id === undefined ? this.owned(owner).map((agent) => snapshot(agent, false)) : snapshot(this.get(owner, id))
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
    return snapshot(agent, false)
  }

  stop(owner: SubagentOwner, id: string) {
    const agent = this.get(owner, id)
    if (agent.run && agent.state !== 'stopping') {
      agent.state = 'stopping'
      void agent.run.cancel().catch((error) => this.reportError(error, agent.id))
    }
    return snapshot(agent, false)
  }

  async wait(owner: SubagentOwner, ids: string[], timeoutMs: number, signal?: AbortSignal) {
    const agents = [...new Set(ids)].map((id) => this.get(owner, id))
    const ready = () => agents.filter((agent) => !active(agent))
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
    return ready().map((agent) => snapshot(agent))
  }

  forgetTab(tabId: string): void {
    for (const agent of this.agents.values()) {
      if (agent.owner.tabId !== tabId) continue
      this.stop(agent.owner, agent.id)
      this.agents.delete(agent.id)
    }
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

  private run(agent: Subagent, prompt: string): void {
    agent.state = 'running'
    agent.result = undefined
    agent.error = undefined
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
        onEntry: () => { agent.sessionId = sessionId }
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
    if (outcome.ok && outcome.sessionId) agent.sessionId = outcome.sessionId
    agent.state = wasStopped ? 'stopped' : outcome.ok ? 'completed' : 'failed'
    if (!wasStopped) {
      if (outcome.finalText) agent.result = clip(outcome.finalText, 8000)
      if (outcome.error) agent.error = { code: outcome.error.code, message: clip(outcome.error.message, 1000) }
    }
    this.notify(agent)
  }

  private notify(agent: Subagent): void {
    for (const listener of agent.listeners) listener()
  }
}
