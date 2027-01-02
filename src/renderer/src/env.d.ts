/// <reference types="vite/client" />

declare const __APP_VERSION__: string

interface RecentProject {
  path: string
  lastOpened: string // ISO 8601
}

interface PickerAPI {
  selectFolder: () => Promise<string | null>
  openProject: (
    path: string
  ) => Promise<{ success: true; isolated?: boolean } | { success: false; error?: string; canceled?: boolean }>
  getState: () => Promise<{ recentProjects: RecentProject[] }>
  validatePath: (path: string) => Promise<boolean>
  removeRecentProject: (path: string) => Promise<void>
}

type EditorSaveMode = 'auto' | 'ask' | 'readonly'
type GalleryMode = 'hidden' | 'shown' | 'auto'

interface AssociatedApp {
  id: string
  name: string
  exePath: string
}

interface ProjectSettings {
  activePanelRatio: number
  editorSplitRatio?: number
  collapsedWidthPx: number
  fileTreeWidth: number
  galleryMode?: GalleryMode
  galleryWidth?: number
  webViewWidth?: number
  editorSaveMode?: EditorSaveMode
}

// A node in the file tree — file or directory.
interface TreeNode {
  name: string
  path: string // absolute OS path (backslashes on Windows)
  relativePath: string // relative from project root, forward slashes (matches git output)
  type: 'file' | 'directory'
}

// Result of running git status --porcelain.
interface GitStatusResult {
  available: boolean
  changed: string[]   // relative forward-slash paths of tracked changed files
  deleted: string[]   // relative forward-slash paths of deleted files
  untracked: string[] // relative forward-slash paths of untracked files (??)
  branch: string | null // current branch name; null if git unavailable
}

// A CLI session as stored on disk.
interface DiskSession {
  sessionId: string
  summary: string // session summary (type:"summary" JSONL entry), or empty
  title: string   // last user message, or empty
  mtime: number   // ms since epoch
}

// A terminal session tab (open in the editor).
interface SessionTabInfo {
  tabId: string
  sessionId: string | null // null until .jsonl appears (new sessions)
  title?: string // saved title for restore; renderer uses as initial slug
  toolId: string
  toolName: string
}

interface InitialTabsResult {
  tabs: SessionTabInfo[]
  activeSessionId: string | null
}

interface EditorConfig {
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

interface TerminalFontConfig {
  fontSize: number
  toolScales: Record<string, number>
}

interface ToolbarChannel {
  name: string
  attention?: boolean
  flash?: boolean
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
    stdout?: ToolbarChannel
    stderr?: ToolbarChannel
  }
}

interface ToolbarSplitter {
  type: 'splitter'
}

type ToolbarItem = ToolbarButton | ToolbarSplitter

interface ToolbarPresetGroup {
  type: string
  label: string
  buttons: ToolbarButton[]
}

interface ToolbarInfo {
  buttons: ToolbarItem[]
  projectType: string
  suggestedType: string | null
}

/** The machine definition (a tree of steps); see src/shared/pipelineMachine.ts. */
type PipelineMachine = import('../../shared/pipelineMachine').MachineDefinition

interface PipelineNodeVisit {
  node: string
  visit: number
  outcome: 'ok' | 'warn' | 'fail' | 'interrupted' | null
  startedAt: string
  finishedAt: string | null
  sessionId: string | null
  costUsd: number | null
  error: string | null
}

interface PipelineEscalation {
  id: string
  node: string
  kind: 'step' | 'gate' | 'limit' | 'engine'
  to: 'user' | 'agent'
  message: string
  raisedAt: string
  answer: { action: string; text: string; by: string; at: string } | null
  /** What the plan's Orchestrator did with it. */
  orchestrator?: { status: string; decision?: number; reason?: string; proposal?: string; answer?: { action: string; text: string } }
}

type PipelineRunStatus = 'running' | 'pausing' | 'paused' | 'waiting' | 'stopped' | 'finished' | 'failed'

interface PipelineRunState {
  runId: string
  machineId: string
  status: PipelineRunStatus
  current: string | null
  visits: Record<string, number>
  /** Current iteration per entered loop / commit block. */
  iterations: Record<string, number>
  bonus: Record<string, number>
  outputs: Record<string, unknown>
  history: PipelineNodeVisit[]
  escalations: PipelineEscalation[]
  result: 'success' | 'failure' | null
  startedAt: string
  finishedAt: string | null
  /** When a run stopped on a CLI usage limit resumes by itself. */
  limitResumeAt?: string | null
  /** The CLI whose usage limit the run waits for. */
  limitCli?: string | null
  /** The git setup the run started with (absent in runs stored before it existed: the root repo). */
  git?: { mode: 'git'; repos: Array<{ id: string; path: string }>; commits: boolean } | { mode: 'none' }
  /** Repo id per commit step id. */
  commitRepos?: Record<string, string>
}

interface PipelineRunSnapshot {
  runId: string
  projectPath: string
  machine: PipelineMachine
  state: PipelineRunState
}

type OpenTerminalLinkResult =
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

interface EditorAPI {
  // Menu
  notifyEditorFileChanged: (hasFile: boolean) => void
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
  onViewerOpenFile: (cb: (file: { absolute: string; relPath: string }) => void) => () => void

  // Editor file operations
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
  getCliTools: () => Promise<import('../../shared/cliToolSelection').CliToolOptionItem[]>
  getActivatedTools: () => Promise<string[]>
  getDefaultToolId: () => Promise<string | null>

  // CLI models
  getCliModelsSummary: () => Promise<import('../../shared/cliModelsTypes').CliModelsSummary>
  onCliModelsStatusChanged: (
    cb: (summary: import('../../shared/cliModelsTypes').CliModelsSummary) => void
  ) => () => void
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
  pipelineGetRun: () => Promise<PipelineRunSnapshot | null>
  pipelineControl: (action: 'pause' | 'stop' | 'resume' | 'abandon') => Promise<string | null>
  pipelineAnswer: (escalationId: string, action: 'continue' | 'retry' | 'reject' | 'stop', text: string) => Promise<string | null>
  pipelineGetTranscript: (runId: string, node: string, visit: number) => Promise<HistoryEntry[]>
  pipelineGetAgentInput: (runId: string, node: string, visit: number) => Promise<import('../../shared/pipelineMachine').AgentInputRecord[]>
  pipelineGetCheckLog: (runId: string, node: string, visit: number) => Promise<string>
  pipelineGetOutput: (runId: string, node: string, visit: number) => Promise<unknown>
  pipelineGetReport: (runId: string) => Promise<Record<string, unknown> | null>
  onPipelineRunState: (cb: (snapshot: PipelineRunSnapshot) => void) => () => void
  // Pipeline memory (lessons, Curator candidates, pipeline health notes)
  pipelineMemoryGet: () => Promise<import('../../shared/pipelineMemory').MemorySnapshot | null>
  pipelineMemoryApply: (
    ops: import('../../shared/pipelineMemory').MemoryApplyOp[],
    baseRevision?: number
  ) => Promise<import('../../shared/pipelineMemory').MemoryApplyResponse>
  onPipelineMemoryChanged: (cb: () => void) => () => void
  // Plans
  planGet: () => Promise<import('../../shared/plan').PlanSnapshot | null>
  planControl: (action: 'run' | 'pause' | 'activate', options?: { planId?: string; note?: string; redecide?: boolean }) => Promise<string | null>
  planGetRunSnapshot: (runId: string) => Promise<PipelineRunSnapshot | null>
  planGetDecision: (planId: string, decision: number) => Promise<{ entries: HistoryEntry[]; inputs: import('../../shared/pipelineMachine').AgentInputRecord[]; decision: unknown } | null>
  onPlanSnapshot: (cb: (snapshot: import('../../shared/plan').PlanSnapshot) => void) => () => void
  onPlanDecisionEntry: (cb: (event: { planId: string; decision: number }) => void) => () => void
  onPipelineTranscript: (cb: (event: { runId: string; node: string; visit: number; entry: HistoryEntry }) => void) => () => void
  // Subagents
  subagentList: () => Promise<import('../../shared/subagentTypes').TabSubagentsState[]>
  onSubagentState: (cb: (state: import('../../shared/subagentTypes').TabSubagentsState) => void) => () => void
  // Feature switches
  featuresGet: () => Promise<import('../../shared/features').FeatureSet>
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
  gitRunCommit: (files: string[], message: string, stageAll?: boolean) => Promise<{ success: boolean; error?: string }>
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
  webViewGetState: () => Promise<import('../../shared/webView').WebViewState | null>
  onWebViewState: (cb: (state: import('../../shared/webView').WebViewState) => void) => () => void
  webViewSetMode: (mode: import('../../shared/webView').WebViewMode) => Promise<import('../../shared/webView').WebViewState | null>
  webViewNavigate: (url: string) => Promise<{ ok: true; state: import('../../shared/webView').WebViewState } | { ok: false; error: string }>
  webViewClose: () => Promise<void>
  webViewToggleDevTools: () => Promise<void>
  webViewOpenExternal: (url?: string) => Promise<void>
  webViewReportPage: (info: { url?: string; title?: string }) => void

  // Skills
  skillsScan: () => Promise<import('../../shared/skillsTypes').SkillsScanResult>
  skillsMarkReviewed: (realPath: string) => Promise<import('../../shared/skillsTypes').SkillActionResult>
  skillsReveal: (realPath: string) => Promise<import('../../shared/skillsTypes').SkillActionResult>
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

interface PreviewMessage {
  role: 'user' | 'assistant'
  text: string
}

interface PickerSession {
  sessionId: string
  summary: string
  firstMessage: string
  title: string
  mtime: number
  toolId: string
}

/** Mirrors `ToolView` in src/main/pty/cliTools/types.ts. */
type ToolView =
  | { kind: 'edit'; path: string; edits: Array<{ oldText: string; newText: string }> }
  | { kind: 'patch'; paths: string[]; patch: string }
  | { kind: 'write'; path: string; content: string }
  | { kind: 'read'; path: string; range?: string }
  | { kind: 'shell'; command: string }
  | { kind: 'search'; pattern: string; path?: string }
  | { kind: 'script'; language: string; code: string; summary: string }

interface HistoryBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'thinking'
  text?: string
  thinking?: string
  id?: string
  name?: string
  input?: unknown
  view?: ToolView
  tool_use_id?: string
  content?: string | Array<{ type: string; text?: string }>
}

interface HistoryEntry {
  role: 'user' | 'assistant'
  blocks: HistoryBlock[]
}

interface HistoryViewerData {
  title: string
  toolName: string
  entries: HistoryEntry[]
}

interface FileViewerAPI {
  remote?: { backUrl: string; backLabel: string }
  getState: () => Promise<import('../../shared/viewer/types').ViewerShowPayload | null>
  onShow: (cb: (payload: import('../../shared/viewer/types').ViewerShowPayload) => void) => () => void
  onLive: (cb: (payload: import('../../shared/viewer/types').ViewerLivePayload) => void) => () => void
  onReply: (cb: (reply: import('../../shared/viewer/types').ViewerReplyTab) => void) => () => void
  onPageChanged: (cb: (payload: import('../../shared/viewer/types').ViewerPageChanged) => void) => () => void
  onHistory: (cb: (history: import('../../shared/viewer/types').ViewerHistoryState) => void) => () => void
  navigateHistory: (direction: -1 | 1) => Promise<import('../../shared/viewer/types').ViewerNavigateResult>
  openHistoryFile: (relPath: string) => Promise<import('../../shared/viewer/types').ViewerNavigateResult>
  send: (text: string) => Promise<import('../../shared/viewer/types').ViewerSendResult>
  setPending: (count: number) => void
  openInEditor: (relPath: string) => void
  saveMarksImage: (dataUrl: string) => Promise<string | null>
}

interface HistoryViewerAPI {
  getData: () => Promise<HistoryViewerData>
  onNewEntries: (cb: (entries: HistoryEntry[]) => void) => () => void
}

interface SessionPickerAPI {
  getSessions: (offset?: number, limit?: number) => Promise<{ sessions: PickerSession[]; openTabs: SessionTabInfo[]; total: number }>
  getPreview: (sessionId: string, toolId: string) => Promise<PreviewMessage[]>
  switchTab: (tabId: string) => void
  resumeSession: (sessionId: string, toolId: string) => Promise<void>
  newSession: (toolId?: string) => Promise<void>
  getActivatedTools: () => Promise<string[]>
  getCliTools: () => Promise<import('../../shared/cliToolSelection').CliToolOptionItem[]>
  getDefaultToolId: () => Promise<string | null>
  openHistory: (sessionId: string, toolId: string, sessionTitle: string) => void
}

interface StartupPickerCandidate {
  key: string
  sessionId: string | null
  title: string
  toolId: string
  firstMessage: string
  mtime: number
  toolName: string
  available: boolean
  unavailableReason?: string
}

interface StartupPickerData {
  candidates: StartupPickerCandidate[]
  tools: Array<{ id: string; name: string; disabled?: boolean; disabledReason?: string }>
  defaultToolId: string
  initialSessionKey: string | null
}

interface StartupPickerAPI {
  getData: () => Promise<StartupPickerData | null>
  getHistory: (sessionKey: string) => Promise<HistoryEntry[]>
  confirm: (selectedKeys: string[], newToolId: string) => Promise<void>
}

interface AccountSwitchConflict {
  savedName: string
  savedIdentifier: string
  currentIdentifier: string
}

interface CliAccountInfo {
  id: string
  name: string
  identifier: string // human-readable login identifier (e.g. email)
  savedAt: string
  inPool: boolean
  exhausted: boolean
  exhaustedUntil: string | null
}

interface AccountManagerAPI {
  getTools: () => Promise<{ id: string; name: string; hasAccountSystem: boolean; unsupportedReason: string | null }[]>
  isLoggedIn: (toolId: string) => Promise<boolean>
  getLoginIdentifier: (toolId: string) => Promise<string | null>
  listAccounts: (toolId: string) => Promise<CliAccountInfo[]>
  saveCurrent: (toolId: string, name: string) => Promise<CliAccountInfo | null>
  deleteAccount: (toolId: string, accountId: string) => Promise<void>
  updateAccount: (toolId: string, accountId: string) => Promise<CliAccountInfo | null>
  getActiveAccount: (toolId: string) => Promise<string | null>
  getHint: (toolId: string) => Promise<string | null>
  refreshState: (toolId: string) => Promise<void>
  setInPool: (toolId: string, accountId: string, inPool: boolean) => Promise<void>
  moveAccount: (toolId: string, accountId: string, delta: -1 | 1) => Promise<void>
  loadAccount: (toolId: string, accountId: string, autoSaveMode?: 'check' | 'force' | 'skip') => Promise<true | false | { conflict: AccountSwitchConflict } | { error: string }>
}

interface RemoteCustomButton {
  label: string
  send: string
}

interface RemoteButtonRow {
  buttons: RemoteCustomButton[]
}

interface RemoteConfig {
  enabled: boolean
  remoteHost: string
  buttonSize: 'small' | 'medium' | 'large'
  buttonRows: RemoteButtonRow[]
}

interface RemoteConnectAPI {
  openSettings: () => void
}

interface SessionsConfig {
  maxSessionsInPicker: number
  maxRecentProjects: number
}

interface SettingsAPI {
  getEditorConfig: () => Promise<{ swapPanelsOnFocus: boolean; saveMode: EditorSaveMode; fontSize: number }>
  saveEditorConfig: (config: Partial<{ swapPanelsOnFocus: boolean; saveMode: EditorSaveMode; fontSize: number }>) => Promise<void>
  getTerminalConfig: () => Promise<{ fontSize: number }>
  saveTerminalConfig: (config: Partial<{ fontSize: number }>) => Promise<void>
  getReasoningConfig: () => Promise<{ showPanel: boolean }>
  saveReasoningConfig: (config: Partial<{ showPanel: boolean }>) => Promise<void>
  getPrivacyConfig: () => Promise<{ maskEmails: boolean; viewerPagesStayInProject: boolean; viewerPagesNetwork: boolean }>
  savePrivacyConfig: (config: Partial<{ maskEmails: boolean; viewerPagesStayInProject: boolean; viewerPagesNetwork: boolean }>) => Promise<void>
  getWorkInstruction: () => Promise<{ aide: string; override: string | null }>
  saveWorkInstruction: (override: string | null) => Promise<void>
  getToolSettings: () => Promise<Array<{ toolId: string; name: string; fields: SettingsField[]; values: Record<string, unknown> }>>
  updateToolSettings: (toolId: string, values: Record<string, unknown>) => Promise<void>
  getCliModelsState: () => Promise<import('../../shared/cliModelsTypes').CliModelsState>
  updateCliModelSharing: (
    toolId: string,
    patch: Partial<import('../../shared/cliModelsTypes').CliModelSharingConfig>
  ) => Promise<import('../../shared/cliModelsTypes').CliModelsState>
  refreshCliModels: (toolId: string) => Promise<{
    result: import('../../shared/cliModelsTypes').RefreshCliModelsResult
    state: import('../../shared/cliModelsTypes').CliModelsState
  }>
  markCliModelsSeen: (toolId: string) => Promise<import('../../shared/cliModelsTypes').CliModelsState>
  onCliModelsStatusChanged: (
    cb: (summary: import('../../shared/cliModelsTypes').CliModelsSummary) => void
  ) => () => void
  getAccountTools: () => Promise<Array<{ id: string; name: string; hasAccountSystem: boolean; hasLoginIdentifier: boolean; unsupportedReason: string | null }>>
  getLoginIdentifier: (toolId: string) => Promise<string | null>
  resizeWindow: (height: number) => void
  getUpdatesConfig: () => Promise<{ notifyFrequency: 'never' | 'daily' | 'weekly' | 'monthly' }>
  saveUpdatesConfig: (config: Partial<{ notifyFrequency: 'never' | 'daily' | 'weekly' | 'monthly' }>) => Promise<void>
  getSkillsConfig: () => Promise<import('../../shared/skillsTypes').SkillsConfig>
  saveSkillsConfig: (config: Partial<import('../../shared/skillsTypes').SkillsConfig>) => Promise<void>
  getSessionsConfig: () => Promise<SessionsConfig>
  saveSessionsConfig: (config: Partial<SessionsConfig>) => Promise<void>
  getRemoteConfig: () => Promise<RemoteConfig>
  saveRemoteConfig: (config: Partial<RemoteConfig>) => Promise<void>
  listRemotePeers: () => Promise<import('../../shared/remotePeers').RemotePeersListResult>
  pairRemotePeer: (input: import('../../shared/remotePeers').RemotePeerPairInput) => Promise<import('../../shared/remotePeers').RemotePeerPairResult>
  removeOutboundPeer: (id: string) => Promise<import('../../shared/remotePeers').RemotePeerActionResult>
  revokeInboundPeer: (id: string) => Promise<import('../../shared/remotePeers').RemotePeerActionResult>
  pingRemotePeer: (id: string) => Promise<import('../../shared/remotePeers').RemotePeerPingResult>
  getActivatedTools: () => Promise<import('../../shared/cliToolSelection').CliToolOptionItem[]>
  askAiAboutRemote: (toolId: string) => Promise<void>
  getFeatures: () => Promise<import('../../shared/features').FeatureSettings>
  saveFeatures: (
    global: import('../../shared/features').FeatureLayerPatch,
    personal: import('../../shared/features').FeatureLayerPatch | null,
    options?: { patch?: boolean }
  ) => Promise<string | null>
  getProjectIsolation: () => Promise<{ projectPath: string; isolated: boolean } | null>
  switchProjectIsolation: (targetIsolated: boolean) => Promise<{
    ok: boolean
    isolated?: boolean
    cancelled?: boolean
    error?: string
  }>
  onNavigate: (
    cb: (target: {
      tab?: 'general' | 'features' | 'cli' | 'remote'
      section?: string
    }) => void
  ) => () => void
}

interface SettingsField {
  key: string
  label: string
  description?: string
  type: 'string' | 'boolean' | 'number' | 'password' | 'select'
  options?: Array<{ value: string; label: string }>
  default?: unknown
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  visibleWhen?: { key: string; value: unknown }
}

interface CliToolEntry {
  id: string
  name: string
  installUrl: string | null
  activated: boolean
  isDefault: boolean
}

interface CliToolsAPI {
  getAll: () => Promise<CliToolEntry[]>
  activate: (toolId: string) => Promise<{ ok: boolean; error?: string }>
  deactivate: (toolId: string) => Promise<void>
  setDefault: (toolId: string) => Promise<void>
  copyToolId: (toolId: string) => void
  close: () => void
}

interface WebViewWindowAPI {
  getState: () => Promise<import('../../shared/webView').WebViewState | null>
  onState: (cb: (state: import('../../shared/webView').WebViewState) => void) => () => void
  setMode: (mode: import('../../shared/webView').WebViewMode) => Promise<import('../../shared/webView').WebViewState | null>
  navigate: (url: string) => Promise<{ ok: true; state: import('../../shared/webView').WebViewState } | { ok: false; error: string }>
  close: () => Promise<void>
  toggleDevTools: () => Promise<void>
  openExternal: (url?: string) => Promise<void>
  reportPage: (info: { url?: string; title?: string }) => void
}

declare interface Window {
  pickerApi: PickerAPI
  editorApi: EditorAPI
  sessionPickerApi: SessionPickerAPI
  startupPickerApi: StartupPickerAPI
  accountManagerApi: AccountManagerAPI
  settingsApi: SettingsAPI
  cliToolsApi: CliToolsAPI
  historyViewerApi: HistoryViewerAPI
  fileViewerApi: FileViewerAPI
  webViewApi: WebViewWindowAPI
  remoteConnectApi?: RemoteConnectAPI
}

declare namespace JSX {
  interface IntrinsicElements {
    webview: React.DetailedHTMLProps<
      React.HTMLAttributes<HTMLElement> & {
        src?: string
        partition?: string
        allowpopups?: boolean
      },
      HTMLElement
    >
  }
}
