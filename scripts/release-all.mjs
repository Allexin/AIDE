#!/usr/bin/env node
/**
 * Full AIDE Release Orchestrator (Windows + Linux via Hyper-V VM `aide-linux`).
 *
 * Build-everything-first, publish-once architecture:
 *   0. Preflight: verify GitHub token/access, git cleanliness, commit log since previous
 *      release, and `winserver` / `aide-linux` reachability BEFORE touching anything.
 *      If HEAD already matches a local release tag with ALL Windows + Linux binaries
 *      present in `release/`, skips straight to Stage 4 (resume publish).
 *   1. Windows: run typecheck + unit tests, bump patch version in package.json/package-lock.json
 *      (rolled back automatically if any build stage fails), build and pack portable .7z.
 *   2. Linux (Hyper-V VM `aide-linux`): start VM (if off), transfer HEAD bundle + bumped
 *      package files, run `npm ci`, `npm run rebuild`, `typecheck`, `npm test`, build, and
 *      `pack:linux`, pull AppImage + deb into local `release/`, then stop VM.
 *   3. Finalize metadata (still before any git commit/tag/push/GitHub mutation):
 *      generate/validate release notes via `agy` and compute one unified `SHA256SUMS`
 *      covering every Windows + Linux binary.
 *   4. Commit, tag, push, and publish ONE complete GitHub release (draft → upload all
 *      Windows + Linux binaries + `SHA256SUMS` → publish atomically).
 *
 * Usage:
 *   node scripts/release-all.mjs --token-file "<path>"
 *   node scripts/release-all.mjs --token-file "<path>" --preflight-only
 */

import { createHash } from 'crypto'
import { execFileSync, execSync, spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import {
  GITHUB_REPOSITORY_URL,
  checkAccess,
  downloadReleaseAssetText,
  findRelease,
  publishRelease,
  resolveToken
} from './github-release.mjs'
import {
  applyPlatformAliases,
  classifyHeadTag,
  fetchPreviousReleaseVersion,
  generateReleaseNotes,
  getPlatformConfig,
  isOnlyVersionFilesDirty,
  isPlatformReleaseComplete,
  listMissingAssets,
  mergeChecksums,
  resolveFullReleasePlan,
  restoreVersionFilesFromHead,
  sha256File
} from './release.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const PKG_PATH = resolve(ROOT, 'package.json')
const RELEASE_DIR = resolve(ROOT, 'release')

const VM_HOST = process.env.AIDE_VM_HOST || 'winserver'
const VM_NAME = process.env.AIDE_VM_NAME || 'aide-linux'
const LINUX_SSH = process.env.AIDE_LINUX_SSH || 'aide-linux'
const SSH_WAIT_SECONDS = 90

function failBanner(stage, detail, hint) {
  console.error('\n============================================================')
  console.error(`❌ FULL RELEASE FAILED at stage: ${stage}`)
  console.error(`   ${detail}`)
  if (hint) console.error(`   ${hint}`)
  console.error('============================================================\n')
  process.exit(1)
}

function runShell(cmd) {
  execSync(cmd, { cwd: ROOT, stdio: 'inherit' })
}

function runInherit(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    ...opts
  })
  if (res.error) throw new Error(`${cmd} failed to start: ${res.error.message}`)
  if (res.status !== 0) throw new Error(`${cmd} exited with code ${res.status}`)
}

function runCapture(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    ...opts
  })
  if (res.error) throw new Error(`${cmd} failed to start: ${res.error.message}`)
  return res
}

function runGit(args) {
  execFileSync('git', args, { cwd: ROOT, stdio: 'inherit' })
}

function runGitCapture(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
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

function rollbackVersionBump() {
  console.log('\n↩️  Rolling back package.json and package-lock.json...')
  try {
    restoreVersionFilesFromHead()
    console.log('✓ Working tree restored (no commit, tag, or GitHub release was created)')
  } catch (err) {
    console.error(`⚠  Could not restore package files: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function runWinserverPs(psScript) {
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
  return runCapture('ssh', [
    '-o', 'ConnectTimeout=10',
    '-o', 'BatchMode=yes',
    VM_HOST,
    `powershell -NoProfile -EncodedCommand ${encoded}`
  ])
}

function getVmState() {
  const res = runWinserverPs(`(Get-VM -Name '${VM_NAME}' -ErrorAction Stop).State.ToString()`)
  if (res.status !== 0) {
    throw new Error(`Cannot query VM "${VM_NAME}" on ${VM_HOST}: ${(res.stderr || res.stdout || '').trim()}`)
  }
  const lines = (res.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const state = [...lines].reverse().find((l) => /^[A-Za-z]+$/.test(l))
  if (!state) throw new Error(`Unexpected Get-VM output: ${res.stdout}`)
  return state
}

function startVm() {
  console.log(`\n🖥️  Starting Hyper-V VM "${VM_NAME}" on ${VM_HOST}...`)
  const res = runWinserverPs(`Start-VM -Name '${VM_NAME}' -ErrorAction Stop`)
  if (res.status !== 0) {
    throw new Error(`Failed to start VM "${VM_NAME}": ${(res.stderr || res.stdout || '').trim()}`)
  }
}

function stopVm() {
  console.log(`\n🛑 Stopping Hyper-V VM "${VM_NAME}" on ${VM_HOST}...`)
  const res = runWinserverPs(`Stop-VM -Name '${VM_NAME}' -ErrorAction SilentlyContinue`)
  if (res.status !== 0) {
    console.error(`⚠  Warning: Stop-VM returned code ${res.status}: ${(res.stderr || res.stdout || '').trim()}`)
  } else {
    console.log(`✓ VM "${VM_NAME}" stopped`)
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function waitForLinuxSsh() {
  console.log(`⏳ Waiting for SSH on ${LINUX_SSH} (up to ${SSH_WAIT_SECONDS}s)...`)
  const deadline = Date.now() + SSH_WAIT_SECONDS * 1000
  while (Date.now() < deadline) {
    const res = runCapture('ssh', [
      '-o', 'ConnectTimeout=3',
      '-o', 'BatchMode=yes',
      LINUX_SSH,
      'echo ONLINE'
    ])
    if (res.status === 0 && (res.stdout || '').includes('ONLINE')) {
      console.log(`✓ ${LINUX_SSH} is online`)
      return
    }
    sleepMs(2000)
  }
  throw new Error(`Timed out after ${SSH_WAIT_SECONDS}s waiting for SSH on ${LINUX_SSH}`)
}

/**
 * Build, test, and package Linux binaries on the Hyper-V VM using a bundle of `HEAD`
 * plus the locally bumped `package.json` / `package-lock.json`, then copy the built
 * AppImage + deb back into Windows `release/`. Never touches git tags or GitHub.
 */
function buildAndFetchLinuxArtifacts(version, expectedHeadSha, linuxConfig) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid release version: ${version}`)
  const sshArgs = ['-o', 'BatchMode=yes', LINUX_SSH]
  const localDir = mkdtempSync(join(tmpdir(), 'aide-release-'))
  const bundle = join(localDir, 'source.bundle')
  let remoteDir
  try {
    console.log(`\n📦 Transferring HEAD (${expectedHeadSha.slice(0, 10)}) + bumped package files to ${LINUX_SSH}...`)
    runInherit('git', ['bundle', 'create', bundle, 'HEAD'])

    const temp = runCapture('ssh', [...sshArgs, 'mktemp -d /tmp/aide-release.XXXXXXXX'])
    const remotePath = temp.stdout.trim()
    if (temp.status !== 0 || !/^\/tmp\/aide-release\.[A-Za-z0-9]{8}$/.test(remotePath)) {
      throw new Error(`Cannot create Linux build directory: ${temp.stderr.trim()}`)
    }
    remoteDir = remotePath

    runInherit('scp', [
      '-q', '-o', 'BatchMode=yes',
      bundle,
      PKG_PATH,
      resolve(ROOT, 'package-lock.json'),
      `${LINUX_SSH}:${remoteDir}/`
    ])

    const remoteBuildCmd = [
      'set -euo pipefail',
      `cd ${remoteDir}`,
      'git -c advice.detachedHead=false clone --quiet -c core.autocrlf=false source.bundle source',
      'cd source',
      `test "$(git rev-parse HEAD)" = "${expectedHeadSha}"`,
      'cp ../package.json ../package-lock.json .',
      // electron-builder derives the required Debian package homepage from origin.
      `git remote set-url origin ${GITHUB_REPOSITORY_URL}`,
      'export NODE_OPTIONS="--max-old-space-size=3072"',
      'npm ci',
      'npm run rebuild',
      'npm run typecheck',
      'npm test',
      'npx --no-install electron-vite build',
      linuxConfig.packCommand
    ].join('; ')

    const res = spawnSync('ssh', [...sshArgs, remoteBuildCmd], {
      cwd: ROOT,
      stdio: 'inherit'
    })
    if (res.error) throw new Error(`ssh failed to start: ${res.error.message}`)
    if (res.status !== 0) throw new Error(`Linux build/test/pack failed (${res.signal || `exit code ${res.status}`})`)

    mkdirSync(RELEASE_DIR, { recursive: true })
    console.log(`\n📥 Downloading Linux artifacts for v${version} into release/...`)
    for (const assetName of linuxConfig.assets) {
      runInherit('scp', [
        '-q', '-o', 'BatchMode=yes',
        `${LINUX_SSH}:${remoteDir}/source/release/${assetName}`,
        resolve(RELEASE_DIR, assetName)
      ])
    }
    const missing = listMissingAssets(linuxConfig.assets, RELEASE_DIR)
    if (missing.length > 0) {
      throw new Error(`Linux artifact(s) missing after download: ${missing.join(', ')}`)
    }
    console.log(`✓ Linux artifacts ready in release/: ${linuxConfig.assets.join(', ')}`)
  } finally {
    if (remoteDir) {
      const cleanup = spawnSync('ssh', [...sshArgs, `rm -rf -- ${remoteDir}`], {
        cwd: ROOT,
        stdio: 'inherit'
      })
      if (cleanup.status !== 0) console.error(`⚠ Could not clean up ${LINUX_SSH}:${remoteDir}`)
    }
    rmSync(bundle, { force: true })
    rmdirSync(localDir)
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const preflightOnly = argv.includes('--preflight-only')

  // ── Stage 0: Preflight (zero mutations) ───────────────────────────────────
  console.log('🔍 Stage 0/4: Preflight checks...')
  let token
  try {
    token = resolveToken(argv)
    await checkAccess(token)
    console.log('✓ GitHub token accepted')
  } catch (err) {
    failBanner('Preflight (GitHub)', err instanceof Error ? err.message : String(err))
  }

  const headVersion = readVersion()
  const headTag = `v${headVersion}`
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

  const headWinConfig = getPlatformConfig('win', headVersion)
  const headLinuxConfig = getPlatformConfig('linux', headVersion)
  const headAllAssets = [...headWinConfig.assets, ...headLinuxConfig.assets]

  let existingRelease = null
  let isCompleteForAll = false
  if (tagState.status === 'match') {
    try {
      existingRelease = await findRelease(token, headTag)
      const remoteChecksumsText = existingRelease
        ? await downloadReleaseAssetText(token, existingRelease, 'SHA256SUMS')
        : null
      const winComplete = isPlatformReleaseComplete(existingRelease, headWinConfig.assets, remoteChecksumsText)
      const linuxComplete = isPlatformReleaseComplete(existingRelease, headLinuxConfig.assets, remoteChecksumsText)
      isCompleteForAll = winComplete && linuxComplete
    } catch (err) {
      failBanner('Preflight (GitHub releases)', err instanceof Error ? err.message : String(err))
    }
  }

  const hasAllLocalAssets = listMissingAssets(headAllAssets, RELEASE_DIR).length === 0
  const plan = resolveFullReleasePlan({
    tagState,
    isCompleteForAll,
    hasAllLocalAssets,
    onBranch,
    headTag
  })

  if (plan.action === 'error') {
    failBanner('Preflight (git/release state)', plan.message)
  }
  if (plan.action === 'noop') {
    console.log(`\n✓ ${plan.message}`)
    if (existingRelease?.html_url) console.log(`🔗 ${existingRelease.html_url}`)
    return
  }

  const resume = plan.action === 'resume-publish'
  let version = headVersion
  let winConfig = headWinConfig
  let linuxConfig = headLinuxConfig
  let prevVersion = ''
  let notes = ''
  let versionBumped = false

  if (resume) {
    console.log(`\n↻ ${plan.message}`)
    if (preflightOnly) {
      console.log('✓ Preflight OK (--preflight-only, resume-publish ready)')
      return
    }
  } else {
    const dirty = runGitCapture(['status', '--porcelain'])
    if (dirty) {
      if (!isOnlyVersionFilesDirty(dirty)) {
        failBanner(
          'Preflight (working tree)',
          'Working tree has uncommitted changes. Commit or stash them before releasing.'
        )
      }
      console.log('↩️  Reverting package.json and package-lock.json changes...')
      try {
        restoreVersionFilesFromHead()
      } catch (err) {
        failBanner(
          'Preflight (working tree)',
          `Could not restore package files: ${err instanceof Error ? err.message : String(err)}`
        )
      }
      const remaining = runGitCapture(['status', '--porcelain'])
      if (remaining) {
        failBanner(
          'Preflight (working tree)',
          'Working tree has uncommitted changes. Commit or stash them before releasing.'
        )
      }
    }

    try {
      const initialVmState = getVmState()
      console.log(`✓ ${VM_HOST} reachable; VM "${VM_NAME}" state: ${initialVmState}`)
    } catch (err) {
      failBanner(
        'Preflight (Linux VM host)',
        err instanceof Error ? err.message : String(err),
        'Nothing was bumped or pushed. Fix connectivity to winserver/aide-linux and retry.'
      )
    }

    try {
      prevVersion = fetchPreviousReleaseVersion()
      const commitLog = runGitCapture(['log', `v${prevVersion}..HEAD`, '--no-merges', '--oneline'])
      if (!commitLog) {
        throw new Error(`No commits found since v${prevVersion}. Nothing to release.`)
      }
      console.log(`✓ Commits ready since v${prevVersion}`)
    } catch (err) {
      failBanner('Preflight (release log)', err instanceof Error ? err.message : String(err))
    }

    if (preflightOnly) {
      console.log('✓ Preflight OK (--preflight-only)')
      return
    }

    // Everything in Stages 1–3 runs BEFORE any git commit, tag, push, or GitHub release.
    // On any failure here, package.json & package-lock.json are restored automatically.
    try {
      // ── Stage 1: Windows tests, version bump, build & pack ────────────────
      console.log('\n==================== STAGE 1/4: WINDOWS TEST, BUILD & PACK ====================')
      runShell('npm run typecheck')
      runShell('npm test')

      console.log('\n🔢 Bumping patch version (local only until all binaries succeed)...')
      runShell('npm version patch --no-git-tag-version')
      versionBumped = true
      version = readVersion()
      winConfig = getPlatformConfig('win', version)
      linuxConfig = getPlatformConfig('linux', version)
      console.log(`✓ Target version: v${version}`)

      console.log('\n🔨 Building Windows app...')
      runShell('npx --no-install electron-vite build')
      console.log(`\n📦 Packaging ${winConfig.packLabel}...`)
      runShell(winConfig.packCommand)
      applyPlatformAliases(winConfig, RELEASE_DIR)

      const missingWin = listMissingAssets(winConfig.assets, RELEASE_DIR)
      if (missingWin.length > 0) {
        throw new Error(`Windows artifact(s) not found after pack: ${missingWin.join(', ')}`)
      }
      console.log(`✓ Windows artifacts ready in release/: ${winConfig.assets.join(', ')}`)

      // ── Stage 2: Linux VM tests, build, pack & download ───────────────────
      console.log('\n==================== STAGE 2/4: LINUX VM TEST, BUILD & PACK ====================')
      let startedVm = false
      try {
        const currentState = getVmState()
        if (currentState !== 'Running') {
          startVm()
          startedVm = true
        } else {
          console.log(`✓ VM "${VM_NAME}" is already running`)
        }
        waitForLinuxSsh()
        buildAndFetchLinuxArtifacts(version, headSha, linuxConfig)
      } finally {
        if (startedVm) stopVm()
      }

      // ── Stage 3: Release notes (still before commit/tag/push) ─────────────
      console.log('\n==================== STAGE 3/4: RELEASE NOTES & CHECKSUMS ====================')
      notes = generateReleaseNotes({ version, prevVersion, logEnd: 'HEAD' })
    } catch (err) {
      if (versionBumped) rollbackVersionBump()
      failBanner(
        `Build & Verify (v${version})`,
        err instanceof Error ? err.message : String(err),
        'No git commit, tag, push, or GitHub release was created. Fix the error and press Release again.'
      )
    }
  }

  // ── Stage 4: Unified SHA256SUMS, commit, tag, push & atomic GitHub publish ─
  console.log('\n==================== STAGE 4/4: COMMIT, TAG & PUBLISH ====================')
  const allAssets = [...winConfig.assets, ...linuxConfig.assets]
  const missingAll = listMissingAssets(allAssets, RELEASE_DIR)
  if (missingAll.length > 0) {
    if (versionBumped) rollbackVersionBump()
    failBanner('Publish (missing binaries)', `Missing release artifact(s): ${missingAll.join(', ')}`)
  }
  const allAssetPaths = allAssets.map((name) => resolve(RELEASE_DIR, name))

  if (resume) {
    try {
      const existingBody = existingRelease?.body?.trim() || ''
      const notesPath = resolve(RELEASE_DIR, `AIDE-${version}-release-notes.txt`)
      const hasLocalNotes = existsSync(notesPath) && Boolean(readFileSync(notesPath, 'utf8').trim())
      const resumePrev = existingBody || hasLocalNotes ? '' : fetchPreviousReleaseVersion(version)
      const logEnd = headSubject === `chore: release v${version}` ? 'HEAD~1' : 'HEAD'
      notes = generateReleaseNotes({ version, prevVersion: resumePrev, logEnd, existingBody })
    } catch (err) {
      failBanner(`Release notes (v${version})`, err instanceof Error ? err.message : String(err))
    }
  }

  const checksumsPath = resolve(RELEASE_DIR, 'SHA256SUMS')
  const entries = []
  const assetDigests = {}
  try {
    for (const assetPath of allAssetPaths) {
      const name = assetPath.split(/[\\/]/).pop()
      const sha256 = await sha256File(assetPath)
      entries.push({ name, sha256 })
      assetDigests[name] = sha256
    }
    const checksumsText = mergeChecksums([], entries, version)
    writeFileSync(checksumsPath, checksumsText, 'utf8')
    assetDigests['SHA256SUMS'] = createHash('sha256').update(checksumsText, 'utf8').digest('hex')
    console.log(`✓ Generated unified release/SHA256SUMS (${entries.map((e) => e.name).join(', ')})`)
  } catch (err) {
    if (versionBumped) rollbackVersionBump()
    failBanner(`Checksums (v${version})`, err instanceof Error ? err.message : String(err))
  }

  if (!resume) {
    try {
      console.log('\n🔖 Committing and tagging...')
      runGit(['add', 'package.json', 'package-lock.json'])
      runGit(['commit', '-m', `chore: release v${version}`])
      runGit(['tag', `v${version}`])
      versionBumped = false
      console.log(`✓ Tag v${version} created`)
    } catch (err) {
      if (versionBumped) rollbackVersionBump()
      failBanner(`Git commit/tag (v${version})`, err instanceof Error ? err.message : String(err))
    }
  }

  if (!(resume && existingRelease && !existingRelease.draft)) {
    try {
      console.log('\n🏷️  Pushing commit and tag to origin...')
      if (onBranch) runGit(['push', 'origin', 'HEAD'])
      runGit(['push', 'origin', `v${version}`])
      console.log('✓ Pushed')
    } catch (err) {
      failBanner(
        `Git push (v${version})`,
        err instanceof Error ? err.message : String(err),
        'All Windows and Linux binaries are already built in release/. Press Release again to resume publishing without rebuilding.'
      )
    }
  }

  let releaseUrl
  try {
    console.log('\n🚀 Publishing complete GitHub release (Windows + Linux + SHA256SUMS)...')
    releaseUrl = await publishRelease(token, {
      tag: `v${version}`,
      name: `AIDE Stable ${version}`,
      body: notes,
      assetPaths: [...allAssetPaths, checksumsPath],
      assetDigests
    })
  } catch (err) {
    failBanner(
      `GitHub publish (v${version})`,
      err instanceof Error ? err.message : String(err),
      'All Windows and Linux binaries are already built in release/. Press Release again to resume uploading without rebuilding.'
    )
  }

  console.log(`
╔══════════════════════════════════════════╗
║   Released v${version.padEnd(29)}║
║   Windows + Linux + unified SHA256SUMS   ║
╚══════════════════════════════════════════╝

🔗 ${releaseUrl}
`)
}

main().catch((err) => failBanner('Unexpected error', err instanceof Error ? err.message : String(err)))
