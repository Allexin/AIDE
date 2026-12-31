import { promises as fs } from 'fs'
import { resolve } from 'path'
import type { SkillActionResult, SkillsScanResult } from '../../shared/skillsTypes'
import {
  resolveProjectIsolationContext,
  type ProjectIsolationContext
} from '../config/projectIsolation'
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
  resolveIsolation?: (projectPath: string) => ProjectIsolationContext
  scan?: (options: ScanSkillsOptions) => Promise<SkillsScanResult>
  utimes?: (filePath: string, atime: Date, mtime: Date) => Promise<void>
}

export interface SkillService {
  scanProjectSkills(projectPath: string, isolation?: ProjectIsolationContext): Promise<SkillsScanResult>
  markSkillReviewed(
    projectPath: string,
    targetRealPath: string,
    isolation?: ProjectIsolationContext
  ): Promise<SkillActionResult>
  revealSkill(
    projectPath: string,
    targetRealPath: string,
    isolation?: ProjectIsolationContext
  ): Promise<SkillActionResult>
}

export function createSkillService(deps: SkillServiceDeps): SkillService {
  const scanFn = deps.scan ?? scanSkills
  const utimesFn = deps.utimes ?? ((filePath, atime, mtime) => fs.utimes(filePath, atime, mtime))
  const nowFn = deps.now ?? (() => Date.now())
  const resolveIsolationFn = deps.resolveIsolation ?? resolveProjectIsolationContext

  /** Coalesces concurrent scans for the same (projectPath, isolation, staleDays, activatedTools). */
  const inFlightScans = new Map<string, { token: symbol; promise: Promise<SkillsScanResult> }>()
  /** Known canonical SKILL.md paths discovered per (projectPath, isolation) scope. */
  const knownByProject = new Map<string, Map<string, string>>()
  /** Monotonic per-(projectPath, isolation) scan counter to prevent stale out-of-order scans from overwriting newer known sets. */
  const scanSeqByProject = new Map<string, number>()

  function scopedProjectKeyOf(projectPath: string, isolationCtx: ProjectIsolationContext): string {
    const projectKey = canonicalPathKey(resolve(projectPath))
    const isolationKey = isolationCtx.isolated
      ? `1\0${isolationCtx.homeDir ? canonicalPathKey(resolve(isolationCtx.homeDir)) : ''}`
      : '0'
    return `${projectKey}\0${isolationKey}`
  }

  function scanProjectSkills(
    projectPath: string,
    isolation?: ProjectIsolationContext
  ): Promise<SkillsScanResult> {
    const activatedToolIds = deps.getActivatedTools()
    const staleDays = deps.getStaleDays()
    const isolationCtx = isolation ?? resolveIsolationFn(projectPath)
    const scopedKey = scopedProjectKeyOf(projectPath, isolationCtx)
    const coalesceKey = `${scopedKey}\0${staleDays}\0${activatedToolIds.join('\0')}`

    const existing = inFlightScans.get(coalesceKey)
    if (existing) return existing.promise

    const seq = (scanSeqByProject.get(scopedKey) ?? 0) + 1
    scanSeqByProject.set(scopedKey, seq)

    const token = Symbol('skills-scan')
    const promise = (async () => {
      try {
        const result = await scanFn({
          projectPath,
          activatedToolIds,
          staleDays,
          homeDir: deps.homeDir,
          nowMs: nowFn(),
          resolveTool: deps.resolveTool,
          isolation: isolationCtx
        })
        if (scanSeqByProject.get(scopedKey) === seq || !knownByProject.has(scopedKey)) {
          const known = new Map<string, string>()
          for (const skill of result.skills) {
            known.set(canonicalPathKey(skill.realPath), skill.realPath)
          }
          knownByProject.set(scopedKey, known)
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

  async function resolveKnownSkillPath(
    projectPath: string,
    targetRealPath: string,
    isolation?: ProjectIsolationContext
  ): Promise<string | null> {
    if (typeof targetRealPath !== 'string' || !targetRealPath.trim()) return null

    const isolationCtx = isolation ?? resolveIsolationFn(projectPath)
    const scopedKey = scopedProjectKeyOf(projectPath, isolationCtx)
    let known = knownByProject.get(scopedKey)
    if (!known || known.size === 0) {
      await scanProjectSkills(projectPath, isolationCtx)
      known = knownByProject.get(scopedKey)
    }
    if (!known) return null

    return known.get(canonicalPathKey(targetRealPath)) ?? null
  }

  async function markSkillReviewed(
    projectPath: string,
    targetRealPath: string,
    isolation?: ProjectIsolationContext
  ): Promise<SkillActionResult> {
    const verifiedPath = await resolveKnownSkillPath(projectPath, targetRealPath, isolation)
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

  async function revealSkill(
    projectPath: string,
    targetRealPath: string,
    isolation?: ProjectIsolationContext
  ): Promise<SkillActionResult> {
    const verifiedPath = await resolveKnownSkillPath(projectPath, targetRealPath, isolation)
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
