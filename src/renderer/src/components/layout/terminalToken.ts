import type { IBufferRange } from '@xterm/xterm'

export interface TerminalBufferCellLike {
  getChars(): string
  getWidth(): number
}

export interface TerminalBufferLineLike {
  isWrapped: boolean
  length: number
  getCell(x: number): TerminalBufferCellLike | undefined
}

export interface TerminalBufferLike {
  length: number
  getLine(y: number): TerminalBufferLineLike | undefined
}

export interface TerminalToken {
  text: string
  /** 0-based start column on `row` */
  col: number
  /** 0-based buffer row */
  row: number
  /** Cell span length compatible with `terminal.select(col, row, length)` */
  length: number
}

interface CellEntry {
  ch: string
  linearStart: number
  linearEnd: number
}

const DELIMITER_CHARS = new Set(['"', '`', '<', '>'])
const LEADING_TRIM_CHARS = new Set(["'", '(', '[', '{'])
const TRAILING_TRIM_CHARS = new Set(["'", ',', ';', ':', '.', '!', '?'])
const MATCHING_OPEN: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{'
}

function isDelimiter(ch: string): boolean {
  if (!ch || /\s/.test(ch)) return true
  if (DELIMITER_CHARS.has(ch)) return true
  const code = ch.charCodeAt(0)
  // Box-drawing & block-element characters used by TUI frames (e.g. │ ─ ╭ ▎)
  if (code >= 0x2500 && code <= 0x259f) return true
  return false
}

function hasExcessClosingBracket(entries: CellEntry[], start: number, end: number, closeCh: string): boolean {
  const openCh = MATCHING_OPEN[closeCh]
  let openCount = 0
  let closeCount = 0
  for (let i = start; i <= end; i++) {
    if (entries[i].ch === openCh) openCount++
    else if (entries[i].ch === closeCh) closeCount++
  }
  return closeCount > openCount
}

/**
 * Extracts the logical token under (col, bufferRow) across soft-wrapped rows,
 * stripping surrounding quotes/brackets/trailing sentence punctuation while
 * preserving balanced parens (e.g. Wikipedia URLs, file(line,col)).
 */
export function extractTerminalToken(
  buffer: TerminalBufferLike,
  col: number,
  bufferRow: number,
  cols: number
): TerminalToken | null {
  if (cols <= 0 || col < 0 || col >= cols || bufferRow < 0 || bufferRow >= buffer.length) {
    return null
  }

  let startRow = bufferRow
  while (startRow > 0 && buffer.getLine(startRow)?.isWrapped) {
    startRow--
  }

  let endRow = bufferRow
  while (endRow + 1 < buffer.length && buffer.getLine(endRow + 1)?.isWrapped) {
    endRow++
  }

  const entries: CellEntry[] = []
  let cursorIdx = -1
  const cursorLinear = (bufferRow - startRow) * cols + col

  for (let r = startRow; r <= endRow; r++) {
    const line = buffer.getLine(r)
    if (!line) continue
    const lineCols = Math.min(cols, line.length)
    const rowOffset = (r - startRow) * cols

    for (let c = 0; c < lineCols; c++) {
      const cell = line.getCell(c)
      const width = cell ? cell.getWidth() : 1
      if (width === 0) continue

      const ch = cell?.getChars() || ' '
      const linearStart = rowOffset + c
      const linearEnd = linearStart + width
      const entryIdx = entries.length
      entries.push({ ch, linearStart, linearEnd })

      if (cursorLinear >= linearStart && cursorLinear < linearEnd) {
        cursorIdx = entryIdx
      }
    }
  }

  if (cursorIdx < 0 || isDelimiter(entries[cursorIdx].ch)) {
    return null
  }

  let start = cursorIdx
  while (start > 0 && !isDelimiter(entries[start - 1].ch)) {
    start--
  }

  let end = cursorIdx
  while (end + 1 < entries.length && !isDelimiter(entries[end + 1].ch)) {
    end++
  }

  // Handle markdown-style [label](target) without spaces: isolate the side under the cursor
  for (let i = start; i < end; i++) {
    if (entries[i].ch === ']' && entries[i + 1].ch === '(') {
      if (cursorIdx > i + 1) {
        start = i + 2
      } else if (cursorIdx < i) {
        end = i - 1
      }
      break
    }
  }

  // Strip key= prefix before a URL scheme (e.g. --url=https://example.com)
  const rawSlice = entries.slice(start, end + 1).map((e) => e.ch).join('')
  const eqUrlMatch = /^[^=/:]+=(https?:\/\/.+)$/i.exec(rawSlice)
  if (eqUrlMatch) {
    const eqIdx = start + rawSlice.indexOf('=')
    if (cursorIdx > eqIdx) {
      start = eqIdx + 1
    }
  }

  // Iteratively strip outer wrapper punctuation
  let changed = true
  while (changed && start <= end) {
    changed = false
    if (LEADING_TRIM_CHARS.has(entries[start].ch)) {
      start++
      changed = true
      continue
    }
    const endCh = entries[end].ch
    if (TRAILING_TRIM_CHARS.has(endCh)) {
      end--
      changed = true
      continue
    }
    if (endCh in MATCHING_OPEN && hasExcessClosingBracket(entries, start, end, endCh)) {
      end--
      changed = true
    }
  }

  if (start > end || cursorIdx < start || cursorIdx > end) {
    return null
  }

  const startLinear = entries[start].linearStart
  const endLinear = entries[end].linearEnd
  const selectRow = startRow + Math.floor(startLinear / cols)
  const selectCol = startLinear % cols
  const length = endLinear - startLinear
  const text = entries
    .slice(start, end + 1)
    .map((e) => e.ch)
    .join('')

  return { text, col: selectCol, row: selectRow, length }
}

/**
 * Converts a 1-based inclusive xterm IBufferRange (e.g. from OSC 8 linkHandler)
 * into a TerminalToken for selection and click opening.
 */
export function oscRangeToToken(uri: string, range: IBufferRange, cols: number): TerminalToken | null {
  if (!uri || cols <= 0) return null
  const startCol = range.start.x - 1
  const startRow = range.start.y - 1
  const endCol = range.end.x - 1
  const endRow = range.end.y - 1
  const length = (endRow - startRow) * cols + (endCol - startCol) + 1
  if (startCol < 0 || startRow < 0 || length <= 0) return null
  return { text: uri, col: startCol, row: startRow, length }
}

export function isSameToken(a: TerminalToken | null, b: TerminalToken | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.col === b.col && a.row === b.row && a.length === b.length && a.text === b.text
}
