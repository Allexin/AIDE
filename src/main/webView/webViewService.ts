import { BrowserWindow, ipcMain, session, shell, type WebContents } from 'electron'
import { createHash } from 'crypto'
import { basename } from 'path'
import { featureEnabled } from '../config/features'
import { readProjectSettings, writeProjectSettings } from '../config/projectConfig'
import { logEvent } from '../diagnostics'
import { readProjectIsolationFlag, redactProjectPathForDiagnostics } from '../config/projectIsolation'
import { createWebViewWindow, saveWebViewBounds } from '../windows/webView'
import {
  fallbackWebViewTitle,
  formatWebViewPartition,
  parseWebViewUrl,
  type WebViewMode,
  type WebViewOpenArgs,
  type WebViewState
} from '../../shared/webView'

/**
 * Per-project built-in Web View service: manages a single browser panel/window per open project,
 * supporting both docked column mode (inside the editor window) and floating owned-window mode,
 * with a per-project persistent partition and full web capabilities (media/mic, WebAudio,
 * autoplay, WebSockets, localStorage) strictly isolated from Electron preload/Node APIs.
 */

interface ProjectWebView {
  projectPath: string
  editorWin: BrowserWindow
  floatWin: BrowserWindow | null
  guest: WebContents | null
  partition: string
  open: boolean
  mode: WebViewMode
  url: string | null
  /** Live URL reported by the guest webview as the user navigates. */
  liveUrl: string | null
  /** Explicit title passed by web_view tool (takes precedence over page title if set). */
  customTitle: string | null
  /** Page title reported by the guest webview. */
  pageTitle: string | null
  lastUrl: string | null
  seq: number
  reloadSeq: number
}

const fold = (p: string): string => (process.platform === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p)

function projectPartition(projectPath: string): string {
  const hash = createHash('sha256').update(fold(projectPath)).digest('hex').slice(0, 12)
  return formatWebViewPartition(hash)
}

function isAllowedWebViewSrc(url: string): boolean {
  if (!url || url === 'about:blank') return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

class WebViewService {
  private readonly projects = new Map<string, ProjectWebView>()
  private readonly configuredPartitions = new Set<string>()
  private installed = false
  private remoteLocked: (tabId: string) => boolean = () => false

  setRemoteLockCheck(check: (tabId: string) => boolean): void {
    this.remoteLocked = check
  }

  install(): void {
    if (this.installed) return
    this.installed = true

    const byWindow = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): ProjectWebView | undefined => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win) return undefined
      for (const p of this.projects.values()) {
        if (p.editorWin === win || p.floatWin === win) return p
      }
      return undefined
    }

    ipcMain.handle('webview:get-state', (event): WebViewState | null => {
      const p = byWindow(event)
      return p ? this.snapshot(p) : null
    })

    ipcMain.handle('webview:set-mode', (event, mode: unknown): WebViewState | null => {
      const p = byWindow(event)
      if (!p || (mode !== 'docked' && mode !== 'float')) return null
      this.setMode(p, mode)
      return this.snapshot(p)
    })

    ipcMain.handle('webview:navigate', (event, rawUrl: unknown): { ok: true; state: WebViewState } | { ok: false; error: string } => {
      const p = byWindow(event)
      if (!p) return { ok: false, error: 'Project is closed.' }
      if (!featureEnabled(p.projectPath, 'webView')) {
        return { ok: false, error: 'Web View is turned off in Settings.' }
      }
      let url: string
      try {
        url = parseWebViewUrl(rawUrl)
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      p.open = true
      p.url = url
      p.liveUrl = url
      p.customTitle = null
      p.pageTitle = null
      p.lastUrl = url
      p.seq++
      this.persistSettings(p, { webViewLastUrl: url })
      this.syncPresentation(p, true)
      return { ok: true, state: this.snapshot(p) }
    })

    ipcMain.handle('webview:close', (event): void => {
      const p = byWindow(event)
      if (p) this.closeProject(p)
    })

    ipcMain.handle('webview:toggle-devtools', (event): void => {
      const p = byWindow(event)
      if (p) this.toggleDevTools(p)
    })

    ipcMain.handle('webview:open-external', (event, rawUrl?: unknown): void => {
      const p = byWindow(event)
      const target = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : (p?.liveUrl ?? p?.url)
      if (target && /^https?:/i.test(target)) {
        void shell.openExternal(target)
      }
    })

    ipcMain.on('webview:report-page', (event, info: unknown) => {
      const p = byWindow(event)
      if (!p || !info || typeof info !== 'object') return
      const data = info as { url?: unknown; title?: unknown }
      if (typeof data.url === 'string' && /^https?:/i.test(data.url)) {
        p.liveUrl = data.url
        if (data.url !== p.lastUrl) {
          p.lastUrl = data.url
          this.persistSettings(p, { webViewLastUrl: data.url })
        }
      }
      if (typeof data.title === 'string' && data.title.trim()) {
        p.pageTitle = data.title.trim()
      }
      this.updateFloatWindowTitle(p)
    })
  }

  attachProject(projectPath: string, editorWin: BrowserWindow): void {
    const partition = projectPartition(projectPath)
    this.ensureSessionConfigured(partition)

    const saved = readProjectSettings(projectPath)
    const mode: WebViewMode = saved.webViewMode === 'float' ? 'float' : 'docked'
    const lastUrl = typeof saved.webViewLastUrl === 'string' && /^https?:/i.test(saved.webViewLastUrl)
      ? saved.webViewLastUrl
      : null

    const entry: ProjectWebView = {
      projectPath,
      editorWin,
      floatWin: null,
      guest: null,
      partition,
      open: false,
      mode,
      url: null,
      liveUrl: null,
      customTitle: null,
      pageTitle: null,
      lastUrl,
      seq: 0,
      reloadSeq: 0
    }
    this.projects.set(fold(projectPath), entry)
    this.attachHostGuards(editorWin.webContents, entry)
  }

  detachProject(projectPath: string): void {
    const p = this.projects.get(fold(projectPath))
    if (!p) return
    this.destroyFloatWindow(p, false)
    p.guest = null
    this.projects.delete(fold(projectPath))
  }

  /** Close Web View for a project if the user disabled the feature in Settings or aide/config.json. */
  closeIfDisabled(projectPath: string): void {
    const p = this.projects.get(fold(projectPath))
    if (!p || !p.open) return
    if (!featureEnabled(projectPath, 'webView')) {
      this.closeProject(p)
    }
  }

  /** Open or reveal Web View on manual user action (menu or TerminalPanel '+' dropdown). */
  openManual(projectPath: string): boolean {
    const p = this.projects.get(fold(projectPath))
    if (!p || !featureEnabled(projectPath, 'webView')) return false
    if (!p.open) {
      p.open = true
      p.url = null
      p.liveUrl = null
      p.customTitle = null
      p.pageTitle = null
      p.seq++
    }
    this.syncPresentation(p, true)
    return true
  }

  /** Agent MCP entry point: open or navigate the project's Web View. */
  openFromAgent(projectPath: string, tabId: string | null, args: WebViewOpenArgs): string {
    const p = this.projects.get(fold(projectPath))
    if (!p) throw new Error('The project is not open in this AIDE.')
    if (!featureEnabled(projectPath, 'webView')) {
      throw new Error('Web View is turned off in Settings.')
    }
    if (tabId && this.remoteLocked(tabId)) {
      throw new Error('web_view is not available in a remote session: the user works with this tab from the remote page and cannot see the desktop Web View.')
    }

    const url = parseWebViewUrl(args.url)
    const explicitTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : null
    const focus = args.focus === true
    const forceReload = args.reload === true
    const alreadyOpenSameUrl = p.open && (p.liveUrl === url || p.url === url)

    if (alreadyOpenSameUrl && !forceReload) {
      if (explicitTitle !== null) p.customTitle = explicitTitle
      this.syncPresentation(p, focus)
      return `Web View is already open at ${url} (${p.mode === 'docked' ? 'docked' : 'floating window'}). Revealed without reloading.`
    }

    p.open = true
    p.url = url
    p.liveUrl = url
    p.customTitle = explicitTitle
    if (!alreadyOpenSameUrl) p.pageTitle = null
    p.lastUrl = url
    if (alreadyOpenSameUrl && forceReload) {
      p.reloadSeq++
    } else {
      p.seq++
    }
    this.persistSettings(p, { webViewLastUrl: url })
    this.syncPresentation(p, focus)

    logEvent('webview-open', {
      projectPath: redactProjectPathForDiagnostics(projectPath, readProjectIsolationFlag(projectPath)),
      mode: p.mode,
      reloaded: alreadyOpenSameUrl && forceReload
    })
    const where = p.mode === 'docked' ? 'docked panel' : 'floating window'
    return alreadyOpenSameUrl && forceReload
      ? `Reloaded ${url} in Web View (${where}).`
      : `Opened ${url} in Web View (${where}).`
  }

  /** Agent MCP entry point: close the project's Web View and unload the page. */
  closeFromAgent(projectPath: string): string {
    const p = this.projects.get(fold(projectPath))
    if (!p) throw new Error('The project is not open in this AIDE.')
    if (!featureEnabled(projectPath, 'webView')) {
      throw new Error('Web View is turned off in Settings.')
    }
    if (!p.open) return 'Web View is already closed.'
    this.closeProject(p)
    return 'Closed Web View and unloaded the page.'
  }

  private closeProject(p: ProjectWebView): void {
    p.open = false
    p.url = null
    p.liveUrl = null
    p.customTitle = null
    p.pageTitle = null
    p.guest = null
    this.destroyFloatWindow(p, true)
    this.broadcastState(p)
  }

  private setMode(p: ProjectWebView, mode: WebViewMode): void {
    if (p.mode === mode) return
    const activeUrl = p.liveUrl ?? p.url
    p.mode = mode
    p.url = activeUrl
    p.seq++
    this.persistSettings(p, { webViewMode: mode })

    if (mode === 'docked') {
      this.destroyFloatWindow(p, true)
      this.broadcastState(p)
      if (!p.editorWin.isDestroyed()) p.editorWin.focus()
    } else {
      // Switching docked -> float: notify editor first so it unmounts docked <webview>
      // before the floating window mounts its own <webview>.
      this.broadcastState(p)
      if (p.open) this.ensureFloatWindow(p, true)
    }
  }

  private syncPresentation(p: ProjectWebView, focus: boolean): void {
    if (!p.open) {
      this.destroyFloatWindow(p, true)
      this.broadcastState(p)
      return
    }

    if (p.mode === 'docked') {
      this.destroyFloatWindow(p, true)
      this.broadcastState(p)
      if (!p.editorWin.isDestroyed()) {
        if (focus) {
          if (p.editorWin.isMinimized()) p.editorWin.restore()
          p.editorWin.focus()
        } else if (!BrowserWindow.getFocusedWindow()) {
          p.editorWin.flashFrame(true)
        }
      }
      return
    }

    // Float mode
    this.broadcastState(p)
    this.ensureFloatWindow(p, focus)
  }

  private ensureFloatWindow(p: ProjectWebView, focus: boolean): void {
    if (!p.floatWin || p.floatWin.isDestroyed()) {
      const win = createWebViewWindow(p.editorWin, p.projectPath, () => this.closeProject(p))
      p.floatWin = win
      this.attachHostGuards(win.webContents, p)
      this.updateFloatWindowTitle(p)
      p.editorWin.once('closed', () => {
        if (!win.isDestroyed()) win.destroy()
      })
      win.once('ready-to-show', () => this.revealFloatWindow(p, focus))
      return
    }
    this.updateFloatWindowTitle(p)
    this.broadcastState(p)
    this.revealFloatWindow(p, focus)
  }

  private revealFloatWindow(p: ProjectWebView, focus: boolean): void {
    const win = p.floatWin
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    if (focus) {
      win.show()
      win.focus()
    } else if (!win.isVisible()) {
      win.showInactive()
    }
    if (!BrowserWindow.getFocusedWindow() && !p.editorWin.isDestroyed()) {
      p.editorWin.flashFrame(true)
    }
  }

  private destroyFloatWindow(p: ProjectWebView, saveBounds: boolean): void {
    const win = p.floatWin
    p.floatWin = null
    if (!win || win.isDestroyed()) return
    if (saveBounds) saveWebViewBounds(win, p.projectPath)
    win.destroy()
  }

  private updateFloatWindowTitle(p: ProjectWebView): void {
    if (!p.floatWin || p.floatWin.isDestroyed()) return
    const label = p.customTitle || p.pageTitle || fallbackWebViewTitle(p.liveUrl ?? p.url)
    p.floatWin.setTitle(`${label} — Web View — ${basename(p.projectPath)}`)
  }

  private snapshot(p: ProjectWebView): WebViewState {
    return {
      open: p.open,
      mode: p.mode,
      url: p.url,
      title: p.customTitle,
      partition: p.partition,
      seq: p.seq,
      reloadSeq: p.reloadSeq,
      lastUrl: p.lastUrl
    }
  }

  private broadcastState(p: ProjectWebView): void {
    const state = this.snapshot(p)
    if (!p.editorWin.isDestroyed()) {
      p.editorWin.webContents.send('webview:state', state)
    }
    if (p.floatWin && !p.floatWin.isDestroyed()) {
      p.floatWin.webContents.send('webview:state', state)
    }
  }

  private toggleDevTools(p: ProjectWebView): void {
    const guest = p.guest
    if (!guest || guest.isDestroyed()) return
    if (guest.isDevToolsOpened()) {
      guest.closeDevTools()
    } else {
      guest.openDevTools({ mode: 'detach' })
    }
  }

  private persistSettings(
    p: ProjectWebView,
    patch: Partial<{ webViewMode: WebViewMode; webViewLastUrl: string }>
  ): void {
    try {
      const current = readProjectSettings(p.projectPath)
      writeProjectSettings(p.projectPath, { ...current, ...patch })
    } catch {
      /* persistence is best-effort */
    }
  }

  /** Configure per-project webview partition session: full web permissions, isolated from Electron. */
  private ensureSessionConfigured(partition: string): void {
    if (this.configuredPartitions.has(partition)) return
    this.configuredPartitions.add(partition)
    const ses = session.fromPartition(partition)
    ses.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(true)
    })
    ses.setPermissionCheckHandler(() => true)
    ses.setDevicePermissionHandler(() => true)
  }

  /**
   * Enforce strict security boundary on every `<webview>` mounted in the editor or float window:
   * no preload, no Node integration, sandboxed renderer, forced project partition, autoplay enabled.
   */
  private attachHostGuards(hostContents: WebContents, p: ProjectWebView): void {
    hostContents.on('will-attach-webview', (event, webPreferences, params) => {
      if (!featureEnabled(p.projectPath, 'webView')) {
        event.preventDefault()
        return
      }
      // Strip any preload script: guest pages must never receive Electron/Node bridges.
      delete webPreferences.preload
      delete (webPreferences as unknown as Record<string, unknown>).preloadURL

      webPreferences.nodeIntegration = false
      webPreferences.nodeIntegrationInSubFrames = false
      webPreferences.contextIsolation = true
      webPreferences.sandbox = true
      webPreferences.webSecurity = true
      webPreferences.autoplayPolicy = 'no-user-gesture-required'
      webPreferences.partition = p.partition

      if (!isAllowedWebViewSrc(params.src ?? '')) {
        event.preventDefault()
      }
    })

    hostContents.on('did-attach-webview', (_event, guest) => {
      p.guest = guest
      guest.once('destroyed', () => {
        if (p.guest === guest) p.guest = null
      })

      // External popups (target="_blank" / window.open) open in the OS browser.
      guest.setWindowOpenHandler(({ url }) => {
        if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
        return { action: 'deny' }
      })

      // Allow normal http(s) navigation; block local file:// or internal custom schemes.
      guest.on('will-navigate', (event, url) => {
        if (!isAllowedWebViewSrc(url)) event.preventDefault()
      })

      // DevTools and reload shortcuts directly inside the focused guest webview.
      guest.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return
        const key = input.key.toLowerCase()
        const isDevTools =
          input.key === 'F12' ||
          ((input.control || input.meta) && input.shift && key === 'i')
        if (isDevTools) {
          event.preventDefault()
          this.toggleDevTools(p)
          return
        }
        const isHardReload = (input.control || input.meta) && input.shift && key === 'r'
        const isReload =
          input.key === 'F5' ||
          ((input.control || input.meta) && !input.shift && !input.alt && key === 'r')
        if (isHardReload) {
          event.preventDefault()
          guest.reloadIgnoringCache()
        } else if (isReload) {
          event.preventDefault()
          guest.reload()
        }
      })
    })
  }
}

export const webViewService = new WebViewService()
