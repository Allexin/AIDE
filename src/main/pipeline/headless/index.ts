import { join } from 'path'
import {
  buildBaseIsolationEnv,
  ensureIsolationDirectories,
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { assertToolAllowedInProject, ToolIsolationError } from '../../pty/cliTools/isolationGuard'
import type { CliTool } from '../../pty/cliTools/types'
import { failedRun } from './common'
import type { HeadlessRun, HeadlessRunOptions } from './types'

export type { HeadlessRun, HeadlessRunOptions, HeadlessResult, HeadlessCapability, PermissionProfile } from './types'

/**
 * Resolve the persistent state directory for a headless CLI run:
 * - Isolated projects: `<project>/.aide/users/<userHash>/headless/<toolId>`
 * - Standard projects: `<userData>/headless/<toolId>`
 * Electron is required lazily so adapters stay testable without it.
 */
export function headlessStateDirOf(
  tool: Pick<CliTool, 'id'>,
  isolation?: ProjectIsolationContext | null,
  getUserDataDir?: () => string
): string {
  if (isolation?.isolated && isolation.headlessDir) {
    return join(isolation.headlessDir, tool.id)
  }
  const userData =
    getUserDataDir?.() ??
    (require('electron') as typeof import('electron')).app.getPath('userData')
  return join(userData, 'headless', tool.id)
}

/**
 * Start a headless run of `tool`.
 *
 * Enforces §4 isolation guards (`assertToolAllowedInProject`) before spawning any
 * process — throwing a clear error if `tool.supportsIsolation === false` in an
 * isolated project. For isolated projects, routes `stateDir` under
 * `<project>/.aide/users/<userHash>/headless/<toolId>` and applies base + tool
 * isolation environment overrides.
 */
export function startHeadless(
  tool: CliTool,
  options: Omit<HeadlessRunOptions, 'env'> & { env?: NodeJS.ProcessEnv }
): HeadlessRun {
  const isolation =
    options.isolation ??
    (options.cwd ? resolveProjectIsolationContext(options.cwd) : undefined)
  const isolated = Boolean(isolation?.isolated)

  const check = assertToolAllowedInProject(tool, isolated)
  if (!check.allowed) {
    throw new ToolIsolationError(check.reason)
  }

  if (!tool.headless) return failedRun('not_installed', `${tool.name} does not support headless runs`)

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (isolated && isolation) {
    ensureIsolationDirectories(isolation)
    Object.assign(env, buildBaseIsolationEnv(isolation))
  }
  if (options.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }
  }
  const toolEnv = tool.getEnvOverrides?.()
  if (toolEnv) Object.assign(env, toolEnv)
  if (isolated && isolation && tool.getIsolationEnvOverrides) {
    const isoOverrides = tool.getIsolationEnvOverrides(isolation)
    for (const [k, v] of Object.entries(isoOverrides)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }
  }

  return tool.headless.run({
    ...options,
    isolation,
    env,
    stateDir: options.stateDir ?? headlessStateDirOf(tool, isolation)
  })
}
