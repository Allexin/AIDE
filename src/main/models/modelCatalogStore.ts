import { app } from 'electron'
import { randomBytes } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { normalizeModelForCheck, type CliModelInfo } from './modelAllowlist'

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

interface CliModelCatalogFile {
  version: 1
  clis: Record<string, CliModelCacheEntry>
}

export const MODEL_CATALOG_FILENAME = 'aide-cli-models.json'

const VALID_SOURCES = new Set<CliModelCatalogSource>(['cli', 'cache', 'aliases'])

let storePath = ''
let catalogs: Record<string, CliModelCacheEntry> = {}
let initialized = false

function sanitizeModelList(input: unknown): CliModelInfo[] {
  if (!Array.isArray(input)) return []
  const result: CliModelInfo[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Partial<CliModelInfo>
    if (typeof raw.id !== 'string') continue
    const id = raw.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const entry: CliModelInfo = { id }
    if (typeof raw.name === 'string' && raw.name.trim()) {
      entry.name = raw.name.trim()
    }
    if (typeof raw.provider === 'string' && raw.provider.trim()) {
      entry.provider = raw.provider.trim()
    }
    result.push(entry)
  }
  return result
}

function sanitizeStringIdList(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function sanitizeCacheEntry(input: unknown): CliModelCacheEntry | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const raw = input as Partial<CliModelCacheEntry>
  const models = sanitizeModelList(raw.models)
  const seenModelIds = sanitizeStringIdList(raw.seenModelIds)
  const lastCheckedAt =
    typeof raw.lastCheckedAt === 'number' && Number.isFinite(raw.lastCheckedAt)
      ? raw.lastCheckedAt
      : null
  const lastError =
    typeof raw.lastError === 'string' && raw.lastError.trim().length > 0
      ? raw.lastError.trim()
      : null
  const entry: CliModelCacheEntry = {
    models,
    seenModelIds,
    lastCheckedAt,
    lastError
  }
  if (typeof raw.source === 'string' && VALID_SOURCES.has(raw.source as CliModelCatalogSource)) {
    entry.source = raw.source as CliModelCatalogSource
  }
  return entry
}

function cloneEntry(entry: CliModelCacheEntry): CliModelCacheEntry {
  const cloned: CliModelCacheEntry = {
    models: entry.models.map((m) => ({ ...m })),
    seenModelIds: [...entry.seenModelIds],
    lastCheckedAt: entry.lastCheckedAt,
    lastError: entry.lastError
  }
  if (entry.source !== undefined) {
    cloned.source = entry.source
  }
  return cloned
}

function resolveStorePath(): string {
  return storePath || join(app.getPath('userData'), MODEL_CATALOG_FILENAME)
}

function ensureInitialized(): void {
  if (!initialized) {
    initModelCatalogStore()
  }
}

function persistCatalogStore(): void {
  const target = resolveStorePath()
  mkdirSync(dirname(target), { recursive: true })
  const payload: CliModelCatalogFile = {
    version: 1,
    clis: catalogs
  }
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(tmp, target)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // ignore cleanup failure
    }
    throw err
  }
}

/**
 * Initializes the catalog cache store and loads persisted entries from
 * `<userData>/aide-cli-models.json` (or `customPath` when provided).
 * Tolerates missing or corrupt files by starting with an empty cache.
 */
export function initModelCatalogStore(customPath?: string): void {
  storePath = customPath ?? join(app.getPath('userData'), MODEL_CATALOG_FILENAME)
  catalogs = {}
  initialized = true

  if (!existsSync(storePath)) {
    return
  }

  try {
    const raw = readFileSync(storePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<CliModelCatalogFile>
    if (!parsed || typeof parsed !== 'object' || !parsed.clis || typeof parsed.clis !== 'object' || Array.isArray(parsed.clis)) {
      return
    }
    const loaded: Record<string, CliModelCacheEntry> = {}
    for (const [key, value] of Object.entries(parsed.clis)) {
      const cliId = key.trim()
      if (!cliId) continue
      const entry = sanitizeCacheEntry(value)
      if (entry) {
        loaded[cliId] = entry
      }
    }
    catalogs = loaded
  } catch {
    catalogs = {}
  }
}

export function getModelCatalogStorePath(): string {
  return resolveStorePath()
}

export function getCliModelCatalog(cliId: string): CliModelCacheEntry | null {
  ensureInitialized()
  const normalizedId = cliId.trim()
  const entry = normalizedId ? catalogs[normalizedId] : undefined
  return entry ? cloneEntry(entry) : null
}

export function getAllCliModelCatalogs(): Record<string, CliModelCacheEntry> {
  ensureInitialized()
  const result: Record<string, CliModelCacheEntry> = {}
  for (const [cliId, entry] of Object.entries(catalogs)) {
    result[cliId] = cloneEntry(entry)
  }
  return result
}

/**
 * Records a successful model discovery fetch for `cliId` and persists to disk.
 * On first successful discovery (when `seenModelIds` has not yet been initialized),
 * seeds `seenModelIds` with the discovered model IDs so initial setup does not spam
 * "new model" alerts.
 */
export function saveCliModelCatalogSuccess(
  cliId: string,
  models: readonly CliModelInfo[],
  opts?: { source?: CliModelCatalogSource; checkedAt?: number }
): CliModelCacheEntry {
  ensureInitialized()
  const normalizedId = cliId.trim()
  const sanitizedModels = sanitizeModelList(models)
  const prev = normalizedId ? catalogs[normalizedId] : undefined
  const isInitialDiscovery = !prev || (prev.seenModelIds.length === 0 && prev.models.length === 0)
  const seenModelIds = isInitialDiscovery
    ? sanitizedModels.map((m) => m.id)
    : [...prev.seenModelIds]

  const next: CliModelCacheEntry = {
    models: sanitizedModels,
    seenModelIds,
    lastCheckedAt: opts?.checkedAt ?? Date.now(),
    lastError: null
  }
  const source = opts?.source ?? prev?.source
  if (source !== undefined && VALID_SOURCES.has(source)) {
    next.source = source
  }

  if (normalizedId) {
    catalogs[normalizedId] = next
    persistCatalogStore()
  }
  return cloneEntry(next)
}

/**
 * Records a failed model discovery fetch for `cliId` without clearing previously
 * discovered models, seen IDs, or user allowlist selections.
 */
export function saveCliModelCatalogError(
  cliId: string,
  error: string,
  opts?: { checkedAt?: number }
): CliModelCacheEntry {
  ensureInitialized()
  const normalizedId = cliId.trim()
  const prev = normalizedId ? catalogs[normalizedId] : undefined
  const message = error.trim() || 'Unknown error'
  const next: CliModelCacheEntry = {
    models: prev ? prev.models.map((m) => ({ ...m })) : [],
    seenModelIds: prev ? [...prev.seenModelIds] : [],
    lastCheckedAt: opts?.checkedAt ?? Date.now(),
    lastError: message
  }
  if (prev?.source !== undefined) {
    next.source = prev.source
  }

  if (normalizedId) {
    catalogs[normalizedId] = next
    persistCatalogStore()
  }
  return cloneEntry(next)
}

/**
 * Marks all models currently cached for `cliId` as seen and persists to disk.
 */
export function markCliModelCatalogSeen(cliId: string): CliModelCacheEntry | null {
  ensureInitialized()
  const normalizedId = cliId.trim()
  const prev = normalizedId ? catalogs[normalizedId] : undefined
  if (!prev) return null

  const mergedSeen: string[] = []
  const seenSet = new Set<string>()
  for (const id of prev.seenModelIds) {
    if (!seenSet.has(id)) {
      seenSet.add(id)
      mergedSeen.push(id)
    }
  }
  for (const model of prev.models) {
    if (!seenSet.has(model.id)) {
      seenSet.add(model.id)
      mergedSeen.push(model.id)
    }
  }

  const next: CliModelCacheEntry = {
    ...prev,
    seenModelIds: mergedSeen
  }
  catalogs[normalizedId] = next
  persistCatalogStore()
  return cloneEntry(next)
}

/**
 * Computes diff between the cached catalog for a CLI and the user's `allowedModels`:
 * - `missingAllowedModels`: IDs in `allowedModels` absent from the latest **successful
 *   non-empty** catalog fetch. Returns `[]` if there is no cache entry, if the latest
 *   fetch recorded an error (`lastError !== null`), or if `models` is empty.
 * - `newModelIds`: IDs in the cached catalog absent from `seenModelIds`.
 */
export function computeCliModelDiff(
  entry: CliModelCacheEntry | null | undefined,
  allowedModels: readonly string[] = [],
  opts?: { cliId?: string }
): CliModelDiff {
  if (!entry) {
    return { missingAllowedModels: [], newModelIds: [] }
  }

  const catalogIds = new Set(entry.models.map((m) => m.id))
  const seenIds = new Set(entry.seenModelIds)

  const newModelIds: string[] = []
  const emittedNew = new Set<string>()
  for (const model of entry.models) {
    if (!seenIds.has(model.id) && !emittedNew.has(model.id)) {
      emittedNew.add(model.id)
      newModelIds.push(model.id)
    }
  }

  const missingAllowedModels: string[] = []
  const canCheckMissing = entry.lastError === null && entry.models.length > 0
  if (canCheckMissing) {
    const cliId = opts?.cliId
    const emittedMissing = new Set<string>()
    for (const rawAllowed of allowedModels) {
      const allowedId = rawAllowed.trim()
      if (!allowedId || emittedMissing.has(allowedId)) continue
      const presentDirectly = catalogIds.has(allowedId)
      const presentAsBase =
        !presentDirectly &&
        cliId === 'open-code' &&
        (() => {
          const base = normalizeModelForCheck(cliId, allowedId)
          return base.length > 0 && catalogIds.has(base)
        })()
      if (!presentDirectly && !presentAsBase) {
        emittedMissing.add(allowedId)
        missingAllowedModels.push(allowedId)
      }
    }
  }

  return { missingAllowedModels, newModelIds }
}
