import { describe, it, expect } from 'vitest'
import {
  extractTerminalToken,
  oscRangeToToken,
  type TerminalBufferLike,
  type TerminalBufferLineLike
} from './terminalToken'

interface MockRowSpec {
  text: string
  isWrapped?: boolean
  /** Optional explicit width per character (defaults to 1) */
  widths?: number[]
}

function makeBuffer(rows: MockRowSpec[], cols: number): TerminalBufferLike {
  const lines: TerminalBufferLineLike[] = rows.map((spec) => {
    const cells: Array<{ ch: string; width: number }> = []
    const chars = Array.from(spec.text)
    for (let i = 0; i < chars.length; i++) {
      const w = spec.widths?.[i] ?? 1
      cells.push({ ch: chars[i], width: w })
      if (w === 2) {
        cells.push({ ch: '', width: 0 })
      }
    }
    while (cells.length < cols) {
      cells.push({ ch: '', width: 1 })
    }
    return {
      isWrapped: Boolean(spec.isWrapped),
      length: cols,
      getCell: (x: number) => {
        const c = cells[x]
        if (!c) return undefined
        return {
          getChars: () => c.ch,
          getWidth: () => c.width
        }
      }
    }
  })

  return {
    length: lines.length,
    getLine: (y: number) => lines[y]
  }
}

describe('extractTerminalToken', () => {
  it('extracts a plain URL and computes exact selection bounds', () => {
    const buf = makeBuffer([{ text: 'Visit https://example.com/docs now' }], 80)
    const token = extractTerminalToken(buf, 10, 0, 80)
    expect(token).toEqual({
      text: 'https://example.com/docs',
      col: 6,
      row: 0,
      length: 24
    })
  })

  it('returns null when hovering whitespace or empty cells', () => {
    const buf = makeBuffer([{ text: 'hello   world' }], 40)
    expect(extractTerminalToken(buf, 6, 0, 40)).toBeNull()
    expect(extractTerminalToken(buf, 30, 0, 40)).toBeNull()
  })

  it('strips surrounding quotes, parens, backticks, and trailing punctuation', () => {
    const buf = makeBuffer(
      [
        { text: 'See ("https://example.com/a").' },
        { text: 'Edit `src/main/index.ts`, then run' },
        { text: 'href="https://example.com/b"' },
        { text: 'Check <https://example.com/c>;' }
      ],
      80
    )

    expect(extractTerminalToken(buf, 10, 0, 80)).toEqual({
      text: 'https://example.com/a',
      col: 6,
      row: 0,
      length: 21
    })
    expect(extractTerminalToken(buf, 10, 1, 80)).toEqual({
      text: 'src/main/index.ts',
      col: 6,
      row: 1,
      length: 17
    })
    expect(extractTerminalToken(buf, 10, 2, 80)).toEqual({
      text: 'https://example.com/b',
      col: 6,
      row: 2,
      length: 21
    })
    expect(extractTerminalToken(buf, 10, 3, 80)).toEqual({
      text: 'https://example.com/c',
      col: 7,
      row: 3,
      length: 21
    })
  })

  it('preserves balanced parentheses inside URLs and file(line,col) references', () => {
    const buf = makeBuffer(
      [
        { text: '(https://en.wikipedia.org/wiki/Foo_(bar)).' },
        { text: 'error in src/app.ts(42,10): boom' }
      ],
      80
    )

    expect(extractTerminalToken(buf, 12, 0, 80)).toEqual({
      text: 'https://en.wikipedia.org/wiki/Foo_(bar)',
      col: 1,
      row: 0,
      length: 39
    })
    expect(extractTerminalToken(buf, 15, 1, 80)).toEqual({
      text: 'src/app.ts(42,10)',
      col: 9,
      row: 1,
      length: 17
    })
  })

  it('unwraps markdown links and --flag=url prefixes', () => {
    const buf = makeBuffer(
      [
        { text: 'Read [guide](https://example.com/guide) here' },
        { text: 'cmd --url=https://example.com/api' }
      ],
      80
    )

    expect(extractTerminalToken(buf, 20, 0, 80)).toEqual({
      text: 'https://example.com/guide',
      col: 13,
      row: 0,
      length: 25
    })
    expect(extractTerminalToken(buf, 15, 1, 80)).toEqual({
      text: 'https://example.com/api',
      col: 10,
      row: 1,
      length: 23
    })
  })

  it('stops at TUI box-drawing borders', () => {
    const buf = makeBuffer([{ text: '│https://example.com/in-box│' }], 40)
    expect(extractTerminalToken(buf, 5, 0, 40)).toEqual({
      text: 'https://example.com/in-box',
      col: 1,
      row: 0,
      length: 26
    })
    expect(extractTerminalToken(buf, 0, 0, 40)).toBeNull()
  })

  it('joins soft-wrapped rows seamlessly', () => {
    const cols = 20
    // "see https://example." (20 chars) + "com/long/path here"
    const buf = makeBuffer(
      [
        { text: 'see https://example.', isWrapped: false },
        { text: 'com/long/path here', isWrapped: true }
      ],
      cols
    )

    // Hovering on first row of wrapped URL
    expect(extractTerminalToken(buf, 10, 0, cols)).toEqual({
      text: 'https://example.com/long/path',
      col: 4,
      row: 0,
      length: 29
    })

    // Hovering on second wrapped row of the same URL
    expect(extractTerminalToken(buf, 3, 1, cols)).toEqual({
      text: 'https://example.com/long/path',
      col: 4,
      row: 0,
      length: 29
    })
  })

  it('handles wide characters accurately for cell offsets', () => {
    // "中 " takes 2 + 1 = 3 cells, then URL starts at col 3
    const buf = makeBuffer([{ text: '中 https://a.co', widths: [2, 1] }], 40)
    expect(extractTerminalToken(buf, 5, 0, 40)).toEqual({
      text: 'https://a.co',
      col: 3,
      row: 0,
      length: 12
    })
  })
})

describe('oscRangeToToken', () => {
  it('converts 1-based single-line and wrapped OSC 8 ranges to 0-based select params', () => {
    expect(
      oscRangeToToken('https://example.com', { start: { x: 3, y: 2 }, end: { x: 7, y: 2 } }, 80)
    ).toEqual({
      text: 'https://example.com',
      col: 2,
      row: 1,
      length: 5
    })

    expect(
      oscRangeToToken('https://example.com', { start: { x: 80, y: 2 }, end: { x: 5, y: 3 } }, 80)
    ).toEqual({
      text: 'https://example.com',
      col: 79,
      row: 1,
      length: 6
    })
  })
})
