import { afterAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { PipelineManager, type ManagerEnvironment } from './manager'
import { MemoryStore, computeFileSha256 } from './memory/memoryStore'
import { McpServer } from './mcp/protocol'
import { buildPipelineTools } from './mcp/tools'
import { validateMachine } from './engine/validate'
import { RunStore } from './engine/runStore'
import type { MachineDefinition } from './engine/types'
import type { HeadlessResult } from './headless/types'
import { NO_GIT_DIFF, commitIndex, git, headSha, parsePorcelain, stagedDiff, stagedRecordPaths, status, workingDiff } from './git'
import { resolveGitSetup } from './gitConfig'
import { ShadowStore } from './shadow'
import { orchestrators } from './orchestrators'
import { pipelineEvents } from './events'
import { ENGINE_VERSION } from './engine/compat'
import { checkModelAllowed, type CliModelSharingConfig } from '../models/modelAllowlist'

const root = mkdtempSync(join(tmpdir(), 'aide-manager-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const GUIDE = resolve(__dirname, '../../../resources/docs/pipeline-authoring.md')

function guideExample(section = '5\\. Example: code feature'): MachineDefinition {
  const text = readFileSync(GUIDE, 'utf8').replace(/\r\n/g, '\n')
  const block = new RegExp(`## ${section}[\\s\\S]*?\`\`\`json\\n([\\s\\S]*?)\\n\`\`\``).exec(text)
  if (!block) throw new Error(`example "${section}" not found in the authoring guide`)
  return JSON.parse(block[1]) as MachineDefinition
}

function project(name: string, machine: MachineDefinition): string {
  const dir = join(root, name)
  mkdirSync(join(dir, 'aide', 'pipelines', 'roles'), { recursive: true })
  writeFileSync(join(dir, 'aide', 'pipelines', `${machine.id}.json`), JSON.stringify(machine, null, 2))
  for (const role of ['implementer', 'code-reviewer', 'commit-prep']) writeFileSync(join(dir, 'aide', 'pipelines', 'roles', `${role}.md`), `${role} role`)
  return dir
}

function environment(agent: (label: string) => Partial<HeadlessResult>): ManagerEnvironment {
  let sessions = 0
  return {
    runsRoot: (p) => join(p, '.aide', 'runs'),
    libraryDirs: (p) => [{ dir: join(p, 'aide', 'pipelines'), source: 'shared' }],
    headlessClis: () => ['claude-code', 'codex'],
    deps: () => ({
      startAgent: (request) => {
        const sessionId = request.resumeSessionId ?? `s-${++sessions}`
        const result: HeadlessResult = { ok: true, sessionId, structured: null, finalText: null, costUsd: 0.02, warnings: [], error: null, ...agent(request.label) }
        return { result: Promise.resolve(result), cancel: async () => {} }
      },
      runCheck: (options) => {
        options.onOutput('ok\n')
        return { pid: 1, done: Promise.resolve({ exitCode: 0, signal: null, timedOut: false, cancelled: false, spawnError: null, stdoutTail: 'ok', stderrTail: '' }), cancel: async () => {} }
      },
      git: {
        workingDiff: async () => '+change',
        stagedDiff: async () => '+change',
        status: async () => parsePorcelain('M  src/a.ts\0'),
        stagedRecordPaths: async () => [],
        headSha: async () => 'base',
        commitIndex: async (_cwd, message) => ({ sha: 'abc123', files: ['src/a.ts'], message })
      }
    })
  }
}

const happy = (label: string): Partial<HeadlessResult> => {
  if (label.endsWith(':review')) return { structured: { verdict: 'accept', blocking: [], non_blocking: ['nit'], summary: 'fine', pipelineIssues: [] } }
  if (label.endsWith(':commitPrep')) return { structured: { commitMessage: 'Add X', excluded: [], pipelineIssues: [] } }
  return { structured: { status: 'done', summary: 'did X', docsChanged: [], pipelineIssues: [] } }
}

/** Calls a tool; `data` is the JSON on the last line of the text result, when there is one. */
async function call(server: McpServer, projectPath: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; data?: Record<string, unknown>; isError?: boolean }> {
  const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { projectPath, connectionId: 'c', tabId: null }) as { result: { content: Array<{ text: string }>; structuredContent?: unknown; isError?: boolean } }
  expect(response.result.structuredContent).toBeUndefined()
  const text = response.result.content[0].text
  let data: Record<string, unknown> | undefined
  try { data = JSON.parse(text.split('\n').pop() ?? '') as Record<string, unknown> } catch { data = undefined }
  return { text, data, isError: response.result.isError }
}

async function callWith(server: McpServer, projectPath: string, tabId: string, name: string, args: Record<string, unknown>): Promise<string> {
  const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { projectPath, connectionId: 'c', tabId }) as { result: { content: Array<{ text: string }> } }
  return response.result.content[0].text
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise((r) => setTimeout(r, 10))
  if (!condition()) throw new Error('timed out')
}

describe('authoring guide', () => {
  it('its example machines are valid', () => {
    const env = { headlessClis: ['claude-code', 'codex'], roleExists: () => true }
    expect(validateMachine(guideExample(), env)).toEqual({ errors: [], warnings: [] })
    expect(validateMachine(guideExample('6\\. Example: content, then integration'), env)).toEqual({ errors: [], warnings: [] })
  })
})

describe('PipelineManager through the MCP tools', () => {
  it('refuses to start a machine written for an older engine, with what changed; acceptOutdated runs it', async () => {
    const { engineVersion: _current, ...old } = guideExample()
    const dir = project('p0', { ...old, engineVersion: 2 })
    const manager = new PipelineManager(environment(happy))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))
    const list = await call(server, dir, 'pipeline_list', {})
    expect(list.text).toContain(`"outdated":"written for engine 2, AIDE runs ${ENGINE_VERSION}"`)
    const refused = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Y', acceptance: [] } })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('was written for AIDE pipeline engine 2')
    expect(refused.text).toContain('Engine 3:')
    expect(refused.text).not.toContain('Engine 2:')
    expect(refused.text).toContain(`set "engineVersion": ${ENGINE_VERSION}`)
    expect(manager.activeRun(dir)).toBeNull()
    const started = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Y', acceptance: [] }, acceptOutdated: true })
    expect(started.isError).toBeUndefined()
    expect(JSON.parse(started.text)).toMatchObject({
      runId: expect.any(String),
      since: 0,
      warnings: expect.arrayContaining([expect.stringContaining('acceptOutdated')])
    })
  })

  it('lists, starts, waits for and reports a run', async () => {
    const dir = project('p1', guideExample())
    const manager = new PipelineManager(environment(happy))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'aide-pipeline', manager })))

    const list = await call(server, dir, 'pipeline_list')
    expect(list.data?.machines).toEqual([expect.objectContaining({ id: 'code-feature', valid: true })])

    const missing = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: {} })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('Missing required param "taskSpec"')

    const started = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Add X', acceptance: ['X works'] } })
    expect(started.isError).toBeUndefined()
    const startedData = JSON.parse(started.text) as { runId: string; since: number }
    const runId = startedData.runId
    expect(typeof runId).toBe('string')
    expect(startedData.since).toBe(0)

    // Step progress does not wake the orchestrator: the first event it gets is the end of the run.
    const waited = await call(server, dir, 'pipeline_wait', { runId, since: 0, timeoutSec: 5 })
    // The end-of-run event carries the compact report: no separate pipeline_report call is needed.
    expect(waited.data).toMatchObject({ type: 'run_finished', data: { result: 'success', report: { result: 'success', commits: [{ sha: 'abc123', subject: 'Add X' }] } } })
    await until(() => manager.activeRun(dir)?.isFinal() === true)

    const report = await call(server, dir, 'pipeline_report', { runId })
    expect(report.data).toMatchObject({
      result: 'success',
      nonBlockingFindings: ['nit'],
      commits: [{ sha: 'abc123', subject: 'Add X', files: 1 }],
      visits: { implement: 1, checks: 1, review: 1, commitPrep: 1, commit: 1 },
      loops: { build: 1, commit: 1 },
      checks: [{ step: 'checks', command: expect.any(String), result: 'passed', runs: 1 }],
      summaries: [{ step: 'implement', summary: 'did X' }, { step: 'review', summary: 'fine' }]
    })
    expect(report.data).not.toHaveProperty('params')
    expect(report.text.length).toBeLessThan(800)
    const detailed = await call(server, dir, 'pipeline_report', { runId, detail: true })
    expect(detailed.data?.visits).toHaveLength(5)
    expect(detailed.data).not.toHaveProperty('params')

    const output = await call(server, dir, 'pipeline_output', { step: 'checks', runId })
    expect(output.isError).toBeUndefined()
    expect(output.data).toEqual({
      runId,
      step: 'checks',
      visit: 1,
      stepType: 'check',
      exitCode: 0,
      output: 'ok\n',
      truncated: false,
      totalChars: 3,
      offset: 0,
      nextOffset: null
    })
    const reviewOutput = await call(server, dir, 'pipeline_output', { step: 'review', runId })
    expect(reviewOutput.isError).toBeUndefined()
    expect(reviewOutput.data).toMatchObject({
      runId,
      step: 'review',
      visit: 1,
      stepType: 'agent',
      output: expect.objectContaining({ verdict: 'accept' }),
      truncated: false
    })
    // PipelineManager.output() validates visit membership in state.history and resolves stepType + artifactPath.
    expect(manager.output(dir, 'checks', 2, runId)).toBeNull()
    expect(manager.output(dir, 'checks', 0, runId)).toBeNull()
    expect(manager.output(dir, 'checks', 1.5, runId)).toBeNull()
    expect(manager.output(dir, 'checks', 1, runId)).toMatchObject({
      runId,
      step: 'checks',
      visit: 1,
      stepType: 'check',
      artifactPath: expect.stringMatching(/checks[/\\]checks-1\.log$/)
    })
    expect(manager.output(dir, 'commitPrep', 1, runId)).toMatchObject({
      stepType: 'agent',
      artifactPath: expect.stringMatching(/outputs[/\\]commitPrep-1\.json$/)
    })
    expect(manager.output(dir, 'commit', 1, runId)).toMatchObject({
      stepType: 'commit',
      artifactPath: expect.stringMatching(/outputs[/\\]commit-1\.json$/)
    })
    expect((await call(server, dir, 'pipeline_status', { recentLimit: 20 })).data).toMatchObject({
      runId,
      recentRuns: [expect.objectContaining({ runId, status: 'finished' })]
    })
  })

  it('does not mix a previous visit output into an in-progress repeated check visit', async () => {
    const dir = project('p1-repeat-check', guideExample())
    const env = environment(happy)
    const manager = new PipelineManager(env)
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))

    const { runId } = await manager.start(dir, 'code-feature', { taskSpec: 'Add X', acceptance: [] })
    await until(() => manager.activeRun(dir)?.isFinal() === true)

    // Simulate visit 1 having timed out with exitCode 1 and visit 2 currently in progress with fresh check log.
    const run = manager.activeRun(dir)!
    const store = new RunStore(env.runsRoot(dir))
    const prevCheckOutput = { exitCode: 1, output: 'old failure\n(timed out after 2 min)', log: store.checkLogPath(runId, 'checks', 1) }
    run.state.outputs.checks = prevCheckOutput
    store.writeOutput(runId, 'checks', 1, prevCheckOutput)
    run.state.history.push({
      node: 'checks',
      visit: 2,
      outcome: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      sessionId: null,
      costUsd: null,
      error: null
    })
    store.appendCheckLog(runId, 'checks', 2, 'visit 2 live log\n')

    const latest = await call(server, dir, 'pipeline_output', { step: 'checks', runId })
    expect(latest.isError).toBeUndefined()
    expect(latest.data).toEqual({
      runId,
      step: 'checks',
      visit: 2,
      stepType: 'check',
      output: 'visit 2 live log\n',
      truncated: false,
      totalChars: 'visit 2 live log\n'.length,
      offset: 0,
      nextOffset: null
    })
    expect(latest.data).not.toHaveProperty('exitCode')
    expect(String(latest.data?.output)).not.toContain('timed out')

    const explicitV2 = await call(server, dir, 'pipeline_output', { step: 'checks', visit: 2, runId })
    expect(explicitV2.data).toEqual(latest.data)

    // Explicit visit 1 still returns visit 1's stored exitCode and output.
    const explicitV1 = await call(server, dir, 'pipeline_output', { step: 'checks', visit: 1, runId })
    expect(explicitV1.isError).toBeUndefined()
    expect(explicitV1.data).toMatchObject({
      runId,
      step: 'checks',
      visit: 1,
      stepType: 'check',
      exitCode: 1
    })
    expect(String(explicitV1.data?.output)).toContain('timed out after 2 min')
  })

  it('refuses a second active run and answers escalations', async () => {
    const machine = guideExample()
    const dir = project('p2', machine)
    const manager = new PipelineManager(environment((label) => label.endsWith(':implement') ? { structured: { status: 'plan_wrong', summary: 'bad idea', docsChanged: [], pipelineIssues: [] } } : happy(label)))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))
    const started = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Y', acceptance: [] } })
    const runId = (JSON.parse(started.text) as { runId: string }).runId
    const event = await call(server, dir, 'pipeline_wait', { runId, timeoutSec: 5 })
    expect(event.data).toMatchObject({ type: 'escalation', data: { node: 'implement', kind: 'step' } })

    const second = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Z', acceptance: [] } })
    expect(second.isError).toBe(true)
    expect(second.text).toContain('still waiting')

    const escalationId = String((event.data?.data as Record<string, unknown>).escalationId)
    const answered = await call(server, dir, 'pipeline_answer', { escalationId, action: 'stop', text: 'agreed, drop it' })
    expect(answered.isError).toBeUndefined()
    await until(() => manager.activeRun(dir)?.isFinal() === true)
    expect(manager.activeRun(dir)?.state.result).toBe('failure')
  })

  it('records an instruction with pipeline_amend; abandon lists what the run left uncommitted', async () => {
    const dir = project('p2b', guideExample())
    const manager = new PipelineManager(environment((label) => label.endsWith(':implement') ? { structured: { status: 'plan_wrong', summary: 'bad idea', docsChanged: [], pipelineIssues: [] } } : happy(label)))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))
    await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Y', acceptance: [] }, wait: 5 })
    const amended = await call(server, dir, 'pipeline_amend', { text: 'Keep the old save format.' })
    expect(JSON.parse(amended.text)).toEqual({ ok: true, outcome: 'noted' })
    expect(manager.activeRun(dir)?.state.amendments).toMatchObject([{ node: 'implement', text: 'Keep the old save format.', by: 'strategist' }])
    const abandoned = await call(server, dir, 'pipeline_stop', { mode: 'abandon', reason: 'test' })
    expect(JSON.parse(abandoned.text)).toMatchObject({ ok: true, mode: 'abandon', clean: false })
    expect(manager.activeRun(dir)?.state.result).toBe('failure')
  })

  it('recovers an interrupted run as paused and resumes it', async () => {
    const dir = project('p3', guideExample())
    const env = environment(happy)
    // Simulate a run that was executing "checks" when AIDE died.
    const store = new RunStore(env.runsRoot(dir))
    const first = new PipelineManager(env)
    const { runId } = await first.start(dir, 'code-feature', { taskSpec: 'X', acceptance: [] })
    await until(() => first.activeRun(dir)?.isFinal() === true)
    const loaded = store.load(runId)!
    loaded.state.status = 'running'
    loaded.state.result = null
    loaded.state.finishedAt = null
    loaded.state.current = 'checks'
    loaded.state.history.push({ node: 'checks', visit: 2, outcome: null, startedAt: new Date().toISOString(), finishedAt: null, sessionId: null, costUsd: null, error: null })
    loaded.state.visits.checks = 2
    store.saveState(loaded.state)

    const second = new PipelineManager(env)
    const snapshot = second.recover(dir)
    expect(snapshot?.state.status).toBe('paused')
    expect(snapshot?.state.visits.checks).toBe(1)
    expect(snapshot?.state.history.at(-1)?.outcome).toBe('interrupted')
    second.resume(dir)
    await until(() => second.activeRun(dir)?.isFinal() === true)
    expect(second.activeRun(dir)?.state.result).toBe('success')
  })

  it('acts and waits in one call: start and answer return the next event', async () => {
    const dir = project('p4', guideExample())
    const manager = new PipelineManager(environment((label) => label.endsWith(':implement') ? { structured: { status: 'plan_wrong', summary: 'bad idea', docsChanged: [], pipelineIssues: [] } } : happy(label)))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))
    const started = await callWith(server, dir, 'tab-1', 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Y', acceptance: [] }, wait: 5 })
    const startedParsed = JSON.parse(started) as { runId: string; since: number; event: { type: string; data: { escalationId: string; actions: string[] } } }
    const escalation = startedParsed.event
    expect(escalation).toMatchObject({ type: 'escalation', data: { node: 'implement', actions: ['continue', 'retry', 'stop'] } })
    const answered = await callWith(server, dir, 'tab-1', 'pipeline_answer', { escalationId: escalation.data.escalationId, action: 'continue', text: 'go on', wait: 5 })
    expect(JSON.parse(answered)).toMatchObject({
      ok: true,
      runId: startedParsed.runId,
      event: { type: 'run_finished', data: { report: { result: 'success', decisions: [{ step: 'implement', action: 'continue', text: 'go on' }] } } }
    })
  })

  it('a wait returns early when the user types in the waiting agent\'s tab', async () => {
    const dir = project('p5', guideExample())
    const manager = new PipelineManager(environment(happy))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))
    const waiting = callWith(server, dir, 'tab-9', 'pipeline_wait', { runId: 'no-such-run', timeoutSec: 30 })
    await new Promise((r) => setTimeout(r, 50))
    orchestrators.userInput('tab-other', 'hello\r') // another tab: ignored
    orchestrators.userInput('tab-9', 'hel')         // not submitted yet: ignored
    orchestrators.userInput('tab-9', '\r')
    expect(JSON.parse(await waiting)).toMatchObject({ type: 'user_input' })
  })

  it('after an AIDE restart, a run waiting on an escalation is re-announced with continuing event ids', async () => {
    const dir = project('p6', guideExample())
    const env = environment((label) => label.endsWith(':implement') ? { structured: { status: 'plan_wrong', summary: 'bad idea', docsChanged: [], pipelineIssues: [] } } : happy(label))
    const first = new PipelineManager(env)
    const { runId } = await first.start(dir, 'code-feature', { taskSpec: 'X', acceptance: [] })
    await until(() => first.activeRun(dir)?.state.status === 'waiting')
    const lastId = pipelineEvents.since(dir, runId, 0).at(-1)!.id
    pipelineEvents.reset(dir) // the event bus lives in memory: AIDE restarted

    const second = new PipelineManager(env)
    expect(second.recover(dir)?.state.status).toBe('waiting')
    const [again] = pipelineEvents.since(dir, runId, lastId)
    expect(again).toMatchObject({ type: 'escalation', data: { node: 'implement', summary: expect.stringContaining('AIDE restarted') } })
    expect(again.id).toBeGreaterThan(lastId)
    await second.answer(dir, String(again.data.escalationId), { action: 'continue', text: 'proceed', by: 'user' })
    await until(() => second.activeRun(dir)?.isFinal() === true)
    expect(second.activeRun(dir)?.state.result).toBe('success')
  })

  it('after an AIDE restart, a run that was retrying an unavailable CLI goes on retrying by itself', async () => {
    vi.useFakeTimers()
    try {
      const dir = project('p7', guideExample())
      const unavailable = { ok: false, error: { code: 'unavailable' as const, message: 'Selected model is at capacity.' } }
      const first = new PipelineManager(environment((label) => label.endsWith(':implement') ? unavailable : happy(label)))
      const { runId } = await first.start(dir, 'code-feature', { taskSpec: 'X', acceptance: [] })
      await vi.advanceTimersByTimeAsync(0)
      expect(first.activeRun(dir)?.state.unavailable).toMatchObject({ node: 'implement', attempts: 1 })
      const lastId = pipelineEvents.since(dir, runId, 0).at(-1)!.id
      pipelineEvents.reset(dir)

      const second = new PipelineManager(environment(happy))
      second.recover(dir)
      await vi.advanceTimersByTimeAsync(0)
      expect(second.activeRun(dir)?.state.result).toBe('success')
      expect(pipelineEvents.since(dir, runId, lastId).some((e) => e.type === 'run_paused')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the git setup of a run', () => {
  /** The test environment with real git reads and the real config resolution; records the agents' prompts. */
  function gitEnvironment(agent: (label: string) => Partial<HeadlessResult>, prompts: Map<string, string>, work?: (label: string, cwd: string) => void): ManagerEnvironment {
    const env = environment(agent)
    const deps = env.deps
    return {
      ...env,
      deps: (p) => {
        const base = deps(p)
        return {
          ...base,
          startAgent: (request) => { work?.(request.label, request.cwd); prompts.set(request.label, request.prompt); return base.startAgent(request) },
          git: { workingDiff, stagedDiff, status, stagedRecordPaths, headSha, commitIndex },
          shadow: new ShadowStore(join(p, '.aide', 'users', 'u', 'shadow'))
        }
      },
      gitSetup: (p) => resolveGitSetup(p)
    }
  }

  async function initRepo(dir: string, file: string): Promise<void> {
    mkdirSync(dir, { recursive: true })
    await git(dir, ['init', '-q'])
    await git(dir, ['config', 'user.email', 'test@example.com'])
    await git(dir, ['config', 'user.name', 'Test'])
    await git(dir, ['config', 'commit.gpgsign', 'false'])
    writeFileSync(join(dir, file), 'one\n')
    await git(dir, ['add', '-A'])
    await git(dir, ['commit', '-q', '-m', 'init'])
  }

  it('an invalid git config refuses pipeline_start with the list of problems; pipeline_validate reports them', async () => {
    const dir = project('g1', guideExample())
    await initRepo(join(dir, 'frontend'), 'a.ts')
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ git: { repos: { 'bad id': 'frontend', api: 'backend', src: 'frontend/src' } } }))
    mkdirSync(join(dir, 'frontend', 'src'))
    const manager = new PipelineManager(gitEnvironment(happy, new Map()))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))
    const refused = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Y', acceptance: [] } })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('The "git" setting in aide/config.json is invalid:')
    expect(refused.text).toContain('- Repo id "bad id" may only contain letters, digits, "_" and "-".')
    expect(refused.text).toContain('- git.repos.api: "backend" does not exist.')
    expect(refused.text).toContain('- git.repos.src: "frontend/src" is inside the repository at "frontend", not its top level')
    expect(manager.activeRun(dir)).toBeNull()
    const validated = await call(server, dir, 'pipeline_validate')
    expect(JSON.parse(validated.text)).toMatchObject({
      valid: false,
      project: { git: 'git: invalid config', errors: expect.arrayContaining(['aide/config.json: git.repos.api: "backend" does not exist.']) }
    })
  })

  /** Starts a run and resolves with its run id once it has ended (or asks for a decision). */
  async function runToEnd(manager: PipelineManager, dir: string, params: Record<string, unknown>): Promise<{ runId: string; end: string; warnings: string[] }> {
    const ended = new Promise<string>((resolve) => manager.on('event', (p: string, _r, type: string) => { if (p === dir && ['run_finished', 'run_failed', 'escalation'].includes(type)) resolve(type) }))
    const { runId, warnings } = await manager.start(dir, 'code-feature', params)
    const end = await ended
    await manager.activeRun(dir)?.abandon('test').catch(() => {})
    return { runId, end, warnings }
  }

  /** The implementer of these runs writes src/new.ts. */
  const implementWrites = (label: string, cwd: string): void => {
    if (!label.endsWith(':implement')) return
    mkdirSync(join(cwd, 'src'), { recursive: true })
    writeFileSync(join(cwd, 'src', 'new.ts'), 'export const x = 1\n')
  }

  it('a project whose root is not a repo: run.diff shows the run\'s changes from the shadow baseline, commit blocks are skipped', async () => {
    const dir = project('g2', guideExample())
    writeFileSync(join(dir, 'before.txt'), 'changed before the run\n')
    const prompts = new Map<string, string>()
    const manager = new PipelineManager(gitEnvironment(happy, prompts, implementWrites))
    const { runId, end, warnings } = await runToEnd(manager, dir, { taskSpec: 'Y', acceptance: [] })
    expect(warnings.join('\n')).toContain('no-git mode')
    expect(end).toBe('run_finished')
    const state = manager.runState(dir, runId)!
    expect(state.git).toEqual({ mode: 'none' })
    expect(state.history.map((h) => h.node)).toEqual(['implement', 'checks', 'review', 'commit'])
    expect(state.outputs.commit).toMatchObject({ skipped: 'no git', checkpoint: expect.stringMatching(/^[0-9a-f]{40}$/), issues: [] })
    const review = prompts.get('codex:review')!
    expect(review).toContain('diff --git a/src/new.ts b/src/new.ts')
    expect(review).not.toContain('before.txt')
    expect(review).not.toContain(NO_GIT_DIFF.trim())
    expect(prompts.has('claude-code:commitPrep')).toBe(false)
    // The shadow goes with the run; the project gets no .git.
    expect(existsSync(join(dir, '.aide', 'users', 'u', 'shadow', runId))).toBe(false)
    expect(existsSync(join(dir, '.git'))).toBe(false)
    expect((await call(new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager }))), dir, 'pipeline_validate')).data?.project).toMatchObject({ git: expect.stringMatching(/^git: none/), errors: [] })
  })

  it('git.commits false: no prep agent, no commit, no dirty-tree warning; changes before the run stay out of run.diff', async () => {
    const dir = project('g8', guideExample())
    writeFileSync(join(dir, 'a.ts'), 'one\n')
    await initRepo(dir, 'b.ts')
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ git: { commits: false } }))
    writeFileSync(join(dir, 'a.ts'), 'changed before the run\n')
    const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout
    const statusBefore = (await git(dir, ['status', '--porcelain'])).stdout
    const prompts = new Map<string, string>()
    const manager = new PipelineManager(gitEnvironment(happy, prompts, implementWrites))
    const { runId, end, warnings } = await runToEnd(manager, dir, { taskSpec: 'Y', acceptance: [] })
    expect(end).toBe('run_finished')
    expect(warnings.join('\n')).not.toContain('uncommitted change')
    expect(prompts.has('claude-code:commitPrep')).toBe(false)
    expect(manager.runState(dir, runId)!.outputs.commit).toMatchObject({ skipped: 'commits disabled' })
    const review = prompts.get('codex:review')!
    expect(review).toContain('diff --git a/src/new.ts b/src/new.ts')
    expect(review).not.toContain('a.ts')
    expect((await git(dir, ['rev-parse', 'HEAD'])).stdout).toBe(head)
    // The repo sees the run's work and AIDE's own folder (runs, shadow), nothing else changed.
    const statusAfter = (await git(dir, ['status', '--porcelain'])).stdout.split('\n').filter((line) => line !== '?? .aide/')
    expect(statusAfter.join('\n')).toBe(statusBefore + '?? src/\n')
    expect(existsSync(join(dir, '.aide', 'users', 'u', 'shadow', runId))).toBe(false)
  })

  it('opening a project deletes the shadow dirs of runs that are not active', async () => {
    const dir = project('g9', guideExample())
    const leftover = join(dir, '.aide', 'users', 'u', 'shadow', 'gone-run', 'project.git')
    mkdirSync(leftover, { recursive: true })
    const manager = new PipelineManager(gitEnvironment(happy, new Map()))
    manager.recover(dir)
    await vi.waitFor(() => expect(existsSync(join(dir, '.aide', 'users', 'u', 'shadow', 'gone-run'))).toBe(false))
  })

  /** The guide's example with a `repo` on its commit step (and a `repo` param when it is a template). */
  function exampleCommittingIn(repo: string): MachineDefinition {
    const machine = guideExample()
    if (repo.includes('{{')) machine.params = { ...machine.params, repo: { type: 'string' } }
    const commit = machine.steps.find((s) => s.type === 'commit') as Extract<MachineDefinition['steps'][number], { type: 'commit' }>
    commit.repo = repo
    return machine
  }

  it('with several repos, pipeline_start refuses a commit step without repo and names it and the repo ids', async () => {
    const dir = project('g4', guideExample())
    await initRepo(join(dir, 'frontend'), 'a.ts')
    await initRepo(join(dir, 'backend'), 'main.go')
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ git: { repos: { web: 'frontend', api: 'backend' } } }))
    const manager = new PipelineManager(gitEnvironment(happy, new Map()))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))
    const refused = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Y', acceptance: [] } })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('Commit step "commit" must name its repo ("repo": one of web, api).')
    expect(manager.activeRun(dir)).toBeNull()
  })

  it('"repo": "{{params.repo}}" commits in that repo; changes in the other repo do not fail it and are reported', async () => {
    const dir = project('g5', exampleCommittingIn('{{params.repo}}'))
    await initRepo(join(dir, 'frontend'), 'a.ts')
    await initRepo(join(dir, 'backend'), 'main.go')
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ git: { repos: { web: 'frontend', api: 'backend' } } }))
    writeFileSync(join(dir, 'frontend', 'a.ts'), 'two\n')
    await git(join(dir, 'frontend'), ['add', 'a.ts'])
    writeFileSync(join(dir, 'backend', 'new.go'), 'package main\n')
    const manager = new PipelineManager(gitEnvironment(happy, new Map()))
    const ended = new Promise<string>((resolve) => manager.on('event', (_p, _r, type: string) => { if (['run_finished', 'run_failed', 'escalation'].includes(type)) resolve(type) }))
    const { runId } = await manager.start(dir, 'code-feature', { taskSpec: 'Y', acceptance: [], repo: 'web' })
    expect(manager.activeRun(dir)?.state.commitRepos).toEqual({ commit: 'web' })
    expect(await ended).toBe('run_finished')
    const report = manager.report(dir, runId)!
    expect(report.commits).toMatchObject([{ files: ['frontend/a.ts'], message: 'Add X', repo: 'web' }])
    expect(report.uncommitted).toEqual(['backend/new.go'])
    expect((await git(join(dir, 'frontend'), ['log', '-1', '--format=%s'])).stdout.trim()).toBe('Add X')
    expect((await git(join(dir, 'backend'), ['log', '--format=%s'])).stdout.trim()).toBe('init')
  })

  it('a report asked for while the final one is being written carries the reason the run ended', async () => {
    const dir = project('g7', guideExample())
    const env = environment((label) => label.endsWith(':implement') ? { structured: { status: 'plan_wrong', summary: 'bad idea', docsChanged: [], pipelineIssues: [] } } : happy(label))
    let hold = false
    let release = (): void => {}
    const manager = new PipelineManager({
      ...env,
      deps: (p) => {
        const base = env.deps(p)
        return { ...base, git: { ...base.git, status: async (scope, repoId) => { if (hold) await new Promise<void>((resolve) => { release = resolve }); return base.git.status(scope, repoId) } } }
      }
    })
    const waiting = new Promise<void>((resolve) => manager.on('event', (_p, _r, type: string) => { if (type === 'escalation') resolve() }))
    const { runId } = await manager.start(dir, 'code-feature', { taskSpec: 'Y', acceptance: [] })
    await waiting

    hold = true
    const abandoning = manager.abandon(dir, 'giving up')
    expect(manager.activeRun(dir)?.isFinal()).toBe(true)
    expect(manager.report(dir, runId)).toMatchObject({ result: 'failure', reason: 'abandoned: giving up', note: expect.stringContaining('being written') })

    hold = false
    release()
    await abandoning
    const final = manager.report(dir, runId)!
    expect(final).toMatchObject({ result: 'failure', reason: 'abandoned: giving up' })
    expect(final.note).toBeUndefined()
  })

  it('a repo id the project does not have refuses the start', async () => {
    const dir = project('g6', exampleCommittingIn('{{params.repo}}'))
    await initRepo(join(dir, 'frontend'), 'a.ts')
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ git: { repos: { web: 'frontend' } } }))
    const manager = new PipelineManager(gitEnvironment(happy, new Map()))
    await expect(manager.start(dir, 'code-feature', { taskSpec: 'Y', acceptance: [], repo: 'api' })).rejects.toThrow('Commit step "commit": "api" is not a repo of this project (web).')
  })

  it('with git.repos, the dirty-tree warning and the abandon list span every repo', async () => {
    const dir = project('g3', exampleCommittingIn('web'))
    await initRepo(join(dir, 'frontend'), 'a.ts')
    await initRepo(join(dir, 'backend'), 'main.go')
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ git: { repos: { web: 'frontend', api: 'backend' } } }))
    writeFileSync(join(dir, 'frontend', 'a.ts'), 'two\n')
    writeFileSync(join(dir, 'backend', 'new.go'), 'package main\n')
    const planWrong = (label: string): Partial<HeadlessResult> => label.endsWith(':implement') ? { structured: { status: 'plan_wrong', summary: 'bad idea', docsChanged: [], pipelineIssues: [] } } : happy(label)
    const manager = new PipelineManager(gitEnvironment(planWrong, new Map()))
    const server = new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager })))
    const started = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'Y', acceptance: [] }, wait: 5 })
    expect(JSON.parse(started.text)).toMatchObject({
      runId: expect.any(String),
      since: 0,
      warnings: expect.arrayContaining([expect.stringContaining('The working tree has 2 uncommitted change(s)')]),
      event: expect.objectContaining({ type: 'escalation' })
    })
    expect(manager.activeRun(dir)?.state.git).toMatchObject({ mode: 'git', repos: [{ id: 'web', path: 'frontend' }, { id: 'api', path: 'backend' }], commits: true })
    // A config edit does not change the running run.
    writeFileSync(join(dir, 'aide', 'config.json'), JSON.stringify({ git: false }))
    const abandoned = await call(server, dir, 'pipeline_stop', { mode: 'abandon', reason: 'test' })
    expect(JSON.parse(abandoned.text)).toEqual({
      ok: true,
      mode: 'abandon',
      uncommitted: ['frontend/a.ts (modified)', 'backend/new.go (untracked)'],
      clean: false
    })
  })
})

describe('project lessons snapshot lifecycle (§2.1, §2.2)', () => {
  it('validates lessons at run start, persists local validation/usage, skips stale lessons, freezes snapshot across loop iterations & recovery', async () => {
    const machine = guideExample()
    machine.lessons = true
    const dir = project('lessons-1', machine)
    const userMemoryDir = join(dir, '.aide', 'users', 'alice', 'memory')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
    const aSha = computeFileSha256(join(dir, 'src', 'a.ts'))

    const store = new MemoryStore(dir, userMemoryDir)
    await store.writeLessons({
      version: 1,
      lessons: [
        {
          id: 'valid-impl',
          title: 'Valid implement rule',
          rule: 'Always keep foo synced with bar.',
          machines: ['code-feature'],
          steps: ['implement'],
          linkedFiles: [{ repo: 'root', path: 'src/a.ts', sha256: aSha }],
          createdAt: '2026-12-21T12:00:00.000Z',
          updatedAt: '2026-12-21T12:00:00.000Z',
          approvedBy: 'strategist'
        },
        {
          id: 'stale-sha',
          title: 'Stale SHA rule',
          rule: 'Should never be injected.',
          machines: ['code-feature'],
          linkedFiles: [{ repo: 'root', path: 'src/a.ts', sha256: '0'.repeat(64) }],
          createdAt: '2026-12-21T12:00:00.000Z',
          updatedAt: '2026-12-21T12:00:00.000Z',
          approvedBy: 'strategist'
        },
        {
          id: 'missing-file',
          title: 'Missing file rule',
          rule: 'Should never be injected either.',
          machines: ['code-feature'],
          linkedFiles: [{ repo: 'root', path: 'src/gone.ts', sha256: aSha }],
          createdAt: '2026-12-21T12:00:00.000Z',
          updatedAt: '2026-12-21T12:00:00.000Z',
          approvedBy: 'strategist'
        },
        {
          id: 'all-steps',
          title: 'Global rule',
          rule: 'Keep all UI text in English.',
          createdAt: '2026-12-21T12:00:00.000Z',
          updatedAt: '2026-12-21T12:00:00.000Z',
          approvedBy: 'user'
        }
      ]
    })
    const committedLessonsBefore = readFileSync(store.lessonsPath(), 'utf8')

    const seenSystemAppends: Array<{ label: string; systemAppend: string }> = []
    let reviewCount = 0
    const baseEnv = environment((label) => {
      if (label.endsWith(':review')) {
        reviewCount += 1
        if (reviewCount === 1) {
          // Mutate BOTH the linked file and aide/memory/lessons.json mid-run before iteration 2!
          writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 2\n', 'utf8')
          writeFileSync(store.lessonsPath(), JSON.stringify({ version: 1, lessons: [{ id: 'brand-new', title: 'Brand new', rule: 'Added mid-run', createdAt: '2026-12-21T12:00:00.000Z', updatedAt: '2026-12-21T12:00:00.000Z' }] }, null, 2), 'utf8')
          return { structured: { verdict: 'reject', blocking: ['fix it'], non_blocking: [], summary: 'fix', pipelineIssues: [] } }
        }
      }
      return happy(label)
    })
    const env: ManagerEnvironment = {
      ...baseEnv,
      memoryDir: () => userMemoryDir,
      deps: (p) => {
        const d = baseEnv.deps(p)
        return {
          ...d,
          startAgent: (req) => {
            seenSystemAppends.push({ label: req.label, systemAppend: req.systemAppend ?? '' })
            return d.startAgent(req)
          }
        }
      }
    }

    const manager = new PipelineManager(env)
    const { runId, warnings } = await manager.start(dir, 'code-feature', { taskSpec: 'X', acceptance: [] })
    expect(warnings.join('\n')).not.toContain('lessons')
    await until(() => manager.activeRun(dir)?.isFinal() === true)

    // Local validation.json and usage.json were written at run start; committed lessons.json was untouched by AIDE.
    expect(store.readValidation()).toMatchObject({
      'valid-impl': { status: 'ok' },
      'stale-sha': { status: 'needs_review' },
      'missing-file': { status: 'needs_review' },
      'all-steps': { status: 'ok' }
    })
    expect(store.readUsage()).toMatchObject({
      'valid-impl': { hits: 1, lastUsedRun: runId },
      'all-steps': { hits: 1, lastUsedRun: runId }
    })
    expect(store.readUsage()['stale-sha']).toBeUndefined()
    expect(store.readUsage()['missing-file']).toBeUndefined()

    // Frozen snapshot in RunState contains only the two valid matching lessons and rejects in-memory mutation.
    const state = manager.runState(dir, runId)!
    expect(state.lessonsSnapshot?.lessons.map((l) => l.id)).toEqual(['valid-impl', 'all-steps'])
    expect(() => { (state as { lessonsSnapshot?: unknown }).lessonsSnapshot = undefined }).toThrow(TypeError)
    expect(() => { (state.lessonsSnapshot!.lessons as unknown[]).push(state.lessonsSnapshot!.lessons[0]) }).toThrow(TypeError)
    expect(() => { (state.lessonsSnapshot!.lessons[0] as { rule: string }).rule = 'mutated' }).toThrow(TypeError)
    expect(() => { (state.lessonsSnapshot!.lessons[0].steps as string[]).push('review') }).toThrow(TypeError)

    // Both iterations of `implement` saw the EXACT SAME frozen lessons (ignoring mid-run edits to lessons.json and src/a.ts).
    const implCalls = seenSystemAppends.filter((s) => s.label.endsWith(':implement'))
    expect(implCalls).toHaveLength(2)
    for (const call of implCalls) {
      expect(call.systemAppend).toContain('## Project lessons')
      expect(call.systemAppend).toContain('Valid implement rule')
      expect(call.systemAppend).toContain('Global rule')
      expect(call.systemAppend).not.toContain('Stale SHA rule')
      expect(call.systemAppend).not.toContain('Missing file rule')
      expect(call.systemAppend).not.toContain('Brand new')
    }
    // `review` saw only the unscoped rule (not `steps: ['implement']`).
    const reviewCalls = seenSystemAppends.filter((s) => s.label.endsWith(':review'))
    expect(reviewCalls).toHaveLength(2)
    for (const call of reviewCalls) {
      expect(call.systemAppend).toContain('Global rule')
      expect(call.systemAppend).not.toContain('Valid implement rule')
      expect(call.systemAppend).not.toContain('Brand new')
    }

    // Recovery after AIDE restart preserves the frozen lessonsSnapshot from state.json.
    const runStore = new RunStore(env.runsRoot(dir))
    const loaded = runStore.load(runId)!
    loaded.state.status = 'paused'
    loaded.state.result = null
    loaded.state.finishedAt = null
    loaded.state.current = 'implement'
    runStore.saveState(loaded.state)
    const restarted = new PipelineManager(env)
    const recovered = restarted.recover(dir)
    expect(recovered?.state.lessonsSnapshot).toEqual(state.lessonsSnapshot)
    expect(() => { (recovered!.state as { lessonsSnapshot?: unknown }).lessonsSnapshot = undefined }).toThrow(TypeError)
    expect(() => { (recovered!.state.lessonsSnapshot!.lessons[0] as { rule: string }).rule = 'mutated-after-recover' }).toThrow(TypeError)
    // Verify committedLessonsBefore was valid JSON before our simulated mid-run edit.
    expect(JSON.parse(committedLessonsBefore).version).toBe(1)
  })

  it('does not read or write memory files for non-opt-in machines, and warns cleanly on corrupt lessons.json for opt-in machines', async () => {
    // Non-opt-in machine ignores even a corrupt lessons.json and touches nothing in local memory.
    const plainDir = project('lessons-plain', guideExample())
    const plainMemDir = join(plainDir, '.aide', 'users', 'alice', 'memory')
    mkdirSync(join(plainDir, 'aide', 'memory'), { recursive: true })
    writeFileSync(join(plainDir, 'aide', 'memory', 'lessons.json'), '{corrupt', 'utf8')
    const plainEnv: ManagerEnvironment = { ...environment(happy), memoryDir: () => plainMemDir }
    const plainMgr = new PipelineManager(plainEnv)
    const plainRes = await plainMgr.start(plainDir, 'code-feature', { taskSpec: 'X', acceptance: [] })
    expect(plainRes.warnings.join('\n')).not.toContain('lessons')
    await until(() => plainMgr.activeRun(plainDir)?.isFinal() === true)
    expect(plainMgr.runState(plainDir, plainRes.runId)?.lessonsSnapshot).toBeUndefined()
    expect(existsSync(plainMemDir)).toBe(false)

    // Opt-in machine with corrupt lessons.json warns and completes without crashing.
    const optIn = guideExample()
    optIn.defaults = { ...optIn.defaults, lessons: true }
    const badDir = project('lessons-corrupt', optIn)
    mkdirSync(join(badDir, 'aide', 'memory'), { recursive: true })
    writeFileSync(join(badDir, 'aide', 'memory', 'lessons.json'), '{corrupt', 'utf8')
    const badMgr = new PipelineManager({ ...environment(happy), memoryDir: () => join(badDir, '.aide', 'users', 'alice', 'memory') })
    const badRes = await badMgr.start(badDir, 'code-feature', { taskSpec: 'X', acceptance: [] })
    expect(badRes.warnings.join('\n')).toContain('Could not load project lessons')
    await until(() => badMgr.activeRun(badDir)?.isFinal() === true)
    expect(badMgr.activeRun(badDir)?.state.result).toBe('success')
  })

  it('does not start executing steps if the run is stopped while recordUsage() is still pending', async () => {
    const machine = guideExample()
    machine.lessons = true
    const dir = project('lessons-stop-race', machine)
    const userMemoryDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const store = new MemoryStore(dir, userMemoryDir)
    await store.writeLessons({
      version: 1,
      lessons: [
        {
          id: 'rule-1',
          title: 'Rule 1',
          rule: 'Always check stop state.',
          createdAt: '2026-12-21T12:00:00.000Z',
          updatedAt: '2026-12-21T12:00:00.000Z'
        }
      ]
    })

    let resolveUsageStarted!: () => void
    const usageStarted = new Promise<void>((r) => { resolveUsageStarted = r })
    let releaseUsage!: () => void
    const usageGate = new Promise<void>((r) => { releaseUsage = r })

    const origRecordUsage = MemoryStore.prototype.recordUsage
    const spy = vi.spyOn(MemoryStore.prototype, 'recordUsage').mockImplementation(async function (this: MemoryStore, ...args) {
      resolveUsageStarted()
      await usageGate
      return origRecordUsage.apply(this, args)
    })

    let agentCalls = 0
    const baseEnv = environment((label) => { agentCalls += 1; return happy(label) })
    const manager = new PipelineManager({ ...baseEnv, memoryDir: () => userMemoryDir })

    try {
      const startPromise = manager.start(dir, 'code-feature', { taskSpec: 'X', acceptance: [] })
      await usageStarted
      // Stop the newly registered run while recordUsage() is still pending.
      await manager.stop(dir)
      expect(manager.activeRun(dir)?.state.status).toBe('stopped')

      releaseUsage()
      await startPromise
      // Yield a microtask turn to verify nothing resumed the stopped run.
      await Promise.resolve()
      expect(manager.activeRun(dir)?.state.status).toBe('stopped')
      expect(manager.activeRun(dir)?.state.history).toEqual([])
      expect(agentCalls).toBe(0)
      expect(store.readUsage()['rule-1']?.hits).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('defers resume() through the startup gate while recordUsage() is pending so steps execute exactly once', async () => {
    const machine = guideExample()
    machine.lessons = true
    const dir = project('lessons-resume-race', machine)
    const userMemoryDir = join(dir, '.aide', 'users', 'alice', 'memory')
    const store = new MemoryStore(dir, userMemoryDir)
    await store.writeLessons({
      version: 1,
      lessons: [
        {
          id: 'rule-1',
          title: 'Rule 1',
          rule: 'Never execute steps twice on startup resume.',
          createdAt: '2026-12-21T12:00:00.000Z',
          updatedAt: '2026-12-21T12:00:00.000Z'
        }
      ]
    })

    let resolveUsageStarted!: () => void
    const usageStarted = new Promise<void>((r) => { resolveUsageStarted = r })
    let releaseUsage!: () => void
    const usageGate = new Promise<void>((r) => { releaseUsage = r })

    let resolveHeadShaStarted!: () => void
    const headShaStarted = new Promise<void>((r) => { resolveHeadShaStarted = r })
    let releaseHeadSha!: () => void
    const headShaGate = new Promise<void>((r) => { releaseHeadSha = r })

    const origRecordUsage = MemoryStore.prototype.recordUsage
    const spy = vi.spyOn(MemoryStore.prototype, 'recordUsage').mockImplementation(async function (this: MemoryStore, ...args) {
      resolveUsageStarted()
      await usageGate
      return origRecordUsage.apply(this, args)
    })

    let headShaCalls = 0
    let implementCalls = 0
    const baseEnv = environment((label) => {
      if (label.endsWith(':implement')) implementCalls += 1
      return happy(label)
    })
    const manager = new PipelineManager({
      ...baseEnv,
      memoryDir: () => userMemoryDir,
      deps: (p) => {
        const d = baseEnv.deps(p)
        return {
          ...d,
          git: {
            ...d.git,
            headSha: async () => {
              headShaCalls += 1
              resolveHeadShaStarted()
              await headShaGate
              return 'base'
            }
          }
        }
      }
    })

    try {
      const startPromise = manager.start(dir, 'code-feature', { taskSpec: 'X', acceptance: [] })
      await usageStarted

      // Calling resume() while recordUsage() is pending must defer through the startup gate (not launch a second run.run()).
      manager.resume(dir)
      expect(headShaCalls).toBe(0)

      releaseUsage()
      await startPromise
      await headShaStarted
      expect(headShaCalls).toBe(1)

      releaseHeadSha()
      await until(() => manager.activeRun(dir)?.isFinal() === true)
      expect(manager.activeRun(dir)?.state.result).toBe('success')
      expect(headShaCalls).toBe(1)
      expect(implementCalls).toBe(1)
      expect(manager.activeRun(dir)?.state.history.filter((h) => h.node === 'implement')).toHaveLength(1)
      expect(store.readUsage()['rule-1']?.hits).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('PipelineManager model allowlist enforcement (REQ-7)', () => {
  it('enforces checkModelAllowed across validate, listMachines, start, reload, machineProblem, and checkHeadlessModel', async () => {
    const configs: Record<string, CliModelSharingConfig> = {
      'claude-code': { restrictModels: true, allowedModels: ['sonnet'], autoCheckModels: false },
      codex: { restrictModels: true, allowedModels: [], autoCheckModels: false },
      'open-code': { restrictModels: true, allowedModels: ['opencode/hy4-flash-free'], autoCheckModels: false },
      devin: { restrictModels: false, allowedModels: [], autoCheckModels: false }
    }

    const base = guideExample()
    const badMachine: MachineDefinition = {
      ...base,
      defaults: { ...base.defaults, cli: 'claude-code', model: 'opus' }
    }
    const dir = project('model-allowlist', badMachine)
    const baseEnv = environment(happy)
    const manager = new PipelineManager({
      ...baseEnv,
      headlessClis: () => ['claude-code', 'codex', 'open-code', 'devin'],
      checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, configs[cli])
    })
    const server = new McpServer(
      { name: 'aide', version: 't', instructions: '' },
      () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager }))
    )

    // checkHeadlessModel directly handles allowed, disallowed, default-only, unrestricted, omitted, and OpenCode #variant.
    expect(manager.checkHeadlessModel('claude-code', 'sonnet')).toBeNull()
    expect(manager.checkHeadlessModel('claude-code', undefined)).toBeNull()
    expect(manager.checkHeadlessModel('claude-code', '   ')).toBeNull()
    expect(manager.checkHeadlessModel('claude-code', 'opus')).toContain('Model "opus" is not allowed for CLI "claude-code"')
    expect(manager.checkHeadlessModel('codex', 'gpt-5')).toContain('restricted to its default model only')
    expect(manager.checkHeadlessModel('codex', undefined)).toBeNull()
    expect(manager.checkHeadlessModel('open-code', 'opencode/hy4-flash-free#high')).toBeNull()
    expect(manager.checkHeadlessModel('open-code', 'anthropic/claude-opus-5-5#high')).toContain('not allowed for CLI "open-code"')
    expect(manager.checkHeadlessModel('devin', 'any-model')).toBeNull()

    // pipeline_list, pipeline_validate, machineProblem, and pipeline_start all reject the disallowed defaults.model.
    const listed = await call(server, dir, 'pipeline_list')
    expect(listed.data?.machines).toEqual([expect.objectContaining({
      id: 'code-feature',
      valid: false,
      errors: expect.arrayContaining([expect.stringContaining('Model "opus" is not allowed for CLI "claude-code"')])
    })])

    const validated = await call(server, dir, 'pipeline_validate')
    expect(validated.data).toMatchObject({
      valid: false,
      machines: [expect.objectContaining({
        id: 'code-feature',
        errors: expect.arrayContaining([expect.stringContaining('Model "opus" is not allowed for CLI "claude-code"')])
      })]
    })

    expect(manager.machineProblem(dir, 'code-feature')).toContain('Model "opus" is not allowed for CLI "claude-code"')

    const started = await call(server, dir, 'pipeline_start', { machine: 'code-feature', params: { taskSpec: 'X', acceptance: [] } })
    expect(started.isError).toBe(true)
    expect(started.text).toContain('Model "opus" is not allowed for CLI "claude-code"')
    expect(manager.activeRun(dir)).toBeNull()

    // Updating the machine to an allowed model + OpenCode #variant passes validate, machineProblem, and start.
    const goodMachine: MachineDefinition = {
      ...base,
      defaults: { ...base.defaults, cli: 'claude-code', model: 'sonnet' },
      steps: base.steps.map((s) =>
        s.type === 'loop'
          ? {
              ...s,
              steps: s.steps.map((inner) =>
                inner.type === 'agent' && inner.id === 'review'
                  ? { ...inner, cli: 'open-code', model: 'opencode/hy4-flash-free#high' }
                  : inner
              )
            }
          : s
      )
    }
    writeFileSync(join(dir, 'aide', 'pipelines', 'code-feature.json'), JSON.stringify(goodMachine, null, 2))
    expect(manager.machineProblem(dir, 'code-feature')).toBeNull()

    // Pause a started run (via plan_wrong escalation) and verify reload() rejects introducing a disallowed model.
    const escalateManager = new PipelineManager({
      ...environment((label) =>
        label.endsWith(':implement')
          ? { structured: { status: 'plan_wrong', summary: 'pause here', docsChanged: [], pipelineIssues: [] } }
          : happy(label)
      ),
      headlessClis: () => ['claude-code', 'codex', 'open-code', 'devin'],
      checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, configs[cli])
    })
    await escalateManager.start(dir, 'code-feature', { taskSpec: 'X', acceptance: [] })
    await until(() => escalateManager.activeRun(dir)?.state.status === 'waiting')

    writeFileSync(join(dir, 'aide', 'pipelines', 'code-feature.json'), JSON.stringify(badMachine, null, 2))
    const reloadProblems = escalateManager.reload(dir)
    expect(reloadProblems.join('\n')).toContain('Model "opus" is not allowed for CLI "claude-code"')

    await escalateManager.abandon(dir, 'cleanup')
  })
})

describe('PipelineManager read-only runParams & runChangedFiles helpers', () => {
  it('returns live and stored run params without mutating internal state, and null for unknown runs', async () => {
    const dir = project('p-params-helper', guideExample())
    const env = environment((label) =>
      label.endsWith(':implement')
        ? { structured: { status: 'plan_wrong', summary: 'pause', docsChanged: [], pipelineIssues: [] } }
        : happy(label)
    )
    const manager = new PipelineManager(env)
    expect(manager.runParams(dir)).toBeNull()
    expect(manager.runParams(dir, 'missing-run')).toBeNull()

    const { runId } = await manager.start(dir, 'code-feature', { taskSpec: 'Spec A', acceptance: ['ok'] })
    await until(() => manager.activeRun(dir)?.state.status === 'waiting')

    const liveParams = manager.runParams(dir, runId)
    expect(liveParams).toEqual({ taskSpec: 'Spec A', acceptance: ['ok'] })
    // Mutating returned object must not affect live run params.
    liveParams!.taskSpec = 'MUTATED'
    expect(manager.runParams(dir)?.taskSpec).toBe('Spec A')

    // Updating params via escalation answer reflects in runParams and persists on disk.
    const esc = manager.activeRun(dir)!.pendingEscalation()!
    await manager.answer(dir, esc.id, { action: 'continue', text: 'go', by: 'user', params: { taskSpec: 'Spec B' } })
    await until(() => manager.activeRun(dir)?.isFinal() === true)
    expect(manager.runParams(dir, runId)).toEqual({ taskSpec: 'Spec B', acceptance: ['ok'] })

    // A fresh manager instance reads stored params.json from disk.
    const reader = new PipelineManager(env)
    expect(reader.runParams(dir)).toBeNull()
    expect(reader.runParams(dir, runId)).toEqual({ taskSpec: 'Spec B', acceptance: ['ok'] })
  })

  it('normalizes, deduplicates, sorts changed files, excludes aide/plans/, supports shadow mode, and falls back to null on errors', async () => {
    const dir = project('p-changed-files', guideExample())
    let statusResult: Array<{ path: string; kind: 'modified' | 'added'; staged: boolean; unstaged: boolean }> = [
      { path: '.\\src\\z.ts', kind: 'modified', staged: false, unstaged: true },
      { path: 'src/a.ts', kind: 'added', staged: false, unstaged: true },
      { path: 'src/a.ts', kind: 'modified', staged: true, unstaged: false },
      { path: 'aide/plans/my-plan.json', kind: 'modified', staged: false, unstaged: true },
      { path: 'aide/memory/lessons.json', kind: 'modified', staged: false, unstaged: true }
    ]
    let throwStatus = false
    const baseEnv = environment((label) =>
      label.endsWith(':implement')
        ? { structured: { status: 'plan_wrong', summary: 'pause', docsChanged: [], pipelineIssues: [] } }
        : happy(label)
    )
    const manager = new PipelineManager({
      ...baseEnv,
      deps: (p) => {
        const d = baseEnv.deps(p)
        return {
          ...d,
          git: {
            ...d.git,
            status: async () => {
              if (throwStatus) throw new Error('git broken')
              return statusResult
            }
          }
        }
      }
    })

    expect(await manager.runChangedFiles(dir)).toBeNull()
    expect(await manager.runChangedFiles(dir, 'no-such-run')).toBeNull()

    const { runId } = await manager.start(dir, 'code-feature', { taskSpec: 'X', acceptance: [] })
    await until(() => manager.activeRun(dir)?.state.status === 'waiting')

    expect(await manager.runChangedFiles(dir, runId)).toEqual(['src/a.ts', 'src/z.ts'])

    // Graceful null fallback when git.status throws.
    throwStatus = true
    expect(await manager.runChangedFiles(dir, runId)).toBeNull()
    throwStatus = false
    await manager.abandon(dir, 'cleanup')

    // Shadow mode (no-git): uses shadow.changes and excludes aide/plans/, falls back to null on error.
    let shadowThrows = false
    const shadowManager = new PipelineManager({
      ...baseEnv,
      gitSetup: async () => ({ mode: 'none' }),
      deps: (p) => {
        const d = baseEnv.deps(p)
        return {
          ...d,
          shadow: {
            snapshot: async () => ({ project: 'snap1' }),
            diff: async () => '',
            changes: async () => {
              if (shadowThrows) throw new Error('shadow failed')
              return [
                { path: 'src\\shadow.ts', kind: 'modified', staged: false, unstaged: true },
                { path: 'aide/plans/p.json', kind: 'modified', staged: false, unstaged: true }
              ]
            },
            remove: async () => {},
            removeLeftovers: async () => {}
          } as unknown as ShadowStore
        }
      }
    })
    const { runId: shadowRunId } = await shadowManager.start(dir, 'code-feature', { taskSpec: 'Shadow', acceptance: [] })
    await until(() => shadowManager.activeRun(dir)?.state.status === 'waiting')
    expect(await shadowManager.runChangedFiles(dir, shadowRunId)).toEqual(['src/shadow.ts'])
    shadowThrows = true
    expect(await shadowManager.runChangedFiles(dir, shadowRunId)).toBeNull()
    await shadowManager.abandon(dir, 'cleanup')
  })
})
