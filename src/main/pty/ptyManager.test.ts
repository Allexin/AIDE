import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.mock('node-pty', () => ({
  spawn: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: class {}
}))

import { buildPtyLaunchEnv } from './ptyManager'
import { defaultShell, findExecutablePosix, isWindows } from '../platform'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

describe('PTY launch environment and ~/.local/bin resolution', () => {
  it('makes tools installed only in ~/.local/bin launchable when inherited PATH omits ~/.local/bin', () => {
    const root = mkdtempSync(join(tmpdir(), 'aide-pty-launch-'))
    tempDirs.push(root)
    const home = join(root, 'home')
    const localBin = join(home, '.local', 'bin')
    const sysBin = join(root, 'sysbin')
    mkdirSync(localBin, { recursive: true })
    mkdirSync(sysBin, { recursive: true })

    const claudeBin = join(localBin, 'claude')
    writeFileSync(claudeBin, '#!/bin/sh\n', 'utf8')
    if (!isWindows) chmodSync(claudeBin, 0o755)

    // Tool is discovered via ~/.local/bin even though inherited PATH only has sysBin.
    const inheritedEnv: NodeJS.ProcessEnv = { PATH: sysBin, SHELL: '/usr/bin/fish' }
    expect(findExecutablePosix('claude', { pathVar: inheritedEnv.PATH, homeDir: home, pathDelimiter: delimiter })).toBe(true)

    // Non-POSIX fish shell falls back to non-login `/bin/sh -c`, so PTY env must include ~/.local/bin.
    const shell = defaultShell('claude', { platform: 'linux', shell: inheritedEnv.SHELL })
    expect(shell).toEqual({
      file: '/bin/sh',
      args: ['-c', "claude; exec '/usr/bin/fish' -l"]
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

    // Looking up `claude` using only the spawned PTY's PATH (without ~/.local/bin fallback) now succeeds.
    expect(
      findExecutablePosix('claude', {
        pathVar: launchEnv.PATH,
        homeDir: join(root, 'empty-home'),
        pathDelimiter: delimiter
      })
    ).toBe(true)
  })
})
