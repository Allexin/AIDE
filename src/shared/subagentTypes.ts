export type SubagentState = 'running' | 'stopping' | 'completed' | 'failed' | 'stopped'

export interface SubagentUiItem {
  id: string
  cli: string
  model?: string
  state: SubagentState
  thinking?: string
  activity?: string
  startedAt: number
  finishedAt?: number
  notified: boolean
}

export interface TabSubagentsState {
  tabId: string
  running: SubagentUiItem[]
  pendingFinished: SubagentUiItem[]
  notificationBlockedByDraft: boolean
}
