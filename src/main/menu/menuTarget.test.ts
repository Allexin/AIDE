import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  resolveMenuOriginatingProject,
  runMenuLoadAccount,
  runMenuLogoutAccount,
  type MenuWindowLike
} from './menuTarget'
import {
  resolveProjectIsolationContext,
  writeProjectIsolationFlag
} from '../config/projectIsolation'
import { importOpenCodeAccount } from '../pty/cliTools/openCodeAuth'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeWin(parent?: MenuWindowLike | null): MenuWindowLike {
  return {
    isDestroyed: () => false,
    getParentWindow: () => parent ?? null
  }
}

describe('menu Load Account originating window & isolation context', () => {
  it('stages OpenCode credentials in isolated tmpDir when Standard is opened first and Isolated is opened second', async () => {
    const stdProj = makeTempDir('aide-menu-std-first-')
    const isoProj = makeTempDir('aide-menu-iso-second-')
    writeProjectIsolationFlag(isoProj, true)
    const isoCtx = resolveProjectIsolationContext(isoProj, { isolated: true })

    const stdWin = makeWin()
    const isoWin = makeWin()
    const isoChildDialog = makeWin(isoWin)
    const openProjects = new Map<string, MenuWindowLike>([
      [stdProj, stdWin],
      [isoProj, isoWin]
    ])

    // Direct click on isolated window, focused window fallback, and child-dialog parent fallback
    expect(resolveMenuOriginatingProject(openProjects, isoWin, stdWin)?.projectPath).toBe(isoProj)
    expect(resolveMenuOriginatingProject(openProjects, undefined, isoWin)?.projectPath).toBe(isoProj)
    expect(resolveMenuOriginatingProject(openProjects, isoChildDialog, stdWin)?.projectPath).toBe(isoProj)

    // Simulate focus flipping to stdWin while autoSaveCurrent is awaiting
    let currentFocus: MenuWindowLike = isoWin
    let stagedFilePath = ''
    const result = await runMenuLoadAccount({
      openProjects,
      clickWindow: isoWin,
      focusedWindow: currentFocus,
      autoSaveCurrent: async () => {
        currentFocus = stdWin
        return true
      },
      importCredentials: async (isolationCtx) => {
        expect(isolationCtx?.isolated).toBe(true)
        await importOpenCodeAccount(
          {
            credentials: [
              {
                id: 'cred-1',
                integrationID: 'anthropic',
                label: 'Work',
                value: { key: 'secret-token' },
                active: true
              }
            ]
          },
          {
            isolation: isolationCtx,
            readCredentials: () => [],
            refreshOrphans: async () => new Set<string>(),
            runCommand: async (args) => {
              if (args[0] === 'auth' && args[1] === 'import') {
                stagedFilePath = args[2]
                expect(existsSync(stagedFilePath)).toBe(true)
              }
            }
          }
        )
      }
    })

    expect(result.loaded).toBe(true)
    expect(result.targetWin).toBe(isoWin)
    expect(stagedFilePath.startsWith(isoCtx.tmpDir)).toBe(true)
    expect(existsSync(dirname(stagedFilePath))).toBe(false)
  })

  it('stages OpenCode credentials in host tmpdir when Isolated is opened first and Standard is opened second', async () => {
    const isoProj = makeTempDir('aide-menu-iso-first-')
    const stdProj = makeTempDir('aide-menu-std-second-')
    writeProjectIsolationFlag(isoProj, true)
    const isoCtx = resolveProjectIsolationContext(isoProj, { isolated: true })

    const isoWin = makeWin()
    const stdWin = makeWin()
    const openProjects = new Map<string, MenuWindowLike>([
      [isoProj, isoWin],
      [stdProj, stdWin]
    ])

    expect(resolveMenuOriginatingProject(openProjects, stdWin, isoWin)?.projectPath).toBe(stdProj)
    expect(resolveMenuOriginatingProject(openProjects, undefined, stdWin)?.projectPath).toBe(stdProj)

    let stagedFilePath = ''
    const result = await runMenuLoadAccount({
      openProjects,
      clickWindow: stdWin,
      focusedWindow: stdWin,
      autoSaveCurrent: async () => true,
      importCredentials: async (isolationCtx) => {
        expect(isolationCtx?.isolated).toBe(false)
        await importOpenCodeAccount(
          {
            credentials: [
              {
                id: 'cred-2',
                integrationID: 'openai',
                label: 'Personal',
                value: { key: 'std-token' },
                active: true
              }
            ]
          },
          {
            isolation: isolationCtx,
            readCredentials: () => [],
            refreshOrphans: async () => new Set<string>(),
            runCommand: async (args) => {
              if (args[0] === 'auth' && args[1] === 'import') {
                stagedFilePath = args[2]
                expect(existsSync(stagedFilePath)).toBe(true)
              }
            }
          }
        )
      }
    })

    expect(result.loaded).toBe(true)
    expect(result.targetWin).toBe(stdWin)
    expect(stagedFilePath.startsWith(tmpdir())).toBe(true)
    expect(stagedFilePath.startsWith(isoCtx.tmpDir)).toBe(false)
    expect(existsSync(dirname(stagedFilePath))).toBe(false)
  })

  it('passes captured isolationCtx to autoSaveCurrent and short-circuits when hasAccount is false', async () => {
    const stdProj = makeTempDir('aide-menu-load-std-')
    const isoProj = makeTempDir('aide-menu-load-iso-')
    writeProjectIsolationFlag(isoProj, true)

    const stdWin = makeWin()
    const isoWin = makeWin()
    const openProjects = new Map<string, MenuWindowLike>([
      [stdProj, stdWin],
      [isoProj, isoWin]
    ])

    let autoSaveIso: boolean | undefined
    let importIso: boolean | undefined
    const res = await runMenuLoadAccount({
      openProjects,
      clickWindow: isoWin,
      focusedWindow: stdWin,
      hasAccount: (iso) => Boolean(iso?.isolated),
      autoSaveCurrent: async (iso) => {
        autoSaveIso = iso?.isolated
        return true
      },
      importCredentials: async (iso) => {
        importIso = iso?.isolated
      }
    })
    expect(res.loaded).toBe(true)
    expect(autoSaveIso).toBe(true)
    expect(importIso).toBe(true)

    let autoSaveCalled = false
    const missing = await runMenuLoadAccount({
      openProjects,
      clickWindow: stdWin,
      focusedWindow: isoWin,
      hasAccount: () => false,
      autoSaveCurrent: async () => {
        autoSaveCalled = true
        return true
      },
      importCredentials: async () => {}
    })
    expect(missing.loaded).toBe(false)
    expect(autoSaveCalled).toBe(false)

    // If importCredentials returns false (e.g. account deleted during async autoSave), loaded must be false
    const disappeared = await runMenuLoadAccount({
      openProjects,
      clickWindow: isoWin,
      focusedWindow: isoWin,
      hasAccount: () => true,
      autoSaveCurrent: async () => true,
      importCredentials: async () => false
    })
    expect(disappeared.loaded).toBe(false)
  })

  it('runMenuLogoutAccount captures originating isolated window and scope before clearCredentials even if focus shifts', async () => {
    const stdProj = makeTempDir('aide-menu-logout-std-')
    const isoProj = makeTempDir('aide-menu-logout-iso-')
    writeProjectIsolationFlag(isoProj, true)

    const stdWin = makeWin()
    const isoWin = makeWin()
    const openProjects = new Map<string, MenuWindowLike>([
      [stdProj, stdWin],
      [isoProj, isoWin]
    ])

    const seen: Array<{ step: string; isolated: boolean | undefined; projectPath?: string }> = []
    let currentFocus: MenuWindowLike = isoWin
    const res = await runMenuLogoutAccount({
      openProjects,
      clickWindow: null,
      focusedWindow: currentFocus,
      clearCredentials: async (iso) => {
        currentFocus = stdWin
        seen.push({ step: 'clear', isolated: iso?.isolated, projectPath: iso?.projectPath })
      },
      setActiveAccount: (iso) => {
        seen.push({ step: 'setActive', isolated: iso?.isolated, projectPath: iso?.projectPath })
      },
      broadcastAccountsChanged: (iso) => {
        seen.push({ step: 'broadcast', isolated: iso?.isolated, projectPath: iso?.projectPath })
      },
      rebuildMenu: () => {
        seen.push({ step: 'rebuild', isolated: undefined })
      },
      offerRestart: async (targetWin, iso) => {
        expect(targetWin).toBe(isoWin)
        seen.push({ step: 'restart', isolated: iso?.isolated, projectPath: iso?.projectPath })
      }
    })

    expect(res.targetWin).toBe(isoWin)
    expect(res.isolationCtx?.isolated).toBe(true)
    expect(seen).toEqual([
      { step: 'clear', isolated: true, projectPath: isoProj },
      { step: 'setActive', isolated: true, projectPath: isoProj },
      { step: 'broadcast', isolated: true, projectPath: isoProj },
      { step: 'rebuild', isolated: undefined },
      { step: 'restart', isolated: true, projectPath: isoProj }
    ])
  })
})
