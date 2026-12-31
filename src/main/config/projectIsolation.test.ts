import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join, posix, win32 } from 'path'
import {
  applyIsolationEnvOverrides,
  buildBaseIsolationEnv,
  buildCaseInsensitiveEnvUnsets,
  ensureAideGitExclude,
  ensureIsolationDirectories,
  hasAideProjectMarker,
  hasInFlightIsolationMarker,
  isAideMidInitialization,
  isIsolationMarkerTempFile,
  readProjectIsolationFlag,
  redactProjectPathForDiagnostics,
  resolveProjectIsolationContext,
  resolveProjectIsolationMarkerState,
  writeProjectIsolationFlag
} from './projectIsolation'
import { getProjectUserDirectory } from './projectUserData'

const root = mkdtempSync(join(tmpdir(), 'aide-isolation-test-'))
const emptyGitHome = join(root, 'git-home')
const isolatedGitConfig = join(root, 'git-test.config')
mkdirSync(emptyGitHome, { recursive: true })
writeFileSync(
  isolatedGitConfig,
  [
    '[user]',
    '  name = Test',
    '  email = test@example.com',
    '[core]',
    '  excludesFile =',
    '[commit]',
    '  gpgsign = false',
    ''
  ].join('\n'),
  'utf8'
)

function runIsolatedGit(args: string[]): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: isolatedGitConfig,
      HOME: emptyGitHome,
      USERPROFILE: emptyGitHome,
      XDG_CONFIG_HOME: emptyGitHome
    }
  })
}

let counter = 0

function nextDir(label = 'proj'): string {
  const dir = join(root, `${label}-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('project isolation marker (.aide/project.json)', () => {
  it('detects .aide presence via hasAideProjectMarker without creating anything', () => {
    const dir = nextDir('marker')
    expect(hasAideProjectMarker('')).toBe(false)
    expect(hasAideProjectMarker(join(dir, 'nonexistent'))).toBe(false)
    expect(hasAideProjectMarker(dir)).toBe(false)

    mkdirSync(join(dir, '.aide'))
    expect(hasAideProjectMarker(dir)).toBe(true)
  })

  it('reads isolated flag using Boolean(parsed.isolated) and returns false when missing or malformed', () => {
    const dir = nextDir('read-flag')
    expect(readProjectIsolationFlag('')).toBe(false)
    expect(readProjectIsolationFlag(dir)).toBe(false)

    const aideDir = join(dir, '.aide')
    mkdirSync(aideDir)
    expect(readProjectIsolationFlag(dir)).toBe(false)

    const markerPath = join(aideDir, 'project.json')
    writeFileSync(markerPath, '{not valid json', 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(false)

    writeFileSync(markerPath, 'null', 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(false)

    writeFileSync(markerPath, '[]', 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(false)

    writeFileSync(markerPath, JSON.stringify({ isolated: false }), 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(false)

    writeFileSync(markerPath, JSON.stringify({ isolated: 0 }), 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(false)

    writeFileSync(markerPath, JSON.stringify({ isolated: '' }), 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(false)

    writeFileSync(markerPath, JSON.stringify({ isolated: null }), 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(false)

    writeFileSync(markerPath, JSON.stringify({ isolated: 1 }), 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(true)

    writeFileSync(markerPath, JSON.stringify({ isolated: true }), 'utf8')
    expect(readProjectIsolationFlag(dir)).toBe(true)
  })

  it('atomically persists isolated flag while preserving unknown future keys and leaving no temp files', () => {
    const dir = nextDir('write-flag')
    const aideDir = join(dir, '.aide')
    const markerPath = join(aideDir, 'project.json')

    // Writes when .aide does not exist yet
    writeProjectIsolationFlag(dir, true)
    expect(hasAideProjectMarker(dir)).toBe(true)
    expect(readProjectIsolationFlag(dir)).toBe(true)
    expect(JSON.parse(readFileSync(markerPath, 'utf8'))).toEqual({ isolated: true })

    // Preserves unknown future keys across updates
    writeFileSync(
      markerPath,
      JSON.stringify({ isolated: true, schemaVersion: 2, futureFeature: { enabled: true } }, null, 2),
      'utf8'
    )
    writeProjectIsolationFlag(dir, false)
    expect(readProjectIsolationFlag(dir)).toBe(false)
    expect(JSON.parse(readFileSync(markerPath, 'utf8'))).toEqual({
      isolated: false,
      schemaVersion: 2,
      futureFeature: { enabled: true }
    })

    // Recovers cleanly from corrupted JSON
    writeFileSync(markerPath, 'corrupted{{{', 'utf8')
    writeProjectIsolationFlag(dir, true)
    expect(readProjectIsolationFlag(dir)).toBe(true)
    expect(JSON.parse(readFileSync(markerPath, 'utf8'))).toEqual({ isolated: true })

    // No stray .tmp files left behind
    const entries = readdirSync(aideDir)
    expect(entries).toEqual(['project.json'])

    // Empty path is rejected instead of writing into process.cwd()
    expect(() => writeProjectIsolationFlag('', true)).toThrow()
  })

  it('propagates filesystem read errors without replacing the existing marker or leaving temp files', () => {
    // EISDIR occurs reliably across Windows, Linux, and root when project.json cannot be read as a file
    const dir = nextDir('unreadable-marker-dir')
    const aideDir = join(dir, '.aide')
    const markerPath = join(aideDir, 'project.json')
    mkdirSync(markerPath, { recursive: true })
    const sentinelPath = join(markerPath, 'keep.txt')
    writeFileSync(sentinelPath, 'preserve-me', 'utf8')

    expect(() => writeProjectIsolationFlag(dir, true)).toThrow()
    expect(statSync(markerPath).isDirectory()).toBe(true)
    expect(readFileSync(sentinelPath, 'utf8')).toBe('preserve-me')
    expect(readdirSync(aideDir)).toEqual(['project.json'])

    // On POSIX (non-root), verify unreadable regular files also propagate EACCES without destroying unknown keys
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const posixDir = nextDir('unreadable-marker-file')
      const posixAide = join(posixDir, '.aide')
      const posixMarker = join(posixAide, 'project.json')
      mkdirSync(posixAide, { recursive: true })
      const original = JSON.stringify({ isolated: false, customKey: 'keep' })
      writeFileSync(posixMarker, original, 'utf8')
      chmodSync(posixMarker, 0o000)
      try {
        expect(() => writeProjectIsolationFlag(posixDir, true)).toThrow()
        expect(readdirSync(posixAide)).toEqual(['project.json'])
      } finally {
        chmodSync(posixMarker, 0o600)
      }
      expect(readFileSync(posixMarker, 'utf8')).toBe(original)
    }
  })
})

describe('resolveProjectIsolationContext & ensureIsolationDirectories', () => {
  it('returns empty paths and empty env for standard projects without creating any directories', () => {
    const dir = nextDir('standard')
    const ctx = resolveProjectIsolationContext(dir)

    expect(ctx).toEqual({
      isolated: false,
      projectPath: dir,
      homeDir: '',
      appDataDir: '',
      localAppDataDir: '',
      xdgDataHome: '',
      xdgConfigHome: '',
      xdgCacheHome: '',
      xdgStateHome: '',
      tmpDir: '',
      hooksDir: '',
      headlessDir: '',
      usageCacheDir: '',
      accountsDbPath: '',
      sessionMetaCachePath: '',
      openSessionsPath: '',
      shellHistoryPath: ''
    })

    ensureIsolationDirectories(ctx)
    expect(existsSync(join(dir, '.aide'))).toBe(false)
    expect(buildBaseIsolationEnv(ctx, 'win32')).toEqual({})
    expect(buildBaseIsolationEnv(ctx, 'linux')).toEqual({})
  })

  it('resolves all isolated paths according to §1.2 on win32 and linux', () => {
    const winProject = 'E:\\Projects\\SecretRepo'
    const winUserDir = 'E:\\Projects\\SecretRepo\\.aide\\users\\HOST.Alice--a1b2c3d4'
    const winCtx = resolveProjectIsolationContext(winProject, {
      isolated: true,
      platform: 'win32',
      userDir: winUserDir
    })

    const winHome = win32.join(winUserDir, 'isolated-home')
    expect(winCtx).toEqual({
      isolated: true,
      projectPath: winProject,
      homeDir: winHome,
      appDataDir: win32.join(winHome, 'AppData', 'Roaming'),
      localAppDataDir: win32.join(winHome, 'AppData', 'Local'),
      xdgDataHome: win32.join(winHome, '.local', 'share'),
      xdgConfigHome: win32.join(winHome, '.config'),
      xdgCacheHome: win32.join(winHome, '.cache'),
      xdgStateHome: win32.join(winHome, '.local', 'state'),
      tmpDir: win32.join(winHome, 'tmp'),
      hooksDir: win32.join(winUserDir, 'aide-hooks'),
      headlessDir: win32.join(winUserDir, 'headless'),
      usageCacheDir: win32.join(winUserDir, 'usage-cache'),
      accountsDbPath: win32.join(winUserDir, 'aide-accounts.db'),
      sessionMetaCachePath: win32.join(winUserDir, 'session-meta-cache.json'),
      openSessionsPath: win32.join(winUserDir, 'open-sessions.json'),
      shellHistoryPath: win32.join(winUserDir, 'shell-history.txt')
    })

    const linuxProject = '/home/alice/secret-repo'
    const linuxUserDir = '/home/alice/secret-repo/.aide/users/alice--a1b2c3d4'
    const linuxCtx = resolveProjectIsolationContext(linuxProject, {
      isolated: true,
      platform: 'linux',
      userDir: linuxUserDir
    })

    const linuxHome = posix.join(linuxUserDir, 'isolated-home')
    expect(linuxCtx).toEqual({
      isolated: true,
      projectPath: linuxProject,
      homeDir: linuxHome,
      appDataDir: posix.join(linuxHome, '.config'),
      localAppDataDir: posix.join(linuxHome, '.local', 'share'),
      xdgDataHome: posix.join(linuxHome, '.local', 'share'),
      xdgConfigHome: posix.join(linuxHome, '.config'),
      xdgCacheHome: posix.join(linuxHome, '.cache'),
      xdgStateHome: posix.join(linuxHome, '.local', 'state'),
      tmpDir: posix.join(linuxHome, 'tmp'),
      hooksDir: posix.join(linuxUserDir, 'aide-hooks'),
      headlessDir: posix.join(linuxUserDir, 'headless'),
      usageCacheDir: posix.join(linuxUserDir, 'usage-cache'),
      accountsDbPath: posix.join(linuxUserDir, 'aide-accounts.db'),
      sessionMetaCachePath: posix.join(linuxUserDir, 'session-meta-cache.json'),
      openSessionsPath: posix.join(linuxUserDir, 'open-sessions.json'),
      shellHistoryPath: posix.join(linuxUserDir, 'shell-history.txt')
    })
  })

  it('derives default userDir from projectUserData and reads .aide/project.json when isolated option is omitted', () => {
    const dir = nextDir('default-resolve')
    writeProjectIsolationFlag(dir, true)

    const ctx = resolveProjectIsolationContext(dir)
    const expectedUserDir = getProjectUserDirectory(dir)
    expect(ctx.isolated).toBe(true)
    expect(ctx.homeDir).toBe(join(expectedUserDir, 'isolated-home'))
    expect(ctx.accountsDbPath).toBe(join(expectedUserDir, 'aide-accounts.db'))

    // Cross-platform resolution without explicit userDir produces platform-appropriate separators
    const linuxDefaultCtx = resolveProjectIsolationContext('/home/alice/repo', {
      isolated: true,
      platform: 'linux'
    })
    expect(linuxDefaultCtx.homeDir).toMatch(/^\/home\/alice\/repo\/\.aide\/users\/[^/]+\/isolated-home$/)
    expect(linuxDefaultCtx.homeDir).not.toContain('\\')

    const winDefaultCtx = resolveProjectIsolationContext('E:\\Projects\\Repo', {
      isolated: true,
      platform: 'win32'
    })
    expect(winDefaultCtx.homeDir).toMatch(/^E:\\Projects\\Repo\\\.aide\\users\\[^\\]+\\isolated-home$/)
  })

  it('pre-creates all required isolation directories including AppData/Roaming and AppData/Local', () => {
    const dir = nextDir('dirs-host')
    writeProjectIsolationFlag(dir, true)
    const ctx = resolveProjectIsolationContext(dir)

    ensureIsolationDirectories(ctx)

    const expectedDirs = [
      ctx.homeDir,
      ctx.appDataDir,
      ctx.localAppDataDir,
      ctx.xdgDataHome,
      ctx.xdgConfigHome,
      ctx.xdgCacheHome,
      ctx.xdgStateHome,
      ctx.tmpDir,
      ctx.hooksDir,
      ctx.headlessDir,
      ctx.usageCacheDir
    ]

    for (const d of expectedDirs) {
      expect(existsSync(d)).toBe(true)
      expect(statSync(d).isDirectory()).toBe(true)
    }

    // Explicitly verify Windows AppData/Roaming and AppData/Local creation regardless of host OS
    const winStyleDir = nextDir('dirs-win-appdata')
    const home = join(winStyleDir, '.aide', 'users', 'u--12345678', 'isolated-home')
    const winStyleCtx = {
      ...resolveProjectIsolationContext(winStyleDir, { isolated: true }),
      homeDir: home,
      appDataDir: join(home, 'AppData', 'Roaming'),
      localAppDataDir: join(home, 'AppData', 'Local')
    }
    ensureIsolationDirectories(winStyleCtx)
    expect(statSync(join(home, 'AppData', 'Roaming')).isDirectory()).toBe(true)
    expect(statSync(join(home, 'AppData', 'Local')).isDirectory()).toBe(true)
  })
})

describe('buildBaseIsolationEnv', () => {
  it('generates full win32 defense-in-depth env including HOMEDRIVE and HOMEPATH', () => {
    const ctx = resolveProjectIsolationContext('E:\\Projects\\MyApp', {
      isolated: true,
      platform: 'win32',
      userDir: 'E:\\Projects\\MyApp\\.aide\\users\\HOST.Allex--74fd1fce'
    })

    const env = buildBaseIsolationEnv(ctx, 'win32')
    expect(env).toEqual({
      USERPROFILE: ctx.homeDir,
      HOME: ctx.homeDir,
      HOMEDRIVE: 'E:',
      HOMEPATH: '\\Projects\\MyApp\\.aide\\users\\HOST.Allex--74fd1fce\\isolated-home',
      APPDATA: ctx.appDataDir,
      LOCALAPPDATA: ctx.localAppDataDir,
      XDG_DATA_HOME: ctx.xdgDataHome,
      XDG_CONFIG_HOME: ctx.xdgConfigHome,
      XDG_CACHE_HOME: ctx.xdgCacheHome,
      XDG_STATE_HOME: ctx.xdgStateHome,
      TMP: ctx.tmpDir,
      TEMP: ctx.tmpDir,
      TMPDIR: ctx.tmpDir
    })
    expect(`${env.HOMEDRIVE}${env.HOMEPATH}`).toBe(ctx.homeDir)

    // Handles Windows extended-length \\?\ prefix cleanly when extracting HOMEDRIVE/HOMEPATH
    const extendedEnv = buildBaseIsolationEnv(
      { ...ctx, homeDir: `\\\\?\\${ctx.homeDir}` },
      'win32'
    )
    expect(extendedEnv.HOMEDRIVE).toBe('E:')
    expect(extendedEnv.HOMEPATH).toBe('\\Projects\\MyApp\\.aide\\users\\HOST.Allex--74fd1fce\\isolated-home')
  })

  it('overrides HOMEDRIVE and HOMEPATH for UNC and extended UNC paths on win32, and omits them on linux', () => {
    const uncCtx = resolveProjectIsolationContext('\\\\server\\share\\repo', {
      isolated: true,
      platform: 'win32',
      userDir: '\\\\server\\share\\repo\\.aide\\users\\u--12345678'
    })
    const uncEnv = buildBaseIsolationEnv(uncCtx, 'win32')
    expect(uncEnv.USERPROFILE).toBe(uncCtx.homeDir)
    expect(uncEnv.HOMEDRIVE).toBe('')
    expect(uncEnv.HOMEPATH).toBe('\\\\server\\share\\repo\\.aide\\users\\u--12345678\\isolated-home')
    expect(`${uncEnv.HOMEDRIVE}${uncEnv.HOMEPATH}`).toBe(uncCtx.homeDir)

    const extUncEnv = buildBaseIsolationEnv(
      { ...uncCtx, homeDir: '\\\\?\\UNC\\server\\share\\repo\\.aide\\users\\u--12345678\\isolated-home' },
      'win32'
    )
    expect(extUncEnv.HOMEDRIVE).toBe('')
    expect(extUncEnv.HOMEPATH).toBe('\\\\server\\share\\repo\\.aide\\users\\u--12345678\\isolated-home')

    const linuxCtx = resolveProjectIsolationContext('/home/dev/repo', {
      isolated: true,
      platform: 'linux',
      userDir: '/home/dev/repo/.aide/users/dev--12345678'
    })
    const linuxEnv = buildBaseIsolationEnv(linuxCtx, 'linux')
    expect(linuxEnv).toEqual({
      USERPROFILE: linuxCtx.homeDir,
      HOME: linuxCtx.homeDir,
      APPDATA: linuxCtx.appDataDir,
      LOCALAPPDATA: linuxCtx.localAppDataDir,
      XDG_DATA_HOME: linuxCtx.xdgDataHome,
      XDG_CONFIG_HOME: linuxCtx.xdgConfigHome,
      XDG_CACHE_HOME: linuxCtx.xdgCacheHome,
      XDG_STATE_HOME: linuxCtx.xdgStateHome,
      TMP: linuxCtx.tmpDir,
      TEMP: linuxCtx.tmpDir,
      TMPDIR: linuxCtx.tmpDir
    })
    expect('HOMEDRIVE' in linuxEnv).toBe(false)
    expect('HOMEPATH' in linuxEnv).toBe(false)
  })
})

describe('ensureAideGitExclude', () => {
  it('adds .aide/ idempotently to a standard .git/info/exclude directory', () => {
    const repo = nextDir('git-std')
    const infoDir = join(repo, '.git', 'info')
    mkdirSync(infoDir, { recursive: true })
    const excludePath = join(infoDir, 'exclude')

    // Existing file without trailing newline and with a comment mentioning .aide/
    writeFileSync(excludePath, '# .aide/\n*.log', 'utf8')

    ensureAideGitExclude(repo)
    expect(readFileSync(excludePath, 'utf8')).toBe('# .aide/\n*.log\n.aide/\n')

    // Calling again is a strict no-op (no duplicate entry)
    ensureAideGitExclude(repo)
    expect(readFileSync(excludePath, 'utf8')).toBe('# .aide/\n*.log\n.aide/\n')
  })

  it('creates info/exclude when .git exists without an info directory', () => {
    const repo = nextDir('git-no-info')
    mkdirSync(join(repo, '.git'))

    ensureAideGitExclude(repo)
    expect(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')).toBe('.aide/\n')
  })

  it('recognizes existing /.aide/ at repo root and preserves CRLF line endings', () => {
    const repoRoot = nextDir('git-root-slash')
    const infoDir = join(repoRoot, '.git', 'info')
    mkdirSync(infoDir, { recursive: true })
    const excludePath = join(infoDir, 'exclude')
    writeFileSync(excludePath, '# rules\r\n/.aide/\r\n', 'utf8')

    ensureAideGitExclude(repoRoot)
    expect(readFileSync(excludePath, 'utf8')).toBe('# rules\r\n/.aide/\r\n')

    // In a subdirectory, /.aide/ only ignores the root, so .aide/ must still be appended (preserving CRLF)
    const subDir = join(repoRoot, 'packages', 'app')
    mkdirSync(subDir, { recursive: true })
    ensureAideGitExclude(subDir)
    expect(readFileSync(excludePath, 'utf8')).toBe('# rules\r\n/.aide/\r\n.aide/\r\n')
  })

  it('resolves a standalone .git file gitdir pointer (e.g. submodule or relative gitdir)', () => {
    const container = nextDir('git-file-pointer')
    const targetGitDir = join(container, 'modules', 'sub')
    const subRepo = join(container, 'sub')
    mkdirSync(targetGitDir, { recursive: true })
    mkdirSync(subRepo, { recursive: true })
    writeFileSync(join(subRepo, '.git'), 'gitdir: ../modules/sub\n', 'utf8')

    ensureAideGitExclude(subRepo)
    expect(readFileSync(join(targetGitDir, 'info', 'exclude'), 'utf8')).toBe('.aide/\n')

    // Idempotent on second call
    ensureAideGitExclude(subRepo)
    expect(readFileSync(join(targetGitDir, 'info', 'exclude'), 'utf8')).toBe('.aide/\n')
  })

  it('re-applies .aide/ when canceled by a later negation or broken by leading whitespace and stays idempotent', () => {
    const cases: Array<{ label: string; initialExclude: string }> = [
      { label: 'negated-slash', initialExclude: '.aide/\n!.aide/\n' },
      { label: 'negated-noslash', initialExclude: '.aide/\n!.aide\n' },
      { label: 'negated-wildcard', initialExclude: '.aide/\n!*\n' },
      { label: 'negated-bracket-dot', initialExclude: '.aide/\n![.]*\n' },
      { label: 'negated-bracket-complement', initialExclude: '.aide/\n![!a-z]*\n' },
      { label: 'negated-bracket-casefold', initialExclude: '.aide/\n!.[!A]*\n' },
      { label: 'negated-posix-class', initialExclude: '.aide/\n![[:punct:]]*\n' },
      { label: 'negated-escaped-dot', initialExclude: '.aide/\n!\\.aide/\n' },
      { label: 'leading-space', initialExclude: ' .aide/\n' },
      { label: 'trailing-tab', initialExclude: '.aide/\t\n' }
    ]

    for (const { label, initialExclude } of cases) {
      const repo = nextDir(`git-effective-${label}`)
      runIsolatedGit(['init', '-q', repo])
      mkdirSync(join(repo, '.aide'), { recursive: true })
      writeFileSync(join(repo, '.aide', 'secret.txt'), 'token', 'utf8')

      const excludePath = join(repo, '.git', 'info', 'exclude')
      writeFileSync(excludePath, initialExclude, 'utf8')

      // Confirm Git actually exposes .aide/ before ensureAideGitExclude runs
      const before = runIsolatedGit(['-C', repo, 'status', '--porcelain'])
      expect(before, `${label} before`).toContain('.aide/')

      ensureAideGitExclude(repo)
      const afterFirst = runIsolatedGit(['-C', repo, 'status', '--porcelain'])
      expect(afterFirst.trim(), `${label} after 1st call`).toBe('')

      // Repeated call must be strictly idempotent
      const excludeAfterFirst = readFileSync(excludePath, 'utf8')
      ensureAideGitExclude(repo)
      expect(readFileSync(excludePath, 'utf8'), `${label} after 2nd call`).toBe(excludeAfterFirst)
    }

    // Unrelated negations (including non-matching bracket classes) must not trigger duplicate appends
    const unrelatedRepo = nextDir('git-unrelated-negation')
    runIsolatedGit(['init', '-q', unrelatedRepo])
    mkdirSync(join(unrelatedRepo, '.aide'), { recursive: true })
    writeFileSync(join(unrelatedRepo, '.aide', 'secret.txt'), 'token', 'utf8')
    const unrelatedExclude = join(unrelatedRepo, '.git', 'info', 'exclude')
    const unrelatedContent = '.aide/\n!README.md\n![a-z]*\n'
    writeFileSync(unrelatedExclude, unrelatedContent, 'utf8')
    ensureAideGitExclude(unrelatedRepo)
    expect(readFileSync(unrelatedExclude, 'utf8')).toBe(unrelatedContent)
    expect(runIsolatedGit(['-C', unrelatedRepo, 'status', '--porcelain']).trim()).toBe('')
  })

  it('resolves real git worktree .git files via commondir so git actually ignores .aide/', () => {
    const container = nextDir('git-worktree')
    const mainRepo = join(container, 'main')
    const worktreeDir = join(container, 'wt')

    runIsolatedGit(['init', '-q', mainRepo])
    runIsolatedGit(['-C', mainRepo, 'commit', '--allow-empty', '-m', 'init', '-q'])
    runIsolatedGit(['-C', mainRepo, 'worktree', 'add', '-q', '-b', 'wt-branch', worktreeDir])

    // Create .aide/ inside the worktree — untracked before exclude
    mkdirSync(join(worktreeDir, '.aide'), { recursive: true })
    writeFileSync(join(worktreeDir, '.aide', 'project.json'), JSON.stringify({ isolated: true }), 'utf8')
    const statusBefore = runIsolatedGit(['-C', worktreeDir, 'status', '--porcelain'])
    expect(statusBefore).toContain('.aide/')

    // Apply exclude helper on the worktree
    ensureAideGitExclude(worktreeDir)

    const statusAfter = runIsolatedGit(['-C', worktreeDir, 'status', '--porcelain'])
    expect(statusAfter.trim()).toBe('')

    // Verify it wrote into the common git dir's info/exclude and is idempotent
    const commonExclude = join(mainRepo, '.git', 'info', 'exclude')
    const contentAfterFirst = readFileSync(commonExclude, 'utf8')
    expect(contentAfterFirst.split(/\r?\n/).filter(l => l.trim() === '.aide/')).toHaveLength(1)

    ensureAideGitExclude(worktreeDir)
    expect(readFileSync(commonExclude, 'utf8')).toBe(contentAfterFirst)
  })

  it('is a safe no-op for non-git directories and malformed .git files', () => {
    const plain = nextDir('no-git')
    ensureAideGitExclude(plain)
    expect(existsSync(join(plain, '.git'))).toBe(false)

    const broken = nextDir('broken-git')
    writeFileSync(join(broken, '.git'), 'not-a-gitdir-pointer\n', 'utf8')
    expect(() => ensureAideGitExclude(broken)).not.toThrow()

    const dangling = nextDir('dangling-git')
    writeFileSync(join(dangling, '.git'), 'gitdir: ./does-not-exist\n', 'utf8')
    expect(() => ensureAideGitExclude(dangling)).not.toThrow()
    expect(existsSync(join(dangling, 'does-not-exist'))).toBe(false)
  })
})

describe('redactProjectPathForDiagnostics', () => {
  it('returns the original path for standard projects', () => {
    expect(redactProjectPathForDiagnostics('E:\\Projects\\PublicRepo', false, 'win32')).toBe(
      'E:\\Projects\\PublicRepo'
    )
    expect(redactProjectPathForDiagnostics('/home/dev/public', false, 'linux')).toBe(
      '/home/dev/public'
    )
  })

  it('returns deterministic [isolated:<8-char-sha256>] for isolated projects without leaking the path', () => {
    const winRedacted = redactProjectPathForDiagnostics('E:\\Projects\\TopSecret', true, 'win32')
    expect(winRedacted).toMatch(/^\[isolated:[0-9a-f]{8}\]$/)
    expect(winRedacted).not.toContain('TopSecret')
    expect(winRedacted).not.toContain('Projects')

    // Case-insensitive and slash-normalized stability on win32
    expect(redactProjectPathForDiagnostics('e:/projects/topsecret/', true, 'win32')).toBe(winRedacted)

    // Distinct paths hash differently
    const otherWin = redactProjectPathForDiagnostics('E:\\Projects\\AnotherSecret', true, 'win32')
    expect(otherWin).toMatch(/^\[isolated:[0-9a-f]{8}\]$/)
    expect(otherWin).not.toBe(winRedacted)

    // Case-sensitive on linux
    const linuxLower = redactProjectPathForDiagnostics('/home/dev/secret', true, 'linux')
    const linuxUpper = redactProjectPathForDiagnostics('/home/dev/Secret', true, 'linux')
    expect(linuxLower).toMatch(/^\[isolated:[0-9a-f]{8}\]$/)
    expect(linuxUpper).toMatch(/^\[isolated:[0-9a-f]{8}\]$/)
    expect(linuxLower).not.toBe(linuxUpper)
    expect(redactProjectPathForDiagnostics('/home/dev/secret/', true, 'linux')).toBe(linuxLower)
  })
})

describe('buildCaseInsensitiveEnvUnsets & applyIsolationEnvOverrides', () => {
  it('marks canonical names and mixed-case inherited keys as undefined without touching unrelated keys', () => {
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      openai_api_key: 'sk-lower',
      OpenAI_Api_Key: 'sk-mixed',
      ANTHROPIC_API_KEY: 'sk-upper',
      UNRELATED_VAR: 'keep-me'
    }
    const unsets = buildCaseInsensitiveEnvUnsets(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CURSOR_API_KEY'], parentEnv)

    expect(Object.keys(unsets).sort()).toEqual([
      'ANTHROPIC_API_KEY',
      'CURSOR_API_KEY',
      'OPENAI_API_KEY',
      'OpenAI_Api_Key',
      'openai_api_key'
    ])
    for (const key of Object.keys(unsets)) {
      expect(unsets[key]).toBeUndefined()
    }
    expect(Object.prototype.hasOwnProperty.call(unsets, 'UNRELATED_VAR')).toBe(false)
  })

  it('strips mixed-case keys on unset and replaces mixed-case keys on set in applyIsolationEnvOverrides', () => {
    const target: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      anthropic_api_key: 'sk-ant',
      Cursor_Config_Dir: '/host/.cursor',
      KEEP_ME: 'ok'
    }
    applyIsolationEnvOverrides(target, {
      ANTHROPIC_API_KEY: undefined,
      CURSOR_CONFIG_DIR: '/isolated/.cursor'
    })

    expect(target.anthropic_api_key).toBeUndefined()
    expect(target.ANTHROPIC_API_KEY).toBeUndefined()
    expect(target.Cursor_Config_Dir).toBeUndefined()
    expect(target.CURSOR_CONFIG_DIR).toBe('/isolated/.cursor')
    expect(target.KEEP_ME).toBe('ok')
    expect(target.PATH).toBe('/usr/bin')
  })

  it('supports optional case-insensitive prefix matching in buildCaseInsensitiveEnvUnsets', () => {
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      devin_custom_flag: '1',
      DEVIN_API_KEY: 'secret',
      agy_token: 'tok',
      Gemini_Model: 'pro',
      amsc_token: 'amsc',
      KEEP_ME: 'yes'
    }
    const unsets = buildCaseInsensitiveEnvUnsets(
      ['AMSC_TOKEN', 'GOOGLE_GEMINI_BASE_URL'],
      parentEnv,
      ['DEVIN_', 'AGY_', 'GEMINI_']
    )

    expect(Object.keys(unsets).sort()).toEqual([
      'AMSC_TOKEN',
      'DEVIN_API_KEY',
      'GOOGLE_GEMINI_BASE_URL',
      'Gemini_Model',
      'agy_token',
      'amsc_token',
      'devin_custom_flag'
    ])
    for (const key of Object.keys(unsets)) {
      expect(unsets[key]).toBeUndefined()
    }
    expect(Object.prototype.hasOwnProperty.call(unsets, 'KEEP_ME')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(unsets, 'PATH')).toBe(false)
  })
})

describe('temporary marker detection and race-safe flag resolution', () => {
  it('identifies project.json.*.tmp names via isIsolationMarkerTempFile', () => {
    expect(isIsolationMarkerTempFile('project.json.1234.abcd1234.tmp')).toBe(true)
    expect(isIsolationMarkerTempFile('project.json.tmp')).toBe(true)
    expect(isIsolationMarkerTempFile('project.json')).toBe(false)
    expect(isIsolationMarkerTempFile('settings.json.1234.tmp')).toBe(false)
    expect(isIsolationMarkerTempFile('project.json.bak')).toBe(false)
  })

  it('distinguishes isolated, standard, empty-.aide mid-init, and in-flight tmp states', () => {
    const emptyAideDir = nextDir('marker-state-empty')
    mkdirSync(join(emptyAideDir, '.aide'), { recursive: true })
    expect(hasInFlightIsolationMarker(emptyAideDir)).toBe(false)
    expect(isAideMidInitialization(emptyAideDir)).toBe(true)
    expect(resolveProjectIsolationMarkerState(emptyAideDir)).toBe('standard')
    expect(resolveProjectIsolationMarkerState(emptyAideDir, { treatEmptyAideAsMidInit: true })).toBe('mid-init')

    const tmpMarkerDir = nextDir('marker-state-tmp')
    mkdirSync(join(tmpMarkerDir, '.aide'), { recursive: true })
    writeFileSync(join(tmpMarkerDir, '.aide', 'project.json.999.aabbccdd.tmp'), '{"isolated":true}\n', 'utf8')
    expect(hasInFlightIsolationMarker(tmpMarkerDir)).toBe(true)
    expect(isAideMidInitialization(tmpMarkerDir)).toBe(true)
    expect(resolveProjectIsolationMarkerState(tmpMarkerDir)).toBe('mid-init')
    expect(resolveProjectIsolationMarkerState(tmpMarkerDir, { treatEmptyAideAsMidInit: true })).toBe('mid-init')

    const isoDir = nextDir('marker-state-iso')
    writeProjectIsolationFlag(isoDir, true)
    expect(hasInFlightIsolationMarker(isoDir)).toBe(false)
    expect(isAideMidInitialization(isoDir)).toBe(false)
    expect(resolveProjectIsolationMarkerState(isoDir)).toBe('isolated')
    expect(resolveProjectIsolationMarkerState(isoDir, { treatEmptyAideAsMidInit: true })).toBe('isolated')

    const stdDir = nextDir('marker-state-std')
    mkdirSync(join(stdDir, '.aide', 'users'), { recursive: true })
    expect(resolveProjectIsolationMarkerState(stdDir)).toBe('standard')
    expect(resolveProjectIsolationMarkerState(stdDir, { treatEmptyAideAsMidInit: true })).toBe('standard')
  })

  it('enumerates pending markers before reading project.json so an atomic rename resolves as isolated without race', () => {
    const raceDir = nextDir('marker-state-race')
    const tmpMarker = join(raceDir, '.aide', 'project.json.42.deadbeef.tmp')
    const finalMarker = join(raceDir, '.aide', 'project.json')
    mkdirSync(join(raceDir, '.aide'), { recursive: true })
    writeFileSync(tmpMarker, '{"isolated":true}\n', 'utf8')

    const callOrder: string[] = []
    const state = resolveProjectIsolationMarkerState(raceDir, {
      hasInFlightMarker: (dir) => {
        callOrder.push('enumerate')
        const seen = hasInFlightIsolationMarker(dir)
        renameSync(tmpMarker, finalMarker)
        return seen
      },
      readIsolationFlag: (dir) => {
        callOrder.push('readFlag')
        return readProjectIsolationFlag(dir)
      }
    })

    expect(callOrder).toEqual(['enumerate', 'readFlag'])
    expect(state).toBe('isolated')
  })
})
