import { createHash } from 'crypto'
import { createWriteStream, existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join, posix } from 'path'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import type { ReadableStream as WebReadableStream } from 'stream/web'

export interface ReleaseAsset {
  name: string
  url: string
}

export interface InstallAssets {
  archive: ReleaseAsset
  checksums: ReleaseAsset
}

export const CHECKSUMS_ASSET = 'SHA256SUMS'
const DOWNLOAD_URL_PREFIX = 'https://github.com/Allexin/AIDE/releases/download/'

/** Expected release artifact filename for in-place self-update on `platform`, or null if unsupported. */
export function installAssetName(version: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32') return `AIDE-windows-x64-${version}-portable.7z`
  if (platform === 'linux') return `AIDE-linux-x64-${version}.AppImage`
  return null
}

/** The assets a self-update needs, or null: older releases have no checksums and stay manual. */
export function selectInstallAssets(
  assets: ReleaseAsset[] | undefined,
  version: string,
  platform: NodeJS.Platform = process.platform
): InstallAssets | null {
  const assetName = installAssetName(version, platform)
  if (!assetName) return null
  const find = (name: string): ReleaseAsset | undefined =>
    assets?.find((asset) => asset.name === name && asset.url.startsWith(DOWNLOAD_URL_PREFIX))
  const legacyName = platform === 'win32' ? `AIDE-${version}-portable.7z` : `AIDE-${version}-x86_64.AppImage`
  const archive = find(assetName) ?? find(legacyName)
  const checksums = find(CHECKSUMS_ASSET)
  return archive && checksums ? { archive, checksums } : null
}

function isExecInsideAppDir(execPath: string, appDir: string): boolean {
  const cleanExec = safeRealpath(execPath).replace(/\/+$/, '')
  const cleanAppDir = safeRealpath(appDir).replace(/\/+$/, '')
  if (!cleanExec || !cleanAppDir) return false
  const prefix = cleanAppDir === '/' ? '/' : `${cleanAppDir}/`
  return cleanExec.startsWith(prefix)
}

/**
 * Whether in-place self-update is available for this runtime:
 * - Windows: packaged portable build
 * - Linux: packaged AppImage (`APPIMAGE` and `APPDIR` set, and `execPath` lives inside `APPDIR`
 *   so a `.deb` installation launched from an AppImage integrated terminal is not misidentified);
 *   `.deb` and dev runs stay notify-only
 */
export function isSelfUpdateSupported(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath
): boolean {
  if (!isPackaged) return false
  if (platform === 'win32') return true
  if (platform === 'linux') {
    const appImage = env.APPIMAGE?.trim()
    const appDir = env.APPDIR?.trim()
    if (!appImage || !appDir) return false
    return isExecInsideAppDir(execPath, appDir)
  }
  return false
}

/**
 * Writable directory for staging downloads, `apply.json`, `started`, `result.json`, and `helper.log`.
 * On Linux AppImage, `dirname(process.execPath)` is inside a read-only `/tmp/.mount_*` FUSE mount,
 * so staging and protocol files live under `userData/self-update/<appImageHash>` to isolate
 * transactions between different AppImages sharing the same user profile.
 */
export function resolveUpdateDir(
  platform: NodeJS.Platform,
  execPath: string,
  userDataDir: string,
  appImagePath?: string
): string {
  if (platform === 'linux') {
    const base = join(userDataDir, 'self-update')
    if (appImagePath && appImagePath.trim().length > 0) {
      const key = createHash('sha256').update(safeRealpath(appImagePath)).digest('hex').slice(0, 16)
      return join(base, key)
    }
    return base
  }
  return join(dirname(execPath), '.update')
}

/**
 * Detect whether the current Linux AppImage was launched in FUSE-free extract-and-run mode
 * (`--appimage-extract-and-run` or `APPIMAGE_EXTRACT_AND_RUN=1`). The AppImage runtime
 * consumes `--appimage-extract-and-run` before Electron sees `process.argv`, so we also
 * inspect `APPDIR` (`appimage_extracted_*`) and `/proc/self/mountinfo`.
 */
export function detectAppImageExtractAndRun(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  mountinfo?: string | null
): boolean {
  if (env.APPIMAGE_EXTRACT_AND_RUN && env.APPIMAGE_EXTRACT_AND_RUN !== '0') return true
  if (argv.includes('--appimage-extract-and-run')) return true
  const appDir = env.APPDIR?.replace(/\/+$/, '')
  if (!appDir) return false
  const base = posix.basename(appDir)
  if (base.startsWith('appimage_extracted_')) return true
  if (mountinfo !== undefined) {
    return mountinfo !== null && !isMountPointInMountinfo(appDir, mountinfo)
  }
  try {
    return !isMountPointInMountinfo(appDir, readFileSync('/proc/self/mountinfo', 'utf8'))
  } catch {
    return false
  }
}

function isMountPointInMountinfo(targetPath: string, mountinfo: string): boolean {
  const normalized = targetPath.replace(/\/+$/, '') || '/'
  for (const line of mountinfo.split('\n')) {
    if (!line) continue
    const fields = line.split(' ')
    if (fields.length < 5) continue
    const mountPoint = fields[4].replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)))
    if ((mountPoint.replace(/\/+$/, '') || '/') === normalized) return true
  }
  return false
}

/** The hash of `fileName` in a `sha256sum`-format file, lower-cased, or null. */
export function findChecksum(text: string, fileName: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (match && match[2] === fileName) return match[1].toLowerCase()
  }
  return null
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>

/** Stream `url` into `dest` and return the SHA-256 of what arrived. */
export async function downloadFile(
  fetchFn: FetchLike,
  url: string,
  dest: string,
  options: { signal?: AbortSignal; onProgress?: (received: number, total: number | null) => void } = {}
): Promise<string> {
  const response = await fetchFn(url, { signal: options.signal })
  if (!response.ok || !response.body) throw new Error(`Download failed: HTTP ${response.status}`)
  const length = Number(response.headers.get('content-length'))
  const total = Number.isFinite(length) && length > 0 ? length : null

  const hash = createHash('sha256')
  let received = 0
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk)
      received += chunk.length
      options.onProgress?.(received, total)
      done(null, chunk)
    }
  })
  await pipeline(Readable.fromWeb(response.body as WebReadableStream), meter, createWriteStream(dest), { signal: options.signal })
  if (total !== null && received !== total) throw new Error(`Download incomplete: ${received} of ${total} bytes`)
  return hash.digest('hex')
}

/** The folder of an unpacked build: the archive root, or its only subfolder. Null when it is not a build. */
export function findBuildRoot(unpackedDir: string, exeName: string): string | null {
  const isBuild = (dir: string): boolean =>
    existsSync(join(dir, exeName)) && existsSync(join(dir, 'resources', 'app.asar'))
  if (isBuild(unpackedDir)) return unpackedDir
  const entries = readdirSync(unpackedDir)
  if (entries.length !== 1) return null
  const only = join(unpackedDir, entries[0])
  return statSync(only).isDirectory() && isBuild(only) ? only : null
}

export interface AideProcess {
  pid: number
  commandLine: string | null
  title?: string | null
}

/**
 * Other AIDE instances among the processes of one executable. The rest are not
 * instances: Chromium's helpers carry `--type=`, an MCP shim runs the same exe in Node mode.
 */
export function otherInstances(processes: AideProcess[], selfPid: number): AideProcess[] {
  return processes.filter((process) =>
    process.pid !== selfPid &&
    !process.commandLine?.includes('--type=') &&
    !process.commandLine?.includes('aide-mcp.cjs'))
}

/** Parse a NUL-delimited Linux `/proc/<pid>/environ` payload into key/value pairs. */
export function parseProcEnviron(content: Buffer | string): Record<string, string> {
  const text = typeof content === 'string' ? content : content.toString('utf8')
  const env: Record<string, string> = {}
  for (const entry of text.split('\0')) {
    if (!entry) continue
    const eq = entry.indexOf('=')
    if (eq <= 0) continue
    env[entry.slice(0, eq)] = entry.slice(eq + 1)
  }
  return env
}

/** Parse a NUL-delimited Linux `/proc/<pid>/cmdline` payload into a space-joined string, or null if empty. */
export function parseProcCmdline(content: Buffer | string): string | null {
  const text = typeof content === 'string' ? content : content.toString('utf8')
  const parts = text.split('\0')
  while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  return parts.length > 0 ? parts.join(' ') : null
}

/** Resolve symlinks best-effort, falling back to the original path if the target cannot be resolved. */
export function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return filePath
  }
}

export interface LinuxProcOptions {
  procRoot?: string
  readExe?: (pidDir: string) => string | null
  realpath?: (filePath: string) => string
}

function defaultReadProcExe(pidDir: string): string | null {
  try {
    return readlinkSync(join(pidDir, 'exe'))
  } catch {
    return null
  }
}

/**
 * Inspect Linux `/proc` to find AIDE Electron processes running from `targetAppImage`.
 * Checks both `APPIMAGE` in `/proc/<pid>/environ` AND that `/proc/<pid>/exe` is the
 * Electron binary (`exeName`) inside that process's `APPDIR` so child shells/tools
 * spawned in AIDE's terminal (which inherit `APPIMAGE`) and the AppImage FUSE runtime
 * parent are not misidentified as AIDE instances.
 */
export function listLinuxAppImageProcesses(
  targetAppImage: string,
  exeName: string,
  options: LinuxProcOptions = {}
): AideProcess[] {
  const procRoot = options.procRoot ?? '/proc'
  const readExe = options.readExe ?? defaultReadProcExe
  const resolvePath = options.realpath ?? safeRealpath
  const canonicalTarget = resolvePath(targetAppImage)

  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch {
    return []
  }

  const found: AideProcess[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    const pidDir = join(procRoot, entry)

    let rawEnv: Buffer
    try {
      rawEnv = readFileSync(join(pidDir, 'environ'))
    } catch {
      continue
    }
    const env = parseProcEnviron(rawEnv)
    if (!env.APPIMAGE || !env.APPDIR) continue
    // Node-mode helpers (MCP shims, post-hook.cjs) run the Electron binary with ELECTRON_RUN_AS_NODE=1
    // and are never interactive AIDE GUI instances.
    if (env.ELECTRON_RUN_AS_NODE === '1') continue
    if (resolvePath(env.APPIMAGE) !== canonicalTarget) continue

    const rawExe = readExe(pidDir)
    if (!rawExe) continue
    const cleanExe = rawExe.replace(/ \(deleted\)$/, '')
    const expectedExe = posix.join(env.APPDIR.replace(/\/+$/, '') || '/', exeName)
    if (cleanExe !== expectedExe) continue

    let commandLine: string | null = null
    try {
      commandLine = parseProcCmdline(readFileSync(join(pidDir, 'cmdline')))
    } catch {
      // process may have exited or cmdline unreadable
    }
    found.push({ pid, commandLine, title: null })
  }
  return found
}

export const STAGING_PREFIX = 'staging-'
export const APPLY_CONFIG = 'apply.json'
/**
 * PowerShell launcher command used on Windows to spawn `apply-update.ps1` detached with a hidden console.
 * Spawning `powershell.exe` directly with Node's `detached: true` sets `DETACHED_PROCESS` (no console),
 * causing Windows PowerShell 5.1 to exit immediately with code 0 without executing `-File`.
 * Paths are passed via env vars (`AIDE_UPDATE_PS`, `AIDE_UPDATE_SCRIPT`, `AIDE_UPDATE_CONFIG`, `AIDE_UPDATE_DIR`).
 */
export const WINDOWS_HELPER_LAUNCH_COMMAND =
  'Start-Process -FilePath $env:AIDE_UPDATE_PS -WorkingDirectory $env:AIDE_UPDATE_DIR -WindowStyle Hidden ' +
  '-ArgumentList (\'-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\' + $env:AIDE_UPDATE_SCRIPT + \'" -ConfigPath "\' + $env:AIDE_UPDATE_CONFIG + \'"\')'
const STARTED_MARKER = 'started'
const RESULT_FILE = 'result.json'
const HELPER_LOG = 'helper.log'
const HELPER_PID = 'helper.pid'

export interface SettleContext {
  /** Canonical (or raw) path of the running AppImage, used to bind Linux transactions to one AppImage. */
  appImagePath?: string
  /** Attempt token passed by `apply-update.sh` only to the replacement launch. */
  attemptId?: string
}

export interface SettledUpdate {
  /** Why the last update did not apply; the previous version is running again. */
  error?: string
  /** What the helper logged about that failure. */
  log?: string
}

function readResult(path: string): { ok?: boolean; error?: string } {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as { ok?: boolean; error?: string }
  } catch {
    return { ok: false, error: 'The update helper left an unreadable result.' }
  }
}

function readApplyMeta(path: string): { appImagePath?: string; attemptId?: string } {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { appImagePath?: unknown; attemptId?: unknown }
    return {
      appImagePath: typeof parsed.appImagePath === 'string' && parsed.appImagePath ? parsed.appImagePath : undefined,
      attemptId: typeof parsed.attemptId === 'string' && parsed.attemptId ? parsed.attemptId : undefined
    }
  } catch {
    return {}
  }
}

function isHelperAlive(updateDir: string, isAlive: (pid: number) => boolean): boolean {
  const pidPath = join(updateDir, HELPER_PID)
  if (!existsSync(pidPath)) return false
  try {
    const pid = Number(readFileSync(pidPath, 'utf8').trim())
    return Number.isInteger(pid) && pid > 0 && isAlive(pid)
  } catch {
    return false
  }
}

/**
 * Remove a file or directory without Electron's asar fs wrapper intercepting `.asar` files.
 * Electron patches `fs` so `.asar` archives look like read-only virtual directories, causing
 * `rmSync(..., { recursive: true })` to fail with `ENOTEMPTY` on staged/old builds containing `app.asar`.
 */
export function rmSyncNoAsar(target: string, options?: Parameters<typeof rmSync>[1]): void {
  const proc = process as { noAsar?: boolean }
  const prev = proc.noAsar
  proc.noAsar = true
  try {
    rmSync(target, options)
  } finally {
    if (prev === undefined) delete proc.noAsar
    else proc.noAsar = prev
  }
}

/**
 * Called at every start. Reports to the helper when it is waiting for this version
 * (`started`), reads its result when it has finished, and removes what is left over.
 * A staging folder of a live process belongs to another instance's download and stays.
 * On Linux AppImage, `apply.json` carries `appImagePath` and `attemptId` so an unrelated
 * launch cannot acknowledge startup or clean up another update transaction.
 */
export function settleUpdateFolder(
  updateDir: string,
  isAlive: (pid: number) => boolean,
  context?: SettleContext
): SettledUpdate {
  if (!existsSync(updateDir)) return {}

  const applyPath = join(updateDir, APPLY_CONFIG)
  if (existsSync(applyPath)) {
    const applyMeta = readApplyMeta(applyPath)
    if (applyMeta.appImagePath) {
      const currentAppImage = context?.appImagePath ? safeRealpath(context.appImagePath) : null
      if (!currentAppImage || currentAppImage !== safeRealpath(applyMeta.appImagePath)) {
        return {}
      }
    }

    const resultPath = join(updateDir, RESULT_FILE)
    const startedPath = join(updateDir, STARTED_MARKER)
    if (!existsSync(resultPath) && !existsSync(startedPath)) {
      if (applyMeta.attemptId) {
        if (context?.attemptId !== applyMeta.attemptId) {
          // Unrelated launch (e.g. second instance started before replacement launched):
          // do not acknowledge startup or remove the active transaction.
          return {}
        }
        writeFileSync(startedPath, applyMeta.attemptId, 'utf8')
        return {}
      }
      // First start after the swap: the helper is waiting for this.
      writeFileSync(startedPath, String(process.pid), 'utf8')
      return {}
    }
    const settled: SettledUpdate = {}
    if (existsSync(resultPath)) {
      const result = readResult(resultPath)
      if (!result.ok) {
        settled.error = result.error || 'The update was not applied.'
        const logPath = join(updateDir, HELPER_LOG)
        if (existsSync(logPath)) settled.log = readFileSync(logPath, 'utf8').slice(-4000)
      }
    } else if (isHelperAlive(updateDir, isAlive)) {
      // Replacement already wrote `started` and the helper is still finalizing result.json.
      return {}
    }
    rmSyncNoAsar(updateDir, { recursive: true, force: true })
    return settled
  }

  for (const name of readdirSync(updateDir)) {
    const pid = name.startsWith(STAGING_PREFIX) ? Number(name.slice(STAGING_PREFIX.length)) : NaN
    if (!Number.isInteger(pid) || !isAlive(pid)) rmSyncNoAsar(join(updateDir, name), { recursive: true, force: true })
  }
  if (readdirSync(updateDir).length === 0) rmSyncNoAsar(updateDir, { recursive: true, force: true })
  return {}
}
