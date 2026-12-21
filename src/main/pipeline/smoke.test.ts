import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PipelineManager, type ManagerEnvironment } from './manager'
import { ENGINE_VERSION } from './engine/compat'
import type { MachineDefinition } from './engine/types'
import { MAX_SMOKE_CHECK_BUFFER_BYTES, smokeTestMachine } from './smoke'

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
