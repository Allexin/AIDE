import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'fs'
import { join, relative, sep } from 'path'
import { getProjectUserPath } from '../config/projectUserData'

/**
 * Reliable delivery of programmatic text into an interactive CLI PTY.
 *
 * Two layers work together:
 *  1. Spill-to-file: payloads larger than SPILL_MAX_CHARS or SPILL_MAX_LINES are
 *     written verbatim to `.aide/users/<user>/inbox/` and replaced in the PTY by
 *     a compact single-line pointer with a sanitized preview. This keeps huge
 *     messages off Windows ConPTY's small input buffer and out of the terminal UI.
 *  2. Chunked bracketed paste + settle wait: payloads delivered through the PTY
 *     are stripped of bracketed-paste breakout markers, wrapped in
 *     `\x1b[200~...\x1b[201~`, written in ConPTY-safe chunks, and submitted with
 *     Enter only after the CLI's TUI output settles (so TUIs finish collapsing
 *     multi-line pastes into `[Pasted ...]` before receiving Enter).
 */

export const SPILL_MAX_CHARS = 4000
export const SPILL_MAX_LINES = 40

export const PASTE_CHUNK_CHARS = 1024
export const PASTE_CHUNK_PACE_MS = 10

export const PASTE_SETTLE_SHORT_MS = 50
export const PASTE_SETTLE_MULTILINE_MS = 150
export const PASTE_SHORT_CHAR_LIMIT = 120
export const PASTE_ECHO_TIMEOUT_MS = 3000

const MAX_INBOX_FILES = 50
const PREVIEW_MAX_CHARS = 120

// Matches 7-bit and 8-bit bracketed-paste start/end markers so payload text
// cannot break out of `\x1b[200~...\x1b[201~` and inject raw keystrokes.
// eslint-disable-next-line no-control-regex
const BRACKETED_PASTE_MARKER_RE = /(?:\x1b\[|\x9b)20[01]~/g

// Matches ANSI/VT escape sequences for single-line preview sanitization.
// eslint-disable-next-line no-control-regex
const TERMINAL_ESCAPE_RE = /(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x9d[^\x07\x9c]*(?:\x07|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?|\x1b[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/g

let spillSeq = 0

export interface SpillThresholds {
  maxChars?: number
  maxLines?: number
}

export interface SpillOptions {
  /** Override target directory (useful for unit tests). */
  inboxDir?: string
  /** Maximum retained files in the inbox directory (default 50). */
  maxFiles?: number
  /** Optional clock override (useful for unit tests). */
  now?: () => Date
  /** Optional error callback when writing the spill file fails. */
  onError?: (err: unknown) => void
}

export interface SpillResult {
  filePath: string
  relPath: string
  referenceText: string
}

export interface PasteTarget {
  write(data: string): void
  subscribeOutput(cb: (data: string) => void): () => void
  isAlive(): boolean
  submitSequence: string
  postPasteSubmitDelayMs?: number
}

export interface PasteDeliveryOptions {
  chunkChars?: number
  chunkPaceMs?: number
  shortSettleMs?: number
  multilineSettleMs?: number
  echoTimeoutMs?: number
}

export interface PasteDeliveryResult {
  submitted: boolean
  chunkCount: number
  timedOut: boolean
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function countLines(text: string): number {
  if (!text) return 0
  let count = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) count++
  }
  return count
}

/** Decide whether a payload is large enough to spill to a file instead of pasting into the PTY. */
export function shouldSpillToFile(text: string, thresholds?: SpillThresholds): boolean {
  const maxChars = thresholds?.maxChars ?? SPILL_MAX_CHARS
  const maxLines = thresholds?.maxLines ?? SPILL_MAX_LINES
  return text.length > maxChars || countLines(text) > maxLines
}

/** Normalize line endings and strip bracketed-paste breakout markers before PTY paste. */
export function sanitizeBracketedPasteBody(text: string): string {
  return normalizeNewlines(text).replace(BRACKETED_PASTE_MARKER_RE, '').trim()
}

function formatByteSize(text: string): string {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes < 1024) return `${bytes} bytes`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function extractPreview(text: string): string {
  const lines = normalizeNewlines(text).split('\n')
  for (const line of lines) {
    const clean = line
      .replace(TERMINAL_ESCAPE_RE, '')
      .replace(CONTROL_CHAR_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean) continue
    if (clean.length <= PREVIEW_MAX_CHARS) return clean
    return `${clean.slice(0, PREVIEW_MAX_CHARS - 1)}…`
  }
  return ''
}

/** Build the compact single-line PTY pointer for a spilled payload. */
export function buildSpillReference(text: string, relPath: string): string {
  const normalized = normalizeNewlines(text)
  const lines = countLines(normalized)
  const size = formatByteSize(normalized)
  const preview = extractPreview(normalized)
  const base = `[Long message (${lines} lines, ${size}) saved to ${relPath} — read that file for the full content.`
  return preview ? `${base} Preview: "${preview}"]` : `${base}]`
}

function pruneInboxDir(inboxDir: string, maxFiles: number): void {
  if (maxFiles <= 0) return
  try {
    const files = readdirSync(inboxDir)
      .filter((name) => name.startsWith('msg-') && name.endsWith('.md'))
      .sort()
    const excess = files.length - maxFiles
    for (let i = 0; i < excess; i++) {
      try { unlinkSync(join(inboxDir, files[i])) } catch {}
    }
  } catch {}
}

/**
 * Write a large payload verbatim to `.aide/users/<user>/inbox/` and return a
 * short single-line PTY reference. Returns null if writing fails so the caller
 * can fall back to direct chunked paste.
 */
export function spillTextToFile(
  projectPath: string,
  text: string,
  opts?: SpillOptions
): SpillResult | null {
  const normalized = normalizeNewlines(text).trim()
  if (!normalized) return null

  const inboxDir = opts?.inboxDir ?? getProjectUserPath(projectPath, 'inbox')
  const stamp = (opts?.now ? opts.now() : new Date()).toISOString().replace(/[:.]/g, '-')
  const seq = String(++spillSeq).padStart(4, '0')
  const filePath = join(inboxDir, `msg-${stamp}-${seq}.md`)

  try {
    mkdirSync(inboxDir, { recursive: true })
    writeFileSync(filePath, `${normalized}\n`, 'utf8')
  } catch (err) {
    opts?.onError?.(err)
    return null
  }

  pruneInboxDir(inboxDir, opts?.maxFiles ?? MAX_INBOX_FILES)

  const rel = relative(projectPath, filePath).split(sep).join('/')
  const relPath = rel && !rel.startsWith('..') ? rel : filePath.split(sep).join('/')
  return {
    filePath,
    relPath,
    referenceText: buildSpillReference(normalized, relPath)
  }
}

/**
 * Split a sanitized paste body into ConPTY-safe chunks wrapped in a single
 * bracketed-paste envelope (`\x1b[200~` on chunk 0, `\x1b[201~` on the last chunk),
 * never splitting a UTF-16 surrogate pair across chunk boundaries.
 */
export function splitBracketedPasteChunks(
  body: string,
  chunkChars = PASTE_CHUNK_CHARS
): string[] {
  const limit = Math.max(16, chunkChars)
  if (body.length <= limit) {
    return [`\x1b[200~${body}\x1b[201~`]
  }

  const parts: string[] = []
  let offset = 0
  while (offset < body.length) {
    let end = Math.min(offset + limit, body.length)
    if (end < body.length && end - offset > 1) {
      const lastCode = body.charCodeAt(end - 1)
      // Avoid splitting a UTF-16 surrogate pair across chunks.
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) end--
    }
    parts.push(body.slice(offset, end))
    offset = end
  }

  parts[0] = `\x1b[200~${parts[0]}`
  parts[parts.length - 1] = `${parts[parts.length - 1]}\x1b[201~`
  return parts
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Deliver text into an interactive CLI PTY via chunked bracketed paste, wait
 * for PTY output to settle after the closing `\x1b[201~`, and then send the
 * CLI's submit sequence.
 */
export async function deliverBracketedPaste(
  target: PasteTarget,
  text: string,
  opts?: PasteDeliveryOptions
): Promise<PasteDeliveryResult> {
  const body = sanitizeBracketedPasteBody(text)
  if (!body || !target.isAlive()) {
    return { submitted: false, chunkCount: 0, timedOut: false }
  }

  const chunkChars = opts?.chunkChars ?? PASTE_CHUNK_CHARS
  const chunkPaceMs = opts?.chunkPaceMs ?? PASTE_CHUNK_PACE_MS
  const shortSettleMs = opts?.shortSettleMs ?? PASTE_SETTLE_SHORT_MS
  const multilineSettleMs = opts?.multilineSettleMs ?? PASTE_SETTLE_MULTILINE_MS
  const echoTimeoutMs = opts?.echoTimeoutMs ?? PASTE_ECHO_TIMEOUT_MS

  const chunks = splitBracketedPasteChunks(body, chunkChars)
  const isMultiLineOrLarge = body.includes('\n') || body.length > PASTE_SHORT_CHAR_LIMIT
  const baseSettleMs = isMultiLineOrLarge ? multilineSettleMs : shortSettleMs
  const settleMs = Math.max(baseSettleMs, target.postPasteSubmitDelayMs ?? 0)

  let writesFinished = false
  let sawOutput = false
  let done = false
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let maxTimer: ReturnType<typeof setTimeout> | null = null
  let resolveWait!: (ok: boolean) => void

  const waitPromise = new Promise<boolean>((resolve) => {
    resolveWait = resolve
  })

  const finishWait = (ok: boolean): void => {
    if (done) return
    done = true
    if (settleTimer) clearTimeout(settleTimer)
    if (maxTimer) clearTimeout(maxTimer)
    unsubscribe()
    resolveWait(ok)
  }

  const armSettle = (): void => {
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => finishWait(true), settleMs)
  }

  const unsubscribe = target.subscribeOutput(() => {
    sawOutput = true
    if (writesFinished && !done) armSettle()
  })

  let written = 0
  try {
    for (let i = 0; i < chunks.length; i++) {
      if (!target.isAlive()) {
        finishWait(false)
        return { submitted: false, chunkCount: written, timedOut: false }
      }
      target.write(chunks[i])
      written++
      if (i < chunks.length - 1 && chunkPaceMs > 0) {
        await delay(chunkPaceMs)
      }
    }

    if (!target.isAlive()) {
      finishWait(false)
      return { submitted: false, chunkCount: written, timedOut: false }
    }

    writesFinished = true
    maxTimer = setTimeout(() => finishWait(sawOutput), echoTimeoutMs)
    if (sawOutput) armSettle()

    const echoed = await waitPromise
    if (!target.isAlive()) {
      return { submitted: false, chunkCount: written, timedOut: !echoed }
    }

    target.write(target.submitSequence)
    return { submitted: true, chunkCount: written, timedOut: !echoed }
  } catch (err) {
    finishWait(false)
    throw err
  }
}
