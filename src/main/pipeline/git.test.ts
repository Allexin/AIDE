import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { tmpdir } from 'os'
import { AIDE_RECORD_DIRS, NO_GIT_DIFF, aideRecordDirWithin, checkCommitCoverage, commitIndex, git, headSha, isAideRecordPath, parseNumstatPaths, parsePorcelain, stagedDiff, stagedRecordPaths, stagedRecordPathsInRepo, status, workingDiff, type FileChange } from './git'
import { resolveGitSetup, rootSetup, type GitSetup } from './gitConfig'
import { PLANS_DIR, isPlanPath } from './plan/planStore'
import { MEMORY_DIR } from '../../shared/pipelineMemory'
import { splitDiff } from './engine/inputs'

describe('parsePorcelain', () => {
  it('parses staged, unstaged, untracked and renamed entries', () => {
    const output = ['M  staged.ts', ' M unstaged.ts', 'MM both.ts', '?? new.ts', 'R  renamed.ts', 'old.ts', ' D gone.ts', ''].join('\0')
    expect(parsePorcelain(output)).toEqual([
      { path: 'staged.ts', kind: 'modified', staged: true, unstaged: false },
      { path: 'unstaged.ts', kind: 'modified', staged: false, unstaged: true },
      { path: 'both.ts', kind: 'modified', staged: true, unstaged: true },
      { path: 'new.ts', kind: 'untracked', staged: false, unstaged: true },
      { path: 'renamed.ts', kind: 'renamed', staged: true, unstaged: false },
      { path: 'gone.ts', kind: 'deleted', staged: false, unstaged: true }
    ])
  })
})

describe('parseNumstatPaths', () => {
  it('reads plain, binary and renamed entries', () => {
    expect(parseNumstatPaths(['1\t2\ta.ts', '-\t-\timg.png', '3\t0\t', 'old.ts', 'new.ts', ''].join('\0'))).toEqual(['a.ts', 'img.png', 'old.ts', 'new.ts'])
  })
})

describe('checkCommitCoverage', () => {
  const changes = parsePorcelain(['M  a.ts', '?? b.ts', 'MM c.ts', '?? build.log', ''].join('\0'))

  it('reports unstaged, partially staged and empty message', () => {
    const result = checkCommitCoverage(changes, '', [])
    expect(result.ok).toBe(false)
    expect(result.issues.join('\n')).toMatch(/message is empty/)
    expect(result.issues.join('\n')).toMatch(/b\.ts is untracked/)
    expect(result.issues.join('\n')).toMatch(/c\.ts is only partially staged/)
  })

  it('accepts when every change is staged or excluded', () => {
    const covered = parsePorcelain(['M  a.ts', 'A  b.ts', '?? build.log', ''].join('\0'))
    expect(checkCommitCoverage(covered, 'Add b', ['build.log'])).toMatchObject({ ok: true, staged: ['a.ts', 'b.ts'] })
  })

  it('flags an excluded file that is staged', () => {
    const result = checkCommitCoverage(parsePorcelain('A  b.ts\0'), 'msg', ['b.ts'])
    expect(result.issues.join('\n')).toMatch(/listed in "excluded" but is staged/)
  })

  it('requires something staged', () => {
    expect(checkCommitCoverage([], 'msg', []).issues).toEqual(['Nothing is staged.'])
  })
})

describe('git helpers on a real repository', () => {
  let repo = ''
  beforeAll(async () => {
    repo = mkdtempSync(join(tmpdir(), 'aide-git-'))
    await git(repo, ['init', '-q'])
    await git(repo, ['config', 'user.email', 'test@example.com'])
    await git(repo, ['config', 'user.name', 'Test'])
    await git(repo, ['config', 'commit.gpgsign', 'false'])
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    await git(repo, ['add', 'a.txt'])
    await git(repo, ['commit', '-q', '-m', 'init'])
  })
  afterAll(() => rmSync(repo, { recursive: true, force: true }))

  it('includes untracked files in the working diff without touching the index', async () => {
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
    writeFileSync(join(repo, 'new.txt'), 'fresh\n')
    const diff = await workingDiff(repo)
    expect(diff).toContain('+two')
    expect(diff).toContain('new.txt')
    expect(diff).toContain('+fresh')
    expect((await status(repo)).every((c) => !c.staged)).toBe(true)
  })

  it('commits exactly the index', async () => {
    await git(repo, ['add', 'a.txt'])
    expect(await stagedDiff(repo)).toContain('+two')
    const before = await headSha(repo)
    const result = await commitIndex(repo, 'Add line two\n\nBody.')
    expect(result.sha).not.toBe(before)
    expect(result.files).toEqual(['a.txt'])
    const left = await status(repo)
    expect(left).toEqual([{ path: 'new.txt', kind: 'untracked', staged: false, unstaged: true }])
  })

  it('leaves out files whose only change is line endings', async () => {
    await git(repo, ['config', 'core.autocrlf', 'false'])
    writeFileSync(join(repo, 'a.txt'), 'one\r\ntwo\r\n')
    expect((await git(repo, ['status', '--porcelain'])).stdout).toContain(' M a.txt')
    expect(await status(repo)).toEqual([{ path: 'new.txt', kind: 'untracked', staged: false, unstaged: true }])
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
  })

  it('shows a file moved without git mv as a rename, without touching the index', async () => {
    writeFileSync(join(repo, 'long.txt'), Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n')
    await git(repo, ['add', 'long.txt'])
    await git(repo, ['commit', '-q', '-m', 'long'])
    renameSync(join(repo, 'long.txt'), join(repo, 'moved.txt'))
    const diff = await workingDiff(repo)
    expect(diff).toContain('rename from long.txt')
    expect(diff).toContain('rename to moved.txt')
    expect(diff).toContain('+fresh') // other untracked files are still there
    expect((await git(repo, ['diff', '--cached', '--name-only'])).stdout).toBe('')
  })
})

async function initRepo(dir: string, files: Record<string, string>): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-q'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
  await git(dir, ['config', 'core.autocrlf', 'false'])
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'init'])
}

/**
 * The single-cwd reads as they were before git modes (docs/pipeline-git-modes-spec.md),
 * kept verbatim: root mode must produce exactly their output.
 */
const before = {
  NOT_PLANS: ['--', '.', `:(exclude)${PLANS_DIR}`],
  async gitOk(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
    const result = await git(cwd, args, undefined, env)
    if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`)
    return result.stdout
  },
  async status(cwd: string): Promise<FileChange[]> {
    const changes = parsePorcelain(await before.gitOk(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).filter((c) => !isPlanPath(c.path))
    if (!changes.some((c) => c.kind === 'modified')) return changes
    const real = new Set<string>()
    for (const args of [['diff', '--numstat', '-z', '--ignore-cr-at-eol'], ['diff', '--cached', '--numstat', '-z', '--ignore-cr-at-eol']]) {
      const result = await git(cwd, args)
      if (result.code !== 0) return changes
      for (const path of parseNumstatPaths(result.stdout)) real.add(path)
    }
    return changes.filter((c) => c.kind !== 'modified' || real.has(c.path))
  },
  async workingDiff(cwd: string): Promise<string> {
    const hasHead = (await headSha(cwd)) !== null
    const untracked = (await before.gitOk(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter((path) => path && !isPlanPath(path))
    if (hasHead && untracked.length) {
      const deleted = (await before.gitOk(cwd, ['ls-files', '--deleted', '-z'])).split('\0').filter(Boolean)
      if (deleted.length) {
        const diff = await before.renameAwareDiff(cwd, untracked).catch(() => null)
        if (diff !== null) return diff
      }
    }
    const tracked = hasHead ? await before.gitOk(cwd, ['diff', 'HEAD', '--no-color', ...before.NOT_PLANS]) : await before.gitOk(cwd, ['diff', '--cached', '--no-color', ...before.NOT_PLANS])
    const sections = [tracked.trimEnd()]
    for (const path of untracked) sections.push(await before.untrackedDiff(cwd, path))
    return sections.filter(Boolean).join('\n') + '\n'
  },
  async renameAwareDiff(cwd: string, untracked: string[]): Promise<string> {
    const big = untracked.filter((path) => { try { return statSync(join(cwd, path)).size > 256 * 1024 } catch { return false } })
    const index = resolve(cwd, (await before.gitOk(cwd, ['rev-parse', '--git-path', 'index'])).trim())
    const temp = join(tmpdir(), `aide-index-before-${Math.random().toString(36).slice(2)}`)
    try {
      if (existsSync(index)) copyFileSync(index, temp)
      const env = { ...process.env, GIT_INDEX_FILE: temp }
      await before.gitOk(cwd, ['add', '-A', '--', '.', ...big.map((path) => `:(exclude)${path}`)], env)
      const diff = await before.gitOk(cwd, ['diff', '--cached', '-M', '--no-color', 'HEAD', ...before.NOT_PLANS], env)
      const sections = [diff.trimEnd(), ...big.map((path) => before.bigFileStub(cwd, path))]
      return sections.filter(Boolean).join('\n') + '\n'
    } finally {
      rmSync(temp, { force: true })
    }
  },
  bigFileStub(cwd: string, path: string): string {
    let bytes = 0
    try { bytes = statSync(join(cwd, path)).size } catch { return '' }
    return `diff --git a/${path} b/${path}\nnew file mode 100644\n(new file, ${bytes} bytes — content omitted)`
  },
  async untrackedDiff(cwd: string, path: string): Promise<string> {
    let bytes = 0
    try { bytes = statSync(join(cwd, path)).size } catch { return '' }
    if (bytes > 256 * 1024) return before.bigFileStub(cwd, path)
    const result = await git(cwd, ['diff', '--no-color', '--no-index', '--', '/dev/null', path])
    return result.stdout.trimEnd()
  },
  stagedDiff(cwd: string): Promise<string> {
    return before.gitOk(cwd, ['diff', '--cached', '--no-color', ...before.NOT_PLANS])
  }
}

/** `run.changedFiles` as the runner formats it. */
const changedFiles = (changes: FileChange[]): string[] => changes.map((c) => `${c.path} (${c.kind}${c.staged ? ', staged' : ''})`)

describe('reads over a run git setup', () => {
  const base = mkdtempSync(join(tmpdir(), 'aide-git-modes-'))
  afterAll(() => rmSync(base, { recursive: true, force: true }))
  const long = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n'

  async function expectSameAsBefore(repo: string, setup: GitSetup): Promise<void> {
    expect(await workingDiff(setup)).toBe(await before.workingDiff(repo))
    expect(await stagedDiff(setup)).toBe(await before.stagedDiff(repo))
    expect(changedFiles(await status(setup))).toEqual(changedFiles(await before.status(repo)))
  }

  it('root mode (no git config, the root is a repo) is byte-identical to the reads before git modes', async () => {
    const repo = join(base, 'root')
    await initRepo(repo, { 'a.txt': 'one\n', 'src/b.ts': 'export const b = 1\n', 'long.txt': long, 'crlf.txt': 'x\ny\n', [`${PLANS_DIR}/p.json`]: '{}\n' })
    const setup = await resolveGitSetup(repo, undefined)
    expect(setup).toEqual(rootSetup(repo))
    await expectSameAsBefore(repo, setup) // clean tree
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
    writeFileSync(join(repo, 'src/b.ts'), 'export const b = 2\n')
    await git(repo, ['add', 'src/b.ts'])
    writeFileSync(join(repo, 'crlf.txt'), 'x\r\ny\r\n')
    writeFileSync(join(repo, 'new.txt'), 'fresh\n')
    writeFileSync(join(repo, 'big.bin'), 'x'.repeat(300 * 1024))
    writeFileSync(join(repo, PLANS_DIR, 'p.json'), '{"changed":true}\n')
    writeFileSync(join(repo, PLANS_DIR, 'q.json'), '{}\n')
    const plain = await workingDiff(setup)
    expect(plain).toContain('+two')
    expect(plain).toContain('content omitted')
    expect(plain).not.toContain(PLANS_DIR)
    await expectSameAsBefore(repo, setup)
    // A file moved without git mv takes the rename-aware path.
    renameSync(join(repo, 'long.txt'), join(repo, 'moved.txt'))
    expect(await workingDiff(setup)).toContain('rename to moved.txt')
    await expectSameAsBefore(repo, setup)
    // A project opened in a subfolder of its repo is root mode too.
    const sub = join(repo, 'src')
    expect(await resolveGitSetup(sub, undefined)).toEqual(rootSetup(sub))
    await expectSameAsBefore(sub, rootSetup(sub))
    // Before the first commit.
    const fresh = join(base, 'fresh')
    mkdirSync(fresh)
    await git(fresh, ['init', '-q'])
    writeFileSync(join(fresh, 'x.txt'), 'x\n')
    await expectSameAsBefore(fresh, await resolveGitSetup(fresh, undefined))
  })

  it('with git.repos, reads cover every repo with project-relative paths, in config order', async () => {
    const project = join(base, 'two')
    await initRepo(join(project, 'frontend'), { 'src/a.ts': 'a\n', 'long.txt': long })
    await initRepo(join(project, 'backend'), { 'main.go': 'package main\n' })
    writeFileSync(join(project, 'README.md'), 'not in any repo\n')
    const setup = await resolveGitSetup(project, { repos: { web: 'frontend', api: 'backend' } })
    expect(setup).toMatchObject({ mode: 'git', repos: [{ id: 'web', path: 'frontend' }, { id: 'api', path: 'backend' }], commits: true })

    writeFileSync(join(project, 'frontend/src/a.ts'), 'a\nb\n')
    writeFileSync(join(project, 'frontend/new.ts'), 'fresh\n')
    writeFileSync(join(project, 'backend/main.go'), 'package main\n\nfunc main() {}\n')
    await git(join(project, 'backend'), ['add', 'main.go'])
    writeFileSync(join(project, 'backend/big.bin'), 'x'.repeat(300 * 1024))

    expect(changedFiles(await status(setup))).toEqual(['frontend/src/a.ts (modified)', 'frontend/new.ts (untracked)', 'backend/main.go (modified, staged)', 'backend/big.bin (untracked)'])
    const diff = await workingDiff(setup)
    expect(splitDiff(diff).map((s) => s.path)).toEqual(['frontend/src/a.ts', 'frontend/new.ts', 'backend/main.go', 'backend/big.bin'])
    expect(diff).toContain('diff --git a/frontend/src/a.ts b/frontend/src/a.ts\n')
    expect(diff).toContain('+++ b/frontend/new.ts\n')
    expect(diff).toContain('diff --git a/backend/big.bin b/backend/big.bin\nnew file mode 100644\n(new file, 307200 bytes — content omitted)')
    expect(diff).not.toContain('README')
    expect(splitDiff(await stagedDiff(setup)).map((s) => s.path)).toEqual(['backend/main.go'])

    // A rename in a subfolder repo names project-relative paths, so inputs split and filter it.
    renameSync(join(project, 'frontend/long.txt'), join(project, 'frontend/moved.txt'))
    const renamed = await workingDiff(setup)
    expect(renamed).toContain('rename from frontend/long.txt\nrename to frontend/moved.txt')
    expect(splitDiff(renamed).map((s) => s.path)).toContain('frontend/moved.txt')
    expect((await git(join(project, 'frontend'), ['diff', '--cached', '--name-only'])).stdout).toBe('')
  })

  it('a repo inside another repo of the setup is reported once, by the inner repo', async () => {
    const project = join(base, 'nested')
    await initRepo(project, { 'root.txt': 'r\n' })
    await initRepo(join(project, 'frontend'), { 'a.ts': 'a\n' })
    const setup = await resolveGitSetup(project, { repos: { main: '.', web: 'frontend' } })
    writeFileSync(join(project, 'root.txt'), 'r\n2\n')
    writeFileSync(join(project, 'frontend/a.ts'), 'a\n2\n')
    writeFileSync(join(project, 'frontend/b.ts'), 'b\n')
    expect(changedFiles(await status(setup))).toEqual(['root.txt (modified)', 'frontend/a.ts (modified)', 'frontend/b.ts (untracked)'])
    expect(splitDiff(await workingDiff(setup)).map((s) => s.path)).toEqual(['root.txt', 'frontend/a.ts', 'frontend/b.ts'])
  })

  it('with a repo id, status and the staged diff are that repo\'s; the outer repo still leaves the inner one out', async () => {
    const project = join(base, 'one-of-many')
    await initRepo(project, { 'root.txt': 'r\n' })
    await initRepo(join(project, 'frontend'), { 'a.ts': 'a\n' })
    const setup = await resolveGitSetup(project, { repos: { main: '.', web: 'frontend' } })
    writeFileSync(join(project, 'root.txt'), 'r\n2\n')
    await git(project, ['add', 'root.txt'])
    writeFileSync(join(project, 'frontend/a.ts'), 'a\n2\n')
    await git(join(project, 'frontend'), ['add', 'a.ts'])
    writeFileSync(join(project, 'frontend/b.ts'), 'b\n')
    expect(changedFiles(await status(setup, 'main'))).toEqual(['root.txt (modified, staged)'])
    expect(changedFiles(await status(setup, 'web'))).toEqual(['frontend/a.ts (modified, staged)', 'frontend/b.ts (untracked)'])
    expect(splitDiff(await stagedDiff(setup, 'main')).map((s) => s.path)).toEqual(['root.txt'])
    expect(splitDiff(await stagedDiff(setup, 'web')).map((s) => s.path)).toEqual(['frontend/a.ts'])
    expect(await status(setup, 'unknown')).toEqual([])
  })

  it('no-git mode reads give a note and no changes', async () => {
    const none: GitSetup = { mode: 'none' }
    expect(await workingDiff(none)).toBe(NO_GIT_DIFF)
    expect(await stagedDiff(none)).toBe('')
    expect(await status(none)).toEqual([])
    expect(await stagedRecordPaths(none)).toEqual([])
  })
})

describe('AIDE record path helpers and staged record commit guard (§1.2)', () => {
  const base = mkdtempSync(join(tmpdir(), 'aide-record-guard-'))
  afterAll(() => rmSync(base, { recursive: true, force: true }))

  it('matches AIDE_RECORD_DIRS paths consistently across separators and prefixes', () => {
    expect(AIDE_RECORD_DIRS).toContain(PLANS_DIR)
    expect(AIDE_RECORD_DIRS).toContain(MEMORY_DIR)
    expect(isAideRecordPath('aide/plans/p.json')).toBe(true)
    expect(isAideRecordPath('aide/memory/lessons.json')).toBe(true)
    expect(isAideRecordPath('aide\\memory\\lessons.json')).toBe(true)
    expect(isAideRecordPath('./aide/memory/lessons.json')).toBe(true)
    expect(isAideRecordPath('aide/memory')).toBe(true)
    expect(isAideRecordPath('aide/memory/')).toBe(true)
    expect(isAideRecordPath('aide/memory-old/lessons.json')).toBe(false)
    expect(isAideRecordPath('frontend/aide/memory/lessons.json')).toBe(false)
    expect(isAideRecordPath('aide\\plans\\sub\\p.json')).toBe(true)
    expect(isAideRecordPath('./aide/plans/p.json')).toBe(true)
    expect(isAideRecordPath('aide/plans')).toBe(true)
    expect(isAideRecordPath('aide/plans/')).toBe(true)
    expect(isAideRecordPath('aide/plans-old/p.json')).toBe(false)
    expect(isAideRecordPath('aide/config.json')).toBe(false)
    expect(isAideRecordPath('frontend/aide/plans/p.json')).toBe(false)

    expect(aideRecordDirWithin('aide/plans', '')).toBe('aide/plans')
    expect(aideRecordDirWithin('aide/plans', 'aide/')).toBe('plans')
    expect(aideRecordDirWithin('aide/plans', 'aide/plans/')).toBe('.')
    expect(aideRecordDirWithin('aide/plans', 'aide/plans/sub/')).toBe('.')
    expect(aideRecordDirWithin('aide/plans', 'frontend/')).toBeNull()
    expect(aideRecordDirWithin('aide/plans', 'aide-extra/')).toBeNull()
    expect(aideRecordDirWithin('aide/memory', '')).toBe('aide/memory')
    expect(aideRecordDirWithin('aide/memory', 'aide/')).toBe('memory')
    expect(aideRecordDirWithin('aide/memory', 'aide/memory/')).toBe('.')
    expect(aideRecordDirWithin('aide/memory', 'frontend/')).toBeNull()
  })

  it('detects staged plan files in a root repo and refuses commitIndex without modifying the index', async () => {
    const repo = join(base, 'root-guard')
    await initRepo(repo, { 'a.txt': 'one\n', [`${PLANS_DIR}/p.json`]: '{"v":1}\n' })
    const setup = rootSetup(repo)
    writeFileSync(join(repo, 'a.txt'), 'two\n')
    writeFileSync(join(repo, PLANS_DIR, 'p.json'), '{"v":2}\n')
    writeFileSync(join(repo, PLANS_DIR, 'new.json'), '{"new":true}\n')

    // Unstaged record edits are not reported as staged records.
    expect(await stagedRecordPaths(setup)).toEqual([])
    expect(await stagedRecordPathsInRepo(repo)).toEqual([])

    // Staging everything (`git add -A`) puts plan files in the real index while status/stagedDiff hide them.
    await git(repo, ['add', '-A'])
    expect((await status(setup)).map((c) => c.path)).toEqual(['a.txt'])
    expect(await stagedDiff(setup)).not.toContain('aide/plans')
    expect((await stagedRecordPaths(setup)).sort()).toEqual(['aide/plans/new.json', 'aide/plans/p.json'])
    expect((await stagedRecordPaths(setup, 'root')).sort()).toEqual(['aide/plans/new.json', 'aide/plans/p.json'])

    // Defensive guard in commitIndex rejects without committing and without unstaging anything.
    const headBefore = await headSha(repo)
    await expect(commitIndex(repo, 'Should not commit')).rejects.toThrow(/Refusing to commit staged AIDE record file\(s\).*aide\/plans\/p\.json/)
    expect(await headSha(repo)).toBe(headBefore)
    const stillStaged = (await git(repo, ['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean).sort()
    expect(stillStaged).toEqual(['a.txt', 'aide/plans/new.json', 'aide/plans/p.json'])

    // After unstaging the plan files, commitIndex succeeds with only a.txt.
    await git(repo, ['reset', 'HEAD', '--', 'aide/plans/p.json', 'aide/plans/new.json'])
    expect(await stagedRecordPaths(setup)).toEqual([])
    const made = await commitIndex(repo, 'Commit a.txt only')
    expect(made.files).toEqual(['a.txt'])
    expect(made.sha).not.toBe(headBefore)
  })

  it('handles prefixed multi-repo setups (aide/, aide/plans/, frontend/) and nested repos consistently', async () => {
    const project = join(base, 'prefixed')
    await initRepo(join(project, 'aide'), { 'config.json': '{}\n', 'plans/p.json': '{"v":1}\n' })
    await initRepo(join(project, 'frontend'), { 'src/a.ts': 'a\n', 'aide/plans/local.json': '{}\n' })
    const setup = await resolveGitSetup(project, { repos: { meta: 'aide', web: 'frontend' } })

    writeFileSync(join(project, 'aide/config.json'), '{"v":2}\n')
    writeFileSync(join(project, 'aide/plans/p.json'), '{"v":2}\n')
    writeFileSync(join(project, 'frontend/src/a.ts'), 'b\n')
    writeFileSync(join(project, 'frontend/aide/plans/local.json'), '{"changed":true}\n')
    await git(join(project, 'aide'), ['add', '-A'])
    await git(join(project, 'frontend'), ['add', '-A'])

    // In `aide` repo, `plans/p.json` maps to project-relative `aide/plans/p.json` and is excluded from status/diffs.
    expect((await status(setup, 'meta')).map((c) => c.path)).toEqual(['aide/config.json'])
    expect(await workingDiff(setup)).not.toContain('aide/plans/p.json')
    expect(await stagedDiff(setup, 'meta')).not.toContain('aide/plans/p.json')
    expect(await stagedRecordPaths(setup, 'meta')).toEqual(['aide/plans/p.json'])
    expect(await stagedRecordPathsInRepo(join(project, 'aide'), 'aide/')).toEqual(['aide/plans/p.json'])

    // `frontend/aide/plans/local.json` is NOT under project-root `aide/plans/`.
    expect(await stagedRecordPaths(setup, 'web')).toEqual([])
    expect(await stagedRecordPaths(setup)).toEqual(['aide/plans/p.json'])

    // Defensive guard in commitIndex with prefix rejects without touching the index.
    const metaHead = await headSha(join(project, 'aide'))
    await expect(commitIndex(join(project, 'aide'), 'Commit meta', { prefix: 'aide/' })).rejects.toThrow('aide/plans/p.json')
    expect(await headSha(join(project, 'aide'))).toBe(metaHead)
    expect((await git(join(project, 'aide'), ['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean).sort()).toEqual(['config.json', 'plans/p.json'])

    // A repo rooted directly at `aide/plans` also reports project-relative staged records and excludes everything from diffs/status.
    const plansProject = join(base, 'plans-repo')
    await initRepo(join(plansProject, 'aide/plans'), { 'p.json': '{"v":1}\n' })
    const plansSetup = await resolveGitSetup(plansProject, { repos: { plans: 'aide/plans' } })
    writeFileSync(join(plansProject, 'aide/plans/p.json'), '{"v":2}\n')
    await git(join(plansProject, 'aide/plans'), ['add', '-A'])
    expect(await status(plansSetup, 'plans')).toEqual([])
    expect(await workingDiff(plansSetup)).toBe('\n')
    expect(await stagedDiff(plansSetup, 'plans')).toBe('')
    expect(await stagedRecordPaths(plansSetup, 'plans')).toEqual(['aide/plans/p.json'])
    await expect(commitIndex(join(plansProject, 'aide/plans'), 'Commit plans', { prefix: 'aide/plans/' })).rejects.toThrow('aide/plans/p.json')

    // Nested repos: outer root repo + inner `frontend` repo, plan staged in outer repo only.
    const nested = join(base, 'nested-guard')
    await initRepo(nested, { 'root.txt': 'r\n', [`${PLANS_DIR}/p.json`]: '{"v":1}\n' })
    await initRepo(join(nested, 'frontend'), { 'a.ts': 'a\n' })
    const nestedSetup = await resolveGitSetup(nested, { repos: { main: '.', web: 'frontend' } })
    writeFileSync(join(nested, PLANS_DIR, 'p.json'), '{"v":2}\n')
    await git(nested, ['add', `${PLANS_DIR}/p.json`])
    expect(await stagedRecordPaths(nestedSetup, 'main')).toEqual(['aide/plans/p.json'])
    expect(await stagedRecordPaths(nestedSetup, 'web')).toEqual([])
    expect(await stagedRecordPaths(nestedSetup)).toEqual(['aide/plans/p.json'])
  })

  it('catches staged renames out of aide/plans/ in both stagedRecordPaths and commitIndex without modifying the index', async () => {
    const repo = join(base, 'rename-guard')
    await initRepo(repo, { 'a.txt': 'one\n', [`${PLANS_DIR}/p.json`]: '{"id":"p","tasks":[{"id":"t1","title":"task"}]}\n' })
    await git(repo, ['config', 'diff.renames', 'true'])
    const setup = rootSetup(repo)
    mkdirSync(join(repo, 'archive'), { recursive: true })
    await git(repo, ['mv', `${PLANS_DIR}/p.json`, 'archive/p.json'])

    // Confirm rename detection reports only the destination, not aide/plans/p.json.
    expect((await git(repo, ['diff', '--cached', '--name-only'])).stdout.trim()).toBe('archive/p.json')

    // Both guards must still catch the staged record deletion/rename.
    expect(await stagedRecordPaths(setup)).toEqual(['aide/plans/p.json'])
    expect(await stagedRecordPathsInRepo(repo)).toEqual(['aide/plans/p.json'])
    const headBefore = await headSha(repo)
    await expect(commitIndex(repo, 'Move plan out')).rejects.toThrow('aide/plans/p.json')
    expect(await headSha(repo)).toBe(headBefore)
    // Index must remain untouched (rename still staged).
    expect((await git(repo, ['diff', '--cached', '--name-status'])).stdout.trim()).toMatch(/^R\d+\taide\/plans\/p\.json\tarchive\/p\.json$/)
  })

  it('catches staged record files and keeps commit coverage clean when a root-mode project is opened in a subdirectory of a larger Git worktree', async () => {
    const worktree = join(base, 'monorepo')
    await initRepo(worktree, {
      'other.txt': 'root\n',
      'packages/app/src/a.ts': 'export const a = 1\n',
      [`packages/app/${PLANS_DIR}/p.json`]: '{"v":1,"title":"sub-project plan"}\n'
    })
    await git(worktree, ['config', 'diff.renames', 'true'])
    const sub = join(worktree, 'packages', 'app')
    const setup = await resolveGitSetup(sub, undefined)
    expect(setup).toEqual(rootSetup(sub))

    writeFileSync(join(sub, 'src', 'a.ts'), 'export const a = 2\n')
    writeFileSync(join(sub, PLANS_DIR, 'p.json'), '{"v":2,"title":"sub-project plan"}\n')
    await git(worktree, ['add', '-A'])
    writeFileSync(join(sub, PLANS_DIR, 'new.json'), '{"new":true}\n')

    // Git's raw index path is worktree-relative (`packages/app/aide/plans/p.json`),
    // but both guards and status() normalize relative to the opened project (`aide/plans/p.json`).
    expect((await status(setup)).map((c) => c.path)).toEqual(['packages/app/src/a.ts'])
    expect(await stagedRecordPaths(setup)).toEqual(['aide/plans/p.json'])
    expect(await stagedRecordPathsInRepo(sub)).toEqual(['aide/plans/p.json'])
    const headBefore = await headSha(sub)
    await expect(commitIndex(sub, 'Subdir commit')).rejects.toThrow('aide/plans/p.json')
    expect(await headSha(sub)).toBe(headBefore)
    expect((await git(worktree, ['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean).sort()).toEqual([
      'packages/app/aide/plans/p.json',
      'packages/app/src/a.ts'
    ])

    // Unstaging from the project subdirectory leaves plan edits out of status() so commit coverage passes.
    await git(sub, ['reset', 'HEAD', '--', 'aide/plans/p.json'])
    expect(await stagedRecordPaths(setup)).toEqual([])
    const afterUnstage = await status(setup)
    expect(afterUnstage).toEqual([{ path: 'packages/app/src/a.ts', kind: 'modified', staged: true, unstaged: false }])
    expect(checkCommitCoverage(afterUnstage, 'Commit app change only', [])).toEqual({
      ok: true,
      issues: [],
      staged: ['packages/app/src/a.ts']
    })
    const made = await commitIndex(sub, 'Commit app change only')
    expect(made.sha).not.toBe(headBefore)
    expect(made.files).toEqual(['packages/app/src/a.ts'])

    // Also catch a staged rename moving packages/app/aide/plans/p.json out to the parent worktree root.
    mkdirSync(join(worktree, 'archive'), { recursive: true })
    await git(worktree, ['mv', `packages/app/${PLANS_DIR}/p.json`, 'archive/p.json'])
    expect(await stagedRecordPaths(setup)).toEqual(['aide/plans/p.json'])
    await expect(commitIndex(sub, 'Move plan out of subdir project')).rejects.toThrow('aide/plans/p.json')
  })

  it('catches a staged worktree-root aide/plans/p.json alongside a subproject source change without unstaging anything', async () => {
    const worktree = join(base, 'monorepo-root-plan')
    await initRepo(worktree, {
      [`${PLANS_DIR}/p.json`]: '{"v":1,"scope":"worktree-root"}\n',
      'packages/app/src/a.ts': 'export const a = 1\n'
    })
    const sub = join(worktree, 'packages', 'app')
    const setup = await resolveGitSetup(sub, undefined)
    expect(setup).toEqual(rootSetup(sub))

    writeFileSync(join(worktree, PLANS_DIR, 'p.json'), '{"v":2,"scope":"worktree-root"}\n')
    writeFileSync(join(sub, 'src', 'a.ts'), 'export const a = 2\n')
    await git(worktree, ['add', '-A'])

    // status() hides the worktree-root record, while stagedRecordPaths and commitIndex both catch it as project-relative `../../aide/plans/p.json`.
    expect((await status(setup)).map((c) => c.path)).toEqual(['packages/app/src/a.ts'])
    expect(await stagedRecordPaths(setup)).toEqual(['../../aide/plans/p.json'])
    expect(await stagedRecordPathsInRepo(sub)).toEqual(['../../aide/plans/p.json'])
    const headBefore = await headSha(sub)
    await expect(commitIndex(sub, 'Subdir commit with root plan')).rejects.toThrow('../../aide/plans/p.json')
    expect(await headSha(sub)).toBe(headBefore)
    // Defensive guard must leave the index completely untouched.
    expect((await git(worktree, ['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean).sort()).toEqual([
      'aide/plans/p.json',
      'packages/app/src/a.ts'
    ])

    // Unstaging via the project-relative path from the subdirectory clears the guard and passes commit coverage.
    await git(sub, ['reset', 'HEAD', '--', '../../aide/plans/p.json'])
    expect(await stagedRecordPaths(setup)).toEqual([])
    const afterUnstage = await status(setup)
    expect(afterUnstage).toEqual([{ path: 'packages/app/src/a.ts', kind: 'modified', staged: true, unstaged: false }])
    expect(checkCommitCoverage(afterUnstage, 'Subdir change only', [])).toEqual({
      ok: true,
      issues: [],
      staged: ['packages/app/src/a.ts']
    })
    const made = await commitIndex(sub, 'Subdir change only')
    expect(made.sha).not.toBe(headBefore)
    expect(made.files).toEqual(['packages/app/src/a.ts'])
  })

  it('still catches worktree-root records and preserves status/commit files when git diff.relative=true is configured', async () => {
    const worktree = join(base, 'monorepo-diff-relative')
    await initRepo(worktree, {
      [`${PLANS_DIR}/p.json`]: '{"v":1,"scope":"worktree-root"}\n',
      'packages/app/src/a.ts': 'export const a = 1\n'
    })
    await git(worktree, ['config', 'diff.relative', 'true'])
    const sub = join(worktree, 'packages', 'app')
    const setup = await resolveGitSetup(sub, undefined)
    expect(setup).toEqual(rootSetup(sub))

    writeFileSync(join(worktree, PLANS_DIR, 'p.json'), '{"v":2,"scope":"worktree-root"}\n')
    writeFileSync(join(sub, 'src', 'a.ts'), 'export const a = 2\n')
    await git(worktree, ['add', '-A'])

    // Confirm plain `git diff --cached --name-only` from `sub` hides the worktree-root plan under diff.relative=true.
    expect((await git(sub, ['diff', '--cached', '--name-only'])).stdout.trim()).toBe('src/a.ts')

    // status() must keep packages/app/src/a.ts (numstat uses --no-relative) while hiding the worktree-root plan.
    expect(await status(setup)).toEqual([{ path: 'packages/app/src/a.ts', kind: 'modified', staged: true, unstaged: false }])
    // Both guards must still catch the staged worktree-root record without touching the index.
    expect(await stagedRecordPaths(setup)).toEqual(['../../aide/plans/p.json'])
    expect(await stagedRecordPathsInRepo(sub)).toEqual(['../../aide/plans/p.json'])
    const headBefore = await headSha(sub)
    await expect(commitIndex(sub, 'Subdir commit under diff.relative=true')).rejects.toThrow('../../aide/plans/p.json')
    expect(await headSha(sub)).toBe(headBefore)
    expect((await git(worktree, ['diff', '--cached', '--no-relative', '--name-only', '-z'])).stdout.split('\0').filter(Boolean).sort()).toEqual([
      'aide/plans/p.json',
      'packages/app/src/a.ts'
    ])

    // After unstaging the worktree-root plan, commit coverage passes and commitIndex reports worktree-relative files.
    await git(sub, ['reset', 'HEAD', '--', '../../aide/plans/p.json'])
    expect(await stagedRecordPaths(setup)).toEqual([])
    const afterUnstage = await status(setup)
    expect(checkCommitCoverage(afterUnstage, 'Commit under diff.relative=true', [])).toEqual({
      ok: true,
      issues: [],
      staged: ['packages/app/src/a.ts']
    })
    const made = await commitIndex(sub, 'Commit under diff.relative=true')
    expect(made.sha).not.toBe(headBefore)
    expect(made.files).toEqual(['packages/app/src/a.ts'])
  })

  it('excludes aide/memory/ from diffs/status/coverage and guards against staging across root, multi-repo, and diff.relative=true', async () => {
    // Root repo
    const repo = join(base, 'memory-root')
    await initRepo(repo, { 'a.txt': 'one\n', [`${MEMORY_DIR}/lessons.json`]: '{"version":1,"lessons":[]}\n' })
    const setup = rootSetup(repo)
    writeFileSync(join(repo, 'a.txt'), 'two\n')
    writeFileSync(join(repo, MEMORY_DIR, 'lessons.json'), '{"version":1,"lessons":[{"id":"x"}]}\n')
    await git(repo, ['add', '-A'])

    expect((await status(setup)).map((c) => c.path)).toEqual(['a.txt'])
    expect(await workingDiff(setup)).not.toContain('aide/memory')
    expect(await stagedDiff(setup)).not.toContain('aide/memory')
    expect(await stagedRecordPaths(setup)).toEqual(['aide/memory/lessons.json'])
    const headBefore = await headSha(repo)
    await expect(commitIndex(repo, 'Should reject staged memory')).rejects.toThrow('aide/memory/lessons.json')
    expect(await headSha(repo)).toBe(headBefore)
    // Index remains untouched until explicitly unstaged.
    expect((await git(repo, ['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean).sort()).toEqual([
      'a.txt',
      'aide/memory/lessons.json'
    ])
    await git(repo, ['reset', 'HEAD', '--', 'aide/memory/lessons.json'])
    expect(await stagedRecordPaths(setup)).toEqual([])
    expect((await commitIndex(repo, 'Commit a.txt only')).files).toEqual(['a.txt'])

    // Multi-repo (`aide/` + `frontend/`)
    const multi = join(base, 'memory-multi')
    await initRepo(join(multi, 'aide'), { 'config.json': '{}\n', 'memory/lessons.json': '{"version":1,"lessons":[]}\n' })
    await initRepo(join(multi, 'frontend'), { 'src/a.ts': 'a\n', 'aide/memory/local.json': '{}\n' })
    const multiSetup = await resolveGitSetup(multi, { repos: { meta: 'aide', web: 'frontend' } })
    writeFileSync(join(multi, 'aide/config.json'), '{"v":2}\n')
    writeFileSync(join(multi, 'aide/memory/lessons.json'), '{"version":1,"lessons":[{"id":"m"}]}\n')
    writeFileSync(join(multi, 'frontend/aide/memory/local.json'), '{"v":2}\n')
    await git(join(multi, 'aide'), ['add', '-A'])
    await git(join(multi, 'frontend'), ['add', '-A'])
    expect((await status(multiSetup, 'meta')).map((c) => c.path)).toEqual(['aide/config.json'])
    expect(await stagedRecordPaths(multiSetup, 'meta')).toEqual(['aide/memory/lessons.json'])
    expect(await stagedRecordPaths(multiSetup, 'web')).toEqual([])
    await expect(commitIndex(join(multi, 'aide'), 'Should reject meta memory', { prefix: 'aide/' })).rejects.toThrow('aide/memory/lessons.json')

    // Subdirectory worktree with diff.relative=true and worktree-root aide/memory/lessons.json
    const worktree = join(base, 'memory-diff-relative')
    await initRepo(worktree, {
      [`${MEMORY_DIR}/lessons.json`]: '{"version":1,"lessons":[]}\n',
      'packages/app/src/a.ts': 'export const a = 1\n'
    })
    await git(worktree, ['config', 'diff.relative', 'true'])
    const sub = join(worktree, 'packages', 'app')
    const subSetup = await resolveGitSetup(sub, undefined)
    writeFileSync(join(worktree, MEMORY_DIR, 'lessons.json'), '{"version":1,"lessons":[{"id":"root"}]}\n')
    writeFileSync(join(sub, 'src', 'a.ts'), 'export const a = 2\n')
    await git(worktree, ['add', '-A'])
    expect(await status(subSetup)).toEqual([{ path: 'packages/app/src/a.ts', kind: 'modified', staged: true, unstaged: false }])
    expect(await stagedRecordPaths(subSetup)).toEqual(['../../aide/memory/lessons.json'])
    await expect(commitIndex(sub, 'Should reject worktree-root memory')).rejects.toThrow('../../aide/memory/lessons.json')
  })
})
