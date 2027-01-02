import { describe, expect, it, vi } from 'vitest'
import { AIDE_WORK_INSTRUCTION, AIDE_WORK_INSTRUCTION_WITHOUT_PLANS, CODEX_SESSION_CONTEXT_TOOL, buildPipelineTools, codexDiscoveryCue, filterToolsByScope, serverInstructions, workInstructionFor } from './tools'
import { McpServer, type RequestContext } from './protocol'
import { ALL_FEATURES_ON, PLAN_RUN_OFF_TEXT, featureOffText, toolFeature, type FeatureName, type FeatureSet } from '../../../shared/features'
import type { PlanService } from '../plan/planService'

vi.mock('../../diagnostics', () => ({ logEvent: vi.fn() }))

/**
 * The MCP server as pipeline/index.ts builds it, with the switches of each project.
 */
const plans = { list: () => [], tickLine: () => null } as unknown as PlanService

function server(featuresOf: (projectPath: string) => FeatureSet): McpServer {
  return new McpServer({
    name: 'aide',
    version: 't',
    instructions: (context) => {
      const features = featuresOf(context.projectPath)
      return serverInstructions(AIDE_WORK_INSTRUCTION, features)
    },
    unavailableTool: (name, context) => {
      const feature = toolFeature(name)
      return feature && !featuresOf(context.projectPath)[feature] ? featureOffText(feature) : null
    }
  }, (context) => buildPipelineTools(() => ({
    aideVersion: 't',
    launcherPath: 'L',
    plans,
    authoringGuide: () => 'pipeline guide',
    planGuide: () => 'plan guide',
    toolbarGuide: () => 'toolbar guide',
    viewerGuide: () => 'viewer guide',
    features: featuresOf(context.projectPath)
  })))
}

const context = (projectPath = 'p'): RequestContext => ({ projectPath, connectionId: 'c', tabId: null })

async function session(mcp: McpServer, projectPath = 'p'): Promise<{ instructions: string; tools: string[] }> {
  const init = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, context(projectPath)) as { result: { instructions: string } }
  const list = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, context(projectPath)) as { result: { tools: Array<{ name: string }> } }
  return { instructions: init.result.instructions, tools: list.result.tools.map((t) => t.name) }
}

async function call(mcp: McpServer, name: string, projectPath = 'p', args: Record<string, unknown> = {}): Promise<{ text: string; isError?: boolean }> {
  const reply = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } }, context(projectPath)) as { result: { content: Array<{ text: string }>; isError?: boolean } }
  return { text: reply.result.content[0].text, isError: reply.result.isError }
}

const off = (name: FeatureName): FeatureSet => ({ ...ALL_FEATURES_ON, [name]: false })

describe('feature switches in the MCP server', () => {
  it('with no switches set nothing changes: the default is all on', async () => {
    expect(serverInstructions('W')).toBe(serverInstructions('W', ALL_FEATURES_ON))
    const plain = buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'L' }))
    const allOn = buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'L', features: ALL_FEATURES_ON }))
    expect(allOn.map((t) => [t.name, t.description])).toEqual(plain.map((t) => [t.name, t.description]))
    const { tools, instructions } = await session(server(() => ALL_FEATURES_ON))
    for (const prefix of ['pipeline_', 'plan_', 'agent_', 'subagent_']) expect(tools.some((t) => t.startsWith(prefix))).toBe(true)
    for (const removed of [
      'pipeline_guide',
      'plan_guide',
      'toolbar_guide',
      'pipeline_runs',
      'agent_spawn',
      'agent_status',
      'agent_wait',
      'agent_message',
      'agent_resume',
      'agent_stop'
    ]) {
      expect(tools).not.toContain(removed)
    }
    for (const kept of [
      'agent_list',
      'agent_send',
      'subagent_spawn',
      'subagent_status',
      'subagent_wait',
      'subagent_message',
      'subagent_resume',
      'subagent_stop'
    ]) {
      expect(tools).toContain(kept)
    }
    expect(tools).toContain('pipeline_schema')
    expect(tools).toContain('pipeline_validate')
    expect(tools).toContain('aide_guide')
    expect(instructions).toContain('pipeline_hello')
    expect(instructions).toContain('aide_guide')
    expect(instructions).toContain('agent_list')
    expect(instructions).toContain('subagent_spawn')
    expect(instructions).toContain('subagent_wait')

    // Compact leading index sentence must stay <= 240 chars (Codex CLI truncates around ~250 chars)
    // while keeping every enabled domain visible before truncation.
    const firstSentence = instructions.slice(0, instructions.indexOf('. ') + 1)
    expect(firstSentence.length).toBeLessThanOrEqual(240)
    for (const token of ['plan_*', 'pipeline_*', 'view_show', 'web_view', 'filetree_highlight', 'app_*', 'models_list', 'agent_list', 'subagent_*', 'aide_guide']) {
      expect(firstSentence).toContain(token)
    }
    expect(instructions).toContain('never bypass disabled CLIs or model allowlists')
  })

  it('pipelines off: no pipeline_* tools and no pipeline text; plan_run says why it is unavailable, other plan tools work', async () => {
    const mcp = server(() => off('pipelines'))
    const { tools, instructions } = await session(mcp)
    expect(tools.filter((t) => t.startsWith('pipeline_'))).toEqual([])
    expect(tools).toContain('aide_guide')
    expect(instructions).not.toContain('pipeline_')
    expect(instructions).not.toContain(AIDE_WORK_INSTRUCTION)
    expect(instructions).toContain('aide_guide(topic: "plan")')

    const listed = await mcp.handle({ jsonrpc: '2.0', id: 10, method: 'tools/list' }, context()) as { result: { tools: Array<{ name: string; description: string; inputSchema: { properties?: { topic?: { enum?: string[] } } } }> } }
    const guideTool = listed.result.tools.find((t) => t.name === 'aide_guide')!
    expect(guideTool.inputSchema.properties?.topic?.enum).toEqual(['aide', 'plan', 'toolbar', 'viewer'])
    expect(guideTool.description).not.toContain('pipeline')
    expect(await call(mcp, 'aide_guide', 'p', { topic: 'pipeline' })).toEqual({ text: 'Pipelines are turned off in Settings.', isError: true })
    expect((await call(mcp, 'aide_guide', 'p', { topic: 'plan' })).text).toBe('plan guide')
    expect((await call(mcp, 'aide_guide', 'p')).text).not.toContain('`pipeline`')

    expect(tools).toContain('plan_run')
    const run = await call(mcp, 'plan_run')
    expect(run.isError).toBe(true)
    expect(run.text.startsWith(PLAN_RUN_OFF_TEXT)).toBe(true)
    const listRes = await call(mcp, 'plan_list')
    expect(listRes.isError).toBeUndefined()
    expect(JSON.parse(listRes.text)).toEqual({ plans: [] })
    expect(await call(mcp, 'pipeline_hello')).toEqual({ text: 'Pipelines are turned off in Settings.', isError: true })
  })

  it('plans off: no plan_* tools and no plan text in the instructions or in pipeline_hello', async () => {
    const mcp = server(() => off('plans'))
    const { tools, instructions } = await session(mcp)
    expect(tools.filter((t) => t.startsWith('plan_'))).toEqual([])
    expect(instructions).not.toContain('plan_')
    expect(instructions).not.toContain('Plans (')
    // No plan wording at all: AIDE's work instruction comes without plans.
    expect(instructions).not.toMatch(/\bplans?\b/i)
    expect(instructions).not.toContain(AIDE_WORK_INSTRUCTION)
    expect(instructions).toContain(AIDE_WORK_INSTRUCTION_WITHOUT_PLANS)
    expect(instructions).toContain('pipeline_hello')
    const listed = await mcp.handle({ jsonrpc: '2.0', id: 9, method: 'tools/list' }, context()) as { result: { tools: Array<{ name: string; description: string; inputSchema: { properties?: Record<string, { enum?: string[] }> } }> } }
    expect(listed.result.tools.find((t) => t.name === 'pipeline_hello')!.description).not.toMatch(/\bplans?\b/i)
    const guideTool = listed.result.tools.find((t) => t.name === 'aide_guide')!
    expect(guideTool.inputSchema.properties?.topic?.enum).toEqual(['aide', 'pipeline', 'toolbar', 'viewer'])
    expect(guideTool.description).not.toMatch(/\bplans?\b/i)
    expect(await call(mcp, 'aide_guide', 'p', { topic: 'plan' })).toEqual({ text: 'Plans are turned off in Settings.', isError: true })
    expect((await call(mcp, 'aide_guide', 'p')).text).not.toContain('`plan`')
    const startTool = listed.result.tools.find((t) => t.name === 'pipeline_start')!
    expect(startTool.inputSchema.properties?.planTask).toBeUndefined()
    expect(startTool.description).not.toContain('planTask')
    const rejectedStart = await call(mcp, 'pipeline_start', 'p', { machine: 'code-feature', planTask: { plan: 'p1', task: 't1' } })
    expect(rejectedStart.isError).toBe(true)
    expect(rejectedStart.text).toContain('Plans are turned off in Settings.')
    const hello = (await call(mcp, 'pipeline_hello')).text
    for (const text of ['plan_attention', 'plan_run', 'plan_edit', 'plan\'s autopilot', 'Orchestrator of a plan', 'the plan continued']) expect(hello).not.toContain(text)
    expect(hello).toContain('pipeline_start runs a machine directly')
    expect(hello).toContain('Escalation kinds')
    expect(await call(mcp, 'plan_list')).toEqual({ text: 'Plans are turned off in Settings.', isError: true })
  })

  it("with plans off a user's own work instruction passes as written", () => {
    const own = 'Use plans for everything.'
    expect(workInstructionFor(own, off('plans'))).toBe(own)
    expect(serverInstructions(own, off('plans'))).toContain(own)
    expect(workInstructionFor(AIDE_WORK_INSTRUCTION, ALL_FEATURES_ON)).toBe(AIDE_WORK_INSTRUCTION)
  })

  it('agents off: no agent_* or subagent_* tools and no agent messaging or subagent text in instructions', async () => {
    const mcp = server(() => off('agents'))
    const { tools, instructions } = await session(mcp)
    expect(tools.filter((t) => t.startsWith('agent_') || t.startsWith('subagent_'))).toEqual([])
    expect(instructions).not.toContain('agent_list')
    expect(instructions).not.toContain('Agent messaging')
    expect(instructions).not.toContain('subagent_')
    expect(instructions).not.toContain('Subagents')
    for (const toolName of [
      'agent_list',
      'agent_send',
      'subagent_spawn',
      'subagent_status',
      'subagent_wait',
      'subagent_message',
      'subagent_resume',
      'subagent_stop'
    ]) {
      expect(await call(mcp, toolName)).toEqual({ text: 'Agent messaging is turned off in Settings.', isError: true })
    }
  })

  it('webView off: no web_view tool and no web view text in instructions', async () => {
    const mcp = server(() => off('webView'))
    const { tools, instructions } = await session(mcp)
    expect(tools).not.toContain('web_view')
    expect(instructions).not.toContain('web_view')
    expect(await call(mcp, 'web_view')).toEqual({ text: 'Web View is turned off in Settings.', isError: true })
  })

  it('two projects on one server resolve independently', async () => {
    const mcp = server((projectPath) => projectPath === 'a' ? { pipelines: false, plans: false, agents: false, webView: false } : ALL_FEATURES_ON)
    const a = await session(mcp, 'a')
    const b = await session(mcp, 'b')
    expect(a.tools).toEqual(['aide_guide', 'view_show', 'filetree_highlight', 'app_list', 'app_attach', 'app_call', 'app_detach', 'models_list'])
    expect(b.tools.length).toBeGreaterThan(20)
    expect(b.instructions).toContain('pipeline_hello')
  })

  it('aide_guide points agents to the public GitHub repository with the running version and lists only enabled local topics', async () => {
    const mcp = server(() => ({ pipelines: false, plans: false, agents: false, webView: false }))
    const res = await call(mcp, 'aide_guide')
    expect(res.isError).toBeUndefined()
    expect(res.text).toContain('https://github.com/Allexin/AIDE')
    expect(res.text).toContain('AIDE vt')
    expect(res.text).toContain('`toolbar`')
    expect(res.text).toContain('`viewer`')
    expect(res.text).not.toContain('`pipeline`')
    expect(res.text).not.toContain('`plan`')
    expect((await call(mcp, 'aide_guide', 'p', { topic: 'toolbar' })).text).toBe('toolbar guide')
    expect((await call(mcp, 'aide_guide', 'p', { topic: 'viewer' })).text).toBe('viewer guide')
  })

  it('a change of the switches reaches the next session', async () => {
    let features = ALL_FEATURES_ON
    const mcp = server(() => features)
    expect((await session(mcp)).tools).toContain('plan_list')
    features = off('plans')
    expect((await session(mcp)).tools).not.toContain('plan_list')
  })

  it('aide_session_context follows per-project feature switches and stays unlisted', async () => {
    const mcp = server((projectPath) => projectPath === 'no-plans'
      ? off('plans')
      : projectPath === 'minimal'
        ? { pipelines: false, plans: false, agents: false, webView: false }
        : ALL_FEATURES_ON)

    expect((await session(mcp, 'all')).tools).not.toContain(CODEX_SESSION_CONTEXT_TOOL)

    const allOut = JSON.parse((await call(mcp, CODEX_SESSION_CONTEXT_TOOL, 'all')).text) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
    expect(allOut.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(allOut.hookSpecificOutput.additionalContext).toContain(serverInstructions(AIDE_WORK_INSTRUCTION, ALL_FEATURES_ON))
    expect(allOut.hookSpecificOutput.additionalContext).toContain('`pipeline_hello`')
    expect(allOut.hookSpecificOutput.additionalContext).toContain('`aide_guide`')
    expect(allOut.hookSpecificOutput.additionalContext).toContain('`agent_list`')
    expect(allOut.hookSpecificOutput.additionalContext).toContain('`subagent_spawn`')

    const noPlansOut = JSON.parse((await call(mcp, CODEX_SESSION_CONTEXT_TOOL, 'no-plans')).text) as { hookSpecificOutput: { additionalContext: string } }
    expect(noPlansOut.hookSpecificOutput.additionalContext).not.toMatch(/\bplans?\b/i)
    expect(noPlansOut.hookSpecificOutput.additionalContext).not.toContain('plan_guide')
    expect(noPlansOut.hookSpecificOutput.additionalContext).toContain('`aide_guide`')
    expect(noPlansOut.hookSpecificOutput.additionalContext).toContain('`pipeline_hello`')

    const minimalOut = JSON.parse((await call(mcp, CODEX_SESSION_CONTEXT_TOOL, 'minimal')).text) as { hookSpecificOutput: { additionalContext: string } }
    expect(minimalOut.hookSpecificOutput.additionalContext).not.toContain('pipeline_')
    expect(minimalOut.hookSpecificOutput.additionalContext).not.toContain('plan_')
    expect(minimalOut.hookSpecificOutput.additionalContext).not.toContain('agent_')
    expect(minimalOut.hookSpecificOutput.additionalContext).not.toContain('subagent_')
    expect(minimalOut.hookSpecificOutput.additionalContext).toContain('mcp__aide')
    expect(minimalOut.hookSpecificOutput.additionalContext).not.toContain('mcp__aide_orchestration')
    expect(minimalOut.hookSpecificOutput.additionalContext).toContain('`aide_guide`')
    expect(minimalOut.hookSpecificOutput.additionalContext).toContain('`view_show`')
  })

  it('splits tools and instructions cleanly between core (aide) and orchestration (aide_orchestration)', () => {
    const all = buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'L', features: ALL_FEATURES_ON }))
    const coreNames = filterToolsByScope(all, 'core').filter((t) => !t.hidden).map((t) => t.name)
    const orchNames = filterToolsByScope(all, 'orchestration').filter((t) => !t.hidden).map((t) => t.name)

    expect(coreNames).toContain('view_show')
    expect(coreNames).toContain('web_view')
    expect(coreNames).toContain('filetree_highlight')
    expect(coreNames).toContain('agent_list')
    expect(coreNames).toContain('subagent_spawn')
    expect(coreNames).toContain('app_list')
    expect(coreNames).toContain('models_list')
    expect(coreNames).toContain('aide_guide')
    expect(coreNames.some((n) => n.startsWith('pipeline_') || n.startsWith('plan_') || n.startsWith('memory_'))).toBe(false)

    expect(orchNames).toContain('pipeline_hello')
    expect(orchNames).toContain('plan_list')
    expect(orchNames).toContain('memory_list')
    expect(orchNames.every((n) => n.startsWith('pipeline_') || n.startsWith('plan_') || n.startsWith('memory_'))).toBe(true)
    expect(coreNames.length + orchNames.length).toBe(all.filter((t) => !t.hidden).length)

    // Hidden Codex SessionStart hook tool stays on core (`aide`).
    expect(filterToolsByScope(all, 'core').some((t) => t.name === CODEX_SESSION_CONTEXT_TOOL)).toBe(true)
    expect(filterToolsByScope(all, 'orchestration').some((t) => t.name === CODEX_SESSION_CONTEXT_TOOL)).toBe(false)

    // Scoped instructions each stay within the 240-char leading summary cap and avoid cross-domain bleed.
    const coreText = serverInstructions(AIDE_WORK_INSTRUCTION, ALL_FEATURES_ON, 'core')
    const orchText = serverInstructions(AIDE_WORK_INSTRUCTION, ALL_FEATURES_ON, 'orchestration')
    const coreFirst = coreText.slice(0, coreText.indexOf('. ') + 1)
    const orchFirst = orchText.slice(0, orchText.indexOf('. ') + 1)
    expect(coreFirst.length).toBeLessThanOrEqual(240)
    expect(orchFirst.length).toBeLessThanOrEqual(240)

    expect(coreText).toContain('view_show')
    expect(coreText).toContain('models_list')
    expect(coreText).toContain('never bypass disabled CLIs or model allowlists')
    expect(coreText).toContain('images')
    expect(coreText).toContain('instead of reading it into context')
    expect(coreText).not.toContain('pipeline_hello')
    expect(coreText).not.toContain(AIDE_WORK_INSTRUCTION)

    expect(orchText).toContain('pipeline_hello')
    expect(orchText).toContain('plan_*')
    expect(orchText).toContain(AIDE_WORK_INSTRUCTION)
    expect(orchText).not.toContain('view_show')
    expect(orchText).not.toContain('subagent_spawn')

    // Codex discovery cue names both namespaces when pipelines/plans are enabled, and only mcp__aide otherwise.
    expect(codexDiscoveryCue(ALL_FEATURES_ON)).toContain('mcp__aide')
    expect(codexDiscoveryCue(ALL_FEATURES_ON)).toContain('mcp__aide_orchestration')
    expect(codexDiscoveryCue({ pipelines: false, plans: false, agents: true, webView: true })).not.toContain('mcp__aide_orchestration')
  })
})
