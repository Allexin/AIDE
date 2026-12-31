import { execFile, execSync, spawn } from 'child_process'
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
  /**
   * When set (isolated projects), redirects interactive shell history to this
   * project-local path on Windows PowerShell via `Set-PSReadLineOption -HistorySavePath`
   * (applied to both plain-shell and CLI wrapper shells). POSIX shells receive
   * `HISTFILE` and `fish_private_mode=1` through the PTY environment.
   */
  shellHistoryPath?: string
}

/**
 * Build the PowerShell initialization command that redirects PSReadLine command
 * history to a project-local file without failing when PSReadLine is unavailable.
 */
export function buildPowerShellHistoryInit(shellHistoryPath: string): string {
  // PowerShell treats ASCII `'` and typographic single quotes (U+2018..U+201B) as delimiters.
  const escaped = shellHistoryPath.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')
  return `if (Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue) { Set-PSReadLineOption -HistorySavePath '${escaped}' }`
}

/** Interactive login shell for the integrated terminal. With `command`, the shell runs it
 *  first and stays interactive after it exits — the command is part of the launch, not
 *  typed into a shell that may not be ready yet. */
export function defaultShell(command?: string, opts: DefaultShellOptions = {}): { file: string; args: string[] } {
  const platform = opts.platform ?? process.platform
  if (platform === 'win32') {
    const historyInit = opts.shellHistoryPath ? buildPowerShellHistoryInit(opts.shellHistoryPath) : ''
    const effectiveCommand = historyInit
      ? (command ? `${historyInit}; ${command}` : historyInit)
      : command
    // -EncodedCommand (UTF-16LE base64) sidesteps command-line quoting entirely.
    const args = effectiveCommand
      ? ['-NoExit', '-EncodedCommand', Buffer.from(effectiveCommand, 'utf16le').toString('base64')]
      : []
    return { file: 'powershell.exe', args }
  }
  const rawShell = 'shell' in opts ? opts.shell : process.env.SHELL
  const userShell = rawShell || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  if (!command) return { file: userShell, args: ['-l'] }

  const quotedShell = `'${userShell.replace(/'/g, "'\\''")}'`
  const shellName = posix.basename(userShell)
  if (POSIX_SHELLS.has(shellName)) {
    // Login shells (`-l`) run `/etc/profile` (and `/etc/zprofile` `path_helper` on macOS),
    // which overwrites inherited `PATH`, while `-c` disables interactive mode (`-i`), skipping
    // `~/.bashrc` and `~/.zshrc`. Restore `AIDE_PTY_PATH` (set by `buildPtyLaunchEnv`) so user
    // CLIs in `~/.opencode/bin`, `nvm`, `bun`, `~/.local/bin`, etc. stay on `PATH`.
    return {
      file: userShell,
      args: [
        '-l',
        '-c',
        `PATH="\${AIDE_PTY_PATH:+\$AIDE_PTY_PATH:}\$PATH"; unset AIDE_PTY_PATH; export PATH; ${command}; exec ${quotedShell} -l`
      ]
    }
  }
  // Non-POSIX shells (fish, nu, csh/tcsh, etc.) break on POSIX quoting and `; exec`.
  // Run the bootstrap command in /bin/sh (non-login, preserving `env.PATH`), then replace it with the user's login shell.
  return { file: '/bin/sh', args: ['-c', `unset AIDE_PTY_PATH; ${command}; exec ${quotedShell} -l`] }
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
export async function findExecutable(name: string): Promise<boolean> {
  if (isWindows) return findExecutableWindows(name)
  await waitForPosixShellPathHydration()
  return findExecutablePosix(name)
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
  dirExists?: (dirPath: string) => boolean
}

/** Standard POSIX default command search directories used when PATH is unset/empty. */
const POSIX_DEFAULT_PATH_DIRS = ['/usr/local/bin', '/usr/bin', '/bin']

function joinPosixHome(home: string, ...segments: string[]): string {
  return home.startsWith('/') ? posix.join(home, ...segments) : join(home, ...segments)
}

function isDirectoryOnDisk(dirPath: string): boolean {
  try {
    return statSync(dirPath, { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return false
  }
}

/**
 * Well-known per-user CLI binary directories on POSIX (`~/.local/bin`, `~/.opencode/bin`,
 * `~/.bun/bin`, `pnpm`, `~/.npm-global/bin`, `~/.volta/bin`, `mise`/`asdf` shims, Nix, Homebrew).
 * Many CLI installers write `PATH` updates only to `~/.bashrc` or `~/.zshrc`, which desktop
 * launchers do not source; scanning these directories directly finds tools even when shell
 * startup was skipped (`--no-modify-path`) or when a tool was installed while AIDE was open.
 */
export function posixUserBinDirs(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  const home = homeDir ?? homedir()
  const xdgData = env.XDG_DATA_HOME || joinPosixHome(home, '.local', 'share')
  const pnpmHome = env.PNPM_HOME || (xdgData.startsWith('/') ? posix.join(xdgData, 'pnpm') : join(xdgData, 'pnpm'))
  const miseShims = xdgData.startsWith('/') ? posix.join(xdgData, 'mise', 'shims') : join(xdgData, 'mise', 'shims')
  const dirs: string[] = []
  if (env.OPENCODE_INSTALL_DIR) dirs.push(env.OPENCODE_INSTALL_DIR)
  dirs.push(
    joinPosixHome(home, '.local', 'bin'),
    joinPosixHome(home, '.opencode', 'bin'),
    joinPosixHome(home, '.bun', 'bin'),
    pnpmHome,
    joinPosixHome(home, '.npm-global', 'bin'),
    joinPosixHome(home, '.volta', 'bin'),
    miseShims,
    joinPosixHome(home, '.asdf', 'shims'),
    joinPosixHome(home, '.nix-profile', 'bin')
  )
  if (platform === 'darwin') {
    dirs.push('/opt/homebrew/bin')
  } else if (platform !== 'win32') {
    dirs.push('/home/linuxbrew/.linuxbrew/bin')
  }
  return dirs
}

/**
 * On POSIX, ensure `~/.local/bin` (always) plus any existing per-user CLI bin directories
 * (`~/.opencode/bin`, `~/.bun/bin`, etc.) are present on `env.PATH` so interactive PTY
 * commands can launch user-installed CLIs even when a GUI session omitted them from `PATH`.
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
  const checkDir = opts.dirExists ?? isDirectoryOnDisk
  const localBin = joinPosixHome(home, '.local', 'bin')
  const localBinKey = stripTrailingPathSeparators(localBin, platform)

  const current = env.PATH ?? ''
  const entries = current.split(sep).filter(Boolean)
  const baseEntries = entries.length > 0 ? entries : [...POSIX_DEFAULT_PATH_DIRS]
  const seen = new Set<string>(baseEntries.map((dir) => stripTrailingPathSeparators(dir, platform)))

  const toAppend: string[] = []
  for (const dir of posixUserBinDirs(home, env, platform)) {
    if (!dir) continue
    const key = stripTrailingPathSeparators(dir, platform)
    if (seen.has(key)) continue
    if (key !== localBinKey && !checkDir(dir)) continue
    seen.add(key)
    toAppend.push(dir)
  }

  if (entries.length > 0 && toAppend.length === 0) return env
  return { ...env, PATH: [...baseEntries, ...toAppend].join(sep) }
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
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  isExecutable?: (filePath: string) => boolean
}

/** Resolve an executable on POSIX by scanning `PATH` plus standard user CLI bin directories (deduplicated). */
export function findExecutablePosix(name: string, opts: FindExecutablePosixOptions = {}): boolean {
  const env = opts.env ?? process.env
  const platform = opts.platform ?? (process.platform === 'darwin' ? 'darwin' : 'linux')
  const pathVar = opts.pathVar ?? env.PATH ?? ''
  const home = opts.homeDir ?? homedir()
  const sep = opts.pathDelimiter ?? delimiter
  const check = opts.isExecutable ?? isExecutableFilePosix
  const dirs = [...pathVar.split(sep), ...posixUserBinDirs(home, env, platform)]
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

/** Safety limit on waiting for the user's login+interactive shell to print its PATH. */
export const SHELL_PATH_PROBE_TIMEOUT_MS = 3000

const PATH_MARKER_START = '__AIDE_PATH_START__'
const PATH_MARKER_END = '__AIDE_PATH_END__'
// Unquoted `/bin/sh` + single-quoted POSIX `printf` works identically across bash, zsh,
// dash/sh, ksh, ash, fish, csh/tcsh, and Nushell, printing the exported child PATH verbatim.
const SHELL_PATH_PROBE_CMD = `/bin/sh -c 'printf "${PATH_MARKER_START}%s${PATH_MARKER_END}" "$PATH"'`

/**
 * Merge `primaryPath` ahead of `fallbackPath`, deduplicating entries (with POSIX trailing-slash
 * normalization) while preserving first-seen priority order so user toolchains (`nvm`,
 * `~/.opencode/bin`, `~/.bun/bin`, etc.) shadow older system binaries just as in a terminal.
 */
export function mergePosixPathEntries(primaryPath: string, fallbackPath: string, sep = ':'): string {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const dir of [...primaryPath.split(sep), ...fallbackPath.split(sep)]) {
    if (!dir) continue
    const key = stripTrailingPathSeparators(dir, 'linux')
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(key)
  }
  return merged.join(sep)
}

export interface HydratePosixShellPathOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  shell?: string
  timeoutMs?: number
  pathDelimiter?: string
}

export interface HydratePosixShellPathResult {
  updated: boolean
  path: string
  shell?: string
  timedOut?: boolean
  error?: string
}

/**
 * Query the user's interactive login shell (`$SHELL -i -l -c ...`) once on POSIX and merge
 * its `PATH` ahead of `env.PATH` (defaults to `process.env`).
 *
 * Desktop environments on Linux and macOS launch GUI apps without sourcing `~/.bashrc`,
 * `~/.zshrc`, or `config.fish`, leaving tools installed by `opencode`, `nvm`, `fnm`, `mise`,
 * `bun`, `volta`, or Linuxbrew off `process.env.PATH`. Spawning detached (`setsid`) with
 * `stdin: 'ignore'` prevents `SIGTTIN`/`SIGTTOU` stops and interactive prompts from hanging,
 * and resolving as soon as the end marker arrives avoids waiting on background daemons
 * (e.g. `ssh-agent`) that keep inherited stdout pipes open.
 */
export function hydratePosixShellPath(
  opts: HydratePosixShellPathOptions = {}
): Promise<HydratePosixShellPathResult> {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const currentPath = env.PATH ?? ''
  if (platform === 'win32' || env.AIDE_RESOLVING_ENVIRONMENT === '1') {
    return Promise.resolve({ updated: false, path: currentPath })
  }

  const sep = opts.pathDelimiter ?? ':'
  const timeoutMs = opts.timeoutMs ?? SHELL_PATH_PROBE_TIMEOUT_MS
  const rawShell = 'shell' in opts ? opts.shell : env.SHELL
  const userShell = rawShell || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  const shellName = posix.basename(userShell)
  // BSD csh/tcsh rejects `-l` combined with `-c`, and always reads `.cshrc`/`.tcshrc` on `-i -c`.
  const args =
    shellName === 'csh' || shellName === 'tcsh'
      ? ['-i', '-c', SHELL_PATH_PROBE_CMD]
      : ['-i', '-l', '-c', SHELL_PATH_PROBE_CMD]

  return new Promise<HydratePosixShellPathResult>((resolve) => {
    let settled = false
    let stdout = ''
    let child: ReturnType<typeof spawn> | null = null

    const killDetached = (): void => {
      if (!child?.pid) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {}
      }
    }

    const cleanupStreams = (): void => {
      try { child?.stdout?.destroy() } catch {}
      try { child?.stderr?.destroy() } catch {}
    }

    const finish = (result: HydratePosixShellPathResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanupStreams()
      resolve(result)
    }

    const tryExtractAndApply = (): boolean => {
      const startIdx = stdout.indexOf(PATH_MARKER_START)
      if (startIdx === -1) return false
      const contentStart = startIdx + PATH_MARKER_START.length
      const endIdx = stdout.indexOf(PATH_MARKER_END, contentStart)
      if (endIdx === -1) return false

      const probedPath = stdout.slice(contentStart, endIdx).trim()
      if (!probedPath) {
        finish({ updated: false, path: currentPath, shell: userShell })
        return true
      }
      const merged = mergePosixPathEntries(probedPath, currentPath, sep)
      const updated = merged !== currentPath
      if (updated) env.PATH = merged
      finish({ updated, path: merged, shell: userShell })
      return true
    }

    const timer = setTimeout(() => {
      if (settled) return
      killDetached()
      finish({ updated: false, path: currentPath, shell: userShell, timedOut: true })
    }, timeoutMs)

    try {
      child = spawn(userShell, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: { ...env, AIDE_RESOLVING_ENVIRONMENT: '1' }
      })
    } catch (err) {
      finish({
        updated: false,
        path: currentPath,
        shell: userShell,
        error: err instanceof Error ? err.message : String(err)
      })
      return
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      tryExtractAndApply()
    })
    child.on('error', (err) => {
      finish({ updated: false, path: currentPath, shell: userShell, error: err.message })
    })
    child.on('close', (code) => {
      if (tryExtractAndApply()) return
      finish({
        updated: false,
        path: currentPath,
        shell: userShell,
        ...(code !== 0 ? { error: `exited with code ${code}` } : {})
      })
    })
  })
}

let pendingShellPathHydration: Promise<HydratePosixShellPathResult> | null = null

/**
 * Start `hydratePosixShellPath` in the background once and track the in-flight
 * promise so opening initial windows does not wait on a slow login shell
 * (`nvm`, `oh-my-zsh`, `conda`), while CLI detection and PTY launches can
 * await `waitForPosixShellPathHydration()` before reading `process.env.PATH`.
 */
export function startPosixShellPathHydration(
  opts: HydratePosixShellPathOptions = {},
  runner: (opts: HydratePosixShellPathOptions) => Promise<HydratePosixShellPathResult> = hydratePosixShellPath
): Promise<HydratePosixShellPathResult> {
  if (pendingShellPathHydration) return pendingShellPathHydration
  const promise = runner(opts).finally(() => {
    if (pendingShellPathHydration === promise) {
      pendingShellPathHydration = null
    }
  })
  pendingShellPathHydration = promise
  return promise
}

/**
 * Wait for an in-flight startup `startPosixShellPathHydration()` if one is active;
 * resolves immediately when none is running (on Windows, after completion, or in tests).
 */
export async function waitForPosixShellPathHydration(): Promise<void> {
  if (!pendingShellPathHydration) return
  try {
    await pendingShellPathHydration
  } catch {
    // hydratePosixShellPath always resolves; guard custom runners so callers never fail.
  }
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
