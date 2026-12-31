import { describe, expect, it } from 'vitest'
import {
  CLI_FONT_SCALE_KEY,
  CLI_FONT_SCALE_STEP,
  DEFAULT_CLI_FONT_SCALE,
  DEFAULT_EDITOR_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_CLI_FONT_SCALE,
  MAX_EFFECTIVE_TERMINAL_FONT_SIZE,
  MAX_FONT_SIZE,
  MIN_CLI_FONT_SCALE,
  MIN_EFFECTIVE_TERMINAL_FONT_SIZE,
  MIN_FONT_SIZE,
  computeTerminalFontSize,
  extractToolFontScales,
  sanitizeFontScale,
  sanitizeFontSize
} from './terminalFont'

describe('terminalFont constants', () => {
  it('exposes the expected defaults and bounds', () => {
    expect(DEFAULT_EDITOR_FONT_SIZE).toBe(14)
    expect(DEFAULT_TERMINAL_FONT_SIZE).toBe(14)
    expect(MIN_FONT_SIZE).toBe(8)
    expect(MAX_FONT_SIZE).toBe(32)
    expect(DEFAULT_CLI_FONT_SCALE).toBe(100)
    expect(MIN_CLI_FONT_SCALE).toBe(50)
    expect(MAX_CLI_FONT_SCALE).toBe(200)
    expect(CLI_FONT_SCALE_STEP).toBe(5)
    expect(MIN_EFFECTIVE_TERMINAL_FONT_SIZE).toBe(8)
    expect(MAX_EFFECTIVE_TERMINAL_FONT_SIZE).toBe(40)
    expect(CLI_FONT_SCALE_KEY).toBe('terminalFontScale')
  })
})

describe('sanitizeFontSize', () => {
  it('accepts valid integer values within [8, 32]', () => {
    expect(sanitizeFontSize(8)).toBe(8)
    expect(sanitizeFontSize(14)).toBe(14)
    expect(sanitizeFontSize(20)).toBe(20)
    expect(sanitizeFontSize(32)).toBe(32)
  })

  it('rounds floats to the nearest integer within bounds', () => {
    expect(sanitizeFontSize(14.4)).toBe(14)
    expect(sanitizeFontSize(14.5)).toBe(15)
    expect(sanitizeFontSize(15.9)).toBe(16)
    expect(sanitizeFontSize(7.6)).toBe(8)
    expect(sanitizeFontSize(32.4)).toBe(32)
  })

  it('clamps negative, zero, and out-of-range finite numbers to [8, 32]', () => {
    expect(sanitizeFontSize(-10)).toBe(8)
    expect(sanitizeFontSize(0)).toBe(8)
    expect(sanitizeFontSize(7)).toBe(8)
    expect(sanitizeFontSize(33)).toBe(32)
    expect(sanitizeFontSize(200)).toBe(32)
  })

  it('falls back on NaN, Infinity, non-numbers, null, and undefined', () => {
    expect(sanitizeFontSize(Number.NaN)).toBe(14)
    expect(sanitizeFontSize(Number.POSITIVE_INFINITY)).toBe(14)
    expect(sanitizeFontSize(Number.NEGATIVE_INFINITY)).toBe(14)
    expect(sanitizeFontSize('16')).toBe(14)
    expect(sanitizeFontSize(null)).toBe(14)
    expect(sanitizeFontSize(undefined)).toBe(14)
    expect(sanitizeFontSize({})).toBe(14)
    expect(sanitizeFontSize(undefined, 18)).toBe(18)
    expect(sanitizeFontSize(Number.NaN, 100)).toBe(32)
  })
})

describe('sanitizeFontScale', () => {
  it('accepts valid integer values within [50, 200]', () => {
    expect(sanitizeFontScale(50)).toBe(50)
    expect(sanitizeFontScale(100)).toBe(100)
    expect(sanitizeFontScale(125)).toBe(125)
    expect(sanitizeFontScale(200)).toBe(200)
  })

  it('rounds floats to the nearest integer within bounds', () => {
    expect(sanitizeFontScale(94.4)).toBe(94)
    expect(sanitizeFontScale(94.6)).toBe(95)
    expect(sanitizeFontScale(115.5)).toBe(116)
  })

  it('clamps negative, zero, and out-of-range finite numbers to [50, 200]', () => {
    expect(sanitizeFontScale(-50)).toBe(50)
    expect(sanitizeFontScale(0)).toBe(50)
    expect(sanitizeFontScale(49)).toBe(50)
    expect(sanitizeFontScale(201)).toBe(200)
    expect(sanitizeFontScale(500)).toBe(200)
  })

  it('falls back on NaN, Infinity, non-numbers, null, and undefined', () => {
    expect(sanitizeFontScale(Number.NaN)).toBe(100)
    expect(sanitizeFontScale(Number.POSITIVE_INFINITY)).toBe(100)
    expect(sanitizeFontScale(Number.NEGATIVE_INFINITY)).toBe(100)
    expect(sanitizeFontScale('120')).toBe(100)
    expect(sanitizeFontScale(null)).toBe(100)
    expect(sanitizeFontScale(undefined)).toBe(100)
    expect(sanitizeFontScale(undefined, 115)).toBe(115)
    expect(sanitizeFontScale(Number.NaN, 10)).toBe(50)
  })
})

describe('computeTerminalFontSize', () => {
  it('uses 100% scale by default', () => {
    expect(computeTerminalFontSize(14)).toBe(14)
    expect(computeTerminalFontSize(16, undefined)).toBe(16)
  })

  it('rounds base * scale / 100 to the nearest integer', () => {
    expect(computeTerminalFontSize(14, 90)).toBe(13)
    expect(computeTerminalFontSize(14, 115)).toBe(16)
    expect(computeTerminalFontSize(15, 110)).toBe(17)
    expect(computeTerminalFontSize(14, 100)).toBe(14)
  })

  it('clamps effective font size to [8, 40]', () => {
    expect(computeTerminalFontSize(8, 50)).toBe(8)
    expect(computeTerminalFontSize(10, 50)).toBe(8)
    expect(computeTerminalFontSize(20, 200)).toBe(40)
    expect(computeTerminalFontSize(21, 200)).toBe(40)
    expect(computeTerminalFontSize(32, 200)).toBe(40)
  })

  it('sanitizes invalid base or scale inputs before computing', () => {
    expect(computeTerminalFontSize(Number.NaN, 115)).toBe(16)
    expect(computeTerminalFontSize(14, Number.NaN)).toBe(14)
    expect(computeTerminalFontSize(100, 100)).toBe(32)
    expect(computeTerminalFontSize(100, 200)).toBe(40)
  })
})

describe('extractToolFontScales', () => {
  it('extracts and sanitizes per-CLI scales while ignoring tools without one', () => {
    expect(extractToolFontScales(undefined)).toEqual({})
    expect(extractToolFontScales(null)).toEqual({})
    expect(
      extractToolFontScales({
        'claude-code': { proxy: '', [CLI_FONT_SCALE_KEY]: 115 },
        codex: { [CLI_FONT_SCALE_KEY]: 250 },
        qwen: { proxy: 'http://127.0.0.1:8080' },
        opencode: { [CLI_FONT_SCALE_KEY]: Number.NaN }
      })
    ).toEqual({
      'claude-code': 115,
      codex: 200,
      opencode: 100
    })
  })
})
