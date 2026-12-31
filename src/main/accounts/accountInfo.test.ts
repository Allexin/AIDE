import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'
import { normalizePathForCompare } from '../platform'

interface ScopeBucket {
  active: string | null
  accounts: Array<{
    id: string
    name: string
    identifier: string
    savedAt: string
    credentials: Record<string, unknown>
    revision: number
  }>
}

function scopeKeyOf(scope?: 'global' | ProjectIsolationContext | null): string {
  if (!scope || scope === 'global' || !scope.isolated) return 'global'
  return `project:${normalizePathForCompare(scope.projectPath)}`
}

const hoisted = vi.hoisted(() => ({
  buckets: new Map<string, ScopeBucket>(),
  loginByScope: new Map<string, string | null>(),
  hasAccountSystem: true,
  loginCalls: [] as Array<ProjectIsolationContext | undefined>
}))

function bucketFor(scope?: 'global' | ProjectIsolationContext | null): ScopeBucket {
  const key = scopeKeyOf(scope)
  let bucket = hoisted.buckets.get(key)
  if (!bucket) {
    bucket = { active: null, accounts: [] }
    hoisted.buckets.set(key, bucket)
  }
  return bucket
}

vi.mock('../config/accountStorage', () => ({
  accountScopeFromIsolation: (isolation?: ProjectIsolationContext | null) =>
    isolation?.isolated ? isolation : 'global',
  getActiveAccount: (_tool: string, scope?: 'global' | ProjectIsolationContext) => bucketFor(scope).active,
  setActiveAccount: (_tool: string, id: string | null, scope?: 'global' | ProjectIsolationContext) => {
    bucketFor(scope).active = id
  },
  listAccounts: (_tool: string, scope?: 'global' | ProjectIsolationContext) => bucketFor(scope).accounts
}))

vi.mock('../pty/cliTools/registry', () => ({
  getToolById: () => ({
    hasAccountSystem: () => hoisted.hasAccountSystem,
    getLoginIdentifier: async (isolation?: ProjectIsolationContext) => {
      hoisted.loginCalls.push(isolation)
      return hoisted.loginByScope.get(scopeKeyOf(isolation)) ?? null
    }
  })
}))

import { currentAccountDisplay } from './accountInfo'

beforeEach(() => {
  hoisted.buckets.clear()
  hoisted.loginByScope.clear()
  hoisted.hasAccountSystem = true
  hoisted.loginCalls.length = 0
})

describe('currentAccountDisplay isolation scoping', () => {
  it('reads login and stored accounts from the isolated scope without touching global accounts', async () => {
    const isoA = resolveProjectIsolationContext('/projects/iso-a', { isolated: true })
    const isoB = resolveProjectIsolationContext('/projects/iso-b', { isolated: true })
    const stdCtx = resolveProjectIsolationContext('/projects/std', { isolated: false })

    bucketFor('global').accounts.push({
      id: 'g-1',
      name: 'Global Work',
      identifier: 'global@example.com',
      savedAt: '2026-10-01T00:00:00Z',
      credentials: {},
      revision: 0
    })
    bucketFor('global').active = 'g-1'
    hoisted.loginByScope.set('global', 'global@example.com')

    bucketFor(isoA).accounts.push({
      id: 'a-1',
      name: 'IsoA Account',
      identifier: 'isoa@example.com',
      savedAt: '2026-10-01T00:00:00Z',
      credentials: {},
      revision: 0
    })
    hoisted.loginByScope.set(scopeKeyOf(isoA), 'isoa@example.com')
    hoisted.loginByScope.set(scopeKeyOf(isoB), 'unsaved-b@example.com')

    // Isolated project A resolves from its own DB and records active account in its own scope only
    expect(await currentAccountDisplay('claude-code', isoA)).toEqual({
      label: 'IsoA Account (isoa@example.com)',
      saved: true
    })
    expect(bucketFor(isoA).active).toBe('a-1')
    expect(bucketFor('global').active).toBe('g-1')

    // Isolated project B sees unsaved status rather than falling back to global
    expect(await currentAccountDisplay('claude-code', isoB)).toEqual({
      label: 'account not saved (unsaved-b@example.com)',
      saved: false
    })

    // Standard (isolated:false) and omitted both resolve global scope and pass undefined to CLI tool
    expect(await currentAccountDisplay('claude-code', stdCtx)).toEqual({
      label: 'Global Work (global@example.com)',
      saved: true
    })
    expect(await currentAccountDisplay('claude-code')).toEqual({
      label: 'Global Work (global@example.com)',
      saved: true
    })

    expect(hoisted.loginCalls).toEqual([isoA, isoB, undefined, undefined])
  })
})
