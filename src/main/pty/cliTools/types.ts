import type { SettingsField } from '../../../shared/settingsTypes'
import type { HeadlessCapability } from '../../pipeline/headless/types'
import type { HookBinding } from '../../hooks/hookServer'
import type { ProjectIsolationContext } from '../../config/projectIsolation'
import type { CompactionSource } from '../tabActivity'
export type { SettingsField, CompactionSource }

export interface CliSession {
  sessionId: string
  slug: string          // human-readable label (used as tab title until OSC title arrives)
  summary?: string      // optional AI-generated session title (e.g. from Claude Code custom-title entry)
  firstMessage?: string // first real user message (for session list display)
  lastModified: Date
}

/** A local Streamable HTTP MCP server AIDE gives a CLI for one launch. */
export interface LaunchMcpServer {
  name: string
  url: string
  /** Project-scoped auth headers (`x-aide-token`, `x-aide-project-b64`). Safe for project-shared config files. */
  headers: Record<string, string>
  /** Tab-scoped headers (`x-aide-tab`). Sent directly by per-tab CLI configs; shared-file CLIs either
   *  expand `${AIDE_TAB_ID}` (Devin) or identify the tab from request `_meta` (Antigravity). */
  tabHeaders: Record<string, string>
  /** How long one tool call may take, for CLIs that cut long calls by default. */
  toolTimeoutSec?: number
  /** Tool names that CLIs with lazy/deferred MCP loading (e.g. Antigravity, OpenCode) should expose eagerly upfront. */
  eagerTools?: string[]
  /** Hint to CLIs with per-server deferred loading (e.g. OpenCode Code Mode) to keep this server deferred on demand. */
  defer?: boolean
}

/** Context passed to CliTool.prepareLaunch at spawn time. */
export interface LaunchContext {
  tabId: string
  projectPath: string
  /** AIDE's hook server for session binding, or null when it is not running. */
  hook: { port: number; token: string } | null
  /** MCP servers to add to this launch; empty when the user turned it off for the CLI or AIDE's server is down. */
  mcpServers: LaunchMcpServer[]
  /** Project isolation context when the project runs in Isolated mode. */
  isolation?: ProjectIsolationContext
}

/** What prepareLaunch adds to a launch. */
export interface LaunchAdditions {
  /** Extra CLI args, leading space included. */
  args?: string
  /** Extra environment variables for the PTY. */
  env?: Record<string, string>
}

export interface CliSkillDirs {
  /** Relative paths inside a project root, e.g. ['.claude/skills']. */
  project?: string[]
  /** Function returning absolute global skill directories for the given home directory. */
  global?: (home: string, isolation?: ProjectIsolationContext) => string[]
}

export interface CliTool {
  readonly id: string
  readonly name: string

  /** Whether this CLI supports AIDE Isolated Environment mode.
   *  Omitted / `true` means supported; `false` blocks launching in isolated projects. */
  readonly supportsIsolation?: boolean

  /** Human-readable explanation shown when `supportsIsolation === false` in an isolated project. */
  readonly isolationUnsupportedReason?: string

  /** Extra CLI-specific environment overrides applied on top of `buildBaseIsolationEnv`
   *  in isolated projects. Keys mapped to `undefined` are unset from the child environment. */
  getIsolationEnvOverrides?(ctx: ProjectIsolationContext): Record<string, string | undefined>

  /** Extra CLI arguments (leading space included) appended when launching inside an isolated project. */
  getIsolationExtraArgs?(ctx: ProjectIsolationContext): string

  /** URL shown in CLI Tools Manager when the tool is not installed. */
  readonly installUrl?: string

  /** Skill root directories searched for this CLI (project-relative and global). */
  readonly skillDirs?: CliSkillDirs

  /** Returns true if the CLI binary is present on the system. */
  isInstalled(): Promise<boolean>

  /** Why the CLI cannot be used (e.g. an unsupported version), or null when it can.
   *  Without it, a CLI that is not installed is reported as "Not found in PATH". */
  installProblem?(): Promise<string | null>

  /** Declares configurable fields rendered in Settings UI. */
  settingsFields?(): SettingsField[]

  /** Load current settings values. */
  getSettings?(): Promise<Record<string, unknown>>

  /** Persist updated settings values. */
  updateSettings?(values: Record<string, unknown>): Promise<void>

  /** Return additional environment variables to inject into the PTY shell.
   *  Called synchronously at spawn time; reads from in-memory config only.
   */
  getEnvOverrides?(): Record<string, string>

  /** Non-interactive execution for pipeline nodes (no PTY). Start runs through
   *  `startHeadless()` in src/main/pipeline/headless so the environment,
   *  including the proxy from `getEnvOverrides()`, matches PTY sessions.
   */
  readonly headless?: HeadlessCapability

  /** What AIDE adds to each launch of the CLI (args, environment): the wiring to
   *  AIDE's hook server for deterministic session binding (`ctx.hook`) and the
   *  MCP servers AIDE gives it (`ctx.mcpServers`), writing any per-tab state
   *  (e.g. a settings file) as a side effect. Called before every spawn.
   */
  prepareLaunch?(ctx: LaunchContext): LaunchAdditions

  /** Whether the CLI takes AIDE's orchestration MCP server through prepareLaunch
   *  (a per-CLI setting, on by default). `note` replaces the setting's
   *  description: what it does beyond a launch argument, or why it is not
   *  supported. CLIs that leave it out get no setting.
   */
  readonly aideMcp?: { supported: boolean; note?: string }

  /** Find existing sessions for a project on disk, sorted newest first. */
  scanSessions(projectPath: string, isolation?: ProjectIsolationContext): Promise<CliSession[]>

  /** Command to resume an existing session (written to PTY stdin). */
  resumeCommand(sessionId: string): string

  /** Interactive command that exits the CLI back to its parent shell. */
  exitCommand?(): string

  /** Interactive command that triggers context compaction in this CLI (e.g. "/compact").
   *  Omitted when the CLI does not support interactive compaction. */
  compactCommand?(): string

  /** Terminal sequence used to submit an interactive command in the CLI's active keyboard mode. */
  interactiveSubmitSequence?(): string

  /** Terminal key sequence that triggers this CLI's native clipboard image paste,
   *  or null if the tool does not support clipboard image paste.
   *  Omitted defaults to '\x16' (Ctrl+V). */
  imagePasteSequence?(platform?: NodeJS.Platform): string | null

  /** Delay (ms) between a bracketed paste rendering and sending interactiveSubmitSequence().
   *  Needed for CLIs whose TUI treats an Enter arriving inside a paste-burst window as a newline
   *  (e.g. Codex on Windows ConPTY). See docs/timers.md. */
  postPasteSubmitDelayMs?(): number

  /** Optional hook run once startup health reports 'ok' (before the tab is marked idle/ready).
   *  Used for post-startup TUI actions such as preloading MCP servers. */
  onTabReady?(ctx: TabReadyContext): Promise<void> | void

  /** Optional native delivery for inter-agent messages (agent_send). When omitted, AIDE delivers
   *  into the tab's PTY once idle (refusing if the user has unsent text in the input box). */
  deliverMessage?(ctx: AgentDeliverContext): Promise<AgentDeliverOutcome>

  /** Command to start a new session (written to PTY stdin). */
  newSessionCommand(): string

  /** Watch for new sessions appearing on disk (e.g. a new .jsonl file).
   *  Calls onNew when a session is created.
   *  Returns an unsubscribe function.
   */
  watchForNewSessions(
    projectPath: string,
    onNew: (session: CliSession) => void,
    isolation?: ProjectIsolationContext
  ): () => void

  /** Optionally watch for label updates for a running session.
   *  Returns an unsubscribe function.
   */
  watchSessionLabel?(
    projectPath: string,
    sessionId: string,
    onLabel: (label: string) => void,
    isolation?: ProjectIsolationContext
  ): () => void

  /** Optionally run any one-time setup before the first session starts
   *  (e.g. writing trust config so the tool doesn't prompt the user).
   */
  prepareProject?(projectPath: string, isolation?: ProjectIsolationContext): Promise<void>

  /** Check whether the CLI has finished starting up by inspecting accumulated output.
   *  Returns 'ok' when ready, 'dead' if the session is invalid, 'pending' otherwise.
   *  Never decide by elapsed time: PtyManager reports a check that stays pending as 'unknown'.
   */
  checkStartupHealth?(accumulated: string): 'ok' | 'dead' | 'pending'

  /** Given a set of candidate PTY PIDs (powershell), resolve which one
   *  is the parent of a currently running CLI process.
   *  Used when multiple tabs exist and a new session file appears.
   *  Returns the matching PTY PID or null.
   */
  resolveOwnerPid?(candidatePids: number[]): Promise<number | null>

  /** Check if the user is currently logged in to this CLI tool. */
  isLoggedIn?(isolation?: ProjectIsolationContext): Promise<boolean>

  /** Return a human-readable identifier for the currently logged-in user
   *  (e.g. email address). Returns null if not logged in.
   */
  getLoginIdentifier?(isolation?: ProjectIsolationContext): Promise<string | null>

  /** Export the current credentials as a serialisable object.
   *  Returns null if not logged in.
   */
  exportCredentials?(isolation?: ProjectIsolationContext): Promise<Record<string, unknown> | null>

  /** Import previously exported credentials, overwriting the current ones. */
  importCredentials?(credentials: Record<string, unknown>, isolation?: ProjectIsolationContext): Promise<void>

  /** Clear local credentials so the CLI tool prompts for a new login.
   *  Unlike the CLI's own logout, this does NOT revoke tokens server-side.
   */
  clearCredentials?(isolation?: ProjectIsolationContext): Promise<void>

  /** Whether AIDE should manage accounts for this tool.
   *  Return false for tools that either:
   *    (a) have their own built-in account switching (e.g. OpenCode's /auth menu), or
   *    (b) make it technically impossible to implement credential export/import.
   *  Return true for all other tools — account management must be implemented
   *  whenever the CLI's credential storage allows it.
   *  When false: tool is hidden from the Load Account menu and Pipeline Account Pool;
   *  its tab in Account Manager shows the current login identifier (if known) and
   *  `accountUnsupportedReason` without account-management controls, and
   *  getLoginIdentifier() is still called for the status bar.
   */
  hasAccountSystem(): boolean

  /** Human-readable explanation shown on this CLI's tab in Account Manager
   *  when hasAccountSystem() returns false. */
  readonly accountUnsupportedReason?: string

  /** What the Account Manager should tell about the current login beyond logged in / not, e.g.
   *  why there is nothing to save although the CLI works. Null when there is nothing to add. */
  accountHint?(isolation?: ProjectIsolationContext): Promise<string | null>

  /** Re-read what the account state depends on but is cached (the Account Manager calls it
   *  whenever it shows the tool, so what it shows is current). */
  refreshAccountState?(isolation?: ProjectIsolationContext): Promise<void>

  /** Whether running sessions must be restarted to pick up credentials written
   *  by importCredentials/clearCredentials. Omitted means true. Return false
   *  when live sessions re-read credentials on their own.
   */
  accountSwitchNeedsRestart?(isolation?: ProjectIsolationContext): boolean

  /** Return current usage/limit info for display in the status bar.
   *  The implementation decides what to show — the caller treats it opaquely.
   */
  getUsageInfo?(cacheMaxAgeMs?: number, isolation?: ProjectIsolationContext): Promise<UsageInfo | null>

  /** Inspect a tab title transition and react if something notable happened
   *  (e.g. detect asterisk signaling "waiting for input").
   *  The tool should emit events back to the manager via the registered signal handler.
   *  prevTitle is null on the very first title assignment.
   */
  detectTitleEvent?(tabId: string, prevTitle: string | null, newTitle: string): void

  /** Return the last few conversation messages for a session, for preview in the session picker.
   *  Returns an empty array if the tool does not support session preview.
   */
  getSessionPreview?(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string }>>

  /** Return the full conversation history for a session, for display in the history viewer.
   *  Returns an empty array if the tool does not support session history.
   */
  getSessionHistory?(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<HistoryEntry[]>

  /** Return the absolute path to the session data file for the given session.
   *  Used by ThinkingWatcher and other components that need to read session files directly.
   *  Returns null if the tool does not use file-based session storage.
   */
  getSessionFilePath?(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): string | null

  /** Start streaming new history entries for a session.
   *  Calls `onEntry` whenever a new entry arrives (e.g. from file watch, API, etc).
   *  Returns a cleanup function to stop the subscription.
   *  Tools that don't support live updates can omit this.
   */
  subscribeToSessionHistory?(
    projectPath: string,
    sessionId: string,
    onEntry: (entry: HistoryEntry) => void,
    isolation?: ProjectIsolationContext
  ): () => void

  /** Return the text to insert into the terminal to reference a file in AI context
   *  (e.g. Claude Code uses "@relativePath").
   *  Returns null if the tool does not support this feature — the context menu item is hidden.
   */
  contextInsert?(relPath: string): string | null

  /** Parse a single JSONL session line and return thinking block texts.
   *  Returns [] if the line has no thinking content or the tool doesn't support it.
   *  Each tool knows its own format — Claude uses message.content[], Qwen uses message.parts[] with thought flag.
   */
  parseThinkingBlocks?(line: string): string[]

  /** Parse a single JSONL session line and return the compaction source if it records
   *  a completed context compaction, or null otherwise. `prevLine` is the preceding
   *  non-empty JSONL line when available.
   */
  parseCompactionLine?(line: string, prevLine?: string): CompactionSource | null

  /** Called by the PTY manager whenever data arrives from the PTY.
   *  The tool can use this to track activity (e.g. reset an inactivity counter).
   */
  onPtyActivity?(tabId: string): void

  /** Register a signal handler for a specific tab.
   *  Called by PtyManager when a PTY tab is spawned. The tool uses this to
   *  emit tab-level events (e.g. 'completeAndWait') back to the manager.
   */
  registerSignalHandler?(tabId: string, handler: (event: string) => void): void

  /** Optional handler called when AIDE's hook server receives a callback for a tab
   *  of this tool (in addition to session/transcript binding). May return a string
   *  to send as the HTTP response body (e.g. a formatted window title). */
  onHookEvent?(binding: HookBinding): string | void

  /** Clean up tab-related state when a PTY tab is closed. */
  deregisterTab?(tabId: string): void
}

/**
 * CLI-neutral description of a tool call, produced by each tool's scanner so the
 * transcript renderer never needs to know CLI-specific tool names or argument
 * shapes. Tool calls a scanner does not recognise carry no view and fall back
 * to a generic rendering.
 */
export type ToolView =
  | { kind: 'edit'; path: string; edits: Array<{ oldText: string; newText: string }> }
  | { kind: 'patch'; paths: string[]; patch: string }
  | { kind: 'write'; path: string; content: string }
  | { kind: 'read'; path: string; range?: string }
  | { kind: 'shell'; command: string }
  | { kind: 'search'; pattern: string; path?: string }
  | { kind: 'script'; language: string; code: string; summary: string }

export type HistoryBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown; view?: ToolView }
  | { type: 'tool_result'; tool_use_id: string; content: string | Array<{ type: string; text?: string }> }
  | { type: 'thinking'; thinking: string }

export interface HistoryEntry {
  role: 'user' | 'assistant'
  blocks: HistoryBlock[]
}

export interface TabReadyContext {
  tabId: string
  projectPath: string
  /** Write directly to the tab's PTY (without marking it as user input). */
  write: (data: string) => void
  /** Subscribe to raw PTY output chunks; returns an unsubscribe function. */
  subscribeOutput: (cb: (data: string) => void) => () => void
  /** True if the user already has unsent text in the input box (abort any automated TUI actions). */
  hasUserDraft: () => boolean
  /** True once the tab has been closed. */
  isClosed: () => boolean
}

export type AgentDeliverStatus = 'delivered' | 'queued' | 'rejected' | 'failed'

export interface AgentDeliverOutcome {
  status: AgentDeliverStatus
  reason?: string
}

export interface AgentDeliverSender {
  id: string
  projectName: string
  projectPath: string
  tabId: string | null
  toolId: string | null
  toolName: string | null
  title: string | null
  /** Remote hostname / peer name when the message originated from another PC. */
  host?: string
  /** Optional `@<peer>:<projectKey>:<tabId>` address for replying directly to a remote sender. */
  replyTo?: string
}

export interface AgentDeliverContext {
  tabId: string
  sessionId: string | null
  projectPath: string
  /** Raw message text from the sender. */
  message: string
  /** Formatted text ready for terminal injection (includes sender header and reply note). */
  formattedText: string
  from: AgentDeliverSender
  /** Fallback PTY delivery (checks user draft, sends immediately when idle or queues until idle). */
  deliverToPty: (text: string) => Promise<AgentDeliverOutcome>
}

export interface UsageInfo {
  /** Short text for the status bar (e.g. "37% / 26%"). */
  summary: string
  /** Longer text shown on hover. */
  tooltip: string
  /** Colour hint: normal = white, warn = yellow, critical = red. */
  level: 'normal' | 'warn' | 'critical'
  /** Epoch ms when the data was actually fetched from the API. */
  fetchedAt: number
  /** When false, there is no usage limit — callers should not color-code based on level. */
  hasLimit?: boolean
}

export const DEFAULT_IMAGE_PASTE_SEQUENCE = '\x16'

/** Resolve the terminal sequence used to trigger clipboard image paste for a CLI tool.
 *  Returns null for missing tools, plain-shell, or tools whose imagePasteSequence returns null. */
export function resolveImagePasteSequence(
  tool: Pick<CliTool, 'id' | 'imagePasteSequence'> | null | undefined,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!tool || tool.id === 'plain-shell') return null
  return tool.imagePasteSequence ? tool.imagePasteSequence(platform) : DEFAULT_IMAGE_PASTE_SEQUENCE
}
