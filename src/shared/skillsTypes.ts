export type SkillScope = 'project' | 'global'

export interface SkillsConfig {
  /** Warn when a skill's SKILL.md has not been modified for at least this many days. 0 disables the warning. */
  staleDays: number
}

export interface SkillInfo {
  /** Canonical realpath of SKILL.md (deduplication key). */
  realPath: string
  /** Skill name from YAML frontmatter `name`, or parent directory basename as fallback. */
  name: string
  /** Optional short description from YAML frontmatter `description`. */
  description?: string
  /** Scopes where this canonical skill was discovered (at least one). */
  scopes: SkillScope[]
  /** Human-readable CLI / shared source labels (e.g. ["Shared (.agents)", "Codex", "Antigravity"]). */
  sources: string[]
  /** Last modification timestamp (ms since epoch) of the real SKILL.md file. */
  mtimeMs: number
  /** Whole days elapsed since mtimeMs (clamped >= 0). */
  ageDays: number
  /** True when staleDays > 0 && ageDays >= staleDays. */
  isStale: boolean
}

export interface SkillsScanResult {
  skills: SkillInfo[]
  staleCount: number
  staleDays: number
  scannedAt: number
}

export interface SkillActionResult {
  ok: boolean
  error?: string
}

/** Format a skill age in whole days as a concise English label. */
export function formatSkillAge(ageDays: number): string {
  const days = Number.isFinite(ageDays) ? Math.max(0, Math.floor(ageDays)) : 0
  if (days === 0) return 'Today'
  if (days < 60) return `${days}d ago`
  if (days < 365) return `${Math.floor(days / 30)} mo ago`
  return `${Math.floor(days / 365)} yr ago`
}

/** Build an English prompt asking an AI CLI tab to review the selected skills. */
export function buildSkillReviewPrompt(skills: SkillInfo[]): string {
  if (skills.length === 0) return ''

  const countPhrase = skills.length === 1 ? 'skill' : `${skills.length} skills`
  const pronoun = skills.length === 1 ? 'it is' : 'they are'
  const lines: string[] = [
    `Please review the following ${countPhrase} to check whether ${pronoun} still up to date with current CLI and model conventions:`,
    ''
  ]

  for (const skill of skills) {
    const scopeLabel = skill.scopes
      .map((scope) => (scope === 'project' ? 'Project' : 'Global'))
      .join(' + ')
    const sourceLabel = skill.sources.length > 0 ? skill.sources.join(', ') : 'Unknown'
    const dayWord = skill.ageDays === 1 ? 'day' : 'days'
    const ageLabel = `${formatSkillAge(skill.ageDays)} (${Math.max(0, Math.floor(skill.ageDays))} ${dayWord} old)`

    lines.push(`- ${skill.name}`)
    lines.push(`  - File: ${skill.realPath}`)
    lines.push(`  - Scope: ${scopeLabel}`)
    lines.push(`  - Sources: ${sourceLabel}`)
    lines.push(`  - Age: ${ageLabel}`)
  }

  lines.push('')
  lines.push(`For each ${skills.length === 1 ? 'skill' : 'listed skill'}:`)
  lines.push('1. Read the SKILL.md file and any referenced files if needed.')
  lines.push('2. Review its frontmatter, structure, and instructions against current CLI and model conventions.')
  lines.push('3. Clearly say when a skill is still up to date and needs no changes.')
  lines.push('4. Discuss any proposed changes with me before rewriting files.')

  return lines.join('\n')
}
