/**
 * OpenCode 2 CLI tool integration. OpenCode 1.x is not supported: its session
 * storage, background service and tool shapes differ, so it is reported as an
 * install problem instead of being launched.
 *
 * OpenCode (https://opencode.ai) is a TUI-based AI coding assistant.
 *
 * Session storage: SQLite database at ~/.local/share/opencode/opencode.db (v2 tables)
 * ProjectID: first git root-commit hash, cached in <project>/.git/opencode.
 * Active model: read from ~/.config/opencode/opencode.json and shown in status bar.
 */

import { basename } from 'path'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { listProcesses, waitForPosixShellPathHydration } from '../../platform'
import { resolveOwnerPidFromSnapshot } from '../../platform/processTree'
import type { CliTool, CliSession, UsageInfo, SettingsField, HistoryEntry, LaunchAdditions, LaunchContext, LaunchMcpServer } from './types'
import {
  buildCaseInsensitiveEnvUnsets,
  readProjectIsolationFlag,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import type { HookBinding } from '../../hooks/hookServer'
import { tabActivity } from '../tabActivity'
import { getToolConfig, updateToolConfig } from '../../config/appConfig'
import { cliLog } from './cliLogger'
import { tuiReadyForInput } from './startupHealth'
import { launchFilesDir } from './launchFiles'
import { buildOpenCodeHookUrl, ensureOpenCodeHookPlugin, openCodeLaunchConfigContent } from './openCodeHooks'
import {
  scanOpenCodeSessions,
  readOpenCodeSessionHistory,
  readOpenCodeSessionPreview,
  watchOpenCodeSessions,
  watchOpenCodeMessages
} from './openCodeScanner'
import type { OpenCodeCredential } from './openCodeScanner'
import {
  OPENCODE_ISOLATION_UNSET_ENV,
  activeOpenCodeCredentials,
  clearOpenCodeCredentials,
  configKeyProviders,
  describeOpenCodeCredentials,
  exportOpenCodeCredentials,
  importOpenCodeAccount,
  openCodeAccountHint,
  refreshOrphanIntegrations
} from './openCodeAuth'
export { OPENCODE_ISOLATION_UNSET_ENV } from './openCodeAuth'
import { openCodeHeadless, openCodeMajorVersion, resolveOpenCodeExecutable } from '../../pipeline/headless/openCodeHeadless'

const TOOL_ID = 'open-code'
const TOOL_NAME = 'OpenCode 2'
const REQUIRED_MAJOR = 2
const LOG_CH = 'OpenCode'

const INACTIVITY_THRESHOLD = 5 // seconds of silence → signal "waiting for input"

// ── Hook-driven state + inactivity fallback ──────────────────────────────────
// OpenCode 2 tabs load AIDE's TUI hook plugin (openCodeHooks.ts), which reports
// authoritative session_id, running/idle status, and pending permission/form
// prompts directly to HookServer. Tabs where the hook has fired disable the
// 5-second PTY silence fallback; tabs without hooks (e.g. if plugin setup
// failed) still fall back to inactivity-based 'completeAndWait'.

interface InactivityState {
  counter: number
  interval: ReturnType<typeof setInterval>
}
interface OpenCodeHookState {
  sessionId: string | null
  status: string
  busy: boolean
  attention: boolean
}
const inactivityByTab = new Map<string, InactivityState>()
const signalByTab = new Map<string, (event: string) => void>()
const hookDrivenTabs = new Set<string>()
const hookStateByTab = new Map<string, OpenCodeHookState>()

function clearFallbackInactivity(tabId: string): void {
  const state = inactivityByTab.get(tabId)
  if (state) {
    clearInterval(state.interval)
    inactivityByTab.delete(tabId)
  }
}

function ensureInactivityTimer(tabId: string): void {
  if (hookDrivenTabs.has(tabId)) return
  const existing = inactivityByTab.get(tabId)
  if (existing) {
    existing.counter = INACTIVITY_THRESHOLD
    return
  }
  const state: InactivityState = {
    counter: INACTIVITY_THRESHOLD,
    interval: setInterval(() => {
      if (hookDrivenTabs.has(tabId)) {
        clearFallbackInactivity(tabId)
        return
      }
      state.counter--
      if (state.counter === 0) {
        signalByTab.get(tabId)?.('completeAndWait')
      }
    }, 1000)
  }
  inactivityByTab.set(tabId, state)
}

function cleanupTab(tabId: string): void {
  clearFallbackInactivity(tabId)
  signalByTab.delete(tabId)
  hookDrivenTabs.delete(tabId)
  hookStateByTab.delete(tabId)
}

// ── Config helpers ────────────────────────────────────────────────────────────

interface OpenCodeConfig {
  model?: string
  provider?: Record<string, unknown>
  [key: string]: unknown
}

function configPath(): string {
  const { homedir } = require('os') as typeof import('os')
  const configDir = process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, 'opencode')
    : join(homedir(), '.config', 'opencode')
  return join(configDir, 'opencode.json')
}

function readConfig(): OpenCodeConfig | null {
  const p = configPath()
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as OpenCodeConfig
  } catch {
    return null
  }
}

// ── Install check ─────────────────────────────────────────────────────────────

async function installProblem(): Promise<string | null> {
  await waitForPosixShellPathHydration()
  const executable = resolveOpenCodeExecutable()
  if (!executable) return 'Not found in PATH'
  const found = await openCodeMajorVersion(executable)
  if (!found) return `Could not read the version of ${executable}`
  if (found.major < REQUIRED_MAJOR) return `OpenCode ${found.version} is installed; AIDE requires OpenCode ${REQUIRED_MAJOR}`
  return null
}

// ── Tool implementation ───────────────────────────────────────────────────────

/** OPENCODE_CONFIG_CONTENT (merged over the user's and project's configs) adding MCP servers to one launch, over the user's own content. */
export function openCodeMcpConfigContent(servers: LaunchMcpServer[], existing?: string): string {
  return openCodeLaunchConfigContent({ mcpServers: servers, existing })
}

function openCodeCommandName(): string {
  const exe = resolveOpenCodeExecutable()
  if (exe && basename(exe).replace(/\.(exe|cmd)$/i, '').toLowerCase() === 'opencode2') {
    return 'opencode2'
  }
  return 'opencode'
}

function resolveEffectiveOpenCodeIsolation(
  projectPath: string,
  isolation?: ProjectIsolationContext | null
): ProjectIsolationContext | null {
  return (
    isolation ??
    (projectPath && readProjectIsolationFlag(projectPath)
      ? resolveProjectIsolationContext(projectPath, { isolated: true })
      : null)
  )
}

export const openCodeTool: CliTool = {
  id: TOOL_ID,
  name: TOOL_NAME,
  supportsIsolation: true,
  installUrl: 'https://opencode.ai',

  getIsolationEnvOverrides(ctx: ProjectIsolationContext): Record<string, string | undefined> {
    if (!ctx.isolated || !ctx.xdgDataHome) return {}
    return buildCaseInsensitiveEnvUnsets(OPENCODE_ISOLATION_UNSET_ENV)
  },

  skillDirs: {
    project: ['.opencode/skills'],
    global: (home, isolation) => [
      join(
        isolation?.isolated && isolation.xdgConfigHome
          ? isolation.xdgConfigHome
          : process.env.XDG_CONFIG_HOME?.trim() || join(home, '.config'),
        'opencode',
        'skills'
      )
    ]
  },

  headless: openCodeHeadless,

  // ── Install check ─────────────────────────────────────────────────────────

  async isInstalled(): Promise<boolean> {
    return (await installProblem()) === null
  },

  installProblem,

  // ── Commands ──────────────────────────────────────────────────────────────

  // --standalone: by default the TUI attaches to a shared background service
  // (`opencode serve --service`), which ignores each tab's OPENCODE_CONFIG_CONTENT
  // (per-tab `x-aide-tab` MCP headers and `AIDE_OPENCODE_HOOK_URL` plugin).
  // A private server inherits this tab's config and environment.

  aideMcp: { supported: true },

  prepareLaunch(ctx: LaunchContext): LaunchAdditions {
    const effectiveIsolation = resolveEffectiveOpenCodeIsolation(ctx.projectPath, ctx.isolation)
    const isolated = Boolean(effectiveIsolation?.isolated)
    let pluginDir: string | null = null
    let hookUrl: string | null = null
    if (ctx.hook) {
      try {
        pluginDir = ensureOpenCodeHookPlugin(launchFilesDir(effectiveIsolation))
        hookUrl = buildOpenCodeHookUrl(ctx.tabId, ctx.hook)
      } catch (err) {
        cliLog(LOG_CH, `[hooks] failed to prepare hook plugin for ${ctx.tabId}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (ctx.mcpServers.length === 0 && !pluginDir) return {}

    const env: Record<string, string> = {
      OPENCODE_CONFIG_CONTENT: openCodeLaunchConfigContent({
        mcpServers: ctx.mcpServers,
        pluginDir,
        existing: isolated ? undefined : process.env.OPENCODE_CONFIG_CONTENT
      })
    }
    if (hookUrl) env.AIDE_OPENCODE_HOOK_URL = hookUrl
    return { env }
  },

  onHookEvent(binding: HookBinding): void {
    hookDrivenTabs.add(binding.tabId)
    clearFallbackInactivity(binding.tabId)

    const payload = binding.payload
    if (!payload) return

    const status =
      typeof payload.status === 'string' && payload.status.length > 0
        ? payload.status
        : (payload.busy === true ? 'busy' : 'idle')
    const busy =
      payload.busy === true ||
      (typeof payload.status === 'string' && payload.status.length > 0 && payload.status !== 'idle')
    const attention = payload.attention === true

    const prev = hookStateByTab.get(binding.tabId)
    hookStateByTab.set(binding.tabId, {
      sessionId: binding.sessionId,
      status,
      busy,
      attention
    })

    if (
      payload.compacted === true ||
      (!!prev && prev.sessionId === binding.sessionId && prev.status === 'compacting' && status === 'idle')
    ) {
      tabActivity.markCompacted(binding.tabId, 'unknown')
    }

    // Only signal completion when the same session finishes a turn (not when
    // switching tabs from a busy session to a different idle session) or when
    // OpenCode starts waiting on a permission / question prompt.
    const becameIdle = !!prev && prev.busy && !busy && prev.sessionId === binding.sessionId
    const becameAttention = !(prev?.attention ?? false) && attention
    if (becameIdle || becameAttention) {
      signalByTab.get(binding.tabId)?.('completeAndWait')
    }

    if (busy && !attention) {
      tabActivity.markBusy(binding.tabId)
    } else {
      tabActivity.markIdle(binding.tabId)
    }
  },

  newSessionCommand(): string {
    return `${openCodeCommandName()} --standalone`
  },

  compactCommand(): string {
    return '/compact'
  },

  resumeCommand(sessionId: string): string {
    return `${openCodeCommandName()} --standalone --session ${sessionId}`
  },

  // ── Startup health ────────────────────────────────────────────────────────

  checkStartupHealth(accumulated: string): 'ok' | 'dead' | 'pending' {
    if (
      accumulated.includes('command not found') ||
      accumulated.includes('is not recognized') ||
      accumulated.includes('Cannot find module')
    ) return 'dead'

    return tuiReadyForInput(accumulated) ? 'ok' : 'pending'
  },

  // ── Sessions (SQLite) ─────────────────────────────────────────────────────

  async scanSessions(projectPath: string, isolation?: ProjectIsolationContext): Promise<CliSession[]> {
    const rows = scanOpenCodeSessions(projectPath, isolation)
    return rows.map((r) => ({
      sessionId: r.sessionId,
      slug: r.title || r.slug || TOOL_NAME,
      firstMessage: r.title || undefined,
      lastModified: new Date(r.timeUpdated)
    }))
  },

  watchForNewSessions(
    projectPath: string,
    onNew: (session: CliSession) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    const knownIds = new Set<string>()

    // Seed known IDs from current scan so we only emit genuinely NEW sessions
    const existing = scanOpenCodeSessions(projectPath, isolation)
    for (const s of existing) knownIds.add(s.sessionId)

    return watchOpenCodeSessions(projectPath, knownIds, (s) => {
      onNew({
        sessionId: s.sessionId,
        slug: s.title || s.slug || TOOL_NAME,
        firstMessage: s.title || undefined,
        lastModified: new Date(s.timeUpdated)
      })
    }, isolation)
  },

  // ── Session history ───────────────────────────────────────────────────────

  async getSessionPreview(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
    return readOpenCodeSessionPreview(sessionId, resolveEffectiveOpenCodeIsolation(projectPath, isolation))
  },

  async getSessionHistory(
    projectPath: string,
    sessionId: string,
    isolation?: ProjectIsolationContext
  ): Promise<HistoryEntry[]> {
    return readOpenCodeSessionHistory(sessionId, resolveEffectiveOpenCodeIsolation(projectPath, isolation))
  },

  subscribeToSessionHistory(
    projectPath: string,
    sessionId: string,
    onEntry: (entry: HistoryEntry) => void,
    isolation?: ProjectIsolationContext
  ): () => void {
    return watchOpenCodeMessages(sessionId, onEntry, resolveEffectiveOpenCodeIsolation(projectPath, isolation))
  },

  // getSessionFilePath — not applicable; OpenCode uses SQLite, not a single file.

  // ── Context insert ────────────────────────────────────────────────────────

  contextInsert(relPath: string): string {
    // OpenCode uses "@" prefix for fuzzy file references, same as Claude Code
    return `@${relPath}`
  },

  // ── PTY activity / completion signal ─────────────────────────────────────

  onPtyActivity(tabId: string): void {
    ensureInactivityTimer(tabId)
  },

  registerSignalHandler(tabId: string, handler: (event: string) => void): void {
    signalByTab.set(tabId, handler)
  },

  deregisterTab(tabId: string): void {
    cleanupTab(tabId)
  },

  // ── Owner PID resolution ──────────────────────────────────────────────────

  async resolveOwnerPid(candidatePids: number[]): Promise<number | null> {
    if (candidatePids.length === 0) return null
    try {
      const procs = await listProcesses()
      return resolveOwnerPidFromSnapshot(procs, candidatePids, (name) => name.startsWith('opencode'))
    } catch (e) {
      cliLog(LOG_CH, `[resolveOwnerPid] failed: ${e}`)
      return null
    }
  },

  // ── Settings ──────────────────────────────────────────────────────────────

  settingsFields(): SettingsField[] {
    return [
      {
        key: 'proxy',
        label: 'Proxy address',
        description: 'Leave empty to use no proxy (e.g. http://127.0.0.1:1080)',
        type: 'string',
        default: ''
      }
    ]
  },

  async getSettings(): Promise<Record<string, unknown>> {
    return getToolConfig(TOOL_ID)
  },

  async updateSettings(values: Record<string, unknown>): Promise<void> {
    updateToolConfig(TOOL_ID, values)
  },

  getEnvOverrides(): Record<string, string> {
    const proxy = (getToolConfig(TOOL_ID).proxy as string) ?? ''
    if (!proxy) return {}
    return {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1'
    }
  },

  // ── Accounts ─────────────────────────────────────────────────────────────
  //
  // An AIDE account is the set of active provider credentials (see openCodeAuth.ts);
  // AIDE stores and switches them like any CLI's, not through OpenCode's own accounts.

  async isLoggedIn(isolation?: ProjectIsolationContext): Promise<boolean> {
    return activeOpenCodeCredentials(isolation).length > 0
  },

  async getLoginIdentifier(isolation?: ProjectIsolationContext): Promise<string | null> {
    return describeOpenCodeCredentials(activeOpenCodeCredentials(isolation))
  },

  hasAccountSystem(): boolean {
    return true
  },

  async refreshAccountState(isolation?: ProjectIsolationContext): Promise<void> {
    await refreshOrphanIntegrations(isolation)
  },

  async accountHint(isolation?: ProjectIsolationContext): Promise<string | null> {
    return openCodeAccountHint(activeOpenCodeCredentials(isolation), configKeyProviders(undefined, isolation))
  },

  async exportCredentials(isolation?: ProjectIsolationContext): Promise<Record<string, unknown> | null> {
    const credentials = await exportOpenCodeCredentials(isolation)
    return credentials.length > 0 ? { credentials } : null
  },

  async clearCredentials(isolation?: ProjectIsolationContext): Promise<void> {
    await clearOpenCodeCredentials(isolation)
  },

  async importCredentials(saved: Record<string, unknown>, isolation?: ProjectIsolationContext): Promise<void> {
    if (!Array.isArray(saved.credentials)) return
    await importOpenCodeAccount({ credentials: saved.credentials as OpenCodeCredential[] }, { isolation })
  },

  // ── Usage info ───────────────────────────────────────────────────────────
  //
  // OpenCode has no usage limits — returns null.

  async getUsageInfo(): Promise<UsageInfo | null> {
    return null
  }
}
