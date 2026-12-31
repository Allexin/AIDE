import { join } from 'path'
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import type { ProjectIsolationContext } from '../../config/projectIsolation'
import { buildHookPostCommand, type BuildHookPostCommandOptions } from './hookTransport'
import { launchFilesDir } from './launchFiles'

/**
 * Claude Code hook wiring for a single PTY tab.
 *
 * We inject hooks via `claude --settings <file>` (verified: this MERGES with the
 * user's project `.claude/settings.json`, it does not replace it — so the repo is
 * never touched and the user's own hooks keep working). Each tab gets its own
 * settings file with the tabId, hook-server port and token baked directly into a
 * self-contained POST command (preferring `curl`, falling back to
 * `resources/hooks/post-hook.cjs` via Node / `ELECTRON_RUN_AS_NODE=1` when `curl`
 * is absent), so there is zero dependency on shell env-var expansion or PowerShell.
 *
 * Minimal event set: SessionStart (initial bind + re-bind on clear/branch/compact,
 * every source carries the current transcript_path) and Stop (belt-and-suspenders
 * refresh at each turn boundary). Both are the oldest, most stable hook events.
 */

// Events whose payload we forward to AIDE for binding and compaction lifecycle.
const BINDING_EVENTS = ['SessionStart', 'Stop', 'PreCompact'] as const

const writtenSettingsByTab = new Map<string, string>()

function hooksDir(isolation?: ProjectIsolationContext | null): string {
  return launchFilesDir(isolation)
}

function settingsPath(tabId: string, isolation?: ProjectIsolationContext | null): string {
  const safe = tabId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(hooksDir(isolation), `${safe}.json`)
}

export function buildClaudeHookSettings(
  tabId: string,
  port: number,
  token: string,
  transportOpts?: BuildHookPostCommandOptions
): string {
  const hooks: Record<string, unknown> = {}
  for (const event of BINDING_EVENTS) {
    const url = `http://127.0.0.1:${port}/hook?tab=${encodeURIComponent(tabId)}&event=${event}&token=${token}`
    const command = buildHookPostCommand(url, transportOpts)
    hooks[event] = [{ hooks: [{ type: 'command', command }] }]
  }
  // JSON.stringify escapes the inner double-quotes of the command strings.
  return JSON.stringify({ hooks }, null, 2)
}

/**
 * Write the per-tab settings file and return its absolute path.
 * The caller appends `--settings "<path>"` to the launch command.
 */
export function writeTabHookSettings(
  tabId: string,
  port: number,
  token: string,
  isolation?: ProjectIsolationContext | null
): string {
  const dir = hooksDir(isolation)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const path = settingsPath(tabId, isolation)
  writeFileSync(path, buildClaudeHookSettings(tabId, port, token), 'utf-8')
  writtenSettingsByTab.set(tabId, path)
  return path
}

/** Delete a tab's settings file when the tab closes. */
export function cleanupTabHookSettings(tabId: string): void {
  const path = writtenSettingsByTab.get(tabId) ?? settingsPath(tabId)
  writtenSettingsByTab.delete(tabId)
  try {
    rmSync(path, { force: true })
  } catch {
    // best-effort
  }
}
