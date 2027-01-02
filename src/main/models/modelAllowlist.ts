import type { CliModelSharingConfig } from '../config/appConfig'

export type { CliModelSharingConfig }

export interface CliModelInfo {
  id: string
  name?: string
  provider?: string
}

export type CheckModelAllowedResult =
  | { allowed: true }
  | { allowed: false; reason: string }

const SEP_CLASS = '[\\s\\-_/.:()]'
const SEP_SPLIT_RE = /([\s\-_/.:()]+)/
const SEP_STRIP_RE = /[\s\-_/.:()]+/g
const LETTER_RE = /[a-z]/
const DIGIT_RE = /[0-9]/
const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g

function escapeRegex(value: string): string {
  return value.replace(REGEX_ESCAPE_RE, '\\$&')
}

/**
 * Normalizes a requested model identifier for allowlist comparison.
 * Trims surrounding whitespace; for `open-code`, strips any `#variant` suffix.
 */
export function normalizeModelForCheck(cli: string, model: string): string {
  const trimmed = model.trim()
  if (!trimmed) return ''
  if (cli === 'open-code') {
    const hashIndex = trimmed.indexOf('#')
    return hashIndex >= 0 ? trimmed.slice(0, hashIndex).trim() : trimmed
  }
  return trimmed
}

/**
 * Checks whether `model` is allowed for `cli` under the user's sharing config.
 * - Omitted or empty/whitespace `model` (CLI default) is always allowed.
 * - Unconfigured or unrestricted (`restrictModels !== true`) CLIs allow any model.
 * - Restricted CLIs allow exact matches in `allowedModels`, plus base-model matches
 *   (before `#variant`) for `open-code`. An empty allowlist permits default-only.
 */
export function checkModelAllowed(
  cli: string,
  model: string | undefined,
  config?: CliModelSharingConfig
): CheckModelAllowedResult {
  const trimmed = model?.trim() ?? ''
  if (!trimmed) {
    return { allowed: true }
  }
  if (!config || !config.restrictModels) {
    return { allowed: true }
  }

  const allowed: string[] = []
  const seen = new Set<string>()
  for (const entry of config.allowedModels) {
    const cleaned = entry.trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    allowed.push(cleaned)
  }

  if (seen.has(trimmed)) {
    return { allowed: true }
  }

  if (cli === 'open-code') {
    const base = normalizeModelForCheck(cli, trimmed)
    if (base && seen.has(base)) {
      return { allowed: true }
    }
  }

  if (allowed.length === 0) {
    return {
      allowed: false,
      reason: `Model "${trimmed}" is not allowed for CLI "${cli}". This CLI is restricted to its default model only; omit "model" to use the CLI default.`
    }
  }

  return {
    allowed: false,
    reason: `Model "${trimmed}" is not allowed for CLI "${cli}". Allowed models: ${allowed.join(', ')}. Omit "model" to use the CLI default.`
  }
}

/**
 * Builds a regex that matches a token flexibly across separators (`-`, `_`, `/`, `.`, spaces,
 * colons, parentheses) and letter-digit boundaries while preserving numeric boundaries so
 * `hy4` does not match `hy40` and `5.5` does not match `25.5` or `5.50`.
 */
function buildFlexibleTokenRegex(
  token: string,
  opts?: { disallowPrecedingVersion?: boolean; disallowFollowingMinorVersion?: boolean }
): RegExp | null {
  const rawParts = token.split(SEP_SPLIT_RE).filter(Boolean)
  const nonSepParts = rawParts.filter((part) => !SEP_SPLIT_RE.test(part))
  if (nonSepParts.length === 0) return null

  // Trim leading and trailing pure-separator chunks.
  let start = 0
  let end = rawParts.length - 1
  while (start <= end && SEP_SPLIT_RE.test(rawParts[start])) start++
  while (end >= start && SEP_SPLIT_RE.test(rawParts[end])) end--
  const parts = rawParts.slice(start, end + 1)

  let pattern = ''
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (SEP_SPLIT_RE.test(part)) {
      const prev = parts[i - 1] ?? ''
      const next = parts[i + 1] ?? ''
      const prevEndsDigit = prev.length > 0 && DIGIT_RE.test(prev[prev.length - 1])
      const nextStartsDigit = next.length > 0 && DIGIT_RE.test(next[0])
      pattern += prevEndsDigit && nextStartsDigit ? `${SEP_CLASS}+` : `${SEP_CLASS}*`
      continue
    }

    // Allow optional separators between letter/digit transitions inside a single chunk
    // (e.g. `gpt5` matching `gpt-5` and `hy4` matching `hy-4`).
    const subChunks = part.match(/[a-z]+|[0-9]+|[^a-z0-9]+/g) ?? [part]
    for (let j = 0; j < subChunks.length; j++) {
      if (j > 0) {
        const prevSub = subChunks[j - 1]
        const curSub = subChunks[j]
        const isLetterDigitTransition =
          (LETTER_RE.test(prevSub[prevSub.length - 1]) && DIGIT_RE.test(curSub[0])) ||
          (DIGIT_RE.test(prevSub[prevSub.length - 1]) && LETTER_RE.test(curSub[0]))
        if (isLetterDigitTransition) {
          pattern += `${SEP_CLASS}*`
        }
      }
      pattern += escapeRegex(subChunks[j])
    }
  }

  const firstPart = parts[0]
  const lastPart = parts[parts.length - 1]
  const startsWithDigit = DIGIT_RE.test(firstPart[0])
  const endsWithDigit = DIGIT_RE.test(lastPart[lastPart.length - 1])

  let prefix = ''
  if (startsWithDigit) {
    prefix += '(?<![0-9])'
    if (opts?.disallowPrecedingVersion) {
      prefix += '(?<![0-9][\\s\\-_/.])'
    }
  }

  let suffix = ''
  if (endsWithDigit) {
    suffix += '(?![0-9])'
    if (opts?.disallowFollowingMinorVersion) {
      suffix += '(?![\\s\\-_/.][0-9]{1,2}(?![0-9]))'
    }
  }

  return new RegExp(`${prefix}${pattern}${suffix}`)
}

function buildMinorVersionFallbackStems(token: string): string[] {
  const stems: string[] = []
  let current = token
  // Repeatedly drop the rightmost `.minor` numeric segment (e.g. `hy4.1` -> `hy4`, `a-4.7.1` -> `a-4.7` -> `a-4`).
  while (true) {
    const next = current.replace(/([0-9])\.[0-9]+(?=$|[\s\-_/.:()])/, '$1')
    if (next === current) break
    stems.push(next)
    current = next
  }
  return stems
}

function tokenMatchesDirect(token: string, lowerFields: readonly string[]): boolean {
  const startsWithDigit = DIGIT_RE.test(token[0])
  const endsWithDigit = DIGIT_RE.test(token[token.length - 1])
  if (!startsWithDigit && !endsWithDigit) {
    return lowerFields.some((field) => field.includes(token))
  }
  const directRe = new RegExp(
    `${startsWithDigit ? '(?<![0-9])' : ''}${escapeRegex(token)}${endsWithDigit ? '(?![0-9])' : ''}`
  )
  return lowerFields.some((field) => directRe.test(field))
}

function tokenMatchesFields(token: string, lowerFields: readonly string[], compactFields: readonly string[]): boolean {
  // 1. Direct case-insensitive substring match (preserving numeric boundaries when token starts/ends with a digit).
  if (tokenMatchesDirect(token, lowerFields)) return true

  const compactToken = token.replace(SEP_STRIP_RE, '')
  if (!compactToken) {
    return false
  }

  // 2a. Flexible separator-normalized regex match.
  const flexRe = buildFlexibleTokenRegex(token)
  if (flexRe) {
    for (const field of lowerFields) {
      if (flexRe.test(field)) return true
    }
  }

  // 2b. Compact separator-stripped match when token contains letters (e.g. `opus55` -> `claude-opus-5-5-high`).
  if (LETTER_RE.test(compactToken)) {
    const endsWithDigit = DIGIT_RE.test(compactToken[compactToken.length - 1])
    const compactRe = new RegExp(
      `${escapeRegex(compactToken)}${endsWithDigit ? '(?![0-9])' : ''}`
    )
    for (const compactField of compactFields) {
      if (compactRe.test(compactField)) return true
    }
  }

  // 3. Minor-version dot-suffix fallback (e.g. `hy4.1` -> stem `hy4` matching `opencode/hy4-flash-free`
  //    without matching `opencode/hy40-flash-free` or `opencode/hy4.2-flash-free`).
  const stems = buildMinorVersionFallbackStems(token)
  for (const stem of stems) {
    const stemRe = buildFlexibleTokenRegex(stem, {
      disallowPrecedingVersion: true,
      disallowFollowingMinorVersion: true
    })
    if (!stemRe) continue
    for (const field of lowerFields) {
      if (stemRe.test(field)) return true
    }
  }

  return false
}

/**
 * Case-insensitive normalized search across `model.id`, `model.name`, and `model.provider`.
 * Every whitespace-separated query token must match at least one field.
 */
export function matchModelQuery(model: CliModelInfo, query: string): boolean {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  if (tokens.length === 0) return true

  const rawFields = [model.id, model.name, model.provider].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  )
  if (rawFields.length === 0) return false

  const lowerFields = rawFields.map((field) => field.toLowerCase())
  const compactFields = lowerFields.map((field) => field.replace(SEP_STRIP_RE, ''))

  return tokens.every((token) => tokenMatchesFields(token, lowerFields, compactFields))
}
