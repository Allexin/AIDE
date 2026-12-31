import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'
import { normalizePathForCompare } from '../platform'

interface Stored {
  id: string
  name: string
  identifier: string
  savedAt: string
  credentials: Record<string, unknown>
  revision: number
}

interface ScopeState {
  accounts: Stored[]
  active: string | null
  login: string | null
  credentials: Record<string, unknown> | null
  clearedExhausted: string[]
}

function scopeKeyOf(scope?: 'global' | ProjectIsolationContext | null): string {
  if (!scope || scope === 'global' || !scope.isolated) return 'global'
  return `project:${normalizePathForCompare(scope.projectPath)}`
}

const store = vi.hoisted(() => ({
  scopes: new Map<string, ScopeState>(),
  imported: [] as Array<{ scopeKey: string; credentials: Record<string, unknown> }>,
  importIsolations: [] as unknown[],
  exportIsolations: [] as unknown[],
  loginIsolations: [] as unknown[]
}))

function stateFor(scope?: 'global' | ProjectIsolationContext | null): ScopeState {
  const key = scopeKeyOf(scope)
  let state = store.scopes.get(key)
  if (!state) {
    state = { accounts: [], active: null, login: null, credentials: null, clearedExhausted: [] }
    store.scopes.set(key, state)
  }
  return state
}

vi.mock('../config/accountStorage', () => ({
  accountScopeFromIsolation: (isolation?: ProjectIsolationContext | null) =>
    isolation?.isolated ? isolation : 'global',
  accountScopeKey: (scope?: 'global' | ProjectIsolationContext | null) => scopeKeyOf(scope),
  listAccounts: (_tool: string, scope?: 'global' | ProjectIsolationContext) => stateFor(scope).accounts,
  getActiveAccount: (_tool: string, scope?: 'global' | ProjectIsolationContext) => stateFor(scope).active,
  setActiveAccount: (_tool: string, id: string | null, scope?: 'global' | ProjectIsolationContext) => {
    stateFor(scope).active = id
  },
  updateAccount: (
    _tool: string,
    id: string,
    identifier: string,
    credentials: Record<string, unknown>,
    _expectedRevision: number,
    scope?: 'global' | ProjectIsolationContext
  ) => {
    const account = stateFor(scope).accounts.find((a) => a.id === id)!
    account.identifier = identifier
    account.credentials = credentials
    account.revision++
    return null
  },
  clearAccountExhausted: (_tool: string, id: string, scope?: 'global' | ProjectIsolationContext) => {
    stateFor(scope).clearedExhausted.push(id)
  }
}))

vi.mock('../pty/cliTools/registry', () => ({
  getToolById: () => ({
    getLoginIdentifier: async (isolation?: ProjectIsolationContext) => {
      store.loginIsolations.push(isolation)
      return stateFor(isolation).login
    },
    exportCredentials: async (isolation?: ProjectIsolationContext) => {
      store.exportIsolations.push(isolation)
      return stateFor(isolation).credentials
    },
    importCredentials: async (credentials: Record<string, unknown>, isolation?: ProjectIsolationContext) => {
      const key = scopeKeyOf(isolation)
      store.imported.push({ scopeKey: key, credentials })
      store.importIsolations.push(isolation)
      const s = stateFor(isolation)
      s.credentials = credentials
      s.login = String(credentials.login)
    }
  })
}))

import {
  accountLoadedByUser,
  currentAccount,
  lastAccountSwitch,
  loadSavedAccount,
  saveActiveCredentials
} from './accountSwitch'

const account = (id: string): Stored => ({
  id, name: id.toUpperCase(), identifier: `${id}@example.com`, savedAt: '2026-10-01T00:00:00Z',
  credentials: { login: `${id}@example.com`, token: `${id}-saved` }, revision: 0
})

beforeEach(() => {
  store.scopes.clear()
  stateFor('global').accounts = [account('a'), account('b')]
  store.imported = []
  store.importIsolations = []
  store.exportIsolations = []
  store.loginIsolations = []
})

describe('account switching without a user', () => {
  it('finds the account the CLI is logged in to, not the stale recorded one', async () => {
    stateFor('global').active = 'b'
    stateFor('global').login = 'a@example.com'
    expect(await currentAccount('codex')).toBe('a')
    expect(stateFor('global').active).toBe('a')
  })

  it('knows no account when the CLI is logged in to one that is not saved', async () => {
    stateFor('global').active = 'b'
    stateFor('global').login = 'c@example.com'
    expect(await currentAccount('codex')).toBeNull()
  })

  it('keeps the recorded account when the login is unknown', async () => {
    stateFor('global').active = 'b'
    stateFor('global').login = null
    expect(await currentAccount('codex')).toBe('b')
  })

  it('saves the rotated credentials of the account logged in to before loading another', async () => {
    stateFor('global').active = 'a'
    stateFor('global').login = 'a@example.com'
    stateFor('global').credentials = { login: 'a@example.com', token: 'a-rotated' }
    expect(await loadSavedAccount('codex', 'b')).toBe(true)
    expect(stateFor('global').accounts[0].credentials.token).toBe('a-rotated')
    expect(store.imported).toEqual([{ scopeKey: 'global', credentials: { login: 'b@example.com', token: 'b-saved' } }])
    expect(stateFor('global').active).toBe('b')
  })

  it('does not overwrite the recorded account with another login', async () => {
    stateFor('global').active = 'b'
    stateFor('global').login = 'a@example.com'
    stateFor('global').credentials = { login: 'a@example.com', token: 'a-rotated' }
    expect(await loadSavedAccount('codex', 'a')).toBe(true)
    expect(stateFor('global').accounts[1]).toMatchObject({ identifier: 'b@example.com', credentials: { token: 'b-saved' }, revision: 0 })
  })

  it('forwards project isolation context to export/login/importCredentials and scopes storage during loadSavedAccount', async () => {
    const isolation = resolveProjectIsolationContext('/isolated/proj', { isolated: true })
    stateFor(isolation).accounts = [account('a'), account('b')]
    stateFor(isolation).active = 'a'
    stateFor(isolation).login = 'a@example.com'
    stateFor(isolation).credentials = { login: 'a@example.com', token: 'a-current' }

    expect(await loadSavedAccount('opencode', 'b', isolation)).toBe(true)
    expect(store.exportIsolations).toEqual([isolation])
    expect(store.loginIsolations).toEqual([isolation])
    expect(store.importIsolations).toEqual([isolation])
    expect(stateFor(isolation).active).toBe('b')
    expect(stateFor(isolation).accounts[0].credentials.token).toBe('a-current')
    // Global storage remained completely untouched
    expect(stateFor('global').active).toBeNull()
    expect(stateFor('global').accounts[0].credentials.token).toBe('a-saved')
  })

  it('keys switchedAt by (scopeKey, toolId) and scopes currentAccount, saveActiveCredentials, and accountLoadedByUser', async () => {
    const isoA = resolveProjectIsolationContext('/isolated/alpha', { isolated: true })
    const isoB = resolveProjectIsolationContext('/isolated/beta', { isolated: true })
    const stdCtx = resolveProjectIsolationContext('/standard/proj', { isolated: false })

    stateFor(isoA).accounts = [account('ia1'), account('ia2')]
    stateFor(isoA).active = 'ia1'
    stateFor(isoA).login = 'ia1@example.com'
    stateFor(isoA).credentials = { login: 'ia1@example.com', token: 'ia1-rotated' }

    stateFor(isoB).accounts = [account('ib1')]
    stateFor(isoB).active = 'ib1'
    stateFor(isoB).login = 'ib1@example.com'

    // Isolated A switch only updates switchedAt for (isoA, claude-code)
    expect(lastAccountSwitch('claude-code', isoA)).toBeUndefined()
    expect(lastAccountSwitch('claude-code', isoB)).toBeUndefined()
    expect(lastAccountSwitch('claude-code')).toBeUndefined()

    expect(await loadSavedAccount('claude-code', 'ia2', isoA)).toBe(true)
    const isoASwitched = lastAccountSwitch('claude-code', isoA)
    expect(typeof isoASwitched).toBe('number')
    expect(lastAccountSwitch('claude-code', isoB)).toBeUndefined()
    expect(lastAccountSwitch('claude-code')).toBeUndefined()
    expect(lastAccountSwitch('claude-code', stdCtx)).toBeUndefined()

    // currentAccount in isoB reads isoB login and isoB accounts only
    expect(await currentAccount('claude-code', isoB)).toBe('ib1')
    // saveActiveCredentials in isoA updates isoA only
    stateFor(isoA).credentials = { login: 'ia2@example.com', token: 'ia2-refreshed' }
    await saveActiveCredentials('claude-code', isoA)
    expect(stateFor(isoA).accounts[1].credentials.token).toBe('ia2-refreshed')
    expect(stateFor('global').accounts[0].credentials.token).toBe('a-saved')

    // accountLoadedByUser clears exhaustion and records switchedAt only in its scope
    accountLoadedByUser('claude-code', 'ib1', isoB)
    expect(stateFor(isoB).clearedExhausted).toEqual(['ib1'])
    expect(stateFor('global').clearedExhausted).toEqual([])
    expect(typeof lastAccountSwitch('claude-code', isoB)).toBe('number')
    expect(lastAccountSwitch('claude-code')).toBeUndefined()

    // Explicit isolated:false context shares global scope and passes undefined to CLI tool
    stateFor('global').active = 'a'
    stateFor('global').login = 'a@example.com'
    stateFor('global').credentials = { login: 'a@example.com', token: 'g-cur' }
    store.importIsolations.length = 0
    expect(await loadSavedAccount('claude-code', 'b', stdCtx)).toBe(true)
    expect(store.importIsolations).toEqual([undefined])
    expect(lastAccountSwitch('claude-code')).toBe(lastAccountSwitch('claude-code', stdCtx))
  })
})
