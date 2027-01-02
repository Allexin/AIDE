import { BrowserWindow } from 'electron'
import { getCliModelSharingConfig, type CliModelSharingConfig } from '../config/appConfig'
import { getActivatedTools } from '../config/appState'
import { logEvent } from '../diagnostics'
import { getRegisteredTools } from '../pty/cliTools/registry'
import {
  discoverCliModels,
  supportsModelAutoCheck,
  type DiscoverCliModelsResult
} from './cliModelDiscovery'
import {
  computeCliModelDiff,
  getCliModelCatalog,
  initModelCatalogStore,
  markCliModelCatalogSeen,
  saveCliModelCatalogError,
  saveCliModelCatalogSuccess,
  type CliModelCacheEntry,
  type CliModelDiff
} from './modelCatalogStore'

export const MODEL_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
export const CLI_MODELS_STATUS_CHANGED_CHANNEL = 'cli-models:status-changed'

export interface ModelUpdateCheckerTool {
  readonly id: string
  readonly name: string
  readonly headless?: unknown
  isInstalled(): Promise<boolean>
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

export interface ModelUpdateCheckerDeps {
  getRegisteredTools?: () => readonly ModelUpdateCheckerTool[]
  getActivatedTools?: () => readonly string[]
  getCliModelSharingConfig?: (cliId: string) => CliModelSharingConfig
  discoverCliModels?: (cliId: string) => Promise<DiscoverCliModelsResult>
  supportsModelAutoCheck?: (cliId: string) => boolean
  initCatalogStore?: () => void
  getCatalog?: (cliId: string) => CliModelCacheEntry | null
  saveCatalogSuccess?: typeof saveCliModelCatalogSuccess
  saveCatalogError?: typeof saveCliModelCatalogError
  markCatalogSeen?: typeof markCliModelCatalogSeen
  now?: () => number
  broadcast?: (channel: string, payload: CliModelsSummary) => void
  checkIntervalMs?: number
  log?: typeof logEvent
}

type ResolvedModelUpdateCheckerDeps = Required<ModelUpdateCheckerDeps>

function defaultBroadcast(channel: string, payload: CliModelsSummary): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    const wc = win.webContents
    if (!wc) continue
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) continue
    try {
      wc.send(channel, payload)
    } catch {
      // Ignore races where a window closes while broadcasting
    }
  }
}

function createDefaultDeps(): ResolvedModelUpdateCheckerDeps {
  return {
    getRegisteredTools,
    getActivatedTools,
    getCliModelSharingConfig,
    discoverCliModels: (cliId) => discoverCliModels(cliId),
    supportsModelAutoCheck,
    initCatalogStore: () => initModelCatalogStore(),
    getCatalog: getCliModelCatalog,
    saveCatalogSuccess: saveCliModelCatalogSuccess,
    saveCatalogError: saveCliModelCatalogError,
    markCatalogSeen: markCliModelCatalogSeen,
    now: () => Date.now(),
    broadcast: defaultBroadcast,
    checkIntervalMs: MODEL_UPDATE_CHECK_INTERVAL_MS,
    log: logEvent
  }
}

let activeDeps: ResolvedModelUpdateCheckerDeps = createDefaultDeps()
let intervalHandle: ReturnType<typeof setInterval> | null = null
let lifecycleGeneration = 0
let lastBroadcastJson: string | null = null
const inFlightRefreshes = new Map<string, Promise<RefreshCliModelsResult>>()

function isCatalogStale(entry: CliModelCacheEntry | null, nowMs: number, intervalMs: number): boolean {
  if (!entry || entry.lastCheckedAt === null) return true
  return nowMs - entry.lastCheckedAt > intervalMs
}

function getActivatedHeadlessTools(): ModelUpdateCheckerTool[] {
  const activated = new Set(activeDeps.getActivatedTools())
  return activeDeps
    .getRegisteredTools()
    .filter((tool) => Boolean(tool.headless) && activated.has(tool.id))
}

/**
 * Initializes the background model update checker: loads the catalog cache store,
 * triggers a non-blocking startup check for opted-in CLIs whose cache is stale (>24h),
 * and schedules a 24h periodic check interval.
 */
export function initModelUpdateChecker(deps?: ModelUpdateCheckerDeps): void {
  stopModelUpdateChecker()
  activeDeps = { ...createDefaultDeps(), ...(deps ?? {}) }
  lastBroadcastJson = null
  inFlightRefreshes.clear()

  activeDeps.initCatalogStore()

  const generation = ++lifecycleGeneration
  void checkAutoEnabledCliModels({ force: false })

  intervalHandle = setInterval(() => {
    if (generation !== lifecycleGeneration) return
    void checkAutoEnabledCliModels({ force: true })
  }, activeDeps.checkIntervalMs)
}

/**
 * Stops the periodic background model update checker interval (called on app quit).
 */
export function stopModelUpdateChecker(): void {
  lifecycleGeneration += 1
  if (intervalHandle !== null) {
    clearInterval(intervalHandle)
    intervalHandle = null
  }
}

/**
 * Computes the per-CLI and aggregate model status summary across all activated
 * headless CLIs (for StatusBar alerts and Settings UI).
 */
export function getCliModelsSummary(): CliModelsSummary {
  const clis: CliModelStatusSummary[] = []
  let totalMissingAllowedCount = 0
  let totalNewModelsCount = 0
  const missingCliIds: string[] = []
  const newModelCliIds: string[] = []

  for (const tool of getActivatedHeadlessTools()) {
    const sharing = activeDeps.getCliModelSharingConfig(tool.id)
    const entry = activeDeps.getCatalog(tool.id)
    const diff = computeCliModelDiff(entry, sharing.allowedModels, { cliId: tool.id })

    if (diff.missingAllowedModels.length > 0) {
      totalMissingAllowedCount += diff.missingAllowedModels.length
      missingCliIds.push(tool.id)
    }
    if (diff.newModelIds.length > 0) {
      totalNewModelsCount += diff.newModelIds.length
      newModelCliIds.push(tool.id)
    }

    clis.push({
      cliId: tool.id,
      cliName: tool.name,
      restrictModels: sharing.restrictModels,
      allowedModelsCount: sharing.allowedModels.length,
      autoCheckModels: sharing.autoCheckModels,
      supportsAutoCheck: activeDeps.supportsModelAutoCheck(tool.id),
      lastCheckedAt: entry?.lastCheckedAt ?? null,
      lastError: entry?.lastError ?? null,
      modelCount: entry?.models.length ?? 0,
      missingAllowedModels: diff.missingAllowedModels,
      newModelIds: diff.newModelIds
    })
  }

  return {
    clis,
    totalMissingAllowedCount,
    totalNewModelsCount,
    missingCliIds,
    newModelCliIds,
    firstAffectedCliId: missingCliIds[0] ?? newModelCliIds[0] ?? null,
    hasAlerts: totalMissingAllowedCount > 0 || totalNewModelsCount > 0
  }
}

/**
 * Broadcasts `'cli-models:status-changed'` with the latest summary to all
 * non-destroyed BrowserWindows. When `onlyIfChanged` is true, skips broadcasting
 * if the serialized summary matches the previous broadcast.
 */
export function broadcastCliModelsStatus(opts?: { onlyIfChanged?: boolean }): CliModelsSummary {
  const summary = getCliModelsSummary()
  const serialized = JSON.stringify(summary)
  if (opts?.onlyIfChanged && serialized === lastBroadcastJson) {
    return summary
  }
  lastBroadcastJson = serialized
  activeDeps.broadcast(CLI_MODELS_STATUS_CHANGED_CHANNEL, summary)
  return summary
}

/**
 * Refreshes the discovered model catalog for a single CLI.
 * Concurrent calls for the same `cliId` share a single in-flight discovery promise.
 * Transient fetch errors record `lastError` without marking existing `allowedModels`
 * as missing or modifying user selections.
 */
export function refreshCliModels(cliId: string): Promise<RefreshCliModelsResult> {
  const normalizedId = cliId.trim()
  if (!normalizedId) {
    return Promise.resolve({
      ok: false,
      cliId: '',
      entry: null,
      diff: { missingAllowedModels: [], newModelIds: [] },
      error: 'CLI id is required'
    })
  }

  const existing = inFlightRefreshes.get(normalizedId)
  if (existing) {
    return existing
  }

  const deps = activeDeps
  const startGeneration = lifecycleGeneration
  const runPromise: Promise<RefreshCliModelsResult> = (async () => {
    let discovery: DiscoverCliModelsResult
    try {
      discovery = await deps.discoverCliModels(normalizedId)
    } catch (err) {
      discovery = {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }

    const checkedAt = deps.now()
    const sharing = deps.getCliModelSharingConfig(normalizedId)

    if (discovery.ok) {
      let entry: CliModelCacheEntry | null = null
      try {
        entry = deps.saveCatalogSuccess(normalizedId, discovery.models, {
          source: discovery.source,
          checkedAt
        })
      } catch (err) {
        const persistError = err instanceof Error ? err.message : String(err)
        deps.log(
          'cli-models-catalog-save-failed',
          { cliId: normalizedId, phase: 'success', error: persistError },
          'warn'
        )
        entry = deps.getCatalog(normalizedId)
        const diff = computeCliModelDiff(entry, sharing.allowedModels, { cliId: normalizedId })
        if (startGeneration === lifecycleGeneration) {
          broadcastCliModelsStatus({ onlyIfChanged: true })
        }
        return {
          ok: false,
          cliId: normalizedId,
          entry,
          diff,
          error: `Failed to save model catalog: ${persistError}`
        }
      }
      const diff = computeCliModelDiff(entry, sharing.allowedModels, { cliId: normalizedId })
      if (startGeneration === lifecycleGeneration) {
        broadcastCliModelsStatus({ onlyIfChanged: true })
      }
      return {
        ok: true,
        cliId: normalizedId,
        entry,
        diff,
        error: null
      }
    }

    let entry: CliModelCacheEntry | null = null
    let recordedError = discovery.error.trim() || 'Unknown error'
    try {
      entry = deps.saveCatalogError(normalizedId, discovery.error, { checkedAt })
      recordedError = entry.lastError ?? recordedError
    } catch (err) {
      const persistError = err instanceof Error ? err.message : String(err)
      deps.log(
        'cli-models-catalog-save-failed',
        { cliId: normalizedId, phase: 'error', error: persistError },
        'warn'
      )
      entry = deps.getCatalog(normalizedId)
    }
    deps.log('cli-models-refresh-failed', { cliId: normalizedId, error: recordedError }, 'warn')
    const diff = computeCliModelDiff(entry, sharing.allowedModels, { cliId: normalizedId })
    if (startGeneration === lifecycleGeneration) {
      broadcastCliModelsStatus({ onlyIfChanged: true })
    }
    return {
      ok: false,
      cliId: normalizedId,
      entry,
      diff,
      error: recordedError
    }
  })().finally(() => {
    if (inFlightRefreshes.get(normalizedId) === runPromise) {
      inFlightRefreshes.delete(normalizedId)
    }
  })

  inFlightRefreshes.set(normalizedId, runPromise)
  return runPromise
}

/**
 * Checks all eligible CLIs in parallel: activated headless CLIs that support
 * automatic model checking (`supportsModelAutoCheck === true`), have explicitly
 * opted in (`autoCheckModels === true`), are installed, and (unless `force: true`)
 * have a missing or stale (`>24h`) catalog cache.
 */
export async function checkAutoEnabledCliModels(
  opts?: { force?: boolean }
): Promise<RefreshCliModelsResult[]> {
  const deps = activeDeps
  const startGeneration = lifecycleGeneration
  const force = Boolean(opts?.force)
  const nowMs = deps.now()

  const candidates = getActivatedHeadlessTools().filter((tool) => {
    if (!deps.supportsModelAutoCheck(tool.id)) return false
    const sharing = deps.getCliModelSharingConfig(tool.id)
    if (!sharing.autoCheckModels) return false
    if (!force && !isCatalogStale(deps.getCatalog(tool.id), nowMs, deps.checkIntervalMs)) {
      return false
    }
    return true
  })

  if (candidates.length === 0) {
    return []
  }

  const settled = await Promise.all(
    candidates.map(async (tool): Promise<RefreshCliModelsResult | null> => {
      let installed = false
      try {
        installed = await tool.isInstalled()
      } catch {
        installed = false
      }
      if (!installed || startGeneration !== lifecycleGeneration) return null
      return await refreshCliModels(tool.id)
    })
  )

  return settled.filter((result): result is RefreshCliModelsResult => result !== null)
}

/**
 * Marks all models currently cached for `cliId` as seen and broadcasts updated
 * status when unseen models were cleared.
 */
export function markCliModelsSeen(cliId: string): CliModelCacheEntry | null {
  const normalizedId = cliId.trim()
  if (!normalizedId) return null

  const before = activeDeps.getCatalog(normalizedId)
  if (!before) return null

  const prevSeen = new Set(before.seenModelIds)
  const hadUnseen = before.models.some((model) => !prevSeen.has(model.id))

  let updated: CliModelCacheEntry | null = null
  try {
    updated = activeDeps.markCatalogSeen(normalizedId)
  } catch (err) {
    const persistError = err instanceof Error ? err.message : String(err)
    activeDeps.log(
      'cli-models-catalog-save-failed',
      { cliId: normalizedId, phase: 'mark-seen', error: persistError },
      'warn'
    )
    return activeDeps.getCatalog(normalizedId)
  }
  if (!updated) return null

  if (hadUnseen) {
    broadcastCliModelsStatus({ onlyIfChanged: true })
  }
  return updated
}
