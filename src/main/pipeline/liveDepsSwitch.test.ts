import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import type { CliTool } from '../pty/cliTools/types'
import type { HeadlessRun } from './headless/types'
import type { ProcessHandle, runShellCommand } from './processRunner'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false, on: vi.fn() },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
  session: { fromPartition: () => ({}), defaultSession: {} },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  nativeImage: { createFromPath: vi.fn() },
  clipboard: { readText: vi.fn(), writeText: vi.fn() }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

import { createLivePipelineDeps, createLiveSubagentStarter } from './index'
import { PipelineManager } from './manager'
import { ENGINE_VERSION } from './engine/compat'
import type { MachineDefinition } from './engine/types'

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

function writeTwoStepMachine(machinesDir: string): void {
  mkdirSync(join(machinesDir, 'roles'), { recursive: true })
  writeFileSync(join(machinesDir, 'roles', 'worker.md'), 'Do work.', 'utf8')
  const outputSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['done'],
    properties: { done: { type: 'boolean' } }
  }
  const machine: MachineDefinition = {
    id: 'two-step',
    name: 'Two step',
    description: 'Two sequential agent steps for resume-after-switch testing',
    engineVersion: ENGINE_VERSION,
    params: {},
    schemas: {
      workerResult: outputSchema
    },
    steps: [
      {
        id: 'step1',
        type: 'agent',
        summary: 'First step',
        role: 'roles/worker.md',
        cli: 'codex',
        permissions: 'read-only',
        output: 'workerResult'
      },
      {
        id: 'step2',
        type: 'agent',
        summary: 'Second step',
        role: 'roles/worker.md',
        cli: 'codex',
        permissions: 'read-only',
        output: 'workerResult'
      }
    ]
  }
  writeFileSync(join(machinesDir, 'two-step.json'), JSON.stringify(machine, null, 2), 'utf8')
}

async function waitForStatus(
  manager: PipelineManager,
  projectPath: string,
  target: string,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = manager.activeRun(projectPath)?.state.status
    if (status === target) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for pipeline status "${target}"; got "${manager.activeRun(projectPath)?.state.status}"`)
}

describe('createLivePipelineDeps dynamic isolation resolution on paused/stopped run resume', () => {
  for (const direction of ['standard-to-isolated', 'isolated-to-standard'] as const) {
    it(`uses the live isolation context, account pool, and tmpDir when resuming a paused run after ${direction}`, async () => {
      const projectPath = makeTempDir(`aide-live-deps-${direction}-`)
      const runsDir = makeTempDir('aide-live-deps-runs-')
      const machinesDir = makeTempDir('aide-live-deps-machines-')
      const shadowDir = makeTempDir('aide-live-deps-shadow-')
      writeTwoStepMachine(machinesDir)

      const stdIso = resolveProjectIsolationContext(projectPath, { isolated: false })
      const isoIso = resolveProjectIsolationContext(projectPath, { isolated: true })

      let currentIso: ProjectIsolationContext =
        direction === 'standard-to-isolated' ? stdIso : isoIso
      const expectedAfterSwitch: ProjectIsolationContext =
        direction === 'standard-to-isolated' ? isoIso : stdIso

      const seenStartIsolations: ProjectIsolationContext[] = []
      const seenPoolIsolations: Array<ProjectIsolationContext | null | undefined> = []
      const seenWorkingDiffTmpDirs: Array<string | undefined> = []

      const fakeTool = {
        id: 'codex',
        name: 'Codex',
        supportsIsolation: true,
        headless: { run: vi.fn() }
      } as unknown as CliTool

      let step1Started!: () => void
      let finishStep1!: () => void
      const step1StartedPromise = new Promise<void>((r) => { step1Started = r })
      let callCount = 0

      const manager = new PipelineManager({
        runsRoot: () => runsDir,
        libraryDirs: () => [{ dir: machinesDir, source: 'shared' }],
        headlessClis: () => ['codex'],
        enabledHeadlessClis: () => ['codex'],
        gitSetup: async () => ({ mode: 'none' }),
        deps: (proj) => {
          const liveDeps = createLivePipelineDeps(proj, {
            resolveIsolation: () => currentIso,
            resolveTmpDir: (_p, iso) => iso.tmpDir,
            getTool: (id) => (id === 'codex' ? fakeTool : undefined),
            isEnabled: () => true,
            shadowRoot: () => shadowDir,
            workingDiffFn: async (_target, opts) => {
              seenWorkingDiffTmpDirs.push(opts?.tmpDir)
              return ''
            },
            poolHandlesFn: (_cli, iso) => {
              seenPoolIsolations.push(iso)
              return false
            },
            startHeadlessRun: (_tool, options): HeadlessRun => {
              callCount += 1
              seenStartIsolations.push(options.isolation!)
              // Exercise live accountPool & workingDiff closures at step execution time
              liveDeps.accountPool('codex')
              void liveDeps.git.workingDiff({ mode: 'none' })
              if (callCount === 1) {
                step1Started()
                return {
                  result: new Promise((resolve) => {
                    finishStep1 = () =>
                      resolve({
                        ok: true,
                        sessionId: 's1',
                        structured: { done: true },
                        finalText: '{"done":true}',
                        costUsd: null,
                        warnings: [],
                        error: null
                      })
                  }),
                  cancel: async () => {}
                }
              }
              return {
                result: Promise.resolve({
                  ok: true,
                  sessionId: 's2',
                  structured: { done: true },
                  finalText: '{"done":true}',
                  costUsd: null,
                  warnings: [],
                  error: null
                }),
                cancel: async () => {}
              }
            }
          })
          return liveDeps
        }
      })

      await manager.start(projectPath, 'two-step', {})
      await step1StartedPromise

      // Pause after step1 so the run survives the mode switch with its original EngineDeps
      manager.pause(projectPath)
      finishStep1()
      await waitForStatus(manager, projectPath, 'paused')

      expect(seenStartIsolations).toHaveLength(1)
      expect(seenStartIsolations[0].isolated).toBe(currentIso.isolated)
      expect(seenPoolIsolations[0]?.isolated).toBe(currentIso.isolated)
      expect(seenWorkingDiffTmpDirs[0]).toBe(currentIso.isolated ? isoIso.tmpDir : undefined)

      // Flip live isolation context (simulating Standard <-> Isolated switch while paused)
      currentIso = expectedAfterSwitch

      // Resume the SAME paused run — EngineDeps closures must dynamically pick up the new live scope
      manager.resume(projectPath)
      await waitForStatus(manager, projectPath, 'finished')

      expect(seenStartIsolations).toHaveLength(2)
      expect(seenStartIsolations[1]).toBe(expectedAfterSwitch)
      expect(seenStartIsolations[1].isolated).toBe(expectedAfterSwitch.isolated)
      expect(seenPoolIsolations[1]).toBe(expectedAfterSwitch)
      expect(seenWorkingDiffTmpDirs[1]).toBe(expectedAfterSwitch.isolated ? isoIso.tmpDir : undefined)

      manager.forget(projectPath)
    })
  }
})

function stubProcessHandle(): ProcessHandle {
  return {
    pid: 12345,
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

describe('createLivePipelineDeps().runCheck isolation env', () => {
  for (const platform of ['win32', 'linux'] as const) {
    it(`passes isolated-home env and calls ensureIsolationDirectories for isolated projects, and leaves env undefined for Standard projects (${platform})`, async () => {
      const projectPath = platform === 'win32' ? 'E:\\Projects\\IsoPipeline' : '/home/dev/iso-pipeline'
      const userDir =
        platform === 'win32'
          ? 'E:\\Projects\\IsoPipeline\\.aide\\users\\HOST.User--12345678'
          : '/home/dev/iso-pipeline/.aide/users/user--12345678'
      const isoCtx = resolveProjectIsolationContext(projectPath, { isolated: true, platform, userDir })
      const stdCtx = resolveProjectIsolationContext(projectPath, { isolated: false, platform })

      const seenCalls: Array<Parameters<typeof runShellCommand>[0]> = []
      const ensureDirs = vi.fn()
      const baseEnv: NodeJS.ProcessEnv = {
        PATH: platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin',
        USERPROFILE: platform === 'win32' ? 'C:\\Users\\Host' : '/home/host',
        home: platform === 'win32' ? 'C:\\Users\\Host' : '/home/host',
        temp: platform === 'win32' ? 'C:\\HostTemp' : '/tmp',
        EXTRA_VAR: 'preserved'
      }

      let currentIso: ProjectIsolationContext = isoCtx
      const deps = createLivePipelineDeps(projectPath, {
        resolveIsolation: () => currentIso,
        ensureIsolationDirsFn: ensureDirs,
        platform,
        baseEnv,
        runShellCommandFn: (opts) => {
          seenCalls.push(opts)
          return stubProcessHandle()
        }
      })

      // 1. Isolated check run
      await deps.runCheck({
        commandLine: 'npm test',
        cwd: projectPath,
        timeoutMs: 10_000,
        label: 'check:test',
        onOutput: () => {}
      }).done

      expect(ensureDirs).toHaveBeenCalledTimes(1)
      expect(ensureDirs).toHaveBeenCalledWith(isoCtx)
      expect(seenCalls).toHaveLength(1)
      const isoEnv = seenCalls[0].env
      expect(isoEnv).toBeDefined()
      expect(isoEnv!.USERPROFILE).toBe(isoCtx.homeDir)
      expect(isoEnv!.HOME).toBe(isoCtx.homeDir)
      expect(isoEnv!.APPDATA).toBe(isoCtx.appDataDir)
      expect(isoEnv!.LOCALAPPDATA).toBe(isoCtx.localAppDataDir)
      expect(isoEnv!.XDG_DATA_HOME).toBe(isoCtx.xdgDataHome)
      expect(isoEnv!.XDG_CONFIG_HOME).toBe(isoCtx.xdgConfigHome)
      expect(isoEnv!.XDG_CACHE_HOME).toBe(isoCtx.xdgCacheHome)
      expect(isoEnv!.XDG_STATE_HOME).toBe(isoCtx.xdgStateHome)
      expect(isoEnv!.TMP).toBe(isoCtx.tmpDir)
      expect(isoEnv!.TEMP).toBe(isoCtx.tmpDir)
      expect(isoEnv!.TMPDIR).toBe(isoCtx.tmpDir)
      expect(isoEnv!.EXTRA_VAR).toBe('preserved')
      expect('home' in isoEnv!).toBe(false)
      expect('temp' in isoEnv!).toBe(false)
      if (platform === 'win32') {
        expect(isoEnv!.HOMEDRIVE).toBe('E:')
        expect(isoEnv!.HOMEPATH).toBe('\\Projects\\IsoPipeline\\.aide\\users\\HOST.User--12345678\\isolated-home')
      } else {
        expect('HOMEDRIVE' in isoEnv!).toBe(false)
        expect('HOMEPATH' in isoEnv!).toBe(false)
      }
      // baseEnv must not have been mutated in place
      expect(baseEnv.home).toBe(platform === 'win32' ? 'C:\\Users\\Host' : '/home/host')
      expect(baseEnv.temp).toBe(platform === 'win32' ? 'C:\\HostTemp' : '/tmp')

      // 2. Live switch to Standard on the same EngineDeps instance
      currentIso = stdCtx
      await deps.runCheck({
        commandLine: 'npm test',
        cwd: projectPath,
        timeoutMs: 10_000,
        label: 'check:test-std',
        onOutput: () => {}
      }).done

      expect(ensureDirs).toHaveBeenCalledTimes(1)
      expect(seenCalls).toHaveLength(2)
      expect(seenCalls[1].env).toBeUndefined()

      // 3. Live switch back to Isolated
      currentIso = isoCtx
      await deps.runCheck({
        commandLine: 'npm test',
        cwd: projectPath,
        timeoutMs: 10_000,
        label: 'check:test-iso-again',
        onOutput: () => {}
      }).done

      expect(ensureDirs).toHaveBeenCalledTimes(2)
      expect(seenCalls).toHaveLength(3)
      expect(seenCalls[2].env?.HOME).toBe(isoCtx.homeDir)
    })
  }

  it('spawns a real check command with isolated-home env and pre-created directories when isolated, vs host env when Standard', async () => {
    const probeScript =
      'const keys = ["USERPROFILE","HOME","APPDATA","LOCALAPPDATA","XDG_DATA_HOME","XDG_CONFIG_HOME","XDG_CACHE_HOME","XDG_STATE_HOME","TMP","TEMP","TMPDIR"];' +
      'const out = {}; for (const k of keys) out[k] = process.env[k] ?? null; process.stdout.write(JSON.stringify(out));'
    const cmd = `"${process.execPath}" -e "${probeScript.replace(/"/g, '\\"')}"`

    // Isolated project
    const isoProject = makeTempDir('aide-runcheck-iso-')
    const isoCtx = resolveProjectIsolationContext(isoProject, { isolated: true })
    expect(existsSync(isoCtx.homeDir)).toBe(false)

    let isoOut = ''
    const isoDeps = createLivePipelineDeps(isoProject, {
      resolveIsolation: () => isoCtx
    })
    const isoRes = await isoDeps.runCheck({
      commandLine: cmd,
      cwd: isoProject,
      timeoutMs: 15_000,
      label: 'check:real-iso',
      onOutput: (chunk) => { isoOut += chunk }
    }).done

    expect(isoRes.exitCode).toBe(0)
    expect(statSync(isoCtx.homeDir).isDirectory()).toBe(true)
    expect(statSync(isoCtx.appDataDir).isDirectory()).toBe(true)
    expect(statSync(isoCtx.localAppDataDir).isDirectory()).toBe(true)
    expect(statSync(isoCtx.tmpDir).isDirectory()).toBe(true)

    const observedIso = JSON.parse(isoOut.trim()) as Record<string, string | null>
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

    // Standard project
    const stdProject = makeTempDir('aide-runcheck-std-')
    const stdCtx = resolveProjectIsolationContext(stdProject, { isolated: false })
    const hypotheticalIsoHome = resolveProjectIsolationContext(stdProject, { isolated: true }).homeDir

    let stdOut = ''
    const stdDeps = createLivePipelineDeps(stdProject, {
      resolveIsolation: () => stdCtx
    })
    const stdRes = await stdDeps.runCheck({
      commandLine: cmd,
      cwd: stdProject,
      timeoutMs: 15_000,
      label: 'check:real-std',
      onOutput: (chunk) => { stdOut += chunk }
    }).done

    expect(stdRes.exitCode).toBe(0)
    expect(existsSync(hypotheticalIsoHome)).toBe(false)
    const observedStd = JSON.parse(stdOut.trim()) as Record<string, string | null>
    expect(observedStd.HOME).toBe(process.env.HOME ?? null)
    expect(observedStd.USERPROFILE).toBe(process.env.USERPROFILE ?? null)
  })

  it('createLiveSubagentStarter enforces model allowlists before invoking startHeadless (REQ-6)', async () => {
    const projectPath = makeTempDir('aide-subagent-starter-')
    const stdCtx = resolveProjectIsolationContext(projectPath, { isolated: false })
    const fakeTool = {
      id: 'open-code',
      name: 'OpenCode 2',
      supportsIsolation: true,
      headless: { run: vi.fn() }
    } as unknown as CliTool
    const startHeadlessRun = vi.fn<() => HeadlessRun>(() => ({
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
    }))

    const starter = createLiveSubagentStarter({
      getTool: () => fakeTool,
      resolveIsolation: () => stdCtx,
      isEnabled: () => true,
      getSharingConfig: () => ({
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free'],
        autoCheckModels: false
      }),
      startHeadlessRun
    })

    const baseOpts = {
      cwd: projectPath,
      runDir: projectPath,
      label: 'subagent:test',
      prompt: 'hi',
      permissions: 'read-only' as const
    }

    // Disallowed model fails cleanly without calling startHeadless.
    const rejected = await starter('open-code', { ...baseOpts, model: 'anthropic/claude-opus-5-5' }).result
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.code).toBe('failed')
    expect(rejected.error?.message).toContain('anthropic/claude-opus-5-5')
    expect(startHeadlessRun).not.toHaveBeenCalled()

    // Base-model match for OpenCode #variant and omitted model both succeed.
    const variantOk = await starter('open-code', { ...baseOpts, model: 'opencode/hy4-flash-free#high' }).result
    expect(variantOk.ok).toBe(true)
    const defaultOk = await starter('open-code', { ...baseOpts, model: undefined }).result
    expect(defaultOk.ok).toBe(true)
    expect(startHeadlessRun).toHaveBeenCalledTimes(2)
  })

  it('createLivePipelineDeps().startAgent enforces model allowlists as runtime defense-in-depth (REQ-7)', async () => {
    const projectPath = makeTempDir('aide-pipeline-deps-model-')
    const stdCtx = resolveProjectIsolationContext(projectPath, { isolated: false })
    const makeTool = (id: string) => ({
      id,
      name: id,
      supportsIsolation: true,
      headless: { run: vi.fn() }
    }) as unknown as CliTool
    const tools: Record<string, CliTool> = {
      'open-code': makeTool('open-code'),
      codex: makeTool('codex'),
      devin: makeTool('devin')
    }
    const startHeadlessRun = vi.fn<() => HeadlessRun>(() => ({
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
    }))

    const deps = createLivePipelineDeps(projectPath, {
      resolveIsolation: () => stdCtx,
      getTool: (id) => tools[id],
      isEnabled: () => true,
      getSharingConfig: (cli) => {
        if (cli === 'open-code') return { restrictModels: true, allowedModels: ['opencode/hy4-flash-free'], autoCheckModels: false }
        if (cli === 'codex') return { restrictModels: true, allowedModels: [], autoCheckModels: false }
        return { restrictModels: false, allowedModels: [], autoCheckModels: false }
      },
      startHeadlessRun
    })

    const baseReq = {
      cwd: projectPath,
      runDir: projectPath,
      label: 'step:test',
      prompt: 'hi',
      permissions: 'read-only' as const
    }

    // Disallowed model on restricted CLI fails without calling startHeadlessRun.
    const rejected = await deps.startAgent({ ...baseReq, cli: 'open-code', model: 'anthropic/claude-opus-5-5' }).result
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.code).toBe('failed')
    expect(rejected.error?.message).toContain('anthropic/claude-opus-5-5')

    // Default-only CLI rejects explicit model, allows omitted model.
    const defaultOnlyRejected = await deps.startAgent({ ...baseReq, cli: 'codex', model: 'gpt-5' }).result
    expect(defaultOnlyRejected.ok).toBe(false)
    expect(defaultOnlyRejected.error?.code).toBe('failed')
    expect(defaultOnlyRejected.error?.message).toContain('restricted to its default model only')
    expect(startHeadlessRun).not.toHaveBeenCalled()

    const defaultOnlyAllowed = await deps.startAgent({ ...baseReq, cli: 'codex', model: undefined }).result
    expect(defaultOnlyAllowed.ok).toBe(true)

    // OpenCode #variant matches base model in allowlist.
    const variantAllowed = await deps.startAgent({ ...baseReq, cli: 'open-code', model: 'opencode/hy4-flash-free#high' }).result
    expect(variantAllowed.ok).toBe(true)

    // Unrestricted CLI allows any explicit model.
    const unrestrictedAllowed = await deps.startAgent({ ...baseReq, cli: 'devin', model: 'anything' }).result
    expect(unrestrictedAllowed.ok).toBe(true)

    expect(startHeadlessRun).toHaveBeenCalledTimes(3)
  })
})
