import { EventEmitter } from 'events'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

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

const hoisted = vi.hoisted(() => ({
  userDataDir: ''
}))

vi.mock('electron', () => ({
  app: { getPath: () => hoisted.userDataDir }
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

import {
  accountScopeFromIsolation,
  accountScopeKey,
  clearAccountExhausted,
  clearSubscriptionUsageCache,
  closeAllAccountStorages,
  closeProjectAccountStorage,
  deleteAccount,
  getActiveAccount,
  getSubscriptionUsageCache,
  initAccountStorage,
  listAccountInfos,
  listAccounts,
  markAccountExhausted,
  moveAccount,
  registerAccountStorageShutdown,
  releaseSubscriptionUsageRefresh,
  saveAccount,
  setAccountInPool,
  setActiveAccount,
  setSubscriptionUsageCache,
  tryAcquireSubscriptionUsageRefresh,
  updateAccount
} from './accountStorage'
import { resolveProjectIsolationContext } from './projectIsolation'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  closeAllAccountStorages()
  hoisted.userDataDir = makeTempDir('aide-acct-global-')
})

afterEach(() => {
  closeAllAccountStorages()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('accountScopeFromIsolation and accountScopeKey', () => {
  it('maps omitted, null, and explicit isolated:false contexts to global scope', () => {
    const stdCtx = resolveProjectIsolationContext('/proj/std', { isolated: false })
    expect(accountScopeFromIsolation()).toBe('global')
    expect(accountScopeFromIsolation(null)).toBe('global')
    expect(accountScopeFromIsolation(stdCtx)).toBe('global')
    expect(accountScopeKey()).toBe('global')
    expect(accountScopeKey(null)).toBe('global')
    expect(accountScopeKey('global')).toBe('global')
    expect(accountScopeKey(stdCtx)).toBe('global')
  })

  it('maps isolated contexts to a normalized project scope key', () => {
    const pathA = process.platform === 'win32' ? 'E:\\Work\\Alpha\\' : '/work/Alpha/'
    const pathASlash = process.platform === 'win32' ? 'E:/Work/Alpha' : '/work/Alpha'
    const pathB = process.platform === 'win32' ? 'E:\\Work\\Beta' : '/work/Beta'
    const isoA = resolveProjectIsolationContext(pathA, { isolated: true })
    const isoASlash = resolveProjectIsolationContext(pathASlash, { isolated: true })
    const isoB = resolveProjectIsolationContext(pathB, { isolated: true })

    expect(accountScopeFromIsolation(isoA)).toBe(isoA)
    expect(accountScopeKey(isoA)).toBe(accountScopeKey(isoASlash))
    expect(accountScopeKey(isoA)).not.toBe('global')
    expect(accountScopeKey(isoA)).not.toBe(accountScopeKey(isoB))
  })
})

describe('multi-scope accountStorage', () => {
  it('migrates legacy JSON files only for global scope and never for isolated project DBs', () => {
    const legacyAccounts = {
      'claude-code': [
        {
          id: 'legacy-1',
          name: 'Legacy User',
          identifier: 'legacy@example.com',
          savedAt: '2026-01-01T00:00:00.000Z',
          credentials: { token: 'legacy-secret' }
        }
      ]
    }
    const legacyActive = { 'claude-code': 'legacy-1' }
    writeFileSync(join(hoisted.userDataDir, 'aide-accounts.json'), JSON.stringify(legacyAccounts), 'utf8')
    writeFileSync(join(hoisted.userDataDir, 'aide-active-accounts.json'), JSON.stringify(legacyActive), 'utf8')

    // Isolated project opened BEFORE global init does not touch global legacy JSON
    const isoDir = makeTempDir('aide-acct-iso-')
    const isoCtx = resolveProjectIsolationContext(isoDir, { isolated: true })
    // Even if stray legacy JSON existed next to accountsDbPath, isolated scope must not import it
    const isoParent = dirname(isoCtx.accountsDbPath)
    const savedIso = saveAccount('claude-code', 'Iso One', 'iso@example.com', { token: 'iso-tok' }, isoCtx)
    expect(existsSync(isoCtx.accountsDbPath)).toBe(true)
    expect(listAccounts('claude-code', isoCtx).map((a) => a.id)).toEqual([savedIso.id])
    expect(existsSync(join(hoisted.userDataDir, 'aide-accounts.json'))).toBe(true)
    expect(existsSync(join(isoParent, 'aide-accounts.json.migrated.bak'))).toBe(false)

    // Initializing global storage migrates legacy JSON into global DB only
    initAccountStorage()
    expect(listAccounts('claude-code').map((a) => a.id)).toEqual(['legacy-1'])
    expect(getActiveAccount('claude-code')).toBe('legacy-1')
    expect(existsSync(join(hoisted.userDataDir, 'aide-accounts.json.migrated.bak'))).toBe(true)
    expect(existsSync(join(hoisted.userDataDir, 'aide-active-accounts.json.migrated.bak'))).toBe(true)
    // Isolated DB still only contains its own account
    expect(listAccounts('claude-code', isoCtx).map((a) => a.id)).toEqual([savedIso.id])
    expect(getActiveAccount('claude-code', isoCtx)).toBeNull()
  })

  it('isolates all 16 storage operations across global, standard (isolated:false), and multiple isolated projects', () => {
    initAccountStorage()
    const stdCtx = resolveProjectIsolationContext(makeTempDir('aide-acct-std-'), { isolated: false })
    const isoA = resolveProjectIsolationContext(makeTempDir('aide-acct-iso-a-'), { isolated: true })
    const isoB = resolveProjectIsolationContext(makeTempDir('aide-acct-iso-b-'), { isolated: true })

    // Standard context with isolated:false reads/writes global storage
    const g1 = saveAccount('codex', 'Global 1', 'g1@example.com', { token: 'g1' })
    const g2 = saveAccount('codex', 'Global 2', 'g2@example.com', { token: 'g2' }, stdCtx)
    setActiveAccount('codex', g1.id, stdCtx)
    expect(getActiveAccount('codex')).toBe(g1.id)
    expect(listAccounts('codex', stdCtx).map((a) => a.id)).toEqual([g1.id, g2.id])

    // Isolated project A lazily creates its own DB and stays independent from global and B
    const a1 = saveAccount('codex', 'IsoA 1', 'a1@example.com', { token: 'a1' }, isoA)
    const a2 = saveAccount('codex', 'IsoA 2', 'a2@example.com', { token: 'a2' }, isoA)
    setActiveAccount('codex', a1.id, isoA)

    const b1 = saveAccount('codex', 'IsoB 1', 'b1@example.com', { token: 'b1' }, isoB)
    setActiveAccount('codex', b1.id, isoB)

    expect(getActiveAccount('codex')).toBe(g1.id)
    expect(getActiveAccount('codex', isoA)).toBe(a1.id)
    expect(getActiveAccount('codex', isoB)).toBe(b1.id)

    expect(listAccounts('codex').map((a) => a.identifier)).toEqual(['g1@example.com', 'g2@example.com'])
    expect(listAccounts('codex', isoA).map((a) => a.identifier)).toEqual(['a1@example.com', 'a2@example.com'])
    expect(listAccounts('codex', isoB).map((a) => a.identifier)).toEqual(['b1@example.com'])

    // Pool membership, ordering, and exhaustion are scoped
    const now = 1_700_000_000_000
    setAccountInPool('codex', a1.id, true, isoA)
    setAccountInPool('codex', a2.id, true, isoA)
    moveAccount('codex', a2.id, -1, isoA)
    expect(listAccountInfos('codex', now, isoA).map((a) => a.id)).toEqual([a2.id, a1.id])
    expect(listAccountInfos('codex', now).every((a) => !a.inPool)).toBe(true)

    markAccountExhausted('codex', a1.id, now + 60_000, now, isoA)
    expect(listAccountInfos('codex', now, isoA).find((a) => a.id === a1.id)?.exhausted).toBe(true)
    clearAccountExhausted('codex', a1.id, isoA)
    expect(listAccountInfos('codex', now, isoA).find((a) => a.id === a1.id)?.exhausted).toBe(false)

    // Update revision and delete are scoped
    const updatedA1 = updateAccount('codex', a1.id, 'a1-new@example.com', { token: 'a1-v2' }, 0, isoA)
    expect(updatedA1?.identifier).toBe('a1-new@example.com')
    expect(updateAccount('codex', a1.id, 'stale@example.com', { token: 'stale' }, 0, isoA)).toBeNull()
    expect(listAccounts('codex').find((a) => a.id === g1.id)?.identifier).toBe('g1@example.com')

    // Subscription usage cache and refresh leases are scoped
    setSubscriptionUsageCache('codex', a1.id, { pct: 40 }, now, 'iso-a', isoA)
    setSubscriptionUsageCache('codex', g1.id, { pct: 90 }, now, 'global')
    expect(getSubscriptionUsageCache('codex', a1.id, isoA)).toEqual({
      payload: { pct: 40 },
      fetchedAtMs: now,
      source: 'iso-a'
    })
    expect(getSubscriptionUsageCache('codex', a1.id)).toBeNull()
    expect(getSubscriptionUsageCache('codex', g1.id, isoA)).toBeNull()
    clearSubscriptionUsageCache('codex', a1.id, isoA)
    expect(getSubscriptionUsageCache('codex', a1.id, isoA)).toBeNull()
    expect(getSubscriptionUsageCache('codex', g1.id)?.payload).toEqual({ pct: 90 })

    expect(tryAcquireSubscriptionUsageRefresh('codex', a1.id, 'owner-1', now, 10_000, isoA)).toBe(true)
    expect(tryAcquireSubscriptionUsageRefresh('codex', a1.id, 'owner-2', now + 1000, 10_000, isoA)).toBe(false)
    releaseSubscriptionUsageRefresh('codex', a1.id, 'owner-1', isoA)
    expect(tryAcquireSubscriptionUsageRefresh('codex', a1.id, 'owner-2', now + 1000, 10_000, isoA)).toBe(true)

    // Deleting in isoA does not affect global or isoB
    deleteAccount('codex', a1.id, isoA)
    expect(listAccounts('codex', isoA).map((a) => a.id)).toEqual([a2.id])
    expect(getActiveAccount('codex', isoA)).toBeNull()
    expect(getActiveAccount('codex')).toBe(g1.id)
    expect(getActiveAccount('codex', isoB)).toBe(b1.id)
  })

  it('closes a project DB handle via closeProjectAccountStorage without affecting global or other projects and reopens lazily', () => {
    initAccountStorage()
    const isoADir = makeTempDir('aide-acct-close-a-')
    const isoBDir = makeTempDir('aide-acct-close-b-')
    const isoA = resolveProjectIsolationContext(isoADir, { isolated: true })
    const isoB = resolveProjectIsolationContext(isoBDir, { isolated: true })

    const g1 = saveAccount('claude-code', 'Global', 'g@example.com', { token: 'g' })
    const a1 = saveAccount('claude-code', 'IsoA', 'a@example.com', { token: 'a' }, isoA)
    const b1 = saveAccount('claude-code', 'IsoB', 'b@example.com', { token: 'b' }, isoB)

    // Close isoA using a differently formatted path (trailing slash) to verify normalization
    closeProjectAccountStorage(`${isoADir}/`)
    // Closing again is a safe no-op
    closeProjectAccountStorage(isoADir)

    // Global and isoB remain open and unaffected
    expect(listAccounts('claude-code').map((a) => a.id)).toEqual([g1.id])
    expect(listAccounts('claude-code', isoB).map((a) => a.id)).toEqual([b1.id])

    // Handle for isoA is released so the DB file can be removed on Windows
    rmSync(isoA.accountsDbPath, { force: true })
    expect(existsSync(isoA.accountsDbPath)).toBe(false)

    // Subsequent isolated access lazily recreates the DB cleanly
    expect(listAccounts('claude-code', isoA)).toEqual([])
    const a2 = saveAccount('claude-code', 'IsoA Fresh', 'a2@example.com', { token: 'a2' }, isoA)
    expect(a2.id).not.toBe(a1.id)
    expect(listAccounts('claude-code', isoA).map((a) => a.id)).toEqual([a2.id])
  })

  it('closeAllAccountStorages closes global and isolated handles', () => {
    initAccountStorage()
    const isoA = resolveProjectIsolationContext(makeTempDir('aide-acct-close-all-'), { isolated: true })
    saveAccount('claude-code', 'Global', 'g@example.com', { token: 'g' })
    saveAccount('claude-code', 'IsoA', 'a@example.com', { token: 'a' }, isoA)

    closeAllAccountStorages()

    // Global requires initAccountStorage() again
    expect(() => listAccounts('claude-code')).toThrow('Account storage is not initialized')
    // Isolated DB lazily reopens and retains persisted data
    expect(listAccounts('claude-code', isoA).map((a) => a.name)).toEqual(['IsoA'])
  })

  it('registerAccountStorageShutdown keeps global and isolated storage open on cancelled Exit (before-quit) and closes on will-quit', () => {
    initAccountStorage()
    const isoDir = makeTempDir('aide-acct-quit-')
    const isoCtx = resolveProjectIsolationContext(isoDir, { isolated: true })
    const g1 = saveAccount('claude-code', 'Global', 'g@example.com', { token: 'g' })
    const a1 = saveAccount('claude-code', 'Iso', 'a@example.com', { token: 'a' }, isoCtx)

    const lifecycle = new EventEmitter()
    registerAccountStorageShutdown(lifecycle)

    // Cancelled Exit emits before-quit, then the window close prompt aborts quit (will-quit never fires)
    lifecycle.emit('before-quit')
    expect(listAccounts('claude-code').map((a) => a.id)).toEqual([g1.id])
    expect(listAccounts('claude-code', isoCtx).map((a) => a.id)).toEqual([a1.id])
    const g2 = saveAccount('claude-code', 'Global After Cancel', 'g2@example.com', { token: 'g2' })
    expect(listAccounts('claude-code').map((a) => a.id)).toEqual([g1.id, g2.id])

    // Final non-cancellable shutdown emits will-quit and releases all DB handles
    lifecycle.emit('will-quit')
    expect(() => listAccounts('claude-code')).toThrow('Account storage is not initialized')
    rmSync(isoCtx.accountsDbPath, { force: true })
    expect(existsSync(isoCtx.accountsDbPath)).toBe(false)
  })
})
