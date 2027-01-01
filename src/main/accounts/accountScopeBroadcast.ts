import type { BrowserWindow } from 'electron'
import type { ProjectIsolationContext } from '../config/projectIsolation'
import { normalizePathForCompare } from '../platform'
import { accountText } from './accountDisplay'

/**
 * Whether an open project window belongs to the same account scope as `targetIso`:
 * - isolated (`targetIso.isolated === true`): matches only that specific isolated project.
 * - global / standard (`!targetIso?.isolated`): matches non-isolated projects only.
 */
export function windowMatchesAccountScope(
  projectPath: string,
  winIso: ProjectIsolationContext | null | undefined,
  targetIso: ProjectIsolationContext | null | undefined
): boolean {
  if (targetIso?.isolated && targetIso.projectPath) {
    if (!winIso?.isolated) return false
    return (
      normalizePathForCompare(winIso.projectPath || projectPath) ===
      normalizePathForCompare(targetIso.projectPath)
    )
  }
  return !winIso?.isolated
}

export function forEachScopedProjectWindow(
  openProjects: ReadonlyMap<string, BrowserWindow> | null | undefined,
  targetIso: ProjectIsolationContext | null | undefined,
  getWindowIsolation: (win: BrowserWindow) => ProjectIsolationContext | null,
  visitor: (win: BrowserWindow, projectPath: string) => void
): void {
  if (!openProjects) return
  for (const [projectPath, win] of openProjects.entries()) {
    if (win.isDestroyed()) continue
    if (!windowMatchesAccountScope(projectPath, getWindowIsolation(win), targetIso)) continue
    visitor(win, projectPath)
  }
}

export function broadcastScopedAccountsChanged(
  openProjects: ReadonlyMap<string, BrowserWindow> | null | undefined,
  targetIso: ProjectIsolationContext | null | undefined,
  getWindowIsolation: (win: BrowserWindow) => ProjectIsolationContext | null,
  getAccountManagerWin: (iso?: ProjectIsolationContext | null) => BrowserWindow | null
): void {
  forEachScopedProjectWindow(openProjects, targetIso, getWindowIsolation, (win) => {
    win.webContents.send('accounts:changed')
  })
  const amWin = getAccountManagerWin(targetIso)
  if (amWin && !amWin.isDestroyed()) {
    amWin.webContents.send('accounts:changed')
  }
}

export function sendScopedAccountLog(
  openProjects: ReadonlyMap<string, BrowserWindow> | null | undefined,
  targetIso: ProjectIsolationContext | null | undefined,
  channel: string,
  message: string,
  getWindowIsolation: (win: BrowserWindow) => ProjectIsolationContext | null,
  notifyGlobalObservers: (channel: string, message: string) => void
): void {
  const shown = accountText(message)
  if (!targetIso?.isolated) {
    notifyGlobalObservers(channel, shown)
  }
  forEachScopedProjectWindow(openProjects, targetIso, getWindowIsolation, (win) => {
    win.webContents.send('cli:log', { channel, message: shown })
  })
}
