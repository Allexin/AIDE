#!/usr/bin/env node
/**
 * Full AIDE Release Orchestrator (Windows + Linux via Hyper-V VM `aide-linux`).
 *
 * Usage:
 *   node scripts/release-all.mjs --token-file "<path>"
 *
 * Flow:
 *   1. Preflight: verify GitHub token exists and `winserver` / `aide-linux` VM is reachable
 *      BEFORE touching package.json or creating any git commit/tag.
 *   2. Windows release: runs `scripts/release.mjs --platform win --full-release`.
 *   3. Linux release:
 *      - Starts `aide-linux` on `winserver` (if off)
 *      - Waits for SSH (`aide-linux`)
 *      - Transfers the release tag as a Git bundle and checks it out on Debian 12
 *      - Installs dependencies, rebuilds native modules and runs typecheck and tests
 *      - Runs `scripts/release.mjs --platform linux` with a temporary 0600 token file
 *        (reuses existing GitHub release notes & tag, merges SHA256SUMS, uploads AppImage + deb)
 *   4. Always stops `aide-linux` in `finally` if this script started it.
 *
 * Any failure writes a clear banner to stderr (triggering AIDE's Release Errors attention tab)
 * and exits with code 1. Re-running resumes only the incomplete platform without bumping version.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'fs'
import { spawnSync } from 'child_process'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { GITHUB_REPOSITORY_URL } from './github-release.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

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

function parseTokenFile(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--token-file' && argv[i + 1]) return argv[i + 1]
    if (argv[i].startsWith('--token-file=')) return argv[i].slice('--token-file='.length)
  }
  return null
}

function resolveGithubToken(tokenFile) {
  if (process.env.GITHUB_TOKEN?.trim()) return process.env.GITHUB_TOKEN.trim()
  if (tokenFile && existsSync(tokenFile)) {
    const t = readFileSync(tokenFile, 'utf8').trim()
    if (t) return t
  }
  return null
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
  // Ignore CLIXML preamble if present; take last plain state line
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

function releaseLinux(version, token) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid stable release version: ${version}`)
  const tag = `v${version}`
  const sshArgs = ['-o', 'BatchMode=yes', LINUX_SSH]
  const localDir = mkdtempSync(join(tmpdir(), 'aide-release-'))
  const bundle = join(localDir, 'source.bundle')
  let remoteDir
  try {
    console.log(`\n📦 Transferring Git tag ${tag} to ${LINUX_SSH}...`)
    // Keep earlier tags available to the release-notes fallback.
    runInherit('git', ['bundle', 'create', bundle, '--tags', `refs/tags/${tag}`])
    const temp = runCapture('ssh', [...sshArgs, 'mktemp -d /tmp/aide-release.XXXXXXXX'])
    const remotePath = temp.stdout.trim()
    if (temp.status !== 0 || !/^\/tmp\/aide-release\.[A-Za-z0-9]{8}$/.test(remotePath)) {
      throw new Error(`Cannot create Linux release directory: ${temp.stderr.trim()}`)
    }
    remoteDir = remotePath
    runInherit('scp', ['-q', '-o', 'BatchMode=yes', bundle, `${LINUX_SSH}:${remoteDir}/source.bundle`])

    // Clone committed objects, not the Windows working tree or its Git config.
    // The detached checkout also makes an already-published Linux retry a no-op.
    const remoteReleaseCmd = [
      'set -euo pipefail',
      `cd ${remoteDir}`,
      'IFS= read -r release_token',
      `git -c advice.detachedHead=false clone --quiet -c core.autocrlf=false --branch ${tag} source.bundle source`,
      'cd source',
      // electron-builder derives the required Debian package homepage from origin.
      `git remote set-url origin ${GITHUB_REPOSITORY_URL}`,
      `test "$(git rev-parse HEAD)" = "$(git rev-parse refs/tags/${tag}^{commit})"`,
      'export NODE_OPTIONS="--max-old-space-size=3072"',
      'npm ci',
      'npm run rebuild',
      'npm run typecheck',
      'npm test',
      `trap 'rm -f -- ${remoteDir}/github-token' EXIT`,
      'umask 077',
      'printf "%s\\n" "$release_token" > ../github-token',
      'unset release_token',
      'umask 022',
      'node scripts/release.mjs --platform linux --token-file ../github-token'
    ].join('; ')
    const res = spawnSync('ssh', [...sshArgs, remoteReleaseCmd], {
      cwd: ROOT,
      input: `${token}\n`,
      stdio: ['pipe', 'inherit', 'inherit']
    })
    if (res.error) throw new Error(`ssh failed to start: ${res.error.message}`)
    if (res.status !== 0) throw new Error(`Linux release command failed (${res.signal || `exit code ${res.status}`})`)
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
  const tokenFile = parseTokenFile(argv)
  const token = resolveGithubToken(tokenFile)

  if (!token) {
    failBanner(
      'Preflight (GitHub token)',
      'GitHub token not found (set GITHUB_TOKEN or pass --token-file <path>).'
    )
  }

  // ── 1. Preflight: verify Hyper-V host + Linux VM before bumping version ──
  console.log(`🔍 Preflight: checking ${VM_HOST} / VM "${VM_NAME}"...`)
  try {
    const initialVmState = getVmState()
    console.log(`✓ ${VM_HOST} reachable; VM "${VM_NAME}" state: ${initialVmState}`)
  } catch (err) {
    failBanner(
      'Preflight (Linux VM host)',
      err.message,
      'Nothing was bumped or pushed. Fix connectivity to winserver/aide-linux and retry.'
    )
  }

  if (argv.includes('--preflight-only')) {
    console.log('✓ Preflight OK (--preflight-only)')
    return
  }

  // ── 2. Windows release (bumps version, builds, packs, commits, tags, pushes, uploads win) ──
  console.log('\n==================== STAGE 1/2: WINDOWS RELEASE ====================')
  const winArgs = [resolve(ROOT, 'scripts/release.mjs'), '--platform', 'win', '--full-release']
  if (tokenFile) winArgs.push('--token-file', tokenFile)
  try {
    runInherit(process.execPath, winArgs)
  } catch (err) {
    failBanner(
      'Windows release',
      err.message,
      'Fix the Windows release error and press Release again to resume.'
    )
  }

  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))
  const version = pkg.version
  console.log(`\n✓ Windows release v${version} complete. Proceeding to Linux VM release...`)

  // ── 3. Linux release on Hyper-V VM ──
  console.log('\n==================== STAGE 2/2: LINUX RELEASE ====================')
  let startedVm = false
  let linuxErr = null
  try {
    const currentState = getVmState()
    if (currentState !== 'Running') {
      startVm()
      startedVm = true
    } else {
      console.log(`✓ VM "${VM_NAME}" is already running`)
    }

    waitForLinuxSsh()

    releaseLinux(version, token)

    console.log(`\n✅ FULL RELEASE v${version} COMPLETE (Windows + Linux AppImage/deb + merged SHA256SUMS)!`)
  } catch (err) {
    linuxErr = err
  } finally {
    if (startedVm) {
      stopVm()
    }
  }

  if (linuxErr) {
    failBanner(
      `Linux release (v${version})`,
      linuxErr.message,
      `Windows v${version} is already published. Fix the Linux issue and press Release again — it will resume ONLY the Linux part without bumping version.`
    )
  }
}

main()
