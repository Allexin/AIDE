import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { buildOpenCodeHookUrl, ensureOpenCodeHookPlugin, openCodeLaunchConfigContent } from './openCodeHooks'
import { openCodeTool } from './openCode'
import { tabActivity } from '../tabActivity'
import type { LaunchMcpServer } from './types'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

afterEach(() => {
  vi.useRealTimers()
})

function tempBase(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aide-oc-hooks-'))
  dirs.push(dir)
  return dir
}

describe('openCodeHooks', () => {
  it('writes the shared OpenCode 2 plugin files idempotently', () => {
    const base = tempBase()
    const pluginDir = ensureOpenCodeHookPlugin(base)
    expect(existsSync(join(pluginDir, 'package.json'))).toBe(true)
    expect(existsSync(join(pluginDir, 'index.js'))).toBe(true)
    expect(existsSync(join(pluginDir, 'tui.js'))).toBe(true)

    const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf-8')) as { exports: Record<string, string> }
    expect(pkg.exports).toEqual({ '.': './index.js', './tui': './tui.js' })
    expect(readFileSync(join(pluginDir, 'tui.js'), 'utf-8')).toContain('AIDE_OPENCODE_HOOK_URL')

    // Calling again is idempotent and returns the same path
    expect(ensureOpenCodeHookPlugin(base)).toBe(pluginDir)
  })

  it('builds the per-tab HookServer URL', () => {
    expect(buildOpenCodeHookUrl('tab-26', { port: 4321, token: 'secret' })).toBe(
      'http://127.0.0.1:4321/hook?tab=tab-26&event=State&token=secret'
    )
  })

  it('merges MCP servers and plugin paths over existing OPENCODE_CONFIG_CONTENT without dropping user plugins', () => {
    const server: LaunchMcpServer = {
      name: 'aide',
      url: 'http://127.0.0.1:1234/mcp/core',
      headers: { 'x-aide-token': 'tok', 'x-aide-project-b64': 'cHJvag==' },
      tabHeaders: { 'x-aide-tab': 'tab-7' },
      eagerTools: ['view_show']
    }
    const orch: LaunchMcpServer = {
      name: 'aide_orchestration',
      url: 'http://127.0.0.1:1234/mcp/orchestration',
      headers: { 'x-aide-token': 'tok', 'x-aide-project-b64': 'cHJvag==' },
      tabHeaders: { 'x-aide-tab': 'tab-7' },
      defer: true
    }
    const existing = JSON.stringify({
      theme: 'dark',
      plugin: ['legacy-plugin'],
      plugins: ['user-plugin', 'C:\\Users\\Allex\\aide\\opencode-aide-hook'],
      mcp: { mine: { type: 'remote', url: 'http://x' } }
    })

    const merged = JSON.parse(
      openCodeLaunchConfigContent({
        mcpServers: [server, orch],
        pluginDir: 'C:\\Users\\Allex\\aide\\opencode-aide-hook',
        existing
      })
    ) as Record<string, unknown>

    expect(merged.theme).toBe('dark')
    expect(merged.plugin).toBeUndefined()
    // Deduplicated despite slash difference, preserving both existing plugin entries
    expect(merged.plugins).toEqual([
      'user-plugin',
      'C:\\Users\\Allex\\aide\\opencode-aide-hook',
      'legacy-plugin'
    ])
    expect(merged.mcp).toEqual({
      servers: {
        mine: { type: 'remote', url: 'http://x' },
        aide: {
          type: 'remote',
          url: 'http://127.0.0.1:1234/mcp/core',
          headers: { 'x-aide-token': 'tok', 'x-aide-project-b64': 'cHJvag==', 'x-aide-tab': 'tab-7' },
          oauth: false,
          codemode: false
        },
        aide_orchestration: {
          type: 'remote',
          url: 'http://127.0.0.1:1234/mcp/orchestration',
          headers: { 'x-aide-token': 'tok', 'x-aide-project-b64': 'cHJvag==', 'x-aide-tab': 'tab-7' },
          oauth: false,
          codemode: true
        }
      }
    })

    // Fresh plugin addition normalizes backslashes to forward slashes
    const fresh = JSON.parse(
      openCodeLaunchConfigContent({
        mcpServers: [],
        pluginDir: 'C:\\Users\\Allex\\AppData\\Roaming\\aide\\aide-hooks\\opencode-aide-hook'
      })
    ) as Record<string, unknown>
    expect(fresh).toEqual({
      plugins: ['C:/Users/Allex/AppData/Roaming/aide/aide-hooks/opencode-aide-hook']
    })
  })
})

describe('openCodeTool hook lifecycle', () => {
  it('tracks authoritative busy/idle/attention state, suppresses fallback inactivity timer, and avoids false signals on session switch', () => {
    vi.useFakeTimers()
    const tabId = 'tab-oc-hook-test'
    const signals: string[] = []
    openCodeTool.registerSignalHandler?.(tabId, (ev) => signals.push(ev))

    try {
      // Initial home state (no session yet) disables fallback inactivity timer
      openCodeTool.onHookEvent?.({
        tabId,
        event: 'State',
        sessionId: null,
        transcriptPath: null,
        payload: { session_id: null, status: 'idle', busy: false, attention: false }
      })
      expect(tabActivity.isIdle(tabId)).toBe(true)
      expect(signals).toEqual([])

      // PTY activity on a hook-driven tab must NOT fire the 5s silence fallback
      openCodeTool.onPtyActivity?.(tabId)
      vi.advanceTimersByTime(10_000)
      expect(signals).toEqual([])

      // Prompt submitted → session created and running
      openCodeTool.onHookEvent?.({
        tabId,
        event: 'State',
        sessionId: 'ses_1',
        transcriptPath: null,
        payload: { session_id: 'ses_1', status: 'running', busy: true, attention: false }
      })
      expect(tabActivity.isIdle(tabId)).toBe(false)
      expect(signals).toEqual([])

      // Permission/question prompt arrives while running → signal + mark idle
      openCodeTool.onHookEvent?.({
        tabId,
        event: 'State',
        sessionId: 'ses_1',
        transcriptPath: null,
        payload: { session_id: 'ses_1', status: 'running', busy: true, attention: true }
      })
      expect(tabActivity.isIdle(tabId)).toBe(true)
      expect(signals).toEqual(['completeAndWait'])

      // User approves permission → back to busy without another signal
      openCodeTool.onHookEvent?.({
        tabId,
        event: 'State',
        sessionId: 'ses_1',
        transcriptPath: null,
        payload: { session_id: 'ses_1', status: 'running', busy: true, attention: false }
      })
      expect(tabActivity.isIdle(tabId)).toBe(false)
      expect(signals).toEqual(['completeAndWait'])

      // Turn finishes on same session → signal + mark idle
      openCodeTool.onHookEvent?.({
        tabId,
        event: 'State',
        sessionId: 'ses_1',
        transcriptPath: null,
        payload: { session_id: 'ses_1', status: 'idle', busy: false, attention: false }
      })
      expect(tabActivity.isIdle(tabId)).toBe(true)
      expect(signals).toEqual(['completeAndWait', 'completeAndWait'])

      // Start busy on ses_1, then switch to an idle ses_2 → must NOT fire completion sound
      openCodeTool.onHookEvent?.({
        tabId,
        event: 'State',
        sessionId: 'ses_1',
        transcriptPath: null,
        payload: { session_id: 'ses_1', status: 'running', busy: true, attention: false }
      })
      expect(tabActivity.isIdle(tabId)).toBe(false)

      openCodeTool.onHookEvent?.({
        tabId,
        event: 'State',
        sessionId: 'ses_2',
        transcriptPath: null,
        payload: { session_id: 'ses_2', status: 'idle', busy: false, attention: false }
      })
      expect(tabActivity.isIdle(tabId)).toBe(true)
      expect(signals).toEqual(['completeAndWait', 'completeAndWait'])

      // Compaction status transition (compacting -> idle) emits tabActivity 'compacted'
      const compacted: string[] = []
      const onCompacted = (id: string, source: string): void => {
        if (id === tabId) compacted.push(source)
      }
      tabActivity.on('compacted', onCompacted)
      try {
        expect(openCodeTool.compactCommand?.()).toBe('/compact')
        openCodeTool.onHookEvent?.({
          tabId,
          event: 'State',
          sessionId: 'ses_2',
          transcriptPath: null,
          payload: { session_id: 'ses_2', status: 'compacting', busy: true, attention: false }
        })
        openCodeTool.onHookEvent?.({
          tabId,
          event: 'State',
          sessionId: 'ses_2',
          transcriptPath: null,
          payload: { session_id: 'ses_2', status: 'idle', busy: false, attention: false }
        })
        expect(compacted).toEqual(['unknown'])
      } finally {
        tabActivity.off('compacted', onCompacted)
      }
    } finally {
      openCodeTool.deregisterTab?.(tabId)
      tabActivity.forget(tabId)
    }
  })
})
