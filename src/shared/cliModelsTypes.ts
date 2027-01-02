export interface CliModelInfo {
  id: string
  name?: string
  provider?: string
}

export interface CliModelSharingConfig {
  restrictModels: boolean
  allowedModels: string[]
  autoCheckModels: boolean
}

export type CliModelCatalogSource = 'cli' | 'cache' | 'aliases'

export interface CliModelCacheEntry {
  models: CliModelInfo[]
  seenModelIds: string[]
  lastCheckedAt: number | null
  lastError: string | null
  source?: CliModelCatalogSource
}

export interface CliModelDiff {
  missingAllowedModels: string[]
  newModelIds: string[]
}

export interface CliModelStatusSummary {
  cliId: string
  cliName: string
  restrictModels: boolean
  allowedModelsCount: number
  autoCheckModels: boolean
  supportsAutoCheck: boolean
  lastCheckedAt: number | null
  lastError: string | null
  modelCount: number
  missingAllowedModels: string[]
  newModelIds: string[]
}

export interface CliModelsSummary {
  clis: CliModelStatusSummary[]
  totalMissingAllowedCount: number
  totalNewModelsCount: number
  missingCliIds: string[]
  newModelCliIds: string[]
  firstAffectedCliId: string | null
  hasAlerts: boolean
}

export interface RefreshCliModelsResult {
  ok: boolean
  cliId: string
  entry: CliModelCacheEntry | null
  diff: CliModelDiff
  error: string | null
}

export interface CliModelsStateEntry {
  cliId: string
  cliName: string
  supportsAutoCheck: boolean
  config: CliModelSharingConfig
  models: CliModelInfo[]
  source: CliModelCatalogSource | null
  lastCheckedAt: number | null
  lastError: string | null
  missingAllowedModels: string[]
  newModelIds: string[]
}

export interface CliModelsState {
  clis: CliModelsStateEntry[]
  summary: CliModelsSummary
}
