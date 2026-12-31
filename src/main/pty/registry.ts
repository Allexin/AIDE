import { BrowserWindow, dialog } from 'electron'
import type { PtyManager } from './ptyManager'
import { getToolById } from './cliTools/registry'
import { resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'
import { normalizePathForCompare } from '../platform'

/** Maps editor BrowserWindow → PtyManager */
export const ptyRegistry = new Map<BrowserWindow, PtyManager>()

/** Maps session picker BrowserWindow → editor BrowserWindow */
export const pickerEditorMap = new Map<BrowserWindow, BrowserWindow>()

/** Find the open editor window's PtyManager for `projectPath` (normalized path comparison). */
export function findPtyManagerByProjectPath(projectPath: string): PtyManager | null {
  const normalized = normalizePathForCompare(projectPath)
  for (const mgr of ptyRegistry.values()) {
    if (normalizePathForCompare(mgr.getProjectPath()) === normalized) return mgr
  }
  return null
}

/**
 * Resolve the effective `ProjectIsolationContext` for `projectPath`, preferring
 * the live `PtyManager` in `ptyRegistry` when the project is open and falling
 * back to `.aide/project.json` on disk.
 */
export function resolveProjectIsolationFromRegistry(projectPath: string): ProjectIsolationContext {
  const mgr = findPtyManagerByProjectPath(projectPath)
  if (mgr) return mgr.getIsolationContext()
  return resolveProjectIsolationContext(projectPath)
}

/**
 * Whether `mgr` belongs to the same account scope as `isolationCtx`:
 * - global / standard (`!isolationCtx?.isolated`): matches non-isolated projects only (`!mgr.isIsolated()`).
 * - isolated (`isolationCtx.isolated === true`): matches only that specific isolated project.
 */
export function ptyMatchesAccountScope(
  mgr: Pick<PtyManager, 'isIsolated' | 'getProjectPath'>,
  isolationCtx?: ProjectIsolationContext | null
): boolean {
  if (isolationCtx?.isolated) {
    return (
      mgr.isIsolated() &&
      normalizePathForCompare(mgr.getProjectPath()) === normalizePathForCompare(isolationCtx.projectPath)
    )
  }
  return !mgr.isIsolated()
}

/**
 * After a credential change, ask whether to restart the tool's open sessions in matching-scope windows.
 * Global switches exclude isolated projects; isolated switches target only that specific isolated project.
 * Tools whose live sessions pick up the new account themselves are not asked about; other
 * tools' tabs are never touched.
 */
export async function offerRestartAfterAccountChange(
  toolId: string,
  parent?: BrowserWindow | null,
  isolationCtx?: ProjectIsolationContext | null
): Promise<void> {
  const tool = getToolById(toolId)
  const effectiveIsolation = isolationCtx?.isolated ? isolationCtx : undefined
  if (tool?.accountSwitchNeedsRestart?.(effectiveIsolation) === false) return

  let count = 0
  for (const mgr of ptyRegistry.values()) {
    if (ptyMatchesAccountScope(mgr, isolationCtx)) {
      count += mgr.countToolTabs(toolId)
    }
  }
  if (count === 0) return

  const name = tool?.name ?? toolId
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    title: 'Restart sessions?',
    message: `Restart ${count} ${name} session${count === 1 ? '' : 's'}?`,
    detail: `The ${name} account has changed. Sessions that are not restarted keep using the previous account.`,
    buttons: ['Restart', 'Later'],
    defaultId: 0,
    cancelId: 1
  }
  const { response } = parent && !parent.isDestroyed()
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options)
  if (response !== 0) return

  for (const mgr of ptyRegistry.values()) {
    if (ptyMatchesAccountScope(mgr, isolationCtx)) {
      await mgr.restartToolTabs(toolId)
    }
  }
}
