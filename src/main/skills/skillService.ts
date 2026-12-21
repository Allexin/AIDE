import { promises as fs } from 'fs'
import { resolve } from 'path'
import type { SkillActionResult, SkillsScanResult } from '../../shared/skillsTypes'
import type { CliTool } from '../pty/cliTools/types'
import { canonicalPathKey, scanSkills, type ScanSkillsOptions } from './skillScanner'

const UNKNOWN_SKILL_ERROR = 'Skill not found in discovered skills.'

export interface SkillServiceDeps {
  getActivatedTools: () => string[]
  getStaleDays: () => number
  revealInFolder: (filePath: string) => void
  homeDir?: string
  now?: () => number
  resolveTool?: (toolId: string) => Pick<CliTool, 'id' | 'name' | 'skillDirs'> | undefined
  scan?: (options: ScanSkillsOptions) => Promise<SkillsScanResult>
  utimes?: (filePath: string, atime: Date, mtime: Date) => Promise<void>
}

export interface SkillService {
  scanProjectSkills(projectPath: string): Promise<SkillsScanResult>
  markSkillReviewed(projectPath: string, targetRealPath: string): Promise<SkillActionResult>
  revealSkill(projectPath: string, targetRealPath: string): Promise<SkillActionResult>
}

export function createSkillService(deps: SkillServiceDeps): SkillService {
  const scanFn = deps.scan ?? scanSkills
  const utimesFn = deps.utimes ?? ((filePath, atime, mtime) => fs.utimes(filePath, atime, mtime))
  const nowFn = deps.now ?? (() => Date.now())

  /** Coalesces concurrent scans for the same (projectPath, staleDays, activatedTools). */
  const inFlightScans = new Map<string, { token: symbol; promise: Promise<SkillsScanResult> }>()
  /** Known canonical SKILL.md paths discovered per project (canonical key -> canonical realPath). */
  const knownByProject = new Map<string, Map<string, string>>()
  /** Monotonic per-project scan counter to prevent stale out-of-order scans from overwriting newer known sets. */
  const scanSeqByProject = new Map<string, number>()

  function projectKeyOf(projectPath: string): string {
    return canonicalPathKey(resolve(projectPath))
  }

  function scanProjectSkills(projectPath: string): Promise<SkillsScanResult> {
    const activatedToolIds = deps.getActivatedTools()
    const staleDays = deps.getStaleDays()
    const projectKey = projectKeyOf(projectPath)
    const coalesceKey = `${projectKey}\0${staleDays}\0${activatedToolIds.join('\0')}`

    const existing = inFlightScans.get(coalesceKey)
    if (existing) return existing.promise

    const seq = (scanSeqByProject.get(projectKey) ?? 0) + 1
    scanSeqByProject.set(projectKey, seq)

    const token = Symbol('skills-scan')
    const promise = (async () => {
      try {
        const result = await scanFn({
          projectPath,
          activatedToolIds,
          staleDays,
          homeDir: deps.homeDir,
          nowMs: nowFn(),
          resolveTool: deps.resolveTool
        })
        if (scanSeqByProject.get(projectKey) === seq || !knownByProject.has(projectKey)) {
          const known = new Map<string, string>()
          for (const skill of result.skills) {
            known.set(canonicalPathKey(skill.realPath), skill.realPath)
          }
          knownByProject.set(projectKey, known)
        }
        return result
      } finally {
        if (inFlightScans.get(coalesceKey)?.token === token) {
          inFlightScans.delete(coalesceKey)
        }
      }
    })()

    inFlightScans.set(coalesceKey, { token, promise })
    return promise
  }

  async function resolveKnownSkillPath(projectPath: string, targetRealPath: string): Promise<string | null> {
    if (typeof targetRealPath !== 'string' || !targetRealPath.trim()) return null

    const projectKey = projectKeyOf(projectPath)
    let known = knownByProject.get(projectKey)
    if (!known || known.size === 0) {
      await scanProjectSkills(projectPath)
      known = knownByProject.get(projectKey)
    }
    if (!known) return null

    return known.get(canonicalPathKey(targetRealPath)) ?? null
  }

  async function markSkillReviewed(projectPath: string, targetRealPath: string): Promise<SkillActionResult> {
    const verifiedPath = await resolveKnownSkillPath(projectPath, targetRealPath)
    if (!verifiedPath) {
      return { ok: false, error: UNKNOWN_SKILL_ERROR }
    }

    try {
      const now = new Date(nowFn())
      await utimesFn(verifiedPath, now, now)
      // Invalidate any pre-write in-flight scans across all projects so subsequent refreshes
      // (e.g. triggered by skills:changed) cannot coalesce onto a scan that read the old mtime.
      inFlightScans.clear()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async function revealSkill(projectPath: string, targetRealPath: string): Promise<SkillActionResult> {
    const verifiedPath = await resolveKnownSkillPath(projectPath, targetRealPath)
    if (!verifiedPath) {
      return { ok: false, error: UNKNOWN_SKILL_ERROR }
    }

    try {
      deps.revealInFolder(verifiedPath)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  return {
    scanProjectSkills,
    markSkillReviewed,
    revealSkill
  }
}
