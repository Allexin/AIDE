import { join, posix, win32 } from 'path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import type { ProjectIsolationContext } from '../../config/projectIsolation'
import { cliLog } from './cliLogger'
import { buildHookPostCommand, type BuildHookPostCommandOptions } from './hookTransport'
import { launchFilesDir } from './launchFiles'

/**
 * Devin hook wiring for a single PTY tab.
 *
 * Devin supports Claude-format lifecycle hooks. User-level hooks live in the
 * `"hooks"` key of the user config file, and `devin --config <path>` overrides
 * that file's location — so per tab we write a merged copy of the user's
 * config (their settings plus our hook entries appended) and pass it via
 * --config. Nothing inside the project directory is touched.
 *
 * The hook command POSTs the event's stdin payload (contains `session_id`) to
 * AIDE's hook server with the per-tab id + token baked into the URL, giving a
 * deterministic tabId -> sessionId binding even when several Devin tabs start
 * concurrently — the one thing the lock-file/scan approach cannot decide.
 */

const LOG_CH = 'Devin'

// SessionStart binds on launch (and re-binds if devin re-fires it); Stop is a
// cheap belt-and-suspenders refresh at each turn boundary.
const BINDING_EVENTS = ['SessionStart', 'Stop'] as const

const writtenConfigByTab = new Map<string, string>()

function hooksDir(isolation?: ProjectIsolationContext | null): string {
  return launchFilesDir(isolation)
}

function configPath(tabId: string, isolation?: ProjectIsolationContext | null): string {
  const safe = tabId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(hooksDir(isolation), `devin-${safe}.json`)
}

/** Build the per-tab Devin hook entries using the shared POST transport. */
export function buildDevinHookEntries(
  tabId: string,
  port: number,
  token: string,
  transportOpts?: BuildHookPostCommandOptions
): Record<string, unknown[]> {
  const ourHooks: Record<string, unknown[]> = {}
  for (const event of BINDING_EVENTS) {
    const url = `http://127.0.0.1:${port}/hook?tab=${encodeURIComponent(tabId)}&event=${event}&token=${token}`
    ourHooks[event] = [{ hooks: [{ type: 'command', command: buildHookPostCommand(url, transportOpts) }] }]
  }
  return ourHooks
}

function pathJoinFor(platform: NodeJS.Platform): (...paths: string[]) => string {
  if (platform === process.platform) return join
  return platform === 'win32' ? win32.join : posix.join
}

/** The user's own Devin config (%APPDATA%\devin\config.json on Windows, $XDG_CONFIG_HOME/devin/config.json on POSIX). */
export function getDevinUserConfigPath(
  isolation?: ProjectIsolationContext | null,
  platform: NodeJS.Platform = process.platform
): string {
  const pjoin = pathJoinFor(platform)
  if (isolation?.isolated) {
    const base = platform === 'win32' ? isolation.appDataDir : isolation.xdgConfigHome
    return pjoin(base, 'devin', 'config.json')
  }
  const base =
    platform === 'win32'
      ? (process.env.APPDATA ?? pjoin(process.env.USERPROFILE ?? '.', 'AppData', 'Roaming'))
      : (process.env.XDG_CONFIG_HOME ?? pjoin(process.env.HOME ?? '.', '.config'))
  return pjoin(base, 'devin', 'config.json')
}

/** JSONC: Devin config files allow comments. Strip them before JSON.parse. */
function stripJsonComments(src: string): string {
  let out = ''
  let i = 0
  let inString = false
  while (i < src.length) {
    const c = src[i]
    if (inString) {
      out += c
      if (c === '\\') {
        out += src[i + 1] ?? ''
        i += 2
        continue
      }
      if (c === '"') inString = false
      i++
      continue
    }
    if (c === '"') { inString = true; out += c; i++; continue }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

/**
 * Write the per-tab merged config file and return its absolute path, or null
 * when not needed (Standard mode with `hook: null`) or when the user's own
 * config exists in Standard mode but cannot be parsed (safer to skip hook
 * wiring than to silently drop their user-level settings via --config).
 *
 * In Isolated mode, always writes a config file with
 * `read_config_from: { claude: false, cursor: false }` — even when `hook` is
 * `null` — so Devin never imports host `~/.claude` or `~/.cursor` config.
 */
export function writeTabHookConfig(
  tabId: string,
  hook: { port: number; token: string } | null,
  isolation?: ProjectIsolationContext | null
): string | null
export function writeTabHookConfig(
  tabId: string,
  port: number,
  token: string,
  isolation?: ProjectIsolationContext | null
): string | null
export function writeTabHookConfig(
  tabId: string,
  hookOrPort: { port: number; token: string } | null | number,
  tokenOrIsolation?: string | ProjectIsolationContext | null,
  maybeIsolation?: ProjectIsolationContext | null
): string | null {
  const hook: { port: number; token: string } | null =
    typeof hookOrPort === 'number'
      ? { port: hookOrPort, token: String(tokenOrIsolation ?? '') }
      : hookOrPort
  const isolation: ProjectIsolationContext | null | undefined =
    typeof hookOrPort === 'number'
      ? maybeIsolation
      : (tokenOrIsolation as ProjectIsolationContext | null | undefined)

  const isolated = Boolean(isolation?.isolated)
  if (!hook && !isolated) return null

  let root: Record<string, unknown> = {}
  const userCfg = getDevinUserConfigPath(isolation)
  if (existsSync(userCfg)) {
    try {
      const parsed: unknown = JSON.parse(stripJsonComments(readFileSync(userCfg, 'utf-8')))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>
      } else if (!isolated) {
        cliLog(LOG_CH, '[hooks] user config.json is not a JSON object, skipping hook wiring')
        return null
      }
    } catch (err) {
      if (!isolated) {
        cliLog(LOG_CH, `[hooks] user config.json unparseable, skipping hook wiring: ${err}`)
        return null
      }
      cliLog(LOG_CH, `[hooks] isolated config.json unparseable, using isolation defaults: ${err}`)
      root = {}
    }
  }

  if (hook) {
    const ourHooks = buildDevinHookEntries(tabId, hook.port, hook.token)
    const existing = (root.hooks ?? {}) as Record<string, unknown>
    const merged: Record<string, unknown> = { ...existing }
    for (const event of BINDING_EVENTS) {
      const prev = Array.isArray(existing[event]) ? (existing[event] as unknown[]) : []
      merged[event] = [...prev, ...(ourHooks[event] as unknown[])]
    }
    root.hooks = merged
  }

  if (isolated) {
    const existingReadFrom =
      root.read_config_from && typeof root.read_config_from === 'object' && !Array.isArray(root.read_config_from)
        ? (root.read_config_from as Record<string, unknown>)
        : {}
    root.read_config_from = {
      ...existingReadFrom,
      claude: false,
      cursor: false
    }
  }

  const dir = hooksDir(isolation)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const path = configPath(tabId, isolation)
  writeFileSync(path, JSON.stringify(root, null, 2), 'utf-8')
  writtenConfigByTab.set(tabId, path)
  return path
}

/** Delete a tab's config file when the tab closes. */
export function cleanupTabHookConfig(tabId: string): void {
  const path = writtenConfigByTab.get(tabId) ?? configPath(tabId)
  writtenConfigByTab.delete(tabId)
  try {
    rmSync(path, { force: true })
  } catch {
    // best-effort
  }
}
