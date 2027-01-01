import { normalizePathForCompare } from '../platform'

export const PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE =
  'Cannot perform this action while the project environment mode is switching.'

const inFlightSwitches = new Set<string>()
const switchEpochs = new Map<string, number>()

function keyOf(projectPath: string): string {
  return normalizePathForCompare(projectPath)
}

/** Whether a Standard <-> Isolated mode switch is currently in progress for `projectPath`. */
export function isProjectIsolationSwitching(projectPath: string): boolean {
  if (!projectPath) return false
  return inFlightSwitches.has(keyOf(projectPath))
}

/**
 * Monotonic generation counter for `projectPath` that advances whenever a mode
 * switch begins or finishes. Async operations (such as opening History Viewer)
 * compare the epoch captured before `await` against the current epoch to avoid
 * publishing stale cross-scope state.
 */
export function getProjectIsolationSwitchEpoch(projectPath: string): number {
  if (!projectPath) return 0
  return switchEpochs.get(keyOf(projectPath)) ?? 0
}

/** Advance the switch epoch for `projectPath` (e.g. when a new mode commits). */
export function bumpProjectIsolationSwitchEpoch(projectPath: string): number {
  const key = keyOf(projectPath)
  const next = (switchEpochs.get(key) ?? 0) + 1
  switchEpochs.set(key, next)
  return next
}

/**
 * Acquire the per-project mode-switch lock and advance its epoch.
 * Returns `null` if a switch is already in flight for `projectPath`.
 */
export function beginProjectIsolationSwitch(
  projectPath: string
): { epoch: number; release: () => void } | null {
  const key = keyOf(projectPath)
  if (inFlightSwitches.has(key)) return null
  inFlightSwitches.add(key)
  const epoch = bumpProjectIsolationSwitchEpoch(projectPath)
  let released = false
  return {
    epoch,
    release: () => {
      if (released) return
      released = true
      inFlightSwitches.delete(key)
      bumpProjectIsolationSwitchEpoch(projectPath)
    }
  }
}
