import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.fn()
vi.mock('node-pty', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args)
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: class {}
}))

import { PTY_DATA_FLUSH_MAX_BYTES, PTY_DATA_FLUSH_MS, PtyManager, buildPtyLaunchEnv } from './ptyManager'
import { buildPowerShellHistoryInit, defaultShell, findExecutablePosix, isWindows } from '../platform'
import { resolveProjectIsolationContext, writeProjectIsolationFlag } from '../config/projectIsolation'
import * as cliRegistry from './cliTools/registry'
import type { CliTool } from './cliTools/types'

const tempDirs: string[] = []
beforeEach(() => {
  spawnMock.mockReset()
})
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

describe('PTY launch environment and POSIX user CLI bin resolution', () => {
  it('makes tools installed only in ~/.local/bin or ~/.opencode/bin launchable when inherited PATH omits them', () => {
    const root = mkdtempSync(join(tmpdir(), 'aide-pty-launch-'))
    tempDirs.push(root)
    const home = join(root, 'home')
    const localBin = join(home, '.local', 'bin')
    const openCodeDir = join(home, '.opencode', 'bin')
    const sysBin = join(root, 'sysbin')
    mkdirSync(localBin, { recursive: true })
    mkdirSync(openCodeDir, { recursive: true })
    mkdirSync(sysBin, { recursive: true })

    const claudeBin = join(localBin, 'claude')
    const openCodeBin = join(openCodeDir, 'opencode')
    writeFileSync(claudeBin, '#!/bin/sh\n', 'utf8')
    writeFileSync(openCodeBin, '#!/bin/sh\n', 'utf8')
    if (!isWindows) {
      chmodSync(claudeBin, 0o755)
      chmodSync(openCodeBin, 0o755)
    }

    // Both tools are discovered via ~/.local/bin and ~/.opencode/bin even though inherited PATH only has sysBin.
    const inheritedEnv: NodeJS.ProcessEnv = { PATH: sysBin, SHELL: '/usr/bin/fish' }
    expect(findExecutablePosix('claude', { pathVar: inheritedEnv.PATH, homeDir: home, pathDelimiter: delimiter })).toBe(true)
    expect(findExecutablePosix('opencode', { pathVar: inheritedEnv.PATH, homeDir: home, pathDelimiter: delimiter })).toBe(true)

    // Non-POSIX fish shell falls back to non-login `/bin/sh -c`, so PTY env must include both dirs.
    const shell = defaultShell('opencode --standalone', { platform: 'linux', shell: inheritedEnv.SHELL })
    expect(shell).toEqual({
      file: '/bin/sh',
      args: ['-c', "unset AIDE_PTY_PATH; opencode --standalone; exec '/usr/bin/fish' -l"]
    })

    const launchEnv = buildPtyLaunchEnv(
      inheritedEnv,
      'tab-1',
      '/home/u/project',
      undefined,
      undefined,
      { platform: 'linux', homeDir: home, pathDelimiter: delimiter }
    )
    expect(launchEnv.AIDE_TAB_ID).toBe('tab-1')
    expect(launchEnv.PWD).toBe('/home/u/project')
    expect(launchEnv.PATH.split(delimiter)).toContain(localBin)
    expect(launchEnv.PATH.split(delimiter)).toContain(openCodeDir)
    expect(launchEnv.AIDE_PTY_PATH).toBe(launchEnv.PATH)

    // Looking up `claude` and `opencode` using only the spawned PTY's PATH (without fallback home) succeeds.
    for (const binName of ['claude', 'opencode']) {
      expect(
        findExecutablePosix(binName, {
          pathVar: launchEnv.PATH,
          homeDir: join(root, 'empty-home'),
          pathDelimiter: delimiter
        })
      ).toBe(true)
    }
  })
})

function createMockPty() {
  const writes: string[] = []
  let onDataCb: ((data: string) => void) | null = null
  const pty = {
    pid: 4242,
    write: (data: string) => {
      writes.push(data)
      // Echo back asynchronously like a real PTY so settle can observe output.
      setTimeout(() => onDataCb?.(data), 1)
    },
    resize: vi.fn(),
    kill: vi.fn(),
    onData: (cb: (data: string) => void) => { onDataCb = cb },
    onExit: vi.fn()
  }
  return { pty, writes }
}

function createMinimalTool(): CliTool {
  return {
    id: 'test-cli',
    name: 'Test CLI',
    newSessionCommand: () => 'test-cli',
    resumeCommand: (id: string) => `test-cli --resume ${id}`,
    scanSessions: async () => [],
    watchForNewSessions: () => () => {},
    interactiveSubmitSequence: () => '\r'
  } as unknown as CliTool
}

describe('PtyManager.submitText delivery and spill-to-file', () => {
  it('spills oversized messages to .aide/users/.../inbox and serializes concurrent submissions', async () => {
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-submit-'))
    tempDirs.push(project)
    const { pty, writes } = createMockPty()
    spawnMock.mockReturnValue(pty)

    const fakeWin = {
      isDestroyed: () => false,
      webContents: { send: vi.fn() }
    } as unknown as import('electron').BrowserWindow

    const mgr = new PtyManager(fakeWin, project)
    const tool = createMinimalTool()
    // Spawn a tab via internal helper through createInitialTabs/custom registry bypass:
    // Use private spawnNewSessionTab so the test does not depend on global tool registry.
    const tab = (mgr as unknown as { spawnNewSessionTab(t: CliTool): { tabId: string } }).spawnNewSessionTab(tool)

    const hugeLines = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: payload details`).join('\n')
    const [ok1, ok2] = await Promise.all([
      mgr.submitText(tab.tabId, hugeLines),
      mgr.submitText(tab.tabId, 'follow-up short message')
    ])

    expect(ok1).toBe(true)
    expect(ok2).toBe(true)

    // First message spilled to file -> single-line reference pasted + '\r', followed by second message + '\r'.
    expect(writes).toHaveLength(4)
    expect(writes[0]).toMatch(/^\x1b\[200~\[Long message \(60 lines, .*\) saved to \.aide\/users\/.+\/inbox\/msg-.*\.md/)
    expect(writes[0].endsWith('\x1b[201~')).toBe(true)
    expect(writes[1]).toBe('\r')
    expect(writes[2]).toBe('\x1b[200~follow-up short message\x1b[201~')
    expect(writes[3]).toBe('\r')

    // Verify the spilled file on disk contains the exact verbatim multi-line payload.
    const match = /saved to (\.aide\/users\/[^\s]+\.md)/.exec(writes[0])
    expect(match).not.toBeNull()
    const saved = readFileSync(join(project, match![1]), 'utf8')
    expect(saved).toBe(`${hugeLines}\n`)

    mgr.disposeAll()
  })
})

describe('Isolated plain-shell / wrapper shell history & PtyManager CLI blocking guards', () => {
  it('redirects PowerShell history for both plain-shell and CLI wrapper shells and injects HISTFILE + fish_private_mode on POSIX', () => {
    const historyPath = "E:\\Projects\\O'Brien's App\\.aide\\users\\u1\\shell-history.txt"

    // Windows plain-shell (empty command) wraps with Set-PSReadLineOption -HistorySavePath
    const psPlain = defaultShell(undefined, { platform: 'win32', shellHistoryPath: historyPath })
    expect(psPlain.file).toBe('powershell.exe')
    expect(psPlain.args[0]).toBe('-NoExit')
    expect(psPlain.args[1]).toBe('-EncodedCommand')
    const decodedPlain = Buffer.from(psPlain.args[2], 'base64').toString('utf16le')
    expect(decodedPlain).toBe(buildPowerShellHistoryInit(historyPath))
    expect(decodedPlain).toContain("Set-PSReadLineOption -HistorySavePath 'E:\\Projects\\O''Brien''s App\\.aide\\users\\u1\\shell-history.txt'")

    // Windows CLI wrapper shell prepends Set-PSReadLineOption before the CLI command
    const psCli = defaultShell('claude --settings cfg.json', { platform: 'win32', shellHistoryPath: historyPath })
    const decodedCli = Buffer.from(psCli.args[2], 'base64').toString('utf16le')
    expect(decodedCli).toBe(`${buildPowerShellHistoryInit(historyPath)}; claude --settings cfg.json`)

    // Standard Windows plain-shell stays untouched (no -EncodedCommand)
    expect(defaultShell(undefined, { platform: 'win32' })).toEqual({ file: 'powershell.exe', args: [] })

    // Isolated launch env sets isolated-home vars, HISTFILE (bash/zsh), fish_private_mode=1 (fish),
    // and applies toolIsolationEnv including deleting keys mapped to undefined.
    const isoCtx = resolveProjectIsolationContext('/work/iso', {
      isolated: true,
      platform: 'linux',
      userDir: '/work/iso/.aide/users/u1'
    })
    const launchEnv = buildPtyLaunchEnv(
      { PATH: '/usr/bin:/bin', HOME: '/home/host', LEAKED_VAR: 'host-secret' },
      'tab-iso',
      '/work/iso',
      undefined,
      undefined,
      { platform: 'linux', homeDir: '/home/host', pathDelimiter: ':', dirExists: () => false },
      isoCtx,
      { CUSTOM_ISO: 'yes', LEAKED_VAR: undefined }
    )
    expect(launchEnv.HOME).toBe(isoCtx.homeDir)
    expect(launchEnv.XDG_CONFIG_HOME).toBe(isoCtx.xdgConfigHome)
    expect(launchEnv.TMPDIR).toBe(isoCtx.tmpDir)
    expect(launchEnv.HISTFILE).toBe(isoCtx.shellHistoryPath)
    expect(launchEnv.fish_private_mode).toBe('1')
    expect(launchEnv.CUSTOM_ISO).toBe('yes')
    expect(launchEnv.LEAKED_VAR).toBeUndefined()
  })

  it('enforces assertToolAllowedInProject across PtyManager methods and falls back to supported CLI or plain-shell on initial tabs', async () => {
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-iso-guard-'))
    tempDirs.push(project)
    writeProjectIsolationFlag(project, true)
    const isoCtx = resolveProjectIsolationContext(project, { isolated: true })

    const fakeWin = {
      isDestroyed: () => false,
      webContents: { send: vi.fn() }
    } as unknown as import('electron').BrowserWindow

    const blockedTool: CliTool = {
      id: 'blocked-cli',
      name: 'Blocked CLI',
      supportsIsolation: false,
      isolationUnsupportedReason: 'Blocked CLI cannot run isolated.',
      isInstalled: async () => true,
      newSessionCommand: () => 'blocked-cli',
      resumeCommand: (sid) => `blocked-cli --resume ${sid}`,
      scanSessions: async () => [],
      watchForNewSessions: () => () => {},
      hasAccountSystem: () => false
    }
    const supportedTool: CliTool = {
      id: 'supported-cli',
      name: 'Supported CLI',
      supportsIsolation: true,
      isInstalled: async () => true,
      newSessionCommand: () => 'supported-cli',
      resumeCommand: (sid) => `supported-cli --resume ${sid}`,
      scanSessions: async () => [],
      watchForNewSessions: () => () => {},
      hasAccountSystem: () => false
    }

    const origGetToolById = cliRegistry.getToolById
    const getByIdSpy = vi.spyOn(cliRegistry, 'getToolById').mockImplementation((id: string) => {
      if (id === 'blocked-cli') return blockedTool
      if (id === 'supported-cli') return supportedTool
      return origGetToolById(id)
    })
    const getDefaultSpy = vi.spyOn(cliRegistry, 'getDefaultTool').mockImplementation(
      (activated: string[], preferred?: string | null, isolated = false) => {
        const pool = [blockedTool, supportedTool]
        if (preferred && activated.includes(preferred)) {
          const p = pool.find((t) => t.id === preferred)
          if (p && cliRegistry.assertToolAllowedInProject(p, isolated).allowed) return p
        }
        const first = pool.find(
          (t) => activated.includes(t.id) && cliRegistry.assertToolAllowedInProject(t, isolated).allowed
        )
        return first ?? origGetToolById('plain-shell')!
      }
    )

    spawnMock.mockImplementation(() => createMockPty().pty)

    const mgr = new PtyManager(fakeWin, project, {}, true, isoCtx)
    try {
      // Explicit new/resume/prompt with unsupported CLI throws
      await expect(mgr.createNewSessionTab('blocked-cli', ['blocked-cli', 'supported-cli'])).rejects.toThrow(
        'Blocked CLI cannot run isolated.'
      )
      await expect(mgr.resumeSessionTab('s1', 'blocked-cli', ['blocked-cli', 'supported-cli'])).rejects.toThrow(
        'Blocked CLI cannot run isolated.'
      )
      await expect(mgr.createNewSessionWithPrompt('hi', 'blocked-cli', ['blocked-cli', 'supported-cli'])).rejects.toThrow(
        'Blocked CLI cannot run isolated.'
      )

      // Initial tab with unsupported requested tool falls back to first supported activated CLI
      const initSupported = await mgr.createInitialTabs(
        [{ sessionId: 'old-blocked', title: 'Old', toolId: 'blocked-cli' }],
        'blocked-cli',
        ['blocked-cli', 'supported-cli']
      )
      expect(initSupported.tabs).toHaveLength(1)
      expect(initSupported.tabs[0].toolId).toBe('supported-cli')

      // Initial tab when ALL activated CLIs are unsupported falls back to plain-shell
      const initPlain = await mgr.createInitialTabs([], 'blocked-cli', ['blocked-cli'])
      expect(initPlain.tabs).toHaveLength(1)
      expect(initPlain.tabs[0].toolId).toBe('plain-shell')
    } finally {
      mgr.disposeAll()
      getByIdSpy.mockRestore()
      getDefaultSpy.mockRestore()
    }
  })

  it('dead-session restore fallback picks first supported CLI or plain-shell in isolated projects', async () => {
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-dead-fallback-'))
    tempDirs.push(project)
    writeProjectIsolationFlag(project, true)
    const isoCtx = resolveProjectIsolationContext(project, { isolated: true })

    const sentEvents: Array<{ channel: string; data: unknown }> = []
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        send: vi.fn((channel: string, data: unknown) => {
          sentEvents.push({ channel, data })
        })
      }
    } as unknown as import('electron').BrowserWindow

    const blockedTool: CliTool = {
      id: 'blocked-cli',
      name: 'Blocked CLI',
      supportsIsolation: false,
      isolationUnsupportedReason: 'Blocked CLI cannot run isolated.',
      isInstalled: async () => true,
      newSessionCommand: () => 'blocked-cli',
      resumeCommand: (sid) => `blocked-cli --resume ${sid}`,
      scanSessions: async () => [],
      watchForNewSessions: () => () => {},
      hasAccountSystem: () => false
    }
    const deadRestoringTool: CliTool = {
      id: 'supported-cli',
      name: 'Supported CLI',
      supportsIsolation: true,
      isInstalled: async () => true,
      newSessionCommand: () => 'supported-cli',
      resumeCommand: (sid) => `supported-cli --resume ${sid}`,
      scanSessions: async () => [],
      watchForNewSessions: () => () => {},
      hasAccountSystem: () => false,
      checkStartupHealth: (buf) => (buf.includes('SESSION_DEAD') ? 'dead' : 'pending')
    }

    const origGetToolById = cliRegistry.getToolById
    const getByIdSpy = vi.spyOn(cliRegistry, 'getToolById').mockImplementation((id: string) => {
      if (id === 'blocked-cli') return blockedTool
      if (id === 'supported-cli') return deadRestoringTool
      return origGetToolById(id)
    })
    const getDefaultSpy = vi.spyOn(cliRegistry, 'getDefaultTool').mockImplementation(
      (activated: string[], preferred?: string | null, isolated = false) => {
        const pool = [blockedTool, deadRestoringTool]
        if (preferred && activated.includes(preferred)) {
          const p = pool.find((t) => t.id === preferred)
          if (p && cliRegistry.assertToolAllowedInProject(p, isolated).allowed) return p
        }
        const first = pool.find(
          (t) => activated.includes(t.id) && cliRegistry.assertToolAllowedInProject(t, isolated).allowed
        )
        return first ?? origGetToolById('plain-shell')!
      }
    )

    const onDataCallbacks: Array<(data: string) => void> = []
    spawnMock.mockImplementation(() => {
      const pty = createMockPty().pty
      pty.onData = (cb: (data: string) => void) => {
        onDataCallbacks.push(cb)
      }
      return pty
    })

    const mgr = new PtyManager(fakeWin, project, {}, true, isoCtx)
    try {
      // Case 1: Restore a supported session that turns out dead while blocked-cli is first in activatedTools
      // -> dead-session fallback skips blocked-cli and opens supported-cli.
      await mgr.createInitialTabs(
        [{ sessionId: 'dead-sess-1', title: 'Dead', toolId: 'supported-cli' }],
        undefined,
        ['blocked-cli', 'supported-cli']
      )
      onDataCallbacks[0]('SESSION_DEAD')
      const fallbackTab1 = sentEvents.find((e) => e.channel === 'terminal:new-tab')?.data as { toolId: string } | undefined
      expect(fallbackTab1?.toolId).toBe('supported-cli')

      // Case 2: Restore a plain-shell or supported session that turns out dead when ONLY blocked-cli is activated
      // -> dead-session fallback falls back to plain-shell.
      sentEvents.length = 0
      onDataCallbacks.length = 0
      const mgr2 = new PtyManager(fakeWin, project, {}, true, isoCtx)
      try {
        // Use a custom plain-shell-like restorable entry with only blocked-cli activated
        const deadPlainTool: CliTool = {
          ...deadRestoringTool,
          id: 'plain-shell',
          name: 'Terminal'
        }
        getByIdSpy.mockImplementation((id: string) => {
          if (id === 'blocked-cli') return blockedTool
          if (id === 'plain-shell') return deadPlainTool
          return origGetToolById(id)
        })
        await mgr2.createInitialTabs(
          [{ sessionId: 'dead-sess-2', title: 'Dead', toolId: 'plain-shell' }],
          undefined,
          ['blocked-cli']
        )
        onDataCallbacks[0]('SESSION_DEAD')
        const fallbackTab2 = sentEvents.find((e) => e.channel === 'terminal:new-tab')?.data as { toolId: string } | undefined
        expect(fallbackTab2?.toolId).toBe('plain-shell')
      } finally {
        mgr2.disposeAll()
      }
    } finally {
      mgr.disposeAll()
      getByIdSpy.mockRestore()
      getDefaultSpy.mockRestore()
    }
  })

  it('disposeAllAndWaitExit stops toolWatchers, awaits all PTY exits in parallel, clears tabs, and setIsolationContext updates live context', async () => {
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-dispose-wait-'))
    tempDirs.push(project)
    const stdCtx = resolveProjectIsolationContext(project, { isolated: false })
    const isoCtx = resolveProjectIsolationContext(project, { isolated: true })

    const fakeWin = {
      isDestroyed: () => false,
      webContents: { send: vi.fn() }
    } as unknown as import('electron').BrowserWindow

    const watcherUnsub = vi.fn()
    const tool: CliTool = {
      id: 'wait-test-cli',
      name: 'Wait Test CLI',
      supportsIsolation: true,
      isInstalled: async () => true,
      newSessionCommand: () => 'wait-test-cli',
      resumeCommand: (sid) => `wait-test-cli --resume ${sid}`,
      scanSessions: async () => [],
      watchForNewSessions: () => watcherUnsub,
      hasAccountSystem: () => false
    }

    const origGetToolById = cliRegistry.getToolById
    const getByIdSpy = vi.spyOn(cliRegistry, 'getToolById').mockImplementation((id: string) =>
      id === 'wait-test-cli' ? tool : origGetToolById(id)
    )

    const exitTriggers: Array<() => void> = []
    spawnMock.mockImplementation(() => {
      const listeners: Array<(e: { exitCode: number; signal?: number }) => void> = []
      const pty = createMockPty().pty
      pty.onExit = vi.fn((cb: (e: { exitCode: number; signal?: number }) => void) => {
        listeners.push(cb)
      })
      pty.kill = vi.fn(() => {
        exitTriggers.push(() => {
          for (const cb of listeners) cb({ exitCode: 0 })
        })
      })
      return pty
    })

    const mgr = new PtyManager(fakeWin, project, {}, true, stdCtx)
    try {
      await mgr.createNewSessionTab('wait-test-cli', ['wait-test-cli'])
      await mgr.createNewSessionTab('wait-test-cli', ['wait-test-cli'])
      expect(mgr.getTabs()).toHaveLength(2)
      expect(mgr.isIsolated()).toBe(false)

      let resolved = false
      const disposePromise = mgr.disposeAllAndWaitExit(2000).then((ok) => {
        resolved = true
        return ok
      })

      await Promise.resolve()
      expect(watcherUnsub).toHaveBeenCalledTimes(1)
      expect(exitTriggers).toHaveLength(2)
      expect(resolved).toBe(false)

      // Only resolves once BOTH PTYs exit
      exitTriggers[0]()
      await Promise.resolve()
      expect(resolved).toBe(false)

      exitTriggers[1]()
      const allExited = await disposePromise
      expect(allExited).toBe(true)
      expect(mgr.getTabs()).toHaveLength(0)

      // Updating live isolation context flips isIsolated & getIsolationContext
      mgr.setIsolationContext(isoCtx)
      expect(mgr.isIsolated()).toBe(true)
      expect(mgr.getIsolationContext()).toBe(isoCtx)
    } finally {
      mgr.disposeAll()
      getByIdSpy.mockRestore()
    }
  })

  it('rejects concurrent and in-flight async tab spawns during disposeAllAndWaitExit without leaking unmanaged PTYs', async () => {
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-switch-race-'))
    tempDirs.push(project)
    const stdCtx = resolveProjectIsolationContext(project, { isolated: false })

    const fakeWin = {
      isDestroyed: () => false,
      webContents: { send: vi.fn() }
    } as unknown as import('electron').BrowserWindow

    let releasePrepare!: () => void
    let prepareBlocked = false
    const raceTool: CliTool = {
      id: 'race-cli',
      name: 'Race CLI',
      supportsIsolation: true,
      isInstalled: async () => true,
      prepareProject: async () => {
        if (!prepareBlocked) return
        await new Promise<void>((resolve) => {
          releasePrepare = resolve
        })
      },
      newSessionCommand: () => 'race-cli',
      resumeCommand: (sid) => `race-cli --resume ${sid}`,
      scanSessions: async () => [],
      watchForNewSessions: () => () => {},
      hasAccountSystem: () => false
    }

    const origGetToolById = cliRegistry.getToolById
    const getByIdSpy = vi.spyOn(cliRegistry, 'getToolById').mockImplementation((id: string) =>
      id === 'race-cli' ? raceTool : origGetToolById(id)
    )

    const exitTriggers: Array<() => void> = []
    spawnMock.mockClear()
    spawnMock.mockImplementation(() => {
      const listeners: Array<(e: { exitCode: number; signal?: number }) => void> = []
      const pty = createMockPty().pty
      pty.onExit = vi.fn((cb: (e: { exitCode: number; signal?: number }) => void) => {
        listeners.push(cb)
      })
      pty.kill = vi.fn(() => {
        exitTriggers.push(() => {
          for (const cb of listeners) cb({ exitCode: 0 })
        })
      })
      return pty
    })

    const mgr = new PtyManager(fakeWin, project, {}, true, stdCtx)
    try {
      // Spawn one normal tab first
      await mgr.createNewSessionTab('race-cli', ['race-cli'])
      expect(spawnMock).toHaveBeenCalledTimes(1)

      // Start an async tab launch that pauses inside prepareProject() BEFORE the switch begins
      prepareBlocked = true
      const pendingLaunch = mgr.createNewSessionTab('race-cli', ['race-cli'])
      await Promise.resolve()

      // Now lock & begin disposal for a mode switch
      mgr.setSwitchingLocked(true)
      const disposePromise = mgr.disposeAllAndWaitExit(2000)
      await Promise.resolve()

      // Concurrent tab creation while awaiting PTY exit is rejected immediately
      await expect(mgr.createNewSessionTab('race-cli', ['race-cli'])).rejects.toThrow(
        /environment mode is switching/i
      )

      // Even when the earlier in-flight prepareProject resolves during the switch, it aborts before spawning
      releasePrepare()
      await expect(pendingLaunch).rejects.toThrow(/environment mode is switching/i)

      // Complete original tab exit
      exitTriggers[0]()
      expect(await disposePromise).toBe(true)

      // No unmanaged extra PTY was ever spawned
      expect(spawnMock).toHaveBeenCalledTimes(1)
      expect(mgr.getTabs()).toHaveLength(0)

      // Only explicit bypassSwitchLock (used by the switch orchestrator) can spawn the replacement tab
      prepareBlocked = false
      const fresh = await mgr.createInitialTabs([], 'race-cli', ['race-cli'], { bypassSwitchLock: true })
      expect(fresh.tabs).toHaveLength(1)
      expect(spawnMock).toHaveBeenCalledTimes(2)
    } finally {
      mgr.setSwitchingLocked(false)
      mgr.disposeAll()
      getByIdSpy.mockRestore()
    }
  })

  it('retains unresolved PTY exits after a disposeAllAndWaitExit timeout so an immediate retry still fails until the process exits', async () => {
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-pending-exit-'))
    tempDirs.push(project)
    const isoCtx = resolveProjectIsolationContext(project, { isolated: true })

    const fakeWin = {
      isDestroyed: () => false,
      webContents: { send: vi.fn() }
    } as unknown as import('electron').BrowserWindow

    const hungTool: CliTool = {
      id: 'hung-cli',
      name: 'Hung CLI',
      supportsIsolation: true,
      isInstalled: async () => true,
      newSessionCommand: () => 'hung-cli',
      resumeCommand: (sid) => `hung-cli --resume ${sid}`,
      scanSessions: async () => [],
      watchForNewSessions: () => () => {},
      hasAccountSystem: () => false
    }

    const origGetToolById = cliRegistry.getToolById
    const getByIdSpy = vi.spyOn(cliRegistry, 'getToolById').mockImplementation((id: string) =>
      id === 'hung-cli' ? hungTool : origGetToolById(id)
    )

    let triggerHungExit!: () => void
    spawnMock.mockImplementation(() => {
      const listeners: Array<(e: { exitCode: number; signal?: number }) => void> = []
      const pty = createMockPty().pty
      pty.onExit = vi.fn((cb: (e: { exitCode: number; signal?: number }) => void) => {
        listeners.push(cb)
      })
      pty.kill = vi.fn(() => {
        triggerHungExit = () => {
          for (const cb of listeners) cb({ exitCode: 0 })
        }
      })
      return pty
    })

    const mgr = new PtyManager(fakeWin, project, {}, true, isoCtx)
    try {
      await mgr.createNewSessionTab('hung-cli', ['hung-cli'])

      // First attempt times out while process is still alive
      expect(await mgr.disposeAllAndWaitExit(30)).toBe(false)
      expect(mgr.getTabs()).toHaveLength(0)

      // Immediate retry MUST still report false because the killed process has not exited yet
      expect(await mgr.disposeAllAndWaitExit(30)).toBe(false)

      // Once the lingering process finally exits, a subsequent retry succeeds immediately
      triggerHungExit()
      expect(await mgr.disposeAllAndWaitExit(50)).toBe(true)
    } finally {
      mgr.disposeAll()
      getByIdSpy.mockRestore()
    }
  })
})

describe('PtyManager terminal:data batching and title deduplication', () => {
  function createControllablePty() {
    let dataCb: ((data: string) => void) | null = null
    let exitCb: ((e: { exitCode: number; signal?: number }) => void) | null = null
    const pty = {
      pid: 7777,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: (cb: (data: string) => void) => {
        dataCb = cb
      },
      onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => {
        exitCb = cb
      }
    }
    return {
      pty,
      emitData: (chunk: string) => dataCb?.(chunk),
      emitExit: (exitCode = 0) => exitCb?.({ exitCode })
    }
  }

  function spawnTabWithTool(mgr: PtyManager, tool: CliTool): { tabId: string } {
    return (mgr as unknown as { spawnNewSessionTab(t: CliTool): { tabId: string } }).spawnNewSessionTab(tool)
  }

  it('coalesces terminal:data within an 8 ms fixed window while keeping raw side-effects synchronous', () => {
    vi.useFakeTimers()
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-batch-'))
    tempDirs.push(project)
    const sent: Array<{ channel: string; payload: unknown }> = []
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        send: vi.fn((channel: string, payload: unknown) => {
          sent.push({ channel, payload })
        })
      }
    } as unknown as import('electron').BrowserWindow

    const ctrl = createControllablePty()
    spawnMock.mockReturnValue(ctrl.pty)

    const onPtyActivity = vi.fn()
    const checkStartupHealth = vi.fn(() => 'pending' as const)
    const tool: CliTool = {
      ...createMinimalTool(),
      onPtyActivity,
      checkStartupHealth
    }

    const mgr = new PtyManager(fakeWin, project)
    mgr.rawLogEnabled = true
    try {
      const { tabId } = spawnTabWithTool(mgr, tool)
      const receivedRaw: string[] = []
      mgr.subscribeToOutput(tabId, (chunk) => receivedRaw.push(chunk))

      ctrl.emitData('chunk-1 ')
      vi.advanceTimersByTime(3)
      ctrl.emitData('chunk-2 ')
      vi.advanceTimersByTime(3)
      ctrl.emitData('chunk-3')

      // Synchronous hooks must have run immediately for every raw chunk
      expect(onPtyActivity).toHaveBeenCalledTimes(3)
      expect(checkStartupHealth).toHaveBeenCalledTimes(3)
      expect(receivedRaw).toEqual(['chunk-1 ', 'chunk-2 ', 'chunk-3'])
      expect(sent.filter((e) => e.channel === 'cli:log')).toHaveLength(3)

      // No terminal:data IPC has been sent before the 8 ms fixed window elapses
      expect(sent.filter((e) => e.channel === 'terminal:data')).toHaveLength(0)

      // Fixed window from first chunk (6 ms elapsed + 2 ms = 8 ms) flushes all three as one IPC
      vi.advanceTimersByTime(PTY_DATA_FLUSH_MS - 6)
      const dataEvents = sent.filter((e) => e.channel === 'terminal:data')
      expect(dataEvents).toEqual([
        { channel: 'terminal:data', payload: { tabId, data: 'chunk-1 chunk-2 chunk-3' } }
      ])
    } finally {
      mgr.disposeAll()
      vi.useRealTimers()
    }
  })

  it('flushes immediately when accumulated buffer reaches the 64 KB cap', () => {
    vi.useFakeTimers()
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-cap-'))
    tempDirs.push(project)
    const sent: Array<{ channel: string; payload: unknown }> = []
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        send: vi.fn((channel: string, payload: unknown) => {
          sent.push({ channel, payload })
        })
      }
    } as unknown as import('electron').BrowserWindow

    const ctrl = createControllablePty()
    spawnMock.mockReturnValue(ctrl.pty)

    const mgr = new PtyManager(fakeWin, project)
    try {
      const { tabId } = spawnTabWithTool(mgr, createMinimalTool())

      const halfCap = 'x'.repeat(PTY_DATA_FLUSH_MAX_BYTES / 2)
      ctrl.emitData(halfCap)
      expect(sent.filter((e) => e.channel === 'terminal:data')).toHaveLength(0)

      ctrl.emitData(halfCap)
      // Flushed synchronously upon hitting 64 KB cap without waiting for the 8 ms timer
      const dataEvents = sent.filter((e) => e.channel === 'terminal:data')
      expect(dataEvents).toHaveLength(1)
      expect((dataEvents[0].payload as { tabId: string; data: string }).tabId).toBe(tabId)
      expect((dataEvents[0].payload as { tabId: string; data: string }).data.length).toBe(
        PTY_DATA_FLUSH_MAX_BYTES
      )

      // Advancing past 8 ms does not emit a duplicate flush
      vi.advanceTimersByTime(PTY_DATA_FLUSH_MS * 2)
      expect(sent.filter((e) => e.channel === 'terminal:data')).toHaveLength(1)
    } finally {
      mgr.disposeAll()
      vi.useRealTimers()
    }
  })

  it('flushes pending buffered data before emitting terminal:tab-exited on pty.onExit', () => {
    vi.useFakeTimers()
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-exit-flush-'))
    tempDirs.push(project)
    const sent: Array<{ channel: string; payload: unknown }> = []
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        send: vi.fn((channel: string, payload: unknown) => {
          sent.push({ channel, payload })
        })
      }
    } as unknown as import('electron').BrowserWindow

    const ctrl = createControllablePty()
    spawnMock.mockReturnValue(ctrl.pty)

    const mgr = new PtyManager(fakeWin, project)
    try {
      const { tabId } = spawnTabWithTool(mgr, createMinimalTool())

      ctrl.emitData('final line before exit\r\n')
      expect(sent).toHaveLength(0)

      ctrl.emitExit(0)
      expect(sent.map((e) => e.channel)).toEqual(['terminal:data', 'terminal:tab-exited'])
      expect(sent[0].payload).toEqual({ tabId, data: 'final line before exit\r\n' })
      expect(sent[1].payload).toEqual({ tabId })

      vi.advanceTimersByTime(PTY_DATA_FLUSH_MS * 2)
      expect(sent).toHaveLength(2)
    } finally {
      mgr.disposeAll()
      vi.useRealTimers()
    }
  })

  it('clears pending timers and buffers on closeTab, rollbackFailedTabSpawn, disposeAll, and disposeAllAndWaitExit', async () => {
    vi.useFakeTimers()
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-cleanup-'))
    tempDirs.push(project)
    const sent: Array<{ channel: string; payload: unknown }> = []
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        send: vi.fn((channel: string, payload: unknown) => {
          sent.push({ channel, payload })
        })
      }
    } as unknown as import('electron').BrowserWindow

    const mgr = new PtyManager(fakeWin, project)
    try {
      // 1. closeTab discards buffered data and cancels its timer
      const ctrl1 = createControllablePty()
      spawnMock.mockReturnValueOnce(ctrl1.pty)
      const tab1 = spawnTabWithTool(mgr, createMinimalTool())
      ctrl1.emitData('pending-close')
      mgr.closeTab(tab1.tabId)
      vi.advanceTimersByTime(PTY_DATA_FLUSH_MS * 2)
      expect(sent.filter((e) => e.channel === 'terminal:data')).toHaveLength(0)

      // 2. rollbackFailedTabSpawn discards buffered data and cancels its timer
      const ctrl2 = createControllablePty()
      spawnMock.mockReturnValueOnce(ctrl2.pty)
      const tool2 = createMinimalTool()
      const tab2 = spawnTabWithTool(mgr, tool2)
      ctrl2.emitData('pending-rollback')
      ;(
        mgr as unknown as { rollbackFailedTabSpawn(id: string, t: CliTool, p?: unknown): void }
      ).rollbackFailedTabSpawn(tab2.tabId, tool2, ctrl2.pty)
      vi.advanceTimersByTime(PTY_DATA_FLUSH_MS * 2)
      expect(sent.filter((e) => e.channel === 'terminal:data')).toHaveLength(0)

      // 3. disposeAll discards all pending timers/buffers
      const ctrl3 = createControllablePty()
      spawnMock.mockReturnValueOnce(ctrl3.pty)
      spawnTabWithTool(mgr, createMinimalTool())
      ctrl3.emitData('pending-dispose-all')
      mgr.disposeAll()
      vi.advanceTimersByTime(PTY_DATA_FLUSH_MS * 2)
      expect(sent.filter((e) => e.channel === 'terminal:data')).toHaveLength(0)

      // 4. disposeAllAndWaitExit discards all pending timers/buffers
      const mgrWait = new PtyManager(fakeWin, project)
      try {
        const ctrl4 = createControllablePty()
        ctrl4.pty.kill = vi.fn(() => ctrl4.emitExit(0))
        spawnMock.mockReturnValueOnce(ctrl4.pty)
        spawnTabWithTool(mgrWait, createMinimalTool())
        ctrl4.emitData('pending-dispose-wait')
        const exited = await mgrWait.disposeAllAndWaitExit(1000)
        expect(exited).toBe(true)
        vi.advanceTimersByTime(PTY_DATA_FLUSH_MS * 2)
        expect(sent.filter((e) => e.channel === 'terminal:data')).toHaveLength(0)
      } finally {
        mgrWait.disposeAll()
      }
    } finally {
      mgr.disposeAll()
      vi.useRealTimers()
    }
  })

  it('fast-paths extractTitle without OSC prefix and deduplicates unchanged titles', () => {
    vi.useFakeTimers()
    const project = mkdtempSync(join(tmpdir(), 'aide-pty-title-dedup-'))
    tempDirs.push(project)
    const sent: Array<{ channel: string; payload: unknown }> = []
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        send: vi.fn((channel: string, payload: unknown) => {
          sent.push({ channel, payload })
        })
      }
    } as unknown as import('electron').BrowserWindow

    const ctrl = createControllablePty()
    spawnMock.mockReturnValue(ctrl.pty)

    const detectTitleEvent = vi.fn()
    const tool: CliTool = {
      ...createMinimalTool(),
      detectTitleEvent
    }

    const mgr = new PtyManager(fakeWin, project)
    try {
      const { tabId } = spawnTabWithTool(mgr, tool)

      // No OSC prefix -> fast-path skip
      ctrl.emitData('plain output without title')
      expect(sent.filter((e) => e.channel === 'terminal:tab-title')).toHaveLength(0)
      expect(detectTitleEvent).not.toHaveBeenCalled()

      // First title emits IPC and calls detectTitleEvent
      ctrl.emitData('\x1b]0;OpenCode — Building\x07')
      expect(sent.filter((e) => e.channel === 'terminal:tab-title')).toEqual([
        { channel: 'terminal:tab-title', payload: { tabId, title: 'OpenCode — Building' } }
      ])
      expect(detectTitleEvent).toHaveBeenCalledTimes(1)
      expect(detectTitleEvent).toHaveBeenLastCalledWith(tabId, null, 'OpenCode — Building')

      // Repeated identical title (both BEL and ST terminated, and split across chunks) is skipped
      ctrl.emitData('\x1b]0;OpenCode — Building\x07')
      ctrl.emitData('\x1b]2;OpenCode — Building\x1b\\')
      ctrl.emitData('\x1b]0;OpenCode — ')
      ctrl.emitData('Building\x07')
      expect(sent.filter((e) => e.channel === 'terminal:tab-title')).toHaveLength(1)
      expect(detectTitleEvent).toHaveBeenCalledTimes(1)

      // New distinct title emits IPC and calls detectTitleEvent with previous title
      ctrl.emitData('\x1b]0;OpenCode — Idle\x07')
      expect(sent.filter((e) => e.channel === 'terminal:tab-title')).toHaveLength(2)
      expect(sent.filter((e) => e.channel === 'terminal:tab-title')[1].payload).toEqual({
        tabId,
        title: 'OpenCode — Idle'
      })
      expect(detectTitleEvent).toHaveBeenCalledTimes(2)
      expect(detectTitleEvent).toHaveBeenLastCalledWith(tabId, 'OpenCode — Building', 'OpenCode — Idle')
    } finally {
      mgr.disposeAll()
      vi.useRealTimers()
    }
  })
})
