import { existsSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, posix, win32 } from 'path'
import { isExecutableFilePosix, stripTrailingPathSeparators } from '../../platform'
import { logEvent } from '../../diagnostics'

/**
 * Shared HTTP POST transport builder for CLI hooks (Claude Code, Antigravity, Devin).
 *
 * Uses `curl` when an actual executable `curl` binary is present (lowest startup
 * overhead, ~5 ms). When `curl` is absent (for example on minimal Linux installs),
 * falls back to `resources/hooks/post-hook.cjs` executed via `node` on PATH or
 * AIDE's own Electron binary in `ELECTRON_RUN_AS_NODE=1` mode.
 */

export interface ResolveExecutableOptions {
  platform?: NodeJS.Platform
  pathVar?: string
  homeDir?: string
  pathDelimiter?: string
  systemRoot?: string
  /** Base working directory used to resolve relative `PATH` entries (defaults to `process.cwd()`). */
  cwd?: string
  isExecutable?: (filePath: string) => boolean
}

export interface HookFallbackInfo {
  platform: NodeJS.Platform
  transport: 'node' | 'electron'
  runtime: string
  scriptPath: string
}

export interface BuildHookPostCommandOptions {
  platform?: NodeJS.Platform
  /**
   * On Windows, Antigravity invokes `title.command` via `cmd /c <command>` where
   * double quotes are stripped/escaped by cmd.exe. Keep the Windows command
   * quote-free and escape `&` query separators with `^&`.
   */
  quoteFreeWinCmd?: boolean
  /** Override resolved `curl` path (`null` forces fallback; `undefined` auto-detects). */
  curlPath?: string | null
  /** Override resolved `node` path (`null` forces `ELECTRON_RUN_AS_NODE=1`; `undefined` auto-detects). */
  nodePath?: string | null
  /** Override `process.execPath` used for the `ELECTRON_RUN_AS_NODE=1` fallback. */
  execPath?: string
  /** Override the path to `resources/hooks/post-hook.cjs`. */
  scriptPath?: string
  /** Override executable lookup options (for unit tests). */
  resolveOpts?: ResolveExecutableOptions
  /** Override the one-time fallback diagnostic logger (defaults to `logEvent`). */
  logFallback?: (info: HookFallbackInfo) => void
}

let fallbackLogged = false

/** Reset one-time fallback diagnostic state (unit tests only). */
export function resetHookTransportStateForTest(): void {
  fallbackLogged = false
}

function isExecutableFileWin(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function resolveSearchDir(dir: string, platform: NodeJS.Platform, cwd: string): string {
  if (platform === 'win32') {
    return win32.resolve(cwd, dir)
  }
  return posix.resolve(cwd, dir)
}

function joinInDir(dir: string, name: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? win32.join(dir, name) : posix.join(dir, name)
}

function resolveExecutablePath(
  name: string,
  opts: ResolveExecutableOptions,
  posixDirs: { prefix?: string[]; suffix?: string[] },
  winSystem32 = false
): string | null {
  const platform = opts.platform ?? process.platform
  const check = opts.isExecutable ?? (platform === 'win32' ? isExecutableFileWin : isExecutableFilePosix)
  const sep = opts.pathDelimiter ?? (platform === 'win32' ? ';' : ':')
  const cwd = opts.cwd ?? process.cwd()

  if (platform === 'win32') {
    const exeName = name.toLowerCase().endsWith('.exe') ? name : `${name}.exe`
    const dirs: string[] = []
    if (winSystem32 && (opts.systemRoot !== undefined || opts.pathVar === undefined)) {
      const sysRoot = opts.systemRoot ?? process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
      dirs.push(win32.join(sysRoot, 'System32'))
    }
    const pathVar = opts.pathVar !== undefined ? opts.pathVar : (process.env.PATH ?? '')
    dirs.push(...pathVar.split(sep))
    const seen = new Set<string>()
    for (const dir of dirs) {
      if (!dir) continue
      const absDir = resolveSearchDir(dir, 'win32', cwd)
      const key = stripTrailingPathSeparators(absDir, 'win32').toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const candidate = joinInDir(absDir, exeName, 'win32')
      if (check(candidate)) return candidate
    }
    return null
  }

  const home = opts.homeDir ?? homedir()
  const localBin = posix.join(home, '.local', 'bin')
  const dirs =
    opts.pathVar !== undefined
      ? [...opts.pathVar.split(sep), ...(opts.homeDir !== undefined ? [localBin] : [])]
      : [
          ...(posixDirs.prefix ?? []),
          ...(process.env.PATH ?? '').split(sep),
          ...(posixDirs.suffix ?? []),
          localBin
        ]

  const seen = new Set<string>()
  for (const dir of dirs) {
    if (!dir) continue
    const absDir = resolveSearchDir(dir, platform, cwd)
    const key = stripTrailingPathSeparators(absDir, platform)
    if (seen.has(key)) continue
    seen.add(key)
    const candidate = joinInDir(absDir, name, platform)
    if (check(candidate)) return candidate
  }
  return null
}

/**
 * Locate an executable `curl` binary, or return `null` when none is found.
 * Prefers OS-bundled locations (`System32\curl.exe` on Windows, `/usr/bin/curl`
 * and `/bin/curl` on POSIX) before scanning `PATH` (and `~/.local/bin` on POSIX).
 */
export function resolveCurl(opts: ResolveExecutableOptions = {}): string | null {
  return resolveExecutablePath('curl', opts, { prefix: ['/usr/bin', '/bin'] }, true)
}

/**
 * Locate an executable `node` binary on `PATH` (plus standard POSIX locations
 * and `~/.local/bin`), or return `null` when none is found.
 */
export function resolveNode(opts: ResolveExecutableOptions = {}): string | null {
  return resolveExecutablePath('node', opts, { suffix: ['/usr/local/bin', '/usr/bin', '/bin'] }, false)
}

/**
 * Absolute path to `resources/hooks/post-hook.cjs` outside `app.asar` so a
 * plain Node / `ELECTRON_RUN_AS_NODE=1` process can execute it.
 */
export function resolvePostHookScriptPath(): string {
  const bundled = join(__dirname, '../../resources/hooks/post-hook.cjs').replace(
    /app\.asar([\\/])/,
    'app.asar.unpacked$1'
  )
  if (existsSync(bundled)) return bundled
  const fromSource = join(__dirname, '../../../../resources/hooks/post-hook.cjs')
  if (existsSync(fromSource)) return fromSource
  return bundled
}

/** Escape a string for safe inclusion inside a POSIX double-quoted shell argument. */
export function posixDoubleQuote(value: string): string {
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`
}

/** Characters that split tokens or have special meaning in unquoted `cmd.exe` commands. */
const WIN_CMD_SPECIAL_RE = /[\s"&|<>^()%,;=]/

/**
 * Escape unquoted `cmd.exe` syntax metacharacters (`&`, `|`, `<`, `>`, `^`, `(`, `)`)
 * and break `%VAR%` environment-variable expansion without using double quotes.
 *
 * In `cmd.exe /c` command mode, inserting `^` immediately after `%` (when another
 * character follows) stops `%VAR%` lookup from matching any real variable, leaving
 * the literal `%` intact once `cmd.exe` strips the caret in phase 2.
 */
function escapeWinCmdValue(value: string): string {
  return value.replace(/([&|<>^()])/g, '^$1').replace(/%(?=.)/g, '%^')
}

/**
 * Escape a Windows directory path for unquoted `cd /d <dir>` or `set PATH=<dir>`.
 * Appending a trailing `\` when the path ends with `%` ensures the trailing `%`
 * gets `^`-escaped too and can never pair with a later `%` in the command line.
 */
function escapeWinCmdDir(dir: string): string {
  const safe = dir.endsWith('%') ? `${dir}\\` : dir
  return escapeWinCmdValue(safe)
}

function isWinUncPath(filePath: string): boolean {
  return filePath.startsWith('\\\\') || filePath.startsWith('//')
}

/**
 * Append a directory-change step to `parts`. Local paths use `cd /d`; UNC paths
 * (`\\server\share\...`) use `pushd` because `cmd.exe` rejects UNC paths as
 * current directories in `cd /d`. Returns `true` when `pushd` was used so the
 * caller appends `&popd` to release the temporary mapped drive.
 */
function appendWinChdir(parts: string[], dir: string): boolean {
  const escaped = escapeWinCmdDir(win32.normalize(dir))
  if (isWinUncPath(dir)) {
    parts.push(`pushd ${escaped}`)
    return true
  }
  parts.push(`cd /d ${escaped}`)
  return false
}

function finalizeWinCmd(parts: string[], usedPushd: boolean): string {
  const cmd = parts.join('&&')
  // Preserve the hook command's exit code across `popd` without double quotes:
  // `%^var%` defers `%var%` expansion past parse time so `call` evaluates it at runtime.
  return usedPushd ? `${cmd}&call set _aide_rc=%^errorlevel%&popd&call exit /b %^_aide_rc%` : cmd
}

/**
 * Build a quote-free `cmd.exe` command for Antigravity's Windows `title.command`
 * hook without touching inherited `%PATH%` or letting CMD resolve a different
 * executable from the project working directory.
 *
 * When the resolved `curl` path contains spaces or CMD metacharacters, switch
 * into its directory (`cd /d` for local paths, `pushd`/`&popd` for UNC shares)
 * and invoke `.\<basename>` directly so CMD executes the exact resolved binary.
 */
function buildQuoteFreeWinCurlCommand(curl: string, url: string): string {
  const escapedUrl = escapeWinCmdValue(url)
  if (!WIN_CMD_SPECIAL_RE.test(curl)) {
    return `${curl} -s -m 2 -X POST ${escapedUrl} --data-binary @-`
  }
  const dir = win32.dirname(curl)
  const base = win32.basename(curl)
  if (dir && dir !== '.' && !WIN_CMD_SPECIAL_RE.test(base) && !dir.includes('"')) {
    const parts: string[] = []
    const usedPushd = appendWinChdir(parts, dir)
    parts.push(`.\\${base} -s -m 2 -X POST ${escapedUrl} --data-binary @-`)
    return finalizeWinCmd(parts, usedPushd)
  }
  return `curl.exe -s -m 2 -X POST ${escapedUrl} --data-binary @-`
}

function buildQuoteFreeWinFallbackCommand(
  transport: 'node' | 'electron',
  runtime: string,
  scriptPath: string,
  url: string
): string {
  const escapedUrl = escapeWinCmdValue(url)
  const parts: string[] = []
  if (transport === 'electron') {
    parts.push('set ELECTRON_RUN_AS_NODE=1')
  }

  const runtimeSpecial = WIN_CMD_SPECIAL_RE.test(runtime)
  const scriptSpecial = WIN_CMD_SPECIAL_RE.test(scriptPath)

  if (!runtimeSpecial && !scriptSpecial) {
    parts.push(`${runtime} ${scriptPath} ${escapedUrl}`)
    return parts.join('&&')
  }

  const runtimeDir = win32.dirname(runtime)
  const runtimeBase = win32.basename(runtime)
  const scriptDir = win32.dirname(scriptPath)
  const scriptBase = win32.basename(scriptPath)

  if (!runtimeSpecial && scriptSpecial && scriptDir && scriptDir !== '.' && !WIN_CMD_SPECIAL_RE.test(scriptBase) && !scriptDir.includes('"')) {
    const usedPushd = appendWinChdir(parts, scriptDir)
    parts.push(`${runtime} .\\${scriptBase} ${escapedUrl}`)
    return finalizeWinCmd(parts, usedPushd)
  }

  if (runtimeSpecial && !scriptSpecial && runtimeDir && runtimeDir !== '.' && !WIN_CMD_SPECIAL_RE.test(runtimeBase) && !runtimeDir.includes('"')) {
    const usedPushd = appendWinChdir(parts, runtimeDir)
    parts.push(`.\\${runtimeBase} ${scriptPath} ${escapedUrl}`)
    return finalizeWinCmd(parts, usedPushd)
  }

  if (
    runtimeDir &&
    runtimeDir !== '.' &&
    !WIN_CMD_SPECIAL_RE.test(runtimeBase) &&
    !runtimeDir.includes('"') &&
    scriptDir &&
    scriptDir !== '.' &&
    !WIN_CMD_SPECIAL_RE.test(scriptBase) &&
    !scriptDir.includes('"')
  ) {
    // Same directory or script inside runtimeDir with a metacharacter-free relative path:
    // no PATH manipulation needed at all.
    const relScript = win32.relative(runtimeDir, scriptPath)
    if (relScript && !relScript.startsWith('..') && !win32.isAbsolute(relScript) && !WIN_CMD_SPECIAL_RE.test(relScript)) {
      const scriptArg = relScript.includes('\\') ? relScript : `.\\${relScript}`
      const usedPushd = appendWinChdir(parts, runtimeDir)
      parts.push(`.\\${runtimeBase} ${scriptArg} ${escapedUrl}`)
      return finalizeWinCmd(parts, usedPushd)
    }

    // Distinct directories: disable CMD's CWD-first lookup and replace PATH with
    // runtimeDir alone (never expanding inherited %PATH%, which may contain `&`).
    if (!runtimeDir.includes(';')) {
      parts.push('set NoDefaultCurrentDirectoryInExePath=1')
      parts.push(`set PATH=${escapeWinCmdDir(win32.normalize(runtimeDir))}`)
      const usedPushd = appendWinChdir(parts, scriptDir)
      parts.push(`${runtimeBase} .\\${scriptBase} ${escapedUrl}`)
      return finalizeWinCmd(parts, usedPushd)
    }
  }

  const exeToken = runtimeSpecial ? escapeWinCmdValue(runtime.replace(/"/g, '')) : runtime
  const scriptToken = scriptSpecial ? escapeWinCmdValue(scriptPath.replace(/"/g, '')) : scriptPath
  parts.push(`${exeToken} ${scriptToken} ${escapedUrl}`)
  return parts.join('&&')
}

/**
 * Build a shell command that reads a hook payload from stdin, POSTs it to `url`
 * with a 2-second timeout, and writes the HTTP response body to stdout.
 */
export function buildHookPostCommand(url: string, opts: BuildHookPostCommandOptions = {}): string {
  const platform = opts.platform ?? process.platform
  const curl =
    'curlPath' in opts && opts.curlPath !== undefined
      ? opts.curlPath
      : resolveCurl({ platform, ...opts.resolveOpts })

  if (curl) {
    if (platform === 'win32') {
      if (opts.quoteFreeWinCmd) {
        return buildQuoteFreeWinCurlCommand(curl, url)
      }
      return `"${curl}" -s -m 2 -X POST "${url}" --data-binary @-`
    }
    return `${posixDoubleQuote(curl)} -s -m 2 -X POST ${posixDoubleQuote(url)} --data-binary @-`
  }

  const scriptPath = opts.scriptPath ?? resolvePostHookScriptPath()
  const node =
    'nodePath' in opts && opts.nodePath !== undefined
      ? opts.nodePath
      : resolveNode({ platform, ...opts.resolveOpts })

  const transport: 'node' | 'electron' = node ? 'node' : 'electron'
  const runtime = node ?? opts.execPath ?? process.execPath

  if (!fallbackLogged) {
    fallbackLogged = true
    const info: HookFallbackInfo = { platform, transport, runtime, scriptPath }
    if (opts.logFallback) {
      opts.logFallback(info)
    } else {
      logEvent(
        'hook-transport-fallback',
        { platform: info.platform, transport: info.transport, runtime: info.runtime, scriptPath: info.scriptPath },
        'info'
      )
    }
  }

  if (platform === 'win32') {
    if (opts.quoteFreeWinCmd) {
      return buildQuoteFreeWinFallbackCommand(transport, runtime, scriptPath, url)
    }

    if (transport === 'node') {
      return `"${runtime}" "${scriptPath}" "${url}"`
    }
    return `set ELECTRON_RUN_AS_NODE=1&& "${runtime}" "${scriptPath}" "${url}"`
  }

  if (transport === 'node') {
    return `${posixDoubleQuote(runtime)} ${posixDoubleQuote(scriptPath)} ${posixDoubleQuote(url)}`
  }
  return `ELECTRON_RUN_AS_NODE=1 ${posixDoubleQuote(runtime)} ${posixDoubleQuote(scriptPath)} ${posixDoubleQuote(url)}`
}
