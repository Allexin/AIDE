import { existsSync, readdirSync, watch, FSWatcher, openSync, readSync, fstatSync, closeSync } from 'fs'
import { stat as fsStat, readFile, open } from 'fs/promises'
import { join } from 'path'
import { homedir } from 'os'
import { getCachedMeta, setCachedMeta, pruneCache, resolveSessionMetaCachePath } from './sessionMetaCache'
import {
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import type { HistoryBlock, HistoryEntry } from './types'
import { claudeToolView } from './toolViews'

export interface DiskSession {
  sessionId: string
  summary: string       // CC-generated session title (from type:"summary" entry), or empty
  firstMessage: string  // first real user message from JSONL, or empty
  title: string         // last real user message from JSONL, or empty
  mtime: number         // ms since epoch
}

/** Encode project path for use as ~/.claude/projects/<encoded>/ directory name.
 *  E:\Projects\AIDE\AIDE → E--Projects-AIDE-AIDE
 *  Replaces drive-letter+colon+separator with DriveLetter-- then remaining separators with -.
 */
export function encodeProjectPath(projectPath: string): string {
  return projectPath
    .replace(/^([A-Za-z]):[/\\]/, '$1--') // E:\ → E--
    .replace(/[^A-Za-z0-9-]/g, '-') // any non-alphanumeric char (spaces, underscores, etc.) → -
}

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

export function getSessionsDir(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): string {
  const effectiveIsolation = resolveEffectiveClaudeIsolation(projectPath, isolation)
  const baseHome =
    effectiveIsolation?.isolated && effectiveIsolation.homeDir
      ? effectiveIsolation.homeDir
      : homedir()
  return join(baseHome, '.claude', 'projects', encodeProjectPath(projectPath))
}

/** Bytes read from each end of a transcript when listing sessions. */
const EDGE_CHUNK_BYTES = 64 * 1024

/** Namespace for this tool's entries in the shared on-disk metadata cache. */
const CACHE_NS = 'claude-code'

/**
 * Read a bounded window from both ends of a transcript.
 *
 * Session listings only ever look at the beginning and the end of a
 * conversation, so a file of any size costs at most two fixed-size reads. For
 * files smaller than one window the head is the whole file and the tail is
 * empty.
 */
async function readHeadTail(
  filePath: string,
  size: number
): Promise<{ headLines: string[]; tailLines: string[] }> {
  const handle = await open(filePath, 'r')
  try {
    const headLength = Math.min(size, EDGE_CHUNK_BYTES)
    const headBuf = Buffer.alloc(headLength)
    await handle.read(headBuf, 0, headLength, 0)
    const headLines = headBuf.toString('utf-8').split('\n').filter((l) => l.trim())

    if (size <= EDGE_CHUNK_BYTES) return { headLines, tailLines: [] }

    const tailStart = Math.max(headLength, size - EDGE_CHUNK_BYTES)
    const tailLength = size - tailStart
    const tailBuf = Buffer.alloc(tailLength)
    await handle.read(tailBuf, 0, tailLength, tailStart)
    const tailLines = tailBuf.toString('utf-8').split('\n').filter((l) => l.trim())
    // The window almost certainly starts mid-record.
    tailLines.shift()
    return { headLines, tailLines }
  } finally {
    await handle.close()
  }
}

/** Extract the user-defined title from parsed JSONL lines (type:"custom-title" entry). */
function extractSummary(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i])
      if (obj.type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
        return obj.customTitle.trim().slice(0, 100)
      }
    } catch {}
  }
  return ''
}

/** Extract the first real user message from parsed JSONL lines. */
function extractFirstUserMessage(lines: string[]): string {
  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i])
      if (obj.type !== 'user' || obj.isMeta) continue
      const raw = obj?.message?.content
      let text = ''
      if (typeof raw === 'string') {
        text = raw
      } else if (Array.isArray(raw)) {
        text = raw
          .filter((b: unknown) => typeof b === 'object' && b !== null && (b as { type?: string }).type === 'text')
          .map((b: unknown) => (b as { text: string }).text)
          .join(' ')
      }
      text = text.trim()
      if (text && !text.startsWith('<command') && !text.startsWith('<local-command') && !text.startsWith('<tool')) {
        return text.slice(0, 80)
      }
    } catch {}
  }
  return ''
}

/** Extract the last real user message from parsed JSONL lines. */
function extractLastUserMessage(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i])
      if (obj.type !== 'user' || obj.isMeta) continue
      const raw = obj?.message?.content
      let text = ''
      if (typeof raw === 'string') {
        text = raw
      } else if (Array.isArray(raw)) {
        text = raw
          .filter((b: unknown) => typeof b === 'object' && b !== null && (b as { type?: string }).type === 'text')
          .map((b: unknown) => (b as { text: string }).text)
          .join(' ')
      }
      text = text.trim()
      if (text && !text.startsWith('<command') && !text.startsWith('<local-command') && !text.startsWith('<tool')) {
        return text.slice(0, 80)
      }
    } catch {}
  }
  return ''
}

/** Scan ~/.claude/projects/<encoded>/ for session JSONL files, sorted by mtime (newest first).
 *  All file I/O is async and parallelised across sessions.
 */
export async function scanSessions(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): Promise<DiskSession[]> {
  const effectiveIsolation = resolveEffectiveClaudeIsolation(projectPath, isolation)
  const sessionsDir = getSessionsDir(projectPath, effectiveIsolation)
  if (!existsSync(sessionsDir)) return []
  const cacheFilePath = resolveSessionMetaCachePath(projectPath, effectiveIsolation)

  let jsonlFiles: string[]
  try {
    jsonlFiles = readdirSync(sessionsDir).filter((e) => e.endsWith('.jsonl'))
  } catch {
    return []
  }

  const seenPaths = new Set<string>()
  const sessions = await Promise.all(
    jsonlFiles.map(async (filename) => {
      const sessionId = filename.slice(0, -6)
      const fullPath = join(sessionsDir, filename)
      let mtime = 0
      let summary = ''
      let firstMessage = ''
      let title = ''
      try {
        const fileStat = await fsStat(fullPath)
        mtime = fileStat.mtimeMs
        seenPaths.add(fullPath)

        // A transcript that has not changed since it was last listed cannot
        // have a different preview, so a finished session is answered from the
        // cache forever and costs only the stat above. An active one changes
        // size on every turn and falls through to the bounded read below.
        const cached = getCachedMeta(CACHE_NS, fullPath, fileStat.mtimeMs, fileStat.size, cacheFilePath)
        if (cached) {
          summary = cached.summary ?? ''
          firstMessage = cached.firstMessage ?? ''
          title = cached.title ?? ''
        } else {
          // Only the two ends of the transcript are needed: the first user
          // message is near the start, the title and the most recent user
          // message near the end. Reading the middle put entire conversation
          // histories on the main-process heap for nothing.
          const { headLines, tailLines } = await readHeadTail(fullPath, fileStat.size)
          summary = extractSummary(tailLines) || extractSummary(headLines)
          firstMessage = extractFirstUserMessage(headLines)
          title = extractLastUserMessage(tailLines) || extractLastUserMessage(headLines)
          setCachedMeta(
            CACHE_NS,
            fullPath,
            fileStat.mtimeMs,
            fileStat.size,
            {
              summary,
              firstMessage,
              title
            },
            cacheFilePath
          )
        }
      } catch {}
      return { sessionId, summary, firstMessage, title, mtime }
    })
  )

  // Scoped to this project's directory — other projects were not enumerated here.
  pruneCache(CACHE_NS, seenPaths, sessionsDir, cacheFilePath)
  sessions.sort((a, b) => b.mtime - a.mtime)
  return sessions
}

export interface PreviewMessage {
  role: 'user' | 'assistant'
  text: string
}

/** Read the last few conversation messages from a session JSONL for preview.
 *  Reads up to 64 KB from the end of the file to collect text messages.
 *  Skips tool_use/tool_result-only entries and meta lines.
 */
export function readSessionPreview(sessionsDir: string, sessionId: string): PreviewMessage[] {
  const filePath = join(sessionsDir, `${sessionId}.jsonl`)
  let fd: number
  try {
    fd = openSync(filePath, 'r')
  } catch {
    return []
  }

  try {
    const fileSize = fstatSync(fd).size
    if (fileSize === 0) return []

    // Read up to 64 KB from the end; enough to capture several real messages
    // even if the tail is dominated by tool_use/tool_result entries.
    const MAX_CHUNK = Math.min(fileSize, 65536)
    const startOffset = fileSize - MAX_CHUNK
    const buf = Buffer.alloc(MAX_CHUNK)
    readSync(fd, buf, 0, MAX_CHUNK, startOffset)
    const raw = buf.toString('utf-8')

    const lines = raw.split('\n').filter((l) => l.trim())
    // Drop first line if we started mid-file (likely partial)
    if (startOffset > 0) lines.shift()

    const messages: PreviewMessage[] = []
    for (const line of lines) {
      try {
        const obj = JSON.parse(line)
        if (obj.type !== 'user' && obj.type !== 'assistant') continue
        if (obj.isMeta) continue

        const rawContent = obj?.message?.content
        let text = ''
        if (typeof rawContent === 'string') {
          text = rawContent
        } else if (Array.isArray(rawContent)) {
          text = rawContent
            .filter((b: unknown) => typeof b === 'object' && b !== null && (b as { type?: string }).type === 'text')
            .map((b: unknown) => (b as { text: string }).text)
            .join('\n')
        }
        text = text.trim()
        if (!text) continue
        if (text.startsWith('<command') || text.startsWith('<local-command') || text.startsWith('<tool')) continue

        messages.push({ role: obj.type as 'user' | 'assistant', text })
      } catch {
        // skip unparseable lines
      }
    }
    return messages
  } finally {
    closeSync(fd)
  }
}

export function parseHistoryLine(line: string): HistoryEntry | null {
  try {
    const obj = JSON.parse(line)
    if (obj.type !== 'user' && obj.type !== 'assistant') return null
    if (obj.isMeta) return null
    const blocks = parseHistoryBlocks(obj?.message?.content)
    if (blocks.length === 0) return null
    return { role: obj.type as 'user' | 'assistant', blocks }
  } catch {
    return null
  }
}

function parseHistoryBlocks(content: unknown): HistoryBlock[] {
  if (typeof content === 'string') {
    return content.trim() ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) return []

  const blocks: HistoryBlock[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const b = item as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string') {
      blocks.push({ type: 'text', text: b.text })
    } else if (b.type === 'tool_use') {
      const name = String(b.name ?? 'unknown')
      const input = (b.input as Record<string, unknown>) ?? {}
      blocks.push({ type: 'tool_use', id: String(b.id ?? ''), name, input, view: claudeToolView(name, input) })
    } else if (b.type === 'tool_result') {
      blocks.push({
        type: 'tool_result',
        tool_use_id: String(b.tool_use_id ?? ''),
        content: (b.content as string | Array<{ type: string; text?: string }>) ?? ''
      })
    } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
      blocks.push({ type: 'thinking', thinking: b.thinking })
    }
  }
  return blocks
}

/** Read the full conversation history from a session JSONL file. */
export async function readSessionHistory(sessionsDir: string, sessionId: string): Promise<HistoryEntry[]> {
  const filePath = join(sessionsDir, `${sessionId}.jsonl`)
  let content: string
  try {
    content = await readFile(filePath, 'utf-8')
  } catch {
    return []
  }

  const lines = content.split('\n').filter((l) => l.trim())
  const entries: HistoryEntry[] = []

  for (const line of lines) {
    try {
      const obj = JSON.parse(line)
      if (obj.type !== 'user' && obj.type !== 'assistant') continue
      if (obj.isMeta) continue
      const blocks = parseHistoryBlocks(obj?.message?.content)
      if (blocks.length > 0) {
        entries.push({ role: obj.type as 'user' | 'assistant', blocks })
      }
    } catch {
      // skip unparseable lines
    }
  }

  return entries
}

/** Watch a directory for new .jsonl files.
 *  Calls onNewFile(sessionId) when a new .jsonl appears.
 *  Returns a cleanup function.
 */
export function watchSessionsDir(
  sessionsDir: string,
  onNewFile: (sessionId: string) => void,
  options?: { emitInitialWhenCreated?: boolean }
): () => void {
  const emitInitialWhenCreated = options?.emitInitialWhenCreated === true
  let stopped = false
  let watcher: FSWatcher | null = null
  const knownFiles = new Set<string>()

  const startWatcher = (snapshotExisting: boolean) => {
    if (stopped || !existsSync(sessionsDir)) return
    try {
      if (snapshotExisting) {
        // Snapshot existing files so we only report genuinely new ones
        readdirSync(sessionsDir)
          .filter((e) => e.endsWith('.jsonl'))
          .forEach((f) => knownFiles.add(f))
      }

      watcher = watch(sessionsDir, (_event, filename) => {
        if (stopped || !filename || !filename.endsWith('.jsonl')) return
        if (!knownFiles.has(filename)) {
          knownFiles.add(filename)
          // Only the session id is reported; the file's content is not read here.
          onNewFile(filename.slice(0, -6)) // remove .jsonl (6 chars)
        }
      })

      if (!snapshotExisting) {
        for (const filename of readdirSync(sessionsDir)) {
          if (stopped || !filename.endsWith('.jsonl') || knownFiles.has(filename)) continue
          knownFiles.add(filename)
          onNewFile(filename.slice(0, -6))
        }
      }
    } catch {}
  }

  if (existsSync(sessionsDir)) {
    startWatcher(true)
    return () => {
      stopped = true
      watcher?.close()
    }
  }

  // Directory doesn't exist yet (first time running claude for this project).
  // Poll until it appears.
  const interval = setInterval(() => {
    if (stopped) {
      clearInterval(interval)
      return
    }
    if (existsSync(sessionsDir)) {
      clearInterval(interval)
      startWatcher(!emitInitialWhenCreated)
    }
  }, 500)
  interval.unref?.()

  return () => {
    stopped = true
    clearInterval(interval)
    watcher?.close()
  }
}
