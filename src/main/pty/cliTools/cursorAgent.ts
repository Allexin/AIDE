import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, posix, win32 } from 'path'
import { findExecutable, listProcesses } from '../../platform'
import { resolveOwnerPidFromSnapshot } from '../../platform/processTree'
import { randomUUID } from 'crypto'
import { session } from 'electron'
import { cursorHeadless } from '../../pipeline/headless/cursorHeadless'
import type { CliTool, SettingsField, UsageInfo, LaunchAdditions, LaunchContext, LaunchMcpServer } from './types'
import {
  buildCaseInsensitiveEnvUnsets,
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { removeLaunchPath, shellLiteral, tabLaunchPath, writeLaunchFile } from './launchFiles'
import { getToolConfig, updateToolConfig } from '../../config/appConfig'
import { cliLog } from './cliLogger'
import {
  clearSubscriptionUsageCache,
  getActiveAccount,
  getSubscriptionUsageCache,
  listAccounts,
  releaseSubscriptionUsageRefresh,
  setSubscriptionUsageCache,
  tryAcquireSubscriptionUsageRefresh,
  updateAccount as updateStoredAccount
} from '../../config/accountStorage'
import {
  getCursorSessionFilePath,
  parseCursorThinkingBlocks,
  readCursorSessionHistory,
  readCursorSessionPreview,
  scanCursorSessions,
  watchCursorSessions
} from './cursorAgentScanner'
import { readCursorStoreHistory, watchCursorStoreHistory } from './cursorAgentStoreScanner'

const TOOL_ID = 'cursor-agent'
const TOOL_NAME = 'Cursor Agent CLI'
const LOG_CH = 'Cursor Agent CLI'
const APP_USER_KEY = 'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser'
const DEFAULT_BACKEND_URL = 'https://api2.cursor.sh'
const USAGE_CACHE_PATH = join(homedir(), '.aide', 'cursor-agent-usage.json')
const DEFAULT_USAGE_CACHE_MAX_AGE_MS = 20 * 60_000
const USAGE_BACKOFF_BASE_MS = 60_000
const USAGE_BACKOFF_MAX_MS = 30 * 60 * 1000
const INACTIVITY_THRESHOLD = 5 // seconds of silence -> completeAndWait (same behavior as Qwen/OpenCode)

type BetterSqlite3Database = import('better-sqlite3').Database

interface CursorAuthJson {
  accessToken?: string
  refreshToken?: string
  [key: string]: unknown
}

interface CursorAccountBundle {
  email?: string
  accessToken?: string
  refreshToken?: string
  signUpType?: string
  membershipType?: string
  subscriptionStatus?: string
  openAIKey?: string
  claudeKey?: string
  googleKey?: string
  teamIds?: unknown[]
  backendUrl?: string
  authClientId?: string
}

interface CursorStateAppUser {
  membershipType?: string
  subscriptionStatus?: string
  cursorCreds?: {
    backendUrl?: string
    authClientId?: string
    [key: string]: unknown
  }
  aiSettings?: {
    teamIds?: unknown[]
    [key: string]: unknown
  }
  [key: string]: unknown
}

interface CursorUsageCache {
  account: string | null
  summary: string
  tooltip: string
  level: UsageInfo['level']
  hasLimit: boolean
  fetchedAt: number
}

const usageBackoff = { delay: USAGE_BACKOFF_BASE_MS, until: 0 }
let usageSuppressed = true
const warnedKeys = new Set<string>()

interface InactivityState {
  counter: number
  interval: ReturnType<typeof setInterval>
}
const inactivityByTab = new Map<string, InactivityState>()
const signalByTab = new Map<string, (event: string) => void>()

function warnOnce(key: string, message: string): void {
  if (warnedKeys.has(key)) return
  warnedKeys.add(key)
  cliLog(LOG_CH, `[warn] ${message}`)
}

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
    }, 1000)
  }
  inactivityByTab.set(tabId, state)
}

function cleanupInactivity(tabId: string): void {
  const state = inactivityByTab.get(tabId)
  if (state) {
    clearInterval(state.interval)
    inactivityByTab.delete(tabId)
  }
  signalByTab.delete(tabId)
}

function resolveProxyAddress(): string | null {
  const raw = getToolConfig(TOOL_ID).proxy
  const addr = typeof raw === 'string' ? raw.trim() : ''
  return addr || null
}

/** Build proxy env overrides for Cursor Agent (PTY + headless). */
export function buildCursorProxyEnv(proxy: string | null | undefined): Record<string, string> {
  const addr = typeof proxy === 'string' ? proxy.trim() : ''
  if (!addr) return {}
  return {
    HTTP_PROXY: addr,
    HTTPS_PROXY: addr,
    http_proxy: addr,
    https_proxy: addr,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    // Cursor Agent runs on bundled Node 24; global-agent hooks node:http(s),
    // while global fetch() (undici) ignores HTTP(S)_PROXY unless this flag is set.
    NODE_USE_ENV_PROXY: '1'
  }
}

/** Inherited host auth / credential-store env vars stripped from isolated Cursor Agent launches (REQ-5). */
export const CURSOR_ISOLATION_UNSET_AUTH_ENV = [
  'CURSOR_AUTH_TOKEN',
  'CURSOR_API_KEY',
  'CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER'
] as const

function resolveEffectiveCursorIsolation(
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

function pathJoinFor(platform: NodeJS.Platform): (...paths: string[]) => string {
  if (platform === process.platform) return join
  return platform === 'win32' ? win32.join : posix.join
}

export function getCursorRootDir(
  isolation?: ProjectIsolationContext | null,
  platform: NodeJS.Platform = process.platform
): string {
  const pjoin = pathJoinFor(platform)
  if (isolation?.isolated) {
    if (platform === 'win32') return pjoin(isolation.appDataDir, 'Cursor')
    if (platform === 'darwin') return pjoin(isolation.homeDir, 'Library', 'Application Support', 'Cursor')
    return pjoin(isolation.xdgConfigHome, 'Cursor')
  }
  if (platform === 'win32') {
    const appData = process.env.APPDATA
    return appData ? pjoin(appData, 'Cursor') : pjoin(homedir(), 'AppData', 'Roaming', 'Cursor')
  }
  if (platform === 'darwin') {
    return pjoin(homedir(), 'Library', 'Application Support', 'Cursor')
  }
  // Linux: follow XDG, defaulting to ~/.config/Cursor
  const xdg = process.env.XDG_CONFIG_HOME
  return pjoin(xdg && xdg.trim() ? xdg : pjoin(homedir(), '.config'), 'Cursor')
}

export function getCursorAuthPath(
  isolation?: ProjectIsolationContext | null,
  platform: NodeJS.Platform = process.platform
): string {
  const pjoin = pathJoinFor(platform)
  if (isolation?.isolated) {
    if (platform === 'win32') return pjoin(isolation.appDataDir, 'Cursor', 'auth.json')
    if (platform === 'darwin') return pjoin(isolation.homeDir, 'Library', 'Application Support', 'Cursor', 'auth.json')
    // Linux: Cursor CLI's getAuthFilePath uses lowercase `<XDG_CONFIG_HOME>/cursor/auth.json`
    return pjoin(isolation.xdgConfigHome, 'cursor', 'auth.json')
  }
  return pjoin(getCursorRootDir(isolation, platform), 'auth.json')
}

export function getCursorStateDbPath(
  isolation?: ProjectIsolationContext | null,
  platform: NodeJS.Platform = process.platform
): string {
  const pjoin = pathJoinFor(platform)
  return pjoin(getCursorRootDir(isolation, platform), 'User', 'globalStorage', 'state.vscdb')
}

function openStateDb(
  readonly: boolean,
  isolation?: ProjectIsolationContext | null
): BetterSqlite3Database | null {
  const dbPath = getCursorStateDbPath(isolation)
  if (!existsSync(dbPath)) return null
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3') as typeof import('better-sqlite3')
    return new Database(dbPath, { readonly, fileMustExist: true })
  } catch (e) {
    cliLog(LOG_CH, `[account] failed to open Cursor state db: ${e}`)
    return null
  }
}

function decodeSqlValue(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value == null) return null
  try {
    return Buffer.from(value as Buffer | Uint8Array).toString('utf-8')
  } catch {
    return null
  }
}

function readAuthJson(isolation?: ProjectIsolationContext | null): CursorAuthJson {
  const authPath = getCursorAuthPath(isolation)
  if (!existsSync(authPath)) return {}
  try {
    return JSON.parse(readFileSync(authPath, 'utf-8')) as CursorAuthJson
  } catch {
    return {}
  }
}

export function getCursorCliConfigPath(
  isolation?: ProjectIsolationContext | null,
  platform: NodeJS.Platform = process.platform
): string {
  const pjoin = pathJoinFor(platform)
  const baseHome = isolation?.isolated && isolation.homeDir ? isolation.homeDir : homedir()
  return pjoin(baseHome, '.cursor', 'cli-config.json')
}

interface CursorCliAuthInfo {
  email?: string
  displayName?: string
  userId?: number
  authId?: string
}

// Cursor moved the CLI session token to auth.json, which carries no identity.
// The signed-in email now lives in cli-config.json.
function readCliAuthInfo(isolation?: ProjectIsolationContext | null): CursorCliAuthInfo {
  const configPath = getCursorCliConfigPath(isolation)
  if (!existsSync(configPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf-8')) as { authInfo?: CursorCliAuthInfo }
    return parsed.authInfo && typeof parsed.authInfo === 'object' ? parsed.authInfo : {}
  } catch {
    return {}
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp`
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8')
  renameSync(tmp, filePath)
}

function readStateKeyMap(
  keys: string[],
  isolation?: ProjectIsolationContext | null
): Record<string, string> {
  if (keys.length === 0) return {}
  const db = openStateDb(true, isolation)
  if (!db) return {}
  try {
    const placeholders = keys.map(() => '?').join(', ')
    const rows = db
      .prepare(`SELECT key, value FROM ItemTable WHERE key IN (${placeholders})`)
      .all(...keys) as Array<{ key: string; value: unknown }>
    const out: Record<string, string> = {}
    for (const row of rows) {
      const decoded = decodeSqlValue(row.value)
      if (decoded != null) out[row.key] = decoded
    }
    return out
  } catch (e) {
    warnOnce(
      'account-state-read',
      `Failed to read Cursor state.vscdb keys. Cursor account storage schema may have changed: ${String(e)}`
    )
    cliLog(LOG_CH, `[account] failed to read state keys: ${e}`)
    return {}
  } finally {
    db.close()
  }
}

function readAppUserFromStateDb(isolation?: ProjectIsolationContext | null): CursorStateAppUser {
  const keyMap = readStateKeyMap([APP_USER_KEY], isolation)
  const raw = keyMap[APP_USER_KEY]
  if (!raw) return {}
  try {
    return JSON.parse(raw) as CursorStateAppUser
  } catch {
    warnOnce(
      'account-app-user-json',
      `Cursor applicationUser JSON is unreadable (key=${APP_USER_KEY}). Account sync will stay in best-effort mode.`
    )
    return {}
  }
}

function loadCurrentAccountBundle(isolation?: ProjectIsolationContext | null): CursorAccountBundle {
  const auth = readAuthJson(isolation)
  const keyMap = readStateKeyMap([
    'cursorAuth/accessToken',
    'cursorAuth/refreshToken',
    'cursorAuth/cachedEmail',
    'cursorAuth/cachedSignUpType',
    'cursorAuth/stripeMembershipType',
    'cursorAuth/stripeSubscriptionStatus',
    'cursorAuth/openAIKey',
    'cursorAuth/claudeKey',
    'cursorAuth/googleKey'
  ], isolation)
  const appUser = readAppUserFromStateDb(isolation)
  const cliAuthInfo = readCliAuthInfo(isolation)
  const stateAccessToken = keyMap['cursorAuth/accessToken']
  const stateRefreshToken = keyMap['cursorAuth/refreshToken']
  if (!stateAccessToken && !stateRefreshToken && (auth.accessToken || auth.refreshToken)) {
    warnOnce(
      'account-keys-missing',
      'Cursor account keys are missing in state.vscdb while auth.json contains tokens. Account sync will continue in degraded compatibility mode.'
    )
  }

  return {
    email: keyMap['cursorAuth/cachedEmail'] || cliAuthInfo.email,
    accessToken: stateAccessToken || auth.accessToken,
    refreshToken: stateRefreshToken || auth.refreshToken,
    signUpType: keyMap['cursorAuth/cachedSignUpType'],
    membershipType: keyMap['cursorAuth/stripeMembershipType'] || appUser.membershipType,
    subscriptionStatus: keyMap['cursorAuth/stripeSubscriptionStatus'] || appUser.subscriptionStatus,
    openAIKey: keyMap['cursorAuth/openAIKey'],
    claudeKey: keyMap['cursorAuth/claudeKey'],
    googleKey: keyMap['cursorAuth/googleKey'],
    teamIds: Array.isArray(appUser.aiSettings?.teamIds) ? appUser.aiSettings?.teamIds : [],
    backendUrl: appUser.cursorCreds?.backendUrl || DEFAULT_BACKEND_URL,
    authClientId: appUser.cursorCreds?.authClientId
  }
}

function writeAccountBundle(
  bundle: CursorAccountBundle,
  isolation?: ProjectIsolationContext | null
): void {
  const authPath = getCursorAuthPath(isolation)
  const prevAuth = readAuthJson(isolation)
  const nextAuth: CursorAuthJson = {
    ...prevAuth,
    accessToken: bundle.accessToken ?? '',
    refreshToken: bundle.refreshToken ?? ''
  }
  writeJsonAtomic(authPath, nextAuth)

  if (isolation?.isolated) {
    // Isolated projects run CLI-only (without Cursor IDE's state.vscdb), so mirror
    // email identity into isolated cli-config.json (where Cursor CLI keeps authInfo).
    const cliConfigPath = getCursorCliConfigPath(isolation)
    let parsed: Record<string, unknown> = {}
    if (existsSync(cliConfigPath)) {
      try {
        const raw = JSON.parse(readFileSync(cliConfigPath, 'utf-8')) as unknown
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>
        }
      } catch {
        parsed = {}
      }
    }
    if (bundle.email) {
      const prevAuthInfo =
        parsed.authInfo && typeof parsed.authInfo === 'object' && !Array.isArray(parsed.authInfo)
          ? (parsed.authInfo as Record<string, unknown>)
          : {}
      writeJsonAtomic(cliConfigPath, {
        ...parsed,
        authInfo: { ...prevAuthInfo, email: bundle.email }
      })
    } else if (bundle.email === '' && existsSync(cliConfigPath) && 'authInfo' in parsed) {
      const nextConfig = { ...parsed }
      delete nextConfig.authInfo
      writeJsonAtomic(cliConfigPath, nextConfig)
    }
  }

  const db = openStateDb(false, isolation)
  if (!db) return

  try {
    const currentAppUser = readAppUserFromStateDb(isolation)
    const tx = db.transaction(() => {
      const upsert = db.prepare(`
        INSERT INTO ItemTable(key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
      `)

      upsert.run('cursorAuth/accessToken', bundle.accessToken ?? '')
      upsert.run('cursorAuth/refreshToken', bundle.refreshToken ?? '')
      upsert.run('cursorAuth/cachedEmail', bundle.email ?? '')
      upsert.run('cursorAuth/cachedSignUpType', bundle.signUpType ?? '')
      upsert.run('cursorAuth/stripeMembershipType', bundle.membershipType ?? '')
      upsert.run('cursorAuth/stripeSubscriptionStatus', bundle.subscriptionStatus ?? '')
      upsert.run('cursorAuth/openAIKey', bundle.openAIKey ?? '')
      upsert.run('cursorAuth/claudeKey', bundle.claudeKey ?? '')
      upsert.run('cursorAuth/googleKey', bundle.googleKey ?? '')

      const nextAppUser: CursorStateAppUser = {
        ...currentAppUser,
        membershipType: bundle.membershipType ?? currentAppUser.membershipType,
        subscriptionStatus: bundle.subscriptionStatus ?? currentAppUser.subscriptionStatus,
        aiSettings: {
          ...(currentAppUser.aiSettings ?? {}),
          teamIds: Array.isArray(bundle.teamIds) ? bundle.teamIds : (currentAppUser.aiSettings?.teamIds ?? [])
        }
      }
      upsert.run(APP_USER_KEY, JSON.stringify(nextAppUser))
    })
    tx()
  } catch (e) {
    warnOnce(
      'account-state-write',
      `Failed to write Cursor account state keys. Cursor storage schema may have changed: ${String(e)}`
    )
  } finally {
    db.close()
  }
}

function formatUsdFromCents(cents: number | null | undefined): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '$0.00'
  return `$${(cents / 100).toFixed(2)}`
}

function asFiniteNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

function normalizePercent(value: unknown): number | null {
  const n = asFiniteNumber(value)
  if (n == null) return null
  // Cursor may return either 0..1 fraction or 0..100 percent.
  return n <= 1 ? Math.round(n * 100) : Math.round(n)
}

function pickField(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key]
  }
  return undefined
}

function pickNumberField(obj: Record<string, unknown>, keys: string[]): number | null {
  return asFiniteNumber(pickField(obj, keys))
}

function pickStringField(obj: Record<string, unknown>, keys: string[]): string | null {
  const value = pickField(obj, keys)
  return typeof value === 'string' ? value : null
}

function parseEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

function usageFromCache(cached: CursorUsageCache): UsageInfo {
  return {
    summary: cached.summary,
    tooltip: cached.tooltip,
    level: cached.level,
    fetchedAt: cached.fetchedAt,
    hasLimit: cached.hasLimit
  }
}

function readUsageCache(currentAccount: string | null, cachePath: string = USAGE_CACHE_PATH): CursorUsageCache | null {
  if (!existsSync(cachePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf-8')) as CursorUsageCache
    if ((parsed.account ?? null) !== (currentAccount ?? null)) return null
    return parsed
  } catch {
    return null
  }
}

function writeUsageCache(cache: CursorUsageCache): void {
  writeJsonAtomic(USAGE_CACHE_PATH, cache)
}

async function fetchCursorUsagePayloads(
  accessToken: string,
  backendUrl: string
): Promise<{ usage: Record<string, unknown>; plan: Record<string, unknown> } | null> {
  const usageSession = session.fromPartition('cursor-agent-usage-api', { cache: false })
  const proxyAddr = resolveProxyAddress()
  await usageSession.setProxy({ proxyRules: proxyAddr ?? '' })

  const requestHeaders = (): Record<string, string> => {
    const requestId = randomUUID()
    return {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'X-Request-ID': requestId,
      'X-Amzn-Trace-Id': `Root=${requestId}`,
      'x-cursor-client-type': 'ide',
      'x-cursor-client-device-type': 'desktop'
    }
  }

  const call = async (method: string): Promise<Record<string, unknown> | null> => {
    const res = await usageSession.fetch(`${backendUrl}/aiserver.v1.DashboardService/${method}`, {
      method: 'POST',
      headers: requestHeaders(),
      body: '{}'
    })

    if (!res.ok) {
      if (res.status === 429) {
        const retryAfter = res.headers.get('retry-after')
        const retryAfterSec = retryAfter ? parseInt(retryAfter, 10) : 0
        const delayMs = retryAfterSec > 0
          ? retryAfterSec * 1000
          : Math.min(usageBackoff.delay * 2, USAGE_BACKOFF_MAX_MS)
        usageBackoff.delay = delayMs
        usageBackoff.until = Date.now() + delayMs
        cliLog(LOG_CH, `[usage] 429 for ${method}, backing off ${Math.round(delayMs / 1000)}s`)
      } else {
        cliLog(LOG_CH, `[usage] ${method} failed: ${res.status} ${res.statusText}`)
      }
      return null
    }

    usageBackoff.delay = USAGE_BACKOFF_BASE_MS
    usageBackoff.until = 0
    return await res.json() as Record<string, unknown>
  }

  const usage = await call('GetCurrentPeriodUsage')
  if (!usage) return null
  const plan = await call('GetPlanInfo')
  if (!plan) return null
  return { usage, plan }
}

async function refreshCursorAccessToken(bundle: CursorAccountBundle): Promise<CursorAccountBundle> {
  const refreshToken = bundle.refreshToken
  if (!refreshToken) return bundle
  if (!bundle.authClientId) return bundle
  const backendUrl = bundle.backendUrl || DEFAULT_BACKEND_URL

  const usageSession = session.fromPartition('cursor-agent-usage-api', { cache: false })
  const proxyAddr = resolveProxyAddress()
  await usageSession.setProxy({ proxyRules: proxyAddr ?? '' })

  try {
    const res = await usageSession.fetch(`${backendUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: bundle.authClientId,
        refresh_token: refreshToken
      })
    })
    if (!res.ok) return bundle
    const payload = await res.json() as { access_token?: string; id_token?: string; refresh_token?: string; shouldLogout?: boolean }
    const nextAccessToken = payload.access_token || payload.id_token
    if (!nextAccessToken || payload.shouldLogout === true) return bundle

    const refreshed: CursorAccountBundle = {
      ...bundle,
      accessToken: nextAccessToken,
      refreshToken: payload.refresh_token ?? bundle.refreshToken
    }
    writeAccountBundle(refreshed)
    return refreshed
  } catch {
    return bundle
  }
}

function cursorUsageFromPayloads(
  payloads: { usage: Record<string, unknown>; plan: Record<string, unknown> },
  bundle: CursorAccountBundle,
  fetchedAt: number
): UsageInfo | null {
  const usage = payloads.usage
  const plan = payloads.plan
  const planUsage = (
    (usage.plan_usage as Record<string, unknown> | undefined) ??
    (usage.planUsage as Record<string, unknown> | undefined) ??
    {}
  )
  const planInfo = (
    (plan.plan_info as Record<string, unknown> | undefined) ??
    (plan.planInfo as Record<string, unknown> | undefined) ??
    {}
  )

  const totalSpend = pickNumberField(planUsage, ['total_spend', 'totalSpend']) ?? 0
  const includedSpend = pickNumberField(planUsage, ['included_spend', 'includedSpend']) ?? 0
  const bonusSpend = pickNumberField(planUsage, ['bonus_spend', 'bonusSpend']) ?? 0
  const apiSpend = pickNumberField(planUsage, ['api_spend', 'apiSpend']) ?? 0
  const autoSpend = pickNumberField(planUsage, ['auto_spend', 'autoSpend']) ?? 0
  const limitFromUsage = pickNumberField(planUsage, ['limit']) ?? 0
  const apiLimit = pickNumberField(planUsage, ['api_limit', 'apiLimit']) ?? 0
  const autoLimit = pickNumberField(planUsage, ['auto_limit', 'autoLimit']) ?? 0
  const includedAmountFromPlan = pickNumberField(planInfo, ['included_amount_cents', 'includedAmountCents']) ?? 0

  let usedCents = totalSpend
  if (usedCents <= 0 && (apiSpend > 0 || autoSpend > 0)) usedCents = apiSpend + autoSpend
  if (usedCents <= 0 && includedSpend > 0) usedCents = includedSpend

  let limitCents = limitFromUsage
  if (limitCents <= 0 && includedAmountFromPlan > 0) limitCents = includedAmountFromPlan
  if (limitCents <= 0 && (apiLimit > 0 || autoLimit > 0)) limitCents = apiLimit + autoLimit

  const remainingRaw = pickNumberField(planUsage, ['remaining'])
  const remainingCents = remainingRaw != null
    ? remainingRaw
    : (limitCents > 0 ? Math.max(0, limitCents - usedCents) : 0)
  const totalPercent = normalizePercent(pickField(planUsage, ['total_percent_used', 'totalPercentUsed']))
  const apiPercent = normalizePercent(pickField(planUsage, ['api_percent_used', 'apiPercentUsed']))
  const autoPercent = normalizePercent(pickField(planUsage, ['auto_percent_used', 'autoPercentUsed']))
  const computedPercent = limitCents > 0 ? Math.round((usedCents / limitCents) * 100) : null
  const primaryPercent = apiPercent ?? totalPercent ?? computedPercent
  const secondaryPercent = totalPercent ?? computedPercent
  if (primaryPercent === null && secondaryPercent === null) return null

  const maximum = Math.max(primaryPercent ?? 0, secondaryPercent ?? 0)
  const level: UsageInfo['level'] = maximum > 90 ? 'critical' : maximum < 50 ? 'normal' : 'warn'
  const planName =
    pickStringField(planInfo, ['plan_name', 'planName']) ??
    bundle.membershipType ??
    'unknown'
  const displayMessage = pickStringField(usage, ['display_message', 'displayMessage']) ?? ''
  const hasLimit = limitCents > 0 || totalPercent !== null || apiPercent !== null || autoPercent !== null
  const billingCycleEndMs =
    parseEpochMs(pickField(usage, ['billing_cycle_end', 'billingCycleEnd'])) ??
    parseEpochMs(pickField(planInfo, ['billing_cycle_end', 'billingCycleEnd']))
  const resetAt = billingCycleEndMs != null
    ? new Date(billingCycleEndMs).toLocaleString(undefined, { timeZoneName: 'short' })
    : null
  const displayPercent = (value: number | null): string => value === null ? 'n/a' : `${value}%`

  cliLog(
    LOG_CH,
    `[usage] parsed metrics plan=${planName} total=${totalSpend} included=${includedSpend} api=${apiSpend} auto=${autoSpend} limit=${limitCents} pct(primary/total/auto)=${primaryPercent ?? 'n/a'}/${secondaryPercent ?? 'n/a'}/${autoPercent ?? 'n/a'} keys(planUsage)=[${Object.keys(planUsage).join(',')}]`
  )

  return {
    summary: `${displayPercent(primaryPercent)} / ${displayPercent(secondaryPercent)}`,
    tooltip: [
      `Plan: ${planName}`,
      `API usage: ${displayPercent(apiPercent ?? primaryPercent)}`,
      `Total usage: ${displayPercent(secondaryPercent)}`,
      `Used: ${formatUsdFromCents(usedCents)}`,
      includedAmountFromPlan > 0 ? `Included: ${formatUsdFromCents(includedSpend)} / ${formatUsdFromCents(includedAmountFromPlan)}` : null,
      apiSpend > 0 || apiPercent !== null ? `API: ${formatUsdFromCents(apiSpend)}${apiPercent !== null ? ` (${apiPercent}%)` : ''}` : null,
      autoSpend > 0 || autoPercent !== null ? `Auto: ${formatUsdFromCents(autoSpend)}${autoPercent !== null ? ` (${autoPercent}%)` : ''}` : null,
      bonusSpend > 0 ? `Bonus: ${formatUsdFromCents(bonusSpend)}` : null,
      `Remaining: ${formatUsdFromCents(remainingCents)}`,
      hasLimit ? `Limit: ${formatUsdFromCents(limitCents)}` : 'Limit: not set',
      resetAt ? `Resets: ${resetAt}` : null,
      displayMessage ? `Message: ${displayMessage}` : null
    ].filter((value): value is string => !!value).join('\n'),
    level,
    fetchedAt,
    hasLimit
  }
}

function saveRefreshedCursorAccount(accountId: string, bundle: CursorAccountBundle): void {
  const stored = listAccounts(TOOL_ID).find((account) => account.id === accountId)
  if (!stored) return
  const credentials = { ...stored.credentials, ...bundle }
  const identifier = bundle.email || stored.identifier
  updateStoredAccount(TOOL_ID, accountId, identifier, credentials, stored.revision)
}

// Cursor issues a single 60-day `type: session` JWT and stores it as both
// accessToken and refreshToken, so refreshCursorAccessToken can only ever fire
// once that token is already dead. Following the CLI's own auth.json is what
// actually keeps a saved profile signed in.
function syncStoredCursorAccountFromLive(accountId: string, bundle: CursorAccountBundle): void {
  if (!bundle.accessToken) return
  const stored = listAccounts(TOOL_ID).find((account) => account.id === accountId)
  if (!stored) return
  if (stored.credentials.accessToken === bundle.accessToken) return

  const liveIdentifier = bundle.email
  if (liveIdentifier && liveIdentifier.toLowerCase() !== stored.identifier.toLowerCase()) {
    warnOnce(
      'account-identity-mismatch',
      `Live Cursor login (${liveIdentifier}) does not match saved profile "${stored.name}" (${stored.identifier}). Credential sync skipped.`
    )
    return
  }

  const credentials: Record<string, unknown> = {
    ...stored.credentials,
    accessToken: bundle.accessToken
  }
  if (bundle.refreshToken) credentials.refreshToken = bundle.refreshToken

  const updated = updateStoredAccount(TOOL_ID, accountId, stored.identifier, credentials, stored.revision)
  if (!updated) {
    cliLog(LOG_CH, `[account] live token sync lost a revision race for ${stored.name}; will retry next cycle`)
    return
  }
  // The cached payload was fetched for the previous session.
  clearSubscriptionUsageCache(TOOL_ID, accountId)
  cliLog(LOG_CH, `[account] imported live Cursor session token into saved profile ${stored.name}`)
}

async function refreshCursorUsage(
  bundle: CursorAccountBundle,
  currentAccount: string | null,
  activeAccountId: string | null,
  staleShared: ReturnType<typeof getSubscriptionUsageCache>
): Promise<UsageInfo | null> {
  let leaseOwner: string | null = null
  if (activeAccountId) {
    leaseOwner = randomUUID()
    if (!tryAcquireSubscriptionUsageRefresh(TOOL_ID, activeAccountId, leaseOwner, Date.now(), 60_000)) {
      return staleShared ? cursorUsageFromPayloads(
        staleShared.payload as { usage: Record<string, unknown>; plan: Record<string, unknown> },
        bundle,
        staleShared.fetchedAtMs
      ) : null
    }
  }

  try {
    let accessToken = bundle.accessToken
    if (!accessToken) return null
    const backendUrl = bundle.backendUrl || DEFAULT_BACKEND_URL
    let payloads = await fetchCursorUsagePayloads(accessToken, backendUrl)
    if (!payloads) {
      const refreshed = await refreshCursorAccessToken(bundle)
      if (refreshed.accessToken && refreshed.accessToken !== accessToken) {
        accessToken = refreshed.accessToken
        if (activeAccountId) saveRefreshedCursorAccount(activeAccountId, refreshed)
        payloads = await fetchCursorUsagePayloads(accessToken, backendUrl)
      }
    }
    if (!payloads) return staleShared ? cursorUsageFromPayloads(
      staleShared.payload as { usage: Record<string, unknown>; plan: Record<string, unknown> },
      bundle,
      staleShared.fetchedAtMs
    ) : null

    const fetchedAt = Date.now()
    if (activeAccountId) setSubscriptionUsageCache(TOOL_ID, activeAccountId, payloads, fetchedAt, 'aide')
    const result = cursorUsageFromPayloads(payloads, bundle, fetchedAt)
    if (result) {
      writeUsageCache({
        account: currentAccount,
        summary: result.summary,
        tooltip: result.tooltip,
        level: result.level,
        hasLimit: result.hasLimit !== false,
        fetchedAt: result.fetchedAt
      })
    }
    return result
  } finally {
    if (activeAccountId && leaseOwner) {
      releaseSubscriptionUsageRefresh(TOOL_ID, activeAccountId, leaseOwner)
    }
  }
}

/**
 * Cursor reads MCP servers only from mcp.json files, but loads a local plugin
 * for one launch (`--plugin-dir`), and a plugin can carry MCP servers. Cursor
 * loads them without asking for approval (verified against 2026.10.22).
 */
const mcpPluginByTab = new Map<string, string>()

function mcpPluginDir(tabId: string, isolation?: ProjectIsolationContext | null): string {
  return tabLaunchPath('cursor-mcp', tabId, '', isolation)
}

export function cursorMcpPlugin(servers: LaunchMcpServer[]): string {
  const mcpServers = Object.fromEntries(servers.map((server) => [server.name, {
    url: server.url, headers: { ...server.headers, ...server.tabHeaders }
  }]))
  return JSON.stringify({ name: 'aide', version: '1.0.0', description: "AIDE's MCP server for this tab", mcpServers }, null, 2)
}

export const cursorAgentTool: CliTool = {
  id: TOOL_ID,
  name: TOOL_NAME,
  supportsIsolation: true,
  installUrl: 'https://cursor.com/docs/cli/installation',

  getIsolationEnvOverrides(ctx: ProjectIsolationContext): Record<string, string | undefined> {
    if (!ctx.isolated || !ctx.homeDir) return {}
    const cursorDir = join(ctx.homeDir, '.cursor')
    return {
      ...buildCaseInsensitiveEnvUnsets(CURSOR_ISOLATION_UNSET_AUTH_ENV),
      CURSOR_CONFIG_DIR: cursorDir,
      CURSOR_DATA_DIR: cursorDir
    }
  },

  skillDirs: {
    project: ['.cursor/skills'],
    global: (home, isolation) => [
      join(isolation?.isolated && isolation.homeDir ? isolation.homeDir : home, '.cursor', 'skills')
    ]
  },

  headless: cursorHeadless,

  async isInstalled(): Promise<boolean> {
    return findExecutable('agent')
  },

  aideMcp: { supported: true },

  prepareLaunch(ctx: LaunchContext): LaunchAdditions {
    if (ctx.mcpServers.length === 0) return {}
    try {
      const dir = mcpPluginDir(ctx.tabId, ctx.isolation)
      writeLaunchFile(join(dir, '.cursor-plugin', 'plugin.json'), cursorMcpPlugin(ctx.mcpServers))
      mcpPluginByTab.set(ctx.tabId, dir)
      return { args: ` --plugin-dir ${shellLiteral(dir)}` }
    } catch (err) {
      cliLog(LOG_CH, `[mcp] failed to write the MCP plugin for ${ctx.tabId}: ${err instanceof Error ? err.message : String(err)}`)
      return {}
    }
  },

  newSessionCommand(): string {
    return 'agent'
  },

  resumeCommand(sessionId: string): string {
    return `agent --resume "${sessionId}"`
  },

  checkStartupHealth(accumulated: string): 'ok' | 'dead' | 'pending' {
    if (
      accumulated.includes('is not recognized') ||
      accumulated.includes('command not found') ||
      accumulated.includes('Cannot find module')
    ) {
      return 'dead'
    }

    if (
      accumulated.includes('Cursor Agent') ||
      accumulated.includes('cursor.com') ||
      accumulated.includes('Press') ||
      accumulated.includes('\x1b[')
    ) {
      return 'ok'
    }

    return 'pending'
  },

  async scanSessions(projectPath: string, isolation?: ProjectIsolationContext) {
    return scanCursorSessions(projectPath, TOOL_NAME, isolation)
  },

  watchForNewSessions(projectPath: string, onNew, isolation?: ProjectIsolationContext): () => void {
    return watchCursorSessions(projectPath, TOOL_NAME, onNew, isolation)
  },

  getSessionPreview(projectPath: string, sessionId: string, isolation?: ProjectIsolationContext) {
    return readCursorSessionPreview(projectPath, sessionId, isolation)
  },

  async getSessionHistory(projectPath: string, sessionId: string, isolation?: ProjectIsolationContext) {
    const effectiveIsolation = resolveEffectiveCursorIsolation(projectPath, isolation)
    const fromStore = readCursorStoreHistory(sessionId, effectiveIsolation)
    if (fromStore.length > 0) return fromStore
    return readCursorSessionHistory(projectPath, sessionId, effectiveIsolation)
  },

  subscribeToSessionHistory(
    projectPath: string,
    sessionId: string,
    onEntry,
    isolation?: ProjectIsolationContext
  ) {
    const effectiveIsolation = resolveEffectiveCursorIsolation(projectPath, isolation)
    return watchCursorStoreHistory(sessionId, onEntry, effectiveIsolation)
  },

  getSessionFilePath(projectPath: string, sessionId: string, isolation?: ProjectIsolationContext): string {
    return getCursorSessionFilePath(projectPath, sessionId, isolation)
  },

  async resolveOwnerPid(candidatePids: number[]): Promise<number | null> {
    if (candidatePids.length === 0) {
      cliLog(LOG_CH, '[resolveOwnerPid] skipped: no candidate PTY PIDs')
      return null
    }
    cliLog(LOG_CH, `[resolveOwnerPid] candidates=[${candidatePids.join(', ')}]`)
    try {
      const procs = await listProcesses()
      cliLog(LOG_CH, `[resolveOwnerPid] process snapshot size=${procs.length}`)
      // Cursor CLI process names include "agent" (agent.exe / cursor-agent),
      // sometimes wrapped by cursor launchers.
      const owner = resolveOwnerPidFromSnapshot(
        procs,
        candidatePids,
        (name) => name.startsWith('agent') || name.includes('cursor')
      )
      if (owner === null) {
        warnOnce(
          'owner-pid-no-match',
          'Could not map new Cursor Agent session to a PTY tab (no matching descendants). If Cursor changed process naming/launch chain, mapping rules may need updates.'
        )
        cliLog(LOG_CH, '[resolveOwnerPid] no matching Cursor/Agent descendants for candidate PTYs')
        return null
      }
      cliLog(LOG_CH, `[resolveOwnerPid] chosen owner=${owner}`)
      return owner
    } catch (e) {
      warnOnce(
        'owner-pid-failed',
        `Failed to resolve Cursor Agent owner PID from process tree. Session assignment may be degraded: ${String(e)}`
      )
      cliLog(LOG_CH, `[resolveOwnerPid] failed: ${e}`)
      return null
    }
  },

  contextInsert(relPath: string): string {
    // Cursor Agent does not auto-attach file contents from @path at the moment,
    // but inserting the reference is still useful for fast prompt authoring.
    return `@${relPath}`
  },

  onPtyActivity(tabId: string): void {
    ensureInactivityTimer(tabId)
  },

  registerSignalHandler(tabId: string, handler: (event: string) => void): void {
    signalByTab.set(tabId, handler)
  },

  deregisterTab(tabId: string): void {
    cleanupInactivity(tabId)
    const dir = mcpPluginByTab.get(tabId) ?? mcpPluginDir(tabId)
    mcpPluginByTab.delete(tabId)
    removeLaunchPath(dir)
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
    return buildCursorProxyEnv(resolveProxyAddress())
  },

  hasAccountSystem(): boolean {
    return true
  },

  async isLoggedIn(isolation?: ProjectIsolationContext): Promise<boolean> {
    const bundle = loadCurrentAccountBundle(isolation)
    return !!bundle.accessToken
  },

  async getLoginIdentifier(isolation?: ProjectIsolationContext): Promise<string | null> {
    const bundle = loadCurrentAccountBundle(isolation)
    return bundle.email ?? null
  },

  async exportCredentials(isolation?: ProjectIsolationContext): Promise<Record<string, unknown> | null> {
    const bundle = loadCurrentAccountBundle(isolation)
    if (!bundle.accessToken || !bundle.refreshToken) return null
    return bundle as Record<string, unknown>
  },

  async importCredentials(
    credentials: Record<string, unknown>,
    isolation?: ProjectIsolationContext
  ): Promise<void> {
    if (!isolation?.isolated) usageSuppressed = true
    const current = loadCurrentAccountBundle(isolation)
    const next: CursorAccountBundle = {
      ...current,
      email: typeof credentials.email === 'string' ? credentials.email : current.email,
      accessToken: typeof credentials.accessToken === 'string' ? credentials.accessToken : current.accessToken,
      refreshToken: typeof credentials.refreshToken === 'string' ? credentials.refreshToken : current.refreshToken,
      signUpType: typeof credentials.signUpType === 'string' ? credentials.signUpType : current.signUpType,
      membershipType: typeof credentials.membershipType === 'string' ? credentials.membershipType : current.membershipType,
      subscriptionStatus: typeof credentials.subscriptionStatus === 'string' ? credentials.subscriptionStatus : current.subscriptionStatus,
      openAIKey: typeof credentials.openAIKey === 'string' ? credentials.openAIKey : current.openAIKey,
      claudeKey: typeof credentials.claudeKey === 'string' ? credentials.claudeKey : current.claudeKey,
      googleKey: typeof credentials.googleKey === 'string' ? credentials.googleKey : current.googleKey,
      teamIds: Array.isArray(credentials.teamIds) ? credentials.teamIds : current.teamIds
    }
    writeAccountBundle(next, isolation)
  },

  async clearCredentials(isolation?: ProjectIsolationContext): Promise<void> {
    if (!isolation?.isolated) usageSuppressed = true
    const current = loadCurrentAccountBundle(isolation)
    const next: CursorAccountBundle = {
      ...current,
      email: '',
      accessToken: '',
      refreshToken: '',
      signUpType: '',
      membershipType: '',
      subscriptionStatus: '',
      openAIKey: '',
      claudeKey: '',
      googleKey: '',
      teamIds: []
    }
    writeAccountBundle(next, isolation)
  },

  async getUsageInfo(cacheMaxAgeMs = DEFAULT_USAGE_CACHE_MAX_AGE_MS, isolation?: ProjectIsolationContext): Promise<UsageInfo | null> {
    if (isolation?.isolated) {
      // Isolated projects never read/write global SQLite or host ~/.aide/cursor-agent-usage.json (REQ-9).
      const isolatedCachePath = isolation.usageCacheDir
        ? join(isolation.usageCacheDir, 'cursor-agent-usage.json')
        : null
      if (isolatedCachePath) {
        const isolatedCached = readUsageCache(null, isolatedCachePath)
        if (isolatedCached && Date.now() - isolatedCached.fetchedAt < cacheMaxAgeMs) {
          return usageFromCache(isolatedCached)
        }
      }
      return null
    }
    const bundle = loadCurrentAccountBundle()
    const currentAccount = bundle.email ?? null
    const activeAccountId = getActiveAccount(TOOL_ID)
    if (activeAccountId) syncStoredCursorAccountFromLive(activeAccountId, bundle)
    const sharedCache = activeAccountId
      ? getSubscriptionUsageCache(TOOL_ID, activeAccountId)
      : null
    if (sharedCache && Date.now() - sharedCache.fetchedAtMs < cacheMaxAgeMs) {
      const shared = cursorUsageFromPayloads(
        sharedCache.payload as { usage: Record<string, unknown>; plan: Record<string, unknown> },
        bundle,
        sharedCache.fetchedAtMs
      )
      if (shared) {
        if (usageSuppressed) usageSuppressed = false
        return shared
      }
      cliLog(LOG_CH, '[usage] shared SQLite cache has no usable Cursor percentages')
    }

    const cached = readUsageCache(currentAccount)
    if (cached && Date.now() - cached.fetchedAt < cacheMaxAgeMs) {
      if (usageSuppressed) usageSuppressed = false
      return usageFromCache(cached)
    }

    if (usageSuppressed) {
      usageSuppressed = false
      return {
        summary: '–',
        tooltip: 'not available yet',
        level: 'normal',
        fetchedAt: Date.now()
      }
    }

    if (usageBackoff.until > Date.now()) {
      return cached ? usageFromCache(cached) : null
    }

    return await refreshCursorUsage(bundle, currentAccount, activeAccountId, sharedCache)
  },

  parseThinkingBlocks(line: string): string[] {
    return parseCursorThinkingBlocks(line)
  }
}
