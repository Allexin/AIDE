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

import { PtyManager, buildPtyLaunchEnv } from './ptyManager'
import { defaultShell, findExecutablePosix, isWindows } from '../platform'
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
