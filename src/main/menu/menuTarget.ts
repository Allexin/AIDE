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
  autoSaveCurrent: () => Promise<boolean>
  importCredentials: (isolation?: ProjectIsolationContext) => Promise<void>
  resolveIsolation?: (projectPath: string) => ProjectIsolationContext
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
  const isolationCtx = originating ? resolveIso(originating.projectPath) : undefined

  const proceed = await params.autoSaveCurrent()
  if (!proceed) {
    return { loaded: false, targetWin: originating?.win ?? null, isolationCtx }
  }

  await params.importCredentials(isolationCtx)
  return { loaded: true, targetWin: originating?.win ?? null, isolationCtx }
}
