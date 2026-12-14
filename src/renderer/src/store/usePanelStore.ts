import { create } from 'zustand'

interface PanelConfig {
  activePanelRatio: number
  editorSplitRatio?: number
  swapPanelsOnFocus: boolean
  collapsedWidthPx: number
  fileTreeWidthPx: number
  galleryMode?: GalleryMode
  galleryWidthPx?: number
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
  logPanelExpandedHeightPx: number
  // Runtime state
  editorVisible: boolean
  terminalCollapsed: boolean
  logPanelExpanded: boolean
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
  setGalleryWidth: (width: number) => void
  setLogPanelHeight: (height: number) => void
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
  logPanelExpandedHeightPx: 200,

  // Runtime state
  editorVisible: false,
  terminalCollapsed: false,
  logPanelExpanded: false,
  focusedPanel: 'terminal',

  initFromConfig: (config: PanelConfig) =>
    set({
      activePanelRatio: config.activePanelRatio,
      editorSplitRatio: config.editorSplitRatio ?? 0.5,
      swapPanelsOnFocus: config.swapPanelsOnFocus,
      collapsedWidthPx: config.collapsedWidthPx,
      fileTreeWidthPx: config.fileTreeWidthPx,
      galleryMode: config.galleryMode ?? 'auto',
      galleryWidthPx: config.galleryWidthPx ?? 260,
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
  setGalleryMode: (mode: GalleryMode) => set({ galleryMode: mode }),
  setGalleryWidth: (width: number) => set({ galleryWidthPx: width }),
  setLogPanelHeight: (height: number) => set({ logPanelExpandedHeightPx: height }),
  toggleLogPanel: () => set((state) => ({ logPanelExpanded: !state.logPanelExpanded }))
}))
