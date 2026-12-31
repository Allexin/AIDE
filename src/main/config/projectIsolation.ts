import { createHash, randomBytes } from 'crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join, posix, relative, resolve, win32 } from 'path'
import { normalizePathForCompare } from '../platform'
import { getProjectUserDirectory } from './projectUserData'

export interface ProjectIsolationContext {
  readonly isolated: boolean
  readonly projectPath: string
  /** `<project>/.aide/users/<userHash>/isolated-home` (only populated/created when isolated). */
  readonly homeDir: string
  /** win32: `<homeDir>/AppData/Roaming`; posix: `<homeDir>/.config`. */
  readonly appDataDir: string
  /** win32: `<homeDir>/AppData/Local`; posix: `<homeDir>/.local/share`. */
  readonly localAppDataDir: string
  /** `<homeDir>/.local/share` */
  readonly xdgDataHome: string
  /** `<homeDir>/.config` */
  readonly xdgConfigHome: string
  /** `<homeDir>/.cache` */
  readonly xdgCacheHome: string
  /** `<homeDir>/.local/state` */
  readonly xdgStateHome: string
  /** `<homeDir>/tmp` */
  readonly tmpDir: string
  /** `<project>/.aide/users/<userHash>/aide-hooks` */
  readonly hooksDir: string
  /** `<project>/.aide/users/<userHash>/headless` */
  readonly headlessDir: string
  /** `<project>/.aide/users/<userHash>/usage-cache` */
  readonly usageCacheDir: string
  /** `<project>/.aide/users/<userHash>/aide-accounts.db` */
  readonly accountsDbPath: string
  /** `<project>/.aide/users/<userHash>/session-meta-cache.json` */
  readonly sessionMetaCachePath: string
  /** `<project>/.aide/users/<userHash>/open-sessions.json` */
  readonly openSessionsPath: string
  /** `<project>/.aide/users/<userHash>/shell-history.txt` */
  readonly shellHistoryPath: string
}

export interface ResolveProjectIsolationContextOptions {
  /** Override isolation flag instead of reading `.aide/project.json`. */
  isolated?: boolean
  /** Target OS platform for path layout (defaults to `process.platform`). */
  platform?: NodeJS.Platform
  /** Override the per-user directory (`<project>/.aide/users/<userHash>`). */
  userDir?: string
}

const AIDE_DIR_NAME = '.aide'
const PROJECT_MARKER_FILE = 'project.json'
const AIDE_GIT_EXCLUDE_ENTRY = '.aide/'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function resolveUserDirForPlatform(projectDir: string, platform: NodeJS.Platform): string {
  if (platform === process.platform) {
    return getProjectUserDirectory(projectDir)
  }
  const pathOps = platform === 'win32' ? win32 : posix
  const userSegment = basename(getProjectUserDirectory(projectDir))
  return pathOps.join(projectDir, AIDE_DIR_NAME, 'users', userSegment)
}

/** Returns true if `<projectDir>/.aide` exists on disk. */
export function hasAideProjectMarker(projectDir: string): boolean {
  if (!projectDir) return false
  return existsSync(join(projectDir, AIDE_DIR_NAME))
}

/** Returns true if a `.aide/` entry name is an in-flight `project.json.*.tmp` marker. */
export function isIsolationMarkerTempFile(entryName: string): boolean {
  return entryName.startsWith(`${PROJECT_MARKER_FILE}.`) && entryName.endsWith('.tmp')
}

/**
 * Returns true if `<projectDir>/.aide/` contains an in-flight atomic marker
 * temp file (`project.json.*.tmp`) written by `writeProjectIsolationFlag`.
 */
export function hasInFlightIsolationMarker(projectDir: string): boolean {
  if (!projectDir) return false
  try {
    const entries = readdirSync(join(projectDir, AIDE_DIR_NAME))
    return entries.some(isIsolationMarkerTempFile)
  } catch {
    return false
  }
}

/**
 * Detects whether an existing `.aide/` directory appears to be mid-initialization
 * by another process (empty directory just created by `mkdir`, or an in-flight
 * atomic temp file `project.json.*.tmp` before rename completes).
 */
export function isAideMidInitialization(projectDir: string): boolean {
  if (!projectDir) return false
  try {
    const entries = readdirSync(join(projectDir, AIDE_DIR_NAME))
    if (entries.length === 0) return true
    return entries.some(isIsolationMarkerTempFile)
  } catch {
    return false
  }
}

export type ProjectIsolationMarkerState = 'isolated' | 'standard' | 'mid-init'

export interface ResolveProjectIsolationMarkerStateOptions {
  /**
   * When true, treats an empty `.aide/` directory as `mid-init` in addition to
   * an in-flight `project.json.*.tmp` file (used during concurrent first-open
   * reconciliation when another process may have just created `.aide/`).
   * Defaults to `false` (only checks for `project.json.*.tmp`).
   */
  treatEmptyAideAsMidInit?: boolean
  /** Injectable test hooks. */
  hasInFlightMarker?: (projectDir: string) => boolean
  isMidInitialization?: (projectDir: string) => boolean
  readIsolationFlag?: (projectDir: string) => boolean
}

/**
 * Race-safely resolves the isolation marker state of a project whose `.aide/`
 * directory already exists.
 *
 * Enumerates in-flight / mid-initialization markers BEFORE reading `project.json`
 * so an atomic `rename(project.json.*.tmp, project.json)` completing between the
 * two checks can never miss both the temp file and the finalized marker.
 */
export function resolveProjectIsolationMarkerState(
  projectDir: string,
  options: ResolveProjectIsolationMarkerStateOptions = {}
): ProjectIsolationMarkerState {
  const checkPending = options.treatEmptyAideAsMidInit
    ? (options.isMidInitialization ?? isAideMidInitialization)
    : (options.hasInFlightMarker ?? hasInFlightIsolationMarker)
  const readFlag = options.readIsolationFlag ?? readProjectIsolationFlag

  const pending = checkPending(projectDir)
  const isolated = readFlag(projectDir)
  if (isolated) return 'isolated'
  if (pending) return 'mid-init'
  return 'standard'
}

/**
 * Resolves the temp directory for project-scoped operations (git/shadow temp
 * indexes, smoke runs, auth import staging). Isolated projects use
 * `<project>/.aide/users/<userHash>/isolated-home/tmp` (created if needed);
 * Standard projects use `os.tmpdir()`.
 */
export function resolveProjectTmpDir(
  projectDir?: string,
  isolation?: ProjectIsolationContext | null
): string {
  const ctx =
    isolation ??
    (projectDir ? resolveProjectIsolationContext(projectDir) : null)
  if (ctx?.isolated && ctx.tmpDir) {
    mkdirSync(ctx.tmpDir, { recursive: true })
    return ctx.tmpDir
  }
  return tmpdir()
}

/** Reads `<projectDir>/.aide/project.json` and returns whether isolation is enabled. */
export function readProjectIsolationFlag(projectDir: string): boolean {
  if (!projectDir) return false
  const markerPath = join(projectDir, AIDE_DIR_NAME, PROJECT_MARKER_FILE)
  if (!existsSync(markerPath)) return false

  try {
    const raw = readFileSync(markerPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return false
    return Boolean(parsed.isolated)
  } catch {
    return false
  }
}

/**
 * Atomically writes `<projectDir>/.aide/project.json` with the `isolated` flag,
 * preserving any unknown keys already stored in the file.
 */
export function writeProjectIsolationFlag(projectDir: string, isolated: boolean): void {
  if (!projectDir) {
    throw new Error('projectDir must be a non-empty path')
  }

  const aideDir = join(projectDir, AIDE_DIR_NAME)
  mkdirSync(aideDir, { recursive: true })
  const markerPath = join(aideDir, PROJECT_MARKER_FILE)

  let existing: Record<string, unknown> = {}
  let raw: string | undefined
  try {
    raw = readFileSync(markerPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err
    }
  }

  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isPlainObject(parsed)) {
        existing = { ...parsed }
      }
    } catch {
      existing = {}
    }
  }

  const next: Record<string, unknown> = {
    ...existing,
    isolated: Boolean(isolated)
  }

  const content = JSON.stringify(next, null, 2) + '\n'
  const tmpPath = join(
    aideDir,
    `${PROJECT_MARKER_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  )

  try {
    writeFileSync(tmpPath, content, 'utf8')
    renameSync(tmpPath, markerPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failure; rethrow original write/rename error.
    }
    throw err
  }
}

/**
 * Resolves the `ProjectIsolationContext` for a project directory.
 * For standard projects (`isolated === false`), isolated path fields are empty strings
 * so callers fall back to existing global paths.
 */
export function resolveProjectIsolationContext(
  projectDir: string,
  options: ResolveProjectIsolationContextOptions = {}
): ProjectIsolationContext {
  const isolated = options.isolated ?? readProjectIsolationFlag(projectDir)
  if (!isolated) {
    return {
      isolated: false,
      projectPath: projectDir,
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
    }
  }

  const platform = options.platform ?? process.platform
  const pathOps = platform === 'win32' ? win32 : posix
  const userDir = options.userDir ?? resolveUserDirForPlatform(projectDir, platform)

  const homeDir = pathOps.join(userDir, 'isolated-home')
  const xdgDataHome = pathOps.join(homeDir, '.local', 'share')
  const xdgConfigHome = pathOps.join(homeDir, '.config')
  const xdgCacheHome = pathOps.join(homeDir, '.cache')
  const xdgStateHome = pathOps.join(homeDir, '.local', 'state')
  const appDataDir =
    platform === 'win32' ? pathOps.join(homeDir, 'AppData', 'Roaming') : xdgConfigHome
  const localAppDataDir =
    platform === 'win32' ? pathOps.join(homeDir, 'AppData', 'Local') : xdgDataHome
  const tmpDir = pathOps.join(homeDir, 'tmp')

  return {
    isolated: true,
    projectPath: projectDir,
    homeDir,
    appDataDir,
    localAppDataDir,
    xdgDataHome,
    xdgConfigHome,
    xdgCacheHome,
    xdgStateHome,
    tmpDir,
    hooksDir: pathOps.join(userDir, 'aide-hooks'),
    headlessDir: pathOps.join(userDir, 'headless'),
    usageCacheDir: pathOps.join(userDir, 'usage-cache'),
    accountsDbPath: pathOps.join(userDir, 'aide-accounts.db'),
    sessionMetaCachePath: pathOps.join(userDir, 'session-meta-cache.json'),
    openSessionsPath: pathOps.join(userDir, 'open-sessions.json'),
    shellHistoryPath: pathOps.join(userDir, 'shell-history.txt')
  }
}

/**
 * Pre-creates all directories required for an isolated project environment,
 * including `AppData/Roaming` and `AppData/Local` on Windows.
 * No-op for standard (`isolated === false`) projects.
 */
export function ensureIsolationDirectories(ctx: ProjectIsolationContext): void {
  if (!ctx.isolated) return

  const dirs = new Set([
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
  ])

  for (const dir of dirs) {
    if (dir) {
      mkdirSync(dir, { recursive: true })
    }
  }
}

/**
 * Builds the defense-in-depth base environment overrides for child processes
 * launched inside an isolated project.
 * Returns `{}` for standard (`isolated === false`) projects.
 */
export function buildBaseIsolationEnv(
  ctx: ProjectIsolationContext,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  if (!ctx.isolated) return {}

  const env: Record<string, string> = {
    USERPROFILE: ctx.homeDir,
    HOME: ctx.homeDir,
    APPDATA: ctx.appDataDir,
    LOCALAPPDATA: ctx.localAppDataDir,
    XDG_DATA_HOME: ctx.xdgDataHome,
    XDG_CONFIG_HOME: ctx.xdgConfigHome,
    XDG_CACHE_HOME: ctx.xdgCacheHome,
    XDG_STATE_HOME: ctx.xdgStateHome,
    TMP: ctx.tmpDir,
    TEMP: ctx.tmpDir,
    TMPDIR: ctx.tmpDir
  }

  if (platform === 'win32') {
    const normalizedHome = ctx.homeDir
      .replace(/^\\\\\?\\UNC\\/i, '\\\\')
      .replace(/^\\\\\?\\/, '')
      .replace(/\//g, '\\')
    const driveMatch = normalizedHome.match(/^([A-Za-z]:)(\\.*)?$/)
    if (driveMatch) {
      env.HOMEDRIVE = driveMatch[1]
      env.HOMEPATH = driveMatch[2] || '\\'
    } else {
      env.HOMEDRIVE = ''
      env.HOMEPATH = normalizedHome
    }
  }

  return env
}

/**
 * Builds an environment-override map setting each listed variable name — plus
 * any case-variant key (or optional prefix-matched key, case-insensitively)
 * currently present in `parentEnv` (e.g. `openai_api_key` on Windows) — to
 * `undefined` so child-process env builders strip them.
 */
export function buildCaseInsensitiveEnvUnsets(
  names: readonly string[],
  parentEnv: NodeJS.ProcessEnv = process.env,
  prefixes?: readonly string[]
): Record<string, undefined> {
  const overrides: Record<string, undefined> = {}
  const upperNames = new Set(names.map((name) => name.toUpperCase()))
  const upperPrefixes = prefixes?.map((prefix) => prefix.toUpperCase()) ?? []
  for (const name of names) {
    overrides[name] = undefined
  }
  for (const key of Object.keys(parentEnv)) {
    const upperKey = key.toUpperCase()
    if (
      upperNames.has(upperKey) ||
      upperPrefixes.some((prefix) => upperKey.startsWith(prefix))
    ) {
      overrides[key] = undefined
    }
  }
  return overrides
}

/**
 * Applies isolation environment overrides to `targetEnv` in place, matching
 * existing keys case-insensitively so mixed-case inherited variables (e.g.
 * `openai_api_key` or `cursor_config_dir`) are removed before applying unsets
 * or replacements.
 */
export function applyIsolationEnvOverrides(
  targetEnv: Record<string, string | undefined>,
  overrides: Record<string, string | undefined>
): void {
  const existingByUpper = new Map<string, string[]>()
  for (const existingKey of Object.keys(targetEnv)) {
    const upper = existingKey.toUpperCase()
    const list = existingByUpper.get(upper)
    if (list) list.push(existingKey)
    else existingByUpper.set(upper, [existingKey])
  }

  for (const [key, value] of Object.entries(overrides)) {
    const upper = key.toUpperCase()
    const matches = existingByUpper.get(upper)
    if (matches) {
      for (const match of matches) {
        delete targetEnv[match]
      }
      existingByUpper.delete(upper)
    }
    if (value !== undefined) {
      targetEnv[key] = value
      existingByUpper.set(upper, [key])
    }
  }
}

interface GitExcludeTarget {
  excludePath: string
  /** POSIX-style path of `projectDir` relative to the repo/worktree root (`''` at root). */
  relPathFromRoot: string
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function resolveGitExcludeTarget(projectDir: string): GitExcludeTarget | null {
  if (!projectDir || !existsSync(projectDir)) return null

  const resolvedProject = resolve(projectDir)
  let current = resolvedProject

  while (true) {
    const dotGitPath = join(current, '.git')
    if (existsSync(dotGitPath)) {
      let stat
      try {
        stat = statSync(dotGitPath)
      } catch {
        return null
      }

      const relPathFromRoot = relative(current, resolvedProject).replace(/\\/g, '/')

      if (stat.isDirectory()) {
        return {
          excludePath: join(dotGitPath, 'info', 'exclude'),
          relPathFromRoot
        }
      }

      if (stat.isFile()) {
        let content: string
        try {
          content = readFileSync(dotGitPath, 'utf8')
        } catch {
          return null
        }

        const match = content.match(/^\s*gitdir:\s*(.+?)\s*$/m)
        if (!match || !match[1]) return null

        const gitDir = resolve(current, match[1])
        if (!isDirectory(gitDir)) return null

        // Linked worktrees store `info/exclude` in the shared common git directory (`commondir`).
        const commonDirFile = join(gitDir, 'commondir')
        if (existsSync(commonDirFile)) {
          try {
            if (statSync(commonDirFile).isFile()) {
              const rawCommon = readFileSync(commonDirFile, 'utf8').trim()
              if (rawCommon) {
                const commonDir = resolve(gitDir, rawCommon)
                if (isDirectory(commonDir)) {
                  return {
                    excludePath: join(commonDir, 'info', 'exclude'),
                    relPathFromRoot
                  }
                }
              }
            }
          } catch {
            // Fall through to gitDir directly if commondir cannot be read.
          }
        }

        return {
          excludePath: join(gitDir, 'info', 'exclude'),
          relPathFromRoot
        }
      }

      return null
    }

    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  return null
}

/**
 * Strips unescaped trailing ASCII spaces (`0x20`) per gitignore rules.
 * Preserves leading whitespace, trailing tabs, and backslash-escaped trailing spaces.
 */
function stripGitTrailingSpaces(line: string): string {
  let end = line.length
  while (end > 0 && line[end - 1] === ' ') {
    let backslashes = 0
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i--) {
      backslashes++
    }
    if (backslashes % 2 === 1) break
    end--
  }
  return line.slice(0, end)
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

/**
 * Translates a gitignore/fnmatch glob pattern into both case-sensitive and case-insensitive RegExps.
 * Returns `null` when a pattern contains constructs that cannot be evaluated reliably across
 * Git's `wildmatch` modes (such as POSIX character classes `[[:punct:]]`, malformed brackets,
 * or negated character classes whose matching depends on case folding), allowing callers to
 * conservatively treat the negation as canceling a prior exclusion.
 */
function gitGlobToRegExps(pattern: string): { sensitive: RegExp; insensitive: RegExp } | null {
  let out = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      if (i + 1 >= pattern.length) return null
      out += escapeRegExpChar(pattern[++i])
    } else if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '[') {
      let j = i + 1
      let negated = false
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) {
        negated = true
        j++
      }
      let classBody = ''
      let closed = false
      let first = true
      while (j < pattern.length) {
        const c = pattern[j]
        if (
          c === '[' &&
          j + 1 < pattern.length &&
          (pattern[j + 1] === ':' || pattern[j + 1] === '.' || pattern[j + 1] === '=')
        ) {
          return null
        }
        if (c === ']' && !first) {
          closed = true
          break
        }
        first = false
        if (c === '\\') {
          if (j + 1 >= pattern.length) return null
          const escaped = pattern[++j]
          if (escaped === '/') return null
          classBody +=
            escaped === ']' || escaped === '\\' || escaped === '-' || escaped === '^'
              ? `\\${escaped}`
              : escaped
        } else if (c === '/') {
          return null
        } else if (c === '^') {
          classBody += '\\^'
        } else if (c === ']') {
          classBody += '\\]'
        } else {
          classBody += c
        }
        j++
      }
      if (!closed) return null
      if (negated) {
        // Git's wildmatch case-folding inside negated bracket classes (e.g. `[!A]`) differs from
        // JS `/i` regex semantics; conservatively bail out when letters or ranges appear.
        if (/[A-Za-z]/.test(classBody) || classBody.includes('-')) return null
        out += `(?!/)[^${classBody}]`
      } else {
        if (!classBody) return null
        out += `[${classBody}]`
      }
      i = j
    } else {
      out += escapeRegExpChar(ch)
    }
  }
  out += '$'
  try {
    return {
      sensitive: new RegExp(out),
      insensitive: new RegExp(out, 'i')
    }
  } catch {
    return null
  }
}

function negationMatchesAideDir(negationPattern: string, relPathFromRoot: string): boolean {
  const body = negationPattern.slice(1)
  const bodyWithoutTrailingSlash = body.endsWith('/') ? body.slice(0, -1) : body
  if (!bodyWithoutTrailingSlash) return false

  if (!bodyWithoutTrailingSlash.includes('/')) {
    const res = gitGlobToRegExps(bodyWithoutTrailingSlash)
    return res === null ? true : res.sensitive.test(AIDE_DIR_NAME) || res.insensitive.test(AIDE_DIR_NAME)
  }

  const anchored = bodyWithoutTrailingSlash.startsWith('/')
    ? bodyWithoutTrailingSlash.slice(1)
    : bodyWithoutTrailingSlash
  const res = gitGlobToRegExps(anchored)
  if (res === null) return true
  const targetPath = relPathFromRoot ? `${relPathFromRoot}/${AIDE_DIR_NAME}` : AIDE_DIR_NAME
  return res.sensitive.test(targetPath) || res.insensitive.test(targetPath)
}

function alreadyExcludesAide(content: string, relPathFromRoot: string): boolean {
  const atRepoRoot = relPathFromRoot === ''
  const positivePatterns = new Set<string>(['.aide/', '.aide', '**/.aide/', '**/.aide'])
  if (atRepoRoot) {
    positivePatterns.add('/.aide/')
    positivePatterns.add('/.aide')
  } else {
    positivePatterns.add(`/${relPathFromRoot}/.aide/`)
    positivePatterns.add(`/${relPathFromRoot}/.aide`)
    positivePatterns.add(`${relPathFromRoot}/.aide/`)
    positivePatterns.add(`${relPathFromRoot}/.aide`)
  }

  let excluded = false
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    if (!rawLine || rawLine.startsWith('#')) continue
    const pattern = stripGitTrailingSpaces(rawLine)
    if (!pattern) continue

    if (positivePatterns.has(pattern)) {
      excluded = true
    } else if (pattern.startsWith('!') && negationMatchesAideDir(pattern, relPathFromRoot)) {
      excluded = false
    }
  }
  return excluded
}

/**
 * If `projectDir` is inside a git repository or linked worktree, idempotently
 * ensures `.aide/` is listed in the repository's `info/exclude` file.
 */
export function ensureAideGitExclude(projectDir: string): void {
  const target = resolveGitExcludeTarget(projectDir)
  if (!target) return

  const { excludePath, relPathFromRoot } = target
  mkdirSync(dirname(excludePath), { recursive: true })

  const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
  if (alreadyExcludesAide(existing, relPathFromRoot)) return

  const eol = existing.includes('\r\n') ? '\r\n' : '\n'
  let updated: string
  if (existing.length === 0) {
    updated = `${AIDE_GIT_EXCLUDE_ENTRY}${eol}`
  } else if (existing.endsWith('\n')) {
    updated = `${existing}${AIDE_GIT_EXCLUDE_ENTRY}${eol}`
  } else {
    updated = `${existing}${eol}${AIDE_GIT_EXCLUDE_ENTRY}${eol}`
  }

  writeFileSync(excludePath, updated, 'utf8')
}

/**
 * Returns `projectDir` unchanged for standard projects, or `[isolated:<8-char-sha256>]`
 * for isolated projects so diagnostics never leak isolated paths.
 */
export function redactProjectPathForDiagnostics(
  projectDir: string,
  isolated: boolean,
  platform: NodeJS.Platform = process.platform
): string {
  if (!isolated) return projectDir
  const normalized = normalizePathForCompare(projectDir, platform)
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 8)
  return `[isolated:${hash}]`
}
