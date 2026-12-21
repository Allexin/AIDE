import React, { useCallback, useMemo, useRef, useState } from 'react'
import { usePanelStore } from '../../store/usePanelStore'
import { useWebViewStore } from '../../store/useWebViewStore'
import WebViewPane, { type WebViewPaneBridge } from '../webview/WebViewPane'
import { MAX_WEBVIEW_WIDTH_PX, MIN_WEBVIEW_WIDTH_PX } from '../../../../shared/webView'

/**
 * Docked Web View column inside the editor window: sits as an independent resizable
 * column left of the center editor/terminal area, using the same resize-handle pattern
 * as FileTreeColumn and GalleryColumn.
 */

export default function WebViewColumn(): React.ReactElement | null {
  const webViewState = useWebViewStore((s) => s.state)
  const { webViewWidthPx, setWebViewWidth } = usePanelStore()

  const dragging = useRef(false)
  const startX = useRef(0)
  const startW = useRef(0)
  const [resizing, setResizing] = useState(false)

  const bridge = useMemo<WebViewPaneBridge>(
    () => ({
      setMode: (mode) => window.editorApi.webViewSetMode(mode),
      navigate: (url) => window.editorApi.webViewNavigate(url),
      close: () => window.editorApi.webViewClose(),
      toggleDevTools: () => window.editorApi.webViewToggleDevTools(),
      openExternal: (url) => window.editorApi.webViewOpenExternal(url),
      reportPage: (info) => window.editorApi.webViewReportPage(info)
    }),
    []
  )

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      e.stopPropagation()
      dragging.current = true
      setResizing(true)
      startX.current = e.clientX
      startW.current = webViewWidthPx
      e.currentTarget.setPointerCapture(e.pointerId)
    },
    [webViewWidthPx]
  )

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragging.current) return
      const dynamicMax = Math.max(
        MIN_WEBVIEW_WIDTH_PX,
        Math.min(MAX_WEBVIEW_WIDTH_PX, window.innerWidth - 340)
      )
      const next = Math.min(dynamicMax, Math.max(MIN_WEBVIEW_WIDTH_PX, startW.current + e.clientX - startX.current))
      setWebViewWidth(next)
    },
    [setWebViewWidth]
  )

  const onPointerUp = useCallback(() => {
    if (!dragging.current) return
    dragging.current = false
    setResizing(false)
    void window.editorApi.saveWebViewWidth(usePanelStore.getState().webViewWidthPx)
  }, [])

  if (!webViewState || !webViewState.open || webViewState.mode !== 'docked') {
    return null
  }

  return (
    <div
      style={{
        width: webViewWidthPx,
        maxWidth: 'calc(100% - 260px)',
        minWidth: MIN_WEBVIEW_WIDTH_PX,
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'row',
        background: '#1e1e1e',
        overflow: 'hidden',
        position: 'relative'
      }}
    >
      <WebViewPane
        state={webViewState}
        mode="docked"
        bridge={bridge}
        interactionDisabled={resizing}
      />

      {/* Resize handle */}
      <div
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        title="Drag to resize Web View"
        style={{
          width: 4,
          cursor: 'col-resize',
          flexShrink: 0,
          background: resizing ? '#007acc' : 'transparent',
          borderRight: '1px solid #3d3d3d'
        }}
        onMouseEnter={(e) => {
          if (!dragging.current) (e.currentTarget as HTMLElement).style.background = '#007acc'
        }}
        onMouseLeave={(e) => {
          if (!dragging.current) (e.currentTarget as HTMLElement).style.background = 'transparent'
        }}
      />
    </div>
  )
}
