// Helpers for tracking and stripping DEC private mouse modes from PTY output.
// Stripping mouse modes from xterm keeps normal text selection working while
// tracking them lets the wheel handler forward scroll reports to alternate-screen TUIs.

const SGR_MOUSE_EVENT_RE = /^\x1b\[<(\d+);(\d+);(\d+)([mM])$/
const X10_MOUSE_EVENT_RE = /^\x1b\[M[\x00-\xff]{3}$/

const MOUSE_PRIVATE_MODES = new Set(['9', '1000', '1001', '1002', '1003', '1005', '1006', '1015', '1016'])

// Fast-path test: non-global regex that only matches DEC private mode sequences
// containing at least one mouse mode (9, 1000..1003, 1005..1006, 1015..1016).
// Avoids regex replacement and string allocations on non-mouse frames such as
// synchronized output (\x1b[?2026h/\x1b[?2026l) and cursor visibility (\x1b[?25l/\x1b[?25h).
const HAS_MOUSE_PRIVATE_MODE_RE = /\x1b\[\?(?:[0-9;]*;)?(?:9|100[0-356]|101[56])(?:;[0-9;]*)?[hl]/

export interface MouseTrackingState {
  enabled: boolean
  sgr: boolean
}

export function isMouseReportEvent(data: string): boolean {
  return SGR_MOUSE_EVENT_RE.test(data) || X10_MOUSE_EVENT_RE.test(data)
}

export function hasMousePrivateMode(data: string): boolean {
  if (!data.includes('\x1b[?')) return false
  return HAS_MOUSE_PRIVATE_MODE_RE.test(data)
}

export function stripMouseModeControlSequences(data: string): string {
  if (!hasMousePrivateMode(data)) return data
  // Drop DEC private mouse mode toggles so xterm keeps normal text selection.
  return data.replace(/\x1b\[\?([0-9;]+)([hl])/g, (_full, modes: string, action: string) => {
    const kept = modes
      .split(';')
      .filter((m) => m.length > 0 && !MOUSE_PRIVATE_MODES.has(m))

    if (kept.length === 0) return ''
    return `\x1b[?${kept.join(';')}${action}`
  })
}

export function updateMouseTrackingFromData(data: string, state: MouseTrackingState): void {
  if (!hasMousePrivateMode(data)) return
  const re = /\x1b\[\?([0-9;]+)([hl])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(data)) !== null) {
    const on = m[2] === 'h'
    for (const mode of m[1].split(';')) {
      if (mode === '1000' || mode === '1002' || mode === '1003') state.enabled = on
      else if (mode === '1006') state.sgr = on
    }
  }
}

export function buildWheelReport(state: MouseTrackingState, up: boolean, col: number, row: number): string {
  const btn = up ? 64 : 65
  if (state.sgr) {
    return `\x1b[<${btn};${col};${row}M`
  }
  // X10 encoding fallback (button + coordinates offset by 32)
  return `\x1b[M${String.fromCharCode(32 + btn)}${String.fromCharCode(32 + col)}${String.fromCharCode(32 + row)}`
}
