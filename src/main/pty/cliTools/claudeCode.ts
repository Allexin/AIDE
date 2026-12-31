import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, renameSync, watch, openSync, fstatSync, readSync, closeSync } from 'fs'
import type { FSWatcher } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { randomUUID } from 'crypto'
import { session } from 'electron'
import type { CliTool, CliSession, CompactionSource, SettingsField, UsageInfo, HistoryEntry, LaunchAdditions, LaunchContext, LaunchMcpServer } from './types'
import {
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import type { HookBinding } from '../../hooks/hookServer'
import { tabActivity } from '../tabActivity'
import { removeLaunchPath, shellLiteral, tabLaunchPath, writeLaunchFile } from './launchFiles'
import { writeTabHookSettings, cleanupTabHookSettings } from './claudeHooks'
import { scanSessions as scanDiskSessions, watchSessionsDir, getSessionsDir, readSessionPreview, readSessionHistory, parseHistoryLine } from './claudeCodeScanner'
import { getToolConfig, updateToolConfig } from '../../config/appConfig'
import { claudeHeadless } from '../../pipeline/headless/claudeHeadless'
import { cliLog } from './cliLogger'
import { findExecutable, listProcesses } from '../../platform'
import { resolveOwnerPidFromSnapshot } from '../../platform/processTree'
import {
  getActiveAccount,
  getSubscriptionUsageCache,
  listAccounts,
  releaseSubscriptionUsageRefresh,
  setSubscriptionUsageCache,
  tryAcquireSubscriptionUsageRefresh,
  updateAccount as updateStoredAccount
} from '../../config/accountStorage'

const LOG_CH = 'Claude Code Errors'
const TOOL_NAME = 'Claude Code'

/** Detected CLI version, parsed from the startup banner ("Claude Code vX.Y.Z"). */
let detectedCliVersion: string | null = null

/** Per-tab signal callbacks, set by PtyManager at spawn time. */
const signalByTab = new Map<string, (event: string) => void>()

/** Last PreCompact trigger observed per tab so the following SessionStart(source="compact") knows manual vs auto. */
const pendingCompactTriggerByTab = new Map<string, CompactionSource>()

function resolveEffectiveClaudeIsolation(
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

function resolveClaudePaths(isolation?: ProjectIsolationContext | null): {
  claudeDir: string
  claudeJsonPath: string
  credentialsJsonPath: string
} {
  if (isolation?.isolated && isolation.homeDir) {
    const claudeDir = join(isolation.homeDir, '.claude')
    return {
      claudeDir,
      claudeJsonPath: join(claudeDir, '.claude.json'),
      credentialsJsonPath: join(claudeDir, '.credentials.json')
    }
  }
  const claudeDir = join(homedir(), '.claude')
  return {
    claudeDir,
    claudeJsonPath: join(homedir(), '.claude.json'),
    credentialsJsonPath: join(claudeDir, '.credentials.json')
  }
}

/** Normalise a project path to the key format Claude uses in ~/.claude.json.
 *  Windows: backslashes → forward slashes. E.g. E:\Projects\X → E:/Projects/X
 */
function normaliseProjectKey(projectPath: string): string {
  return projectPath.replace(/\\/g, '/')
}

/** Ensure ~/.claude.json (or CLAUDE_CONFIG_DIR/.claude.json when isolated) marks
 *  the project as trusted so Claude Code doesn't show the
 *  "Do you trust files in this folder?" prompt.
 */
async function ensureProjectTrusted(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): Promise<void> {
  const effectiveIsolation = resolveEffectiveClaudeIsolation(projectPath, isolation)
  const { claudeJsonPath } = resolveClaudePaths(effectiveIsolation)
  const key = normaliseProjectKey(projectPath)

  let root: Record<string, unknown> = {}
  if (existsSync(claudeJsonPath)) {
    try {
      root = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'))
    } catch {
      // corrupt file — leave root as empty object, will be merged below
    }
  }

  const projects = (root.projects ?? {}) as Record<string, Record<string, unknown>>
  const entry = projects[key] ?? {}

  if (entry.hasTrustDialogAccepted === true) return // already trusted, nothing to do

  projects[key] = {
    allowedTools: [],
    mcpContextUris: [],
    mcpServers: {},
    enabledMcpjsonServers: [],
    disabledMcpjsonServers: [],
    ...entry,
    hasTrustDialogAccepted: true,
  }

  root.projects = projects
  mkdirSync(dirname(claudeJsonPath), { recursive: true })
  writeFileSync(claudeJsonPath, JSON.stringify(root, null, 2), 'utf-8')
}

/** Keys from ~/.claude.json that constitute auth credentials. */
const CREDENTIAL_KEYS = ['oauthAccount', 'userID'] as const

const TOOL_ID = 'claude-code'

/** Returns the configured proxy address, or null if not set. */
function resolveProxyAddress(): string | null {
  const addr = (getToolConfig(TOOL_ID).proxy as string) ?? ''
  return addr || null
}

/** Exponential backoff state for usage API 429 responses. */
const usageBackoff = { delay: 60_000, until: 0 }

/** When true, getUsageInfo returns a placeholder without hitting the API.
 *  Starts true (app launch) and is set true again on importCredentials (account switch). */
let usageSuppressed = true

function formatUsageReset(value: string): string {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleString(undefined, { timeZoneName: 'short' })
}

function usageFromCache(cached: Record<string, unknown>): UsageInfo {
  const s = (cached.session as Record<string, unknown>)?.percent as number ?? 0
  const w = (cached.week as Record<string, unknown>)?.percent as number ?? 0
  const maxP = Math.max(s, w)
  const lvl: UsageInfo['level'] = maxP >= 90 ? 'critical' : maxP >= 70 ? 'warn' : 'normal'
  const sResets = (cached.session as Record<string, unknown>)?.resets as string ?? ''
  const wResets = (cached.week as Record<string, unknown>)?.resets as string ?? ''
  return {
    summary: `${s}% / ${w}%`,
    tooltip: `session: ${s}%${sResets ? ` resets ${formatUsageReset(sResets)}` : ''}\nweek: ${w}%${wResets ? ` resets ${formatUsageReset(wResets)}` : ''}`,
    level: lvl,
    fetchedAt: (cached.updatedAt as number) || Date.now()
  }
}

function sharedUsageFromPayload(data: Record<string, unknown>, fetchedAt: number): UsageInfo | null {
  const fiveHour = data.five_hour as { utilization?: unknown; resets_at?: unknown } | undefined
  const sevenDay = data.seven_day as { utilization?: unknown; resets_at?: unknown } | undefined
  if (typeof fiveHour?.utilization !== 'number' || typeof sevenDay?.utilization !== 'number') return null
  return usageFromCache({
    session: {
      percent: Math.round(fiveHour.utilization),
      resets: typeof fiveHour.resets_at === 'string' ? fiveHour.resets_at : ''
    },
    week: {
      percent: Math.round(sevenDay.utilization),
      resets: typeof sevenDay.resets_at === 'string' ? sevenDay.resets_at : ''
    },
    updatedAt: fetchedAt
  })
}

function resolveSavedClaudeAccountId(identifier: string | null): string | null {
  if (!identifier) return null
  const accounts = listAccounts(TOOL_ID)
  const activeId = getActiveAccount(TOOL_ID)
  const active = accounts.find((account) => account.id === activeId)
  if (active?.identifier === identifier) return active.id
  return accounts.find((account) => account.identifier === identifier)?.id ?? null
}

function syncActiveClaudeCredentials(accountId: string, identifier: string): void {
  const { claudeJsonPath, credentialsJsonPath } = resolveClaudePaths()
  const saved = listAccounts(TOOL_ID).find((account) => account.id === accountId)
  if (!saved || saved.identifier !== identifier || !existsSync(credentialsJsonPath) || !existsSync(claudeJsonPath)) return
  try {
    const root = JSON.parse(readFileSync(claudeJsonPath, 'utf-8')) as Record<string, unknown>
    const oauthAccount = root.oauthAccount as Record<string, unknown> | undefined
    if (oauthAccount?.emailAddress !== identifier) return
    const liveCredentials = JSON.parse(readFileSync(credentialsJsonPath, 'utf-8')) as Record<string, unknown>
    const savedSnapshot = saved.credentials._credentialsJson as Record<string, unknown> | undefined
    const liveOauth = liveCredentials.claudeAiOauth as Record<string, unknown> | undefined
    const savedOauth = savedSnapshot?.claudeAiOauth as Record<string, unknown> | undefined
    if (!liveOauth?.accessToken || liveOauth.accessToken === savedOauth?.accessToken) return

    const credentials: Record<string, unknown> = { ...saved.credentials, _credentialsJson: liveCredentials }
    if (root.oauthAccount !== undefined) credentials.oauthAccount = root.oauthAccount
    if (root.userID !== undefined) credentials.userID = root.userID
    updateStoredAccount(TOOL_ID, accountId, identifier, credentials, saved.revision)
  } catch (e) {
    cliLog(LOG_CH, `[usage] failed to synchronize active account credentials: ${e}`)
  }
}

const mcpConfigByTab = new Map<string, string>()

function mcpConfigPath(tabId: string, isolation?: ProjectIsolationContext | null): string {
  return tabLaunchPath('claude-mcp', tabId, '.json', isolation)
}

/** Env vars added for Claude Code MCP launches: disables deferred ToolSearch so AIDE's tools load eagerly. */
export function claudeMcpEnv(servers: LaunchMcpServer[], parentEnv: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  if (!servers.some((s) => s.eagerTools && s.eagerTools.length > 0)) return undefined
  if (parentEnv.ENABLE_TOOL_SEARCH !== undefined) return undefined
  return { ENABLE_TOOL_SEARCH: 'false' }
}

/** A config for `--mcp-config`. */
export function claudeMcpConfig(servers: LaunchMcpServer[]): string {
  const mcpServers = Object.fromEntries(servers.map((server) => [server.name, {
    type: 'http', url: server.url, headers: { ...server.headers, ...server.tabHeaders }
  }]))
  return JSON.stringify({ mcpServers }, null, 2)
}

/** Inherited host auth env vars stripped from isolated Claude Code launches (REQ-5). */
export const CLAUDE_ISOLATION_UNSET_AUTH_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_API_KEY'
] as const

function buildUnsetAuthOverrides(
  names: readonly string[],
  parentEnv: NodeJS.ProcessEnv = process.env
): Record<string, undefined> {
  const overrides: Record<string, undefined> = {}
  const upperNames = new Set(names.map((name) => name.toUpperCase()))
  for (const name of names) {
    overrides[name] = undefined
  }
  for (const key of Object.keys(parentEnv)) {
    if (upperNames.has(key.toUpperCase())) {
      overrides[key] = undefined
    }
  }
  return overrides
}

export const claudeCodeTool: CliTool = {
  id: 'claude-code',
  name: TOOL_NAME,
  supportsIsolation: true,
  headless: claudeHeadless,

  getIsolationEnvOverrides(ctx: ProjectIsolationContext): Record<string, string | undefined> {
    if (!ctx.isolated || !ctx.homeDir) return {}
    return {
      ...buildUnsetAuthOverrides(CLAUDE_ISOLATION_UNSET_AUTH_ENV),
      CLAUDE_CONFIG_DIR: join(ctx.homeDir, '.claude')
    }
  },

  installUrl: 'https://claude.ai/download',

  skillDirs: {
    project: ['.claude/skills'],
    global: (home, isolation) => [
      join(isolation?.isolated && isolation.homeDir ? isolation.homeDir : home, '.claude', 'skills')
    ]
  },

  async isInstalled(): Promise<boolean> {
    return findExecutable('claude')
  },

  settingsFields(): SettingsField[] {
    return [
      {
        key: 'proxy',
        label: 'Proxy address',
        description: 'Leave empty to use no proxy (e.g. http://127.0.0.1:1080)',
        type: 'string',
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
    const addr = resolveProxyAddress()
    if (!addr) return {}
    return {
      HTTP_PROXY: addr,
      http_proxy: addr,
      HTTPS_PROXY: addr,
      https_proxy: addr,
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1'
    }
  },

  aideMcp: { supported: true },

  prepareLaunch(ctx: LaunchContext): LaunchAdditions {
    let args = ''
    // Write a per-tab settings file wiring SessionStart/Stop hooks back to AIDE's
    // hook server (deterministic tab -> transcript_path binding). Merges with the
    // user's project .claude/settings.json rather than replacing it.
    if (ctx.hook) {
      try {
        args += ` --settings ${shellLiteral(writeTabHookSettings(ctx.tabId, ctx.hook.port, ctx.hook.token, ctx.isolation))}`
      } catch (err) {
        cliLog(LOG_CH, `Failed to write hook settings for ${ctx.tabId}: ${String(err)}`)
      }
    }
    // --mcp-config adds to the user's and the project's MCP servers. It takes several
    // values, so it stays the last argument.
    let env: Record<string, string> | undefined
    if (ctx.mcpServers.length > 0) {
      try {
        const mcpPath = writeLaunchFile(mcpConfigPath(ctx.tabId, ctx.isolation), claudeMcpConfig(ctx.mcpServers))
        mcpConfigByTab.set(ctx.tabId, mcpPath)
        args += ` --mcp-config ${shellLiteral(mcpPath)}`
      } catch (err) {
        cliLog(LOG_CH, `Failed to write the MCP config for ${ctx.tabId}: ${String(err)}`)
      }
      env = claudeMcpEnv(ctx.mcpServers)
    }
    return env ? { args, env } : { args }
  },

  async prepareProject(projectPath: string, isolation?: ProjectIsolationContext): Promise<void> {
    await ensureProjectTrusted(projectPath, isolation)
  },

  async scanSessions(projectPath: string, isolation?: ProjectIsolationContext): Promise<CliSession[]> {
    const sessions = await scanDiskSessions(projectPath, isolation)
    return sessions.map((s) => ({
      sessionId: s.sessionId,
      slug: s.title,
      summary: s.summary || undefined,
      firstMessage: s.firstMessage || undefined,
      lastModified: new Date(s.mtime)
    }))
  },

  resumeCommand(sessionId: string): string {
    return `claude --resume ${sessionId}`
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
    if (binding.event === 'PreCompact') {
      const trigger = payload.trigger
      const source: CompactionSource = trigger === 'manual' || trigger === 'auto' ? trigger : 'unknown'
      pendingCompactTriggerByTab.set(binding.tabId, source)
      return
    }
    if (binding.event === 'SessionStart' && payload.source === 'compact') {
      const triggerFromHook = pendingCompactTriggerByTab.get(binding.tabId)
      pendingCompactTriggerByTab.delete(binding.tabId)
      const triggerFromPayload = payload.trigger === 'manual' || payload.trigger === 'auto'
        ? payload.trigger
        : undefined
      tabActivity.markCompacted(binding.tabId, triggerFromHook ?? triggerFromPayload ?? 'unknown')
    }
  },

  newSessionCommand(): string {
    return 'claude'
  },

  checkStartupHealth(accumulated: string): 'ok' | 'dead' | 'pending' {
    if (accumulated.includes('No conversation found with session ID')) return 'dead'
    // CLI sets terminal title to "✻ Claude Code" (OSC sequence) when ready
    if (accumulated.includes('Claude Code')) {
      // Parse version from startup banner: "Claude Code v2.1.69"
      const vm = /Claude Code v(\d+\.\d+\.\d+)/.exec(accumulated)
      if (vm) detectedCliVersion = vm[1]
      return 'ok'
    }
    return 'pending'
  },

  hasAccountSystem(): boolean {
    return true
  },

  accountSwitchNeedsRestart(): boolean {
    // Running Claude Code sessions re-read ~/.claude/.credentials.json.
    return false
  },

  async isLoggedIn(isolation?: ProjectIsolationContext): Promise<boolean> {
    const { claudeJsonPath } = resolveClaudePaths(isolation)
    if (!existsSync(claudeJsonPath)) return false
    try {
      const root = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'))
      return !!(root.oauthAccount && root.oauthAccount.emailAddress)
    } catch {
      return false
    }
  },

  async getLoginIdentifier(isolation?: ProjectIsolationContext): Promise<string | null> {
    const { claudeJsonPath } = resolveClaudePaths(isolation)
    if (!existsSync(claudeJsonPath)) return null
    try {
      const root = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'))
      return root.oauthAccount?.emailAddress ?? null
    } catch {
      return null
    }
  },

  async exportCredentials(isolation?: ProjectIsolationContext): Promise<Record<string, unknown> | null> {
    const { claudeJsonPath, credentialsJsonPath } = resolveClaudePaths(isolation)
    if (!existsSync(claudeJsonPath)) return null
    try {
      const root = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'))
      if (!root.oauthAccount) return null
      const creds: Record<string, unknown> = {}
      for (const key of CREDENTIAL_KEYS) {
        if (root[key] !== undefined) creds[key] = root[key]
      }
      // Also export access/refresh tokens from ~/.claude/.credentials.json (or isolated CLAUDE_CONFIG_DIR)
      if (existsSync(credentialsJsonPath)) {
        try {
          creds._credentialsJson = JSON.parse(readFileSync(credentialsJsonPath, 'utf-8'))
        } catch { /* ignore */ }
      }
      return creds
    } catch {
      return null
    }
  },

  async importCredentials(credentials: Record<string, unknown>, isolation?: ProjectIsolationContext): Promise<void> {
    const { claudeDir, claudeJsonPath, credentialsJsonPath } = resolveClaudePaths(isolation)
    if (!isolation?.isolated) usageSuppressed = true
    let root: Record<string, unknown> = {}
    if (existsSync(claudeJsonPath)) {
      try {
        root = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'))
      } catch {
        // start fresh
      }
    }
    for (const key of CREDENTIAL_KEYS) {
      if (credentials[key] !== undefined) {
        root[key] = credentials[key]
      }
    }
    mkdirSync(dirname(claudeJsonPath), { recursive: true })
    writeFileSync(claudeJsonPath, JSON.stringify(root, null, 2), 'utf-8')

    // Restore access/refresh tokens to .credentials.json
    if (credentials._credentialsJson) {
      mkdirSync(claudeDir, { recursive: true })
      writeFileSync(credentialsJsonPath, JSON.stringify(credentials._credentialsJson, null, 2), 'utf-8')
    }
  },

  async clearCredentials(isolation?: ProjectIsolationContext): Promise<void> {
    const { claudeJsonPath, credentialsJsonPath } = resolveClaudePaths(isolation)
    // Remove auth keys from .claude.json (keep other settings intact)
    if (existsSync(claudeJsonPath)) {
      try {
        const root = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'))
        for (const key of CREDENTIAL_KEYS) delete root[key]
        writeFileSync(claudeJsonPath, JSON.stringify(root, null, 2), 'utf-8')
      } catch { /* ignore */ }
    }
    // Remove the tokens file entirely
    if (existsSync(credentialsJsonPath)) {
      try { unlinkSync(credentialsJsonPath) } catch { /* ignore */ }
    }
  },

  async getUsageInfo(cacheMaxAgeMs = 20 * 60_000, isolation?: ProjectIsolationContext): Promise<UsageInfo | null> {
    const isolated = Boolean(isolation?.isolated)
    const { claudeJsonPath, credentialsJsonPath: credsPath } = resolveClaudePaths(isolation)
    const cachePath =
      isolated && isolation?.usageCacheDir
        ? join(isolation.usageCacheDir, 'claude-usage.json')
        : join(homedir(), '.aide', 'usage.json')

    // Resolve current account for cache ownership check
    let currentAccount: string | null = null
    try {
      if (existsSync(claudeJsonPath)) {
        const root = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'))
        currentAccount = root.oauthAccount?.emailAddress ?? null
      }
    } catch { /* ignore */ }

    // Isolated projects never read or write the global SQLite account/usage cache (REQ-9).
    const currentAccountId = isolated ? null : resolveSavedClaudeAccountId(currentAccount)
    if (currentAccountId && currentAccount) syncActiveClaudeCredentials(currentAccountId, currentAccount)
    const sharedCache = currentAccountId
      ? getSubscriptionUsageCache(TOOL_ID, currentAccountId)
      : null
    if (sharedCache && Date.now() - sharedCache.fetchedAtMs < cacheMaxAgeMs) {
      const cachedUsage = sharedUsageFromPayload(sharedCache.payload, sharedCache.fetchedAtMs)
      if (cachedUsage) {
        if (usageSuppressed) usageSuppressed = false
        return cachedUsage
      }
      cliLog(LOG_CH, '[usage] shared SQLite cache is missing five_hour or seven_day utilization')
    }

    // ── Try cached file first (shared across multiple AIDE instances) ──
    try {
      if (existsSync(cachePath)) {
        const cached = JSON.parse(readFileSync(cachePath, 'utf-8'))
        // If cache has an account field and it doesn't match current → cache miss
        const cacheAccount = cached.account as string | undefined
        const accountMatch = !cacheAccount || !currentAccount || cacheAccount === currentAccount
        if (accountMatch && cached.updatedAt && Date.now() - cached.updatedAt < cacheMaxAgeMs) {
          if (currentAccountId) {
            const sessionBucket = cached.session as Record<string, unknown> | undefined
            const weekBucket = cached.week as Record<string, unknown> | undefined
            setSubscriptionUsageCache(TOOL_ID, currentAccountId, {
              five_hour: { utilization: sessionBucket?.percent, resets_at: sessionBucket?.resets },
              seven_day: { utilization: weekBucket?.percent, resets_at: weekBucket?.resets }
            }, cached.updatedAt, 'aide-file')
          }
          if (usageSuppressed) usageSuppressed = false
          return usageFromCache(cached)
        }
        // Cache expired but we're in backoff and account matches — still use stale cache
        if (accountMatch && usageBackoff.until > Date.now()) {
          return usageFromCache(cached)
        }
      }
    } catch { /* cache miss — proceed to API */ }

    if (isolated) {
      return null
    }

    // After app start or account switch, skip API call (cache miss is fine — just show placeholder)
    if (usageSuppressed) {
      usageSuppressed = false
      return { summary: '–', tooltip: 'not available yet', level: 'normal', fetchedAt: Date.now() }
    }

    // If in backoff period and no cache, skip
    if (usageBackoff.until > Date.now()) return null

    // ── Fetch from API ──
    let accessToken: string | undefined
    try {
      if (existsSync(credsPath)) {
        const creds = JSON.parse(readFileSync(credsPath, 'utf-8'))
        accessToken = creds?.claudeAiOauth?.accessToken
      } else {
        cliLog(LOG_CH, `[usage] credentials file not found: ${credsPath}`)
      }
    } catch (e) {
      cliLog(LOG_CH, `[usage] failed to read credentials: ${e}`)
    }
    if (!accessToken) {
      cliLog(LOG_CH, '[usage] no access token found in credentials')
      return null
    }

    let refreshLeaseOwner: string | null = null
    if (currentAccountId) {
      refreshLeaseOwner = randomUUID()
      const acquired = tryAcquireSubscriptionUsageRefresh(
        TOOL_ID,
        currentAccountId,
        refreshLeaseOwner,
        Date.now(),
        60_000
      )
      if (!acquired) {
        return sharedCache ? sharedUsageFromPayload(sharedCache.payload, sharedCache.fetchedAtMs) : null
      }
    }

    try {
      const usageSession = session.fromPartition('claude-usage-api', { cache: false })
      const proxyAddr = resolveProxyAddress()
      await usageSession.setProxy({ proxyRules: proxyAddr ?? '' })

      const userAgent = `claude-cli/${detectedCliVersion ?? '1.0.0'} (external, cli)`
      const res = await usageSession.fetch('https://api.anthropic.com/api/oauth/usage', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': userAgent,
          'anthropic-beta': 'oauth-2025-04-20',
          'x-app': 'cli',
          'Content-Type': 'application/json'
        }
      })
      if (!res.ok) {
        if (res.status === 429) {
          // Exponential backoff: use retry-after header or double the delay
          const retryAfter = res.headers.get('retry-after')
          const delaySec = retryAfter ? parseInt(retryAfter, 10) : 0
          const backoffMs = delaySec > 0
            ? delaySec * 1000
            : Math.min(usageBackoff.delay * 2, 30 * 60 * 1000) // max 30 min
          usageBackoff.delay = backoffMs
          usageBackoff.until = Date.now() + backoffMs
          cliLog(LOG_CH, `[usage] 429 rate limited, backing off ${Math.round(backoffMs / 1000)}s`)
        } else {
          const body = await res.text().catch(() => '')
          cliLog(LOG_CH, `[usage] API returned ${res.status} ${res.statusText}: ${body}`)
        }
        return null
      }

      // Success — reset backoff
      usageBackoff.delay = 60_000
      usageBackoff.until = 0

      const data = (await res.json()) as Record<string, unknown>

      const expectedBuckets = [
        ['five_hour', data.five_hour],
        ['seven_day', data.seven_day]
      ] as const
      const responseAnomalies: string[] = []
      for (const [key, value] of expectedBuckets) {
        if (!value || typeof value !== 'object') {
          responseAnomalies.push(`missing ${key}`)
          continue
        }
        const bucket = value as Record<string, unknown>
        if (typeof bucket.utilization !== 'number') responseAnomalies.push(`${key}.utilization invalid`)
        if (bucket.utilization !== 0 &&
            (typeof bucket.resets_at !== 'string' || Number.isNaN(new Date(bucket.resets_at).getTime()))) {
          responseAnomalies.push(`${key}.resets_at invalid`)
        }
      }
      if (responseAnomalies.length > 0) {
        cliLog(LOG_CH, `[usage] response anomaly (${responseAnomalies.join(', ')}): ${JSON.stringify(data)}`)
      }

      const now = Date.now()
      const result = sharedUsageFromPayload(data, now)
      if (!result) {
        cliLog(LOG_CH, `[usage] required utilization buckets not found in response: ${JSON.stringify(data)}`)
        return null
      }

      if (currentAccountId) {
        setSubscriptionUsageCache(TOOL_ID, currentAccountId, data, now, 'aide')
      }

      // ── Write cache ──
      try {
        const dir = join(homedir(), '.aide')
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

        const toCache = (b?: { utilization: number | null; resets_at?: string }): { percent: number; resets: string } => ({
          percent: b ? Math.round(b.utilization!) : 0,
          // Preserve the server timestamp. Formatting it before persistence
          // previously made fresh and cached tooltips alternate between a full
          // date and a bare hour.
          resets: b?.resets_at ?? ''
        })

        const fiveHour = data.five_hour as { utilization: number | null; resets_at?: string } | undefined
        const sevenDay = data.seven_day as { utilization: number | null; resets_at?: string } | undefined
        if (fiveHour?.utilization == null || sevenDay?.utilization == null) {
          throw new Error('required five_hour or seven_day bucket is missing; cache was not updated')
        }

        const cacheData = {
          account: currentAccount ?? undefined,
          session: toCache(fiveHour),
          week: toCache(sevenDay),
          updatedAt: Date.now()
        }

        const tmp = cachePath + '.tmp'
        writeFileSync(tmp, JSON.stringify(cacheData, null, 2), 'utf-8')
        renameSync(tmp, cachePath)
      } catch (e) {
        cliLog(LOG_CH, `[usage] failed to write cache: ${e}`)
      }

      return result
    } catch (e) {
      cliLog(LOG_CH, `[usage] fetch error: ${e}`)
      return null
    } finally {
      if (currentAccountId && refreshLeaseOwner) {
        releaseSubscriptionUsageRefresh(TOOL_ID, currentAccountId, refreshLeaseOwner)
      }
    }
  },

  async resolveOwnerPid(candidatePids: number[]): Promise<number | null> {
    if (candidatePids.length === 0) return null
    try {
      const procs = await listProcesses()
      // Handles multi-hop chains: powershell → cmd.exe (npm shim) → claude.exe on
      // Windows, or bash → node → claude on Linux.
      return resolveOwnerPidFromSnapshot(procs, candidatePids, (name) => name.startsWith('claude'))
    } catch (e) {
      cliLog(LOG_CH, `[resolveOwnerPid] failed: ${e}`)
      return null
    }
  },

  detectTitleEvent(tabId: string, prevTitle: string | null, newTitle: string): void {
    // Detect transition into CompletedAndWaiting state:
    // Claude Code sets the title to a string starting with ✳ (U+2733) when it has
    // finished processing and is waiting for user input.
    const isWaiting = (t: string): boolean => t.codePointAt(0) === 0x2733
    if (prevTitle !== null && !isWaiting(prevTitle) && isWaiting(newTitle)) {
      signalByTab.get(tabId)?.('completeAndWait')
    }
  },

  /** Register the signal callback for a tab. Called by PtyManager at spawn time. */
  registerSignalHandler(tabId: string, handler: (event: string) => void): void {
    signalByTab.set(tabId, handler)
  },

  /** Remove the signal callback for a closed tab. */
  deregisterTab(tabId: string): void {
    signalByTab.delete(tabId)
    pendingCompactTriggerByTab.delete(tabId)
    cleanupTabHookSettings(tabId)
    const mcpPath = mcpConfigByTab.get(tabId) ?? mcpConfigPath(tabId)
    mcpConfigByTab.delete(tabId)
    removeLaunchPath(mcpPath)
  },

  getSessionPreview(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
    return Promise.resolve(readSessionPreview(getSessionsDir(projectPath, isolation), sessionId))
  },

  getSessionHistory(projectPath: string, sessionId: string, isolation?: ProjectIsolationContext) {
    return readSessionHistory(getSessionsDir(projectPath, isolation), sessionId)
  },

  subscribeToSessionHistory(
    projectPath: string,
    sessionId: string,
    onEntry: (entry: HistoryEntry) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const filePath = join(getSessionsDir(projectPath, isolation), `${sessionId}.jsonl`)
    if (!existsSync(filePath)) return () => {}

    let stopped = false
    let watcher: FSWatcher | null = null

    // Track current file size so we only read new content
    let offset = 0
    try {
      const fd = openSync(filePath, 'r')
      offset = fstatSync(fd).size
      closeSync(fd)
    } catch { /* ignore */ }

    const readNewEntries = () => {
      if (stopped || !existsSync(filePath)) return

      let fd: number
      try {
        fd = openSync(filePath, 'r')
      } catch {
        return
      }

      try {
        const fileSize = fstatSync(fd)
        if (fileSize.size <= offset) return

        const len = fileSize.size - offset
        const buf = Buffer.alloc(len)
        readSync(fd, buf, 0, len, offset)
        offset = fileSize.size

        const text = buf.toString('utf-8')
        for (const line of text.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const entry = parseHistoryLine(trimmed)
          if (entry && !stopped) onEntry(entry)
        }
      } finally {
        closeSync(fd)
      }
    }

    try {
      watcher = watch(filePath, () => readNewEntries())
    } catch { /* ignore */ }

    return () => {
      stopped = true
      watcher?.close()
    }
  },

  getSessionFilePath(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): string {
    return join(getSessionsDir(projectPath, isolation), `${sessionId}.jsonl`)
  },

  contextInsert(relPath: string): string {
    return `@${relPath}`
  },

  parseThinkingBlocks(line: string): string[] {
    try {
      const obj = JSON.parse(line)
      if (obj.type !== 'assistant') return []
      const content = obj?.message?.content
      if (!Array.isArray(content)) return []
      return content
        .filter((b: unknown) =>
          typeof b === 'object' && b !== null &&
          (b as { type?: string }).type === 'thinking' &&
          typeof (b as { thinking?: unknown }).thinking === 'string' &&
          (b as { thinking: string }).thinking.length > 0
        )
        .map((b: unknown) => (b as { thinking: string }).thinking)
    } catch {
      return []
    }
  },

  parseCompactionLine(line: string): CompactionSource | null {
    try {
      const obj = JSON.parse(line) as { type?: unknown; subtype?: unknown; compactMetadata?: { trigger?: unknown } }
      if (obj.type !== 'system' || obj.subtype !== 'compact_boundary') return null
      const trigger = obj.compactMetadata?.trigger
      return trigger === 'manual' || trigger === 'auto' ? trigger : 'unknown'
    } catch {
      return null
    }
  },

  watchForNewSessions(
    projectPath: string,
    onNew: (session: CliSession) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const effectiveIsolation = resolveEffectiveClaudeIsolation(projectPath, isolation)
    const sessionsDir = getSessionsDir(projectPath, effectiveIsolation)
    return watchSessionsDir(
      sessionsDir,
      (sessionId: string) => {
        onNew({
          sessionId,
          slug: TOOL_NAME,
          lastModified: new Date()
        })
      },
      { emitInitialWhenCreated: Boolean(effectiveIsolation?.isolated) }
    )
  }
}
