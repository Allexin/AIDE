import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import { afterAll, describe, expect, it } from 'vitest'
import { resolveExecutable } from './common'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('resolveExecutable', () => {
  it('on POSIX rejects directories and resolves executable regular files from PATH and ~/.local/bin', () => {
    const root = makeTempDir('aide-headless-resolve-')
    const dirWithSubdir = join(root, 'dir-with-subdir')
    const binDir = join(root, 'bin')
    const home = join(root, 'home')
    const localBin = join(home, '.local', 'bin')

    mkdirSync(join(dirWithSubdir, 'claude'), { recursive: true })
    mkdirSync(binDir, { recursive: true })
    mkdirSync(localBin, { recursive: true })

    // Directory matching executable name must be ignored.
    expect(resolveExecutable('claude', { PATH: dirWithSubdir }, { platform: 'linux', homeDir: home })).toBeNull()

    // Executable file in a later PATH directory is resolved.
    const claudeBin = join(binDir, 'claude')
    writeFileSync(claudeBin, '#!/bin/sh\n', 'utf8')
    if (process.platform !== 'win32') chmodSync(claudeBin, 0o755)

    expect(
      resolveExecutable('claude', { PATH: `${dirWithSubdir}${delimiter}${binDir}` }, { platform: 'linux', homeDir: home })
    ).toBe(claudeBin)

    // Executable in ~/.local/bin is found even when omitted from PATH.
    const agyBin = join(localBin, 'agy')
    writeFileSync(agyBin, '#!/bin/sh\n', 'utf8')
    if (process.platform !== 'win32') chmodSync(agyBin, 0o755)

    expect(resolveExecutable('agy', { PATH: '' }, { platform: 'linux', homeDir: home })).toBe(agyBin)
  })

  it('on POSIX rejects non-executable files', () => {
    const root = makeTempDir('aide-headless-nonexec-')
    const binDir = join(root, 'bin')
    const home = join(root, 'home')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(home, { recursive: true })

    const nonExec = join(binDir, 'devin')
    writeFileSync(nonExec, 'not executable', 'utf8')
    if (process.platform !== 'win32') {
      chmodSync(nonExec, 0o644)
      expect(resolveExecutable('devin', { PATH: binDir }, { platform: 'linux', homeDir: home })).toBeNull()
    }

    expect(
      resolveExecutable('devin', { PATH: binDir }, { platform: 'linux', homeDir: home, isExecutablePosix: () => false })
    ).toBeNull()
  })

  it('on POSIX does not collapse trailing backslashes during PATH deduplication', () => {
    const checked: string[] = []
    const resolved = resolveExecutable(
      'tool',
      { PATH: '/opt/bin:/opt/bin\\' },
      {
        platform: 'linux',
        pathDelimiter: ':',
        homeDir: '/home/u',
        isExecutablePosix: (candidate) => {
          checked.push(candidate)
          return candidate === '/opt/bin\\/tool'
        }
      }
    )
    expect(resolved).toBe('/opt/bin\\/tool')
    expect(checked).toEqual(['/opt/bin/tool', '/opt/bin\\/tool'])
  })

  it('on Windows resolves .exe and ignores .cmd shims', () => {
    const root = makeTempDir('aide-headless-win-')
    const binDir = join(root, 'bin')
    const home = join(root, 'home')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(home, { recursive: true })

    writeFileSync(join(binDir, 'shim.cmd'), '@echo off\n', 'utf8')
    expect(resolveExecutable('shim', { PATH: binDir, PATHEXT: '.EXE;.CMD;.BAT' }, { platform: 'win32', homeDir: home })).toBeNull()

    const exe = join(binDir, 'tool.exe')
    writeFileSync(exe, '', 'utf8')
    expect(resolveExecutable('tool', { PATH: binDir, PATHEXT: '.EXE;.CMD' }, { platform: 'win32', homeDir: home })).toBe(exe)
  })
})
