#!/usr/bin/env node
/**
 * AIDE Release Tool
 *
 * Usage: node scripts/release.mjs [--platform win|linux|auto] [--full-release] [--token-file <path>]
 *
 * - Checks GitHub access (fail-fast internet check)
 * - Runs npm run build (bumps patch version + builds via electron-vite)
 * - Packages platform artifacts via electron-builder:
 *     - win:   AIDE-windows-x64-<version>-portable.7z
 *     - linux: AIDE-linux-x64-<version>.AppImage + AIDE-linux-amd64-<version>.deb
 *     - also uploads the legacy Windows filename for older clients
 * - Creates git commit + tag
 * - Generates release notes via Google Antigravity (`agy`)
 * - Pushes the commit and tag, generates/merges SHA256SUMS, publishes the GitHub release
 *
 * Token: GITHUB_TOKEN, or `--token-file <path>` (the toolbar passes
 * `${aideUserDir}/github-token`).
 *
 * Re-running on a release commit whose tag exists and whose target-platform assets
 * are not yet published on GitHub resumes the release: reuses already-built local
 * artifacts (or builds the tagged version without bumping `package.json`), merges
 * SHA256SUMS with any existing release checksums (so Windows and Linux artifacts
 * can be published sequentially into the same GitHub release), and uploads.
 * The Windows launcher passes --full-release so a pending Linux upload takes
 * priority over starting a new version.
 */

import { copyFileSync, createReadStream, existsSync, readFileSync, realpathSync, writeFileSync } from 'fs'
import { execFileSync, execSync, spawnSync } from 'child_process'
import { basename, dirname, resolve } from 'path'
import { createHash } from 'crypto'
import { fileURLToPath } from 'url'
import {
  checkAccess,
  downloadReleaseAssetSha256,
  downloadReleaseAssetText,
  findRelease,
  isComplete,
  parseAssetSha256Digest,
  publishRelease,
  resolveToken
} from './github-release.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const PKG_PATH = resolve(ROOT, 'package.json')

const VALID_PLATFORMS = new Set(['win', 'linux', 'auto'])

/** Resolve target release platform from CLI args (`--platform win|linux|auto`), defaulting to host OS. */
export function resolveTargetPlatform(argv, hostPlatform = process.platform) {
  let raw = 'auto'
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--platform') {
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --platform (expected win, linux, or auto).')
      }
      raw = next
      i++
    } else if (arg.startsWith('--platform=')) {
      raw = arg.slice('--platform='.length)
    }
  }
  if (!VALID_PLATFORMS.has(raw)) {
    throw new Error(`Invalid --platform "${raw}" (expected win, linux, or auto).`)
  }
  if (raw !== 'auto') return raw
  if (hostPlatform === 'win32') return 'win'
  if (hostPlatform === 'linux') return 'linux'
  throw new Error(`Unsupported host platform "${hostPlatform}"; pass --platform win or --platform linux.`)
}

/** Platform-specific packaging command and expected release artifact names. */
export function getPlatformConfig(targetPlatform, version) {
  // Older release tags must still be recognized as complete by the full-release launcher.
  const [major, minor, patch] = version.split('.').map(Number)
  const legacy = major === 0 && (minor === 0 || (minor === 1 && patch < 503))
  if (targetPlatform === 'win') {
    const portable = `AIDE-${version}-portable.7z`
    const namedPortable = `AIDE-windows-x64-${version}-portable.7z`
    return {
      platform: 'win',
      packCommand: 'npm run pack',
      packLabel: 'Windows portable archive',
      assets: legacy ? [portable] : [namedPortable, portable],
      aliases: legacy ? [] : [[namedPortable, portable]]
    }
  }
  if (targetPlatform === 'linux') {
    const appImage = `AIDE-${version}-x86_64.AppImage`
    const namedAppImage = `AIDE-linux-x64-${version}.AppImage`
    return {
      platform: 'linux',
      packCommand: 'npm run pack:linux',
      packLabel: 'Linux AppImage and deb packages',
      assets: legacy
        ? [appImage, `AIDE-${version}-amd64.deb`]
        : [namedAppImage, `AIDE-linux-amd64-${version}.deb`],
      aliases: []
    }
  }
  throw new Error(`Unsupported target platform: ${targetPlatform}`)
}

export function resolveAgyExecutable(platform = process.platform, env = process.env, exists = existsSync) {
  if (platform === 'win32' && env.LOCALAPPDATA) {
    const candidate = resolve(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')
    if (exists(candidate)) return candidate
  }
  if (platform !== 'win32' && env.HOME) {
    const candidate = resolve(env.HOME, '.local', 'bin', 'agy')
    if (exists(candidate)) return candidate
  }
  return 'agy'
}

export function formatAgyInstallHint(platform = process.platform) {
  if (platform === 'win32') {
    return 'Ensure agy.exe is at %LOCALAPPDATA%\\agy\\bin\\agy.exe (or on PATH)'
  }
  return 'Ensure agy is on PATH (or at ~/.local/bin/agy)'
}

export function parseAgyResult(stdout) {
  let resultEvent = null
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    try {
      const event = JSON.parse(line)
      if (event && event.event === 'result' && event.result && typeof event.result === 'object') {
        resultEvent = event.result
      }
    } catch {
      // Ignore non-JSON log lines
    }
  }
  return resultEvent
}

export function hasValidReleaseNotes(notes, version) {
  const text = notes.trim().replace(/\r\n/g, '\n')
  const block = /^AIDE Stable Release (\d+\.\d+\.\d+)\n\n([\s\S]+)\n\nAIDE Release Date (\d{4}-\d{2}-\d{2})$/.exec(text)
  if (!block || block[1] !== version || !block[2].trim()) return false
  if (/^\s*AIDE (?:Stable Release|Release Date)\b/m.test(block[2])) return false
  const date = new Date(`${block[3]}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(block[3])
}

/**
 * Parse sha256sum-format text into a Map<filename, lowercaseHex>.
 * Keeps the first occurrence per filename to match the in-app updater (`findChecksum` in installer.ts).
 */
export function parseChecksums(text) {
  const entries = new Map()
  if (typeof text !== 'string') return entries
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (match && !entries.has(match[2])) entries.set(match[2], match[1].toLowerCase())
  }
  return entries
}

/** Return the set of filenames that appear with more than one distinct SHA-256 hash in `text`. */
export function findConflictingChecksumNames(text) {
  const hashesByName = new Map()
  if (typeof text !== 'string') return new Set()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (!match) continue
    const hash = match[1].toLowerCase()
    const name = match[2]
    let hashes = hashesByName.get(name)
    if (!hashes) {
      hashes = new Set()
      hashesByName.set(name, hashes)
    }
    hashes.add(hash)
  }
  const conflicts = new Set()
  for (const [name, hashes] of hashesByName) {
    if (hashes.size > 1) conflicts.add(name)
  }
  return conflicts
}

/**
 * Classify how the current git `HEAD` relates to tag `v<version>`:
 * - `none`: tag does not exist yet → start a new release.
 * - `match`: tag dereferences to `HEAD` (regardless of commit subject, supporting both
 *   script-created `chore: release v<version>` commits and manually tagged releases).
 * - `ancestor`: tag is a strict ancestor of `HEAD` and `HEAD` does not claim to be that
 *   release commit → normal new commits on top of the previous release; start a new release.
 * - `conflict`: tag points to a different commit than `HEAD` and either `HEAD` claims to be
 *   that release commit (e.g. cherry-picked) or the tag is not an ancestor of `HEAD`
 *   (diverged/amended history) → refuse to release until resolved.
 */
export function classifyHeadTag({ headSha, headSubject, tagName, tagCommitSha, isTagAncestorOfHead }) {
  if (!tagCommitSha) return { status: 'none' }
  if (headSha && tagCommitSha === headSha) return { status: 'match' }
  const releaseSubject = `chore: release ${tagName}`
  if (headSubject === releaseSubject || !isTagAncestorOfHead) {
    return {
      status: 'conflict',
      message:
        `Tag ${tagName} points to commit ${tagCommitSha.slice(0, 12)}, which differs from HEAD (${(headSha || 'unknown').slice(0, 12)}). ` +
        `Check out ${tagName} to attach artifacts to that release, or resolve the conflicting tag before releasing.`
    }
  }
  return { status: 'ancestor' }
}

/**
 * Merge existing SHA256SUMS contents with freshly computed entries for `version`.
 * Preserves entries for other platforms of the same `version` (e.g. Windows .7z
 * when publishing Linux AppImage/deb) while discarding stale entries from older versions.
 */
export function mergeChecksums(existingTexts, newEntries, version) {
  const merged = new Map()
  const matchesVersion = version ? matchReleaseAssetVersion(version) : null
  for (const text of existingTexts) {
    for (const [name, hash] of parseChecksums(text)) {
      if (matchesVersion && !matchesVersion(name)) continue
      merged.set(name, hash)
    }
  }
  for (const { name, sha256 } of newEntries) {
    merged.set(name, sha256.toLowerCase())
  }
  return [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, hash]) => `${hash}  ${name}\n`)
    .join('')
}

function matchReleaseAssetVersion(version) {
  const assets = new Set([...getPlatformConfig('win', version).assets, ...getPlatformConfig('linux', version).assets])
  const legacyAppImage = `AIDE-${version}-x86_64.AppImage`
  return (name) => typeof name === 'string' && (
    assets.has(name) || (name !== legacyAppImage && name.startsWith(`AIDE-${version}-`))
  )
}

/**
 * Decide what `release.mjs` should do given the git tag state, whether the GitHub
 * release is already complete for `targetPlatform`, and whether `HEAD` is on a branch.
 * - `error`: conflicting tag state — refuse to proceed.
 * - `resume`: HEAD matches `headTag` and this platform's release is incomplete — attach/repair without bumping version.
 * - `noop`: this platform is complete, and either the checkout is detached at the tag
 *   or the full-release launcher still has Linux artifacts to publish.
 * - `new`: start a new release (bump patch version, build, commit, tag, publish).
 */
export function resolveReleaseAction({
  tagState,
  isCompleteForPlatform,
  isLinuxComplete,
  onBranch,
  headTag,
  targetPlatform
}) {
  if (tagState.status === 'conflict') {
    return { action: 'error', message: tagState.message }
  }
  if (isLinuxComplete !== undefined && tagState.status === 'ancestor' && !isCompleteForPlatform) {
    return {
      action: 'error',
      message: `Windows release ${headTag} is incomplete and HEAD has moved past it. Finish Windows from a checkout of ${headTag} before running a full release.`
    }
  }
  if (isLinuxComplete === false && isCompleteForPlatform) {
    return {
      action: 'noop',
      message: `Windows release ${headTag} is already published; continuing with Linux only.`
    }
  }
  if (tagState.status === 'match') {
    if (!isCompleteForPlatform) return { action: 'resume' }
    if (!onBranch) {
      return {
        action: 'noop',
        message: `Release ${headTag} is already complete for ${targetPlatform} (detached HEAD at ${headTag}) — nothing to do.`
      }
    }
  }
  return { action: 'new' }
}

/**
 * Decide what the full multi-platform release orchestrator (`release-all.mjs`) should do:
 * - `error`: conflicting tag state, detached HEAD on a new release, or an incomplete tag
 *   whose local binaries are not all present (refuses to silently re-publish a broken tag).
 * - `noop`: detached HEAD at a tag whose Windows + Linux releases are already complete.
 * - `resume-publish`: HEAD matches `headTag`, remote release is incomplete, AND every
 *   Windows + Linux artifact is already built locally in `release/` → skip builds/VM and
 *   finish pushing + uploading.
 * - `build-and-publish`: run full build-all-first flow (Win + Linux builds/tests/packs
 *   first; commit, tag, push, and publish once every binary is verified).
 */
export function resolveFullReleasePlan({
  tagState,
  isCompleteForAll,
  hasAllLocalAssets,
  onBranch,
  headTag
}) {
  if (tagState.status === 'conflict') {
    return { action: 'error', message: tagState.message }
  }
  if (tagState.status === 'match') {
    if (!isCompleteForAll) {
      if (hasAllLocalAssets) {
        return {
          action: 'resume-publish',
          message: `All Windows and Linux binaries for ${headTag} are already built locally — resuming publish.`
        }
      }
      return {
        action: 'error',
        message:
          `Tag ${headTag} points to HEAD, its GitHub release is incomplete, and not all local binaries are present in release/. ` +
          `Delete the incomplete release/tag ${headTag} before starting a fresh release.`
      }
    }
    if (!onBranch) {
      return {
        action: 'noop',
        message: `Release ${headTag} is already complete for both Windows and Linux (detached HEAD at ${headTag}) — nothing to do.`
      }
    }
  }
  if (!onBranch) {
    return {
      action: 'error',
      message: 'Full release must be run from a branch (HEAD is detached).'
    }
  }
  return { action: 'build-and-publish' }
}

/**
 * True only when `release` is published, carries every expected package + SHA256SUMS
 * in `uploaded` state, AND the remote `SHA256SUMS` manifest has no conflicting duplicate
 * hashes, lists every expected package with a matching digest (when available), and has
 * no stale/mismatched entry for any other uploaded asset whose digest GitHub reports.
 */
export function isPlatformReleaseComplete(release, expectedAssets, remoteChecksumsText) {
  if (!isComplete(release, [...expectedAssets, 'SHA256SUMS'])) return false
  if (typeof remoteChecksumsText !== 'string') return false
  if (findConflictingChecksumNames(remoteChecksumsText).size > 0) return false
  const manifest = parseChecksums(remoteChecksumsText)
  const expectedOk = expectedAssets.every((name) => {
    const manifestHash = manifest.get(name)
    if (!manifestHash) return false
    const asset = release.assets.find((a) => a.name === name && a.state === 'uploaded')
    const remoteDigest = parseAssetSha256Digest(asset)
    return remoteDigest === null || remoteDigest === manifestHash
  })
  if (!expectedOk) return false
  for (const asset of release.assets) {
    if (!asset || asset.state !== 'uploaded' || asset.name === 'SHA256SUMS') continue
    const manifestHash = manifest.get(asset.name)
    if (!manifestHash) continue
    const remoteDigest = parseAssetSha256Digest(asset)
    if (remoteDigest !== null && remoteDigest !== manifestHash) return false
  }
  return true
}

/**
 * Return the set of asset names for this version whose entry in `remoteChecksumsText`
 * is unambiguous (no conflicting duplicates) AND agrees with GitHub's reported `asset.digest`
 * for the uploaded asset (when present). Any missing, conflicting, or digest-mismatched
 * asset is excluded so recovery replaces the stale entry before publishing `SHA256SUMS`.
 */
export function verifiedRemoteChecksumNames(release, version, remoteChecksumsText) {
  const verified = new Set()
  if (typeof remoteChecksumsText !== 'string') return verified
  const matchesVersion = matchReleaseAssetVersion(version)
  const conflicts = findConflictingChecksumNames(remoteChecksumsText)
  const manifest = parseChecksums(remoteChecksumsText)
  const uploadedByName = new Map(
    (release?.assets ?? [])
      .filter((a) => a && a.state === 'uploaded' && typeof a.name === 'string')
      .map((a) => [a.name, a])
  )
  for (const [name, manifestHash] of manifest) {
    if (!matchesVersion(name)) continue
    if (conflicts.has(name)) continue
    const asset = uploadedByName.get(name)
    if (asset) {
      const remoteDigest = parseAssetSha256Digest(asset)
      if (remoteDigest !== null && remoteDigest !== manifestHash) continue
    }
    verified.add(name)
  }
  return verified
}

/**
 * Build the final merged `SHA256SUMS` text for `version`, verifying any existing remote
 * entries against their uploaded GitHub asset digests and recovering missing/conflicting/stale
 * entries for other platforms' uploaded assets before overlaying `newEntries`.
 */
export async function buildReleaseChecksums({
  existingRelease,
  version,
  existingTexts,
  remoteChecksumsText,
  newEntries,
  hashRemoteAsset
}) {
  const recoveredEntries = []
  if (existingRelease) {
    const verifiedRemote = verifiedRemoteChecksumNames(existingRelease, version, remoteChecksumsText)
    const coveredNames = new Set([...newEntries.map((e) => e.name), ...verifiedRemote])
    recoveredEntries.push(
      ...(await recoverMissingRemoteChecksums(existingRelease, version, coveredNames, hashRemoteAsset))
    )
  }
  return mergeChecksums(existingTexts, [...recoveredEntries, ...newEntries], version)
}

/**
 * Recover SHA-256 entries for other platforms' already-uploaded assets of `version`
 * that are not yet present in `coveredNames` (e.g. clean-checkout retry after a
 * `SHA256SUMS` delete succeeded and its replacement upload failed).
 * Uses GitHub's `asset.digest` when present, falling back to `hashRemoteAsset(asset)`.
 */
export async function recoverMissingRemoteChecksums(release, version, coveredNames, hashRemoteAsset) {
  if (!release?.assets || !Array.isArray(release.assets)) return []
  const matchesVersion = matchReleaseAssetVersion(version)
  const covered = new Set(coveredNames)
  const recovered = []
  for (const asset of release.assets) {
    if (!asset || asset.state !== 'uploaded') continue
    if (!matchesVersion(asset.name)) continue
    if (covered.has(asset.name)) continue
    const digest = parseAssetSha256Digest(asset)
    const sha256 = digest ?? (await hashRemoteAsset(asset))
    if (!sha256) {
      throw new Error(`Unable to determine SHA-256 checksum for existing release asset ${asset.name}.`)
    }
    recovered.push({ name: asset.name, sha256 })
    covered.add(asset.name)
  }
  return recovered
}

/** Compute the lowercase SHA-256 hex digest of a file without buffering the entire file in memory. */
export function sha256File(filePath) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex')))
    stream.on('error', reject)
  })
}

function run(cmd, opts = {}) {
  execSync(cmd, { stdio: 'inherit', cwd: ROOT, ...opts })
}

function runGit(args) {
  execFileSync('git', args, { stdio: 'inherit', cwd: ROOT })
}

function runGitCapture(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
}

const VERSION_FILES = ['package.json', 'package-lock.json']

/**
 * Return true when `git status --porcelain` output contains only changes to
 * package.json / package-lock.json (typically left over from test builds).
 */
export function isOnlyVersionFilesDirty(statusOutput) {
  const lines = String(statusOutput || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return false
  return lines.every((line) => {
    // runGitCapture trims the output, so the first line may have lost the
    // leading space of its XY status columns (e.g. "M package.json" vs " M package.json").
    const match = /^([ MADRCU?!]{1,2})\s+(.+)$/.exec(line)
    if (!match) return false
    const [, code, filePath] = match
    if (code.includes('?')) return false
    if (filePath.includes(' -> ')) return false
    return VERSION_FILES.includes(filePath)
  })
}

/**
 * Restore package.json / package-lock.json to their HEAD content without
 * `git checkout` or `git restore`. Those commands fire the post-checkout hook,
 * and a global agent-config guard hook may purge tracked files (e.g. AGENTS.md)
 * when it runs. `git reset` + `git checkout-index` run no hooks while still
 * applying Git's EOL/smudge filters (e.g. `core.autocrlf=true` on Windows),
 * so `git status --porcelain` sees the working tree as clean.
 */
export function restoreVersionFilesFromHead(root = ROOT) {
  // Clear any staged changes to these files first (git reset runs no hooks).
  execFileSync('git', ['reset', '-q', 'HEAD', '--', ...VERSION_FILES], { cwd: root })
  // Materialize the HEAD index entries without firing post-checkout hooks.
  execFileSync('git', ['checkout-index', '-f', '--', ...VERSION_FILES], { cwd: root })
}

/**
 * Ensure the working tree is clean before releasing/building.
 * package.json + package-lock.json changes from test builds are reverted automatically;
 * any other uncommitted changes fail the release with `message`.
 */
export function ensureCleanWorkingTree(message, git = {}) {
  const capture = git.capture || runGitCapture
  const restore = git.restore || restoreVersionFilesFromHead
  const status = capture(['status', '--porcelain'])
  if (!status) return false
  if (!isOnlyVersionFilesDirty(status)) {
    fail(message)
  }
  console.log('↩️  Reverting package.json and package-lock.json changes...')
  restore()
  if (capture(['status', '--porcelain'])) {
    fail(message)
  }
  return true
}

function isOnBranch() {
  const res = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
  return res.status === 0
}

function resolveCommitSha(ref) {
  const res = spawnSync('git', ['rev-parse', '--verify', '-q', `${ref}^{commit}`], {
    cwd: ROOT,
    encoding: 'utf8'
  })
  return res.status === 0 ? res.stdout.trim() : null
}

function isAncestorCommit(ancestorSha, descendantSha) {
  const res = spawnSync('git', ['merge-base', '--is-ancestor', ancestorSha, descendantSha], {
    cwd: ROOT,
    encoding: 'utf8'
  })
  return res.status === 0
}

function readVersion() {
  return JSON.parse(readFileSync(PKG_PATH, 'utf8')).version
}

function fail(message) {
  console.error(`\n❌ ${message}`)
  process.exit(1)
}

/** Fetch the previous stable release version from GitHub; throws on error. */
export function fetchPreviousReleaseVersion(excludeVersion) {
  console.log('🌐 Fetching previous stable release from GitHub...')
  const prevResult = spawnSync(process.execPath, [
    'scripts/get-prev-release.mjs',
    ...(excludeVersion ? [excludeVersion] : [])
  ], {
    cwd: ROOT,
    encoding: 'utf8'
  })
  if (prevResult.status !== 0) {
    process.stderr.write(prevResult.stderr || '')
    throw new Error(
      'Cannot generate release notes without the previous release version. ' +
      'Fix the issue above and re-run, or create release notes manually.'
    )
  }
  const prevVersion = prevResult.stdout.trim()
  console.log(`✓ Previous stable release: v${prevVersion}`)
  return prevVersion
}

function fetchPrevVersion(excludeVersion) {
  try {
    return fetchPreviousReleaseVersion(excludeVersion)
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err))
  }
}

/** Copy any compatibility alias files (e.g. legacy Windows filename) in `release/`. */
export function applyPlatformAliases(platformConfig, releaseDir = resolve(ROOT, 'release')) {
  for (const [source, alias] of platformConfig.aliases) {
    const sourcePath = resolve(releaseDir, source)
    if (existsSync(sourcePath)) copyFileSync(sourcePath, resolve(releaseDir, alias))
  }
}

/** Return asset filenames from `assetNames` that are missing in `release/`. */
export function listMissingAssets(assetNames, releaseDir = resolve(ROOT, 'release')) {
  return assetNames.filter((name) => !existsSync(resolve(releaseDir, name)))
}

/**
 * Generate (or reuse) release notes for `version` using Google Antigravity (`agy`).
 * Validates the generated text and saves it to `release/AIDE-<version>-release-notes.txt`.
 */
export function generateReleaseNotes({ version, prevVersion, logEnd = 'HEAD', existingBody = '' }) {
  const notesPath = resolve(ROOT, `release/AIDE-${version}-release-notes.txt`)
  let notes = ''
  let generatedNotes = false

  if (existingBody && existingBody.trim()) {
    notes = existingBody.trim()
    console.log(`✓ Reusing release notes from existing GitHub release v${version}`)
  } else if (existsSync(notesPath)) {
    notes = readFileSync(notesPath, 'utf8').trim()
    if (notes) console.log(`✓ Reusing release/AIDE-${version}-release-notes.txt`)
  }

  if (!notes) {
    const commitLog = runGitCapture([
      'log',
      `v${prevVersion}..${logEnd}`,
      '--no-merges',
      '--format=--- %h %s%n%b'
    ])
    if (!commitLog) {
      throw new Error(
        `No commits found since v${prevVersion}. Write a description to release/AIDE-${version}-release-notes.txt and rerun to publish v${version}.`
      )
    }

    console.log('\n🤖 Generating release notes via Google Antigravity...')
    const today = new Date().toISOString().slice(0, 10)
    const prompt = `You are generating release notes for AIDE (a desktop code editor).

Version: ${version}
Date: ${today}
Previous release: ${prevVersion}

Commits since previous release:
${commitLog || '(none)'}

Output ONLY the release description text, nothing else — no explanation, no markdown fences.
Use this exact format:

AIDE Stable Release ${version}

## What's new

- <key changes, one per line>

## Fixes

- <bug fixes, one per line>

AIDE Release Date ${today}

Rules:
- Write in English
- Omit "chore: release" commits
- Group changes into "What's new" and "Fixes" sections; omit a section if empty
- Be concise — one line per change
- Use the commit messages as source material; rephrase for clarity
- Do NOT call any tools; use only the commit list provided above`

    const agyExe = resolveAgyExecutable()
    // Proxy is required for Antigravity to reach Google APIs in restricted networks.
    // Set HTTPS_PROXY in your environment to override the default.
    const proxyEnv = (process.env.HTTPS_PROXY || process.env.https_proxy) ? {} : {
      HTTPS_PROXY: 'http://192.168.1.99:7897',
      HTTP_PROXY:  'http://192.168.1.99:7897',
      NO_PROXY:    'localhost,127.0.0.1,::1'
    }
    const agySettings = JSON.stringify({
      agentMode: '',
      toolPermission: 'request-review',
      enableTerminalSandbox: false,
      permissions: {
        deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']
      }
    })
    const agyInput = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n'
    const agyResult = spawnSync(
      agyExe,
      [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--disable-slash-commands',
        '--settings', agySettings
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        input: agyInput,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, ...proxyEnv, PWD: ROOT }
      }
    )
    const parsedResult = parseAgyResult(agyResult.stdout || '')
    const responseText = typeof parsedResult?.response === 'string' ? parsedResult.response.trim() : ''
    const isOk = agyResult.status === 0 && parsedResult?.status === 'SUCCESS' && Boolean(responseText)
    if (!isOk) {
      const err =
        (typeof parsedResult?.error === 'string' && parsedResult.error.trim()) ||
        agyResult.stderr?.trim() ||
        agyResult.error?.message ||
        (parsedResult?.status && parsedResult.status !== 'SUCCESS' ? `status=${parsedResult.status}` : '') ||
        'unknown error'
      throw new Error(
        `Google Antigravity failed: ${err}\n` +
        `   ${formatAgyInstallHint()}\n` +
        '   You can create release notes manually using docs/release-format.md'
      )
    }

    notes = responseText
    generatedNotes = true
  }

  if (!hasValidReleaseNotes(notes, version)) {
    throw new Error(
      `Invalid release description for v${version}. Use the version header, non-empty changelog and date footer from docs/release-format.md.`
    )
  }
  if (generatedNotes) {
    writeFileSync(notesPath, notes, 'utf8')
    console.log(`✓ Release notes written to release/AIDE-${version}-release-notes.txt`)
  }
  return notes
}

async function main() {
  const argv = process.argv.slice(2)
  const fullRelease = argv.includes('--full-release')
  let targetPlatform
  try {
    targetPlatform = resolveTargetPlatform(argv)
  } catch (err) {
    fail(err.message)
  }
  if (fullRelease && targetPlatform !== 'win') fail('--full-release requires --platform win.')

  console.log(`\n📦 AIDE Release Tool (${targetPlatform})\n`)

  // Step 0: GitHub access (fail fast before any heavy work)
  console.log('🔑 Checking GitHub access...')
  let token
  try {
    token = resolveToken(argv)
    await checkAccess(token)
  } catch (err) {
    fail(err.message)
  }
  console.log('✓ GitHub token accepted')

  // Compare the tag's resolved commit against HEAD (handles both script-created
  // release commits and manually tagged releases, while rejecting conflicting tags).
  const headVersion = readVersion()
  const headTag = `v${headVersion}`
  const headConfig = getPlatformConfig(targetPlatform, headVersion)
  const headSha = resolveCommitSha('HEAD')
  const headSubject = runGitCapture(['log', '-1', '--format=%s'])
  const tagCommitSha = resolveCommitSha(`refs/tags/${headTag}`)
  const isTagAncestorOfHead = Boolean(
    tagCommitSha && headSha && tagCommitSha !== headSha && isAncestorCommit(tagCommitSha, headSha)
  )
  const tagState = classifyHeadTag({
    headSha,
    headSubject,
    tagName: headTag,
    tagCommitSha,
    isTagAncestorOfHead
  })
  const onBranch = isOnBranch()
  let existingRelease = null
  let remoteChecksumsText = null
  let isCompleteForPlatform = false
  let isLinuxComplete
  if (tagState.status === 'match' || (fullRelease && tagState.status === 'ancestor')) {
    try {
      existingRelease = await findRelease(token, headTag)
      if (existingRelease) {
        remoteChecksumsText = await downloadReleaseAssetText(token, existingRelease, 'SHA256SUMS')
      }
      isCompleteForPlatform = isPlatformReleaseComplete(existingRelease, headConfig.assets, remoteChecksumsText)
      if (fullRelease && existingRelease) {
        const linuxAssets = getPlatformConfig('linux', headVersion).assets
        isLinuxComplete = isPlatformReleaseComplete(existingRelease, linuxAssets, remoteChecksumsText)
      }
    } catch (err) {
      fail(`Cannot read GitHub releases: ${err.message}`)
    }
  }

  const releaseAction = resolveReleaseAction({
    tagState,
    isCompleteForPlatform,
    isLinuxComplete,
    onBranch,
    headTag,
    targetPlatform
  })
  if (releaseAction.action === 'error') {
    fail(releaseAction.message)
  }
  if (releaseAction.action === 'noop') {
    console.log(`\n✓ ${releaseAction.message}`)
    if (existingRelease?.html_url) console.log(`🔗 ${existingRelease.html_url}`)
    return
  }
  const resume = releaseAction.action === 'resume'

  if (!resume) {
    ensureCleanWorkingTree('Working tree has uncommitted changes. Commit or stash them before releasing.')
  }

  let version
  let platformConfig
  if (resume) {
    version = headVersion
    platformConfig = headConfig
    const aliases = new Set(platformConfig.aliases.map(([, alias]) => alias))
    const missingLocal = platformConfig.assets.some(
      (name) => !aliases.has(name) && !existsSync(resolve(ROOT, 'release', name))
    )
    if (!missingLocal) {
      console.log(`\n↻ v${version} (${targetPlatform}) is built and tagged — resuming the publish`)
    } else {
      ensureCleanWorkingTree('Working tree has uncommitted changes. Commit or stash them before building artifacts for an existing release tag.')
      console.log(`\n↻ v${version} is already tagged — building ${platformConfig.packLabel} without bumping version...`)
      // Run electron-vite build directly so npm's prebuild script does not bump package.json.
      run('npx --no-install electron-vite build')
      console.log(`\n📦 Packaging ${platformConfig.packLabel}...`)
      run(platformConfig.packCommand)
      console.log(`✓ ${platformConfig.packLabel} ready`)
    }
  } else {
    // Step 2: build (prebuild bumps patch version automatically)
    console.log('\n🔨 Building...')
    run('npm run build')
    version = readVersion()
    platformConfig = getPlatformConfig(targetPlatform, version)
    console.log(`\n✓ Built v${version}`)

    // Step 3: package artifacts for target platform
    console.log(`\n📦 Packaging ${platformConfig.packLabel}...`)
    run(platformConfig.packCommand)
    console.log(`✓ ${platformConfig.packLabel} ready`)

    // Step 4: git commit + tag
    console.log('\n🔖 Committing and tagging...')
    runGit(['add', 'package.json', 'package-lock.json'])
    runGit(['commit', '-m', `chore: release v${version}`])
    runGit(['tag', `v${version}`])
    console.log(`✓ Tag v${version} created`)
  }

  applyPlatformAliases(platformConfig)
  const missingAssets = listMissingAssets(platformConfig.assets)
  if (missingAssets.length > 0) {
    const list = missingAssets.map((name) => `release/${name}`).join(', ')
    fail(`Release artifact(s) not found: ${list}\n   Run "${platformConfig.packCommand}" (no version bump) and retry.`)
  }
  const assetPaths = platformConfig.assets.map((name) => resolve(ROOT, 'release', name))

  let notes
  try {
    const existingBody = resume && existingRelease?.body?.trim() ? existingRelease.body.trim() : ''
    const notesPath = resolve(ROOT, `release/AIDE-${version}-release-notes.txt`)
    const hasLocalNotes = existsSync(notesPath) && Boolean(readFileSync(notesPath, 'utf8').trim())
    const prevVersion = existingBody || hasLocalNotes ? '' : fetchPrevVersion(resume ? version : undefined)
    const logEnd = !resume || headSubject === `chore: release v${version}` ? 'HEAD~1' : 'HEAD'
    notes = generateReleaseNotes({ version, prevVersion, logEnd, existingBody })
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err))
  }

  // Step 7: push commit + tag (skip when attaching artifacts to an already-published release)
  if (!(resume && existingRelease && !existingRelease.draft)) {
    console.log('\n🏷️  Pushing to origin...')
    if (isOnBranch()) runGit(['push', 'origin', 'HEAD'])
    runGit(['push', 'origin', `v${version}`])
    console.log('✓ Pushed')
  }

  // Step 8: generate/merge SHA256SUMS (the in-app updater requires this file — docs/self-update.md)
  const checksumsPath = resolve(ROOT, 'release/SHA256SUMS')
  const existingTexts = []
  if (existsSync(checksumsPath)) {
    existingTexts.push(readFileSync(checksumsPath, 'utf8'))
  }
  if (resume && existingRelease) {
    if (remoteChecksumsText === null) {
      try {
        remoteChecksumsText = await downloadReleaseAssetText(token, existingRelease, 'SHA256SUMS')
      } catch (err) {
        fail(`Cannot download existing SHA256SUMS from release v${version}: ${err.message}`)
      }
    }
    if (remoteChecksumsText) existingTexts.push(remoteChecksumsText)
  }

  const newEntries = []
  const assetDigests = {}
  for (const assetPath of assetPaths) {
    const name = basename(assetPath)
    const sha256 = await sha256File(assetPath)
    newEntries.push({ name, sha256 })
    assetDigests[name] = sha256
  }

  // Verify existing entries for other platforms' already-uploaded assets against GitHub's
  // reported digests and recover any missing, conflicting, or stale entries before publishing.
  let mergedChecksums
  try {
    mergedChecksums = await buildReleaseChecksums({
      existingRelease: resume ? existingRelease : null,
      version,
      existingTexts,
      remoteChecksumsText,
      newEntries,
      hashRemoteAsset: (asset) => downloadReleaseAssetSha256(token, asset)
    })
  } catch (err) {
    fail(`Cannot recover checksums for existing assets on release v${version}: ${err.message}`)
  }

  writeFileSync(checksumsPath, mergedChecksums, 'utf8')
  assetDigests['SHA256SUMS'] = createHash('sha256').update(mergedChecksums, 'utf8').digest('hex')
  console.log(`✓ Updated release/SHA256SUMS (${newEntries.map((e) => e.name).join(', ')})`)

  console.log('\n🚀 Publishing GitHub release...')
  let releaseUrl
  try {
    releaseUrl = await publishRelease(token, {
      tag: `v${version}`,
      name: `AIDE Stable ${version}`,
      body: notes,
      assetPaths: [...assetPaths, checksumsPath],
      assetDigests
    })
  } catch (err) {
    fail(`GitHub publish failed: ${err.message}\n   Re-run the release script to resume — it will not rebuild.`)
  }

  console.log(`
╔══════════════════════════════════════════╗
║         Released v${version.padEnd(23)}║
╚══════════════════════════════════════════╝

🔗 ${releaseUrl}
`)
}

function canonicalPath(p) {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

export function isDirectCliEntry(argv1 = process.argv[1], moduleUrl = import.meta.url, platform = process.platform) {
  if (!argv1) return false
  const entry = canonicalPath(argv1)
  const self = canonicalPath(fileURLToPath(moduleUrl))
  return platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self
}

if (isDirectCliEntry()) {
  main().catch((err) => fail(err instanceof Error ? err.message : String(err)))
}
