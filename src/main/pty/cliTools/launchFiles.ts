import { app } from 'electron'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { ProjectIsolationContext } from '../../config/projectIsolation'

/**
 * Per-tab files a CLI launch reads (hook settings, MCP configs, plugin
 * directories), under AIDE's user data — or under `<project>/.aide/users/<userHash>/aide-hooks`
 * when the project runs in Isolated mode (REQ-9). Written before each spawn,
 * removed when the tab closes.
 */

export function launchFilesDir(isolation?: ProjectIsolationContext | null): string {
  if (isolation?.isolated && isolation.hooksDir) {
    return isolation.hooksDir
  }
  return join(app.getPath('userData'), 'aide-hooks')
}

/** `<launch files>/<prefix>-<tab><suffix>` — a file, or a directory when `suffix` is empty. */
export function tabLaunchPath(
  prefix: string,
  tabId: string,
  suffix: string,
  isolation?: ProjectIsolationContext | null
): string {
  return join(launchFilesDir(isolation), `${prefix}-${tabId.replace(/[^a-zA-Z0-9_-]/g, '_')}${suffix}`)
}

export function writeLaunchFile(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf-8')
  return path
}

export function removeLaunchPath(path: string): void {
  try { rmSync(path, { recursive: true, force: true }) } catch { /* best-effort */ }
}

/**
 * One literal argument for the PTY's shell: PowerShell on Windows, sh elsewhere.
 * On Windows, the value must not contain a double quote: Windows PowerShell 5.1
 * mangles embedded double quotes when it passes arguments on to a program.
 * PowerShell also treats typographic single quotes (U+2018..U+201B) as string
 * delimiters alongside ASCII `'`, so all five are doubled inside `'...'`.
 * On POSIX, double quotes are valid in filenames and safe inside single quotes.
 */
export function shellLiteral(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    if (value.includes('"')) throw new Error(`the value ${value} cannot be passed through the shell (it contains a double quote)`)
    return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`
  }
  return `'${value.replace(/'/g, "'\\''")}'`
}
