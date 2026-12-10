import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { LaunchMcpServer } from './types'
import { shellLiteral } from './launchFiles'
import { syncDevinMcpConfig } from './devinMcp'
import { syncAntigravityMcpConfig } from './antigravityMcp'
import { buildAntigravityTabSettings } from './antigravityHooks'
import { codexLaunchArgs, codexMcpArgs, codexSessionStartHookArgs, codexSessionStartHookOverride, codexTool } from './codex'
import { claudeMcpConfig, claudeMcpEnv } from './claudeCode'
import { cursorMcpPlugin } from './cursorAgent'
import { openCodeMcpConfigContent } from './openCode'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aide-launch-mcp-'))
  dirs.push(dir)
  return dir
}

const server: LaunchMcpServer = {
  name: 'aide',
  command: String.raw`C:\Program Files\AIDE\AIDE.exe`,
  args: [String.raw`C:\Program Files\AIDE\resources\app.asar.unpacked\resources\mcp\aide-mcp.cjs`, 'mcp'],
  env: { ELECTRON_RUN_AS_NODE: '1', AIDE_RUNTIME_DIR: String.raw`C:\Users\me\AppData\Roaming\aide\runtime` },
  tabEnv: { AIDE_TAB_ID: 'tab-3', AIDE_PROJECT: String.raw`D:\Games\Re Engine` },
  toolTimeoutSec: 3100
}

describe('AIDE MCP server at launch', () => {
  it('quotes one literal argument for PowerShell and sh', () => {
    expect(shellLiteral("it's", 'win32')).toBe("'it''s'")
    expect(shellLiteral('C:\\Users\\O\u2019Brien\\settings.json', 'win32')).toBe("'C:\\Users\\O\u2019\u2019Brien\\settings.json'")
    expect(shellLiteral('a\u2018b\u201Ac\u201Bd', 'win32')).toBe("'a\u2018\u2018b\u201A\u201Ac\u201B\u201Bd'")
    expect(shellLiteral("it's", 'linux')).toBe(String.raw`'it'\''s'`)
    expect(shellLiteral('/home/u/my "quoted" dir/settings.json', 'linux')).toBe(`'/home/u/my "quoted" dir/settings.json'`)
    expect(() => shellLiteral('say "hi"', 'win32')).toThrow(/double quote/)
  })

  it('gives Codex the server as -c overrides with TOML literal strings', () => {
    const args = codexMcpArgs([server], 'win32')
    expect(args).toBe(
      String.raw` -c 'mcp_servers.aide.command=''C:\Program Files\AIDE\AIDE.exe'''` +
      String.raw` -c 'mcp_servers.aide.args=[''C:\Program Files\AIDE\resources\app.asar.unpacked\resources\mcp\aide-mcp.cjs'',''mcp'']'` +
      String.raw` -c 'mcp_servers.aide.env={ELECTRON_RUN_AS_NODE=''1'',AIDE_RUNTIME_DIR=''C:\Users\me\AppData\Roaming\aide\runtime'',AIDE_TAB_ID=''tab-3'',AIDE_PROJECT=''D:\Games\Re Engine''}'` +
      " -c 'mcp_servers.aide.tool_timeout_sec=3100'"
    )
    expect(() => codexMcpArgs([{ ...server, command: String.raw`C:\O'Brien\AIDE.exe` }], 'win32')).toThrow(/single quote/)
  })

  it('adds a constant SessionStart MCP-tool hook to Codex only when aide MCP is wired', () => {
    const winArgs = codexLaunchArgs([server], 'win32')
    const hookWin = codexSessionStartHookArgs('win32')
    expect(winArgs).toBe(`${codexMcpArgs([server], 'win32')}${hookWin}`)
    expect(winArgs).not.toContain('"')
    expect(codexSessionStartHookOverride()).toBe(
      "hooks.SessionStart=[{hooks=[{type='mcp_tool',server='aide',tool='aide_session_context',timeout=15,statusMessage='Load AIDE MCP guidance',additionalContextLimit=10000}]}]"
    )

    // Trust identity stays byte-for-byte identical across different tabs, projects, and AIDE install paths.
    const otherServer: LaunchMcpServer = {
      ...server,
      command: String.raw`D:\Other\AIDE.exe`,
      tabEnv: { AIDE_TAB_ID: 'tab-99', AIDE_PROJECT: String.raw`E:\Another Project` }
    }
    const otherWinArgs = codexLaunchArgs([otherServer], 'win32')
    expect(otherWinArgs.slice(codexMcpArgs([otherServer], 'win32').length)).toBe(hookWin)

    // POSIX quoting works cleanly too.
    const linuxArgs = codexLaunchArgs([server], 'linux')
    expect(linuxArgs).toBe(`${codexMcpArgs([server], 'linux')}${codexSessionStartHookArgs('linux')}`)

    // Gating: no servers, non-aide server, or failed MCP wiring never emits the hook.
    expect(codexLaunchArgs([], 'win32')).toBe('')
    const foreignServer: LaunchMcpServer = { ...server, name: 'other' }
    expect(codexLaunchArgs([foreignServer], 'win32')).toBe(codexMcpArgs([foreignServer], 'win32'))
    expect(codexLaunchArgs([foreignServer], 'win32')).not.toContain('hooks.SessionStart')
    expect(() => codexLaunchArgs([{ ...server, command: String.raw`C:\O'Brien\AIDE.exe` }], 'win32')).toThrow(/single quote/)

    // Interactive prepareLaunch gates on wired MCP servers and catches quoting failures cleanly.
    expect(codexTool.prepareLaunch?.({ tabId: 'tab-1', projectPath: 'D:\\P', hook: null, mcpServers: [] })).toEqual({})
    const withAide = codexTool.prepareLaunch?.({ tabId: 'tab-3', projectPath: 'D:\\Games\\Re Engine', hook: null, mcpServers: [server] })
    expect(withAide?.args).toContain('mcp_servers.aide.command=')
    expect(withAide?.args).toContain('hooks.SessionStart=')
    const failedMcp = codexTool.prepareLaunch?.({
      tabId: 'tab-3',
      projectPath: "D:\\O'Brien\\proj",
      hook: null,
      mcpServers: [{ ...server, tabEnv: { AIDE_TAB_ID: 'tab-3', AIDE_PROJECT: "D:\\O'Brien\\proj" } }]
    })
    expect(failedMcp).toEqual({})
  })

  it('gives Claude Code, Cursor and OpenCode the server with the tab identity', () => {
    const env = { ...server.env, ...server.tabEnv }
    expect(JSON.parse(claudeMcpConfig([server]))).toEqual({ mcpServers: { aide: { type: 'stdio', command: server.command, args: server.args, env } } })
    expect(claudeMcpEnv([server], {})).toBeUndefined()
    expect(claudeMcpEnv([{ ...server, eagerTools: ['pipeline_hello'] }], {})).toEqual({ ENABLE_TOOL_SEARCH: 'false' })
    expect(claudeMcpEnv([{ ...server, eagerTools: ['pipeline_hello'] }], { ENABLE_TOOL_SEARCH: 'auto:5' })).toBeUndefined()
    expect(JSON.parse(cursorMcpPlugin([server]))).toMatchObject({ name: 'aide', mcpServers: { aide: { command: server.command, args: server.args, env } } })
    const content = JSON.parse(openCodeMcpConfigContent([server], JSON.stringify({ theme: 'dark', mcp: { mine: { type: 'remote', url: 'http://x' } } })))
    expect(content).toEqual({
      theme: 'dark',
      mcp: { mine: { type: 'remote', url: 'http://x' }, aide: { type: 'local', command: [server.command, ...server.args], environment: env, enabled: true } }
    })
  })

  it("keeps Devin's local project config: AIDE's entry without the tab identity, the user's servers kept", () => {
    const project = tempDir()
    mkdirSync(join(project, '.git', 'info'), { recursive: true })
    writeFileSync(join(project, '.git', 'info', 'exclude'), '# local\n')
    mkdirSync(join(project, '.devin'))
    const path = join(project, '.devin', 'mcp_config.local.json')
    writeFileSync(path, JSON.stringify({ mcpServers: { mine: { command: 'node', args: ['x.js'], transport: 'stdio' } } }))

    expect(syncDevinMcpConfig(project, [server], ['aide'])).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf-8')).mcpServers).toEqual({
      mine: { command: 'node', args: ['x.js'], transport: 'stdio' },
      aide: { command: server.command, args: server.args, env: server.env, transport: 'stdio' }
    })
    expect(readFileSync(join(project, '.git', 'info', 'exclude'), 'utf-8')).toBe('# local\n/.devin/mcp_config.local.json\n')
    expect(syncDevinMcpConfig(project, [server], ['aide'])).toBe(false)

    // Turned off: AIDE's entry goes, the user's stays.
    expect(syncDevinMcpConfig(project, [], ['aide'])).toBe(true)
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf-8')).mcpServers)).toEqual(['mine'])
  })

  it('writes no Devin config when there is nothing to add, and leaves a broken one alone', () => {
    const project = tempDir()
    expect(syncDevinMcpConfig(project, [], ['aide'])).toBe(false)
    expect(existsSync(join(project, '.devin'))).toBe(false)
    mkdirSync(join(project, '.devin'))
    writeFileSync(join(project, '.devin', 'mcp_config.local.json'), '{ broken')
    expect(() => syncDevinMcpConfig(project, [server], ['aide'])).toThrow(/not valid JSON/)
    expect(readFileSync(join(project, '.devin', 'mcp_config.local.json'), 'utf-8')).toBe('{ broken')
  })

  it("keeps Antigravity's .agents/mcp_config.json with timeoutSeconds, excludes it from git, and builds per-tab settings", () => {
    const project = tempDir()
    mkdirSync(join(project, '.git', 'info'), { recursive: true })
    writeFileSync(join(project, '.git', 'info', 'exclude'), '# local\n')
    mkdirSync(join(project, '.agents'))
    const path = join(project, '.agents', 'mcp_config.json')
    writeFileSync(path, JSON.stringify({ mcpServers: { mine: { command: 'node', args: ['x.js'] } } }))

    const agyServer: LaunchMcpServer = { ...server, eagerTools: ['pipeline_hello', 'agent_list', 'agent_send'] }
    expect(syncAntigravityMcpConfig(project, [agyServer], ['aide'])).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf-8')).mcpServers).toEqual({
      mine: { command: 'node', args: ['x.js'] },
      aide: {
        command: server.command,
        args: server.args,
        env: server.env,
        timeoutSeconds: 3100,
        tools: {
          pipeline_hello: { eager: true },
          agent_list: { eager: true },
          agent_send: { eager: true }
        }
      }
    })
    expect(readFileSync(join(project, '.git', 'info', 'exclude'), 'utf-8')).toBe('# local\n/.agents/mcp_config.json\n')
    expect(syncAntigravityMcpConfig(project, [agyServer], ['aide'])).toBe(false)

    // Turned off: AIDE's entry goes, user's stays.
    expect(syncAntigravityMcpConfig(project, [], ['aide'])).toBe(true)
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf-8')).mcpServers)).toEqual(['mine'])

    // Per-tab --settings merges permissions, trusts workspace, and wires title hook only when user has none.
    const winSettings = buildAntigravityTabSettings({
      tabId: 'tab-3',
      projectPath: project,
      hook: { port: 12345, token: 'tok' },
      mcpServerNames: ['aide'],
      userSettings: { permissions: { allow: ['command(git)'], deny: ['write_file(.env)'] }, trustedWorkspaces: ['C:\\Other'] },
      curlPath: 'C:\\Windows\\System32\\curl.exe',
      platform: 'win32'
    })
    expect(winSettings).toMatchObject({
      trustedWorkspaces: ['C:\\Other', project],
      permissions: { allow: ['command(git)', 'mcp(aide/*)'], deny: ['write_file(.env)'] },
      title: { type: 'command', enabled: true }
    })
    const winCmd = (winSettings?.title as { command: string }).command
    expect(winCmd).toBe('C:\\Windows\\System32\\curl.exe -s -m 2 -X POST http://127.0.0.1:12345/hook?tab=tab-3^&event=Title^&token=tok --data-binary @-')
    expect(winCmd).not.toContain('"')

    const linuxSettings = buildAntigravityTabSettings({
      tabId: 'tab-3',
      projectPath: project,
      hook: { port: 12345, token: 'tok' },
      mcpServerNames: [],
      userSettings: { trustedWorkspaces: [project] },
      curlPath: '/usr/bin/curl',
      platform: 'linux'
    })
    expect((linuxSettings?.title as { command: string }).command).toBe(
      '"/usr/bin/curl" -s -m 2 -X POST "http://127.0.0.1:12345/hook?tab=tab-3&event=Title&token=tok" --data-binary @-'
    )

    // Preserves a user-configured title command.
    const withUserTitle = buildAntigravityTabSettings({
      tabId: 'tab-3',
      projectPath: project,
      hook: { port: 12345, token: 'tok' },
      mcpServerNames: [],
      userSettings: { trustedWorkspaces: [project], title: { type: 'command', command: '~/my-title.sh' } },
      curlPath: 'curl'
    })
    expect(withUserTitle).toBeNull()
  })
})
