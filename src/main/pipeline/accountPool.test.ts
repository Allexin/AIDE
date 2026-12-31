import { EventEmitter } from 'events'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { PtyManager } from '../pty/ptyManager'
import { resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'
import { normalizePathForCompare } from '../platform'

interface NodeSqliteStatement {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
  run(...params: unknown[]): { changes: number; lastInsertRowid?: number | bigint }
}

interface NodeSqliteDb {
  exec(sql: string): void
  prepare(sql: string): NodeSqliteStatement
  close(): void
}

function createNodeSqliteShim(): new (dbPath: string, opts?: { readonly?: boolean }) => unknown {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDb
  }
  return class BetterSqlite3Shim {
    private readonly db: NodeSqliteDb
    constructor(dbPath: string, opts?: { readonly?: boolean }) {
      this.db = new DatabaseSync(dbPath, { readOnly: Boolean(opts?.readonly) })
    }
    pragma(sql: string): void {
      this.db.exec(`PRAGMA ${sql}`)
    }
    exec(sql: string): void {
      this.db.exec(sql)
    }
    prepare(sql: string): NodeSqliteStatement {
      return this.db.prepare(sql)
    }
    transaction<T>(fn: () => T): () => T {
      return () => {
        this.db.exec('BEGIN')
        try {
          const result = fn()
          this.db.exec('COMMIT')
          return result
        } catch (err) {
          this.db.exec('ROLLBACK')
          throw err
        }
      }
    }
    close(): void {
      this.db.close()
    }
  }
}

const BETTER_SQLITE3_RESOLVED = require.resolve('better-sqlite3')
const ORIG_BETTER_SQLITE3_CACHE = require.cache[BETTER_SQLITE3_RESOLVED]

interface ToolScopeState {
  login: string | null
  credentials: Record<string, unknown> | null
}

function scopeKeyOf(isolation?: ProjectIsolationContext | null): string {
  if (!isolation?.isolated) return 'global'
  return `project:${normalizePathForCompare(isolation.projectPath)}`
}

const hoisted = vi.hoisted(() => ({
  userDataDir: '',
  codexNoDaemon: false,
  toolState: new Map<string, ToolScopeState>(),
  importHook: null as null | ((scopeKey: string, credentials: Record<string, unknown>) => Promise<void>),
  logEvents: [] as Array<{ kind: string; data?: Record<string, unknown>; level?: string }>
}))

function toolStateFor(isolation?: ProjectIsolationContext | null): ToolScopeState {
  const key = scopeKeyOf(isolation)
  let s = hoisted.toolState.get(key)
  if (!s) {
    s = { login: null, credentials: null }
    hoisted.toolState.set(key, s)
  }
  return s
}

vi.mock('electron', () => ({
  app: { getPath: () => hoisted.userDataDir },
  BrowserWindow: class {},
  dialog: { showMessageBox: vi.fn() }
}))

vi.mock('../config/appConfig', () => ({
  getAppConfig: () => ({
    privacy: { maskEmails: false },
    proxy: { enabled: false, url: '' }
  }),
  getToolConfig: () => ({ noDaemon: hoisted.codexNoDaemon })
}))

vi.mock('../diagnostics', () => ({
  logEvent: vi.fn((kind: string, data?: Record<string, unknown>, level?: string) => {
    hoisted.logEvents.push({ kind, data, level })
  })
}))

import { codexTool } from '../pty/cliTools/codex'
import { addLogObserver, initCliLogger } from '../pty/cliTools/cliLogger'

vi.mock('../pty/cliTools/registry', () => ({
  getToolById: (id: string) => ({
    id,
    name: id === 'claude-code' ? 'Claude Code' : id === 'codex' ? 'Codex' : id,
    hasAccountSystem: () => true,
    accountSwitchNeedsRestart:
      id === 'codex'
        ? (isolation?: ProjectIsolationContext) => codexTool.accountSwitchNeedsRestart!(isolation)
        : () => true,
    getLoginIdentifier: async (isolation?: ProjectIsolationContext) => toolStateFor(isolation).login,
    exportCredentials: async (isolation?: ProjectIsolationContext) => toolStateFor(isolation).credentials,
    importCredentials: async (credentials: Record<string, unknown>, isolation?: ProjectIsolationContext) => {
      const key = scopeKeyOf(isolation)
      if (hoisted.importHook) await hoisted.importHook(key, credentials)
      const s = toolStateFor(isolation)
      s.credentials = credentials
      s.login = String(credentials.login)
    }
  })
}))

beforeAll(() => {
  require.cache[BETTER_SQLITE3_RESOLVED] = {
    id: BETTER_SQLITE3_RESOLVED,
    filename: BETTER_SQLITE3_RESOLVED,
    loaded: true,
    exports: createNodeSqliteShim()
  } as unknown as NodeModule
})

afterAll(() => {
  if (ORIG_BETTER_SQLITE3_CACHE) {
    require.cache[BETTER_SQLITE3_RESOLVED] = ORIG_BETTER_SQLITE3_CACHE
  } else {
    delete require.cache[BETTER_SQLITE3_RESOLVED]
  }
})

import { AccountPool, choosePoolAccount, poolHandles } from './accountPool'
import {
  closeAllAccountStorages,
  getActiveAccount,
  initAccountStorage,
  listAccountInfos,
  saveAccount,
  setAccountInPool,
  setActiveAccount,
  type CliAccountInfo
} from '../config/accountStorage'
import { ptyRegistry } from '../pty/registry'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function registerFakeWindow(isolationCtx: ProjectIsolationContext): {
  win: BrowserWindow
  mgr: PtyManager
  sentChannels: string[]
  sentLogs: Array<{ channel: string; message: string }>
  restartedClis: string[]
} {
  const sentChannels: string[] = []
  const sentLogs: Array<{ channel: string; message: string }> = []
  const restartedClis: string[] = []
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: vi.fn((channel: string, payload?: unknown) => {
        if (channel === 'cli:log') {
          sentLogs.push(payload as { channel: string; message: string })
        } else {
          sentChannels.push(channel)
        }
      })
    }
  } as unknown as BrowserWindow
  const mgr = {
    isIsolated: () => isolationCtx.isolated,
    getProjectPath: () => isolationCtx.projectPath,
    getIsolationContext: () => isolationCtx,
    restartToolTabs: vi.fn(async (cli: string) => {
      restartedClis.push(cli)
      return []
    })
  } as unknown as PtyManager
  ptyRegistry.set(win, mgr)
  return { win, mgr, sentChannels, sentLogs, restartedClis }
}

function createFakeManager() {
  const emitter = new EventEmitter()
  const resumed: Array<{ projectPath: string; runId: string }> = []
  const announced: Array<{ projectPath: string; type: string; data: Record<string, unknown>; runId: string }> = []
  const limitResumes: Array<{ projectPath: string; until: string; runId: string }> = []
  const manager = Object.assign(emitter, {
    resume: vi.fn((projectPath: string, runId: string) => {
      resumed.push({ projectPath, runId })
    }),
    announce: vi.fn((projectPath: string, type: string, data: Record<string, unknown>, runId: string) => {
      announced.push({ projectPath, type, data, runId })
    }),
    setLimitResume: vi.fn((projectPath: string, until: string, _summary: string, runId: string) => {
      limitResumes.push({ projectPath, until, runId })
    })
  })
  return { manager, resumed, announced, limitResumes }
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const account = (id: string, extra: Partial<CliAccountInfo> = {}): CliAccountInfo => ({
  id, name: id.toUpperCase(), identifier: `${id}@example.com`, savedAt: '2026-10-01T00:00:00Z',
  inPool: true, exhausted: false, exhaustedUntil: null, ...extra
})
const soon = new Date(Date.now() + 3_600_000).toISOString()
const later = new Date(Date.now() + 7_200_000).toISOString()

beforeEach(() => {
  closeAllAccountStorages()
  ptyRegistry.clear()
  hoisted.toolState.clear()
  hoisted.importHook = null
  hoisted.codexNoDaemon = false
  hoisted.logEvents.length = 0
  hoisted.userDataDir = makeTempDir('aide-pool-global-')
  initAccountStorage()
  initCliLogger(() => ptyRegistry.keys())
})

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
  initCliLogger(() => [])
  ptyRegistry.clear()
  closeAllAccountStorages()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('choosePoolAccount', () => {
  it('does nothing without checked accounts', () => {
    expect(choosePoolAccount([account('a', { inPool: false })], 'a')).toBeNull()
  })

  it('takes the next available checked account in list order', () => {
    const accounts = [account('a', { exhausted: true }), account('b', { exhausted: true, exhaustedUntil: soon }), account('c'), account('d')]
    expect(choosePoolAccount(accounts, 'a')).toEqual({ load: accounts[2], waitUntil: null })
  })

  it('leaves an unchecked active account for a checked one', () => {
    const accounts = [account('a', { inPool: false, exhausted: true }), account('b')]
    expect(choosePoolAccount(accounts, 'a')?.load?.id).toBe('b')
  })

  it('cannot switch when the only checked account is the active one', () => {
    expect(choosePoolAccount([account('a', { exhausted: true })], 'a')).toBeNull()
    expect(choosePoolAccount([account('a', { exhausted: true, exhaustedUntil: soon })], 'a')).toEqual({ load: null, waitUntil: soon })
  })

  it('when every checked account is exhausted, sets the one that resets soonest', () => {
    const accounts = [account('a', { exhausted: true, exhaustedUntil: later }), account('b', { exhausted: true, exhaustedUntil: soon }), account('c', { exhausted: true })]
    expect(choosePoolAccount(accounts, 'a')).toEqual({ load: accounts[1], waitUntil: soon })
  })

  it('stays on the active account when it resets soonest, checked or not', () => {
    const accounts = [account('a', { inPool: false, exhausted: true, exhaustedUntil: soon }), account('b', { exhausted: true, exhaustedUntil: later })]
    expect(choosePoolAccount(accounts, 'a')).toEqual({ load: null, waitUntil: soon })
  })

  it('gives up when no exhausted account says when it resets', () => {
    expect(choosePoolAccount([account('a', { exhausted: true }), account('b', { exhausted: true })], 'a')).toBeNull()
  })
})

describe('scoped poolHandles and AccountPool boundaries', () => {
  it('checks poolHandles strictly against the project scope', () => {
    const stdCtx = resolveProjectIsolationContext(makeTempDir('aide-pool-std-'), { isolated: false })
    const isoA = resolveProjectIsolationContext(makeTempDir('aide-pool-iso-a-'), { isolated: true })
    const isoB = resolveProjectIsolationContext(makeTempDir('aide-pool-iso-b-'), { isolated: true })

    const g1 = saveAccount('claude-code', 'G1', 'g1@example.com', { login: 'g1@example.com' })
    setAccountInPool('claude-code', g1.id, true)

    const a1 = saveAccount('claude-code', 'A1', 'a1@example.com', { login: 'a1@example.com' }, isoA)
    setAccountInPool('claude-code', a1.id, true, isoA)

    expect(poolHandles('claude-code')).toBe(true)
    expect(poolHandles('claude-code', stdCtx)).toBe(true)
    expect(poolHandles('claude-code', isoA)).toBe(true)
    // isoB has no pool accounts of its own and must NOT inherit global pool accounts
    expect(poolHandles('claude-code', isoB)).toBe(false)
  })

  it('rotates isolated project accounts in isolation and scopes logs, diagnostics, notifications, and restarts', async () => {
    const stdCtx = resolveProjectIsolationContext(makeTempDir('aide-pool-std-'), { isolated: false })
    const isoA = resolveProjectIsolationContext(makeTempDir('aide-pool-iso-a-'), { isolated: true })
    const isoB = resolveProjectIsolationContext(makeTempDir('aide-pool-iso-b-'), { isolated: true })

    const stdWin = registerFakeWindow(stdCtx)
    const isoAWin = registerFakeWindow(isoA)
    const isoBWin = registerFakeWindow(isoB)

    const remoteLogLines: Array<{ channel: string; message: string }> = []
    cleanups.push(addLogObserver((channel, message) => {
      remoteLogLines.push({ channel, message })
    }))

    // Global pool accounts
    const g1 = saveAccount('claude-code', 'Global 1', 'g1@example.com', { login: 'g1@example.com', token: 'g1' })
    const g2 = saveAccount('claude-code', 'Global 2', 'g2@example.com', { login: 'g2@example.com', token: 'g2' })
    setAccountInPool('claude-code', g1.id, true)
    setAccountInPool('claude-code', g2.id, true)
    setActiveAccount('claude-code', g1.id)
    toolStateFor(null).login = 'g1@example.com'
    toolStateFor(null).credentials = { login: 'g1@example.com', token: 'g1' }

    // IsoA pool accounts (distinct names to prove zero cross-scope leaks)
    const a1 = saveAccount('claude-code', 'SecretClient-1', 'a1@example.com', { login: 'a1@example.com', token: 'a1' }, isoA)
    const a2 = saveAccount('claude-code', 'SecretClient-2', 'a2@example.com', { login: 'a2@example.com', token: 'a2' }, isoA)
    setAccountInPool('claude-code', a1.id, true, isoA)
    setAccountInPool('claude-code', a2.id, true, isoA)
    setActiveAccount('claude-code', a1.id, isoA)
    toolStateFor(isoA).login = 'a1@example.com'
    toolStateFor(isoA).credentials = { login: 'a1@example.com', token: 'a1' }

    // IsoB pool account
    const b1 = saveAccount('claude-code', 'IsoB 1', 'b1@example.com', { login: 'b1@example.com', token: 'b1' }, isoB)
    setAccountInPool('claude-code', b1.id, true, isoB)
    setActiveAccount('claude-code', b1.id, isoB)
    toolStateFor(isoB).login = 'b1@example.com'

    const { manager, resumed } = createFakeManager()
    cleanups.push(new AccountPool(manager as never).attach())

    // Trigger usage limit in isoA
    manager.emit('event', isoA.projectPath, 'run-iso-a', 'run_stopped', {
      reason: 'usage_limit',
      cli: 'claude-code',
      visitStartedAt: new Date(Date.now() + 1000).toISOString()
    }, 1)
    await vi.waitFor(() => {
      expect(resumed).toEqual([{ projectPath: isoA.projectPath, runId: 'run-iso-a' }])
    })

    // IsoA rotated from a1 -> a2, exhausted a1, notified, logged, & restarted ONLY isoA
    expect(getActiveAccount('claude-code', isoA)).toBe(a2.id)
    expect(listAccountInfos('claude-code', Date.now(), isoA).find((a) => a.id === a1.id)?.exhausted).toBe(true)
    expect(toolStateFor(isoA).login).toBe('a2@example.com')
    expect(isoAWin.sentChannels).toEqual(['accounts:changed'])
    expect(isoAWin.restartedClis).toEqual(['claude-code'])
    expect(isoAWin.sentLogs).toHaveLength(1)
    expect(isoAWin.sentLogs[0].channel).toBe('Accounts')
    expect(isoAWin.sentLogs[0].message).toContain('SecretClient-1')
    expect(isoAWin.sentLogs[0].message).toContain('SecretClient-2')

    // Zero cross-scope log, remote observer, or global diagnostics leaks
    expect(stdWin.sentLogs).toEqual([])
    expect(isoBWin.sentLogs).toEqual([])
    expect(remoteLogLines).toEqual([])
    const isoDiag = hoisted.logEvents.find((e) => e.kind === 'account-pool-switch' && e.data?.runId === 'run-iso-a')
    expect(isoDiag?.data).toMatchObject({
      cli: 'claude-code',
      runId: 'run-iso-a',
      isolated: true,
      from: '[redacted]',
      to: '[redacted]'
    })
    expect(JSON.stringify(hoisted.logEvents)).not.toContain('SecretClient')

    // Global and isoB storage/windows were completely untouched
    expect(getActiveAccount('claude-code')).toBe(g1.id)
    expect(listAccountInfos('claude-code').every((a) => !a.exhausted)).toBe(true)
    expect(toolStateFor(null).login).toBe('g1@example.com')
    expect(stdWin.sentChannels).toEqual([])
    expect(stdWin.restartedClis).toEqual([])
    expect(isoBWin.sentChannels).toEqual([])
    expect(isoBWin.restartedClis).toEqual([])
    expect(getActiveAccount('claude-code', isoB)).toBe(b1.id)

    // Now trigger usage limit in global/standard project
    manager.emit('event', stdCtx.projectPath, 'run-std', 'run_stopped', {
      reason: 'usage_limit',
      cli: 'claude-code',
      visitStartedAt: new Date(Date.now() + 2000).toISOString()
    }, 2)
    await vi.waitFor(() => {
      expect(stdWin.restartedClis).toEqual(['claude-code'])
    })

    // Global rotated g1 -> g2, logged to standard windows + global observers, recorded normal diagnostics, and notified/restarted ONLY standard window
    expect(getActiveAccount('claude-code')).toBe(g2.id)
    expect(listAccountInfos('claude-code').find((a) => a.id === g1.id)?.exhausted).toBe(true)
    expect(toolStateFor(null).login).toBe('g2@example.com')
    expect(stdWin.sentChannels).toEqual(['accounts:changed'])
    expect(stdWin.restartedClis).toEqual(['claude-code'])
    expect(stdWin.sentLogs).toHaveLength(1)
    expect(stdWin.sentLogs[0].channel).toBe('Accounts')
    expect(stdWin.sentLogs[0].message).toContain('Global 1')
    expect(stdWin.sentLogs[0].message).toContain('Global 2')
    expect(remoteLogLines.some((l) => l.channel === 'Accounts' && l.message.includes('Global 1'))).toBe(true)
    const stdDiag = hoisted.logEvents.find((e) => e.kind === 'account-pool-switch' && e.data?.runId === 'run-std')
    expect(stdDiag?.data).toMatchObject({ cli: 'claude-code', runId: 'run-std', from: 'Global 1', to: 'Global 2' })
    // Isolated windows got zero notifications, logs, or restarts from the global switch
    expect(isoAWin.sentChannels).toEqual(['accounts:changed'])
    expect(isoAWin.restartedClis).toEqual(['claude-code'])
    expect(isoAWin.sentLogs).toHaveLength(1)
    expect(isoAWin.sentLogs[0].message).not.toContain('Global')
    expect(isoBWin.sentChannels).toEqual([])
    expect(isoBWin.restartedClis).toEqual([])
    expect(isoBWin.sentLogs).toEqual([])
  })

  it('restarts isolated Codex tabs during pool rotation with default codex.noDaemon=false while skipping global Codex tab restart', async () => {
    hoisted.codexNoDaemon = false
    const stdCtx = resolveProjectIsolationContext(makeTempDir('aide-pool-codex-std-'), { isolated: false })
    const isoA = resolveProjectIsolationContext(makeTempDir('aide-pool-codex-iso-'), { isolated: true })

    const stdWin = registerFakeWindow(stdCtx)
    const isoAWin = registerFakeWindow(isoA)

    const g1 = saveAccount('codex', 'G1', 'g1@example.com', { login: 'g1@example.com' })
    const g2 = saveAccount('codex', 'G2', 'g2@example.com', { login: 'g2@example.com' })
    setAccountInPool('codex', g1.id, true)
    setAccountInPool('codex', g2.id, true)
    setActiveAccount('codex', g1.id)
    toolStateFor(null).login = 'g1@example.com'
    toolStateFor(null).credentials = { login: 'g1@example.com' }

    const a1 = saveAccount('codex', 'IsoA1', 'a1@example.com', { login: 'a1@example.com' }, isoA)
    const a2 = saveAccount('codex', 'IsoA2', 'a2@example.com', { login: 'a2@example.com' }, isoA)
    setAccountInPool('codex', a1.id, true, isoA)
    setAccountInPool('codex', a2.id, true, isoA)
    setActiveAccount('codex', a1.id, isoA)
    toolStateFor(isoA).login = 'a1@example.com'
    toolStateFor(isoA).credentials = { login: 'a1@example.com' }

    const { manager, resumed } = createFakeManager()
    cleanups.push(new AccountPool(manager as never).attach())

    // Global Codex rotation: daemon handles reconnect when noDaemon=false -> no tab restart
    manager.emit('event', stdCtx.projectPath, 'run-codex-std', 'run_stopped', {
      reason: 'usage_limit',
      cli: 'codex',
      visitStartedAt: new Date(Date.now() + 1000).toISOString()
    }, 1)
    await vi.waitFor(() => {
      expect(resumed).toContainEqual({ projectPath: stdCtx.projectPath, runId: 'run-codex-std' })
    })
    expect(getActiveAccount('codex')).toBe(g2.id)
    expect(stdWin.sentChannels).toEqual(['accounts:changed'])
    expect(stdWin.restartedClis).toEqual([])

    // Isolated Codex rotation: isolated sessions force --no-daemon -> MUST restart isoA tabs
    manager.emit('event', isoA.projectPath, 'run-codex-iso', 'run_stopped', {
      reason: 'usage_limit',
      cli: 'codex',
      visitStartedAt: new Date(Date.now() + 2000).toISOString()
    }, 2)
    await vi.waitFor(() => {
      expect(resumed).toContainEqual({ projectPath: isoA.projectPath, runId: 'run-codex-iso' })
    })
    expect(getActiveAccount('codex', isoA)).toBe(a2.id)
    expect(isoAWin.sentChannels).toEqual(['accounts:changed'])
    expect(isoAWin.restartedClis).toEqual(['codex'])
    expect(stdWin.restartedClis).toEqual([])
  })

  it('queues by (scopeKey, cli) so different scopes run concurrently while same scope serializes without double-switching', async () => {
    const stdCtx = resolveProjectIsolationContext(makeTempDir('aide-pool-q-std-'), { isolated: false })
    const stdCtx2 = resolveProjectIsolationContext(makeTempDir('aide-pool-q-std2-'), { isolated: false })
    const isoA = resolveProjectIsolationContext(makeTempDir('aide-pool-q-iso-'), { isolated: true })

    registerFakeWindow(stdCtx)
    registerFakeWindow(stdCtx2)
    registerFakeWindow(isoA)

    const g1 = saveAccount('cursor-agent', 'G1', 'g1@example.com', { login: 'g1@example.com' })
    const g2 = saveAccount('cursor-agent', 'G2', 'g2@example.com', { login: 'g2@example.com' })
    const g3 = saveAccount('cursor-agent', 'G3', 'g3@example.com', { login: 'g3@example.com' })
    setAccountInPool('cursor-agent', g1.id, true)
    setAccountInPool('cursor-agent', g2.id, true)
    setAccountInPool('cursor-agent', g3.id, true)
    setActiveAccount('cursor-agent', g1.id)
    toolStateFor(null).login = 'g1@example.com'
    toolStateFor(null).credentials = { login: 'g1@example.com' }

    const a1 = saveAccount('cursor-agent', 'A1', 'a1@example.com', { login: 'a1@example.com' }, isoA)
    const a2 = saveAccount('cursor-agent', 'A2', 'a2@example.com', { login: 'a2@example.com' }, isoA)
    setAccountInPool('cursor-agent', a1.id, true, isoA)
    setAccountInPool('cursor-agent', a2.id, true, isoA)
    setActiveAccount('cursor-agent', a1.id, isoA)
    toolStateFor(isoA).login = 'a1@example.com'
    toolStateFor(isoA).credentials = { login: 'a1@example.com' }

    // Block global import until released; isolated import must complete while global is still blocked
    let releaseGlobal!: () => void
    const globalBlocked = new Promise<void>((resolve) => { releaseGlobal = resolve })
    const completionOrder: string[] = []
    hoisted.importHook = async (scopeKey) => {
      if (scopeKey === 'global') await globalBlocked
      completionOrder.push(scopeKey)
    }

    const { manager, resumed } = createFakeManager()
    cleanups.push(new AccountPool(manager as never).attach())

    const visitStartedAt = new Date(Date.now() - 5000).toISOString()
    // Two standard projects hit limit concurrently on global queue + isolated project hits limit on its own queue
    manager.emit('event', stdCtx.projectPath, 'run-std-1', 'run_stopped', {
      reason: 'usage_limit',
      cli: 'cursor-agent',
      visitStartedAt
    }, 1)
    manager.emit('event', stdCtx2.projectPath, 'run-std-2', 'run_stopped', {
      reason: 'usage_limit',
      cli: 'cursor-agent',
      visitStartedAt
    }, 2)
    manager.emit('event', isoA.projectPath, 'run-iso-a', 'run_stopped', {
      reason: 'usage_limit',
      cli: 'cursor-agent',
      visitStartedAt
    }, 3)

    await vi.waitFor(() => {
      expect(resumed).toEqual([{ projectPath: isoA.projectPath, runId: 'run-iso-a' }])
    })
    await settled()
    // Isolated project completed even though global queue is still blocked!
    expect(completionOrder).toEqual([scopeKeyOf(isoA)])
    expect(getActiveAccount('cursor-agent', isoA)).toBe(a2.id)

    // Release global queue: run-std-1 switches g1 -> g2; run-std-2 sees switchedAt > visitStartedAt and resumes without switching to g3
    releaseGlobal()
    await vi.waitFor(() => {
      expect(resumed).toEqual([
        { projectPath: isoA.projectPath, runId: 'run-iso-a' },
        { projectPath: stdCtx.projectPath, runId: 'run-std-1' },
        { projectPath: stdCtx2.projectPath, runId: 'run-std-2' }
      ])
    })
    expect(completionOrder).toEqual([scopeKeyOf(isoA), 'global'])
    expect(getActiveAccount('cursor-agent')).toBe(g2.id)
  })
})
