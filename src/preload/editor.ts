import { clipboard, contextBridge, ipcRenderer, webUtils } from 'electron'
import type { CliModelsSummary } from '../shared/cliModelsTypes'
import type { SkillActionResult, SkillsScanResult } from '../shared/skillsTypes'
import type { TerminalFontConfig } from '../shared/terminalFont'
export type { CliModelsSummary, TerminalFontConfig }

export type EditorSaveMode = 'auto' | 'ask' | 'readonly'
export type GalleryMode = 'hidden' | 'shown' | 'auto'

export interface AssociatedApp {
  id: string
  name: string
  exePath: string
}

export interface ProjectSettings {
  activePanelRatio: number
  editorSplitRatio?: number
  collapsedWidthPx: number
  fileTreeWidth: number
  galleryMode?: GalleryMode
  galleryWidth?: number
  webViewWidth?: number
  editorSaveMode?: EditorSaveMode
}

// Matches TreeNode in env.d.ts
interface TreeNode {
  name: string
  path: string
  relativePath: string
  type: 'file' | 'directory'
}

// Matches GitStatusResult in env.d.ts
interface GitStatusResult {
  available: boolean
  changed: string[]
  deleted: string[]
}

interface SessionTabInfo {
  tabId: string
  sessionId: string | null
  title?: string
  toolId: string
  toolName: string
}

interface InitialTabsResult {
  tabs: SessionTabInfo[]
  activeSessionId: string | null
}

export interface EditorConfig {
  maxFileSizeMb: number
  fontFamily: string
  fontSize: number
  minimap: boolean
  wordWrap: string
  lineNumbers: string
  tabSize: number
  swapPanelsOnFocus: boolean
  saveMode: EditorSaveMode
}

interface ToolbarButton {
  id: string
  icon: string
  tooltip: string
  command: string
  cwd?: string
  autoClear?: boolean
  sound?: boolean
  useHostProfile?: boolean
  channels?: {
    stdout?: { name: string; attention?: boolean }
    stderr?: { name: string; attention?: boolean }
  }
}

interface ToolbarPresetGroup {
  type: string
  label: string
  buttons: ToolbarButton[]
}

interface ToolbarSplitter {
  type: 'splitter'
}

type ToolbarItem = ToolbarButton | ToolbarSplitter

interface ToolbarInfo {
  buttons: ToolbarItem[]
  projectType: string
  suggestedType: string | null
}

export type OpenTerminalLinkResult =
  | { opened: true; kind: 'external' | 'path' }
  | {
      opened: true
      kind: 'project-file' | 'project-dir'
      path: string
      relativePath: string
      line?: number
      column?: number
    }
  | { opened: false; reason?: string }

export interface EditorAPI {
  // Menu: notify main when a file is opened/closed (enables/disables Edit menu)
  notifyEditorFileChanged: (hasFile: boolean) => void
  // Menu: listen for edit commands triggered from the native menu
  onMenuEditCommand: (cb: (command: string) => void) => () => void

  getProjectPath: () => Promise<string | null>
  getProjectIsolation: () => Promise<{ isolated: boolean }>
  onProjectIsolationChanged: (cb: (payload: { isolated: boolean }) => void) => () => void
  openProjectEnvironmentSettings: () => Promise<void>
  getProjectSettings: () => Promise<ProjectSettings>
  getPreviewBaseUrl: () => Promise<string | null>
  saveFileTreeWidth: (width: number) => Promise<void>
  saveGallerySettings: (payload: { galleryMode?: GalleryMode; galleryWidth?: number }) => Promise<void>
  saveWebViewWidth: (width: number) => Promise<void>
  savePanelSplit: (payload: { activePanelRatio?: number; editorSplitRatio?: number; swapPanelsOnFocus?: boolean }) => Promise<void>
  saveProjectSaveMode: (mode: EditorSaveMode) => Promise<void>
  onEditorConfigChanged: (cb: (config: EditorConfig) => void) => () => void
  onTerminalFontConfigChanged: (cb: (config: TerminalFontConfig) => void) => () => void
  saveLogPanelHeight: (height: number) => Promise<void>
  getReasoningConfig: () => Promise<{ showPanel: boolean }>
  getConfig: () => Promise<{
    editor: EditorConfig
    terminal: TerminalFontConfig
    ui: { fileTreeWidthPx: number; logPanelExpandedHeightPx: number; galleryMode: GalleryMode }
    toolbar: { sounds: { complete: Array<{ freq: number; dur: number; delay: number }>; error: Array<{ freq: number; dur: number; delay: number }>; completeAndWait: Array<{ freq: number; dur: number; delay: number }> } }
  }>

  // File tree
  readDir: (dirPath: string) => Promise<TreeNode[]>
  searchFiles: (query: string) => Promise<{ ready: boolean; files: TreeNode[] }>
  getGitStatus: () => Promise<GitStatusResult>
  onFileIndexUpdated: (cb: () => void) => () => void
  onGitStatusUpdated: (cb: (status: GitStatusResult) => void) => () => void
  onFsChanged: (cb: (event: { path: string }) => void) => () => void
  onFileTreeHighlight: (cb: (payload: { relPaths: string[]; seq: number }) => void) => () => void
  /** The file viewer asks to open a file in the editor. */
  onViewerOpenFile: (cb: (file: { absolute: string; relPath: string }) => void) => () => void

  // Editor file operations (sync)
  readFile: (filePath: string) => { content: string; mtime: number; size: number; isBinary?: boolean } | { error: string }
  writeFile: (filePath: string, content: string) => { mtime: number } | { error: string }
  gitShowHead: (relPath: string) => Promise<{ content: string } | { error: 'untracked' | 'other' }>

  // Terminal
  terminalCreateInitial: () => Promise<InitialTabsResult | null>
  saveOpenSessions: (projectPath: string, tabs: Array<{ sessionId: string; title: string }>, activeSessionId: string | null) => void
  terminalCreateNew: (toolId?: string) => Promise<SessionTabInfo | null>
  terminalResumeSession: (sessionId: string, toolId?: string) => Promise<SessionTabInfo | null>
  terminalWrite: (tabId: string, data: string) => void
  terminalPasteImage: (tabId: string) => void
  terminalResize: (tabId: string, cols: number, rows: number) => void
  terminalCloseTab: (tabId: string) => void
  terminalOpenLink: (target: string) => Promise<OpenTerminalLinkResult>
  terminalReadClipboard: () => { text: string; hasImage: boolean }
  terminalOpenSessionPicker: () => void
  terminalOpenHistory: (sessionId: string, toolId: string, sessionTitle: string) => void
  onTerminalData: (cb: (tabId: string, data: string) => void) => () => void
  onTerminalTabTitle: (cb: (tabId: string, title: string) => void) => () => void
  onTerminalTabSessionId: (cb: (tabId: string, sessionId: string) => void) => () => void
  onTerminalTabExited: (cb: (tabId: string) => void) => () => void
  onTerminalTabReady: (cb: (tabId: string) => void) => () => void
  onTerminalDeadSession: (cb: (tabId: string, sessionId: string | null) => void) => () => void
  onTerminalSwitchTab: (cb: (tabId: string) => void) => () => void
  onTerminalNewTab: (cb: (tab: SessionTabInfo) => void) => () => void
  onTerminalTabClosed: (cb: (tabId: string) => void) => () => void
  onTerminalResetTabs: (cb: (tabs: SessionTabInfo[]) => void) => () => void
  onTerminalTabEvent: (cb: (tabId: string, event: string) => void) => () => void

  // Toolbar
  getToolbarInfo: () => Promise<ToolbarInfo>
  getToolbarPresets: () => Promise<ToolbarPresetGroup[]>
  toolbarSaveButtons: (buttons: ToolbarItem[]) => Promise<ToolbarItem[]>
  toolbarSetProjectType: (type: string) => Promise<void>
  toolbarRunButton: (buttonId: string) => Promise<{ success: boolean; error?: string }>
  toolbarKillButton: (buttonId: string) => Promise<void>
  toolbarKillRestartButton: (buttonId: string) => Promise<void>
  onToolbarOutput: (
    cb: (payload: { channelName: string; line: string; attention: boolean; flash: boolean }) => void
  ) => () => void
  onToolbarProcessStarted: (cb: (payload: { buttonId: string; clearChannels?: string[] }) => void) => () => void
  onToolbarProcessExited: (
    cb: (payload: { buttonId: string; exitCode: number | null }) => void
  ) => () => void
  onToolbarConfigUpdated: (cb: (buttons: ToolbarItem[]) => void) => () => void

  // CLI tools
  getCliTools: () => Promise<import('../shared/cliToolSelection').CliToolOptionItem[]>
  getActivatedTools: () => Promise<string[]>
  getDefaultToolId: () => Promise<string | null>

  // CLI models
  getCliModelsSummary: () => Promise<CliModelsSummary>
  onCliModelsStatusChanged: (cb: (summary: CliModelsSummary) => void) => () => void
  openCliModelsSettings: (cliId?: string) => Promise<void>

  // Accounts
  getAccountCurrentInfo: (toolId: string) => Promise<{ label: string; saved: boolean } | null>
  getUsageInfo: (toolId: string) => Promise<{ summary: string; tooltip: string; level: 'normal' | 'warn' | 'critical'; fetchedAt: number; hasLimit?: boolean } | null>
  getContextInsertText: (toolId: string, relPath: string) => Promise<string | null>
  onCliLog: (cb: (channel: string, message: string) => void) => () => void
  onAccountsChanged: (cb: () => void) => () => void

  // PTY: create session with prompt
  terminalCreateWithPrompt: (toolId: string, prompt: string) => Promise<SessionTabInfo | null>

  // Pipeline orchestration setup

  // Pipeline runs (overlay)
  pipelineGetRun: () => Promise<unknown>
  pipelineControl: (action: 'pause' | 'stop' | 'resume' | 'abandon') => Promise<string | null>
  pipelineAnswer: (escalationId: string, action: 'continue' | 'retry' | 'reject' | 'stop', text: string) => Promise<string | null>
  pipelineGetTranscript: (runId: string, node: string, visit: number) => Promise<unknown[]>
  pipelineGetAgentInput: (runId: string, node: string, visit: number) => Promise<unknown[]>
  pipelineGetCheckLog: (runId: string, node: string, visit: number) => Promise<string>
  pipelineGetOutput: (runId: string, node: string, visit: number) => Promise<unknown>
  pipelineGetReport: (runId: string) => Promise<unknown>
  onPipelineRunState: (cb: (snapshot: unknown) => void) => () => void
  // Pipeline memory (lessons, Curator candidates, pipeline health notes)
  pipelineMemoryGet: () => Promise<import('../shared/pipelineMemory').MemorySnapshot | null>
  pipelineMemoryApply: (
    ops: import('../shared/pipelineMemory').MemoryApplyOp[],
    baseRevision?: number
  ) => Promise<import('../shared/pipelineMemory').MemoryApplyResponse>
  onPipelineMemoryChanged: (cb: () => void) => () => void
  // Plans
  planGet: () => Promise<unknown>
  planControl: (action: 'run' | 'pause' | 'activate', options?: { planId?: string; note?: string; redecide?: boolean }) => Promise<string | null>
  planGetRunSnapshot: (runId: string) => Promise<unknown>
  planGetDecision: (planId: string, decision: number) => Promise<unknown>
  onPlanSnapshot: (cb: (snapshot: unknown) => void) => () => void
  onPlanDecisionEntry: (cb: (event: { planId: string; decision: number }) => void) => () => void
  onPipelineTranscript: (cb: (event: { runId: string; node: string; visit: number; entry: unknown }) => void) => () => void
  // Subagents
  subagentList: () => Promise<import('../shared/subagentTypes').TabSubagentsState[]>
  onSubagentState: (cb: (state: import('../shared/subagentTypes').TabSubagentsState) => void) => () => void
  // Feature switches: the effective value for this window's project, and when it may have changed
  featuresGet: () => Promise<{ pipelines: boolean; plans: boolean; agents: boolean; webView: boolean }>
  onFeaturesChanged: (cb: () => void) => () => void

  // Drag & drop file path resolution (webUtils.getPathForFile, Electron 32+)
  getPathForFile: (file: File) => string
  // OS-level drag of a file or folder (call from dragstart after preventDefault)
  startFileDrag: (path: string) => void

  // Shell / FS operations
  shellShowItemInFolder: (filePath: string) => Promise<void>
  shellOpenPath: (filePath: string) => Promise<void>
  getAssociatedApps: (filePath: string) => Promise<AssociatedApp[]>
  openWithApp: (filePath: string, appId: string) => Promise<{ ok: boolean; error?: string }>
  fsDeleteFile: (filePath: string) => Promise<void>
  fsTrashFile: (filePath: string) => Promise<void>
  fsRenameFile: (oldPath: string, newPath: string) => Promise<void>
  fsCopyFile: (src: string, dest: string) => Promise<void>
  fsCreateFile: (filePath: string) => Promise<void>

  // Thinking panel
  thinkingGetBlock: (tabId: string, index: number | 'last') => Promise<{ thinking: string; index: number; total: number } | null>
  onThinkingUpdate: (cb: (tabId: string, total: number) => void) => () => void
  setPtyRawLog: (enabled: boolean) => Promise<void>

  // Git commit
  gitGetCommitFiles: () => Promise<{
    available: boolean
    changed: string[]
    deleted: string[]
    untracked: string[]
    truncated: boolean
  }>
  gitRunCommit: (
    files: string[],
    message: string,
    stageAll?: boolean
  ) => Promise<{ success: boolean; error?: string }>
  onGitCommitOutput: (
    cb: (payload: { line: string; stream: 'stdout' | 'stderr' }) => void
  ) => () => void

  // Updater
  updaterGetStatus: () => Promise<UpdateStatus>
  updaterSkipVersion: (version: string) => Promise<void>
  updaterDismissNotification: () => Promise<void>
  updaterOpenReleases: () => void
  onUpdaterStatusChanged: (cb: (status: UpdateStatus) => void) => () => void
  updaterInstallState: () => Promise<InstallState>
  updaterInstallStart: () => Promise<InstallAnswer>
  updaterInstallCancel: () => Promise<void>
  updaterInstallApply: () => Promise<InstallAnswer>
  onUpdaterInstallState: (cb: (state: InstallState) => void) => () => void

  // Remote access
  onRemoteTabLockChanged: (cb: (tabId: string, locked: boolean) => void) => () => void
  remoteTakeBack: (tabId: string) => void

  // File viewer
  openFileViewer: () => void

  // Web View
  openWebView: () => void
  webViewGetState: () => Promise<import('../shared/webView').WebViewState | null>
  onWebViewState: (cb: (state: import('../shared/webView').WebViewState) => void) => () => void
  webViewSetMode: (mode: import('../shared/webView').WebViewMode) => Promise<import('../shared/webView').WebViewState | null>
  webViewNavigate: (url: string) => Promise<{ ok: true; state: import('../shared/webView').WebViewState } | { ok: false; error: string }>
  webViewClose: () => Promise<void>
  webViewToggleDevTools: () => Promise<void>
  webViewOpenExternal: (url?: string) => Promise<void>
  webViewReportPage: (info: { url?: string; title?: string }) => void

  // Skills
  skillsScan: () => Promise<SkillsScanResult>
  skillsMarkReviewed: (realPath: string) => Promise<SkillActionResult>
  skillsReveal: (realPath: string) => Promise<SkillActionResult>
  onSkillsChanged: (cb: () => void) => () => void
}

interface ReleaseInfo {
  version: string
  notes: string
}

interface UpdateStatus {
  currentVersion: string
  latestVersion: string | null
  newReleases: ReleaseInfo[]
  hasUpdate: boolean
  shouldNotify: boolean
  lastCheckedAt: number | null
  canInstall: boolean
}

interface InstallState {
  phase: 'idle' | 'downloading' | 'verifying' | 'unpacking' | 'ready' | 'failed'
  version: string | null
  received: number
  total: number | null
  error: string | null
}

interface UpdateBlockers {
  work: string[]
  toolbarProcesses: number
  otherInstances: Array<{ pid: number; title: string }>
}

type InstallAnswer = { ok: true } | { ok: false; blockers: UpdateBlockers }

const editorApi: EditorAPI = {
  notifyEditorFileChanged: (hasFile) => ipcRenderer.send('menu:editor-file-changed', hasFile),

  onMenuEditCommand: (cb: (command: string) => void) => {
    const handler = (_: unknown, command: string): void => cb(command)
    ipcRenderer.on('menu:edit-command', handler)
    return () => ipcRenderer.removeListener('menu:edit-command', handler)
  },

  getProjectPath: () => ipcRenderer.invoke('editor:get-project-path'),
  getProjectIsolation: () => ipcRenderer.invoke('editor:get-project-isolation'),
  onProjectIsolationChanged: (cb: (payload: { isolated: boolean }) => void) => {
    const handler = (_: unknown, payload: { isolated: boolean }): void => cb(payload)
    ipcRenderer.on('editor:project-isolation-changed', handler)
    return () => ipcRenderer.removeListener('editor:project-isolation-changed', handler)
  },
  openProjectEnvironmentSettings: () => ipcRenderer.invoke('settings:open-project-environment'),
  getProjectSettings: () => ipcRenderer.invoke('editor:get-project-settings'),
  getPreviewBaseUrl: () => ipcRenderer.invoke('editor:get-preview-base-url'),
  saveFileTreeWidth: (width: number) => ipcRenderer.invoke('editor:save-file-tree-width', width),
  saveGallerySettings: (payload) => ipcRenderer.invoke('editor:save-gallery-settings', payload),
  saveWebViewWidth: (width: number) => ipcRenderer.invoke('editor:save-webview-width', width),
  savePanelSplit: (payload) => ipcRenderer.invoke('editor:save-panel-split', payload),
  saveProjectSaveMode: (mode) => ipcRenderer.invoke('editor:save-project-save-mode', mode),
  onEditorConfigChanged: (cb: (config: EditorConfig) => void) => {
    const handler = (_: unknown, config: EditorConfig): void => cb(config)
    ipcRenderer.on('editor:config-changed', handler)
    return () => ipcRenderer.removeListener('editor:config-changed', handler)
  },
  onTerminalFontConfigChanged: (cb: (config: TerminalFontConfig) => void) => {
    const handler = (_: unknown, config: TerminalFontConfig): void => cb(config)
    ipcRenderer.on('terminal:font-config-changed', handler)
    return () => ipcRenderer.removeListener('terminal:font-config-changed', handler)
  },
  saveLogPanelHeight: (height: number) => ipcRenderer.invoke('editor:save-log-panel-height', height),
  getReasoningConfig: () => ipcRenderer.invoke('settings:get-reasoning'),
  getConfig: () => ipcRenderer.invoke('config:get'),

  readDir: (dirPath: string) => ipcRenderer.invoke('filetree:read-dir', dirPath),
  searchFiles: (query: string) => ipcRenderer.invoke('filetree:search-files', query),
  getGitStatus: () => ipcRenderer.invoke('filetree:git-status'),

  readFile: (filePath) => ipcRenderer.sendSync('editor:read-file-sync', filePath),
  writeFile: (filePath, content) => ipcRenderer.sendSync('editor:write-file-sync', filePath, content),
  gitShowHead: (relPath) => ipcRenderer.invoke('editor:git-show-head', relPath),

  onGitStatusUpdated: (cb: (status: GitStatusResult) => void) => {
    const handler = (_: unknown, status: GitStatusResult): void => cb(status)
    ipcRenderer.on('filetree:git-status-updated', handler)
    return () => ipcRenderer.removeListener('filetree:git-status-updated', handler)
  },

  onFsChanged: (cb: (event: { path: string }) => void) => {
    // Main coalesces changes into one message per batch window; the callback
    // contract stays one call per path, so renderer code is unaffected.
    const handler = (_: unknown, event: { paths: string[] }): void => {
      for (const path of event.paths) cb({ path })
    }
    ipcRenderer.on('filetree:fs-changed', handler)
    return () => ipcRenderer.removeListener('filetree:fs-changed', handler)
  },

  onFileTreeHighlight: (cb: (payload: { relPaths: string[]; seq: number }) => void) => {
    const handler = (_: unknown, payload: { relPaths: string[]; seq: number }): void => cb(payload)
    ipcRenderer.on('filetree:highlight', handler)
    return () => ipcRenderer.removeListener('filetree:highlight', handler)
  },

  onViewerOpenFile: (cb: (file: { absolute: string; relPath: string }) => void) => {
    const handler = (_: unknown, file: { absolute: string; relPath: string }): void => cb(file)
    ipcRenderer.on('viewer:open-file', handler)
    return () => ipcRenderer.removeListener('viewer:open-file', handler)
  },

  onFileIndexUpdated: (cb: () => void) => {
    const handler = (): void => cb()
    ipcRenderer.on('filetree:index-updated', handler)
    return () => ipcRenderer.removeListener('filetree:index-updated', handler)
  },

  // Terminal
  terminalCreateInitial: () => ipcRenderer.invoke('terminal:create-initial'),
  saveOpenSessions: (projectPath: string, tabs: Array<{ sessionId: string; title: string }>, activeSessionId: string | null) =>
    ipcRenderer.send('state:save-open-sessions', { projectPath, tabs, activeSessionId }),
  terminalCreateNew: (toolId?: string) => ipcRenderer.invoke('terminal:create-new', toolId),
  terminalResumeSession: (sessionId, toolId?) => ipcRenderer.invoke('terminal:resume-session', sessionId, toolId),
  terminalWrite: (tabId, data) => ipcRenderer.send('terminal:write', tabId, data),
  terminalPasteImage: (tabId) => ipcRenderer.send('terminal:paste-image', tabId),
  terminalResize: (tabId, cols, rows) => ipcRenderer.send('terminal:resize', tabId, cols, rows),
  terminalCloseTab: (tabId) => ipcRenderer.send('terminal:close-tab', tabId),
  terminalOpenLink: (target) => ipcRenderer.invoke('terminal:open-link', target),
  terminalReadClipboard: () => {
    let text = ''
    try {
      text = clipboard.readText()
    } catch {
      text = ''
    }
    let hasImage = false
    try {
      hasImage = !clipboard.readImage().isEmpty()
    } catch {
      hasImage = false
    }
    return { text, hasImage }
  },
  terminalOpenSessionPicker: () => ipcRenderer.send('terminal:open-session-picker'),
  terminalOpenHistory: (sessionId: string, toolId: string, sessionTitle: string) =>
    ipcRenderer.send('terminal:open-history', sessionId, toolId, sessionTitle),
  onTerminalData: (cb: (tabId: string, data: string) => void) => {
    const handler = (_: unknown, payload: { tabId: string; data: string }): void =>
      cb(payload.tabId, payload.data)
    ipcRenderer.on('terminal:data', handler)
    return () => ipcRenderer.removeListener('terminal:data', handler)
  },

  onTerminalTabTitle: (cb: (tabId: string, title: string) => void) => {
    const handler = (_: unknown, payload: { tabId: string; title: string }): void =>
      cb(payload.tabId, payload.title)
    ipcRenderer.on('terminal:tab-title', handler)
    return () => ipcRenderer.removeListener('terminal:tab-title', handler)
  },

  onTerminalTabSessionId: (cb: (tabId: string, sessionId: string) => void) => {
    const handler = (_: unknown, payload: { tabId: string; sessionId: string }): void =>
      cb(payload.tabId, payload.sessionId)
    ipcRenderer.on('terminal:tab-session-id', handler)
    return () => ipcRenderer.removeListener('terminal:tab-session-id', handler)
  },

  onTerminalTabExited: (cb: (tabId: string) => void) => {
    const handler = (_: unknown, payload: { tabId: string }): void => cb(payload.tabId)
    ipcRenderer.on('terminal:tab-exited', handler)
    return () => ipcRenderer.removeListener('terminal:tab-exited', handler)
  },

  onTerminalTabReady: (cb: (tabId: string) => void) => {
    const handler = (_: unknown, payload: { tabId: string }): void => cb(payload.tabId)
    ipcRenderer.on('terminal:tab-ready', handler)
    return () => ipcRenderer.removeListener('terminal:tab-ready', handler)
  },

  onTerminalDeadSession: (cb: (tabId: string, sessionId: string | null) => void) => {
    const handler = (_: unknown, payload: { tabId: string; sessionId: string | null }): void =>
      cb(payload.tabId, payload.sessionId)
    ipcRenderer.on('terminal:dead-session', handler)
    return () => ipcRenderer.removeListener('terminal:dead-session', handler)
  },

  onTerminalSwitchTab: (cb: (tabId: string) => void) => {
    const handler = (_: unknown, payload: { tabId: string }): void => cb(payload.tabId)
    ipcRenderer.on('terminal:switch-tab', handler)
    return () => ipcRenderer.removeListener('terminal:switch-tab', handler)
  },

  onTerminalNewTab: (cb: (tab: SessionTabInfo) => void) => {
    const handler = (_: unknown, tab: SessionTabInfo): void => cb(tab)
    ipcRenderer.on('terminal:new-tab', handler)
    return () => ipcRenderer.removeListener('terminal:new-tab', handler)
  },

  onTerminalTabClosed: (cb: (tabId: string) => void) => {
    const handler = (_: unknown, payload: { tabId: string }): void => cb(payload.tabId)
    ipcRenderer.on('terminal:tab-closed', handler)
    return () => ipcRenderer.removeListener('terminal:tab-closed', handler)
  },

  onTerminalResetTabs: (cb: (tabs: SessionTabInfo[]) => void) => {
    const handler = (_: unknown, tabs: SessionTabInfo[]): void => cb(tabs)
    ipcRenderer.on('terminal:reset-tabs', handler)
    return () => ipcRenderer.removeListener('terminal:reset-tabs', handler)
  },

  onTerminalTabEvent: (cb: (tabId: string, event: string) => void) => {
    const handler = (_: unknown, payload: { tabId: string; event: string }): void =>
      cb(payload.tabId, payload.event)
    ipcRenderer.on('terminal:tab-event', handler)
    return () => ipcRenderer.removeListener('terminal:tab-event', handler)
  },

  // Toolbar
  getToolbarInfo: () => ipcRenderer.invoke('toolbar:get-info'),
  getToolbarPresets: () => ipcRenderer.invoke('toolbar:get-presets'),
  toolbarSaveButtons: (buttons) => ipcRenderer.invoke('toolbar:save-buttons', buttons),
  toolbarSetProjectType: (type) => ipcRenderer.invoke('toolbar:set-project-type', type),
  toolbarRunButton: (buttonId) => ipcRenderer.invoke('toolbar:run-button', buttonId),
  toolbarKillButton: (buttonId) => ipcRenderer.invoke('toolbar:kill-button', buttonId),
  toolbarKillRestartButton: (buttonId) =>
    ipcRenderer.invoke('toolbar:kill-restart-button', buttonId),

  onToolbarOutput: (cb) => {
    const handler = (
      _: unknown,
      payload: { channelName: string; line: string; attention: boolean; flash: boolean }
    ): void => cb(payload)
    ipcRenderer.on('toolbar:output', handler)
    return () => ipcRenderer.removeListener('toolbar:output', handler)
  },

  onToolbarProcessStarted: (cb) => {
    const handler = (_: unknown, payload: { buttonId: string; clearChannels?: string[] }): void => cb(payload)
    ipcRenderer.on('toolbar:process-started', handler)
    return () => ipcRenderer.removeListener('toolbar:process-started', handler)
  },

  onToolbarProcessExited: (cb) => {
    const handler = (
      _: unknown,
      payload: { buttonId: string; exitCode: number | null }
    ): void => cb(payload)
    ipcRenderer.on('toolbar:process-exited', handler)
    return () => ipcRenderer.removeListener('toolbar:process-exited', handler)
  },

  onToolbarConfigUpdated: (cb) => {
    const handler = (_: unknown, buttons: ToolbarButton[]): void => cb(buttons)
    ipcRenderer.on('toolbar:config-updated', handler)
    return () => ipcRenderer.removeListener('toolbar:config-updated', handler)
  },

  // CLI tools
  getCliTools: () => ipcRenderer.invoke('cli-tools:list'),
  getActivatedTools: () => ipcRenderer.invoke('cli-tools:get-activated'),
  getDefaultToolId: () => ipcRenderer.invoke('project-settings:get-default-tool'),

  // CLI models
  getCliModelsSummary: () => ipcRenderer.invoke('cli-models:get-summary'),
  onCliModelsStatusChanged: (cb) => {
    const handler = (_: unknown, summary: CliModelsSummary): void => cb(summary)
    ipcRenderer.on('cli-models:status-changed', handler)
    return () => ipcRenderer.removeListener('cli-models:status-changed', handler)
  },
  openCliModelsSettings: (cliId?: string) => ipcRenderer.invoke('settings:open-cli-models', cliId),

  // Accounts
  getAccountCurrentInfo: (toolId: string) =>
    ipcRenderer.invoke('accounts:get-current-info', toolId) as Promise<{ label: string; saved: boolean } | null>,
  getUsageInfo: (toolId: string) =>
    ipcRenderer.invoke('usage:get-info', toolId) as Promise<{ summary: string; tooltip: string; level: 'normal' | 'warn' | 'critical'; fetchedAt: number } | null>,
  getContextInsertText: (toolId: string, relPath: string) =>
    ipcRenderer.invoke('editor:context-insert', toolId, relPath) as Promise<string | null>,
  onCliLog: (cb: (channel: string, message: string) => void): (() => void) => {
    const handler = (_e: unknown, data: { channel: string; message: string }): void =>
      cb(data.channel, data.message)
    ipcRenderer.on('cli:log', handler)
    return () => ipcRenderer.removeListener('cli:log', handler)
  },
  onAccountsChanged: (cb: () => void): (() => void) => {
    const handler = (): void => cb()
    ipcRenderer.on('accounts:changed', handler)
    return () => ipcRenderer.removeListener('accounts:changed', handler)
  },

  // PTY: create session with prompt
  terminalCreateWithPrompt: (toolId, prompt) =>
    ipcRenderer.invoke('terminal:create-with-prompt', toolId, prompt),


  pipelineGetRun: () => ipcRenderer.invoke('pipeline:get-run'),
  pipelineControl: (action) => ipcRenderer.invoke('pipeline:control', action),
  pipelineAnswer: (escalationId, action, text) => ipcRenderer.invoke('pipeline:answer', escalationId, action, text),
  pipelineGetTranscript: (runId, node, visit) => ipcRenderer.invoke('pipeline:get-transcript', runId, node, visit),
  pipelineGetAgentInput: (runId, node, visit) => ipcRenderer.invoke('pipeline:get-agent-input', runId, node, visit),
  pipelineGetCheckLog: (runId, node, visit) => ipcRenderer.invoke('pipeline:get-check-log', runId, node, visit),
  pipelineGetOutput: (runId, node, visit) => ipcRenderer.invoke('pipeline:get-output', runId, node, visit),
  pipelineGetReport: (runId) => ipcRenderer.invoke('pipeline:get-report', runId),
  pipelineMemoryGet: () => ipcRenderer.invoke('pipeline-memory:get'),
  pipelineMemoryApply: (ops, baseRevision) => ipcRenderer.invoke('pipeline-memory:apply', ops, baseRevision),
  onPipelineMemoryChanged: (cb: () => void): (() => void) => {
    const handler = (): void => cb()
    ipcRenderer.on('pipeline-memory:changed', handler)
    return () => ipcRenderer.removeListener('pipeline-memory:changed', handler)
  },
  planGet: () => ipcRenderer.invoke('plan:get'),
  planControl: (action, options) => ipcRenderer.invoke('plan:control', action, options ?? {}),
  planGetRunSnapshot: (runId) => ipcRenderer.invoke('plan:run-snapshot', runId),
  planGetDecision: (planId, decision) => ipcRenderer.invoke('plan:decision', planId, decision),
  onPlanDecisionEntry: (cb: (event: { planId: string; decision: number }) => void): (() => void) => {
    const handler = (_: unknown, event: { planId: string; decision: number }): void => cb(event)
    ipcRenderer.on('plan:decision-entry', handler)
    return () => ipcRenderer.removeListener('plan:decision-entry', handler)
  },
  onPlanSnapshot: (cb: (snapshot: unknown) => void): (() => void) => {
    const handler = (_: unknown, snapshot: unknown): void => cb(snapshot)
    ipcRenderer.on('plan:snapshot', handler)
    return () => ipcRenderer.removeListener('plan:snapshot', handler)
  },
  featuresGet: () => ipcRenderer.invoke('features:get'),
  onFeaturesChanged: (cb: () => void): (() => void) => {
    const handler = (): void => cb()
    ipcRenderer.on('features:changed', handler)
    return () => ipcRenderer.removeListener('features:changed', handler)
  },
  onPipelineRunState: (cb: (snapshot: unknown) => void): (() => void) => {
    const handler = (_: unknown, snapshot: unknown): void => cb(snapshot)
    ipcRenderer.on('pipeline:run-state', handler)
    return () => ipcRenderer.removeListener('pipeline:run-state', handler)
  },
  subagentList: (): Promise<import('../shared/subagentTypes').TabSubagentsState[]> =>
    ipcRenderer.invoke('subagent:list'),
  onSubagentState: (cb: (state: import('../shared/subagentTypes').TabSubagentsState) => void): (() => void) => {
    const handler = (_: unknown, state: import('../shared/subagentTypes').TabSubagentsState): void => cb(state)
    ipcRenderer.on('subagent:state', handler)
    return () => ipcRenderer.removeListener('subagent:state', handler)
  },
  onPipelineTranscript: (cb: (event: { runId: string; node: string; visit: number; entry: unknown }) => void): (() => void) => {
    const handler = (_: unknown, event: { runId: string; node: string; visit: number; entry: unknown }): void => cb(event)
    ipcRenderer.on('pipeline:transcript', handler)
    return () => ipcRenderer.removeListener('pipeline:transcript', handler)
  },

  getPathForFile: (file) => webUtils.getPathForFile(file),
  startFileDrag: (path) => ipcRenderer.send('filetree:start-drag', path),

  // Shell / FS operations
  shellShowItemInFolder: (filePath) => ipcRenderer.invoke('shell:show-item-in-folder', filePath),
  shellOpenPath: (filePath) => ipcRenderer.invoke('shell:open-path', filePath),
  getAssociatedApps: (filePath) => ipcRenderer.invoke('shell:get-associated-apps', filePath),
  openWithApp: (filePath, appId) => ipcRenderer.invoke('shell:open-with-app', filePath, appId),
  fsDeleteFile: (filePath) => ipcRenderer.invoke('fs:delete-file', filePath),
  fsTrashFile: (filePath) => ipcRenderer.invoke('fs:trash-file', filePath),
  fsRenameFile: (oldPath, newPath) => ipcRenderer.invoke('fs:rename-file', oldPath, newPath),
  fsCopyFile: (src, dest) => ipcRenderer.invoke('fs:copy-file', src, dest),
  fsCreateFile: (filePath) => ipcRenderer.invoke('fs:create-file', filePath),

  // Thinking panel
  thinkingGetBlock: (tabId, index) => ipcRenderer.invoke('thinking:get-block', { tabId, index }),
  onThinkingUpdate: (cb) => {
    const handler = (_: unknown, payload: { tabId: string; total: number }): void =>
      cb(payload.tabId, payload.total)
    ipcRenderer.on('thinking:update', handler)
    return () => ipcRenderer.removeListener('thinking:update', handler)
  },
  setPtyRawLog: (enabled) => ipcRenderer.invoke('pty:set-raw-log', enabled),

  // Git commit
  gitGetCommitFiles: () => ipcRenderer.invoke('git:get-commit-files'),

  gitRunCommit: (files, message, stageAll) =>
    ipcRenderer.invoke('git:run-commit', { files, message, stageAll }),

  onGitCommitOutput: (cb) => {
    const handler = (
      _: unknown,
      payload: { line: string; stream: 'stdout' | 'stderr' }
    ): void => cb(payload)
    ipcRenderer.on('git:commit-output', handler)
    return () => ipcRenderer.removeListener('git:commit-output', handler)
  },

  // Updater
  updaterGetStatus: () => ipcRenderer.invoke('updater:get-status'),
  updaterSkipVersion: (version) => ipcRenderer.invoke('updater:skip-version', version),
  updaterDismissNotification: () => ipcRenderer.invoke('updater:dismiss-notification'),
  updaterOpenReleases: () => ipcRenderer.send('updater:open-releases'),
  updaterInstallState: () => ipcRenderer.invoke('updater:install-state'),
  updaterInstallStart: () => ipcRenderer.invoke('updater:install-start'),
  updaterInstallCancel: () => ipcRenderer.invoke('updater:install-cancel'),
  updaterInstallApply: () => ipcRenderer.invoke('updater:install-apply'),
  onUpdaterInstallState: (cb) => {
    const handler = (_: Electron.IpcRendererEvent, state: InstallState): void => cb(state)
    ipcRenderer.on('updater:install-state', handler)
    return () => ipcRenderer.removeListener('updater:install-state', handler)
  },
  onUpdaterStatusChanged: (cb) => {
    const handler = (_: unknown, status: UpdateStatus): void => cb(status)
    ipcRenderer.on('updater:status-changed', handler)
    return () => ipcRenderer.removeListener('updater:status-changed', handler)
  },

  // Remote access
  onRemoteTabLockChanged: (cb: (tabId: string, locked: boolean) => void) => {
    const handler = (_: unknown, payload: { tabId: string; locked: boolean }): void =>
      cb(payload.tabId, payload.locked)
    ipcRenderer.on('remote:tab-lock-changed', handler)
    return () => ipcRenderer.removeListener('remote:tab-lock-changed', handler)
  },
  remoteTakeBack: (tabId: string) => ipcRenderer.send('remote:take-back', tabId),

  // File viewer
  openFileViewer: () => ipcRenderer.send('viewer:open'),

  // Web View
  openWebView: () => ipcRenderer.send('webview:open-manual'),
  webViewGetState: () => ipcRenderer.invoke('webview:get-state'),
  onWebViewState: (cb) => {
    const handler = (_: unknown, state: import('../shared/webView').WebViewState): void => cb(state)
    ipcRenderer.on('webview:state', handler)
    return () => ipcRenderer.removeListener('webview:state', handler)
  },
  webViewSetMode: (mode) => ipcRenderer.invoke('webview:set-mode', mode),
  webViewNavigate: (url) => ipcRenderer.invoke('webview:navigate', url),
  webViewClose: () => ipcRenderer.invoke('webview:close'),
  webViewToggleDevTools: () => ipcRenderer.invoke('webview:toggle-devtools'),
  webViewOpenExternal: (url) => ipcRenderer.invoke('webview:open-external', url),
  webViewReportPage: (info) => ipcRenderer.send('webview:report-page', info),

  // Skills
  skillsScan: () => ipcRenderer.invoke('skills:scan'),
  skillsMarkReviewed: (realPath) => ipcRenderer.invoke('skills:mark-reviewed', realPath),
  skillsReveal: (realPath) => ipcRenderer.invoke('skills:reveal', realPath),
  onSkillsChanged: (cb) => {
    const handler = (): void => cb()
    ipcRenderer.on('skills:changed', handler)
    return () => ipcRenderer.removeListener('skills:changed', handler)
  }
}

contextBridge.exposeInMainWorld('editorApi', editorApi)
