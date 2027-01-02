import { contextBridge, ipcRenderer } from 'electron'
import type { SettingsField } from '../shared/settingsTypes'
import type { FeatureLayer, FeatureLayerPatch } from '../shared/features'
import type { SkillsConfig } from '../shared/skillsTypes'
import type {
  CliModelCatalogSource,
  CliModelDiff,
  CliModelInfo,
  CliModelSharingConfig,
  CliModelStatusSummary,
  CliModelsState,
  CliModelsStateEntry,
  CliModelsSummary,
  RefreshCliModelsResult
} from '../shared/cliModelsTypes'
import type {
  RemoteInboundPeerInfo,
  RemoteOutboundPeerInfo,
  RemotePeerActionResult,
  RemotePeerPairInput,
  RemotePeerPairResult,
  RemotePeerPingResult,
  RemotePeersListResult
} from '../shared/remotePeers'

export type {
  SettingsField,
  SkillsConfig,
  CliModelInfo,
  CliModelSharingConfig,
  CliModelCatalogSource,
  CliModelDiff,
  CliModelStatusSummary,
  CliModelsSummary,
  CliModelsStateEntry,
  CliModelsState,
  RefreshCliModelsResult,
  RemoteOutboundPeerInfo,
  RemoteInboundPeerInfo,
  RemotePeersListResult,
  RemotePeerPairInput,
  RemotePeerPairResult,
  RemotePeerActionResult,
  RemotePeerPingResult
}

export type EditorSaveMode = 'auto' | 'ask' | 'readonly'

export interface EditorSettingsConfig {
  swapPanelsOnFocus: boolean
  saveMode: EditorSaveMode
  fontSize: number
}

export interface TerminalSettingsConfig {
  fontSize: number
}

export interface ReasoningConfig {
  showPanel: boolean
}

export interface ToolSettingsEntry {
  toolId: string
  name: string
  fields: SettingsField[]
  values: Record<string, unknown>
}

export interface AccountToolEntry {
  id: string
  name: string
  hasAccountSystem: boolean
  hasLoginIdentifier: boolean
  unsupportedReason: string | null
}

export interface PrivacyConfig {
  maskEmails: boolean
  viewerPagesStayInProject: boolean
  viewerPagesNetwork: boolean
}

export interface UpdatesConfig {
  notifyFrequency: 'never' | 'daily' | 'weekly' | 'monthly'
}

export interface SessionsConfig {
  maxSessionsInPicker: number
  maxRecentProjects: number
}

export interface RemoteCustomButton {
  label: string
  send: string
}

export interface RemoteButtonRow {
  buttons: RemoteCustomButton[]
}

export interface RemoteConfig {
  enabled: boolean
  remoteHost: string
  buttonSize: 'small' | 'medium' | 'large'
  buttonRows: RemoteButtonRow[]
}

export interface FeatureSettings {
  global: FeatureLayer
  project: { path: string; config: FeatureLayer; personal: FeatureLayer } | null
}

export interface WorkInstruction {
  aide: string
  override: string | null
}

export interface ProjectIsolationSettingsInfo {
  projectPath: string
  isolated: boolean
}

export interface ProjectIsolationSwitchResult {
  ok: boolean
  isolated?: boolean
  cancelled?: boolean
  error?: string
}

export interface SettingsNavigationTarget {
  tab?: 'general' | 'features' | 'cli' | 'remote'
  section?: string
}

export interface SettingsAPI {
  getEditorConfig: () => Promise<EditorSettingsConfig>
  saveEditorConfig: (config: Partial<EditorSettingsConfig>) => Promise<void>
  getTerminalConfig: () => Promise<TerminalSettingsConfig>
  saveTerminalConfig: (config: Partial<TerminalSettingsConfig>) => Promise<void>
  getReasoningConfig: () => Promise<ReasoningConfig>
  saveReasoningConfig: (config: Partial<ReasoningConfig>) => Promise<void>
  getPrivacyConfig: () => Promise<PrivacyConfig>
  savePrivacyConfig: (config: Partial<PrivacyConfig>) => Promise<void>
  getWorkInstruction: () => Promise<WorkInstruction>
  saveWorkInstruction: (override: string | null) => Promise<void>
  getToolSettings: () => Promise<ToolSettingsEntry[]>
  updateToolSettings: (toolId: string, values: Record<string, unknown>) => Promise<void>
  getCliModelsState: () => Promise<CliModelsState>
  updateCliModelSharing: (toolId: string, patch: Partial<CliModelSharingConfig>) => Promise<CliModelsState>
  refreshCliModels: (toolId: string) => Promise<{ result: RefreshCliModelsResult; state: CliModelsState }>
  markCliModelsSeen: (toolId: string) => Promise<CliModelsState>
  onCliModelsStatusChanged: (cb: (summary: CliModelsSummary) => void) => () => void
  getAccountTools: () => Promise<AccountToolEntry[]>
  getLoginIdentifier: (toolId: string) => Promise<string | null>
  resizeWindow: (height: number) => void
  getUpdatesConfig: () => Promise<UpdatesConfig>
  saveUpdatesConfig: (config: Partial<UpdatesConfig>) => Promise<void>
  getSkillsConfig: () => Promise<SkillsConfig>
  saveSkillsConfig: (config: Partial<SkillsConfig>) => Promise<void>
  getSessionsConfig: () => Promise<SessionsConfig>
  saveSessionsConfig: (config: Partial<SessionsConfig>) => Promise<void>
  getRemoteConfig: () => Promise<RemoteConfig>
  saveRemoteConfig: (config: Partial<RemoteConfig>) => Promise<void>
  listRemotePeers: () => Promise<RemotePeersListResult>
  pairRemotePeer: (input: RemotePeerPairInput) => Promise<RemotePeerPairResult>
  removeOutboundPeer: (id: string) => Promise<RemotePeerActionResult>
  revokeInboundPeer: (id: string) => Promise<RemotePeerActionResult>
  pingRemotePeer: (id: string) => Promise<RemotePeerPingResult>
  getActivatedTools: () => Promise<import('../shared/cliToolSelection').CliToolOptionItem[]>
  askAiAboutRemote: (toolId: string) => Promise<void>
  getFeatures: () => Promise<FeatureSettings>
  /** Null when saved; the reason when refused (nothing is written then). */
  saveFeatures: (global: FeatureLayerPatch, personal: FeatureLayerPatch | null, options?: { patch?: boolean }) => Promise<string | null>
  getProjectIsolation: () => Promise<ProjectIsolationSettingsInfo | null>
  switchProjectIsolation: (targetIsolated: boolean) => Promise<ProjectIsolationSwitchResult>
  onNavigate: (cb: (target: SettingsNavigationTarget) => void) => () => void
}

const settingsApi: SettingsAPI = {
  getEditorConfig: () => ipcRenderer.invoke('settings:get-editor'),
  saveEditorConfig: (config) => ipcRenderer.invoke('settings:save-editor', config),
  getTerminalConfig: () => ipcRenderer.invoke('settings:get-terminal'),
  saveTerminalConfig: (config) => ipcRenderer.invoke('settings:save-terminal', config),
  getReasoningConfig: () => ipcRenderer.invoke('settings:get-reasoning'),
  saveReasoningConfig: (config) => ipcRenderer.invoke('settings:save-reasoning', config),
  getPrivacyConfig: () => ipcRenderer.invoke('settings:get-privacy'),
  savePrivacyConfig: (config) => ipcRenderer.invoke('settings:save-privacy', config),
  getWorkInstruction: () => ipcRenderer.invoke('settings:get-work-instruction'),
  saveWorkInstruction: (override) => ipcRenderer.invoke('settings:save-work-instruction', override),
  getToolSettings: () => ipcRenderer.invoke('tool-settings:get-all'),
  updateToolSettings: (toolId, values) => ipcRenderer.invoke('tool-settings:update', toolId, values),
  getCliModelsState: () => ipcRenderer.invoke('cli-models:get-state'),
  updateCliModelSharing: (toolId, patch) => ipcRenderer.invoke('cli-models:update-config', toolId, patch),
  refreshCliModels: (toolId) => ipcRenderer.invoke('cli-models:refresh', toolId),
  markCliModelsSeen: (toolId) => ipcRenderer.invoke('cli-models:mark-seen', toolId),
  onCliModelsStatusChanged: (cb) => {
    const handler = (_: unknown, summary: CliModelsSummary): void => cb(summary)
    ipcRenderer.on('cli-models:status-changed', handler)
    return () => ipcRenderer.removeListener('cli-models:status-changed', handler)
  },
  getAccountTools: () => ipcRenderer.invoke('accounts:get-tools'),
  getLoginIdentifier: (toolId) => ipcRenderer.invoke('accounts:get-login-identifier', toolId),
  resizeWindow: (height) => ipcRenderer.send('settings:resize', height),
  getUpdatesConfig: () => ipcRenderer.invoke('settings:get-updates'),
  saveUpdatesConfig: (config) => ipcRenderer.invoke('settings:save-updates', config),
  getSkillsConfig: () => ipcRenderer.invoke('settings:get-skills'),
  saveSkillsConfig: (config) => ipcRenderer.invoke('settings:save-skills', config),
  getSessionsConfig: () => ipcRenderer.invoke('settings:get-sessions'),
  saveSessionsConfig: (config) => ipcRenderer.invoke('settings:save-sessions', config),
  getRemoteConfig: () => ipcRenderer.invoke('settings:get-remote'),
  saveRemoteConfig: (config) => ipcRenderer.invoke('settings:save-remote', config),
  listRemotePeers: () => ipcRenderer.invoke('remote-peers:list'),
  pairRemotePeer: (input) => ipcRenderer.invoke('remote-peers:pair', input),
  removeOutboundPeer: (id) => ipcRenderer.invoke('remote-peers:remove-outbound', { id }),
  revokeInboundPeer: (id) => ipcRenderer.invoke('remote-peers:revoke-inbound', { id }),
  pingRemotePeer: (id) => ipcRenderer.invoke('remote-peers:ping', { id }),
  getActivatedTools: () => ipcRenderer.invoke('settings:get-activated-tools'),
  askAiAboutRemote: (toolId) => ipcRenderer.invoke('settings:ask-ai-remote', toolId),
  getFeatures: () => ipcRenderer.invoke('settings:get-features'),
  saveFeatures: (global, personal, options) => ipcRenderer.invoke('settings:save-features', global, personal, options),
  getProjectIsolation: () => ipcRenderer.invoke('settings:get-project-isolation'),
  switchProjectIsolation: (targetIsolated) => ipcRenderer.invoke('settings:switch-project-isolation', targetIsolated),
  onNavigate: (cb) => {
    const handler = (_: unknown, target: SettingsNavigationTarget): void => cb(target)
    ipcRenderer.on('settings:navigate', handler)
    return () => ipcRenderer.removeListener('settings:navigate', handler)
  }
}

contextBridge.exposeInMainWorld('settingsApi', settingsApi)
