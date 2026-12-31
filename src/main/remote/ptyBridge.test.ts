import { describe, expect, it, vi } from 'vitest'
import { PtyBridge, mapRemoteTabError } from './ptyBridge'
import { ToolIsolationError } from '../pty/cliTools/isolationGuard'
import { resolveProjectIsolationContext } from '../config/projectIsolation'
import type { CliTool } from '../pty/cliTools/types'

function bridge(): PtyBridge {
  const manager = { getTabs: () => [{ tabId: 't1' }], resize: () => {}, subscribeToOutput: () => () => {} }
  return new PtyBridge(new Map([[{} as never, manager as never]]))
}

const client = (readyState = 1): { readyState: number; send: () => void } => ({ readyState, send: () => {} })

describe('PtyBridge.takeTab', () => {
  it('refuses a tab held by an open socket', () => {
    const b = bridge()
    expect(b.takeTab(client(), 't1', 80, 24)).toBe(true)
    expect(b.takeTab(client(), 't1', 80, 24)).toBe(false)
  })

  it('takes over a tab whose holder is closing its socket', () => {
    const b = bridge()
    const leaving = client()
    expect(b.takeTab(leaving, 't1', 80, 24)).toBe(true)
    leaving.readyState = 2
    const next = client()
    expect(b.takeTab(next, 't1', 80, 24)).toBe(true)
    b.releaseAll(leaving)
    expect(b.getAllTabs()[0].locked).toBe(true)
  })
})

describe('PtyBridge isolation guards', () => {
  const blockedTool = {
    id: 'blocked-cli',
    name: 'Blocked CLI',
    supportsIsolation: false,
    isolationUnsupportedReason: 'Blocked CLI cannot run isolated.'
  } as unknown as CliTool

  const supportedTool = {
    id: 'supported-cli',
    name: 'Supported CLI',
    supportsIsolation: true
  } as unknown as CliTool

  const resolveTool = (id: string): CliTool | undefined =>
    id === 'blocked-cli' ? blockedTool : id === 'supported-cli' ? supportedTool : undefined

  it('refuses unsupported CLIs for createTabForWindow and resumeTabForWindow in isolated projects', async () => {
    const win = {} as never
    const createNewSessionTab = vi.fn(async (toolId?: string) => ({
      tabId: 'tab-new',
      sessionId: null,
      toolId: toolId ?? 'plain-shell',
      toolName: 'Terminal'
    }))
    const resumeSessionTab = vi.fn(async (sessionId: string, toolId?: string) => ({
      tabId: 'tab-res',
      sessionId,
      toolId: toolId ?? 'supported-cli',
      toolName: 'Supported CLI'
    }))
    const isolatedMgr = {
      isIsolated: () => true,
      getTabs: () => [],
      createNewSessionTab,
      resumeSessionTab
    }
    const b = new PtyBridge(new Map([[win, isolatedMgr as never]]), resolveTool)

    await expect(b.createTabForWindow(win, 'blocked-cli', ['blocked-cli'])).rejects.toBeInstanceOf(
      ToolIsolationError
    )
    await expect(b.createTabForWindow(win, 'blocked-cli', ['blocked-cli'])).rejects.toThrow(
      'Blocked CLI cannot run isolated.'
    )
    await expect(b.resumeTabForWindow(win, 's1', 'blocked-cli', ['blocked-cli'])).rejects.toBeInstanceOf(
      ToolIsolationError
    )
    await expect(b.resumeTabForWindow(win, 's1', 'blocked-cli', ['blocked-cli'])).rejects.toThrow(
      'Blocked CLI cannot run isolated.'
    )
    expect(createNewSessionTab).not.toHaveBeenCalled()
    expect(resumeSessionTab).not.toHaveBeenCalled()

    // Supported tool still works in isolated projects
    const okTab = await b.createTabForWindow(win, 'supported-cli', ['supported-cli'])
    expect(okTab?.toolId).toBe('supported-cli')
    expect(createNewSessionTab).toHaveBeenCalledTimes(1)
  })

  it('allows all tools in Standard projects', async () => {
    const win = {} as never
    const createNewSessionTab = vi.fn(async (toolId?: string) => ({
      tabId: 'tab-std',
      sessionId: null,
      toolId: toolId ?? 'blocked-cli',
      toolName: 'Blocked CLI'
    }))
    const stdMgr = {
      isIsolated: () => false,
      getTabs: () => [],
      createNewSessionTab,
      resumeSessionTab: vi.fn()
    }
    const b = new PtyBridge(new Map([[win, stdMgr as never]]), resolveTool)

    const tab = await b.createTabForWindow(win, 'blocked-cli', ['blocked-cli'])
    expect(tab?.toolId).toBe('blocked-cli')
    expect(createNewSessionTab).toHaveBeenCalledTimes(1)
  })

  it('mapRemoteTabError returns HTTP 403 for ToolIsolationError and preserves generic HTTP 500 for other failures', () => {
    expect(
      mapRemoteTabError(new ToolIsolationError('Blocked CLI cannot run isolated.'), 'Failed to create tab')
    ).toEqual({
      status: 403,
      body: 'Blocked CLI cannot run isolated.'
    })

    expect(
      mapRemoteTabError(new Error('ENOENT: spawn powershell failed'), 'Failed to create tab')
    ).toEqual({
      status: 500,
      body: 'Failed to create tab'
    })

    expect(
      mapRemoteTabError(new Error('PTY crashed'), 'Failed to resume session')
    ).toEqual({
      status: 500,
      body: 'Failed to resume session'
    })
  })

  it('getUsageForTab passes the owning PtyManager isolation context for isolated and standard tabs', async () => {
    const stdWin = {} as never
    const isoWin = {} as never
    const stdCtx = resolveProjectIsolationContext('/std/project', { isolated: false })
    const isoCtx = resolveProjectIsolationContext('/iso/project', { isolated: true })

    const getUsageInfo = vi.fn(async (_maxAge?: number, isolation?: { isolated?: boolean; projectPath?: string }) => ({
      summary: isolation?.isolated ? 'iso-10%' : 'std-50%',
      tooltip: isolation?.projectPath ?? 'none',
      level: 'normal' as const,
      fetchedAt: 123
    }))

    const usageTool = {
      id: 'claude-code',
      name: 'Claude Code',
      supportsIsolation: true,
      getUsageInfo
    } as unknown as CliTool

    const stdMgr = {
      isIsolated: () => false,
      getIsolationContext: () => stdCtx,
      getTabs: () => [{ tabId: 'tab-std', sessionId: null, toolId: 'claude-code', toolName: 'Claude Code' }],
      resize: () => {},
      subscribeToOutput: () => () => {}
    }
    const isoMgr = {
      isIsolated: () => true,
      getIsolationContext: () => isoCtx,
      getTabs: () => [{ tabId: 'tab-iso', sessionId: null, toolId: 'claude-code', toolName: 'Claude Code' }],
      resize: () => {},
      subscribeToOutput: () => () => {}
    }

    const b = new PtyBridge(
      new Map([
        [stdWin, stdMgr as never],
        [isoWin, isoMgr as never]
      ]),
      (id) => (id === 'claude-code' ? usageTool : undefined)
    )

    // Direct lookup of isolated tab passes isolated context
    const isoUsage = await b.getUsageForTab('tab-iso')
    expect(isoUsage?.summary).toBe('iso-10%')
    expect(getUsageInfo).toHaveBeenLastCalledWith(undefined, isoCtx)

    // Direct lookup of standard tab passes standard context
    const stdUsage = await b.getUsageForTab('tab-std')
    expect(stdUsage?.summary).toBe('std-50%')
    expect(getUsageInfo).toHaveBeenLastCalledWith(undefined, stdCtx)

    // Fallback with empty tabId resolves to the locked isolated tab and passes its isolated context
    expect(b.takeTab(client(), 'tab-iso', 80, 24)).toBe(true)
    const lockedUsage = await b.getUsageForTab('')
    expect(lockedUsage?.summary).toBe('iso-10%')
    expect(getUsageInfo).toHaveBeenLastCalledWith(undefined, isoCtx)
  })
})
