import { describe, expect, it } from 'vitest'
import { shouldMountDiffEditor, shouldMountMonaco } from './monacoActivation'

describe('shouldMountMonaco', () => {
  it('stays unmounted when no file is loaded or while viewing binary/media files', () => {
    expect(
      shouldMountMonaco({
        hasTextContent: false,
        isShowingBinary: false,
        diffMode: false,
        alreadyActivated: false
      })
    ).toBe(false)

    expect(
      shouldMountMonaco({
        hasTextContent: false,
        isShowingBinary: true,
        diffMode: false,
        alreadyActivated: false
      })
    ).toBe(false)
  })

  it('stays unmounted when Markdown or SVG is opened in rendered preview mode', () => {
    expect(
      shouldMountMonaco({
        hasTextContent: true,
        isShowingBinary: true,
        diffMode: false,
        alreadyActivated: false
      })
    ).toBe(false)
  })

  it('mounts when a regular code/text file opens or Markdown/SVG switches to code or diff mode', () => {
    expect(
      shouldMountMonaco({
        hasTextContent: true,
        isShowingBinary: false,
        diffMode: false,
        alreadyActivated: false
      })
    ).toBe(true)

    expect(
      shouldMountMonaco({
        hasTextContent: true,
        isShowingBinary: true,
        diffMode: true,
        alreadyActivated: false
      })
    ).toBe(true)
  })

  it('stays latched once activated even when switching back to a binary or Markdown preview', () => {
    expect(
      shouldMountMonaco({
        hasTextContent: false,
        isShowingBinary: true,
        diffMode: false,
        alreadyActivated: true
      })
    ).toBe(true)
  })
})

describe('shouldMountDiffEditor', () => {
  it('defers DiffEditor until diffMode is entered, then stays latched', () => {
    expect(shouldMountDiffEditor(false, false)).toBe(false)
    expect(shouldMountDiffEditor(true, false)).toBe(true)
    expect(shouldMountDiffEditor(false, true)).toBe(true)
  })
})
