import { spawn, execFile, execFileSync, type ChildProcess } from 'child_process'
import {
  applyIsolationEnvOverrides,
  buildBaseIsolationEnv,
  ensureIsolationDirectories,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import { logEvent } from '../diagnostics'

/**
 * Runs a non-interactive child process (headless agent CLI, check command)
 * without a PTY: line-framed stdout, bounded stderr capture, wall-clock
 * timeout, and cancellation that kills the whole process tree of the spawned
 * PID — and only that PID's tree, never processes by name.
 */

export interface RunProcessOptions {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  /** Written to stdin, which is then closed. Stdin is closed immediately when omitted. */
  stdin?: string
  timeoutMs?: number
  onStdout?: (chunk: string) => void
  onStdoutLine?: (line: string) => void
  onStderr?: (chunk: string) => void
  /** Short label for diagnostics, e.g. `claude-code:implement`. */
  label: string
  /** Windows: pass args to CreateProcess unquoted (needed for `cmd.exe /s /c "…"`). */
  windowsVerbatimArguments?: boolean
}

export interface ProcessResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  cancelled: boolean
  /** Set when the process could not be started at all. */
  spawnError: string | null
  /** Last part of stdout / stderr, for error messages. */
  stdoutTail: string
  stderrTail: string
}

export interface ProcessHandle {
  readonly pid: number | undefined
  readonly done: Promise<ProcessResult>
  cancel(): Promise<void>
}

const TAIL_CHARS = 64 * 1024

/** Children started by this module that have not exited yet. */
const liveChildren = new Set<ChildProcess>()

function appendTail(tail: string, chunk: string): string {
  const next = tail + chunk
  return next.length > TAIL_CHARS ? next.slice(next.length - TAIL_CHARS) : next
}

/** Kill the process tree rooted at `pid`. Resolves when the kill command finished. */
export function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => resolve())
    })
  }
  try {
    // Spawned detached, so the child leads its own process group.
    process.kill(-pid, 'SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
  return Promise.resolve()
}

export function runProcess(options: RunProcessOptions): ProcessHandle {
  const { command, args, cwd, env, stdin, timeoutMs, onStdout, onStdoutLine, onStderr, label, windowsVerbatimArguments } = options
  let stdoutTail = ''
  let stderrTail = ''
  let lineBuffer = ''
  let timedOut = false
  let cancelled = false
  let timer: NodeJS.Timeout | null = null

  let child: ChildProcess
  try {
    child = spawn(command, args, {
      cwd,
      env: env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments,
      detached: process.platform !== 'win32'
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logEvent('process-spawn-failed', { label, command, message }, 'warn')
    return {
      pid: undefined,
      done: Promise.resolve({ exitCode: null, signal: null, timedOut: false, cancelled: false, spawnError: message, stdoutTail: '', stderrTail: '' }),
      cancel: () => Promise.resolve()
    }
  }

  liveChildren.add(child)
  child.once('close', () => liveChildren.delete(child))

  const emitLine = (line: string): void => {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
    if (trimmed && onStdoutLine) {
      try { onStdoutLine(trimmed) } catch (err) {
        logEvent('process-line-handler-error', { label, message: err instanceof Error ? err.message : String(err) }, 'warn')
      }
    }
  }

  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    stdoutTail = appendTail(stdoutTail, chunk)
    onStdout?.(chunk)
    if (onStdoutLine) {
      lineBuffer += chunk
      let newline = lineBuffer.indexOf('\n')
      while (newline >= 0) {
        emitLine(lineBuffer.slice(0, newline))
        lineBuffer = lineBuffer.slice(newline + 1)
        newline = lineBuffer.indexOf('\n')
      }
    }
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderrTail = appendTail(stderrTail, chunk)
    onStderr?.(chunk)
  })
  // A closed pipe on the child's side must not surface as an unhandled 'error'.
  child.stdin?.on('error', () => {})
  if (stdin !== undefined) child.stdin?.end(stdin, 'utf8')
  else child.stdin?.end()

  const done = new Promise<ProcessResult>((resolve) => {
    let spawnError: string | null = null
    let settled = false
    const settle = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (lineBuffer) { emitLine(lineBuffer); lineBuffer = '' }
      if (timedOut || cancelled || exitCode !== 0) {
        logEvent('process-exit', { label, pid: child.pid ?? null, exitCode, signal, timedOut, cancelled }, exitCode === 0 ? 'info' : 'warn')
      }
      resolve({ exitCode, signal, timedOut, cancelled, spawnError, stdoutTail, stderrTail })
    }
    child.on('error', (err) => {
      spawnError = err.message
      logEvent('process-error', { label, command, message: err.message }, 'warn')
      // A process that never started (e.g. ENOENT) may not emit 'close'.
      if (child.pid === undefined) settle(null, null)
    })
    child.on('close', (exitCode, signal) => settle(exitCode, signal))
  })

  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true
      logEvent('process-timeout', { label, pid: child.pid ?? null, timeoutMs }, 'warn')
      void killProcessTree(child)
    }, timeoutMs)
  }

  return {
    pid: child.pid,
    done,
    cancel: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      cancelled = true
      await killProcessTree(child)
      await done
    }
  }
}

/**
 * Build the child-process environment for a shell/check command from a
 * project's `ProjectIsolationContext`:
 * - Isolated projects (`isolation.isolated === true`): ensures isolation
 *   directories exist and returns a copy of `baseEnv` with
 *   `buildBaseIsolationEnv(isolation, platform)` applied case-insensitively via
 *   `applyIsolationEnvOverrides`.
 * - Standard projects (`!isolation.isolated`): returns `undefined` so
 *   `runShellCommand` inherits `process.env` unchanged.
 */
export function buildIsolatedShellEnv(
  isolation: ProjectIsolationContext,
  options: {
    baseEnv?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    ensureDirs?: (ctx: ProjectIsolationContext) => void
  } = {}
): NodeJS.ProcessEnv | undefined {
  if (!isolation.isolated) return undefined
  const ensureDirs = options.ensureDirs ?? ensureIsolationDirectories
  ensureDirs(isolation)
  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) }
  applyIsolationEnvOverrides(env, buildBaseIsolationEnv(isolation, options.platform))
  return env
}

/** Run a shell command line (check nodes): `cmd.exe` on Windows, `sh` elsewhere. */
export function runShellCommand(options: Omit<RunProcessOptions, 'command' | 'args' | 'windowsVerbatimArguments'> & { commandLine: string }): ProcessHandle {
  const { commandLine, ...rest } = options
  if (process.platform === 'win32') {
    return runProcess({ ...rest, command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${commandLine}"`], windowsVerbatimArguments: true })
  }
  return runProcess({ ...rest, command: '/bin/sh', args: ['-c', commandLine] })
}

/**
 * Synchronously kill every process tree this module started and that is still
 * running. Called when AIDE quits, so headless agents do not outlive it and keep
 * writing to the project. Only PIDs spawned here are touched.
 */
export function killAllProcessTreesSync(): number {
  let killed = 0
  for (const child of liveChildren) {
    const pid = child.pid
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) continue
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
      else process.kill(-pid, 'SIGKILL')
      killed++
    } catch { /* already gone */ }
  }
  liveChildren.clear()
  if (killed > 0) logEvent('process-trees-killed-on-quit', { count: killed }, 'warn')
  return killed
}
