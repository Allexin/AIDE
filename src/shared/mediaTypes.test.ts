import { describe, expect, it } from 'vitest'
import {
  buildPreviewUrl,
  formatFileSize,
  getFileExtension,
  getMediaKind,
  isBinaryMediaKind,
  isMarkdownFile,
  isMediaFile
} from './mediaTypes'

describe('mediaTypes', () => {
  it('extracts lowercase extensions', () => {
    expect(getFileExtension('photo.JPG')).toBe('jpg')
    expect(getFileExtension('C:\\dir\\sub\\sound.wav')).toBe('wav')
    expect(getFileExtension('README')).toBe('')
    expect(getFileExtension('.gitignore')).toBe('')
  })

  it('classifies media kinds accurately', () => {
    expect(getMediaKind('a.png')).toBe('image')
    expect(getMediaKind('a.jpeg')).toBe('image')
    expect(getMediaKind('a.webp')).toBe('image')
    expect(getMediaKind('icon.svg')).toBe('svg')
    expect(getMediaKind('voice.wav')).toBe('audio')
    expect(getMediaKind('track.mp3')).toBe('audio')
    expect(getMediaKind('clip.mp4')).toBe('video')
    expect(getMediaKind('doc.pdf')).toBe('pdf')
    expect(getMediaKind('hero.glb')).toBe('model3d')
    expect(getMediaKind('scene.GLTF')).toBe('model3d')
    expect(getMediaKind('mesh.obj')).toBe('model3d')
    expect(getMediaKind('part.stl')).toBe('model3d')
    expect(getMediaKind('rig.fbx')).toBe('model3d')
    expect(getMediaKind('scan.ply')).toBe('model3d')
    expect(getMediaKind('index.ts')).toBeNull()
    expect(getMediaKind('archive.zip')).toBeNull()
  })

  it('distinguishes binary media from editable SVG', () => {
    expect(isBinaryMediaKind(getMediaKind('a.png'))).toBe(true)
    expect(isBinaryMediaKind(getMediaKind('a.wav'))).toBe(true)
    expect(isBinaryMediaKind(getMediaKind('a.glb'))).toBe(true)
    expect(isBinaryMediaKind(getMediaKind('a.obj'))).toBe(true)
    expect(isBinaryMediaKind(getMediaKind('a.svg'))).toBe(false)
    expect(isMediaFile('a.svg')).toBe(true)
    expect(isMediaFile('a.ts')).toBe(false)
    expect(isMediaFile('README.md')).toBe(false)
    expect(isMarkdownFile('README.md')).toBe(true)
    expect(isMarkdownFile('docs/guide.MARKDOWN')).toBe(true)
    expect(isMarkdownFile('index.ts')).toBe(false)
  })

  it('builds encoded aide-preview URLs with optional cache bust version', () => {
    expect(buildPreviewUrl('aide-preview://tok/', 'assets/my sound #1.mp3')).toBe(
      'aide-preview://tok/assets/my%20sound%20%231.mp3'
    )
    expect(buildPreviewUrl('aide-preview://tok', 'img/a.png', 12345)).toBe(
      'aide-preview://tok/img/a.png?v=12345'
    )
  })

  it('formats file sizes cleanly', () => {
    expect(formatFileSize(0)).toBe('0 B')
    expect(formatFileSize(512)).toBe('512 B')
    expect(formatFileSize(1536)).toBe('1.5 KB')
    expect(formatFileSize(25 * 1024)).toBe('25 KB')
    expect(formatFileSize(2.5 * 1024 * 1024)).toBe('2.5 MB')
  })
})
