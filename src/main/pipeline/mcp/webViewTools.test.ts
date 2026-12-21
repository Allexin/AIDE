import { describe, expect, it, vi } from 'vitest'
import { buildWebViewTools, parseWebViewArgs } from './webViewTools'
import type { ToolContext } from './protocol'

const ctx: ToolContext = { projectPath: 'E:\\Proj', connectionId: 'c1', tabId: 'tab-1', clientInfo: null }

describe('web_view MCP tool', () => {
  it('parses open args with default action=open and optional flags', () => {
    expect(parseWebViewArgs({ url: 'http://127.0.0.1:5173' })).toEqual({
      action: 'open',
      openArgs: { url: 'http://127.0.0.1:5173/', reload: false, focus: false }
    })
    expect(
      parseWebViewArgs({
        action: 'open',
        url: 'http://localhost:8000/ui',
        title: '  Demo App  ',
        reload: true,
        focus: true
      })
    ).toEqual({
      action: 'open',
      openArgs: {
        url: 'http://localhost:8000/ui',
        title: 'Demo App',
        reload: true,
        focus: true
      }
    })
  })

  it('parses close action without requiring url', () => {
    expect(parseWebViewArgs({ action: 'close' })).toEqual({ action: 'close' })
  })

  it('rejects invalid actions, schemes, and argument types', () => {
    expect(() => parseWebViewArgs({ action: 'reload' })).toThrow(/action/i)
    expect(() => parseWebViewArgs({})).toThrow(/url/i)
    expect(() => parseWebViewArgs({ action: 'open', url: 'file:///C:/test.html' })).toThrow(/scheme/i)
    expect(() => parseWebViewArgs({ action: 'open', url: 'http://127.0.0.1:3000', reload: 'yes' })).toThrow(/reload/i)
    expect(() => parseWebViewArgs({ action: 'open', url: 'http://127.0.0.1:3000', focus: 1 })).toThrow(/focus/i)
    expect(() => parseWebViewArgs({ action: 'open', url: 'http://127.0.0.1:3000', title: 123 })).toThrow(/title/i)
  })

  it('dispatches open and close handlers cleanly', async () => {
    const open = vi.fn().mockReturnValue('Opened http://127.0.0.1:3000/ in Web View (docked panel).')
    const close = vi.fn().mockReturnValue('Closed Web View and unloaded the page.')
    const [tool] = buildWebViewTools(() => ({ open, close }))

    expect(tool.name).toBe('web_view')
    const openRes = await tool.handler({ url: 'http://127.0.0.1:3000', title: 'Local UI' }, ctx)
    expect(openRes.isError).toBeUndefined()
    expect(openRes.text).toContain('Opened')
    expect(open).toHaveBeenCalledWith('E:\\Proj', 'tab-1', {
      url: 'http://127.0.0.1:3000/',
      title: 'Local UI',
      reload: false,
      focus: false
    })

    const closeRes = await tool.handler({ action: 'close' }, ctx)
    expect(closeRes.isError).toBeUndefined()
    expect(closeRes.text).toContain('Closed')
    expect(close).toHaveBeenCalledWith('E:\\Proj', 'tab-1')
  })

  it('returns error result when handler throws or is unavailable', async () => {
    const [unavail] = buildWebViewTools(() => ({}))
    const res1 = await unavail.handler({ url: 'http://127.0.0.1:3000' }, ctx)
    expect(res1.isError).toBe(true)

    const [throwing] = buildWebViewTools(() => ({
      open: () => {
        throw new Error('Remote locked')
      }
    }))
    const res2 = await throwing.handler({ url: 'http://127.0.0.1:3000' }, ctx)
    expect(res2).toEqual({ text: 'Remote locked', isError: true })
  })
})
