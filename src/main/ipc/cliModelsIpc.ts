import type {
  CliModelCacheEntry,
  CliModelSharingConfig,
  CliModelsState,
  CliModelsStateEntry,
  CliModelsSummary,
  RefreshCliModelsResult
} from '../../shared/cliModelsTypes'
import { getCliModelSharingConfig, updateCliModelSharingConfig } from '../config/appConfig'
import { getActivatedTools, getDefaultToolId } from '../config/appState'
import { getClaudeCodeModelAliases, supportsModelAutoCheck } from '../models/cliModelDiscovery'
import { computeCliModelDiff, getCliModelCatalog } from '../models/modelCatalogStore'
import {
  broadcastCliModelsStatus,
  getCliModelsSummary,
  markCliModelsSeen,
  refreshCliModels
} from '../models/modelUpdateChecker'
import { getRegisteredTools, orderToolsWithDefault } from '../pty/cliTools/registry'

export interface CliModelsStateTool {
  readonly id: string
  readonly name: string
  readonly headless?: unknown
}

export interface CliModelsIpcDeps {
  getRegisteredTools?: () => readonly CliModelsStateTool[]
  getActivatedTools?: () => readonly string[]
  getDefaultToolId?: () => string | null
  orderToolsWithDefault?: <T extends { id: string }>(
    tools: T[],
    defaultToolId: string | null | undefined
  ) => T[]
  getCliModelSharingConfig?: (toolId: string) => CliModelSharingConfig
  updateCliModelSharingConfig?: (
    toolId: string,
    patch: Partial<CliModelSharingConfig>
  ) => CliModelSharingConfig
  getCliModelCatalog?: (toolId: string) => CliModelCacheEntry | null
  supportsModelAutoCheck?: (cliId: string) => boolean
  getClaudeCodeModelAliases?: typeof getClaudeCodeModelAliases
  getCliModelsSummary?: () => CliModelsSummary
  broadcastCliModelsStatus?: (opts?: { onlyIfChanged?: boolean }) => CliModelsSummary
  refreshCliModels?: (cliId: string) => Promise<RefreshCliModelsResult>
  markCliModelsSeen?: (cliId: string) => CliModelCacheEntry | null
}

export interface CliModelsIpcHandlers {
  getState: () => CliModelsState
  updateConfig: (toolId: string, patch: Partial<CliModelSharingConfig>) => CliModelsState
  refresh: (toolId: string) => Promise<{ result: RefreshCliModelsResult; state: CliModelsState }>
  markSeen: (toolId: string) => CliModelsState
  getSummary: () => CliModelsSummary
}

/**
 * Builds the Settings -> CLI Shared Models state snapshot across all activated
 * headless CLIs (ordered with the default tool first).
 *
 * When `claude-code` has no cached catalog yet, supplies the built-in Claude Code
 * aliases with `source: 'aliases'` so standard aliases are immediately selectable.
 */
export function buildCliModelsState(deps?: CliModelsIpcDeps): CliModelsState {
  const registered = [...(deps?.getRegisteredTools ?? getRegisteredTools)()]
  const activated = (deps?.getActivatedTools ?? getActivatedTools)()
  const defaultToolId = (deps?.getDefaultToolId ?? getDefaultToolId)()
  const orderTools = deps?.orderToolsWithDefault ?? orderToolsWithDefault
  const getSharing = deps?.getCliModelSharingConfig ?? getCliModelSharingConfig
  const getCatalog = deps?.getCliModelCatalog ?? getCliModelCatalog
  const supportsAutoCheck = deps?.supportsModelAutoCheck ?? supportsModelAutoCheck
  const getClaudeAliases = deps?.getClaudeCodeModelAliases ?? getClaudeCodeModelAliases
  const getSummary = deps?.getCliModelsSummary ?? getCliModelsSummary

  const ordered = orderTools(registered, defaultToolId)
  const clis: CliModelsStateEntry[] = []

  for (const tool of ordered) {
    if (!tool.headless || !activated.includes(tool.id)) continue
    const config = getSharing(tool.id)
    const catalog = getCatalog(tool.id)
    const diff = computeCliModelDiff(catalog, config.allowedModels, { cliId: tool.id })
    const useClaudeAliasesFallback = !catalog && tool.id === 'claude-code'
    const models = useClaudeAliasesFallback ? getClaudeAliases() : (catalog?.models ?? [])
    const source = useClaudeAliasesFallback ? 'aliases' : (catalog?.source ?? null)

    clis.push({
      cliId: tool.id,
      cliName: tool.name,
      supportsAutoCheck: supportsAutoCheck(tool.id),
      config,
      models,
      source,
      lastCheckedAt: catalog?.lastCheckedAt ?? null,
      lastError: catalog?.lastError ?? null,
      missingAllowedModels: diff.missingAllowedModels,
      newModelIds: diff.newModelIds
    })
  }

  return {
    clis,
    summary: getSummary()
  }
}

function validateRegisteredHeadlessToolId(
  toolId: unknown,
  deps?: CliModelsIpcDeps
): { ok: true; cliId: string } | { ok: false; cliId: string; error: string } {
  if (typeof toolId !== 'string') {
    return {
      ok: false,
      cliId: '',
      error: 'Invalid CLI tool id: expected a non-empty string'
    }
  }
  const normalizedId = toolId.trim()
  if (!normalizedId) {
    return {
      ok: false,
      cliId: '',
      error: 'Invalid CLI tool id: expected a non-empty string'
    }
  }
  const registered = (deps?.getRegisteredTools ?? getRegisteredTools)()
  if (!registered.some((t) => Boolean(t.headless) && t.id === normalizedId)) {
    return {
      ok: false,
      cliId: normalizedId,
      error: `Unknown or non-headless CLI tool id: "${normalizedId}"`
    }
  }
  return { ok: true, cliId: normalizedId }
}

function isPlainObject(value: unknown): value is Partial<CliModelSharingConfig> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function createCliModelsIpcHandlers(deps?: CliModelsIpcDeps): CliModelsIpcHandlers {
  return {
    getState: () => buildCliModelsState(deps),
    updateConfig: (toolId, patch) => {
      const validated = validateRegisteredHeadlessToolId(toolId, deps)
      if (!validated.ok) {
        throw new Error(validated.error)
      }
      if (!isPlainObject(patch)) {
        throw new Error('Invalid CLI model sharing config patch: expected a plain object')
      }
      const updateConfig = deps?.updateCliModelSharingConfig ?? updateCliModelSharingConfig
      const broadcastStatus = deps?.broadcastCliModelsStatus ?? broadcastCliModelsStatus
      updateConfig(validated.cliId, patch)
      broadcastStatus({ onlyIfChanged: false })
      return buildCliModelsState(deps)
    },
    refresh: async (toolId) => {
      const validated = validateRegisteredHeadlessToolId(toolId, deps)
      if (!validated.ok) {
        return {
          result: {
            ok: false,
            cliId: validated.cliId,
            entry: null,
            diff: { missingAllowedModels: [], newModelIds: [] },
            error: validated.error
          },
          state: buildCliModelsState(deps)
        }
      }
      const refresh = deps?.refreshCliModels ?? refreshCliModels
      const result = await refresh(validated.cliId)
      return { result, state: buildCliModelsState(deps) }
    },
    markSeen: (toolId) => {
      const validated = validateRegisteredHeadlessToolId(toolId, deps)
      if (!validated.ok) {
        throw new Error(validated.error)
      }
      const markSeen = deps?.markCliModelsSeen ?? markCliModelsSeen
      markSeen(validated.cliId)
      return buildCliModelsState(deps)
    },
    getSummary: () => (deps?.getCliModelsSummary ?? getCliModelsSummary)()
  }
}
