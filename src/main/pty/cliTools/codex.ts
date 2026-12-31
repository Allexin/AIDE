/**
 * Codex CLI tool integration.
 *
 * Codex (https://github.com/openai/codex) is OpenAI's terminal coding agent.
 *
 * Codex stores sessions as JSONL files under ~/.codex/sessions/YYYY/MM/DD and
 * file-based auth in ~/.codex/auth.json when not using a system keyring.
 */

import { execFile } from 'child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { findExecutable, listProcesses } from '../../platform'
import { resolveOwnerPidFromSnapshot } from '../../platform/processTree'
import { dirname, join } from 'path'
import type { CliTool, CliSession, CompactionSource, SettingsField, HistoryEntry, UsageInfo, LaunchAdditions, LaunchContext, LaunchMcpServer } from './types'
import { shellLiteral } from './launchFiles'
import { AIDE_MCP_SERVER_NAME, aideMcpEnabled } from '../../aideMcp/launch'
import { cleanupLegacyCodexAideMcpFile, findConflictingCodexStdioMcp } from './codexMcpConfig'
import { CODEX_SESSION_CONTEXT_TOOL } from '../../pipeline/mcp/tools'
import { getToolConfig, updateToolConfig } from '../../config/appConfig'
import {
  findCodexSessionFile,
  findCodexSessionFileSync,
  parseCodexHistoryLine,
  readCodexSessionHistory,
  readCodexSessionPreview,
  scanCodexSessionIdsSync,
  scanCodexSessions,
  watchCodexSessionFile,
  watchCodexSessions
} from './codexScanner'
import { getCodexUsageInfo } from './codexUsage'
import {
  buildBaseIsolationEnv,
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { codexHeadless } from '../../pipeline/headless/codexHeadless'
import { cliLog } from './cliLogger'
import { tuiReadyForInput } from './startupHealth'

const TOOL_ID = 'codex'
const TOOL_NAME = 'Codex'
const LOG_CH = 'Codex'
const CODEX_HOME = join(homedir(), '.codex')

export const CODEX_FILE_AUTH_OVERRIDE = "cli_auth_credentials_store='file'"

/** Inherited host auth env vars stripped from isolated Codex launches and login checks (REQ-5). */
export const CODEX_ISOLATION_UNSET_AUTH_ENV = [
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'AZURE_OPENAI_API_KEY'
] as const

function buildCodexUnsetAuthOverrides(
  parentEnv: NodeJS.ProcessEnv = process.env
): Record<string, undefined> {
  const overrides: Record<string, undefined> = {}
  const upperNames = new Set(CODEX_ISOLATION_UNSET_AUTH_ENV.map((name) => name.toUpperCase()))
  for (const name of CODEX_ISOLATION_UNSET_AUTH_ENV) {
    overrides[name] = undefined
  }
  for (const key of Object.keys(parentEnv)) {
    if (upperNames.has(key.toUpperCase())) {
      overrides[key] = undefined
    }
  }
  return overrides
}

function resolveEffectiveCodexIsolation(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): ProjectIsolationContext | null {
  return (
    isolation ??
    (readProjectIsolationFlag(projectPath)
      ? resolveProjectIsolationContext(projectPath, { isolated: true })
      : null)
  )
}

function codexHomeDir(isolation?: ProjectIsolationContext | null): string {
  if (isolation?.isolated && isolation.homeDir) {
    return join(isolation.homeDir, '.codex')
  }
  return process.env.CODEX_HOME?.trim() || CODEX_HOME
}

function codexConfigPath(isolation?: ProjectIsolationContext | null): string {
  return join(codexHomeDir(isolation), 'config.toml')
}

function codexAuthDir(isolation?: ProjectIsolationContext | null): string {
  if (isolation?.isolated && isolation.homeDir) {
    return join(isolation.homeDir, '.codex')
  }
  return CODEX_HOME
}

function codexAuthPath(isolation?: ProjectIsolationContext | null): string {
  return join(codexAuthDir(isolation), 'auth.json')
}

const signalByTab = new Map<string, (event: string) => void>()

function normalizeProjectKey(projectPath: string): string {
  return projectPath.replace(/\//g, '\\').toLowerCase()
}

function escapeTomlLiteral(value: string): string {
  return value.replace(/'/g, "''")
}

async function ensureProjectTrusted(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): Promise<void> {
  const effectiveIsolation = resolveEffectiveCodexIsolation(projectPath, isolation)
  const configPath = codexConfigPath(effectiveIsolation)
  const key = normalizeProjectKey(projectPath)
  const header = `[projects.'${escapeTomlLiteral(key)}']`
  let content = ''

  if (existsSync(configPath)) {
    try {
      content = readFileSync(configPath, 'utf-8')
    } catch {
      content = ''
    }
  }

  const headerPattern = new RegExp(`^\\[projects\\.'${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "''")}'\\]\\s*$`, 'mi')
  const match = headerPattern.exec(content)

  if (!match) {
    const prefix = content.trimEnd()
    const next = `${prefix}${prefix ? '\n\n' : ''}${header}\ntrust_level = "trusted"\n`
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, next, 'utf-8')
    return
  }

  const blockStart = match.index
  const nextHeader = content.slice(blockStart + match[0].length).search(/\n\[/)
  const blockEnd = nextHeader === -1
    ? content.length
    : blockStart + match[0].length + nextHeader + 1
  const block = content.slice(blockStart, blockEnd)

  if (/^\s*trust_level\s*=\s*"trusted"\s*$/mi.test(block)) return

  const updatedBlock = /^\s*trust_level\s*=/mi.test(block)
    ? block.replace(/^\s*trust_level\s*=.*$/mi, 'trust_level = "trusted"')
    : `${block.trimEnd()}\ntrust_level = "trusted"\n`

  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, content.slice(0, blockStart) + updatedBlock + content.slice(blockEnd), 'utf-8')
}

function loadAuthJson(isolation?: ProjectIsolationContext | null): Record<string, unknown> | null {
  const authPath = codexAuthPath(isolation)
  if (!existsSync(authPath)) return null
  try {
    return JSON.parse(readFileSync(authPath, 'utf-8')) as Record<string, unknown>
  } catch (e) {
    cliLog(LOG_CH, `[auth] failed to read auth.json: ${e}`)
    return null
  }
}

function getNestedString(obj: unknown, path: string[]): string | null {
  let cur: unknown = obj
  for (const key of path) {
    if (!cur || typeof cur !== 'object') return null
    cur = (cur as Record<string, unknown>)[key]
  }
  return typeof cur === 'string' && cur.trim() ? cur.trim() : null
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const [, payload] = token.split('.')
  if (!payload) return null
  try {
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf-8')) as Record<string, unknown>
  } catch {
    return null
  }
}

function getAuthIdentifier(auth: Record<string, unknown>): string | null {
  const apiKey = getNestedString(auth, ['OPENAI_API_KEY'])
  if (apiKey) return 'OpenAI API key'

  const idToken = getNestedString(auth, ['tokens', 'id_token'])
  if (idToken) {
    const payload = decodeJwtPayload(idToken)
    const email = getNestedString(payload, ['email'])
    if (email) return email
  }

  return getNestedString(auth, ['tokens', 'account_id']) ?? getNestedString(auth, ['auth_mode'])
}

function hasUsableCredentials(auth: Record<string, unknown> | null): boolean {
  if (!auth) return false
  if (getNestedString(auth, ['OPENAI_API_KEY'])) return true
  return !!(
    getNestedString(auth, ['tokens', 'access_token']) ||
    getNestedString(auth, ['tokens', 'refresh_token'])
  )
}

export function buildCodexLoginStatusOptions(
  isolation?: ProjectIsolationContext | null,
  baseEnv: NodeJS.ProcessEnv = process.env
): { args: string[]; env?: NodeJS.ProcessEnv } {
  if (!isolation?.isolated) {
    return { args: ['login', 'status'] }
  }
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...buildBaseIsolationEnv(isolation)
  }
  for (const key of Object.keys(buildCodexUnsetAuthOverrides(env))) {
    delete env[key]
  }
  if (isolation.homeDir) {
    env.CODEX_HOME = join(isolation.homeDir, '.codex')
  }
  return {
    args: ['login', 'status', '-c', CODEX_FILE_AUTH_OVERRIDE],
    env
  }
}

function getCodexLoginStatus(isolation?: ProjectIsolationContext | null): Promise<string | null> {
  const { args, env } = buildCodexLoginStatusOptions(isolation)
  return new Promise((resolve) => {
    execFile('codex', args, { timeout: 5000, ...(env ? { env } : {}) }, (err, stdout) => {
      if (err) {
        resolve(null)
        return
      }
      const text = stdout.trim()
      resolve(text || null)
    })
  })
}

// Codex 0.158+ runs every TUI session on a shared app-server daemon that loads
// auth.json once and keeps it in memory, so rewriting the file does not change
// the account in use. The daemon has to be stopped before swapping credentials;
// the next `codex` launch auto-starts it with the new auth.json.
function stopCodexDaemon(): Promise<void> {
  return new Promise((resolve) => {
    execFile('codex', ['app-server', 'daemon', 'stop'], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        cliLog(LOG_CH, `[auth] daemon stop failed: ${(stderr || stdout || String(err)).trim()}`)
      } else {
        cliLog(LOG_CH, '[auth] app-server daemon stopped for credential swap')
      }
      resolve()
    })
  })
}

function isNoDaemon(): boolean {
  return getToolConfig(TOOL_ID).noDaemon === true
}

function noDaemonArg(): string {
  return isNoDaemon() ? ' --no-daemon' : ''
}

export function codexIsolationExtraArgs(
  ctx: ProjectIsolationContext,
  platform: NodeJS.Platform = process.platform,
  noDaemonAlreadyEnabled: boolean = isNoDaemon()
): string {
  if (!ctx.isolated) return ''
  const noDaemon = noDaemonAlreadyEnabled ? '' : ' --no-daemon'
  return `${noDaemon} -c ${shellLiteral(CODEX_FILE_AUTH_OVERRIDE, platform)}`
}

function isCodexBusyTitle(title: string): boolean {
  const trimmed = title.trimStart()
  if (!trimmed) return false

  const first = trimmed.codePointAt(0) ?? 0
  if (first >= 0x2800 && first <= 0x28ff) return true // Braille spinner frames.

  const spinnerChars = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒◴◷◶◵⣾⣽⣻⢿⡿⣟⣯⣷'
  if (spinnerChars.includes(String.fromCodePoint(first))) return true

  const leadingDotRun = /^[.·•∙●]{2,}/.exec(trimmed)
  return leadingDotRun !== null
}

export const CODEX_SESSION_START_HOOK_TIMEOUT_SEC = 15
export const CODEX_SESSION_START_HOOK_STATUS_MESSAGE = 'Load AIDE MCP guidance'
/** Highest warning-free token threshold Codex 0.175.0 allows for MCP hook additionalContext (`MAX_MCP_HOOK_CONTEXT_TOKENS`). */
export const CODEX_SESSION_START_HOOK_CONTEXT_LIMIT = 10000

/**
 * Constant `-c` TOML override registering a native Codex `SessionStart` MCP-tool
 * hook against the tab-scoped `aide` server. Because the override string carries
 * no tab-, project-, or path-specific values, Codex assigns it a fixed synthetic
 * `<session-flags>/config.toml` key and trust hash so one-time `/hooks` trust
 * per `CODEX_HOME` persists across tabs, projects, and AIDE updates.
 */
export function codexSessionStartHookOverride(): string {
  return `hooks.SessionStart=[{hooks=[{type='mcp_tool',server='${AIDE_MCP_SERVER_NAME}',tool='${CODEX_SESSION_CONTEXT_TOOL}',timeout=${CODEX_SESSION_START_HOOK_TIMEOUT_SEC},statusMessage='${CODEX_SESSION_START_HOOK_STATUS_MESSAGE}',additionalContextLimit=${CODEX_SESSION_START_HOOK_CONTEXT_LIMIT}}]}]`
}

/** Shell-quoted `-c` argument for Codex's native AIDE `SessionStart` MCP-tool hook. */
export function codexSessionStartHookArgs(platform: NodeJS.Platform = process.platform): string {
  return ` -c ${shellLiteral(codexSessionStartHookOverride(), platform)}`
}

/**
 * `-c` overrides that add HTTP MCP servers to one Codex launch. Values are TOML
 * literal strings, so they need no escaping, but cannot contain a single quote.
 *
 * Note: Codex deep-merges `-c mcp_servers.<name>.*` onto any existing
 * `[mcp_servers.<name>]` table in `config.toml` and fails at bootstrap with
 * `url is not supported for stdio` if that table still has a `command` key.
 * Legacy AIDE stdio entries in `CODEX_HOME/config.toml` are removed during
 * `prepareProject`, and `prepareLaunch` skips any remaining stdio conflict.
 */
export function codexMcpArgs(servers: LaunchMcpServer[], platform: NodeJS.Platform = process.platform): string {
  const literal = (value: string): string => {
    if (value.includes("'")) throw new Error(`cannot pass ${value} to Codex (it contains a single quote)`)
    return `'${value}'`
  }
  const overrides: string[] = []
  for (const server of servers) {
    const key = `mcp_servers.${server.name}`
    const headers = Object.entries({ ...server.headers, ...server.tabHeaders })
      .map(([name, value]) => `${literal(name)}=${literal(value)}`)
    overrides.push(`${key}.url=${literal(server.url)}`)
    if (headers.length > 0) overrides.push(`${key}.http_headers={${headers.join(',')}}`)
    // Codex stops MCP calls after 60 s by default.
    if (server.toolTimeoutSec) overrides.push(`${key}.tool_timeout_sec=${server.toolTimeoutSec}`)
  }
  return overrides.map((override) => ` -c ${shellLiteral(override, platform)}`).join('')
}

/**
 * Full `-c` launch arguments for an interactive Codex tab: MCP server overrides
 * plus the native `SessionStart` MCP-tool hook only when the `aide` server is
 * present and successfully wired.
 */
export function codexLaunchArgs(servers: LaunchMcpServer[], platform: NodeJS.Platform = process.platform): string {
  if (servers.length === 0) return ''
  const mcpArgs = codexMcpArgs(servers, platform)
  const hasAideMcp = servers.some((server) => server.name === AIDE_MCP_SERVER_NAME)
  return hasAideMcp ? `${mcpArgs}${codexSessionStartHookArgs(platform)}` : mcpArgs
}

export const codexTool: CliTool = {
  id: TOOL_ID,
  name: TOOL_NAME,
  supportsIsolation: true,
  headless: codexHeadless,

  getIsolationEnvOverrides(ctx: ProjectIsolationContext): Record<string, string | undefined> {
    if (!ctx.isolated || !ctx.homeDir) return {}
    return {
      ...buildCodexUnsetAuthOverrides(),
      CODEX_HOME: join(ctx.homeDir, '.codex')
    }
  },

  getIsolationExtraArgs(ctx: ProjectIsolationContext): string {
    return codexIsolationExtraArgs(ctx)
  },

  installUrl: 'https://github.com/openai/codex',

  skillDirs: {
    project: ['.codex/skills'],
    global: (home, isolation) => [
      join(
        isolation?.isolated && isolation.homeDir
          ? join(isolation.homeDir, '.codex')
          : process.env.CODEX_HOME?.trim() || join(home, '.codex'),
        'skills'
      )
    ]
  },

  // ── Install check ───────────────────────────────────────────────────────────

  async isInstalled(): Promise<boolean> {
    return findExecutable('codex')
  },

  // ── Commands ──────────────────────────────────────────────────────────────

  newSessionCommand(): string {
    return `codex${noDaemonArg()}`
  },

  resumeCommand(sessionId: string): string {
    return `codex resume${noDaemonArg()} ${sessionId}`
  },

  aideMcp: {
    supported: true,
    note: "Adds AIDE's MCP server and a SessionStart MCP-tool hook to each Codex launch via -c overrides without changing Codex's config files; trust the hook once in Codex (/hooks or the startup prompt) so Codex receives full AIDE guidance"
  },

  prepareLaunch(ctx: LaunchContext): LaunchAdditions {
    if (ctx.mcpServers.length === 0) return {}
    let servers = ctx.mcpServers
    const effectiveIsolation = resolveEffectiveCodexIsolation(ctx.projectPath, ctx.isolation)
    const conflicts = findConflictingCodexStdioMcp(
      codexConfigPath(effectiveIsolation),
      ctx.projectPath,
      servers.map((s) => s.name)
    )
    if (conflicts.length > 0) {
      const blocked = new Set(conflicts.map((c) => c.serverName))
      for (const conflict of conflicts) {
        cliLog(
          LOG_CH,
          `[mcp] skipped HTTP override for mcp_servers.${conflict.serverName}: ${conflict.configPath} defines a stdio "command" entry with the same name (Codex rejects mixing command and url)`
        )
      }
      servers = servers.filter((s) => !blocked.has(s.name))
      if (servers.length === 0) return {}
    }
    try {
      return { args: codexLaunchArgs(servers) }
    } catch (err) {
      cliLog(LOG_CH, `[mcp] ${err instanceof Error ? err.message : String(err)}`)
      return {}
    }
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

  /** Codex's TUI runs a ~120 ms PasteBurst heuristic on Windows ConPTY that treats an Enter
   *  arriving inside the burst window as a newline instead of submit (docs/timers.md). */
  postPasteSubmitDelayMs(): number {
    return 300
  },

  // ── Startup health ────────────────────────────────────────────────────────

  checkStartupHealth(accumulated: string): 'ok' | 'dead' | 'pending' {
    if (
      accumulated.includes('command not found') ||
      accumulated.includes('is not recognized') ||
      accumulated.includes('Cannot find module')
    ) return 'dead'

    return tuiReadyForInput(accumulated) ? 'ok' : 'pending'
  },

  // ── Project setup ─────────────────────────────────────────────────────────

  async prepareProject(projectPath: string, isolation?: ProjectIsolationContext): Promise<void> {
    const effectiveIsolation = resolveEffectiveCodexIsolation(projectPath, isolation)
    await ensureProjectTrusted(projectPath, effectiveIsolation)
    if (aideMcpEnabled(codexTool)) {
      const configPath = codexConfigPath(effectiveIsolation)
      try {
        const removed = cleanupLegacyCodexAideMcpFile(configPath)
        if (removed.length > 0) {
          cliLog(
            LOG_CH,
            `[mcp] removed legacy stdio ${removed.map((n) => `mcp_servers.${n}`).join(', ')} from ${configPath} (replaced by per-launch HTTP MCP)`
          )
        }
      } catch (err) {
        cliLog(LOG_CH, `[mcp] failed to remove legacy stdio entry from ${configPath}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  },

  // ── Sessions ──────────────────────────────────────────────────────────────

  async scanSessions(projectPath: string, isolation?: ProjectIsolationContext): Promise<CliSession[]> {
    const sessions = await scanCodexSessions(projectPath, isolation)
    return sessions.map((session) => ({
      sessionId: session.sessionId,
      slug: session.title || TOOL_NAME,
      firstMessage: session.firstMessage || undefined,
      lastModified: new Date(session.mtime)
    }))
  },

  watchForNewSessions(
    projectPath: string,
    onNew: (session: CliSession) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    // Establish the baseline synchronously before Codex is started. Otherwise a
    // newly-created rollout can be absorbed by the asynchronous baseline scan
    // and never reported to PtyManager.
    const knownIds = scanCodexSessionIdsSync(projectPath, isolation)

    return watchCodexSessions(projectPath, knownIds, (session) => {
      onNew({
        sessionId: session.sessionId,
        slug: session.title || TOOL_NAME,
        firstMessage: session.firstMessage || undefined,
        lastModified: new Date(session.mtime)
      })
    }, isolation)
  },

  async getSessionPreview(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
    const filePath = await findCodexSessionFile(projectPath, sessionId, isolation)
    return filePath ? readCodexSessionPreview(filePath) : []
  },

  async getSessionHistory(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<HistoryEntry[]> {
    const filePath = await findCodexSessionFile(projectPath, sessionId, isolation)
    return filePath ? readCodexSessionHistory(filePath) : []
  },

  subscribeToSessionHistory(
    projectPath: string,
    sessionId: string,
    onEntry: (entry: HistoryEntry) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const filePath = findCodexSessionFileSync(projectPath, sessionId, isolation)
    return filePath ? watchCodexSessionFile(filePath, onEntry) : () => {}
  },

  getSessionFilePath(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): string | null {
    return findCodexSessionFileSync(projectPath, sessionId, isolation)
  },

  parseThinkingBlocks(line: string): string[] {
    const entry = parseCodexHistoryLine(line)
    if (!entry) return []
    return entry.blocks
      .filter((block): block is { type: 'thinking'; thinking: string } => block.type === 'thinking')
      .map((block) => block.thinking)
  },

  parseCompactionLine(line: string, prevLine?: string): CompactionSource | null {
    try {
      const obj = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> }
      const isCompacted =
        obj.type === 'compacted' ||
        (obj.type === 'event_msg' && obj.payload?.type === 'context_compacted')
      if (!isCompacted) return null
      const trigger = obj.payload?.trigger
      if (trigger === 'manual' || trigger === 'auto') return trigger
      if (prevLine) {
        try {
          const prev = JSON.parse(prevLine) as { type?: unknown; payload?: Record<string, unknown> }
          if (
            prev.type === 'event_msg' &&
            prev.payload?.type === 'user_message' &&
            typeof prev.payload.message === 'string' &&
            /^\/compact(?:\s|$)/i.test(prev.payload.message.trim())
          ) {
            return 'manual'
          }
        } catch { /* ignore malformed prevLine */ }
      }
      return 'unknown'
    } catch {
      return null
    }
  },

  detectTitleEvent(tabId: string, prevTitle: string | null, newTitle: string): void {
    if (prevTitle === null) return
    if (isCodexBusyTitle(prevTitle) && !isCodexBusyTitle(newTitle)) {
      signalByTab.get(tabId)?.('completeAndWait')
    }
  },

  registerSignalHandler(tabId: string, handler: (event: string) => void): void {
    signalByTab.set(tabId, handler)
  },

  deregisterTab(tabId: string): void {
    signalByTab.delete(tabId)
  },

  async resolveOwnerPid(candidatePids: number[]): Promise<number | null> {
    if (candidatePids.length === 0) return null
    try {
      const procs = await listProcesses()
      return resolveOwnerPidFromSnapshot(procs, candidatePids, (name) => name.startsWith('codex'))
    } catch (e) {
      cliLog(LOG_CH, `[resolveOwnerPid] failed: ${e}`)
      return null
    }
  },

  // ── Context insert ──────────────────────────────────────────────────────────

  contextInsert(relPath: string): string {
    // Codex uses "@" prefix for file references.
    return `@${relPath}`
  },

  // ── Settings (proxy) ──────────────────────────────────────────────────────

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
        key: 'noDaemon',
        label: 'Run without shared daemon',
        description: 'Launch with --no-daemon: each session runs its own app server instead of the shared background one. Account switching then restarts Codex sessions.',
        type: 'boolean',
        default: false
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
    const proxy = (getToolConfig(TOOL_ID).proxy as string) ?? ''
    if (!proxy) return {}
    return {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      // reqwest's system proxy resolution routes loopback traffic through the
      // proxy unless NO_PROXY explicitly excludes it, breaking local MCP servers.
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1'
    }
  },

  // ── Accounts ──────────────────────────────────────────────────────────────

  hasAccountSystem(): boolean {
    return true
  },

  accountSwitchNeedsRestart(): boolean {
    // The shared daemon is restarted by importCredentials and live TUIs
    // reconnect to it; a --no-daemon session keeps the old auth in-process.
    return isNoDaemon()
  },

  async isLoggedIn(isolation?: ProjectIsolationContext): Promise<boolean> {
    if (hasUsableCredentials(loadAuthJson(isolation))) return true
    const status = await getCodexLoginStatus(isolation)
    return !!status && /^logged in\b/i.test(status)
  },

  async getLoginIdentifier(isolation?: ProjectIsolationContext): Promise<string | null> {
    const auth = loadAuthJson(isolation)
    const identifier = auth ? getAuthIdentifier(auth) : null
    if (identifier) return identifier

    const status = await getCodexLoginStatus(isolation)
    const match = /^logged in using\s+(.+)$/i.exec(status ?? '')
    return match ? match[1].trim() : null
  },

  async exportCredentials(isolation?: ProjectIsolationContext): Promise<Record<string, unknown> | null> {
    const auth = loadAuthJson(isolation)
    if (!hasUsableCredentials(auth)) return null
    return { authJson: auth }
  },

  async importCredentials(credentials: Record<string, unknown>, isolation?: ProjectIsolationContext): Promise<void> {
    const auth = credentials.authJson
    if (!auth || typeof auth !== 'object') return
    if (!isolation?.isolated) await stopCodexDaemon()
    const authDir = codexAuthDir(isolation)
    const authPath = codexAuthPath(isolation)
    mkdirSync(authDir, { recursive: true })
    writeFileSync(authPath, JSON.stringify(auth, null, 2), 'utf-8')
  },

  async clearCredentials(isolation?: ProjectIsolationContext): Promise<void> {
    const authPath = codexAuthPath(isolation)
    if (!existsSync(authPath)) return
    if (!isolation?.isolated) await stopCodexDaemon()
    try {
      unlinkSync(authPath)
    } catch (e) {
      cliLog(LOG_CH, `[auth] failed to clear auth.json: ${e}`)
    }
  },

  async getUsageInfo(cacheMaxAgeMs?: number, isolation?: ProjectIsolationContext): Promise<UsageInfo | null> {
    return getCodexUsageInfo(cacheMaxAgeMs, isolation)
  }
}
