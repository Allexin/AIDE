/**
 * OpenCode 2 session scanner — reads the OpenCode SQLite database directly.
 *
 * Database location: ~/.local/share/opencode/opencode.db (XDG_DATA_HOME / OPENCODE_DATA_DIR override)
 *
 * OpenCode 2 keeps sessions in its v2 tables (it migrated the 1.x `session` /
 * `message` / `part` tables into them and no longer writes those):
 *   session_v2:      id, project_id, parent_id, directory, title, slug, cost,
 *                    time_created, time_updated, time_archived
 *   session_message: id, session_id, type (user | assistant | system | synthetic |
 *                    compaction | idle | …), seq, time_created, time_updated,
 *                    data (JSON; user: { text }, assistant: { content[], cost, time.completed })
 *
 * An assistant row is inserted when the turn starts and updated as it streams;
 * it is complete once `data.time.completed` is set.
 *
 * The project id of a git project is its first root-commit hash, also cached in
 * <projectRoot>/.git/opencode; sessions are matched by it or by directory.
 */

import { existsSync, readFileSync, watch } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import type { HistoryBlock, HistoryEntry } from './types'
import {
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { cliLog } from './cliLogger'
import { openCodePartBlocks } from './openCodeParts'

const LOG_CH = 'OpenCode'

function resolveEffectiveOpenCodeIsolation(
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

// ── DB path helpers ───────────────────────────────────────────────────────────

export function getOpenCodeDataDir(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  isolation?: ProjectIsolationContext | null
): string {
  if (isolation?.isolated && isolation.xdgDataHome) {
    return join(isolation.xdgDataHome, 'opencode')
  }
  if (env.OPENCODE_DATA_DIR) return env.OPENCODE_DATA_DIR
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, 'opencode')
  return join(home, '.local', 'share', 'opencode')
}

export function getDbPath(isolation?: ProjectIsolationContext | null): string {
  return join(getOpenCodeDataDir(process.env, homedir(), isolation), 'opencode.db')
}

// ── ProjectID resolution ──────────────────────────────────────────────────────

/** The OpenCode project id cached in <project>/.git/opencode, or null. */
export function readProjectId(projectPath: string): string | null {
  const cacheFile = join(projectPath, '.git', 'opencode')
  if (!existsSync(cacheFile)) return null
  try {
    return readFileSync(cacheFile, 'utf-8').trim() || null
  } catch {
    return null
  }
}

// ── Database access ───────────────────────────────────────────────────────────

/**
 * Open the OpenCode SQLite database in read-only mode, or null.
 * Lazy require() so a missing or wrong-ABI better-sqlite3 degrades gracefully.
 */
function openDb(isolation?: ProjectIsolationContext | null): import('better-sqlite3').Database | null {
  const dbPath = getDbPath(isolation)
  if (!existsSync(dbPath)) return null
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3') as typeof import('better-sqlite3')
    return new Database(dbPath, { readonly: true, fileMustExist: true })
  } catch (e) {
    cliLog(LOG_CH, `[db] failed to open: ${e}`)
    return null
  }
}

function withDb<T>(
  what: string,
  fallback: T,
  fn: (db: import('better-sqlite3').Database) => T,
  isolation?: ProjectIsolationContext | null
): T {
  const db = openDb(isolation)
  if (!db) return fallback
  try {
    return fn(db)
  } catch (e) {
    cliLog(LOG_CH, `[${what}] query failed: ${e}`)
    return fallback
  } finally {
    db.close()
  }
}

// ── Sessions ──────────────────────────────────────────────────────────────────

interface SessionRow {
  id: string
  project_id: string
  directory: string
  title: string | null
  slug: string | null
  time_created: number
  time_updated: number
}

export interface OpenCodeSession {
  sessionId: string
  title: string
  slug: string
  directory: string
  timeUpdated: number
  timeCreated: number
}

function normalizeDir(path: string): string {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed
}

/** The project's top-level sessions (no subagent children, no archived ones), newest first. */
export function scanOpenCodeSessions(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): OpenCodeSession[] {
  const effectiveIsolation = resolveEffectiveOpenCodeIsolation(projectPath, isolation)
  const projectId = readProjectId(projectPath)
  const root = normalizeDir(projectPath)
  return withDb('scanSessions', [], (db) => {
    const rows = db
      .prepare('SELECT id, project_id, directory, title, slug, time_created, time_updated FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL ORDER BY time_updated DESC')
      .all() as SessionRow[]
    return rows
      .filter((r) => {
        if (projectId && r.project_id === projectId) return true
        const dir = normalizeDir(r.directory ?? '')
        return dir === root || dir.startsWith(root + '/')
      })
      .map((r) => ({
        sessionId: r.id,
        title: r.title ?? '',
        slug: r.slug ?? '',
        directory: r.directory ?? '',
        timeUpdated: r.time_updated ?? 0,
        timeCreated: r.time_created ?? 0
      }))
  }, effectiveIsolation)
}

// ── Messages ──────────────────────────────────────────────────────────────────

interface MessageRow {
  id: string
  type: string
  data: string
  time_updated: number
}

const MESSAGE_COLUMNS = "SELECT id, type, data, time_updated FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant')"

interface MessageParts {
  role: 'user' | 'assistant'
  /** Transcript blocks of each part, in order. */
  parts: HistoryBlock[][]
  /** How many leading parts are final; all of them once the message is complete. */
  ready: number
  complete: boolean
}

/**
 * Whether a part of an assistant message that is still streaming is final.
 * OpenCode completes a message only after the tool call it ends with has run, so
 * the parts before it are taken as they finish. A text part has no completion
 * time: it is final once a later part follows it.
 */
function partFinished(part: unknown, blocks: HistoryBlock[], isLast: boolean): boolean {
  const p = (part ?? {}) as Record<string, unknown>
  switch (p.type) {
    case 'reasoning': return typeof ((p.time ?? {}) as Record<string, unknown>).completed === 'number'
    case 'tool': return blocks.length > 0
    default: return !isLast
  }
}

/** The parts of a user or assistant message; null when its data cannot be read. */
function messageParts(row: MessageRow): MessageParts | null {
  let data: Record<string, unknown>
  try { data = JSON.parse(row.data) as Record<string, unknown> } catch { return null }
  if (row.type === 'user') {
    const text = typeof data.text === 'string' ? data.text : ''
    const parts: HistoryBlock[][] = text.trim() ? [[{ type: 'text', text }]] : []
    return { role: 'user', parts, ready: parts.length, complete: true }
  }
  const content: unknown[] = Array.isArray(data.content) ? data.content : []
  const parts = content.map((part) => openCodePartBlocks(part))
  const complete = typeof ((data.time ?? {}) as Record<string, unknown>).completed === 'number'
  let ready = complete ? parts.length : 0
  while (ready < parts.length && partFinished(content[ready], parts[ready], ready === parts.length - 1)) ready++
  return { role: 'assistant', parts, ready, complete }
}

/** A user message, or an assistant message that has finished streaming; null otherwise. */
function messageEntry(row: MessageRow): HistoryEntry | null {
  const msg = messageParts(row)
  if (!msg?.complete) return null
  const blocks = msg.parts.flat()
  return blocks.length > 0 ? { role: msg.role, blocks } : null
}

/** The session's conversation; an assistant turn still streaming is left to the live watcher. */
export function readOpenCodeSessionHistory(
  sessionId: string,
  isolation?: ProjectIsolationContext | null
): HistoryEntry[] {
  return withDb('history', [], (db) => {
    const rows = db.prepare(`${MESSAGE_COLUMNS} ORDER BY seq ASC`).all(sessionId) as MessageRow[]
    const entries: HistoryEntry[] = []
    for (const row of rows) {
      const entry = messageEntry(row)
      if (entry) entries.push(entry)
    }
    return entries
  }, isolation)
}

/** The last few text messages for the session preview (hover card in Session Picker). */
export function readOpenCodeSessionPreview(
  sessionId: string,
  isolation?: ProjectIsolationContext | null
): Array<{ role: 'user' | 'assistant'; text: string }> {
  return withDb('preview', [], (db) => {
    const rows = (db.prepare(`${MESSAGE_COLUMNS} ORDER BY seq DESC LIMIT 10`).all(sessionId) as MessageRow[]).reverse()
    const result: Array<{ role: 'user' | 'assistant'; text: string }> = []
    for (const row of rows) {
      const entry = messageEntry(row)
      if (!entry) continue
      const text = entry.blocks.map((b) => (b.type === 'text' ? b.text : '')).filter(Boolean).join('\n').trim()
      if (text) result.push({ role: entry.role, text: text.slice(0, 200) })
    }
    return result.slice(-3)
  }, isolation)
}

/**
 * Cost in USD of the session's assistant turns that started at or after `sinceMs`
 * — one headless run. `opencode run` exits before streaming the last step's cost,
 * so the stream alone undercounts. Null when nothing is recorded.
 */
export function readOpenCodeRunCost(
  sessionId: string,
  sinceMs: number,
  isolation?: ProjectIsolationContext | null
): number | null {
  return withDb('runCost', null, (db) => {
    const rows = db
      .prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND time_created >= ?")
      .all(sessionId, sinceMs) as Array<{ data: string }>
    let total: number | null = null
    for (const row of rows) {
      try {
        const cost = (JSON.parse(row.data) as { cost?: unknown }).cost
        if (typeof cost === 'number') total = (total ?? 0) + cost
      } catch { /* skip */ }
    }
    return total
  }, isolation)
}

/** A provider credential (`credential` table), in the shape `opencode auth export` prints and `auth import` reads. */
export interface OpenCodeCredential {
  id: string
  integrationID: string
  label: string
  /** null: not set — credentials migrated from OpenCode 1.x's auth.json; OpenCode uses such a credential while its provider has no active one. */
  active: boolean | null
  value: Record<string, unknown>
}

export function readOpenCodeCredentials(
  isolation?: ProjectIsolationContext | null
): OpenCodeCredential[] {
  return withDb('credentials', [], (db) => {
    const rows = db.prepare('SELECT id, integration_id, label, value, active FROM credential ORDER BY time_created').all() as Array<{
      id: string; integration_id: string; label: string | null; value: string; active: number | null
    }>
    const credentials: OpenCodeCredential[] = []
    for (const row of rows) {
      try {
        const value = JSON.parse(row.value) as Record<string, unknown>
        credentials.push({ id: row.id, integrationID: row.integration_id, label: row.label ?? row.integration_id, active: row.active === null ? null : row.active === 1, value })
      } catch { /* unreadable value */ }
    }
    return credentials
  }, isolation)
}

export interface OpenCodeRetry {
  attempt: number
  errorType: string
  message: string
  retryAfterMs: number | null
}

/**
 * The retry OpenCode is in for the session's latest assistant turn, if any: it
 * retries provider errors such as a rate limit (429) by itself, indefinitely,
 * and the stream shows only a new `step_start` per attempt.
 */
export function readOpenCodeRetry(
  sessionId: string,
  isolation?: ProjectIsolationContext | null
): OpenCodeRetry | null {
  return withDb('retry', null, (db) => {
    const row = db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1")
      .get(sessionId) as { data: string } | undefined
    if (!row) return null
    const retry = (JSON.parse(row.data) as { retry?: Record<string, unknown> }).retry
    if (!retry || typeof retry !== 'object') return null
    const error = (retry.error ?? {}) as Record<string, unknown>
    return {
      attempt: typeof retry.attempt === 'number' ? retry.attempt : 0,
      errorType: typeof error.type === 'string' ? error.type : '',
      message: typeof error.message === 'string' ? error.message : '',
      retryAfterMs: typeof error.retryAfterMs === 'number' ? error.retryAfterMs : null
    }
  }, isolation)
}

/** `provider/model` of the assistant turns that started at or after `sinceMs` — what actually answered. */
export function readOpenCodeRunModels(
  sessionId: string,
  sinceMs: number,
  isolation?: ProjectIsolationContext | null
): string[] {
  return withDb('runModels', [], (db) => {
    const rows = db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND time_created >= ?")
      .all(sessionId, sinceMs) as Array<{ data: string }>
    const models = new Set<string>()
    for (const row of rows) {
      try {
        const model = (JSON.parse(row.data) as { model?: { id?: unknown; providerID?: unknown } }).model
        if (model && typeof model.providerID === 'string' && typeof model.id === 'string') models.add(`${model.providerID}/${model.id}`)
      } catch { /* skip */ }
    }
    return [...models]
  }, isolation)
}

// ── Live session / message watching ──────────────────────────────────────────

/** Polling backstop: a watch on the data directory still misses some SQLite writes (docs/timers.md). */
const POLL_INTERVAL_MS = 5000

/**
 * Watch the data directory for changes to the database or its WAL / shared-memory
 * files — the directory reports more of them than a watch on the WAL file alone,
 * and survives the WAL being recreated. Returns a cleanup function.
 */
function watchDb(onChange: () => void, isolation?: ProjectIsolationContext | null): () => void {
  let watcher: ReturnType<typeof watch> | null = null
  try {
    watcher = watch(getOpenCodeDataDir(process.env, homedir(), isolation), (_event, name) => {
      if (!name || String(name).startsWith('opencode.db')) onChange()
    })
  } catch (e) {
    cliLog(LOG_CH, `[watch] failed to watch the data directory: ${e}`)
  }
  const poll = setInterval(onChange, POLL_INTERVAL_MS)
  return () => {
    clearInterval(poll)
    watcher?.close()
  }
}

/**
 * Watch the OpenCode database for new sessions of the project. On a database
 * change, re-query and emit sessions not in `knownIds`. Returns a cleanup function.
 */
export function watchOpenCodeSessions(
  projectPath: string,
  knownIds: Set<string>,
  onNew: (session: OpenCodeSession) => void,
  isolation?: ProjectIsolationContext | null
): () => void {
  const effectiveIsolation = resolveEffectiveOpenCodeIsolation(projectPath, isolation)
  const dbPath = getDbPath(effectiveIsolation)
  if (!existsSync(dbPath)) {
    // DB doesn't exist yet — poll until it appears
    let stopped = false
    const cleanupFns: Array<() => void> = []
    const pollMs = effectiveIsolation?.isolated ? 500 : 2000
    const interval = setInterval(() => {
      if (stopped) { clearInterval(interval); return }
      if (existsSync(dbPath)) {
        clearInterval(interval)
        if (effectiveIsolation?.isolated) {
          for (const s of scanOpenCodeSessions(projectPath, effectiveIsolation)) {
            if (stopped) return
            if (!knownIds.has(s.sessionId)) {
              knownIds.add(s.sessionId)
              onNew(s)
            }
          }
        }
        if (!stopped) {
          cleanupFns.push(watchOpenCodeSessions(projectPath, knownIds, onNew, effectiveIsolation))
        }
      }
    }, pollMs)
    interval.unref?.()
    return () => {
      stopped = true
      clearInterval(interval)
      cleanupFns.forEach((f) => f())
    }
  }

  let stopped = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  const checkForNew = (): void => {
    if (stopped) return
    for (const s of scanOpenCodeSessions(projectPath, effectiveIsolation)) {
      if (!knownIds.has(s.sessionId)) {
        knownIds.add(s.sessionId)
        onNew(s)
      }
    }
  }

  const unwatch = watchDb(() => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(checkForNew, 500)
  }, effectiveIsolation)

  return () => {
    stopped = true
    if (debounceTimer) clearTimeout(debounceTimer)
    unwatch()
  }
}

/**
 * Watch a session for messages that complete after the watch starts (history
 * up to then comes from readOpenCodeSessionHistory) and emit each once. An
 * assistant message still streaming is emitted in pieces as its leading parts
 * become final, so reasoning shows before the tool call after it has run.
 * Returns a cleanup function.
 */
export function watchOpenCodeMessages(
  sessionId: string,
  onEntry: (entry: HistoryEntry) => void,
  isolation?: ProjectIsolationContext | null
): () => void {
  if (!existsSync(getDbPath(isolation))) return () => {}

  let stopped = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  const done = new Set<string>()
  // Parts already emitted of each message still streaming.
  const emitted = new Map<string, number>()
  // Rows are rescanned from the latest update seen: an assistant row is updated in place.
  let since = 0

  const scan = (emit: boolean): boolean => {
    let hasPendingReady = false
    withDb('watchMessages', undefined, (db) => {
      const rows = db.prepare(`${MESSAGE_COLUMNS} AND time_updated >= ? ORDER BY seq ASC`).all(sessionId, since) as MessageRow[]
      let maxUpdated = since
      let minPendingUpdated = Infinity
      for (const row of rows) {
        if (stopped) return
        maxUpdated = Math.max(maxUpdated, row.time_updated)
        if (done.has(row.id)) continue
        const msg = messageParts(row)
        if (!msg || msg.complete) {
          done.add(row.id)
        } else {
          minPendingUpdated = Math.min(minPendingUpdated, row.time_updated)
        }
        // The first scan only settles completed messages, which history already
        // shows; the finished parts of one still streaming are emitted right away
        // on the next tick.
        if (!msg) continue
        if (!emit) {
          if (!msg.complete && msg.ready > 0) hasPendingReady = true
          continue
        }
        const from = emitted.get(row.id) ?? 0
        const blocks = msg.parts.slice(from, msg.ready).flat()
        if (msg.complete) emitted.delete(row.id)
        else if (msg.ready > from) emitted.set(row.id, msg.ready)
        if (blocks.length > 0) onEntry({ role: msg.role, blocks })
      }
      since = minPendingUpdated < Infinity ? Math.min(maxUpdated, minPendingUpdated) : maxUpdated
    }, isolation)
    return hasPendingReady
  }

  const hasPendingReady = scan(false)

  // Coalesce without postponing: a database written to continuously while a turn
  // streams must still be rescanned during the stream, not only after it.
  const scheduleCheck = (): void => {
    if (debounceTimer) return
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!stopped) scan(true)
    }, 300)
  }

  if (hasPendingReady) scheduleCheck()

  const unwatch = watchDb(scheduleCheck, isolation)

  return () => {
    stopped = true
    if (debounceTimer) clearTimeout(debounceTimer)
    unwatch()
  }
}
