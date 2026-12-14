import { shell } from 'electron'
import { existsSync, statSync } from 'fs'
import { homedir } from 'os'
import { extname, isAbsolute, relative, resolve } from 'path'
import { fileURLToPath } from 'url'

const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.wsf',
  '.wsh',
  '.scr',
  '.pif',
  '.reg',
  '.hta',
  '.cpl',
  '.msc'
])

const ALLOWED_EXTERNAL_URL_RE = /^(?:https?:\/\/|mailto:)/i
const FILE_URL_RE = /^file:\/\//i
const ANY_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:\/\//
const BLOCKED_INLINE_SCHEME_RE = /^(?:javascript|vbscript|data|ms-msdt|search-ms|cmd):/i
const LOCALHOST_URL_RE = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}):\d+(?:[/?#].*)?$/i
const WWW_URL_RE = /^www\.[^\s/]+/i
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/

export type TerminalTargetResolution =
  | { action: 'open-external'; target: string }
  | { action: 'open-path'; target: string }
  | {
      action: 'open-in-aide'
      target: string
      relativePath: string
      isDirectory: boolean
      line?: number
      column?: number
    }
  | { action: 'blocked'; target: string; reason: 'blocked-executable' | 'unsupported-scheme' }
  | { action: 'ignore'; reason: 'empty' | 'not-found' }

export interface TerminalTargetFs {
  existsSync: (path: string) => boolean
  isDirectory: (path: string) => boolean
  homedir: () => string
}

const defaultFs: TerminalTargetFs = {
  existsSync,
  isDirectory: (p: string) => {
    try {
      return statSync(p).isDirectory()
    } catch {
      return false
    }
  },
  homedir
}

interface PathVariant {
  candidate: string
  line?: number
  column?: number
}

const HASH_LOCATION_RE = /^#L?(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i

function parseLocationVariants(candidate: string): PathVariant[] {
  const variants: PathVariant[] = [{ candidate }]

  // Strip #L75, #L75-L80, #L75C10, #75-80
  const hashMatch = /^(.+?)#L?(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i.exec(candidate)
  if (hashMatch && hashMatch[1].length > 0) {
    variants.push({
      candidate: hashMatch[1],
      line: parseInt(hashMatch[2], 10),
      column: hashMatch[3] ? parseInt(hashMatch[3], 10) : undefined
    })
  }

  // Strip :line, :line:col, :line-endLine, :line:col-endLine:endCol, :L75-L80
  const colonMatch = /^(.+?):L?(\d+)(?::(\d+))?(?:-L?\d+(?::\d+)?)?$/i.exec(candidate)
  if (colonMatch && colonMatch[1].length > 0) {
    variants.push({
      candidate: colonMatch[1],
      line: parseInt(colonMatch[2], 10),
      column: colonMatch[3] ? parseInt(colonMatch[3], 10) : undefined
    })
  }

  // Strip (line), (line,col), (line-endLine)
  const parenMatch = /^(.+?)\((\d+)(?:,(\d+))?(?:-\d+(?:,\d+)?)?\)$/.exec(candidate)
  if (parenMatch && parenMatch[1].length > 0) {
    variants.push({
      candidate: parenMatch[1],
      line: parseInt(parenMatch[2], 10),
      column: parenMatch[3] ? parseInt(parenMatch[3], 10) : undefined
    })
  }

  return variants
}

function expandHome(candidate: string, getHomedir: () => string): string {
  if (candidate === '~') return getHomedir()
  if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    return resolve(getHomedir(), candidate.slice(2))
  }
  return candidate
}

interface ExistingPathMatch {
  fullPath: string
  line?: number
  column?: number
}

function resolveExistingPath(
  rawCandidate: string,
  projectPath: string | null,
  fsOps: TerminalTargetFs
): ExistingPathMatch | null {
  for (const variant of parseLocationVariants(rawCandidate)) {
    const expanded = expandHome(variant.candidate, fsOps.homedir)
    const isAbs = isAbsolute(expanded) || WINDOWS_DRIVE_RE.test(expanded)
    const fullPath = isAbs
      ? expanded
      : projectPath
        ? resolve(projectPath, expanded)
        : null

    if (fullPath && fsOps.existsSync(fullPath)) {
      return {
        fullPath,
        line: variant.line,
        column: variant.column
      }
    }
  }
  return null
}

function relativeInsideProject(fullPath: string, projectPath: string | null): string | null {
  if (!projectPath) return null
  const normalizedRoot = resolve(projectPath)
  const normalizedTarget = resolve(fullPath)
  const rel = relative(normalizedRoot, normalizedTarget)
  if (rel === '') return ''
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

function resolveLocalPathAction(
  match: ExistingPathMatch,
  projectPath: string | null,
  fsOps: TerminalTargetFs
): TerminalTargetResolution {
  const isDir = fsOps.isDirectory(match.fullPath)
  const relInProject = relativeInsideProject(match.fullPath, projectPath)

  if (relInProject !== null) {
    return {
      action: 'open-in-aide',
      target: resolve(match.fullPath),
      relativePath: relInProject,
      isDirectory: isDir,
      ...(match.line !== undefined ? { line: match.line } : {}),
      ...(match.column !== undefined ? { column: match.column } : {})
    }
  }

  if (isDir) {
    return { action: 'open-path', target: match.fullPath }
  }
  const ext = extname(match.fullPath).toLowerCase()
  if (BLOCKED_EXECUTABLE_EXTENSIONS.has(ext)) {
    return { action: 'blocked', target: match.fullPath, reason: 'blocked-executable' }
  }
  return { action: 'open-path', target: match.fullPath }
}

/**
 * Classifies a raw string clicked in the terminal into an open action:
 * - Files/dirs inside the open project open inside AIDE (editor + file tree).
 * - Safe URLs go to shell.openExternal.
 * - Existing local paths outside the project go to shell.openPath unless executable.
 */
export function resolveTerminalTarget(
  rawTarget: string,
  projectPath: string | null,
  fsOps: TerminalTargetFs = defaultFs
): TerminalTargetResolution {
  const target = rawTarget.trim()
  if (!target) return { action: 'ignore', reason: 'empty' }

  if (ALLOWED_EXTERNAL_URL_RE.test(target)) {
    return { action: 'open-external', target }
  }

  if (FILE_URL_RE.test(target)) {
    try {
      const parsed = new URL(target)
      const hashLoc = HASH_LOCATION_RE.exec(parsed.hash)
      const localPath = fileURLToPath(parsed)
      const existing = resolveExistingPath(localPath, projectPath, fsOps)
      if (existing) {
        if (existing.line === undefined && hashLoc) {
          existing.line = parseInt(hashLoc[1], 10)
          if (hashLoc[2]) existing.column = parseInt(hashLoc[2], 10)
        }
        return resolveLocalPathAction(existing, projectPath, fsOps)
      }
    } catch {
      // Fall through to ignore malformed file:// URLs
    }
    return { action: 'ignore', reason: 'not-found' }
  }

  if (ANY_URL_SCHEME_RE.test(target) || BLOCKED_INLINE_SCHEME_RE.test(target)) {
    return { action: 'blocked', target, reason: 'unsupported-scheme' }
  }

  if (LOCALHOST_URL_RE.test(target)) {
    return { action: 'open-external', target: `http://${target}` }
  }

  const existingPath = resolveExistingPath(target, projectPath, fsOps)
  if (existingPath) {
    return resolveLocalPathAction(existingPath, projectPath, fsOps)
  }

  if (WWW_URL_RE.test(target)) {
    return { action: 'open-external', target: `https://${target}` }
  }

  return { action: 'ignore', reason: 'not-found' }
}

export type OpenTerminalTargetResult =
  | { opened: true; kind: 'external' | 'path' }
  | {
      opened: true
      kind: 'project-file' | 'project-dir'
      path: string
      relativePath: string
      line?: number
      column?: number
    }
  | { opened: false; reason?: string }

export async function openTerminalTarget(
  rawTarget: string,
  projectPath: string | null
): Promise<OpenTerminalTargetResult> {
  const resolved = resolveTerminalTarget(rawTarget, projectPath)

  if (resolved.action === 'open-in-aide') {
    return {
      opened: true,
      kind: resolved.isDirectory ? 'project-dir' : 'project-file',
      path: resolved.target,
      relativePath: resolved.relativePath,
      ...(resolved.line !== undefined ? { line: resolved.line } : {}),
      ...(resolved.column !== undefined ? { column: resolved.column } : {})
    }
  }

  if (resolved.action === 'open-external') {
    try {
      await shell.openExternal(resolved.target)
      return { opened: true, kind: 'external' }
    } catch (err) {
      return { opened: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  if (resolved.action === 'open-path') {
    const errMsg = await shell.openPath(resolved.target)
    return errMsg ? { opened: false, reason: errMsg } : { opened: true, kind: 'path' }
  }

  return { opened: false, reason: resolved.reason }
}
