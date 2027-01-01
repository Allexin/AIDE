import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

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
import type { HistoryEntry } from '../../pty/cliTools/types'
import { openCodePartBlocks } from '../../pty/cliTools/openCodeParts'
import { describeOpenCodeCredentials, effectiveOpenCodeCredentials, openCodeAccountHint } from '../../pty/cliTools/openCodeAuth'
import type { OpenCodeCredential } from '../../pty/cliTools/openCodeScanner'
import {
  ensureIsolationDirectories,
  resolveProjectIsolationContext,
  writeProjectIsolationFlag
} from '../../config/projectIsolation'
import {
  buildOpenCodeArgs, buildOpenCodeConfigContent, openCodeHeadless, openCodeModel,
  promptWithResultTool, readOpenCodeConfig, READ_ONLY_AGENT, retryLimitMessage
} from './openCodeHeadless'
import { parseFinalJson, promptWithRoleAndSchema } from './common'
import type { HeadlessRunOptions, ResultTool } from './types'

const FAKE_CLI = join(__dirname, '..', 'testing', 'fakeCli.cjs')

const dirs: string[] = []
afterAll(() => {
  if (ORIG_BETTER_SQLITE3_CACHE) require.cache[BETTER_SQLITE3_RESOLVED] = ORIG_BETTER_SQLITE3_CACHE
  else delete require.cache[BETTER_SQLITE3_RESOLVED]
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aide-opencode-'))
  dirs.push(dir)
  return dir
}

function options(steps: unknown[], extra: Partial<HeadlessRunOptions> = {}): HeadlessRunOptions {
  const home = tempDir()
  return {
    cwd: tempDir(),
    runDir: tempDir(),
    prompt: 'do the thing',
    permissions: 'write',
    // An empty config home keeps the user's real OpenCode config out of the tests.
    env: { ...process.env, XDG_CONFIG_HOME: home, FAKE_CLI_SCRIPT: JSON.stringify(steps) },
    executable: { command: process.execPath, args: [FAKE_CLI] },
    label: 'test',
    ...extra
  }
}

const line = (value: unknown): { out: string } => ({ out: JSON.stringify(value) })
const SID = 'ses_test'

// Event shapes recorded from opencode 2.1.4 `run --format json`.
const toolEvent = (id: string, tool: string, input: unknown, output: string): unknown => ({
  type: 'tool_use', sessionID: SID,
  part: { type: 'tool', id, tool, messageID: 'msg_1', state: { status: 'completed', input, output } }
})
const textEvent = (messageID: string, text: string): unknown => ({ type: 'text', sessionID: SID, part: { type: 'text', messageID, text } })
const stepFinish = (cost: number): unknown => ({ type: 'step_finish', sessionID: SID, part: { type: 'step-finish', reason: 'tool-calls', cost } })

describe('opencode parts', () => {
  it('maps streamed and stored tool parts the same way', () => {
    const streamed = openCodePartBlocks({ type: 'tool', id: 'c1', tool: 'shell', state: { status: 'completed', input: { command: 'git status' }, output: 'clean' } })
    const stored = openCodePartBlocks({ type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { command: 'git status' }, content: [{ type: 'text', text: 'clean' }] } })
    expect(stored).toEqual(streamed)
    expect(streamed).toEqual([
      { type: 'tool_use', id: 'c1', name: 'shell', input: { command: 'git status' }, view: { kind: 'shell', command: 'git status' } },
      { type: 'tool_result', tool_use_id: 'c1', content: 'clean' }
    ])
  })

  it('shows a rejected call with its error and skips a running one', () => {
    const rejected = openCodePartBlocks({ type: 'tool', id: 'c2', name: 'shell', state: { status: 'error', input: { command: 'rm x' }, error: { type: 'permission.rejected', message: 'Permission denied: shell' } } })
    expect(rejected[1]).toEqual({ type: 'tool_result', tool_use_id: 'c2', content: 'Permission denied: shell' })
    expect(openCodePartBlocks({ type: 'tool', id: 'c3', name: 'read', state: { status: 'running', input: { path: 'a' } } })).toEqual([])
  })

  it('maps file tools of old and current sessions', () => {
    expect(openCodePartBlocks({ type: 'tool', id: 'r', name: 'read', state: { status: 'completed', input: { path: 'a.ts', offset: 10, limit: 5 }, content: [] } })[0])
      .toMatchObject({ view: { kind: 'read', path: 'a.ts', range: 'lines 10–14' } })
    expect(openCodePartBlocks({ type: 'tool', id: 'e', name: 'edit', state: { status: 'completed', input: { filePath: 'b.ts', oldString: 'x', newString: 'y' }, content: [] } })[0])
      .toMatchObject({ view: { kind: 'edit', path: 'b.ts', edits: [{ oldText: 'x', newText: 'y' }] } })
    expect(openCodePartBlocks({ type: 'reasoning', text: 'hmm' })).toEqual([{ type: 'thinking', thinking: 'hmm' }])
    expect(openCodePartBlocks({ type: 'step-start' })).toEqual([])
  })
})

describe('opencode headless adapter', () => {
  it('builds arguments for new, resumed and read-only runs', () => {
    const fresh = buildOpenCodeArgs(options([]), 'deepseek/flash#high')
    expect(fresh).toEqual(['run', '--standalone', '--format', 'json', '--thinking', '--auto', '--model', 'deepseek/flash#high'])
    const readOnly = buildOpenCodeArgs({ ...options([]), permissions: 'read-only', resumeSessionId: 'ses_1' }, undefined)
    expect(readOnly).toEqual(expect.arrayContaining(['--agent', READ_ONLY_AGENT, '--session', 'ses_1']))
    expect(readOnly).not.toContain('--model')
  })

  it('passes effort as the model variant', () => {
    expect(openCodeModel('a/b', 'high', 'c/d')).toBe('a/b#high')
    expect(openCodeModel(undefined, 'high', 'c/d')).toBe('c/d#high')
    expect(openCodeModel('a/b#max', 'high', undefined)).toBe('a/b#max')
    expect(openCodeModel(undefined, undefined, 'c/d')).toBeUndefined()
    expect(openCodeModel(undefined, 'high', undefined)).toBeUndefined()
  })

  it('reads the default model and every MCP server from user and project configs', () => {
    const home = tempDir()
    const project = tempDir()
    mkdirSync(join(home, 'opencode'))
    writeFileSync(join(home, 'opencode', 'opencode.json'), JSON.stringify({ model: 'user/model', mcp: { search: { type: 'local', command: ['x'] } } }))
    writeFileSync(join(project, 'opencode.jsonc'), '{\n  // project\n  "model": "project/model",\n  "mcp": { "aide": { "type": "local", "command": ["y"] }, },\n}\n')
    expect(readOpenCodeConfig(project, { XDG_CONFIG_HOME: home })).toEqual({ model: 'project/model', mcpServers: ['search', 'aide'] })
  })

  it('switches every MCP server off with a complete entry and defines the read-only agent', () => {
    const config = JSON.parse(buildOpenCodeConfigContent(['aide']))
    expect(config.mcp).toEqual({ aide: { type: 'local', command: ['node'], enabled: false } })
    expect(config.agent[READ_ONLY_AGENT].permission).toMatchObject({ edit: 'deny', bash: { '*': 'deny', 'git diff*': 'allow' } })
  })

  it('adds the result tool as a remote MCP server and asks for the answer through it', () => {
    const tool: ResultTool = { serverName: 'aide_step', url: 'http://127.0.0.1:1/step', headers: { 'x-aide-step': 's1' }, submitted: () => undefined }
    const config = JSON.parse(buildOpenCodeConfigContent(['aide'], tool))
    expect(config.mcp.aide).toMatchObject({ enabled: false })
    expect(config.mcp.aide_step).toEqual({ type: 'remote', url: 'http://127.0.0.1:1/step', headers: { 'x-aide-step': 's1' }, oauth: false, enabled: true })
    const prompt = promptWithResultTool({ prompt: 'do the thing', systemAppend: 'You are a reviewer.' }, tool)
    expect(prompt.startsWith('You are a reviewer.\n\n---\n\ndo the thing\n\n---\n\n## How to finish this step')).toBe(true)
    expect(prompt).toContain('tool `submit_result` of the MCP server `aide_step`')
    expect(prompt).toContain('Do NOT call `submit_result` until you are completely finished')
    expect(prompt).toContain('do NOT call `submit_result` or any other tool again')
    expect(prompt).not.toContain('JSON Schema')
  })

  it('takes the submitted answer over the final message, and parses the message when nothing was submitted', async () => {
    const tool = (answer: unknown): ResultTool => ({ serverName: 'aide_step', url: 'http://127.0.0.1:1/step', headers: {}, submitted: () => answer })
    const submitted = await openCodeHeadless.run(options([line(textEvent('m', 'Submitted.'))], { outputSchema: { type: 'object' }, resultTool: tool({ verdict: 'accept' }) })).result
    expect(submitted).toMatchObject({ ok: true, error: null, structured: { verdict: 'accept' } })
    const written = await openCodeHeadless.run(options([line(textEvent('m', '{"verdict":"reject"}'))], { outputSchema: { type: 'object' }, resultTool: tool(undefined) })).result
    expect(written).toMatchObject({ ok: true, structured: { verdict: 'reject' } })
    const broken = await openCodeHeadless.run(options([line(textEvent('m', '{"verdict":"reject","summary":"x"],"more":1}'))], { outputSchema: { type: 'object' } })).result
    expect(broken.error?.code).toBe('no_output')
    expect(broken.error?.message).toMatch(/not valid JSON \(.*position/)
  })

  it('keeps an answer the result tool accepted before the connection was lost', async () => {
    const tool = (answer: unknown): ResultTool => ({ serverName: 'aide_step', url: 'http://127.0.0.1:1/step', headers: {}, submitted: () => answer })
    const reset = 'Connection lost while reading the response: ECONNRESET: The socket connection was closed unexpectedly.'
    const event = line({ type: 'error', sessionID: SID, error: { type: 'unknown', message: reset } })
    const late = await openCodeHeadless.run(options([event, { exit: 1 }], { outputSchema: { type: 'object' }, resultTool: tool({ verdict: 'accept' }) })).result
    expect(late).toMatchObject({ ok: true, error: null, structured: { verdict: 'accept' } })
    expect(late.warnings).toContain(`after the answer was submitted: ${reset}`)
    const crashed = await openCodeHeadless.run(options([{ err: reset }, { exit: 1 }], { outputSchema: { type: 'object' }, resultTool: tool({ verdict: 'accept' }) })).result
    expect(crashed).toMatchObject({ ok: true, structured: { verdict: 'accept' } })
    const unanswered = await openCodeHeadless.run(options([event, { exit: 1 }], { outputSchema: { type: 'object' }, resultTool: tool(undefined) })).result
    expect(unanswered.error).toMatchObject({ code: 'unavailable', message: reset })
    const limited = await openCodeHeadless.run(options([line({ type: 'error', sessionID: SID, error: { type: 'provider.quota', message: 'quota exceeded' } })], { outputSchema: { type: 'object' }, resultTool: tool({ verdict: 'accept' }) })).result
    expect(limited.error?.code).toBe('limit')
  })

  it('stops OpenCode cleanly on step_finish once the result tool accepted an answer', async () => {
    let answer: unknown = undefined
    const tool: ResultTool = { serverName: 'aide_step', url: 'http://127.0.0.1:1/step', headers: {}, submitted: () => answer }
    const result = await openCodeHeadless.run({
      ...options([
        line({ type: 'step_start', sessionID: SID, part: { type: 'step-start' } }),
        line(toolEvent('c1', 'aide_step_submit_result', { verdict: 'accept' }, 'Answer recorded.')),
        line(stepFinish(0.015)),
        { sleep: 60_000 }
      ], { outputSchema: { type: 'object' }, resultTool: tool }),
      onEntry: () => { answer = { verdict: 'accept' } }
    }).result
    expect(result).toMatchObject({ ok: true, error: null, structured: { verdict: 'accept' }, costUsd: 0.015, warnings: [] })
  })

  it('prepends role instructions and appends the output schema', () => {
    const prompt = promptWithRoleAndSchema({ ...options([]), systemAppend: 'You are a reviewer.', outputSchema: { type: 'object' } })
    expect(prompt.startsWith('You are a reviewer.\n\n---\n\ndo the thing\n\n---\n\nEnd your turn')).toBe(true)
    expect(prompt).toContain('"type": "object"')
  })

  it('parses a final JSON answer with or without a fence', () => {
    expect(parseFinalJson('{"a":1}')).toEqual({ a: 1 })
    expect(parseFinalJson('```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(parseFinalJson('Here it is: {"a":{"b":2}} done')).toEqual({ a: { b: 2 } })
    expect(() => parseFinalJson('no json')).toThrow()
  })

  it('streams entries, takes the session id and parses the last message', async () => {
    const entries: HistoryEntry[] = []
    const sessionIds: string[] = []
    const result = await openCodeHeadless.run({
      ...options([
        line({ type: 'step_start', sessionID: SID, part: { type: 'step-start' } }),
        line(textEvent('msg_1', 'Let me look.')),
        line(toolEvent('c1', 'read', { path: 'a.txt' }, 'hello')),
        line(stepFinish(0.002)),
        line(textEvent('msg_2', '{"status":')),
        line(textEvent('msg_2', '"done"}'))
      ], { outputSchema: { type: 'object' } }),
      onEntry: (e) => entries.push(e),
      onSessionId: (id) => sessionIds.push(id)
    }).result
    expect(result.error).toBeNull()
    expect(result.ok).toBe(true)
    expect(result.sessionId).toBe(SID)
    expect(sessionIds).toEqual([SID])
    expect(result.structured).toEqual({ status: 'done' })
    expect(result.costUsd).toBe(0.002)
    expect(entries.flatMap((e) => e.blocks.map((b) => b.type === 'tool_use' ? `tool:${b.view?.kind}` : b.type)))
      .toEqual(['text', 'tool:read', 'tool_result', 'text', 'text'])
  })

  it('reports an error event', async () => {
    const result = await openCodeHeadless.run(options([
      line({ type: 'error', sessionID: SID, error: { type: 'provider.no-route', message: 'Model unavailable: nosuch/model' } }),
      { exit: 1 }
    ])).result
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'failed', message: 'Model unavailable: nosuch/model' })
  })

  it('reports a provider quota or rate-limit error as a usage limit', async () => {
    const result = await openCodeHeadless.run(options([
      line({ type: 'error', sessionID: SID, error: { type: 'provider.quota', message: 'Insufficient Balance', status: 402 } }),
      { exit: 1 }
    ])).result
    expect(result.error).toEqual({ code: 'limit', message: 'Insufficient Balance' })
  })

  it('words a long retry so the engine reads when to try again', () => {
    expect(retryLimitMessage({ attempt: 4, errorType: 'provider.rate-limit', message: 'Rate limit reached', retryAfterMs: 20_000 }))
      .toBe('Rate limit reached (OpenCode retried 4 times; try again in 1 minute)')
    expect(retryLimitMessage({ attempt: 3, errorType: 'provider.rate-limit', message: '', retryAfterMs: 150_000 }))
      .toBe('provider.rate-limit (OpenCode retried 3 times; try again in 3 minutes)')
  })

  it('fails without a final message, and on a non-JSON answer when a schema was asked', async () => {
    expect((await openCodeHeadless.run(options([line(stepFinish(0))])).result).error?.code).toBe('no_output')
    expect((await openCodeHeadless.run(options([line(textEvent('m', 'plain'))], { outputSchema: { type: 'object' } })).result).error?.code).toBe('no_output')
  })

  it('passes options.isolation to DB reads (retry, cost, models) and config resolution without reading host DB or OPENCODE_CONFIG', async () => {
    const Database = require('better-sqlite3') as typeof import('better-sqlite3')
    const initDb = (dbPath: string): import('better-sqlite3').Database => {
      mkdirSync(join(dbPath, '..'), { recursive: true })
      const db = new Database(dbPath)
      db.exec('PRAGMA synchronous = OFF')
      db.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          project_id TEXT,
          parent_id TEXT,
          directory TEXT,
          title TEXT,
          slug TEXT,
          time_created INTEGER,
          time_updated INTEGER,
          time_archived INTEGER
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT,
          type TEXT,
          seq INTEGER,
          time_created INTEGER,
          time_updated INTEGER,
          data TEXT
        );
      `)
      return db
    }

    const projectDir = tempDir()
    writeProjectIsolationFlag(projectDir, true)
    const isoCtx = resolveProjectIsolationContext(projectDir, { isolated: true })
    ensureIsolationDirectories(isoCtx)

    // Host DB (via OPENCODE_DATA_DIR) has misleading cost, retry, and wrong model
    const hostDataDir = tempDir()
    const hostConfigPath = join(tempDir(), 'host-opencode.json')
    writeFileSync(hostConfigPath, JSON.stringify({ model: 'host/wrong-model', mcp: { hostMcp: { type: 'local', command: ['x'] } } }))
    const hostDb = initDb(join(hostDataDir, 'opencode.db'))
    const futureTs = Date.now() + 60_000
    hostDb.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'hm1', SID, 'assistant', 1, futureTs, futureTs,
      JSON.stringify({
        cost: 99.99,
        model: { providerID: 'host', id: 'sneaky-model' },
        retry: { attempt: 5, error: { type: 'provider.rate-limit', message: 'host rate limit', retryAfterMs: 60_000 } }
      })
    )
    hostDb.close()

    // Isolated DB has the real isolated cost & expected model
    const isoDbPath = join(isoCtx.xdgDataHome, 'opencode', 'opencode.db')
    const isoDb = initDb(isoDbPath)
    isoDb.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'im1', SID, 'assistant', 1, futureTs, futureTs,
      JSON.stringify({
        cost: 0.042,
        model: { providerID: 'deepseek', id: 'chat' }
      })
    )
    isoDb.close()

    const prevDataDir = process.env.OPENCODE_DATA_DIR
    process.env.OPENCODE_DATA_DIR = hostDataDir
    try {
      // readOpenCodeConfig ignores host OPENCODE_CONFIG when isolated
      const isoCfg = readOpenCodeConfig(projectDir, { XDG_CONFIG_HOME: hostDataDir, OPENCODE_CONFIG: hostConfigPath }, isoCtx)
      expect(isoCfg.model).toBeUndefined()
      expect(isoCfg.mcpServers).toEqual([])

      // Headless run reads cost (0.042) & model (deepseek/chat) from isolated DB, ignoring host DB (99.99 / host/sneaky-model)
      const okRes = await openCodeHeadless.run(
        options([
          line({ type: 'step_start', sessionID: SID, part: { type: 'step-start' } }),
          line({ type: 'step_start', sessionID: SID, part: { type: 'step-start' } }),
          line({ type: 'step_start', sessionID: SID, part: { type: 'step-start' } }),
          line(textEvent('m1', 'Isolated answer')),
          line(stepFinish(0.001))
        ], {
          cwd: projectDir,
          model: 'deepseek/chat',
          isolation: isoCtx
        })
      ).result
      expect(okRes.ok).toBe(true)
      expect(okRes.costUsd).toBe(0.042)
      expect(okRes.finalText).toBe('Isolated answer')

      // Now record a rate-limit retry in the isolated DB -> 3 empty step_start events trigger limit classification from isolated DB
      const isoDb2 = new Database(isoDbPath)
      isoDb2.exec('PRAGMA synchronous = OFF')
      isoDb2.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'im2', SID, 'assistant', 2, futureTs + 1000, futureTs + 1000,
        JSON.stringify({
          retry: { attempt: 4, error: { type: 'provider.rate-limit', message: 'Isolated 429', retryAfterMs: 120_000 } }
        })
      )
      isoDb2.close()

      const retryRes = await openCodeHeadless.run(
        options([
          line({ type: 'step_start', sessionID: SID, part: { type: 'step-start' } }),
          line({ type: 'step_start', sessionID: SID, part: { type: 'step-start' } }),
          line({ type: 'step_start', sessionID: SID, part: { type: 'step-start' } }),
          { sleep: 60_000 }
        ], {
          cwd: projectDir,
          isolation: isoCtx
        })
      ).result
      expect(retryRes.error?.code).toBe('limit')
      expect(retryRes.error?.message).toContain('Isolated 429')
    } finally {
      if (prevDataDir === undefined) delete process.env.OPENCODE_DATA_DIR
      else process.env.OPENCODE_DATA_DIR = prevDataDir
    }
  })
})

describe('opencode accounts', () => {
  const cred = (id: string, integrationID: string, active: boolean | null): OpenCodeCredential =>
    ({ id, integrationID, label: id, active, value: { type: 'key', key: `sk-${id}-0000` } })

  it('counts a credential without an active flag while its provider has no active one', () => {
    const all = [cred('legacy', 'local_qwen', null), cred('a', 'deepseek', false), cred('b', 'deepseek', true), cred('old', 'deepseek', null)]
    expect(effectiveOpenCodeCredentials(all).map((c) => c.id)).toEqual(['legacy', 'b'])
  })

  it('leaves out credentials of providers OpenCode does not know (it never sends them, logout refuses them)', () => {
    const all = [cred('orphan', 'local_qwen', null), cred('b', 'deepseek', true)]
    expect(effectiveOpenCodeCredentials(all, new Set(['local_qwen'])).map((c) => c.id)).toEqual(['b'])
  })

  it('tells accounts apart by the end of an API key or the email of an OAuth login', () => {
    const oauth: OpenCodeCredential = { id: 'z', integrationID: 'opencode', label: 'Personal', active: true, value: { type: 'oauth', access: 'a', refresh: 'r', metadata: { email: 'me@example.com' } } }
    expect(describeOpenCodeCredentials([cred('k', 'deepseek', true), oauth])).toBe('deepseek: k …0000, opencode: Personal (me@example.com)')
  })

  it('explains why there is nothing to save and what to do', () => {
    expect(openCodeAccountHint([], ['deepseek'])).toContain('the key of deepseek in opencode.json is not a stored credential')
    expect(openCodeAccountHint([], [])).toContain('Free models need none.')
    expect(openCodeAccountHint([cred('legacy', 'local_qwen', null)], ['deepseek'])).toContain('not part of a saved account')
    expect(openCodeAccountHint([cred('b', 'deepseek', true)], ['deepseek'])).toBeNull()
  })
})
