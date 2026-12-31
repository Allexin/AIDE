import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync, watch } from 'fs'
import type { FSWatcher } from 'fs'
import { readFile, stat as fsStat, open } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import type { HistoryBlock, HistoryEntry } from './types'
import { codexToolView } from './toolViews'
import { getCachedMeta, setCachedMeta, pruneCache, resolveSessionMetaCachePath } from './sessionMetaCache'
import {
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { normalizePathForCompare } from '../../platform'

export interface CodexDiskSession {
  sessionId: string
  filePath: string
  cwd: string
  firstMessage: string
  title: string
  mtime: number
}

interface CodexRecord {
  type?: string
  payload?: Record<string, unknown>
}

interface CodexContentPart {
  type?: string
  text?: string
}

export function getCodexSessionsRoot(isolation?: ProjectIsolationContext | null): string {
  if (isolation?.isolated && isolation.homeDir) {
    return join(isolation.homeDir, '.codex', 'sessions')
  }
  return join(homedir(), '.codex', 'sessions')
}

export function isSameProject(
  projectPath: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const project = normalizePathForCompare(projectPath, platform)
  const current = normalizePathForCompare(cwd, platform)
  return current === project
}

function collectJsonlFiles(dir: string): string[] {
  if (!existsSync(dir)) return []

  const files: string[] = []
  let entries: import('fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return files
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectJsonlFiles(fullPath))
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(fullPath)
    }
  }
  return files
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return ''
      const p = part as CodexContentPart
      return p.type === 'input_text' || p.type === 'output_text' || p.type === 'text' || p.type === 'summary_text'
        ? (p.text ?? '')
        : ''
    })
    .filter((text) => text.trim())
    .join('\n')
    .trim()
}

function extractTextFromUserEvent(payload: Record<string, unknown>): string {
  const message = typeof payload.message === 'string' ? payload.message.trim() : ''
  if (message) return message

  const textElements = payload.text_elements
  if (!Array.isArray(textElements)) return ''
  return textElements
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>
        return typeof p.text === 'string' ? p.text : ''
      }
      return ''
    })
    .filter((text) => text.trim())
    .join('\n')
    .trim()
}

/** Codex records host-provided launch context as a user message in newer rollouts. */
function isInternalContextMessage(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith('<environment_context>') && trimmed.endsWith('</environment_context>')
}

function extractSessionIdFromFileName(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? filePath
  return base.replace(/\.jsonl$/, '').replace(/^rollout-[^-]+-[0-9a-f]+-/, '')
}

function parseSessionMetadata(lines: string[], filePath: string): Pick<CodexDiskSession, 'sessionId' | 'cwd'> | null {
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as CodexRecord
      if (obj.type !== 'session_meta') continue
      const payload = obj.payload ?? {}
      const sessionId = typeof payload.id === 'string' ? payload.id : extractSessionIdFromFileName(filePath)
      const cwd = typeof payload.cwd === 'string' ? payload.cwd : ''
      if (!sessionId || !cwd) return null
      return { sessionId, cwd }
    } catch {
      return null
    }
  }
  return null
}

function extractFirstAndLastUserMessage(lines: string[]): { firstMessage: string; title: string } {
  let firstMessage = ''
  let title = ''

  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as CodexRecord
      const payload = obj.payload ?? {}
      let text = ''

      if (obj.type === 'event_msg' && payload.type === 'user_message') {
        text = extractTextFromUserEvent(payload)
      } else if (obj.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
        text = extractTextFromContent(payload.content)
      }

      if (!text || isInternalContextMessage(text)) continue
      const clipped = text.slice(0, 80)
      if (!firstMessage) firstMessage = clipped
      title = clipped
    } catch {
      // skip malformed lines
    }
  }

  return { firstMessage, title }
}

/**
 * How much of a transcript is read to answer a listing question.
 *
 * Codex keeps every session for every project in one flat directory, and a
 * long-running project accumulates them fast — each `/compact` starts a new
 * one. Measured on this machine: 277 files, 443 MB, the largest 83 MB. Reading
 * them in full to answer "which sessions belong to this project?" put well over
 * a gigabyte of transcript text on the main-process heap at once, which is what
 * killed the app.
 *
 * Everything the session list needs lives at the two ends of the file: the
 * `session_meta` record is the first line, the most recent user message is near
 * the end. So both ends are read, and nothing in between ever is.
 */
const META_CHUNK_BYTES = 64 * 1024
const TAIL_CHUNK_BYTES = 64 * 1024

/** Read a bounded window from a file without pulling in the whole thing. */
async function readChunk(filePath: string, offset: number, length: number): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buf, 0, length, offset)
    return buf.subarray(0, bytesRead).toString('utf-8')
  } finally {
    await handle.close()
  }
}

/** Namespace for this tool's entries in the shared on-disk metadata cache. */
const CACHE_NS = 'codex'

export interface CodexSessionRef {
  sessionId: string
  filePath: string
  cwd: string
  mtime: number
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

/**
 * List the sessions belonging to a project, newest first, without reading any
 * transcript body. This is the cheap half of a scan.
 */
export async function listCodexSessionRefs(
  projectPath: string,
  isolation?: ProjectIsolationContext | null,
  sessionsRootOverride?: string
): Promise<CodexSessionRef[]> {
  const effectiveIsolation = resolveEffectiveCodexIsolation(projectPath, isolation)
  const isolated = Boolean(effectiveIsolation?.isolated)
  const sessionsRoot = sessionsRootOverride ?? getCodexSessionsRoot(effectiveIsolation)
  const files = collectJsonlFiles(sessionsRoot)
  const refs: CodexSessionRef[] = []
  const seen = new Set<string>()
  const cacheFilePath = resolveSessionMetaCachePath(projectPath, effectiveIsolation)
  const cwdIsolatedMemo = new Map<string, boolean>()
  const isCwdIsolated = (cwd: string): boolean => {
    if (!cwd) return false
    const cachedFlag = cwdIsolatedMemo.get(cwd)
    if (cachedFlag !== undefined) return cachedFlag
    const flag = readProjectIsolationFlag(cwd)
    cwdIsolatedMemo.set(cwd, flag)
    return flag
  }

  for (const filePath of files) {
    let fileStat: import('fs').Stats
    try {
      fileStat = await fsStat(filePath)
    } catch {
      continue
    }

    // A file already in the cache and unchanged costs nothing beyond the stat
    // above — no read at all. Only genuinely new or rewritten transcripts are
    // opened, which is what keeps this bounded as sessions accumulate.
    let meta: Pick<CodexDiskSession, 'sessionId' | 'cwd'> | null = null
    const cached = getCachedMeta(CACHE_NS, filePath, fileStat.mtimeMs, fileStat.size, cacheFilePath)
    if (cached?.sessionId && cached.cwd !== undefined) {
      if (!isolated && cached.cwd && isCwdIsolated(cached.cwd)) {
        continue
      }
      seen.add(filePath)
      meta = { sessionId: cached.sessionId, cwd: cached.cwd }
    } else {
      let head = ''
      try {
        head = await readChunk(filePath, 0, Math.min(fileStat.size, META_CHUNK_BYTES))
      } catch {
        continue
      }
      meta = parseSessionMetadata(head.split('\n').filter((l) => l.trim()), filePath)
      // Never persist an isolated project's path into the global session-meta-cache.json
      // during a Standard project scan (REQ-9).
      if (!isolated && meta?.cwd && isCwdIsolated(meta.cwd)) {
        continue
      }
      seen.add(filePath)
      // Negative results are cached too, otherwise an unparseable transcript is
      // re-read on every single scan forever.
      setCachedMeta(
        CACHE_NS,
        filePath,
        fileStat.mtimeMs,
        fileStat.size,
        {
          sessionId: meta?.sessionId ?? '',
          cwd: meta?.cwd ?? ''
        },
        cacheFilePath
      )
    }

    if (!meta?.sessionId || !meta.cwd || !isSameProject(projectPath, meta.cwd)) continue
    refs.push({ sessionId: meta.sessionId, filePath, cwd: meta.cwd, mtime: fileStat.mtimeMs })
  }

  pruneCache(CACHE_NS, seen, undefined, cacheFilePath)
  return refs.sort((a, b) => b.mtime - a.mtime)
}

/**
 * Fill in the preview fields for a set of refs. Call it with one page worth of
 * refs, not the whole list — this is the half that touches file contents.
 */
export async function describeCodexSessions(refs: CodexSessionRef[]): Promise<CodexDiskSession[]> {
  return Promise.all(
    refs.map(async (ref): Promise<CodexDiskSession> => {
      let firstMessage = ''
      let title = ''
      try {
        const size = (await fsStat(ref.filePath)).size
        const head = await readChunk(ref.filePath, 0, Math.min(size, META_CHUNK_BYTES))
        const headLines = head.split('\n').filter((l) => l.trim())
        firstMessage = extractFirstAndLastUserMessage(headLines).firstMessage

        if (size > META_CHUNK_BYTES) {
          const tailStart = Math.max(0, size - TAIL_CHUNK_BYTES)
          const tail = await readChunk(ref.filePath, tailStart, size - tailStart)
          const tailLines = tail.split('\n').filter((l) => l.trim())
          // The first line of the tail window is probably truncated.
          if (tailStart > 0) tailLines.shift()
          title = extractFirstAndLastUserMessage(tailLines).title || firstMessage
        } else {
          title = extractFirstAndLastUserMessage(headLines).title
        }
      } catch {
        // Preview is cosmetic — a ref with no preview still lists and resumes.
      }
      return {
        sessionId: ref.sessionId,
        filePath: ref.filePath,
        cwd: ref.cwd,
        firstMessage,
        title,
        mtime: ref.mtime
      }
    })
  )
}

/** One page of sessions, newest first, plus the total available. */
export async function scanCodexSessionsPaged(
  projectPath: string,
  offset: number,
  limit: number,
  isolation?: ProjectIsolationContext | null
): Promise<{ sessions: CodexDiskSession[]; total: number }> {
  const refs = await listCodexSessionRefs(projectPath, isolation)
  const page = refs.slice(offset, offset + limit)
  return { sessions: await describeCodexSessions(page), total: refs.length }
}

export async function scanCodexSessions(
  projectPath: string,
  isolation?: ProjectIsolationContext | null,
  sessionsRootOverride?: string
): Promise<CodexDiskSession[]> {
  const refs = await listCodexSessionRefs(projectPath, isolation, sessionsRootOverride)
  return describeCodexSessions(refs)
}

export function scanCodexSessionIdsSync(
  projectPath: string,
  isolation?: ProjectIsolationContext | null,
  sessionsRootOverride?: string
): Set<string> {
  const effectiveIsolation = resolveEffectiveCodexIsolation(projectPath, isolation)
  const sessionsRoot = sessionsRootOverride ?? getCodexSessionsRoot(effectiveIsolation)
  const ids = new Set<string>()
  for (const filePath of collectJsonlFiles(sessionsRoot)) {
    let fd: number
    try {
      fd = openSync(filePath, 'r')
    } catch {
      continue
    }
    try {
      const size = Math.min(fstatSync(fd).size, 65536)
      const buf = Buffer.alloc(size)
      readSync(fd, buf, 0, size, 0)
      const lines = buf.toString('utf-8').split('\n').filter((line) => line.trim())
      const meta = parseSessionMetadata(lines, filePath)
      if (meta && isSameProject(projectPath, meta.cwd)) ids.add(meta.sessionId)
    } finally {
      closeSync(fd)
    }
  }
  return ids
}

export async function findCodexSessionFile(
  projectPath: string,
  sessionId: string,
  isolation?: ProjectIsolationContext | null
): Promise<string | null> {
  // Refs carry the session id, so no transcript body needs reading to locate one.
  const refs = await listCodexSessionRefs(projectPath, isolation)
  return refs.find((ref) => ref.sessionId === sessionId)?.filePath ?? null
}

export function findCodexSessionFileSync(
  projectPath: string,
  sessionId: string,
  isolation?: ProjectIsolationContext | null
): string | null {
  const effectiveIsolation = resolveEffectiveCodexIsolation(projectPath, isolation)
  for (const filePath of collectJsonlFiles(getCodexSessionsRoot(effectiveIsolation))) {
    // Only the head is needed: `session_meta` is the first record. This used to
    // read every transcript in full, synchronously, on the main thread.
    let fd: number
    try {
      fd = openSync(filePath, 'r')
    } catch {
      continue
    }
    let meta: Pick<CodexDiskSession, 'sessionId' | 'cwd'> | null = null
    try {
      const size = Math.min(fstatSync(fd).size, META_CHUNK_BYTES)
      const buf = Buffer.alloc(size)
      readSync(fd, buf, 0, size, 0)
      const lines = buf.toString('utf-8').split('\n').filter((line) => line.trim())
      meta = parseSessionMetadata(lines, filePath)
    } finally {
      closeSync(fd)
    }
    if (!meta || meta.sessionId !== sessionId || !isSameProject(projectPath, meta.cwd)) continue
    return filePath
  }
  return null
}

function parseMessageBlocks(payload: Record<string, unknown>): { role: 'user' | 'assistant' | null; blocks: HistoryBlock[] } {
  const role = payload.role === 'user' || payload.role === 'assistant' ? payload.role : null
  if (!role) return { role: null, blocks: [] }
  const text = extractTextFromContent(payload.content)
  return {
    role,
    blocks: text ? [{ type: 'text', text }] : []
  }
}

function parseToolInput(payload: Record<string, unknown>): unknown {
  const raw = payload.arguments ?? payload.input ?? {}
  if (typeof raw !== 'string' || !raw.trim()) return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

export function parseCodexHistoryLine(line: string): HistoryEntry | null {
  let obj: CodexRecord
  try {
    obj = JSON.parse(line) as CodexRecord
  } catch {
    return null
  }

  const payload = obj.payload ?? {}

  if (obj.type === 'event_msg' && payload.type === 'user_message') {
    const text = extractTextFromUserEvent(payload)
    return text && !isInternalContextMessage(text)
      ? { role: 'user', blocks: [{ type: 'text', text }] }
      : null
  }

  if (obj.type !== 'response_item') return null

  if (payload.type === 'message') {
    const parsed = parseMessageBlocks(payload)
    if (!parsed.role || parsed.blocks.length === 0) return null
    if (
      parsed.role === 'user' &&
      parsed.blocks.length === 1 &&
      parsed.blocks[0].type === 'text' &&
      isInternalContextMessage(parsed.blocks[0].text)
    ) return null
    return { role: parsed.role, blocks: parsed.blocks }
  }

  if (payload.type === 'reasoning') {
    const text = extractTextFromContent(payload.content) || extractTextFromContent(payload.summary)
    return text ? { role: 'assistant', blocks: [{ type: 'thinking', thinking: text }] } : null
  }

  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    const name = String(payload.name ?? 'unknown')
    const input = parseToolInput(payload)
    return {
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: String(payload.call_id ?? ''), name, input, view: codexToolView(name, input) }]
    }
  }

  if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
    const content = typeof payload.output === 'string'
      ? payload.output
      : JSON.stringify(payload.output ?? '')
    return {
      role: 'user',
      blocks: [{
        type: 'tool_result',
        tool_use_id: String(payload.call_id ?? ''),
        content
      }]
    }
  }

  return null
}

export async function readCodexSessionHistory(filePath: string): Promise<HistoryEntry[]> {
  let content = ''
  try {
    content = await readFile(filePath, 'utf-8')
  } catch {
    return []
  }

  const entries: HistoryEntry[] = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const entry = parseCodexHistoryLine(trimmed)
    if (!entry) continue

    // Older Codex rollouts wrote the same user turn twice: first as an
    // event_msg/user_message and then as a response_item/message. Newer
    // rollouts only write the response_item form. Support both schemas without
    // duplicating turns in sessions that contain the legacy pair.
    const previous = entries.at(-1)
    const text = entry.blocks.length === 1 && entry.blocks[0].type === 'text' ? entry.blocks[0].text : null
    const previousText = previous?.blocks.length === 1 && previous.blocks[0].type === 'text'
      ? previous.blocks[0].text
      : null
    if (entry.role === 'user' && previous?.role === 'user' && text !== null && text === previousText) continue
    entries.push(entry)
  }
  return entries
}

export function readCodexSessionPreview(filePath: string): Array<{ role: 'user' | 'assistant'; text: string }> {
  let fd: number
  try {
    fd = openSync(filePath, 'r')
  } catch {
    return []
  }

  try {
    const fileSize = fstatSync(fd).size
    const maxChunk = Math.min(fileSize, 65536)
    const startOffset = fileSize - maxChunk
    const buf = Buffer.alloc(maxChunk)
    readSync(fd, buf, 0, maxChunk, startOffset)
    const lines = buf.toString('utf-8').split('\n').filter((line) => line.trim())
    if (startOffset > 0) lines.shift()

    const messages: Array<{ role: 'user' | 'assistant'; text: string }> = []
    for (const line of lines) {
      const entry = parseCodexHistoryLine(line)
      if (!entry) continue
      const text = entry.blocks
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim()
      if (text) messages.push({ role: entry.role, text: text.slice(0, 200) })
    }
    return messages.slice(-3)
  } finally {
    closeSync(fd)
  }
}

export function watchCodexSessionFile(
  filePath: string,
  onEntry: (entry: HistoryEntry) => void
): () => void {
  if (!existsSync(filePath)) return () => {}

  let stopped = false
  let watcher: FSWatcher | null = null
  let offset = 0
  let previousEntry: HistoryEntry | null = null

  try {
    const fd = openSync(filePath, 'r')
    offset = fstatSync(fd).size
    closeSync(fd)
  } catch {
    return () => {}
  }

  const readNewEntries = () => {
    if (stopped || !existsSync(filePath)) return

    let fd: number
    try {
      fd = openSync(filePath, 'r')
    } catch {
      return
    }

    try {
      const fileStat = fstatSync(fd)
      if (fileStat.size <= offset) return

      const len = fileStat.size - offset
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, offset)
      offset = fileStat.size

      for (const line of buf.toString('utf-8').split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const entry = parseCodexHistoryLine(trimmed)
        if (!entry || stopped) continue
        const text = entry.blocks.length === 1 && entry.blocks[0].type === 'text' ? entry.blocks[0].text : null
        const previousText = previousEntry?.blocks.length === 1 && previousEntry.blocks[0].type === 'text'
          ? previousEntry.blocks[0].text
          : null
        if (entry.role === 'user' && previousEntry?.role === 'user' && text !== null && text === previousText) continue
        previousEntry = entry
        onEntry(entry)
      }
    } finally {
      closeSync(fd)
    }
  }

  try {
    watcher = watch(filePath, readNewEntries)
  } catch {
    // ignore; polling below still catches updates
  }

  const pollInterval = setInterval(readNewEntries, 5000)

  return () => {
    stopped = true
    clearInterval(pollInterval)
    watcher?.close()
  }
}

export interface WatchCodexSessionsOptions {
  sessionsRootOverride?: string
  pollIntervalMs?: number
  debounceMs?: number
}

export function watchCodexSessions(
  projectPath: string,
  knownIds: Set<string>,
  onNew: (session: CodexDiskSession) => void,
  isolation?: ProjectIsolationContext | null,
  options?: WatchCodexSessionsOptions
): () => void {
  const effectiveIsolation = resolveEffectiveCodexIsolation(projectPath, isolation)
  const sessionsRoot = options?.sessionsRootOverride ?? getCodexSessionsRoot(effectiveIsolation)
  const pollMs = options?.pollIntervalMs ?? 2000
  const debounceMs = options?.debounceMs ?? 500
  let stopped = false
  let watcher: FSWatcher | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  const scheduleCheck = () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => { void checkForNew() }, debounceMs)
  }

  const ensureWatcher = () => {
    if (watcher || stopped || !existsSync(sessionsRoot)) return
    try {
      watcher = watch(sessionsRoot, { recursive: true }, scheduleCheck)
    } catch {
      watcher = null
    }
  }

  const checkForNew = async () => {
    if (stopped) return
    ensureWatcher()
    const sessions = await scanCodexSessions(projectPath, effectiveIsolation, sessionsRoot)
    for (const session of sessions) {
      if (knownIds.has(session.sessionId)) continue
      knownIds.add(session.sessionId)
      if (!stopped) onNew(session)
    }
  }

  ensureWatcher()

  const pollInterval = setInterval(scheduleCheck, pollMs)

  return () => {
    stopped = true
    if (debounceTimer) clearTimeout(debounceTimer)
    clearInterval(pollInterval)
    watcher?.close()
  }
}

export function getCodexSessionMtime(filePath: string): number {
  try {
    return statSync(filePath).mtimeMs
  } catch {
    return 0
  }
}
