import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { SpillStore, isPathContained, pageText, sanitizeSpillPrefix, validatePagination } from './spill'

const root = mkdtempSync(join(tmpdir(), 'aide-spill-test-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('pageText', () => {
  it('returns the whole text untruncated when it fits within maxChars', () => {
    expect(pageText('hello world', { maxChars: 20 })).toEqual({
      text: 'hello world',
      truncated: false,
      totalChars: 11,
      offset: 0,
      nextOffset: null
    })
    expect(pageText('', { maxChars: 10 })).toEqual({
      text: '',
      truncated: false,
      totalChars: 0,
      offset: 0,
      nextOffset: null
    })
  })

  it('pages from the head with accurate offset, truncated, and nextOffset metadata', () => {
    const first = pageText('abcdefghij', { offset: 0, maxChars: 4 })
    expect(first).toEqual({
      text: 'abcd',
      truncated: true,
      totalChars: 10,
      offset: 0,
      nextOffset: 4
    })

    const second = pageText('abcdefghij', { offset: first.nextOffset!, maxChars: 4 })
    expect(second).toEqual({
      text: 'efgh',
      truncated: true,
      totalChars: 10,
      offset: 4,
      nextOffset: 8
    })

    const last = pageText('abcdefghij', { offset: second.nextOffset!, maxChars: 4 })
    expect(last).toEqual({
      text: 'ij',
      truncated: true,
      totalChars: 10,
      offset: 8,
      nextOffset: null
    })

    const pastEof = pageText('abcdefghij', { offset: 25, maxChars: 4 })
    expect(pastEof).toEqual({
      text: '',
      truncated: true,
      totalChars: 10,
      offset: 25,
      nextOffset: null
    })
  })

  it('returns the tail with exact start offset and nextOffset null when keep is tail and offset is omitted', () => {
    expect(pageText('0123456789', { maxChars: 4, keep: 'tail' })).toEqual({
      text: '6789',
      truncated: true,
      totalChars: 10,
      offset: 6,
      nextOffset: null
    })
    expect(pageText('0123', { maxChars: 10, keep: 'tail' })).toEqual({
      text: '0123',
      truncated: false,
      totalChars: 4,
      offset: 0,
      nextOffset: null
    })
    // Explicit offset overrides tail strategy and slices forward from offset.
    expect(pageText('0123456789', { offset: 0, maxChars: 4, keep: 'tail' })).toEqual({
      text: '0123',
      truncated: true,
      totalChars: 10,
      offset: 0,
      nextOffset: 4
    })
  })

  it('rejects invalid offset and maxChars arguments', () => {
    expect(() => pageText('abc', { offset: -1 })).toThrow(RangeError)
    expect(() => pageText('abc', { offset: 1.5 })).toThrow(RangeError)
    expect(() => pageText('abc', { offset: Number.NaN })).toThrow(RangeError)
    expect(() => pageText('abc', { maxChars: 0 })).toThrow(RangeError)
    expect(() => pageText('abc', { maxChars: -5 })).toThrow(RangeError)
    expect(() => pageText('abc', { maxChars: 2.5 })).toThrow(RangeError)
    expect(() => pageText('abc', { maxChars: 50, minMaxChars: 200, maxMaxChars: 5000 })).toThrow(RangeError)
    expect(() => pageText('abc', { maxChars: 6000, minMaxChars: 200, maxMaxChars: 5000 })).toThrow(RangeError)
  })
})

describe('validatePagination', () => {
  it('accepts omitted or valid integer values and rejects non-integer or out-of-range inputs', () => {
    expect(validatePagination({}, { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 })).toEqual({
      ok: true,
      offset: undefined,
      maxChars: 4000
    })
    expect(validatePagination({ offset: 0, maxChars: 200 }, { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 })).toEqual({
      ok: true,
      offset: 0,
      maxChars: 200
    })
    expect(validatePagination({ offset: -1 }, { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 }).ok).toBe(false)
    expect(validatePagination({ offset: 1.2 }, { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 }).ok).toBe(false)
    expect(validatePagination({ offset: '0' }, { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 }).ok).toBe(false)
    expect(validatePagination({ maxChars: 199 }, { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 }).ok).toBe(false)
    expect(validatePagination({ maxChars: 50_001 }, { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 }).ok).toBe(false)
    expect(validatePagination({ maxChars: '4000' }, { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 }).ok).toBe(false)
  })
})

describe('SpillStore', () => {
  it('roots project spill stores under .aide/users/<user>/mcp-spill', () => {
    const projectDir = join(root, 'proj')
    const store = SpillStore.forProject(projectDir)
    const normalized = store.rootDir.replace(/\\/g, '/')
    expect(normalized).toMatch(/\/\.aide\/users\/[^/]+\/mcp-spill$/)
  })

  it('sanitizes prefixes, enforces path containment, and writes immutable text/json files', () => {
    expect(sanitizeSpillPrefix('../etc/passwd')).toBe('etc_passwd')
    expect(sanitizeSpillPrefix('///...///')).toBe('spill')

    const spillDir = join(root, 'basic')
    const store = new SpillStore(spillDir)
    expect(isPathContained(spillDir, join(spillDir, 'file.txt'))).toBe(true)
    expect(isPathContained(spillDir, spillDir)).toBe(false)
    expect(isPathContained(spillDir, resolve(spillDir, '..', 'escape.txt'))).toBe(false)

    const txt = store.writeText('../../weird prefix!!', 'hello spill')
    expect(txt.path).toBeTruthy()
    expect(txt.persistError).toBeUndefined()
    expect(store.contains(txt.path!)).toBe(true)
    expect(readFileSync(txt.path!, 'utf8')).toBe('hello spill')

    const json = store.writeJson('report', { ok: true, count: 3 })
    expect(json.path).toMatch(/\.json$/)
    expect(JSON.parse(readFileSync(json.path!, 'utf8'))).toEqual({ ok: true, count: 3 })
  })

  it('prunes expired files beyond TTL on write', () => {
    let clock = 1_700_000_000_000
    const spillDir = join(root, 'ttl')
    const store = new SpillStore(spillDir, { ttlMs: 10_000, now: () => clock })

    const oldFile = store.writeText('old', 'expired content')
    expect(oldFile.path).toBeTruthy()
    const oldTimeSec = (clock - 20_000) / 1000
    utimesSync(oldFile.path!, oldTimeSec, oldTimeSec)

    const freshFile = store.writeText('fresh', 'still valid')
    expect(freshFile.path).toBeTruthy()
    expect(existsSync(oldFile.path!)).toBe(false)
    expect(existsSync(freshFile.path!)).toBe(true)
  })

  it('enforces maxTotalBytes by deleting oldest files first and rejecting oversized writes with persistError', () => {
    let clock = 1_700_000_000_000
    const spillDir = join(root, 'cap')
    const store = new SpillStore(spillDir, { ttlMs: 60_000, maxTotalBytes: 25, now: () => clock })

    const totalBytesInDir = (): number =>
      readdirSync(spillDir).reduce((sum, name) => sum + statSync(join(spillDir, name)).size, 0)

    const first = store.writeText('a', '1111111111') // 10 bytes
    utimesSync(first.path!, (clock - 3000) / 1000, (clock - 3000) / 1000)
    expect(totalBytesInDir()).toBeLessThanOrEqual(25)

    clock += 1000
    const second = store.writeText('b', '2222222222') // 10 bytes (total 20 <= 25)
    utimesSync(second.path!, (clock - 2000) / 1000, (clock - 2000) / 1000)
    expect(existsSync(first.path!)).toBe(true)
    expect(existsSync(second.path!)).toBe(true)
    expect(totalBytesInDir()).toBeLessThanOrEqual(25)

    clock += 1000
    const third = store.writeText('c', '3333333333') // 10 bytes (total 30 > 25 -> evicts first)
    expect(existsSync(first.path!)).toBe(false)
    expect(existsSync(second.path!)).toBe(true)
    expect(existsSync(third.path!)).toBe(true)
    expect(totalBytesInDir()).toBeLessThanOrEqual(25)

    // A single write larger than maxTotalBytes is rejected non-fatally so retained bytes never exceed the cap.
    clock += 1000
    const huge = store.writeText('d', 'x'.repeat(40))
    expect(huge.path).toBeNull()
    expect(huge.bytes).toBe(0)
    expect(huge.persistError).toContain('exceeds maximum spill capacity')
    expect(existsSync(second.path!)).toBe(true)
    expect(existsSync(third.path!)).toBe(true)
    expect(totalBytesInDir()).toBeLessThanOrEqual(25)
  })

  it('refuses redirected symlink/junction spill directories on write, contains, and cleanup', () => {
    const outsideDir = join(root, 'outside-spill-target')
    mkdirSync(outsideDir, { recursive: true })
    const bystander = join(outsideDir, 'keep-me.txt')
    writeFileSync(bystander, 'important external file', 'utf8')
    const oldSec = (Date.now() - 100_000) / 1000
    utimesSync(bystander, oldSec, oldSec)

    const linkDir = join(root, 'redirected-spill')
    symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    const store = new SpillStore(linkDir, { ttlMs: 1_000, maxTotalBytes: 10 })
    expect(store.contains(join(linkDir, 'keep-me.txt'))).toBe(false)

    const writeRes = store.writeText('test', 'small')
    expect(writeRes.path).toBeNull()
    expect(writeRes.persistError).toContain('symbolic link')

    expect(store.cleanup()).toEqual({ removed: 0, freedBytes: 0 })
    expect(existsSync(bystander)).toBe(true)
    expect(readFileSync(bystander, 'utf8')).toBe('important external file')
  })

  it('returns a non-fatal persistError instead of throwing when the spill directory cannot be created', () => {
    const blockedPath = join(root, 'not-a-dir')
    writeFileSync(blockedPath, 'occupying file', 'utf8')
    const store = new SpillStore(blockedPath)

    const result = store.writeText('fail', 'content')
    expect(result.path).toBeNull()
    expect(result.bytes).toBe(0)
    expect(typeof result.persistError).toBe('string')
    expect(result.persistError!.length).toBeGreaterThan(0)
  })
})
