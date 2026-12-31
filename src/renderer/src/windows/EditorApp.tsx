import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { isGalleryVisible, usePanelStore } from '../store/usePanelStore'
import { logManager } from '../store/useLogStore'
import { useEditorStore } from '../store/useEditorStore'
import { useFileTreeStore } from '../store/useFileTreeStore'
import { useToastStore } from '../store/useToastStore'
import MainToolbar from '../components/layout/MainToolbar'
import FileTreeColumn from '../components/layout/FileTreeColumn'
import GalleryColumn from '../components/layout/GalleryColumn'
import WebViewColumn from '../components/layout/WebViewColumn'
import { isMediaFile } from '../../../shared/mediaTypes'
import TerminalPanel from '../components/layout/TerminalPanel'
import LogPanel from '../components/layout/LogPanel'
import ThinkingPanel from '../components/thinking/ThinkingPanel'
import StatusBar from '../components/layout/StatusBar'
import { connectPipelineStore } from '../store/usePipelineStore'
import { connectPlanStore } from '../store/usePlanStore'
import { connectFeatureStore, shownFeatures, useFeatureStore } from '../store/useFeatureStore'
import { connectWebViewStore, useWebViewStore } from '../store/useWebViewStore'

const EditorPanel = React.lazy(() => import('../components/layout/EditorPanel'))

export default function EditorApp(): React.ReactElement {
  const [initialized, setInitialized] = useState(false)
  const [showReasoningPanel, setShowReasoningPanel] = useState(false)
  const toast = useToastStore((s) => s.message)
  const hideToast = useToastStore((s) => s.hide)

  const {
    activePanelRatio,
    editorSplitRatio,
    swapPanelsOnFocus,
    collapsedWidthPx,
    galleryMode,
    galleryDismissedDir,
    editorVisible,
    terminalCollapsed,
    focusedPanel,
    initFromConfig,
    setSwapPanelsOnFocus,
    setActivePanelRatio,
    setEditorSplitRatio
  } = usePanelStore()

  const selectedDir = useFileTreeStore((s) => s.selectedDir)
  const dirContents = useFileTreeStore((s) => s.dirContents)
  const features = useFeatureStore(shownFeatures)
  const webViewState = useWebViewStore((s) => s.state)

  const centerAreaRef = useRef<HTMLDivElement>(null)
  const splitDraggingRef = useRef(false)
  const disabledSwapOnDragRef = useRef(false)
  const [splitDragging, setSplitDragging] = useState(false)

  // Load config from main process, initialize panel store and file tree store
  useEffect(() => {
    async function init(): Promise<void> {
      const [projectSettings, appConfig, projectPath, reasoningConfig, previewBaseUrl] = await Promise.all([
        window.editorApi.getProjectSettings(),
        window.editorApi.getConfig(),
        window.editorApi.getProjectPath(),
        window.editorApi.getReasoningConfig(),
        window.editorApi.getPreviewBaseUrl()
      ])
      setShowReasoningPanel(reasoningConfig.showPanel)
      initFromConfig({
        activePanelRatio: projectSettings.activePanelRatio,
        editorSplitRatio: projectSettings.editorSplitRatio,
        swapPanelsOnFocus: appConfig.editor.swapPanelsOnFocus,
        collapsedWidthPx: projectSettings.collapsedWidthPx,
        fileTreeWidthPx: projectSettings.fileTreeWidth,
        galleryMode: appConfig.ui.galleryMode,
        galleryWidthPx: projectSettings.galleryWidth,
        webViewWidthPx: projectSettings.webViewWidth,
        logPanelExpandedHeightPx: appConfig.ui.logPanelExpandedHeightPx
      })
      usePanelStore.getState().setTerminalFontConfig(appConfig.terminal)
      useEditorStore.getState().setPreviewBaseUrl(previewBaseUrl)
      useEditorStore.getState().setEditorConfig(appConfig.editor)
      useEditorStore.getState().setProjectSaveMode(projectSettings.editorSaveMode ?? null)
      if (projectPath) {
        await useFileTreeStore.getState().init(projectPath)
      }
      setInitialized(true)
    }
    init()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Live updates when global editor settings change (from Settings or another window)
  useEffect(() => {
    return window.editorApi.onEditorConfigChanged((cfg) => {
      useEditorStore.getState().setEditorConfig(cfg)
      usePanelStore.getState().setSwapPanelsOnFocus(cfg.swapPanelsOnFocus)
    })
  }, [])

  // Live updates when terminal base font size or per-CLI font scales change
  useEffect(() => {
    return window.editorApi.onTerminalFontConfigChanged((cfg) => {
      usePanelStore.getState().setTerminalFontConfig(cfg)
    })
  }, [])

  const onSplitPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    splitDraggingRef.current = true
    disabledSwapOnDragRef.current = false
    setSplitDragging(true)
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [])

  const onSplitPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!splitDraggingRef.current) return
      const container = centerAreaRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (rect.width <= 0) return

      const rawRatio = (e.clientX - rect.left) / rect.width
      const editorShare = Math.min(0.85, Math.max(0.15, rawRatio))
      const state = usePanelStore.getState()

      if (state.swapPanelsOnFocus) {
        const activeShare = state.focusedPanel === 'editor' ? editorShare : 1 - editorShare
        if (activeShare <= 0.5) {
          // Giving the inactive panel >= 50% turns off focus-based resizing
          setSwapPanelsOnFocus(false)
          setEditorSplitRatio(editorShare)
          disabledSwapOnDragRef.current = true
        } else {
          setActivePanelRatio(activeShare)
          setEditorSplitRatio(editorShare)
        }
      } else {
        setEditorSplitRatio(editorShare)
      }
    },
    [setSwapPanelsOnFocus, setActivePanelRatio, setEditorSplitRatio]
  )

  const onSplitPointerUp = useCallback(() => {
    if (!splitDraggingRef.current) return
    splitDraggingRef.current = false
    setSplitDragging(false)
    const state = usePanelStore.getState()
    const payload: { activePanelRatio?: number; editorSplitRatio?: number; swapPanelsOnFocus?: boolean } = {
      activePanelRatio: state.activePanelRatio,
      editorSplitRatio: state.editorSplitRatio
    }
    if (disabledSwapOnDragRef.current) {
      payload.swapPanelsOnFocus = false
      disabledSwapOnDragRef.current = false
    }
    void window.editorApi.savePanelSplit(payload)
  }, [])

  // Pipeline run state for the pipeline tab and the terminal banner
  // The feature switches first: the stores below load nothing for a feature that is off.
  useEffect(() => connectFeatureStore(), [])
  useEffect(() => connectPipelineStore(), [])
  useEffect(() => connectPlanStore(), [])
  useEffect(() => connectWebViewStore(), [])
  // "Open in editor" from the file viewer window.
  useEffect(() => window.editorApi.onViewerOpenFile(({ absolute, relPath }) => {
    useEditorStore.getState().openFileInEditor(absolute, relPath)
  }), [])


  // Forward CLI log events from main process into the LogPanel
  useEffect(() => {
    return window.editorApi.onCliLog((channel, message) => {
      logManager.append(channel, message)
    })
  }, [])

  // Blank dark screen while config loads (IPC is fast — imperceptible)
  if (!initialized) {
    return <div style={{ background: '#1e1e1e', height: '100vh' }} />
  }

  // ── Panel sizing ─────────────────────────────────────────────────────────────
  //
  // Center area is a flex row: [left slot] [splitter?] [terminal]
  // The terminal is always on the right. The left slot holds the editor (or an
  // empty spacer that keeps the terminal pinned to the right when collapsed).
  //
  // When swapPanelsOnFocus is true:
  //   focusedPanel === 'editor'   → editor gets activePanelRatio,   terminal gets 1-ratio
  //   focusedPanel === 'terminal' → terminal gets activePanelRatio, editor gets 1-ratio
  // When swapPanelsOnFocus is false:
  //   editor always gets editorSplitRatio, terminal gets 1 - editorSplitRatio.

  const editorRatio = swapPanelsOnFocus
    ? (focusedPanel === 'editor' ? activePanelRatio : 1 - activePanelRatio)
    : editorSplitRatio
  const terminalRatio = 1 - editorRatio

  // Left slot style (editor panel or empty spacer)
  const leftStyle: React.CSSProperties = terminalCollapsed
    ? { flex: 1, minWidth: 0, overflow: 'hidden' }
    : { flex: editorRatio, minWidth: 0, overflow: 'hidden' }

  // Terminal panel style
  let terminalStyle: React.CSSProperties
  if (terminalCollapsed) {
    terminalStyle = { width: collapsedWidthPx, flexShrink: 0 }
  } else if (editorVisible) {
    terminalStyle = { flex: terminalRatio, minWidth: 0, overflow: 'hidden' }
  } else {
    terminalStyle = { flex: 1, minWidth: 0, overflow: 'hidden' }
  }

  const selectedDirHasMedia =
    selectedDir !== null &&
    (dirContents.get(selectedDir) ?? []).some((n) => n.type === 'file' && isMediaFile(n.name))
  const galleryVisible = isGalleryVisible(
    galleryMode,
    selectedDir,
    selectedDirHasMedia,
    galleryDismissedDir
  )
  const webViewDocked = features.webView && Boolean(webViewState?.open && webViewState.mode === 'docked')

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        overflow: 'hidden',
        background: '#1e1e1e'
      }}
    >
      <MainToolbar />

      {/* Main content row: file tree + optional gallery column + optional docked web view + center area */}
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
        <FileTreeColumn />
        {galleryVisible && <GalleryColumn />}
        {webViewDocked && <WebViewColumn />}

        {/* Center area: editor (left) + splitter + terminal (right); the pipeline view is a terminal-panel tab */}
        <div ref={centerAreaRef} style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
          {editorVisible ? (
            // Editor panel with computed flex width
            <Suspense fallback={<div style={{ ...leftStyle, background: '#1e1e1e' }} />}>
              <EditorPanel style={leftStyle} />
            </Suspense>
          ) : (
            // Empty spacer keeps terminal strip pinned to the right when collapsed
            terminalCollapsed && <div style={{ flex: 1 }} />
          )}

          {editorVisible && !terminalCollapsed && (
            <div
              onPointerDown={onSplitPointerDown}
              onPointerMove={onSplitPointerMove}
              onPointerUp={onSplitPointerUp}
              onPointerCancel={onSplitPointerUp}
              title="Drag to resize editor and terminal"
              style={{
                width: 4,
                cursor: 'col-resize',
                flexShrink: 0,
                background: splitDragging ? '#007acc' : 'transparent',
                borderRight: '1px solid #3d3d3d'
              }}
              onMouseEnter={(e) => {
                if (!splitDraggingRef.current) (e.currentTarget as HTMLElement).style.background = '#007acc'
              }}
              onMouseLeave={(e) => {
                if (!splitDraggingRef.current) (e.currentTarget as HTMLElement).style.background = 'transparent'
              }}
            />
          )}

          <TerminalPanel style={terminalStyle} />
        </div>
      </div>

      {showReasoningPanel && <ThinkingPanel />}
      <LogPanel />
      <StatusBar />


      {/* Toast notification */}
      {toast && (
        <div
          onClick={hideToast}
          style={{
            position: 'fixed',
            bottom: 36,
            left: '50%',
            transform: 'translateX(-50%)',
            background: '#252526',
            border: '1px solid #454545',
            borderRadius: 4,
            color: '#cccccc',
            fontSize: 13,
            padding: '8px 16px',
            zIndex: 2000,
            cursor: 'pointer',
            maxWidth: 500,
            textAlign: 'center',
            boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
            fontFamily: 'Cascadia Code, Consolas, monospace',
            whiteSpace: 'pre-wrap'
          }}
        >
          {toast}
        </div>
      )}
    </div>
  )
}
