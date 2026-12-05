import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import {
  buildPreviewUrl,
  formatFileSize,
  getFileExtension,
  type FileViewKind
} from '../../../../shared/mediaTypes'
import { diffMarkdown } from '../../../../shared/viewer/mdDiff'
import { resolveAsset } from '../../../../shared/viewer/assets'
import { colorize } from '../history/markdown'
import { renderMermaid } from '../viewer/mermaid'
import '../history/transcript.css'
import '../viewer/viewer.css'
import { useToastStore } from '../../store/useToastStore'

const Model3DViewer = React.lazy(() => import('./Model3DViewer'))

export type BinaryViewKind = Exclude<FileViewKind, 'text'>

interface BinaryViewerProps {
  filePath: string
  relativePath: string
  kind: BinaryViewKind
  size: number
  mtime: number
  previewBaseUrl: string | null
  markdownContent?: string
  onDimensionsChange?: (dims: { width: number; height: number } | null) => void
}

const MD_PURIFY = {
  FORBID_TAGS: ['script', 'style', 'iframe', 'form', 'input', 'button', 'textarea', 'select', 'object', 'embed', 'video', 'audio'],
  FORBID_ATTR: ['style']
}

function MarkdownPreview({
  content,
  relativePath,
  previewBaseUrl,
  mtime
}: {
  content: string
  relativePath: string
  previewBaseUrl: string | null
  mtime: number
}): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const assetBase = useMemo(() => {
    if (!previewBaseUrl) return ''
    const base = previewBaseUrl.endsWith('/') ? previewBaseUrl : `${previewBaseUrl}/`
    const norm = relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
    const slash = norm.lastIndexOf('/')
    if (slash < 0) return base
    const dirEncoded = norm
      .slice(0, slash)
      .split('/')
      .map(encodeURIComponent)
      .join('/')
    return `${base}${dirEncoded}/`
  }, [previewBaseUrl, relativePath])

  const assetVersion = Math.trunc(mtime)

  const html = useMemo(() => {
    const rendered = diffMarkdown(null, content)
    const hook = (node: Element): void => {
      if (node.tagName === 'IMG' && assetBase) {
        const src = node.getAttribute('src')
        if (src) node.setAttribute('src', resolveAsset(src, assetBase, assetVersion))
      }
    }
    DOMPurify.addHook('afterSanitizeAttributes', hook)
    try {
      return DOMPurify.sanitize(rendered.html, MD_PURIFY) as string
    } finally {
      DOMPurify.removeHook('afterSanitizeAttributes')
    }
  }, [content, assetBase, assetVersion])

  useEffect(() => {
    const root = ref.current
    if (!root) return
    let alive = true
    for (const pre of Array.from(root.querySelectorAll('pre.md-code:not(.md-code-diff)'))) {
      const code = pre.querySelector('code')
      if (!code) continue
      void colorize(code.textContent ?? '', pre.getAttribute('data-lang') ?? '').then((colored) => {
        if (alive && colored !== null) code.innerHTML = colored
      })
    }
    for (const pre of Array.from(root.querySelectorAll('pre.md-mermaid'))) {
      const source = pre.querySelector('code')?.textContent ?? ''
      if (!source.trim()) continue
      void renderMermaid(source).then((result) => {
        if (!alive || !pre.isConnected) return
        if ('svg' in result) {
          const box = document.createElement('div')
          box.className = 'md-mermaid-svg'
          box.innerHTML = result.svg
          pre.replaceWith(box)
        } else {
          const note = document.createElement('div')
          note.className = 'md-mermaid-error'
          note.textContent = `Mermaid: ${result.error}`
          pre.after(note)
        }
      })
    }
    return () => {
      alive = false
    }
  }, [html])

  const handleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    const anchor = (e.target as HTMLElement | null)?.closest('a')
    if (!anchor) return
    const href = anchor.getAttribute('href')
    if (!href) return
    e.preventDefault()
    if (/^https?:\/\//i.test(href)) {
      void window.editorApi.shellOpenPath(href)
    }
  }

  return (
    <div
      onClick={handleClick}
      style={{
        width: '100%',
        height: '100%',
        overflowY: 'auto',
        overflowX: 'hidden',
        background: '#1e1e1e',
        padding: '20px 28px',
        boxSizing: 'border-box'
      }}
    >
      <div
        ref={ref}
        className="md vd-doc"
        style={{ maxWidth: 860, margin: '0 auto' }}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  )
}

const CHECKERBOARD_BG =
  'repeating-conic-gradient(#2c2c2c 0% 25%, #222222 0% 50%) 50% / 16px 16px'

const actionBtnStyle: React.CSSProperties = {
  background: '#3c3c3c',
  border: '1px solid #555',
  borderRadius: 4,
  color: '#e0e0e0',
  fontSize: 12,
  padding: '6px 12px',
  cursor: 'pointer'
}

const zoomBtnStyle: React.CSSProperties = {
  background: '#252526',
  border: '1px solid #454545',
  borderRadius: 3,
  color: '#cccccc',
  fontSize: 11,
  padding: '2px 7px',
  cursor: 'pointer'
}

function ImageViewer({
  url,
  fileName,
  onDimensionsChange
}: {
  url: string
  fileName: string
  onDimensionsChange?: (dims: { width: number; height: number } | null) => void
}): React.ReactElement {
  const [zoom, setZoom] = useState<'fit' | number>('fit')
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    setZoom('fit')
    setNatural(null)
    setError(false)
    onDimensionsChange?.(null)
  }, [url, onDimensionsChange])

  const zoomIn = (): void => {
    setZoom((z) => {
      const cur = z === 'fit' ? 1 : z
      return Math.min(8, Math.round(cur * 1.25 * 100) / 100)
    })
  }

  const zoomOut = (): void => {
    setZoom((z) => {
      const cur = z === 'fit' ? 1 : z
      return Math.max(0.1, Math.round((cur / 1.25) * 100) / 100)
    })
  }

  const handleWheel = (e: React.WheelEvent): void => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    if (e.deltaY < 0) zoomIn()
    else zoomOut()
  }

  if (error) {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: '#999',
          fontSize: 13
        }}
      >
        Failed to render image.
      </div>
    )
  }

  return (
    <div
      onWheel={handleWheel}
      style={{
        width: '100%',
        height: '100%',
        position: 'relative',
        overflow: 'auto',
        display: 'flex',
        alignItems: zoom === 'fit' ? 'center' : 'flex-start',
        justifyContent: zoom === 'fit' ? 'center' : 'flex-start',
        background: '#1a1a1a',
        padding: 16,
        boxSizing: 'border-box'
      }}
    >
      <img
        src={url}
        alt={fileName}
        draggable={false}
        onLoad={(e) => {
          const img = e.currentTarget
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            const dims = { width: img.naturalWidth, height: img.naturalHeight }
            setNatural(dims)
            onDimensionsChange?.(dims)
          }
        }}
        onError={() => setError(true)}
        style={
          zoom === 'fit'
            ? {
                maxWidth: '100%',
                maxHeight: '100%',
                objectFit: 'contain',
                background: CHECKERBOARD_BG,
                boxShadow: '0 2px 12px rgba(0,0,0,0.45)'
              }
            : {
                width: natural ? Math.round(natural.width * zoom) : undefined,
                height: natural ? Math.round(natural.height * zoom) : undefined,
                margin: 'auto',
                background: CHECKERBOARD_BG,
                boxShadow: '0 2px 12px rgba(0,0,0,0.45)',
                imageRendering: zoom >= 3 ? 'pixelated' : 'auto'
              }
        }
      />

      {/* Zoom bar */}
      <div
        style={{
          position: 'absolute',
          right: 12,
          bottom: 12,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          background: 'rgba(30,30,30,0.9)',
          border: '1px solid #3d3d3d',
          borderRadius: 4,
          padding: '4px 6px'
        }}
      >
        <button
          title="Fit to panel"
          style={{
            ...zoomBtnStyle,
            background: zoom === 'fit' ? '#0e639c' : '#252526',
            color: zoom === 'fit' ? '#ffffff' : '#cccccc'
          }}
          onClick={() => setZoom('fit')}
        >
          Fit
        </button>
        <button
          title="Actual size (100%)"
          style={{
            ...zoomBtnStyle,
            background: zoom === 1 ? '#0e639c' : '#252526',
            color: zoom === 1 ? '#ffffff' : '#cccccc'
          }}
          onClick={() => setZoom(1)}
        >
          100%
        </button>
        <button title="Zoom out" style={zoomBtnStyle} onClick={zoomOut}>
          −
        </button>
        <button title="Zoom in" style={zoomBtnStyle} onClick={zoomIn}>
          +
        </button>
        {zoom !== 'fit' && (
          <span style={{ fontSize: 11, color: '#999', minWidth: 38, textAlign: 'right' }}>
            {Math.round(zoom * 100)}%
          </span>
        )}
      </div>
    </div>
  )
}

function UnsupportedBinaryView({
  filePath,
  fileName,
  size
}: {
  filePath: string
  fileName: string
  size: number
}): React.ReactElement {
  const [apps, setApps] = useState<AssociatedApp[]>([])
  const [loadingApps, setLoadingApps] = useState(true)
  const ext = getFileExtension(fileName).toUpperCase()

  useEffect(() => {
    let cancelled = false
    setLoadingApps(true)
    setApps([])
    window.editorApi
      .getAssociatedApps(filePath)
      .then((list) => {
        if (!cancelled) {
          setApps(list)
          setLoadingApps(false)
        }
      })
      .catch(() => {
        if (!cancelled) setLoadingApps(false)
      })
    return () => {
      cancelled = true
    }
  }, [filePath])

  const handleOpenWith = async (app: AssociatedApp): Promise<void> => {
    const res = await window.editorApi.openWithApp(filePath, app.id)
    if (!res.ok) {
      useToastStore.getState().show(`Could not open with ${app.name}: ${res.error ?? 'Unknown error'}`)
    }
  }

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#1e1e1e',
        padding: 24,
        boxSizing: 'border-box',
        overflow: 'auto'
      }}
    >
      <div
        style={{
          maxWidth: 460,
          width: '100%',
          background: '#252526',
          border: '1px solid #3d3d3d',
          borderRadius: 6,
          padding: '22px 24px',
          color: '#cccccc',
          display: 'flex',
          flexDirection: 'column',
          gap: 14
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              minWidth: 40,
              height: 40,
              padding: '0 8px',
              borderRadius: 6,
              background: '#333333',
              border: '1px solid #454545',
              fontSize: 11,
              fontWeight: 700,
              color: '#9cdcfe',
              flexShrink: 0
            }}
          >
            {ext || 'BIN'}
          </span>
          <div style={{ minWidth: 0 }}>
            <div
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: '#e0e0e0',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
              title={fileName}
            >
              {fileName}
            </div>
            <div style={{ fontSize: 12, color: '#858585', marginTop: 2 }}>
              Binary file · {formatFileSize(size)}
            </div>
          </div>
        </div>

        <div style={{ fontSize: 13, color: '#aaaaaa', lineHeight: 1.5 }}>
          The built-in viewer cannot display this file format.
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button
            style={{ ...actionBtnStyle, background: '#0e639c', borderColor: '#0e639c', color: '#ffffff' }}
            onClick={() => void window.editorApi.shellOpenPath(filePath)}
          >
            Open in default app
          </button>
          <button
            style={actionBtnStyle}
            onClick={() => void window.editorApi.shellShowItemInFolder(filePath)}
          >
            Show in Folder
          </button>
        </div>

        {(loadingApps || apps.length > 0) && (
          <div style={{ borderTop: '1px solid #3d3d3d', paddingTop: 12 }}>
            <div style={{ fontSize: 11, color: '#858585', marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.4 }}>
              Associated applications
            </div>
            {loadingApps ? (
              <div style={{ fontSize: 12, color: '#777777' }}>Searching registered apps...</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {apps.map((app) => (
                  <button
                    key={app.id}
                    title={app.exePath}
                    style={{
                      ...actionBtnStyle,
                      textAlign: 'left',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10
                    }}
                    onClick={() => void handleOpenWith(app)}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {app.name}
                    </span>
                    <span
                      style={{
                        fontSize: 11,
                        color: '#858585',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                        maxWidth: '50%'
                      }}
                    >
                      {app.exePath.split(/[/\\]/).pop()}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export default function BinaryViewer({
  filePath,
  relativePath,
  kind,
  size,
  mtime,
  previewBaseUrl,
  markdownContent,
  onDimensionsChange
}: BinaryViewerProps): React.ReactElement {
  const fileName = relativePath.split('/').pop() ?? filePath
  const ext = getFileExtension(fileName).toUpperCase()
  const url = previewBaseUrl ? buildPreviewUrl(previewBaseUrl, relativePath, Math.trunc(mtime)) : null

  if (kind === 'markdown') {
    return (
      <MarkdownPreview
        content={markdownContent ?? ''}
        relativePath={relativePath}
        previewBaseUrl={previewBaseUrl}
        mtime={mtime}
      />
    )
  }

  if (kind === 'binary' || !url) {
    return <UnsupportedBinaryView filePath={filePath} fileName={fileName} size={size} />
  }

  if (kind === 'image' || kind === 'svg') {
    return <ImageViewer url={url} fileName={fileName} onDimensionsChange={onDimensionsChange} />
  }

  if (kind === 'audio') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#1e1e1e',
          padding: 24,
          boxSizing: 'border-box'
        }}
      >
        <div
          style={{
            maxWidth: 480,
            width: '100%',
            background: '#252526',
            border: '1px solid #3d3d3d',
            borderRadius: 6,
            padding: '22px 24px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 40,
                height: 40,
                borderRadius: 6,
                background: '#2d3b4d',
                color: '#75beff',
                fontSize: 18,
                flexShrink: 0
              }}
            >
              ♪
            </span>
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: 14,
                  fontWeight: 600,
                  color: '#e0e0e0',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap'
                }}
                title={fileName}
              >
                {fileName}
              </div>
              <div style={{ fontSize: 12, color: '#858585', marginTop: 2 }}>
                {ext || 'Audio'} · {formatFileSize(size)}
              </div>
            </div>
          </div>

          <audio
            key={url}
            controls
            preload="metadata"
            src={url}
            style={{ width: '100%', outline: 'none' }}
          />
        </div>
      </div>
    )
  }

  if (kind === 'video') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#141414',
          padding: 16,
          boxSizing: 'border-box'
        }}
      >
        <video
          key={url}
          controls
          preload="metadata"
          src={url}
          style={{
            maxWidth: '100%',
            maxHeight: '100%',
            outline: 'none',
            boxShadow: '0 2px 12px rgba(0,0,0,0.5)'
          }}
        />
      </div>
    )
  }

  if (kind === 'model3d') {
    return (
      <Suspense
        fallback={
          <div
            style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: '#1a1a1d',
              color: '#cccccc',
              fontSize: 13
            }}
          >
            Loading 3D viewer…
          </div>
        }
      >
        <Model3DViewer url={url} fileName={fileName} />
      </Suspense>
    )
  }

  // PDF
  return (
    <iframe
      key={url}
      src={url}
      title={fileName}
      style={{
        width: '100%',
        height: '100%',
        border: 'none',
        background: '#2b2b2b'
      }}
    />
  )
}
