import { getToolById } from '../pty/cliTools/registry'
import {
  accountScopeFromIsolation,
  getActiveAccount,
  listAccounts,
  setActiveAccount
} from '../config/accountStorage'
import type { ProjectIsolationContext } from '../config/projectIsolation'
import { accountText } from './accountDisplay'

/** The CLI's current account as the status bar shows it; `saved: false` when AIDE has no record of it. */
export interface AccountDisplay {
  label: string
  saved: boolean
}

/** The account a CLI is logged in to, for display (the status bar, the pipeline tab, the remote pipeline page). */
export async function currentAccountDisplay(
  toolId: string,
  isolation?: ProjectIsolationContext | null
): Promise<AccountDisplay | null> {
  const tool = getToolById(toolId)
  if (!tool?.getLoginIdentifier) return null

  const scope = accountScopeFromIsolation(isolation)
  const effectiveIsolation = isolation?.isolated ? isolation : undefined
  const identifier = await tool.getLoginIdentifier(effectiveIsolation)
  if (!identifier) return null

  // Tools without account system (e.g. OpenCode) — show identifier without "not saved"
  if (!tool.hasAccountSystem()) {
    return { label: accountText(identifier), saved: true }
  }

  // First: check tracked active account
  const activeId = getActiveAccount(toolId, scope)
  if (activeId) {
    const active = listAccounts(toolId, scope).find((a) => a.id === activeId)
    if (active) return { label: accountText(`${active.name} (${identifier})`), saved: true }
  }

  // Fallback: find by identifier string match (e.g. email for Claude Code)
  const byIdentifier = listAccounts(toolId, scope).find((a) => a.identifier === identifier)
  if (byIdentifier) {
    setActiveAccount(toolId, byIdentifier.id, scope)
    return { label: accountText(`${byIdentifier.name} (${identifier})`), saved: true }
  }

  return { label: accountText(`account not saved (${identifier})`), saved: false }
}
