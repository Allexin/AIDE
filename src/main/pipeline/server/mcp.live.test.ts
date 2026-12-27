import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PipelineServer } from './pipelineServer'
import { buildPipelineTools } from '../mcp/tools'
import { orchestrators, type OrchestratorConnection } from '../orchestrators'
import { runProcess } from '../processRunner'
import { resolveExecutable } from '../headless/common'
import { getSessionsDir } from '../../pty/cliTools/claudeCodeScanner'
import { claudeMcpConfig } from '../../pty/cliTools/claudeCode'
import { openCodeMcpConfigContent } from '../../pty/cliTools/openCode'
import { resolveOpenCodeExecutable } from '../headless/openCodeHeadless'
import type { LaunchMcpServer } from '../../pty/cliTools/types'

// Real agent CLIs connect directly to the pipeline server's local Streamable HTTP
// MCP endpoint and call pipeline_hello — zero stdio shim subprocesses.
// Opt in: AIDE_LIVE_MCP=1 npx vitest run mcp.live
const live = process.env.AIDE_LIVE_MCP === '1'
if (live) vi.setConfig({ testTimeout: 300_000 })

const PROMPT = 'Call the pipeline_hello tool of the "aide" MCP server and reply with the AIDE version it reports. Do nothing else.'

describe.skipIf(!live)('pipeline MCP with real agent CLIs (live)', () => {
  let root = ''
  let runtimeDir = ''
  let project = ''
  const server = new PipelineServer()
  const launchServer = (tabId: string): LaunchMcpServer => {
    const endpoint = server.mcpEndpoint(project, tabId)!
    return {
      name: 'aide',
      url: endpoint.url,
      headers: endpoint.headers,
      tabHeaders: endpoint.tabHeaders,
      toolTimeoutSec: 3100
    }
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'aide-live-mcp-'))
    runtimeDir = join(root, 'runtime')
    project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    server.registerProject(project)
    await server.start({
      runtimeDir,
      serverName: 'aide',
      serverVersion: '9.9.9-live',
      instructions: 'AIDE pipeline server (live test).',
      tools: () => buildPipelineTools(() => ({ aideVersion: '9.9.9-live', launcherPath: 'aide-pipeline' }))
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
    const mcpConfig = claudeMcpConfig([launchServer('tab-live-claude')])
    let output = ''
    const run = runProcess({
      command: claude!,
      args: ['-p', '--model', 'haiku', '--mcp-config', mcpConfig, '--strict-mcp-config', '--permission-mode', 'dontAsk', '--allowedTools', 'mcp__aide__pipeline_hello'],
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
    const s = launchServer('tab-live-codex')
    const toml = (value: string): string => `'${value}'`
    const headers = Object.entries({ ...s.headers, ...s.tabHeaders })
      .map(([k, v]) => `${toml(k)} = ${toml(v)}`)
      .join(', ')
    let output = ''
    const run = runProcess({
      command: codex!,
      args: [
        'exec', '--skip-git-repo-check', '--ignore-user-config', '--color', 'never', '--cd', project,
        '--dangerously-bypass-approvals-and-sandbox',
        '-c', `mcp_servers.aide.url=${toml(s.url)}`,
        '-c', `mcp_servers.aide.http_headers={ ${headers} }`,
        '-c', `mcp_servers.aide.tool_timeout_sec=${s.toolTimeoutSec}`,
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

  it('OpenCode 2 connects over HTTP MCP and completes pipeline_hello', async () => {
    const opencode = resolveOpenCodeExecutable()
    expect(opencode).toBeTruthy()
    const connected = nextConnection()
    const configContent = openCodeMcpConfigContent([launchServer('tab-live-opencode')])
    let output = ''
    const run = runProcess({
      command: opencode!,
      args: ['run', '--standalone', '--format', 'json', '--auto', PROMPT],
      cwd: project,
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: configContent },
      timeoutMs: 240_000,
      label: 'live-mcp-opencode',
      onStdoutLine: (line) => { output += line + '\n' }
    })
    const result = await run.done
    expect(result.exitCode).toBe(0)
    const connection = await connected
    expect(connection.projectPath).toBe(project)
    expect(connection.tabId).toBe('tab-live-opencode')
    expect(connection.client?.name).toBeTruthy()
    expect(output).toContain('9.9.9-live')
  })
})
