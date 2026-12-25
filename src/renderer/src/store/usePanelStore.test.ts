import { beforeEach, describe, expect, it } from 'vitest'
import { isGalleryVisible, usePanelStore } from './usePanelStore'

describe('Folder Gallery close and visibility behavior', () => {
  beforeEach(() => {
    usePanelStore.setState({
      galleryMode: 'auto',
      galleryDismissedDir: null
    })
  })

  it('closing Folder Gallery from shown mode switches to auto instead of hidden', () => {
    usePanelStore.getState().setGalleryMode('shown')
    expect(isGalleryVisible('shown', '/proj/src', false, null)).toBe(true)

    usePanelStore.getState().closeGallery('/proj/src')
    const state = usePanelStore.getState()
    expect(state.galleryMode).toBe('auto')
    expect(state.galleryDismissedDir).toBe('/proj/src')
    expect(isGalleryVisible(state.galleryMode, '/proj/src', false, state.galleryDismissedDir)).toBe(false)
    // Navigating to a media folder later opens Gallery automatically
    expect(isGalleryVisible(state.galleryMode, '/proj/assets', true, state.galleryDismissedDir)).toBe(true)
  })

  it('closing Folder Gallery on a media folder switches to auto and hides it for that folder until changed or reopened', () => {
    usePanelStore.getState().setGalleryMode('shown')
    usePanelStore.getState().closeGallery('/proj/assets')

    const afterClose = usePanelStore.getState()
    expect(afterClose.galleryMode).toBe('auto')
    expect(isGalleryVisible(afterClose.galleryMode, '/proj/assets', true, afterClose.galleryDismissedDir)).toBe(false)

    // Selecting another media folder opens Gallery automatically
    expect(isGalleryVisible(afterClose.galleryMode, '/proj/icons', true, afterClose.galleryDismissedDir)).toBe(true)

    // Clearing dismissal (e.g. re-expanding or re-selecting) reopens Gallery on the same media folder
    usePanelStore.getState().clearGalleryDismissed()
    const afterClear = usePanelStore.getState()
    expect(isGalleryVisible(afterClear.galleryMode, '/proj/assets', true, afterClear.galleryDismissedDir)).toBe(true)
  })

  it('explicitly setting gallery mode clears dismissal and still supports hidden (Off)', () => {
    usePanelStore.getState().closeGallery('/proj/assets')
    expect(usePanelStore.getState().galleryDismissedDir).toBe('/proj/assets')

    usePanelStore.getState().setGalleryMode('hidden')
    expect(usePanelStore.getState().galleryMode).toBe('hidden')
    expect(usePanelStore.getState().galleryDismissedDir).toBeNull()
    expect(isGalleryVisible('hidden', '/proj/assets', true, null)).toBe(false)

    usePanelStore.getState().setGalleryMode('auto')
    expect(isGalleryVisible('auto', '/proj/assets', true, null)).toBe(true)
  })
})
