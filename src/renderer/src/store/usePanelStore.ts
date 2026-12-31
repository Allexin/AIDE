import { create } from 'zustand'
import { DEFAULT_WEBVIEW_WIDTH_PX } from '../../../shared/webView'
import type { GalleryMode } from '../../../shared/mediaTypes'
import { DEFAULT_TERMINAL_FONT_SIZE, type TerminalFontConfig } from '../../../shared/terminalFont'

export function isGalleryVisible(
  galleryMode: GalleryMode,
  selectedDir: string | null,
  selectedDirHasMedia: boolean,
  galleryDismissedDir: string | null
): boolean {
  if (galleryMode === 'shown') return true
  if (galleryMode === 'auto') {
    return selectedDir !== null && selectedDirHasMedia && galleryDismissedDir !== selectedDir
  }
  return false
}

interface PanelConfig {
  activePanelRatio: number
  editorSplitRatio?: number
  swapPanelsOnFocus: boolean
  collapsedWidthPx: number
  fileTreeWidthPx: number
  galleryMode?: GalleryMode
  galleryWidthPx?: number
  webViewWidthPx?: number
  logPanelExpandedHeightPx: number
}

interface PanelState {
  activePanelRatio: number
  editorSplitRatio: number
  swapPanelsOnFocus: boolean
  collapsedWidthPx: number
  fileTreeWidthPx: number
  galleryMode: GalleryMode
  galleryWidthPx: number
  webViewWidthPx: number
  logPanelExpandedHeightPx: number
  terminalFontConfig: TerminalFontConfig
  // Runtime state
  editorVisible: boolean
  terminalCollapsed: boolean
  logPanelExpanded: boolean
  /** Directory for which Auto gallery was temporarily closed via the × button. */
  galleryDismissedDir: string | null
  /** Which panel is currently "active" (receives the activePanelRatio width when swapPanelsOnFocus is on). */
  focusedPanel: 'editor' | 'terminal'

  // Actions
  initFromConfig: (config: PanelConfig) => void
  setEditorVisible: (visible: boolean, focus?: boolean) => void
  toggleTerminalCollapse: () => void
  focusEditor: () => void
  focusTerminal: () => void
  setSwapPanelsOnFocus: (enabled: boolean) => void
  setActivePanelRatio: (ratio: number) => void
  setEditorSplitRatio: (ratio: number) => void
  setFileTreeWidth: (width: number) => void
  setGalleryMode: (mode: GalleryMode) => void
  closeGallery: (selectedDir: string | null) => void
  clearGalleryDismissed: () => void
  setGalleryWidth: (width: number) => void
  setWebViewWidth: (width: number) => void
  setLogPanelHeight: (height: number) => void
  setTerminalFontConfig: (config: TerminalFontConfig) => void
  toggleLogPanel: () => void
}

export const usePanelStore = create<PanelState>((set) => ({
  // Config defaults — overridden by initFromConfig() on mount
  activePanelRatio: 0.75,
  editorSplitRatio: 0.5,
  swapPanelsOnFocus: true,
  collapsedWidthPx: 20,
  fileTreeWidthPx: 220,
  galleryMode: 'auto',
  galleryWidthPx: 260,
  webViewWidthPx: DEFAULT_WEBVIEW_WIDTH_PX,
  logPanelExpandedHeightPx: 200,
  terminalFontConfig: { fontSize: DEFAULT_TERMINAL_FONT_SIZE, toolScales: {} },

  // Runtime state
  editorVisible: false,
  terminalCollapsed: false,
  logPanelExpanded: false,
  galleryDismissedDir: null,
  focusedPanel: 'terminal',

  initFromConfig: (config: PanelConfig) =>
    set({
      activePanelRatio: config.activePanelRatio,
      editorSplitRatio: config.editorSplitRatio ?? 0.5,
      swapPanelsOnFocus: config.swapPanelsOnFocus,
      collapsedWidthPx: config.collapsedWidthPx,
      fileTreeWidthPx: config.fileTreeWidthPx,
      galleryMode: config.galleryMode ?? 'auto',
      galleryDismissedDir: null,
      galleryWidthPx: config.galleryWidthPx ?? 260,
      webViewWidthPx: config.webViewWidthPx ?? DEFAULT_WEBVIEW_WIDTH_PX,
      logPanelExpandedHeightPx: config.logPanelExpandedHeightPx
    }),

  setEditorVisible: (visible: boolean, focus = true) =>
    set((state) => ({
      editorVisible: visible,
      // Opening a file: focus switches to editor automatically unless caller preserves focus
      focusedPanel: visible && focus ? 'editor' : state.focusedPanel
    })),

  toggleTerminalCollapse: () =>
    set((state) => ({ terminalCollapsed: !state.terminalCollapsed })),

  focusEditor: () => set({ focusedPanel: 'editor' }),
  focusTerminal: () => set({ focusedPanel: 'terminal' }),

  setSwapPanelsOnFocus: (enabled: boolean) => set({ swapPanelsOnFocus: enabled }),
  setActivePanelRatio: (ratio: number) => set({ activePanelRatio: ratio }),
  setEditorSplitRatio: (ratio: number) => set({ editorSplitRatio: ratio }),

  setFileTreeWidth: (width: number) => set({ fileTreeWidthPx: width }),
  setGalleryMode: (mode: GalleryMode) => set({ galleryMode: mode, galleryDismissedDir: null }),
  closeGallery: (selectedDir: string | null) =>
    set({ galleryMode: 'auto', galleryDismissedDir: selectedDir }),
  clearGalleryDismissed: () => set({ galleryDismissedDir: null }),
  setGalleryWidth: (width: number) => set({ galleryWidthPx: width }),
  setWebViewWidth: (width: number) => set({ webViewWidthPx: width }),
  setLogPanelHeight: (height: number) => set({ logPanelExpandedHeightPx: height }),
  setTerminalFontConfig: (config: TerminalFontConfig) => set({ terminalFontConfig: config }),
  toggleLogPanel: () => set((state) => ({ logPanelExpanded: !state.logPanelExpanded }))
}))
