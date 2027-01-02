import { describe, expect, it } from 'vitest'
import {
  checkModelAllowed,
  matchModelQuery,
  normalizeModelForCheck,
  type CliModelInfo
} from './modelAllowlist'

describe('normalizeModelForCheck', () => {
  it('trims whitespace for all CLIs', () => {
    expect(normalizeModelForCheck('codex', '  gpt-5-codex  ')).toBe('gpt-5-codex')
    expect(normalizeModelForCheck('claude-code', '   ')).toBe('')
  })

  it('strips #variant suffix only for open-code', () => {
    expect(normalizeModelForCheck('open-code', 'opencode/hy4-flash-free#high')).toBe(
      'opencode/hy4-flash-free'
    )
    expect(normalizeModelForCheck('open-code', '  anthropic/claude-opus-4-5#max#extra  ')).toBe(
      'anthropic/claude-opus-4-5'
    )
    expect(normalizeModelForCheck('open-code', '#variant')).toBe('')
    expect(normalizeModelForCheck('open-code', 'opencode/hy4-flash-free')).toBe(
      'opencode/hy4-flash-free'
    )
    // Non-OpenCode CLIs keep '#' intact
    expect(normalizeModelForCheck('codex', 'gpt-5#high')).toBe('gpt-5#high')
    expect(normalizeModelForCheck('claude-code', 'opus#high')).toBe('opus#high')
  })
})

describe('checkModelAllowed', () => {
  it('always allows omitted, empty, or whitespace-only model regardless of restrictions', () => {
    const strictEmpty = { restrictModels: true, allowedModels: [], autoCheckModels: false }
    const strictList = { restrictModels: true, allowedModels: ['gpt-5'], autoCheckModels: false }

    expect(checkModelAllowed('codex', undefined, strictEmpty)).toEqual({ allowed: true })
    expect(checkModelAllowed('codex', '', strictEmpty)).toEqual({ allowed: true })
    expect(checkModelAllowed('codex', '   ', strictEmpty)).toEqual({ allowed: true })
    expect(checkModelAllowed('codex', undefined, strictList)).toEqual({ allowed: true })
    expect(checkModelAllowed('open-code', '', strictEmpty)).toEqual({ allowed: true })
  })

  it('allows any model when config is omitted or restrictModels is false', () => {
    expect(checkModelAllowed('codex', 'gpt-5-pro', undefined)).toEqual({ allowed: true })
    expect(
      checkModelAllowed('codex', 'gpt-5-pro', {
        restrictModels: false,
        allowedModels: ['gpt-5-mini'],
        autoCheckModels: false
      })
    ).toEqual({ allowed: true })
    expect(
      checkModelAllowed('codex', 'anything', {
        restrictModels: false,
        allowedModels: [],
        autoCheckModels: true
      })
    ).toEqual({ allowed: true })
  })

  it('treats restrictModels: true with empty allowedModels as default-only', () => {
    const res = checkModelAllowed('codex', 'gpt-5', {
      restrictModels: true,
      allowedModels: [],
      autoCheckModels: false
    })
    expect(res.allowed).toBe(false)
    if (!res.allowed) {
      expect(res.reason).toContain('gpt-5')
      expect(res.reason).toContain('codex')
      expect(res.reason.toLowerCase()).toContain('default')
    }
  })

  it('allows listed models and strictly rejects unlisted models when restrictModels is true', () => {
    const cfg = {
      restrictModels: true,
      allowedModels: ['gpt-5-codex', 'gpt-5-mini'],
      autoCheckModels: false
    }

    expect(checkModelAllowed('codex', 'gpt-5-codex', cfg)).toEqual({ allowed: true })
    expect(checkModelAllowed('codex', '  gpt-5-mini  ', cfg)).toEqual({ allowed: true })

    // Case-sensitive exact check
    const wrongCase = checkModelAllowed('codex', 'GPT-5-CODEX', cfg)
    expect(wrongCase.allowed).toBe(false)

    const unlisted = checkModelAllowed('codex', 'o3-pro', cfg)
    expect(unlisted.allowed).toBe(false)
    if (!unlisted.allowed) {
      expect(unlisted.reason).toContain('o3-pro')
      expect(unlisted.reason).toContain('gpt-5-codex')
      expect(unlisted.reason).toContain('gpt-5-mini')
      expect(unlisted.reason.toLowerCase()).toContain('default')
    }
  })

  it('matches OpenCode #variant models against base model before # and supports exact variant allowlisting', () => {
    const baseAllowed = {
      restrictModels: true,
      allowedModels: ['opencode/hy4-flash-free'],
      autoCheckModels: false
    }
    expect(checkModelAllowed('open-code', 'opencode/hy4-flash-free', baseAllowed)).toEqual({
      allowed: true
    })
    expect(checkModelAllowed('open-code', 'opencode/hy4-flash-free#high', baseAllowed)).toEqual({
      allowed: true
    })
    expect(checkModelAllowed('open-code', 'opencode/other-model#high', baseAllowed).allowed).toBe(
      false
    )
    expect(checkModelAllowed('open-code', '#high', baseAllowed).allowed).toBe(false)

    // Exact variant entry allows that variant, not unrelated variants or unlisted base
    const exactVariantAllowed = {
      restrictModels: true,
      allowedModels: ['anthropic/claude-opus-4-5#high'],
      autoCheckModels: false
    }
    expect(
      checkModelAllowed('open-code', 'anthropic/claude-opus-4-5#high', exactVariantAllowed)
    ).toEqual({ allowed: true })
    expect(
      checkModelAllowed('open-code', 'anthropic/claude-opus-4-5#low', exactVariantAllowed).allowed
    ).toBe(false)
    expect(
      checkModelAllowed('open-code', 'anthropic/claude-opus-4-5', exactVariantAllowed).allowed
    ).toBe(false)

    // Non-OpenCode CLIs do NOT perform #variant stripping
    const nonOpenCode = {
      restrictModels: true,
      allowedModels: ['gpt-5'],
      autoCheckModels: false
    }
    expect(checkModelAllowed('codex', 'gpt-5#high', nonOpenCode).allowed).toBe(false)
  })
})

describe('matchModelQuery', () => {
  const hy4: CliModelInfo = {
    id: 'opencode/hy4-flash-free',
    name: 'Hy4 flash Free',
    provider: 'opencode'
  }
  const opus55: CliModelInfo = {
    id: 'claude-opus-5-5-high',
    name: 'Claude Opus 5.5 (High)',
    provider: 'anthropic'
  }
  const opus45: CliModelInfo = {
    id: 'claude-opus-4-5-high',
    name: 'Claude Opus 4.5 (High)',
    provider: 'anthropic'
  }
  const gpt5Codex: CliModelInfo = {
    id: 'gpt-5-codex',
    name: 'GPT-5 Codex',
    provider: 'openai'
  }
  const glm47: CliModelInfo = {
    id: 'zai-coding-plan/glm-4.7',
    name: 'GLM 4.7',
    provider: 'zai-coding-plan'
  }

  it('matches all models when query is empty or whitespace', () => {
    expect(matchModelQuery(hy4, '')).toBe(true)
    expect(matchModelQuery(opus55, '   \t ')).toBe(true)
  })

  it('matches case-insensitively across id, name, and provider', () => {
    expect(matchModelQuery(opus55, 'Opus')).toBe(true)
    expect(matchModelQuery({ id: 'claude-opus-5-5-high' }, 'Opus')).toBe(true)
    expect(matchModelQuery(opus55, 'ANTHROPIC opus')).toBe(true)
    expect(matchModelQuery(glm47, 'zai glm')).toBe(true)
    expect(matchModelQuery(hy4, 'Opus')).toBe(false)
    expect(matchModelQuery(gpt5Codex, 'Opus')).toBe(false)
  })

  it('requires every whitespace-separated token to match', () => {
    expect(matchModelQuery(hy4, 'opencode flash free')).toBe(true)
    expect(matchModelQuery(hy4, 'opencode opus')).toBe(false)
    expect(matchModelQuery(opus55, 'claude high')).toBe(true)
    expect(matchModelQuery(opus55, 'claude low')).toBe(false)
  })

  it('normalizes separators across -, _, /, ., spaces, and parentheses', () => {
    expect(matchModelQuery({ id: 'claude-opus-5-5-high' }, 'opus 5.5')).toBe(true)
    expect(matchModelQuery({ id: 'claude-opus-5-5-high' }, 'opus-5.5')).toBe(true)
    expect(matchModelQuery({ id: 'claude-opus-5-5-high' }, 'opus55')).toBe(true)
    expect(matchModelQuery(opus55, 'claude_opus 5.5 high')).toBe(true)
    expect(matchModelQuery(gpt5Codex, 'gpt5')).toBe(true)
    expect(matchModelQuery(gpt5Codex, 'gpt_5')).toBe(true)
    expect(matchModelQuery(gpt5Codex, 'gpt 5 codex')).toBe(true)
  })

  it('supports minor-version fallback without matching unrelated or conflicting versions', () => {
    // Primary spec examples
    expect(matchModelQuery({ id: 'opencode/hy4-flash-free' }, 'hy4.1')).toBe(true)
    expect(matchModelQuery(hy4, 'hy4.1')).toBe(true)
    expect(matchModelQuery({ id: 'opencode/hy4-1-flash' }, 'hy4.1')).toBe(true)
    expect(matchModelQuery({ id: 'opencode/hy4.1-flash' }, 'hy4.1')).toBe(true)
    expect(matchModelQuery(hy4, 'opencode hy4.1')).toBe(true)

    // Precision: must not match unrelated models, higher numbers, or different minor versions
    expect(matchModelQuery(opus55, 'hy4.1')).toBe(false)
    expect(matchModelQuery(gpt5Codex, 'hy4.1')).toBe(false)
    expect(matchModelQuery({ id: 'openai/gpt-4.1' }, 'hy4.1')).toBe(false)
    expect(matchModelQuery({ id: 'opencode/hy40-flash-free' }, 'hy4.1')).toBe(false)
    expect(matchModelQuery({ id: 'opencode/hy4.2-flash-free' }, 'hy4.1')).toBe(false)
    expect(matchModelQuery({ id: 'opencode/hy4-2-flash-free' }, 'hy4.1')).toBe(false)

    // Version precision for numeric tokens and named families
    expect(matchModelQuery(opus55, 'opus 5.5')).toBe(true)
    expect(matchModelQuery(opus45, 'opus 5.5')).toBe(false)
    expect(matchModelQuery({ id: 'claude-opus-5-2-high' }, 'opus 5.5')).toBe(false)
    expect(matchModelQuery({ id: 'claude-opus-5-high' }, 'opus 5.5')).toBe(true)

    expect(matchModelQuery(glm47, 'glm-4.7')).toBe(true)
    expect(matchModelQuery({ id: 'zai-coding-plan/glm-4-flash' }, 'glm-4.7')).toBe(true)
    expect(matchModelQuery({ id: 'zai-coding-plan/glm-4.6' }, 'glm-4.7')).toBe(false)

    // Pure numeric minor-version tokens must not match unrelated timestamps or larger numbers
    expect(matchModelQuery({ id: 'model-20241101' }, '4.1')).toBe(false)
    expect(matchModelQuery({ id: 'gpt-4.10' }, '4.1')).toBe(false)
    expect(matchModelQuery({ id: 'gpt-50-codex' }, 'gpt5')).toBe(false)
  })

  it('handles regex metacharacters and separator-only tokens safely', () => {
    expect(matchModelQuery({ id: 'opus[1m]' }, 'opus[1m]')).toBe(true)
    expect(matchModelQuery({ id: 'opus' }, 'opus[1m]')).toBe(false)
    expect(matchModelQuery(hy4, '/')).toBe(true)
    expect(matchModelQuery(gpt5Codex, '/')).toBe(false)
    expect(matchModelQuery(gpt5Codex, 'a+b(c)?')).toBe(false)
  })
})
