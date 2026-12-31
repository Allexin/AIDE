import { existsSync, readdirSync, readFileSync, statSync, watch as fsWatch, writeFileSync, mkdirSync, unlinkSync } from 'fs'
import type { FSWatcher } from 'fs'
import { homedir, platform } from 'os'
import { dirname, join } from 'path'
import type { CliTool, CliSession, UsageInfo, HistoryEntry, SettingsField } from './types'
import {
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { getToolConfig, updateToolConfig } from '../../config/appConfig'
import { cliLog } from './cliLogger'
import { findExecutable } from '../../platform'
import { readQwenSessionHistory, watchQwenSessionFile } from './qwenCodeScanner'

const LOG_CH = 'Qwen Code'
const TOOL_NAME = 'Qwen Code'
const TOOL_ID = 'qwen-code'

const INACTIVITY_THRESHOLD = 5  // seconds of no data before signaling "waiting for input"

/** Per-tab inactivity tracking state. */
interface InactivityState {
  counter: number
  interval: ReturnType<typeof setInterval>
}
const inactivityByTab = new Map<string, InactivityState>()

/** Per-tab signal callbacks, set by PtyManager at spawn time. */
const signalByTab = new Map<string, (event: string) => void>()

const DEFAULT_DAILY_LIMIT = 1000
const USAGE_CACHE_PATH = join(homedir(), '.qwen', 'aide-usage-cache.json')

function resolveEffectiveQwenIsolation(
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

function resolveQwenDir(isolation?: ProjectIsolationContext | null): string {
  if (isolation?.isolated && isolation.homeDir) {
    return join(isolation.homeDir, '.qwen')
  }
  return join(homedir(), '.qwen')
}

function resolveOauthCredsPath(isolation?: ProjectIsolationContext | null): string {
  return join(resolveQwenDir(isolation), 'oauth_creds.json')
}

interface UsageFileEntry {
  mtime: number
  count: number
}

interface UsageCache {
  date: string // UTC date "YYYY-MM-DD"
  total: number
  files: Record<string, UsageFileEntry>
  updatedAt: number
}

/** Return today's date string in UTC, e.g. "2026-04-08". */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

/** Count assistant records in a JSONL file that belong to the given UTC date. */
function countAssistantToday(filePath: string, date: string): number {
  let count = 0
  try {
    const lines = readFileSync(filePath, 'utf-8').split('\n')
    for (const line of lines) {
      if (!line) continue
      try {
        const rec = JSON.parse(line) as { type?: string; timestamp?: string }
        if (rec.type === 'assistant' && rec.timestamp?.startsWith(date)) count++
      } catch { /* skip malformed */ }
    }
  } catch { /* file unreadable */ }
  return count
}

/** Load cache from disk, or return a fresh empty cache for today. */
function loadUsageCache(cachePath: string = USAGE_CACHE_PATH): UsageCache {
  const today = todayUtc()
  try {
    const raw = JSON.parse(readFileSync(cachePath, 'utf-8')) as UsageCache
    if (raw.date === today) return raw
  } catch { /* missing or malformed → fresh cache */ }
  return { date: today, total: 0, files: {}, updatedAt: 0 }
}

/** Persist cache to disk. */
function saveUsageCache(cache: UsageCache, cachePath: string = USAGE_CACHE_PATH): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, JSON.stringify(cache), 'utf-8')
  } catch (e) {
    cliLog(LOG_CH, `[usage] failed to save cache: ${e}`)
  }
}

/** Scan Qwen project chat dirs and return a fresh count for today. */
function computeUsageToday(isolation?: ProjectIsolationContext | null): number {
  const isolated = Boolean(isolation?.isolated)
  const cachePath =
    isolated && isolation?.usageCacheDir
      ? join(isolation.usageCacheDir, 'qwen-usage.json')
      : USAGE_CACHE_PATH
  const projectsDir =
    isolated && isolation?.homeDir
      ? join(isolation.homeDir, '.qwen', 'projects')
      : join(homedir(), '.qwen', 'projects')

  const cache = loadUsageCache(cachePath)
  const today = cache.date

  if (!existsSync(projectsDir)) {
    return 0
  }

  let changed = false

  for (const projectSlug of readdirSync(projectsDir)) {
    const chatsDir = join(projectsDir, projectSlug, 'chats')
    if (!existsSync(chatsDir)) continue

    let files: string[]
    try {
      files = readdirSync(chatsDir).filter((f) => f.endsWith('.jsonl'))
    } catch { continue }

    for (const file of files) {
      const filePath = join(chatsDir, file)
      let mtime: number
      try {
        mtime = statSync(filePath).mtimeMs
      } catch { continue }

      const cached = cache.files[filePath]
      if (cached && cached.mtime === mtime) continue // unchanged — reuse cached count

      const count = countAssistantToday(filePath, today)
      cache.files[filePath] = { mtime, count }
      changed = true
    }
  }

  // Recalculate total from all file entries
  if (changed) {
    cache.total = Object.values(cache.files).reduce((s, e) => s + e.count, 0)
    cache.updatedAt = Date.now()
    saveUsageCache(cache, cachePath)
  }

  return cache.total
}

/**
 * Compute the project directory slug the same way Qwen Code does:
 * sanitizeCwd(targetDir) → lowercase on Windows, then replace non-alphanumeric with '-'
 */
export function getChatsDir(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): string {
  const effectiveIsolation = resolveEffectiveQwenIsolation(projectPath, isolation)
  const normalized = platform() === 'win32' ? projectPath.toLowerCase() : projectPath
  const slug = normalized.replace(/[^a-zA-Z0-9]/g, '-')
  return join(resolveQwenDir(effectiveIsolation), 'projects', slug, 'chats')
}

/** Start or restart the inactivity timer for a tab. Called on first and subsequent PTY data. */
function ensureInactivityTimer(tabId: string): void {
  const existing = inactivityByTab.get(tabId)
  if (existing) {
    // Tab already has a running timer — just reset the counter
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
export function cleanupInactivity(tabId: string): void {
  const state = inactivityByTab.get(tabId)
  if (state) {
    clearInterval(state.interval)
    inactivityByTab.delete(tabId)
  }
  signalByTab.delete(tabId)
}

interface QwenRecord {
  sessionId: string
  timestamp: string
  type: 'user' | 'assistant' | 'system'
  message?: {
    role: string
    parts: Array<{ text?: string }>
  }
}

/** Extract plain text from a JSONL record's message parts. */
function extractText(record: QwenRecord): string {
  return (record.message?.parts ?? [])
    .map((p) => p.text ?? '')
    .join('')
    .trim()
}

/** Read one JSONL file and return parsed records (skips malformed lines). */
function readJsonl(filePath: string): QwenRecord[] {
  try {
    return readFileSync(filePath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as QwenRecord
        } catch {
          return null
        }
      })
      .filter((r): r is QwenRecord => r !== null)
  } catch {
    return []
  }
}

/** Inherited host auth env vars stripped from isolated Qwen Code launches (REQ-5). */
export const QWEN_ISOLATION_UNSET_AUTH_ENV = [
  'QWEN_API_KEY',
  'QWEN_OAUTH_TOKEN',
  'DASHSCOPE_API_KEY',
  'BAILIAN_CODING_PLAN_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY'
] as const

function buildQwenUnsetAuthOverrides(
  parentEnv: NodeJS.ProcessEnv = process.env
): Record<string, undefined> {
  const overrides: Record<string, undefined> = {}
  const upperNames = new Set(QWEN_ISOLATION_UNSET_AUTH_ENV.map((name) => name.toUpperCase()))
  for (const name of QWEN_ISOLATION_UNSET_AUTH_ENV) {
    overrides[name] = undefined
  }
  for (const key of Object.keys(parentEnv)) {
    if (upperNames.has(key.toUpperCase())) {
      overrides[key] = undefined
    }
  }
  return overrides
}

export const qwenCodeTool: CliTool = {
  id: TOOL_ID,
  name: TOOL_NAME,
  supportsIsolation: true,

  getIsolationEnvOverrides(ctx: ProjectIsolationContext): Record<string, string | undefined> {
    if (!ctx.isolated || !ctx.homeDir) return {}
    const qwenDir = join(ctx.homeDir, '.qwen')
    return {
      ...buildQwenUnsetAuthOverrides(),
      QWEN_HOME: qwenDir,
      QWEN_RUNTIME_DIR: qwenDir
    }
  },

  installUrl: 'https://www.npmjs.com/package/@qwen-code/qwen-code',

  skillDirs: {
    project: ['.qwen/skills'],
    global: (home, isolation) => [
      join(isolation?.isolated && isolation.homeDir ? isolation.homeDir : home, '.qwen', 'skills')
    ]
  },

  async isInstalled(): Promise<boolean> {
    return findExecutable('qwen')
  },

  aideMcp: { supported: false, note: 'Qwen is legacy and not supported' },

  newSessionCommand(): string {
    return 'qwen'
  },

  resumeCommand(sessionId: string): string {
    return `qwen --resume ${sessionId}`
  },

  checkStartupHealth(accumulated: string): 'ok' | 'dead' | 'pending' {
    if (
      accumulated.includes('command not found') ||
      accumulated.includes('is not recognized') ||
      accumulated.includes('Cannot find module')
    ) {
      return 'dead'
    }
    // Qwen Code prints its name in the startup banner
    if (accumulated.includes('Qwen Code') || accumulated.includes('qwen-code')) {
      return 'ok'
    }
    return 'pending'
  },

  onPtyActivity(tabId: string): void {
    ensureInactivityTimer(tabId)
  },

  /** Register the signal callback for a tab. Called by PtyManager at spawn time. */
  registerSignalHandler(tabId: string, handler: (event: string) => void): void {
    signalByTab.set(tabId, handler)
  },

  /** Remove the signal callback for a closed tab. */
  deregisterTab(tabId: string): void {
    cleanupInactivity(tabId)
  },

  contextInsert(relPath: string): string {
    return `@${relPath}`
  },

  async scanSessions(projectPath: string, isolation?: ProjectIsolationContext): Promise<CliSession[]> {
    const chatsDir = getChatsDir(projectPath, isolation)
    if (!existsSync(chatsDir)) return []

    const sessions: CliSession[] = []

    for (const file of readdirSync(chatsDir)) {
      if (!file.endsWith('.jsonl')) continue
      const sessionId = file.slice(0, -'.jsonl'.length)
      const filePath = join(chatsDir, file)

      let lastModified: Date
      try {
        lastModified = statSync(filePath).mtime
      } catch {
        continue
      }

      // Use first user message text as session slug
      let slug = TOOL_NAME
      try {
        const records = readJsonl(filePath)
        const firstUser = records.find((r) => r.type === 'user')
        if (firstUser) {
          const text = extractText(firstUser)
          if (text) slug = text.slice(0, 80)
        }
      } catch (e) {
        cliLog(LOG_CH, `[scanSessions] failed to read ${filePath}: ${e}`)
      }

      sessions.push({ sessionId, slug, lastModified })
    }

    return sessions.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime())
  },

  watchForNewSessions(
    projectPath: string,
    onNew: (session: CliSession) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const effectiveIsolation = resolveEffectiveQwenIsolation(projectPath, isolation)
    const isolated = Boolean(effectiveIsolation?.isolated)
    const chatsDir = getChatsDir(projectPath, effectiveIsolation)

    if (!existsSync(chatsDir) && !isolated) {
      // Standard project: preserve existing no-op behavior when chatsDir does not exist yet
      return () => {}
    }

    let stopped = false
    let watcher: FSWatcher | null = null
    let pollInterval: ReturnType<typeof setInterval> | null = null
    const known = new Set<string>()

    const emitFile = (filename: string) => {
      if (stopped || !filename.endsWith('.jsonl') || known.has(filename)) return
      const filePath = join(chatsDir, filename)
      if (!existsSync(filePath)) return // deletion, not creation

      known.add(filename)
      const sessionId = filename.slice(0, -'.jsonl'.length)
      onNew({ sessionId, slug: TOOL_NAME, lastModified: new Date() })
    }

    const startWatcher = (snapshotExisting: boolean) => {
      if (stopped || !existsSync(chatsDir)) return
      try {
        if (snapshotExisting) {
          readdirSync(chatsDir)
            .filter((f) => f.endsWith('.jsonl'))
            .forEach((f) => known.add(f))
        }

        watcher = fsWatch(chatsDir, { persistent: false }, (event, filename) => {
          if (event !== 'rename' || !filename) return
          emitFile(filename)
        })

        if (!snapshotExisting) {
          for (const filename of readdirSync(chatsDir)) {
            emitFile(filename)
          }
        }
      } catch {
        // ignore watch errors
      }
    }

    if (existsSync(chatsDir)) {
      startWatcher(true)
    } else {
      // Isolated project fresh home: poll until chatsDir is created, then attach fs.watch
      // and report any transcripts written before the watcher attached.
      pollInterval = setInterval(() => {
        if (stopped) {
          if (pollInterval) clearInterval(pollInterval)
          pollInterval = null
          return
        }
        if (existsSync(chatsDir)) {
          if (pollInterval) clearInterval(pollInterval)
          pollInterval = null
          startWatcher(false)
        }
      }, 500)
      pollInterval.unref?.()
    }

    return () => {
      stopped = true
      if (pollInterval) clearInterval(pollInterval)
      watcher?.close()
    }
  },

  async getSessionPreview(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
    const filePath = join(getChatsDir(projectPath, isolation), `${sessionId}.jsonl`)
    if (!existsSync(filePath)) return []

    const records = readJsonl(filePath).filter((r) => r.type === 'user' || r.type === 'assistant')
    return records.slice(-3).map((r) => ({
      role: r.type as 'user' | 'assistant',
      text: extractText(r).slice(0, 200)
    }))
  },

  getSessionFilePath(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): string | null {
    return join(getChatsDir(projectPath, isolation), `${sessionId}.jsonl`)
  },

  async getSessionHistory(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<HistoryEntry[]> {
    const filePath = join(getChatsDir(projectPath, isolation), `${sessionId}.jsonl`)
    if (!existsSync(filePath)) return []
    return readQwenSessionHistory(filePath)
  },

  subscribeToSessionHistory(
    projectPath: string,
    sessionId: string,
    onEntry: (entry: HistoryEntry) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const filePath = join(getChatsDir(projectPath, isolation), `${sessionId}.jsonl`)
    if (!existsSync(filePath)) return () => {}
    return watchQwenSessionFile(filePath, onEntry)
  },

  parseThinkingBlocks(line: string): string[] {
    try {
      const obj = JSON.parse(line)
      if (obj.type !== 'user' && obj.type !== 'assistant') return []
      const parts = obj?.message?.parts
      if (!Array.isArray(parts)) return []
      return parts
        .filter((p: unknown) =>
          typeof p === 'object' && p !== null &&
          (p as { thought?: boolean }).thought === true &&
          typeof (p as { text?: string }).text === 'string' &&
          (p as { text: string }).text.length > 0
        )
        .map((p: unknown) => (p as { text: string }).text)
    } catch {
      return []
    }
  },

  settingsFields(): SettingsField[] {
    return [
      {
        key: 'dailyLimit',
        label: 'Daily request limit',
        description: 'Set to 0 if your account has no limit (the usage count will be shown without limit-based coloring)',
        type: 'number',
        default: DEFAULT_DAILY_LIMIT
      }
    ]
  },

  async getSettings(): Promise<Record<string, unknown>> {
    return getToolConfig(TOOL_ID)
  },

  async updateSettings(values: Record<string, unknown>): Promise<void> {
    updateToolConfig(TOOL_ID, values)
  },

  async getUsageInfo(_cacheMaxAgeMs?: number, isolation?: ProjectIsolationContext): Promise<UsageInfo | null> {
    try {
      const used = computeUsageToday(isolation)
      const dailyLimit = (getToolConfig(TOOL_ID).dailyLimit as number) ?? DEFAULT_DAILY_LIMIT
      const hasLimit = dailyLimit > 0

      if (!hasLimit) {
        // No limit — show only usage count, no color coding
        return {
          summary: `~${used}`,
          tooltip: `Qwen Code: ~${used} daily requests used (local estimate, no limit set)`,
          level: 'normal',
          fetchedAt: Date.now(),
          hasLimit: false
        }
      }

      const pct = Math.round((used / dailyLimit) * 100)
      const level: UsageInfo['level'] = pct >= 90 ? 'critical' : pct >= 70 ? 'warn' : 'normal'
      const resetTime = new Date()
      resetTime.setUTCHours(24, 0, 0, 0)
      const resetStr = resetTime.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
      return {
        summary: `~${used}/${dailyLimit}`,
        tooltip: `Qwen Code: ~${used} of ${dailyLimit} daily requests used (local estimate)\nResets at ${resetStr} UTC`,
        level,
        fetchedAt: Date.now(),
        hasLimit: true
      }
    } catch (e) {
      cliLog(LOG_CH, `[usage] error computing usage: ${e}`)
      return null
    }
  },

  hasAccountSystem(): boolean {
    return true
  },

  async isLoggedIn(isolation?: ProjectIsolationContext): Promise<boolean> {
    return existsSync(resolveOauthCredsPath(isolation))
  },

  async getLoginIdentifier(isolation?: ProjectIsolationContext): Promise<string | null> {
    if (!existsSync(resolveOauthCredsPath(isolation))) return null
    return 'Qwen Account'
  },

  async exportCredentials(isolation?: ProjectIsolationContext): Promise<Record<string, unknown> | null> {
    const credsPath = resolveOauthCredsPath(isolation)
    if (!existsSync(credsPath)) return null
    try {
      return JSON.parse(readFileSync(credsPath, 'utf-8'))
    } catch {
      return null
    }
  },

  async importCredentials(
    credentials: Record<string, unknown>,
    isolation?: ProjectIsolationContext
  ): Promise<void> {
    const qwenDir = resolveQwenDir(isolation)
    const credsPath = resolveOauthCredsPath(isolation)
    try {
      mkdirSync(qwenDir, { recursive: true })
      writeFileSync(credsPath, JSON.stringify(credentials, null, 2), 'utf-8')
    } catch (e) {
      cliLog(LOG_CH, `[credentials] failed to import: ${e}`)
      throw e
    }
  },

  async clearCredentials(isolation?: ProjectIsolationContext): Promise<void> {
    const credsPath = resolveOauthCredsPath(isolation)
    if (existsSync(credsPath)) {
      try {
        unlinkSync(credsPath)
      } catch (e) {
        cliLog(LOG_CH, `[credentials] failed to clear: ${e}`)
      }
    }
  }
}
