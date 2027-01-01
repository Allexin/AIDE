import { describe, expect, it } from 'vitest'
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
