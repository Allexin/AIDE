import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePanelStore } from '../../store/usePanelStore'
import { useFileTreeStore } from '../../store/useFileTreeStore'
import { useEditorStore } from '../../store/useEditorStore'
import {
  buildPreviewUrl,
  getFileExtension,
  getMediaKind
} from '../../../../shared/mediaTypes'

const MIN_WIDTH = 180
const MAX_WIDTH = 600

const CHECKERBOARD_BG =
  'repeating-conic-gradient(#2c2c2c 0% 25%, #222222 0% 50%) 50% / 12px 12px'

type ThumbSize = 'S' | 'M' | 'L'
const THUMB_MIN_PX: Record<ThumbSize, number> = { S: 72, M: 104, L: 148 }
const THUMB_HEIGHT_PX: Record<ThumbSize, number> = { S: 56, M: 82, L: 116 }

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const total = Math.floor(sec)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${s < 10 ? '0' : ''}${s}`
}

function getFolderLabel(selectedDir: string | null, projectPath: string | null): string {
  if (!selectedDir) return 'Gallery'
  if (projectPath && selectedDir === projectPath) {
    const base = projectPath.split(/[/\\]/).filter(Boolean).pop()
    return base || 'Root'
  }
  if (projectPath && selectedDir.startsWith(projectPath)) {
    const rel = selectedDir.slice(projectPath.length).replace(/^[/\\]+/, '').replace(/\\/g, '/')
    if (rel) return rel
  }
  return selectedDir.split(/[/\\]/).filter(Boolean).pop() ?? 'Gallery'
}

export function nextGalleryMode(mode: GalleryMode): GalleryMode {
  if (mode === 'auto') return 'shown'
  if (mode === 'shown') return 'hidden'
  return 'auto'
}

export default function GalleryColumn(): React.ReactElement {
  const { galleryMode, galleryWidthPx, setGalleryMode, closeGallery, setGalleryWidth } = usePanelStore()
  const { projectPath, selectedDir, dirContents, fsRevision, selectFile, setContextMenu } = useFileTreeStore()
  const { openFile, previewBaseUrl } = useEditorStore()

  const handleFileContextMenu = useCallback(
    (e: React.MouseEvent, node: TreeNode) => {
      e.preventDefault()
      e.stopPropagation()
      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        filePath: node.path,
        relativePath: node.relativePath,
        isDir: false
      })
    },
    [setContextMenu]
  )

  const handleFileDragStart = useCallback((e: React.DragEvent, filePath: string) => {
    e.preventDefault()
    window.editorApi.startFileDrag(filePath)
  }, [])

  const handleFileDoubleClick = useCallback((filePath: string) => {
    void window.editorApi.shellOpenPath(filePath)
  }, [])

  const [thumbSize, setThumbSize] = useState<ThumbSize>('M')

  // Sequential audio playback state
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [playingPath, setPlayingPath] = useState<string | null>(null)
  const [isPaused, setIsPaused] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)

  const files = useMemo(() => {
    if (!selectedDir) return []
    const nodes = dirContents.get(selectedDir) ?? []
    return nodes.filter((n) => n.type === 'file')
  }, [selectedDir, dirContents])

  const { audioFiles, imageFiles, videoFiles, modelFiles, otherFiles } = useMemo(() => {
    const audio: TreeNode[] = []
    const images: TreeNode[] = []
    const video: TreeNode[] = []
    const models: TreeNode[] = []
    const other: TreeNode[] = []
    for (const f of files) {
      const kind = getMediaKind(f.name)
      if (kind === 'audio') audio.push(f)
      else if (kind === 'image' || kind === 'svg') images.push(f)
      else if (kind === 'video') video.push(f)
      else if (kind === 'model3d') models.push(f)
      else other.push(f)
    }
    return { audioFiles: audio, imageFiles: images, videoFiles: video, modelFiles: models, otherFiles: other }
  }, [files])

  // Stop audio if the currently playing track is no longer in this folder
  useEffect(() => {
    if (!playingPath) return
    if (!audioFiles.some((f) => f.path === playingPath)) {
      audioRef.current?.pause()
      setPlayingPath(null)
      setIsPaused(false)
      setCurrentTime(0)
      setDuration(0)
    }
  }, [audioFiles, playingPath])

  const startTrack = useCallback(
    (node: TreeNode) => {
      if (!previewBaseUrl) return
      const el = audioRef.current
      if (!el) return
      const url = buildPreviewUrl(previewBaseUrl, node.relativePath, fsRevision)
      setPlayingPath(node.path)
      setIsPaused(false)
      setCurrentTime(0)
      setDuration(0)
      el.src = url
      el.play().catch(() => {
        setIsPaused(true)
      })
    },
    [previewBaseUrl, fsRevision]
  )

  const toggleTrack = useCallback(
    (node: TreeNode) => {
      const el = audioRef.current
      if (!el) return
      if (playingPath === node.path) {
        if (el.paused) {
          el.play().catch(() => {})
          setIsPaused(false)
        } else {
          el.pause()
          setIsPaused(true)
        }
      } else {
        startTrack(node)
      }
    },
    [playingPath, startTrack]
  )

  const stopPlayback = useCallback(() => {
    const el = audioRef.current
    if (el) {
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
    setPlayingPath(null)
    setIsPaused(false)
    setCurrentTime(0)
    setDuration(0)
  }, [])

  const handleAudioEnded = useCallback(() => {
    if (!playingPath) return
    const idx = audioFiles.findIndex((f) => f.path === playingPath)
    if (idx >= 0 && idx + 1 < audioFiles.length) {
      startTrack(audioFiles[idx + 1])
    } else {
      setPlayingPath(null)
      setIsPaused(false)
      setCurrentTime(0)
    }
  }, [playingPath, audioFiles, startTrack])

  // Resize handle logic
  const dragging = useRef(false)
  const startX = useRef(0)
  const startW = useRef(0)

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault()
      dragging.current = true
      startX.current = e.clientX
      startW.current = galleryWidthPx
      ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    },
    [galleryWidthPx]
  )

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!dragging.current) return
      const newW = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startW.current + e.clientX - startX.current))
      setGalleryWidth(newW)
    },
    [setGalleryWidth]
  )

  const onPointerUp = useCallback(() => {
    if (!dragging.current) return
    dragging.current = false
    void window.editorApi.saveGallerySettings({ galleryWidth: usePanelStore.getState().galleryWidthPx })
  }, [])

  const handleCycleMode = (): void => {
    const next = nextGalleryMode(galleryMode)
    setGalleryMode(next)
    void window.editorApi.saveGallerySettings({ galleryMode: next })
  }

  const handleClose = (): void => {
    closeGallery(selectedDir)
    void window.editorApi.saveGallerySettings({ galleryMode: 'auto' })
  }

  const folderLabel = getFolderLabel(selectedDir, projectPath)
  const modeLabel = galleryMode === 'auto' ? 'Auto' : galleryMode === 'shown' ? 'Pinned' : 'Hidden'

  return (
    <div
      style={{
        width: galleryWidthPx,
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'row',
        background: '#222223',
        overflow: 'hidden',
        position: 'relative'
      }}
    >
      {/* Hidden shared audio element for sequential folder playback */}
      <audio
        ref={audioRef}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onEnded={handleAudioEnded}
        onPause={() => setIsPaused(true)}
        onPlay={() => setIsPaused(false)}
      />

      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {/* Header */}
        <div
          style={{
            height: 35,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '0 6px 0 10px',
            background: '#2a2a2b',
            borderBottom: '1px solid #3d3d3d'
          }}
        >
          <span
            title={folderLabel}
            style={{
              flex: 1,
              fontSize: 12,
              fontWeight: 600,
              color: '#cccccc',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
          >
            {folderLabel}
          </span>

          <button
            title={`Gallery mode: ${modeLabel} (click to switch between Auto, Shown, Hidden)`}
            onClick={handleCycleMode}
            style={{
              background: '#252526',
              border: '1px solid #454545',
              borderRadius: 3,
              color: galleryMode === 'shown' ? '#75beff' : '#aaaaaa',
              fontSize: 10,
              padding: '1px 5px',
              cursor: 'pointer',
              flexShrink: 0
            }}
          >
            {modeLabel}
          </button>

          <button
            title="Close gallery column"
            onClick={handleClose}
            style={{
              background: 'none',
              border: 'none',
              color: '#aaaaaa',
              fontSize: 15,
              lineHeight: 1,
              padding: '2px 4px',
              cursor: 'pointer',
              flexShrink: 0
            }}
          >
            ×
          </button>
        </div>

        {/* Body */}
        <div
          onContextMenu={(e) => {
            if (!selectedDir) return
            e.preventDefault()
            const rel =
              projectPath && selectedDir.startsWith(projectPath)
                ? selectedDir.slice(projectPath.length).replace(/^[/\\]+/, '').replace(/\\/g, '/')
                : ''
            setContextMenu({
              x: e.clientX,
              y: e.clientY,
              filePath: selectedDir,
              relativePath: rel,
              isDir: true
            })
          }}
          style={{
            flex: 1,
            overflowY: 'auto',
            overflowX: 'hidden',
            padding: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 12
          }}
        >
          {files.length === 0 && (
            <div
              style={{
                padding: '24px 12px',
                textAlign: 'center',
                color: '#777777',
                fontSize: 12
              }}
            >
              No files in this folder
            </div>
          )}

          {/* Audio section */}
          {audioFiles.length > 0 && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6
                }}
              >
                <span style={{ fontSize: 11, fontWeight: 600, color: '#9cdcfe', textTransform: 'uppercase', letterSpacing: 0.4 }}>
                  Audio ({audioFiles.length})
                </span>
                <div style={{ display: 'flex', gap: 4 }}>
                  {playingPath ? (
                    <button
                      onClick={stopPlayback}
                      style={{
                        background: '#5a1d1d',
                        border: '1px solid #8a3a3a',
                        borderRadius: 3,
                        color: '#f0c0c0',
                        fontSize: 11,
                        padding: '1px 7px',
                        cursor: 'pointer'
                      }}
                    >
                      ■ Stop
                    </button>
                  ) : (
                    <button
                      onClick={() => startTrack(audioFiles[0])}
                      title="Play all audio files sequentially"
                      style={{
                        background: '#0e639c',
                        border: '1px solid #0e639c',
                        borderRadius: 3,
                        color: '#ffffff',
                        fontSize: 11,
                        padding: '1px 7px',
                        cursor: 'pointer'
                      }}
                    >
                      ▶ Play all
                    </button>
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                {audioFiles.map((node) => {
                  const isPlayingThis = playingPath === node.path
                  const isOpen = openFile === node.path
                  const progressPct = isPlayingThis && duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0

                  return (
                    <div
                      key={node.path}
                      draggable
                      onDragStart={(e) => handleFileDragStart(e, node.path)}
                      onContextMenu={(e) => handleFileContextMenu(e, node)}
                      onDoubleClick={() => handleFileDoubleClick(node.path)}
                      style={{
                        background: isOpen ? '#37373d' : isPlayingThis ? '#26323d' : '#2a2a2c',
                        border: isOpen ? '1px solid #007acc' : '1px solid #353538',
                        borderRadius: 4,
                        padding: '5px 7px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <button
                          title={isPlayingThis && !isPaused ? 'Pause' : 'Play'}
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleTrack(node)
                          }}
                          style={{
                            width: 22,
                            height: 22,
                            borderRadius: '50%',
                            border: 'none',
                            background: isPlayingThis ? '#0e639c' : '#3c3c3c',
                            color: '#ffffff',
                            fontSize: 10,
                            cursor: 'pointer',
                            flexShrink: 0,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            padding: 0
                          }}
                        >
                          {isPlayingThis && !isPaused ? '❚❚' : '▶'}
                        </button>

                        <span
                          title={node.name}
                          onClick={() => selectFile(node)}
                          style={{
                            flex: 1,
                            fontSize: 12,
                            color: '#d4d4d4',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            cursor: 'pointer'
                          }}
                        >
                          {node.name}
                        </span>

                        {isPlayingThis && (
                          <span style={{ fontSize: 10, color: '#9cdcfe', flexShrink: 0 }}>
                            {formatTime(currentTime)}/{formatTime(duration)}
                          </span>
                        )}
                      </div>

                      {isPlayingThis && (
                        <div
                          onClick={(e) => {
                            const el = audioRef.current
                            if (!el || !duration) return
                            const rect = e.currentTarget.getBoundingClientRect()
                            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
                            el.currentTime = ratio * duration
                          }}
                          title="Click to seek"
                          style={{
                            height: 4,
                            background: '#3c3c3c',
                            borderRadius: 2,
                            overflow: 'hidden',
                            cursor: 'pointer'
                          }}
                        >
                          <div
                            style={{
                              width: `${progressPct}%`,
                              height: '100%',
                              background: '#3794ff'
                            }}
                          />
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* Images section */}
          {imageFiles.length > 0 && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: '#9cdcfe', textTransform: 'uppercase', letterSpacing: 0.4 }}>
                  Images ({imageFiles.length})
                </span>
                <div style={{ display: 'flex', gap: 2 }}>
                  {(['S', 'M', 'L'] as ThumbSize[]).map((sz) => (
                    <button
                      key={sz}
                      title={`Thumbnail size: ${sz}`}
                      onClick={() => setThumbSize(sz)}
                      style={{
                        background: thumbSize === sz ? '#0e639c' : '#2a2a2c',
                        border: '1px solid #3d3d3d',
                        borderRadius: 3,
                        color: thumbSize === sz ? '#ffffff' : '#aaaaaa',
                        fontSize: 10,
                        padding: '1px 5px',
                        cursor: 'pointer'
                      }}
                    >
                      {sz}
                    </button>
                  ))}
                </div>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: `repeat(auto-fill, minmax(${THUMB_MIN_PX[thumbSize]}px, 1fr))`,
                  gap: 6
                }}
              >
                {imageFiles.map((node) => {
                  const isOpen = openFile === node.path
                  const url = previewBaseUrl
                    ? buildPreviewUrl(previewBaseUrl, node.relativePath, fsRevision)
                    : ''
                  return (
                    <div
                      key={node.path}
                      title={node.name}
                      draggable
                      onDragStart={(e) => handleFileDragStart(e, node.path)}
                      onContextMenu={(e) => handleFileContextMenu(e, node)}
                      onDoubleClick={() => handleFileDoubleClick(node.path)}
                      onClick={() => selectFile(node)}
                      style={{
                        background: isOpen ? '#37373d' : '#2a2a2c',
                        border: isOpen ? '1px solid #007acc' : '1px solid #353538',
                        borderRadius: 4,
                        padding: 4,
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                        minWidth: 0
                      }}
                    >
                      <div
                        style={{
                          height: THUMB_HEIGHT_PX[thumbSize],
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          background: CHECKERBOARD_BG,
                          borderRadius: 2,
                          overflow: 'hidden'
                        }}
                      >
                        {url && (
                          <img
                            src={url}
                            alt={node.name}
                            loading="lazy"
                            draggable={false}
                            style={{
                              maxWidth: '100%',
                              maxHeight: '100%',
                              objectFit: 'contain'
                            }}
                          />
                        )}
                      </div>
                      <span
                        style={{
                          fontSize: 11,
                          color: '#cccccc',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          textAlign: 'center'
                        }}
                      >
                        {node.name}
                      </span>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* Video section */}
          {videoFiles.length > 0 && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: '#9cdcfe', textTransform: 'uppercase', letterSpacing: 0.4 }}>
                Video ({videoFiles.length})
              </span>
              {videoFiles.map((node) => {
                const isOpen = openFile === node.path
                const ext = getFileExtension(node.name).toUpperCase()
                return (
                  <div
                    key={node.path}
                    title={node.name}
                    draggable
                    onDragStart={(e) => handleFileDragStart(e, node.path)}
                    onContextMenu={(e) => handleFileContextMenu(e, node)}
                    onDoubleClick={() => handleFileDoubleClick(node.path)}
                    onClick={() => selectFile(node)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '4px 7px',
                      borderRadius: 4,
                      cursor: 'pointer',
                      background: isOpen ? '#37373d' : '#2a2a2c',
                      border: isOpen ? '1px solid #007acc' : '1px solid #353538'
                    }}
                  >
                    <span
                      style={{
                        fontSize: 10,
                        fontWeight: 600,
                        color: '#ce9178',
                        background: '#382a24',
                        borderRadius: 3,
                        padding: '1px 5px',
                        flexShrink: 0
                      }}
                    >
                      ▶ {ext}
                    </span>
                    <span
                      style={{
                        fontSize: 12,
                        color: '#cccccc',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {node.name}
                    </span>
                  </div>
                )
              })}
            </section>
          )}

          {/* 3D Models section */}
          {modelFiles.length > 0 && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: '#9cdcfe', textTransform: 'uppercase', letterSpacing: 0.4 }}>
                3D Models ({modelFiles.length})
              </span>
              {modelFiles.map((node) => {
                const isOpen = openFile === node.path
                const ext = getFileExtension(node.name).toUpperCase()
                return (
                  <div
                    key={node.path}
                    title={node.name}
                    draggable
                    onDragStart={(e) => handleFileDragStart(e, node.path)}
                    onContextMenu={(e) => handleFileContextMenu(e, node)}
                    onDoubleClick={() => handleFileDoubleClick(node.path)}
                    onClick={() => selectFile(node)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '4px 7px',
                      borderRadius: 4,
                      cursor: 'pointer',
                      background: isOpen ? '#37373d' : '#2a2a2c',
                      border: isOpen ? '1px solid #007acc' : '1px solid #353538'
                    }}
                  >
                    <span
                      style={{
                        fontSize: 10,
                        fontWeight: 600,
                        color: '#4ec9b0',
                        background: '#203632',
                        borderRadius: 3,
                        padding: '1px 5px',
                        flexShrink: 0
                      }}
                    >
                      ◆ {ext}
                    </span>
                    <span
                      style={{
                        fontSize: 12,
                        color: '#cccccc',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {node.name}
                    </span>
                  </div>
                )
              })}
            </section>
          )}

          {/* Other files section (text, code, PDF, unsupported binaries) */}
          {otherFiles.length > 0 && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: '#858585', textTransform: 'uppercase', letterSpacing: 0.4 }}>
                Files ({otherFiles.length})
              </span>
              {otherFiles.map((node) => {
                const isOpen = openFile === node.path
                const ext = getFileExtension(node.name).toUpperCase()
                return (
                  <div
                    key={node.path}
                    title={node.name}
                    draggable
                    onDragStart={(e) => handleFileDragStart(e, node.path)}
                    onContextMenu={(e) => handleFileContextMenu(e, node)}
                    onDoubleClick={() => handleFileDoubleClick(node.path)}
                    onClick={() => selectFile(node)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '3px 6px',
                      borderRadius: 3,
                      cursor: 'pointer',
                      background: isOpen ? '#37373d' : 'transparent',
                      border: isOpen ? '1px solid #007acc' : '1px solid transparent'
                    }}
                  >
                    <span
                      style={{
                        fontSize: 9,
                        color: '#858585',
                        background: '#2d2d30',
                        borderRadius: 2,
                        padding: '1px 4px',
                        minWidth: 26,
                        textAlign: 'center',
                        flexShrink: 0
                      }}
                    >
                      {ext || 'FILE'}
                    </span>
                    <span
                      style={{
                        fontSize: 12,
                        color: '#cccccc',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {node.name}
                    </span>
                  </div>
                )
              })}
            </section>
          )}
        </div>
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
          background: 'transparent',
          borderRight: '1px solid #3d3d3d'
        }}
        onMouseEnter={(e) => {
          ;(e.target as HTMLElement).style.background = '#007acc'
        }}
        onMouseLeave={(e) => {
          ;(e.target as HTMLElement).style.background = 'transparent'
        }}
      />
    </div>
  )
}
