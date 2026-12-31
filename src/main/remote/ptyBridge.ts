import type { BrowserWindow } from 'electron'
import type { PtyManager, SessionTabInfo } from '../pty/ptyManager'
import { assertToolAllowedInProject, ToolIsolationError, getToolById } from '../pty/cliTools/registry'
import type { CliTool, UsageInfo } from '../pty/cliTools/types'
import { orchestrators } from '../pipeline/orchestrators'
import { tabActivity } from '../pty/tabActivity'

/**
 * Map a tab create/resume failure from RemoteServer into an HTTP status/body:
 * explicit §4 isolation refusals return HTTP 403 with their reason, while
 * operational/spawn failures preserve the existing generic HTTP 500 response.
 */
export function mapRemoteTabError(
  err: unknown,
  fallbackMessage: string
): { status: 403 | 500; body: string } {
  if (err instanceof ToolIsolationError) {
    return { status: 403, body: err.message }
  }
  return { status: 500, body: fallbackMessage }
}

interface WsClient {
  readonly readyState: number
  send(data: string): void
}

const WS_OPEN = 1

export type RemoteTab = SessionTabInfo & { locked: boolean }

export class PtyBridge {
  private locks = new Map<string, WsClient>()
  private unsubs = new Map<string, () => void>()
  private clientTabs = new Map<WsClient, Set<string>>()

  onLockChanged?: (tabId: string, locked: boolean) => void

  constructor(
    private ptyRegistry: Map<BrowserWindow, PtyManager>,
    private readonly resolveTool: (id: string) => CliTool | undefined = getToolById
  ) {}

  private assertRemoteToolAllowed(mgr: PtyManager, toolId?: string): void {
    if (!toolId) return
    const isolated = typeof mgr.isIsolated === 'function' ? mgr.isIsolated() : false
    if (!isolated) return
    const tool = this.resolveTool(toolId)
    if (!tool) return
    const check = assertToolAllowedInProject(tool, isolated)
    if (!check.allowed) {
      throw new ToolIsolationError(check.reason)
    }
  }

  private findManager(tabId: string): PtyManager | null {
    for (const mgr of this.ptyRegistry.values()) {
      if (mgr.getTabs().some((t) => t.tabId === tabId)) return mgr
    }
    return null
  }

  takeTab(client: WsClient, tabId: string, cols: number, rows: number): boolean {
    const existing = this.locks.get(tabId)
    // A holder whose socket is closing (the page that was just left) gives the tab up.
    if (existing && existing !== client && existing.readyState === WS_OPEN) return false
    if (existing && existing !== client) this.releaseAll(existing)

    const mgr = this.findManager(tabId)
    if (!mgr) return false

    mgr.resize(tabId, cols, rows)

    const unsub = mgr.subscribeToOutput(tabId, (data) => {
      if (client.readyState === WS_OPEN) {
        client.send(JSON.stringify({ type: 'output', tabId, data }))
      }
    })

    this.locks.set(tabId, client)
    this.unsubs.set(tabId, unsub)

    let tabs = this.clientTabs.get(client)
    if (!tabs) { tabs = new Set(); this.clientTabs.set(client, tabs) }
    tabs.add(tabId)

    this.onLockChanged?.(tabId, true)
    return true
  }

  releaseTab(client: WsClient, tabId: string): void {
    if (this.locks.get(tabId) !== client) return
    this._doRelease(tabId)
    this.clientTabs.get(client)?.delete(tabId)
  }

  releaseAll(client: WsClient): void {
    const tabs = this.clientTabs.get(client)
    if (!tabs) return
    for (const tabId of [...tabs]) {
      if (this.locks.get(tabId) === client) this._doRelease(tabId)
    }
    this.clientTabs.delete(client)
  }

  isLocked(tabId: string): boolean {
    return this.locks.has(tabId)
  }

  forceRelease(tabId: string): void {
    const client = this.locks.get(tabId)
    if (!client) return
    this._doRelease(tabId)
    this.clientTabs.get(client)?.delete(tabId)
  }

  writeToTab(client: WsClient, tabId: string, data: string): void {
    if (this.locks.get(tabId) !== client) return
    this.findManager(tabId)?.write(tabId, data)
    orchestrators.userInput(tabId, data)
    tabActivity.input(tabId, data)
  }

  resizeTab(client: WsClient, tabId: string, cols: number, rows: number): void {
    if (this.locks.get(tabId) !== client) return
    this.findManager(tabId)?.resize(tabId, cols, rows)
  }

  getAllTabs(): RemoteTab[] {
    const result: RemoteTab[] = []
    for (const mgr of this.ptyRegistry.values()) {
      for (const tab of mgr.getTabs()) {
        result.push({ ...tab, locked: this.locks.has(tab.tabId) })
      }
    }
    return result
  }

  getTabsForWindow(win: BrowserWindow): RemoteTab[] {
    const mgr = this.ptyRegistry.get(win)
    if (!mgr) return []
    return mgr.getTabs().map((tab) => ({ ...tab, locked: this.locks.has(tab.tabId) }))
  }

  async createTabForWindow(win: BrowserWindow, toolId?: string, activatedTools: string[] = []): Promise<SessionTabInfo | null> {
    const mgr = this.ptyRegistry.get(win)
    if (!mgr) return null
    this.assertRemoteToolAllowed(mgr, toolId)
    return mgr.createNewSessionTab(toolId, activatedTools)
  }

  async resumeTabForWindow(win: BrowserWindow, sessionId: string, toolId?: string, activatedTools: string[] = []): Promise<SessionTabInfo | null> {
    const mgr = this.ptyRegistry.get(win)
    if (!mgr) return null
    this.assertRemoteToolAllowed(mgr, toolId)
    return mgr.resumeSessionTab(sessionId, toolId, activatedTools)
  }

  /**
   * Resolve CLI usage info for a remote terminal tab, threading the owning
   * PtyManager's ProjectIsolationContext so isolated tabs never access global
   * SQLite or host usage caches (REQ-9).
   */
  async getUsageForTab(tabId: string): Promise<UsageInfo | null> {
    const tabs = this.getAllTabs()
    const tab = tabs.find((t) => t.tabId === tabId) ?? tabs.find((t) => t.locked) ?? tabs[0]
    if (!tab) return null
    const mgr = this.findManager(tab.tabId)
    const isolation = typeof mgr?.getIsolationContext === 'function' ? mgr.getIsolationContext() : undefined
    const tool = this.resolveTool(tab.toolId)
    return (await tool?.getUsageInfo?.(undefined, isolation)) ?? null
  }

  private _doRelease(tabId: string): void {
    this.unsubs.get(tabId)?.()
    this.unsubs.delete(tabId)
    this.locks.delete(tabId)
    this.onLockChanged?.(tabId, false)
  }
}
