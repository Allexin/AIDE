import type { CliTool } from './types'

export type ToolIsolationCheck =
  | { allowed: true }
  | { allowed: false; reason: string }

/**
 * Thrown when an operation attempts to launch or resume a CLI that declares
 * `supportsIsolation === false` inside an Isolated project.
 */
export class ToolIsolationError extends Error {
  readonly code = 'TOOL_ISOLATION_BLOCKED'

  constructor(message: string) {
    super(message)
    this.name = 'ToolIsolationError'
  }
}

/**
 * Unified §4 isolation guard. In an isolated project, blocks any CLI tool that
 * explicitly declares `supportsIsolation === false` and returns a clear reason.
 * Standard projects (`isolated === false`) allow all tools unchanged.
 */
export function assertToolAllowedInProject(
  tool: Pick<CliTool, 'id' | 'name' | 'supportsIsolation' | 'isolationUnsupportedReason'>,
  isolated: boolean
): ToolIsolationCheck {
  if (!isolated || tool.supportsIsolation !== false) {
    return { allowed: true }
  }
  const reason = tool.isolationUnsupportedReason?.trim()
  return {
    allowed: false,
    reason: reason || `${tool.name} is not supported in Isolated projects.`
  }
}
