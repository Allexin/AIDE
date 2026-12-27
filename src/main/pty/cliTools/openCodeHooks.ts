import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { launchFilesDir } from './launchFiles'
import type { LaunchMcpServer } from './types'

/**
 * Native OpenCode 2 TUI plugin for AIDE hook integration.
 *
 * OpenCode 2 (`opencode --standalone`) loads local plugin directories listed in
 * `OPENCODE_CONFIG_CONTENT.plugins` alongside the user's own config and
 * `~/.config/opencode/plugins/*`. We keep one shared plugin directory under
 * AIDE's launch-files folder and pass each tab its own `AIDE_OPENCODE_HOOK_URL`
 * environment variable so every tab reports directly to AIDE's HookServer with
 * its authoritative `tabId` and token.
 *
 * The TUI plugin observes OpenCode's reactive router (`ctx.ui.router.current`),
 * session status (`ctx.data.session.status`), and pending permission/form
 * prompts (`ctx.data.session.permission.list` / `form.list`) through invisible
 * slots (returning `null`) plus `ctx.data.listen`, POSTing state changes to
 * AIDE's HookServer. This gives deterministic session binding (even with
 * multiple unbound tabs, `/new`, or `/sessions` switches) and authoritative
 * busy/idle/attention tracking instead of PTY silence heuristics.
 */

const PLUGIN_DIR_NAME = 'opencode-aide-hook'

const PLUGIN_PACKAGE_JSON = JSON.stringify(
  {
    name: 'aide-opencode-hook',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': './index.js',
      './tui': './tui.js'
    }
  },
  null,
  2
) + '\n'

// OpenCode 2's `plugins` config loader requires a "." entrypoint to register
// the package and pass it on to the TUI plugin loader.
const PLUGIN_SERVER_JS = `import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "aide.session-hook",
  setup() {},
})
`

const PLUGIN_TUI_JS = `import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "aide.session-hook",
  setup(ctx) {
    const hookUrl = process.env.AIDE_OPENCODE_HOOK_URL
    if (!hookUrl) return

    let lastKey = ""
    let pendingPayload = null
    let scheduled = false

    const flush = () => {
      scheduled = false
      const payload = pendingPayload
      if (!payload) return
      pendingPayload = null
      fetch(hookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2000),
      }).catch(() => {})
    }

    const sync = () => {
      try {
        const route = ctx.ui?.router?.current?.()
        const sid = route && route.type === "session" && typeof route.sessionID === "string" && route.sessionID
          ? route.sessionID
          : null
        const status = sid ? String(ctx.data?.session?.status?.(sid) ?? "idle") : "idle"
        const perms = sid ? ctx.data?.session?.permission?.list?.(sid) : null
        const forms = sid ? ctx.data?.session?.form?.list?.(sid) : null
        const busy = status !== "idle"
        const attention =
          (Array.isArray(perms) && perms.length > 0) ||
          (Array.isArray(forms) && forms.length > 0)
        const key = (sid ?? "") + "|" + status + "|" + (busy ? "1" : "0") + "|" + (attention ? "1" : "0")
        if (key === lastKey) return
        lastKey = key
        pendingPayload = { session_id: sid, status, busy, attention }
        if (!scheduled) {
          scheduled = true
          queueMicrotask(flush)
        }
      } catch {
        // Never interfere with OpenCode TUI rendering.
      }
    }

    sync()
    const removeHome = ctx.ui?.slot?.({ append: "home.footer.status", render: () => { sync(); return null } })
    const removePrompt = ctx.ui?.slot?.({ append: "prompt.footer.status", render: () => { sync(); return null } })
    const stopListen = ctx.data?.listen?.((ev) => {
      if (ev && (ev.type === "session.compacted" || ev.type === "compaction")) {
        try {
          const route = ctx.ui?.router?.current?.()
          const sid = route && route.type === "session" && typeof route.sessionID === "string" && route.sessionID
            ? route.sessionID
            : null
          fetch(hookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ session_id: sid, status: "idle", busy: false, attention: false, compacted: true }),
            signal: AbortSignal.timeout(2000),
          }).catch(() => {})
        } catch {}
      }
      sync()
    })

    return () => {
      try { stopListen?.() } catch {}
      try { removeHome?.() } catch {}
      try { removePrompt?.() } catch {}
    }
  },
})
`

function writeIfChanged(filePath: string, content: string): void {
  try {
    if (existsSync(filePath) && readFileSync(filePath, 'utf-8') === content) return
  } catch {
    // rewrite below
  }
  writeFileSync(filePath, content, 'utf-8')
}

/** Ensure the shared OpenCode 2 hook plugin directory exists and is up to date. Returns its path. */
export function ensureOpenCodeHookPlugin(baseDir: string = launchFilesDir()): string {
  const dir = join(baseDir, PLUGIN_DIR_NAME)
  mkdirSync(dir, { recursive: true })
  writeIfChanged(join(dir, 'package.json'), PLUGIN_PACKAGE_JSON)
  writeIfChanged(join(dir, 'index.js'), PLUGIN_SERVER_JS)
  writeIfChanged(join(dir, 'tui.js'), PLUGIN_TUI_JS)
  return dir
}

/** HookServer endpoint URL passed to one OpenCode tab via `AIDE_OPENCODE_HOOK_URL`. */
export function buildOpenCodeHookUrl(tabId: string, hook: { port: number; token: string }): string {
  return `http://127.0.0.1:${hook.port}/hook?tab=${encodeURIComponent(tabId)}&event=State&token=${hook.token}`
}

export interface OpenCodeLaunchConfigInput {
  mcpServers: LaunchMcpServer[]
  pluginDir?: string | null
  existing?: string
}

/**
 * Build `OPENCODE_CONFIG_CONTENT` for an interactive OpenCode 2 tab, merging
 * over any user-provided `OPENCODE_CONFIG_CONTENT`.
 *
 * OpenCode 2 layers `OPENCODE_CONFIG_CONTENT` as an additional config document
 * on top of `~/.config/opencode/opencode.json` and `~/.config/opencode/plugins/*`,
 * so user plugins and settings stay intact.
 */
export function openCodeLaunchConfigContent(input: OpenCodeLaunchConfigInput): string {
  let config: Record<string, unknown> = {}
  try {
    if (input.existing) {
      const parsed: unknown = JSON.parse(input.existing)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>
      }
    }
  } catch {
    /* not JSON: replaced */
  }

  const next: Record<string, unknown> = { ...config }

  if (input.mcpServers.length > 0) {
    const existingMcp = (config.mcp && typeof config.mcp === 'object' && !Array.isArray(config.mcp)
      ? config.mcp
      : {}) as Record<string, unknown>
    const existingServers = (existingMcp.servers && typeof existingMcp.servers === 'object' && !Array.isArray(existingMcp.servers)
      ? existingMcp.servers
      : {}) as Record<string, unknown>

    // OpenCode 2's native `Config.MCP` schema puts servers under `mcp.servers` (and uses
    // `disabled?: boolean` + `codemode?: boolean`). Flat `mcp.<name>` entries trigger the v1
    // compatibility layer which strips `codemode`, so lift any flat user entries into `servers`.
    const servers: Record<string, unknown> = { ...existingServers }
    for (const [key, value] of Object.entries(existingMcp)) {
      if (key === 'servers' || key === 'timeout') continue
      if (value && typeof value === 'object' && !Array.isArray(value) && !(key in servers)) {
        servers[key] = value
      }
    }

    for (const server of input.mcpServers) {
      const entry: Record<string, unknown> = {
        type: 'remote',
        url: server.url,
        headers: { ...server.headers, ...server.tabHeaders },
        oauth: false
      }
      if (server.eagerTools && server.eagerTools.length > 0) entry.codemode = false
      else if (server.defer) entry.codemode = true
      servers[server.name] = entry
    }

    const mcp: Record<string, unknown> = { servers }
    if (existingMcp.timeout !== undefined) mcp.timeout = existingMcp.timeout
    next.mcp = mcp
  }

  if (input.pluginDir) {
    const normalized = input.pluginDir.replace(/\\/g, '/')
    const existingPlugins: unknown[] = [
      ...(Array.isArray(config.plugins) ? config.plugins : []),
      ...(Array.isArray(config.plugin) ? config.plugin : [])
    ]
    const merged: unknown[] = []
    for (const entry of existingPlugins) {
      const key = typeof entry === 'string' ? entry.replace(/\\/g, '/') : null
      if (key && merged.some((e) => typeof e === 'string' && e.replace(/\\/g, '/') === key)) continue
      merged.push(entry)
    }
    if (!merged.some((e) => typeof e === 'string' && e.replace(/\\/g, '/') === normalized)) {
      merged.push(normalized)
    }
    delete next.plugin
    next.plugins = merged
  }

  return JSON.stringify(next)
}
