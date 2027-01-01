import { watch, openSync, fstatSync, readSync, closeSync, existsSync } from 'fs'
import type { FSWatcher } from 'fs'
import type { BrowserWindow } from 'electron'
import type { ProjectIsolationContext } from '../config/projectIsolation'
import type { CliTool } from '../pty/cliTools/types'
import type { HistoryBlock } from '../pty/cliTools/types'
import { tabActivity } from '../pty/tabActivity'

interface TabState {
  sessionId: string
  filePath: string
  tool: CliTool
  blocks: string[]    // thinking texts in order
  offset: number      // byte offset read so far
  lastLine?: string   // preceding non-empty JSONL line for compaction source classification
  bootstrapped: boolean
  watcher: FSWatcher | null
  unsubscribeHistory: (() => void) | null
}

export class ThinkingWatcher {
  private readonly win: BrowserWindow
  private tabs = new Map<string, TabState>()
  private readonly onTabIdle = (tabId: string): void => {
    const state = this.tabs.get(tabId)
    if (!state || !state.filePath || !state.bootstrapped) return
    this.readNew(tabId, true)
  }

  constructor(win: BrowserWindow) {
    this.win = win
    tabActivity.on('idle', this.onTabIdle)
  }

  /** Start watching a session file. filePath comes from tool.getSessionFilePath().
   *  If filePath is null the tool does not support file-based thinking blocks — no-op,
   *  unless the tool streams thinking through history entries.
   */
  startWatching(
    tabId: string,
    sessionId: string,
    projectPath: string,
    filePath: string | null,
    tool: CliTool,
    isolation?: ProjectIsolationContext
  ): void {
    // Stop any existing watcher for this tab first
    const hadPrevious = this.tabs.has(tabId)
    this.stopWatching(tabId)
    if (hadPrevious) {
      // Clear stale thinking blocks in the UI when a tab switches to another session
      this.send('thinking:update', { tabId, total: 0 })
    }

    // Tools without appendable JSONL session files (Cursor Agent stores reasoning
    // in store.db; Devin rewrites the whole ATIF transcript; OpenCode keeps its
    // sessions in SQLite with no session file at all) stream thinking via
    // history entries instead of line-based parsing.
    const viaHistory =
      (tool.id === 'cursor-agent' || tool.id === 'devin' || tool.id === 'open-code') &&
      !!(tool.getSessionHistory || tool.subscribeToSessionHistory)
    if (!filePath && !viaHistory) return

    const state: TabState = {
      sessionId,
      filePath: filePath ?? '',
      tool,
      blocks: [],
      offset: 0,
      bootstrapped: false,
      watcher: null,
      unsubscribeHistory: null
    }
    this.tabs.set(tabId, state)

    if (viaHistory) {
      void this.bootstrapFromHistory(tabId, projectPath, sessionId, isolation)
      state.unsubscribeHistory = tool.subscribeToSessionHistory?.(
        projectPath,
        sessionId,
        (entry) => {
          const s = this.tabs.get(tabId)
          if (!s) return
          const thinkingBlocks = entry.blocks
            .filter((b): b is Extract<HistoryBlock, { type: 'thinking' }> => b.type === 'thinking')
            .map((b) => b.thinking)
            .filter((t) => t.trim().length > 0)
          if (thinkingBlocks.length === 0) return
          this.pushThinkingBlocks(tabId, thinkingBlocks)
        },
        isolation
      ) ?? null
      return
    }

    if (!filePath) return

    // Watch for appends. Read existing lines during bootstrap without firing live compaction events.
    if (existsSync(filePath)) {
      this.readNew(tabId, false)
      state.bootstrapped = true
      this.attachWatcher(tabId)
    } else {
      // File may not exist yet (brand new session); poll until it appears.
      state.bootstrapped = true
      const interval = setInterval(() => {
        const s = this.tabs.get(tabId)
        if (!s) { clearInterval(interval); return }
        if (existsSync(s.filePath)) {
          clearInterval(interval)
          this.readNew(tabId, true)
          this.attachWatcher(tabId)
        }
      }, 500)
    }
  }

  stopWatching(tabId: string): void {
    const state = this.tabs.get(tabId)
    if (!state) return
    state.watcher?.close()
    state.unsubscribeHistory?.()
    this.tabs.delete(tabId)
  }

  /** Return one block by index (or last if index === -1). Returns null if not available. */
  getBlock(tabId: string, index: number | 'last'): { thinking: string; index: number; total: number } | null {
    const state = this.tabs.get(tabId)
    if (!state || state.blocks.length === 0) return null

    const total = state.blocks.length
    const i = index === 'last' ? total - 1 : index
    if (i < 0 || i >= total) return null

    return { thinking: state.blocks[i], index: i, total }
  }

  /** Stop watching every tab without detaching the `tabActivity` idle listener.
   *  Used during live environment switches so subsequent tabs keep working. */
  stopAll(): void {
    for (const tabId of [...this.tabs.keys()]) {
      this.stopWatching(tabId)
    }
  }

  disposeAll(): void {
    tabActivity.off('idle', this.onTabIdle)
    this.stopAll()
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private attachWatcher(tabId: string): void {
    const state = this.tabs.get(tabId)
    if (!state) return

    try {
      state.watcher = watch(state.filePath, () => {
        this.readNew(tabId, true)
      })
    } catch {
      // File gone or permission issue — ignore
    }
  }

  private readNew(tabId: string, emitCompaction: boolean): void {
    const state = this.tabs.get(tabId)
    if (!state || !existsSync(state.filePath)) return

    let fd: number
    try {
      fd = openSync(state.filePath, 'r')
    } catch {
      return
    }

    try {
      const fileSize = fstatSync(fd).size
      if (fileSize <= state.offset) return

      const len = fileSize - state.offset
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, state.offset)
      state.offset = fileSize

      const text = buf.toString('utf-8')
      const lines = text.split('\n')

      let foundNew = false
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        if (emitCompaction && state.tool.parseCompactionLine) {
          const compactionSource = state.tool.parseCompactionLine(trimmed, state.lastLine)
          if (compactionSource) {
            tabActivity.markCompacted(tabId, compactionSource)
          }
        }
        const blocks = state.tool.parseThinkingBlocks?.(trimmed) ?? []
        if (blocks.length > 0) {
          state.blocks.push(...blocks)
          foundNew = true
        }
        state.lastLine = trimmed
      }

      if (foundNew) {
        this.send('thinking:update', { tabId, total: state.blocks.length })
      }
    } finally {
      closeSync(fd)
    }
  }

  private send(channel: string, data: unknown): void {
    if (!this.win.isDestroyed()) {
      this.win.webContents.send(channel, data)
    }
  }

  private async bootstrapFromHistory(
    tabId: string,
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<void> {
    const state = this.tabs.get(tabId)
    if (!state) return
    const history = await state.tool.getSessionHistory?.(projectPath, sessionId, isolation)
    if (this.tabs.get(tabId) !== state) return
    if (!history || history.length === 0) return
    const thinkingBlocks = history
      .flatMap((entry) => entry.blocks)
      .filter((b): b is Extract<HistoryBlock, { type: 'thinking' }> => b.type === 'thinking')
      .map((b) => b.thinking)
      .filter((t) => t.trim().length > 0)
    if (thinkingBlocks.length === 0) return
    this.pushThinkingBlocks(tabId, thinkingBlocks)
  }

  private pushThinkingBlocks(tabId: string, blocks: string[]): void {
    const state = this.tabs.get(tabId)
    if (!state) return
    let changed = false
    for (const text of blocks) {
      const prev = state.blocks[state.blocks.length - 1]
      // Cursor can duplicate the same reasoning chunk in adjacent updates.
      if (prev === text) continue
      state.blocks.push(text)
      changed = true
    }
    if (changed) {
      this.send('thinking:update', { tabId, total: state.blocks.length })
    }
  }
}
