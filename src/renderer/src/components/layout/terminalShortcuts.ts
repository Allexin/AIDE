import { isSameToken, type TerminalToken } from './terminalToken'

export interface CtrlHoverState {
  token: TerminalToken | null
  active: boolean
}

export interface CtrlHoverSelectionOps {
  hasSelection: () => boolean
  select: (col: number, row: number, length: number) => void
  clearSelection: () => void
  setPointerCursor: (enabled: boolean) => void
}

/**
 * Clears an active Ctrl-hover highlight without touching any manual selection.
 */
export function clearCtrlHoverState(
  state: CtrlHoverState,
  ops: Pick<CtrlHoverSelectionOps, 'clearSelection' | 'setPointerCursor'>
): void {
  if (state.active) {
    ops.clearSelection()
    state.active = false
    state.token = null
  }
  ops.setPointerCursor(false)
}

/**
 * Updates Ctrl-hover token highlighting while preserving any existing manual selection.
 * If a selection exists that was not created by Ctrl-hover (hasSelection() && !state.active),
 * pressing Control or moving the pointer while holding Control leaves that selection intact
 * so copy shortcuts (Ctrl+C, Ctrl+Insert, Ctrl+Shift+C) copy the user's selection.
 */
export function applyCtrlHoverToken(
  state: CtrlHoverState,
  nextToken: TerminalToken | null,
  ops: CtrlHoverSelectionOps
): void {
  if (!state.active && ops.hasSelection()) {
    ops.setPointerCursor(false)
    return
  }

  if (nextToken) {
    if (!state.active || !isSameToken(state.token, nextToken)) {
      ops.select(nextToken.col, nextToken.row, nextToken.length)
      state.token = nextToken
      state.active = true
    }
    ops.setPointerCursor(true)
  } else {
    clearCtrlHoverState(state, ops)
  }
}

export interface TerminalKeyEventLike {
  type: string
  code: string
  key: string
  keyCode: number
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
}

export interface TerminalShortcutContext {
  isPlainShell: boolean
  hasSelection: boolean
  isLocked: boolean
}

export type TerminalShortcutAction =
  | 'copy'
  | 'paste'
  | 'send-interrupt'
  | 'suppress'
  | 'passthrough'

export interface TerminalShortcutDecision {
  action: TerminalShortcutAction
  /** Return value for xterm's attachCustomKeyEventHandler (true = let xterm process, false = block xterm). */
  allowXterm: boolean
  /** Whether to call e.preventDefault() so Chromium does not trigger native copy/paste on xterm's textarea. */
  preventDefault: boolean
}

const PASSTHROUGH: TerminalShortcutDecision = {
  action: 'passthrough',
  allowXterm: true,
  preventDefault: false
}

const SUPPRESS: TerminalShortcutDecision = {
  action: 'suppress',
  allowXterm: false,
  preventDefault: true
}

function handledOnKeyDown(
  eventType: string,
  action: Exclude<TerminalShortcutAction, 'passthrough'>
): TerminalShortcutDecision {
  if (eventType !== 'keydown') return SUPPRESS
  return {
    action,
    allowXterm: false,
    preventDefault: true
  }
}

/**
 * Classifies keyboard events for xterm.js's attachCustomKeyEventHandler.
 * Uses physical e.code for letter shortcuts so they work identically across keyboard layouts.
 */
export function classifyTerminalShortcut(
  event: TerminalKeyEventLike,
  context: TerminalShortcutContext
): TerminalShortcutDecision {
  const { ctrlKey: ctrl, shiftKey: shift, altKey: alt, metaKey: meta, code, key, keyCode, type } = event
  if (alt || meta) return PASSTHROUGH

  const isInsert = code === 'Insert' || key === 'Insert'

  // Ctrl+C: copy selection; without selection, pass SIGINT in plain-shell (unless locked) or suppress in AI CLIs.
  // Checked before Ctrl+Break so legacy keypress events for Ctrl+C with keyCode === 3 never trigger send-interrupt.
  if (ctrl && !shift && code === 'KeyC') {
    if (context.hasSelection) {
      return handledOnKeyDown(type, 'copy')
    }
    if (context.isPlainShell && !context.isLocked) {
      return PASSTHROUGH
    }
    return SUPPRESS
  }

  // Ctrl+Insert: copy selection when present, otherwise suppress.
  if (ctrl && !shift && isInsert) {
    return handledOnKeyDown(type, context.hasSelection ? 'copy' : 'suppress')
  }

  // Ctrl+Shift+C: copy selection when present, otherwise suppress.
  if (ctrl && shift && code === 'KeyC') {
    return handledOnKeyDown(type, context.hasSelection ? 'copy' : 'suppress')
  }

  // Ctrl+V: unified paste (text or clipboard image in AI CLIs) unless locked.
  if (ctrl && !shift && code === 'KeyV') {
    return handledOnKeyDown(type, context.isLocked ? 'suppress' : 'paste')
  }

  // Shift+Insert: unified paste (text or clipboard image in AI CLIs) unless locked.
  if (!ctrl && shift && isInsert) {
    return handledOnKeyDown(type, context.isLocked ? 'suppress' : 'paste')
  }

  // Ctrl+Shift+V: unified paste (text or clipboard image in AI CLIs) unless locked.
  if (ctrl && shift && code === 'KeyV') {
    return handledOnKeyDown(type, context.isLocked ? 'suppress' : 'paste')
  }

  // Ctrl+Break: explicit \x03 interrupt in any unlocked terminal tab.
  if (ctrl && !shift && (key === 'Cancel' || keyCode === 3 || code === 'Pause')) {
    return handledOnKeyDown(type, context.isLocked ? 'suppress' : 'send-interrupt')
  }

  return PASSTHROUGH
}
