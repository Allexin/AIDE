import React, { useCallback, useRef, useState } from 'react'
import { usePanelStore } from '../../store/usePanelStore'
import { useFileTreeStore } from '../../store/useFileTreeStore'
import { useToastStore } from '../../store/useToastStore'
import FileTree from '../filetree/FileTree'
import CommitDialog from '../git/CommitDialog'
import { nextGalleryMode } from './GalleryColumn'

const MIN_WIDTH = 120
const MAX_WIDTH = 600

const toolbarBtnStyle: React.CSSProperties = {
  background: 'none',
  border: 'none',
  color: '#cccccc',
  cursor: 'pointer',
  fontSize: 14,
  padding: '2px 5px',
  borderRadius: 3,
  lineHeight: 1,
  flexShrink: 0
}

function FileTreeToolbar(): React.ReactElement {
  const {
    modifiedOnly,
    toggleModifiedOnly,
    refresh,
    gitStatus,
    filterQuery,
    setFilterQuery,
    highlightedPaths,
    clearHighlight,
    scrollToHighlight
  } = useFileTreeStore()
  const { galleryMode, setGalleryMode } = usePanelStore()
  const [commitOpen, setCommitOpen] = useState(false)

  const handleCycleGalleryMode = (): void => {
    const next = nextGalleryMode(galleryMode)
    setGalleryMode(next)
    void window.editorApi.saveGallerySettings({ galleryMode: next })
  }

  const galleryTitle =
    galleryMode === 'auto'
      ? 'Folder Gallery: Auto (opens for folders with media). Click for Always Shown.'
      : galleryMode === 'shown'
        ? 'Folder Gallery: Shown (always visible). Click to Hide.'
        : 'Folder Gallery: Hidden. Click for Auto.'
  const galleryShort = galleryMode === 'auto' ? 'Auto' : galleryMode === 'shown' ? 'On' : 'Off'

  const handleCommitClick = (): void => {
    if (!gitStatus?.available) {
      useToastStore.getState().show('Git is not initialized. Run `git init` to get started.')
      return
    }
    const { changed, deleted, untracked } = gitStatus
    if (changed.length === 0 && deleted.length === 0 && untracked.length === 0) {
      useToastStore.getState().show('Nothing to commit — working tree clean')
      return
    }
    setCommitOpen(true)
  }

  return (
    <>
      <div
        style={{
          flexShrink: 0,
          display: 'flex',
          flexDirection: 'column',
          padding: '3px 6px 5px',
          gap: 4,
          borderBottom: '1px solid #3d3d3d'
        }}
      >
        <div style={{ height: 22, display: 'flex', alignItems: 'center', gap: 2 }}>
          {/* Modified only toggle — active state shown in blue */}
          <button
            title={modifiedOnly ? 'Show all files' : 'Show modified files only'}
            onClick={toggleModifiedOnly}
            style={{ ...toolbarBtnStyle, color: modifiedOnly ? '#007acc' : '#cccccc' }}
          >
            ▣
          </button>

          {/* Refresh */}
          <button title="Refresh" onClick={() => refresh()} style={toolbarBtnStyle}>
            ↺
          </button>

          {/* Commit */}
          <button title="Commit" onClick={handleCommitClick} style={toolbarBtnStyle}>
            ◎
          </button>

          {/* Folder Gallery 3-state toggle: Auto / Shown / Hidden */}
          <button
            title={galleryTitle}
            onClick={handleCycleGalleryMode}
            style={{
              ...toolbarBtnStyle,
              marginLeft: 'auto',
              fontSize: 11,
              padding: '2px 6px',
              border: '1px solid #3d3d3d',
              color:
                galleryMode === 'shown'
                  ? '#75beff'
                  : galleryMode === 'auto'
                    ? '#cccccc'
                    : '#777777'
            }}
          >
            ⊞ {galleryShort}
          </button>
        </div>

        <div style={{ position: 'relative' }}>
          <input
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Filter files (2+ chars)"
            aria-label="Filter files"
            spellCheck={false}
            style={{
              width: '100%',
              height: 22,
              boxSizing: 'border-box',
              padding: filterQuery ? '1px 24px 1px 6px' : '1px 6px',
              background: '#3c3c3c',
              border: '1px solid #555',
              borderRadius: 3,
              outline: 'none',
              color: '#cccccc',
              fontSize: 12
            }}
          />
          {filterQuery && (
            <button
              title="Clear filter"
              aria-label="Clear filter"
              onClick={() => setFilterQuery('')}
              style={{
                ...toolbarBtnStyle,
                position: 'absolute',
                right: 2,
                top: 2,
                width: 18,
                height: 18,
                padding: 0,
                color: '#999'
              }}
            >
              ×
            </button>
          )}
        </div>

        {highlightedPaths.size > 0 && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              padding: '2px 6px',
              borderRadius: 3,
              background: 'rgba(240, 165, 0, 0.14)',
              border: '1px solid rgba(240, 165, 0, 0.35)',
              color: '#f5c25b',
              fontSize: 11
            }}
          >
            <button
              title="Scroll to highlighted items"
              onClick={scrollToHighlight}
              style={{
                background: 'none',
                border: 'none',
                color: 'inherit',
                cursor: 'pointer',
                padding: 0,
                fontSize: 11,
                textAlign: 'left',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                flex: 1
              }}
            >
              ● {highlightedPaths.size === 1 ? '1 item highlighted' : `${highlightedPaths.size} items highlighted`}
            </button>
            <button
              title="Clear highlight"
              aria-label="Clear highlight"
              onClick={clearHighlight}
              style={{
                ...toolbarBtnStyle,
                width: 16,
                height: 16,
                padding: 0,
                fontSize: 13,
                color: '#f5c25b'
              }}
            >
              ×
            </button>
          </div>
        )}
      </div>

      {commitOpen && <CommitDialog onClose={() => setCommitOpen(false)} />}
    </>
  )
}

export default function FileTreeColumn(): React.ReactElement {
  const { fileTreeWidthPx, setFileTreeWidth } = usePanelStore()
  const dragging = useRef(false)
  const startX = useRef(0)
  const startW = useRef(0)

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault()
      dragging.current = true
      startX.current = e.clientX
      startW.current = fileTreeWidthPx
      ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    },
    [fileTreeWidthPx]
  )

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!dragging.current) return
      const newW = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startW.current + e.clientX - startX.current))
      setFileTreeWidth(newW)
    },
    [setFileTreeWidth]
  )

  const onPointerUp = useCallback(() => {
    if (!dragging.current) return
    dragging.current = false
    window.editorApi.saveFileTreeWidth(usePanelStore.getState().fileTreeWidthPx)
  }, [])

  return (
    <div
      style={{
        width: fileTreeWidthPx,
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'row',
        background: '#252526',
        overflow: 'hidden',
        position: 'relative'
      }}
    >
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <FileTreeToolbar />
        <FileTree />
      </div>

      {/* Resize handle */}
      <div
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        style={{
          width: 4,
          cursor: 'col-resize',
          flexShrink: 0,
          background: dragging.current ? '#007acc' : 'transparent',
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
