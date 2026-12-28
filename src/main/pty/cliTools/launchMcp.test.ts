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
import { cleanupLegacyCodexAideMcpFile, findCodexStdioMcpServers, findConflictingCodexStdioMcp, stripLegacyCodexAideMcp } from './codexMcpConfig'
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

const projectB64 = Buffer.from(String.raw`D:\Games\Re Engine`, 'utf8').toString('base64')

const server: LaunchMcpServer = {
  name: 'aide',
  url: 'http://127.0.0.1:45678/mcp',
  headers: { 'x-aide-token': 'tok-123', 'x-aide-project-b64': projectB64 },
  tabHeaders: { 'x-aide-tab': 'tab-3' },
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

  it('gives Codex the HTTP server as -c overrides with TOML literal strings', () => {
    const args = codexMcpArgs([server], 'win32')
    expect(args).toBe(
      ` -c 'mcp_servers.aide.url=''http://127.0.0.1:45678/mcp'''` +
      ` -c 'mcp_servers.aide.http_headers={''x-aide-token''=''tok-123'',''x-aide-project-b64''=''${projectB64}'',''x-aide-tab''=''tab-3''}'` +
      ` -c 'mcp_servers.aide.tool_timeout_sec=3100'`
    )
    expect(() => codexMcpArgs([{ ...server, url: "http://127.0.0.1:1/o'brien" }], 'win32')).toThrow(/single quote/)
  })

  it('adds a constant SessionStart MCP-tool hook to Codex only when aide MCP is wired', () => {
    const winArgs = codexLaunchArgs([server], 'win32')
    const hookWin = codexSessionStartHookArgs('win32')
    expect(winArgs).toBe(`${codexMcpArgs([server], 'win32')}${hookWin}`)
    expect(winArgs).not.toContain('"')
    expect(codexSessionStartHookOverride()).toBe(
      "hooks.SessionStart=[{hooks=[{type='mcp_tool',server='aide',tool='aide_session_context',timeout=15,statusMessage='Load AIDE MCP guidance',additionalContextLimit=10000}]}]"
    )

    // Trust identity stays byte-for-byte identical across different tabs, ports, and projects.
    const otherServer: LaunchMcpServer = {
      ...server,
      url: 'http://127.0.0.1:59999/mcp',
      tabHeaders: { 'x-aide-tab': 'tab-99' }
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
    expect(() => codexLaunchArgs([{ ...server, url: "http://127.0.0.1:1/o'brien" }], 'win32')).toThrow(/single quote/)

    // Interactive prepareLaunch gates on wired MCP servers and catches quoting failures cleanly.
    const prevCodexHome = process.env.CODEX_HOME
    process.env.CODEX_HOME = tempDir()
    try {
      expect(codexTool.prepareLaunch?.({ tabId: 'tab-1', projectPath: 'D:\\P', hook: null, mcpServers: [] })).toEqual({})
      const withAide = codexTool.prepareLaunch?.({ tabId: 'tab-3', projectPath: 'D:\\Games\\Re Engine', hook: null, mcpServers: [server] })
      expect(withAide?.args).toContain('mcp_servers.aide.url=')
      expect(withAide?.args).toContain('mcp_servers.aide.http_headers=')
      expect(withAide?.args).toContain('hooks.SessionStart=')
      const failedMcp = codexTool.prepareLaunch?.({
        tabId: 'tab-3',
        projectPath: "D:\\O'Brien\\proj",
        hook: null,
        mcpServers: [{ ...server, tabHeaders: { 'x-aide-tab': "tab'3" } }]
      })
      expect(failedMcp).toEqual({})
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = prevCodexHome
    }
  })

  it('strips legacy AIDE stdio mcp_servers.aide from Codex config.toml while keeping other entries intact', () => {
    const legacyToml = [
      'model = "gpt-6.3-astra"',
      '',
      '[mcp_servers.rutracker_metadata]',
      'command = "python"',
      'args = ["G:/rutracker/metadata_mcp_server.py"]',
      '',
      '[mcp_servers.aide]',
      'tool_timeout_sec = 1900',
      "command = 'E:\\Projects\\AIDE\\AIDE_Stable\\node_modules\\electron\\dist\\electron.exe'",
      `args = ['E:\\Projects\\AIDE\\AIDE_Stable\\resources\\mcp\\aide-mcp.cjs', "mcp"]`,
      '',
      '[mcp_servers.aide.env]',
      "AIDE_RUNTIME_DIR = 'C:\\Users\\Allex\\AppData\\Roaming\\aide\\runtime'",
      'ELECTRON_RUN_AS_NODE = "1"',
      '',
      "[projects.'e:\\projects\\aide\\aide']",
      'trust_level = "trusted"',
      ''
    ].join('\r\n')

    expect(findCodexStdioMcpServers(legacyToml, ['aide', 'aide_orchestration'])).toEqual(['aide'])
    const stripped = stripLegacyCodexAideMcp(legacyToml)
    expect(stripped.removed).toEqual(['aide'])
    expect(stripped.content).toBe([
      'model = "gpt-6.3-astra"',
      '',
      '[mcp_servers.rutracker_metadata]',
      'command = "python"',
      'args = ["G:/rutracker/metadata_mcp_server.py"]',
      '',
      "[projects.'e:\\projects\\aide\\aide']",
      'trust_level = "trusted"',
      ''
    ].join('\r\n'))
    expect(findCodexStdioMcpServers(stripped.content, ['aide', 'aide_orchestration'])).toEqual([])

    // Leaves custom non-AIDE stdio servers, HTTP entries, and similarly named servers untouched.
    const customToml = [
      '[mcp_servers.aide]',
      'command = "python"',
      'args = ["my-custom-aide.py"]',
      '',
      '[mcp_servers.aide_external]',
      'command = "electron.exe"',
      'args = ["aide-mcp.cjs", "mcp"]',
      '',
      '[mcp_servers.aide_orchestration]',
      'url = "http://127.0.0.1:9999/mcp"',
      ''
    ].join('\n')
    expect(findCodexStdioMcpServers(customToml, ['aide', 'aide_orchestration'])).toEqual(['aide'])
    expect(stripLegacyCodexAideMcp(customToml)).toEqual({ content: customToml, removed: [] })

    // Handles quoted headers, inline tables under [mcp_servers], and ignores headers inside multiline strings.
    const quotedAndInline = [
      'note = """',
      '[mcp_servers.aide]',
      'command = "fake"',
      'args = ["aide-mcp.cjs"]',
      '"""',
      '',
      '[mcp_servers."aide"]',
      'command = "aide.exe"',
      'args = ["C:/AIDE/resources/mcp/aide-mcp.cjs", "mcp"]',
      '',
      '[mcp_servers]',
      'aide_orchestration = { command = "aide.exe", args = ["aide-mcp.cjs"] }',
      'other = { command = "node", args = ["x.js"] }',
      ''
    ].join('\n')
    const cleanedQuoted = stripLegacyCodexAideMcp(quotedAndInline)
    expect(cleanedQuoted.removed).toEqual(['aide', 'aide_orchestration'])
    expect(cleanedQuoted.content).toContain('note = """')
    expect(cleanedQuoted.content).toContain('other = { command = "node", args = ["x.js"] }')
    expect(findCodexStdioMcpServers(cleanedQuoted.content, ['aide', 'aide_orchestration'])).toEqual([])
  })

  it('skips colliding Codex HTTP overrides when a non-AIDE or project stdio mcp_servers.aide remains', () => {
    const codexHome = tempDir()
    const project = tempDir()
    const userConfig = join(codexHome, 'config.toml')
    writeFileSync(userConfig, '[mcp_servers.aide]\ncommand = "python"\nargs = ["custom.py"]\n')

    expect(cleanupLegacyCodexAideMcpFile(userConfig)).toEqual([])
    expect(findConflictingCodexStdioMcp(userConfig, project, ['aide', 'aide_orchestration'])).toEqual([
      { serverName: 'aide', configPath: userConfig }
    ])

    const prevCodexHome = process.env.CODEX_HOME
    process.env.CODEX_HOME = codexHome
    try {
      const orchServer: LaunchMcpServer = {
        ...server,
        name: 'aide_orchestration',
        url: 'http://127.0.0.1:45678/mcp/orchestration'
      }
      // `aide` conflicts so it (and the SessionStart hook referencing it) is omitted; `aide_orchestration` stays.
      const res = codexTool.prepareLaunch?.({
        tabId: 'tab-3',
        projectPath: project,
        hook: null,
        mcpServers: [server, orchServer]
      })
      expect(res?.args).not.toContain('mcp_servers.aide.')
      expect(res?.args).not.toContain('hooks.SessionStart=')
      expect(res?.args).toContain('mcp_servers.aide_orchestration.url=')

      // Project-scoped `.codex/config.toml` conflict is also caught even when user config is clean.
      writeFileSync(userConfig, '')
      mkdirSync(join(project, '.codex'), { recursive: true })
      writeFileSync(join(project, '.codex', 'config.toml'), '[mcp_servers.aide]\ncommand = "node"\nargs = ["aide-mcp.cjs"]\n')
      const projRes = codexTool.prepareLaunch?.({
        tabId: 'tab-3',
        projectPath: project,
        hook: null,
        mcpServers: [server]
      })
      expect(projRes).toEqual({})
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = prevCodexHome
    }
  })

  it('gives Claude Code, Cursor and OpenCode the HTTP servers with tab identity and OpenCode codemode hints', () => {
    const headers = { ...server.headers, ...server.tabHeaders }
    const coreServer: LaunchMcpServer = { ...server, url: 'http://127.0.0.1:45678/mcp/core', eagerTools: ['view_show', 'aide_guide'] }
    const orchServer: LaunchMcpServer = {
      ...server,
      name: 'aide_orchestration',
      url: 'http://127.0.0.1:45678/mcp/orchestration',
      defer: true
    }
    expect(JSON.parse(claudeMcpConfig([server]))).toEqual({ mcpServers: { aide: { type: 'http', url: server.url, headers } } })
    expect(claudeMcpEnv([server], {})).toBeUndefined()
    expect(claudeMcpEnv([{ ...server, eagerTools: ['view_show'] }], {})).toEqual({ ENABLE_TOOL_SEARCH: 'false' })
    expect(claudeMcpEnv([{ ...server, eagerTools: ['view_show'] }], { ENABLE_TOOL_SEARCH: 'auto:5' })).toBeUndefined()
    expect(JSON.parse(cursorMcpPlugin([server]))).toMatchObject({ name: 'aide', mcpServers: { aide: { url: server.url, headers } } })
    const content = JSON.parse(openCodeMcpConfigContent(
      [coreServer, orchServer],
      JSON.stringify({ theme: 'dark', mcp: { mine: { type: 'remote', url: 'http://x' } } })
    ))
    expect(content).toEqual({
      theme: 'dark',
      mcp: {
        servers: {
          mine: { type: 'remote', url: 'http://x' },
          aide: { type: 'remote', url: coreServer.url, headers, oauth: false, codemode: false },
          aide_orchestration: { type: 'remote', url: orchServer.url, headers, oauth: false, codemode: true }
        }
      }
    })
  })

  it("keeps Devin's local project config: HTTP server with ${AIDE_TAB_ID} header, the user's servers kept", () => {
    const project = tempDir()
    mkdirSync(join(project, '.git', 'info'), { recursive: true })
    writeFileSync(join(project, '.git', 'info', 'exclude'), '# local\n')
    mkdirSync(join(project, '.devin'))
    const path = join(project, '.devin', 'mcp_config.local.json')
    writeFileSync(path, JSON.stringify({ mcpServers: { mine: { command: 'node', args: ['x.js'], transport: 'stdio' } } }))

    expect(syncDevinMcpConfig(project, [server], ['aide'])).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf-8')).mcpServers).toEqual({
      mine: { command: 'node', args: ['x.js'], transport: 'stdio' },
      aide: { url: server.url, transport: 'http', headers: { ...server.headers, 'x-aide-tab': '${AIDE_TAB_ID}' } }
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

  it("keeps Antigravity's .agents/mcp_config.json with HTTP url/headers and timeoutSeconds, excludes it from git, and builds per-tab settings", () => {
    const project = tempDir()
    mkdirSync(join(project, '.git', 'info'), { recursive: true })
    writeFileSync(join(project, '.git', 'info', 'exclude'), '# local\n')
    mkdirSync(join(project, '.agents'))
    const path = join(project, '.agents', 'mcp_config.json')
    writeFileSync(path, JSON.stringify({ mcpServers: { mine: { command: 'node', args: ['x.js'] } } }))

    const agyServer: LaunchMcpServer = { ...server, url: 'http://127.0.0.1:45678/mcp/core', eagerTools: ['view_show', 'agent_list', 'agent_send'] }
    const agyOrch: LaunchMcpServer = { ...server, name: 'aide_orchestration', url: 'http://127.0.0.1:45678/mcp/orchestration', defer: true }
    expect(syncAntigravityMcpConfig(project, [agyServer, agyOrch], ['aide', 'aide_orchestration'])).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf-8')).mcpServers).toEqual({
      mine: { command: 'node', args: ['x.js'] },
      aide: {
        url: agyServer.url,
        headers: server.headers,
        timeoutSeconds: 3100,
        tools: {
          view_show: { eager: true },
          agent_list: { eager: true },
          agent_send: { eager: true }
        }
      },
      aide_orchestration: {
        url: agyOrch.url,
        headers: server.headers,
        timeoutSeconds: 3100
      }
    })
    expect(readFileSync(join(project, '.git', 'info', 'exclude'), 'utf-8')).toBe('# local\n/.agents/mcp_config.json\n')
    expect(syncAntigravityMcpConfig(project, [agyServer, agyOrch], ['aide', 'aide_orchestration'])).toBe(false)

    // Pipelines + plans turned off: aide_orchestration is removed while aide and mine stay.
    expect(syncAntigravityMcpConfig(project, [agyServer], ['aide', 'aide_orchestration'])).toBe(true)
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf-8')).mcpServers)).toEqual(['mine', 'aide'])

    // Turned off completely: both AIDE entries go, user's stays.
    expect(syncAntigravityMcpConfig(project, [], ['aide', 'aide_orchestration'])).toBe(true)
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
