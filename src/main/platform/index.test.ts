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
  hydratePosixShellPath,
  isExecutableFilePosix,
  isWindows,
  mergePosixPathEntries,
  normalizePathForCompare,
  posixUserBinDirs,
  startPosixShellPathHydration,
  stripTrailingPathSeparators,
  waitForPosixShellPathHydration,
  type HydratePosixShellPathResult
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

  it('searches ~/.local/bin, ~/.opencode/bin, and ~/.bun/bin when omitted from PATH and deduplicates dirs', () => {
    const root = makeTempDir('aide-local-bin-')
    const home = join(root, 'home')
    const localBin = join(home, '.local', 'bin')
    const openCodeBin = join(home, '.opencode', 'bin')
    const bunBin = join(home, '.bun', 'bin')
    mkdirSync(localBin, { recursive: true })
    mkdirSync(openCodeBin, { recursive: true })
    mkdirSync(bunBin, { recursive: true })

    for (const [dir, name] of [
      [localBin, 'agy'],
      [openCodeBin, 'opencode'],
      [bunBin, 'qwen']
    ] as const) {
      const bin = join(dir, name)
      writeFileSync(bin, '#!/bin/sh\n', 'utf8')
      if (!isWindows) chmodSync(bin, 0o755)
      expect(findExecutablePosix(name, { pathVar: '', homeDir: home, env: {} })).toBe(true)
    }

    const checked: string[] = []
    expect(
      findExecutablePosix('missing', {
        pathVar: `${localBin}${delimiter}${localBin}/${delimiter}${openCodeBin}/`,
        homeDir: home,
        env: {},
        platform: 'linux',
        isExecutable: (p) => {
          checked.push(p)
          return false
        }
      })
    ).toBe(false)
    // Neither localBin nor openCodeBin should be probed twice despite trailing slashes and fallback list.
    expect(checked.filter((p) => p.startsWith(localBin))).toHaveLength(1)
    expect(checked.filter((p) => p.startsWith(openCodeBin))).toHaveLength(1)
  })

  it('honors OPENCODE_INSTALL_DIR, PNPM_HOME, and XDG_DATA_HOME in posixUserBinDirs', () => {
    const dirs = posixUserBinDirs(
      '/home/u',
      { OPENCODE_INSTALL_DIR: '/custom/opencode/bin', XDG_DATA_HOME: '/xdg/data' },
      'linux'
    )
    expect(dirs[0]).toBe('/custom/opencode/bin')
    expect(dirs).toContain('/home/u/.local/bin')
    expect(dirs).toContain('/home/u/.opencode/bin')
    expect(dirs).toContain('/home/u/.bun/bin')
    expect(dirs).toContain('/xdg/data/pnpm')
    expect(dirs).toContain('/xdg/data/mise/shims')
    expect(dirs).toContain('/home/linuxbrew/.linuxbrew/bin')

    const macDirs = posixUserBinDirs('/Users/u', { PNPM_HOME: '/Users/u/Library/pnpm' }, 'darwin')
    expect(macDirs).toContain('/Users/u/Library/pnpm')
    expect(macDirs).toContain('/opt/homebrew/bin')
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
  it('appends ~/.local/bin always and appends existing user CLI bin dirs (~/.opencode/bin, ~/.bun/bin)', () => {
    const noExtraDirs = { dirExists: () => false }
    const added = ensurePosixLocalBinInPath(
      { PATH: '/usr/bin:/bin' },
      { platform: 'linux', homeDir: '/home/u', ...noExtraDirs }
    )
    expect(added.PATH).toBe('/usr/bin:/bin:/home/u/.local/bin')

    const fromUnset = ensurePosixLocalBinInPath({}, { platform: 'linux', homeDir: '/home/u', ...noExtraDirs })
    expect(fromUnset.PATH).toBe('/usr/local/bin:/usr/bin:/bin:/home/u/.local/bin')

    const fromEmpty = ensurePosixLocalBinInPath({ PATH: '' }, { platform: 'linux', homeDir: '/home/u', ...noExtraDirs })
    expect(fromEmpty.PATH).toBe('/usr/local/bin:/usr/bin:/bin:/home/u/.local/bin')

    const alreadyThere = { PATH: '/usr/bin:/home/u/.local/bin/' }
    expect(ensurePosixLocalBinInPath(alreadyThere, { platform: 'linux', homeDir: '/home/u', ...noExtraDirs })).toBe(
      alreadyThere
    )

    const withOpenCode = ensurePosixLocalBinInPath(
      { PATH: '/usr/bin:/bin' },
      {
        platform: 'linux',
        homeDir: '/home/u',
        dirExists: (d) => d === '/home/u/.opencode/bin' || d === '/home/u/.bun/bin'
      }
    )
    expect(withOpenCode.PATH).toBe('/usr/bin:/bin:/home/u/.local/bin:/home/u/.opencode/bin:/home/u/.bun/bin')
  })

  it('leaves Windows env untouched', () => {
    const env = { PATH: 'C:\\Windows\\System32' }
    expect(ensurePosixLocalBinInPath(env, { platform: 'win32', homeDir: 'C:\\Users\\u' })).toBe(env)
  })
})

describe('mergePosixPathEntries and hydratePosixShellPath', () => {
  it('merges interactive shell PATH ahead of inherited PATH and deduplicates trailing slashes', () => {
    expect(
      mergePosixPathEntries(
        '/home/u/.opencode/bin:/home/u/.nvm/versions/node/v22/bin:/usr/local/bin:/usr/bin/',
        '/usr/local/bin/:/usr/bin:/bin:/snap/bin'
      )
    ).toBe('/home/u/.opencode/bin:/home/u/.nvm/versions/node/v22/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin')
  })

  it('skips shell probing on Windows and when AIDE_RESOLVING_ENVIRONMENT=1 is set', async () => {
    const winEnv: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\System32' }
    expect(await hydratePosixShellPath({ platform: 'win32', env: winEnv })).toEqual({
      updated: false,
      path: 'C:\\Windows\\System32'
    })

    const guardedEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', AIDE_RESOLVING_ENVIRONMENT: '1' }
    expect(await hydratePosixShellPath({ platform: 'linux', env: guardedEnv })).toEqual({
      updated: false,
      path: '/usr/bin'
    })
  })

  it('hydrates PATH from a POSIX shell while ignoring noisy rc output and surviving missing shells', async () => {
    const missingEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
    const missingRes = await hydratePosixShellPath({
      platform: 'linux',
      env: missingEnv,
      shell: '/nonexistent/aide-missing-shell'
    })
    expect(missingRes.updated).toBe(false)
    expect(missingEnv.PATH).toBe('/usr/bin')

    if (!isWindows) {
      const root = makeTempDir('aide-shell-hydrate-')
      const fakeShell = join(root, 'noisy-shell.sh')
      writeFileSync(
        fakeShell,
        '#!/bin/sh\necho "Welcome banner before markers"\nPATH="/home/u/.opencode/bin:/home/u/.nvm/bin:$PATH"\nexport PATH\nshift $(( $# - 1 ))\n/bin/sh -c "$1"\necho "Trailing text"\n',
        'utf8'
      )
      chmodSync(fakeShell, 0o755)

      const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
      const res = await hydratePosixShellPath({ platform: 'linux', env, shell: fakeShell })
      expect(res.updated).toBe(true)
      expect(env.PATH).toBe('/home/u/.opencode/bin:/home/u/.nvm/bin:/usr/bin:/bin')
    }
  })

  it('preserves ~/.opencode/bin from ~/.bashrc across login shell /etc/profile PATH resets on POSIX', async () => {
    if (isWindows) return
    const { execFileSync } = await import('child_process')
    const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
    const root = makeTempDir('aide-opencode-login-')
    const fakeHome = join(root, 'home')
    const fakeSysBin = join(root, 'sysbin')
    const openCodeDir = join(fakeHome, '.opencode', 'bin')
    mkdirSync(openCodeDir, { recursive: true })
    mkdirSync(fakeSysBin, { recursive: true })

    // Simulate Debian/Ubuntu non-interactive guard at the top of ~/.bashrc + OpenCode installer export at bottom.
    writeFileSync(
      join(fakeHome, '.profile'),
      'if [ -n "$BASH_VERSION" ] && [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi\n',
      'utf8'
    )
    writeFileSync(
      join(fakeHome, '.bashrc'),
      `case $- in *i*) ;; *) return;; esac\nexport PATH="${openCodeDir}:$PATH"\n`,
      'utf8'
    )
    const fakeOpenCode = join(openCodeDir, 'opencode')
    writeFileSync(fakeOpenCode, '#!/bin/sh\necho "opencode v2.6.7"\n', 'utf8')
    chmodSync(fakeOpenCode, 0o755)

    const guiEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: fakeSysBin, SHELL: shell }
    if (shell === '/bin/bash') {
      const hydrated = await hydratePosixShellPath({ platform: 'linux', env: guiEnv, shell })
      expect(hydrated.updated).toBe(true)
      expect((guiEnv.PATH ?? '').split(':')).toContain(openCodeDir)
    }

    const ptyEnv = ensurePosixLocalBinInPath(
      { HOME: fakeHome, PATH: guiEnv.PATH ?? fakeSysBin, SHELL: shell },
      { platform: 'linux', homeDir: fakeHome }
    )
    ptyEnv.AIDE_PTY_PATH = ptyEnv.PATH
    const sh = defaultShell('opencode --version; exit 0', { platform: 'linux', shell })
    const out = execFileSync(sh.file, sh.args, { env: ptyEnv, encoding: 'utf8' }).trim()
    expect(out).toBe('opencode v2.6.7')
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

  it('uses $SHELL -l -c for POSIX-compatible shells when running a command and restores AIDE_PTY_PATH', () => {
    for (const shell of ['/bin/bash', '/usr/bin/zsh', '/bin/sh', '/bin/dash', '/bin/ash', '/bin/ksh', '/usr/bin/mksh']) {
      expect(defaultShell('claude', { platform: 'linux', shell })).toEqual({
        file: shell,
        args: [
          '-l',
          '-c',
          `PATH="\${AIDE_PTY_PATH:+\$AIDE_PTY_PATH:}\$PATH"; unset AIDE_PTY_PATH; export PATH; claude; exec '${shell}' -l`
        ]
      })
    }
  })

  it('falls back to /bin/sh -c for non-POSIX shells and still execs the user login shell', () => {
    for (const shell of ['/usr/bin/fish', '/usr/local/bin/nu', '/bin/csh', '/bin/tcsh']) {
      const cmd = "claude --settings '/tmp/a$b.json'"
      expect(defaultShell(cmd, { platform: 'linux', shell })).toEqual({
        file: '/bin/sh',
        args: ['-c', `unset AIDE_PTY_PATH; ${cmd}; exec '${shell}' -l`]
      })
    }

    // Safely quotes shell paths containing single quotes or spaces, and preserves trailing whitespace verbatim.
    expect(defaultShell('agy', { platform: 'linux', shell: "/opt/it's/fish" })).toEqual({
      file: '/bin/sh',
      args: ['-c', `unset AIDE_PTY_PATH; agy; exec '/opt/it'\\''s/fish' -l`]
    })
    expect(defaultShell('claude', { platform: 'linux', shell: '/opt/shells/fish ' })).toEqual({
      file: '/bin/sh',
      args: ['-c', `unset AIDE_PTY_PATH; claude; exec '/opt/shells/fish ' -l`]
    })
    expect(defaultShell('claude', { platform: 'linux', shell: '/usr/bin/bash ' })).toEqual({
      file: '/bin/sh',
      args: ['-c', `unset AIDE_PTY_PATH; claude; exec '/usr/bin/bash ' -l`]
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

describe('startPosixShellPathHydration and waitForPosixShellPathHydration', () => {
  it('resolves waitForPosixShellPathHydration immediately when no background probe is running', async () => {
    await expect(waitForPosixShellPathHydration()).resolves.toBeUndefined()
  })

  it('deduplicates concurrent starts, blocks waiters until complete, and clears in-flight state', async () => {
    let finishProbe!: (res: HydratePosixShellPathResult) => void
    let runs = 0
    const fakeRunner = (): Promise<HydratePosixShellPathResult> => {
      runs++
      return new Promise<HydratePosixShellPathResult>((resolve) => {
        finishProbe = resolve
      })
    }

    const p1 = startPosixShellPathHydration({}, fakeRunner)
    const p2 = startPosixShellPathHydration({}, fakeRunner)
    expect(p1).toBe(p2)
    expect(runs).toBe(1)

    let waiterDone = false
    const waiter = waitForPosixShellPathHydration().then(() => {
      waiterDone = true
    })
    await Promise.resolve()
    expect(waiterDone).toBe(false)

    finishProbe({ updated: true, path: '/custom/bin:/usr/bin', shell: '/bin/zsh' })
    const result = await p1
    await waiter
    expect(waiterDone).toBe(true)
    expect(result).toEqual({ updated: true, path: '/custom/bin:/usr/bin', shell: '/bin/zsh' })

    // Subsequent start launches a fresh probe once the first one finished
    const p3 = startPosixShellPathHydration(
      {},
      async () => ({ updated: false, path: '/custom/bin:/usr/bin' })
    )
    expect(p3).not.toBe(p1)
    await p3
  })

  it('swallows unexpected runner rejections in waitForPosixShellPathHydration', async () => {
    const p = startPosixShellPathHydration({}, () => Promise.reject(new Error('boom')))
    await expect(waitForPosixShellPathHydration()).resolves.toBeUndefined()
    await expect(p).rejects.toThrow('boom')
  })
})
