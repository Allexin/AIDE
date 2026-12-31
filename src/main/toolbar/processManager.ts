import type { BrowserWindow } from 'electron'
import { ChildProcess, spawn } from 'child_process'
import type { ToolbarButton } from '../config/toolbarConfig'
import { findUnrealEngineDir, findUnrealVersionSelector } from '../unreal/engineFinder'
import { getProjectUserDirectory } from '../config/projectUserData'
import {
  buildBaseIsolationEnv,
  ensureIsolationDirectories,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'

interface RunningProcess {
  proc: ChildProcess
  button: ToolbarButton
}

// Per-window process registry — keyed by button id
const windowProcesses = new Map<BrowserWindow, Map<string, RunningProcess>>()

type ProcessObserver = (win: BrowserWindow, event: 'started' | 'exited', buttonId: string, exitCode?: number | null) => void
type OutputObserver = (channelName: string, line: string) => void
const processObservers = new Set<ProcessObserver>()
const outputObservers = new Set<OutputObserver>()

export function addProcessObserver(fn: ProcessObserver): () => void {
  processObservers.add(fn)
  return () => { processObservers.delete(fn) }
}

export function addOutputObserver(fn: OutputObserver): () => void {
  outputObservers.add(fn)
  return () => { outputObservers.delete(fn) }
}

export function getRunningButtonIds(win: BrowserWindow): string[] {
  return [...getMap(win).keys()]
}

function getMap(win: BrowserWindow): Map<string, RunningProcess> {
  if (!windowProcesses.has(win)) windowProcesses.set(win, new Map())
  return windowProcesses.get(win)!
}

/** Grace period after SIGTERM before escalating to SIGKILL on POSIX. */
export const POSIX_GRACE_MS = 2000

/** Safety limit on waiting for a killed process tree — the wait itself is on exit events. */
export const KILL_TIMEOUT_MS = 5000

export interface KillableProcess {
  readonly pid?: number
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: () => void): unknown
  removeListener(event: 'exit', listener: () => void): unknown
}

export interface KillProcessTreeOptions {
  platform?: NodeJS.Platform
  graceMs?: number
  timeoutMs?: number
  /** Injectable for tests; defaults to `process.kill`. */
  killPid?: (pid: number, signal: NodeJS.Signals) => void
  /** Injectable for tests; defaults to `child_process.spawn`. */
  spawnFn?: typeof spawn
}

function signalProcessGroup(
  proc: KillableProcess,
  pid: number,
  signal: NodeJS.Signals,
  killPid: (pid: number, signal: NodeJS.Signals) => void
): boolean {
  try {
    killPid(-pid, signal)
    return true
  } catch {
    // Process group not addressable (e.g. ESRCH/EPERM) — fall back to signalling the direct child.
    try {
      return proc.kill(signal) !== false
    } catch {
      return false
    }
  }
}

/** Kill the process tree rooted at `proc`. Resolves once it is gone (or after `timeoutMs`),
 *  so a restart does not race the old process for its port or files. */
export function killProcessTree(
  proc: KillableProcess,
  opts: KillProcessTreeOptions = {}
): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve()
  }

  const pid = proc.pid
  if (!pid || pid <= 0) {
    return Promise.resolve()
  }

  const platform = opts.platform ?? process.platform
  const timeoutMs = opts.timeoutMs ?? KILL_TIMEOUT_MS

  if (platform === 'win32') {
    const spawnFn = opts.spawnFn ?? spawn
    return new Promise<void>((resolve) => {
      let settled = false
      let procExited = false
      let taskkillDone = false
      let taskkill: ChildProcess | null = null
      let timeout: ReturnType<typeof setTimeout> | null = null

      const finish = (): void => {
        if (settled) return
        settled = true
        if (timeout !== null) clearTimeout(timeout)
        proc.removeListener('exit', onProcExit)
        if (taskkill !== null) {
          taskkill.removeListener('exit', onTaskkillDone)
          taskkill.removeListener('error', onTaskkillDone)
        }
        resolve()
      }

      const checkDone = (): void => {
        if (proc.exitCode !== null || proc.signalCode !== null) procExited = true
        if (procExited && taskkillDone) finish()
      }

      const onProcExit = (): void => {
        procExited = true
        checkDone()
      }

      const onTaskkillDone = (): void => {
        taskkillDone = true
        checkDone()
      }

      proc.once('exit', onProcExit)

      // Kill entire process tree so child processes (e.g. spawned by npm) also die.
      // taskkill exits only after the whole tree is terminated.
      try {
        taskkill = spawnFn('taskkill', ['/pid', String(pid), '/f', '/t'], {
          windowsHide: true,
          shell: false
        })
        taskkill.once('exit', onTaskkillDone)
        taskkill.once('error', onTaskkillDone)
      } catch {
        taskkillDone = true
        try { proc.kill('SIGTERM') } catch { /* ignore */ }
      }

      checkDone()
      if (!settled) {
        timeout = setTimeout(finish, timeoutMs)
        timeout.unref?.()
      }
    })
  }

  // POSIX: spawned with detached: true, so the shell leads its own process group (-pid).
  const graceMs = opts.graceMs ?? POSIX_GRACE_MS
  const killPid = opts.killPid ?? ((targetPid: number, sig: NodeJS.Signals) => {
    process.kill(targetPid, sig)
  })

  return new Promise<void>((resolve) => {
    let settled = false
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (): void => {
      if (settled) return
      settled = true
      if (graceTimer !== null) clearTimeout(graceTimer)
      if (timeoutTimer !== null) clearTimeout(timeoutTimer)
      proc.removeListener('exit', onProcExit)
      resolve()
    }

    const onProcExit = (): void => {
      finish()
    }

    proc.once('exit', onProcExit)

    if (!signalProcessGroup(proc, pid, 'SIGTERM', killPid)) {
      finish()
      return
    }

    if (settled || proc.exitCode !== null || proc.signalCode !== null) {
      finish()
      return
    }

    graceTimer = setTimeout(() => {
      graceTimer = null
      if (settled || proc.exitCode !== null || proc.signalCode !== null) {
        finish()
        return
      }
      if (!signalProcessGroup(proc, pid, 'SIGKILL', killPid)) {
        finish()
      }
    }, graceMs)
    graceTimer.unref?.()

    timeoutTimer = setTimeout(finish, timeoutMs)
    timeoutTimer.unref?.()
  })
}

/** Kill the process tree. Resolves once it is gone (or after KILL_TIMEOUT_MS), so a
 *  restart does not race the old process for its port or files. */
function forceKill(proc: ChildProcess): Promise<void> {
  return killProcessTree(proc)
}

export function getRunningCount(win: BrowserWindow): number {
  return getMap(win).size
}

/**
 * Build the child-process environment for a toolbar button.
 * - Standard projects (`!isolationCtx?.isolated`): returns `undefined` (inherit host env).
 * - Isolated projects with `button.useHostProfile === true`: returns `undefined` (explicit opt-out).
 * - Isolated projects by default: merges `buildBaseIsolationEnv(isolationCtx)` over `baseEnv`.
 */
export function buildToolbarProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  button: Pick<ToolbarButton, 'useHostProfile'>,
  isolationCtx?: ProjectIsolationContext | null,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv | undefined {
  if (!isolationCtx?.isolated || button.useHostProfile === true) {
    return undefined
  }
  return {
    ...baseEnv,
    ...buildBaseIsolationEnv(isolationCtx, platform)
  }
}

export function spawnButtonProcess(
  win: BrowserWindow,
  button: ToolbarButton,
  projectRoot: string,
  isolationCtx?: ProjectIsolationContext | null
): void {
  const map = getMap(win)
  if (map.has(button.id)) return // already running

  let command = button.command.replace(/\$\{projectRoot\}/g, projectRoot)
  let cwd = (button.cwd ?? '${projectRoot}').replace(/\$\{projectRoot\}/g, projectRoot)
  const aideUserDir = getProjectUserDirectory(projectRoot)
  command = command.replace(/\$\{aideUserDir\}/g, aideUserDir)
  cwd = cwd.replace(/\$\{aideUserDir\}/g, aideUserDir)

  // Resolve ${unrealEngine} — lazily, only when the placeholder is present
  if (command.includes('${unrealEngine}') || cwd.includes('${unrealEngine}')) {
    const engineDir = findUnrealEngineDir(projectRoot) ?? ''
    command = command.replace(/\$\{unrealEngine\}/g, engineDir)
    cwd = cwd.replace(/\$\{unrealEngine\}/g, engineDir)
  }

  // Resolve ${unrealVersionSelector} — lazily, only when the placeholder is present
  if (command.includes('${unrealVersionSelector}') || cwd.includes('${unrealVersionSelector}')) {
    const uvs = findUnrealVersionSelector() ?? ''
    command = command.replace(/\$\{unrealVersionSelector\}/g, uvs)
    cwd = cwd.replace(/\$\{unrealVersionSelector\}/g, uvs)
  }

  const effectiveIsolation =
    isolationCtx !== undefined ? isolationCtx : resolveProjectIsolationContext(projectRoot)
  if (effectiveIsolation?.isolated && button.useHostProfile !== true) {
    try {
      ensureIsolationDirectories(effectiveIsolation)
    } catch {
      // Best-effort; spawn still proceeds with the configured env.
    }
  }
  const env = buildToolbarProcessEnv(process.env, button, effectiveIsolation)

  const proc = spawn(command, [], {
    cwd,
    shell: true,
    windowsHide: true,
    detached: process.platform !== 'win32',
    ...(env ? { env } : {})
  })

  map.set(button.id, { proc, button })
  for (const obs of processObservers) obs(win, 'started', button.id)
  if (!win.isDestroyed()) {
    const clearChannels: string[] = []
    if (button.autoClear !== false && button.channels) {
      if (button.channels.stdout) clearChannels.push(button.channels.stdout.name)
      if (button.channels.stderr) clearChannels.push(button.channels.stderr.name)
    }
    win.webContents.send('toolbar:process-started', { buttonId: button.id, clearChannels })
  }

  // Pipe stdout to log channel
  if (proc.stdout && button.channels?.stdout) {
    const channelName = button.channels.stdout.name
    proc.stdout.on('data', (chunk: Buffer) => {
      chunk
        .toString()
        .split('\n')
        .forEach((line) => {
          const t = line.replace(/\r$/, '')
          if (t) {
            for (const obs of outputObservers) obs(channelName, t)
            if (!win.isDestroyed()) win.webContents.send('toolbar:output', { channelName, line: t, attention: false, flash: button.channels!.stdout!.flash ?? false })
          }
        })
    })
  }

  // Pipe stderr to log channel
  if (proc.stderr && button.channels?.stderr) {
    const channelName = button.channels.stderr.name
    const attention = button.channels.stderr.attention ?? false
    const stderrFlash = button.channels.stderr.flash ?? false
    proc.stderr.on('data', (chunk: Buffer) => {
      chunk
        .toString()
        .split('\n')
        .forEach((line) => {
          const t = line.replace(/\r$/, '')
          if (t) {
            for (const obs of outputObservers) obs(channelName, t)
            if (!win.isDestroyed()) win.webContents.send('toolbar:output', { channelName, line: t, attention, flash: stderrFlash })
          }
        })
    })
  }

  // Process exited normally
  proc.on('close', (code) => {
    if (!map.has(button.id)) return
    map.delete(button.id)
    for (const obs of processObservers) obs(win, 'exited', button.id, code)
    if (!win.isDestroyed()) {
      win.webContents.send('toolbar:process-exited', { buttonId: button.id, exitCode: code })
    }
  })

  proc.on('error', (err) => {
    if (!map.has(button.id)) return
    map.delete(button.id)
    if (!win.isDestroyed()) {
      win.webContents.send('toolbar:process-exited', { buttonId: button.id, exitCode: -1 })
      // Log spawn error to stderr channel if available
      if (button.channels?.stderr) {
        win.webContents.send('toolbar:output', {
          channelName: button.channels.stderr.name,
          line: `[Error: ${err.message}]`,
          attention: button.channels.stderr.attention ?? false,
          flash: button.channels.stderr.flash ?? false
        })
      }
    }
  })
}

/**
 * Kills a running button process and immediately notifies the renderer.
 * The 'close' event handler in spawnButtonProcess skips if entry is gone from map.
 * The returned promise settles once the process tree is gone.
 */
export function killButtonProcess(win: BrowserWindow, buttonId: string): Promise<void> {
  const map = getMap(win)
  const entry = map.get(buttonId)
  if (!entry) return Promise.resolve()

  // Remove BEFORE killing — 'close' event handler skips if not found in map
  map.delete(buttonId)
  const gone = forceKill(entry.proc)
  for (const obs of processObservers) obs(win, 'exited', buttonId, null)
  if (!win.isDestroyed()) {
    win.webContents.send('toolbar:process-exited', { buttonId, exitCode: null })
  }
  return gone
}

/**
 * Kills all running processes for the given window.
 * Does NOT send process-exited events — used when window is closing.
 */
export function killAllProcesses(win: BrowserWindow): void {
  const map = getMap(win)
  for (const [, entry] of [...map.entries()]) {
    void forceKill(entry.proc)
  }
  map.clear()
}

/**
 * Detaches all running processes from the window registry without killing them.
 * Processes continue running in the background after the window closes.
 */
export function detachAllProcesses(win: BrowserWindow): void {
  const map = getMap(win)
  map.clear()
  // Processes keep running; their close/error handlers check win.isDestroyed() before sending IPC
}

/**
 * Kill all processes and remove window from registry. Called on window 'closed'.
 */
export function disposeProcessManager(win: BrowserWindow): void {
  killAllProcesses(win)
  windowProcesses.delete(win)
}
