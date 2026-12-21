import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  SPILL_MAX_CHARS,
  SPILL_MAX_LINES,
  buildSpillReference,
  deliverBracketedPaste,
  sanitizeBracketedPasteBody,
  shouldSpillToFile,
  spillTextToFile,
  splitBracketedPasteChunks,
  type PasteTarget
} from './pasteDelivery'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aide-paste-delivery-'))
  tempDirs.push(dir)
  return dir
}

function createFakeTarget(overrides: Partial<PasteTarget> = {}) {
  const writes: string[] = []
  const listeners = new Set<(data: string) => void>()
  let alive = true

  const target: PasteTarget = {
    write: (data) => { writes.push(data) },
    subscribeOutput: (cb) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    isAlive: () => alive,
    submitSequence: '\r',
    ...overrides
  }

  return {
    target,
    writes,
    emitOutput: (data = 'render') => {
      for (const cb of [...listeners]) cb(data)
    },
    kill: () => { alive = false },
    listenerCount: () => listeners.size
  }
}

describe('pasteDelivery helpers', () => {
  it('sanitizes bracketed-paste breakout markers and normalizes line endings', () => {
    const raw = '  hello\x1b[201~evil\r\nline2\x1b[200~more\rline3\x9b201~end\x9b200~  '
    expect(sanitizeBracketedPasteBody(raw)).toBe('helloevil\nline2more\nline3end')
  })

  it('spills to file only when exceeding char or line thresholds', () => {
    expect(shouldSpillToFile('a'.repeat(SPILL_MAX_CHARS))).toBe(false)
    expect(shouldSpillToFile('a'.repeat(SPILL_MAX_CHARS + 1))).toBe(true)

    const atLineLimit = Array.from({ length: SPILL_MAX_LINES }, (_, i) => `line ${i}`).join('\n')
    const overLineLimit = Array.from({ length: SPILL_MAX_LINES + 1 }, (_, i) => `line ${i}`).join('\n')
    expect(shouldSpillToFile(atLineLimit)).toBe(false)
    expect(shouldSpillToFile(overLineLimit)).toBe(true)
  })

  it('splits large paste bodies into bracketed chunks without splitting surrogate pairs', () => {
    // Place a 2-code-unit emoji right across the 16-char chunk boundary (indices 15..16).
    const body = `${'a'.repeat(15)}🚀${'b'.repeat(20)}`
    const chunks = splitBracketedPasteChunks(body, 16)

    expect(chunks.length).toBeGreaterThan(2)
    expect(chunks[0].startsWith('\x1b[200~')).toBe(true)
    expect(chunks[0].endsWith('\x1b[201~')).toBe(false)
    expect(chunks[chunks.length - 1].endsWith('\x1b[201~')).toBe(true)
    // No chunk may end with a lone high surrogate or start with a lone low surrogate.
    for (const chunk of chunks) {
      const stripped = chunk.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '')
      const first = stripped.charCodeAt(0)
      const last = stripped.charCodeAt(stripped.length - 1)
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false)
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
    }
    expect(chunks.join('')).toBe(`\x1b[200~${body}\x1b[201~`)
  })

  it('keeps short bodies in a single bracketed chunk', () => {
    expect(splitBracketedPasteChunks('hello world', 1024)).toEqual(['\x1b[200~hello world\x1b[201~'])
  })

  it('spills payload verbatim to disk, produces a sanitized single-line pointer, and prunes old files', () => {
    const project = makeTempProject()
    const inboxDir = join(project, '.aide', 'users', 'test-user', 'inbox')
    mkdirSync(inboxDir, { recursive: true })
    // Unrelated file must never be deleted by pruning.
    writeFileSync(join(inboxDir, 'keep-me.txt'), 'keep', 'utf8')

    let tick = 1000
    const now = () => new Date(Date.UTC(2026, 11, 21, 10, 0, 0, tick += 100))

    const content = '\n\x1b[31m[Message from agent]\x1b[0m\tFirst line\r\nSecond line\r\nThird line'
    const first = spillTextToFile(project, content, { inboxDir, maxFiles: 3, now })
    expect(first).not.toBeNull()
    expect(first!.relPath).toMatch(/^\.aide\/users\/test-user\/inbox\/msg-.*\.md$/)
    expect(readFileSync(first!.filePath, 'utf8')).toBe(
      '\x1b[31m[Message from agent]\x1b[0m\tFirst line\nSecond line\nThird line\n'
    )
    // Reference text is single-line and strips ANSI/control characters from the preview.
    expect(first!.referenceText).not.toContain('\n')
    expect(first!.referenceText).not.toContain('\x1b')
    expect(first!.referenceText).toContain(first!.relPath)
    expect(first!.referenceText).toContain('3 lines')
    expect(first!.referenceText).toContain('[Message from agent] First line')

    // Write 3 more files so total = 4 > maxFiles (3); the oldest msg-*.md is pruned.
    spillTextToFile(project, 'second payload', { inboxDir, maxFiles: 3, now })
    spillTextToFile(project, 'third payload', { inboxDir, maxFiles: 3, now })
    spillTextToFile(project, 'fourth payload', { inboxDir, maxFiles: 3, now })

    const remaining = readdirSync(inboxDir)
    expect(remaining.filter((f) => f.startsWith('msg-'))).toHaveLength(3)
    expect(existsSync(first!.filePath)).toBe(false)
    expect(remaining).toContain('keep-me.txt')
  })

  it('truncates long preview lines cleanly in spill references', () => {
    const longFirstLine = 'x'.repeat(200)
    const ref = buildSpillReference(`${longFirstLine}\nsecond`, '.aide/users/u/inbox/msg-1.md')
    expect(ref).toContain('…"]')
    expect(ref).not.toContain(longFirstLine)
  })

  it('returns null and invokes onError if spilling to disk fails', () => {
    const project = makeTempProject()
    const blocker = join(project, 'not-a-dir')
    writeFileSync(blocker, 'file', 'utf8')
    const onError = vi.fn()

    const res = spillTextToFile(project, 'hello', { inboxDir: blocker, onError })
    expect(res).toBeNull()
    expect(onError).toHaveBeenCalledTimes(1)
  })
})

describe('deliverBracketedPaste', () => {
  it('writes chunks in order, waits for post-closing-marker settle, then submits', async () => {
    vi.useFakeTimers()
    try {
      const fake = createFakeTarget()
      const body = `${'A'.repeat(20)}\n${'B'.repeat(20)}\n${'C'.repeat(20)}`

      const promise = deliverBracketedPaste(fake.target, body, {
        chunkChars: 20,
        chunkPaceMs: 10,
        multilineSettleMs: 100,
        echoTimeoutMs: 2000
      })

      // Chunk 0 written synchronously.
      expect(fake.writes).toHaveLength(1)
      expect(fake.writes[0].startsWith('\x1b[200~')).toBe(true)

      // Early echo during chunking must NOT submit before the final chunk arrives.
      fake.emitOutput('partial echo 1')
      await vi.advanceTimersByTimeAsync(10)
      expect(fake.writes).toHaveLength(2)
      fake.emitOutput('partial echo 2')
      await vi.advanceTimersByTimeAsync(10)
      expect(fake.writes).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(10)
      // All 4 chunks (total 62 chars -> 20+20+20+2) are now written, ending with \x1b[201~.
      expect(fake.writes).toHaveLength(4)
      expect(fake.writes[3].endsWith('\x1b[201~')).toBe(true)

      // Still no Enter immediately after writing \x1b[201~ (must wait for settle).
      await vi.advanceTimersByTimeAsync(60)
      expect(fake.writes).toHaveLength(4)

      // CLI renders [Pasted text #1 +3 lines], resetting the 100ms settle window.
      fake.emitOutput('[Pasted text #1 +3 lines]')
      await vi.advanceTimersByTimeAsync(80)
      expect(fake.writes).toHaveLength(4)

      // Remaining 20ms of quiet elapses -> Enter is sent!
      await vi.advanceTimersByTimeAsync(25)
      const result = await promise
      expect(result).toEqual({ submitted: true, chunkCount: 4, timedOut: false })
      expect(fake.writes).toHaveLength(5)
      expect(fake.writes[4]).toBe('\r')
      expect(fake.writes.slice(0, 4).join('')).toBe(`\x1b[200~${body}\x1b[201~`)
      expect(fake.listenerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('honors a longer tool postPasteSubmitDelayMs (e.g. Codex PasteBurst window)', async () => {
    vi.useFakeTimers()
    try {
      const fake = createFakeTarget({ postPasteSubmitDelayMs: 300 })

      const promise = deliverBracketedPaste(fake.target, 'short prompt', {
        shortSettleMs: 50,
        echoTimeoutMs: 2000
      })

      fake.emitOutput('short prompt')
      await vi.advanceTimersByTimeAsync(250)
      expect(fake.writes).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(60)
      const result = await promise
      expect(result).toEqual({ submitted: true, chunkCount: 1, timedOut: false })
      expect(fake.writes).toEqual(['\x1b[200~short prompt\x1b[201~', '\r'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('submits on total silence timeout and marks timedOut: true', async () => {
    vi.useFakeTimers()
    try {
      const fake = createFakeTarget()

      const promise = deliverBracketedPaste(fake.target, 'silent cli', {
        shortSettleMs: 50,
        echoTimeoutMs: 500
      })

      await vi.advanceTimersByTimeAsync(499)
      expect(fake.writes).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(5)
      const result = await promise
      expect(result).toEqual({ submitted: true, chunkCount: 1, timedOut: true })
      expect(fake.writes).toEqual(['\x1b[200~silent cli\x1b[201~', '\r'])
      expect(fake.listenerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds continuous TUI output with echoTimeoutMs without reporting a silence timeout', async () => {
    vi.useFakeTimers()
    try {
      const fake = createFakeTarget()
      const promise = deliverBracketedPaste(fake.target, 'line1\nline2', {
        multilineSettleMs: 150,
        echoTimeoutMs: 400
      })

      // Emit spinner ticks every 50ms so settle keeps resetting until echoTimeoutMs.
      for (let t = 0; t < 8; t++) {
        fake.emitOutput('spinner')
        await vi.advanceTimersByTimeAsync(55)
      }

      const result = await promise
      expect(result).toEqual({ submitted: true, chunkCount: 1, timedOut: false })
      expect(fake.writes[1]).toBe('\r')
      expect(fake.listenerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts cleanly without sending Enter if the tab closes mid-paste', async () => {
    vi.useFakeTimers()
    try {
      const fake = createFakeTarget()
      const promise = deliverBracketedPaste(fake.target, 'A'.repeat(60), {
        chunkChars: 20,
        chunkPaceMs: 10,
        multilineSettleMs: 100,
        echoTimeoutMs: 1000
      })

      expect(fake.writes).toHaveLength(1)
      fake.kill()
      await vi.advanceTimersByTimeAsync(20)

      const result = await promise
      expect(result).toEqual({ submitted: false, chunkCount: 1, timedOut: false })
      expect(fake.writes).toHaveLength(1)
      expect(fake.listenerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
