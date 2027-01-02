import { describe, it, expect } from 'vitest'
import {
  applyCtrlHoverToken,
  classifyTerminalShortcut,
  clearCtrlHoverState,
  type CtrlHoverSelectionOps,
  type CtrlHoverState,
  type TerminalKeyEventLike,
  type TerminalShortcutContext
} from './terminalShortcuts'
import type { TerminalToken } from './terminalToken'

function makeEvent(overrides: Partial<TerminalKeyEventLike> = {}): TerminalKeyEventLike {
  return {
    type: 'keydown',
    code: '',
    key: '',
    keyCode: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...overrides
  }
}

function makeCtx(overrides: Partial<TerminalShortcutContext> = {}): TerminalShortcutContext {
  return {
    isPlainShell: false,
    hasSelection: false,
    isLocked: false,
    ...overrides
  }
}

describe('classifyTerminalShortcut', () => {
  describe('Ctrl+C', () => {
    const latinCtrlC = makeEvent({ ctrlKey: true, code: 'KeyC', key: 'c', keyCode: 67 })
    const cyrillicCtrlC = makeEvent({ ctrlKey: true, code: 'KeyC', key: 'с', keyCode: 67 })

    it('copies selection in AI CLI and plain-shell regardless of lock state', () => {
      for (const ev of [latinCtrlC, cyrillicCtrlC]) {
        for (const isPlainShell of [false, true]) {
          for (const isLocked of [false, true]) {
            expect(
              classifyTerminalShortcut(ev, makeCtx({ isPlainShell, hasSelection: true, isLocked }))
            ).toEqual({
              action: 'copy',
              allowXterm: false,
              preventDefault: true
            })
          }
        }
      }
    })

    it('suppresses Ctrl+C without selection in AI CLI tabs (protects from exit)', () => {
      for (const ev of [latinCtrlC, cyrillicCtrlC]) {
        for (const isLocked of [false, true]) {
          expect(
            classifyTerminalShortcut(ev, makeCtx({ isPlainShell: false, hasSelection: false, isLocked }))
          ).toEqual({
            action: 'suppress',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })

    it('passes Ctrl+C through in unlocked plain-shell without selection (sends SIGINT)', () => {
      for (const ev of [latinCtrlC, cyrillicCtrlC]) {
        expect(
          classifyTerminalShortcut(ev, makeCtx({ isPlainShell: true, hasSelection: false, isLocked: false }))
        ).toEqual({
          action: 'passthrough',
          allowXterm: true,
          preventDefault: false
        })
      }
    })

    it('suppresses Ctrl+C without selection in locked plain-shell', () => {
      expect(
        classifyTerminalShortcut(latinCtrlC, makeCtx({ isPlainShell: true, hasSelection: false, isLocked: true }))
      ).toEqual({
        action: 'suppress',
        allowXterm: false,
        preventDefault: true
      })
    })

    it('never misclassifies Ctrl+C keypress with legacy keyCode 3 as Ctrl+Break', () => {
      const legacyKeyPress = makeEvent({
        type: 'keypress',
        ctrlKey: true,
        code: 'KeyC',
        key: 'c',
        keyCode: 3
      })
      expect(
        classifyTerminalShortcut(legacyKeyPress, makeCtx({ isPlainShell: false, hasSelection: false }))
      ).toEqual({
        action: 'suppress',
        allowXterm: false,
        preventDefault: true
      })
      expect(
        classifyTerminalShortcut(legacyKeyPress, makeCtx({ isPlainShell: true, hasSelection: false }))
      ).toEqual({
        action: 'passthrough',
        allowXterm: true,
        preventDefault: false
      })
    })
  })

  describe('Ctrl+Break', () => {
    const variants: TerminalKeyEventLike[] = [
      makeEvent({ ctrlKey: true, key: 'Cancel', keyCode: 3, code: 'Pause' }),
      makeEvent({ ctrlKey: true, key: 'Cancel', keyCode: 0, code: '' }),
      makeEvent({ ctrlKey: true, key: '', keyCode: 3, code: '' }),
      makeEvent({ ctrlKey: true, key: 'Pause', keyCode: 19, code: 'Pause' })
    ]

    it('sends interrupt in unlocked AI CLI and plain-shell tabs', () => {
      for (const ev of variants) {
        for (const isPlainShell of [false, true]) {
          expect(
            classifyTerminalShortcut(ev, makeCtx({ isPlainShell, isLocked: false }))
          ).toEqual({
            action: 'send-interrupt',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })

    it('suppresses Ctrl+Break in locked tabs', () => {
      for (const ev of variants) {
        for (const isPlainShell of [false, true]) {
          expect(
            classifyTerminalShortcut(ev, makeCtx({ isPlainShell, isLocked: true }))
          ).toEqual({
            action: 'suppress',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })
  })

  describe('Ctrl+V', () => {
    const latinCtrlV = makeEvent({ ctrlKey: true, code: 'KeyV', key: 'v', keyCode: 86 })
    const cyrillicCtrlV = makeEvent({ ctrlKey: true, code: 'KeyV', key: 'м', keyCode: 86 })

    it('triggers unified paste when unlocked on Latin and non-Latin layouts', () => {
      for (const ev of [latinCtrlV, cyrillicCtrlV]) {
        for (const isPlainShell of [false, true]) {
          expect(
            classifyTerminalShortcut(ev, makeCtx({ isPlainShell, isLocked: false }))
          ).toEqual({
            action: 'paste',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })

    it('suppresses Ctrl+V when locked', () => {
      for (const ev of [latinCtrlV, cyrillicCtrlV]) {
        expect(
          classifyTerminalShortcut(ev, makeCtx({ isLocked: true }))
        ).toEqual({
          action: 'suppress',
          allowXterm: false,
          preventDefault: true
        })
      }
    })
  })

  describe('Shift+Insert and Ctrl+Shift+V', () => {
    const pasteAliasEvents: TerminalKeyEventLike[] = [
      makeEvent({ shiftKey: true, code: 'Insert', key: 'Insert', keyCode: 45 }),
      makeEvent({ shiftKey: true, code: 'Numpad0', key: 'Insert', keyCode: 45 }),
      makeEvent({ ctrlKey: true, shiftKey: true, code: 'KeyV', key: 'V', keyCode: 86 }),
      makeEvent({ ctrlKey: true, shiftKey: true, code: 'KeyV', key: 'М', keyCode: 86 })
    ]

    it('triggers unified paste when unlocked in AI CLI and plain-shell tabs', () => {
      for (const ev of pasteAliasEvents) {
        for (const isPlainShell of [false, true]) {
          expect(
            classifyTerminalShortcut(ev, makeCtx({ isPlainShell, isLocked: false }))
          ).toEqual({
            action: 'paste',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })

    it('suppresses when locked', () => {
      for (const ev of pasteAliasEvents) {
        for (const isPlainShell of [false, true]) {
          expect(
            classifyTerminalShortcut(ev, makeCtx({ isPlainShell, isLocked: true }))
          ).toEqual({
            action: 'suppress',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })
  })

  describe('Ctrl+Insert and Ctrl+Shift+C', () => {
    const copyAliasEvents: TerminalKeyEventLike[] = [
      makeEvent({ ctrlKey: true, code: 'Insert', key: 'Insert', keyCode: 45 }),
      makeEvent({ ctrlKey: true, code: 'Numpad0', key: 'Insert', keyCode: 45 }),
      makeEvent({ ctrlKey: true, shiftKey: true, code: 'KeyC', key: 'C', keyCode: 67 }),
      makeEvent({ ctrlKey: true, shiftKey: true, code: 'KeyC', key: 'С', keyCode: 67 })
    ]

    it('copies when selection is present, including in locked tabs', () => {
      for (const ev of copyAliasEvents) {
        for (const isLocked of [false, true]) {
          expect(
            classifyTerminalShortcut(ev, makeCtx({ hasSelection: true, isLocked }))
          ).toEqual({
            action: 'copy',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })

    it('suppresses when there is no selection', () => {
      for (const ev of copyAliasEvents) {
        for (const isLocked of [false, true]) {
          expect(
            classifyTerminalShortcut(ev, makeCtx({ hasSelection: false, isLocked }))
          ).toEqual({
            action: 'suppress',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })
  })

  describe('keypress and keyup deduplication', () => {
    it('suppresses without repeating action on keypress and keyup for handled shortcuts', () => {
      const handled: Array<{ event: Partial<TerminalKeyEventLike>; ctx?: Partial<TerminalShortcutContext> }> = [
        { event: { ctrlKey: true, code: 'KeyC', key: 'c', keyCode: 67 }, ctx: { hasSelection: true } },
        { event: { ctrlKey: true, code: 'KeyV', key: 'v', keyCode: 86 } },
        { event: { shiftKey: true, code: 'Insert', key: 'Insert', keyCode: 45 } },
        { event: { ctrlKey: true, shiftKey: true, code: 'KeyV', key: 'V', keyCode: 86 } },
        { event: { ctrlKey: true, code: 'Insert', key: 'Insert', keyCode: 45 }, ctx: { hasSelection: true } },
        { event: { ctrlKey: true, shiftKey: true, code: 'KeyC', key: 'C', keyCode: 67 }, ctx: { hasSelection: true } },
        { event: { ctrlKey: true, code: 'Pause', key: 'Cancel', keyCode: 3 } }
      ]

      for (const { event, ctx } of handled) {
        for (const type of ['keypress', 'keyup']) {
          expect(
            classifyTerminalShortcut(makeEvent({ ...event, type }), makeCtx(ctx))
          ).toEqual({
            action: 'suppress',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    })
  })

  describe('non-matching keys', () => {
    it('passes through unrelated keys and extra modifier combinations', () => {
      const passthroughEvents: TerminalKeyEventLike[] = [
        makeEvent({ ctrlKey: true, code: 'KeyA', key: 'a', keyCode: 65 }),
        makeEvent({ code: 'Escape', key: 'Escape', keyCode: 27 }),
        makeEvent({ code: 'KeyC', key: 'c', keyCode: 67 }),
        makeEvent({ code: 'KeyV', key: 'v', keyCode: 86 }),
        makeEvent({ code: 'Insert', key: 'Insert', keyCode: 45 }),
        makeEvent({ code: 'Pause', key: 'Pause', keyCode: 19 }),
        makeEvent({ altKey: true, code: 'KeyC', key: 'c', keyCode: 67 }),
        makeEvent({ metaKey: true, code: 'KeyC', key: 'c', keyCode: 67 }),
        // AltGr on European layouts sets both ctrlKey and altKey
        makeEvent({ ctrlKey: true, altKey: true, code: 'KeyC', key: 'ć', keyCode: 67 }),
        makeEvent({ ctrlKey: true, altKey: true, code: 'KeyV', key: 'v', keyCode: 86 }),
        makeEvent({ ctrlKey: true, shiftKey: true, code: 'Insert', key: 'Insert', keyCode: 45 }),
        makeEvent({ ctrlKey: true, shiftKey: true, code: 'Pause', key: 'Pause', keyCode: 19 })
      ]

      for (const ev of passthroughEvents) {
        expect(classifyTerminalShortcut(ev, makeCtx({ hasSelection: true }))).toEqual({
          action: 'passthrough',
          allowXterm: true,
          preventDefault: false
        })
      }
    })
  })
})

describe('Ctrl-hover interaction with manual selection and copy shortcuts', () => {
  interface MockSelectionHarness {
    state: CtrlHoverState
    ops: CtrlHoverSelectionOps
    getSelectedText: () => string
    isPointerCursor: () => boolean
    selectCalls: Array<{ col: number; row: number; length: number }>
    clearCalls: number
  }

  function createHarness(initialSelection: string): MockSelectionHarness {
    let selectedText = initialSelection
    let pointerCursor = false
    const selectCalls: Array<{ col: number; row: number; length: number }> = []
    let clearCalls = 0
    const state: CtrlHoverState = { token: null, active: false }

    const ops: CtrlHoverSelectionOps = {
      hasSelection: () => selectedText.length > 0,
      select: (col, row, length) => {
        selectCalls.push({ col, row, length })
        selectedText = `token@${row}:${col}:${length}`
      },
      clearSelection: () => {
        clearCalls += 1
        selectedText = ''
      },
      setPointerCursor: (enabled) => {
        pointerCursor = enabled
      }
    }

    return {
      state,
      ops,
      getSelectedText: () => selectedText,
      isPointerCursor: () => pointerCursor,
      selectCalls,
      get clearCalls() {
        return clearCalls
      }
    }
  }

  const hoveredUrl: TerminalToken = {
    text: 'https://example.com/docs',
    col: 4,
    row: 2,
    length: 24
  }

  const copyShortcuts: Array<{ label: string; event: TerminalKeyEventLike }> = [
    { label: 'Ctrl+C', event: makeEvent({ ctrlKey: true, code: 'KeyC', key: 'c', keyCode: 67 }) },
    { label: 'Ctrl+Insert', event: makeEvent({ ctrlKey: true, code: 'Insert', key: 'Insert', keyCode: 45 }) },
    { label: 'Ctrl+Shift+C', event: makeEvent({ ctrlKey: true, shiftKey: true, code: 'KeyC', key: 'C', keyCode: 67 }) }
  ]

  it('preserves manual selection when Control is pressed over whitespace before copy shortcuts', () => {
    for (const { event } of copyShortcuts) {
      for (const isPlainShell of [false, true]) {
        for (const isLocked of [false, true]) {
          const h = createHarness('manual output')
          // User presses Control while pointer is over whitespace inside the terminal.
          applyCtrlHoverToken(h.state, null, h.ops)

          expect(h.ops.hasSelection()).toBe(true)
          expect(h.getSelectedText()).toBe('manual output')
          expect(h.clearCalls).toBe(0)
          expect(h.state.active).toBe(false)
          expect(h.isPointerCursor()).toBe(false)

          // Next keydown is the copy shortcut: must still classify as copy, never SIGINT or suppress.
          expect(
            classifyTerminalShortcut(event, {
              isPlainShell,
              hasSelection: h.ops.hasSelection(),
              isLocked
            })
          ).toEqual({
            action: 'copy',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    }
  })

  it('preserves manual selection when Control is pressed over a hoverable token before copy shortcuts', () => {
    for (const { event } of copyShortcuts) {
      for (const isPlainShell of [false, true]) {
        for (const isLocked of [false, true]) {
          const h = createHarness('manual output')
          // User presses Control (and optionally nudges mouse) while pointer rests on a URL.
          applyCtrlHoverToken(h.state, hoveredUrl, h.ops)

          expect(h.ops.hasSelection()).toBe(true)
          expect(h.getSelectedText()).toBe('manual output')
          expect(h.selectCalls).toHaveLength(0)
          expect(h.state.active).toBe(false)
          expect(h.isPointerCursor()).toBe(false)

          expect(
            classifyTerminalShortcut(event, {
              isPlainShell,
              hasSelection: h.ops.hasSelection(),
              isLocked
            })
          ).toEqual({
            action: 'copy',
            allowXterm: false,
            preventDefault: true
          })
        }
      }
    }
  })

  it('keeps manual selection intact when Control is pressed and released without copying', () => {
    const h = createHarness('manual output')
    applyCtrlHoverToken(h.state, hoveredUrl, h.ops)
    clearCtrlHoverState(h.state, h.ops)

    expect(h.getSelectedText()).toBe('manual output')
    expect(h.clearCalls).toBe(0)
    expect(h.selectCalls).toHaveLength(0)
  })

  it('still highlights hovered tokens and clears hover highlight when no manual selection exists', () => {
    const h = createHarness('')
    applyCtrlHoverToken(h.state, hoveredUrl, h.ops)

    expect(h.state.active).toBe(true)
    expect(h.state.token).toEqual(hoveredUrl)
    expect(h.selectCalls).toEqual([{ col: 4, row: 2, length: 24 }])
    expect(h.isPointerCursor()).toBe(true)

    // Moving to whitespace while holding Control clears the hover highlight.
    applyCtrlHoverToken(h.state, null, h.ops)
    expect(h.state.active).toBe(false)
    expect(h.state.token).toBeNull()
    expect(h.ops.hasSelection()).toBe(false)
    expect(h.clearCalls).toBe(1)
    expect(h.isPointerCursor()).toBe(false)
  })
})
