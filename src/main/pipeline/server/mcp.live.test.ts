import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PipelineServer } from './pipelineServer'
import { AIDE_WORK_INSTRUCTION, buildPipelineTools, filterToolsByScope, serverInstructions } from '../mcp/tools'
import { orchestrators, type OrchestratorConnection } from '../orchestrators'
import { runProcess } from '../processRunner'
import { resolveExecutable } from '../headless/common'
import { getSessionsDir } from '../../pty/cliTools/claudeCodeScanner'
import { claudeMcpConfig } from '../../pty/cliTools/claudeCode'
import { openCodeMcpConfigContent } from '../../pty/cliTools/openCode'
import { resolveOpenCodeExecutable } from '../headless/openCodeHeadless'
import { ALL_FEATURES_ON } from '../../../shared/features'
import type { LaunchMcpServer } from '../../pty/cliTools/types'

// Real agent CLIs connect directly to the pipeline server's local Streamable HTTP
// MCP endpoints (`aide` core + `aide_orchestration`) — zero stdio shim subprocesses.
// Opt in: AIDE_LIVE_MCP=1 npx vitest run mcp.live
const live = process.env.AIDE_LIVE_MCP === '1'
if (live) vi.setConfig({ testTimeout: 300_000 })

const PROMPT = 'Call the pipeline_hello tool of the "aide_orchestration" MCP server and reply with the AIDE version it reports. Do nothing else.'

describe.skipIf(!live)('pipeline MCP with real agent CLIs (live)', () => {
  let root = ''
  let runtimeDir = ''
  let project = ''
  let shownPath = ''
  const server = new PipelineServer()
  const launchServers = (tabId: string): LaunchMcpServer[] => {
    const core = server.mcpEndpoint(project, tabId, 'core')!
    const orch = server.mcpEndpoint(project, tabId, 'orchestration')!
    const coreTools = filterToolsByScope(
      buildPipelineTools(() => ({ aideVersion: '9.9.9-live', launcherPath: 'aide-pipeline' })),
      'core'
    ).filter((t) => !t.hidden).map((t) => t.name)
    return [
      { name: 'aide', url: core.url, headers: core.headers, tabHeaders: core.tabHeaders, toolTimeoutSec: 3100, eagerTools: coreTools },
      { name: 'aide_orchestration', url: orch.url, headers: orch.headers, tabHeaders: orch.tabHeaders, toolTimeoutSec: 3100, defer: true }
    ]
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'aide-live-mcp-'))
    runtimeDir = join(root, 'runtime')
    project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    server.registerProject(project)
    const allTools = () => buildPipelineTools(() => ({
      aideVersion: '9.9.9-live',
      launcherPath: 'aide-pipeline',
      viewShow: async (_proj, _tab, args) => { shownPath = args.path; return `Shown ${args.path}` }
    }))
    await server.start({
      runtimeDir,
      serverName: 'aide',
      serverVersion: '9.9.9-live',
      instructions: serverInstructions(AIDE_WORK_INSTRUCTION, ALL_FEATURES_ON, 'all'),
      tools: allTools,
      scopes: {
        core: {
          serverName: 'aide',
          instructions: serverInstructions(AIDE_WORK_INSTRUCTION, ALL_FEATURES_ON, 'core'),
          tools: () => filterToolsByScope(allTools(), 'core')
        },
        orchestration: {
          serverName: 'aide_orchestration',
          instructions: serverInstructions(AIDE_WORK_INSTRUCTION, ALL_FEATURES_ON, 'orchestration'),
          tools: () => filterToolsByScope(allTools(), 'orchestration')
        }
      }
    })
  })

  afterAll(async () => {
    await server.stop()
    rmSync(getSessionsDir(project), { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })

  function nextConnection(): Promise<OrchestratorConnection> {
    return new Promise((resolveConnection) => orchestrators.once('connected', resolveConnection))
  }

  it('Claude Code connects over HTTP MCP and completes pipeline_hello', async () => {
    const claude = resolveExecutable('claude')
    expect(claude).toBeTruthy()
    const connected = nextConnection()
    const mcpConfig = claudeMcpConfig(launchServers('tab-live-claude'))
    let output = ''
    const run = runProcess({
      command: claude!,
      args: ['-p', '--model', 'haiku', '--mcp-config', mcpConfig, '--strict-mcp-config', '--permission-mode', 'dontAsk', '--allowedTools', 'mcp__aide_orchestration__pipeline_hello'],
      cwd: project,
      env: process.env,
      stdin: PROMPT,
      timeoutMs: 240_000,
      label: 'live-mcp-claude',
      onStdoutLine: (line) => { output += line + '\n' }
    })
    const result = await run.done
    expect(result.exitCode).toBe(0)
    const connection = await connected
    expect(connection.projectPath).toBe(project)
    expect(connection.tabId).toBe('tab-live-claude')
    expect(connection.client?.name).toBeTruthy()
    expect(output).toContain('9.9.9-live')
  })

  it('Codex connects over HTTP MCP and completes pipeline_hello', async () => {
    const codex = resolveExecutable('codex')
    expect(codex).toBeTruthy()
    const connected = nextConnection()
    const toml = (value: string): string => `'${value}'`
    const mcpFlags: string[] = []
    for (const s of launchServers('tab-live-codex')) {
      const headers = Object.entries({ ...s.headers, ...s.tabHeaders })
        .map(([k, v]) => `${toml(k)} = ${toml(v)}`)
        .join(', ')
      mcpFlags.push(
        '-c', `mcp_servers.${s.name}.url=${toml(s.url)}`,
        '-c', `mcp_servers.${s.name}.http_headers={ ${headers} }`,
        '-c', `mcp_servers.${s.name}.tool_timeout_sec=${s.toolTimeoutSec}`
      )
    }
    let output = ''
    const run = runProcess({
      command: codex!,
      args: [
        'exec', '--skip-git-repo-check', '--ignore-user-config', '--color', 'never', '--cd', project,
        '--dangerously-bypass-approvals-and-sandbox',
        ...mcpFlags,
        '-'
      ],
      cwd: project,
      env: process.env,
      stdin: PROMPT,
      timeoutMs: 240_000,
      label: 'live-mcp-codex',
      onStdoutLine: (line) => { output += line + '\n' }
    })
    const result = await run.done
    expect(result.exitCode).toBe(0)
    const connection = await connected
    expect(connection.projectPath).toBe(project)
    expect(connection.tabId).toBe('tab-live-codex')
    expect(connection.client?.name).toBeTruthy()
    expect(output).toContain('9.9.9-live')
  })

  it('OpenCode 2 sees view_show natively on aide (codemode: false) and reaches pipeline_hello on aide_orchestration (codemode: true)', async () => {
    const opencode = resolveOpenCodeExecutable()
    expect(opencode).toBeTruthy()
    shownPath = ''
    const configContent = openCodeMcpConfigContent(launchServers('tab-live-opencode'))

    // 1. Native core tool (`aide`, codemode: false) — should call view_show directly without Code Mode search.
    let viewOutput = ''
    const viewRun = runProcess({
      command: opencode!,
      args: ['run', '--standalone', '--format', 'json', '--auto', 'Show me textures/uv.png using AIDE viewer. Do not read the file. Reply OK once shown.'],
      cwd: project,
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: configContent },
      timeoutMs: 240_000,
      label: 'live-mcp-opencode-view',
      onStdoutLine: (line) => { viewOutput += line + '\n' }
    })
    const viewResult = await viewRun.done
    expect(viewResult.exitCode).toBe(0)
    expect(shownPath).toBe('textures/uv.png')
    expect(viewOutput).not.toContain('"tool":"execute"')

    // 2. Deferred orchestration tool (`aide_orchestration`, codemode: true).
    const connected = nextConnection()
    let orchOutput = ''
    const orchRun = runProcess({
      command: opencode!,
      args: ['run', '--standalone', '--format', 'json', '--auto', PROMPT],
      cwd: project,
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: configContent },
      timeoutMs: 240_000,
      label: 'live-mcp-opencode-orch',
      onStdoutLine: (line) => { orchOutput += line + '\n' }
    })
    const orchResult = await orchRun.done
    expect(orchResult.exitCode).toBe(0)
    const connection = await connected
    expect(connection.projectPath).toBe(project)
    expect(connection.tabId).toBe('tab-live-opencode')
    expect(connection.client?.name).toBeTruthy()
    expect(orchOutput).toContain('9.9.9-live')
  })
})
