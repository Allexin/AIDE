import { create } from 'zustand'
import { useEditorStore } from './useEditorStore'
import { logManager } from './useLogStore'

let highlightReqCounter = 0

export function normalizeHighlightKey(relPath: string, projectPath: string | null): string {
  const norm = relPath.replace(/\\/g, '/')
  return projectPath?.includes('\\') ? norm.toLowerCase() : norm
}

export function isPathHighlighted(
  highlightedPaths: Set<string>,
  relPath: string,
  projectPath: string | null
): boolean {
  if (highlightedPaths.size === 0) return false
  return highlightedPaths.has(normalizeHighlightKey(relPath, projectPath))
}

interface FileTreeState {
  projectPath: string | null
  /** Currently selected directory shown in the Folder Gallery column (defaults to projectPath). */
  selectedDir: string | null
  // Each loaded directory maps to its direct children (sorted by main process)
  dirContents: Map<string, TreeNode[]>
  expandedDirs: Set<string>
  /** Relative forward-slash paths (case-folded on Windows) visually highlighted by an agent. */
  highlightedPaths: Set<string>
  /** Monotonic sequence incremented on each highlight/jump to trigger scroll & pulse animation. */
  highlightSeq: number
  gitStatus: GitStatusResult | null
  modifiedOnly: boolean
  filterQuery: string
  fileIndexRevision: number
  /** Incremented on FS changes to bust cached image/media thumbnails in Gallery. */
  fsRevision: number
  contextMenu: { x: number; y: number; filePath: string; relativePath: string; isDir: boolean } | null
  loading: boolean
  newFileDraft: { parentPath: string; name: string } | null

  init: (projectPath: string) => Promise<void>
  expandDir: (dirPath: string) => Promise<void>
  collapseDir: (dirPath: string) => void
  selectDir: (dirPath: string) => Promise<void>
  selectFile: (node: TreeNode) => void
  highlightFiles: (relPaths: string[], seq?: number) => Promise<void>
  clearHighlight: () => void
  clearHighlightedPath: (relPath: string) => void
  scrollToHighlight: () => void
  toggleModifiedOnly: () => void
  setFilterQuery: (query: string) => void
  refresh: () => Promise<void>
  updateGitStatus: (status: GitStatusResult) => void
  handleFsChange: (event: { path: string }) => Promise<void>
  setContextMenu: (menu: { x: number; y: number; filePath: string; relativePath: string; isDir: boolean } | null) => void
  setNewFileDraft: (draft: { parentPath: string; name: string } | null) => void
}

export const useFileTreeStore = create<FileTreeState>((set, get) => ({
  projectPath: null,
  selectedDir: null,
  dirContents: new Map(),
  expandedDirs: new Set(),
  highlightedPaths: new Set(),
  highlightSeq: 0,
  gitStatus: null,
  modifiedOnly: false,
  filterQuery: '',
  fileIndexRevision: 0,
  fsRevision: 0,
  contextMenu: null,
  loading: false,
  newFileDraft: null,

  init: async (projectPath: string) => {
    highlightReqCounter++
    set({
      projectPath,
      selectedDir: projectPath,
      loading: true,
      dirContents: new Map(),
      expandedDirs: new Set(),
      highlightedPaths: new Set(),
      highlightSeq: 0
    })

    const [rootNodes, gitStatus] = await Promise.all([
      window.editorApi.readDir(projectPath),
      window.editorApi.getGitStatus()
    ])

    set({
      dirContents: new Map([[projectPath, rootNodes]]),
      gitStatus,
      loading: false
    })

    // Subscribe to push events from main process.
    // No cleanup needed — the window is replaced when project changes.
    window.editorApi.onGitStatusUpdated((status) => get().updateGitStatus(status))
    window.editorApi.onFsChanged((event) => get().handleFsChange(event))
    window.editorApi.onFileIndexUpdated(() =>
      set((state) => ({ fileIndexRevision: state.fileIndexRevision + 1 }))
    )
    window.editorApi.onFileTreeHighlight(({ relPaths, seq }) => {
      void get().highlightFiles(relPaths, seq)
    })
  },

  expandDir: async (dirPath: string) => {
    const { dirContents } = get()
    // Load children only if not already cached
    if (!dirContents.has(dirPath)) {
      const children = await window.editorApi.readDir(dirPath)
      const newContents = new Map(get().dirContents)
      newContents.set(dirPath, children)
      set({ dirContents: newContents })
    }
    const newExpanded = new Set(get().expandedDirs)
    newExpanded.add(dirPath)
    set({ expandedDirs: newExpanded })
  },

  collapseDir: (dirPath: string) => {
    const newExpanded = new Set(get().expandedDirs)
    newExpanded.delete(dirPath)
    set({ expandedDirs: newExpanded })
  },

  selectDir: async (dirPath: string) => {
    set({ selectedDir: dirPath })
    if (!get().dirContents.has(dirPath)) {
      try {
        const children = await window.editorApi.readDir(dirPath)
        const newContents = new Map(get().dirContents)
        newContents.set(dirPath, children)
        set({ dirContents: newContents })
      } catch {
        // Directory may have been removed
      }
    }
  },

  selectFile: (node: TreeNode) => {
    useEditorStore.getState().openFileInEditor(node.path, node.relativePath)
  },

  highlightFiles: async (relPaths: string[], seq?: number) => {
    const reqId = ++highlightReqCounter
    const initial = get()
    const nextSeq = seq ?? initial.highlightSeq + 1
    if (relPaths.length === 0) {
      set({ highlightedPaths: new Set(), highlightSeq: nextSeq })
      return
    }
    const { projectPath } = initial
    if (!projectPath) return

    const sep = projectPath.includes('\\') ? '\\' : '/'
    const normalizedRels = relPaths.map((r) => r.replace(/\\/g, '/'))
    const segments = normalizedRels[0].split('/').filter(Boolean)
    const parentSegments = segments.slice(0, -1)

    const ancestorDirs: string[] = []
    let cur = projectPath
    for (const seg of parentSegments) {
      cur = cur + sep + seg
      ancestorDirs.push(cur)
    }
    const parentDir = ancestorDirs.length > 0 ? ancestorDirs[ancestorDirs.length - 1] : projectPath

    const dirsToRead = new Set<string>()
    if (!initial.dirContents.has(projectPath)) dirsToRead.add(projectPath)
    for (const dir of ancestorDirs) {
      if (!initial.dirContents.has(dir)) dirsToRead.add(dir)
    }
    const cachedParent = initial.dirContents.get(parentDir)
    if (!cachedParent) {
      dirsToRead.add(parentDir)
    } else {
      const existingKeys = new Set(cachedParent.map((n) => normalizeHighlightKey(n.relativePath, projectPath)))
      if (normalizedRels.some((r) => !existingKeys.has(normalizeHighlightKey(r, projectPath)))) {
        dirsToRead.add(parentDir)
      }
    }

    const loaded = new Map<string, TreeNode[]>()
    if (dirsToRead.size > 0) {
      await Promise.all(
        Array.from(dirsToRead).map(async (dir) => {
          try {
            loaded.set(dir, await window.editorApi.readDir(dir))
          } catch {
            // Directory may have been removed before read completed
          }
        })
      )
    }

    if (reqId !== highlightReqCounter) return

    const state = get()
    const newContents = new Map(state.dirContents)
    for (const [dir, nodes] of loaded) {
      newContents.set(dir, nodes)
    }
    const newExpanded = new Set(state.expandedDirs)
    for (const dir of ancestorDirs) {
      newExpanded.add(dir)
    }

    const nextHighlight = new Set(normalizedRels.map((r) => normalizeHighlightKey(r, projectPath)))
    const clearFilter = state.filterQuery.trim().length >= 2

    let disableModifiedOnly = false
    if (state.modifiedOnly) {
      const allChanged = state.gitStatus ? [...state.gitStatus.changed, ...state.gitStatus.untracked] : []
      const allVisible =
        Boolean(state.gitStatus?.available) &&
        normalizedRels.every(
          (rel) =>
            allChanged.includes(rel) ||
            allChanged.some((p) => p.startsWith(rel + '/')) ||
            (state.gitStatus?.untracked.some((p) => p.endsWith('/') && rel.startsWith(p)) ?? false)
        )
      disableModifiedOnly = !allVisible
    }

    set({
      dirContents: newContents,
      expandedDirs: newExpanded,
      highlightedPaths: nextHighlight,
      highlightSeq: Math.max(nextSeq, state.highlightSeq + 1),
      ...(clearFilter ? { filterQuery: '' } : {}),
      ...(disableModifiedOnly ? { modifiedOnly: false } : {})
    })
  },

  clearHighlight: () => {
    highlightReqCounter++
    set({ highlightedPaths: new Set() })
  },

  clearHighlightedPath: (relPath: string) => {
    const { highlightedPaths, projectPath } = get()
    if (highlightedPaths.size === 0) return
    const key = normalizeHighlightKey(relPath, projectPath)
    if (!highlightedPaths.has(key)) return
    const next = new Set(highlightedPaths)
    next.delete(key)
    set({ highlightedPaths: next })
  },

  scrollToHighlight: () => {
    set((s) => (s.highlightedPaths.size > 0 ? { highlightSeq: s.highlightSeq + 1 } : s))
  },

  toggleModifiedOnly: () => set((s) => ({ modifiedOnly: !s.modifiedOnly })),
  setFilterQuery: (filterQuery) => set({ filterQuery }),

  refresh: async () => {
    const { projectPath, expandedDirs, selectedDir, dirContents } = get()
    if (!projectPath) return

    // Re-read root, selectedDir, and all currently expanded directories
    const dirsToRead = Array.from(
      new Set([projectPath, ...(selectedDir ? [selectedDir] : []), ...Array.from(expandedDirs)])
    )
    const newContents = new Map<string, TreeNode[]>()

    await Promise.all(
      dirsToRead.map(async (dir) => {
        // Only re-read dirs that were previously loaded
        if (dir === projectPath || dirContents.has(dir)) {
          try {
            newContents.set(dir, await window.editorApi.readDir(dir))
          } catch {
            // Directory was deleted — drop it silently
          }
        }
      })
    )

    const gitStatus = await window.editorApi.getGitStatus()

    // Log explicit refresh to the Git channel (channel auto-created on first append)
    logManager.append('Git', '> git status')
    if (!gitStatus.available) {
      logManager.append('Git', 'git not available in this directory')
    } else {
      logManager.append(
        'Git',
        `${gitStatus.changed.length + gitStatus.untracked.length} changed, ${gitStatus.deleted.length} deleted`
      )
    }

    set((s) => ({ dirContents: newContents, gitStatus, fsRevision: s.fsRevision + 1 }))
  },

  updateGitStatus: (status: GitStatusResult) => set({ gitStatus: status }),

  handleFsChange: async (event: { path: string }) => {
    const { expandedDirs, selectedDir, projectPath } = get()
    if (!projectPath) return

    const changedPath = event.path
    const lastSep = Math.max(changedPath.lastIndexOf('/'), changedPath.lastIndexOf('\\'))
    const parentDir = lastSep > 0 ? changedPath.substring(0, lastSep) : projectPath

    // Only update directories that are currently loaded/visible
    const isLoaded = parentDir === projectPath || expandedDirs.has(parentDir) || parentDir === selectedDir
    if (!isLoaded) return

    try {
      const newChildren = await window.editorApi.readDir(parentDir)
      const newContents = new Map(get().dirContents)
      newContents.set(parentDir, newChildren)
      const currentHighlights = get().highlightedPaths
      let nextHighlights = currentHighlights
      if (currentHighlights.size > 0) {
        const prefix = parentDir === projectPath
          ? ''
          : parentDir.slice(projectPath.length + 1).replace(/\\/g, '/')
        const childKeys = new Set(newChildren.map((n) => normalizeHighlightKey(n.relativePath, projectPath)))
        const prefixFolded = normalizeHighlightKey(prefix, projectPath)
        for (const key of currentHighlights) {
          const lastSlash = key.lastIndexOf('/')
          const keyParent = lastSlash === -1 ? '' : key.slice(0, lastSlash)
          if (keyParent === prefixFolded && !childKeys.has(key)) {
            if (nextHighlights === currentHighlights) nextHighlights = new Set(currentHighlights)
            nextHighlights.delete(key)
          }
        }
      }
      set((s) => ({
        dirContents: newContents,
        highlightedPaths: nextHighlights,
        fsRevision: s.fsRevision + 1
      }))

      // Close editor if the open file no longer exists in this directory
      const { openFile, closeEditor } = useEditorStore.getState()
      if (openFile) {
        const sep = openFile.includes('\\') ? '\\' : '/'
        const openName = openFile.substring(openFile.lastIndexOf(sep) + 1)
        const openParent = openFile.substring(0, openFile.lastIndexOf(sep))
        if (openParent === parentDir && !newChildren.some((n) => n.name === openName)) {
          closeEditor()
        }
      }
    } catch {
      // Parent directory was deleted — clean up expanded state
      const newExpanded = new Set(get().expandedDirs)
      newExpanded.delete(parentDir)
      const newContents = new Map(get().dirContents)
      newContents.delete(parentDir)
      set((s) => ({
        dirContents: newContents,
        expandedDirs: newExpanded,
        selectedDir: s.selectedDir === parentDir ? projectPath : s.selectedDir,
        fsRevision: s.fsRevision + 1
      }))

      const { openFile, closeEditor } = useEditorStore.getState()
      if (openFile?.startsWith(parentDir)) closeEditor()
    }
  },

  setContextMenu: (menu) => set({ contextMenu: menu }),
  setNewFileDraft: (name) => set({ newFileDraft: name })
}))
