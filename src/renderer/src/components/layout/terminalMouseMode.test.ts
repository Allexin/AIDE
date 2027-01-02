import { describe, expect, it, vi } from 'vitest'
import {
  buildWheelReport,
  hasMousePrivateMode,
  isMouseReportEvent,
  stripMouseModeControlSequences,
  updateMouseTrackingFromData,
  type MouseTrackingState
} from './terminalMouseMode'

describe('hasMousePrivateMode', () => {
  it('returns false for plain text, truecolor ANSI, OpenCode sync frames, and non-mouse DEC private modes', () => {
    expect(hasMousePrivateMode('hello world\r\n')).toBe(false)
    expect(hasMousePrivateMode('\x1b[38;2;255;128;0mtruecolor\x1b[0m')).toBe(false)
    expect(hasMousePrivateMode('\x1b[?2026h\x1b[?25lframe body\x1b[?25h\x1b[?2026l')).toBe(false)
    expect(hasMousePrivateMode('\x1b[?1004h\x1b[?2004h\x1b[?1049h')).toBe(false)
    // Numeric near-misses that share digits with mouse modes (9, 1000..1003, 1005..1006, 1015..1016)
    expect(hasMousePrivateMode('\x1b[?19h\x1b[?90h\x1b[?900l\x1b[?1004h\x1b[?1009h\x1b[?1010h\x1b[?1017l')).toBe(false)
  })

  it('returns true for all mouse private modes standalone and in mixed sequences', () => {
    for (const mode of ['9', '1000', '1001', '1002', '1003', '1005', '1006', '1015', '1016']) {
      expect(hasMousePrivateMode(`\x1b[?${mode}h`)).toBe(true)
      expect(hasMousePrivateMode(`\x1b[?${mode}l`)).toBe(true)
    }
    expect(hasMousePrivateMode('\x1b[?25;1000h')).toBe(true)
    expect(hasMousePrivateMode('\x1b[?1006;2026l')).toBe(true)
    expect(hasMousePrivateMode('\x1b[?25;1002;2004h')).toBe(true)
  })
})

describe('stripMouseModeControlSequences', () => {
  it('fast-paths without calling String.prototype.replace when no mouse private mode is present', () => {
    const replaceSpy = vi.spyOn(String.prototype, 'replace')
    try {
      const syncFrame = '\x1b[?2026h\x1b[?25l\x1b[1;1H\x1b[38;2;100;200;50mOpenCode\x1b[0m\x1b[?25h\x1b[?2026l'
      const plain = 'ordinary output line\r\n'

      expect(stripMouseModeControlSequences(syncFrame)).toBe(syncFrame)
      expect(stripMouseModeControlSequences(plain)).toBe(plain)
      expect(replaceSpy).not.toHaveBeenCalled()
    } finally {
      replaceSpy.mockRestore()
    }
  })

  it('strips standalone mouse private mode toggles completely', () => {
    expect(stripMouseModeControlSequences('\x1b[?1000h\x1b[?1006hhello\x1b[?1000l\x1b[?1006l')).toBe('hello')
    expect(stripMouseModeControlSequences('\x1b[?1000;1002;1006h')).toBe('')
    expect(stripMouseModeControlSequences('a\x1b[?9h\x1b[?1015h\x1b[?1016lb')).toBe('ab')
  })

  it('preserves non-mouse modes inside mixed sequences and untouched sibling sequences', () => {
    expect(stripMouseModeControlSequences('\x1b[?25;1000h')).toBe('\x1b[?25h')
    expect(stripMouseModeControlSequences('\x1b[?2026;1000;25;1006l')).toBe('\x1b[?2026;25l')
    expect(
      stripMouseModeControlSequences('\x1b[?2026h\x1b[?25l\x1b[?1000;1006hbody\x1b[?25h\x1b[?2026l')
    ).toBe('\x1b[?2026h\x1b[?25lbody\x1b[?25h\x1b[?2026l')
  })
})

describe('updateMouseTrackingFromData', () => {
  it('leaves state untouched for chunks without mouse private modes', () => {
    const state: MouseTrackingState = { enabled: false, sgr: false }
    updateMouseTrackingFromData('\x1b[?2026h\x1b[?25lhello\x1b[?2026l', state)
    expect(state).toEqual({ enabled: false, sgr: false })
  })

  it('tracks mouse enable/disable and SGR encoding across standalone and mixed sequences', () => {
    const state: MouseTrackingState = { enabled: false, sgr: false }

    updateMouseTrackingFromData('\x1b[?25;1000;1006h', state)
    expect(state).toEqual({ enabled: true, sgr: true })

    updateMouseTrackingFromData('\x1b[?1006l', state)
    expect(state).toEqual({ enabled: true, sgr: false })

    updateMouseTrackingFromData('\x1b[?1000l', state)
    expect(state).toEqual({ enabled: false, sgr: false })

    updateMouseTrackingFromData('\x1b[?1003h', state)
    expect(state).toEqual({ enabled: true, sgr: false })
  })
})

describe('isMouseReportEvent and buildWheelReport', () => {
  it('recognizes SGR and X10 mouse reports and encodes wheel events', () => {
    expect(isMouseReportEvent('\x1b[<64;10;5M')).toBe(true)
    expect(isMouseReportEvent('\x1b[<0;1;1m')).toBe(true)
    expect(isMouseReportEvent('\x1b[M !#')).toBe(true)
    expect(isMouseReportEvent('normal text')).toBe(false)

    expect(buildWheelReport({ enabled: true, sgr: true }, true, 10, 5)).toBe('\x1b[<64;10;5M')
    expect(buildWheelReport({ enabled: true, sgr: true }, false, 10, 5)).toBe('\x1b[<65;10;5M')
    expect(buildWheelReport({ enabled: true, sgr: false }, true, 1, 1)).toBe(
      `\x1b[M${String.fromCharCode(96)}!!`
    )
  })
})
