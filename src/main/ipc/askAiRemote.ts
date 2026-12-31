import { assertToolAllowedInProject } from '../pty/cliTools/isolationGuard'
import { orderToolsWithDefault } from '../pty/cliTools/registry'
import type { CliTool } from '../pty/cliTools/types'
import type { SessionTabInfo } from '../pty/ptyManager'
import type { CliToolOptionItem } from '../../shared/cliToolSelection'

export interface AskAiRemotePtyTarget {
  isIsolated(): boolean
  createNewSessionWithPrompt(
    prompt: string,
    toolId?: string,
    activatedTools?: string[]
  ): Promise<SessionTabInfo>
}

/**
 * Build the activated CLI list for Settings -> Remote Access "Ask AI",
 * marking isolation-unsupported tools as disabled with their reason when the
 * target editor window is an Isolated project.
 */
export function buildSettingsAskAiTools(
  registeredTools: readonly CliTool[],
  activatedTools: readonly string[],
  defaultToolId: string | null,
  isolated: boolean
): CliToolOptionItem[] {
  return orderToolsWithDefault([...registeredTools], defaultToolId)
    .filter((t) => activatedTools.includes(t.id))
    .map((t) => {
      const check = assertToolAllowedInProject(t, isolated)
      return {
        id: t.id,
        name: t.name,
        supportsIsolation: t.supportsIsolation !== false,
        ...(!check.allowed ? { disabledInProject: true, disabledReason: check.reason } : {})
      }
    })
}

/**
 * Enforce §4 isolation guards before spawning the `settings:ask-ai-remote`
 * helper session. Returns `null` without spawning when the requested CLI is
 * blocked in an Isolated project.
 */
export async function executeAskAiRemote(
  toolId: string,
  prompt: string,
  activatedTools: string[],
  ptyMgr: AskAiRemotePtyTarget,
  resolveToolById: (id: string) => CliTool | undefined
): Promise<SessionTabInfo | null> {
  const requestedTool = resolveToolById(toolId)
  if (requestedTool && !assertToolAllowedInProject(requestedTool, ptyMgr.isIsolated()).allowed) {
    return null
  }
  return ptyMgr.createNewSessionWithPrompt(prompt, toolId, activatedTools)
}
