import type { SavedSessionEntry } from '../config/appState'
import { assertToolAllowedInProject } from '../pty/cliTools/isolationGuard'
import { getDefaultTool, orderToolsWithDefault } from '../pty/cliTools/registry'
import type { CliTool } from '../pty/cliTools/types'

export interface StartupPickerCandidate extends SavedSessionEntry {
  key: string
  firstMessage: string
  mtime: number
  toolName: string
  available: boolean
  unavailableReason?: string
}

export interface StartupPickerToolOption {
  id: string
  name: string
  disabled?: boolean
  disabledReason?: string
}

export interface StartupPickerSelection {
  sessions: SavedSessionEntry[]
  newToolId: string
}

export interface BuildStartupPickerOptions {
  registeredTools: readonly CliTool[]
  activatedTools: readonly string[]
  globalDefaultId: string | null
  startupToolId?: string
  isolated: boolean
  savedTabs: readonly SavedSessionEntry[]
  resolveToolById: (id: string) => CliTool | undefined
}

/**
 * Pure StartupPicker tool-list and saved-candidate builder shared between
 * `terminal:create-initial` and unit tests.
 * - Marks tools with `supportsIsolation === false` as disabled with their reason in isolated projects.
 * - Falls back to the first supported activated CLI, or `plain-shell` when all activated CLIs are blocked.
 * - Marks saved tabs from inactive or isolation-blocked CLIs as unavailable with their reason.
 */
export function buildStartupPickerToolsAndSavedCandidates(opts: BuildStartupPickerOptions): {
  tools: StartupPickerToolOption[]
  defaultToolId: string
  savedCandidates: StartupPickerCandidate[]
} {
  const ordered = orderToolsWithDefault([...opts.registeredTools], opts.globalDefaultId)
  const tools: StartupPickerToolOption[] = ordered
    .filter((tool) => opts.activatedTools.includes(tool.id) || tool.id === opts.startupToolId)
    .map((tool) => {
      const check = assertToolAllowedInProject(tool, opts.isolated)
      return check.allowed
        ? { id: tool.id, name: tool.name }
        : { id: tool.id, name: tool.name, disabled: true, disabledReason: check.reason }
    })

  if (!tools.some((tool) => !tool.disabled)) {
    const fallback = getDefaultTool([...opts.activatedTools], opts.globalDefaultId, opts.isolated, opts.registeredTools)
    if (!tools.some((tool) => tool.id === fallback.id)) {
      tools.push({ id: fallback.id, name: fallback.name })
    }
  }

  const requestedToolId = opts.startupToolId ?? opts.globalDefaultId ?? undefined
  const defaultToolId = tools.some((tool) => tool.id === requestedToolId && !tool.disabled)
    ? requestedToolId!
    : (tools.find((tool) => !tool.disabled)?.id ?? tools[0].id)

  const savedCandidates: StartupPickerCandidate[] = opts.savedTabs.map((entry, index) => {
    const tool = opts.resolveToolById(entry.toolId)
    const isActive = !!tool && (tool.id === 'plain-shell' || opts.activatedTools.includes(tool.id))
    const isoCheck = tool
      ? assertToolAllowedInProject(tool, opts.isolated)
      : { allowed: false as const, reason: 'CLI is not active' }
    const available = isActive && isoCheck.allowed
    return {
      ...entry,
      key: `saved:${index}`,
      firstMessage: '',
      mtime: 0,
      toolName: tool?.name ?? entry.toolId,
      available,
      unavailableReason: available
        ? undefined
        : (!isActive ? 'CLI is not active' : (!isoCheck.allowed ? isoCheck.reason : undefined))
    }
  })

  return { tools, defaultToolId, savedCandidates }
}

/**
 * Pure selection resolver for StartupPicker confirmation, rejecting disabled
 * tools and unavailable candidates even if requested by the renderer.
 */
export function selectStartupPickerChoice(
  context: {
    candidates: readonly StartupPickerCandidate[]
    tools: readonly StartupPickerToolOption[]
    defaultToolId: string
  },
  selectedKeys: readonly string[],
  requestedToolId: string
): StartupPickerSelection {
  const selected = new Set(selectedKeys)
  const sessions = context.candidates
    .filter((candidate) => candidate.available && selected.has(candidate.key) && candidate.sessionId)
    .map(({ sessionId, title, toolId }) => ({ sessionId, title, toolId }))
  const newToolId = context.tools.some((tool) => tool.id === requestedToolId && !tool.disabled)
    ? requestedToolId
    : context.defaultToolId
  return { sessions, newToolId }
}
