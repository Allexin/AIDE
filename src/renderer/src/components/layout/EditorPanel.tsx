import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { OnMount } from '@monaco-editor/react'
import type * as MonacoNS from 'monaco-editor'
import { useEditorStore } from '../../store/useEditorStore'
import { usePanelStore } from '../../store/usePanelStore'
import { useFileTreeStore } from '../../store/useFileTreeStore'
import { logManager } from '../../store/useLogStore'
import BinaryViewer, { type BinaryViewKind } from '../editor/BinaryViewer'
import { shouldMountDiffEditor, shouldMountMonaco } from '../editor/monacoActivation'
import { formatFileSize, getMediaKind, isBinaryMediaKind, isMarkdownFile } from '../../../../shared/mediaTypes'

const MonacoSurface = React.lazy(() => import('../editor/MonacoSurface'))

const LOG_CH = 'Editor Debug'
function editorLog(msg: string): void {
  logManager.append(LOG_CH, msg)
}

// ── Language detection ────────────────────────────────────────────────────────

const LANG_MAP: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  md: 'markdown',
  markdown: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  c: 'c',
  h: 'c',
  cs: 'csharp',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  sql: 'sql',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  r: 'r',
  dockerfile: 'dockerfile',
  graphql: 'graphql',
  gql: 'graphql'
}

function getLanguage(filePath: string): string {
  const name = filePath.split(/[/\\]/).pop() ?? ''
  if (name.toLowerCase() === 'dockerfile') return 'dockerfile'
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return LANG_MAP[ext] ?? 'plaintext'
}

// ── Dialog cooldown hook ──────────────────────────────────────────────────────

function useDialogCooldown(ms = 1000): boolean {
  const [ready, setReady] = React.useState(false)
  React.useEffect(() => {
    const id = setTimeout(() => setReady(true), ms)
    return () => clearTimeout(id)
  }, [ms])
  return ready
}

// ── Notification beep ─────────────────────────────────────────────────────────

function playBeep(): void {
  try {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.type = 'sine'
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.18, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18)
    osc.start()
    osc.stop(ctx.currentTime + 0.18)
  } catch {
    // AudioContext unavailable
  }
}

// ── Modal overlay ─────────────────────────────────────────────────────────────

function Modal({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'rgba(0,0,0,0.6)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      <div
        style={{
          background: '#252526',
          border: '1px solid #454545',
          borderRadius: 6,
          padding: '20px 24px',
          minWidth: 340,
          maxWidth: 480,
          boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
          color: '#cccccc',
          fontSize: 13
        }}
      >
        {children}
      </div>
    </div>
  )
}

const dialogBtnBase: React.CSSProperties = {
  border: '1px solid #555',
  borderRadius: 3,
  padding: '5px 14px',
  fontSize: 12,
  cursor: 'pointer',
  color: '#cccccc',
  background: '#3c3c3c'
}

// ── Large file dialog ─────────────────────────────────────────────────────────

function LargeFileDialog({
  sizeMb,
  onOpen,
  onCancel
}: {
  sizeMb: number
  onOpen: () => void
  onCancel: () => void
}): React.ReactElement {
  return (
    <Modal>
      <p style={{ margin: '0 0 14px 0', lineHeight: 1.5 }}>
        This file is <strong>{sizeMb.toFixed(1)} MB</strong>. Opening large files may cause
        performance issues. Open anyway?
      </p>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button style={dialogBtnBase} onClick={onCancel}>
          No
        </button>
        <button style={{ ...dialogBtnBase, background: '#0e639c', borderColor: '#0e639c' }} onClick={onOpen}>
          Yes
        </button>
      </div>
    </Modal>
  )
}

// ── Conflict dialog ───────────────────────────────────────────────────────────

function ConflictDialog({
  filePath,
  onReload,
  onKeepMine,
  onBackup
}: {
  filePath: string
  onReload: () => void
  onKeepMine: () => void
  onBackup: () => void
}): React.ReactElement {
  const ready = useDialogCooldown()
  const name = filePath.split(/[/\\]/).pop() ?? filePath
  return (
    <Modal>
      <p style={{ margin: '0 0 6px 0', fontWeight: 600, fontSize: 14 }}>File conflict</p>
      <p style={{ margin: '0 0 16px 0', color: '#9d9d9d', lineHeight: 1.5 }}>
        <strong style={{ color: '#cccccc' }}>{name}</strong> was modified externally while you
        were editing it.
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button style={{ ...dialogBtnBase, opacity: ready ? 1 : 0.4 }} disabled={!ready} onClick={onReload}>
          Reload <span style={{ color: '#7a7a7a', fontSize: 11 }}>(Discard my changes)</span>
        </button>
        <button style={{ ...dialogBtnBase, opacity: ready ? 1 : 0.4 }} disabled={!ready} onClick={onKeepMine}>
          Keep mine <span style={{ color: '#7a7a7a', fontSize: 11 }}>(Discard external edit)</span>
        </button>
        <button style={{ ...dialogBtnBase, opacity: ready ? 1 : 0.4 }} disabled={!ready} onClick={onBackup}>
          Backup &amp; Open
        </button>
      </div>
    </Modal>
  )
}

// ── Save dialog ───────────────────────────────────────────────────────────────

function SaveDialog({
  filePath,
  onSave,
  onDiscard,
  onKeepEditing
}: {
  filePath: string
  onSave: () => void
  onDiscard: () => void
  onKeepEditing: () => void
}): React.ReactElement {
  const ready = useDialogCooldown()
  const name = filePath.split(/[/\\]/).pop() ?? filePath
  return (
    <Modal>
      <p style={{ margin: '0 0 6px 0', fontWeight: 600, fontSize: 14 }}>Unsaved changes</p>
      <p style={{ margin: '0 0 16px 0', color: '#9d9d9d', lineHeight: 1.5 }}>
        <strong style={{ color: '#cccccc' }}>{name}</strong> has unsaved changes.
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button
          style={{ ...dialogBtnBase, background: '#0e639c', borderColor: '#0e639c', opacity: ready ? 1 : 0.4 }}
          disabled={!ready}
          onClick={onSave}
        >
          Save
        </button>
        <button style={{ ...dialogBtnBase, opacity: ready ? 1 : 0.4 }} disabled={!ready} onClick={onDiscard}>
          Discard changes
        </button>
        <button style={{ ...dialogBtnBase, opacity: ready ? 1 : 0.4 }} disabled={!ready} onClick={onKeepEditing}>
          Keep editing
        </button>
      </div>
      <p style={{ margin: '12px 0 0', fontSize: 11, color: '#858585', lineHeight: 1.4 }}>
        You can switch save behavior (Auto / Ask / Read-only) in the file header or in Settings.
      </p>
    </Modal>
  )
}

// ── No-diff dialog ────────────────────────────────────────────────────────────

function NoDiffDialog({
  reason,
  source,
  onOpenEditor,
  onOk
}: {
  reason: 'identical' | 'untracked'
  source: 'button' | 'context'
  onOpenEditor: () => void
  onOk: () => void
}): React.ReactElement {
  const msg =
    reason === 'identical'
      ? 'File has not changed since last commit.'
      : 'File is not tracked by git — there is no diff to show.'
  return (
    <Modal>
      <p style={{ margin: '0 0 16px 0', lineHeight: 1.5 }}>{msg}</p>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        {source === 'context' ? (
          <>
            <button style={dialogBtnBase} onClick={onOk}>
              Cancel
            </button>
            <button
              style={{ ...dialogBtnBase, background: '#0e639c', borderColor: '#0e639c' }}
              onClick={onOpenEditor}
            >
              Open Editor
            </button>
          </>
        ) : (
          <button style={{ ...dialogBtnBase, background: '#0e639c', borderColor: '#0e639c' }} onClick={onOk}>
            OK
          </button>
        )}
      </div>
    </Modal>
  )
}

// ── EditorPanel ───────────────────────────────────────────────────────────────

interface EditorPanelProps {
  style?: React.CSSProperties
}

const headerBtnStyle: React.CSSProperties = {
  background: 'none',
  border: '1px solid #3d3d3d',
  color: '#cccccc',
  cursor: 'pointer',
  fontSize: 12,
  padding: '2px 7px',
  borderRadius: 3,
  lineHeight: 1.4,
  flexShrink: 0
}

type PendingSaveAction =
  | { type: 'switch'; nextFile: string; nextRelativePath: string | null }
  | { type: 'close' }
  | { type: 'set-readonly' }
  | null

export default function EditorPanel({ style }: EditorPanelProps): React.ReactElement {
  const {
    openFile,
    openRelativePath,
    previewBaseUrl,
    editorConfig,
    projectSaveMode,
    openDiffOnLoad,
    triggerDiffNow,
    pendingRevealLocation,
    setOpenDiffOnLoad,
    setTriggerDiffNow,
    setProjectSaveMode,
    closeEditor,
    openFileInEditor
  } = useEditorStore()
  const { focusEditor } = usePanelStore()

  const effectiveSaveMode: EditorSaveMode = projectSaveMode ?? editorConfig?.saveMode ?? 'ask'
  const effectiveSaveModeRef = useRef<EditorSaveMode>(effectiveSaveMode)
  effectiveSaveModeRef.current = effectiveSaveMode

  // ── Monaco refs ─────────────────────────────────────────────────────────────
  const editorRef = useRef<MonacoNS.editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<typeof MonacoNS | null>(null)

  // ── File state refs ─────────────────────────────────────────────────────────
  // loadedFileRef tracks what file is actually rendered in Monaco (may lag openFile briefly)
  const loadedFileRef = useRef<string | null>(null)
  const loadedRelativePathRef = useRef<string | null>(null)
  const diskContentRef = useRef<string>('')
  const diskMtimeRef = useRef<number>(0)
  // Used when loadFile runs before Monaco mounts
  const pendingContentRef = useRef<string | null>(null)
  const pendingLangRef = useRef<string | null>(null)

  // ── Dirty flag ──────────────────────────────────────────────────────────────
  const dirtyRef = useRef(false)
  const [isDirty, setIsDirty] = useState(false)
  const setDirty = useCallback((val: boolean) => {
    dirtyRef.current = val
    setIsDirty(val)
  }, [])

  // ── Conflict / save-dialog refs ─────────────────────────────────────────────
  // conflictSuppressedRef: true while any modal dialog is open (save or conflict)
  const conflictSuppressedRef = useRef<boolean>(false)
  // saveDialogOpenRef: true specifically when the save dialog (not conflict) is showing
  const saveDialogOpenRef = useRef<boolean>(false)
  const pendingSaveActionRef = useRef<PendingSaveAction>(null)
  // True while user interacts with the save-mode select in the header (suppresses blur prompt)
  const headerControlFocusedRef = useRef<boolean>(false)
  const conflictDiskContentRef = useRef<string>('')
  const conflictDiskMtimeRef = useRef<number>(0)

  // ── Large file ref ──────────────────────────────────────────────────────────
  const pendingLargeFileRef = useRef<{ path: string; content: string; mtime: number } | null>(null)

  // ── UI state ────────────────────────────────────────────────────────────────
  const [diffMode, setDiffMode] = useState(false)
  const [language, setLanguage] = useState('plaintext')
  const [headContent, setHeadContent] = useState<string>('')
  const [diffDiskContent, setDiffDiskContent] = useState<string>('')
  const [largeFileSizeMb, setLargeFileSizeMb] = useState<number | null>(null)
  const [showSaveDialog, setShowSaveDialog] = useState(false)
  const [showConflict, setShowConflict] = useState(false)
  const [noDiffState, setNoDiffState] = useState<{
    reason: 'identical' | 'untracked'
    source: 'button' | 'context'
  } | null>(null)
  const [binaryView, setBinaryView] = useState<{ kind: BinaryViewKind; size: number; mtime: number } | null>(null)
  const binaryViewRef = useRef<{ kind: BinaryViewKind; size: number; mtime: number } | null>(null)
  binaryViewRef.current = binaryView
  const [previewMode, setPreviewMode] = useState<'preview' | 'code'>('preview')
  const [markdownPreviewContent, setMarkdownPreviewContent] = useState<string>('')
  const [imageDims, setImageDims] = useState<{ width: number; height: number } | null>(null)
  const [hasTextContent, setHasTextContent] = useState(false)
  const [monacoActivated, setMonacoActivated] = useState(false)
  const [diffActivated, setDiffActivated] = useState(false)

  const isDualMode = binaryView?.kind === 'svg' || binaryView?.kind === 'markdown'
  const isShowingBinary = binaryView !== null && !(isDualMode && previewMode === 'code')
  const mountMonaco = shouldMountMonaco({
    hasTextContent,
    isShowingBinary,
    diffMode,
    alreadyActivated: monacoActivated
  })
  const mountDiff = shouldMountDiffEditor(diffMode, diffActivated)

  useEffect(() => {
    if (mountMonaco && !monacoActivated) setMonacoActivated(true)
  }, [mountMonaco, monacoActivated])

  useEffect(() => {
    if (mountDiff && !diffActivated) setDiffActivated(true)
  }, [mountDiff, diffActivated])

  // ── Sibling navigation for previewed files (← / →) ──────────────────────────
  const dirContents = useFileTreeStore((s) => s.dirContents)
  const siblings = useMemo((): TreeNode[] => {
    if (!openFile || !binaryView) return []
    const lastSep = Math.max(openFile.lastIndexOf('/'), openFile.lastIndexOf('\\'))
    if (lastSep <= 0) return []
    const parentDir = openFile.slice(0, lastSep)
    const nodes = (dirContents.get(parentDir) ?? []).filter((n) => n.type === 'file')
    if (nodes.length === 0) return []
    const kind = binaryView.kind
    if (kind === 'image' || kind === 'svg') {
      return nodes.filter((n) => {
        const mk = getMediaKind(n.name)
        return mk === 'image' || mk === 'svg'
      })
    }
    if (kind === 'audio' || kind === 'video' || kind === 'model3d') {
      return nodes.filter((n) => getMediaKind(n.name) === kind)
    }
    if (kind === 'markdown') {
      return nodes.filter((n) => isMarkdownFile(n.name))
    }
    return nodes
  }, [openFile, binaryView, dirContents])

  const siblingIndex = useMemo(
    () => (openFile ? siblings.findIndex((n) => n.path === openFile) : -1),
    [siblings, openFile]
  )

  const stepSibling = useCallback(
    (delta: -1 | 1) => {
      if (siblings.length <= 1 || siblingIndex < 0) return
      const nextIdx = (siblingIndex + delta + siblings.length) % siblings.length
      const next = siblings[nextIdx]
      if (next) openFileInEditor(next.path, next.relativePath)
    },
    [siblings, siblingIndex, openFileInEditor]
  )

  useEffect(() => {
    if (!isShowingBinary || siblings.length <= 1) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      if (usePanelStore.getState().focusedPanel !== 'editor') return
      const target = e.target as HTMLElement | null
      if (target) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'AUDIO' || tag === 'VIDEO' || target.isContentEditable) {
          return
        }
      }
      e.preventDefault()
      stepSibling(e.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isShowingBinary, siblings.length, stepSibling])

  // ── Apply loaded content to Monaco ─────────────────────────────────────────

  const applyPendingReveal = useCallback((editor: MonacoNS.editor.IStandaloneCodeEditor): boolean => {
    const pending = useEditorStore.getState().pendingRevealLocation
    if (!pending || pending.file !== loadedFileRef.current) return false
    const model = editor.getModel()
    if (!model) return false
    const line = Math.min(Math.max(1, pending.line), model.getLineCount())
    const maxCol = model.getLineMaxColumn(line)
    const column = Math.min(Math.max(1, pending.column), maxCol)
    editor.setPosition({ lineNumber: line, column })
    editor.revealLineInCenter(line)
    useEditorStore.getState().clearPendingRevealLocation()
    return true
  }, [])

  const applyFileToEditor = useCallback(
    (filePath: string, content: string, mtime: number) => {
      const currentOpenFile = useEditorStore.getState().openFile
      editorLog(`applyFileToEditor path=${filePath} len=${content.length} openFile=${currentOpenFile} loadedFile=${loadedFileRef.current} mounted=${!!editorRef.current}`)
      if (filePath !== currentOpenFile) {
        editorLog(`STALE apply: path=${filePath} but openFile=${currentOpenFile} — skipping`)
        return
      }
      loadedFileRef.current = filePath
      loadedRelativePathRef.current = useEditorStore.getState().openRelativePath
      diskContentRef.current = content
      diskMtimeRef.current = mtime
      setHasTextContent(true)
      setDirty(false)
      const lang = getLanguage(filePath)
      setLanguage(lang)
      useEditorStore.getState().setCurrentLanguage(lang)

      if (editorRef.current && monacoRef.current) {
        const current = editorRef.current.getValue()
        const contentChanged = current !== content
        if (contentChanged) {
          editorLog(`setValue len=${content.length} (was ${current.length})`)
          editorRef.current.setValue(content)
          // setValue fires onDidChangeModelContent synchronously → dirtyRef becomes true.
          // Reset it here since this change came from disk, not the user.
          setDirty(false)
        } else {
          editorLog(`setValue skipped — content identical`)
        }
        const model = editorRef.current.getModel()
        if (model) monacoRef.current.editor.setModelLanguage(model, lang)
        if (!applyPendingReveal(editorRef.current) && contentChanged) {
          editorRef.current.setScrollPosition({ scrollTop: 0 })
        }
      } else {
        // Monaco not mounted yet; content applied in onMount
        pendingContentRef.current = content
        pendingLangRef.current = lang
        editorLog(`Monaco not mounted, stored as pending`)
      }
    },
    [setDirty, applyPendingReveal]
  )

  // ── Diff loading ────────────────────────────────────────────────────────────

  const loadDiff = useCallback(
    async (filePath: string, diskContent: string, source: 'button' | 'context') => {
      const relPath = useEditorStore.getState().openRelativePath
      if (!relPath) return

      const headResult = await window.editorApi.gitShowHead(relPath)

      if ('error' in headResult) {
        setNoDiffState({
          reason: headResult.error === 'untracked' ? 'untracked' : 'identical',
          source
        })
        return
      }

      // Check if HEAD content matches disk — no changes to show
      if (headResult.content === diskContent) {
        setNoDiffState({ reason: 'identical', source })
        return
      }

      setHeadContent(headResult.content)
      setDiffDiskContent(diskContent)
      setDiffMode(true)
    },
    []
  )

  // ── File loading ────────────────────────────────────────────────────────────

  const loadFile = useCallback(
    (filePath: string) => {
      editorLog(`loadFile path=${filePath} openFile=${useEditorStore.getState().openFile}`)
      const readResult = window.editorApi.readFile(filePath)
      if ('error' in readResult) {
        editorLog(`readFile ERROR for ${filePath}: ${readResult.error}`)
        return
      }

      const mediaKind = getMediaKind(filePath)
      if (isBinaryMediaKind(mediaKind) || readResult.isBinary) {
        const kind: BinaryViewKind = mediaKind ?? 'binary'
        editorLog(`loadFile: binary/media file (${kind}), opening in read-only viewer`)
        loadedFileRef.current = filePath
        loadedRelativePathRef.current = useEditorStore.getState().openRelativePath
        diskContentRef.current = ''
        diskMtimeRef.current = readResult.mtime
        pendingContentRef.current = null
        pendingLangRef.current = null
        setHasTextContent(false)
        setDirty(false)
        setDiffMode(false)
        setImageDims(null)
        setBinaryView({ kind, size: readResult.size, mtime: readResult.mtime })
        useEditorStore.getState().setCursorPosition(null)
        useEditorStore
          .getState()
          .setCurrentLanguage(
            kind === 'pdf' ? 'PDF' : kind === 'model3d' ? '3D Model' : kind.charAt(0).toUpperCase() + kind.slice(1)
          )
        return
      }

      const maxBytes = (editorConfig?.maxFileSizeMb ?? 5) * 1024 * 1024
      if (readResult.size > maxBytes) {
        pendingLargeFileRef.current = { path: filePath, content: readResult.content, mtime: readResult.mtime }
        setLargeFileSizeMb(readResult.size / (1024 * 1024))
        return
      }

      const isMd = isMarkdownFile(filePath)
      if (mediaKind === 'svg') {
        setBinaryView({ kind: 'svg', size: readResult.size, mtime: readResult.mtime })
        setPreviewMode('preview')
        setImageDims(null)
      } else if (isMd) {
        setBinaryView({ kind: 'markdown', size: readResult.size, mtime: readResult.mtime })
        setPreviewMode('preview')
        setMarkdownPreviewContent(readResult.content)
        setImageDims(null)
      } else {
        setBinaryView(null)
        setImageDims(null)
      }

      applyFileToEditor(filePath, readResult.content, readResult.mtime)
      setDiffMode(false)

      // If openDiffOnLoad was set (from "View Diff" context menu), load diff now
      const shouldDiff = useEditorStore.getState().openDiffOnLoad
      if (shouldDiff) {
        setOpenDiffOnLoad(false)
        if (mediaKind === 'svg' || isMd) setPreviewMode('code')
        loadDiff(filePath, readResult.content, 'context')
      }
    },
    [editorConfig, applyFileToEditor, loadDiff, setOpenDiffOnLoad]
  )

  // ── Save & save-mode helpers ───────────────────────────────────────────────

  const saveFile = useCallback((filePath: string, content: string): void => {
    const result = window.editorApi.writeFile(filePath, content)
    if ('error' in result) return
    if (loadedFileRef.current === filePath) {
      diskContentRef.current = content
      diskMtimeRef.current = result.mtime
      setDirty(false)
    }
  }, [setDirty])

  const openSaveDialog = useCallback((action: PendingSaveAction): void => {
    if (conflictSuppressedRef.current) return
    pendingSaveActionRef.current = action
    conflictSuppressedRef.current = true
    saveDialogOpenRef.current = true
    playBeep()
    setShowSaveDialog(true)
  }, [])

  const applyProjectSaveMode = useCallback((mode: EditorSaveMode): void => {
    setProjectSaveMode(mode)
    void window.editorApi.saveProjectSaveMode(mode)
  }, [setProjectSaveMode])

  const handleManualSave = useCallback((): void => {
    const filePath = loadedFileRef.current
    if (!filePath || !editorRef.current || !dirtyRef.current) return
    saveFile(filePath, editorRef.current.getValue())
  }, [saveFile])

  const handleManualSaveRef = useRef<() => void>(() => {})
  useEffect(() => {
    handleManualSaveRef.current = handleManualSave
  }, [handleManualSave])

  // Sync readOnly option into mounted Monaco instance whenever effectiveSaveMode changes
  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly: effectiveSaveMode === 'readonly' })
  }, [effectiveSaveMode])

  // ── React to openFile changes ───────────────────────────────────────────────

  useEffect(() => {
    editorLog(`openFile effect: openFile=${openFile} loadedFile=${loadedFileRef.current}`)
    if (!openFile) {
      // Editor is being closed
      loadedFileRef.current = null
      loadedRelativePathRef.current = null
      pendingContentRef.current = null
      pendingLangRef.current = null
      setHasTextContent(false)
      setDirty(false)
      setDiffMode(false)
      setNoDiffState(null)
      setLargeFileSizeMb(null)
      pendingLargeFileRef.current = null
      setBinaryView(null)
      setImageDims(null)
      setPreviewMode('preview')
      setMarkdownPreviewContent('')
      useEditorStore.getState().setCursorPosition(null)
      useEditorStore.getState().setCurrentLanguage(null)
      return
    }

    // Already displaying this file (e.g. after reverting a cancelled switch)
    if (openFile === loadedFileRef.current) {
      return
    }

    // Handle unsaved changes on the previous file before loading the new one
    const prevFile = loadedFileRef.current
    if (prevFile && prevFile !== openFile && editorRef.current && dirtyRef.current) {
      if (effectiveSaveModeRef.current === 'ask') {
        openSaveDialog({
          type: 'switch',
          nextFile: openFile,
          nextRelativePath: useEditorStore.getState().openRelativePath
        })
        return
      }
      if (effectiveSaveModeRef.current === 'auto') {
        editorLog(`auto-saving previous file: ${prevFile}`)
        saveFile(prevFile, editorRef.current.getValue())
      }
    }

    setLargeFileSizeMb(null)
    pendingLargeFileRef.current = null
    setNoDiffState(null)

    loadFile(openFile)
  }, [openFile]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── React to triggerDiffNow (file already open, View Diff from context menu)
  useEffect(() => {
    if (!triggerDiffNow) return
    setTriggerDiffNow(false)
    const filePath = loadedFileRef.current
    if (filePath) {
      if (binaryViewRef.current?.kind === 'svg' || binaryViewRef.current?.kind === 'markdown') {
        setPreviewMode('code')
      }
      loadDiff(filePath, diskContentRef.current, 'context')
    }
  }, [triggerDiffNow, setTriggerDiffNow, loadDiff])

  // ── React to pendingRevealLocation when the target file is already loaded
  useEffect(() => {
    if (!pendingRevealLocation || !editorRef.current) return
    applyPendingReveal(editorRef.current)
  }, [pendingRevealLocation, applyPendingReveal])

  // Blur handler stored in ref so the onMount registration always calls the latest version
  const handleBlurRef = useRef<() => void>(() => {})
  useEffect(() => {
    handleBlurRef.current = () => {
      if (conflictSuppressedRef.current) return // any dialog already open
      if (headerControlFocusedRef.current) return // user clicked the header save-mode select
      if (!dirtyRef.current) return
      const filePath = loadedFileRef.current
      if (!filePath || !editorRef.current) return
      if (effectiveSaveModeRef.current === 'auto') {
        saveFile(filePath, editorRef.current.getValue())
        return
      }
      if (effectiveSaveModeRef.current === 'ask') {
        openSaveDialog(null)
      }
    }
  })

  // ── External modification (FS watcher) ──────────────────────────────────────

  useEffect(() => {
    const unsub = window.editorApi.onFsChanged((event) => {
      const changedPath = event.path
      if (changedPath !== loadedFileRef.current) return

      editorLog(`onFsChanged path=${changedPath} suppressed=${conflictSuppressedRef.current} saveDialog=${saveDialogOpenRef.current}`)
      const result = window.editorApi.readFile(changedPath)
      if ('error' in result) return // File deleted — FileTreeStore will close the editor

      // Ignore if mtime hasn't advanced (means this was triggered by our own save)
      if (result.mtime <= diskMtimeRef.current) {
        editorLog(`onFsChanged ignored — mtime not advanced (${result.mtime} <= ${diskMtimeRef.current})`)
        return
      }

      // Binary/media files: silently refresh preview URL with new mtime
      if (binaryViewRef.current && binaryViewRef.current.kind !== 'svg' && binaryViewRef.current.kind !== 'markdown') {
        diskMtimeRef.current = result.mtime
        setBinaryView({ kind: binaryViewRef.current.kind, size: result.size, mtime: result.mtime })
        return
      }
      if (binaryViewRef.current?.kind === 'svg' || binaryViewRef.current?.kind === 'markdown') {
        setBinaryView({ kind: binaryViewRef.current.kind, size: result.size, mtime: result.mtime })
        if (binaryViewRef.current.kind === 'markdown' && !dirtyRef.current) {
          setMarkdownPreviewContent(result.content)
        }
      }

      if (conflictSuppressedRef.current) {
        if (saveDialogOpenRef.current) {
          // FS change arrived while save dialog is open → transition to conflict dialog
          editorLog(`onFsChanged: save dialog open, transitioning to conflict dialog`)
          const pending = pendingSaveActionRef.current
          pendingSaveActionRef.current = null
          if (pending?.type === 'switch' && loadedFileRef.current) {
            useEditorStore.setState({
              openFile: loadedFileRef.current,
              openRelativePath: loadedRelativePathRef.current
            })
          }
          conflictDiskContentRef.current = result.content
          conflictDiskMtimeRef.current = result.mtime
          saveDialogOpenRef.current = false
          setShowSaveDialog(false)
          setShowConflict(true)
          // conflictSuppressedRef stays true (conflict dialog now owns it)
        }
        // else: conflict dialog already open, ignore further FS changes
        return
      }

      if (!editorRef.current) {
        // Monaco has not mounted yet (e.g. viewing Markdown/SVG preview or loading lazy chunk):
        // keep disk state and pending content fresh so switching to Code/Diff sees the latest file.
        diskContentRef.current = result.content
        diskMtimeRef.current = result.mtime
        if (pendingContentRef.current !== null) {
          pendingContentRef.current = result.content
        }
        return
      }
      const hasLocalChanges = dirtyRef.current

      if (!hasLocalChanges) {
        // Silent reload: user has no pending edits
        editorLog(`onFsChanged silent reload len=${result.content.length}`)
        applyFileToEditor(changedPath, result.content, result.mtime)
      } else {
        // Conflict: store the new disk state for the conflict dialog
        conflictDiskContentRef.current = result.content
        conflictDiskMtimeRef.current = result.mtime
        conflictSuppressedRef.current = true
        setShowConflict(true)
      }
    })
    return unsub
  }, [applyFileToEditor])

  // ── Conflict resolution ─────────────────────────────────────────────────────

  const handleConflictReload = (): void => {
    const filePath = loadedFileRef.current
    if (filePath) {
      applyFileToEditor(filePath, conflictDiskContentRef.current, conflictDiskMtimeRef.current)
    }
    conflictSuppressedRef.current = false
    setShowConflict(false)
  }

  const handleConflictKeepMine = (): void => {
    if (!loadedFileRef.current || !editorRef.current) return
    saveFile(loadedFileRef.current, editorRef.current.getValue())
    conflictSuppressedRef.current = false
    setShowConflict(false)
  }

  const handleConflictBackup = (): void => {
    if (!loadedFileRef.current || !editorRef.current || !openRelativePath) return
    const content = editorRef.current.getValue()
    const timestamp = Date.now()
    const backupAbsPath = `${loadedFileRef.current}.${timestamp}.backup`
    const backupRelPath = `${openRelativePath}.${timestamp}.backup`
    const result = window.editorApi.writeFile(backupAbsPath, content)
    if ('error' in result) return
    conflictSuppressedRef.current = false
    setShowConflict(false)
    openFileInEditor(backupAbsPath, backupRelPath)
  }

  // ── Save dialog handlers ────────────────────────────────────────────────────

  const closeSaveDialog = (): void => {
    saveDialogOpenRef.current = false
    conflictSuppressedRef.current = false
    setShowSaveDialog(false)
  }

  const handleSaveDialogSave = (): void => {
    const filePath = loadedFileRef.current
    if (filePath && editorRef.current) {
      saveFile(filePath, editorRef.current.getValue())
    }
    const action = pendingSaveActionRef.current
    pendingSaveActionRef.current = null
    closeSaveDialog()

    if (action?.type === 'switch') {
      setLargeFileSizeMb(null)
      pendingLargeFileRef.current = null
      setNoDiffState(null)
      loadFile(action.nextFile)
    } else if (action?.type === 'close') {
      closeEditor()
    } else if (action?.type === 'set-readonly') {
      applyProjectSaveMode('readonly')
    }
  }

  const handleSaveDialogDiscard = (): void => {
    const filePath = loadedFileRef.current
    const action = pendingSaveActionRef.current
    pendingSaveActionRef.current = null
    closeSaveDialog()

    if (action?.type === 'switch') {
      setDirty(false)
      setLargeFileSizeMb(null)
      pendingLargeFileRef.current = null
      setNoDiffState(null)
      loadFile(action.nextFile)
    } else if (action?.type === 'close') {
      setDirty(false)
      closeEditor()
    } else {
      if (filePath) {
        const result = window.editorApi.readFile(filePath)
        if (!('error' in result)) {
          applyFileToEditor(filePath, result.content, result.mtime)
        }
      }
      if (action?.type === 'set-readonly') {
        applyProjectSaveMode('readonly')
      }
    }
  }

  const handleSaveDialogKeepEditing = (): void => {
    const action = pendingSaveActionRef.current
    pendingSaveActionRef.current = null
    closeSaveDialog()
    if (action?.type === 'switch' && loadedFileRef.current) {
      useEditorStore.setState({
        openFile: loadedFileRef.current,
        openRelativePath: loadedRelativePathRef.current
      })
    }
    // dirtyRef stays true; user will be prompted again on next blur/switch/close if still dirty
  }

  // ── Save mode selector ──────────────────────────────────────────────────────

  const handleSaveModeChange = (nextMode: EditorSaveMode): void => {
    if (nextMode === 'readonly' && dirtyRef.current) {
      openSaveDialog({ type: 'set-readonly' })
      return
    }
    if (nextMode === 'auto' && dirtyRef.current && loadedFileRef.current && editorRef.current) {
      saveFile(loadedFileRef.current, editorRef.current.getValue())
    }
    applyProjectSaveMode(nextMode)
  }

  // ── Diff toggle ─────────────────────────────────────────────────────────────

  const handleToggleDiff = async (): Promise<void> => {
    if (diffMode) {
      setDiffMode(false)
      return
    }
    if (!loadedFileRef.current) return
    await loadDiff(loadedFileRef.current, diskContentRef.current, 'button')
  }

  // ── Close ───────────────────────────────────────────────────────────────────

  const handleClose = (): void => {
    if (loadedFileRef.current && editorRef.current && dirtyRef.current) {
      if (effectiveSaveMode === 'ask') {
        openSaveDialog({ type: 'close' })
        return
      }
      if (effectiveSaveMode === 'auto') {
        saveFile(loadedFileRef.current, editorRef.current.getValue())
      }
    }
    closeEditor()
  }

  // ── Notify main process when file is open (for Edit menu enable/disable) ────

  useEffect(() => {
    window.editorApi.notifyEditorFileChanged(true)
    return () => {
      window.editorApi.notifyEditorFileChanged(false)
    }
  }, [])

  // ── Handle Edit menu commands from native menu bar ────────────────────────

  useEffect(() => {
    const monacoCommandIds: Record<string, string> = {
      undo: 'undo',
      redo: 'redo',
      cut: 'editor.action.clipboardCutAction',
      copy: 'editor.action.clipboardCopyAction',
      paste: 'editor.action.clipboardPasteAction'
    }

    const unsub = window.editorApi.onMenuEditCommand((command) => {
      const editor = editorRef.current
      if (!editor) return
      const commandId = monacoCommandIds[command]
      if (commandId) {
        editor.focus()
        editor.trigger('menu', commandId, null)
      }
    })
    return unsub
  }, [])

  // ── Monaco mount ────────────────────────────────────────────────────────────

  const handleEditorMount: OnMount = (editor, monacoInstance) => {
    editorRef.current = editor
    monacoRef.current = monacoInstance as unknown as typeof MonacoNS

    editorLog(`handleEditorMount hasPending=${pendingContentRef.current !== null} openFile=${useEditorStore.getState().openFile} loadedFile=${loadedFileRef.current}`)

    // Apply content that was loaded before Monaco finished initializing
    if (pendingContentRef.current !== null) {
      editorLog(`applying pending content len=${pendingContentRef.current.length}`)
      editor.setValue(pendingContentRef.current)
      if (pendingLangRef.current) {
        const model = editor.getModel()
        if (model) monacoInstance.editor.setModelLanguage(model, pendingLangRef.current)
      }
      if (!applyPendingReveal(editor)) {
        editor.setScrollPosition({ scrollTop: 0 })
      }
      pendingContentRef.current = null
      pendingLangRef.current = null
    }

    editor.onDidChangeModelContent(() => { setDirty(true) })
    // Reset dirty after mount — setValue above (pendingContent path) may have set it prematurely.
    setDirty(false)
    editor.onDidBlurEditorText(() => handleBlurRef.current())
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS, () => {
      handleManualSaveRef.current()
    })

    // Track cursor position for status bar
    editor.onDidChangeCursorPosition((e) => {
      useEditorStore.getState().setCursorPosition({
        line: e.position.lineNumber,
        column: e.position.column
      })
    })
    const initialPos = editor.getPosition()
    if (initialPos) {
      useEditorStore.getState().setCursorPosition({
        line: initialPos.lineNumber,
        column: initialPos.column
      })
    }
  }

  // ── Large file handlers ─────────────────────────────────────────────────────

  const handleLargeFileOpen = (): void => {
    const pending = pendingLargeFileRef.current
    if (!pending) return
    applyFileToEditor(pending.path, pending.content, pending.mtime)
    setLargeFileSizeMb(null)
    pendingLargeFileRef.current = null
    setDiffMode(false)
  }

  const handleLargeFileCancel = (): void => {
    setLargeFileSizeMb(null)
    pendingLargeFileRef.current = null
    closeEditor()
  }

  // ── No-diff dialog handlers ──────────────────────────────────────────────────

  const handleNoDiffOk = (): void => {
    setNoDiffState(null)
    setDiffMode(false)
  }

  // For context menu source: "Open Editor" means just close the dialog and
  // stay in edit mode (openFileInEditor was already called by viewDiff)
  const handleNoDiffOpenEditor = (): void => {
    setNoDiffState(null)
    setDiffMode(false)
  }

  // ── Monaco options ──────────────────────────────────────────────────────────

  const monacoOptions: MonacoNS.editor.IStandaloneEditorConstructionOptions = {
    fontFamily: editorConfig?.fontFamily ?? 'Cascadia Code, Consolas, monospace',
    fontSize: editorConfig?.fontSize ?? 14,
    minimap: { enabled: editorConfig?.minimap ?? false },
    wordWrap: (editorConfig?.wordWrap ?? 'off') as 'off' | 'on',
    lineNumbers: (editorConfig?.lineNumbers ?? 'on') as 'on' | 'off',
    tabSize: editorConfig?.tabSize ?? 2,
    readOnly: effectiveSaveMode === 'readonly',
    scrollBeyondLastLine: false,
    automaticLayout: true,
    contextmenu: true
  }

  // ── Render ──────────────────────────────────────────────────────────────────

  const saveModeTooltip =
    'Save mode for this project (Auto / Ask / Read-only). Global default for all projects can be changed in Settings → General → Editor.'

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        ...style
      }}
      onMouseDown={focusEditor}
    >
      {/* ── Header ── */}
      <div
        style={{
          height: 35,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          paddingLeft: 10,
          paddingRight: 6,
          gap: 6,
          background: '#2d2d2d',
          borderBottom: '1px solid #3d3d3d'
        }}
      >
        <span
          style={{
            flex: 1,
            fontSize: 13,
            color: openRelativePath ? '#cccccc' : '#858585',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          {openRelativePath ? `${openRelativePath}${isDirty ? ' *' : ''}` : '— no file open —'}
        </span>

        {isDualMode && (
          <button
            title={
              previewMode === 'preview'
                ? 'Switch to source code'
                : 'Switch to rendered preview'
            }
            style={{
              ...headerBtnStyle,
              background: previewMode === 'preview' ? '#0e639c' : 'none',
              borderColor: previewMode === 'preview' ? '#0e639c' : '#3d3d3d',
              color: previewMode === 'preview' ? '#ffffff' : '#cccccc'
            }}
            onMouseDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.stopPropagation()
              if (previewMode === 'code') {
                setDiffMode(false)
                if (binaryView?.kind === 'markdown') {
                  setMarkdownPreviewContent(editorRef.current?.getValue() ?? diskContentRef.current)
                }
                setPreviewMode('preview')
              } else {
                setPreviewMode('code')
              }
            }}
          >
            {previewMode === 'preview' ? 'Code' : 'Preview'}
          </button>
        )}

        {isShowingBinary && binaryView ? (
          <>
            {siblings.length > 1 && siblingIndex >= 0 && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                <button
                  title="Previous file (←)"
                  style={{ ...headerBtnStyle, padding: '1px 6px' }}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    stepSibling(-1)
                  }}
                >
                  ‹
                </button>
                <span style={{ fontSize: 11, color: '#999999', minWidth: 32, textAlign: 'center' }}>
                  {siblingIndex + 1}/{siblings.length}
                </span>
                <button
                  title="Next file (→)"
                  style={{ ...headerBtnStyle, padding: '1px 6px' }}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    stepSibling(1)
                  }}
                >
                  ›
                </button>
              </div>
            )}
            <span
              style={{
                fontSize: 11,
                color: '#858585',
                flexShrink: 0,
                whiteSpace: 'nowrap'
              }}
            >
              {imageDims ? `${imageDims.width} × ${imageDims.height} · ` : ''}
              {formatFileSize(binaryView.size)}
            </span>
            <span
              style={{
                fontSize: 11,
                color: '#9cdcfe',
                background: '#252526',
                border: '1px solid #3d3d3d',
                borderRadius: 3,
                padding: '1px 6px',
                flexShrink: 0
              }}
            >
              Read-only
            </span>
          </>
        ) : (
          <>
            <button
              title={isDirty ? 'Save file (Ctrl+S)' : 'No unsaved changes'}
              disabled={!isDirty}
              style={{
                ...headerBtnStyle,
                background: isDirty ? '#0e639c' : 'none',
                borderColor: isDirty ? '#0e639c' : '#3d3d3d',
                color: isDirty ? '#ffffff' : '#777777',
                cursor: isDirty ? 'pointer' : 'default'
              }}
              onMouseDown={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onClick={(e) => {
                e.stopPropagation()
                handleManualSave()
              }}
            >
              Save
            </button>

            <select
              aria-label="Project save mode"
              title={saveModeTooltip}
              value={effectiveSaveMode}
              onMouseDown={(e) => {
                headerControlFocusedRef.current = true
                e.stopPropagation()
              }}
              onBlur={() => {
                headerControlFocusedRef.current = false
              }}
              onChange={(e) => {
                headerControlFocusedRef.current = false
                handleSaveModeChange(e.target.value as EditorSaveMode)
              }}
              style={{
                background: '#252526',
                border: '1px solid #3d3d3d',
                color: '#cccccc',
                fontSize: 12,
                padding: '2px 5px',
                borderRadius: 3,
                lineHeight: 1.4,
                cursor: 'pointer',
                flexShrink: 0,
                outline: 'none'
              }}
            >
              <option value="ask">Ask</option>
              <option value="auto">Auto</option>
              <option value="readonly">Read-only</option>
            </select>

            <button
              title={diffMode ? 'Back to editor' : 'View diff (HEAD vs disk)'}
              style={headerBtnStyle}
              onMouseDown={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onClick={(e) => {
                e.stopPropagation()
                handleToggleDiff()
              }}
            >
              {diffMode ? 'Edit' : 'Diff'}
            </button>
          </>
        )}

        <button
          title="Close file"
          style={{ ...headerBtnStyle, fontSize: 15, border: 'none' }}
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={(e) => {
            e.stopPropagation()
            handleClose()
          }}
        >
          ×
        </button>
      </div>

      {/* ── Editor area — Monaco mounts lazily on first code/diff view and stays mounted; BinaryViewer overlays when active ── */}
      <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
        {mountMonaco && (
          <Suspense fallback={<div style={{ position: 'absolute', inset: 0, background: '#1e1e1e' }} />}>
            <MonacoSurface
              language={language}
              onMount={handleEditorMount}
              options={monacoOptions}
              hidden={isShowingBinary}
              diffMode={diffMode}
              mountDiff={mountDiff}
              headContent={headContent}
              diffDiskContent={diffDiskContent}
            />
          </Suspense>
        )}

        {/* Read-only Binary / Media Viewer */}
        {isShowingBinary && binaryView && openFile && openRelativePath && (
          <div style={{ position: 'absolute', inset: 0 }}>
            <BinaryViewer
              filePath={openFile}
              relativePath={openRelativePath}
              kind={binaryView.kind}
              size={binaryView.size}
              mtime={binaryView.mtime}
              previewBaseUrl={previewBaseUrl}
              markdownContent={binaryView.kind === 'markdown' ? markdownPreviewContent : undefined}
              onDimensionsChange={setImageDims}
            />
          </div>
        )}
      </div>

      {/* ── Dialogs ── */}
      {largeFileSizeMb !== null && (
        <LargeFileDialog
          sizeMb={largeFileSizeMb}
          onOpen={handleLargeFileOpen}
          onCancel={handleLargeFileCancel}
        />
      )}

      {showSaveDialog && loadedFileRef.current && (
        <SaveDialog
          filePath={loadedFileRef.current}
          onSave={handleSaveDialogSave}
          onDiscard={handleSaveDialogDiscard}
          onKeepEditing={handleSaveDialogKeepEditing}
        />
      )}

      {showConflict && loadedFileRef.current && (
        <ConflictDialog
          filePath={loadedFileRef.current}
          onReload={handleConflictReload}
          onKeepMine={handleConflictKeepMine}
          onBackup={handleConflictBackup}
        />
      )}

      {noDiffState && (
        <NoDiffDialog
          reason={noDiffState.reason}
          source={noDiffState.source}
          onOpenEditor={handleNoDiffOpenEditor}
          onOk={handleNoDiffOk}
        />
      )}
    </div>
  )
}
