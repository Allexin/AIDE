/**
 * Shared media classification and URL helpers for the built-in read-only
 * binary/media viewer and the Folder Gallery column.
 */

export type MediaKind = 'image' | 'svg' | 'audio' | 'video' | 'pdf' | 'model3d'
export type FileViewKind = MediaKind | 'markdown' | 'binary' | 'text'
export type GalleryMode = 'hidden' | 'shown' | 'auto'

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico'])
const AUDIO_EXTS = new Set(['wav', 'mp3', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac'])
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov'])
const MODEL3D_EXTS = new Set(['glb', 'gltf', 'obj', 'stl', 'fbx', 'ply'])

export function getFileExtension(filePath: string): string {
  const name = filePath.split(/[/\\]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return ''
  return name.slice(dot + 1).toLowerCase()
}

export function getMediaKind(filePath: string): MediaKind | null {
  const ext = getFileExtension(filePath)
  if (!ext) return null
  if (ext === 'svg') return 'svg'
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (AUDIO_EXTS.has(ext)) return 'audio'
  if (VIDEO_EXTS.has(ext)) return 'video'
  if (ext === 'pdf') return 'pdf'
  if (MODEL3D_EXTS.has(ext)) return 'model3d'
  return null
}

/** True for any binary/3D media format (excludes SVG, which is editable XML). */
export function isBinaryMediaKind(kind: MediaKind | null): boolean {
  return kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'pdf' || kind === 'model3d'
}

/** True for Markdown documents (dual Preview / Code mode in EditorPanel, does not trigger Gallery Auto mode). */
export function isMarkdownFile(filePath: string): boolean {
  const ext = getFileExtension(filePath)
  return ext === 'md' || ext === 'markdown'
}

/** True when the file should trigger Auto-mode in the Folder Gallery. */
export function isMediaFile(filePath: string): boolean {
  return getMediaKind(filePath) !== null
}

/** Build an `aide-preview://` URL for a project-relative path (forward slashes). */
export function buildPreviewUrl(previewBaseUrl: string, relativePath: string, version?: number): string {
  const base = previewBaseUrl.endsWith('/') ? previewBaseUrl : `${previewBaseUrl}/`
  const encoded = relativePath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeURIComponent)
    .join('/')
  return version !== undefined ? `${base}${encoded}?v=${version}` : `${base}${encoded}`
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`
  const gb = mb / 1024
  return `${gb.toFixed(2)} GB`
}
