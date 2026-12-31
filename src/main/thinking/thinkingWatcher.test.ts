import { describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  session: { fromPartition: () => ({}) }
}))

import { ThinkingWatcher } from './thinkingWatcher'
import { resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'
import type { CliTool, HistoryEntry } from '../pty/cliTools/types'
import { tabActivity, type CompactionSource } from '../pty/tabActivity'
import { antigravityTool } from '../pty/cliTools/antigravity'
import { claudeCodeTool } from '../pty/cliTools/claudeCode'
import { codexTool } from '../pty/cliTools/codex'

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

  it('ignores historical compactions on bootstrap and emits live compactions when new lines are appended', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aide-thinking-compact-'))
    const file = join(dir, 'transcript.jsonl')
    const { win } = mockWindow()
    const watcher = new ThinkingWatcher(win)
    const events: Array<{ tabId: string; source: CompactionSource }> = []
    const onCompacted = (tabId: string, source: CompactionSource): void => {
      if (tabId === 'tab-agy') events.push({ tabId, source })
    }
    tabActivity.on('compacted', onCompacted)

    try {
      // Historical CHECKPOINT already on disk before startWatching must NOT emit
      writeFileSync(
        file,
        JSON.stringify({ type: 'CHECKPOINT', status: 'DONE', content: '# Resuming from a compaction' }) + '\n',
        'utf-8'
      )
      watcher.startWatching('tab-agy', 'conv-1', dir, file, antigravityTool)
      expect(events).toEqual([])

      // Append manual /compact + CHECKPOINT and flush via tabActivity.markIdle
      appendFileSync(
        file,
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }) + '\n' +
        JSON.stringify({ type: 'CHECKPOINT', status: 'DONE', content: '# Resuming from a compaction' }) + '\n',
        'utf-8'
      )
      tabActivity.markIdle('tab-agy', true)
      expect(events).toEqual([{ tabId: 'tab-agy', source: 'manual' }])
    } finally {
      tabActivity.off('compacted', onCompacted)
      watcher.disposeAll()
      tabActivity.forget('tab-agy')
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parses compaction markers for Antigravity, Claude Code, and Codex', () => {
    // Antigravity: manual vs auto
    const agyCheckpoint = JSON.stringify({ type: 'CHECKPOINT', status: 'DONE', content: '# Resuming from a compaction' })
    const agyManualPrev = JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact keep notes\n</USER_REQUEST>' })
    const agyAutoPrev = JSON.stringify({ type: 'GENERIC', content: 'tool result' })
    expect(antigravityTool.compactCommand?.()).toBe('/compact')
    expect(antigravityTool.parseCompactionLine?.(agyCheckpoint, agyManualPrev)).toBe('manual')
    expect(antigravityTool.parseCompactionLine?.(agyCheckpoint, agyAutoPrev)).toBe('auto')
    expect(antigravityTool.parseCompactionLine?.(JSON.stringify({ type: 'CHECKPOINT', status: 'RUNNING' }))).toBeNull()

    // Claude Code: compact_boundary transcript line + PreCompact/SessionStart hooks
    expect(claudeCodeTool.compactCommand?.()).toBe('/compact')
    expect(claudeCodeTool.parseCompactionLine?.(JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { trigger: 'manual' }
    }))).toBe('manual')
    expect(claudeCodeTool.parseCompactionLine?.(JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { trigger: 'auto' }
    }))).toBe('auto')

    const claudeEvents: CompactionSource[] = []
    const onClaudeCompact = (tabId: string, source: CompactionSource): void => {
      if (tabId === 'tab-cc-hook') claudeEvents.push(source)
    }
    tabActivity.on('compacted', onClaudeCompact)
    try {
      claudeCodeTool.onHookEvent?.({
        tabId: 'tab-cc-hook',
        event: 'PreCompact',
        sessionId: 's1',
        transcriptPath: null,
        payload: { trigger: 'auto' }
      })
      claudeCodeTool.onHookEvent?.({
        tabId: 'tab-cc-hook',
        event: 'SessionStart',
        sessionId: 's1',
        transcriptPath: null,
        payload: { source: 'compact' }
      })
      expect(claudeEvents).toEqual(['auto'])
    } finally {
      tabActivity.off('compacted', onClaudeCompact)
      claudeCodeTool.deregisterTab?.('tab-cc-hook')
      tabActivity.forget('tab-cc-hook')
    }

    // Codex: top-level compacted + event_msg context_compacted
    expect(codexTool.compactCommand?.()).toBe('/compact')
    expect(codexTool.parseCompactionLine?.(JSON.stringify({ type: 'compacted', payload: { message: '' } }))).toBe('unknown')
    expect(codexTool.parseCompactionLine?.(
      JSON.stringify({ type: 'compacted', payload: { message: '' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '/compact' } })
    )).toBe('manual')
    expect(codexTool.parseCompactionLine?.(JSON.stringify({
      type: 'event_msg',
      payload: { type: 'context_compacted' }
    }))).toBe('unknown')
  })

  it('threads ProjectIsolationContext to getSessionHistory and subscribeToSessionHistory while preserving Standard behavior', async () => {
    const { win, sent } = mockWindow()
    const watcher = new ThinkingWatcher(win)

    const isoCtx = resolveProjectIsolationContext('/proj/iso', { isolated: true })
    const stdCtx = resolveProjectIsolationContext('/proj/std', { isolated: false })

    let liveCb: ((entry: HistoryEntry) => void) | undefined
    const getSessionHistory = vi.fn(
      async (_project: string, sid: string, isolation?: ProjectIsolationContext): Promise<HistoryEntry[]> => [
        {
          role: 'assistant',
          blocks: [{ type: 'thinking', thinking: `${sid}:${isolation?.isolated ? 'isolated' : 'standard'}` }]
        }
      ]
    )
    const unsub = vi.fn()
    const subscribeToSessionHistory = vi.fn(
      (
        _project: string,
        _sid: string,
        cb: (entry: HistoryEntry) => void,
        _isolation?: ProjectIsolationContext
      ) => {
        liveCb = cb
        return unsub
      }
    )

    const tool = {
      id: 'open-code',
      getSessionHistory,
      subscribeToSessionHistory
    } as unknown as CliTool

    // 1. Isolated context is forwarded to both bootstrap getSessionHistory and subscribeToSessionHistory
    watcher.startWatching('tab-iso', 'ses-iso', '/proj/iso', null, tool, isoCtx)
    await Promise.resolve()
    await Promise.resolve()

    expect(getSessionHistory).toHaveBeenLastCalledWith('/proj/iso', 'ses-iso', isoCtx)
    expect(subscribeToSessionHistory).toHaveBeenLastCalledWith(
      '/proj/iso',
      'ses-iso',
      expect.any(Function),
      isoCtx
    )
    expect(watcher.getBlock('tab-iso', 'last')).toEqual({
      thinking: 'ses-iso:isolated',
      index: 0,
      total: 1
    })
    liveCb?.({ role: 'assistant', blocks: [{ type: 'thinking', thinking: 'live-iso' }] })
    expect(watcher.getBlock('tab-iso', 'last')).toEqual({
      thinking: 'live-iso',
      index: 1,
      total: 2
    })

    // 2. Explicit isolated:false context preserves Standard behavior
    watcher.startWatching('tab-std', 'ses-std', '/proj/std', null, tool, stdCtx)
    await Promise.resolve()
    await Promise.resolve()

    expect(getSessionHistory).toHaveBeenLastCalledWith('/proj/std', 'ses-std', stdCtx)
    expect(subscribeToSessionHistory).toHaveBeenLastCalledWith(
      '/proj/std',
      'ses-std',
      expect.any(Function),
      stdCtx
    )
    expect(watcher.getBlock('tab-std', 'last')).toEqual({
      thinking: 'ses-std:standard',
      index: 0,
      total: 1
    })

    // 3. Omitted isolation context preserves Standard behavior
    watcher.startWatching('tab-omitted', 'ses-omitted', '/proj/std', null, tool)
    await Promise.resolve()
    await Promise.resolve()

    expect(getSessionHistory).toHaveBeenLastCalledWith('/proj/std', 'ses-omitted', undefined)
    expect(subscribeToSessionHistory).toHaveBeenLastCalledWith(
      '/proj/std',
      'ses-omitted',
      expect.any(Function),
      undefined
    )
    expect(watcher.getBlock('tab-omitted', 'last')).toEqual({
      thinking: 'ses-omitted:standard',
      index: 0,
      total: 1
    })
    expect(sent.length).toBeGreaterThan(0)

    watcher.disposeAll()
    expect(unsub).toHaveBeenCalledTimes(3)
  })
})
