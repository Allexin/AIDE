import { existsSync } from 'fs'
import { delimiter, join, posix } from 'path'
import { homedir } from 'os'
import { isExecutableFilePosix, posixUserBinDirs, stripTrailingPathSeparators } from '../../platform'
import type { HeadlessErrorCode, HeadlessResult, HeadlessRun, HeadlessRunOptions } from './types'
import type { ProcessResult } from '../processRunner'

export interface ResolveExecutableOptions {
  platform?: NodeJS.Platform
  homeDir?: string
  pathDelimiter?: string
  isExecutablePosix?: (filePath: string) => boolean
}

/**
 * Resolve an executable to an absolute path by searching PATH (with PATHEXT on
 * Windows) and a few per-user install directories that are not always on the
 * PATH AIDE inherited (e.g. Claude Code's native installer uses ~/.local/bin).
 * Headless runs spawn without a shell, so a bare name is not enough.
 */
export function resolveExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolveExecutableOptions = {}
): string | null {
  const platform = opts.platform ?? process.platform
  const isWindows = platform === 'win32'
  const extensions = isWindows ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : ['']
  // Only real executables: .cmd/.bat shims would need a shell to start.
  const allowed = isWindows ? extensions.filter((ext) => /^\.(exe|com)$/i.test(ext)) : extensions
  const sep = opts.pathDelimiter ?? delimiter
  const home = opts.homeDir ?? homedir()
  const isExecPosix = opts.isExecutablePosix ?? isExecutableFilePosix
  const fallbackDirs = isWindows ? [join(home, '.local', 'bin')] : posixUserBinDirs(home, env, platform)
  const dirs = [...(env.PATH ?? env.Path ?? '').split(sep), ...fallbackDirs]
  const seen = new Set<string>()
  for (const dir of dirs) {
    if (!dir) continue
    const key = stripTrailingPathSeparators(dir, platform)
    if (seen.has(key)) continue
    seen.add(key)
    for (const ext of allowed) {
      const candidate = !isWindows && dir.startsWith('/') ? posix.join(dir, name + ext.toLowerCase()) : join(dir, name + ext.toLowerCase())
      if (isWindows ? existsSync(candidate) : isExecPosix(candidate)) return candidate
    }
  }
  return null
}

const LIMIT_MARKERS = /usage limit|rate limit|rate_limit|limit reached|hit your\b[^.!?\n]*\blimit\b|quota|too many requests|\b429\b|insufficient credit|credit balance/i

/** Failures of the service rather than of the request: they pass by themselves, so the engine retries them. */
const UNAVAILABLE_MARKERS = /at capacity|overloaded|529|503|service unavailable|temporarily unavailable|stream disconnected|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i

export function classifyFailure(text: string): HeadlessErrorCode {
  if (LIMIT_MARKERS.test(text)) return 'limit'
  return UNAVAILABLE_MARKERS.test(text) ? 'unavailable' : 'failed'
}

/** An error classifyFailure produced from the CLI's text (a CLI's own error message is more precise than its exit code). */
export function isClassifiedFailure(error: HeadlessResult['error']): boolean {
  return error?.code === 'failed' || error?.code === 'limit' || error?.code === 'unavailable'
}

/** Map a finished process to an error, or null when it exited cleanly. */
export function processError(result: ProcessResult, cliName: string): HeadlessResult['error'] {
  if (result.spawnError) return { code: 'spawn_failed', message: `${cliName} could not be started: ${result.spawnError}` }
  if (result.cancelled) return { code: 'cancelled', message: `${cliName} run was cancelled` }
  if (result.timedOut) return { code: 'timeout', message: `${cliName} run timed out` }
  if (result.exitCode !== 0) {
    const detail = (result.stderrTail.trim() || result.stdoutTail.trim()).slice(-1000)
    return { code: classifyFailure(detail), message: `${cliName} exited with code ${result.exitCode}: ${detail}` }
  }
  return null
}

export function failedRun(code: HeadlessErrorCode, message: string): HeadlessRun {
  return {
    result: Promise.resolve({ ok: false, sessionId: null, structured: null, finalText: null, costUsd: null, warnings: [], error: { code, message } }),
    cancel: () => Promise.resolve()
  }
}

/**
 * The prompt for a CLI without a system-prompt append or a structured-output
 * mode: role instructions prepended, the output schema appended as an
 * instruction (the engine validates the parsed answer).
 */
export function promptWithRoleAndSchema(options: Pick<HeadlessRunOptions, 'prompt' | 'systemAppend' | 'outputSchema'>): string {
  let prompt = options.systemAppend ? `${options.systemAppend}\n\n---\n\n${options.prompt}` : options.prompt
  if (options.outputSchema) {
    prompt += '\n\n---\n\nEnd your turn with your final answer as one JSON object that conforms to this JSON Schema. '
      + 'The final message must contain only that JSON object: no other text, no code fence.\n\n'
      + JSON.stringify(options.outputSchema, null, 2)
  }
  return prompt
}

/** The JSON object in a final message, tolerating a code fence or text around it. */
export function parseFinalJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  const body = fenced ? fenced[1] : trimmed
  try {
    return JSON.parse(body)
  } catch {
    const start = body.indexOf('{')
    const end = body.lastIndexOf('}')
    if (start === -1 || end <= start) throw new Error('no JSON object')
    return JSON.parse(body.slice(start, end + 1))
  }
}

export function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}
