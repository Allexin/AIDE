import { create } from 'zustand'
import type { WebViewState } from '../../../shared/webView'

interface WebViewStoreState {
  state: WebViewState | null
  setState: (state: WebViewState | null) => void
}

export const useWebViewStore = create<WebViewStoreState>((set) => ({
  state: null,
  setState: (state) => set({ state })
}))

/** Connect the editor window to main-process Web View state updates. Returns an unsubscribe. */
export function connectWebViewStore(): () => void {
  void window.editorApi.webViewGetState().then((initial) => {
    if (initial) useWebViewStore.getState().setState(initial)
  })
  return window.editorApi.onWebViewState((next) => {
    useWebViewStore.getState().setState(next)
  })
}
