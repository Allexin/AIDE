import { describe, expect, it, vi } from 'vitest'
import type { CliModelSharingConfig } from '../../config/appConfig'
import type { CliModelCacheEntry } from '../../models/modelCatalogStore'
import { ALL_FEATURES_ON, toolFeature } from '../../../shared/features'
import { buildModelTools, resolveSharedCliModels, type ModelToolEnvironment } from './modelTools'
import { buildPipelineTools, filterToolsByScope } from './tools'
import type { ToolContext } from './protocol'

const ctx: ToolContext = {
  projectPath: '/projects/demo',
  connectionId: 'conn-1',
  tabId: 'tab-1',
  clientInfo: null
}

function makeSharing(partial?: Partial<CliModelSharingConfig>): CliModelSharingConfig {
  return {
    restrictModels: partial?.restrictModels ?? false,
    allowedModels: partial?.allowedModels ?? [],
    autoCheckModels: partial?.autoCheckModels ?? false
  }
}

function makeCatalog(models: CliModelCacheEntry['models']): CliModelCacheEntry {
  return {
    models,
    seenModelIds: models.map((m) => m.id),
    lastCheckedAt: 1_700_000_000_000,
    lastError: null,
    source: 'cli'
  }
}

describe('resolveSharedCliModels', () => {
  it('returns restricted: false and empty models when CLI is unconfigured', () => {
    const view = resolveSharedCliModels(
      'codex',
      makeSharing({ restrictModels: false, allowedModels: ['gpt-6.3-astra'] }),
      makeCatalog([{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' }])
    )
    expect(view).toEqual({ restricted: false, models: [] })
  })

  it('enriches allowedModels with cached name/provider and uses CLAUDE_CODE_MODEL_ALIASES fallback for claude-code when uncached', () => {
    const openCodeView = resolveSharedCliModels(
      'open-code',
      makeSharing({
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free', 'aitunnel/uncached-slug', 'opencode/hy4-flash-free']
      }),
      makeCatalog([
        { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' }
      ])
    )
    expect(openCodeView).toEqual({
      restricted: true,
      models: [
        { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
        { id: 'aitunnel/uncached-slug' }
      ]
    })

    // Uncached claude-code falls back to CLAUDE_CODE_MODEL_ALIASES for display names.
    const claudeUncached = resolveSharedCliModels(
      'claude-code',
      makeSharing({ restrictModels: true, allowedModels: ['opus', 'sonnet[1m]', 'claude-custom-pin'] }),
      null
    )
    expect(claudeUncached).toEqual({
      restricted: true,
      models: [
        { id: 'opus', name: 'Claude Opus' },
        { id: 'sonnet[1m]', name: 'Claude Sonnet (1M context)' },
        { id: 'claude-custom-pin' }
      ]
    })

    // Cached catalog overrides alias fallback when present.
    const claudeCached = resolveSharedCliModels(
      'claude-code',
      makeSharing({ restrictModels: true, allowedModels: ['opus'] }),
      makeCatalog([{ id: 'opus', name: 'Claude Opus (Cached)' }])
    )
    expect(claudeCached).toEqual({
      restricted: true,
      models: [{ id: 'opus', name: 'Claude Opus (Cached)' }]
    })
  })
})

describe('models_list MCP tool (REQ-5)', () => {
  function makeTool(env?: ModelToolEnvironment) {
    return buildModelTools(() => env).find((t) => t.name === 'models_list')!
  }

  it('registers in buildPipelineTools as an ungated, non-hidden core MCP tool', () => {
    const tools = buildPipelineTools(() => ({
      aideVersion: '1.0',
      launcherPath: 'L',
      features: ALL_FEATURES_ON
    }))
    const modelsTool = tools.find((t) => t.name === 'models_list')
    expect(modelsTool).toBeDefined()
    expect(modelsTool?.hidden).toBeUndefined()
    expect(toolFeature('models_list')).toBeNull()

    const coreNames = filterToolsByScope(tools, 'core').filter((t) => !t.hidden).map((t) => t.name)
    const orchNames = filterToolsByScope(tools, 'orchestration').filter((t) => !t.hidden).map((t) => t.name)
    expect(coreNames).toContain('models_list')
    expect(orchNames).not.toContain('models_list')

    // Remains present even when every optional feature switch is turned off.
    const minimalTools = buildPipelineTools(() => ({
      aideVersion: '1.0',
      launcherPath: 'L',
      features: { pipelines: false, plans: false, agents: false, webView: false }
    }))
    expect(minimalTools.some((t) => t.name === 'models_list')).toBe(true)
  })

  it('returns only enabled, installed, project-allowed CLIs with enriched cached metadata and zero live CLI calls', async () => {
    const sharingConfigs: Record<string, CliModelSharingConfig> = {
      antigravity: makeSharing({
        restrictModels: true,
        allowedModels: ['claude-opus-5-5-high', 'gemini-4-neon-high']
      }),
      'open-code': makeSharing({
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free', 'zai-coding-plan/glm-5.3-highspeed']
      }),
      codex: makeSharing({ restrictModels: false }),
      'claude-code': makeSharing({ restrictModels: true, allowedModels: ['opus'] }),
      devin: makeSharing({ restrictModels: true, allowedModels: ['swe-2-high'] })
    }

    const catalogs: Record<string, CliModelCacheEntry | null> = {
      antigravity: makeCatalog([
        { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
        { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }
      ]),
      'open-code': makeCatalog([
        { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
        { id: 'zai-coding-plan/glm-5.3-highspeed', name: 'GLM-5.3 Highspeed', provider: 'zai-coding-plan' }
      ]),
      codex: makeCatalog([{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' }]),
      'claude-code': null
    }

    const listClis = vi.fn(async () => [
      { id: 'antigravity', name: 'Google Antigravity' },
      { id: 'open-code', name: 'OpenCode 2' },
      { id: 'codex', name: 'Codex' },
      { id: 'claude-code', name: 'Claude Code' },
      { id: 'disallowed-iso', name: 'Disallowed In Isolation' }
    ])

    const tool = makeTool({
      listClis,
      getSharingConfig: (cliId) => sharingConfigs[cliId] ?? makeSharing(),
      getCatalog: (cliId) => catalogs[cliId] ?? null,
      checkCliAllowed: (_proj, cliId) =>
        cliId === 'disallowed-iso'
          ? { allowed: false, reason: 'Disallowed in isolated project' }
          : { allowed: true }
    })

    const allRes = await tool.handler({}, ctx)
    expect(allRes.isError).toBeUndefined()
    expect(JSON.parse(allRes.text)).toEqual({
      clis: [
        {
          id: 'antigravity',
          name: 'Google Antigravity',
          restricted: true,
          defaultAllowed: true,
          models: [
            { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
            { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }
          ]
        },
        {
          id: 'open-code',
          name: 'OpenCode 2',
          restricted: true,
          defaultAllowed: true,
          models: [
            { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
            { id: 'zai-coding-plan/glm-5.3-highspeed', name: 'GLM-5.3 Highspeed', provider: 'zai-coding-plan' }
          ]
        },
        {
          id: 'codex',
          name: 'Codex',
          restricted: false,
          defaultAllowed: true,
          models: []
        },
        {
          id: 'claude-code',
          name: 'Claude Code',
          restricted: true,
          defaultAllowed: true,
          models: [{ id: 'opus', name: 'Claude Opus' }]
        }
      ]
    })

    // Querying disabled, uninstalled, or disallowed CLIs explicitly never discloses them.
    for (const hiddenCli of ['devin', 'disallowed-iso', 'nonexistent']) {
      const hiddenRes = await tool.handler({ cli: hiddenCli }, ctx)
      expect(hiddenRes.isError).toBeUndefined()
      expect(JSON.parse(hiddenRes.text)).toEqual({ clis: [] })
    }

    // Filtering by enabled cli id returns only that CLI.
    const singleRes = await tool.handler({ cli: 'codex' }, ctx)
    expect(JSON.parse(singleRes.text)).toEqual({
      clis: [{ id: 'codex', name: 'Codex', restricted: false, defaultAllowed: true, models: [] }]
    })

    // Normalized query 'hy4.1' matches 'opencode/hy4-flash-free' and omits non-matching CLIs.
    const hyRes = await tool.handler({ query: 'hy4.1' }, ctx)
    expect(JSON.parse(hyRes.text)).toEqual({
      clis: [
        {
          id: 'open-code',
          name: 'OpenCode 2',
          restricted: true,
          defaultAllowed: true,
          models: [{ id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' }]
        }
      ]
    })

    // Normalized query 'Opus' matches 'claude-opus-5-5-high' (antigravity) and 'opus' (claude-code).
    const opusRes = await tool.handler({ query: 'Opus' }, ctx)
    expect(JSON.parse(opusRes.text)).toEqual({
      clis: [
        {
          id: 'antigravity',
          name: 'Google Antigravity',
          restricted: true,
          defaultAllowed: true,
          models: [{ id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' }]
        },
        {
          id: 'claude-code',
          name: 'Claude Code',
          restricted: true,
          defaultAllowed: true,
          models: [{ id: 'opus', name: 'Claude Opus' }]
        }
      ]
    })

    // Combining cli + query filters both.
    const combined = await tool.handler({ cli: 'antigravity', query: 'Opus' }, ctx)
    expect(JSON.parse(combined.text)).toEqual({
      clis: [
        {
          id: 'antigravity',
          name: 'Google Antigravity',
          restricted: true,
          defaultAllowed: true,
          models: [{ id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' }]
        }
      ]
    })

    // Query with zero matches returns empty clis array.
    const none = await tool.handler({ query: 'definitely-no-such-model' }, ctx)
    expect(JSON.parse(none.text)).toEqual({ clis: [] })
  })

  it('handles restricted default-only CLIs, missing runtime env, and invalid argument types cleanly', async () => {
    const unavailable = makeTool(undefined)
    const missingEnvRes = await unavailable.handler({}, ctx)
    expect(missingEnvRes.isError).toBe(true)

    const tool = makeTool({
      listClis: () => [{ id: 'codex', name: 'Codex' }],
      getSharingConfig: () => makeSharing({ restrictModels: true, allowedModels: [] }),
      getCatalog: () => null
    })

    const defaultOnly = await tool.handler({}, ctx)
    expect(JSON.parse(defaultOnly.text)).toEqual({
      clis: [{ id: 'codex', name: 'Codex', restricted: true, defaultAllowed: true, models: [] }]
    })

    const badCli = await tool.handler({ cli: 123 }, ctx)
    expect(badCli.isError).toBe(true)
    expect(badCli.text).toBe('"cli" must be a string.')

    const badQuery = await tool.handler({ query: true }, ctx)
    expect(badQuery.isError).toBe(true)
    expect(badQuery.text).toBe('"query" must be a string.')
  })
})
