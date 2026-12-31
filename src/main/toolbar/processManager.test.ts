import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'events'
import type * as cpTypes from 'child_process'
import type { BrowserWindow } from 'electron'
import type { ToolbarButton } from '../config/toolbarConfig'

const mockSpawn = vi.fn()

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof cpTypes>()
  return {
    ...actual,
    spawn: (...args: unknown[]) => mockSpawn(...args)
  }
})

import {
  KILL_TIMEOUT_MS,
  POSIX_GRACE_MS,
  buildToolbarProcessEnv,
  disposeProcessManager,
  killButtonProcess,
  killProcessTree,
  spawnButtonProcess,
  type KillableProcess
} from './processManager'
import { resolveProjectIsolationContext } from '../config/projectIsolation'

class FakeChildProcess extends EventEmitter implements KillableProcess {
  pid?: number
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  kill = vi.fn((_signal?: NodeJS.Signals | number): boolean => true)

  constructor(pid?: number) {
    super()
    this.pid = pid
  }

  simulateExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }
}

function makeErrno(code: string, message = `kill ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

function fakeWindow(): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: { send: vi.fn() }
  } as unknown as BrowserWindow
}

function makeButton(id = 'dev-server', command = 'npm run dev'): ToolbarButton {
  return {
    id,
    icon: 'play',
    tooltip: 'Dev Server',
    command
  }
}

describe('killProcessTree', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('Windows path', () => {
    it('invokes taskkill /pid <pid> /f /t and resolves once both taskkill and proc exit', async () => {
      vi.useFakeTimers()
      const proc = new FakeChildProcess(4321)
      const taskkillProc = new FakeChildProcess(9999)
      const spawnFn = vi.fn(() => taskkillProc as unknown as cpTypes.ChildProcess)

      let resolved = false
      const p = killProcessTree(proc, {
        platform: 'win32',
        spawnFn: spawnFn as unknown as typeof cpTypes.spawn
      }).then(() => {
        resolved = true
      })

      expect(spawnFn).toHaveBeenCalledTimes(1)
      expect(spawnFn).toHaveBeenCalledWith('taskkill', ['/pid', '4321', '/f', '/t'], {
        windowsHide: true,
        shell: false
      })

      // Not resolved yet when only proc exited (taskkill may still be terminating children)
      proc.simulateExit(1)
      await Promise.resolve()
      expect(resolved).toBe(false)

      // Resolves promptly once taskkill exits too, without waiting for KILL_TIMEOUT_MS
      taskkillProc.simulateExit(0)
      await p
      expect(resolved).toBe(true)
      expect(proc.listenerCount('exit')).toBe(0)
    })

    it('resolves when taskkill emits error and proc exits', async () => {
      const proc = new FakeChildProcess(5555)
      const taskkillProc = new FakeChildProcess(9998)
      const spawnFn = vi.fn(() => taskkillProc as unknown as cpTypes.ChildProcess)

      const p = killProcessTree(proc, {
        platform: 'win32',
        spawnFn: spawnFn as unknown as typeof cpTypes.spawn
      })

      taskkillProc.emit('error', new Error('ENOENT'))
      proc.simulateExit(1)
      await expect(p).resolves.toBeUndefined()
    })

    it('resolves after timeoutMs if process never exits and cleans up listeners', async () => {
      vi.useFakeTimers()
      const proc = new FakeChildProcess(6666)
      const taskkillProc = new FakeChildProcess(9997)
      const spawnFn = vi.fn(() => taskkillProc as unknown as cpTypes.ChildProcess)

      let resolved = false
      const p = killProcessTree(proc, {
        platform: 'win32',
        timeoutMs: KILL_TIMEOUT_MS,
        spawnFn: spawnFn as unknown as typeof cpTypes.spawn
      }).then(() => {
        resolved = true
      })

      await vi.advanceTimersByTimeAsync(KILL_TIMEOUT_MS - 1)
      expect(resolved).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await p
      expect(resolved).toBe(true)
      expect(proc.listenerCount('exit')).toBe(0)
      expect(taskkillProc.listenerCount('exit')).toBe(0)
      expect(taskkillProc.listenerCount('error')).toBe(0)
    })

    it('is a no-op if process has already exited or has no pid', async () => {
      const spawnFn = vi.fn()

      const exited = new FakeChildProcess(1234)
      exited.exitCode = 0
      await killProcessTree(exited, {
        platform: 'win32',
        spawnFn: spawnFn as unknown as typeof cpTypes.spawn
      })

      const noPid = new FakeChildProcess(undefined)
      await killProcessTree(noPid, {
        platform: 'win32',
        spawnFn: spawnFn as unknown as typeof cpTypes.spawn
      })

      expect(spawnFn).not.toHaveBeenCalled()
    })
  })

  describe('POSIX path', () => {
    it('sends SIGTERM to -pid and resolves immediately on exit without sending SIGKILL', async () => {
      vi.useFakeTimers()
      const proc = new FakeChildProcess(7001)
      const killPid = vi.fn()

      let resolved = false
      const p = killProcessTree(proc, {
        platform: 'linux',
        graceMs: POSIX_GRACE_MS,
        timeoutMs: KILL_TIMEOUT_MS,
        killPid
      }).then(() => {
        resolved = true
      })

      expect(killPid).toHaveBeenCalledTimes(1)
      expect(killPid).toHaveBeenCalledWith(-7001, 'SIGTERM')
      expect(resolved).toBe(false)

      // Process exits gracefully before grace period expires
      await vi.advanceTimersByTimeAsync(100)
      proc.simulateExit(null, 'SIGTERM')
      await p
      expect(resolved).toBe(true)
      expect(proc.listenerCount('exit')).toBe(0)

      // Advance past graceMs and timeoutMs to confirm SIGKILL is never sent
      await vi.advanceTimersByTimeAsync(KILL_TIMEOUT_MS + POSIX_GRACE_MS)
      expect(killPid).toHaveBeenCalledTimes(1)
      expect(proc.kill).not.toHaveBeenCalled()
    })

    it('escalates to SIGKILL on -pid after grace period when SIGTERM is ignored', async () => {
      vi.useFakeTimers()
      const proc = new FakeChildProcess(7002)
      const killPid = vi.fn()

      let resolved = false
      const p = killProcessTree(proc, {
        platform: 'linux',
        graceMs: POSIX_GRACE_MS,
        timeoutMs: KILL_TIMEOUT_MS,
        killPid
      }).then(() => {
        resolved = true
      })

      expect(killPid).toHaveBeenCalledTimes(1)
      expect(killPid).toHaveBeenCalledWith(-7002, 'SIGTERM')

      // Just before grace period ends: still no SIGKILL, still waiting
      await vi.advanceTimersByTimeAsync(POSIX_GRACE_MS - 1)
      expect(killPid).toHaveBeenCalledTimes(1)
      expect(resolved).toBe(false)

      // Grace period elapses: escalates to SIGKILL on the process group
      await vi.advanceTimersByTimeAsync(1)
      expect(killPid).toHaveBeenCalledTimes(2)
      expect(killPid).toHaveBeenNthCalledWith(2, -7002, 'SIGKILL')
      expect(resolved).toBe(false)

      // Resolves promptly once proc exits after SIGKILL (before KILL_TIMEOUT_MS)
      proc.simulateExit(null, 'SIGKILL')
      await p
      expect(resolved).toBe(true)
      expect(proc.listenerCount('exit')).toBe(0)
    })

    it('resolves at overall timeoutMs if process ignores both SIGTERM and SIGKILL', async () => {
      vi.useFakeTimers()
      const proc = new FakeChildProcess(7003)
      const killPid = vi.fn()

      let resolved = false
      const p = killProcessTree(proc, {
        platform: 'darwin',
        graceMs: 2000,
        timeoutMs: 5000,
        killPid
      }).then(() => {
        resolved = true
      })

      await vi.advanceTimersByTimeAsync(2000)
      expect(killPid).toHaveBeenNthCalledWith(2, -7003, 'SIGKILL')
      expect(resolved).toBe(false)

      await vi.advanceTimersByTimeAsync(2999)
      expect(resolved).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await p
      expect(resolved).toBe(true)
      expect(proc.listenerCount('exit')).toBe(0)
    })

    it('handles ESRCH cleanly when process is already gone (fallback returns false)', async () => {
      vi.useFakeTimers()
      const proc = new FakeChildProcess(7004)
      proc.kill.mockReturnValue(false)
      const killPid = vi.fn(() => {
        throw makeErrno('ESRCH')
      })

      await expect(
        killProcessTree(proc, { platform: 'linux', killPid })
      ).resolves.toBeUndefined()

      expect(killPid).toHaveBeenCalledTimes(1)
      expect(killPid).toHaveBeenCalledWith(-7004, 'SIGTERM')
      expect(proc.kill).toHaveBeenCalledTimes(1)
      expect(proc.kill).toHaveBeenCalledWith('SIGTERM')
      expect(proc.listenerCount('exit')).toBe(0)

      // No delayed SIGKILL should fire after resolving
      await vi.advanceTimersByTimeAsync(KILL_TIMEOUT_MS)
      expect(killPid).toHaveBeenCalledTimes(1)
      expect(proc.kill).toHaveBeenCalledTimes(1)
    })

    it('handles ESRCH cleanly when fallback proc.kill also throws ESRCH', async () => {
      const proc = new FakeChildProcess(7005)
      proc.kill.mockImplementation(() => {
        throw makeErrno('ESRCH')
      })
      const killPid = vi.fn(() => {
        throw makeErrno('ESRCH')
      })

      await expect(
        killProcessTree(proc, { platform: 'linux', killPid })
      ).resolves.toBeUndefined()

      expect(killPid).toHaveBeenCalledWith(-7005, 'SIGTERM')
      expect(proc.kill).toHaveBeenCalledWith('SIGTERM')
      expect(proc.listenerCount('exit')).toBe(0)
    })

    it('falls back to proc.kill when -pid throws ESRCH/EPERM and escalates to SIGKILL if still alive', async () => {
      vi.useFakeTimers()
      const proc = new FakeChildProcess(7006)
      proc.kill.mockReturnValue(true)
      const killPid = vi.fn(() => {
        throw makeErrno('EPERM')
      })

      let resolved = false
      const p = killProcessTree(proc, {
        platform: 'linux',
        graceMs: 2000,
        timeoutMs: 5000,
        killPid
      }).then(() => {
        resolved = true
      })

      expect(killPid).toHaveBeenCalledWith(-7006, 'SIGTERM')
      expect(proc.kill).toHaveBeenCalledWith('SIGTERM')
      expect(resolved).toBe(false)

      await vi.advanceTimersByTimeAsync(2000)
      expect(killPid).toHaveBeenCalledWith(-7006, 'SIGKILL')
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL')

      proc.simulateExit(null, 'SIGKILL')
      await p
      expect(resolved).toBe(true)
    })

    it('resolves cleanly if ESRCH occurs during SIGKILL escalation', async () => {
      vi.useFakeTimers()
      const proc = new FakeChildProcess(7007)
      proc.kill.mockReturnValue(false)
      const killPid = vi.fn((_pid: number, signal: NodeJS.Signals) => {
        if (signal === 'SIGKILL') throw makeErrno('ESRCH')
      })

      let resolved = false
      const p = killProcessTree(proc, {
        platform: 'linux',
        graceMs: 2000,
        timeoutMs: 5000,
        killPid
      }).then(() => {
        resolved = true
      })

      await vi.advanceTimersByTimeAsync(2000)
      await p
      expect(resolved).toBe(true)
      expect(killPid).toHaveBeenNthCalledWith(1, -7007, 'SIGTERM')
      expect(killPid).toHaveBeenNthCalledWith(2, -7007, 'SIGKILL')
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL')
    })

    it('is a no-op if process has already exited or has no pid', async () => {
      const killPid = vi.fn()

      const exited = new FakeChildProcess(7008)
      exited.signalCode = 'SIGTERM'
      await killProcessTree(exited, { platform: 'linux', killPid })

      const noPid = new FakeChildProcess(undefined)
      await killProcessTree(noPid, { platform: 'linux', killPid })

      expect(killPid).not.toHaveBeenCalled()
    })
  })
})

describe('spawnButtonProcess and killButtonProcess platform wiring', () => {
  const originalPlatform = process.platform
  const windows: BrowserWindow[] = []

  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    while (windows.length > 0) {
      disposeProcessManager(windows.pop()!)
    }
    setPlatform(originalPlatform)
    vi.restoreAllMocks()
  })

  it('spawns with detached: true on linux and darwin and kills the process group', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      vi.clearAllMocks()
      setPlatform(platform)

      const fakeProc = new FakeChildProcess(8100)
      mockSpawn.mockReturnValueOnce(fakeProc)
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)

      const win = fakeWindow()
      windows.push(win)
      spawnButtonProcess(win, makeButton('build', 'npm run build'), '/tmp/project')

      expect(mockSpawn).toHaveBeenCalledTimes(1)
      expect(mockSpawn).toHaveBeenCalledWith('npm run build', [], {
        cwd: '/tmp/project',
        shell: true,
        windowsHide: true,
        detached: true
      })

      const killPromise = killButtonProcess(win, 'build')
      expect(killSpy).toHaveBeenCalledWith(-8100, 'SIGTERM')

      fakeProc.simulateExit(null, 'SIGTERM')
      await killPromise
      killSpy.mockRestore()
    }
  })

  it('spawns with detached: false on win32 and kills via taskkill /pid <pid> /f /t', async () => {
    setPlatform('win32')

    const fakeProc = new FakeChildProcess(8200)
    const fakeTaskkill = new FakeChildProcess(9200)
    mockSpawn.mockReturnValueOnce(fakeProc).mockReturnValueOnce(fakeTaskkill)

    const win = fakeWindow()
    windows.push(win)
    spawnButtonProcess(win, makeButton('build', 'npm run build'), 'C:\\Projects\\Demo')

    expect(mockSpawn).toHaveBeenNthCalledWith(1, 'npm run build', [], {
      cwd: 'C:\\Projects\\Demo',
      shell: true,
      windowsHide: true,
      detached: false
    })

    const killPromise = killButtonProcess(win, 'build')
    expect(mockSpawn).toHaveBeenNthCalledWith(2, 'taskkill', ['/pid', '8200', '/f', '/t'], {
      windowsHide: true,
      shell: false
    })

    fakeProc.simulateExit(1)
    fakeTaskkill.simulateExit(0)
    await killPromise
  })

  it('runs toolbar buttons with isolated-home env by default in isolated projects and respects useHostProfile: true opt-out', () => {
    setPlatform('win32')

    const isolatedCtx = resolveProjectIsolationContext('E:\\Projects\\IsoDemo', {
      isolated: true,
      platform: 'win32',
      userDir: 'E:\\Projects\\IsoDemo\\.aide\\users\\u1'
    })

    // Pure helper checks
    const baseEnv: NodeJS.ProcessEnv = { PATH: 'C:\\Windows', USERPROFILE: 'C:\\Users\\Host' }
    const isolatedEnv = buildToolbarProcessEnv(baseEnv, {}, isolatedCtx, 'win32')
    expect(isolatedEnv).toBeDefined()
    expect(isolatedEnv!.USERPROFILE).toBe(isolatedCtx.homeDir)
    expect(isolatedEnv!.HOME).toBe(isolatedCtx.homeDir)
    expect(isolatedEnv!.APPDATA).toBe(isolatedCtx.appDataDir)
    expect(isolatedEnv!.LOCALAPPDATA).toBe(isolatedCtx.localAppDataDir)
    expect(isolatedEnv!.TMP).toBe(isolatedCtx.tmpDir)
    expect(isolatedEnv!.TEMP).toBe(isolatedCtx.tmpDir)
    expect(isolatedEnv!.TMPDIR).toBe(isolatedCtx.tmpDir)

    // Explicit opt-out returns undefined (inherits host profile)
    expect(buildToolbarProcessEnv(baseEnv, { useHostProfile: true }, isolatedCtx, 'win32')).toBeUndefined()

    // Standard project returns undefined regardless of useHostProfile
    const stdCtx = resolveProjectIsolationContext('E:\\Projects\\StdDemo', { isolated: false })
    expect(buildToolbarProcessEnv(baseEnv, {}, stdCtx, 'win32')).toBeUndefined()
    expect(buildToolbarProcessEnv(baseEnv, { useHostProfile: false }, stdCtx, 'win32')).toBeUndefined()

    // spawnButtonProcess applies isolated env by default and omits env when useHostProfile: true
    const procDefault = new FakeChildProcess(8301)
    const procOptOut = new FakeChildProcess(8302)
    mockSpawn.mockReturnValueOnce(procDefault).mockReturnValueOnce(procOptOut)

    const win = fakeWindow()
    windows.push(win)
    spawnButtonProcess(win, makeButton('iso-build', 'npm run build'), 'E:\\Projects\\IsoDemo', isolatedCtx)
    spawnButtonProcess(
      win,
      { ...makeButton('host-deploy', 'npm run deploy'), useHostProfile: true },
      'E:\\Projects\\IsoDemo',
      isolatedCtx
    )

    const firstOpts = mockSpawn.mock.calls[0][2] as { env?: NodeJS.ProcessEnv }
    expect(firstOpts.env?.USERPROFILE).toBe(isolatedCtx.homeDir)
    expect(firstOpts.env?.HOME).toBe(isolatedCtx.homeDir)
    expect(firstOpts.env?.APPDATA).toBe(isolatedCtx.appDataDir)

    const secondOpts = mockSpawn.mock.calls[1][2] as { env?: NodeJS.ProcessEnv }
    expect(secondOpts.env).toBeUndefined()
  })
})
