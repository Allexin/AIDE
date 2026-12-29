import { BrowserWindow, ipcMain } from 'electron'
import { logEvent } from '../diagnostics'
import { addFsChangeObserver } from '../filetree/watcher'
import type { PtyManager } from '../pty/ptyManager'
import { createFileViewerWindow } from '../windows/fileViewer'
import { describeRange, sliceRange, type ViewRange } from '../../shared/viewer/range'
import { countChanges, prepareShow } from './showPrep'
import type { ViewerHistoryState, ViewerKind, ViewerLivePayload, ViewerNavigateResult, ViewerPageChanged, ViewerReplyTab, ViewerSendResult, ViewerShowPayload } from '../../shared/viewer/types'
import { gitShowHead, readForView, resolveProjectFile, viewerKind } from './viewerFiles'
import { indexInHistory, loadViewerHistory, recordHistory, removeFromHistory, saveViewerHistory } from './viewerHistory'
import type { Mark } from '../../shared/viewer/marks'
import { getProjectUserPath } from '../config/projectUserData'
import { getAppConfig } from '../config/appConfig'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname, relative, sep } from 'path'
import { addPreviewServedObserver, previewBase, previewUrl, registerPreviewRoot, revokePreviewRoot, type PreviewTokens } from './previewProtocol'

/**
 * The file viewer (docs/file-viewer-spec.md): snapshots per shown file, the window of each
 * open project, live updates of the displayed file, and Send to the agent's tab.
 */

export type BaseMode = 'shown' | 'head' | 'none'

export interface ShowArgs {
  path: string
  base?: BaseMode
  range?: ViewRange | null
  anchor?: string | number | null
  /** true or the agent's marks: the user may mark up the image (images only). */
  marks?: true | Mark[]
}

export interface ViewerBrief {
  seq: number
  relPath: string
  kind: ViewerKind
  shownAt: number
  historyCount: number
}

export interface ViewerObserver {
  onShow?: (payload: ViewerShowPayload) => void
  onLive?: (payload: ViewerLivePayload) => void
  onReply?: (reply: ViewerReplyTab) => void
  onPageChanged?: (payload: ViewerPageChanged) => void
  onHistory?: (history: ViewerHistoryState) => void
}

interface Displayed {
  relPath: string
  absolute: string
  kind: ViewerKind
  range: ViewRange | null
}

interface SessionShowMeta {
  baseFull: string | null
  range: ViewRange | null
  marks: Mark[] | null
  shownAt: number
}

interface ProjectViewer {
  projectPath: string
  editorWin: BrowserWindow
  pty: PtyManager
  win: BrowserWindow | null
  /** Whole content (or data URL) of each path at its latest show: the next show's base. */
  shown: Map<string, { content: string; shownAt: number }>
  /** Per-session metadata for reopening files from history with their diff/range/marks. */
  sessionMeta: Map<string, SessionShowMeta>
  /** Persisted history of shown files, oldest → newest. */
  history: string[]
  displayed: Displayed | null
  lastShow: ViewerShowPayload | null
  replyTabId: string | null
  pending: number
  tokens: PreviewTokens
  /** Files the displayed document loaded through aide-preview:// (folded paths): a change to one reloads them. */
  loadedFiles: Set<string>
  pageTimer: ReturnType<typeof setTimeout> | null
}

/** Coalesces a burst of writes (a build, an agent writing several files) into one page reload. */
const PAGE_RELOAD_DEBOUNCE_MS = 200

const fold = (p: string): string => (process.platform === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p)

class ViewerService {
  private readonly projects = new Map<string, ProjectViewer>()
  private readonly observers = new Map<string, Set<ViewerObserver>>()
  private seq = 0
  private installed = false
  /** Whether a remote client has taken a tab (src/main/remote); none until the remote server is up. */
  private remoteLocked: (tabId: string) => boolean = () => false

  /** Used so a remote-locked tab updates remote viewers without popping up the desktop viewer window. */
  setRemoteLockCheck(check: (tabId: string) => boolean): void {
    this.remoteLocked = check
  }

  /** Subscribe to viewer events for a project (used by Remote Control). */
  subscribe(projectPath: string, observer: ViewerObserver): () => void {
    const key = fold(projectPath)
    let set = this.observers.get(key)
    if (!set) {
      set = new Set()
      this.observers.set(key, set)
    }
    set.add(observer)
    return () => {
      const current = this.observers.get(key)
      if (!current) return
      current.delete(observer)
      if (current.size === 0) this.observers.delete(key)
    }
  }

  /** Lightweight summary for the remote terminal button. */
  getBrief(projectPath: string): ViewerBrief | null {
    const p = this.projects.get(fold(projectPath))
    if (!p) return null
    if (p.lastShow) {
      return {
        seq: p.lastShow.seq,
        relPath: p.lastShow.relPath,
        kind: p.lastShow.kind,
        shownAt: p.lastShow.shownAt,
        historyCount: p.history.length
      }
    }
    if (p.history.length > 0) {
      const latest = p.history[p.history.length - 1]
      return {
        seq: 0,
        relPath: latest,
        kind: viewerKind(latest),
        shownAt: 0,
        historyCount: p.history.length
      }
    }
    return null
  }

  /** Current viewer payload for a project; optionally restores the latest history item if nothing is shown yet. */
  getState(projectPath: string, restoreFromHistory = false): ViewerShowPayload | null {
    const p = this.projects.get(fold(projectPath))
    if (!p) return null
    if (restoreFromHistory && !p.lastShow && p.history.length > 0) {
      this.navigateHistory(p, -1)
    }
    return p.lastShow ? { ...p.lastShow, reply: this.replyState(p), history: this.historyState(p) } : null
  }

  navigate(projectPath: string, direction: -1 | 1): ViewerNavigateResult {
    const p = this.projects.get(fold(projectPath))
    if (!p) return { ok: false, error: 'The project is closed.' }
    return this.navigateHistory(p, direction)
  }

  openHistory(projectPath: string, relPath: string): ViewerNavigateResult {
    const p = this.projects.get(fold(projectPath))
    if (!p) return { ok: false, error: 'The project is closed.' }
    if (!relPath.trim()) return { ok: false, error: 'Invalid path.' }
    return this.openHistoryEntry(p, relPath)
  }

  async sendComments(projectPath: string, text: string): Promise<ViewerSendResult> {
    const p = this.projects.get(fold(projectPath))
    if (!p) return { ok: false, error: 'The project is closed.' }
    return this.sendCommentsForProject(p, text)
  }

  saveMarksImage(projectPath: string, dataUrl: string): string | null {
    const p = this.projects.get(fold(projectPath))
    if (!p) return null
    return this.saveMarksImageForProject(p, dataUrl)
  }

  /** IPC handlers and the FS observer; once, at startup. */
  install(): void {
    if (this.installed) return
    this.installed = true
    addFsChangeObserver((projectPath, fullPath) => this.onFsChange(projectPath, fullPath))
    addPreviewServedObserver((projectPath, absolute) => {
      const p = this.projects.get(fold(projectPath))
      if (p?.displayed) p.loadedFiles.add(fold(absolute))
    })

    const byWindow = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): ProjectViewer | undefined => {
      const win = BrowserWindow.fromWebContents(event.sender)
      for (const p of this.projects.values()) if (p.win && p.win === win) return p
      return undefined
    }
    ipcMain.handle('viewer:get-state', (event) => {
      const p = byWindow(event)
      return p?.lastShow ? { ...p.lastShow, reply: this.replyState(p), history: this.historyState(p) } : null
    })
    ipcMain.handle('viewer:navigate', (event, direction: unknown): ViewerNavigateResult => {
      const p = byWindow(event)
      if (!p) return { ok: false, error: 'The project is closed.' }
      if (direction !== -1 && direction !== 1) return { ok: false, error: 'Invalid direction.' }
      return this.navigateHistory(p, direction)
    })
    ipcMain.handle('viewer:open-history', (event, relPath: unknown): ViewerNavigateResult => {
      const p = byWindow(event)
      if (!p) return { ok: false, error: 'The project is closed.' }
      if (typeof relPath !== 'string' || !relPath.trim()) return { ok: false, error: 'Invalid path.' }
      return this.openHistoryEntry(p, relPath)
    })
    ipcMain.handle('viewer:send', async (event, text: unknown): Promise<ViewerSendResult> => {
      const p = byWindow(event)
      if (!p) return { ok: false, error: 'The project is closed.' }
      if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Nothing to send.' }
      return this.sendCommentsForProject(p, text)
    })
    // The image with the marks drawn on it, for an agent with vision (raster images).
    ipcMain.handle('viewer:save-marks-image', (event, dataUrl: unknown): string | null => {
      const p = byWindow(event)
      if (!p || typeof dataUrl !== 'string') return null
      return this.saveMarksImageForProject(p, dataUrl)
    })
    ipcMain.on('viewer:pending', (event, count: unknown) => {
      const p = byWindow(event)
      if (p) p.pending = typeof count === 'number' && count > 0 ? count : 0
    })
    ipcMain.on('viewer:open-in-editor', (event, relPath: unknown) => {
      const p = byWindow(event)
      if (!p || typeof relPath !== 'string' || p.editorWin.isDestroyed()) return
      try {
        const { absolute, relPath: rel } = resolveProjectFile(p.projectPath, relPath)
        p.editorWin.webContents.send('viewer:open-file', { absolute, relPath: rel })
        p.editorWin.focus()
      } catch { /* the file is gone */ }
    })
  }

  attachProject(projectPath: string, editorWin: BrowserWindow, pty: PtyManager): void {
    this.projects.set(fold(projectPath), {
      projectPath, editorWin, pty, win: null, shown: new Map(), sessionMeta: new Map(),
      history: loadViewerHistory(projectPath),
      displayed: null, lastShow: null, replyTabId: null, pending: 0,
      tokens: registerPreviewRoot(projectPath), loadedFiles: new Set(), pageTimer: null
    })
  }

  detachProject(projectPath: string): void {
    const p = this.projects.get(fold(projectPath))
    if (p?.win && !p.win.isDestroyed()) p.win.destroy()
    if (p) {
      revokePreviewRoot(p.tokens)
      if (p.pageTimer) clearTimeout(p.pageTimer)
    }
    this.projects.delete(fold(projectPath))
  }

  /** Unsent comments in the project's viewer: closing the project asks first. */
  pendingComments(projectPath: string): number {
    return this.projects.get(fold(projectPath))?.pending ?? 0
  }

  /** Offline `aide-preview://<token>/` base URL for serving project media files in the editor. */
  getPreviewBaseUrl(projectPath: string): string | null {
    const p = this.projects.get(fold(projectPath))
    return p ? previewBase(p.tokens.offline) : null
  }

  /** Open (or focus) the viewer window on user request, loading the latest file from history if nothing is shown yet. */
  open(projectPath: string): void {
    const p = this.projects.get(fold(projectPath))
    if (!p) return
    if (!p.lastShow && p.history.length > 0) {
      this.navigateHistory(p, -1)
    }
    if (!p.win || p.win.isDestroyed()) {
      p.win = createFileViewerWindow(p.editorWin, p.projectPath)
      const win = p.win
      p.editorWin.once('closed', () => { if (!win.isDestroyed()) win.destroy() })
      win.once('ready-to-show', () => {
        if (!win.isDestroyed()) {
          win.show()
          win.focus()
        }
      })
      return
    }
    if (p.win.isMinimized()) p.win.restore()
    p.win.show()
    p.win.focus()
  }

  tabClosed(projectPath: string, tabId: string): void {
    const p = this.projects.get(fold(projectPath))
    if (!p || p.replyTabId !== tabId) return
    p.replyTabId = null
    this.send(p, 'viewer:reply', { available: false } satisfies ViewerReplyTab)
  }

  async show(projectPath: string, tabId: string | null, args: ShowArgs): Promise<string> {
    const p = this.projects.get(fold(projectPath))
    if (!p) throw new Error('The project is not open in this AIDE.')
    const isRemote = Boolean(tabId && this.remoteLocked(tabId))
    const { absolute, relPath } = resolveProjectFile(p.projectPath, args.path)
    const kind = viewerKind(relPath)
    if (args.marks !== undefined && kind !== 'image') throw new Error('"marks" works on images only.')
    const current = readForView(absolute, kind)
    const mode: BaseMode = args.base ?? 'shown'
    let baseFull: string | null = null
    if (mode === 'shown') baseFull = p.shown.get(relPath)?.content ?? null
    else if (mode === 'head') {
      baseFull = await gitShowHead(p.projectPath, relPath, kind)
      if (baseFull === null) throw new Error('git show HEAD failed for this file.')
    }
    // A page is shown whole: a range would cut its source, not the page.
    if (args.range && kind === 'html') throw new Error('"range" does not work on HTML pages.')
    const range = kind === 'image' || kind === 'model3d' ? null : (args.range ?? null)
    const prepared = prepareShow(kind, current, baseFull, range)
    const shownAt = Date.now()
    const payloadMarks = args.marks === undefined ? null : args.marks === true ? [] : args.marks
    p.shown.set(relPath, { content: current, shownAt })
    p.sessionMeta.set(fold(relPath), { baseFull, range, marks: payloadMarks, shownAt })
    p.history = recordHistory(p.history, relPath)
    saveViewerHistory(p.projectPath, p.history)
    if (tabId && p.pty.getTabs().some((t) => t.tabId === tabId)) p.replyTabId = tabId
    else p.replyTabId = null
    p.displayed = { relPath, absolute, kind, range }
    p.loadedFiles = new Set([fold(absolute)])

    const payload: ViewerShowPayload = {
      seq: ++this.seq,
      relPath,
      kind,
      ...prepared,
      range,
      rangeLabel: describeRange(range),
      shownAt,
      anchor: args.anchor ?? null,
      reply: this.replyState(p),
      marks: payloadMarks,
      page: kind === 'html' ? { offline: previewUrl(p.tokens.offline, relPath), network: previewUrl(p.tokens.network, relPath) } : null,
      pageNetwork: getAppConfig().privacy.viewerPagesNetwork,
      assetBase: previewUrl(p.tokens.offline, relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/') + 1) : ''),
      history: this.historyState(p)
    }
    delete (payload as { note?: string }).note
    p.lastShow = payload
    if (isRemote) {
      // Remote session: push to remote viewers (and keep desktop viewer in sync if already open)
      // without popping up or flashing the desktop window.
      this.send(p, 'viewer:show', payload)
    } else {
      this.present(p, payload)
    }

    const changes = countChanges(kind, prepared)
    const what = prepared.base === null
      ? (prepared.note ?? (mode === 'none' ? 'Shown without marks.' : 'First show, no base.'))
      : `${changes} change${changes === 1 ? '' : 's'} since ${mode === 'head' ? 'HEAD' : 'the previous show'}.`
    const where = payload.rangeLabel ? ` (${payload.rangeLabel})` : ''
    const marked = payload.marks ? ` Marks mode is on${payload.marks.length ? ` with your ${payload.marks.length} mark${payload.marks.length === 1 ? '' : 's'}` : ''}.` : ''
    const reply = p.replyTabId ? `${marked} The user's comments will arrive as a message.` : `${marked} This session is not an AIDE terminal tab: the user cannot send comments back.`
    return `Shown ${relPath}${where}: ${what}${reply}`
  }

  private historyState(p: ProjectViewer): ViewerHistoryState {
    return { entries: [...p.history], index: indexInHistory(p.history, p.displayed?.relPath ?? null) }
  }

  /**
   * Open a file from history without altering `p.shown` (diff base for the agent) or reordering `p.history`.
   * Returns `missing: true` when the file no longer exists inside the project.
   */
  private openFromHistory(p: ProjectViewer, relPath: string): { ok: true } | { ok: false; missing: boolean; error: string } {
    let resolved: { absolute: string; relPath: string }
    try {
      resolved = resolveProjectFile(p.projectPath, relPath)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, missing: true, error: message }
    }
    const kind = viewerKind(resolved.relPath)
    let current: string
    try {
      current = readForView(resolved.absolute, kind)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, missing: /ENOENT|no such file|not found/i.test(message), error: message }
    }
    const meta = p.sessionMeta.get(fold(resolved.relPath))
    let effectiveRange: ViewRange | null = meta?.range ?? null
    let prepared: ReturnType<typeof prepareShow>
    if (meta) {
      try {
        prepared = prepareShow(kind, current, meta.baseFull, effectiveRange)
      } catch {
        effectiveRange = null
        prepared = prepareShow(kind, current, null, null)
      }
    } else {
      effectiveRange = null
      prepared = prepareShow(kind, current, null, null)
    }

    p.displayed = { relPath: resolved.relPath, absolute: resolved.absolute, kind, range: effectiveRange }
    p.loadedFiles = new Set([fold(resolved.absolute)])
    const payload: ViewerShowPayload = {
      seq: ++this.seq,
      relPath: resolved.relPath,
      kind,
      ...prepared,
      range: effectiveRange,
      rangeLabel: describeRange(effectiveRange),
      shownAt: meta?.shownAt ?? Date.now(),
      anchor: null,
      reply: this.replyState(p),
      marks: meta?.marks ?? null,
      page: kind === 'html' ? { offline: previewUrl(p.tokens.offline, resolved.relPath), network: previewUrl(p.tokens.network, resolved.relPath) } : null,
      pageNetwork: getAppConfig().privacy.viewerPagesNetwork,
      assetBase: previewUrl(p.tokens.offline, resolved.relPath.includes('/') ? resolved.relPath.slice(0, resolved.relPath.lastIndexOf('/') + 1) : ''),
      history: this.historyState(p)
    }
    delete (payload as { note?: string }).note
    p.lastShow = payload
    this.send(p, 'viewer:show', payload)
    return { ok: true }
  }

  private navigateHistory(p: ProjectViewer, direction: -1 | 1): ViewerNavigateResult {
    const curIdx = indexInHistory(p.history, p.displayed?.relPath ?? null)
    let idx = curIdx === -1
      ? (direction === -1 ? p.history.length - 1 : 0)
      : curIdx + direction
    let pruned = 0
    while (idx >= 0 && idx < p.history.length) {
      const res = this.openFromHistory(p, p.history[idx])
      if (res.ok) return { ok: true, pruned }
      if (res.missing) {
        p.history.splice(idx, 1)
        pruned++
        saveViewerHistory(p.projectPath, p.history)
        if (direction === -1) idx--
        continue
      }
      if (pruned > 0) this.send(p, 'viewer:history', this.historyState(p))
      return { ok: false, error: res.error, pruned }
    }
    if (pruned > 0) this.send(p, 'viewer:history', this.historyState(p))
    return { ok: false, pruned }
  }

  private openHistoryEntry(p: ProjectViewer, relPath: string): ViewerNavigateResult {
    const res = this.openFromHistory(p, relPath)
    if (res.ok) return { ok: true }
    if (res.missing) {
      p.history = removeFromHistory(p.history, relPath)
      saveViewerHistory(p.projectPath, p.history)
      this.send(p, 'viewer:history', this.historyState(p))
      return { ok: false, error: 'File no longer exists (removed from history).', pruned: 1 }
    }
    return { ok: false, error: res.error }
  }

  private replyState(p: ProjectViewer): ViewerReplyTab {
    const tab = p.replyTabId ? p.pty.getTabs().find((t) => t.tabId === p.replyTabId) : undefined
    return tab ? { available: true, title: tab.title } : { available: false }
  }

  private async sendCommentsForProject(p: ProjectViewer, text: string): Promise<ViewerSendResult> {
    if (!text.trim()) return { ok: false, error: 'Nothing to send.' }
    const tabId = p.replyTabId
    if (!tabId || !p.pty.getTabs().some((t) => t.tabId === tabId)) return { ok: false, error: 'Agent tab closed' }
    const sent = await p.pty.submitText(tabId, text)
    return sent ? { ok: true } : { ok: false, error: 'Agent tab closed' }
  }

  private saveMarksImageForProject(p: ProjectViewer, dataUrl: string): string | null {
    const m = /^data:image\/png;base64,(.+)$/.exec(dataUrl)
    if (!m) return null
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const file = getProjectUserPath(p.projectPath, 'viewer', `marks-${stamp}.png`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, Buffer.from(m[1], 'base64'))
      return relative(p.projectPath, file).split(sep).join('/')
    } catch (err) {
      logEvent('viewer-marks-image-failed', { message: err instanceof Error ? err.message : String(err) }, 'warn')
      return null
    }
  }

  private present(p: ProjectViewer, payload: ViewerShowPayload): void {
    this.notifyObservers(p.projectPath, 'viewer:show', payload)
    if (!p.win || p.win.isDestroyed()) {
      p.win = createFileViewerWindow(p.editorWin, p.projectPath)
      const win = p.win
      p.editorWin.once('closed', () => { if (!win.isDestroyed()) win.destroy() })
      // The renderer asks for the state when it mounts (viewer:get-state), so nothing is lost
      // before it loads; showing waits for the first paint.
      win.once('ready-to-show', () => this.reveal(p))
      return
    }
    if (p.win && !p.win.isDestroyed()) p.win.webContents.send('viewer:show', payload)
    this.reveal(p)
  }

  /** Show without taking focus; flash the editor's taskbar entry when AIDE is in the background. */
  private reveal(p: ProjectViewer): void {
    const win = p.win
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.showInactive()
    if (!BrowserWindow.getFocusedWindow() && !p.editorWin.isDestroyed()) p.editorWin.flashFrame(true)
  }

  private send(p: ProjectViewer, channel: string, payload: unknown): void {
    if (p.win && !p.win.isDestroyed()) p.win.webContents.send(channel, payload)
    this.notifyObservers(p.projectPath, channel, payload)
  }

  private notifyObservers(projectPath: string, channel: string, payload: unknown): void {
    const set = this.observers.get(fold(projectPath))
    if (!set || set.size === 0) return
    for (const obs of set) {
      try {
        if (channel === 'viewer:show') obs.onShow?.(payload as ViewerShowPayload)
        else if (channel === 'viewer:live') obs.onLive?.(payload as ViewerLivePayload)
        else if (channel === 'viewer:reply') obs.onReply?.(payload as ViewerReplyTab)
        else if (channel === 'viewer:page-changed') obs.onPageChanged?.(payload as ViewerPageChanged)
        else if (channel === 'viewer:history') obs.onHistory?.(payload as ViewerHistoryState)
      } catch { /* an observer never breaks viewer updates */ }
    }
  }

  private schedulePageReload(p: ProjectViewer): void {
    if (p.pageTimer) clearTimeout(p.pageTimer)
    p.pageTimer = setTimeout(() => {
      p.pageTimer = null
      if (p.lastShow) this.send(p, 'viewer:page-changed', { seq: p.lastShow.seq } satisfies ViewerPageChanged)
    }, PAGE_RELOAD_DEBOUNCE_MS)
  }

  private onFsChange(projectPath: string, fullPath: string): void {
    const p = this.projects.get(fold(projectPath))
    const d = p?.displayed
    const hasDesktop = Boolean(p?.win && !p.win.isDestroyed())
    const hasRemote = (this.observers.get(fold(projectPath))?.size ?? 0) > 0
    if (!p || !d || (!hasDesktop && !hasRemote) || !p.lastShow) return
    // A page reloads on any file it loaded, itself included; Markdown re-renders on its own
    // text through viewer:live and reloads only the images.
    const changed = fold(fullPath)
    if (p.loadedFiles.has(changed) && (d.kind === 'html' || d.kind === 'model3d' || changed !== fold(d.absolute))) this.schedulePageReload(p)
    if (d.kind === 'model3d') return
    if (fold(fullPath) !== fold(d.absolute)) return
    const seq = p.lastShow.seq
    let live: ViewerLivePayload
    try {
      const content = readForView(d.absolute, d.kind)
      if (d.kind === 'image') live = { seq, relPath: d.relPath, content, startLine: 1 }
      else {
        const slice = sliceRange(content, d.range)
        live = slice
          ? { seq, relPath: d.relPath, content: slice.text, startLine: slice.startLine }
          : { seq, relPath: d.relPath, content: null, startLine: 1, problem: `The range ${describeRange(d.range)} is not in the file any more.` }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!/not found|ENOENT/.test(message)) logEvent('viewer-live-read-failed', { path: d.relPath, message }, 'warn')
      live = { seq, relPath: d.relPath, content: null, startLine: 1, problem: /ENOENT|no such file/i.test(message) ? 'The file was deleted.' : message }
    }
    this.send(p, 'viewer:live', live)
  }
}

export const viewerService = new ViewerService()
