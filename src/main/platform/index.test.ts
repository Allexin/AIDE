import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join, resolve } from 'path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  APP_ICON_FILENAME,
  appIconFilename,
  appIconPath,
  defaultShell,
  ensurePosixLocalBinInPath,
  findExecutablePosix,
  isExecutableFilePosix,
  isWindows,
  normalizePathForCompare,
  stripTrailingPathSeparators
} from './index'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('platform window icon helpers', () => {
  it('selects .ico on Windows and .png on Linux and macOS', () => {
    expect(appIconFilename('win32')).toBe('app_icon.ico')
    expect(appIconFilename('linux')).toBe('app_icon.png')
    expect(appIconFilename('darwin')).toBe('app_icon.png')
  })

  it('defaults to the current runtime platform', () => {
    const expected = isWindows ? 'app_icon.ico' : 'app_icon.png'
    expect(appIconFilename()).toBe(expected)
    expect(APP_ICON_FILENAME).toBe(expected)
  })

  it('joins baseDir with the platform-appropriate icon filename', () => {
    const baseDir = resolve('fake', 'app', 'root')
    expect(appIconPath(baseDir, 'win32')).toBe(join(baseDir, 'app_icon.ico'))
    expect(appIconPath(baseDir, 'linux')).toBe(join(baseDir, 'app_icon.png'))
    expect(appIconPath(baseDir, 'darwin')).toBe(join(baseDir, 'app_icon.png'))
    expect(appIconPath(baseDir)).toBe(join(baseDir, APP_ICON_FILENAME))
  })

  it('points to icon assets that exist at the repository root', () => {
    const repoRoot = resolve(__dirname, '..', '..', '..')
    expect(existsSync(appIconPath(repoRoot, 'win32'))).toBe(true)
    expect(existsSync(appIconPath(repoRoot, 'linux'))).toBe(true)
  })
})

describe('isExecutableFilePosix and findExecutablePosix', () => {
  it('rejects directories and missing paths, and accepts executable regular files', () => {
    const dir = makeTempDir('aide-exec-posix-')
    const subDir = join(dir, 'claude')
    mkdirSync(subDir)
    const file = join(dir, 'tool')
    writeFileSync(file, '#!/bin/sh\n', 'utf8')
    if (!isWindows) chmodSync(file, 0o755)

    expect(isExecutableFilePosix(subDir)).toBe(false)
    expect(isExecutableFilePosix(join(dir, 'missing'))).toBe(false)
    expect(isExecutableFilePosix(file)).toBe(true)

    if (!isWindows) {
      const nonExec = join(dir, 'not-exec')
      writeFileSync(nonExec, 'data', 'utf8')
      chmodSync(nonExec, 0o644)
      expect(isExecutableFilePosix(nonExec)).toBe(false)
    }
  })

  it('skips directories in PATH and finds an executable file in a later PATH dir', () => {
    const root = makeTempDir('aide-path-scan-')
    const first = join(root, 'first')
    const second = join(root, 'second')
    const home = join(root, 'home')
    mkdirSync(join(first, 'claude'), { recursive: true })
    mkdirSync(second, { recursive: true })
    mkdirSync(home, { recursive: true })

    // Only a directory named "claude" exists so far -> must return false.
    expect(findExecutablePosix('claude', { pathVar: first, homeDir: home })).toBe(false)

    // Real file in the second PATH directory -> must be found.
    const bin = join(second, 'claude')
    writeFileSync(bin, '#!/bin/sh\n', 'utf8')
    if (!isWindows) chmodSync(bin, 0o755)

    expect(
      findExecutablePosix('claude', {
        pathVar: `${first}${delimiter}${second}`,
        homeDir: home
      })
    ).toBe(true)
  })

  it('searches ~/.local/bin even when omitted from PATH and deduplicates dirs', () => {
    const root = makeTempDir('aide-local-bin-')
    const home = join(root, 'home')
    const localBin = join(home, '.local', 'bin')
    mkdirSync(localBin, { recursive: true })
    const bin = join(localBin, 'agy')
    writeFileSync(bin, '#!/bin/sh\n', 'utf8')
    if (!isWindows) chmodSync(bin, 0o755)

    expect(findExecutablePosix('agy', { pathVar: '', homeDir: home })).toBe(true)

    const checked: string[] = []
    expect(
      findExecutablePosix('missing', {
        pathVar: `${localBin}${delimiter}${localBin}/`,
        homeDir: home,
        isExecutable: (p) => {
          checked.push(p)
          return false
        }
      })
    ).toBe(false)
    expect(checked).toHaveLength(1)
  })

  it('rejects non-executable files via the executable check', () => {
    const root = makeTempDir('aide-nonexec-')
    const home = join(root, 'home')
    const dir = join(root, 'bin')
    mkdirSync(dir, { recursive: true })
    const bin = join(dir, 'devin')
    writeFileSync(bin, 'not executable', 'utf8')

    expect(
      findExecutablePosix('devin', {
        pathVar: dir,
        homeDir: home,
        isExecutable: () => false
      })
    ).toBe(false)
  })

  it('does not collapse trailing backslashes as separators on POSIX', () => {
    expect(stripTrailingPathSeparators('/opt/bin/', 'linux')).toBe('/opt/bin')
    expect(stripTrailingPathSeparators('/opt/bin\\', 'linux')).toBe('/opt/bin\\')
    expect(stripTrailingPathSeparators('C:\\bin\\', 'win32')).toBe('C:\\bin')

    const checked: string[] = []
    const found = findExecutablePosix('tool', {
      pathVar: '/opt/bin:/opt/bin\\',
      pathDelimiter: ':',
      homeDir: '/home/u',
      isExecutable: (p) => {
        checked.push(p)
        return p === '/opt/bin\\/tool'
      }
    })
    expect(found).toBe(true)
    expect(checked).toEqual(['/opt/bin/tool', '/opt/bin\\/tool'])
  })
})

describe('ensurePosixLocalBinInPath', () => {
  it('appends ~/.local/bin on POSIX when absent, preserves default PATH when unset, and avoids duplicating it', () => {
    const added = ensurePosixLocalBinInPath({ PATH: '/usr/bin:/bin' }, { platform: 'linux', homeDir: '/home/u' })
    expect(added.PATH).toBe('/usr/bin:/bin:/home/u/.local/bin')

    const fromUnset = ensurePosixLocalBinInPath({}, { platform: 'linux', homeDir: '/home/u' })
    expect(fromUnset.PATH).toBe('/usr/local/bin:/usr/bin:/bin:/home/u/.local/bin')

    const fromEmpty = ensurePosixLocalBinInPath({ PATH: '' }, { platform: 'linux', homeDir: '/home/u' })
    expect(fromEmpty.PATH).toBe('/usr/local/bin:/usr/bin:/bin:/home/u/.local/bin')

    const alreadyThere = { PATH: '/usr/bin:/home/u/.local/bin/' }
    expect(ensurePosixLocalBinInPath(alreadyThere, { platform: 'linux', homeDir: '/home/u' })).toBe(alreadyThere)
  })

  it('leaves Windows env untouched', () => {
    const env = { PATH: 'C:\\Windows\\System32' }
    expect(ensurePosixLocalBinInPath(env, { platform: 'win32', homeDir: 'C:\\Users\\u' })).toBe(env)
  })
})

describe('defaultShell', () => {
  it('uses PowerShell -EncodedCommand on Windows', () => {
    expect(defaultShell(undefined, { platform: 'win32' })).toEqual({ file: 'powershell.exe', args: [] })
    const cmd = "claude --settings 'C:\\a\\b.json'"
    expect(defaultShell(cmd, { platform: 'win32' })).toEqual({
      file: 'powershell.exe',
      args: ['-NoExit', '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')]
    })
  })

  it('launches login shell directly on POSIX when no command is given', () => {
    expect(defaultShell(undefined, { platform: 'linux', shell: '/usr/bin/fish' })).toEqual({
      file: '/usr/bin/fish',
      args: ['-l']
    })
    expect(defaultShell(undefined, { platform: 'linux', shell: undefined })).toEqual({
      file: '/bin/bash',
      args: ['-l']
    })
    expect(defaultShell(undefined, { platform: 'darwin', shell: undefined })).toEqual({
      file: '/bin/zsh',
      args: ['-l']
    })
  })

  it('uses $SHELL -l -c for POSIX-compatible shells when running a command', () => {
    for (const shell of ['/bin/bash', '/usr/bin/zsh', '/bin/sh', '/bin/dash', '/bin/ash', '/bin/ksh', '/usr/bin/mksh']) {
      expect(defaultShell('claude', { platform: 'linux', shell })).toEqual({
        file: shell,
        args: ['-l', '-c', `claude; exec '${shell}' -l`]
      })
    }
  })

  it('falls back to /bin/sh -c for non-POSIX shells and still execs the user login shell', () => {
    for (const shell of ['/usr/bin/fish', '/usr/local/bin/nu', '/bin/csh', '/bin/tcsh']) {
      const cmd = "claude --settings '/tmp/a$b.json'"
      expect(defaultShell(cmd, { platform: 'linux', shell })).toEqual({
        file: '/bin/sh',
        args: ['-c', `${cmd}; exec '${shell}' -l`]
      })
    }

    // Safely quotes shell paths containing single quotes or spaces, and preserves trailing whitespace verbatim.
    expect(defaultShell('agy', { platform: 'linux', shell: "/opt/it's/fish" })).toEqual({
      file: '/bin/sh',
      args: ['-c', `agy; exec '/opt/it'\\''s/fish' -l`]
    })
    expect(defaultShell('claude', { platform: 'linux', shell: '/opt/shells/fish ' })).toEqual({
      file: '/bin/sh',
      args: ['-c', `claude; exec '/opt/shells/fish ' -l`]
    })
    expect(defaultShell('claude', { platform: 'linux', shell: '/usr/bin/bash ' })).toEqual({
      file: '/bin/sh',
      args: ['-c', `claude; exec '/usr/bin/bash ' -l`]
    })
    expect(defaultShell(undefined, { platform: 'linux', shell: '/opt/shells/fish ' })).toEqual({
      file: '/opt/shells/fish ',
      args: ['-l']
    })
  })
})

describe('normalizePathForCompare', () => {
  it('lowercases and normalizes slashes and extended prefixes on Windows', () => {
    expect(normalizePathForCompare('E:\\Projects\\AIDE\\', 'win32')).toBe('e:/projects/aide')
    expect(normalizePathForCompare('\\\\?\\E:\\Projects\\AIDE', 'win32')).toBe('e:/projects/aide')
    expect(normalizePathForCompare('\\\\?\\UNC\\Server\\Share\\App\\', 'win32')).toBe('//server/share/app')
    expect(normalizePathForCompare('\\\\Server\\Share\\App', 'win32')).toBe('//server/share/app')
  })

  it('lowercases on macOS while keeping forward slashes', () => {
    expect(normalizePathForCompare('/Users/Allex/Projects/AIDE/', 'darwin')).toBe('/users/allex/projects/aide')
  })

  it('preserves case and forward slashes on Linux', () => {
    expect(normalizePathForCompare('/home/Allex/Projects/AIDE/', 'linux')).toBe('/home/Allex/Projects/AIDE')
    expect(normalizePathForCompare('/home/Allex/Projects/AIDE', 'linux')).not.toBe(
      normalizePathForCompare('/home/allex/projects/aide', 'linux')
    )
    expect(normalizePathForCompare('/', 'linux')).toBe('/')
    expect(normalizePathForCompare('///', 'linux')).toBe('/')
    expect(normalizePathForCompare('', 'linux')).toBe('')
  })
})
