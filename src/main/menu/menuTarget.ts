import { resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'

export interface MenuWindowLike {
  isDestroyed?(): boolean
  getParentWindow?(): MenuWindowLike | null
}

export interface OriginatingMenuProject<W extends MenuWindowLike> {
  win: W
  projectPath: string
}

function findProjectByWindow<W extends MenuWindowLike>(
  openProjects: ReadonlyMap<string, W>,
  candidate: MenuWindowLike | null | undefined
): OriginatingMenuProject<W> | null {
  if (!candidate) return null
  for (const [projectPath, win] of openProjects.entries()) {
    if (win === candidate && !win.isDestroyed?.()) {
      return { win, projectPath }
    }
  }
  return null
}

/**
 * Resolve the originating editor window and project path for a menu action
 * without depending on insertion order in `openProjects`:
 * 1. The window that received the menu click (or its parent if it is a child window)
 * 2. The currently focused window (or its parent)
 * 3. First non-destroyed editor window in `openProjects` as a last resort
 */
export function resolveMenuOriginatingProject<W extends MenuWindowLike>(
  openProjects: ReadonlyMap<string, W> | null,
  clickWindow?: MenuWindowLike | null,
  focusedWindow?: MenuWindowLike | null
): OriginatingMenuProject<W> | null {
  if (!openProjects || openProjects.size === 0) return null

  const candidates: Array<MenuWindowLike | null | undefined> = [
    clickWindow,
    clickWindow?.getParentWindow?.(),
    focusedWindow,
    focusedWindow?.getParentWindow?.()
  ]

  for (const candidate of candidates) {
    const match = findProjectByWindow(openProjects, candidate)
    if (match) return match
  }

  for (const [projectPath, win] of openProjects.entries()) {
    if (!win.isDestroyed?.()) return { win, projectPath }
  }
  return null
}

export interface MenuLoadAccountParams<W extends MenuWindowLike> {
  openProjects: ReadonlyMap<string, W> | null
  clickWindow?: MenuWindowLike | null
  focusedWindow?: MenuWindowLike | null
  hasAccount?: (isolation?: ProjectIsolationContext) => boolean
  autoSaveCurrent: (isolation?: ProjectIsolationContext) => Promise<boolean>
  importCredentials: (isolation?: ProjectIsolationContext) => Promise<boolean | void>
  resolveIsolation?: (projectPath: string, win?: W) => ProjectIsolationContext
}

/**
 * Execute the "Load Account" menu flow, capturing the originating editor window
 * and its ProjectIsolationContext synchronously BEFORE awaiting auto-save or
 * confirmation dialogs (which can shift focus between windows).
 */
export async function runMenuLoadAccount<W extends MenuWindowLike>(
  params: MenuLoadAccountParams<W>
): Promise<{ loaded: boolean; targetWin: W | null; isolationCtx?: ProjectIsolationContext }> {
  const originating = resolveMenuOriginatingProject(
    params.openProjects,
    params.clickWindow,
    params.focusedWindow
  )
  const resolveIso = params.resolveIsolation ?? resolveProjectIsolationContext
  const isolationCtx = originating ? resolveIso(originating.projectPath, originating.win) : undefined
  const targetWin = originating?.win ?? null

  if (params.hasAccount && !params.hasAccount(isolationCtx)) {
    return { loaded: false, targetWin, isolationCtx }
  }

  const proceed = await params.autoSaveCurrent(isolationCtx)
  if (!proceed) {
    return { loaded: false, targetWin, isolationCtx }
  }

  const imported = await params.importCredentials(isolationCtx)
  if (imported === false) {
    return { loaded: false, targetWin, isolationCtx }
  }
  return { loaded: true, targetWin, isolationCtx }
}

export interface MenuLogoutAccountParams<W extends MenuWindowLike> {
  openProjects: ReadonlyMap<string, W> | null
  clickWindow?: MenuWindowLike | null
  focusedWindow?: MenuWindowLike | null
  clearCredentials: (isolation?: ProjectIsolationContext) => Promise<void>
  setActiveAccount?: (isolation?: ProjectIsolationContext) => void
  broadcastAccountsChanged?: (isolation?: ProjectIsolationContext) => void
  rebuildMenu?: () => void
  offerRestart?: (targetWin: W | null, isolation?: ProjectIsolationContext) => Promise<void>
  resolveIsolation?: (projectPath: string, win?: W) => ProjectIsolationContext
}

/**
 * Execute the "Logout" menu flow, capturing the originating editor window
 * and its ProjectIsolationContext synchronously BEFORE clearing credentials
 * or prompting to restart sessions (which can shift focus between windows).
 */
export async function runMenuLogoutAccount<W extends MenuWindowLike>(
  params: MenuLogoutAccountParams<W>
): Promise<{ targetWin: W | null; isolationCtx?: ProjectIsolationContext }> {
  const originating = resolveMenuOriginatingProject(
    params.openProjects,
    params.clickWindow,
    params.focusedWindow
  )
  const resolveIso = params.resolveIsolation ?? resolveProjectIsolationContext
  const isolationCtx = originating ? resolveIso(originating.projectPath, originating.win) : undefined
  const targetWin = originating?.win ?? null

  await params.clearCredentials(isolationCtx)
  params.setActiveAccount?.(isolationCtx)
  params.broadcastAccountsChanged?.(isolationCtx)
  params.rebuildMenu?.()
  await params.offerRestart?.(targetWin, isolationCtx)

  return { targetWin, isolationCtx }
}
