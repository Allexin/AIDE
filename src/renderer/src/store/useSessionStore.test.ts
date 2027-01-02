import { describe, expect, it, vi } from 'vitest'
import { useSessionStore } from './useSessionStore'

describe('useSessionStore.resetTabs', () => {
  it('clears even the last stale tab and remote locks when reset with an empty array', () => {
    useSessionStore.getState().initWithTab({
      tabId: 'old-1',
      sessionId: 's-old',
      toolId: 'codex',
      toolName: 'Codex'
    })
    useSessionStore.getState().setRemoteLocked('old-1', true)

    useSessionStore.getState().resetTabs([])
    expect(useSessionStore.getState().tabs).toEqual([])
    expect(useSessionStore.getState().activeTabId).toBeNull()
    expect(useSessionStore.getState().remoteLockedTabs.size).toBe(0)
  })

  it('replaces all prior tabs atomically with fresh replacement tabs', () => {
    useSessionStore.getState().initWithTabs(
      [
        { tabId: 'old-a', sessionId: 'sa', toolId: 'codex', toolName: 'Codex' },
        { tabId: 'old-b', sessionId: 'sb', toolId: 'claude-code', toolName: 'Claude Code' }
      ],
      'old-a'
    )

    useSessionStore.getState().resetTabs([
      { tabId: 'fresh-1', sessionId: null, toolId: 'claude-code', toolName: 'Claude Code' }
    ])
    expect(useSessionStore.getState().tabs.map((t) => t.tabId)).toEqual(['fresh-1'])
    expect(useSessionStore.getState().activeTabId).toBe('fresh-1')
  })
})

describe('useSessionStore.updateSlug', () => {
  it('returns state unchanged without notifying subscribers when slug is already equal or tabId is missing', () => {
    useSessionStore.getState().initWithTab({
      tabId: 'tab-1',
      sessionId: null,
      title: 'Initial Title',
      toolId: 'opencode',
      toolName: 'OpenCode'
    })

    const listener = vi.fn()
    const unsub = useSessionStore.subscribe(listener)
    try {
      const stateBefore = useSessionStore.getState()
      const tabsBefore = stateBefore.tabs

      // Same slug: no-op, same state and tabs reference, no subscriber notification
      useSessionStore.getState().updateSlug('tab-1', 'Initial Title')
      expect(useSessionStore.getState()).toBe(stateBefore)
      expect(useSessionStore.getState().tabs).toBe(tabsBefore)
      expect(listener).not.toHaveBeenCalled()

      // Unknown tabId: no-op
      useSessionStore.getState().updateSlug('missing-tab', 'Anything')
      expect(useSessionStore.getState()).toBe(stateBefore)
      expect(listener).not.toHaveBeenCalled()

      // Changed slug: updates tab and notifies once
      useSessionStore.getState().updateSlug('tab-1', 'Updated Title')
      expect(useSessionStore.getState().tabs[0].slug).toBe('Updated Title')
      expect(listener).toHaveBeenCalledTimes(1)

      // Repeating the new slug is again a no-op
      const stateAfterUpdate = useSessionStore.getState()
      useSessionStore.getState().updateSlug('tab-1', 'Updated Title')
      expect(useSessionStore.getState()).toBe(stateAfterUpdate)
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      unsub()
    }
  })
})
