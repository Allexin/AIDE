import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import type { CliTool } from '../pty/cliTools/types'
import type { HeadlessRun } from './headless/types'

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

import { createLivePipelineDeps } from './index'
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
