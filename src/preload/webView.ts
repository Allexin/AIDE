import { contextBridge, ipcRenderer } from 'electron'
import type { WebViewMode, WebViewState } from '../shared/webView'

export interface WebViewWindowAPI {
  getState: () => Promise<WebViewState | null>
  onState: (cb: (state: WebViewState) => void) => () => void
  setMode: (mode: WebViewMode) => Promise<WebViewState | null>
  navigate: (url: string) => Promise<{ ok: true; state: WebViewState } | { ok: false; error: string }>
  close: () => Promise<void>
  toggleDevTools: () => Promise<void>
  openExternal: (url?: string) => Promise<void>
  reportPage: (info: { url?: string; title?: string }) => void
}

const webViewApi: WebViewWindowAPI = {
  getState: () => ipcRenderer.invoke('webview:get-state'),
  onState: (cb) => {
    const handler = (_: unknown, state: WebViewState): void => cb(state)
    ipcRenderer.on('webview:state', handler)
    return () => ipcRenderer.removeListener('webview:state', handler)
  },
  setMode: (mode) => ipcRenderer.invoke('webview:set-mode', mode),
  navigate: (url) => ipcRenderer.invoke('webview:navigate', url),
  close: () => ipcRenderer.invoke('webview:close'),
  toggleDevTools: () => ipcRenderer.invoke('webview:toggle-devtools'),
  openExternal: (url) => ipcRenderer.invoke('webview:open-external', url),
  reportPage: (info) => ipcRenderer.send('webview:report-page', info)
}

contextBridge.exposeInMainWorld('webViewApi', webViewApi)
