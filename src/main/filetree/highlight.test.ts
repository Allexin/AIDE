import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { BrowserWindow } from 'electron'
import { FileTreeHighlightService, resolveHighlightPaths } from './highlight'
import { buildPipelineTools } from '../pipeline/mcp/tools'
import { McpServer } from '../pipeline/mcp/protocol'

vi.mock('../diagnostics', () => ({ logEvent: vi.fn() }))

function makeWindow(destroyed = false): { win: BrowserWindow; sent: Array<{ channel: string; payload: unknown }> } {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const win = {
    isDestroyed: () => destroyed,
    webContents: {
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload })
      }
    }
  } as unknown as BrowserWindow
  return { win, sent }
}

describe('resolveHighlightPaths', () => {
  let root = ''
  let outside = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aide-hl-proj-'))
    outside = mkdtempSync(join(tmpdir(), 'aide-hl-out-'))
    mkdirSync(join(root, 'src', 'sub'), { recursive: true })
    mkdirSync(join(root, 'docs'), { recursive: true })
    mkdirSync(join(root, '.hidden'), { recursive: true })
    writeFileSync(join(root, 'README.md'), 'hi')
    writeFileSync(join(root, '.env'), 'SECRET=1')
    writeFileSync(join(root, '.hidden', 'a.txt'), 'secret')
    writeFileSync(join(root, 'src', 'a.ts'), 'a')
    writeFileSync(join(root, 'src', 'b.ts'), 'b')
    writeFileSync(join(root, 'src', 'sub', 'c.ts'), 'c')
    writeFileSync(join(root, 'docs', 'spec.md'), 'spec')
    writeFileSync(join(outside, 'other.txt'), 'out')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  it('resolves a single relative or absolute file path', () => {
    expect(resolveHighlightPaths(root, ['src/a.ts'])).toEqual({
      parentRelPath: 'src',
      relPaths: ['src/a.ts']
    })
    expect(resolveHighlightPaths(root, [join(root, 'src', 'a.ts')])).toEqual({
      parentRelPath: 'src',
      relPaths: ['src/a.ts']
    })
  })

  it('allows multiple sibling files and folders in the same parent folder', () => {
    expect(resolveHighlightPaths(root, ['src/a.ts', 'src/b.ts', 'src/sub'])).toEqual({
      parentRelPath: 'src',
      relPaths: ['src/a.ts', 'src/b.ts', 'src/sub']
    })
  })

  it('allows top-level files and folders in the project root', () => {
    expect(resolveHighlightPaths(root, ['README.md', 'src', 'docs'])).toEqual({
      parentRelPath: '',
      relPaths: ['README.md', 'src', 'docs']
    })
  })

  it('deduplicates equivalent paths while preserving order', () => {
    expect(resolveHighlightPaths(root, ['src/b.ts', './src/a.ts', join(root, 'src', 'b.ts')])).toEqual({
      parentRelPath: 'src',
      relPaths: ['src/b.ts', 'src/a.ts']
    })
  })

  it('accepts an empty array to clear the highlight', () => {
    expect(resolveHighlightPaths(root, [])).toEqual({
      parentRelPath: '',
      relPaths: []
    })
  })

  it('rejects paths in different parent folders', () => {
    expect(() => resolveHighlightPaths(root, ['src/a.ts', 'docs/spec.md'])).toThrow(/same folder/)
    expect(() => resolveHighlightPaths(root, ['src/a.ts', 'src/sub/c.ts'])).toThrow(/same folder/)
    expect(() => resolveHighlightPaths(root, ['README.md', 'src/a.ts'])).toThrow(/same folder/)
  })

  it('rejects missing paths, paths outside the project, and the project root itself', () => {
    expect(() => resolveHighlightPaths(root, ['src/missing.ts'])).toThrow(/not found/i)
    expect(() => resolveHighlightPaths(root, [join(outside, 'other.txt')])).toThrow(/outside the project/i)
    expect(() => resolveHighlightPaths(root, ['../'])).toThrow(/outside the project/i)
    expect(() => resolveHighlightPaths(root, ['.'])).toThrow(/project root/i)
    expect(() => resolveHighlightPaths(root, [root])).toThrow(/project root/i)
  })

  it('rejects dot-prefixed files and entries inside dot-prefixed folders', () => {
    expect(() => resolveHighlightPaths(root, ['.env'])).toThrow(/dot-prefixed/i)
    expect(() => resolveHighlightPaths(root, ['.hidden'])).toThrow(/dot-prefixed/i)
    expect(() => resolveHighlightPaths(root, ['.hidden/a.txt'])).toThrow(/dot-prefixed/i)
  })

  it('rejects non-array or empty string inputs', () => {
    expect(() => resolveHighlightPaths(root, 'src/a.ts')).toThrow(/array/i)
    expect(() => resolveHighlightPaths(root, [''])).toThrow(/non-empty string/i)
  })
})

describe('FileTreeHighlightService & MCP tool', () => {
  let root = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aide-hl-svc-'))
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'one.ts'), '1')
    writeFileSync(join(root, 'src', 'two.ts'), '2')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('sends filetree:highlight IPC with incrementing seq and clears on empty array', () => {
    const svc = new FileTreeHighlightService()
    const { win, sent } = makeWindow()
    const detach = svc.attachProject(root, win)

    expect(svc.highlight(root, ['src/one.ts'])).toBe('Highlighted src/one.ts in the file tree.')
    expect(svc.highlight(root, ['src/one.ts', 'src/two.ts'])).toBe('Highlighted 2 items in src in the file tree: one.ts, two.ts.')
    expect(svc.highlight(root, [])).toBe('Cleared file tree highlight.')

    expect(sent).toEqual([
      { channel: 'filetree:highlight', payload: { relPaths: ['src/one.ts'], seq: 1 } },
      { channel: 'filetree:highlight', payload: { relPaths: ['src/one.ts', 'src/two.ts'], seq: 2 } },
      { channel: 'filetree:highlight', payload: { relPaths: [], seq: 3 } }
    ])

    detach()
    expect(() => svc.highlight(root, ['src/one.ts'])).toThrow(/not open/i)
  })

  it('fails when the editor window is destroyed', () => {
    const svc = new FileTreeHighlightService()
    const { win } = makeWindow(true)
    svc.attachProject(root, win)
    expect(() => svc.highlight(root, ['src/one.ts'])).toThrow(/not open/i)
  })

  it('works end-to-end through McpServer tools/call', async () => {
    const svc = new FileTreeHighlightService()
    const { win, sent } = makeWindow()
    svc.attachProject(root, win)

    const server = new McpServer(
      { name: 'aide', version: 't', instructions: '' },
      () => buildPipelineTools(() => ({
        aideVersion: 't',
        launcherPath: 'l',
        fileTree: { highlight: (p, paths) => svc.highlight(p, paths) }
      }))
    )

    const okReply = await server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'filetree_highlight', arguments: { paths: ['src/one.ts', 'src/two.ts'] } } },
      { projectPath: root, connectionId: 'c', tabId: 'tab-1' }
    ) as { result: { content: Array<{ text: string }>; isError?: boolean } }
    expect(okReply.result.isError).toBeUndefined()
    expect(okReply.result.content[0].text).toContain('one.ts, two.ts')
    expect(sent).toHaveLength(1)

    const errReply = await server.handle(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'filetree_highlight', arguments: { paths: ['src/one.ts', 'missing.ts'] } } },
      { projectPath: root, connectionId: 'c', tabId: 'tab-1' }
    ) as { result: { content: Array<{ text: string }>; isError?: boolean } }
    expect(errReply.result.isError).toBe(true)
    expect(errReply.result.content[0].text).toMatch(/not found/i)
    expect(sent).toHaveLength(1)
  })
})
