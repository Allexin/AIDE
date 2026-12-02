import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import {
  buildHookPostCommand,
  posixDoubleQuote,
  resetHookTransportStateForTest,
  resolveCurl,
  resolveNode,
  resolvePostHookScriptPath,
  type HookFallbackInfo
} from './hookTransport'
import { buildClaudeHookSettings } from './claudeHooks'
import { buildAntigravityTabSettings } from './antigravityHooks'
import { buildDevinHookEntries } from './devinHooks'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix = 'aide-hook-transport-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runPostHook(
  scriptPath: string,
  args: string[],
  stdinData: string,
  extraEnv: Record<string, string> = {}
): Promise<{ code: number | null; stdout: string; stderr: string; elapsedMs: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - started })
    })
    child.stdin.end(stdinData)
  })
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const sockets = new Set<import('net').Socket>()
  const server = http.createServer(handler)
  server.on('error', () => {
    // Keep a permanent error listener on test servers too.
  })
  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      for (const sock of sockets) sock.destroy()
      server.close(() => resolve())
    })
  return { server, port, close }
}

describe('hookTransport', () => {
  beforeEach(() => {
    resetHookTransportStateForTest()
  })

  it('locates the bundled/source post-hook.cjs script', () => {
    const scriptPath = resolvePostHookScriptPath()
    expect(scriptPath.replace(/\\/g, '/')).toMatch(/resources\/hooks\/post-hook\.cjs$/)
    expect(existsSync(scriptPath)).toBe(true)
  })

  it('resolves curl on POSIX from PATH and ~/.local/bin, skipping directories and non-executables', () => {
    const files = new Set(['/opt/bin/curl', '/home/alice/.local/bin/node'])
    expect(
      resolveCurl({
        platform: 'linux',
        pathVar: '/fake/dir:/opt/bin',
        homeDir: '/home/alice',
        isExecutable: (p) => files.has(p)
      })
    ).toBe('/opt/bin/curl')

    expect(
      resolveCurl({
        platform: 'linux',
        pathVar: '/fake/dir',
        homeDir: '/home/alice',
        isExecutable: (p) => files.has(p)
      })
    ).toBeNull()

    expect(
      resolveNode({
        platform: 'linux',
        pathVar: '/fake/dir',
        homeDir: '/home/alice',
        isExecutable: (p) => files.has(p)
      })
    ).toBe('/home/alice/.local/bin/node')
  })

  it('rejects a directory named curl on disk', () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, process.platform === 'win32' ? 'curl.exe' : 'curl'))
    expect(
      resolveCurl({
        platform: process.platform,
        pathVar: dir,
        systemRoot: dir
      })
    ).toBeNull()

    if (process.platform !== 'win32') {
      const nonExecDir = makeTempDir()
      const nonExec = join(nonExecDir, 'curl')
      writeFileSync(nonExec, '#!/bin/sh\n', 'utf8')
      chmodSync(nonExec, 0o644)
      expect(resolveCurl({ platform: 'linux', pathVar: nonExecDir })).toBeNull()

      chmodSync(nonExec, 0o755)
      expect(resolveCurl({ platform: 'linux', pathVar: nonExecDir })).toBe(nonExec)
    }
  })

  it('resolves curl on Windows preferring System32 over PATH and returning null when absent', () => {
    const existing = new Set(['C:\\Windows\\System32\\curl.exe', 'D:\\Tools\\curl.exe'])
    expect(
      resolveCurl({
        platform: 'win32',
        systemRoot: 'C:\\Windows',
        pathVar: 'D:\\Tools',
        isExecutable: (p) => existing.has(p)
      })
    ).toBe('C:\\Windows\\System32\\curl.exe')

    expect(
      resolveCurl({
        platform: 'win32',
        systemRoot: 'C:\\MissingWin',
        pathVar: 'D:\\Tools',
        isExecutable: (p) => existing.has(p)
      })
    ).toBe('D:\\Tools\\curl.exe')

    expect(
      resolveCurl({
        platform: 'win32',
        systemRoot: 'C:\\MissingWin',
        pathVar: 'D:\\Empty',
        isExecutable: (p) => existing.has(p)
      })
    ).toBeNull()
  })

  it('resolves relative, drive-rooted Windows, and backslash-containing POSIX PATH entries using target-platform rules', () => {
    const posixChecked: string[] = []
    const posixCurl = resolveCurl({
      platform: 'linux',
      cwd: '/opt/aide-main',
      pathVar: './tools:../shared-bin',
      isExecutable: (p) => {
        posixChecked.push(p)
        return p === '/opt/aide-main/tools/curl'
      }
    })
    expect(posixCurl).toBe('/opt/aide-main/tools/curl')
    expect(posixChecked).toEqual(['/opt/aide-main/tools/curl'])

    // On POSIX, a leading backslash is an ordinary character — `\tools` is relative to cwd.
    const posixBackslashChecked: string[] = []
    const posixBackslashCurl = resolveCurl({
      platform: 'linux',
      cwd: '/opt/aide-main',
      pathVar: '\\tools',
      isExecutable: (p) => {
        posixBackslashChecked.push(p)
        return p === '/opt/aide-main/\\tools/curl'
      }
    })
    expect(posixBackslashCurl).toBe('/opt/aide-main/\\tools/curl')
    expect(posixBackslashChecked).toEqual(['/opt/aide-main/\\tools/curl'])

    const posixBackslashCmd = buildHookPostCommand('http://127.0.0.1:9000/hook?tab=t1&event=Stop&token=tok', {
      platform: 'linux',
      resolveOpts: {
        cwd: '/opt/aide-main',
        pathVar: '\\tools',
        isExecutable: (p) => p === '/opt/aide-main/\\tools/curl'
      }
    })
    expect(posixBackslashCmd).toBe(
      '"/opt/aide-main/\\\\tools/curl" -s -m 2 -X POST "http://127.0.0.1:9000/hook?tab=t1&event=Stop&token=tok" --data-binary @-'
    )

    const posixNode = resolveNode({
      platform: 'linux',
      cwd: '/opt/aide-main',
      pathVar: '../shared-bin',
      isExecutable: (p) => p === '/opt/shared-bin/node'
    })
    expect(posixNode).toBe('/opt/shared-bin/node')

    const winChecked: string[] = []
    const winCurl = resolveCurl({
      platform: 'win32',
      cwd: 'D:\\AideMain',
      systemRoot: 'C:\\MissingWin',
      pathVar: '.\\tools;..\\shared',
      isExecutable: (p) => {
        winChecked.push(p)
        return p === 'D:\\AideMain\\tools\\curl.exe'
      }
    })
    expect(winCurl).toBe('D:\\AideMain\\tools\\curl.exe')
    expect(winChecked).toEqual(['C:\\MissingWin\\System32\\curl.exe', 'D:\\AideMain\\tools\\curl.exe'])

    // On Windows, drive-rooted `\tools` depends on cwd's drive and must resolve to `D:\tools`.
    const winDriveRootedChecked: string[] = []
    const winDriveRooted = resolveCurl({
      platform: 'win32',
      cwd: 'D:\\AideMain',
      systemRoot: 'C:\\MissingWin',
      pathVar: '\\tools',
      isExecutable: (p) => {
        winDriveRootedChecked.push(p)
        return p === 'D:\\tools\\curl.exe'
      }
    })
    expect(winDriveRooted).toBe('D:\\tools\\curl.exe')
    expect(winDriveRootedChecked).toEqual(['C:\\MissingWin\\System32\\curl.exe', 'D:\\tools\\curl.exe'])

    const cmd = buildHookPostCommand('http://127.0.0.1:9000/hook?tab=t1&event=Stop&token=tok', {
      platform: 'linux',
      resolveOpts: {
        cwd: '/opt/aide-main',
        pathVar: './tools',
        isExecutable: (p) => p === '/opt/aide-main/tools/curl'
      }
    })
    expect(cmd).toBe('"/opt/aide-main/tools/curl" -s -m 2 -X POST "http://127.0.0.1:9000/hook?tab=t1&event=Stop&token=tok" --data-binary @-')
  })

  it('selects curl when found, falls back to node or ELECTRON_RUN_AS_NODE on POSIX, and logs once', () => {
    const url = 'http://127.0.0.1:43210/hook?tab=t1&event=Stop&token=abc'
    const fallbacks: HookFallbackInfo[] = []

    // 1. curl present -> uses curl, no fallback diagnostic
    const withCurl = buildHookPostCommand(url, {
      platform: 'linux',
      resolveOpts: {
        pathVar: '/usr/bin',
        isExecutable: (p) => p === '/usr/bin/curl'
      },
      logFallback: (info) => fallbacks.push(info)
    })
    expect(withCurl).toBe(`"/usr/bin/curl" -s -m 2 -X POST "${url}" --data-binary @-`)
    expect(fallbacks).toHaveLength(0)

    // 2. curl absent, node present -> uses node + post-hook.cjs, logs once
    const withNode = buildHookPostCommand(url, {
      platform: 'linux',
      scriptPath: '/opt/AIDE/resources/hooks/post-hook.cjs',
      resolveOpts: {
        pathVar: '/usr/local/bin',
        isExecutable: (p) => p === '/usr/local/bin/node'
      },
      logFallback: (info) => fallbacks.push(info)
    })
    expect(withNode).toBe(`"/usr/local/bin/node" "/opt/AIDE/resources/hooks/post-hook.cjs" "${url}"`)
    expect(fallbacks).toEqual([
      {
        platform: 'linux',
        transport: 'node',
        runtime: '/usr/local/bin/node',
        scriptPath: '/opt/AIDE/resources/hooks/post-hook.cjs'
      }
    ])

    // 3. curl & node both absent -> uses ELECTRON_RUN_AS_NODE=1 + execPath + post-hook.cjs;
    //    diagnostic was already logged once so it does not fire again.
    const withElectron = buildHookPostCommand(url, {
      platform: 'linux',
      execPath: '/tmp/.mount_AIDE $1/aide',
      scriptPath: '/tmp/.mount_AIDE $1/resources/app.asar.unpacked/resources/hooks/post-hook.cjs',
      resolveOpts: {
        pathVar: '',
        isExecutable: () => false
      },
      logFallback: (info) => fallbacks.push(info)
    })
    expect(withElectron).toBe(
      `ELECTRON_RUN_AS_NODE=1 "/tmp/.mount_AIDE \\$1/aide" "/tmp/.mount_AIDE \\$1/resources/app.asar.unpacked/resources/hooks/post-hook.cjs" "${url}"`
    )
    expect(fallbacks).toHaveLength(1)
  })

  it('quotes POSIX shell metacharacters safely', () => {
    expect(posixDoubleQuote('/path/with $var `cmd` "q" \\b')).toBe('"/path/with \\$var \\`cmd\\` \\"q\\" \\\\b"')
  })

  it('supports Windows quote-free cmd commands (curl and fallback, including paths with spaces and CMD metacharacters)', () => {
    const url = 'http://127.0.0.1:43210/hook?tab=t1&event=Title&token=abc'
    const curlCmd = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: 'C:\\Windows\\System32\\curl.exe'
    })
    expect(curlCmd).toBe('C:\\Windows\\System32\\curl.exe -s -m 2 -X POST http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc --data-binary @-')
    expect(curlCmd).not.toContain('"')

    // curl path with spaces, CMD metacharacters, and %VAR% stays quote-free, avoids %PATH%, and invokes .\curl.exe
    const specialCurlCmd = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: 'C:\\Program Files\\Tools (1)&2 %TEMP%\\curl.exe'
    })
    expect(specialCurlCmd).toBe(
      'cd /d C:\\Program Files\\Tools ^(1^)^&2 %^TEMP%^\\&&.\\curl.exe -s -m 2 -X POST http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc --data-binary @-'
    )
    expect(specialCurlCmd).not.toContain('"')
    expect(specialCurlCmd).not.toContain('%PATH%')

    // quoteFreeWinCmd fallback with node in distinct dirs: disables CWD lookup, replaces PATH (no %PATH%), escapes %VAR%
    const quoteFreeNodeFallback = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: null,
      nodePath: 'C:\\Program Files\\nodejs %TEMP%\\node.exe',
      scriptPath: 'C:\\Program Files (x86)\\AIDE\\resources\\app.asar.unpacked\\resources\\hooks\\post-hook.cjs'
    })
    expect(quoteFreeNodeFallback).toBe(
      'set NoDefaultCurrentDirectoryInExePath=1&&set PATH=C:\\Program Files\\nodejs %^TEMP%^\\&&cd /d C:\\Program Files ^(x86^)\\AIDE\\resources\\app.asar.unpacked\\resources\\hooks&&node.exe .\\post-hook.cjs http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc'
    )
    expect(quoteFreeNodeFallback).not.toContain('"')
    expect(quoteFreeNodeFallback).not.toContain('%PATH%')

    // quoteFreeWinCmd fallback with ELECTRON_RUN_AS_NODE=1 when script is inside execPath's dir: cd /d + .\AIDE.exe
    const quoteFreeElectronFallback = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: null,
      nodePath: null,
      execPath: 'C:\\Program Files (x86)\\AIDE & Co %TEMP%\\AIDE.exe',
      scriptPath: 'C:\\Program Files (x86)\\AIDE & Co %TEMP%\\resources\\app.asar.unpacked\\resources\\hooks\\post-hook.cjs'
    })
    expect(quoteFreeElectronFallback).toBe(
      'set ELECTRON_RUN_AS_NODE=1&&cd /d C:\\Program Files ^(x86^)\\AIDE ^& Co %^TEMP%^\\&&.\\AIDE.exe resources\\app.asar.unpacked\\resources\\hooks\\post-hook.cjs http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc'
    )
    expect(quoteFreeElectronFallback).not.toContain('"')
    expect(quoteFreeElectronFallback).not.toContain('%PATH%')

    // quoteFreeWinCmd fallback without spaces stays concise and quote-free
    const quoteFreeCleanFallback = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: null,
      nodePath: 'C:\\nodejs\\node.exe',
      scriptPath: 'C:\\AIDE\\resources\\hooks\\post-hook.cjs'
    })
    expect(quoteFreeCleanFallback).toBe(
      'C:\\nodejs\\node.exe C:\\AIDE\\resources\\hooks\\post-hook.cjs http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc'
    )
    expect(quoteFreeCleanFallback).not.toContain('"')

    // Standard Windows fallback (Claude Code / Devin)
    const fallbackCmd = buildHookPostCommand(url, {
      platform: 'win32',
      curlPath: null,
      nodePath: null,
      execPath: 'C:\\AIDE\\AIDE.exe',
      scriptPath: 'C:\\AIDE\\resources\\hooks\\post-hook.cjs'
    })
    expect(fallbackCmd).toBe(`set ELECTRON_RUN_AS_NODE=1&& "C:\\AIDE\\AIDE.exe" "C:\\AIDE\\resources\\hooks\\post-hook.cjs" "${url}"`)
  })

  it('uses pushd/popd instead of cd /d for Windows UNC paths with spaces in quoteFreeWinCmd mode and preserves exit status', () => {
    const url = 'http://127.0.0.1:43210/hook?tab=t1&event=Title&token=abc'
    const popdSuffix = '&call set _aide_rc=%^errorlevel%&popd&call exit /b %^_aide_rc%'

    // 1. curl on a UNC share with spaces & metacharacters
    const uncCurl = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: '\\\\fileserver\\tools\\Program Files (1)&2\\curl.exe'
    })
    expect(uncCurl).toBe(
      `pushd \\\\fileserver\\tools\\Program Files ^(1^)^&2&&.\\curl.exe -s -m 2 -X POST http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc --data-binary @-${popdSuffix}`
    )
    expect(uncCurl).not.toContain('cd /d')
    expect(uncCurl).not.toContain('"')
    expect(uncCurl).not.toContain('%PATH%')

    // 2. Fallback with script inside UNC install dir containing spaces
    const uncElectron = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: null,
      nodePath: null,
      execPath: '\\\\fileserver\\apps\\AIDE (1)&2\\AIDE.exe',
      scriptPath: '\\\\fileserver\\apps\\AIDE (1)&2\\resources\\app.asar.unpacked\\resources\\hooks\\post-hook.cjs'
    })
    expect(uncElectron).toBe(
      `set ELECTRON_RUN_AS_NODE=1&&pushd \\\\fileserver\\apps\\AIDE ^(1^)^&2&&.\\AIDE.exe resources\\app.asar.unpacked\\resources\\hooks\\post-hook.cjs http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc${popdSuffix}`
    )
    expect(uncElectron).not.toContain('cd /d')
    expect(uncElectron).not.toContain('"')

    // 3. Fallback across distinct UNC directories with spaces & %VAR%
    const uncDistinct = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: null,
      nodePath: '\\\\fileserver\\tools\\node js\\node.exe',
      scriptPath: '\\\\fileserver\\apps\\AIDE %TEMP%\\resources\\hooks\\post-hook.cjs'
    })
    expect(uncDistinct).toBe(
      `set NoDefaultCurrentDirectoryInExePath=1&&set PATH=\\\\fileserver\\tools\\node js&&pushd \\\\fileserver\\apps\\AIDE %^TEMP%^\\resources\\hooks&&node.exe .\\post-hook.cjs http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc${popdSuffix}`
    )
    expect(uncDistinct).not.toContain('cd /d')
    expect(uncDistinct).not.toContain('"')
    expect(uncDistinct).not.toContain('%PATH%')

    // 4. Clean local runtime + UNC script path with spaces
    const localNodeUncScript = buildHookPostCommand(url, {
      platform: 'win32',
      quoteFreeWinCmd: true,
      curlPath: null,
      nodePath: 'C:\\nodejs\\node.exe',
      scriptPath: '\\\\fileserver\\apps\\AIDE Share\\resources\\hooks\\post-hook.cjs'
    })
    expect(localNodeUncScript).toBe(
      `pushd \\\\fileserver\\apps\\AIDE Share\\resources\\hooks&&C:\\nodejs\\node.exe .\\post-hook.cjs http://127.0.0.1:43210/hook?tab=t1^&event=Title^&token=abc${popdSuffix}`
    )
    expect(localNodeUncScript).not.toContain('cd /d')
    expect(localNodeUncScript).not.toContain('"')
  })

  it('wires claudeHooks, antigravityHooks, and devinHooks through buildHookPostCommand', () => {
    const linuxFallbackOpts = {
      platform: 'linux' as const,
      curlPath: null,
      nodePath: null,
      execPath: '/opt/aide/aide',
      scriptPath: '/opt/aide/resources/hooks/post-hook.cjs'
    }

    const claudeJson = JSON.parse(buildClaudeHookSettings('tab-1', 9000, 'tok', linuxFallbackOpts)) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
    }
    expect(claudeJson.hooks.SessionStart[0].hooks[0].command).toBe(
      'ELECTRON_RUN_AS_NODE=1 "/opt/aide/aide" "/opt/aide/resources/hooks/post-hook.cjs" "http://127.0.0.1:9000/hook?tab=tab-1&event=SessionStart&token=tok"'
    )
    expect(claudeJson.hooks.Stop[0].hooks[0].command).toBe(
      'ELECTRON_RUN_AS_NODE=1 "/opt/aide/aide" "/opt/aide/resources/hooks/post-hook.cjs" "http://127.0.0.1:9000/hook?tab=tab-1&event=Stop&token=tok"'
    )

    const agySettings = buildAntigravityTabSettings({
      tabId: 'tab-1',
      projectPath: '/home/u/proj',
      hook: { port: 9000, token: 'tok' },
      mcpServerNames: [],
      userSettings: { trustedWorkspaces: ['/home/u/proj'] },
      platform: 'linux',
      curlPath: null,
      transportOpts: {
        nodePath: '/usr/bin/node',
        scriptPath: '/opt/aide/resources/hooks/post-hook.cjs'
      }
    })
    expect((agySettings?.title as { command: string }).command).toBe(
      '"/usr/bin/node" "/opt/aide/resources/hooks/post-hook.cjs" "http://127.0.0.1:9000/hook?tab=tab-1&event=Title&token=tok"'
    )

    const devinHooks = buildDevinHookEntries('tab-1', 9000, 'tok', linuxFallbackOpts) as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >
    expect(devinHooks.SessionStart[0].hooks[0].command).toBe(
      'ELECTRON_RUN_AS_NODE=1 "/opt/aide/aide" "/opt/aide/resources/hooks/post-hook.cjs" "http://127.0.0.1:9000/hook?tab=tab-1&event=SessionStart&token=tok"'
    )
    expect(devinHooks.Stop[0].hooks[0].command).toBe(
      'ELECTRON_RUN_AS_NODE=1 "/opt/aide/aide" "/opt/aide/resources/hooks/post-hook.cjs" "http://127.0.0.1:9000/hook?tab=tab-1&event=Stop&token=tok"'
    )
  })
})

describe('post-hook.cjs integration', () => {
  const scriptPath = resolvePostHookScriptPath()

  it('POSTs stdin verbatim, writes response body to stdout, and exits 0', async () => {
    const received: { method?: string; url?: string; body?: string } = {}
    const srv = await startServer((req, res) => {
      received.method = req.method
      received.url = req.url
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(Buffer.from(c)))
      req.on('end', () => {
        received.body = Buffer.concat(chunks).toString('utf8')
        res.statusCode = 200
        res.end('✳ My Conversation')
      })
    })
    try {
      const payload = JSON.stringify({
        session_id: 'sess-42',
        transcript_path: '/tmp/t.jsonl',
        conversation_title: 'Привет 🌍'
      })
      const result = await runPostHook(
        scriptPath,
        [`http://127.0.0.1:${srv.port}/hook?tab=tab-7&event=Title&token=secret`],
        payload
      )
      expect(result.code).toBe(0)
      expect(result.stderr).toBe('')
      expect(result.stdout).toBe('✳ My Conversation')
      expect(received).toEqual({
        method: 'POST',
        url: '/hook?tab=tab-7&event=Title&token=secret',
        body: payload
      })
    } finally {
      await srv.close()
    }
  })

  it('handles empty stdin and empty response body cleanly', async () => {
    let gotBody = 'unset'
    const srv = await startServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(Buffer.from(c)))
      req.on('end', () => {
        gotBody = Buffer.concat(chunks).toString('utf8')
        res.statusCode = 200
        res.end()
      })
    })
    try {
      const result = await runPostHook(scriptPath, [`http://127.0.0.1:${srv.port}/hook`], '')
      expect(result.code).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('')
      expect(gotBody).toBe('')
    } finally {
      await srv.close()
    }
  })

  it('exits cleanly within timeout on connection refusal', async () => {
    // Bind and immediately close an ephemeral port so connections are refused.
    const srv = await startServer((_req, res) => res.end('ok'))
    const closedPort = srv.port
    await srv.close()

    const result = await runPostHook(
      scriptPath,
      [`http://127.0.0.1:${closedPort}/hook?tab=t1&event=Stop&token=x`],
      '{"session_id":"s1"}'
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
    expect(result.elapsedMs).toBeLessThan(2000)
  })

  it('exits cleanly within timeout when the server hangs without responding', async () => {
    const srv = await startServer((req) => {
      // Drain request body and intentionally never respond.
      req.resume()
    })
    try {
      const result = await runPostHook(
        scriptPath,
        [`http://127.0.0.1:${srv.port}/hook?tab=t1&event=Stop&token=x`],
        '{"session_id":"s1"}',
        { AIDE_HOOK_TIMEOUT_MS: '250' }
      )
      expect(result.code).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('')
      expect(result.elapsedMs).toBeLessThan(1500)
    } finally {
      await srv.close()
    }
  })

  it('exits cleanly when URL is missing or invalid', async () => {
    const missing = await runPostHook(scriptPath, [], '')
    expect(missing.code).toBe(0)
    expect(missing.stdout).toBe('')

    const invalid = await runPostHook(scriptPath, ['not-a-url'], '')
    expect(invalid.code).toBe(0)
    expect(invalid.stdout).toBe('')
  })

  it.skipIf(process.platform !== 'win32')(
    'executes quote-free Windows cmd fallback end-to-end across distinct dirs with spaces, %TEMP%, ampersands in inherited PATH, and rogue CWD binaries',
    async () => {
      const root = makeTempDir()
      const projectCwd = join(root, 'project-cwd')
      const dirWithSpecials = join(root, 'Program Files (1)&2 %TEMP% end', 'hooks')
      const runtimeParent = join(root, 'runtime (1)&2 %TEMP% end')
      const runtimeJunction = join(runtimeParent, 'node-bin')
      mkdirSync(projectCwd, { recursive: true })
      mkdirSync(dirWithSpecials, { recursive: true })
      mkdirSync(runtimeParent, { recursive: true })
      symlinkSync(dirname(process.execPath), runtimeJunction, 'junction')

      const copiedScript = join(dirWithSpecials, 'post-hook.cjs')
      copyFileSync(scriptPath, copiedScript)

      // Place a rogue same-named executable in both projectCwd and scriptDir to prove neither is launched.
      const sysRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
      const benignExe = join(sysRoot, 'System32', 'hostname.exe')
      const nodeExeName = basename(process.execPath)
      if (existsSync(benignExe)) {
        copyFileSync(benignExe, join(projectCwd, nodeExeName))
        copyFileSync(benignExe, join(dirWithSpecials, nodeExeName))
      }

      let receivedBody = ''
      let receivedUrl = ''
      const srv = await startServer((req, res) => {
        receivedUrl = req.url ?? ''
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(Buffer.from(c)))
        req.on('end', () => {
          receivedBody = Buffer.concat(chunks).toString('utf8')
          res.statusCode = 200
          res.end('Title From Cmd')
        })
      })

      try {
        const url = `http://127.0.0.1:${srv.port}/hook?tab=tab%209&event=Title&token=tok9`
        const cmd = buildHookPostCommand(url, {
          platform: 'win32',
          quoteFreeWinCmd: true,
          curlPath: null,
          nodePath: null,
          execPath: join(runtimeJunction, nodeExeName),
          scriptPath: copiedScript
        })
        expect(cmd).not.toContain('"')
        expect(cmd).not.toContain('%PATH%')

        const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn('cmd.exe', ['/d', '/c', cmd], {
            cwd: projectCwd,
            env: { ...process.env, PATH: `C:\\Evil&Dir;${process.env.PATH ?? ''}` },
            stdio: ['pipe', 'pipe', 'pipe']
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (c) => {
            stdout += String(c)
          })
          child.stderr.on('data', (c) => {
            stderr += String(c)
          })
          child.on('error', reject)
          child.on('close', (code) => resolve({ code, stdout, stderr }))
          child.stdin.end('{"session_id":"s-cmd"}')
        })

        expect(result.code).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toBe('Title From Cmd')
        expect(receivedUrl).toBe('/hook?tab=tab%209&event=Title&token=tok9')
        expect(receivedBody).toBe('{"session_id":"s-cmd"}')
      } finally {
        await srv.close()
      }
    }
  )

  it.skipIf(process.platform !== 'win32')(
    'executes quote-free Windows cmd curl command without launching a same-named curl.exe in the project cwd',
    async () => {
      const sysRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
      const realCurl = join(sysRoot, 'System32', 'curl.exe')
      const benignExe = join(sysRoot, 'System32', 'hostname.exe')
      if (!existsSync(realCurl) || !existsSync(benignExe)) return

      const root = makeTempDir()
      const projectCwd = join(root, 'project-cwd')
      const curlDir = join(root, 'Tools (1)&2 %TEMP% end')
      mkdirSync(projectCwd, { recursive: true })
      mkdirSync(curlDir, { recursive: true })

      const resolvedCurl = join(curlDir, 'curl.exe')
      copyFileSync(realCurl, resolvedCurl)
      // Rogue curl.exe in the project working directory must NOT be launched.
      copyFileSync(benignExe, join(projectCwd, 'curl.exe'))

      let receivedBody = ''
      let receivedUrl = ''
      const srv = await startServer((req, res) => {
        receivedUrl = req.url ?? ''
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(Buffer.from(c)))
        req.on('end', () => {
          receivedBody = Buffer.concat(chunks).toString('utf8')
          res.statusCode = 200
          res.end('Title From Real Curl')
        })
      })

      try {
        const url = `http://127.0.0.1:${srv.port}/hook?tab=tab%20curl&event=Title&token=tokc`
        const cmd = buildHookPostCommand(url, {
          platform: 'win32',
          quoteFreeWinCmd: true,
          curlPath: resolvedCurl
        })
        expect(cmd).not.toContain('"')
        expect(cmd).not.toContain('%PATH%')

        const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn('cmd.exe', ['/d', '/c', cmd], {
            cwd: projectCwd,
            env: { ...process.env, PATH: `C:\\Evil&Dir;${process.env.PATH ?? ''}` },
            stdio: ['pipe', 'pipe', 'pipe']
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (c) => {
            stdout += String(c)
          })
          child.stderr.on('data', (c) => {
            stderr += String(c)
          })
          child.on('error', reject)
          child.on('close', (code) => resolve({ code, stdout, stderr }))
          child.stdin.end('{"session_id":"s-curl"}')
        })

        expect(result.code).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toBe('Title From Real Curl')
        expect(receivedUrl).toBe('/hook?tab=tab%20curl&event=Title&token=tokc')
        expect(receivedBody).toBe('{"session_id":"s-curl"}')
      } finally {
        await srv.close()
      }
    }
  )

  it.skipIf(process.platform !== 'win32')(
    'executes quote-free Windows cmd fallback end-to-end when script path is a UNC share with spaces',
    async () => {
      const root = makeTempDir()
      const dirWithSpecials = join(root, 'UNC Dir (1)&2 %TEMP% end', 'hooks')
      mkdirSync(dirWithSpecials, { recursive: true })
      const copiedScript = join(dirWithSpecials, 'post-hook.cjs')
      copyFileSync(scriptPath, copiedScript)

      // Map C:\Users\... to \\localhost\Users\... when available on the host.
      const uncScript = copiedScript.replace(/^C:\\Users\\/i, '\\\\localhost\\Users\\')
      if (uncScript === copiedScript || !existsSync(uncScript)) return

      let receivedBody = ''
      let receivedUrl = ''
      const srv = await startServer((req, res) => {
        receivedUrl = req.url ?? ''
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(Buffer.from(c)))
        req.on('end', () => {
          receivedBody = Buffer.concat(chunks).toString('utf8')
          res.statusCode = 200
          res.end('Title From UNC')
        })
      })

      try {
        const url = `http://127.0.0.1:${srv.port}/hook?tab=tab%20unc&event=Title&token=toku`
        const cmd = buildHookPostCommand(url, {
          platform: 'win32',
          quoteFreeWinCmd: true,
          curlPath: null,
          nodePath: process.execPath,
          scriptPath: uncScript
        })
        expect(cmd).toContain('pushd ')
        expect(cmd).not.toContain('cd /d')
        expect(cmd).not.toContain('"')

        const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn('cmd.exe', ['/d', '/c', cmd], {
            cwd: root,
            env: { ...process.env, PATH: `C:\\Evil&Dir;${process.env.PATH ?? ''}` },
            stdio: ['pipe', 'pipe', 'pipe']
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (c) => {
            stdout += String(c)
          })
          child.stderr.on('data', (c) => {
            stderr += String(c)
          })
          child.on('error', reject)
          child.on('close', (code) => resolve({ code, stdout, stderr }))
          child.stdin.end('{"session_id":"s-unc"}')
        })

        expect(result.code).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toBe('Title From UNC')
        expect(receivedUrl).toBe('/hook?tab=tab%20unc&event=Title&token=toku')
        expect(receivedBody).toBe('{"session_id":"s-unc"}')
      } finally {
        await srv.close()
      }
    }
  )

  it.skipIf(process.platform !== 'win32')(
    'preserves non-zero exit codes across popd for failing Windows UNC pushd commands',
    async () => {
      const root = makeTempDir()
      const uncLocalDir = join(root, 'UNC Fail (1)&2')
      mkdirSync(uncLocalDir, { recursive: true })
      const uncDir = uncLocalDir.replace(/^C:\\Users\\/i, '\\\\localhost\\Users\\')
      if (uncDir === uncLocalDir || !existsSync(uncDir)) return

      const runCmd = (cmd: string): Promise<{ code: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawn('cmd.exe', ['/d', '/c', cmd], {
            cwd: root,
            env: { ...process.env, _aide_rc: '99' },
            stdio: ['pipe', 'pipe', 'pipe']
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (c) => {
            stdout += String(c)
          })
          child.stderr.on('data', (c) => {
            stderr += String(c)
          })
          child.on('error', reject)
          child.on('close', (code) => resolve({ code, stdout, stderr }))
          child.stdin.end('{}')
        })

      // 1. Failing fallback script on UNC share must preserve its exact non-zero exit code (42).
      const failingScriptLocal = join(uncLocalDir, 'fail42.cjs')
      writeFileSync(failingScriptLocal, 'process.exit(42)\n', 'utf8')
      const failingScriptCmd = buildHookPostCommand('http://127.0.0.1:9/hook?tab=t1&event=Title&token=tok', {
        platform: 'win32',
        quoteFreeWinCmd: true,
        curlPath: null,
        nodePath: process.execPath,
        scriptPath: join(uncDir, 'fail42.cjs')
      })
      expect(failingScriptCmd).not.toContain('"')
      const failScriptRes = await runCmd(failingScriptCmd)
      expect(failScriptRes.code).toBe(42)

      // 2. Failing curl on UNC share against a closed port must preserve curl's non-zero exit code (7).
      const sysRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
      const realCurl = join(sysRoot, 'System32', 'curl.exe')
      if (existsSync(realCurl)) {
        copyFileSync(realCurl, join(uncLocalDir, 'curl.exe'))
        const srv = await startServer((_req, res) => res.end('ok'))
        const closedPort = srv.port
        await srv.close()

        const failingCurlCmd = buildHookPostCommand(
          `http://127.0.0.1:${closedPort}/hook?tab=t1&event=Title&token=tok`,
          {
            platform: 'win32',
            quoteFreeWinCmd: true,
            curlPath: join(uncDir, 'curl.exe')
          }
        )
        expect(failingCurlCmd).not.toContain('"')
        const failCurlRes = await runCmd(failingCurlCmd)
        expect(failCurlRes.code).toBe(7)
      }

      // 3. Failing pushd itself (missing UNC directory) must preserve non-zero exit code.
      const missingUncCmd = buildHookPostCommand('http://127.0.0.1:9/hook?tab=t1&event=Title&token=tok', {
        platform: 'win32',
        quoteFreeWinCmd: true,
        curlPath: null,
        nodePath: process.execPath,
        scriptPath: '\\\\localhost\\Users\\__aide_missing_unc_dir_xyz__\\post-hook.cjs'
      })
      const missingRes = await runCmd(missingUncCmd)
      expect(missingRes.code).not.toBe(0)
    }
  )
})
