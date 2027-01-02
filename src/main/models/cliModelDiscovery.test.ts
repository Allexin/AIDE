import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gzipSync } from 'zlib'

const userDataState = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataState.dir
  },
  session: {
    fromPartition: () => ({
      setProxy: async () => {},
      fetch: async () => {
        throw new Error('Unexpected live network fetch in unit test')
      }
    })
  }
}))

interface NodeSqliteDb {
  exec(sql: string): void
  prepare(sql: string): {
    all(...params: unknown[]): unknown[]
    get(...params: unknown[]): unknown
    run(...params: unknown[]): unknown
  }
  close(): void
}

function createNodeSqliteShim(): new (dbPath: string, opts?: { readonly?: boolean }) => NodeSqliteDb {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDb
  }
  return class BetterSqlite3Shim {
    private readonly db: NodeSqliteDb
    constructor(dbPath: string, opts?: { readonly?: boolean }) {
      this.db = new DatabaseSync(dbPath, { readOnly: Boolean(opts?.readonly) })
    }
    exec(sql: string): void {
      this.db.exec(sql)
    }
    prepare(sql: string) {
      return this.db.prepare(sql)
    }
    close(): void {
      this.db.close()
    }
  }
}

const BETTER_SQLITE3_RESOLVED = require.resolve('better-sqlite3')
const ORIG_BETTER_SQLITE3_CACHE = require.cache[BETTER_SQLITE3_RESOLVED]

beforeAll(() => {
  require.cache[BETTER_SQLITE3_RESOLVED] = {
    id: BETTER_SQLITE3_RESOLVED,
    filename: BETTER_SQLITE3_RESOLVED,
    loaded: true,
    exports: createNodeSqliteShim()
  } as unknown as NodeModule
})

import { initAppConfig, updateToolConfig } from '../config/appConfig'
import { resolveProjectIsolationContext } from '../config/projectIsolation'
import {
  CLAUDE_CODE_MODEL_ALIASES,
  buildDiscoveryEnv,
  discoverCliModels,
  getClaudeCodeModelAliases,
  parseAntigravityModelsOutput,
  parseCodexModelsCache,
  parseCursorModelsOutput,
  parseDevinModelsOutput,
  parseOpenCodeCatalogBase,
  parseOpenCodeModelsOutput,
  readOpenCodeCatalogNames,
  resolveCodexModelsCachePath,
  supportsModelAutoCheck,
  type RunDiscoveryCommandParams
} from './cliModelDiscovery'

const FAKE_CLI = join(__dirname, '..', 'pipeline', 'testing', 'fakeCli.cjs')
const root = mkdtempSync(join(tmpdir(), 'aide-cli-model-discovery-'))
let counter = 0

function makeTempDir(label: string): string {
  const dir = join(root, `${label}-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function createOpenCodeDb(
  dbPath: string,
  rows: Array<{ key: string; value: string }>,
  opts?: { skipKvTable?: boolean }
): void {
  mkdirSync(join(dbPath, '..'), { recursive: true })
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3') as new (p: string) => NodeSqliteDb
  const db = new Database(dbPath)
  try {
    if (!opts?.skipKvTable) {
      db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)')
      const stmt = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)')
      for (const row of rows) {
        stmt.run(row.key, row.value)
      }
    } else {
      db.exec('CREATE TABLE IF NOT EXISTS dummy (id INTEGER PRIMARY KEY)')
    }
  } finally {
    db.close()
  }
}

function encodeCatalogRow(basePayload: unknown): string {
  const gz = gzipSync(Buffer.from(JSON.stringify(basePayload), 'utf8')).toString('base64')
  return JSON.stringify({
    updatedAt: Date.now(),
    digest: 'sha256:test',
    version: 7,
    base: gz
  })
}

beforeEach(() => {
  userDataState.dir = makeTempDir('userdata')
  initAppConfig()
})

afterAll(() => {
  if (ORIG_BETTER_SQLITE3_CACHE) require.cache[BETTER_SQLITE3_RESOLVED] = ORIG_BETTER_SQLITE3_CACHE
  else delete require.cache[BETTER_SQLITE3_RESOLVED]
  rmSync(root, { recursive: true, force: true })
})

describe('supportsModelAutoCheck', () => {
  it('returns true for the 5 auto-checkable headless CLIs and false for claude-code and unknown CLIs', () => {
    expect(supportsModelAutoCheck('antigravity')).toBe(true)
    expect(supportsModelAutoCheck('codex')).toBe(true)
    expect(supportsModelAutoCheck('open-code')).toBe(true)
    expect(supportsModelAutoCheck('cursor-agent')).toBe(true)
    expect(supportsModelAutoCheck('devin')).toBe(true)

    expect(supportsModelAutoCheck('claude-code')).toBe(false)
    expect(supportsModelAutoCheck('plain-shell')).toBe(false)
    expect(supportsModelAutoCheck('unknown-cli')).toBe(false)
  })
})

describe('pure per-CLI parsers', () => {
  it('parseAntigravityModelsOutput parses tab-separated output, skips status lines, strips ANSI, and deduplicates', () => {
    const stdout = [
      'Fetching available models...',
      '\x1b[32mgemini-4-neon-high\x1b[0m\tGemini Neon (High)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)\r',
      'claude-opus-5-5-high\tDuplicate Should Ignore',
      'bare-model-slug',
      'Available models:',
      ''
    ].join('\n')

    expect(parseAntigravityModelsOutput(stdout)).toEqual([
      { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
      { id: 'bare-model-slug' }
    ])
  })

  it('parseCodexModelsCache extracts slug and display_name and handles malformed input gracefully', () => {
    const cacheJson = JSON.stringify({
      fetched_at: '2027-01-02T06:37:24.482004600Z',
      models: [
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list' },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol' },
        { slug: 'gpt-6.2-sol', display_name: 'Duplicate' },
        { slug: 'gpt-minimal' },
        { slug: '   ' },
        null,
        'not-an-object'
      ]
    })

    expect(parseCodexModelsCache(cacheJson)).toEqual([
      { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' },
      { id: 'gpt-minimal' }
    ])
    expect(parseCodexModelsCache('{invalid json')).toEqual([])
    expect(parseCodexModelsCache(JSON.stringify({ models: 'nope' }))).toEqual([])
  })

  it('parseOpenCodeModelsOutput extracts provider prefix, enriches display names from catalog, and falls back cleanly to slugs', () => {
    const catalog = new Map([
      ['opencode/hy4-flash-free', { name: 'Hy4 flash Free' }],
      ['anthropic/claude-opus-5-5', { name: 'Claude Opus 5.5' }],
      ['merge-gateway/anthropic/claude-opus-4-7-fast', { name: 'Claude Opus 4.7 Fast' }]
    ])

    const stdout = [
      'aitunnel/ergo-1.0',
      'anthropic/claude-opus-5-5',
      'opencode/hy4-flash-free',
      'opencode/hy4-flash-free',
      'merge-gateway/anthropic/claude-opus-4-7-fast',
      'Warning: ignoring stray status text',
      'not-a-provider-model',
      ''
    ].join('\r\n')

    expect(parseOpenCodeModelsOutput(stdout, catalog)).toEqual([
      { id: 'aitunnel/ergo-1.0', provider: 'aitunnel' },
      { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', provider: 'anthropic' },
      { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
      {
        id: 'merge-gateway/anthropic/claude-opus-4-7-fast',
        name: 'Claude Opus 4.7 Fast',
        provider: 'merge-gateway'
      }
    ])

    // Without catalog metadata, all entries cleanly omit `name` while preserving `provider`.
    expect(parseOpenCodeModelsOutput('opencode/hy4-flash-free\n')).toEqual([
      { id: 'opencode/hy4-flash-free', provider: 'opencode' }
    ])
  })

  it('parseOpenCodeModelsOutput ignores lines with invalid provider prefixes such as URLs or paths (f3)', () => {
    const stdout = [
      'https://example.com/docs/models',
      'http://localhost:8080/v1/models',
      'C:\\Users\\Allex/model-a',
      './relative/model-b',
      '../parent/model-c',
      '/leading-slash/model-d',
      '-bad-prefix/model-e',
      '_bad-prefix/model-f',
      'bad:prefix/model-g',
      'z.ai/glm-5',
      'my_provider/model-1',
      'zai-coding-plan/glm-5.3-highspeed'
    ].join('\n')

    expect(parseOpenCodeModelsOutput(stdout)).toEqual([
      { id: 'z.ai/glm-5', provider: 'z.ai' },
      { id: 'my_provider/model-1', provider: 'my_provider' },
      { id: 'zai-coding-plan/glm-5.3-highspeed', provider: 'zai-coding-plan' }
    ])
  })

  it('parseOpenCodeCatalogBase decodes gzipped base64 array and record catalog payloads', () => {
    const arrayRow = encodeCatalogRow([
      {
        info: { id: 'opencode', name: 'OpenCode' },
        models: [
          { id: 'hy4-flash-free', modelID: 'hy4-flash-free', providerID: 'opencode', name: 'Hy4 flash Free' },
          { id: 'gpt-5.5-fast', modelID: 'gpt-5.5', providerID: 'opencode', name: 'GPT-5.5 Fast' }
        ]
      }
    ])
    const fromArray = parseOpenCodeCatalogBase(arrayRow)
    expect(fromArray.get('opencode/hy4-flash-free')).toEqual({ name: 'Hy4 flash Free' })
    expect(fromArray.get('opencode/gpt-5.5-fast')).toEqual({ name: 'GPT-5.5 Fast' })

    const recordRow = encodeCatalogRow({
      deepseek: {
        id: 'deepseek',
        models: {
          'deepseek-v4-pro': { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }
        }
      }
    })
    const fromRecord = parseOpenCodeCatalogBase(recordRow)
    expect(fromRecord.get('deepseek/deepseek-v4-pro')).toEqual({ name: 'DeepSeek V4 Pro' })

    expect(parseOpenCodeCatalogBase('corrupt')).toEqual(new Map())
    expect(parseOpenCodeCatalogBase(JSON.stringify({ base: 'not-gzip-not-json' }))).toEqual(new Map())
  })

  it('parseCursorModelsOutput strips ANSI, zero-width chars, spinner overwrites, skips headers/auto/tips, and strips (current)/(default)', () => {
    const stdout = [
      '\x1b[2K\x1b[1GLoading models...\r\x1b[1mAvailable models\x1b[0m',
      '',
      '\x1b[32mauto\x1b[0m - Auto (default)',
      'gpt-5.3-codex-low - Codex 5.3 Low',
      'composer-2.5 - Composer 2.5 (current)',
      'claude-fable-5-thinking-high - Claude Fable 5 1M Thinking (NO ZDR)',
      'grok-4.7-low-fast - Grok 4.7 Low Fast\u200B\u200B',
      'gpt-5.3-codex-low - Duplicate',
      '',
      "Tip: use --model <id> (or /model <id> in interactive mode) to switch. Parameterized models also accept quoted overrides, e.g. --model 'claude-opus-4-8[context=1m,effort=high,fast=false]'."
    ].join('\n')

    expect(parseCursorModelsOutput(stdout)).toEqual([
      { id: 'gpt-5.3-codex-low', name: 'Codex 5.3 Low' },
      { id: 'composer-2.5', name: 'Composer 2.5' },
      { id: 'claude-fable-5-thinking-high', name: 'Claude Fable 5 1M Thinking (NO ZDR)' },
      { id: 'grok-4.7-low-fast', name: 'Grok 4.7 Low Fast' }
    ])
  })

  it('parseDevinModelsOutput parses indented model lines, skips families/aliases/footer, and strips pricing brackets', () => {
    const stdout = [
      'Available models (65 families)',
      '',
      'Adaptive (adaptive)',
      '  adaptive                                                                   Adaptive  [$0.5 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output]',
      '',
      'SWE-2 (swe-2)',
      '  aliases: swe',
      '  swe-2-high                                                                 SWE-2 High  [$0.5 / 1M Input · $0.05 / 1M Cached input · $2.5 / 1M Output]',
      '  swe-2-high                                                                 Duplicate  [$0.5 / 1M Input]',
      '',
      'SWE-2 Flash (swe-2-flash)',
      '  \x1b[36mswe-2-flash-medium\x1b[0m                                                         SWE-2 Flash Medium  [262144 context, $0.1 / 1M Input · $0.01 / 1M Cached input · $0.5 / 1M Output]',
      '  bare-devin-model',
      '',
      'Pass a family slug, alias, or model UID to `--model` (e.g. `--model opus`)',
      'or switch models in a session with `/model <name>`.'
    ].join('\n')

    expect(parseDevinModelsOutput(stdout)).toEqual([
      { id: 'adaptive', name: 'Adaptive' },
      { id: 'swe-2-high', name: 'SWE-2 High' },
      { id: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium' },
      { id: 'bare-devin-model' }
    ])
  })

  it('exposes the 5 standard Claude Code aliases without allowing external mutation', () => {
    expect(CLAUDE_CODE_MODEL_ALIASES.map((m) => m.id)).toEqual([
      'opus',
      'sonnet',
      'haiku',
      'opus[1m]',
      'sonnet[1m]'
    ])
    const copy = getClaudeCodeModelAliases()
    copy[0].name = 'Mutated'
    expect(CLAUDE_CODE_MODEL_ALIASES[0].name).toBe('Claude Opus')
  })
})

describe('readOpenCodeCatalogNames SQLite enrichment & fallbacks', () => {
  it('reads gzipped kv[models-dev:v7:catalog] from a read-only opencode.db fixture', () => {
    const dir = makeTempDir('opencode-db')
    const dbPath = join(dir, 'opencode.db')
    createOpenCodeDb(dbPath, [
      {
        key: 'models-dev:v7:catalog',
        value: encodeCatalogRow([
          {
            info: { id: 'opencode', name: 'OpenCode' },
            models: [
              { id: 'hy4-flash-free', modelID: 'hy4-flash-free', providerID: 'opencode', name: 'Hy4 flash Free' }
            ]
          },
          {
            info: { id: 'zai-coding-plan', name: 'Z.AI Coding Plan' },
            models: [
              { id: 'glm-5.3-highspeed', modelID: 'glm-5.3-highspeed', providerID: 'zai-coding-plan', name: 'GLM-5.3 Highspeed' }
            ]
          }
        ])
      }
    ])

    const names = readOpenCodeCatalogNames(undefined, { dbPath })
    expect(names.get('opencode/hy4-flash-free')).toEqual({ name: 'Hy4 flash Free' })
    expect(names.get('zai-coding-plan/glm-5.3-highspeed')).toEqual({ name: 'GLM-5.3 Highspeed' })
  })

  it('falls back cleanly to an empty map when DB is missing, lacks kv table, lacks key, or has corrupt gzip', () => {
    const missingPath = join(makeTempDir('opencode-missing'), 'opencode.db')
    expect(readOpenCodeCatalogNames(undefined, { dbPath: missingPath })).toEqual(new Map())

    const noKvPath = join(makeTempDir('opencode-nokv'), 'opencode.db')
    createOpenCodeDb(noKvPath, [], { skipKvTable: true })
    expect(readOpenCodeCatalogNames(undefined, { dbPath: noKvPath })).toEqual(new Map())

    const noKeyPath = join(makeTempDir('opencode-nokey'), 'opencode.db')
    createOpenCodeDb(noKeyPath, [{ key: 'other:key', value: '{}' }])
    expect(readOpenCodeCatalogNames(undefined, { dbPath: noKeyPath })).toEqual(new Map())

    const corruptPath = join(makeTempDir('opencode-corrupt'), 'opencode.db')
    createOpenCodeDb(corruptPath, [
      { key: 'models-dev:v7:catalog', value: JSON.stringify({ base: Buffer.from([0x1f, 0x8b, 0x00]).toString('base64') }) }
    ])
    expect(readOpenCodeCatalogNames(undefined, { dbPath: corruptPath })).toEqual(new Map())
  })

  it('resolves isolated opencode.db under isolation.xdgDataHome and ignores host OPENCODE_DATA_DIR', () => {
    const hostDataDir = makeTempDir('opencode-host')
    createOpenCodeDb(join(hostDataDir, 'opencode.db'), [
      {
        key: 'models-dev:v7:catalog',
        value: encodeCatalogRow([
          { info: { id: 'opencode' }, models: [{ id: 'host-only', name: 'Host Model' }] }
        ])
      }
    ])

    const projectDir = makeTempDir('iso-project')
    const iso = resolveProjectIsolationContext(projectDir, { isolated: true })
    const isoDbPath = join(iso.xdgDataHome, 'opencode', 'opencode.db')
    createOpenCodeDb(isoDbPath, [
      {
        key: 'models-dev:v7:catalog',
        value: encodeCatalogRow([
          { info: { id: 'opencode' }, models: [{ id: 'iso-only', name: 'Isolated Model' }] }
        ])
      }
    ])

    const names = readOpenCodeCatalogNames(iso, { env: { OPENCODE_DATA_DIR: hostDataDir } })
    expect(names.get('opencode/iso-only')).toEqual({ name: 'Isolated Model' })
    expect(names.has('opencode/host-only')).toBe(false)
  })

  it('falls back to another models-dev:v*:catalog key if v7 is absent', () => {
    const dir = makeTempDir('opencode-v8')
    const dbPath = join(dir, 'opencode.db')
    createOpenCodeDb(dbPath, [
      {
        key: 'models-dev:v8:catalog',
        value: encodeCatalogRow([
          { info: { id: 'opencode' }, models: [{ id: 'future-free', name: 'Future Free' }] }
        ])
      }
    ])

    const names = readOpenCodeCatalogNames(undefined, { dbPath })
    expect(names.get('opencode/future-free')).toEqual({ name: 'Future Free' })
  })
})

describe('discoverCliModels across all 6 CLIs', () => {
  it('returns claude-code static aliases with source="aliases"', async () => {
    const res = await discoverCliModels('claude-code')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.source).toBe('aliases')
      expect(res.models.map((m) => m.id)).toEqual([
        'opus',
        'sonnet',
        'haiku',
        'opus[1m]',
        'sonnet[1m]'
      ])
    }
  })

  it('reads Codex models_cache.json locally via CODEX_HOME and respects ProjectIsolationContext', async () => {
    const codexHome = makeTempDir('codex-home')
    writeFileSync(
      join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra' },
          { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol' }
        ]
      }),
      'utf8'
    )

    const res = await discoverCliModels('codex', { env: { CODEX_HOME: codexHome } })
    expect(res).toEqual({
      ok: true,
      source: 'cache',
      models: [
        { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
        { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }
      ]
    })

    // Isolated project reads <isolation.homeDir>/.codex/models_cache.json, ignoring host CODEX_HOME.
    const isoProj = makeTempDir('codex-iso-proj')
    const iso = resolveProjectIsolationContext(isoProj, { isolated: true })
    expect(resolveCodexModelsCachePath({ CODEX_HOME: codexHome }, iso)).toBe(
      join(iso.homeDir, '.codex', 'models_cache.json')
    )
    const missingIso = await discoverCliModels('codex', {
      env: { CODEX_HOME: codexHome },
      isolation: iso
    })
    expect(missingIso.ok).toBe(false)

    mkdirSync(join(iso.homeDir, '.codex'), { recursive: true })
    writeFileSync(
      join(iso.homeDir, '.codex', 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'gpt-iso', display_name: 'GPT Isolated' }] }),
      'utf8'
    )
    const okIso = await discoverCliModels('codex', {
      env: { CODEX_HOME: codexHome },
      isolation: iso
    })
    expect(okIso).toEqual({
      ok: true,
      source: 'cache',
      models: [{ id: 'gpt-iso', name: 'GPT Isolated' }]
    })
  })

  it('returns structured errors for missing, corrupt, or invalid Codex models_cache.json', async () => {
    const emptyHome = makeTempDir('codex-missing')
    const missing = await discoverCliModels('codex', { env: { CODEX_HOME: emptyHome } })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error).toContain('not found')

    writeFileSync(join(emptyHome, 'models_cache.json'), '{bad json', 'utf8')
    const corrupt = await discoverCliModels('codex', { env: { CODEX_HOME: emptyHome } })
    expect(corrupt.ok).toBe(false)
    if (!corrupt.ok) expect(corrupt.error).toContain('Invalid JSON')

    writeFileSync(join(emptyHome, 'models_cache.json'), JSON.stringify({ notModels: [] }), 'utf8')
    const badShape = await discoverCliModels('codex', { env: { CODEX_HOME: emptyHome } })
    expect(badShape.ok).toBe(false)
    if (!badShape.ok) expect(badShape.error).toContain('models array')
  })

  it('runs subprocess CLIs with exact args, proxy env (including NODE_USE_ENV_PROXY=1 for cursor-agent), and OpenCode SQLite enrichment', async () => {
    const captured: RunDiscoveryCommandParams[] = []
    const makeRunner = (stdout: string) => async (params: RunDiscoveryCommandParams) => {
      captured.push(params)
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout,
        stderr: ''
      }
    }

    // Configure AIDE proxy settings for antigravity, cursor-agent, open-code, devin
    updateToolConfig('antigravity', { proxy: 'http://127.0.0.1:1080' })
    updateToolConfig('cursor-agent', { proxy: 'http://127.0.0.1:2080' })
    updateToolConfig('open-code', { proxy: 'http://127.0.0.1:3080' })
    updateToolConfig('devin', { proxy: 'http://127.0.0.1:4080' })

    const agyRes = await discoverCliModels('antigravity', {
      executable: { command: '/bin/agy' },
      runCommand: makeRunner('gemini-4-neon-high\tGemini Neon (High)\n')
    })
    expect(agyRes).toEqual({
      ok: true,
      source: 'cli',
      models: [{ id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }]
    })
    expect(captured.at(-1)?.args).toEqual(['models'])
    expect(captured.at(-1)?.env.HTTPS_PROXY).toBe('http://127.0.0.1:1080')

    const cursorRes = await discoverCliModels('cursor-agent', {
      executable: { command: '/cursor/node.exe', args: ['/cursor/index.js'] },
      runCommand: makeRunner('Available models\nauto - Auto (default)\ncomposer-2.5 - Composer 2.5\n')
    })
    expect(cursorRes).toEqual({
      ok: true,
      source: 'cli',
      models: [{ id: 'composer-2.5', name: 'Composer 2.5' }]
    })
    expect(captured.at(-1)?.command).toBe('/cursor/node.exe')
    expect(captured.at(-1)?.args).toEqual(['/cursor/index.js', '--list-models'])
    expect(captured.at(-1)?.env.HTTPS_PROXY).toBe('http://127.0.0.1:2080')
    expect(captured.at(-1)?.env.NODE_USE_ENV_PROXY).toBe('1')

    // Even with no AIDE proxy configured for cursor-agent, NODE_USE_ENV_PROXY=1 is preserved.
    updateToolConfig('cursor-agent', { proxy: '' })
    const cursorEnvNoAideProxy = buildDiscoveryEnv('cursor-agent', {
      env: { HTTPS_PROXY: 'http://env-proxy:8080' }
    })
    expect(cursorEnvNoAideProxy.NODE_USE_ENV_PROXY).toBe('1')
    expect(cursorEnvNoAideProxy.HTTPS_PROXY).toBe('http://env-proxy:8080')

    const ocDbDir = makeTempDir('oc-discover-db')
    const ocDbPath = join(ocDbDir, 'opencode.db')
    createOpenCodeDb(ocDbPath, [
      {
        key: 'models-dev:v7:catalog',
        value: encodeCatalogRow([
          {
            info: { id: 'opencode' },
            models: [{ id: 'hy4-flash-free', name: 'Hy4 flash Free' }]
          }
        ])
      }
    ])
    const ocRes = await discoverCliModels('open-code', {
      executable: { command: '/bin/opencode' },
      openCodeDbPath: ocDbPath,
      runCommand: makeRunner('opencode/hy4-flash-free\naitunnel/ergo-1.0\n')
    })
    expect(ocRes).toEqual({
      ok: true,
      source: 'cli',
      models: [
        { id: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', provider: 'opencode' },
        { id: 'aitunnel/ergo-1.0', provider: 'aitunnel' }
      ]
    })
    expect(captured.at(-1)?.args).toEqual(['models', '--standalone'])
    expect(captured.at(-1)?.env.HTTPS_PROXY).toBe('http://127.0.0.1:3080')

    // OpenCode gracefully falls back to slugs when opencode.db is unavailable.
    const ocFallbackRes = await discoverCliModels('open-code', {
      executable: { command: '/bin/opencode' },
      openCodeDbPath: join(makeTempDir('oc-missing-db'), 'opencode.db'),
      runCommand: makeRunner('opencode/hy4-flash-free\n')
    })
    expect(ocFallbackRes).toEqual({
      ok: true,
      source: 'cli',
      models: [{ id: 'opencode/hy4-flash-free', provider: 'opencode' }]
    })

    const devinRes = await discoverCliModels('devin', {
      executable: { command: '/bin/devin' },
      runCommand: makeRunner('SWE-2 (swe-2)\n  aliases: swe\n  swe-2-high   SWE-2 High  [$0.5 / 1M Input]\n')
    })
    expect(devinRes).toEqual({
      ok: true,
      source: 'cli',
      models: [{ id: 'swe-2-high', name: 'SWE-2 High' }]
    })
    expect(captured.at(-1)?.args).toEqual(['models', 'list'])
    expect(captured.at(-1)?.env.HTTPS_PROXY).toBe('http://127.0.0.1:4080')
  })

  it('applies ProjectIsolationContext base and per-tool isolation env overrides', () => {
    const projectDir = makeTempDir('iso-env-proj')
    const iso = resolveProjectIsolationContext(projectDir, { isolated: true })

    const devinEnv = buildDiscoveryEnv('devin', {
      isolation: iso,
      env: { PATH: '/usr/bin', DEVIN_API_KEY: 'secret-host-key' },
      getToolEnvOverrides: () => ({ HTTPS_PROXY: 'http://127.0.0.1:1080' })
    })
    expect(devinEnv.DEVIN_API_KEY).toBeUndefined()
    expect(devinEnv.HTTPS_PROXY).toBe('http://127.0.0.1:1080')
    expect(devinEnv.HOME).toBe(iso.homeDir)

    const cursorEnv = buildDiscoveryEnv('cursor-agent', {
      isolation: iso,
      env: { PATH: '/usr/bin', CURSOR_AUTH_TOKEN: 'host-token' },
      getToolEnvOverrides: () => ({ HTTPS_PROXY: 'http://127.0.0.1:1080', NODE_USE_ENV_PROXY: '1' })
    })
    expect(cursorEnv.CURSOR_AUTH_TOKEN).toBeUndefined()
    expect(cursorEnv.CURSOR_CONFIG_DIR).toBe(join(iso.homeDir, '.cursor'))
    expect(cursorEnv.NODE_USE_ENV_PROXY).toBe('1')

    const agyEnv = buildDiscoveryEnv('antigravity', {
      isolation: iso,
      env: { PATH: '/usr/bin', GEMINI_API_KEY: 'host-gemini-key' }
    })
    expect(agyEnv.GEMINI_API_KEY).toBeUndefined()
    expect(agyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
  })

  it('uses each CLI executable resolver when opts.executable is not overridden', async () => {
    const binDir = makeTempDir('resolver-bin')
    const localAppData = makeTempDir('resolver-localappdata')
    const isWin = process.platform === 'win32'

    const createExec = (filePath: string): string => {
      mkdirSync(join(filePath, '..'), { recursive: true })
      writeFileSync(filePath, isWin ? '' : '#!/bin/sh\n', 'utf8')
      if (!isWin) chmodSync(filePath, 0o755)
      return filePath
    }

    const expectedAgy = isWin
      ? createExec(join(localAppData, 'agy', 'bin', 'agy.exe'))
      : createExec(join(binDir, 'agy'))
    const expectedOpenCode = createExec(join(binDir, isWin ? 'opencode.exe' : 'opencode'))
    const expectedDevin = createExec(join(binDir, isWin ? 'devin.exe' : 'devin'))
    const expectedCursorCmd = isWin
      ? createExec(join(localAppData, 'cursor-agent', 'node.exe'))
      : createExec(join(binDir, 'cursor-agent'))
    const expectedCursorIndex = isWin
      ? (() => {
          const idx = join(localAppData, 'cursor-agent', 'index.js')
          writeFileSync(idx, '', 'utf8')
          return idx
        })()
      : null

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: binDir,
      PATHEXT: '.EXE;.CMD;.BAT;.COM',
      LOCALAPPDATA: localAppData
    }
    const calls: RunDiscoveryCommandParams[] = []
    const stubRunner = (stdout: string) => async (params: RunDiscoveryCommandParams) => {
      calls.push(params)
      return { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout, stderr: '' }
    }

    await discoverCliModels('antigravity', { env: baseEnv, runCommand: stubRunner('m1\tModel 1\n') })
    expect(calls.at(-1)?.command).toBe(expectedAgy)
    expect(calls.at(-1)?.args).toEqual(['models'])

    await discoverCliModels('open-code', {
      env: baseEnv,
      openCodeDbPath: join(makeTempDir('resolver-oc-missing'), 'opencode.db'),
      runCommand: stubRunner('opencode/m1\n')
    })
    expect(calls.at(-1)?.command).toBe(expectedOpenCode)
    expect(calls.at(-1)?.args).toEqual(['models', '--standalone'])

    await discoverCliModels('devin', { env: baseEnv, runCommand: stubRunner('  d1   Devin 1\n') })
    expect(calls.at(-1)?.command).toBe(expectedDevin)
    expect(calls.at(-1)?.args).toEqual(['models', 'list'])

    await discoverCliModels('cursor-agent', { env: baseEnv, runCommand: stubRunner('c1 - Cursor 1\n') })
    expect(calls.at(-1)?.command).toBe(expectedCursorCmd)
    expect(calls.at(-1)?.args).toEqual(
      expectedCursorIndex ? [expectedCursorIndex, '--list-models'] : ['--list-models']
    )
  })

  it('returns structured { ok: false, error } without throwing on missing executable, unknown CLI, exit error, spawn error, timeout, or runner exception', async () => {
    const missingExe = await discoverCliModels('antigravity', { executable: null })
    expect(missingExe.ok).toBe(false)
    if (!missingExe.ok) expect(missingExe.error).toContain('not found')

    const unknownCli = await discoverCliModels('non-existent-cli')
    expect(unknownCli.ok).toBe(false)
    if (!unknownCli.ok) expect(unknownCli.error).toContain('not supported')

    const runnerThrows = await discoverCliModels('devin', {
      executable: { command: '/bin/devin' },
      runCommand: async () => {
        throw new Error('unexpected boom')
      }
    })
    expect(runnerThrows).toEqual({ ok: false, error: 'unexpected boom' })

    // Real subprocess: non-zero exit code via fakeCli.cjs
    const failedExit = await discoverCliModels('antigravity', {
      executable: { command: process.execPath, args: [FAKE_CLI] },
      env: {
        ...process.env,
        FAKE_CLI_SCRIPT: JSON.stringify([{ err: 'auth token expired' }, { exit: 1 }])
      }
    })
    expect(failedExit.ok).toBe(false)
    if (!failedExit.ok) {
      expect(failedExit.error).toContain('exited with code 1')
      expect(failedExit.error).toContain('auth token expired')
    }

    // Real subprocess: spawn ENOENT
    const spawnFail = await discoverCliModels('devin', {
      executable: { command: join(makeTempDir('no-bin'), 'does-not-exist-binary') }
    })
    expect(spawnFail.ok).toBe(false)
    if (!spawnFail.ok) expect(spawnFail.error).toContain('Failed to start')

    // Real subprocess: bounded timeout kills process tree and returns structured error
    const timedOut = await discoverCliModels('devin', {
      executable: { command: process.execPath, args: [FAKE_CLI] },
      env: {
        ...process.env,
        FAKE_CLI_SCRIPT: JSON.stringify([{ sleep: 10_000 }])
      },
      timeoutMs: 150
    })
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) expect(timedOut.error).toContain('timed out')
  })
})
