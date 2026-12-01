import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { getProjectUserPath } from '../config/projectUserData'
import { logEvent } from '../diagnostics'

/**
 * Per-project, per-user history of files shown in the viewer (.aide/users/<user>/viewer/history.json).
 * Ordered oldest → newest; re-showing an existing file moves it to the end.
 */

const fold = (p: string): string => (process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p)

/** Append relPath to the end, removing any earlier occurrence. */
export function recordHistory(list: readonly string[], relPath: string): string[] {
  const key = fold(relPath)
  const next = list.filter((p) => fold(p) !== key)
  next.push(relPath)
  return next
}

/** Remove relPath from the history list. */
export function removeFromHistory(list: readonly string[], relPath: string): string[] {
  const key = fold(relPath)
  return list.filter((p) => fold(p) !== key)
}

/** Index of relPath in the history list, or -1. */
export function indexInHistory(list: readonly string[], relPath: string | null): number {
  if (!relPath) return -1
  const key = fold(relPath)
  return list.findIndex((p) => fold(p) === key)
}

/** Parse persisted JSON into a deduplicated list (keeping the latest occurrence). */
export function parseHistory(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    let result: string[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim()) result = recordHistory(result, item)
    }
    return result
  } catch {
    return []
  }
}

function historyFilePath(projectPath: string): string {
  return getProjectUserPath(projectPath, 'viewer', 'history.json')
}

export function loadViewerHistory(projectPath: string): string[] {
  try {
    return parseHistory(readFileSync(historyFilePath(projectPath), 'utf8'))
  } catch {
    return []
  }
}

export function saveViewerHistory(projectPath: string, list: readonly string[]): void {
  try {
    const file = historyFilePath(projectPath)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(list, null, 2), 'utf8')
  } catch (err) {
    logEvent('viewer-history-save-failed', { message: err instanceof Error ? err.message : String(err) }, 'warn')
  }
}
