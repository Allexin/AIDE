import { describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { ThinkingWatcher } from './thinkingWatcher'
import type { CliTool, HistoryEntry } from '../pty/cliTools/types'

function mockWindow(): { win: BrowserWindow; sent: Array<{ channel: string; data: unknown }> } {
  const sent: Array<{ channel: string; data: unknown }> = []
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, data: unknown) => sent.push({ channel, data })
    }
  } as unknown as BrowserWindow
  return { win, sent }
}

describe('ThinkingWatcher', () => {
  it('clears stale thinking blocks when a tab switches sessions and ignores late history from the old session', async () => {
    const { win, sent } = mockWindow()
    const watcher = new ThinkingWatcher(win)

    let resolveOldHistory!: (entries: HistoryEntry[]) => void
    const oldUnsub = vi.fn()
    const newUnsub = vi.fn()
    let liveCb: ((entry: HistoryEntry) => void) | undefined
    const emitLive = (entry: HistoryEntry): void => {
      if (!liveCb) throw new Error('expected subscribeToSessionHistory callback')
      liveCb(entry)
    }

    const tool = {
      id: 'open-code',
      getSessionHistory: vi.fn((_project: string, sid: string) => {
        if (sid === 'ses_old') {
          return new Promise<HistoryEntry[]>((resolve) => {
            resolveOldHistory = resolve
          })
        }
        return Promise.resolve([{ role: 'assistant', blocks: [{ type: 'thinking', thinking: 'New session thought' }] }])
      }),
      subscribeToSessionHistory: vi.fn((_project: string, sid: string, cb: (entry: HistoryEntry) => void) => {
        if (sid === 'ses_old') return oldUnsub
        liveCb = cb
        return newUnsub
      })
    } as unknown as CliTool

    // Start watching ses_old (history still pending)
    watcher.startWatching('tab-1', 'ses_old', '/proj', null, tool)
    expect(sent).toEqual([])

    // Switch tab-1 to ses_new before ses_old's history resolves
    watcher.startWatching('tab-1', 'ses_new', '/proj', null, tool)
    expect(oldUnsub).toHaveBeenCalledTimes(1)
    expect(sent[0]).toEqual({ channel: 'thinking:update', data: { tabId: 'tab-1', total: 0 } })

    // Wait for ses_new bootstrap
    await Promise.resolve()
    await Promise.resolve()
    expect(watcher.getBlock('tab-1', 'last')).toEqual({
      thinking: 'New session thought',
      index: 0,
      total: 1
    })

    // Now resolve the stale ses_old history — must be ignored!
    resolveOldHistory([{ role: 'assistant', blocks: [{ type: 'thinking', thinking: 'Stale thought' }] }])
    await Promise.resolve()
    await Promise.resolve()
    expect(watcher.getBlock('tab-1', 'last')).toEqual({
      thinking: 'New session thought',
      index: 0,
      total: 1
    })

    // Live reasoning on ses_new still works
    emitLive({ role: 'assistant', blocks: [{ type: 'thinking', thinking: 'Second thought' }] })
    expect(watcher.getBlock('tab-1', 'last')).toEqual({
      thinking: 'Second thought',
      index: 1,
      total: 2
    })

    watcher.disposeAll()
    expect(newUnsub).toHaveBeenCalledTimes(1)
  })
})
