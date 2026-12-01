import { execFile, execSync } from 'child_process'
import { readFileSync, readdirSync, accessSync, statSync, constants } from 'fs'
import { homedir } from 'os'
import { join, delimiter, posix } from 'path'

export const isWindows = process.platform === 'win32'
export const isLinux = process.platform === 'linux'
export const isMac = process.platform === 'darwin'

/** A single process in a snapshot. `name` is the executable/comm name (lowercased
 *  by callers when matching); on Linux it may be truncated to 15 chars. */
export interface ProcInfo {
  pid: number
  ppid: number
  name: string
}

/** Human-readable OS name for prompts / UI text. */
export function osDisplayName(): string {
  if (isWindows) return 'Windows 11'
  if (isMac) return 'macOS'
  return 'Linux'
}

/** App window icon filename for the given OS: `.ico` on Windows, `.png` on Linux/macOS. */
export function appIconFilename(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'app_icon.ico' : 'app_icon.png'
}

/** App window icon filename for the current OS. */
export const APP_ICON_FILENAME = appIconFilename()

/** Full path to the app window icon inside `baseDir` (e.g. `appIconPath(join(__dirname, '../..'))`). */
export function appIconPath(baseDir: string, platform: NodeJS.Platform = process.platform): string {
  return join(baseDir, appIconFilename(platform))
}

/** POSIX-compatible shells that accept `-l -c "<posix-cmd>; exec '<shell>' -l"`. */
const POSIX_SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ash', 'ksh', 'mksh'])

export interface DefaultShellOptions {
  platform?: NodeJS.Platform
  shell?: string
}

/** Interactive login shell for the integrated terminal. With `command`, the shell runs it
 *  first and stays interactive after it exits — the command is part of the launch, not
 *  typed into a shell that may not be ready yet. */
export function defaultShell(command?: string, opts: DefaultShellOptions = {}): { file: string; args: string[] } {
  const platform = opts.platform ?? process.platform
  if (platform === 'win32') {
    // -EncodedCommand (UTF-16LE base64) sidesteps command-line quoting entirely.
    const args = command ? ['-NoExit', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')] : []
    return { file: 'powershell.exe', args }
  }
  const rawShell = 'shell' in opts ? opts.shell : process.env.SHELL
  const userShell = rawShell || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  if (!command) return { file: userShell, args: ['-l'] }

  const quotedShell = `'${userShell.replace(/'/g, "'\\''")}'`
  const shellName = posix.basename(userShell)
  if (POSIX_SHELLS.has(shellName)) {
    return { file: userShell, args: ['-l', '-c', `${command}; exec ${quotedShell} -l`] }
  }
  // Non-POSIX shells (fish, nu, csh/tcsh, etc.) break on POSIX quoting and `; exec`.
  // Run the bootstrap command in /bin/sh, then replace it with the user's login shell.
  return { file: '/bin/sh', args: ['-c', `${command}; exec ${quotedShell} -l`] }
}

/**
 * Normalize a filesystem path for equality comparison.
 * - Strips Windows extended-length prefixes (`\\?\UNC\`, `\\?\`) and converts `\` → `/` on Windows.
 * - Strips trailing slashes consistently (preserving root `/`) without forcing `\` on POSIX.
 * - Lowercases on case-insensitive platforms (`win32`, `darwin`); preserves case on Linux.
 */
export function normalizePathForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  if (!p) return ''
  let normalized = p
  if (platform === 'win32') {
    normalized = normalized
      .replace(/^\\\\\?\\UNC\\/i, '\\\\')
      .replace(/^\\\\\?\\/, '')
      .replace(/\\/g, '/')
  }
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '') || '/'
  }
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized
}

/** Snapshot of all processes as {pid, ppid, name}. Backend differs per OS. */
export function listProcesses(): Promise<ProcInfo[]> {
  return isWindows ? listProcessesWindows() : listProcessesLinux()
}

function listProcessesWindows(): Promise<ProcInfo[]> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'
      ],
      { timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(err)
        const text = stdout.trim()
        if (!text) return resolve([])
        try {
          const parsed = JSON.parse(text)
          const arr: Array<{ ProcessId: number; ParentProcessId: number; Name: string }> = Array.isArray(parsed)
            ? parsed
            : [parsed]
          resolve(arr.map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name ?? '' })))
        } catch (e) {
          reject(e)
        }
      }
    )
  })
}

async function listProcessesLinux(): Promise<ProcInfo[]> {
  const procs: ProcInfo[] = []
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return procs
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = parseInt(entry, 10)
    let stat: string
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
    } catch {
      continue // process vanished between readdir and read
    }
    // Format: pid (comm) state ppid ...  — comm may contain spaces/parens,
    // so split on the LAST ')' to isolate the trailing whitespace-delimited fields.
    const close = stat.lastIndexOf(')')
    const open = stat.indexOf('(')
    if (open === -1 || close === -1 || close < open) continue
    const name = stat.slice(open + 1, close)
    const rest = stat.slice(close + 2).split(' ')
    // rest[0] = state, rest[1] = ppid
    const ppid = parseInt(rest[1], 10)
    if (isNaN(ppid)) continue
    procs.push({ pid, ppid, name })
  }
  return procs
}

/** Resolve an executable on PATH (replaces `where` / PowerShell Get-Command). */
export function findExecutable(name: string): Promise<boolean> {
  return isWindows ? findExecutableWindows(name) : Promise.resolve(findExecutablePosix(name))
}

async function findExecutableWindows(name: string): Promise<boolean> {
  const inPath = await new Promise<boolean>((resolve) => {
    execFile('where', [name], { timeout: 3000 }, (err) => resolve(!err))
  })
  if (inPath) return true
  // `where` only finds executables; also check PowerShell functions/aliases/shims.
  return new Promise<boolean>((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', `Get-Command ${name} -ErrorAction SilentlyContinue`],
      { timeout: 5000 },
      (err, stdout) => resolve(!err && stdout.trim().length > 0)
    )
  })
}

/** Strip trailing path separators for directory deduplication (`/` only on POSIX, `/` and `\` on Windows). */
export function stripTrailingPathSeparators(dir: string, platform: NodeJS.Platform = process.platform): string {
  if (dir.length <= 1) return dir
  if (platform === 'win32') {
    return dir.replace(/[\\/]+$/, '') || dir[0]
  }
  return dir.replace(/\/+$/, '') || '/'
}

export interface EnsurePosixLocalBinOptions {
  platform?: NodeJS.Platform
  homeDir?: string
  pathDelimiter?: string
}

/** Standard POSIX default command search directories used when PATH is unset/empty. */
const POSIX_DEFAULT_PATH_DIRS = ['/usr/local/bin', '/usr/bin', '/bin']

/**
 * On POSIX, ensure `~/.local/bin` is present on `env.PATH` (appended if missing) so
 * interactive PTY commands — including `/bin/sh -c` for non-POSIX login shells — can
 * launch tools discovered in `~/.local/bin` when a GUI session omitted it from `PATH`.
 * When `PATH` is unset or empty, preserves standard POSIX system directories ahead of
 * `~/.local/bin` so ordinary system commands remain resolvable.
 * On Windows, returns `env` unchanged.
 */
export function ensurePosixLocalBinInPath(
  env: Record<string, string>,
  opts: EnsurePosixLocalBinOptions = {}
): Record<string, string> {
  const platform = opts.platform ?? process.platform
  if (platform === 'win32') return env
  const home = opts.homeDir ?? homedir()
  const sep = opts.pathDelimiter ?? ':'
  const localBin = home.startsWith('/') ? posix.join(home, '.local', 'bin') : join(home, '.local', 'bin')
  const localBinKey = stripTrailingPathSeparators(localBin, platform)
  const current = env.PATH ?? ''
  const entries = current.split(sep).filter(Boolean)
  if (entries.some((dir) => stripTrailingPathSeparators(dir, platform) === localBinKey)) return env
  if (entries.length === 0) {
    return { ...env, PATH: [...POSIX_DEFAULT_PATH_DIRS, localBin].join(sep) }
  }
  return { ...env, PATH: `${current}${sep}${localBin}` }
}

/** True when `filePath` is a regular file (following symlinks) with POSIX execute permission. */
export function isExecutableFilePosix(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export interface FindExecutablePosixOptions {
  pathVar?: string
  homeDir?: string
  pathDelimiter?: string
  isExecutable?: (filePath: string) => boolean
}

/** Resolve an executable on POSIX by scanning `PATH` plus `~/.local/bin` (deduplicated). */
export function findExecutablePosix(name: string, opts: FindExecutablePosixOptions = {}): boolean {
  const pathVar = opts.pathVar ?? process.env.PATH ?? ''
  const home = opts.homeDir ?? homedir()
  const sep = opts.pathDelimiter ?? delimiter
  const check = opts.isExecutable ?? isExecutableFilePosix
  const localBin = home.startsWith('/') ? posix.join(home, '.local', 'bin') : join(home, '.local', 'bin')
  const dirs = [...pathVar.split(sep), localBin]
  const seen = new Set<string>()
  for (const dir of dirs) {
    if (!dir) continue
    const key = stripTrailingPathSeparators(dir, 'linux')
    if (seen.has(key)) continue
    seen.add(key)
    const candidate = dir.startsWith('/') ? posix.join(dir, name) : join(dir, name)
    if (check(candidate)) return true
  }
  return false
}

/** Process start time in epoch ms, for lock-file staleness checks. Synchronous
 *  because the sole caller (lock validation) runs on the synchronous project-open
 *  path; both backends are cheap (one exec / one /proc read). */
export function processStartTimeMs(pid: number): number | null {
  return isWindows ? processStartTimeMsWindows(pid) : processStartTimeMsLinux(pid)
}

function processStartTimeMsWindows(pid: number): number | null {
  try {
    const out = execSync(
      `powershell -NoProfile -NonInteractive -Command "[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()"`,
      { timeout: 3000, encoding: 'utf8' }
    ).trim()
    const ms = parseInt(out, 10)
    return isNaN(ms) ? null : ms
  } catch {
    return null
  }
}

/** USER_HZ is 100 on virtually all Linux configurations. */
const LINUX_CLK_TCK = 100

function processStartTimeMsLinux(pid: number): number | null {
  try {
    const bootMs = linuxBootTimeMs()
    if (bootMs === null) return null
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close === -1) return null
    const rest = stat.slice(close + 2).split(' ')
    // starttime is field 22 (1-based); after stripping "pid (comm)" the remaining
    // fields begin at field 3 (state), so starttime is index 22 - 3 = 19.
    const startTicks = parseInt(rest[19], 10)
    if (isNaN(startTicks)) return null
    return Math.round(bootMs + (startTicks / LINUX_CLK_TCK) * 1000)
  } catch {
    return null
  }
}

function linuxBootTimeMs(): number | null {
  try {
    const stat = readFileSync('/proc/stat', 'utf8')
    const m = /^btime\s+(\d+)/m.exec(stat)
    if (!m) return null
    return parseInt(m[1], 10) * 1000
  } catch {
    return null
  }
}
