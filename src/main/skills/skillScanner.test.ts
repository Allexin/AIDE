import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  buildSkillReviewPrompt,
  formatSkillAge,
  type SkillInfo
} from '../../shared/skillsTypes'
import {
  resolveProjectIsolationContext,
  writeProjectIsolationFlag
} from '../config/projectIsolation'
import { getRegisteredTools, getToolById } from '../pty/cliTools/registry'
import {
  collectSkillRoots,
  parseSkillFrontmatter,
  scanSkills,
  SHARED_SKILLS_SOURCE
} from './skillScanner'
import { createSkillService } from './skillService'

const MS_PER_DAY = 86_400_000
const NOW_MS = Date.UTC(2026, 11, 21, 12, 0, 0)
const ORIGINAL_CODEX_HOME = process.env.CODEX_HOME
const ORIGINAL_XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME

let tempRoot = ''
let caseCounter = 0

beforeEach(() => {
  delete process.env.CODEX_HOME
  delete process.env.XDG_CONFIG_HOME
})

async function makeCaseDirs(): Promise<{ projectDir: string; homeDir: string; storeDir: string }> {
  if (!tempRoot) {
    tempRoot = await fs.mkdtemp(join(tmpdir(), 'aide-skills-test-'))
  }
  const base = join(tempRoot, `case-${++caseCounter}`)
  const projectDir = join(base, 'project')
  const homeDir = join(base, 'home')
  const storeDir = join(base, 'store')
  await Promise.all([
    fs.mkdir(projectDir, { recursive: true }),
    fs.mkdir(homeDir, { recursive: true }),
    fs.mkdir(storeDir, { recursive: true })
  ])
  return { projectDir, homeDir, storeDir }
}

async function createSkill(
  skillDir: string,
  content: string,
  ageDays: number,
  nowMs: number = NOW_MS
): Promise<string> {
  await fs.mkdir(skillDir, { recursive: true })
  const skillFile = join(skillDir, 'SKILL.md')
  await fs.writeFile(skillFile, content, 'utf8')
  const mtime = new Date(nowMs - ageDays * MS_PER_DAY)
  await fs.utimes(skillFile, mtime, mtime)
  return fs.realpath(skillFile)
}

async function linkSkillDir(targetDir: string, linkPath: string): Promise<void> {
  await fs.mkdir(join(linkPath, '..'), { recursive: true })
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  await fs.symlink(targetDir, linkPath, type)
}

afterAll(async () => {
  if (ORIGINAL_CODEX_HOME === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = ORIGINAL_CODEX_HOME
  if (ORIGINAL_XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG_CONFIG_HOME

  if (tempRoot) {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

describe('CLI tool skillDirs declarations', () => {
  it('declares project and global skillDirs on all 7 registered AI CLI adapters', () => {
    const tools = getRegisteredTools()
    expect(tools).toHaveLength(7)

    const fakeHome = join(tmpdir(), 'fake-home')

    const expected: Record<string, { project: string[]; global: string[] }> = {
      'claude-code': {
        project: ['.claude/skills'],
        global: [join(fakeHome, '.claude', 'skills')]
      },
      codex: {
        project: ['.codex/skills'],
        global: [join(fakeHome, '.codex', 'skills')]
      },
      antigravity: {
        project: ['.agent/skills', '.gemini/skills'],
        global: [join(fakeHome, '.gemini', 'config', 'skills'), join(fakeHome, '.gemini', 'skills')]
      },
      'open-code': {
        project: ['.opencode/skills'],
        global: [join(fakeHome, '.config', 'opencode', 'skills')]
      },
      'cursor-agent': {
        project: ['.cursor/skills'],
        global: [join(fakeHome, '.cursor', 'skills')]
      },
      'qwen-code': {
        project: ['.qwen/skills'],
        global: [join(fakeHome, '.qwen', 'skills')]
      },
      devin: {
        project: ['.devin/skills'],
        global: [join(fakeHome, '.config', 'devin', 'skills'), join(fakeHome, '.devin', 'skills')]
      }
    }

    for (const tool of tools) {
      expect(tool.skillDirs, `${tool.id} should declare skillDirs`).toBeDefined()
      expect(tool.skillDirs?.project).toEqual(expected[tool.id].project)
      expect(tool.skillDirs?.global?.(fakeHome)).toEqual(expected[tool.id].global)
    }
  })

  it('honors CODEX_HOME and XDG_CONFIG_HOME overrides for global roots', () => {
    const fakeHome = join(tmpdir(), 'fake-home')
    const customCodex = join(tmpdir(), 'custom-codex')
    const customXdg = join(tmpdir(), 'custom-xdg')
    process.env.CODEX_HOME = customCodex
    process.env.XDG_CONFIG_HOME = customXdg

    expect(getToolById('codex')?.skillDirs?.global?.(fakeHome)).toEqual([join(customCodex, 'skills')])
    expect(getToolById('open-code')?.skillDirs?.global?.(fakeHome)).toEqual([join(customXdg, 'opencode', 'skills')])
    expect(getToolById('devin')?.skillDirs?.global?.(fakeHome)).toEqual([
      join(customXdg, 'devin', 'skills'),
      join(fakeHome, '.devin', 'skills')
    ])
  })
})

describe('parseSkillFrontmatter', () => {
  it('parses name and single-line description including quotes and colons', () => {
    expect(
      parseSkillFrontmatter('---\nname: my-skill\ndescription: Handle foo: bar cleanly\n---\n# Body')
    ).toEqual({
      name: 'my-skill',
      description: 'Handle foo: bar cleanly'
    })

    expect(
      parseSkillFrontmatter('\uFEFF---\r\nname: "Quoted \\"Skill\\""\r\ndescription: \'It\'\'s fine\'\r\n---\r\n')
    ).toEqual({
      name: 'Quoted "Skill"',
      description: "It's fine"
    })
  })

  it('ignores nested keys, block scalar indicators, and malformed or absent frontmatter', () => {
    expect(
      parseSkillFrontmatter('---\nmetadata:\n  name: nested-name\ndescription: |\n  multiline\n---\n')
    ).toEqual({
      name: undefined,
      description: undefined
    })

    expect(parseSkillFrontmatter('# No frontmatter here')).toEqual({})
    expect(parseSkillFrontmatter('---\nname: unclosed\n')).toEqual({})
  })

  it('rejects malformed quoted strings and non-scalar YAML values so directory fallback applies', () => {
    const malformedNames = [
      '---\nname: "unterminated\n---\n',
      "---\nname: 'unterminated\n---\n",
      '---\nname: "trailing\\"escape\n---\n',
      '---\nname: "quoted" extra\n---\n',
      '---\nname: [alpha, beta]\n---\n',
      '---\nname: [unclosed\n---\n',
      '---\nname: { key: value }\n---\n',
      '---\nname: null\n---\n',
      '---\nname: ~\n---\n',
      '---\nname: true\n---\n',
      '---\nname: 123\n---\n',
      '---\nname: nested: mapping\n---\n'
    ]
    for (const content of malformedNames) {
      expect(parseSkillFrontmatter(content).name, content).toBeUndefined()
    }

    expect(parseSkillFrontmatter('---\ndescription: "unterminated\n---\n').description).toBeUndefined()
    expect(parseSkillFrontmatter('---\ndescription: [a, b]\n---\n').description).toBeUndefined()
    expect(parseSkillFrontmatter('---\ndescription: { a: 1 }\n---\n').description).toBeUndefined()
    expect(parseSkillFrontmatter('---\ndescription: null\n---\n').description).toBeUndefined()
  })
})

describe('scanSkills', () => {
  it('scans project and global roots, includes shared .agents/skills, and filters by activated CLIs', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()

    const sharedProj = await createSkill(
      join(projectDir, '.agents', 'skills', 'shared-proj'),
      '---\nname: Shared Project Skill\ndescription: Shared across CLIs\n---\n',
      10
    )
    const sharedGlob = await createSkill(
      join(homeDir, '.agents', 'skills', 'shared-glob'),
      '---\nname: Shared Global Skill\n---\n',
      120
    )
    const claudeProj = await createSkill(
      join(projectDir, '.claude', 'skills', 'claude-only'),
      '---\nname: Claude Project Skill\n---\n',
      95
    )
    await createSkill(
      join(homeDir, '.cursor', 'skills', 'cursor-inactive'),
      '---\nname: Cursor Inactive Skill\n---\n',
      200
    )

    const result = await scanSkills({
      projectPath: projectDir,
      homeDir,
      activatedToolIds: ['claude-code'],
      staleDays: 90,
      nowMs: NOW_MS
    })

    expect(result.staleDays).toBe(90)
    expect(result.scannedAt).toBe(NOW_MS)
    expect(result.staleCount).toBe(2)
    expect(result.skills.map((s) => s.realPath)).toEqual([sharedGlob, claudeProj, sharedProj])

    expect(result.skills[0]).toMatchObject({
      name: 'Shared Global Skill',
      scopes: ['global'],
      sources: [SHARED_SKILLS_SOURCE],
      ageDays: 120,
      isStale: true
    })
    expect(result.skills[1]).toMatchObject({
      name: 'Claude Project Skill',
      scopes: ['project'],
      sources: ['Claude Code'],
      ageDays: 95,
      isStale: true
    })
    expect(result.skills[2]).toMatchObject({
      name: 'Shared Project Skill',
      description: 'Shared across CLIs',
      scopes: ['project'],
      sources: [SHARED_SKILLS_SOURCE],
      ageDays: 10,
      isStale: false
    })
  })

  it('skips dot-entries, non-directories, missing SKILL.md, and broken links', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()
    const skillsRoot = join(projectDir, '.agents', 'skills')

    await createSkill(join(skillsRoot, '.trash'), '---\nname: Trashed\n---\n', 150)
    await createSkill(join(skillsRoot, '.system'), '---\nname: System\n---\n', 150)
    await fs.mkdir(join(skillsRoot, 'empty-folder'), { recursive: true })
    await fs.writeFile(join(skillsRoot, 'plain-file.txt'), 'not a dir', 'utf8')
    await fs.mkdir(join(skillsRoot, 'dir-as-skill-md', 'SKILL.md'), { recursive: true })
    await linkSkillDir(join(projectDir, 'does-not-exist'), join(skillsRoot, 'broken-link'))

    const validPath = await createSkill(join(skillsRoot, 'valid-fallback'), '# Just markdown body', 5)
    const malformedQuotedPath = await createSkill(
      join(skillsRoot, 'malformed-quoted'),
      '---\nname: "unterminated\ndescription: [a, b]\n---\n',
      6
    )
    const flowNamePath = await createSkill(
      join(skillsRoot, 'flow-collection'),
      '---\nname: { a: 1 }\n---\n',
      7
    )

    const result = await scanSkills({
      projectPath: projectDir,
      homeDir,
      activatedToolIds: [],
      staleDays: 90,
      nowMs: NOW_MS
    })

    expect(result.skills).toHaveLength(3)
    expect(result.skills).toMatchObject([
      {
        realPath: flowNamePath,
        name: 'flow-collection',
        scopes: ['project'],
        sources: [SHARED_SKILLS_SOURCE],
        ageDays: 7,
        isStale: false
      },
      {
        realPath: malformedQuotedPath,
        name: 'malformed-quoted',
        scopes: ['project'],
        sources: [SHARED_SKILLS_SOURCE],
        ageDays: 6,
        isStale: false
      },
      {
        realPath: validPath,
        name: 'valid-fallback',
        scopes: ['project'],
        sources: [SHARED_SKILLS_SOURCE],
        ageDays: 5,
        isStale: false
      }
    ])
    expect(result.skills.every((s) => s.description === undefined)).toBe(true)
  })

  it('deduplicates symlinked/junctioned skills via SKILL.md realpath, merges scopes/sources, and uses real SKILL.md mtime', async () => {
    const { projectDir, homeDir, storeDir } = await makeCaseDirs()

    const canonicalDir = join(storeDir, 'canonical-skill')
    const realSkillPath = await createSkill(
      canonicalDir,
      '---\nname: Unified Skill\ndescription: Linked everywhere\n---\n',
      110
    )

    // Link the same physical skill into global Codex, global Antigravity, and project Claude + shared .agents
    await linkSkillDir(canonicalDir, join(homeDir, '.codex', 'skills', 'unified-codex'))
    await linkSkillDir(canonicalDir, join(homeDir, '.gemini', 'config', 'skills', 'unified-agy'))
    await linkSkillDir(canonicalDir, join(projectDir, '.claude', 'skills', 'unified-claude'))
    await linkSkillDir(canonicalDir, join(projectDir, '.agents', 'skills', 'unified-shared'))

    const result = await scanSkills({
      projectPath: projectDir,
      homeDir,
      activatedToolIds: ['codex', 'antigravity', 'claude-code'],
      staleDays: 90,
      nowMs: NOW_MS
    })

    expect(result.skills).toHaveLength(1)
    expect(result.staleCount).toBe(1)
    expect(result.skills[0]).toMatchObject({
      realPath: realSkillPath,
      name: 'Unified Skill',
      description: 'Linked everywhere',
      // project always ordered before global
      scopes: ['project', 'global'],
      sources: [SHARED_SKILLS_SOURCE, 'Codex', 'Google Antigravity', 'Claude Code'],
      ageDays: 110,
      isStale: true
    })
  })

  it('enforces staleDays boundaries, disables warnings at 0, clamps future mtimes, and sorts deterministically', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()
    const root = join(projectDir, '.agents', 'skills')

    await createSkill(join(root, 'exactly-90'), '---\nname: Beta\n---\n', 90)
    await createSkill(join(root, 'also-90'), '---\nname: Alpha\n---\n', 90)
    await createSkill(join(root, 'oldest-200'), '---\nname: Oldest\n---\n', 200)
    await createSkill(join(root, 'fresh-89'), '---\nname: AlmostStale\n---\n', 89)
    await createSkill(join(root, 'future-skill'), '---\nname: Future\n---\n', -5)

    const result = await scanSkills({
      projectPath: projectDir,
      homeDir,
      activatedToolIds: [],
      staleDays: 90,
      nowMs: NOW_MS
    })

    expect(result.staleCount).toBe(3)
    expect(result.skills.map((s) => ({ name: s.name, ageDays: s.ageDays, isStale: s.isStale }))).toEqual([
      { name: 'Oldest', ageDays: 200, isStale: true },
      { name: 'Alpha', ageDays: 90, isStale: true },
      { name: 'Beta', ageDays: 90, isStale: true },
      { name: 'AlmostStale', ageDays: 89, isStale: false },
      { name: 'Future', ageDays: 0, isStale: false }
    ])

    const disabled = await scanSkills({
      projectPath: projectDir,
      homeDir,
      activatedToolIds: [],
      staleDays: 0,
      nowMs: NOW_MS
    })
    expect(disabled.staleCount).toBe(0)
    expect(disabled.skills.every((s) => !s.isStale)).toBe(true)
  })

  it('resolves isolated global skill roots against isolation.homeDir and passes isolation to tool.skillDirs.global while preserving Standard behavior', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()
    const isoCtx = resolveProjectIsolationContext(projectDir, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(projectDir, { isolated: false })

    // Set host overrides that must be ignored when isolated and honored when Standard
    const hostCodexHome = join(homeDir, 'custom-host-codex')
    const hostXdgConfig = join(homeDir, 'custom-host-xdg')
    process.env.CODEX_HOME = hostCodexHome
    process.env.XDG_CONFIG_HOME = hostXdgConfig

    // Create host global skills (must NOT appear in isolated scan)
    const hostShared = await createSkill(
      join(homeDir, '.agents', 'skills', 'host-shared'),
      '---\nname: Host Shared Skill\n---\n',
      50
    )
    const hostCodex = await createSkill(
      join(hostCodexHome, 'skills', 'host-codex'),
      '---\nname: Host Codex Skill\n---\n',
      50
    )
    const hostOpenCode = await createSkill(
      join(hostXdgConfig, 'opencode', 'skills', 'host-opencode'),
      '---\nname: Host OpenCode Skill\n---\n',
      50
    )

    // Create isolated global skills (must ONLY appear in isolated scan)
    const isoShared = await createSkill(
      join(isoCtx.homeDir, '.agents', 'skills', 'iso-shared'),
      '---\nname: Isolated Shared Skill\n---\n',
      100
    )
    const isoCodex = await createSkill(
      join(isoCtx.homeDir, '.codex', 'skills', 'iso-codex'),
      '---\nname: Isolated Codex Skill\n---\n',
      95
    )
    const isoOpenCode = await createSkill(
      join(isoCtx.xdgConfigHome, 'opencode', 'skills', 'iso-opencode'),
      '---\nname: Isolated OpenCode Skill\n---\n',
      92
    )
    // Project-scoped skill appears in both modes
    const projSkill = await createSkill(
      join(projectDir, '.claude', 'skills', 'proj-claude'),
      '---\nname: Project Claude Skill\n---\n',
      10
    )

    // Verify collectSkillRoots forwards isolation.homeDir and isolation to tool.skillDirs.global
    const globalSpy = vi.fn((home: string) => [join(home, '.custom', 'skills')])
    const customRoots = collectSkillRoots(
      projectDir,
      ['custom-tool'],
      homeDir,
      () => ({
        id: 'custom-tool',
        name: 'Custom Tool',
        skillDirs: { global: globalSpy }
      }),
      isoCtx
    )
    expect(globalSpy).toHaveBeenCalledWith(isoCtx.homeDir, isoCtx)
    expect(customRoots.map((r) => r.dirPath)).toContain(join(isoCtx.homeDir, '.agents', 'skills'))
    expect(customRoots.map((r) => r.dirPath)).not.toContain(join(homeDir, '.agents', 'skills'))

    // Isolated scan discovers isolated global + project skills and excludes host global skills
    const isoResult = await scanSkills({
      projectPath: projectDir,
      homeDir,
      activatedToolIds: ['claude-code', 'codex', 'open-code'],
      staleDays: 90,
      nowMs: NOW_MS,
      isolation: isoCtx
    })
    const isoPaths = isoResult.skills.map((s) => s.realPath)
    expect(isoPaths).toEqual([isoShared, isoCodex, isoOpenCode, projSkill])
    expect(isoPaths).not.toContain(hostShared)
    expect(isoPaths).not.toContain(hostCodex)
    expect(isoPaths).not.toContain(hostOpenCode)

    // Standard behavior preserved for BOTH omitted isolation and explicit isolated:false
    for (const stdIsolation of [undefined, stdCtx]) {
      const stdResult = await scanSkills({
        projectPath: projectDir,
        homeDir,
        activatedToolIds: ['claude-code', 'codex', 'open-code'],
        staleDays: 90,
        nowMs: NOW_MS,
        isolation: stdIsolation
      })
      const stdPaths = new Set(stdResult.skills.map((s) => s.realPath))
      expect(stdPaths).toEqual(new Set([hostShared, hostCodex, hostOpenCode, projSkill]))
      expect(stdPaths.has(isoShared)).toBe(false)
      expect(stdPaths.has(isoCodex)).toBe(false)
      expect(stdPaths.has(isoOpenCode)).toBe(false)
    }
  })
})

describe('createSkillService', () => {
  it('coalesces concurrent scans with identical (projectPath, staleDays, activatedTools)', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()
    let releaseScan!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseScan = resolve
    })

    const scanSpy = vi.fn(async (opts: Parameters<typeof scanSkills>[0]) => {
      await gate
      return scanSkills(opts)
    })

    let activeTools = ['codex']
    let staleDays = 90
    const service = createSkillService({
      getActivatedTools: () => activeTools,
      getStaleDays: () => staleDays,
      revealInFolder: vi.fn(),
      homeDir,
      now: () => NOW_MS,
      scan: scanSpy
    })

    const p1 = service.scanProjectSkills(projectDir)
    const p2 = service.scanProjectSkills(projectDir)
    expect(p1).toBe(p2)

    // Changing staleDays or activatedTools does not coalesce with the old scan
    staleDays = 30
    const p3 = service.scanProjectSkills(projectDir)
    expect(p3).not.toBe(p1)

    activeTools = ['codex', 'claude-code']
    const p4 = service.scanProjectSkills(projectDir)
    expect(p4).not.toBe(p3)

    releaseScan()
    const [r1, r2] = await Promise.all([p1, p2, p3, p4])
    expect(scanSpy).toHaveBeenCalledTimes(3)
    expect(r1).toBe(r2)

    // Once completed, a subsequent scan runs fresh
    await service.scanProjectSkills(projectDir)
    expect(scanSpy).toHaveBeenCalledTimes(4)
  })

  it('validates discovered paths for markSkillReviewed and revealSkill, updates mtime, and rejects unknown paths', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()
    const skillPath = await createSkill(
      join(projectDir, '.agents', 'skills', 'stale-one'),
      '---\nname: Stale One\n---\n',
      150
    )
    const outsideFile = join(projectDir, 'outside.md')
    await fs.writeFile(outsideFile, 'do not touch', 'utf8')
    const revealSpy = vi.fn()

    const service = createSkillService({
      getActivatedTools: () => [],
      getStaleDays: () => 90,
      revealInFolder: revealSpy,
      homeDir,
      now: () => NOW_MS
    })

    // Works even before an explicit scan (auto-refreshes empty known set)
    const unknownMark = await service.markSkillReviewed(projectDir, outsideFile)
    expect(unknownMark).toEqual({ ok: false, error: 'Skill not found in discovered skills.' })

    const unknownReveal = await service.revealSkill(projectDir, outsideFile)
    expect(unknownReveal).toEqual({ ok: false, error: 'Skill not found in discovered skills.' })
    expect(revealSpy).not.toHaveBeenCalled()

    const revealOk = await service.revealSkill(projectDir, skillPath)
    expect(revealOk).toEqual({ ok: true })
    expect(revealSpy).toHaveBeenCalledWith(skillPath)

    const beforeScan = await service.scanProjectSkills(projectDir)
    expect(beforeScan.staleCount).toBe(1)

    const markOk = await service.markSkillReviewed(projectDir, skillPath)
    expect(markOk).toEqual({ ok: true })

    const st = await fs.stat(skillPath)
    expect(Math.abs(st.mtimeMs - NOW_MS)).toBeLessThan(2000)

    const afterScan = await service.scanProjectSkills(projectDir)
    expect(afterScan.staleCount).toBe(0)
    expect(afterScan.skills[0].ageDays).toBe(0)
    expect(afterScan.skills[0].isStale).toBe(false)
  })

  it('returns error result when utimes fails', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()
    const skillPath = await createSkill(
      join(projectDir, '.agents', 'skills', 'readonly-skill'),
      '---\nname: Readonly Skill\n---\n',
      120
    )

    const service = createSkillService({
      getActivatedTools: () => [],
      getStaleDays: () => 90,
      revealInFolder: vi.fn(),
      homeDir,
      now: () => NOW_MS,
      utimes: async () => {
        const err = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
        throw err
      }
    })

    const res = await service.markSkillReviewed(projectDir, skillPath)
    expect(res).toEqual({ ok: false, error: 'EPERM: operation not permitted' })
  })

  it('invalidates pre-write in-flight scans across projects after markSkillReviewed succeeds', async () => {
    const { projectDir: projectA, homeDir } = await makeCaseDirs()
    const { projectDir: projectB } = await makeCaseDirs()
    const globalSkillPath = await createSkill(
      join(homeDir, '.agents', 'skills', 'shared-global'),
      '---\nname: Shared Global\n---\n',
      150
    )

    let releaseFirstA!: () => void
    let releaseFirstB!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseFirstA = resolve
    })
    const gateB = new Promise<void>((resolve) => {
      releaseFirstB = resolve
    })
    let callCountA = 0
    let callCountB = 0

    const scanSpy = vi.fn(async (opts: Parameters<typeof scanSkills>[0]) => {
      const result = await scanSkills(opts)
      if (opts.projectPath === projectA && ++callCountA === 2) {
        // Second scan for projectA has already read the old mtime before utimes completes
        await gateA
      } else if (opts.projectPath === projectB && ++callCountB === 1) {
        // First scan for projectB has already read the old mtime before utimes completes
        await gateB
      }
      return result
    })

    const service = createSkillService({
      getActivatedTools: () => [],
      getStaleDays: () => 90,
      revealInFolder: vi.fn(),
      homeDir,
      now: () => NOW_MS,
      scan: scanSpy
    })

    // Seed known skills for projectA so markSkillReviewed validates immediately
    const initialA = await service.scanProjectSkills(projectA)
    expect(initialA.staleCount).toBe(1)

    // Start delayed scans on both projects that read the pre-write (stale) mtime
    const delayedScanA = service.scanProjectSkills(projectA)
    const delayedScanB = service.scanProjectSkills(projectB)

    // Allow both delayed scans to read the old mtime before marking reviewed
    await vi.waitFor(() => {
      expect(callCountA).toBe(2)
      expect(callCountB).toBe(1)
    })

    const markRes = await service.markSkillReviewed(projectA, globalSkillPath)
    expect(markRes).toEqual({ ok: true })

    // Post-write refreshes (as triggered by skills:changed) must NOT coalesce onto the pre-write scans
    const refreshA = service.scanProjectSkills(projectA)
    const refreshB = service.scanProjectSkills(projectB)
    expect(refreshA).not.toBe(delayedScanA)
    expect(refreshB).not.toBe(delayedScanB)

    const [freshA, freshB] = await Promise.all([refreshA, refreshB])
    expect(freshA.staleCount).toBe(0)
    expect(freshA.skills[0].isStale).toBe(false)
    expect(freshB.staleCount).toBe(0)
    expect(freshB.skills[0].isStale).toBe(false)

    // Release delayed pre-write scans and ensure they settle cleanly without corrupting later state
    releaseFirstA()
    releaseFirstB()
    const [staleA, staleB] = await Promise.all([delayedScanA, delayedScanB])
    expect(staleA.staleCount).toBe(1)
    expect(staleB.staleCount).toBe(1)
  })

  it('resolves project isolation automatically, passes it to scan, and includes isolated state in coalesceKey', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()
    const isoCtx = resolveProjectIsolationContext(projectDir, { isolated: true })
    const stdCtx = resolveProjectIsolationContext(projectDir, { isolated: false })

    // Disk-backed isolation marker (.aide/project.json { isolated: true }) is auto-resolved
    writeProjectIsolationFlag(projectDir, true)
    const hostSkill = await createSkill(
      join(homeDir, '.agents', 'skills', 'host-only'),
      '---\nname: Host Only\n---\n',
      10
    )
    const isoSkill = await createSkill(
      join(isoCtx.homeDir, '.agents', 'skills', 'iso-only'),
      '---\nname: Iso Only\n---\n',
      10
    )

    const diskService = createSkillService({
      getActivatedTools: () => ['claude-code'],
      getStaleDays: () => 90,
      revealInFolder: vi.fn(),
      homeDir,
      now: () => NOW_MS
    })
    const diskScan = await diskService.scanProjectSkills(projectDir)
    expect(diskScan.skills.map((s) => s.realPath)).toEqual([isoSkill])
    expect(diskScan.skills.map((s) => s.realPath)).not.toContain(hostSkill)

    // CoalesceKey separates isolated vs standard scans for the same projectPath
    let releaseScan!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseScan = resolve
    })
    const seenIsolations: Array<boolean | undefined> = []
    const scanSpy = vi.fn(async (opts: Parameters<typeof scanSkills>[0]) => {
      seenIsolations.push(opts.isolation?.isolated)
      await gate
      return scanSkills(opts)
    })

    let currentIsolation = stdCtx
    const service = createSkillService({
      getActivatedTools: () => ['claude-code'],
      getStaleDays: () => 90,
      revealInFolder: vi.fn(),
      homeDir,
      now: () => NOW_MS,
      resolveIsolation: () => currentIsolation,
      scan: scanSpy
    })

    const pStd1 = service.scanProjectSkills(projectDir)
    const pStd2 = service.scanProjectSkills(projectDir)
    expect(pStd1).toBe(pStd2)

    currentIsolation = isoCtx
    const pIso1 = service.scanProjectSkills(projectDir)
    const pIso2 = service.scanProjectSkills(projectDir)
    expect(pIso1).not.toBe(pStd1)
    expect(pIso1).toBe(pIso2)

    releaseScan()
    const [rStd, rIso] = await Promise.all([pStd1, pIso1])
    expect(scanSpy).toHaveBeenCalledTimes(2)
    expect(seenIsolations).toEqual([false, true])
    expect(rStd.skills.map((s) => s.realPath)).toEqual([hostSkill])
    expect(rIso.skills.map((s) => s.realPath)).toEqual([isoSkill])
  })

  it('scopes known skill authorization and scan sequence by isolation mode so switching Standard to Isolated rejects host skill actions even while an isolated scan is pending', async () => {
    const { projectDir, homeDir } = await makeCaseDirs()
    const stdCtx = resolveProjectIsolationContext(projectDir, { isolated: false })
    const isoCtx = resolveProjectIsolationContext(projectDir, { isolated: true })

    const hostSkill = await createSkill(
      join(homeDir, '.agents', 'skills', 'host-global-skill'),
      '---\nname: Host Global\n---\n',
      150
    )
    const isoSkill = await createSkill(
      join(isoCtx.homeDir, '.agents', 'skills', 'iso-global-skill'),
      '---\nname: Isolated Global\n---\n',
      150
    )

    let releaseIsoScan!: () => void
    const isoScanGate = new Promise<void>((resolve) => {
      releaseIsoScan = resolve
    })
    let currentIsolation = stdCtx
    const revealSpy = vi.fn()
    const utimesSpy = vi.fn(async () => {})
    const scanSpy = vi.fn(async (opts: Parameters<typeof scanSkills>[0]) => {
      if (opts.isolation?.isolated) {
        await isoScanGate
      }
      return scanSkills(opts)
    })

    const service = createSkillService({
      getActivatedTools: () => ['claude-code'],
      getStaleDays: () => 90,
      revealInFolder: revealSpy,
      homeDir,
      now: () => NOW_MS,
      resolveIsolation: () => currentIsolation,
      scan: scanSpy,
      utimes: utimesSpy
    })

    // 1. Complete a Standard scan so hostSkill is cached under Standard scope
    const stdScan = await service.scanProjectSkills(projectDir)
    expect(stdScan.skills.map((s) => s.realPath)).toEqual([hostSkill])

    // 2. Switch the same project to Isolated and start an isolated scan that has not completed yet
    currentIsolation = isoCtx
    const pendingIsoScan = service.scanProjectSkills(projectDir)

    // 3. Issue host skill actions BEFORE the isolated scan completes — must NOT authorize from Standard cache
    const markHostPromise = service.markSkillReviewed(projectDir, hostSkill)
    const revealHostPromise = service.revealSkill(projectDir, hostSkill)

    // Neither action may execute against the host skill while isolated scan is still pending
    await Promise.resolve()
    await Promise.resolve()
    expect(utimesSpy).not.toHaveBeenCalled()
    expect(revealSpy).not.toHaveBeenCalled()

    // Release the isolated scan; both host skill actions must be rejected and only isoSkill authorized
    releaseIsoScan()
    const [isoScanResult, markHostRes, revealHostRes] = await Promise.all([
      pendingIsoScan,
      markHostPromise,
      revealHostPromise
    ])

    expect(isoScanResult.skills.map((s) => s.realPath)).toEqual([isoSkill])
    expect(markHostRes).toEqual({ ok: false, error: 'Skill not found in discovered skills.' })
    expect(revealHostRes).toEqual({ ok: false, error: 'Skill not found in discovered skills.' })
    expect(utimesSpy).not.toHaveBeenCalled()
    expect(revealSpy).not.toHaveBeenCalled()

    // Actions on the isolated skill succeed in Isolated mode
    expect(await service.markSkillReviewed(projectDir, isoSkill)).toEqual({ ok: true })
    expect(await service.revealSkill(projectDir, isoSkill)).toEqual({ ok: true })
    expect(utimesSpy).toHaveBeenCalledWith(isoSkill, expect.any(Date), expect.any(Date))
    expect(revealSpy).toHaveBeenCalledWith(isoSkill)
  })
})

describe('formatSkillAge and buildSkillReviewPrompt', () => {
  it('formats ages into concise English labels', () => {
    expect(formatSkillAge(-3)).toBe('Today')
    expect(formatSkillAge(Number.NaN)).toBe('Today')
    expect(formatSkillAge(0)).toBe('Today')
    expect(formatSkillAge(1)).toBe('1d ago')
    expect(formatSkillAge(45)).toBe('45d ago')
    expect(formatSkillAge(59)).toBe('59d ago')
    expect(formatSkillAge(60)).toBe('2 mo ago')
    expect(formatSkillAge(90)).toBe('3 mo ago')
    expect(formatSkillAge(365)).toBe('1 yr ago')
    expect(formatSkillAge(800)).toBe('2 yr ago')
  })

  it('builds a clear English review prompt listing metadata and review rules', () => {
    expect(buildSkillReviewPrompt([])).toBe('')

    const skills: SkillInfo[] = [
      {
        realPath: 'E:\\Skills\\alpha\\SKILL.md',
        name: 'alpha',
        scopes: ['project', 'global'],
        sources: ['Shared (.agents)', 'Codex'],
        mtimeMs: NOW_MS - 120 * MS_PER_DAY,
        ageDays: 120,
        isStale: true
      },
      {
        realPath: 'E:\\Skills\\beta\\SKILL.md',
        name: 'beta',
        scopes: ['global'],
        sources: ['Claude Code'],
        mtimeMs: NOW_MS - 95 * MS_PER_DAY,
        ageDays: 95,
        isStale: true
      }
    ]

    const prompt = buildSkillReviewPrompt(skills)
    expect(prompt).toContain('alpha')
    expect(prompt).toContain('E:\\Skills\\alpha\\SKILL.md')
    expect(prompt).toContain('Project + Global')
    expect(prompt).toContain('Shared (.agents), Codex')
    expect(prompt).toContain('4 mo ago (120 days old)')
    expect(prompt).toContain('beta')
    expect(prompt).toContain('Claude Code')
    expect(prompt).toContain('frontmatter')
    expect(prompt).toContain('before rewriting')
    expect(prompt).toContain('up to date')
  })
})
