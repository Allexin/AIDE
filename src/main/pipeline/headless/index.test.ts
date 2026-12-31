import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

let mockUserDataDir = tmpdir()
vi.mock('electron', () => ({
  app: { getPath: () => mockUserDataDir }
}))

import { headlessStateDirOf, startHeadless, type HeadlessRunOptions } from './index'
import type { CliTool } from '../../pty/cliTools/types'
import {
  resolveProjectIsolationContext,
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

function makeHeadlessTool(opts: {
  id?: string
  supportsIsolation?: boolean
  isolationUnsupportedReason?: string
  getIsolationEnvOverrides?: CliTool['getIsolationEnvOverrides']
}): { tool: CliTool; captured: HeadlessRunOptions[] } {
  const captured: HeadlessRunOptions[] = []
  const tool: CliTool = {
    id: opts.id ?? 'mock-cli',
    name: 'Mock CLI',
    supportsIsolation: opts.supportsIsolation,
    isolationUnsupportedReason: opts.isolationUnsupportedReason,
    getIsolationEnvOverrides: opts.getIsolationEnvOverrides,
    isInstalled: async () => true,
    newSessionCommand: () => 'mock',
    resumeCommand: (sid) => `mock --resume ${sid}`,
    scanSessions: async () => [],
    watchForNewSessions: () => () => {},
    hasAccountSystem: () => false,
    headless: {
      run: (runOpts) => {
        captured.push(runOpts)
        return {
          result: Promise.resolve({
            ok: true,
            sessionId: 's1',
            structured: null,
            finalText: 'ok',
            costUsd: null,
            warnings: [],
            error: null
          }),
          cancel: async () => {}
        }
      }
    }
  }
  return { tool, captured }
}

describe('startHeadless isolation guards and headless stateDir', () => {
  it('throws before spawning when supportsIsolation === false in an isolated project', () => {
    const isolatedProj = makeTempDir('aide-headless-iso-')
    writeProjectIsolationFlag(isolatedProj, true)

    const { tool, captured } = makeHeadlessTool({
      id: 'blocked-cli',
      supportsIsolation: false,
      isolationUnsupportedReason: 'Blocked CLI cannot run isolated.'
    })

    expect(() =>
      startHeadless(tool, {
        cwd: isolatedProj,
        runDir: isolatedProj,
        prompt: 'hi',
        permissions: 'read-only',
        label: 'test'
      })
    ).toThrow('Blocked CLI cannot run isolated.')
    expect(captured).toHaveLength(0)
  })

  it('routes stateDir into .aide/users/<user>/headless/<toolId> and applies isolation env overrides', () => {
    const userData = makeTempDir('aide-headless-userdata-')
    const isolatedProj = makeTempDir('aide-headless-iso-')
    mockUserDataDir = userData
    writeProjectIsolationFlag(isolatedProj, true)
    const ctx = resolveProjectIsolationContext(isolatedProj, { isolated: true })

    const { tool, captured } = makeHeadlessTool({
      id: 'cursor-agent',
      supportsIsolation: true,
      getIsolationEnvOverrides: (iso) => ({
        CUSTOM_ISO_HOME: iso.homeDir,
        SHOULD_BE_UNSET: undefined
      })
    })

    startHeadless(tool, {
      cwd: isolatedProj,
      runDir: isolatedProj,
      prompt: 'hi',
      permissions: 'read-only',
      label: 'test',
      env: { SHOULD_BE_UNSET: 'host-value' }
    })

    expect(captured).toHaveLength(1)
    const runOpts = captured[0]
    expect(runOpts.stateDir).toBe(join(ctx.headlessDir, 'cursor-agent'))
    expect(runOpts.env.HOME).toBe(ctx.homeDir)
    expect(runOpts.env.USERPROFILE).toBe(ctx.homeDir)
    expect(runOpts.env.TMPDIR).toBe(ctx.tmpDir)
    expect(runOpts.env.CUSTOM_ISO_HOME).toBe(ctx.homeDir)
    expect(runOpts.env.SHOULD_BE_UNSET).toBeUndefined()
  })

  it('allows tools with supportsIsolation === false in Standard projects and keeps global stateDir', () => {
    const userData = makeTempDir('aide-headless-userdata-std-')
    const standardProj = makeTempDir('aide-headless-std-')
    mockUserDataDir = userData

    const { tool, captured } = makeHeadlessTool({
      id: 'legacy-cli',
      supportsIsolation: false
    })

    startHeadless(tool, {
      cwd: standardProj,
      runDir: standardProj,
      stateDir: join(userData, 'headless', 'legacy-cli'),
      prompt: 'hi',
      permissions: 'read-only',
      label: 'test'
    })

    expect(captured).toHaveLength(1)
    expect(captured[0].stateDir).toBe(join(userData, 'headless', 'legacy-cli'))
    expect(
      headlessStateDirOf(
        tool,
        resolveProjectIsolationContext(standardProj, { isolated: false }),
        () => userData
      )
    ).toBe(join(userData, 'headless', 'legacy-cli'))
  })
})
