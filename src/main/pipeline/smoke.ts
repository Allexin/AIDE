import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import {
  resolveProjectIsolationContext,
  resolveProjectTmpDir,
  type ensureIsolationDirectories,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import { assertToolAllowedInProject } from '../pty/cliTools/isolationGuard'
import { getToolById } from '../pty/cliTools/registry'
import { buildIsolatedShellEnv, runShellCommand, type ProcessResult } from './processRunner'
import { commandRefs } from './engine/expressions'
import { startHeadless } from './headless'
import type { PipelineManager } from './manager'
import { walkSteps, type Step } from '../../shared/pipelineMachine'

/**
 * `pipeline_smoke` (plan §2.2 step 5, redesigned in docs/mcp-tools-redesign-spec.md §3.1):
 * Is this machine executable on this computer and account? Fails closed if
 * validation fails; verifies every CLI is installed and headless-capable,
 * optionally pings each agent CLI, and runs every parameter-free check command
 * with bounded output capture and AbortSignal support.
 */

export const DEFAULT_SMOKE_CHECK_TIMEOUT_MS = 120_000
export const MAX_SMOKE_CHECK_BUFFER_BYTES = 32 * 1024

const PING_SCHEMA = { type: 'object', additionalProperties: false, required: ['reply'], properties: { reply: { type: 'string' } } }

export interface SmokeCliResult {
  cli: string
  name?: string
  ok: boolean
  status: 'installed' | 'answered' | 'failed' | 'aborted'
  structured?: unknown
  error?: string
}

export interface SmokeCheckResult {
  id: string
  command: string
  status: 'passed' | 'failed' | 'skipped' | 'aborted'
  exitCode?: number | null
  tail?: string
  reason?: string
}

export interface SmokeResult {
  machineId: string
  ok: boolean
  error?: string
  validation: {
    ok: boolean
    errors: string[]
  }
  clis: SmokeCliResult[]
  checks: SmokeCheckResult[]
}

export interface SmokeTestOptions {
  isEnabled?: (cli: string) => boolean
  signal?: AbortSignal
  checkTimeoutMs?: number
  resolveIsolation?: (projectPath: string) => ProjectIsolationContext
  runShellCommandFn?: typeof runShellCommand
  ensureIsolationDirsFn?: typeof ensureIsolationDirectories
  platform?: NodeJS.Platform
  baseEnv?: NodeJS.ProcessEnv
}

function appendRollingTailUtf8(current: Buffer, chunk: string, maxBytes: number): Buffer {
  const chunkBuf = Buffer.from(chunk, 'utf8')
  if (chunkBuf.length === 0) return current
  let sliced: Buffer
  if (chunkBuf.length >= maxBytes) {
    sliced = chunkBuf.subarray(chunkBuf.length - maxBytes)
  } else if (current.length + chunkBuf.length > maxBytes) {
    const combined = Buffer.concat([current, chunkBuf])
    sliced = combined.subarray(combined.length - maxBytes)
  } else {
    return Buffer.concat([current, chunkBuf])
  }
  // Advance past any leading UTF-8 continuation bytes so decoding never emits U+FFFD.
  let start = 0
  while (start < sliced.length && (sliced[start] & 0xc0) === 0x80) start++
  return Buffer.from(start > 0 ? sliced.subarray(start) : sliced)
}

export async function smokeTestMachine(
  manager: PipelineManager,
  projectPath: string,
  machineId: string,
  pingAgents: boolean,
  options: SmokeTestOptions = {}
): Promise<SmokeResult> {
  const { isEnabled, signal } = options
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_SMOKE_CHECK_TIMEOUT_MS

  const entry = manager.machineEntry(projectPath, machineId)
  if (!entry) {
    const message = `Unknown machine "${machineId}".`
    return {
      machineId,
      ok: false,
      error: message,
      validation: { ok: false, errors: [message] },
      clis: [],
      checks: []
    }
  }

  const { machine } = entry
  const validation = manager.validate(entry)
  if (validation.errors.length > 0) {
    // Fail closed: do not run shell checks or agent pings when validation failed.
    return {
      machineId,
      ok: false,
      validation: { ok: false, errors: validation.errors },
      clis: [],
      checks: []
    }
  }

  const steps: Step[] = []
  walkSteps(machine.steps, (step) => { steps.push(step) })

  const cliIds = new Set<string>()
  for (const step of steps) {
    if (step.type === 'agent') cliIds.add(step.cli ?? machine.defaults?.cli ?? '')
    if (step.type === 'commit' && step.review === 'agent') cliIds.add(step.reviewer?.cli ?? machine.defaults?.cli ?? '')
  }

  const resolveIso = options.resolveIsolation ?? resolveProjectIsolationContext
  const runShell = options.runShellCommandFn ?? runShellCommand
  const liveIsolation = (): ProjectIsolationContext => resolveIso(projectPath)
  const clis: SmokeCliResult[] = []
  for (const cli of [...cliIds].filter(Boolean)) {
    const isolationCtx = liveIsolation()
    if (signal?.aborted) {
      clis.push({ cli, ok: false, status: 'aborted', error: 'Aborted.' })
      continue
    }
    const tool = getToolById(cli)
    if (!tool) {
      clis.push({ cli, ok: false, status: 'failed', error: `CLI "${cli}" is not registered in AIDE.` })
      continue
    }
    const isoCheck = assertToolAllowedInProject(tool, isolationCtx.isolated)
    if (!isoCheck.allowed) {
      clis.push({ cli, name: tool.name, ok: false, status: 'failed', error: isoCheck.reason })
      continue
    }
    if (!tool.headless) {
      clis.push({ cli, name: tool.name, ok: false, status: 'failed', error: `${tool.name} has no headless support.` })
      continue
    }
    if (isEnabled && !isEnabled(cli)) {
      clis.push({ cli, name: tool.name, ok: false, status: 'failed', error: `${tool.name} ("${cli}") is disabled in AIDE Settings.` })
      continue
    }
    const problem = tool.installProblem ? await tool.installProblem() : (await tool.isInstalled() ? null : 'not installed')
    if (signal?.aborted) {
      clis.push({ cli, name: tool.name, ok: false, status: 'aborted', error: 'Aborted.' })
      continue
    }
    if (problem) {
      clis.push({ cli, name: tool.name, ok: false, status: 'failed', error: problem })
      continue
    }
    if (!pingAgents) {
      clis.push({ cli, name: tool.name, ok: true, status: 'installed' })
      continue
    }

    const runDir = mkdtempSync(join(resolveProjectTmpDir(projectPath, isolationCtx), 'aide-smoke-'))
    const run = startHeadless(tool, {
      cwd: projectPath,
      runDir,
      isolation: isolationCtx,
      prompt: 'Reply with the single word "ok" in the reply field. Do nothing else.',
      permissions: 'read-only',
      outputSchema: PING_SCHEMA,
      timeoutMs: 180_000,
      label: `smoke:${cli}`
    })
    const onAbort = (): void => { void run.cancel() }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const result = await run.result
      if (signal?.aborted || result.error?.code === 'cancelled') {
        clis.push({ cli, name: tool.name, ok: false, status: 'aborted', error: 'Aborted.' })
      } else if (result.ok) {
        clis.push({ cli, name: tool.name, ok: true, status: 'answered', structured: result.structured })
      } else {
        clis.push({
          cli,
          name: tool.name,
          ok: false,
          status: 'failed',
          error: `${result.error?.code ?? 'error'} — ${result.error?.message ?? 'unknown error'}`
        })
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      rmSync(runDir, { recursive: true, force: true })
    }
  }

  const checks: SmokeCheckResult[] = []
  for (const step of steps) {
    if (step.type !== 'check') continue
    const id = step.id
    // Params and outputs exist only in a run; running the template text would fail for the wrong reason.
    if (commandRefs(step.command).length) {
      checks.push({
        id,
        command: step.command,
        status: 'skipped',
        reason: 'Takes run values (params/outputs); test it in a run.'
      })
      continue
    }
    if (signal?.aborted) {
      checks.push({ id, command: step.command, status: 'aborted', reason: 'Aborted.' })
      continue
    }

    const env = buildIsolatedShellEnv(liveIsolation(), {
      baseEnv: options.baseEnv,
      platform: options.platform,
      ensureDirs: options.ensureIsolationDirsFn
    })
    let outputBuf: Buffer = Buffer.alloc(0)
    const handle = runShell({
      commandLine: step.command,
      cwd: projectPath,
      ...(env ? { env } : {}),
      timeoutMs: checkTimeoutMs,
      label: `smoke:${id}`,
      onStdout: (chunk) => { outputBuf = appendRollingTailUtf8(outputBuf, chunk, MAX_SMOKE_CHECK_BUFFER_BYTES) },
      onStderr: (chunk) => { outputBuf = appendRollingTailUtf8(outputBuf, chunk, MAX_SMOKE_CHECK_BUFFER_BYTES) }
    })
    const onAbort = (): void => { void handle.cancel() }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    let exit: ProcessResult
    try {
      exit = await handle.done
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }

    if (signal?.aborted || exit.cancelled) {
      checks.push({ id, command: step.command, status: 'aborted', reason: 'Aborted.' })
      continue
    }
    if (exit.exitCode === 0 && !exit.timedOut && !exit.spawnError) {
      checks.push({ id, command: step.command, status: 'passed', exitCode: 0 })
      continue
    }

    const tail = outputBuf.toString('utf8').trim()
    const reason = exit.timedOut
      ? `Timed out after ${checkTimeoutMs} ms.`
      : exit.spawnError ?? undefined
    checks.push({
      id,
      command: step.command,
      status: 'failed',
      exitCode: exit.exitCode,
      ...(tail ? { tail } : {}),
      ...(reason ? { reason } : {})
    })
  }

  const ok = !signal?.aborted
    && clis.every((c) => c.ok)
    && checks.every((c) => c.status === 'passed' || c.status === 'skipped')

  return {
    machineId,
    ok,
    validation: { ok: true, errors: [] },
    clis,
    checks
  }
}
