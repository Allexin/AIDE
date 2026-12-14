import { create } from 'zustand'
import { usePanelStore } from './usePanelStore'

export interface OpenFileOptions {
  line?: number
  column?: number
  preserveFocus?: boolean
}

interface PendingRevealLocation {
  file: string
  line: number
  column: number
  seq: number
}

let revealLocationSeq = 0

interface EditorState {
  openFile: string | null // absolute OS path
  openRelativePath: string | null // forward-slash relative path (for display)
  previewBaseUrl: string | null // aide-preview://<token>/ for project media files
  editorConfig: EditorConfig | null // Monaco editor options from app config
  /** Per-project save mode override; null inherits editorConfig.saveMode. */
  projectSaveMode: EditorSaveMode | null
  openDiffOnLoad: boolean // if true, switch to diff mode after next file load
  triggerDiffNow: boolean // if true, trigger diff on the already-open file
  cursorPosition: { line: number; column: number } | null // for status bar
  currentLanguage: string | null // Monaco language ID of the open file
  pendingRevealLocation: PendingRevealLocation | null

  openFileInEditor: (absolutePath: string, relativePath: string, options?: OpenFileOptions) => void
  clearPendingRevealLocation: () => void
  closeEditor: () => void
  setPreviewBaseUrl: (url: string | null) => void
  setEditorConfig: (config: EditorConfig) => void
  setProjectSaveMode: (mode: EditorSaveMode | null) => void
  setOpenDiffOnLoad: (val: boolean) => void
  setTriggerDiffNow: (val: boolean) => void
  viewDiff: (absolutePath: string, relativePath: string) => void
  setCursorPosition: (pos: { line: number; column: number } | null) => void
  setCurrentLanguage: (lang: string | null) => void
}

export const useEditorStore = create<EditorState>((set, get) => ({
  openFile: null,
  openRelativePath: null,
  previewBaseUrl: null,
  editorConfig: null,
  projectSaveMode: null,
  openDiffOnLoad: false,
  triggerDiffNow: false,
  cursorPosition: null,
  currentLanguage: null,
  pendingRevealLocation: null,

  openFileInEditor: (absolutePath: string, relativePath: string, options?: OpenFileOptions) => {
    const pendingRevealLocation =
      options?.line !== undefined
        ? {
            file: absolutePath,
            line: options.line,
            column: options.column ?? 1,
            seq: ++revealLocationSeq
          }
        : null
    set({ openFile: absolutePath, openRelativePath: relativePath, pendingRevealLocation })
    usePanelStore.getState().setEditorVisible(true, !options?.preserveFocus)
  },

  clearPendingRevealLocation: () => set({ pendingRevealLocation: null }),

  closeEditor: () => {
    set({
      openFile: null,
      openRelativePath: null,
      openDiffOnLoad: false,
      triggerDiffNow: false,
      cursorPosition: null,
      currentLanguage: null,
      pendingRevealLocation: null
    })
    usePanelStore.getState().setEditorVisible(false)
  },

  setPreviewBaseUrl: (url: string | null) => set({ previewBaseUrl: url }),

  setEditorConfig: (config: EditorConfig) => set({ editorConfig: config }),

  setProjectSaveMode: (mode: EditorSaveMode | null) => set({ projectSaveMode: mode }),

  setOpenDiffOnLoad: (val: boolean) => set({ openDiffOnLoad: val }),

  setTriggerDiffNow: (val: boolean) => set({ triggerDiffNow: val }),

  viewDiff: (absolutePath: string, relativePath: string) => {
    const { openFile } = get()
    if (openFile === absolutePath) {
      // File is already open in the editor — signal EditorPanel to load diff immediately
      set({ triggerDiffNow: true })
    } else {
      // Open the file first, then switch to diff after it loads
      set({ openDiffOnLoad: true })
      get().openFileInEditor(absolutePath, relativePath)
    }
  },

  setCursorPosition: (pos) => set({ cursorPosition: pos }),

  setCurrentLanguage: (lang) => set({ currentLanguage: lang })
}))
