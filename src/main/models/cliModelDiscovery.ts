import { existsSync, readFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { gunzipSync } from 'zlib'
import {
  applyIsolationEnvOverrides,
  buildBaseIsolationEnv,
  ensureIsolationDirectories,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import { resolveAntigravityExecutable } from '../pipeline/headless/antigravityHeadless'
import { resolveExecutable } from '../pipeline/headless/common'
import { resolveCursorExecutable } from '../pipeline/headless/cursorHeadless'
import { resolveOpenCodeExecutable } from '../pipeline/headless/openCodeHeadless'
import { runProcess } from '../pipeline/processRunner'
import { assertToolAllowedInProject } from '../pty/cliTools/isolationGuard'
import { getDbPath as getOpenCodeDbPath, getOpenCodeDataDir } from '../pty/cliTools/openCodeScanner'
import { getToolById } from '../pty/cliTools/registry'
import type { CliModelCatalogSource, CliModelInfo } from '../../shared/cliModelsTypes'

export type CliModelDiscoverySource = CliModelCatalogSource

export type DiscoverCliModelsResult =
  | { ok: true; models: CliModelInfo[]; source: CliModelDiscoverySource }
  | { ok: false; error: string }

export interface CliDiscoveryExecutable {
  command: string
  args?: string[]
}

export interface RunDiscoveryCommandParams {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  label: string
}

export interface RunDiscoveryCommandResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  spawnError: string | null
  stdout: string
  stderr: string
}

export interface DiscoverCliModelsOptions {
  isolation?: ProjectIsolationContext | null
  timeoutMs?: number
  /** Injectable base env (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv
  /** Injectable home directory for fallback path resolution (defaults to `os.homedir()`). */
  homeDir?: string
  /** Injectable executable override (primarily for tests). */
  executable?: CliDiscoveryExecutable | null
  /** Injectable override for tool proxy env overrides (defaults to `getToolById(cliId)?.getEnvOverrides?.()`). */
  getToolEnvOverrides?: (cliId: string) => Record<string, string>
  /** Injectable override for tool isolation env overrides. */
  getToolIsolationEnvOverrides?: (
    cliId: string,
    isolation: ProjectIsolationContext
  ) => Record<string, string | undefined>
  /** Injectable subprocess runner (defaults to `runDiscoveryCommand`). */
  runCommand?: (params: RunDiscoveryCommandParams) => Promise<RunDiscoveryCommandResult>
  /** Injectable OpenCode SQLite DB path override (primarily for tests). */
  openCodeDbPath?: string
}

export interface OpenCodeCatalogModelMeta {
  name?: string
}

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 20_000

const MAX_CAPTURE_CHARS = 4 * 1024 * 1024
const OPENCODE_CATALOG_KV_KEY = 'models-dev:v7:catalog'

const AUTO_CHECK_SUPPORTED_CLIS = new Set([
  'antigravity',
  'codex',
  'open-code',
  'cursor-agent',
  'devin'
])

/**
 * Standard Claude Code model aliases. Claude Code has no live CLI model list command,
 * so discovery returns these built-in aliases with `source: 'aliases'`.
 */
export const CLAUDE_CODE_MODEL_ALIASES: readonly CliModelInfo[] = Object.freeze([
  Object.freeze({ id: 'opus', name: 'Claude Opus' }),
  Object.freeze({ id: 'sonnet', name: 'Claude Sonnet' }),
  Object.freeze({ id: 'haiku', name: 'Claude Haiku' }),
  Object.freeze({ id: 'opus[1m]', name: 'Claude Opus (1M context)' }),
  Object.freeze({ id: 'sonnet[1m]', name: 'Claude Sonnet (1M context)' })
])

export function getClaudeCodeModelAliases(): CliModelInfo[] {
  return CLAUDE_CODE_MODEL_ALIASES.map((entry) => ({ ...entry }))
}

/**
 * Whether `cliId` supports automated background model discovery checks.
 * Returns `false` for `claude-code` (static aliases only) and unsupported CLIs,
 * and `true` for the other 5 headless CLIs.
 */
export function supportsModelAutoCheck(cliId: string): boolean {
  return AUTO_CHECK_SUPPORTED_CLIS.has(cliId)
}

// ── Text / ANSI helpers ───────────────────────────────────────────────────────

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_TWO_BYTE_RE = /\x1b[@-Z\\-_]/g
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g
const TRAILING_STATUS_TAG_RE = /(?:\s*\((?:default|current)\))+$/i

function stripAnsiAndZeroWidth(text: string): string {
  return text
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_TWO_BYTE_RE, '')
    .replace(ZERO_WIDTH_RE, '')
}

/**
 * Splits CLI output into cleaned lines, stripping ANSI escapes, zero-width
 * characters, Windows CR line endings, and inline carriage-return spinner overwrites.
 */
function splitCleanLines(text: string): string[] {
  const cleaned = stripAnsiAndZeroWidth(text)
  return cleaned.split('\n').map((rawLine) => {
    const withoutTrailingCr = rawLine.replace(/\r+$/, '')
    const crIndex = withoutTrailingCr.lastIndexOf('\r')
    return crIndex >= 0 ? withoutTrailingCr.slice(crIndex + 1) : withoutTrailingCr
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isGzipBuffer(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
}

// ── Pure per-CLI parsers ──────────────────────────────────────────────────────

/**
 * Parses `agy models` stdout (`id\tDisplay Name` per line).
 * Skips blank lines and non-tabbed status/header lines containing whitespace.
 */
export function parseAntigravityModelsOutput(stdout: string): CliModelInfo[] {
  const models: CliModelInfo[] = []
  const seen = new Set<string>()

  for (const line of splitCleanLines(stdout)) {
    const tabIdx = line.indexOf('\t')
    if (tabIdx >= 0) {
      const id = line.slice(0, tabIdx).trim()
      if (!id || /\s/.test(id) || seen.has(id)) continue
      seen.add(id)
      const name = line.slice(tabIdx + 1).replace(/\s+/g, ' ').trim()
      models.push(name ? { id, name } : { id })
      continue
    }

    const trimmed = line.trim()
    if (!trimmed || /\s/.test(trimmed)) continue
    if (trimmed.endsWith(':') || trimmed.endsWith('...')) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    models.push({ id: trimmed })
  }

  return models
}

/**
 * Parses Codex's local `CODEX_HOME/models_cache.json` contents (`models[].slug`, `display_name`).
 */
export function parseCodexModelsCache(jsonText: string): CliModelInfo[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return []
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.models)) {
    return []
  }

  const models: CliModelInfo[] = []
  const seen = new Set<string>()
  for (const item of parsed.models) {
    if (!isPlainObject(item)) continue
    const slug = typeof item.slug === 'string' ? item.slug.trim() : ''
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    const displayName = typeof item.display_name === 'string' ? item.display_name.trim() : ''
    models.push(displayName ? { id: slug, name: displayName } : { id: slug })
  }

  return models
}

function addOpenCodeProviderModels(
  out: Map<string, OpenCodeCatalogModelMeta>,
  providerId: string,
  modelsField: unknown
): void {
  if (Array.isArray(modelsField)) {
    for (const rawModel of modelsField) {
      if (!isPlainObject(rawModel)) continue
      const mProvider =
        (typeof rawModel.providerID === 'string' && rawModel.providerID.trim()) || providerId
      const mId =
        (typeof rawModel.id === 'string' && rawModel.id.trim()) ||
        (typeof rawModel.modelID === 'string' && rawModel.modelID.trim()) ||
        ''
      const mName = typeof rawModel.name === 'string' ? rawModel.name.trim() : ''
      if (!mProvider || !mId || !mName) continue
      const key = mId.startsWith(`${mProvider}/`) ? mId : `${mProvider}/${mId}`
      if (!out.has(key)) out.set(key, { name: mName })
    }
    return
  }

  if (isPlainObject(modelsField)) {
    for (const [modelKey, rawModel] of Object.entries(modelsField)) {
      if (!isPlainObject(rawModel)) continue
      const mProvider =
        (typeof rawModel.providerID === 'string' && rawModel.providerID.trim()) || providerId
      const mId =
        (typeof rawModel.id === 'string' && rawModel.id.trim()) ||
        (typeof rawModel.modelID === 'string' && rawModel.modelID.trim()) ||
        modelKey.trim()
      const mName = typeof rawModel.name === 'string' ? rawModel.name.trim() : ''
      if (!mProvider || !mId || !mName) continue
      const key = mId.startsWith(`${mProvider}/`) ? mId : `${mProvider}/${mId}`
      if (!out.has(key)) out.set(key, { name: mName })
    }
  }
}

function decodeOpenCodeCatalogBaseField(base: unknown): unknown {
  if (typeof base === 'string') {
    const trimmed = base.trim()
    if (!trimmed) return null
    try {
      const buf = Buffer.from(trimmed, 'base64')
      if (isGzipBuffer(buf)) {
        return JSON.parse(gunzipSync(buf).toString('utf8'))
      }
    } catch {
      // fall through to plain JSON attempt
    }
    try {
      return JSON.parse(trimmed)
    } catch {
      return null
    }
  }

  if (Buffer.isBuffer(base) || base instanceof Uint8Array) {
    const buf = Buffer.from(base)
    try {
      const text = isGzipBuffer(buf) ? gunzipSync(buf).toString('utf8') : buf.toString('utf8')
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  if (base && typeof base === 'object') {
    return base
  }

  return null
}

/**
 * Pure parser for the OpenCode `kv['models-dev:v7:catalog']` row value.
 * Decodes the gzipped (base64 or raw buffer) `base` JSON payload and indexes
 * human-readable display names by `provider/model` ID.
 */
export function parseOpenCodeCatalogBase(rawValue: unknown): Map<string, OpenCodeCatalogModelMeta> {
  const out = new Map<string, OpenCodeCatalogModelMeta>()
  if (rawValue === null || rawValue === undefined) return out

  let envelope: unknown = rawValue
  if (Buffer.isBuffer(rawValue) || rawValue instanceof Uint8Array) {
    const buf = Buffer.from(rawValue)
    try {
      const text = isGzipBuffer(buf) ? gunzipSync(buf).toString('utf8') : buf.toString('utf8')
      envelope = JSON.parse(text)
    } catch {
      return out
    }
  } else if (typeof rawValue === 'string') {
    try {
      envelope = JSON.parse(rawValue)
    } catch {
      return out
    }
  }

  const decoded =
    isPlainObject(envelope) && 'base' in envelope
      ? decodeOpenCodeCatalogBaseField(envelope.base)
      : envelope

  if (Array.isArray(decoded)) {
    for (const entry of decoded) {
      if (!isPlainObject(entry)) continue
      const info = isPlainObject(entry.info) ? entry.info : null
      const providerId =
        (typeof info?.id === 'string' && info.id.trim()) ||
        (typeof entry.id === 'string' && entry.id.trim()) ||
        ''
      addOpenCodeProviderModels(out, providerId, entry.models)
    }
    return out
  }

  if (isPlainObject(decoded)) {
    for (const [providerKey, entry] of Object.entries(decoded)) {
      if (!isPlainObject(entry)) continue
      const info = isPlainObject(entry.info) ? entry.info : null
      const providerId =
        (typeof info?.id === 'string' && info.id.trim()) ||
        (typeof entry.id === 'string' && entry.id.trim()) ||
        providerKey.trim()
      addOpenCodeProviderModels(out, providerId, entry.models)
    }
  }

  return out
}

/**
 * Reads human-readable model display names from OpenCode's read-only SQLite database
 * (`kv['models-dev:v7:catalog']` gzipped `base` JSON). Returns an empty Map gracefully
 * if the database, table, key, or SQLite binding is unavailable or unreadable.
 */
export function readOpenCodeCatalogNames(
  isolation?: ProjectIsolationContext | null,
  opts?: { dbPath?: string; env?: NodeJS.ProcessEnv; homeDir?: string }
): Map<string, OpenCodeCatalogModelMeta> {
  const dbPath =
    opts?.dbPath ??
    (opts?.env || opts?.homeDir
      ? join(
          getOpenCodeDataDir(opts.env ?? process.env, opts.homeDir ?? homedir(), isolation),
          'opencode.db'
        )
      : getOpenCodeDbPath(isolation))

  if (!dbPath || !existsSync(dbPath)) {
    return new Map()
  }

  let db: import('better-sqlite3').Database | null = null
  try {
    // Lazy require() matches openCodeScanner.ts so a missing/mismatched native binding degrades gracefully.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3') as typeof import('better-sqlite3')
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
    let row = db
      .prepare('SELECT value FROM kv WHERE key = ?')
      .get(OPENCODE_CATALOG_KV_KEY) as { value?: unknown } | undefined
    if (!row) {
      row = db
        .prepare("SELECT value FROM kv WHERE key LIKE 'models-dev:%:catalog' ORDER BY key DESC LIMIT 1")
        .get() as { value?: unknown } | undefined
    }
    return row ? parseOpenCodeCatalogBase(row.value) : new Map()
  } catch {
    return new Map()
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors
    }
  }
}

const OPENCODE_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Parses `opencode models --standalone` stdout (`provider/model` per line),
 * enriching `provider` (prefix before first `/`) and optional human-readable `name`
 * from `catalogMeta` (falling back cleanly to the slug/ID when unavailable).
 */
export function parseOpenCodeModelsOutput(
  stdout: string,
  catalogMeta?: Map<string, OpenCodeCatalogModelMeta>
): CliModelInfo[] {
  const models: CliModelInfo[] = []
  const seen = new Set<string>()

  for (const line of splitCleanLines(stdout)) {
    const id = line.trim()
    if (!id || /\s/.test(id)) continue
    const slashIdx = id.indexOf('/')
    if (slashIdx <= 0 || slashIdx === id.length - 1) continue
    const provider = id.slice(0, slashIdx)
    if (!OPENCODE_PROVIDER_RE.test(provider)) continue
    if (seen.has(id)) continue
    seen.add(id)

    const catalogName = catalogMeta?.get(id)?.name?.trim()
    models.push(catalogName ? { id, name: catalogName, provider } : { id, provider })
  }

  return models
}

const CURSOR_MODEL_LINE_RE = /^([A-Za-z0-9][A-Za-z0-9._:/@[\]=,-]*)\s+[-\u2013\u2014]\s+(.+)$/

/**
 * Parses `cursor-agent --list-models` stdout (`id - Display Name`),
 * stripping ANSI codes and zero-width characters, skipping headers/tips and the
 * synthetic `auto - Auto (default)` entry, and stripping trailing `(default)`/`(current)` tags.
 */
export function parseCursorModelsOutput(stdout: string): CliModelInfo[] {
  const models: CliModelInfo[] = []
  const seen = new Set<string>()

  for (const line of splitCleanLines(stdout)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = CURSOR_MODEL_LINE_RE.exec(trimmed)
    if (!match) continue
    const id = match[1].trim()
    if (!id || id.toLowerCase() === 'auto' || seen.has(id)) continue
    seen.add(id)
    const name = match[2].replace(TRAILING_STATUS_TAG_RE, '').trim()
    models.push(name ? { id, name } : { id })
  }

  return models
}

const DEVIN_INDENTED_MODEL_RE = /^([A-Za-z0-9][A-Za-z0-9._:/@-]*)(?:\s+(.*))?$/
const DEVIN_TRAILING_BRACKET_RE = /(?:\s*\[[^\]]*\])+\s*$/

/**
 * Parses `devin models list` stdout (indented model lines under family headers),
 * skipping headers, family lines, `aliases:` lines, and footer prose, and stripping
 * trailing pricing/context bracket annotations from display names.
 */
export function parseDevinModelsOutput(stdout: string): CliModelInfo[] {
  const models: CliModelInfo[] = []
  const seen = new Set<string>()

  for (const line of splitCleanLines(stdout)) {
    // Only indented lines carry concrete model IDs; family headers and footer notes are unindented.
    if (!/^[ \t]+/.test(line)) continue
    const trimmed = line.trim()
    if (!trimmed || /^aliases\s*:/i.test(trimmed)) continue

    const match = DEVIN_INDENTED_MODEL_RE.exec(trimmed)
    if (!match) continue
    const id = match[1]
    if (!id || id.endsWith(':') || seen.has(id)) continue
    seen.add(id)

    const rest = (match[2] ?? '').trim()
    const name = rest
      .replace(DEVIN_TRAILING_BRACKET_RE, '')
      .replace(TRAILING_STATUS_TAG_RE, '')
      .trim()
    models.push(name ? { id, name } : { id })
  }

  return models
}

// ── Environment & path resolution ─────────────────────────────────────────────

export function resolveCodexModelsCachePath(
  env: NodeJS.ProcessEnv = process.env,
  isolation?: ProjectIsolationContext | null,
  homeDir: string = homedir()
): string {
  const codexHome =
    isolation?.isolated && isolation.homeDir
      ? join(isolation.homeDir, '.codex')
      : env.CODEX_HOME?.trim() || join(homeDir, '.codex')
  return join(codexHome, 'models_cache.json')
}

/**
 * Builds the subprocess environment for discovering models of `cliId`, wiring:
 * - optional `ProjectIsolationContext` base isolation env + tool isolation overrides,
 * - tool proxy env from `getEnvOverrides()`,
 * - `NODE_USE_ENV_PROXY=1` for `cursor-agent`.
 */
export function buildDiscoveryEnv(
  cliId: string,
  opts?: Pick<
    DiscoverCliModelsOptions,
    'isolation' | 'env' | 'getToolEnvOverrides' | 'getToolIsolationEnvOverrides'
  >
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(opts?.env ?? process.env) }
  const isolation = opts?.isolation ?? null

  if (isolation?.isolated) {
    ensureIsolationDirectories(isolation)
    applyIsolationEnvOverrides(env, buildBaseIsolationEnv(isolation))
  }

  const tool = getToolById(cliId)
  const toolEnv = opts?.getToolEnvOverrides
    ? opts.getToolEnvOverrides(cliId)
    : (tool?.getEnvOverrides?.() ?? {})
  for (const [key, value] of Object.entries(toolEnv)) {
    if (value !== undefined) env[key] = value
  }

  if (cliId === 'cursor-agent') {
    env.NODE_USE_ENV_PROXY = '1'
  }

  if (isolation?.isolated) {
    const isoOverrides = opts?.getToolIsolationEnvOverrides
      ? opts.getToolIsolationEnvOverrides(cliId, isolation)
      : tool?.getIsolationEnvOverrides?.(isolation)
    if (isoOverrides) {
      applyIsolationEnvOverrides(env, isoOverrides)
    }
  }

  return env
}

// ── Subprocess execution ──────────────────────────────────────────────────────

function appendBounded(current: string, chunk: string): string {
  if (current.length >= MAX_CAPTURE_CHARS) return current
  const remaining = MAX_CAPTURE_CHARS - current.length
  return chunk.length <= remaining ? current + chunk : current + chunk.slice(0, remaining)
}

/**
 * Runs a bounded read-only discovery subprocess with `windowsHide: true`
 * and full process-tree cleanup on timeout via `runProcess`.
 */
export async function runDiscoveryCommand(
  params: RunDiscoveryCommandParams
): Promise<RunDiscoveryCommandResult> {
  let stdout = ''
  let stderr = ''
  const handle = runProcess({
    command: params.command,
    args: params.args,
    cwd: params.cwd,
    env: params.env,
    timeoutMs: params.timeoutMs,
    label: params.label,
    onStdout: (chunk) => {
      stdout = appendBounded(stdout, chunk)
    },
    onStderr: (chunk) => {
      stderr = appendBounded(stderr, chunk)
    }
  })
  const res = await handle.done
  return {
    exitCode: res.exitCode,
    signal: res.signal,
    timedOut: res.timedOut,
    spawnError: res.spawnError,
    stdout: stdout || res.stdoutTail,
    stderr: stderr || res.stderrTail
  }
}

function resolveDiscoveryCwd(isolation?: ProjectIsolationContext | null): string {
  if (isolation?.projectPath && existsSync(isolation.projectPath)) {
    return isolation.projectPath
  }
  return tmpdir()
}

function formatCommandFailure(
  displayName: string,
  res: RunDiscoveryCommandResult,
  timeoutMs: number
): string | null {
  if (res.spawnError) {
    return `Failed to start ${displayName}: ${res.spawnError}`
  }
  if (res.timedOut) {
    return `${displayName} model discovery timed out after ${timeoutMs}ms`
  }
  if (res.exitCode !== 0) {
    const rawDetail = res.stderr.trim() || res.stdout.trim()
    const detail = rawDetail ? stripAnsiAndZeroWidth(rawDetail).trim().slice(0, 500) : ''
    if (res.exitCode === null && res.signal) {
      return `${displayName} terminated by signal ${res.signal}${detail ? `: ${detail}` : ''}`
    }
    return `${displayName} exited with code ${res.exitCode ?? 'unknown'}${detail ? `: ${detail}` : ''}`
  }
  return null
}

function resolveTimeoutMs(timeoutMs?: number): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_DISCOVERY_TIMEOUT_MS
}

// ── Per-CLI discovery orchestration ───────────────────────────────────────────

function discoverCodexModels(opts?: DiscoverCliModelsOptions): DiscoverCliModelsResult {
  const env = opts?.env ?? process.env
  const cachePath = resolveCodexModelsCachePath(env, opts?.isolation, opts?.homeDir)
  if (!existsSync(cachePath)) {
    return { ok: false, error: `Codex models cache not found at ${cachePath}` }
  }

  let raw: string
  try {
    raw = readFileSync(cachePath, 'utf8')
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read Codex models cache at ${cachePath}: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON in Codex models cache at ${cachePath}: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.models)) {
    return {
      ok: false,
      error: `Codex models cache at ${cachePath} is missing a models array`
    }
  }

  return {
    ok: true,
    models: parseCodexModelsCache(raw),
    source: 'cache'
  }
}

async function discoverViaSubprocess(
  cliId: 'antigravity' | 'open-code' | 'cursor-agent' | 'devin',
  displayName: string,
  cliArgs: string[],
  resolveDefaultExecutable: (env: NodeJS.ProcessEnv) => CliDiscoveryExecutable | null,
  parseOutput: (stdout: string) => CliModelInfo[],
  opts?: DiscoverCliModelsOptions
): Promise<DiscoverCliModelsResult> {
  const env = buildDiscoveryEnv(cliId, opts)
  const executable =
    opts?.executable !== undefined ? opts.executable : resolveDefaultExecutable(env)
  if (!executable) {
    return { ok: false, error: `${displayName} executable was not found` }
  }

  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs)
  const runner = opts?.runCommand ?? runDiscoveryCommand
  const res = await runner({
    command: executable.command,
    args: [...(executable.args ?? []), ...cliArgs],
    cwd: resolveDiscoveryCwd(opts?.isolation),
    env,
    timeoutMs,
    label: `model-discovery:${cliId}`
  })

  const failure = formatCommandFailure(displayName, res, timeoutMs)
  if (failure) {
    return { ok: false, error: failure }
  }

  return {
    ok: true,
    models: parseOutput(res.stdout),
    source: 'cli'
  }
}

/**
 * Discovers available models for any of the 6 headless CLIs (`antigravity`, `codex`,
 * `open-code`, `cursor-agent`, `devin`, `claude-code`).
 *
 * Always resolves to a structured `DiscoverCliModelsResult` and never throws.
 */
export async function discoverCliModels(
  cliId: string,
  opts?: DiscoverCliModelsOptions
): Promise<DiscoverCliModelsResult> {
  try {
    if (opts?.isolation?.isolated) {
      const tool = getToolById(cliId)
      if (tool) {
        const isolationCheck = assertToolAllowedInProject(tool, true)
        if (!isolationCheck.allowed) {
          return { ok: false, error: isolationCheck.reason }
        }
      }
    }

    switch (cliId) {
      case 'claude-code':
        return {
          ok: true,
          models: getClaudeCodeModelAliases(),
          source: 'aliases'
        }

      case 'codex':
        return discoverCodexModels(opts)

      case 'antigravity':
        return await discoverViaSubprocess(
          'antigravity',
          'Google Antigravity',
          ['models'],
          (env) => {
            const resolved = resolveAntigravityExecutable(env)
            return resolved ? { command: resolved } : null
          },
          parseAntigravityModelsOutput,
          opts
        )

      case 'open-code':
        return await discoverViaSubprocess(
          'open-code',
          'OpenCode',
          ['models', '--standalone'],
          (env) => {
            const resolved = resolveOpenCodeExecutable(env)
            return resolved ? { command: resolved } : null
          },
          (stdout) => {
            const catalogMeta = readOpenCodeCatalogNames(opts?.isolation, {
              dbPath: opts?.openCodeDbPath,
              env: opts?.env,
              homeDir: opts?.homeDir
            })
            return parseOpenCodeModelsOutput(stdout, catalogMeta)
          },
          opts
        )

      case 'cursor-agent':
        return await discoverViaSubprocess(
          'cursor-agent',
          'Cursor Agent',
          ['--list-models'],
          (env) => resolveCursorExecutable(env),
          parseCursorModelsOutput,
          opts
        )

      case 'devin':
        return await discoverViaSubprocess(
          'devin',
          'Devin',
          ['models', 'list'],
          (env) => {
            const resolved = resolveExecutable('devin', env)
            return resolved ? { command: resolved } : null
          },
          parseDevinModelsOutput,
          opts
        )

      default:
        return {
          ok: false,
          error: `Model discovery is not supported for CLI "${cliId}"`
        }
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}
