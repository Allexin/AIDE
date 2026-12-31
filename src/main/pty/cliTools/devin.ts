/**
 * Devin CLI tool integration.
 *
 * Devin (https://devin.ai) is Cognition's terminal coding agent (`devin` binary).
 *
 * Devin stores its data under the user data dir (%APPDATA%\devin on Windows):
 * a global SQLite session store (sessions.db — sessions, live message nodes,
 * prompt history), ATIF transcripts materialised at session end, and
 * file-based auth in credentials.toml. All session data is read straight from
 * SQLite (see devinScanner.ts); no `devin` subprocess is spawned for scans.
 */

import { execFile } from 'child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { dirname, join, posix, resolve, win32 } from 'path'
import type { CliTool, CliSession, CompactionSource, SettingsField, HistoryEntry, LaunchAdditions, LaunchContext } from './types'
import type { HookBinding } from '../../hooks/hookServer'
import {
  applyIsolationEnvOverrides,
  buildBaseIsolationEnv,
  buildCaseInsensitiveEnvUnsets,
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { tabActivity } from '../tabActivity'
import { DEVIN_LOCAL_MCP_CONFIG, syncDevinMcpConfig } from './devinMcp'
import { AIDE_MANAGED_MCP_SERVERS } from '../../aideMcp/launch'
import { getToolConfig, updateToolConfig } from '../../config/appConfig'
import { findExecutable, listProcesses } from '../../platform'
import { devinHeadless } from '../../pipeline/headless/devinHeadless'
import { resolveOwnerPidFromSnapshot } from '../../platform/processTree'
import {
  getDevinCliDir,
  getDevinDataDir,
  getDevinFirstPrompt,
  getDevinTranscriptPath,
  listDevinSessions,
  readDevinSessionHistory,
  readDevinSessionPreview,
  scanDevinSessionIdsSync,
  subscribeDevinSessionHistory,
  watchDevinSessionLabel,
  watchDevinSessions
} from './devinScanner'
import { cleanupTabHookConfig, writeTabHookConfig } from './devinHooks'
import { shellLiteral } from './launchFiles'
import { cliLog } from './cliLogger'

const LOG_CH = 'Devin'
const TOOL_NAME = 'Devin'
const TOOL_ID = 'devin'

/** Inherited host Devin config/session/auth env vars stripped in isolated launches and auth checks (REQ-5). */
export const DEVIN_ISOLATION_UNSET_ENV = [
  'DEVIN_API_KEY',
  'DEVIN_CONFIG_HOME',
  'DEVIN_SESSIONS_DIR',
  'DEVIN_WORKER_CACHE_DIR',
  'DEVIN_REMOTE_STATE_DIR',
  'DEVIN_DATA_DIR',
  'DEVIN_CACHE_DIR',
  'DEVIN_STATE_DIR',
  'DEVIN_CONFIG',
  'DEVIN_ORG_ID',
  'DEVIN_MODEL',
  'DEVIN_PERMISSION_MODE'
] as const

export const DEVIN_ISOLATION_UNSET_PREFIXES = ['DEVIN_'] as const

function pathJoinFor(platform: NodeJS.Platform): (...paths: string[]) => string {
  if (platform === process.platform) return join
  return platform === 'win32' ? win32.join : posix.join
}

function resolveEffectiveDevinIsolation(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): ProjectIsolationContext | null {
  return (
    isolation ??
    (projectPath && readProjectIsolationFlag(projectPath)
      ? resolveProjectIsolationContext(projectPath, { isolated: true })
      : null)
  )
}

export function getDevinCredentialsPath(
  isolation?: ProjectIsolationContext | null,
  platform: NodeJS.Platform = process.platform
): string {
  const pjoin = pathJoinFor(platform)
  return pjoin(getDevinDataDir(isolation, platform), 'credentials.toml')
}

export function getDevinTrustedWorkspacesPath(
  isolation?: ProjectIsolationContext | null,
  platform: NodeJS.Platform = process.platform
): string {
  const pjoin = pathJoinFor(platform)
  return pjoin(getDevinCliDir(isolation, platform), 'trusted_workspaces.json')
}

export function buildDevinIsolationEnvOverrides(
  ctx: ProjectIsolationContext,
  parentEnv: NodeJS.ProcessEnv = process.env
): Record<string, string | undefined> {
  if (!ctx.isolated) return {}
  return buildCaseInsensitiveEnvUnsets(
    DEVIN_ISOLATION_UNSET_ENV,
    parentEnv,
    DEVIN_ISOLATION_UNSET_PREFIXES
  )
}

export function buildDevinAuthStatusEnv(
  isolation?: ProjectIsolationContext | null,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv | undefined {
  if (!isolation?.isolated) return undefined
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  applyIsolationEnvOverrides(env, buildBaseIsolationEnv(isolation))
  applyIsolationEnvOverrides(env, buildDevinIsolationEnvOverrides(isolation, env))
  return env
}

const INACTIVITY_THRESHOLD = 5 // seconds of no PTY data before signaling "waiting for input"

/** Per-tab inactivity tracking state. */
interface InactivityState {
  counter: number
  interval: ReturnType<typeof setInterval>
}
const inactivityByTab = new Map<string, InactivityState>()

/** Per-tab signal callbacks, set by PtyManager at spawn time. */
const signalByTab = new Map<string, (event: string) => void>()

/** Start or restart the inactivity timer for a tab. Called on PTY data. */
function ensureInactivityTimer(tabId: string): void {
  const existing = inactivityByTab.get(tabId)
  if (existing) {
    existing.counter = INACTIVITY_THRESHOLD
    return
  }

  const state: InactivityState = {
    counter: INACTIVITY_THRESHOLD,
    interval: setInterval(() => {
      state.counter--
      if (state.counter === 0) {
        signalByTab.get(tabId)?.('completeAndWait')
      }
      // Counter continues into negative; no repeated signals
    }, 1000)
  }
  inactivityByTab.set(tabId, state)
}

/** Stop and clean up the inactivity timer + signal callback for a closed tab. */
function cleanupInactivity(tabId: string): void {
  const state = inactivityByTab.get(tabId)
  if (state) {
    clearInterval(state.interval)
    inactivityByTab.delete(tabId)
  }
  signalByTab.delete(tabId)
}

/**
 * Devin canonicalises trusted paths the way Rust's fs::canonicalize does —
 * on Windows that means the \\?\ extended-length prefix
 * (e.g. "\\\\?\\E:\\Projects\\X"). Match that form when pre-trusting.
 */
function canonicalTrustPath(projectPath: string): string {
  let resolved: string
  try {
    resolved = realpathSync(projectPath)
  } catch {
    resolved = resolve(projectPath)
  }
  if (process.platform !== 'win32') return resolved
  const win = resolved.replace(/\//g, '\\')
  if (win.startsWith('\\\\?\\')) return win
  // UNC paths need the \\?\UNC\server\share form, not \\?\\server\share.
  if (win.startsWith('\\\\')) return `\\\\?\\UNC\\${win.slice(2)}`
  return `\\\\?\\${win}`
}

/** Pre-trust the project so `devin` doesn't show the workspace-trust prompt. */
async function ensureWorkspaceTrusted(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): Promise<void> {
  const effectiveIsolation = resolveEffectiveDevinIsolation(projectPath, isolation)
  const trustedPath = getDevinTrustedWorkspacesPath(effectiveIsolation)
  const canonical = canonicalTrustPath(projectPath)

  let root: { trusted_paths?: unknown } = {}
  if (existsSync(trustedPath)) {
    try {
      root = JSON.parse(readFileSync(trustedPath, 'utf-8'))
    } catch {
      root = {}
    }
  }

  const paths = Array.isArray(root.trusted_paths) ? (root.trusted_paths as string[]) : []
  if (paths.includes(canonical)) return

  root.trusted_paths = [...paths, canonical]
  mkdirSync(dirname(trustedPath), { recursive: true })
  // Atomic write: Devin may touch this file itself — write to a temp sibling
  // and rename so a concurrent reader never sees a truncated JSON.
  const tmp = `${trustedPath}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(root, null, 2), 'utf-8')
  renameSync(tmp, trustedPath)
}

/** Whether credentials.toml holds a non-empty session token. */
function hasUsableCredentials(isolation?: ProjectIsolationContext | null): boolean {
  const credentialsPath = getDevinCredentialsPath(isolation)
  if (!existsSync(credentialsPath)) return false
  try {
    const content = readFileSync(credentialsPath, 'utf-8')
    return /^\s*windsurf_api_key\s*=\s*"[^"]+"/m.test(content)
  } catch {
    return false
  }
}

/** Cached login identifier per scope (host vs isolated project) — `devin auth status` is a subprocess call. */
const loginIdentifierCache = new Map<string, { value: string | null; at: number }>()
const LOGIN_ID_CACHE_MS = 60_000

function loginCacheKey(isolation?: ProjectIsolationContext | null): string {
  if (isolation?.isolated) {
    return `isolated:${isolation.projectPath}:${getDevinCredentialsPath(isolation)}`
  }
  return 'global'
}

function fetchLoginIdentifier(isolation?: ProjectIsolationContext | null): Promise<string | null> {
  const env = buildDevinAuthStatusEnv(isolation)
  return new Promise((resolve) => {
    execFile('devin', ['auth', 'status'], { timeout: 5000, ...(env ? { env } : {}) }, (err, stdout) => {
      if (err) {
        resolve(null)
        return
      }
      const match = /^\s*Email:\s*(\S+)\s*$/m.exec(stdout)
      resolve(match ? match[1] : null)
    })
  })
}

export const devinTool: CliTool = {
  id: TOOL_ID,
  name: TOOL_NAME,
  supportsIsolation: true,

  getIsolationEnvOverrides(ctx: ProjectIsolationContext): Record<string, string | undefined> {
    return buildDevinIsolationEnvOverrides(ctx)
  },

  installUrl: 'https://docs.devin.ai/cli',

  skillDirs: {
    project: ['.devin/skills'],
    global: (home, isolation) => {
      const configRoot =
        isolation?.isolated && isolation.xdgConfigHome
          ? isolation.xdgConfigHome
          : process.env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
      const baseHome = isolation?.isolated && isolation.homeDir ? isolation.homeDir : home
      return [
        join(configRoot, 'devin', 'skills'),
        join(baseHome, '.devin', 'skills')
      ]
    }
  },

  headless: devinHeadless,

  async isInstalled(): Promise<boolean> {
    return findExecutable('devin')
  },

  // ── Commands ──────────────────────────────────────────────────────────────

  newSessionCommand(): string {
    // Model/permission flags go on the new-session command only — with
    // -r/--resume they silently switch the resumed session's settings.
    const config = getToolConfig(TOOL_ID)
    const args: string[] = ['devin']

    const model = ((config.model as string) ?? '').trim()
    if (model) args.push('--model', model)

    const permissionMode = ((config.permissionMode as string) ?? '').trim()
    if (permissionMode) args.push('--permission-mode', permissionMode)

    return args.join(' ')
  },

  resumeCommand(sessionId: string): string {
    return `devin --resume ${sessionId}`
  },

  exitCommand(): string {
    return '/exit'
  },

  compactCommand(): string {
    return '/compact'
  },

  interactiveSubmitSequence(): string {
    return '\r'
  },

  onHookEvent(binding: HookBinding): void {
    const payload = binding.payload
    if (!payload) return
    if (binding.event === 'SessionStart' && payload.source === 'compact') {
      const trigger = payload.trigger
      const source: CompactionSource = trigger === 'manual' || trigger === 'auto' ? trigger : 'unknown'
      tabActivity.markCompacted(binding.tabId, source)
    }
  },

  // ── Startup health ────────────────────────────────────────────────────────

  checkStartupHealth(accumulated: string): 'ok' | 'dead' | 'pending' {
    if (
      accumulated.includes('command not found') ||
      accumulated.includes('is not recognized') ||
      accumulated.includes('Cannot find module')
    ) return 'dead'

    // The Devin TUI enters the alternate screen and prints ANSI immediately.
    if (accumulated.includes('\x1b[?1049h') || accumulated.includes('Devin')) return 'ok'

    return 'pending'
  },

  onPtyActivity(tabId: string): void {
    ensureInactivityTimer(tabId)
  },

  registerSignalHandler(tabId: string, handler: (event: string) => void): void {
    signalByTab.set(tabId, handler)
  },

  deregisterTab(tabId: string): void {
    cleanupInactivity(tabId)
    cleanupTabHookConfig(tabId)
  },

  // ── Hooks ────────────────────────────────────────────────────────────────

  aideMcp: {
    supported: true,
    note: "Devin reads MCP servers only from files: before each Devin launch AIDE creates or updates .devin/mcp_config.local.json in the project (Devin's local, not committed config) with access to AIDE's MCP server, keeping your own servers there; turning this off removes AIDE's entry"
  },

  prepareLaunch(ctx: LaunchContext): LaunchAdditions {
    const effectiveIsolation = resolveEffectiveDevinIsolation(ctx.projectPath, ctx.isolation)
    const isolated = Boolean(effectiveIsolation?.isolated)
    try {
      if (syncDevinMcpConfig(ctx.projectPath, ctx.mcpServers, [...AIDE_MANAGED_MCP_SERVERS])) cliLog(LOG_CH, `[mcp] updated ${DEVIN_LOCAL_MCP_CONFIG} in ${ctx.projectPath}`)
    } catch (err) {
      cliLog(LOG_CH, `[mcp] ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!ctx.hook && !isolated) return {}
    // Per-tab merged user config wiring SessionStart/Stop hooks back to AIDE's
    // hook server — deterministic tab -> sessionId binding, even when several
    // Devin tabs are spawned at once (lock-file scanning can't order those).
    // When isolated, always emit --config so read_config_from disables Claude/Cursor imports.
    try {
      const path = writeTabHookConfig(ctx.tabId, ctx.hook, effectiveIsolation)
      if (!path) {
        if (isolated) {
          throw new Error(`isolated Devin config file was not created for ${ctx.tabId}`)
        }
        return {}
      }
      return { args: ` --config ${shellLiteral(path)}` }
    } catch (err) {
      cliLog(LOG_CH, `[hooks] failed to write hook config for ${ctx.tabId}: ${err}`)
      if (isolated) {
        throw new Error(
          `Cannot launch Devin in Isolated mode without config restrictions: ${err instanceof Error ? err.message : String(err)}`
        )
      }
      return {}
    }
  },

  // ── Project setup ─────────────────────────────────────────────────────────

  async prepareProject(projectPath: string, isolation?: ProjectIsolationContext): Promise<void> {
    try {
      await ensureWorkspaceTrusted(projectPath, isolation)
    } catch (e) {
      cliLog(LOG_CH, `[prepareProject] failed to trust workspace: ${e}`)
    }
  },

  // ── Sessions ──────────────────────────────────────────────────────────────

  async scanSessions(projectPath: string, isolation?: ProjectIsolationContext): Promise<CliSession[]> {
    const effectiveIsolation = resolveEffectiveDevinIsolation(projectPath, isolation)
    const sessions = listDevinSessions(projectPath, effectiveIsolation)
    return sessions.map((s) => ({
      sessionId: s.id,
      slug: s.title || TOOL_NAME,
      summary: s.title || undefined,
      firstMessage: getDevinFirstPrompt(s.id, effectiveIsolation) || undefined,
      lastModified: s.lastModified
    }))
  },

  watchForNewSessions(
    projectPath: string,
    onNew: (session: CliSession) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const effectiveIsolation = resolveEffectiveDevinIsolation(projectPath, isolation)
    // Synchronous SQLite baseline so a session created before the first
    // watch fire is still reported to PtyManager.
    const knownIds = scanDevinSessionIdsSync(projectPath, effectiveIsolation)

    return watchDevinSessions(projectPath, knownIds, (session) => {
      onNew({
        sessionId: session.id,
        slug: session.title || TOOL_NAME,
        lastModified: session.lastModified
      })
    }, effectiveIsolation)
  },

  /** Session titles are generated asynchronously inside sessions.db — the
   *  scanner watches the db files and re-reads the row on change. */
  watchSessionLabel(
    projectPath: string,
    sessionId: string,
    onLabel: (label: string) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const effectiveIsolation = resolveEffectiveDevinIsolation(projectPath, isolation)
    return watchDevinSessionLabel(sessionId, onLabel, effectiveIsolation)
  },

  async getSessionPreview(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
    const effectiveIsolation = resolveEffectiveDevinIsolation(projectPath, isolation)
    return readDevinSessionPreview(sessionId, effectiveIsolation)
  },

  async getSessionHistory(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<HistoryEntry[]> {
    const effectiveIsolation = resolveEffectiveDevinIsolation(projectPath, isolation)
    return readDevinSessionHistory(sessionId, effectiveIsolation)
  },

  subscribeToSessionHistory(
    projectPath: string,
    sessionId: string,
    onEntry: (entry: HistoryEntry) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const effectiveIsolation = resolveEffectiveDevinIsolation(projectPath, isolation)
    return subscribeDevinSessionHistory(sessionId, onEntry, effectiveIsolation)
  },

  getSessionFilePath(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): string | null {
    const effectiveIsolation = resolveEffectiveDevinIsolation(projectPath, isolation)
    return getDevinTranscriptPath(sessionId, effectiveIsolation)
  },

  // ── Context insert ──────────────────────────────────────────────────────────

  contextInsert(relPath: string): string {
    // Devin CLI uses "@" file mentions (opens file autocomplete).
    return `@${relPath}`
  },

  // ── Process attribution ───────────────────────────────────────────────────

  async resolveOwnerPid(candidatePids: number[]): Promise<number | null> {
    if (candidatePids.length === 0) return null
    try {
      const procs = await listProcesses()
      return resolveOwnerPidFromSnapshot(procs, candidatePids, (name) => name.startsWith('devin'))
    } catch (e) {
      cliLog(LOG_CH, `[resolveOwnerPid] failed: ${e}`)
      return null
    }
  },

  // ── Settings ──────────────────────────────────────────────────────────────

  settingsFields(): SettingsField[] {
    return [
      {
        key: 'proxy',
        label: 'Proxy address',
        description: 'Leave empty to use no proxy (e.g. http://127.0.0.1:1080)',
        type: 'string',
        default: ''
      },
      {
        key: 'model',
        label: 'Model',
        description: 'Model id or alias (see `devin models list`). Leave empty for the account default.',
        type: 'string',
        default: ''
      },
      {
        key: 'permissionMode',
        label: 'Permission mode',
        description: 'Startup permission mode; you can cycle modes inside the session with Shift+Tab.',
        type: 'select',
        options: [
          { value: '', label: 'CLI default' },
          { value: 'auto', label: 'auto' },
          { value: 'accept-edits', label: 'accept-edits' },
          { value: 'smart', label: 'smart' },
          { value: 'dangerous', label: 'dangerous' }
        ],
        default: ''
      }
    ]
  },

  async getSettings(): Promise<Record<string, unknown>> {
    return getToolConfig(TOOL_ID)
  },

  async updateSettings(values: Record<string, unknown>): Promise<void> {
    updateToolConfig(TOOL_ID, values)
  },

  getEnvOverrides(): Record<string, string> {
    const config = getToolConfig(TOOL_ID)
    const env: Record<string, string> = {}

    const proxy = (config.proxy as string) ?? ''
    if (proxy) {
      env.HTTP_PROXY = proxy
      env.HTTPS_PROXY = proxy
      env.http_proxy = proxy
      env.https_proxy = proxy
      // reqwest's system proxy resolution routes loopback traffic through the
      // proxy unless NO_PROXY explicitly excludes it, breaking local MCP servers.
      env.NO_PROXY = 'localhost,127.0.0.1,::1'
      env.no_proxy = 'localhost,127.0.0.1,::1'
    }

    // Model/permission settings are passed as flags on new-session launch only
    // (see newSessionCommand) — DEVIN_MODEL on --resume would switch the
    // resumed session's saved model.

    return env
  },

  // ── Accounts ──────────────────────────────────────────────────────────────

  hasAccountSystem(): boolean {
    return true
  },

  async isLoggedIn(isolation?: ProjectIsolationContext): Promise<boolean> {
    return hasUsableCredentials(isolation)
  },

  async getLoginIdentifier(isolation?: ProjectIsolationContext): Promise<string | null> {
    if (!hasUsableCredentials(isolation)) return null
    const key = loginCacheKey(isolation)
    const cached = loginIdentifierCache.get(key)
    if (cached && Date.now() - cached.at < LOGIN_ID_CACHE_MS) {
      return cached.value
    }
    const value = await fetchLoginIdentifier(isolation)
    loginIdentifierCache.set(key, { value, at: Date.now() })
    return value
  },

  async exportCredentials(isolation?: ProjectIsolationContext): Promise<Record<string, unknown> | null> {
    if (!hasUsableCredentials(isolation)) return null
    try {
      return { credentialsToml: readFileSync(getDevinCredentialsPath(isolation), 'utf-8') }
    } catch {
      return null
    }
  },

  async importCredentials(
    credentials: Record<string, unknown>,
    isolation?: ProjectIsolationContext
  ): Promise<void> {
    const toml = credentials.credentialsToml
    if (typeof toml !== 'string' || !toml.trim()) return
    const credentialsPath = getDevinCredentialsPath(isolation)
    try {
      mkdirSync(dirname(credentialsPath), { recursive: true })
      writeFileSync(credentialsPath, toml, 'utf-8')
      loginIdentifierCache.delete(loginCacheKey(isolation))
    } catch (e) {
      cliLog(LOG_CH, `[credentials] failed to import: ${e}`)
      throw e
    }
  },

  async clearCredentials(isolation?: ProjectIsolationContext): Promise<void> {
    loginIdentifierCache.delete(loginCacheKey(isolation))
    const credentialsPath = getDevinCredentialsPath(isolation)
    if (!existsSync(credentialsPath)) return
    try {
      unlinkSync(credentialsPath)
    } catch (e) {
      cliLog(LOG_CH, `[credentials] failed to clear: ${e}`)
    }
  }
}
