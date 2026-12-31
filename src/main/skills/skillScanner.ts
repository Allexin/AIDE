import { promises as fs, type Dirent } from 'fs'
import { homedir } from 'os'
import { basename, dirname, join, resolve } from 'path'
import { parse as parseYaml } from 'yaml'
import type { SkillInfo, SkillScope, SkillsScanResult } from '../../shared/skillsTypes'
import type { ProjectIsolationContext } from '../config/projectIsolation'
import { getToolById } from '../pty/cliTools/registry'
import type { CliTool } from '../pty/cliTools/types'

export const SHARED_SKILLS_SOURCE = 'Shared (.agents)'

const SKILL_FILENAME = 'SKILL.md'
const FRONTMATTER_READ_BYTES = 4096
const MS_PER_DAY = 86_400_000

export interface SkillRoot {
  dirPath: string
  scope: SkillScope
  source: string
}

export interface ScanSkillsOptions {
  projectPath: string
  activatedToolIds: string[]
  staleDays: number
  /** Override home directory (defaults to os.homedir()). */
  homeDir?: string
  /** Override current timestamp in ms (defaults to Date.now()). */
  nowMs?: number
  /** Override CLI tool lookup (defaults to getToolById). */
  resolveTool?: (toolId: string) => Pick<CliTool, 'id' | 'name' | 'skillDirs'> | undefined
  /** Project isolation context when the project runs in Isolated mode. */
  isolation?: ProjectIsolationContext
}

interface DiscoveredHit {
  realPath: string
  mtimeMs: number
  scope: SkillScope
  source: string
}

interface MergedSkill {
  realPath: string
  mtimeMs: number
  hasProject: boolean
  hasGlobal: boolean
  sources: string[]
}

/** Case-normalized canonical key matching the host filesystem semantics. */
export function canonicalPathKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath
}

const YAML_NON_SCALAR_PREFIX = /^([|>\[{&*!%@`,\]}]|[-?:](?:\s|$))/

function parseSingleLineYamlValue(raw: string, allowPlainColon: boolean): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  // Reject block scalars, flow collections, anchors/aliases/tags, and sequence/mapping prefixes.
  if (YAML_NON_SCALAR_PREFIX.test(trimmed)) return undefined

  if (trimmed.startsWith('"') || trimmed.startsWith("'") || !allowPlainColon) {
    try {
      const parsed: unknown = parseYaml(trimmed)
      if (typeof parsed !== 'string') return undefined
      const normalized = parsed.trim()
      return normalized || undefined
    } catch {
      return undefined
    }
  }

  // Plain single-line description: allow unquoted colons (e.g. "Handle foo: bar") while rejecting
  // YAML null/boolean literals.
  if (/^(?:null|~|true|false)$/i.test(trimmed)) return undefined
  return trimmed
}

/** Parse optional YAML frontmatter (`---` ... `---`) for `name` and single-line `description`. */
export function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
  const clean = content.startsWith('\uFEFF') ? content.slice(1) : content
  const lines = clean.split(/\r?\n/)
  if (lines.length === 0 || lines[0].trim() !== '---') return {}

  let endIdx = -1
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed === '---' || trimmed === '...') {
      endIdx = i
      break
    }
  }
  if (endIdx === -1) return {}

  let seenName = false
  let seenDescription = false
  let name: string | undefined
  let description: string | undefined

  for (let i = 1; i < endIdx; i++) {
    const line = lines[i]
    if (!line || /^\s/.test(line) || line.startsWith('#')) continue
    const match = /^(name|description)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]
    if (key === 'name' && !seenName) {
      seenName = true
      name = parseSingleLineYamlValue(match[2], false)
    } else if (key === 'description' && !seenDescription) {
      seenDescription = true
      description = parseSingleLineYamlValue(match[2], true)
    }
  }

  return { name, description }
}

async function readFrontmatterHead(filePath: string): Promise<string> {
  let fh: fs.FileHandle | undefined
  try {
    fh = await fs.open(filePath, 'r')
    const buf = Buffer.alloc(FRONTMATTER_READ_BYTES)
    const { bytesRead } = await fh.read(buf, 0, FRONTMATTER_READ_BYTES, 0)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    await fh?.close().catch(() => {})
  }
}

/** Build the deduplicated list of project and global skill roots for a scan. */
export function collectSkillRoots(
  projectPath: string,
  activatedToolIds: string[],
  homeDir: string = homedir(),
  resolveTool: (toolId: string) => Pick<CliTool, 'id' | 'name' | 'skillDirs'> | undefined = getToolById,
  isolation?: ProjectIsolationContext
): SkillRoot[] {
  const effectiveHomeDir = isolation?.isolated && isolation.homeDir ? isolation.homeDir : homeDir
  const rawRoots: SkillRoot[] = [
    { dirPath: resolve(projectPath, '.agents', 'skills'), scope: 'project', source: SHARED_SKILLS_SOURCE },
    { dirPath: resolve(effectiveHomeDir, '.agents', 'skills'), scope: 'global', source: SHARED_SKILLS_SOURCE }
  ]

  for (const toolId of activatedToolIds) {
    const tool = resolveTool(toolId)
    if (!tool?.skillDirs) continue

    for (const relDir of tool.skillDirs.project ?? []) {
      rawRoots.push({
        dirPath: resolve(projectPath, relDir),
        scope: 'project',
        source: tool.name
      })
    }

    for (const absDir of tool.skillDirs.global?.(effectiveHomeDir, isolation) ?? []) {
      rawRoots.push({
        dirPath: resolve(absDir),
        scope: 'global',
        source: tool.name
      })
    }
  }

  const seen = new Set<string>()
  const deduped: SkillRoot[] = []
  for (const root of rawRoots) {
    const key = `${canonicalPathKey(root.dirPath)}\0${root.scope}\0${root.source}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(root)
  }
  return deduped
}

async function scanRoot(root: SkillRoot): Promise<DiscoveredHit[]> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(root.dirPath, { withFileTypes: true })
  } catch {
    return []
  }

  const candidates = entries.filter(
    (entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink())
  )

  const hits = await Promise.all(
    candidates.map(async (entry): Promise<DiscoveredHit | null> => {
      const candidatePath = join(root.dirPath, entry.name, SKILL_FILENAME)
      try {
        const realPath = await fs.realpath(candidatePath)
        const st = await fs.stat(realPath)
        if (!st.isFile()) return null
        return {
          realPath,
          mtimeMs: st.mtimeMs,
          scope: root.scope,
          source: root.source
        }
      } catch {
        return null
      }
    })
  )

  return hits.filter((hit): hit is DiscoveredHit => hit !== null)
}

/** Asynchronously scan shared and activated CLI skill directories, deduplicating by SKILL.md realpath. */
export async function scanSkills(options: ScanSkillsOptions): Promise<SkillsScanResult> {
  const isolation = options.isolation
  const homeDir =
    isolation?.isolated && isolation.homeDir ? isolation.homeDir : (options.homeDir ?? homedir())
  const nowMs = options.nowMs ?? Date.now()
  const staleDays = options.staleDays
  const roots = collectSkillRoots(
    options.projectPath,
    options.activatedToolIds,
    homeDir,
    options.resolveTool,
    isolation
  )

  const hitsByRoot = await Promise.all(roots.map((root) => scanRoot(root)))
  const merged = new Map<string, MergedSkill>()

  for (const rootHits of hitsByRoot) {
    for (const hit of rootHits) {
      const key = canonicalPathKey(hit.realPath)
      const existing = merged.get(key)
      if (!existing) {
        merged.set(key, {
          realPath: hit.realPath,
          mtimeMs: hit.mtimeMs,
          hasProject: hit.scope === 'project',
          hasGlobal: hit.scope === 'global',
          sources: [hit.source]
        })
      } else {
        if (hit.scope === 'project') existing.hasProject = true
        if (hit.scope === 'global') existing.hasGlobal = true
        if (!existing.sources.includes(hit.source)) {
          existing.sources.push(hit.source)
        }
      }
    }
  }

  const skills: SkillInfo[] = await Promise.all(
    Array.from(merged.values()).map(async (entry) => {
      const head = await readFrontmatterHead(entry.realPath)
      const meta = parseSkillFrontmatter(head)
      const fallbackName = basename(dirname(entry.realPath))
      const name = meta.name || fallbackName
      const scopes: SkillScope[] = []
      if (entry.hasProject) scopes.push('project')
      if (entry.hasGlobal) scopes.push('global')
      const ageDays = Math.max(0, Math.floor((nowMs - entry.mtimeMs) / MS_PER_DAY))
      const isStale = staleDays > 0 && ageDays >= staleDays

      const info: SkillInfo = {
        realPath: entry.realPath,
        name,
        ...(meta.description ? { description: meta.description } : {}),
        scopes,
        sources: entry.sources,
        mtimeMs: entry.mtimeMs,
        ageDays,
        isStale
      }
      return info
    })
  )

  skills.sort((a, b) => {
    if (a.isStale !== b.isStale) return a.isStale ? -1 : 1
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs
    return a.name.localeCompare(b.name)
  })

  const staleCount = skills.reduce((count, skill) => count + (skill.isStale ? 1 : 0), 0)

  return {
    skills,
    staleCount,
    staleDays,
    scannedAt: nowMs
  }
}
