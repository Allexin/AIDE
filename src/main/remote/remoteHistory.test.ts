import { EventEmitter } from 'events'
import type http from 'http'
import { tmpdir } from 'os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { WebSocket } from 'ws'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import type { CliTool, HistoryEntry } from '../pty/cliTools/types'
import type { PtyManager } from '../pty/ptyManager'

const hoisted = vi.hoisted(() => ({
  tools: new Map<string, CliTool>(),
  windowIsolation: new Map<BrowserWindow, ProjectIsolationContext>()
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: class {}
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

vi.mock('../windows/editor', () => ({
  getWindowIsolationContext: (win: BrowserWindow) => hoisted.windowIsolation.get(win) ?? null
}))

vi.mock('../pty/cliTools/registry', () => ({
  assertToolAllowedInProject: () => ({ allowed: true }),
  getRegisteredTools: () => [...hoisted.tools.values()],
  getToolById: (id: string) => hoisted.tools.get(id),
  orderToolsWithDefault: (tools: CliTool[]) => tools
}))

vi.mock('./auth', () => ({
  loadOrGeneratePin: () => '1234',
  regeneratePin: () => '1234',
  validatePin: () => true
}))

import { RemoteServer } from './index'

function makeWindow(): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: { send: vi.fn() }
  } as unknown as BrowserWindow
}

function makeFakeWs(): {
  ws: EventEmitter & { readyState: number; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }
  sentMessages: () => Array<Record<string, unknown>>
} {
  const sent: Array<Record<string, unknown>> = []
  const ws = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send: vi.fn((raw: string) => {
      sent.push(JSON.parse(raw) as Record<string, unknown>)
    }),
    close: vi.fn()
  })
  return { ws, sentMessages: () => sent }
}

beforeEach(() => {
  hoisted.tools.clear()
  hoisted.windowIsolation.clear()
})

describe('RemoteServer history isolation threading', () => {
  it('passes getProjectIsolation(projectPath) to tool.getSessionHistory in getHistoryPage for isolated and Standard projects', async () => {
    const isoPath = '/projects/remote-iso'
    const stdPath = '/projects/remote-std'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(stdPath, { isolated: false })

    const isoWin = makeWindow()
    const stdWin = makeWindow()
    hoisted.windowIsolation.set(isoWin, isoCtx)
    hoisted.windowIsolation.set(stdWin, stdCtx)

    const getSessionHistory = vi.fn(
      async (_projectPath: string, sessionId: string, isolation?: ProjectIsolationContext): Promise<HistoryEntry[]> => [
        {
          role: 'assistant',
          blocks: [{ type: 'text', text: `${sessionId}:${isolation?.isolated ? 'isolated' : 'standard'}` }]
        }
      ]
    )
    hoisted.tools.set('claude-code', {
      id: 'claude-code',
      name: 'Claude Code',
      getSessionHistory
    } as unknown as CliTool)

    const ptyRegistry = new Map<BrowserWindow, PtyManager>([
      [
        isoWin,
        {
          getTabs: () => [
            { tabId: 'tab-iso', sessionId: 'sess-iso', toolId: 'claude-code', toolName: 'Claude Code', title: 'Iso' }
          ]
        } as unknown as PtyManager
      ],
      [
        stdWin,
        {
          getTabs: () => [
            { tabId: 'tab-std', sessionId: 'sess-std', toolId: 'claude-code', toolName: 'Claude Code', title: 'Std' }
          ]
        } as unknown as PtyManager
      ]
    ])
    const openProjects = new Map<string, BrowserWindow>([
      [isoPath, isoWin],
      [stdPath, stdWin]
    ])

    const server = new RemoteServer(ptyRegistry, openProjects)
    const getHistoryPage = (server as unknown as {
      getHistoryPage: (
        projectPath: string,
        tabId: string,
        before: number | null,
        limit: number
      ) => Promise<{ entries: HistoryEntry[]; available: boolean; total: number }>
    }).getHistoryPage.bind(server)

    const isoPage = await getHistoryPage(isoPath, 'tab-iso', null, 20)
    expect(getSessionHistory).toHaveBeenCalledWith(isoPath, 'sess-iso', isoCtx)
    expect(isoPage.available).toBe(true)
    expect(isoPage.entries).toEqual([
      { role: 'assistant', blocks: [{ type: 'text', text: 'sess-iso:isolated' }] }
    ])

    const stdPage = await getHistoryPage(stdPath, 'tab-std', null, 20)
    expect(getSessionHistory).toHaveBeenCalledWith(stdPath, 'sess-std', stdCtx)
    expect(stdPage.available).toBe(true)
    expect(stdPage.entries).toEqual([
      { role: 'assistant', blocks: [{ type: 'text', text: 'sess-std:standard' }] }
    ])
  })

  it('passes getProjectIsolation(projectPath) to tool.subscribeToSessionHistory on history-subscribe for isolated and Standard projects', () => {
    const isoPath = '/projects/ws-iso'
    const stdPath = '/projects/ws-std'
    const isoCtx = resolveProjectIsolationContext(isoPath, { isolated: true })

    const isoWin = makeWindow()
    const stdWin = makeWindow()
    hoisted.windowIsolation.set(isoWin, isoCtx)
    // Intentionally omit stdWin from windowIsolation to verify Standard fallback via resolveProjectIsolationContext

    const callbacks = new Map<string, (entry: HistoryEntry) => void>()
    const cleanups: Array<ReturnType<typeof vi.fn>> = []
    const subscribeToSessionHistory = vi.fn(
      (
        _projectPath: string,
        sessionId: string,
        onEntry: (entry: HistoryEntry) => void,
        _isolation?: ProjectIsolationContext
      ) => {
        callbacks.set(sessionId, onEntry)
        const cleanup = vi.fn()
        cleanups.push(cleanup)
        return cleanup
      }
    )

    hoisted.tools.set('open-code', {
      id: 'open-code',
      name: 'OpenCode',
      subscribeToSessionHistory
    } as unknown as CliTool)

    const ptyRegistry = new Map<BrowserWindow, PtyManager>([
      [
        isoWin,
        {
          getTabs: () => [
            { tabId: 'tab-iso', sessionId: 'sess-ws-iso', toolId: 'open-code', toolName: 'OpenCode', title: 'Iso' }
          ]
        } as unknown as PtyManager
      ],
      [
        stdWin,
        {
          getTabs: () => [
            { tabId: 'tab-std', sessionId: 'sess-ws-std', toolId: 'open-code', toolName: 'OpenCode', title: 'Std' }
          ]
        } as unknown as PtyManager
      ]
    ])
    const openProjects = new Map<string, BrowserWindow>([
      [isoPath, isoWin],
      [stdPath, stdWin]
    ])

    const server = new RemoteServer(ptyRegistry, openProjects)
    const handleConnection = (server as unknown as {
      handleConnection: (ws: WebSocket, req: http.IncomingMessage) => void
    }).handleConnection.bind(server)

    // 1. Isolated project WS subscription
    const isoClient = makeFakeWs()
    handleConnection(
      isoClient.ws as unknown as WebSocket,
      { url: `/ws?project=${encodeURIComponent(isoPath)}`, socket: { remoteAddress: '127.0.0.1' } } as unknown as http.IncomingMessage
    )
    isoClient.ws.emit('message', Buffer.from(JSON.stringify({ type: 'auth', token: '1234' })))
    isoClient.ws.emit('message', Buffer.from(JSON.stringify({ type: 'history-subscribe', tabId: 'tab-iso' })))

    expect(subscribeToSessionHistory).toHaveBeenLastCalledWith(
      isoPath,
      'sess-ws-iso',
      expect.any(Function),
      isoCtx
    )
    const isoEntry: HistoryEntry = { role: 'assistant', blocks: [{ type: 'text', text: 'streamed iso' }] }
    callbacks.get('sess-ws-iso')?.(isoEntry)
    expect(isoClient.sentMessages()).toContainEqual({
      type: 'history-subscribed',
      tabId: 'tab-iso',
      available: true
    })
    expect(isoClient.sentMessages()).toContainEqual({
      type: 'history-entry',
      tabId: 'tab-iso',
      entry: isoEntry
    })
    isoClient.ws.emit('message', Buffer.from(JSON.stringify({ type: 'history-unsubscribe' })))
    expect(cleanups[0]).toHaveBeenCalledTimes(1)

    // 2. Standard project WS subscription (fallback to resolveProjectIsolationContext with isolated:false)
    const stdClient = makeFakeWs()
    handleConnection(
      stdClient.ws as unknown as WebSocket,
      { url: `/ws?project=${encodeURIComponent(stdPath)}`, socket: { remoteAddress: '127.0.0.1' } } as unknown as http.IncomingMessage
    )
    stdClient.ws.emit('message', Buffer.from(JSON.stringify({ type: 'auth', token: '1234' })))
    stdClient.ws.emit('message', Buffer.from(JSON.stringify({ type: 'history-subscribe', tabId: 'tab-std' })))

    const stdCall = subscribeToSessionHistory.mock.calls[1]
    expect(stdCall[0]).toBe(stdPath)
    expect(stdCall[1]).toBe('sess-ws-std')
    expect(stdCall[3]).toMatchObject({ isolated: false, projectPath: stdPath })
    expect(stdClient.sentMessages()).toContainEqual({
      type: 'history-subscribed',
      tabId: 'tab-std',
      available: true
    })
  })
})
