import type {
  CliModelCatalogSource,
  CliModelSharingConfig,
  CliModelsState,
  CliModelsStateEntry,
  CliModelsSummary
} from '../../../../shared/cliModelsTypes'

export interface CliModelsStatusSensor {
  label: string
  tooltip: string
  severity: 'warning' | 'info'
  targetCliId: string | null
}

export interface SharedModelRow {
  id: string
  name?: string
  provider?: string
  checked: boolean
  isNew: boolean
  unavailable: boolean
}

export interface SharedModelGroup {
  provider: string | null
  rows: SharedModelRow[]
}

const SEP_STRIP_RE = /[\s\-_/.:()]+/g

function sanitizeModelIdList(ids: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    const cleaned = raw.trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
  }
  return result
}

function inferProviderFromId(id: string): string | undefined {
  const slashIndex = id.indexOf('/')
  if (slashIndex <= 0) return undefined
  const prefix = id.slice(0, slashIndex).trim()
  return prefix || undefined
}

function normalizeOpenCodeBaseId(id: string): string {
  const hashIndex = id.indexOf('#')
  return hashIndex >= 0 ? id.slice(0, hashIndex).trim() : id
}

function rowMatchesSearchQuery(row: SharedModelRow, query: string): boolean {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  if (tokens.length === 0) return true

  const rawFields = [row.id, row.name, row.provider].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  )
  if (rawFields.length === 0) return false

  const lowerFields = rawFields.map((field) => field.toLowerCase())
  const compactFields = lowerFields.map((field) => field.replace(SEP_STRIP_RE, ''))

  return tokens.every((token) => {
    if (lowerFields.some((field) => field.includes(token))) {
      return true
    }
    const compactToken = token.replace(SEP_STRIP_RE, '')
    if (!compactToken) return false
    return compactFields.some((field) => field.includes(compactToken))
  })
}

/**
 * Formats the left Status Bar model-update sensor from the aggregate summary.
 * Returns `null` when there are no alerts to display.
 * Missing allowed models take warning priority over unseen new models (info).
 */
export function formatCliModelsStatusSensor(
  summary: CliModelsSummary | null | undefined
): CliModelsStatusSensor | null {
  if (!summary || !summary.hasAlerts) return null

  const missing = Math.max(0, summary.totalMissingAllowedCount)
  const newCount = Math.max(0, summary.totalNewModelsCount)
  if (missing === 0 && newCount === 0) return null

  const severity: 'warning' | 'info' = missing > 0 ? 'warning' : 'info'

  let label: string
  if (missing > 0 && newCount > 0) {
    label = `Models: ${missing} missing, +${newCount} new`
  } else if (missing > 0) {
    label = `Models: ${missing} missing`
  } else {
    label = `Models: +${newCount} new`
  }

  const tooltipParts: string[] = []
  if (missing > 0) {
    const noun = missing === 1 ? 'model' : 'models'
    const affectedMissing = summary.clis
      .filter((cli) => cli.missingAllowedModels.length > 0)
      .map((cli) => `${cli.cliName}: ${cli.missingAllowedModels.length}`)
    const details =
      affectedMissing.length > 0 ? affectedMissing.join(', ') : summary.missingCliIds.join(', ')
    tooltipParts.push(
      details
        ? `${missing} missing allowed ${noun} (${details}).`
        : `${missing} missing allowed ${noun}.`
    )
  }

  if (newCount > 0) {
    const noun = newCount === 1 ? 'model' : 'models'
    const affectedNew = summary.clis
      .filter((cli) => cli.newModelIds.length > 0)
      .map((cli) => `${cli.cliName}: ${cli.newModelIds.length}`)
    const details =
      affectedNew.length > 0 ? affectedNew.join(', ') : summary.newModelCliIds.join(', ')
    tooltipParts.push(
      details
        ? `${newCount} new ${noun} available (${details}).`
        : `${newCount} new ${noun} available.`
    )
  }

  tooltipParts.push('Click to review in CLI Settings.')

  return {
    label,
    tooltip: tooltipParts.join(' '),
    severity,
    targetCliId: summary.firstAffectedCliId ?? summary.missingCliIds[0] ?? summary.newModelCliIds[0] ?? null
  }
}

/**
 * Builds display rows for the Settings -> CLI Shared Models list by merging
 * catalog models with any user-selected `allowedModels` not present in the catalog.
 *
 * - Missing/unavailable allowed models remain visible and checked so the user can uncheck them.
 * - Transient fetch errors (`lastError !== null`) and non-authoritative alias catalogs
 *   (`source === 'aliases'`) never mark models as unavailable.
 * - Unseen models in `newModelIds` are flagged with `isNew: true`.
 * - Filters case-insensitively (including separator-normalized matching) across `id`, `name`, and `provider`.
 */
export function buildSharedModelRows(
  entry: CliModelsStateEntry,
  searchQuery = ''
): SharedModelRow[] {
  const allowedIds = sanitizeModelIdList(entry.config.allowedModels)
  const allowedSet = new Set(allowedIds)
  const missingSet = new Set(sanitizeModelIdList(entry.missingAllowedModels))
  const newSet = new Set(sanitizeModelIdList(entry.newModelIds))

  const catalogRows: SharedModelRow[] = []
  const catalogIdSet = new Set<string>()
  let hasCatalogProviders = false

  for (const model of entry.models) {
    const id = model.id.trim()
    if (!id || catalogIdSet.has(id)) continue
    catalogIdSet.add(id)
    const name = model.name?.trim() || undefined
    const provider = model.provider?.trim() || undefined
    if (provider) hasCatalogProviders = true
    catalogRows.push({
      id,
      name,
      provider,
      checked: allowedSet.has(id),
      isNew: newSet.has(id),
      unavailable: false
    })
  }

  const unavailableRows: SharedModelRow[] = []
  const customRows: SharedModelRow[] = []
  const canInferProvider = hasCatalogProviders || entry.cliId === 'open-code'

  for (const allowedId of allowedIds) {
    if (catalogIdSet.has(allowedId)) continue

    let unavailable = false
    if (entry.lastError === null && entry.source !== 'aliases') {
      if (missingSet.has(allowedId)) {
        unavailable = true
      } else if (entry.models.length > 0) {
        const isOpenCodeVariantWithBaseInCatalog =
          entry.cliId === 'open-code' &&
          allowedId.includes('#') &&
          catalogIdSet.has(normalizeOpenCodeBaseId(allowedId))
        unavailable = !isOpenCodeVariantWithBaseInCatalog
      }
    }

    const row: SharedModelRow = {
      id: allowedId,
      provider: canInferProvider ? inferProviderFromId(allowedId) : undefined,
      checked: true,
      isNew: false,
      unavailable
    }

    if (unavailable) {
      unavailableRows.push(row)
    } else {
      customRows.push(row)
    }
  }

  const merged = [...unavailableRows, ...catalogRows, ...customRows]
  if (!searchQuery.trim()) {
    return merged
  }
  return merged.filter((row) => rowMatchesSearchQuery(row, searchQuery))
}

/**
 * Groups shared model rows by `provider` whenever at least one row carries a provider
 * (e.g. OpenCode: `opencode`, `zai-coding-plan`, `deepseek`, `anthropic`, `aitunnel`).
 * Returns a single ungrouped entry (`provider: null`) when no rows specify a provider,
 * or an empty array when `rows` is empty.
 */
export function groupModelRowsByProvider(rows: readonly SharedModelRow[]): SharedModelGroup[] {
  if (rows.length === 0) return []

  const hasAnyProvider = rows.some((row) => Boolean(row.provider?.trim()))
  if (!hasAnyProvider) {
    return [{ provider: null, rows: [...rows] }]
  }

  const byProvider = new Map<string, SharedModelRow[]>()
  const ungrouped: SharedModelRow[] = []

  for (const row of rows) {
    const provider = row.provider?.trim()
    if (!provider) {
      ungrouped.push(row)
      continue
    }
    const existing = byProvider.get(provider)
    if (existing) {
      existing.push(row)
    } else {
      byProvider.set(provider, [row])
    }
  }

  const groups: SharedModelGroup[] = []
  for (const [provider, groupRows] of byProvider.entries()) {
    groups.push({ provider, rows: groupRows })
  }
  if (ungrouped.length > 0) {
    groups.push({ provider: null, rows: ungrouped })
  }
  return groups
}

/**
 * Updates a CLI's sharing config when a model checkbox is toggled:
 * - Checking adds the model (deduped) and auto-enables `restrictModels: true`.
 * - Unchecking removes the model while preserving `restrictModels` (allowing
 *   default-only mode when `restrictModels` is `true` and all models are unchecked).
 */
export function toggleAllowedModelSelection(
  config: CliModelSharingConfig,
  modelId: string,
  checked: boolean
): CliModelSharingConfig {
  const cleanedId = modelId.trim()
  const current = sanitizeModelIdList(config.allowedModels)
  if (!cleanedId) {
    return {
      restrictModels: config.restrictModels,
      allowedModels: current,
      autoCheckModels: config.autoCheckModels
    }
  }

  if (checked) {
    const nextAllowed = current.includes(cleanedId) ? current : [...current, cleanedId]
    return {
      restrictModels: true,
      allowedModels: nextAllowed,
      autoCheckModels: config.autoCheckModels
    }
  }

  return {
    restrictModels: config.restrictModels,
    allowedModels: current.filter((id) => id !== cleanedId),
    autoCheckModels: config.autoCheckModels
  }
}

/**
 * Adds a trimmed custom model ID to `allowedModels` (deduped) and auto-enables
 * `restrictModels: true`. Returns `addedId: null` when the input is blank.
 */
export function addCustomAllowedModel(
  config: CliModelSharingConfig,
  rawModelId: string
): { nextConfig: CliModelSharingConfig; addedId: string | null } {
  const trimmed = rawModelId.trim()
  if (!trimmed) {
    return { nextConfig: config, addedId: null }
  }
  return {
    nextConfig: toggleAllowedModelSelection(config, trimmed, true),
    addedId: trimmed
  }
}

/**
 * Formats the last-checked timestamp label in English for the Settings -> CLI panel.
 */
export function formatModelLastChecked(
  lastCheckedAt: number | null,
  source: CliModelCatalogSource | null = null
): string {
  if (lastCheckedAt !== null && Number.isFinite(lastCheckedAt)) {
    const date = new Date(lastCheckedAt)
    if (!Number.isNaN(date.getTime())) {
      const formatted = date.toLocaleString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
      return `Last checked: ${formatted}`
    }
  }
  if (source === 'aliases') {
    return 'Using built-in aliases'
  }
  return 'Not checked yet'
}

/**
 * Merges an incoming `CliModelsState` snapshot over the previous renderer state while
 * preserving per-CLI optimistic `config` updates that are still in flight
 * (`updateSeq[cliId] > completedSeq[cliId]`).
 */
export function mergeCliModelsStateSnapshot(
  prev: CliModelsState | null,
  next: CliModelsState,
  updateSeqByCli: Readonly<Record<string, number>>,
  completedSeqByCli: Readonly<Record<string, number>>
): CliModelsState {
  if (!prev) return next
  return {
    ...next,
    clis: next.clis.map((nextEntry) => {
      const latestSeq = updateSeqByCli[nextEntry.cliId] ?? 0
      const doneSeq = completedSeqByCli[nextEntry.cliId] ?? 0
      if (latestSeq <= doneSeq) return nextEntry
      const prevEntry = prev.clis.find((c) => c.cliId === nextEntry.cliId)
      return prevEntry ? { ...nextEntry, config: prevEntry.config } : nextEntry
    })
  }
}
