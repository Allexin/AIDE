import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

let mockUserDataDir = tmpdir()
vi.mock('electron', () => ({
  app: { getPath: () => mockUserDataDir }
}))

import { launchFilesDir, shellLiteral, tabLaunchPath } from './launchFiles'
import { cleanupTabHookSettings, writeTabHookSettings } from './claudeHooks'
import { cleanupTabHookConfig, writeTabHookConfig } from './devinHooks'
import { ensureOpenCodeHookPlugin } from './openCodeHooks'
import { importOpenCodeAccount, resolveOpenCodeAuthTmpBase } from './openCodeAuth'
import { cursorAgentTool } from './cursorAgent'
import {
  resolveProjectIsolationContext,
  resolveProjectTmpDir,
  writeProjectIsolationFlag
} from '../../config/projectIsolation'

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

describe('launchFiles, hooks, and project tmp isolation', () => {
  it('routes aide-hooks files into project-local hooksDir for isolated projects without touching userData', () => {
    const userData = makeTempDir('aide-hooks-userdata-')
    const isolatedProj = makeTempDir('aide-hooks-iso-')
    mockUserDataDir = userData
    writeProjectIsolationFlag(isolatedProj, true)
    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })

    expect(launchFilesDir(ctx)).toBe(ctx.hooksDir)
    expect(tabLaunchPath('claude-mcp', 'tab-7', '.json', ctx)).toBe(
      join(ctx.hooksDir, 'claude-mcp-tab-7.json')
    )

    const claudeFile = writeTabHookSettings('tab-7', 12345, 'tok', ctx)
    expect(claudeFile.startsWith(ctx.hooksDir)).toBe(true)
    expect(existsSync(claudeFile)).toBe(true)
    expect(existsSync(join(userData, 'aide-hooks'))).toBe(false)

    cleanupTabHookSettings('tab-7')
    expect(existsSync(claudeFile)).toBe(false)

    const devinFile = writeTabHookConfig('tab-8', 12345, 'tok', ctx)
    expect(devinFile).not.toBeNull()
    expect(devinFile!.startsWith(ctx.hooksDir)).toBe(true)
    expect(existsSync(devinFile!)).toBe(true)
    expect(existsSync(join(userData, 'aide-hooks'))).toBe(false)

    cleanupTabHookConfig('tab-8')
    expect(existsSync(devinFile!)).toBe(false)

    const openCodePlugin = ensureOpenCodeHookPlugin(launchFilesDir(ctx))
    expect(openCodePlugin.startsWith(ctx.hooksDir)).toBe(true)
    expect(existsSync(join(openCodePlugin, 'tui.js'))).toBe(true)
    expect(existsSync(join(userData, 'aide-hooks'))).toBe(false)
  })

  it('keeps Standard project launch files in <userData>/aide-hooks', () => {
    const userData = makeTempDir('aide-hooks-userdata-std-')
    const standardProj = makeTempDir('aide-hooks-std-')
    mockUserDataDir = userData
    const ctx = resolveProjectIsolationContext(standardProj, { isolated: false })

    expect(launchFilesDir(ctx)).toBe(join(userData, 'aide-hooks'))
    expect(launchFilesDir()).toBe(join(userData, 'aide-hooks'))
  })

  it('directs project tmp and OpenCode auth temp dirs inside isolated-home/tmp', () => {
    const isolatedProj = makeTempDir('aide-tmp-iso-')
    const standardProj = makeTempDir('aide-tmp-std-')
    writeProjectIsolationFlag(isolatedProj, true)
    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })

    expect(resolveProjectTmpDir(isolatedProj)).toBe(ctx.tmpDir)
    expect(existsSync(ctx.tmpDir)).toBe(true)
    expect(resolveProjectTmpDir(standardProj)).toBe(tmpdir())

    expect(resolveOpenCodeAuthTmpBase({ isolation: ctx })).toBe(ctx.tmpDir)
    expect(resolveOpenCodeAuthTmpBase({ isolation: resolveProjectIsolationContext(standardProj, { isolated: false }) })).toBe(tmpdir())
  })

  it('stages OpenCode auth import temp files inside isolated tmpDir and cleans them up', async () => {
    const isolatedProj = makeTempDir('aide-opencode-import-iso-')
    writeProjectIsolationFlag(isolatedProj, true)
    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })

    const seenCommands: string[][] = []
    let stagedFilePath = ''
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
        isolation: ctx,
        readCredentials: () => [],
        refreshOrphans: async () => new Set<string>(),
        runCommand: async (args) => {
          seenCommands.push(args)
          if (args[0] === 'auth' && args[1] === 'import') {
            stagedFilePath = args[2]
            expect(existsSync(stagedFilePath)).toBe(true)
          }
        }
      }
    )

    expect(seenCommands).toHaveLength(1)
    expect(stagedFilePath.startsWith(ctx.tmpDir)).toBe(true)
    expect(stagedFilePath).toContain('aide-opencode-auth-')
    // Staging directory is cleaned up after import finishes
    expect(existsSync(dirname(stagedFilePath))).toBe(false)
  })

  it('quotes Cursor Agent --plugin-dir with shellLiteral for isolated project paths containing shell metacharacters', () => {
    const parent = makeTempDir('aide-cursor-meta-')
    const trickyProject = join(parent, "proj-$HOME`id`'quoted'")
    mkdirSync(trickyProject, { recursive: true })
    writeProjectIsolationFlag(trickyProject, true)
    const ctx = resolveProjectIsolationContext(trickyProject, { isolated: true })

    const additions = cursorAgentTool.prepareLaunch!({
      tabId: 'tab-cursor-meta',
      projectPath: trickyProject,
      hook: null,
      mcpServers: [
        {
          name: 'aide',
          url: 'http://127.0.0.1:9999/mcp/core',
          headers: { 'x-aide-token': 'tok' },
          tabHeaders: { 'x-aide-tab': 'tab-cursor-meta' }
        }
      ],
      isolation: ctx
    })

    const expectedDir = tabLaunchPath('cursor-mcp', 'tab-cursor-meta', '', ctx)
    expect(additions.args).toBe(` --plugin-dir ${shellLiteral(expectedDir)}`)
    expect(additions.args).not.toContain(`--plugin-dir "${expectedDir}"`)
    expect(existsSync(join(expectedDir, '.cursor-plugin', 'plugin.json'))).toBe(true)

    cursorAgentTool.deregisterTab!('tab-cursor-meta')
    expect(existsSync(expectedDir)).toBe(false)
  })
})
