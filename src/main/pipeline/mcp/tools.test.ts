import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { AIDE_WORK_INSTRUCTION, CODEX_SESSION_CONTEXT_TOOL, ORCHESTRATOR_RULES, SHORT_CACHE_TEXT, buildPipelineTools, codexDiscoveryCue, codexSessionContextText, codexSessionStartHookOutput, serverInstructions } from './tools'
import { McpServer, type ToolContext } from './protocol'
import { pipelineEvents } from '../events'
import { orchestrators } from '../orchestrators'
import { logEvent } from '../../diagnostics'
import { getProjectUserPath } from '../../config/projectUserData'
import { ALL_FEATURES_ON } from '../../../shared/features'
import type { RunReport } from '../engine/runner'

vi.mock('../../diagnostics', () => ({ logEvent: vi.fn() }))

const helloDescription = (workInstruction?: () => string): string =>
  buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', workInstruction })).find((t) => t.name === 'pipeline_hello')!.description

describe('work instruction', () => {
  it("server instructions carry AIDE's instruction by default and the override when set", () => {
    expect(serverInstructions()).toContain(AIDE_WORK_INSTRUCTION)
    const custom = serverInstructions('Use pipelines only when I ask.')
    expect(custom).toContain('Use pipelines only when I ask.')
    expect(custom).not.toContain(AIDE_WORK_INSTRUCTION)
  })

  it('an empty override leaves no instruction and keeps the rest', () => {
    const text = serverInstructions('  ')
    expect(text).not.toContain(AIDE_WORK_INSTRUCTION)
    expect(text).not.toContain('  ')
    expect(text).toContain('pipeline_hello')
    expect(text).toContain('aide_guide')
  })

  it('the pipeline_hello description stays concise and omits the duplicated workInstruction', () => {
    expect(helloDescription()).not.toContain(AIDE_WORK_INSTRUCTION)
    expect(helloDescription(() => 'Only when asked.')).not.toContain('Only when asked.')
    expect(helloDescription(() => '')).toBe(helloDescription())
    expect(helloDescription()).toContain('Start here for pipeline orchestration.')
  })

  it('keeps serverInstructions compact first-sentence index within 240 chars', () => {
    const text = serverInstructions()
    const firstSentence = text.slice(0, text.indexOf('. ') + 1)
    expect(firstSentence.length).toBeGreaterThan(0)
    expect(firstSentence.length).toBeLessThanOrEqual(240)
    expect(firstSentence).toContain('aide_guide')
    expect(firstSentence).toContain('plan_*')
    expect(firstSentence).toContain('pipeline_*')
    expect(firstSentence).toContain('subagent_*')
    expect(firstSentence).toContain('models_list')
    expect(firstSentence).not.toContain('agent_spawn')
    expect(text).toContain('models_list')
    expect(text).toContain('shell')

    for (const scope of ['all', 'core', 'orchestration'] as const) {
      const scoped = serverInstructions(AIDE_WORK_INSTRUCTION, ALL_FEATURES_ON, scope)
      const scopedFirst = scoped.slice(0, scoped.indexOf('. ') + 1)
      expect(scopedFirst.length).toBeGreaterThan(0)
      expect(scopedFirst.length).toBeLessThanOrEqual(240)
    }
  })

  it('initialize reads instructions given as a function at every call', async () => {
    let current = 'first'
    const server = new McpServer({ name: 'aide', version: 't', instructions: () => current }, () => [])
    const init = async (): Promise<unknown> => {
      const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { projectPath: 'p', connectionId: 'c', tabId: null })
      return (reply as { result: { instructions: string } }).result.instructions
    }
    expect(await init()).toBe('first')
    current = 'second'
    expect(await init()).toBe('second')
  })

  it('aide_session_context is hidden from tools/list and returns live Codex SessionStart JSON', async () => {
    let instruction = AIDE_WORK_INSTRUCTION
    const server = new McpServer(
      { name: 'aide', version: 't', instructions: () => serverInstructions(instruction) },
      () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', workInstruction: () => instruction }))
    )
    const reqCtx = { projectPath: 'p', connectionId: 'c', tabId: 'tab-1' }
    const listed = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, reqCtx) as { result: { tools: Array<{ name: string }> } }
    expect(listed.result.tools.map((t) => t.name)).not.toContain(CODEX_SESSION_CONTEXT_TOOL)

    const callContext = async (): Promise<{ hookSpecificOutput: { hookEventName: string; additionalContext: string } }> => {
      const reply = await server.handle(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: CODEX_SESSION_CONTEXT_TOOL, arguments: {} } },
        reqCtx
      ) as { result: { content: Array<{ text: string }>; isError?: boolean } }
      expect(reply.result.isError).toBeUndefined()
      return JSON.parse(reply.result.content[0].text)
    }

    const first = await callContext()
    expect(first.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(first.hookSpecificOutput.additionalContext).toBe(codexSessionContextText(AIDE_WORK_INSTRUCTION))
    expect(first.hookSpecificOutput.additionalContext).toContain(serverInstructions(AIDE_WORK_INSTRUCTION))
    expect(first.hookSpecificOutput.additionalContext).toContain('mcp__aide')
    expect(first.hookSpecificOutput.additionalContext).toContain(codexDiscoveryCue())

    // Live updates (including UTF-8 and empty override) reach subsequent calls (e.g. post-compact).
    instruction = 'Используй пайплайны — всегда.'
    const updated = await callContext()
    expect(updated.hookSpecificOutput.additionalContext).toContain('Используй пайплайны — всегда.')
    expect(updated.hookSpecificOutput.additionalContext).not.toContain(AIDE_WORK_INSTRUCTION)

    instruction = ''
    const cleared = await callContext()
    expect(cleared.hookSpecificOutput.additionalContext).toBe(JSON.parse(codexSessionStartHookOutput('')).hookSpecificOutput.additionalContext)
    expect(cleared.hookSpecificOutput.additionalContext).not.toContain(AIDE_WORK_INSTRUCTION)
    expect(cleared.hookSpecificOutput.additionalContext).toContain('mcp__aide')
  })
})

describe('waiting for events', () => {
  const PROJECT = '/projects/tools-wait'
  const context = (extra: Partial<ToolContext> = {}): ToolContext => ({ projectPath: PROJECT, connectionId: 'c', tabId: null, clientInfo: null, ...extra })
  const handler = (name: string, manager?: object): ((args: Record<string, unknown>, ctx?: ToolContext) => Promise<{ text: string }>) => {
    const tool = buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager: manager as never })).find((t) => t.name === name)!
    return async (args, ctx = context()) => tool.handler(args, ctx)
  }
  const mcp = (): McpServer => new McpServer({ name: 'aide', version: 't', instructions: '' }, () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l' })))
  const waitCall = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'pipeline_wait', arguments: { timeoutSec: 30 } } }
  /** Live waiters: a progress event is covered by none of them, so they all count as "other". */
  const liveWaiters = (): number => {
    const { delivery } = pipelineEvents.publish(PROJECT, 'probe', 'node_started', {})
    return delivery.covering + delivery.other
  }

  afterEach(() => {
    pipelineEvents.reset(PROJECT)
    vi.mocked(logEvent).mockClear()
  })

  it('a wait scoped to a run returns a plan_attention emitted while it waits', async () => {
    const pending = handler('pipeline_wait')({ runId: 'run-1', timeoutSec: 30 })
    const { event } = pipelineEvents.publish(PROJECT, 'plan:p1', 'plan_attention', { plan: 'p1', kind: 'wake' })
    expect(JSON.parse((await pending).text)).toMatchObject({ id: event.id, type: 'plan_attention', runId: 'plan:p1' })
  })

  it('a wait scoped to a run ignores events of other runs', async () => {
    const controller = new AbortController()
    const pending = handler('pipeline_wait')({ runId: 'run-1', timeoutSec: 30 }, context({ signal: controller.signal }))
    expect(pipelineEvents.publish(PROJECT, 'run-2', 'escalation', {}).delivery).toEqual({ covering: 0, other: 1, handedTo: 0 })
    controller.abort('cancelled')
    await pending
  })

  it('pipeline_answer with wait returns a plan_attention emitted while it waits', async () => {
    const manager = {
      activeRun: () => ({ runId: 'run-1' }),
      answer: async () => { setImmediate(() => pipelineEvents.emit(PROJECT, 'plan:p1', 'plan_attention', { plan: 'p1' })) }
    }
    const { text } = await handler('pipeline_answer', manager)({ escalationId: 'esc', action: 'continue', wait: 30 })
    const parsed = JSON.parse(text)
    expect(parsed).toMatchObject({ ok: true, runId: 'run-1', since: 0, event: { type: 'plan_attention', runId: 'plan:p1' } })
  })

  it('pipeline_resume with wait returns a plan_attention emitted while it waits', async () => {
    const manager = {
      activeRun: () => ({ runId: 'run-1' }),
      resume: () => { setImmediate(() => pipelineEvents.emit(PROJECT, 'plan:p1', 'plan_attention', { plan: 'p1' })) }
    }
    const { text } = await handler('pipeline_resume', manager)({ wait: 30 })
    const parsed = JSON.parse(text)
    expect(parsed).toMatchObject({ ok: true, runId: 'run-1', since: 0, event: { type: 'plan_attention', runId: 'plan:p1' } })
  })

  it('pipeline_start with wait does not return a plan_attention raised before the start', async () => {
    const pre = pipelineEvents.publish(PROJECT, 'plan:p1', 'plan_attention', { plan: 'p1', reason: 'stale' }).event
    const manager = { start: async () => { pipelineEvents.emit(PROJECT, 'run-1', 'run_finished', { result: 'success' }); return { runId: 'run-1', warnings: [] } } }
    const { text } = await handler('pipeline_start', manager)({ machine: 'm', wait: 30 })
    const parsed = JSON.parse(text)
    expect(parsed).toMatchObject({ runId: 'run-1', since: pre.id, event: { type: 'run_finished', runId: 'run-1' } })
  })

  it('pipeline_start with wait returns a plan_attention raised after the start', async () => {
    const manager = { start: async () => { setImmediate(() => pipelineEvents.emit(PROJECT, 'plan:p1', 'plan_attention', { plan: 'p1' })); return { runId: 'run-1', warnings: [] } } }
    const { text } = await handler('pipeline_start', manager)({ machine: 'm', wait: 30 })
    const parsed = JSON.parse(text)
    expect(parsed).toMatchObject({ runId: 'run-1', since: 0, event: { type: 'plan_attention', runId: 'plan:p1' } })
  })

  it('reports each event it hands over', async () => {
    const handed: number[] = []
    const pending = handler('pipeline_wait')({ timeoutSec: 30 }, context({ onEventHandedOut: (event) => { handed.push(event.id) } }))
    const { event } = pipelineEvents.publish(PROJECT, 'run-1', 'escalation', {})
    await pending
    expect(handed).toEqual([event.id])
  })

  it('counts a backlog event as handed out', async () => {
    const { event } = pipelineEvents.publish(PROJECT, 'run-1', 'escalation', {})
    await handler('pipeline_wait')({ runId: 'run-1' })
    expect(pipelineEvents.wasHandedOut(PROJECT, event.id)).toBe(true)
  })

  it('leaves no listener after notifications/cancelled and sends no response', async () => {
    const server = mcp()
    const requestContext = { projectPath: PROJECT, connectionId: 'conn-1', tabId: 'tab-1' }
    const pending = server.handle(waitCall, requestContext)
    expect(liveWaiters()).toBe(1)

    await expect(server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }, requestContext)).resolves.toBeNull()

    expect(liveWaiters()).toBe(0)
    await expect(pending).resolves.toBeNull()
    expect(logEvent).toHaveBeenCalledWith('pipeline-wait-ended', expect.objectContaining({ via: 'mcp', reason: 'cancelled', tabId: 'tab-1' }))
  })

  it('a cancellation for another connection or request does not touch the wait', async () => {
    const server = mcp()
    const owner = { projectPath: PROJECT, connectionId: 'conn-1', tabId: null }
    const pending = server.handle(waitCall, owner)

    await server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }, { ...owner, connectionId: 'conn-2' })
    await server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 8 } }, owner)
    expect(liveWaiters()).toBe(1)

    pipelineEvents.emit(PROJECT, 'run-1', 'run_failed', {})
    expect(JSON.stringify(await pending)).toContain('run_failed')
  })

  it('leaves no listener when the connection of the call closes', async () => {
    const connection = new AbortController()
    const pending = mcp().handle(waitCall, { projectPath: PROJECT, connectionId: 'c', tabId: null, signal: connection.signal })
    expect(liveWaiters()).toBe(1)

    connection.abort('connection-closed')

    expect(liveWaiters()).toBe(0)
    await expect(pending).resolves.toBeNull()
    expect(logEvent).toHaveBeenCalledWith('pipeline-wait-ended', expect.objectContaining({ reason: 'connection-closed' }))
  })

  it('does not start waiting for a call already cancelled', async () => {
    const controller = new AbortController()
    controller.abort('cancelled')
    pipelineEvents.emit(PROJECT, 'run-1', 'escalation', {})
    const handed: number[] = []
    await handler('pipeline_wait')({ timeoutSec: 30 }, context({ signal: controller.signal, onEventHandedOut: (e) => { handed.push(e.id) } }))
    expect(handed).toEqual([])
    expect(liveWaiters()).toBe(0)
  })
})

describe('enabled CLIs exposure', () => {
  const ctx: ToolContext = { projectPath: '/projects/clis', connectionId: 'c', tabId: null, clientInfo: null }
  const callTool = async (name: string, enabled: Array<{ id: string; name: string }>, args: Record<string, unknown> = {}) => {
    const tool = buildPipelineTools(() => ({
      aideVersion: 't',
      launcherPath: 'l',
      enabledClis: () => enabled,
      authoringGuide: () => '# Guide body',
      planGuide: () => '# Plan body'
    })).find((t) => t.name === name)!
    return tool.handler(args, ctx)
  }

  it('lists only enabled CLIs in pipeline_hello, aide_guide(pipeline/plan), and pipeline_schema', async () => {
    const onlyOpenCode = [{ id: 'open-code', name: 'OpenCode 2' }]

    const hello = await callTool('pipeline_hello', onlyOpenCode)
    expect(hello.text).toContain('Enabled headless CLIs: open-code (OpenCode 2).')
    expect(hello.text).not.toContain('codex')

    const guide = await callTool('aide_guide', onlyOpenCode, { topic: 'pipeline' })
    expect(guide.text).toContain('## Enabled CLIs in this AIDE')
    expect(guide.text).toContain('- `open-code` (OpenCode 2)')
    expect(guide.text.indexOf('## Enabled CLIs in this AIDE')).toBeLessThan(guide.text.indexOf('# Guide body'))

    const planGuide = await callTool('aide_guide', onlyOpenCode, { topic: 'plan' })
    expect(planGuide.text).toContain('## Enabled CLIs in this AIDE')
    expect(planGuide.text).toContain('- `open-code` (OpenCode 2)')

    const schema = JSON.parse((await callTool('pipeline_schema', onlyOpenCode)).text)
    expect(schema.properties.defaults.properties.cli.enum).toEqual(['open-code'])
    expect(schema.$defs.agent.properties.cli.enum).toEqual(['open-code'])
    const commitDef = schema.$defs.step.oneOf.find((s: { properties?: { type?: { const?: string } } }) => s.properties?.type?.const === 'commit')
    expect(commitDef.properties.reviewer.properties.cli.enum).toEqual(['open-code'])
  })
})

describe('MCP safety fixes (§3.1)', () => {
  const ctx: ToolContext = { projectPath: '/projects/safety', connectionId: 'c', tabId: null, clientInfo: null }

  it('pipeline_stop strictly validates mode and never falls through to abandon', async () => {
    const pause = vi.fn()
    const stop = vi.fn(async () => {})
    const abandon = vi.fn(async () => [])
    const tool = buildPipelineTools(() => ({
      aideVersion: 't',
      launcherPath: 'l',
      manager: { pause, stop, abandon } as never
    })).find((t) => t.name === 'pipeline_stop')!

    for (const args of [{}, { mode: undefined }, { mode: '' }, { mode: 'cancel' }, { mode: 'PAUSE' }, { mode: 123 }]) {
      const res = await tool.handler(args as Record<string, unknown>, ctx)
      expect(res.isError).toBe(true)
      expect(res.text).toBe('"mode" must be one of "pause", "stop", or "abandon".')
    }
    expect(pause).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
    expect(abandon).not.toHaveBeenCalled()

    expect(await tool.handler({ mode: 'pause' }, ctx)).toEqual({ text: JSON.stringify({ ok: true, mode: 'pause' }) })
    expect(pause).toHaveBeenCalledTimes(1)
    expect(await tool.handler({ mode: 'stop' }, ctx)).toEqual({ text: JSON.stringify({ ok: true, mode: 'stop' }) })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(await tool.handler({ mode: 'abandon', reason: 'done' }, ctx)).toEqual({
      text: JSON.stringify({ ok: true, mode: 'abandon', uncommitted: [], clean: true })
    })
    expect(abandon).toHaveBeenCalledTimes(1)
  })

  it('pipeline_output validates pagination, avoids JSON key sniffing, and returns pure structured JSON', async () => {
    const agentOutput = { status: 'done', output: 'agent-field-named-output', log: 'agent-field-named-log' }
    const longLog = 'L'.repeat(500) + 'TAIL_END'
    const longAgent = { status: 'done', summary: 'S'.repeat(600) }
    const manager = {
      output: (_p: string, step: string, visit?: number) => {
        if (step === 'agentWithOutputKey') {
          return { runId: 'r1', step, visit: visit ?? 1, stepType: 'agent', output: agentOutput, artifactPath: '/runs/r1/outputs/agentWithOutputKey-1.json' }
        }
        if (step === 'longAgent') {
          return { runId: 'r1', step, visit: visit ?? 1, stepType: 'agent', output: longAgent, artifactPath: '/runs/r1/outputs/longAgent-1.json' }
        }
        if (step === 'checks') {
          return { runId: 'r1', step, visit: visit ?? 1, stepType: 'check', output: { exitCode: 1, output: longLog }, artifactPath: '/runs/r1/checks/checks-1.log' }
        }
        if (step === 'plainString') {
          return { runId: 'r1', step, visit: visit ?? 1, stepType: null, output: 'hello plain string', artifactPath: null }
        }
        return null
      },
      checkLog: (_p: string, _r: string, step: string) => step === 'checks' ? longLog : ''
    }
    const tool = buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager: manager as never })).find((t) => t.name === 'pipeline_output')!

    // Pagination & visit validation
    expect((await tool.handler({ step: 'checks', offset: -1 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ step: 'checks', offset: 1.5 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ step: 'checks', offset: '0' }, ctx)).isError).toBe(true)
    expect((await tool.handler({ step: 'checks', maxChars: 199 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ step: 'checks', maxChars: 50_001 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ step: 'checks', maxChars: 250.5 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ step: 'checks', visit: 0 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ step: 'checks', visit: 1.5 }, ctx)).isError).toBe(true)

    // Agent JSON with `.output` and `.log` fields must NOT trigger check-log tail mode.
    const agentRes = await tool.handler({ step: 'agentWithOutputKey' }, ctx)
    expect(agentRes.isError).toBeUndefined()
    expect(JSON.parse(agentRes.text)).toEqual({
      runId: 'r1',
      step: 'agentWithOutputKey',
      visit: 1,
      stepType: 'agent',
      output: agentOutput,
      truncated: false,
      totalChars: JSON.stringify(agentOutput).length
    })

    // Oversized structured output pages serialized JSON with outputText + path.
    const pagedAgentRes = await tool.handler({ step: 'longAgent', maxChars: 200 }, ctx)
    expect(pagedAgentRes.isError).toBeUndefined()
    const pagedAgent = JSON.parse(pagedAgentRes.text)
    expect(pagedAgent).toMatchObject({
      runId: 'r1',
      step: 'longAgent',
      visit: 1,
      stepType: 'agent',
      truncated: true,
      totalChars: JSON.stringify(longAgent).length,
      offset: 0,
      nextOffset: 200,
      path: '/runs/r1/outputs/longAgent-1.json'
    })
    expect(pagedAgent.outputText.length).toBe(200)
    expect(pagedAgent.output).toBeUndefined()

    // Explicit offset > 0 on small structured output also returns outputText.
    const offsetAgentRes = await tool.handler({ step: 'agentWithOutputKey', offset: 5, maxChars: 200 }, ctx)
    expect(JSON.parse(offsetAgentRes.text)).toMatchObject({
      stepType: 'agent',
      offset: 5,
      truncated: true,
      nextOffset: null,
      path: '/runs/r1/outputs/agentWithOutputKey-1.json'
    })

    // Check log defaults to tail when offset is omitted, includes path when truncated.
    const checkTailRes = await tool.handler({ step: 'checks', maxChars: 200 }, ctx)
    expect(checkTailRes.isError).toBeUndefined()
    expect(JSON.parse(checkTailRes.text)).toEqual({
      runId: 'r1',
      step: 'checks',
      visit: 1,
      stepType: 'check',
      exitCode: 1,
      output: longLog.slice(longLog.length - 200),
      truncated: true,
      totalChars: longLog.length,
      offset: longLog.length - 200,
      nextOffset: null,
      path: '/runs/r1/checks/checks-1.log'
    })

    // Explicit offset pages check log from that offset forward.
    const checkHeadRes = await tool.handler({ step: 'checks', offset: 0, maxChars: 200 }, ctx)
    expect(JSON.parse(checkHeadRes.text)).toMatchObject({
      stepType: 'check',
      exitCode: 1,
      output: longLog.slice(0, 200),
      truncated: true,
      totalChars: longLog.length,
      offset: 0,
      nextOffset: 200,
      path: '/runs/r1/checks/checks-1.log'
    })

    // Plain string output from non-check step returns pure JSON without path when not truncated.
    const stringRes = await tool.handler({ step: 'plainString' }, ctx)
    expect(JSON.parse(stringRes.text)).toEqual({
      runId: 'r1',
      step: 'plainString',
      visit: 1,
      stepType: null,
      output: 'hello plain string',
      truncated: false,
      totalChars: 18,
      offset: 0,
      nextOffset: null
    })
  })

  it('pipeline_smoke forwards signal, returns pure JSON, and sets isError when ok is false', async () => {
    let seenSignal: AbortSignal | undefined
    const controller = new AbortController()
    const smoke = vi.fn(async (_projectPath: string, machineId: string, _ping: boolean, options?: { signal?: AbortSignal }) => {
      seenSignal = options?.signal
      if (machineId === 'good') {
        return { machineId, ok: true, validation: { ok: true, errors: [] }, clis: [], checks: [] }
      }
      return { machineId, ok: false, error: `Unknown machine "${machineId}".`, validation: { ok: false, errors: [`Unknown machine "${machineId}".`] }, clis: [], checks: [] }
    })
    const tool = buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', smoke })).find((t) => t.name === 'pipeline_smoke')!

    const okRes = await tool.handler({ machineId: 'good' }, { ...ctx, signal: controller.signal })
    expect(okRes.isError).toBeUndefined()
    expect(seenSignal).toBe(controller.signal)
    expect(JSON.parse(okRes.text)).toEqual({ machineId: 'good', ok: true, validation: { ok: true, errors: [] }, clis: [], checks: [] })

    const errRes = await tool.handler({ machineId: 'missing' }, ctx)
    expect(errRes.isError).toBe(true)
    expect(JSON.parse(errRes.text)).toMatchObject({ machineId: 'missing', ok: false, error: 'Unknown machine "missing".' })
  })
})

describe('bounded reports and cached memory counters (§4.1)', () => {
  const tempDirs: string[] = []
  const makeTempProject = (): { projectPath: string; ctx: ToolContext } => {
    const projectPath = mkdtempSync(join(tmpdir(), 'aide-tools-41-'))
    tempDirs.push(projectPath)
    return {
      projectPath,
      ctx: { projectPath, connectionId: 'c1', tabId: null, clientInfo: null }
    }
  }

  const makeRunReport = (runId: string, overrides: Partial<RunReport> = {}): RunReport => ({
    runId,
    machine: { id: 'code-feature', name: 'Code feature' },
    params: { taskSpec: 'SECRET_PARAM_SHOULD_BE_STRIPPED' },
    result: 'success',
    startedAt: '2026-12-21T10:00:00.000Z',
    finishedAt: '2026-12-21T10:05:00.000Z',
    startCommit: null,
    costUsd: 0.12,
    commits: [],
    visits: [{ node: 'implement', visit: 1, outcome: 'pass', durationMs: 1000, costUsd: 0.12, error: null }],
    loops: {},
    summaries: [{ node: 'implement', visit: 1, summary: 'Done.' }],
    nonBlockingFindings: [],
    checks: [],
    pipelineIssues: [],
    amendments: [],
    escalations: [],
    ...overrides
  })

  afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  it('pipeline_report defaults runId to active run, then latest run, or fails when none exist', async () => {
    const { ctx } = makeTempProject()
    let active: { runId: string } | null = { runId: 'run-active' }
    let recent: Array<{ runId: string }> = [{ runId: 'run-latest' }, { runId: 'run-older' }]
    const reports: Record<string, RunReport> = {
      'run-active': makeRunReport('run-active'),
      'run-latest': makeRunReport('run-latest')
    }
    const manager = {
      activeRun: () => active,
      runs: () => recent,
      report: (_p: string, id: string) => reports[id] ?? null
    }
    const tool = buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager: manager as never }))
      .find((t) => t.name === 'pipeline_report')!

    // Active run takes precedence when runId omitted.
    const activeRes = await tool.handler({}, ctx)
    expect(activeRes.isError).toBeUndefined()
    expect(JSON.parse(activeRes.text)).toMatchObject({ runId: 'run-active', durationMin: 5 })

    // Falls back to latest run when no active run.
    active = null
    const latestRes = await tool.handler({}, ctx)
    expect(latestRes.isError).toBeUndefined()
    expect(JSON.parse(latestRes.text)).toMatchObject({ runId: 'run-latest' })

    // Fails cleanly when no runs exist.
    recent = []
    const noneRes = await tool.handler({}, ctx)
    expect(noneRes).toEqual({ text: 'No runs found.', isError: true })
  })

  it('pipeline_report validates pagination, strips params, pages and spills sanitized detail JSON via SpillStore', async () => {
    const { projectPath, ctx } = makeTempProject()
    const smallReport = makeRunReport('run-small')
    const bigReport = makeRunReport('run-big', {
      nonBlockingFindings: Array.from({ length: 40 }, (_, i) => `Finding ${i}: ${'F'.repeat(50)}`)
    })
    const manager = {
      activeRun: () => null,
      runs: () => [{ runId: 'run-big' }],
      report: (_p: string, id: string) => (id === 'run-small' ? smallReport : id === 'run-big' ? bigReport : null)
    }
    const tool = buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'l', manager: manager as never }))
      .find((t) => t.name === 'pipeline_report')!

    // Pagination validation
    expect((await tool.handler({ runId: 'run-small', detail: true, offset: -1 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ runId: 'run-small', detail: true, maxChars: 199 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ runId: 'run-small', detail: true, maxChars: 50_001 }, ctx)).isError).toBe(true)
    expect((await tool.handler({ runId: '' }, ctx)).isError).toBe(true)

    // Small detail fits inline -> returns sanitized full JSON directly with params stripped.
    const inlineRes = await tool.handler({ runId: 'run-small', detail: true }, ctx)
    expect(inlineRes.isError).toBeUndefined()
    const inlineParsed = JSON.parse(inlineRes.text) as Record<string, unknown>
    expect(inlineParsed.runId).toBe('run-small')
    expect(inlineParsed.params).toBeUndefined()
    expect(inlineRes.text).not.toContain('SECRET_PARAM_SHOULD_BE_STRIPPED')

    // Large detail over maxChars -> pages serialized sanitized JSON and spills to SpillStore (not raw report.json).
    const pagedRes = await tool.handler({ runId: 'run-big', detail: true, maxChars: 400 }, ctx)
    expect(pagedRes.isError).toBeUndefined()
    const paged = JSON.parse(pagedRes.text) as {
      runId: string
      machine: string
      result: string
      reportText: string
      truncated: boolean
      totalChars: number
      offset: number
      nextOffset: number | null
      path: string
    }
    expect(paged).toMatchObject({
      runId: 'run-big',
      machine: 'code-feature',
      result: 'success',
      truncated: true,
      offset: 0,
      nextOffset: 400
    })
    expect(paged.reportText.length).toBe(400)
    expect(paged.path).toContain(getProjectUserPath(projectPath, 'mcp-spill'))
    expect(paged.path).not.toContain('report.json')
    const spilled = JSON.parse(readFileSync(paged.path, 'utf8')) as Record<string, unknown>
    expect(spilled.runId).toBe('run-big')
    expect(spilled.params).toBeUndefined()
    expect(JSON.stringify(spilled)).not.toContain('SECRET_PARAM_SHOULD_BE_STRIPPED')

    // Non-fatal spill failure returns persistError without throwing.
    const { projectPath: brokenProject, ctx: brokenCtx } = makeTempProject()
    const spillRoot = getProjectUserPath(brokenProject, 'mcp-spill')
    mkdirSync(dirname(spillRoot), { recursive: true })
    writeFileSync(spillRoot, 'block-dir', 'utf8')
    const fallbackRes = await tool.handler({ runId: 'run-big', detail: true, maxChars: 400 }, brokenCtx)
    expect(fallbackRes.isError).toBeUndefined()
    const fallback = JSON.parse(fallbackRes.text) as { reportText: string; path?: string; persistError?: string }
    expect(fallback.reportText.length).toBe(400)
    expect(fallback.path).toBeUndefined()
    expect(typeof fallback.persistError).toBe('string')
  })

  it('surfaces non-zero cached memory counts in pipeline_hello and plan_status only when pipelines are enabled', async () => {
    const { ctx } = makeTempProject()
    let summary = { pendingCandidates: 0, openNotes: 0, staleLessons: 0 }
    const cachedSummary = vi.fn(async () => ({ ...summary }))
    const memory = { cachedSummary } as never
    const plans = {
      status: () => ({ id: 'p1', title: 'Plan', state: 'approved', revision: 1, active: true })
    } as never

    const callWith = async (toolName: string, features = ALL_FEATURES_ON) => {
      const tool = buildPipelineTools(() => ({ aideVersion: '1.0', launcherPath: 'L', memory, plans, features }))
        .find((t) => t.name === toolName)!
      return tool.handler({}, ctx)
    }

    // All zeros -> omitted from both pipeline_hello and plan_status.
    const helloZero = await callWith('pipeline_hello')
    expect(helloZero.text).not.toContain('Pipeline memory:')
    const planZero = JSON.parse((await callWith('plan_status')).text) as Record<string, unknown>
    expect(planZero.memory).toBeUndefined()

    // Non-zero counts with pipelines enabled -> surfaced in both.
    summary = { pendingCandidates: 2, openNotes: 1, staleLessons: 3 }
    const helloNonZero = await callWith('pipeline_hello')
    expect(helloNonZero.text).toContain('Pipeline memory: 2 pending candidates, 1 open note, 3 stale lessons (memory_proposals / memory_list).')
    const planNonZero = JSON.parse((await callWith('plan_status')).text) as { memory?: typeof summary }
    expect(planNonZero.memory).toEqual({ pendingCandidates: 2, openNotes: 1, staleLessons: 3 })

    // Pipelines disabled -> plan_status omits memory and never calls cachedSummary.
    cachedSummary.mockClear()
    const planNoPipelines = JSON.parse((await callWith('plan_status', { ...ALL_FEATURES_ON, pipelines: false })).text) as Record<string, unknown>
    expect(planNoPipelines.memory).toBeUndefined()
    expect(cachedSummary).not.toHaveBeenCalled()
  })
})

describe('pure JSON contracts, flat pipeline_wait & cursors (§4.2)', () => {
  const PROJECT = '/projects/pure-json'
  const ctx = (extra: Partial<ToolContext> = {}): ToolContext => ({
    projectPath: PROJECT,
    connectionId: 'c',
    tabId: null,
    clientInfo: null,
    ...extra
  })

  afterEach(() => {
    pipelineEvents.reset(PROJECT)
  })

  it('pipeline_wait always returns valid flat JSON for event, user_input, timeout, and short_cache', async () => {
    let ttl: '5m' | '1h' | null = '1h'
    let tick: string | null = 'Plan p 1/3, implement (running), 2 min'
    const waitTool = buildPipelineTools(() => ({
      aideVersion: '1.0',
      launcherPath: 'L',
      cacheTtl: () => ttl,
      plans: { tickLine: () => tick } as never
    })).find((t) => t.name === 'pipeline_wait')!

    // 1. Delivered PipelineEvent
    const published = pipelineEvents.publish(PROJECT, 'run-1', 'escalation', { node: 'implement' }).event
    const eventRes = await waitTool.handler({ runId: 'run-1', since: 0, timeoutSec: 5 }, ctx())
    expect(eventRes.isError).toBeUndefined()
    expect(JSON.parse(eventRes.text)).toEqual(published)

    // 2. user_input includes since (wait registers its listener synchronously; submit immediately)
    const inputPending = waitTool.handler({ runId: 'run-1', since: published.id, timeoutSec: 30 }, ctx({ tabId: 'tab-u' }))
    orchestrators.userInput('tab-u', 'hi\r')
    const inputRes = await inputPending
    expect(JSON.parse(inputRes.text)).toEqual({
      type: 'user_input',
      since: published.id,
      summary: expect.stringContaining('Wait again afterwards')
    })

    // 3. timeout with active state
    const timeoutController = new AbortController()
    timeoutController.abort('timeout-sim')
    const timeoutRes = await waitTool.handler({ since: 12, timeoutSec: 5 }, ctx({ signal: timeoutController.signal }))
    expect(JSON.parse(timeoutRes.text)).toEqual({
      type: 'timeout',
      since: 12,
      state: 'Plan p 1/3, implement (running), 2 min',
      action: 'wait_again',
      summary: 'Plan p 1/3, implement (running), 2 min. No event: all is in order and nothing needs checking. Wait again with the same since.'
    })

    // 3b. timeout with null state
    tick = null
    const timeoutNullRes = await waitTool.handler({ since: 0, timeoutSec: 5 }, ctx({ signal: timeoutController.signal }))
    expect(JSON.parse(timeoutNullRes.text)).toEqual({
      type: 'timeout',
      since: 0,
      state: null,
      action: 'wait_again',
      summary: 'No event: all is in order and nothing needs checking. Wait again with the same since.'
    })

    // 4. short_cache (5-minute prompt cache)
    ttl = '5m'
    const shortRes = await waitTool.handler({ since: 7, timeoutSec: 5 }, ctx({ signal: timeoutController.signal }))
    expect(JSON.parse(shortRes.text)).toEqual({
      type: 'short_cache',
      since: 7,
      action: 'stop_waiting',
      summary: SHORT_CACHE_TEXT
    })
  })

  it('pipeline_answer and pipeline_resume use lastProjectEventId as since and never skip wait when runId is omitted', async () => {
    // Emit a run event and then a later project-level plan_attention event before acting.
    pipelineEvents.publish(PROJECT, 'run-1', 'escalation', { escalationId: 'esc-1' })
    const latestBefore = pipelineEvents.publish(PROJECT, 'plan:p1', 'plan_attention', { plan: 'p1', kind: 'wake' }).event

    // Even when activeRun is null (or runId is omitted), wait MUST still run and NOT return stale plan_attention.
    const managerNoActive = {
      activeRun: () => null,
      answer: async () => {
        setImmediate(() => pipelineEvents.emit(PROJECT, 'run-1', 'run_finished', { result: 'success' }))
      },
      resume: () => {
        setImmediate(() => pipelineEvents.emit(PROJECT, 'run-1', 'run_paused', { next: 'review' }))
      }
    }
    const tools = buildPipelineTools(() => ({ aideVersion: '1.0', launcherPath: 'L', manager: managerNoActive as never }))
    const answerTool = tools.find((t) => t.name === 'pipeline_answer')!
    const resumeTool = tools.find((t) => t.name === 'pipeline_resume')!

    const answered = await answerTool.handler({ escalationId: 'esc-1', action: 'continue', wait: 5 }, ctx())
    expect(answered.isError).toBeUndefined()
    const answeredJson = JSON.parse(answered.text)
    expect(answeredJson).toMatchObject({
      ok: true,
      runId: null,
      since: latestBefore.id,
      event: { type: 'run_finished', runId: 'run-1' }
    })

    const resumed = await resumeTool.handler({ wait: 5 }, ctx())
    expect(resumed.isError).toBeUndefined()
    const resumedJson = JSON.parse(resumed.text)
    expect(resumedJson).toMatchObject({
      ok: true,
      runId: null,
      since: answeredJson.event.id,
      event: { type: 'run_paused', runId: 'run-1' }
    })

    // Without wait: use no-emission mocks so no stray callbacks fire after afterEach resets the store.
    const noEmitAnswer = vi.fn(async () => {})
    const noEmitResume = vi.fn()
    const noEmitTools = buildPipelineTools(() => ({
      aideVersion: '1.0',
      launcherPath: 'L',
      manager: { activeRun: () => ({ runId: 'run-active' }), answer: noEmitAnswer, resume: noEmitResume } as never
    }))
    const noEmitAnswerTool = noEmitTools.find((t) => t.name === 'pipeline_answer')!
    const noEmitResumeTool = noEmitTools.find((t) => t.name === 'pipeline_resume')!

    const answerNoWait = await noEmitAnswerTool.handler({ escalationId: 'esc-1', action: 'continue', runId: 'run-1' }, ctx())
    expect(JSON.parse(answerNoWait.text)).toEqual({ ok: true, runId: 'run-1', since: resumedJson.event.id })
    expect(noEmitAnswer).toHaveBeenCalledWith(PROJECT, 'esc-1', expect.objectContaining({ action: 'continue' }), 'run-1')

    const resumeNoWait = await noEmitResumeTool.handler({ runId: 'run-1' }, ctx())
    expect(JSON.parse(resumeNoWait.text)).toEqual({ ok: true, runId: 'run-1', since: resumedJson.event.id })
    expect(noEmitResume).toHaveBeenCalledWith(PROJECT, 'run-1')

    // Explicit blank or non-string runId values are rejected rather than falling back to the active run.
    noEmitAnswer.mockClear()
    noEmitResume.mockClear()
    for (const badRunId of ['', '   ', '\t\n', 123]) {
      const badAns = await noEmitAnswerTool.handler({ escalationId: 'esc-1', action: 'continue', runId: badRunId }, ctx())
      expect(badAns.isError).toBe(true)
      expect(badAns.text).toBe('"runId" must be a non-empty string.')

      const badRes = await noEmitResumeTool.handler({ runId: badRunId }, ctx())
      expect(badRes.isError).toBe(true)
      expect(badRes.text).toBe('"runId" must be a non-empty string.')
    }
    expect(noEmitAnswer).not.toHaveBeenCalled()
    expect(noEmitResume).not.toHaveBeenCalled()

    // Explicit non-blank runId identity (including surrounding spaces or unknown ids) is forwarded verbatim to the manager.
    const explicitMismatch = await noEmitAnswerTool.handler({ escalationId: 'esc-1', action: 'continue', runId: ' run-other ' }, ctx())
    expect(explicitMismatch.isError).toBeUndefined()
    expect(noEmitAnswer).toHaveBeenLastCalledWith(PROJECT, 'esc-1', expect.objectContaining({ action: 'continue' }), ' run-other ')

    const resumeMismatch = await noEmitResumeTool.handler({ runId: ' run-other ' }, ctx())
    expect(resumeMismatch.isError).toBeUndefined()
    expect(noEmitResume).toHaveBeenLastCalledWith(PROJECT, ' run-other ')
  })

  it('pipeline_list returns { machines: [] } when empty and pipeline_validate isolates targeted machineId from unrelated unreadableFiles', async () => {
    let machines: Array<{ id: string; name: string; description: string; params: Record<string, unknown>; source: 'shared'; file: string; validation: { errors: string[]; warnings: string[] } }> = []
    let errors: Array<{ file: string; error: string }> = []
    let project = { git: 'git: root', errors: [] as string[] }
    const manager = {
      listMachines: () => ({ machines, errors }),
      machineEntry: () => null,
      projectCheck: async () => project
    }
    const tools = buildPipelineTools(() => ({ aideVersion: '1.0', launcherPath: 'L', manager: manager as never }))
    const listTool = tools.find((t) => t.name === 'pipeline_list')!
    const validateTool = tools.find((t) => t.name === 'pipeline_validate')!

    // Empty pipeline_list -> pure JSON { machines: [] }
    expect(JSON.parse((await listTool.handler({}, ctx())).text)).toEqual({ machines: [] })

    // Targeted pipeline_validate does not poison valid with unrelated unreadableFiles
    machines = [
      { id: 'good', name: 'Good', description: 'd', params: {}, source: 'shared', file: 'aide/pipelines/good.json', validation: { errors: [], warnings: [] } }
    ]
    errors = [{ file: 'aide/pipelines/broken.json', error: 'Unexpected token' }]

    const allVal = JSON.parse((await validateTool.handler({}, ctx())).text)
    expect(allVal).toEqual({
      valid: false,
      project,
      machines: [{ id: 'good', file: 'aide/pipelines/good.json', errors: [], warnings: [] }],
      unreadableFiles: errors
    })

    const targetedVal = JSON.parse((await validateTool.handler({ machineId: 'good' }, ctx())).text)
    expect(targetedVal).toEqual({
      valid: true,
      project,
      machines: [{ id: 'good', file: 'aide/pipelines/good.json', errors: [], warnings: [] }],
      unreadableFiles: []
    })

    // Project errors still fail targeted validation
    project = { git: 'git: invalid config', errors: ['aide/config.json: bad git'] }
    const targetedProjErr = JSON.parse((await validateTool.handler({ machineId: 'good' }, ctx())).text)
    expect(targetedProjErr.valid).toBe(false)
    expect(targetedProjErr.unreadableFiles).toEqual([])
  })

  it('pipeline_start returns pure JSON and gates planTask when features.plans is false', async () => {
    const start = vi.fn(async () => ({ runId: 'run-42', warnings: ['dirty tree'] }))
    const makeStartTool = (plansOn: boolean) => buildPipelineTools(() => ({
      aideVersion: '1.0',
      launcherPath: 'L',
      manager: { start } as never,
      features: { ...ALL_FEATURES_ON, plans: plansOn }
    })).find((t) => t.name === 'pipeline_start')!

    const withPlans = makeStartTool(true)
    expect((withPlans.inputSchema as { properties: Record<string, unknown> }).properties.planTask).toBeDefined()

    const noPlans = makeStartTool(false)
    expect((noPlans.inputSchema as { properties: Record<string, unknown> }).properties.planTask).toBeUndefined()
    expect(noPlans.description).not.toContain('planTask')

    const rejected = await noPlans.handler({ machine: 'm', planTask: { plan: 'p', task: 't' } }, ctx())
    expect(rejected.isError).toBe(true)
    expect(rejected.text).toContain('Plans are turned off in Settings.')
    expect(start).not.toHaveBeenCalled()

    const started = await withPlans.handler({ machine: 'm' }, ctx())
    expect(started.isError).toBeUndefined()
    expect(JSON.parse(started.text)).toEqual({ runId: 'run-42', since: 0, warnings: ['dirty tree'] })
  })

  it('pipeline_status, pipeline_amend, pipeline_reload, and pipeline_stop return pure JSON', async () => {
    const manager = {
      activeRun: () => null,
      runs: () => [{ runId: 'old-1', machineId: 'code-feature', status: 'finished', result: 'success' }],
      runState: (_p: string, id: string) => id === 'old-1'
        ? { runId: 'old-1', machineId: 'code-feature', status: 'finished', result: 'success', startedAt: '2026-12-21T10:00:00.000Z', finishedAt: '2026-12-21T10:05:00.000Z' }
        : null,
      amend: async (_p: string, text: string) => (text === 'restart' ? 'restarted' : 'noted'),
      reload: (_p: string, runId?: string) => (runId === 'bad' ? ['Step "x" was removed'] : []),
      abandon: async () => ['src/a.ts (modified)']
    }
    const tools = buildPipelineTools(() => ({ aideVersion: '1.0', launcherPath: 'L', manager: manager as never }))
    const byName = (name: string) => tools.find((t) => t.name === name)!

    // pipeline_status without active run
    const noActive = await byName('pipeline_status').handler({}, ctx())
    expect(JSON.parse(noActive.text)).toEqual({
      active: false,
      recentRuns: [{ runId: 'old-1', machineId: 'code-feature', status: 'finished', result: 'success' }]
    })

    // pipeline_status for inactive stored run includes machine, status, result, startedAt, finishedAt
    const stored = await byName('pipeline_status').handler({ runId: 'old-1' }, ctx())
    expect(JSON.parse(stored.text)).toEqual({
      runId: 'old-1',
      machine: 'code-feature',
      status: 'finished',
      result: 'success',
      startedAt: '2026-12-21T10:00:00.000Z',
      finishedAt: '2026-12-21T10:05:00.000Z'
    })

    // pipeline_amend
    expect(JSON.parse((await byName('pipeline_amend').handler({ text: 'note' }, ctx())).text)).toEqual({ ok: true, outcome: 'noted' })
    expect(JSON.parse((await byName('pipeline_amend').handler({ text: 'restart' }, ctx())).text)).toEqual({ ok: true, outcome: 'restarted' })

    // pipeline_reload success & problems
    const reloadOk = await byName('pipeline_reload').handler({}, ctx())
    expect(reloadOk.isError).toBeUndefined()
    expect(JSON.parse(reloadOk.text)).toEqual({ ok: true })
    const reloadBad = await byName('pipeline_reload').handler({ runId: 'bad' }, ctx())
    expect(reloadBad.isError).toBe(true)
    expect(JSON.parse(reloadBad.text)).toEqual({ error: 'Not reloaded', problems: ['Step "x" was removed'] })

    // pipeline_stop abandon with uncommitted files
    const abandoned = await byName('pipeline_stop').handler({ mode: 'abandon', reason: 'stop' }, ctx())
    expect(JSON.parse(abandoned.text)).toEqual({
      ok: true,
      mode: 'abandon',
      uncommitted: ['src/a.ts (modified)'],
      clean: false
    })
  })

  it('ORCHESTRATOR_RULES drops plan approval step and buildPipelineTools exposes no plan_approve alias', async () => {
    const joined = ORCHESTRATOR_RULES.join(' ')
    expect(joined).toContain('plan_create')
    expect(joined).toContain('aide_guide(topic: "plan")')
    expect(joined).not.toContain('plan_guide')
    expect(joined).not.toContain('once approved')
    expect(joined).not.toContain('plan_approve')

    const tools = buildPipelineTools(() => ({ aideVersion: '1.0', launcherPath: 'L', plans: {} as never }))
    expect(tools.some((t) => t.name === 'plan_approve')).toBe(false)

    const server = new McpServer({ name: 'aide', version: '1.0', instructions: '' }, () => tools)
    const response = await server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'plan_approve', arguments: {} } },
      { projectPath: '/p', connectionId: 'c1', tabId: null }
    ) as { error?: { code: number; message: string } }
    expect(response.error?.message).toContain('Unknown tool')
  })
})

describe('guide consolidation, description trimming & pipeline_status merge (§6.1)', () => {
  const ctx: ToolContext = { projectPath: '/projects/s61', connectionId: 'c1', tabId: null, clientInfo: null }

  it('removes pipeline_guide, plan_guide, toolbar_guide, and pipeline_runs without aliases while keeping pipeline_schema and pipeline_validate', async () => {
    const tools = buildPipelineTools(() => ({ aideVersion: '1.0', launcherPath: 'L', plans: {} as never }))
    const names = tools.map((t) => t.name)
    for (const removed of ['pipeline_guide', 'plan_guide', 'toolbar_guide', 'pipeline_runs']) {
      expect(names).not.toContain(removed)
    }
    expect(names).toContain('pipeline_schema')
    expect(names).toContain('pipeline_validate')
    expect(names).toContain('aide_guide')

    const server = new McpServer({ name: 'aide', version: '1.0', instructions: '' }, () => tools)
    for (const removed of ['pipeline_guide', 'plan_guide', 'toolbar_guide', 'pipeline_runs']) {
      const response = await server.handle(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: removed, arguments: {} } },
        { projectPath: '/p', connectionId: 'c1', tabId: null }
      ) as { error?: { message: string } }
      expect(response.error?.message).toContain('Unknown tool')
    }
  })

  it('aide_guide routes all topics, keeps discovery keywords, validates unknown/non-string topics, and loads viewer-guide.md', async () => {
    const viewerDoc = readFileSync(join(__dirname, '../../../../resources/docs/viewer-guide.md'), 'utf8')
    expect(viewerDoc).toContain('range')
    expect(viewerDoc).toContain('marks')
    expect(viewerDoc).toContain('parent.postMessage')
    expect(viewerDoc).toContain('dot')

    const tool = buildPipelineTools(() => ({
      aideVersion: '2.3.4',
      launcherPath: 'L',
      authoringGuide: () => '# Authoring',
      planGuide: () => '# Plans',
      toolbarGuide: () => '# Toolbar',
      viewerGuide: () => viewerDoc
    })).find((t) => t.name === 'aide_guide')!

    // Discovery keywords and full enum when all features are enabled.
    expect(tool.description).toContain('AIDE docs')
    expect(tool.description).toContain('plans')
    expect(tool.description).toContain('pipeline authoring')
    expect(tool.description).toContain('toolbar buttons')
    expect(tool.description).toContain('viewer HTML/image marks')
    const topicProp = (tool.inputSchema as { properties: { topic: { enum: string[] } } }).properties.topic
    expect(topicProp.enum).toEqual(['aide', 'pipeline', 'plan', 'toolbar', 'viewer'])

    // Default topic ('aide')
    const def = await tool.handler({}, ctx)
    expect(def.isError).toBeUndefined()
    expect(def.text).toContain('AIDE v2.3.4')
    expect(def.text).toContain('`pipeline`')
    expect(def.text).toContain('`plan`')
    expect(def.text).toContain('`toolbar`')
    expect(def.text).toContain('`viewer`')

    // Local bundled topics
    const pipe = await tool.handler({ topic: 'pipeline' }, ctx)
    expect(pipe.isError).toBeUndefined()
    expect(pipe.text).toContain('# Authoring')
    expect(pipe.text).toContain('## Engine versions')

    const plan = await tool.handler({ topic: 'plan' }, ctx)
    expect(plan.isError).toBeUndefined()
    expect(plan.text).toBe('# Plans')

    const toolbar = await tool.handler({ topic: 'toolbar' }, ctx)
    expect(toolbar.isError).toBeUndefined()
    expect(toolbar.text).toBe('# Toolbar')

    const viewer = await tool.handler({ topic: 'viewer' }, ctx)
    expect(viewer.isError).toBeUndefined()
    expect(viewer.text).toBe(viewerDoc)

    // Unknown and non-string topics return isError: true listing available topics
    const unknown = await tool.handler({ topic: 'unknown' }, ctx)
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('Unknown guide topic "unknown"')
    expect(unknown.text).toContain('aide, pipeline, plan, toolbar, viewer')

    for (const badTopic of [123, null, true, []]) {
      const bad = await tool.handler({ topic: badTopic }, ctx)
      expect(bad.isError).toBe(true)
      expect(bad.text).toContain('Available topics:')
    }
  })

  it('trims view_show description to 3-4 concise sentences pointing to aide_guide(topic: "viewer")', () => {
    const viewTool = buildPipelineTools(() => ({ aideVersion: '1.0', launcherPath: 'L' })).find((t) => t.name === 'view_show')!
    const sentences = viewTool.description.split(/\.\s+/).filter(Boolean)
    expect(sentences.length).toBeGreaterThanOrEqual(3)
    expect(sentences.length).toBeLessThanOrEqual(4)
    expect(viewTool.description).toContain('aide_guide')
    expect(viewTool.description).toContain('viewer')
    expect(viewTool.description).toContain('range')
    expect(viewTool.description).toContain('marks')
    expect(viewTool.description).toContain('sandbox')
  })

  it('pipeline_status merges pipeline_runs via validated recentLimit (0..20) for inactive, active, and specific-run queries', async () => {
    const allRuns = Array.from({ length: 25 }, (_, i) => ({
      runId: `run-${i + 1}`,
      machineId: 'code-feature',
      status: 'finished',
      result: 'success'
    }))
    let active: { runId: string; describe: () => Record<string, unknown> } | null = null
    const manager = {
      activeRun: () => active,
      runs: () => allRuns,
      runState: (_p: string, id: string) => id === 'run-2'
        ? { runId: 'run-2', machineId: 'code-feature', status: 'finished', result: 'success', startedAt: '2026-12-21T10:00:00.000Z', finishedAt: '2026-12-21T10:05:00.000Z' }
        : null
    }
    const statusTool = buildPipelineTools(() => ({ aideVersion: '1.0', launcherPath: 'L', manager: manager as never }))
      .find((t) => t.name === 'pipeline_status')!

    // Validation of recentLimit and runId
    for (const badLimit of [-1, 21, 1.5, '5', null, Number.NaN]) {
      const res = await statusTool.handler({ recentLimit: badLimit }, ctx)
      expect(res.isError).toBe(true)
      expect(res.text).toBe('"recentLimit" must be an integer between 0 and 20.')
    }
    for (const badRunId of ['', '   ', 42]) {
      const res = await statusTool.handler({ runId: badRunId }, ctx)
      expect(res.isError).toBe(true)
      expect(res.text).toBe('"runId" must be a non-empty string.')
    }

    // Inactive: defaults to 5 recent runs
    const inactiveDefault = JSON.parse((await statusTool.handler({}, ctx)).text) as { active: boolean; recentRuns: unknown[] }
    expect(inactiveDefault.active).toBe(false)
    expect(inactiveDefault.recentRuns).toHaveLength(5)

    // Inactive: recentLimit: 20 returns up to 20
    const inactiveMax = JSON.parse((await statusTool.handler({ recentLimit: 20 }, ctx)).text) as { active: boolean; recentRuns: unknown[] }
    expect(inactiveMax.active).toBe(false)
    expect(inactiveMax.recentRuns).toHaveLength(20)

    // Inactive: recentLimit: 0 returns empty recentRuns
    const inactiveZero = JSON.parse((await statusTool.handler({ recentLimit: 0 }, ctx)).text) as { active: boolean; recentRuns: unknown[] }
    expect(inactiveZero).toEqual({ active: false, recentRuns: [] })

    // Specific inactive runId: omits recentRuns by default and when recentLimit is 0, includes when recentLimit > 0
    const specificDefault = JSON.parse((await statusTool.handler({ runId: 'run-2' }, ctx)).text) as Record<string, unknown>
    expect(specificDefault.runId).toBe('run-2')
    expect(specificDefault.recentRuns).toBeUndefined()

    const specificZero = JSON.parse((await statusTool.handler({ runId: 'run-2', recentLimit: 0 }, ctx)).text) as Record<string, unknown>
    expect(specificZero.recentRuns).toBeUndefined()

    const specificWithRecent = JSON.parse((await statusTool.handler({ runId: 'run-2', recentLimit: 3 }, ctx)).text) as { runId: string; recentRuns: unknown[] }
    expect(specificWithRecent.runId).toBe('run-2')
    expect(specificWithRecent.recentRuns).toHaveLength(3)

    // Active run: omits recentRuns by default and when recentLimit is 0, includes when recentLimit > 0
    active = { runId: 'run-active', describe: () => ({ runId: 'run-active', status: 'running', step: 'implement' }) }
    const activeDefault = JSON.parse((await statusTool.handler({}, ctx)).text) as Record<string, unknown>
    expect(activeDefault).toMatchObject({ runId: 'run-active', status: 'running', recentEvents: [] })
    expect(activeDefault.recentRuns).toBeUndefined()

    const activeZero = JSON.parse((await statusTool.handler({ recentLimit: 0 }, ctx)).text) as Record<string, unknown>
    expect(activeZero.recentRuns).toBeUndefined()

    const activeWithRecent = JSON.parse((await statusTool.handler({ recentLimit: 4 }, ctx)).text) as { runId: string; recentRuns: unknown[] }
    expect(activeWithRecent.runId).toBe('run-active')
    expect(activeWithRecent.recentRuns).toHaveLength(4)
  })
})
