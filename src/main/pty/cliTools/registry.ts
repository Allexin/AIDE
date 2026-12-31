import type { CliTool } from './types'
import { assertToolAllowedInProject } from './isolationGuard'
import { claudeCodeTool } from './claudeCode'
import { qwenCodeTool } from './qwenCode'
import { openCodeTool } from './openCode'
import { cursorAgentTool } from './cursorAgent'
import { codexTool } from './codex'
import { devinTool } from './devin'
import { antigravityTool } from './antigravity'
import { plainShellTool } from './plainShell'

export { assertToolAllowedInProject, ToolIsolationError, type ToolIsolationCheck } from './isolationGuard'

/** AI CLI tools that users can activate (shown in settings, require install). */
const cliToolRegistry: CliTool[] = [
  claudeCodeTool, qwenCodeTool, openCodeTool, cursorAgentTool, codexTool, devinTool, antigravityTool
]

/** Always-available built-in tools (not user-activatable, used as fallback). */
const builtinTools: CliTool[] = [plainShellTool]

export function getRegisteredTools(): CliTool[] {
  return cliToolRegistry
}

export function getToolById(id: string): CliTool | undefined {
  return [...cliToolRegistry, ...builtinTools].find((t) => t.id === id)
}

export function orderToolsWithDefault<T extends { id: string }>(
  tools: T[],
  defaultToolId: string | null | undefined
): T[] {
  if (!defaultToolId) return tools
  const idx = tools.findIndex((t) => t.id === defaultToolId)
  if (idx <= 0) return tools
  return [tools[idx], ...tools.slice(0, idx), ...tools.slice(idx + 1)]
}

export function getDefaultTool(
  activatedTools: string[],
  preferredDefaultId?: string | null,
  isolated = false,
  registeredTools: readonly CliTool[] = cliToolRegistry
): CliTool {
  if (preferredDefaultId && activatedTools.includes(preferredDefaultId)) {
    const preferred = registeredTools.find((t) => t.id === preferredDefaultId)
    if (preferred && assertToolAllowedInProject(preferred, isolated).allowed) return preferred
  }
  const first = registeredTools.find(
    (t) => activatedTools.includes(t.id) && assertToolAllowedInProject(t, isolated).allowed
  )
  return first ?? plainShellTool
}
