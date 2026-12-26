import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { parse as parseYaml } from 'yaml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findChecksum, installAssetName } from './installer'

interface ReleaseAssetStub {
  id?: number
  name: string
  state: string
  size?: number
  digest?: string | null
}

interface ReleaseStub {
  draft: boolean
  assets: ReleaseAssetStub[]
}

interface ReleaseModule {
  hasValidReleaseNotes: (notes: string, version: string) => boolean
  resolveTargetPlatform: (argv: string[], hostPlatform?: string) => 'win' | 'linux'
  getPlatformConfig: (
    targetPlatform: string,
    version: string
  ) => { platform: string; packCommand: string; packLabel: string; assets: string[]; aliases: [string, string][] }
  resolveAgyExecutable: (
    platform?: string,
    env?: Record<string, string>,
    exists?: (p: string) => boolean
  ) => string
  formatAgyInstallHint: (platform?: string) => string
  parseChecksums: (text: string) => Map<string, string>
  findConflictingChecksumNames: (text: string | null) => Set<string>
  classifyHeadTag: (opts: {
    headSha: string | null
    headSubject: string
    tagName: string
    tagCommitSha: string | null
    isTagAncestorOfHead: boolean
  }) => { status: 'none' | 'match' | 'ancestor' | 'conflict'; message?: string }
  resolveReleaseAction: (opts: {
    tagState: { status: 'none' | 'match' | 'ancestor' | 'conflict'; message?: string }
    isCompleteForPlatform: boolean
    isLinuxComplete?: boolean
    onBranch: boolean
    headTag: string
    targetPlatform: string
  }) => { action: 'error' | 'resume' | 'noop' | 'new'; message?: string }
  resolveFullReleasePlan: (opts: {
    tagState: { status: 'none' | 'match' | 'ancestor' | 'conflict'; message?: string }
    isCompleteForAll: boolean
    hasAllLocalAssets: boolean
    onBranch: boolean
    headTag: string
  }) => { action: 'error' | 'noop' | 'resume-publish' | 'build-and-publish'; message?: string }
  verifiedRemoteChecksumNames: (
    release: ReleaseStub | null,
    version: string,
    remoteChecksumsText: string | null
  ) => Set<string>
  buildReleaseChecksums: (opts: {
    existingRelease: ReleaseStub | null
    version: string
    existingTexts: string[]
    remoteChecksumsText: string | null
    newEntries: Array<{ name: string; sha256: string }>
    hashRemoteAsset: (asset: ReleaseAssetStub) => Promise<string>
  }) => Promise<string>
  mergeChecksums: (
    existingTexts: string[],
    newEntries: Array<{ name: string; sha256: string }>,
    version?: string
  ) => string
  isPlatformReleaseComplete: (
    release: ReleaseStub | null,
    expectedAssets: string[],
    remoteChecksumsText: string | null
  ) => boolean
  recoverMissingRemoteChecksums: (
    release: ReleaseStub | null,
    version: string,
    coveredNames: Iterable<string>,
    hashRemoteAsset: (asset: ReleaseAssetStub) => Promise<string>
  ) => Promise<Array<{ name: string; sha256: string }>>
  sha256File: (filePath: string) => Promise<string>
  isOnlyVersionFilesDirty: (statusOutput: string) => boolean
  ensureCleanWorkingTree: (
    message: string,
    git?: {
      capture: (args: string[]) => string
      restore?: () => void
    }
  ) => boolean
  restoreVersionFilesFromHead: (root?: string) => void
}

interface GithubReleaseModule {
  assetContentType: (assetName: string) => string
  parseAssetSha256Digest: (asset: ReleaseAssetStub | null | undefined) => string | null
  canReuseUploadedAsset: (
    asset: ReleaseAssetStub | null | undefined,
    opts: { size: number; sha256: string | null; forceReplace?: boolean }
  ) => boolean
}

const ROOT = resolve(__dirname, '..', '..', '..')
const RELEASE_URL = pathToFileURL(join(ROOT, 'scripts', 'release.mjs')).href
const GITHUB_RELEASE_URL = pathToFileURL(join(ROOT, 'scripts', 'github-release.mjs')).href

let releaseMod: ReleaseModule
let githubMod: GithubReleaseModule

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

beforeAll(async () => {
  releaseMod = (await import(/* @vite-ignore */ RELEASE_URL)) as ReleaseModule
  githubMod = (await import(/* @vite-ignore */ GITHUB_RELEASE_URL)) as GithubReleaseModule
})

describe('scripts/release.mjs cross-platform support', () => {
  it('requires a matching version, changelog and valid date in release notes', () => {
    const notes = 'AIDE Stable Release 0.1.503\n\n## Fixes\n\n- Fix packaging.\n\nAIDE Release Date 2026-12-02'
    expect(releaseMod.hasValidReleaseNotes(notes, '0.1.503')).toBe(true)
    expect(releaseMod.hasValidReleaseNotes(notes.replaceAll('\n', '\r\n'), '0.1.503')).toBe(true)
    expect(releaseMod.hasValidReleaseNotes(notes, '0.1.504')).toBe(false)
    expect(releaseMod.hasValidReleaseNotes('## Changes\n\n- Fix packaging.', '0.1.503')).toBe(false)
    expect(releaseMod.hasValidReleaseNotes(notes.replace('2026-12-02', '2026-02-30'), '0.1.503')).toBe(false)
    expect(releaseMod.hasValidReleaseNotes(notes.replace('## Fixes\n\n- Fix packaging.', ' '), '0.1.503')).toBe(false)
  })
  it('resolves --platform win|linux|auto with host OS default', () => {
    expect(releaseMod.resolveTargetPlatform([], 'win32')).toBe('win')
    expect(releaseMod.resolveTargetPlatform([], 'linux')).toBe('linux')
    expect(releaseMod.resolveTargetPlatform(['--platform', 'auto'], 'linux')).toBe('linux')
    expect(releaseMod.resolveTargetPlatform(['--platform=linux'], 'win32')).toBe('linux')
    expect(releaseMod.resolveTargetPlatform(['--platform', 'win'], 'linux')).toBe('win')
    expect(() => releaseMod.resolveTargetPlatform([], 'darwin')).toThrow(/Unsupported host platform/)
    expect(() => releaseMod.resolveTargetPlatform(['--platform', 'macos'], 'linux')).toThrow(/Invalid --platform/)
    expect(() => releaseMod.resolveTargetPlatform(['--platform'], 'linux')).toThrow(/Missing value/)
    expect(() => releaseMod.resolveTargetPlatform(['--platform', '--token-file'], 'linux')).toThrow(/Missing value/)
  })

  it('produces platform packaging configs matching updater asset names', () => {
    const winCfg = releaseMod.getPlatformConfig('win', '0.1.500')
    expect(winCfg.packCommand).toBe('npm run pack')
    expect(winCfg.assets).toEqual(['AIDE-0.1.500-portable.7z'])

    const linuxCfg = releaseMod.getPlatformConfig('linux', '0.1.500')
    expect(linuxCfg.packCommand).toBe('npm run pack:linux')
    expect(linuxCfg.assets).toEqual(['AIDE-0.1.500-x86_64.AppImage', 'AIDE-0.1.500-amd64.deb'])

    const version = '0.1.503'
    const win = releaseMod.getPlatformConfig('win', version)
    const linux = releaseMod.getPlatformConfig('linux', version)
    expect(win.assets).toEqual(['AIDE-windows-x64-0.1.503-portable.7z', 'AIDE-0.1.503-portable.7z'])
    expect(linux.assets).toEqual([
      'AIDE-linux-x64-0.1.503.AppImage', 'AIDE-linux-amd64-0.1.503.deb'
    ])
    expect(win.aliases).toEqual([[installAssetName(version, 'win32'), 'AIDE-0.1.503-portable.7z']])
    expect(linux.assets).toContain(installAssetName(version, 'linux'))
    expect(linux.aliases).toEqual([])
  })

  it('uses platform-appropriate agy executable discovery and install hints', () => {
    const winAgy = resolve('C:\\Users\\u\\AppData\\Local', 'agy', 'bin', 'agy.exe')
    expect(
      releaseMod.resolveAgyExecutable('win32', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, (p) => p === winAgy)
    ).toBe(winAgy)
    expect(releaseMod.resolveAgyExecutable('win32', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, () => false)).toBe(
      'agy'
    )

    const linuxAgy = resolve('/home/u', '.local', 'bin', 'agy')
    expect(releaseMod.resolveAgyExecutable('linux', { HOME: '/home/u' }, (p) => p === linuxAgy)).toBe(linuxAgy)
    expect(releaseMod.resolveAgyExecutable('linux', { HOME: '/home/u' }, () => false)).toBe('agy')

    expect(releaseMod.formatAgyInstallHint('win32')).toContain('agy.exe')
    const linuxHint = releaseMod.formatAgyInstallHint('linux')
    expect(linuxHint).not.toContain('agy.exe')
    expect(linuxHint).not.toContain('LOCALAPPDATA')
    expect(linuxHint).toContain('~/.local/bin/agy')
  })

  it('merges SHA256SUMS across platforms while dropping stale versions', () => {
    const winHash = 'a'.repeat(64)
    const oldWinHash = 'b'.repeat(64)
    const appImageHash = 'c'.repeat(64)
    const debHash = 'D'.repeat(64)
    const staleLocalHash = 'e'.repeat(64)

    const localText = [
      `${oldWinHash}  AIDE-0.1.499-portable.7z`,
      `${staleLocalHash}  AIDE-0.1.500-portable.7z`
    ].join('\n')
    const remoteText = `${winHash}  AIDE-0.1.500-portable.7z\n`

    const merged = releaseMod.mergeChecksums(
      [localText, remoteText],
      [
        { name: 'AIDE-0.1.500-x86_64.AppImage', sha256: appImageHash },
        { name: 'AIDE-0.1.500-amd64.deb', sha256: debHash }
      ],
      '0.1.500'
    )

    expect(merged).not.toContain('0.1.499')
    // Remote published Windows hash wins over stale local hash
    expect(findChecksum(merged, 'AIDE-0.1.500-portable.7z')).toBe(winHash)
    expect(findChecksum(merged, 'AIDE-0.1.500-x86_64.AppImage')).toBe(appImageHash)
    expect(findChecksum(merged, 'AIDE-0.1.500-amd64.deb')).toBe(debHash.toLowerCase())
    expect(merged.trim().split('\n')).toHaveLength(3)
  })

  it('reverts only package.json/package-lock.json changes and rejects other dirty files', () => {
    expect(releaseMod.isOnlyVersionFilesDirty(' M package.json\n M package-lock.json\n')).toBe(true)
    expect(releaseMod.isOnlyVersionFilesDirty(' M package.json\n')).toBe(true)
    expect(releaseMod.isOnlyVersionFilesDirty('MM package-lock.json')).toBe(true)
    // runGitCapture trims output, dropping the leading status space on the first line.
    expect(releaseMod.isOnlyVersionFilesDirty('M package.json\nM package-lock.json')).toBe(true)
    expect(releaseMod.isOnlyVersionFilesDirty('M package.json\nM src/main/index.ts')).toBe(false)
    expect(releaseMod.isOnlyVersionFilesDirty('')).toBe(false)
    expect(releaseMod.isOnlyVersionFilesDirty(' M package.json\n M src/main/index.ts\n')).toBe(false)
    expect(releaseMod.isOnlyVersionFilesDirty('?? package.json')).toBe(false)
    expect(releaseMod.isOnlyVersionFilesDirty(' M package.json\n?? tmp.txt\n')).toBe(false)
    expect(releaseMod.isOnlyVersionFilesDirty('R  package.json -> other.json')).toBe(false)

    const calls: string[][] = []
    let status = ' M package.json\n M package-lock.json\n'
    const result = releaseMod.ensureCleanWorkingTree('dirty', {
      capture: (args) => {
        calls.push(['capture', ...args])
        return status
      },
      restore: () => {
        calls.push(['restore'])
        status = ''
      }
    })
    expect(result).toBe(true)
    expect(calls).toEqual([
      ['capture', 'status', '--porcelain'],
      ['restore'],
      ['capture', 'status', '--porcelain']
    ])
  })

  it('restores package files cleanly under core.autocrlf=true without firing post-checkout hooks', () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'aide-release-restore-'))
    const hookDir = mkdtempSync(join(tmpdir(), 'aide-release-hooks-'))
    tempDirs.push(repoDir, hookDir)

    const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' })
    const hookMarker = join(hookDir, 'post-checkout.ran')
    const hookFile = join(hookDir, 'post-checkout')
    writeFileSync(hookFile, `#!/bin/sh\necho ran > "${hookMarker.replace(/\\/g, '/')}"\n`, 'utf8')
    chmodSync(hookFile, 0o755)

    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    git(['config', 'core.autocrlf', 'true'])
    git(['config', 'core.hooksPath', hookDir])

    const pkgOriginal = '{\r\n  "name": "aide",\r\n  "version": "0.1.547"\r\n}\r\n'
    const lockOriginal = '{\r\n  "name": "aide",\r\n  "version": "0.1.547"\r\n}\r\n'
    writeFileSync(join(repoDir, 'package.json'), pkgOriginal, 'utf8')
    writeFileSync(join(repoDir, 'package-lock.json'), lockOriginal, 'utf8')
    git(['add', 'package.json', 'package-lock.json'])
    git(['commit', '-m', 'init'])

    // Dirty both files (including a staged change on package.json)
    writeFileSync(join(repoDir, 'package.json'), pkgOriginal.replace('0.1.547', '0.1.548'), 'utf8')
    git(['add', 'package.json'])
    writeFileSync(join(repoDir, 'package.json'), pkgOriginal.replace('0.1.547', '0.1.549'), 'utf8')
    writeFileSync(join(repoDir, 'package-lock.json'), lockOriginal.replace('0.1.547', '0.1.549'), 'utf8')

    releaseMod.restoreVersionFilesFromHead(repoDir)

    expect(git(['status', '--porcelain']).trim()).toBe('')
    expect(readFileSync(join(repoDir, 'package.json'), 'utf8')).toBe(pkgOriginal)
    expect(readFileSync(join(repoDir, 'package-lock.json'), 'utf8')).toBe(lockOriginal)
    expect(existsSync(hookMarker)).toBe(false)
  })

  it('computes streaming SHA-256 digests with sha256File', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aide-release-hash-'))
    tempDirs.push(dir)
    const file = join(dir, 'sample.bin')
    const data = Buffer.from('AIDE Linux AppImage checksum test payload\n')
    writeFileSync(file, data)

    const expected = createHash('sha256').update(data).digest('hex')
    await expect(releaseMod.sha256File(file)).resolves.toBe(expected)
  })

  it('keeps renamed packages and the Windows alias but drops a stale Linux alias', async () => {
    const version = '0.1.503'
    const windows = releaseMod.getPlatformConfig('win', version).assets
    const linux = releaseMod.getPlatformConfig('linux', version).assets
    const winHash = 'a'.repeat(64)
    const linuxHash = 'b'.repeat(64)
    const merged = await releaseMod.buildReleaseChecksums({
      existingRelease: {
        draft: false,
        assets: windows.map((name) => ({ name, state: 'uploaded', digest: `sha256:${winHash}` }))
      },
      version,
      existingTexts: [
        `${winHash}  AIDE-windows-x64-0.1.502-portable.7z\n`,
        `${linuxHash}  AIDE-0.1.503-x86_64.AppImage\n`
      ],
      remoteChecksumsText: null,
      newEntries: linux.map((name) => ({ name, sha256: linuxHash })),
      hashRemoteAsset: async () => { throw new Error('GitHub digest should be reused') }
    })
    expect(merged).not.toContain('0.1.502')
    expect(findChecksum(merged, 'AIDE-0.1.503-x86_64.AppImage')).toBeNull()
    for (const name of windows) expect(findChecksum(merged, name)).toBe(winHash)
    for (const name of linux) expect(findChecksum(merged, name)).toBe(linuxHash)
  })

  it('assigns appropriate MIME types for Windows and Linux release assets', () => {
    expect(githubMod.assetContentType('AIDE-0.1.500-portable.7z')).toBe('application/x-7z-compressed')
    expect(githubMod.assetContentType('AIDE-0.1.500-x86_64.AppImage')).toBe('application/octet-stream')
    expect(githubMod.assetContentType('AIDE-0.1.500-amd64.deb')).toBe('application/vnd.debian.binary-package')
    expect(githubMod.assetContentType('SHA256SUMS')).toBe('text/plain')
  })

  it('verifies electron-builder.yml unpacks native modules, mcp, hooks, and updater scripts', () => {
    const raw = readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')
    const cfg = parseYaml(raw) as {
      files?: string[]
      afterPack?: string
      asarUnpack?: string[]
      compression?: string
      win?: { artifactName?: string; compression?: string }
      linux?: { icon?: string; compression?: string; target?: Array<{ target: string }> }
      appImage?: { artifactName?: string }
      deb?: { artifactName?: string }
    }
    expect(cfg.files).toEqual(['out/**', 'resources/**', 'app_icon.ico', 'app_icon.png', 'LICENSE'])
    expect(cfg.afterPack).toBe('scripts/verify-packaged-app.cjs')
    expect(cfg.asarUnpack).toEqual(
      expect.arrayContaining([
        '**/*.node',
        'node_modules/node-pty/**',
        'node_modules/better-sqlite3/**',
        'resources/mcp/**',
        'resources/hooks/**',
        'resources/updater/**'
      ])
    )
    expect(cfg.linux?.icon).toBe('app_icon.png')
    // Keep maximum compression scoped to win (.7z unpacked once); global maximum forces
    // slow xz SquashFS decompression on every Linux AppImage mount, and linux.compression
    // would be forwarded to fpm --deb-compression.
    expect(cfg.compression).toBeUndefined()
    expect(cfg.linux?.compression).toBeUndefined()
    expect(cfg.win?.compression).toBe('maximum')
    const version = '0.1.503'
    expect(cfg.win?.artifactName?.replace('${version}', version)).toBe(installAssetName(version, 'win32'))
    expect(cfg.appImage?.artifactName?.replace('${version}', version)).toBe(installAssetName(version, 'linux'))
    expect(cfg.deb?.artifactName?.replace('${version}', version)).toBe('AIDE-linux-amd64-0.1.503.deb')
    expect(cfg.linux?.target?.map((t) => t.target)).toEqual(expect.arrayContaining(['AppImage', 'deb']))
  })

  it('rejects invalid --platform values cleanly when invoked as a CLI', () => {
    const res = spawnSync(process.execPath, [join(ROOT, 'scripts', 'release.mjs'), '--platform', 'bogus'], {
      encoding: 'utf8'
    })
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('Invalid --platform "bogus"')
  })

  it('treats an interrupted Linux upload with Windows-only SHA256SUMS as incomplete so retry repairs it', () => {
    const winHash = '1'.repeat(64)
    const appImageHash = '2'.repeat(64)
    const debHash = '3'.repeat(64)
    const linuxAssets = ['AIDE-0.1.500-x86_64.AppImage', 'AIDE-0.1.500-amd64.deb']

    const release: ReleaseStub = {
      draft: false,
      assets: [
        { name: 'AIDE-0.1.500-portable.7z', state: 'uploaded', digest: `sha256:${winHash}` },
        { name: 'AIDE-0.1.500-x86_64.AppImage', state: 'uploaded', digest: `sha256:${appImageHash}` },
        { name: 'AIDE-0.1.500-amd64.deb', state: 'uploaded', digest: `sha256:${debHash}` },
        { name: 'SHA256SUMS', state: 'uploaded' }
      ]
    }

    // Both Linux binaries uploaded, but process stopped before replacing Windows-only SHA256SUMS.
    const winOnlyManifest = `${winHash}  AIDE-0.1.500-portable.7z\n`
    expect(releaseMod.isPlatformReleaseComplete(release, linuxAssets, winOnlyManifest)).toBe(false)

    // Missing SHA256SUMS content is also incomplete.
    expect(releaseMod.isPlatformReleaseComplete(release, linuxAssets, null)).toBe(false)

    // Manifest with mismatched digest against remote asset.digest is incomplete.
    const mismatchedManifest = [
      `${winHash}  AIDE-0.1.500-portable.7z`,
      `${'f'.repeat(64)}  AIDE-0.1.500-x86_64.AppImage`,
      `${debHash}  AIDE-0.1.500-amd64.deb`
    ].join('\n')
    expect(releaseMod.isPlatformReleaseComplete(release, linuxAssets, mismatchedManifest)).toBe(false)

    // Complete once remote SHA256SUMS covers both Linux artifacts with matching digests.
    const fullManifest = [
      `${winHash}  AIDE-0.1.500-portable.7z`,
      `${appImageHash}  AIDE-0.1.500-x86_64.AppImage`,
      `${debHash}  AIDE-0.1.500-amd64.deb`
    ].join('\n')
    expect(releaseMod.isPlatformReleaseComplete(release, linuxAssets, fullManifest)).toBe(true)
  })

  it('treats conflicting duplicate checksums (stale first, valid last) as incomplete', () => {
    const winHash = '1'.repeat(64)
    const staleAppImageHash = '9'.repeat(64)
    const validAppImageHash = '2'.repeat(64)
    const debHash = '3'.repeat(64)
    const linuxAssets = ['AIDE-0.1.500-x86_64.AppImage', 'AIDE-0.1.500-amd64.deb']

    const releaseWithoutDigests: ReleaseStub = {
      draft: false,
      assets: [
        { name: 'AIDE-0.1.500-portable.7z', state: 'uploaded' },
        { name: 'AIDE-0.1.500-x86_64.AppImage', state: 'uploaded' },
        { name: 'AIDE-0.1.500-amd64.deb', state: 'uploaded' },
        { name: 'SHA256SUMS', state: 'uploaded' }
      ]
    }
    const releaseWithDigests: ReleaseStub = {
      draft: false,
      assets: [
        { name: 'AIDE-0.1.500-portable.7z', state: 'uploaded', digest: `sha256:${winHash}` },
        { name: 'AIDE-0.1.500-x86_64.AppImage', state: 'uploaded', digest: `sha256:${validAppImageHash}` },
        { name: 'AIDE-0.1.500-amd64.deb', state: 'uploaded', digest: `sha256:${debHash}` },
        { name: 'SHA256SUMS', state: 'uploaded' }
      ]
    }

    // Stale AppImage hash first (which installer.ts findChecksum picks), valid hash last.
    const conflictingManifest = [
      `${winHash}  AIDE-0.1.500-portable.7z`,
      `${staleAppImageHash}  AIDE-0.1.500-x86_64.AppImage`,
      `${validAppImageHash}  AIDE-0.1.500-x86_64.AppImage`,
      `${debHash}  AIDE-0.1.500-amd64.deb`
    ].join('\n')

    expect(findChecksum(conflictingManifest, 'AIDE-0.1.500-x86_64.AppImage')).toBe(staleAppImageHash)
    expect(releaseMod.parseChecksums(conflictingManifest).get('AIDE-0.1.500-x86_64.AppImage')).toBe(staleAppImageHash)
    expect(releaseMod.findConflictingChecksumNames(conflictingManifest)).toEqual(
      new Set(['AIDE-0.1.500-x86_64.AppImage'])
    )
    expect(releaseMod.isPlatformReleaseComplete(releaseWithoutDigests, linuxAssets, conflictingManifest)).toBe(false)
    expect(releaseMod.isPlatformReleaseComplete(releaseWithDigests, linuxAssets, conflictingManifest)).toBe(false)

    // Conflicting duplicate on another platform's asset also marks the manifest incomplete.
    const winConflictManifest = [
      `${'8'.repeat(64)}  AIDE-0.1.500-portable.7z`,
      `${winHash}  AIDE-0.1.500-portable.7z`,
      `${validAppImageHash}  AIDE-0.1.500-x86_64.AppImage`,
      `${debHash}  AIDE-0.1.500-amd64.deb`
    ].join('\n')
    expect(releaseMod.isPlatformReleaseComplete(releaseWithDigests, linuxAssets, winConflictManifest)).toBe(false)
  })

  it('verifies tag commit SHA against HEAD, supports manual tags, and rejects conflicting tags', () => {
    // No existing tag → start new release.
    expect(
      releaseMod.classifyHeadTag({
        headSha: 'aaaa1111aaaa1111',
        headSubject: 'feat: something new',
        tagName: 'v0.1.500',
        tagCommitSha: null,
        isTagAncestorOfHead: false
      })
    ).toEqual({ status: 'none' })

    // Script-created release commit at matching tag SHA → match.
    expect(
      releaseMod.classifyHeadTag({
        headSha: 'aaaa1111aaaa1111',
        headSubject: 'chore: release v0.1.500',
        tagName: 'v0.1.500',
        tagCommitSha: 'aaaa1111aaaa1111',
        isTagAncestorOfHead: false
      })
    ).toEqual({ status: 'match' })

    // Manual release checklist tag with arbitrary commit subject at matching SHA → match (no version bump).
    expect(
      releaseMod.classifyHeadTag({
        headSha: 'aaaa1111aaaa1111',
        headSubject: 'Bump version to 0.1.500',
        tagName: 'v0.1.500',
        tagCommitSha: 'aaaa1111aaaa1111',
        isTagAncestorOfHead: false
      })
    ).toEqual({ status: 'match' })

    // Cherry-picked release commit whose SHA differs from the tag → conflict (even if tag is an ancestor).
    const cherryPicked = releaseMod.classifyHeadTag({
      headSha: 'bbbb2222bbbb2222',
      headSubject: 'chore: release v0.1.500',
      tagName: 'v0.1.500',
      tagCommitSha: 'aaaa1111aaaa1111',
      isTagAncestorOfHead: true
    })
    expect(cherryPicked.status).toBe('conflict')
    expect(cherryPicked.message).toContain('v0.1.500')

    // Diverged/amended commit where existing tag is not an ancestor of HEAD → conflict.
    const diverged = releaseMod.classifyHeadTag({
      headSha: 'cccc3333cccc3333',
      headSubject: 'Bump version to 0.1.500',
      tagName: 'v0.1.500',
      tagCommitSha: 'aaaa1111aaaa1111',
      isTagAncestorOfHead: false
    })
    expect(diverged.status).toBe('conflict')
    expect(diverged.message).toContain('v0.1.500')

    // Normal new commits on top of the previous release tag → ancestor (allows next release).
    expect(
      releaseMod.classifyHeadTag({
        headSha: 'dddd4444dddd4444',
        headSubject: 'feat: post-release work',
        tagName: 'v0.1.500',
        tagCommitSha: 'aaaa1111aaaa1111',
        isTagAncestorOfHead: true
      })
    ).toEqual({ status: 'ancestor' })
  })

  it('never reuses an uploaded asset on byte size alone without a matching SHA-256 digest', () => {
    const oldHash = 'a'.repeat(64)
    const rebuiltHash = 'b'.repeat(64)

    // Same-size rebuild with different bytes: must NOT reuse.
    expect(
      githubMod.canReuseUploadedAsset(
        { name: 'AIDE-0.1.500-x86_64.AppImage', state: 'uploaded', size: 12345, digest: `sha256:${oldHash}` },
        { size: 12345, sha256: rebuiltHash }
      )
    ).toBe(false)

    // Same-size remote asset without digest metadata: must NOT reuse on size alone.
    expect(
      githubMod.canReuseUploadedAsset(
        { name: 'AIDE-0.1.500-x86_64.AppImage', state: 'uploaded', size: 12345 },
        { size: 12345, sha256: rebuiltHash }
      )
    ).toBe(false)

    // Verified digest match with same size and uploaded state: safe to reuse.
    expect(
      githubMod.canReuseUploadedAsset(
        { name: 'AIDE-0.1.500-x86_64.AppImage', state: 'uploaded', size: 12345, digest: `SHA256:${rebuiltHash.toUpperCase()}` },
        { size: 12345, sha256: rebuiltHash }
      )
    ).toBe(true)

    // Explicit forceReplace always replaces even when digest matches.
    expect(
      githubMod.canReuseUploadedAsset(
        { name: 'SHA256SUMS', state: 'uploaded', size: 200, digest: `sha256:${rebuiltHash}` },
        { size: 200, sha256: rebuiltHash, forceReplace: true }
      )
    ).toBe(false)
  })

  it('recovers other platforms checksums on a clean checkout after SHA256SUMS deletion failed', async () => {
    const winHash = 'a'.repeat(64)
    const extraHash = 'b'.repeat(64)
    const appImageHash = 'c'.repeat(64)
    const debHash = 'd'.repeat(64)

    const releaseWithoutChecksums: ReleaseStub = {
      draft: false,
      assets: [
        { id: 1, name: 'AIDE-0.1.500-portable.7z', state: 'uploaded', digest: `sha256:${winHash}` },
        { id: 2, name: 'AIDE-0.1.500-extra.tar.gz', state: 'uploaded' },
        { id: 3, name: 'AIDE-0.1.500-x86_64.AppImage', state: 'uploaded', digest: `sha256:${appImageHash}` },
        { id: 4, name: 'AIDE-0.1.500-amd64.deb', state: 'uploaded', digest: `sha256:${debHash}` }
      ]
    }

    const streamedAssets: string[] = []
    const recovered = await releaseMod.recoverMissingRemoteChecksums(
      releaseWithoutChecksums,
      '0.1.500',
      ['AIDE-0.1.500-x86_64.AppImage', 'AIDE-0.1.500-amd64.deb'],
      async (asset) => {
        streamedAssets.push(asset.name)
        return extraHash
      }
    )

    // Windows .7z used asset.digest directly; only the asset lacking digest required streaming.
    expect(streamedAssets).toEqual(['AIDE-0.1.500-extra.tar.gz'])
    expect(recovered).toEqual([
      { name: 'AIDE-0.1.500-portable.7z', sha256: winHash },
      { name: 'AIDE-0.1.500-extra.tar.gz', sha256: extraHash }
    ])

    // Clean checkout (no local/remote SHA256SUMS text): merged manifest still includes all platforms.
    const merged = releaseMod.mergeChecksums(
      [],
      [
        ...recovered,
        { name: 'AIDE-0.1.500-x86_64.AppImage', sha256: appImageHash },
        { name: 'AIDE-0.1.500-amd64.deb', sha256: debHash }
      ],
      '0.1.500'
    )
    expect(findChecksum(merged, 'AIDE-0.1.500-portable.7z')).toBe(winHash)
    expect(findChecksum(merged, 'AIDE-0.1.500-extra.tar.gz')).toBe(extraHash)
    expect(findChecksum(merged, 'AIDE-0.1.500-x86_64.AppImage')).toBe(appImageHash)
    expect(findChecksum(merged, 'AIDE-0.1.500-amd64.deb')).toBe(debHash)
  })

  it('replaces a single stale checksum for another platform instead of republishing it', async () => {
    const staleWinHash = '0'.repeat(64)
    const realWinHash = '1'.repeat(64)
    const appImageHash = '2'.repeat(64)
    const debHash = '3'.repeat(64)
    const linuxAssets = ['AIDE-0.1.500-x86_64.AppImage', 'AIDE-0.1.500-amd64.deb']

    const existingRelease: ReleaseStub = {
      draft: false,
      assets: [
        { id: 1, name: 'AIDE-0.1.500-portable.7z', state: 'uploaded', digest: `sha256:${realWinHash}` },
        { id: 2, name: 'AIDE-0.1.500-x86_64.AppImage', state: 'uploaded', digest: `sha256:${appImageHash}` },
        { id: 3, name: 'AIDE-0.1.500-amd64.deb', state: 'uploaded', digest: `sha256:${debHash}` },
        { id: 4, name: 'SHA256SUMS', state: 'uploaded' }
      ]
    }

    // Single (non-duplicate) stale Windows entry in remote SHA256SUMS.
    const staleRemoteManifest = `${staleWinHash}  AIDE-0.1.500-portable.7z\n`
    expect(releaseMod.verifiedRemoteChecksumNames(existingRelease, '0.1.500', staleRemoteManifest)).toEqual(new Set())

    // Even if both Linux hashes were present, a stale Windows hash marks the release incomplete.
    const manifestWithStaleWin = [
      `${staleWinHash}  AIDE-0.1.500-portable.7z`,
      `${appImageHash}  AIDE-0.1.500-x86_64.AppImage`,
      `${debHash}  AIDE-0.1.500-amd64.deb`
    ].join('\n')
    expect(releaseMod.isPlatformReleaseComplete(existingRelease, linuxAssets, manifestWithStaleWin)).toBe(false)

    // buildReleaseChecksums recovers realWinHash from GitHub's asset.digest and replaces staleWinHash.
    const streamed: string[] = []
    const repaired = await releaseMod.buildReleaseChecksums({
      existingRelease,
      version: '0.1.500',
      existingTexts: [staleRemoteManifest],
      remoteChecksumsText: staleRemoteManifest,
      newEntries: [
        { name: 'AIDE-0.1.500-x86_64.AppImage', sha256: appImageHash },
        { name: 'AIDE-0.1.500-amd64.deb', sha256: debHash }
      ],
      hashRemoteAsset: async (asset) => {
        streamed.push(asset.name)
        return realWinHash
      }
    })

    expect(streamed).toEqual([])
    expect(findChecksum(repaired, 'AIDE-0.1.500-portable.7z')).toBe(realWinHash)
    expect(findChecksum(repaired, 'AIDE-0.1.500-x86_64.AppImage')).toBe(appImageHash)
    expect(findChecksum(repaired, 'AIDE-0.1.500-amd64.deb')).toBe(debHash)
    expect(releaseMod.isPlatformReleaseComplete(existingRelease, linuxAssets, repaired)).toBe(true)
  })

  it('continues a full release with Linux only when Windows has already shipped', () => {
    const options = {
      onBranch: true,
      headTag: 'v0.1.502',
      targetPlatform: 'win',
      isCompleteForPlatform: true,
      isLinuxComplete: false
    }

    for (const status of ['match', 'ancestor'] as const) {
      const result = releaseMod.resolveReleaseAction({ ...options, tagState: { status } })
      expect(result.action).toBe('noop')
      expect(result.message).toContain('v0.1.502')
    }
    expect(
      releaseMod.resolveReleaseAction({
        ...options, tagState: { status: 'match' }, isCompleteForPlatform: false
      })
    ).toEqual({ action: 'resume' })
    expect(
      releaseMod.resolveReleaseAction({
        ...options, tagState: { status: 'ancestor' }, isCompleteForPlatform: false
      }).action
    ).toBe('error')
    expect(
      releaseMod.resolveReleaseAction({
        ...options, tagState: { status: 'match' }, isLinuxComplete: true
      })
    ).toEqual({ action: 'new' })
  })

  it('exits cleanly without changes when re-running on a completed detached release tag', () => {
    // Re-running Linux attachment from a detached checkout after upload already succeeded → noop.
    const noop = releaseMod.resolveReleaseAction({
      tagState: { status: 'match' },
      isCompleteForPlatform: true,
      onBranch: false,
      headTag: 'v0.1.500',
      targetPlatform: 'linux'
    })
    expect(noop.action).toBe('noop')
    expect(noop.message).toContain('v0.1.500')
    expect(noop.message).toContain('linux')

    // Detached checkout at an incomplete release tag → resume/attach without bumping version.
    expect(
      releaseMod.resolveReleaseAction({
        tagState: { status: 'match' },
        isCompleteForPlatform: false,
        onBranch: false,
        headTag: 'v0.1.500',
        targetPlatform: 'linux'
      })
    ).toEqual({ action: 'resume' })

    // On a branch at a completed release tag → allowed to cut the next release version.
    expect(
      releaseMod.resolveReleaseAction({
        tagState: { status: 'match' },
        isCompleteForPlatform: true,
        onBranch: true,
        headTag: 'v0.1.500',
        targetPlatform: 'linux'
      })
    ).toEqual({ action: 'new' })

    // Conflicting tag state → error.
    expect(
      releaseMod.resolveReleaseAction({
        tagState: { status: 'conflict', message: 'conflict!' },
        isCompleteForPlatform: false,
        onBranch: false,
        headTag: 'v0.1.500',
        targetPlatform: 'linux'
      })
    ).toEqual({ action: 'error', message: 'conflict!' })
  })

  it('plans full multi-platform releases as build-all-first and resumes only when all local binaries exist', () => {
    // Fresh commits on a branch → build Windows + Linux first, then commit/tag/publish once.
    expect(
      releaseMod.resolveFullReleasePlan({
        tagState: { status: 'none' },
        isCompleteForAll: false,
        hasAllLocalAssets: false,
        onBranch: true,
        headTag: 'v0.1.544'
      })
    ).toEqual({ action: 'build-and-publish' })

    expect(
      releaseMod.resolveFullReleasePlan({
        tagState: { status: 'ancestor' },
        isCompleteForAll: false,
        hasAllLocalAssets: false,
        onBranch: true,
        headTag: 'v0.1.543'
      })
    ).toEqual({ action: 'build-and-publish' })

    // Local tag exists with all Win + Linux binaries in release/ and incomplete GitHub release → resume publish.
    expect(
      releaseMod.resolveFullReleasePlan({
        tagState: { status: 'match' },
        isCompleteForAll: false,
        hasAllLocalAssets: true,
        onBranch: true,
        headTag: 'v0.1.544'
      }).action
    ).toBe('resume-publish')

    // Local tag exists, GitHub release incomplete, local binaries missing → error (refuses to re-publish broken tag).
    expect(
      releaseMod.resolveFullReleasePlan({
        tagState: { status: 'match' },
        isCompleteForAll: false,
        hasAllLocalAssets: false,
        onBranch: true,
        headTag: 'v0.1.543'
      }).action
    ).toBe('error')

    // Detached HEAD at complete release → noop; detached HEAD on new work → error.
    expect(
      releaseMod.resolveFullReleasePlan({
        tagState: { status: 'match' },
        isCompleteForAll: true,
        hasAllLocalAssets: false,
        onBranch: false,
        headTag: 'v0.1.544'
      }).action
    ).toBe('noop')
    expect(
      releaseMod.resolveFullReleasePlan({
        tagState: { status: 'none' },
        isCompleteForAll: false,
        hasAllLocalAssets: false,
        onBranch: false,
        headTag: 'v0.1.544'
      }).action
    ).toBe('error')
  })
})
