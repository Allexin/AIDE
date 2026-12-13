import type { BrowserWindow } from 'electron'
import { realpathSync, statSync } from 'fs'
import { isAbsolute, relative, resolve, sep } from 'path'

export interface HighlightPayload {
  relPaths: string[]
  seq: number
}

export interface ResolvedHighlight {
  parentRelPath: string
  relPaths: string[]
}

const fold = (p: string): string => (process.platform === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p)
const foldRel = (rel: string): string => (process.platform === 'win32' ? rel.toLowerCase() : rel)

function sameOrInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  if (rel === '') return true
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return false
  return true
}

function parentRelOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx === -1 ? '' : relPath.slice(0, idx)
}

function basenameOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx === -1 ? relPath : relPath.slice(idx + 1)
}

/**
 * Validate and normalize `rawPaths` for highlighting in the project's file tree.
 * All paths must exist (file or directory), lie inside `projectPath`, contain no dot-prefixed
 * segments (which the file tree hides), and share the exact same parent directory.
 * An empty array clears the highlight.
 */
export function resolveHighlightPaths(projectPath: string, rawPaths: unknown): ResolvedHighlight {
  if (!Array.isArray(rawPaths)) {
    throw new Error('"paths" must be an array of file or folder paths.')
  }
  if (rawPaths.length === 0) {
    return { parentRelPath: '', relPaths: [] }
  }

  const root = realpathSync.native(projectPath)
  const foldedRoot = fold(root)
  const relPaths: string[] = []
  const seen = new Set<string>()
  let expectedParent: string | null = null
  let expectedParentFolded: string | null = null

  for (const item of rawPaths) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error('Each entry in "paths" must be a non-empty string.')
    }
    const target = resolve(root, item)
    let real: string
    try {
      real = realpathSync.native(target)
    } catch {
      throw new Error(`Path not found: ${item}`)
    }
    if (!sameOrInside(foldedRoot, fold(real))) {
      throw new Error(`Path is outside the project: ${item}`)
    }
    const relPath = relative(root, real).split(sep).join('/')
    if (!relPath) {
      throw new Error('Cannot highlight the project root itself; pass a file or folder inside the project.')
    }
    if (relPath.split('/').some((segment) => segment.startsWith('.'))) {
      throw new Error(`Cannot highlight "${relPath}": dot-prefixed entries are hidden in the file tree.`)
    }
    const stat = statSync(real)
    if (!stat.isFile() && !stat.isDirectory()) {
      throw new Error(`Not a file or directory: ${item}`)
    }

    const parent = parentRelOf(relPath)
    const parentFolded = foldRel(parent)
    if (expectedParentFolded === null) {
      expectedParent = parent
      expectedParentFolded = parentFolded
    } else if (parentFolded !== expectedParentFolded) {
      const a = expectedParent || '<project root>'
      const b = parent || '<project root>'
      throw new Error(`All highlighted paths must be in the same folder (got "${a}" and "${b}").`)
    }

    const key = foldRel(relPath)
    if (!seen.has(key)) {
      seen.add(key)
      relPaths.push(relPath)
    }
  }

  return { parentRelPath: expectedParent ?? '', relPaths }
}

/**
 * Tracks open project editor windows and delivers purely visual file-tree highlight events.
 */
export class FileTreeHighlightService {
  private readonly windows = new Map<string, { projectPath: string; win: BrowserWindow }>()
  private seq = 0

  attachProject(projectPath: string, win: BrowserWindow): () => void {
    const key = fold(resolve(projectPath))
    const entry = { projectPath, win }
    this.windows.set(key, entry)
    return () => {
      if (this.windows.get(key) === entry) {
        this.windows.delete(key)
      }
    }
  }

  highlight(projectPath: string, rawPaths: unknown): string {
    const entry = this.windows.get(fold(resolve(projectPath)))
    if (!entry || entry.win.isDestroyed()) {
      throw new Error('The project is not open in this AIDE.')
    }
    const { parentRelPath, relPaths } = resolveHighlightPaths(entry.projectPath, rawPaths)
    const payload: HighlightPayload = { relPaths, seq: ++this.seq }
    entry.win.webContents.send('filetree:highlight', payload)

    if (relPaths.length === 0) {
      return 'Cleared file tree highlight.'
    }
    if (relPaths.length === 1) {
      return `Highlighted ${relPaths[0]} in the file tree.`
    }
    const where = parentRelPath ? parentRelPath : 'the project root'
    const names = relPaths.map(basenameOf).join(', ')
    return `Highlighted ${relPaths.length} items in ${where} in the file tree: ${names}.`
  }
}

export const fileTreeHighlightService = new FileTreeHighlightService()
