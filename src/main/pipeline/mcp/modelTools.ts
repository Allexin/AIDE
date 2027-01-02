import { getCliModelSharingConfig, type CliModelSharingConfig } from '../../config/appConfig'
import { CLAUDE_CODE_MODEL_ALIASES } from '../../models/cliModelDiscovery'
import { matchModelQuery, type CliModelInfo } from '../../models/modelAllowlist'
import { getCliModelCatalog, type CliModelCacheEntry } from '../../models/modelCatalogStore'
import type { ToolContext, ToolDefinition } from './protocol'

export interface ModelToolCliEntry {
  id: string
  name: string
}

export interface SharedCliModelsView {
  restricted: boolean
  models: CliModelInfo[]
}

export interface ModelListCliResult {
  id: string
  name: string
  restricted: boolean
  defaultAllowed: true
  models: CliModelInfo[]
}

export interface ModelToolEnvironment {
  /**
   * Returns enabled, installed, project-allowed headless CLIs for the project.
   * Must not spawn live model-listing CLI subprocesses.
   */
  listClis?: (projectPath: string) => Promise<ModelToolCliEntry[]> | ModelToolCliEntry[]
  /** Per-CLI model sharing config lookup (defaults to `getCliModelSharingConfig`). */
  getSharingConfig?: (cliId: string) => CliModelSharingConfig
  /** Per-CLI cached catalog lookup (defaults to `getCliModelCatalog`). */
  getCatalog?: (cliId: string) => CliModelCacheEntry | null
  /** Optional project-level CLI isolation/allowance check. */
  checkCliAllowed?: (
    projectPath: string,
    cliId: string
  ) => { allowed: true } | { allowed: false; reason: string }
}

/**
 * Resolves the user-shared allowed models for a single CLI using only persisted
 * sharing config and cached catalog metadata (with `CLAUDE_CODE_MODEL_ALIASES`
 * as metadata lookup fallback for `claude-code` when uncached).
 *
 * When the CLI is unconfigured (`restrictModels !== true`), returns
 * `{ restricted: false, models: [] }`.
 */
export function resolveSharedCliModels(
  cliId: string,
  sharing: CliModelSharingConfig,
  catalog: CliModelCacheEntry | null
): SharedCliModelsView {
  if (!sharing.restrictModels) {
    return { restricted: false, models: [] }
  }

  const metaById = new Map<string, CliModelInfo>()
  if (cliId === 'claude-code') {
    for (const alias of CLAUDE_CODE_MODEL_ALIASES) {
      metaById.set(alias.id, alias)
    }
  }
  if (catalog) {
    for (const item of catalog.models) {
      metaById.set(item.id, item)
    }
  }

  const models: CliModelInfo[] = []
  const seen = new Set<string>()
  for (const rawId of sharing.allowedModels) {
    const id = rawId.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const meta = metaById.get(id)
    const entry: CliModelInfo = { id }
    if (meta?.name) entry.name = meta.name
    if (meta?.provider) entry.provider = meta.provider
    models.push(entry)
  }

  return { restricted: true, models }
}

export function buildModelTools(env: () => ModelToolEnvironment | undefined): ToolDefinition[] {
  return [
    {
      name: 'models_list',
      description:
        'List enabled, installed headless CLIs and their user-shared allowed models from cached configuration (zero live CLI subprocess calls). ' +
        'Call this before choosing a CLI or model for subagents, pipelines, or plans. ' +
        'Filter by optional cli id or normalized search query (e.g. "Opus", "hy4.1"). ' +
        'When restricted is true, only listed models (or omitting model for the CLI default) are allowed; never bypass disabled CLIs or model allowlists via shell.',
      inputSchema: {
        type: 'object',
        properties: {
          cli: {
            type: 'string',
            description: 'Optional enabled CLI id to filter results to one CLI.'
          },
          query: {
            type: 'string',
            description: 'Optional case-insensitive search query matched across model id, display name, and provider (normalizes separators and minor version suffixes).'
          }
        },
        additionalProperties: false
      },
      handler: async (args, context: ToolContext) => {
        const runtime = env()
        if (!runtime?.listClis) {
          return { text: 'Model catalog is not available in this AIDE instance.', isError: true }
        }
        if (args.cli !== undefined && typeof args.cli !== 'string') {
          return { text: '"cli" must be a string.', isError: true }
        }
        if (args.query !== undefined && typeof args.query !== 'string') {
          return { text: '"query" must be a string.', isError: true }
        }

        const cliFilter = typeof args.cli === 'string' ? args.cli.trim() : ''
        const queryFilter = typeof args.query === 'string' ? args.query.trim() : ''
        const getSharingConfig = runtime.getSharingConfig ?? getCliModelSharingConfig
        const getCatalog = runtime.getCatalog ?? getCliModelCatalog

        const available = await runtime.listClis(context.projectPath)
        const clis: ModelListCliResult[] = []

        for (const cli of available) {
          if (runtime.checkCliAllowed && !runtime.checkCliAllowed(context.projectPath, cli.id).allowed) {
            continue
          }
          if (cliFilter && cli.id !== cliFilter) {
            continue
          }

          const sharing = getSharingConfig(cli.id)
          const catalog = getCatalog(cli.id)
          const resolved = resolveSharedCliModels(cli.id, sharing, catalog)
          const models = queryFilter
            ? resolved.models.filter((model) => matchModelQuery(model, queryFilter))
            : resolved.models

          if (queryFilter && models.length === 0) {
            continue
          }

          clis.push({
            id: cli.id,
            name: cli.name,
            restricted: resolved.restricted,
            defaultAllowed: true,
            models
          })
        }

        return { text: JSON.stringify({ clis }) }
      }
    }
  ]
}
