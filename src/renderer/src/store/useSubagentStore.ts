import { create } from 'zustand'
import type { TabSubagentsState } from '../../../shared/subagentTypes'

interface SubagentStore {
  byTab: Record<string, TabSubagentsState>
  setAll: (states: TabSubagentsState[]) => void
  setTab: (state: TabSubagentsState) => void
  clearTab: (tabId: string) => void
}

export const useSubagentStore = create<SubagentStore>((set) => ({
  byTab: {},
  setAll: (states) => set(() => {
    const next: Record<string, TabSubagentsState> = {}
    for (const s of states) {
      if (s.running.length > 0 || s.pendingFinished.length > 0) next[s.tabId] = s
    }
    return { byTab: next }
  }),
  setTab: (state) => set((prev) => {
    const next = { ...prev.byTab }
    if (state.running.length === 0 && state.pendingFinished.length === 0) {
      delete next[state.tabId]
    } else {
      next[state.tabId] = state
    }
    return { byTab: next }
  }),
  clearTab: (tabId) => set((prev) => {
    if (!(tabId in prev.byTab)) return prev
    const next = { ...prev.byTab }
    delete next[tabId]
    return { byTab: next }
  })
}))
