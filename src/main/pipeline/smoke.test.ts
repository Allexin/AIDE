import { afterAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  resolveProjectIsolationContext,
  writeProjectIsolationFlag,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import { PipelineManager, type ManagerEnvironment } from './manager'
import { ENGINE_VERSION } from './engine/compat'
import type { MachineDefinition } from './engine/types'
import type { ProcessHandle, runShellCommand } from './processRunner'
import { MAX_SMOKE_CHECK_BUFFER_BYTES, smokeTestMachine } from './smoke'
import { checkModelAllowed } from '../models/modelAllowlist'

const root = mkdtempSync(join(tmpdir(), 'aide-smoke-test-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function makeProject(name: string, machine: MachineDefinition): { dir: string; manager: PipelineManager } {
  const dir = join(root, name)
  mkdirSync(join(dir, 'aide', 'pipelines'), { recursive: true })
  writeFileSync(join(dir, 'aide', 'pipelines', `${machine.id}.json`), JSON.stringify(machine, null, 2))
  const env: ManagerEnvironment = {
    runsRoot: (p) => join(p, '.aide', 'runs'),
    libraryDirs: (p) => [{ dir: join(p, 'aide', 'pipelines'), source: 'shared' }],
    headlessClis: () => ['claude-code'],
    deps: () => {
      throw new Error('deps should not be called by smokeTestMachine')
    }
  }
  return { dir, manager: new PipelineManager(env) }
}

function nodeCmd(script: string): string {
  return `"${process.execPath}" -e "${script.replace(/"/g, '\\"')}"`
}

describe('smokeTestMachine', () => {
  it('returns structured ok: false for an unknown machine', async () => {
    const machine: MachineDefinition = {
      id: 'ok-machine',
      name: 'Ok',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      steps: [{ id: 'c1', type: 'check', command: nodeCmd('process.exit(0)') }]
    }
    const { dir, manager } = makeProject('unknown', machine)
    const result = await smokeTestMachine(manager, dir, 'missing-machine', false)
    expect(result).toEqual({
      machineId: 'missing-machine',
      ok: false,
      error: 'Unknown machine "missing-machine".',
      validation: { ok: false, errors: ['Unknown machine "missing-machine".'] },
      clis: [],
      checks: []
    })
  })

  it('fails closed when machine validation fails and does not run shell checks or agent pings', async () => {
    const sentinel = join(root, 'fail-closed-sentinel.txt')
    const machine: MachineDefinition = {
      id: 'invalid-machine',
      name: 'Invalid',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      steps: [
        // Missing role file makes validation fail.
        { id: 'impl', type: 'agent', cli: 'claude-code', role: 'roles/does-not-exist.md' },
        { id: 'c1', type: 'check', command: nodeCmd(`require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')`) }
      ]
    }
    const { dir, manager } = makeProject('fail-closed', machine)
    const result = await smokeTestMachine(manager, dir, 'invalid-machine', true)
    expect(result.ok).toBe(false)
    expect(result.validation.ok).toBe(false)
    expect(result.validation.errors.length).toBeGreaterThan(0)
    expect(result.clis).toEqual([])
    expect(result.checks).toEqual([])
    expect(existsSync(sentinel)).toBe(false)
  })

  it('fails closed when a machine uses a model disallowed by the CLI allowlist (REQ-7)', async () => {
    const sentinel = join(root, 'model-allowlist-smoke-sentinel.txt')
    const dir = join(root, 'model-disallowed-smoke')
    mkdirSync(join(dir, 'aide', 'pipelines', 'roles'), { recursive: true })
    writeFileSync(join(dir, 'aide', 'pipelines', 'roles', 'impl.md'), 'role')
    const machine: MachineDefinition = {
      id: 'disallowed-model',
      name: 'Disallowed model',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      defaults: { cli: 'claude-code', model: 'opus' },
      steps: [
        { id: 'impl', type: 'agent', summary: 'Implements', role: 'roles/impl.md', output: 'implementerReport' },
        { id: 'c1', type: 'check', command: nodeCmd(`require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')`) }
      ]
    }
    writeFileSync(join(dir, 'aide', 'pipelines', 'disallowed-model.json'), JSON.stringify(machine, null, 2))
    const manager = new PipelineManager({
      runsRoot: (p) => join(p, '.aide', 'runs'),
      libraryDirs: (p) => [{ dir: join(p, 'aide', 'pipelines'), source: 'shared' }],
      headlessClis: () => ['claude-code'],
      checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, { restrictModels: true, allowedModels: ['sonnet'], autoCheckModels: false }),
      deps: () => {
        throw new Error('deps should not be called by smokeTestMachine')
      }
    })

    const result = await smokeTestMachine(manager, dir, 'disallowed-model', true)
    expect(result.ok).toBe(false)
    expect(result.validation.ok).toBe(false)
    expect(result.validation.errors.join('\n')).toContain('Model "opus" is not allowed for CLI "claude-code"')
    expect(result.clis).toEqual([])
    expect(result.checks).toEqual([])
    expect(existsSync(sentinel)).toBe(false)
  })

  it('reports passed, skipped, and failed checks as structured JSON and bounds newline-free and multibyte output to 32 KB', async () => {
    const machine: MachineDefinition = {
      id: 'checks-only',
      name: 'Checks',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      params: { target: { type: 'string' } },
      steps: [
        { id: 'pass', type: 'check', command: nodeCmd('process.stdout.write("all good\\n")') },
        { id: 'templated', type: 'check', command: 'echo {{params.target}}' },
        {
          id: 'newlineFreeFail',
          type: 'check',
          command: nodeCmd('process.stdout.write("A".repeat(80000) + "TAIL_ASCII"); process.exit(2)')
        },
        {
          id: 'multibyteFail',
          type: 'check',
          command: nodeCmd('process.stdout.write("\\uD83D\\uDD25".repeat(20000) + "TAIL_UTF8"); process.exit(3)')
        }
      ]
    }
    const { dir, manager } = makeProject('bounded', machine)
    const result = await smokeTestMachine(manager, dir, 'checks-only', false)
    expect(result.ok).toBe(false)
    expect(result.validation).toEqual({ ok: true, errors: [] })
    expect(result.checks).toHaveLength(4)
    expect(result.checks[0]).toEqual({ id: 'pass', command: expect.any(String), status: 'passed', exitCode: 0 })
    expect(result.checks[1]).toMatchObject({ id: 'templated', status: 'skipped', reason: expect.any(String) })

    expect(result.checks[2]).toMatchObject({ id: 'newlineFreeFail', status: 'failed', exitCode: 2 })
    expect(Buffer.byteLength(result.checks[2].tail!, 'utf8')).toBeLessThanOrEqual(MAX_SMOKE_CHECK_BUFFER_BYTES)
    expect(result.checks[2].tail!).toContain('TAIL_ASCII')

    expect(result.checks[3]).toMatchObject({ id: 'multibyteFail', status: 'failed', exitCode: 3 })
    expect(Buffer.byteLength(result.checks[3].tail!, 'utf8')).toBeLessThanOrEqual(MAX_SMOKE_CHECK_BUFFER_BYTES)
    expect(result.checks[3].tail!).toContain('TAIL_UTF8')
    expect(result.checks[3].tail!).not.toContain('\uFFFD')
  })

  it('succeeds when all parameter-free checks pass and parameterized checks are skipped', async () => {
    const machine: MachineDefinition = {
      id: 'happy-checks',
      name: 'Happy',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      params: { target: { type: 'string' } },
      steps: [
        { id: 'pass', type: 'check', command: nodeCmd('process.exit(0)') },
        { id: 'templated', type: 'check', command: 'echo {{params.target}}' }
      ]
    }
    const { dir, manager } = makeProject('happy', machine)
    const result = await smokeTestMachine(manager, dir, 'happy-checks', false)
    expect(result.ok).toBe(true)
    expect(result.checks).toEqual([
      { id: 'pass', command: expect.any(String), status: 'passed', exitCode: 0 },
      { id: 'templated', command: 'echo {{params.target}}', status: 'skipped', reason: expect.any(String) }
    ])
  })

  it('respects AbortSignal before and during check execution', async () => {
    const machine: MachineDefinition = {
      id: 'abortable',
      name: 'Abortable',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      steps: [
        { id: 'slow', type: 'check', command: nodeCmd('setTimeout(() => {}, 30000)') },
        { id: 'after', type: 'check', command: nodeCmd('process.exit(0)') }
      ]
    }
    const { dir, manager } = makeProject('abort', machine)

    // Pre-aborted signal runs nothing.
    const preAborted = new AbortController()
    preAborted.abort('cancelled')
    const immediate = await smokeTestMachine(manager, dir, 'abortable', false, { signal: preAborted.signal })
    expect(immediate.ok).toBe(false)
    expect(immediate.checks.map((c) => c.status)).toEqual(['aborted', 'aborted'])

    // Mid-run abort cancels the running check quickly and does not run subsequent checks.
    const controller = new AbortController()
    const startedAt = Date.now()
    setTimeout(() => controller.abort('cancelled'), 150)
    const aborted = await smokeTestMachine(manager, dir, 'abortable', false, { signal: controller.signal })
    expect(Date.now() - startedAt).toBeLessThan(10_000)
    expect(aborted.ok).toBe(false)
    expect(aborted.checks).toEqual([
      { id: 'slow', command: expect.any(String), status: 'aborted', reason: 'Aborted.' },
      { id: 'after', command: expect.any(String), status: 'aborted', reason: 'Aborted.' }
    ])
  })
})

function stubOkHandle(): ProcessHandle {
  return {
    pid: 54321,
    done: Promise.resolve({
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      spawnError: null,
      stdoutTail: '',
      stderrTail: ''
    }),
    cancel: async () => {}
  }
}

describe('smokeTestMachine check isolation env', () => {
  for (const platform of ['win32', 'linux'] as const) {
    it(`passes isolated-home env and ensures directories for isolated projects, and leaves env undefined for Standard projects (${platform})`, async () => {
      const machine: MachineDefinition = {
        id: 'iso-smoke',
        name: 'Iso smoke',
        description: 'desc',
        engineVersion: ENGINE_VERSION,
        steps: [{ id: 'c1', type: 'check', command: 'echo ok' }]
      }
      const { dir, manager } = makeProject(`iso-smoke-${platform}`, machine)

      const syntheticPath = platform === 'win32' ? 'E:\\Projects\\SmokeIso' : '/home/dev/smoke-iso'
      const userDir =
        platform === 'win32'
          ? 'E:\\Projects\\SmokeIso\\.aide\\users\\HOST.User--abcdef12'
          : '/home/dev/smoke-iso/.aide/users/user--abcdef12'
      const isoCtx = resolveProjectIsolationContext(syntheticPath, { isolated: true, platform, userDir })
      const stdCtx = resolveProjectIsolationContext(syntheticPath, { isolated: false, platform })

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin',
        UserProfile: platform === 'win32' ? 'C:\\Users\\Host' : '/home/host',
        home: platform === 'win32' ? 'C:\\Users\\Host' : '/home/host',
        temp: platform === 'win32' ? 'C:\\HostTemp' : '/tmp',
        KEEP_ME: 'yes'
      }

      // 1. Isolated
      const isoCalls: Array<Parameters<typeof runShellCommand>[0]> = []
      const isoEnsureDirs = vi.fn()
      const isoRes = await smokeTestMachine(manager, dir, 'iso-smoke', false, {
        resolveIsolation: () => isoCtx,
        ensureIsolationDirsFn: isoEnsureDirs,
        platform,
        baseEnv,
        runShellCommandFn: (opts) => {
          isoCalls.push(opts)
          return stubOkHandle()
        }
      })

      expect(isoRes.ok).toBe(true)
      expect(isoEnsureDirs).toHaveBeenCalledTimes(1)
      expect(isoEnsureDirs).toHaveBeenCalledWith(isoCtx)
      expect(isoCalls).toHaveLength(1)
      const env = isoCalls[0].env
      expect(env).toBeDefined()
      expect(env!.USERPROFILE).toBe(isoCtx.homeDir)
      expect(env!.HOME).toBe(isoCtx.homeDir)
      expect(env!.APPDATA).toBe(isoCtx.appDataDir)
      expect(env!.LOCALAPPDATA).toBe(isoCtx.localAppDataDir)
      expect(env!.XDG_DATA_HOME).toBe(isoCtx.xdgDataHome)
      expect(env!.XDG_CONFIG_HOME).toBe(isoCtx.xdgConfigHome)
      expect(env!.XDG_CACHE_HOME).toBe(isoCtx.xdgCacheHome)
      expect(env!.XDG_STATE_HOME).toBe(isoCtx.xdgStateHome)
      expect(env!.TMP).toBe(isoCtx.tmpDir)
      expect(env!.TEMP).toBe(isoCtx.tmpDir)
      expect(env!.TMPDIR).toBe(isoCtx.tmpDir)
      expect(env!.KEEP_ME).toBe('yes')
      expect('UserProfile' in env!).toBe(false)
      expect('home' in env!).toBe(false)
      expect('temp' in env!).toBe(false)
      if (platform === 'win32') {
        expect(env!.HOMEDRIVE).toBe('E:')
        expect(env!.HOMEPATH).toBe('\\Projects\\SmokeIso\\.aide\\users\\HOST.User--abcdef12\\isolated-home')
      } else {
        expect('HOMEDRIVE' in env!).toBe(false)
        expect('HOMEPATH' in env!).toBe(false)
      }
      expect(baseEnv.UserProfile).toBe(platform === 'win32' ? 'C:\\Users\\Host' : '/home/host')

      // 2. Standard
      const stdCalls: Array<Parameters<typeof runShellCommand>[0]> = []
      const stdEnsureDirs = vi.fn()
      const stdRes = await smokeTestMachine(manager, dir, 'iso-smoke', false, {
        resolveIsolation: () => stdCtx,
        ensureIsolationDirsFn: stdEnsureDirs,
        platform,
        baseEnv,
        runShellCommandFn: (opts) => {
          stdCalls.push(opts)
          return stubOkHandle()
        }
      })

      expect(stdRes.ok).toBe(true)
      expect(stdEnsureDirs).not.toHaveBeenCalled()
      expect(stdCalls).toHaveLength(1)
      expect(stdCalls[0].env).toBeUndefined()
    })
  }

  it('resolves isolation dynamically for each check command', async () => {
    const machine: MachineDefinition = {
      id: 'two-checks',
      name: 'Two checks',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      steps: [
        { id: 'c1', type: 'check', command: 'echo 1' },
        { id: 'c2', type: 'check', command: 'echo 2' }
      ]
    }
    const { dir, manager } = makeProject('dynamic-smoke', machine)
    const isoCtx = resolveProjectIsolationContext(dir, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(dir, { isolated: false })

    let currentIso: ProjectIsolationContext = stdCtx
    const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = []
    const ensureDirs = vi.fn()

    const res = await smokeTestMachine(manager, dir, 'two-checks', false, {
      resolveIsolation: () => currentIso,
      ensureIsolationDirsFn: ensureDirs,
      runShellCommandFn: (opts) => {
        seenEnvs.push(opts.env)
        // Flip isolation after the first check begins
        currentIso = isoCtx
        return stubOkHandle()
      }
    })

    expect(res.ok).toBe(true)
    expect(seenEnvs).toHaveLength(2)
    expect(seenEnvs[0]).toBeUndefined()
    expect(seenEnvs[1]?.HOME).toBe(isoCtx.homeDir)
    expect(ensureDirs).toHaveBeenCalledTimes(1)
    expect(ensureDirs).toHaveBeenCalledWith(isoCtx)
  })

  it('runs a real smoke check with isolated-home env and directories for isolated projects, vs host env for Standard projects', async () => {
    const outFileIso = join(root, 'smoke-real-iso-env.json')
    const outFileStd = join(root, 'smoke-real-std-env.json')
    const dumpScript = (target: string): string =>
      `const fs = require('fs');` +
      `const keys = ['USERPROFILE','HOME','APPDATA','LOCALAPPDATA','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','TMP','TEMP','TMPDIR'];` +
      `const out = {}; for (const k of keys) out[k] = process.env[k] ?? null;` +
      `fs.writeFileSync(${JSON.stringify(target)}, JSON.stringify(out));`

    // Isolated project (marked in .aide/project.json)
    const isoMachine: MachineDefinition = {
      id: 'real-iso',
      name: 'Real Iso',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      steps: [{ id: 'probe', type: 'check', command: nodeCmd(dumpScript(outFileIso)) }]
    }
    const isoProj = makeProject('real-iso-proj', isoMachine)
    writeProjectIsolationFlag(isoProj.dir, true)
    const isoCtx = resolveProjectIsolationContext(isoProj.dir)
    expect(isoCtx.isolated).toBe(true)
    expect(existsSync(isoCtx.homeDir)).toBe(false)

    const isoResult = await smokeTestMachine(isoProj.manager, isoProj.dir, 'real-iso', false)
    expect(isoResult.ok).toBe(true)
    expect(statSync(isoCtx.homeDir).isDirectory()).toBe(true)
    expect(statSync(isoCtx.appDataDir).isDirectory()).toBe(true)
    expect(statSync(isoCtx.localAppDataDir).isDirectory()).toBe(true)
    expect(statSync(isoCtx.tmpDir).isDirectory()).toBe(true)

    const observedIso = JSON.parse(readFileSync(outFileIso, 'utf8')) as Record<string, string | null>
    expect(observedIso).toEqual({
      USERPROFILE: isoCtx.homeDir,
      HOME: isoCtx.homeDir,
      APPDATA: isoCtx.appDataDir,
      LOCALAPPDATA: isoCtx.localAppDataDir,
      XDG_DATA_HOME: isoCtx.xdgDataHome,
      XDG_CONFIG_HOME: isoCtx.xdgConfigHome,
      XDG_CACHE_HOME: isoCtx.xdgCacheHome,
      XDG_STATE_HOME: isoCtx.xdgStateHome,
      TMP: isoCtx.tmpDir,
      TEMP: isoCtx.tmpDir,
      TMPDIR: isoCtx.tmpDir
    })

    // Standard project (no isolated flag)
    const stdMachine: MachineDefinition = {
      id: 'real-std',
      name: 'Real Std',
      description: 'desc',
      engineVersion: ENGINE_VERSION,
      steps: [{ id: 'probe', type: 'check', command: nodeCmd(dumpScript(outFileStd)) }]
    }
    const stdProj = makeProject('real-std-proj', stdMachine)
    const hypotheticalIsoHome = resolveProjectIsolationContext(stdProj.dir, { isolated: true }).homeDir

    const stdResult = await smokeTestMachine(stdProj.manager, stdProj.dir, 'real-std', false)
    expect(stdResult.ok).toBe(true)
    expect(existsSync(hypotheticalIsoHome)).toBe(false)

    const observedStd = JSON.parse(readFileSync(outFileStd, 'utf8')) as Record<string, string | null>
    expect(observedStd.HOME).toBe(process.env.HOME ?? null)
    expect(observedStd.USERPROFILE).toBe(process.env.USERPROFILE ?? null)
  })
})
