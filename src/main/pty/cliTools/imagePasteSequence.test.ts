import { describe, expect, it } from 'vitest'
import { DEFAULT_IMAGE_PASTE_SEQUENCE, resolveImagePasteSequence } from './types'
import { getRegisteredTools, getToolById } from './registry'
import { claudeCodeTool } from './claudeCode'
import { qwenCodeTool } from './qwenCode'
import { plainShellTool } from './plainShell'

const PLATFORMS: readonly NodeJS.Platform[] = ['win32', 'linux', 'darwin']

describe('resolveImagePasteSequence', () => {
  it('returns null for missing tool (null or undefined)', () => {
    for (const platform of PLATFORMS) {
      expect(resolveImagePasteSequence(null, platform)).toBeNull()
      expect(resolveImagePasteSequence(undefined, platform)).toBeNull()
    }
  })

  it('returns null for plain-shell across all platforms', () => {
    for (const platform of PLATFORMS) {
      expect(plainShellTool.imagePasteSequence?.(platform)).toBeNull()
      expect(resolveImagePasteSequence(plainShellTool, platform)).toBeNull()
      expect(
        resolveImagePasteSequence(
          { id: 'plain-shell', imagePasteSequence: () => '\x16' },
          platform
        )
      ).toBeNull()
    }
  })

  it('returns Alt+V on win32 and Ctrl+V on linux/darwin for claude-code and qwen-code', () => {
    for (const tool of [claudeCodeTool, qwenCodeTool]) {
      expect(resolveImagePasteSequence(tool, 'win32')).toBe('\x1bv')
      expect(resolveImagePasteSequence(tool, 'linux')).toBe('\x16')
      expect(resolveImagePasteSequence(tool, 'darwin')).toBe('\x16')
      expect(tool.imagePasteSequence?.('win32')).toBe('\x1bv')
      expect(tool.imagePasteSequence?.('linux')).toBe('\x16')
      expect(tool.imagePasteSequence?.('darwin')).toBe('\x16')
      // Omitting platform uses process.platform
      const expectedCurrent = process.platform === 'win32' ? '\x1bv' : '\x16'
      expect(tool.imagePasteSequence?.()).toBe(expectedCurrent)
      expect(resolveImagePasteSequence(tool)).toBe(expectedCurrent)
    }
  })

  it('resolves expected sequences for every registered AI CLI tool across win32, linux, and darwin', () => {
    const expectedByToolId: Record<string, Record<'win32' | 'linux' | 'darwin', string>> = {
      'claude-code': { win32: '\x1bv', linux: '\x16', darwin: '\x16' },
      'qwen-code': { win32: '\x1bv', linux: '\x16', darwin: '\x16' },
      antigravity: { win32: '\x16', linux: '\x16', darwin: '\x16' },
      codex: { win32: '\x16', linux: '\x16', darwin: '\x16' },
      'open-code': { win32: '\x16', linux: '\x16', darwin: '\x16' },
      'cursor-agent': { win32: '\x16', linux: '\x16', darwin: '\x16' },
      devin: { win32: '\x16', linux: '\x16', darwin: '\x16' }
    }

    const registered = getRegisteredTools()
    expect(registered.map((t) => t.id).sort()).toEqual(Object.keys(expectedByToolId).sort())

    for (const tool of registered) {
      const expected = expectedByToolId[tool.id]
      expect(resolveImagePasteSequence(tool, 'win32')).toBe(expected.win32)
      expect(resolveImagePasteSequence(tool, 'linux')).toBe(expected.linux)
      expect(resolveImagePasteSequence(tool, 'darwin')).toBe(expected.darwin)
    }

    expect(getToolById('plain-shell')).toBe(plainShellTool)
    expect(resolveImagePasteSequence(getToolById('plain-shell'), 'win32')).toBeNull()
  })

  it('defaults to DEFAULT_IMAGE_PASTE_SEQUENCE when imagePasteSequence is omitted and honors custom overrides', () => {
    expect(DEFAULT_IMAGE_PASTE_SEQUENCE).toBe('\x16')
    expect(resolveImagePasteSequence({ id: 'custom-cli' }, 'win32')).toBe('\x16')
    expect(resolveImagePasteSequence({ id: 'custom-cli' }, 'linux')).toBe('\x16')
    expect(
      resolveImagePasteSequence({ id: 'custom-null', imagePasteSequence: () => null }, 'win32')
    ).toBeNull()
    expect(
      resolveImagePasteSequence(
        { id: 'custom-seq', imagePasteSequence: (p) => (p === 'darwin' ? '\x1bp' : '\x16') },
        'darwin'
      )
    ).toBe('\x1bp')
  })
})
