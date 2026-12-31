import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { delimiter, dirname, join, posix, win32 } from 'path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => {
  const { mkdtempSync: mkdtemp, mkdirSync: mkdir } = require('fs') as typeof import('fs')
  const { tmpdir: osTmpdir } = require('os') as typeof import('os')
  const { join: pathJoin } = require('path') as typeof import('path')

  const root = mkdtemp(pathJoin(osTmpdir(), 'aide-cli-iso-test-'))
  const fakeHostHome = pathJoin(root, 'host-home')
  const fakeUserData = pathJoin(root, 'user-data')
  mkdir(fakeHostHome, { recursive: true })
  mkdir(fakeUserData, { recursive: true })

  const toolConfigState: Record<string, Record<string, unknown>> = {}
  const execFileMock = vi.fn()

  return {
    root,
    fakeHostHome,
    fakeUserData,
    toolConfigState,
    execFileMock
  }
})

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return {
    ...actual,
    homedir: () => hoisted.fakeHostHome
  }
})

vi.mock('node-pty', () => ({
  spawn: vi.fn()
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
    transaction<T>(fn: () => T): () => T {
      return () => {
        this.db.exec('BEGIN')
        try {
          const result = fn()
          this.db.exec('COMMIT')
          return result
        } catch (err) {
          this.db.exec('ROLLBACK')
          throw err
        }
      }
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

vi.mock('electron', () => ({
  app: { getPath: () => hoisted.fakeUserData },
  BrowserWindow: class {},
  session: { fromPartition: vi.fn() }
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    execFile: hoisted.execFileMock
  }
})

vi.mock('../../config/appConfig', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/appConfig')>()
  return {
    ...actual,
    getToolConfig: (toolId: string) => hoisted.toolConfigState[toolId] ?? {},
    updateToolConfig: (toolId: string, values: Record<string, unknown>) => {
      hoisted.toolConfigState[toolId] = {
        ...(hoisted.toolConfigState[toolId] ?? {}),
        ...values
      }
    }
  }
})

vi.mock('../../config/accountStorage', () => ({
  getActiveAccount: vi.fn(() => null),
  getSubscriptionUsageCache: vi.fn(() => null),
  setSubscriptionUsageCache: vi.fn(),
  tryAcquireSubscriptionUsageRefresh: vi.fn(() => true),
  releaseSubscriptionUsageRefresh: vi.fn(),
  listAccounts: vi.fn(() => []),
  updateAccount: vi.fn()
}))

import {
  ensureIsolationDirectories,
  resolveProjectIsolationContext,
  writeProjectIsolationFlag,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { buildPtyLaunchEnv } from '../ptyManager'
import { startHeadless, type HeadlessRunOptions } from '../../pipeline/headless'
import {
  CLAUDE_ISOLATION_UNSET_AUTH_ENV,
  claudeCodeTool
} from './claudeCode'
import { getSessionsDir as getClaudeSessionsDir } from './claudeCodeScanner'
import {
  CODEX_ISOLATION_UNSET_AUTH_ENV,
  buildCodexLoginStatusOptions,
  codexIsolationExtraArgs,
  codexTool
} from './codex'
import {
  QWEN_ISOLATION_UNSET_AUTH_ENV,
  getChatsDir as getQwenChatsDir,
  qwenCodeTool
} from './qwenCode'
import {
  OPENCODE_ISOLATION_UNSET_ENV,
  openCodeTool
} from './openCode'
import {
  buildOpenCodeAuthEnv,
  configKeyProviders,
  refreshOrphanIntegrations
} from './openCodeAuth'
import {
  getDbPath as getOpenCodeDbPath,
  getOpenCodeDataDir,
  readOpenCodeCredentials,
  readOpenCodeRetry,
  readOpenCodeRunCost,
  readOpenCodeRunModels
} from './openCodeScanner'
import {
  CURSOR_ISOLATION_UNSET_AUTH_ENV,
  cursorAgentTool,
  getCursorAuthPath,
  getCursorCliConfigPath,
  getCursorRootDir,
  getCursorStateDbPath
} from './cursorAgent'
import {
  getCursorChatsRoot,
  locateSessionStoreDbPath,
  readCursorStoreHistory
} from './cursorAgentStoreScanner'
import { disposeCache, flush } from './sessionMetaCache'
import type { CliTool, HistoryEntry, LaunchMcpServer } from './types'

const ORIGINAL_CODEX_HOME = process.env.CODEX_HOME
const tempDirs: string[] = []
const activeCleanups: Array<() => void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(hoisted.root, prefix))
  tempDirs.push(dir)
  return dir
}

function makeIsolatedProject(prefix: string): {
  projectPath: string
  ctx: ProjectIsolationContext
} {
  const projectPath = makeTempDir(prefix)
  writeProjectIsolationFlag(projectPath, true)
  const ctx = resolveProjectIsolationContext(projectPath, { isolated: true })
  ensureIsolationDirectories(ctx)
  return { projectPath, ctx }
}

function makeStandardProject(prefix: string): {
  projectPath: string
  ctx: ProjectIsolationContext
} {
  const projectPath = makeTempDir(prefix)
  const ctx = resolveProjectIsolationContext(projectPath, { isolated: false })
  return { projectPath, ctx }
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.CODEX_HOME
  for (const key of Object.keys(hoisted.toolConfigState)) {
    delete hoisted.toolConfigState[key]
  }
  hoisted.execFileMock.mockImplementation(
    (
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb?: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      cb?.(new Error('not logged in'), '', '')
      return {}
    }
  )
})

afterEach(() => {
  while (activeCleanups.length > 0) {
    try {
      activeCleanups.pop()!()
    } catch { /* ignore */ }
  }
  flush()
  // Clean fake host home contents between tests so each test starts cleanly.
  rmSync(hoisted.fakeHostHome, { recursive: true, force: true })
  mkdirSync(hoisted.fakeHostHome, { recursive: true })
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

afterAll(() => {
  if (ORIG_BETTER_SQLITE3_CACHE) require.cache[BETTER_SQLITE3_RESOLVED] = ORIG_BETTER_SQLITE3_CACHE
  else delete require.cache[BETTER_SQLITE3_RESOLVED]
  if (ORIGINAL_CODEX_HOME === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = ORIGINAL_CODEX_HOME
  rmSync(hoisted.root, { recursive: true, force: true })
})

describe('Claude Code isolation', () => {
  it('declares supportsIsolation, sets CLAUDE_CONFIG_DIR, and strips inherited auth env vars in isolated launches', () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('claude-env-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('claude-env-std-')

    expect(claudeCodeTool.supportsIsolation).toBe(true)
    const isoOverrides = claudeCodeTool.getIsolationEnvOverrides?.(isoCtx)
    expect(isoOverrides?.CLAUDE_CONFIG_DIR).toBe(join(isoCtx.homeDir, '.claude'))
    for (const key of CLAUDE_ISOLATION_UNSET_AUTH_ENV) {
      expect(Object.prototype.hasOwnProperty.call(isoOverrides, key)).toBe(true)
      expect(isoOverrides?.[key]).toBeUndefined()
    }
    expect(claudeCodeTool.getIsolationEnvOverrides?.(stdCtx)).toEqual({})
    expect(claudeCodeTool.skillDirs?.global?.(hoisted.fakeHostHome, isoCtx)).toEqual([
      join(isoCtx.homeDir, '.claude', 'skills')
    ])
    expect(claudeCodeTool.skillDirs?.global?.(hoisted.fakeHostHome, stdCtx)).toEqual([
      join(hoisted.fakeHostHome, '.claude', 'skills')
    ])

    // Populated host environment: isolated PTY launch strips Claude auth vars while Standard preserves them
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: 'sk-ant-host',
      ANTHROPIC_AUTH_TOKEN: 'ant-auth-host',
      CLAUDE_CODE_OAUTH_TOKEN: 'claude-oauth-host',
      ANTHROPIC_FOUNDRY_API_KEY: 'foundry-host'
    }
    const isoPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-iso',
      isoProj,
      undefined,
      undefined,
      undefined,
      isoCtx,
      isoOverrides
    )
    expect(isoPtyEnv.CLAUDE_CONFIG_DIR).toBe(join(isoCtx.homeDir, '.claude'))
    for (const key of CLAUDE_ISOLATION_UNSET_AUTH_ENV) {
      expect(isoPtyEnv[key]).toBeUndefined()
    }

    const stdPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-std',
      stdProj,
      undefined,
      undefined,
      undefined,
      stdCtx,
      claudeCodeTool.getIsolationEnvOverrides?.(stdCtx)
    )
    expect(stdPtyEnv.ANTHROPIC_API_KEY).toBe('sk-ant-host')
    expect(stdPtyEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe('claude-oauth-host')

    // Headless launcher also strips inherited auth env vars for isolated runs
    const captured: HeadlessRunOptions[] = []
    const wrappedClaude: CliTool = {
      ...claudeCodeTool,
      headless: {
        run: (opts) => {
          captured.push(opts)
          return {
            result: Promise.resolve({
              ok: true,
              sessionId: 's1',
              structured: null,
              finalText: 'ok',
              costUsd: null,
              warnings: [],
              error: null
            }),
            cancel: async () => {}
          }
        }
      }
    }
    startHeadless(wrappedClaude, {
      cwd: isoProj,
      runDir: isoProj,
      prompt: 'hi',
      permissions: 'read-only',
      label: 'claude-iso-env',
      isolation: isoCtx,
      env: hostEnv
    })
    expect(captured).toHaveLength(1)
    expect(captured[0].env.CLAUDE_CONFIG_DIR).toBe(join(isoCtx.homeDir, '.claude'))
    for (const key of CLAUDE_ISOLATION_UNSET_AUTH_ENV) {
      expect(captured[0].env[key]).toBeUndefined()
    }
  })

  it('routes prepareProject trust and credentials through .claude/.claude.json and .claude/.credentials.json when isolated', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('claude-cred-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('claude-cred-std-')

    const isoClaudeDir = join(isoCtx.homeDir, '.claude')
    const isoClaudeJson = join(isoClaudeDir, '.claude.json')
    const isoCredsJson = join(isoClaudeDir, '.credentials.json')
    const hostClaudeJson = join(hoisted.fakeHostHome, '.claude.json')
    const hostCredsJson = join(hoisted.fakeHostHome, '.claude', '.credentials.json')

    // Host has its own login
    await claudeCodeTool.importCredentials!(
      {
        oauthAccount: { emailAddress: 'host@example.com' },
        userID: 'host-user',
        _credentialsJson: { claudeAiOauth: { accessToken: 'host-token' } }
      },
      stdCtx
    )
    expect(existsSync(hostClaudeJson)).toBe(true)
    expect(existsSync(hostCredsJson)).toBe(true)

    // Isolated project starts logged out and trusts inside CLAUDE_CONFIG_DIR/.claude.json
    expect(await claudeCodeTool.isLoggedIn!(isoCtx)).toBe(false)
    expect(await claudeCodeTool.getLoginIdentifier!(isoCtx)).toBeNull()
    expect(await claudeCodeTool.exportCredentials!(isoCtx)).toBeNull()

    await claudeCodeTool.prepareProject!(isoProj, isoCtx)
    expect(existsSync(isoClaudeJson)).toBe(true)
    expect(existsSync(join(isoCtx.homeDir, '.claude.json'))).toBe(false)
    const trustedRoot = JSON.parse(readFileSync(isoClaudeJson, 'utf-8'))
    expect(trustedRoot.projects[isoProj.replace(/\\/g, '/')].hasTrustDialogAccepted).toBe(true)

    // Host .claude.json must NOT contain the isolated project's trust entry
    const hostRootBefore = JSON.parse(readFileSync(hostClaudeJson, 'utf-8'))
    expect(hostRootBefore.projects?.[isoProj.replace(/\\/g, '/')]) .toBeUndefined()

    // Import, inspect, export, and clear isolated credentials
    await claudeCodeTool.importCredentials!(
      {
        oauthAccount: { emailAddress: 'iso@example.com' },
        userID: 'iso-user',
        _credentialsJson: { claudeAiOauth: { accessToken: 'iso-token' } }
      },
      isoCtx
    )
    expect(existsSync(isoCredsJson)).toBe(true)
    expect(await claudeCodeTool.isLoggedIn!(isoCtx)).toBe(true)
    expect(await claudeCodeTool.getLoginIdentifier!(isoCtx)).toBe('iso@example.com')
    expect(await claudeCodeTool.exportCredentials!(isoCtx)).toEqual({
      oauthAccount: { emailAddress: 'iso@example.com' },
      userID: 'iso-user',
      _credentialsJson: { claudeAiOauth: { accessToken: 'iso-token' } }
    })

    // Host credentials remain intact
    expect(await claudeCodeTool.getLoginIdentifier!(stdCtx)).toBe('host@example.com')

    // Clearing isolated credentials removes auth keys + .credentials.json while keeping trust & host auth
    await claudeCodeTool.clearCredentials!(isoCtx)
    expect(await claudeCodeTool.isLoggedIn!(isoCtx)).toBe(false)
    expect(existsSync(isoCredsJson)).toBe(false)
    const clearedRoot = JSON.parse(readFileSync(isoClaudeJson, 'utf-8'))
    expect(clearedRoot.projects[isoProj.replace(/\\/g, '/')].hasTrustDialogAccepted).toBe(true)
    expect(await claudeCodeTool.getLoginIdentifier!(stdCtx)).toBe('host@example.com')

    // Standard prepareProject still writes to host ~/.claude.json
    await claudeCodeTool.prepareProject!(stdProj, stdCtx)
    const hostRootAfter = JSON.parse(readFileSync(hostClaudeJson, 'utf-8'))
    expect(hostRootAfter.projects[stdProj.replace(/\\/g, '/')].hasTrustDialogAccepted).toBe(true)
  })

  it('reads isolated getUsageInfo account ownership from .claude/.claude.json (not <homeDir>/.claude.json)', async () => {
    const { ctx: isoCtx } = makeIsolatedProject('claude-usage-acct-iso-')
    const isoClaudeDir = join(isoCtx.homeDir, '.claude')
    mkdirSync(isoClaudeDir, { recursive: true })

    // Decoy at <homeDir>/.claude.json has matching email, while real CLAUDE_CONFIG_DIR/.claude.json has a different email
    writeFileSync(
      join(isoCtx.homeDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' } }),
      'utf-8'
    )
    writeFileSync(
      join(isoClaudeDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'bob@example.com' } }),
      'utf-8'
    )
    writeFileSync(
      join(isoCtx.usageCacheDir, 'claude-usage.json'),
      JSON.stringify({
        account: 'alice@example.com',
        updatedAt: Date.now(),
        session: { percent: 40, resets: '' },
        week: { percent: 15, resets: '' }
      }),
      'utf-8'
    )

    // Mismatch against .claude/.claude.json -> cache miss -> null
    expect(await claudeCodeTool.getUsageInfo!(60_000, isoCtx)).toBeNull()

    // Now update .claude/.claude.json to match -> cache hit
    writeFileSync(
      join(isoClaudeDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' } }),
      'utf-8'
    )
    const usage = await claudeCodeTool.getUsageInfo!(60_000, isoCtx)
    expect(usage?.summary).toBe('40% / 15%')
  })

  it('routes sessions, preview, history, live subscription, filePath, and watcher through isolated home', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('claude-sess-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('claude-sess-std-')

    const isoSessionsDir = getClaudeSessionsDir(isoProj, isoCtx)
    const stdSessionsDir = getClaudeSessionsDir(stdProj, stdCtx)
    expect(isoSessionsDir.startsWith(join(isoCtx.homeDir, '.claude', 'projects'))).toBe(true)
    expect(stdSessionsDir.startsWith(join(hoisted.fakeHostHome, '.claude', 'projects'))).toBe(true)

    // Plant a decoy session in host home for isoProj — isolated queries must ignore it
    const hostDecoyDir = getClaudeSessionsDir(isoProj, { ...isoCtx, isolated: false })
    mkdirSync(hostDecoyDir, { recursive: true })
    writeFileSync(
      join(hostDecoyDir, 'host-decoy.jsonl'),
      JSON.stringify({ type: 'user', message: { content: 'host decoy message' } }) + '\n',
      'utf-8'
    )
    expect(await claudeCodeTool.scanSessions(isoProj, isoCtx)).toEqual([])

    // Watch before sessionsDir exists, then create dir + session file
    let resolveWatched!: (id: string) => void
    const watchedPromise = new Promise<string>((resolve) => {
      resolveWatched = resolve
    })
    const unsubWatch = claudeCodeTool.watchForNewSessions(
      isoProj,
      (session) => resolveWatched(session.sessionId),
      isoCtx
    )
    activeCleanups.push(unsubWatch)

    mkdirSync(isoSessionsDir, { recursive: true })
    const isoFile = join(isoSessionsDir, 'iso-sess-1.jsonl')
    writeFileSync(
      isoFile,
      [
        JSON.stringify({ type: 'user', message: { content: 'Hello isolated Claude' } }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hi from isolated!' }] } })
      ].join('\n') + '\n',
      'utf-8'
    )

    const watchedId = await Promise.race([
      watchedPromise,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Claude watcher timed out')), 3000))
    ])
    expect(watchedId).toBe('iso-sess-1')

    expect(claudeCodeTool.getSessionFilePath!(isoProj, 'iso-sess-1', isoCtx)).toBe(isoFile)
    const scanned = await claudeCodeTool.scanSessions(isoProj, isoCtx)
    expect(scanned.map((s) => s.sessionId)).toEqual(['iso-sess-1'])

    const preview = await claudeCodeTool.getSessionPreview!(isoProj, 'iso-sess-1', isoCtx)
    expect(preview).toEqual([
      { role: 'user', text: 'Hello isolated Claude' },
      { role: 'assistant', text: 'Hi from isolated!' }
    ])

    const history = await claudeCodeTool.getSessionHistory!(isoProj, 'iso-sess-1', isoCtx)
    expect(history).toHaveLength(2)

    // Live history subscription reads appends from the isolated file
    const liveEntries: HistoryEntry[] = []
    let resolveLive!: () => void
    const livePromise = new Promise<void>((resolve) => {
      resolveLive = resolve
    })
    const unsubHist = claudeCodeTool.subscribeToSessionHistory!(
      isoProj,
      'iso-sess-1',
      (entry) => {
        liveEntries.push(entry)
        resolveLive()
      },
      isoCtx
    )
    activeCleanups.push(unsubHist)

    appendFileSync(
      isoFile,
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Appended line' }] } }) + '\n',
      'utf-8'
    )
    await Promise.race([
      livePromise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Claude history subscription timed out')), 3000))
    ])
    expect(liveEntries[0]).toEqual({ role: 'assistant', blocks: [{ type: 'text', text: 'Appended line' }] })

    disposeCache(isoCtx.sessionMetaCachePath)
  })

  it('preserves Standard watcher behavior (absent and false isolation) when sessionsDir is created after watching starts', async () => {
    for (const mode of ['absent', 'false'] as const) {
      const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject(`claude-std-watch-${mode}-`)
      const sessionsDir = getClaudeSessionsDir(stdProj, mode === 'absent' ? undefined : stdCtx)
      expect(existsSync(sessionsDir)).toBe(false)

      const emitted: string[] = []
      let resolveAfterAttach!: (id: string) => void
      const afterAttachPromise = new Promise<string>((resolve) => {
        resolveAfterAttach = resolve
      })

      const unsub = claudeCodeTool.watchForNewSessions(
        stdProj,
        (session) => {
          emitted.push(session.sessionId)
          if (session.sessionId === 'after-attach') resolveAfterAttach(session.sessionId)
        },
        mode === 'absent' ? undefined : stdCtx
      )
      activeCleanups.push(unsub)

      // Create sessionsDir and a pre-existing file BEFORE the 500ms poll detects the directory
      mkdirSync(sessionsDir, { recursive: true })
      writeFileSync(join(sessionsDir, 'before-detect.jsonl'), '{"type":"user"}\n', 'utf-8')

      // Wait past the 500ms poll interval so the watcher attaches and snapshots 'before-detect.jsonl'
      await new Promise((r) => setTimeout(r, 700))
      expect(emitted).toEqual([])

      // A file created after attachment IS emitted
      writeFileSync(join(sessionsDir, 'after-attach.jsonl'), '{"type":"user"}\n', 'utf-8')
      const fired = await Promise.race([
        afterAttachPromise,
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error(`Claude Standard (${mode}) watcher timed out`)), 3000)
        )
      ])
      expect(fired).toBe('after-attach')
      expect(emitted).toEqual(['after-attach'])
    }
  })
})

describe('Codex isolation', () => {
  it('declares supportsIsolation, CODEX_HOME override, strips inherited auth env vars, and emits PowerShell/POSIX-safe extra args without duplicating --no-daemon', () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('codex-env-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('codex-env-std-')

    expect(codexTool.supportsIsolation).toBe(true)
    const isoOverrides = codexTool.getIsolationEnvOverrides?.(isoCtx)
    expect(isoOverrides?.CODEX_HOME).toBe(join(isoCtx.homeDir, '.codex'))
    for (const key of CODEX_ISOLATION_UNSET_AUTH_ENV) {
      expect(Object.prototype.hasOwnProperty.call(isoOverrides, key)).toBe(true)
      expect(isoOverrides?.[key]).toBeUndefined()
    }
    expect(codexTool.getIsolationEnvOverrides?.(stdCtx)).toEqual({})

    // Populated host environment: isolated PTY + headless launches strip Codex auth vars while Standard preserves them
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      OPENAI_API_KEY: 'sk-openai-host',
      CODEX_API_KEY: 'sk-codex-host',
      AZURE_OPENAI_API_KEY: 'az-openai-host'
    }
    const isoPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-iso',
      isoProj,
      undefined,
      undefined,
      undefined,
      isoCtx,
      isoOverrides
    )
    expect(isoPtyEnv.CODEX_HOME).toBe(join(isoCtx.homeDir, '.codex'))
    for (const key of CODEX_ISOLATION_UNSET_AUTH_ENV) {
      expect(isoPtyEnv[key]).toBeUndefined()
    }

    const stdPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-std',
      stdProj,
      undefined,
      undefined,
      undefined,
      stdCtx,
      codexTool.getIsolationEnvOverrides?.(stdCtx)
    )
    expect(stdPtyEnv.OPENAI_API_KEY).toBe('sk-openai-host')
    expect(stdPtyEnv.CODEX_API_KEY).toBe('sk-codex-host')

    const captured: HeadlessRunOptions[] = []
    const wrappedCodex: CliTool = {
      ...codexTool,
      headless: {
        run: (opts) => {
          captured.push(opts)
          return {
            result: Promise.resolve({
              ok: true,
              sessionId: 't1',
              structured: null,
              finalText: 'ok',
              costUsd: null,
              warnings: [],
              error: null
            }),
            cancel: async () => {}
          }
        }
      }
    }
    startHeadless(wrappedCodex, {
      cwd: isoProj,
      runDir: isoProj,
      prompt: 'hi',
      permissions: 'read-only',
      label: 'codex-iso-env',
      isolation: isoCtx,
      env: hostEnv
    })
    expect(captured).toHaveLength(1)
    expect(captured[0].env.CODEX_HOME).toBe(join(isoCtx.homeDir, '.codex'))
    for (const key of CODEX_ISOLATION_UNSET_AUTH_ENV) {
      expect(captured[0].env[key]).toBeUndefined()
    }

    // Win32 & Linux quoting without double quotes
    const winArgs = codexIsolationExtraArgs(isoCtx, 'win32', false)
    expect(winArgs).toBe(` --no-daemon -c 'cli_auth_credentials_store=''file'''`)
    expect(winArgs).not.toContain('"')

    const linuxArgs = codexIsolationExtraArgs(isoCtx, 'linux', false)
    expect(linuxArgs).toBe(` --no-daemon -c 'cli_auth_credentials_store='\\''file'\\'''`)
    expect(linuxArgs).not.toContain('"')

    // Deduplicates --no-daemon when codex.noDaemon is enabled
    hoisted.toolConfigState.codex = { noDaemon: false }
    expect(codexTool.getIsolationExtraArgs?.(isoCtx)).toContain('--no-daemon')
    hoisted.toolConfigState.codex = { noDaemon: true }
    const deduped = codexTool.getIsolationExtraArgs?.(isoCtx) ?? ''
    expect(deduped).not.toContain('--no-daemon')
    expect(deduped).toContain('cli_auth_credentials_store=')
    expect(deduped).not.toContain('"')

    // Standard projects emit no extra isolation args
    expect(codexTool.getIsolationExtraArgs?.(stdCtx)).toBe('')
  })

  it('routes skillDirs.global, config.toml trust, legacy MCP cleanup, and prepareLaunch conflict checks without reading host CODEX_HOME when isolated', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('codex-cfg-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('codex-cfg-std-')

    const hostCodexHome = makeTempDir('host-codex-home-')
    process.env.CODEX_HOME = hostCodexHome

    // skillDirs.global ignores host CODEX_HOME when isolated, honors it when Standard
    expect(codexTool.skillDirs?.global?.(hoisted.fakeHostHome, isoCtx)).toEqual([
      join(isoCtx.homeDir, '.codex', 'skills')
    ])
    expect(codexTool.skillDirs?.global?.(hoisted.fakeHostHome, stdCtx)).toEqual([
      join(hostCodexHome, 'skills')
    ])

    // Host CODEX_HOME has a conflicting custom stdio mcp_servers.aide entry
    const hostConfigPath = join(hostCodexHome, 'config.toml')
    writeFileSync(hostConfigPath, '[mcp_servers.aide]\ncommand = "python"\nargs = ["custom.py"]\n', 'utf-8')

    // Isolated prepareProject writes trust to isolated config.toml, leaving host config.toml untouched
    await codexTool.prepareProject!(isoProj, isoCtx)
    const isoConfigPath = join(isoCtx.homeDir, '.codex', 'config.toml')
    expect(existsSync(isoConfigPath)).toBe(true)
    expect(readFileSync(isoConfigPath, 'utf-8')).toContain('trust_level = "trusted"')
    expect(readFileSync(hostConfigPath, 'utf-8')).not.toContain(isoProj.toLowerCase())

    // Isolated prepareLaunch ignores host stdio conflict in CODEX_HOME/config.toml
    const mcpServer: LaunchMcpServer = {
      name: 'aide',
      url: 'http://127.0.0.1:45678/mcp',
      headers: { 'x-aide-token': 'tok' },
      tabHeaders: { 'x-aide-tab': 'tab-1' }
    }
    const isoLaunch = codexTool.prepareLaunch!({
      tabId: 'tab-1',
      projectPath: isoProj,
      hook: null,
      mcpServers: [mcpServer],
      isolation: isoCtx
    })
    expect(isoLaunch.args).toContain('mcp_servers.aide.url=')

    // Standard prepareLaunch DOES see the host stdio conflict and skips aide
    const stdLaunch = codexTool.prepareLaunch!({
      tabId: 'tab-1',
      projectPath: stdProj,
      hook: null,
      mcpServers: [mcpServer],
      isolation: stdCtx
    })
    expect(stdLaunch).toEqual({})

    // Standard prepareProject still writes trust to host CODEX_HOME/config.toml
    await codexTool.prepareProject!(stdProj, stdCtx)
    expect(readFileSync(hostConfigPath, 'utf-8')).toContain('trust_level = "trusted"')
  })

  it('routes auth.json, login status env, and credential methods without stopping the host daemon when isolated', async () => {
    const { ctx: isoCtx } = makeIsolatedProject('codex-auth-iso-')
    const { ctx: stdCtx } = makeStandardProject('codex-auth-std-')

    const isoAuthPath = join(isoCtx.homeDir, '.codex', 'auth.json')
    const hostAuthPath = join(hoisted.fakeHostHome, '.codex', 'auth.json')

    // Verify login status invocation options strip host auth env vars for isolated vs standard
    const isoStatusOpts = buildCodexLoginStatusOptions(isoCtx, {
      PATH: '/usr/bin',
      CODEX_HOME: '/host/codex',
      OPENAI_API_KEY: 'sk-host-leak',
      CODEX_API_KEY: 'sk-codex-leak',
      AZURE_OPENAI_API_KEY: 'az-host-leak'
    })
    expect(isoStatusOpts.args).toEqual(['login', 'status', '-c', "cli_auth_credentials_store='file'"])
    expect(isoStatusOpts.env?.CODEX_HOME).toBe(join(isoCtx.homeDir, '.codex'))
    expect(isoStatusOpts.env?.HOME).toBe(isoCtx.homeDir)
    expect(isoStatusOpts.env?.USERPROFILE).toBe(isoCtx.homeDir)
    for (const key of CODEX_ISOLATION_UNSET_AUTH_ENV) {
      expect(isoStatusOpts.env?.[key]).toBeUndefined()
    }

    const stdStatusOpts = buildCodexLoginStatusOptions(stdCtx)
    expect(stdStatusOpts.args).toEqual(['login', 'status'])
    expect(stdStatusOpts.env).toBeUndefined()

    // Host has auth.json, isolated does not
    mkdirSync(join(hoisted.fakeHostHome, '.codex'), { recursive: true })
    writeFileSync(
      hostAuthPath,
      JSON.stringify({ tokens: { access_token: 'host-tok', id_token: makeFakeJwt({ email: 'host@openai.test' }) } }),
      'utf-8'
    )

    // Even when host process.env carries OPENAI_API_KEY/CODEX_API_KEY, isolated login status strips them
    const prevOpenAiKey = process.env.OPENAI_API_KEY
    const prevCodexKey = process.env.CODEX_API_KEY
    process.env.OPENAI_API_KEY = 'sk-host-env-openai'
    process.env.CODEX_API_KEY = 'sk-host-env-codex'
    try {
      hoisted.execFileMock.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void
        ) => {
          cb(null, 'Logged in using ChatGPT', '')
          return {}
        }
      )
      expect(await codexTool.isLoggedIn!(isoCtx)).toBe(true)
      const isLoggedInCall = hoisted.execFileMock.mock.calls[0]
      expect(isLoggedInCall[0]).toBe('codex')
      expect(isLoggedInCall[1]).toEqual(['login', 'status', '-c', "cli_auth_credentials_store='file'"])
      const isLoggedInEnv = (isLoggedInCall[2] as { env: NodeJS.ProcessEnv }).env
      expect(isLoggedInEnv.CODEX_HOME).toBe(join(isoCtx.homeDir, '.codex'))
      expect(isLoggedInEnv.HOME).toBe(isoCtx.homeDir)
      expect(isLoggedInEnv.OPENAI_API_KEY).toBeUndefined()
      expect(isLoggedInEnv.CODEX_API_KEY).toBeUndefined()

      hoisted.execFileMock.mockClear()
      hoisted.execFileMock.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void
        ) => {
          cb(null, 'Logged in using IsolatedMode', '')
          return {}
        }
      )
      expect(await codexTool.getLoginIdentifier!(isoCtx)).toBe('IsolatedMode')
      const loginIdEnv = (hoisted.execFileMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env
      expect(loginIdEnv.CODEX_HOME).toBe(join(isoCtx.homeDir, '.codex'))
      expect(loginIdEnv.OPENAI_API_KEY).toBeUndefined()
      expect(loginIdEnv.CODEX_API_KEY).toBeUndefined()
    } finally {
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevOpenAiKey
      if (prevCodexKey === undefined) delete process.env.CODEX_API_KEY
      else process.env.CODEX_API_KEY = prevCodexKey
    }

    // importCredentials / exportCredentials / clearCredentials in isolated mode NEVER stop host daemon
    hoisted.execFileMock.mockClear()
    const isoAuth = {
      tokens: {
        access_token: 'iso-tok',
        id_token: makeFakeJwt({ email: 'iso@openai.test' })
      }
    }
    await codexTool.importCredentials!({ authJson: isoAuth }, isoCtx)
    expect(existsSync(isoAuthPath)).toBe(true)
    expect(hoisted.execFileMock).not.toHaveBeenCalled()
    expect(await codexTool.getLoginIdentifier!(isoCtx)).toBe('iso@openai.test')
    expect(await codexTool.exportCredentials!(isoCtx)).toEqual({ authJson: isoAuth })

    await codexTool.clearCredentials!(isoCtx)
    expect(existsSync(isoAuthPath)).toBe(false)
    expect(hoisted.execFileMock).not.toHaveBeenCalled()
    // Host auth.json was untouched
    expect(await codexTool.getLoginIdentifier!(stdCtx)).toBe('host@openai.test')

    // Standard clearCredentials DOES stop the shared daemon and removes host auth.json
    hoisted.execFileMock.mockImplementationOnce(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => {
        cb(null, '', '')
        return {}
      }
    )
    await codexTool.clearCredentials!(stdCtx)
    expect(hoisted.execFileMock).toHaveBeenCalledWith(
      'codex',
      ['app-server', 'daemon', 'stop'],
      expect.any(Object),
      expect.any(Function)
    )
    expect(existsSync(hostAuthPath)).toBe(false)
  })

  it('routes preview, history, subscribeToSessionHistory, and getSessionFilePath through isolated Codex sessions', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('codex-sess-iso-')
    const isoSessionsDir = join(isoCtx.homeDir, '.codex', 'sessions', '2026', '12', '31')
    mkdirSync(isoSessionsDir, { recursive: true })

    // Decoy session in host ~/.codex/sessions for same project must be ignored
    const hostSessionsDir = join(hoisted.fakeHostHome, '.codex', 'sessions')
    mkdirSync(hostSessionsDir, { recursive: true })
    writeFileSync(
      join(hostSessionsDir, 'rollout-host.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-host-only', cwd: isoProj } }) + '\n',
      'utf-8'
    )
    expect(codexTool.getSessionFilePath!(isoProj, 'codex-host-only', isoCtx)).toBeNull()

    const isoFile = join(isoSessionsDir, 'rollout-iso.jsonl')
    writeFileSync(
      isoFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-iso-1', cwd: isoProj } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello Codex iso' }] }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Isolated reply' }] }
        })
      ].join('\n') + '\n',
      'utf-8'
    )

    expect(codexTool.getSessionFilePath!(isoProj, 'codex-iso-1', isoCtx)).toBe(isoFile)
    expect(await codexTool.getSessionPreview!(isoProj, 'codex-iso-1', isoCtx)).toEqual([
      { role: 'user', text: 'Hello Codex iso' },
      { role: 'assistant', text: 'Isolated reply' }
    ])
    expect(await codexTool.getSessionHistory!(isoProj, 'codex-iso-1', isoCtx)).toHaveLength(2)

    const liveEntries: HistoryEntry[] = []
    let resolveLive!: () => void
    const livePromise = new Promise<void>((resolve) => {
      resolveLive = resolve
    })
    const unsub = codexTool.subscribeToSessionHistory!(
      isoProj,
      'codex-iso-1',
      (entry) => {
        liveEntries.push(entry)
        resolveLive()
      },
      isoCtx
    )
    activeCleanups.push(unsub)

    appendFileSync(
      isoFile,
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Live isolated update' }] }
      }) + '\n',
      'utf-8'
    )
    await Promise.race([
      livePromise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Codex history subscription timed out')), 3000))
    ])
    expect(liveEntries[0]).toEqual({
      role: 'assistant',
      blocks: [{ type: 'text', text: 'Live isolated update' }]
    })

    disposeCache(isoCtx.sessionMetaCachePath)
  })
})

describe('Qwen Code isolation', () => {
  it('declares supportsIsolation, sets QWEN_HOME/QWEN_RUNTIME_DIR, and strips inherited auth env vars in isolated launches', () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('qwen-env-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('qwen-env-std-')

    expect(qwenCodeTool.supportsIsolation).toBe(true)
    const expectedQwenDir = join(isoCtx.homeDir, '.qwen')
    const isoOverrides = qwenCodeTool.getIsolationEnvOverrides?.(isoCtx)
    expect(isoOverrides?.QWEN_HOME).toBe(expectedQwenDir)
    expect(isoOverrides?.QWEN_RUNTIME_DIR).toBe(expectedQwenDir)
    for (const key of QWEN_ISOLATION_UNSET_AUTH_ENV) {
      expect(Object.prototype.hasOwnProperty.call(isoOverrides, key)).toBe(true)
      expect(isoOverrides?.[key]).toBeUndefined()
    }
    expect(qwenCodeTool.getIsolationEnvOverrides?.(stdCtx)).toEqual({})
    expect(qwenCodeTool.skillDirs?.global?.(hoisted.fakeHostHome, isoCtx)).toEqual([
      join(expectedQwenDir, 'skills')
    ])
    expect(qwenCodeTool.skillDirs?.global?.(hoisted.fakeHostHome, stdCtx)).toEqual([
      join(hoisted.fakeHostHome, '.qwen', 'skills')
    ])

    // Populated host environment: isolated PTY launch strips Qwen/provider auth vars while Standard preserves them
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      QWEN_API_KEY: 'qwen-host-key',
      QWEN_OAUTH_TOKEN: 'qwen-host-oauth',
      DASHSCOPE_API_KEY: 'dashscope-host-key',
      BAILIAN_CODING_PLAN_API_KEY: 'bailian-host-key',
      OPENAI_API_KEY: 'openai-host-key',
      ANTHROPIC_API_KEY: 'anthropic-host-key',
      GEMINI_API_KEY: 'gemini-host-key',
      GOOGLE_API_KEY: 'google-host-key'
    }
    const isoPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-iso',
      isoProj,
      undefined,
      undefined,
      undefined,
      isoCtx,
      isoOverrides
    )
    expect(isoPtyEnv.QWEN_HOME).toBe(expectedQwenDir)
    expect(isoPtyEnv.QWEN_RUNTIME_DIR).toBe(expectedQwenDir)
    for (const key of QWEN_ISOLATION_UNSET_AUTH_ENV) {
      expect(isoPtyEnv[key]).toBeUndefined()
    }

    const stdPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-std',
      stdProj,
      undefined,
      undefined,
      undefined,
      stdCtx,
      qwenCodeTool.getIsolationEnvOverrides?.(stdCtx)
    )
    expect(stdPtyEnv.QWEN_API_KEY).toBe('qwen-host-key')
    expect(stdPtyEnv.DASHSCOPE_API_KEY).toBe('dashscope-host-key')
  })

  it('routes oauth_creds.json credentials through isolated .qwen without touching host credentials', async () => {
    const { ctx: isoCtx } = makeIsolatedProject('qwen-cred-iso-')
    const { ctx: stdCtx } = makeStandardProject('qwen-cred-std-')

    const isoCredsPath = join(isoCtx.homeDir, '.qwen', 'oauth_creds.json')
    const hostCredsPath = join(hoisted.fakeHostHome, '.qwen', 'oauth_creds.json')

    await qwenCodeTool.importCredentials!({ access_token: 'host-qwen-token' }, stdCtx)
    expect(existsSync(hostCredsPath)).toBe(true)
    expect(await qwenCodeTool.isLoggedIn!(stdCtx)).toBe(true)
    expect(await qwenCodeTool.getLoginIdentifier!(stdCtx)).toBe('Qwen Account')

    // Isolated starts logged out
    expect(await qwenCodeTool.isLoggedIn!(isoCtx)).toBe(false)
    expect(await qwenCodeTool.getLoginIdentifier!(isoCtx)).toBeNull()
    expect(await qwenCodeTool.exportCredentials!(isoCtx)).toBeNull()

    // Import, verify, export, clear isolated credentials
    await qwenCodeTool.importCredentials!({ access_token: 'iso-qwen-token' }, isoCtx)
    expect(existsSync(isoCredsPath)).toBe(true)
    expect(await qwenCodeTool.isLoggedIn!(isoCtx)).toBe(true)
    expect(await qwenCodeTool.getLoginIdentifier!(isoCtx)).toBe('Qwen Account')
    expect(await qwenCodeTool.exportCredentials!(isoCtx)).toEqual({ access_token: 'iso-qwen-token' })

    await qwenCodeTool.clearCredentials!(isoCtx)
    expect(existsSync(isoCredsPath)).toBe(false)
    expect(await qwenCodeTool.isLoggedIn!(isoCtx)).toBe(false)

    // Host credentials remain intact
    expect(await qwenCodeTool.exportCredentials!(stdCtx)).toEqual({ access_token: 'host-qwen-token' })
  })

  it('routes chats, sessions, watcher (including missing chatsDir on first launch), preview, history, and filePath through isolated home', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('qwen-sess-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('qwen-sess-std-')

    const isoChatsDir = getQwenChatsDir(isoProj, isoCtx)
    const stdChatsDir = getQwenChatsDir(stdProj, stdCtx)
    expect(isoChatsDir.startsWith(join(isoCtx.homeDir, '.qwen', 'projects'))).toBe(true)
    expect(stdChatsDir.startsWith(join(hoisted.fakeHostHome, '.qwen', 'projects'))).toBe(true)
    expect(existsSync(isoChatsDir)).toBe(false)

    // Host decoy session for isoProj is ignored when isolated
    const hostDecoyChatsDir = getQwenChatsDir(isoProj, { ...isoCtx, isolated: false })
    mkdirSync(hostDecoyChatsDir, { recursive: true })
    writeFileSync(
      join(hostDecoyChatsDir, 'host-decoy.jsonl'),
      JSON.stringify({ sessionId: 'host-decoy', type: 'user', message: { role: 'user', parts: [{ text: 'Host decoy' }] } }) + '\n',
      'utf-8'
    )
    expect(await qwenCodeTool.scanSessions(isoProj, isoCtx)).toEqual([])

    // Start watcher while chatsDir does NOT exist yet (fresh isolated-home)
    const discovered: string[] = []
    let resolveFirst!: (id: string) => void
    let resolveSecond!: (id: string) => void
    const firstPromise = new Promise<string>((resolve) => {
      resolveFirst = resolve
    })
    const secondPromise = new Promise<string>((resolve) => {
      resolveSecond = resolve
    })

    const unsubWatch = qwenCodeTool.watchForNewSessions(
      isoProj,
      (session) => {
        discovered.push(session.sessionId)
        if (session.sessionId === 'qwen-iso-1') resolveFirst(session.sessionId)
        if (session.sessionId === 'qwen-iso-2') resolveSecond(session.sessionId)
      },
      isoCtx
    )
    activeCleanups.push(unsubWatch)

    // Create chatsDir and first session after watcher started
    mkdirSync(isoChatsDir, { recursive: true })
    const firstFile = join(isoChatsDir, 'qwen-iso-1.jsonl')
    writeFileSync(
      firstFile,
      [
        JSON.stringify({ sessionId: 'qwen-iso-1', type: 'user', message: { role: 'user', parts: [{ text: 'Hello Qwen iso' }] } }),
        JSON.stringify({ sessionId: 'qwen-iso-1', type: 'assistant', message: { role: 'model', parts: [{ text: 'Qwen isolated reply' }] } })
      ].join('\n') + '\n',
      'utf-8'
    )

    expect(
      await Promise.race([
        firstPromise,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Qwen first-launch watcher timed out')), 3000))
      ])
    ).toBe('qwen-iso-1')

    // Subsequent session after watcher is attached is also emitted
    writeFileSync(
      join(isoChatsDir, 'qwen-iso-2.jsonl'),
      JSON.stringify({ sessionId: 'qwen-iso-2', type: 'user', message: { role: 'user', parts: [{ text: 'Second session' }] } }) + '\n',
      'utf-8'
    )
    expect(
      await Promise.race([
        secondPromise,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Qwen second session watcher timed out')), 3000))
      ])
    ).toBe('qwen-iso-2')
    expect(discovered).toEqual(['qwen-iso-1', 'qwen-iso-2'])

    // Verify filePath, scanSessions, preview, history, and subscribeToSessionHistory
    expect(qwenCodeTool.getSessionFilePath!(isoProj, 'qwen-iso-1', isoCtx)).toBe(firstFile)
    const scanned = await qwenCodeTool.scanSessions(isoProj, isoCtx)
    expect(scanned.map((s) => s.sessionId).sort()).toEqual(['qwen-iso-1', 'qwen-iso-2'])
    expect(scanned.find((s) => s.sessionId === 'qwen-iso-1')?.slug).toBe('Hello Qwen iso')

    expect(await qwenCodeTool.getSessionPreview!(isoProj, 'qwen-iso-1', isoCtx)).toEqual([
      { role: 'user', text: 'Hello Qwen iso' },
      { role: 'assistant', text: 'Qwen isolated reply' }
    ])
    expect(await qwenCodeTool.getSessionHistory!(isoProj, 'qwen-iso-1', isoCtx)).toHaveLength(2)

    const liveEntries: HistoryEntry[] = []
    let resolveLive!: () => void
    const livePromise = new Promise<void>((resolve) => {
      resolveLive = resolve
    })
    const unsubHist = qwenCodeTool.subscribeToSessionHistory!(
      isoProj,
      'qwen-iso-1',
      (entry) => {
        liveEntries.push(entry)
        resolveLive()
      },
      isoCtx
    )
    activeCleanups.push(unsubHist)

    appendFileSync(
      firstFile,
      JSON.stringify({ sessionId: 'qwen-iso-1', type: 'assistant', message: { role: 'model', parts: [{ text: 'Live Qwen append' }] } }) + '\n',
      'utf-8'
    )
    await Promise.race([
      livePromise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Qwen history subscription timed out')), 3000))
    ])
    expect(liveEntries[0]).toEqual({
      role: 'assistant',
      blocks: [{ type: 'text', text: 'Live Qwen append' }]
    })
  })

  it('preserves Standard watcher no-op behavior (absent and false isolation) when chatsDir does not exist yet', async () => {
    for (const mode of ['absent', 'false'] as const) {
      const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject(`qwen-std-watch-${mode}-`)
      const chatsDir = getQwenChatsDir(stdProj, mode === 'absent' ? undefined : stdCtx)
      expect(existsSync(chatsDir)).toBe(false)

      const emitted: string[] = []
      const unsub = qwenCodeTool.watchForNewSessions(
        stdProj,
        (session) => emitted.push(session.sessionId),
        mode === 'absent' ? undefined : stdCtx
      )
      activeCleanups.push(unsub)

      // Create chatsDir and a session file afterwards — Standard watcher must remain a no-op (no polling)
      mkdirSync(chatsDir, { recursive: true })
      writeFileSync(
        join(chatsDir, 'std-sess-1.jsonl'),
        JSON.stringify({ sessionId: 'std-sess-1', type: 'user', message: { role: 'user', parts: [{ text: 'Std' }] } }) + '\n',
        'utf-8'
      )

      await new Promise((r) => setTimeout(r, 700))
      expect(emitted).toEqual([])
    }
  })

  it('strips mixed-case inherited auth env vars across Claude, Codex (including login status), and Qwen via the shared helper', () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('mixed-case-ccq-')
    const mixedEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      anthropic_api_key: 'lower-ant',
      Anthropic_Auth_Token: 'mixed-ant',
      openai_api_key: 'lower-openai',
      Codex_Api_Key: 'mixed-codex',
      dashscope_api_key: 'lower-dash',
      Qwen_Api_Key: 'mixed-qwen',
      KEEP_CUSTOM: 'stay'
    }

    const claudeEnv = buildPtyLaunchEnv(
      mixedEnv,
      'tab-mc-claude',
      isoProj,
      undefined,
      undefined,
      undefined,
      isoCtx,
      claudeCodeTool.getIsolationEnvOverrides?.(isoCtx)
    )
    expect(claudeEnv.anthropic_api_key).toBeUndefined()
    expect(claudeEnv.Anthropic_Auth_Token).toBeUndefined()
    expect(claudeEnv.KEEP_CUSTOM).toBe('stay')

    const codexEnv = buildPtyLaunchEnv(
      mixedEnv,
      'tab-mc-codex',
      isoProj,
      undefined,
      undefined,
      undefined,
      isoCtx,
      codexTool.getIsolationEnvOverrides?.(isoCtx)
    )
    expect(codexEnv.openai_api_key).toBeUndefined()
    expect(codexEnv.Codex_Api_Key).toBeUndefined()
    expect(codexEnv.KEEP_CUSTOM).toBe('stay')

    const codexStatus = buildCodexLoginStatusOptions(isoCtx, mixedEnv)
    expect(codexStatus.env?.openai_api_key).toBeUndefined()
    expect(codexStatus.env?.Codex_Api_Key).toBeUndefined()
    expect(codexStatus.env?.KEEP_CUSTOM).toBe('stay')

    const qwenEnv = buildPtyLaunchEnv(
      mixedEnv,
      'tab-mc-qwen',
      isoProj,
      undefined,
      undefined,
      undefined,
      isoCtx,
      qwenCodeTool.getIsolationEnvOverrides?.(isoCtx)
    )
    expect(qwenEnv.dashscope_api_key).toBeUndefined()
    expect(qwenEnv.Qwen_Api_Key).toBeUndefined()
    expect(qwenEnv.anthropic_api_key).toBeUndefined()
    expect(qwenEnv.openai_api_key).toBeUndefined()
    expect(qwenEnv.KEEP_CUSTOM).toBe('stay')
  })
})

function createOpenCodeTestDb(dbPath: string): import('better-sqlite3').Database {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3') as typeof import('better-sqlite3')
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_v2 (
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
    CREATE TABLE IF NOT EXISTS session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
    CREATE TABLE IF NOT EXISTS credential (
      id TEXT PRIMARY KEY,
      integration_id TEXT,
      label TEXT,
      value TEXT,
      active INTEGER,
      time_created INTEGER
    );
  `)
  return db
}

function createCursorStoreTestDb(
  dbPath: string,
  messages: Array<{ role: string; content: unknown }>
): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3') as typeof import('better-sqlite3')
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.exec('CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB);')
  const insert = db.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)')
  messages.forEach((msg, idx) => {
    insert.run(`blob-${idx}`, Buffer.from(JSON.stringify(msg), 'utf-8'))
  })
  db.close()
}

describe('OpenCode 2 isolation', () => {
  it('declares supportsIsolation, retains --standalone, strips config/db/provider env vars case-insensitively, and never merges host OPENCODE_CONFIG_CONTENT when isolated', () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('oc-env-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('oc-env-std-')

    expect(openCodeTool.supportsIsolation).toBe(true)
    expect(openCodeTool.newSessionCommand()).toContain('--standalone')
    expect(openCodeTool.resumeCommand('ses_1')).toContain('--standalone')

    const isoOverrides = openCodeTool.getIsolationEnvOverrides?.(isoCtx)
    for (const key of OPENCODE_ISOLATION_UNSET_ENV) {
      expect(Object.prototype.hasOwnProperty.call(isoOverrides, key)).toBe(true)
      expect(isoOverrides?.[key]).toBeUndefined()
    }
    expect(openCodeTool.getIsolationEnvOverrides?.(stdCtx)).toEqual({})

    // skillDirs.global ignores host XDG_CONFIG_HOME when isolated, honors it when Standard
    const prevXdgConfig = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = join(hoisted.root, 'host-xdg-config')
    try {
      expect(openCodeTool.skillDirs?.global?.(hoisted.fakeHostHome, isoCtx)).toEqual([
        join(isoCtx.xdgConfigHome, 'opencode', 'skills')
      ])
      expect(openCodeTool.skillDirs?.global?.(hoisted.fakeHostHome, stdCtx)).toEqual([
        join(hoisted.root, 'host-xdg-config', 'opencode', 'skills')
      ])
    } finally {
      if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdgConfig
    }

    // Populated host env (including mixed-case variants): isolated PTY + headless strip them; Standard preserves them
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      OPENCODE_DATA_DIR: '/host/oc-data',
      opencode_config: '/host/opencode.json',
      OpenCode_Config_Content: '{"theme":"host-secret"}',
      OPENCODE_CONFIG_DIR: '/host/oc-cfg',
      opencode_db: '/host/oc.db',
      OPENCODE_API_KEY: 'oc-host-key',
      anthropic_api_key: 'sk-ant-host',
      OPENAI_API_KEY: 'sk-openai-host',
      DeepSeek_Api_Key: 'sk-ds-host',
      OPENROUTER_API_KEY: 'sk-or-host',
      XAI_API_KEY: 'sk-xai-host',
      UNRELATED_KEEP: 'ok'
    }

    const isoPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-oc-iso',
      isoProj,
      undefined,
      undefined,
      undefined,
      isoCtx,
      isoOverrides
    )
    expect(isoPtyEnv.XDG_DATA_HOME).toBe(isoCtx.xdgDataHome)
    expect(isoPtyEnv.XDG_CONFIG_HOME).toBe(isoCtx.xdgConfigHome)
    expect(isoPtyEnv.OPENCODE_DATA_DIR).toBeUndefined()
    expect(isoPtyEnv.opencode_config).toBeUndefined()
    expect(isoPtyEnv.OpenCode_Config_Content).toBeUndefined()
    expect(isoPtyEnv.OPENCODE_CONFIG_DIR).toBeUndefined()
    expect(isoPtyEnv.opencode_db).toBeUndefined()
    expect(isoPtyEnv.OPENCODE_API_KEY).toBeUndefined()
    expect(isoPtyEnv.anthropic_api_key).toBeUndefined()
    expect(isoPtyEnv.OPENAI_API_KEY).toBeUndefined()
    expect(isoPtyEnv.DeepSeek_Api_Key).toBeUndefined()
    expect(isoPtyEnv.OPENROUTER_API_KEY).toBeUndefined()
    expect(isoPtyEnv.XAI_API_KEY).toBeUndefined()
    expect(isoPtyEnv.UNRELATED_KEEP).toBe('ok')

    const stdPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-oc-std',
      stdProj,
      undefined,
      undefined,
      undefined,
      stdCtx,
      openCodeTool.getIsolationEnvOverrides?.(stdCtx)
    )
    expect(stdPtyEnv.OPENCODE_DATA_DIR).toBe('/host/oc-data')
    expect(stdPtyEnv.OPENAI_API_KEY).toBe('sk-openai-host')

    // startHeadless strips inherited vars case-insensitively
    const captured: HeadlessRunOptions[] = []
    const wrappedOc: CliTool = {
      ...openCodeTool,
      headless: {
        run: (opts) => {
          captured.push(opts)
          return {
            result: Promise.resolve({
              ok: true,
              sessionId: 'ses_1',
              structured: null,
              finalText: 'ok',
              costUsd: null,
              warnings: [],
              error: null
            }),
            cancel: async () => {}
          }
        }
      }
    }
    startHeadless(wrappedOc, {
      cwd: isoProj,
      runDir: isoProj,
      prompt: 'hi',
      permissions: 'read-only',
      label: 'oc-iso-env',
      isolation: isoCtx,
      env: hostEnv
    })
    expect(captured).toHaveLength(1)
    expect(captured[0].env.XDG_DATA_HOME).toBe(isoCtx.xdgDataHome)
    expect(captured[0].env.OPENCODE_DATA_DIR).toBeUndefined()
    expect(captured[0].env.opencode_config).toBeUndefined()
    expect(captured[0].env.anthropic_api_key).toBeUndefined()
    expect(captured[0].env.DeepSeek_Api_Key).toBeUndefined()

    // prepareLaunch: isolated never merges host process.env.OPENCODE_CONFIG_CONTENT, while Standard merges it
    const prevContent = process.env.OPENCODE_CONFIG_CONTENT
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ theme: 'host-theme', plugins: ['host-plugin'] })
    try {
      const mcp: LaunchMcpServer = {
        name: 'aide',
        url: 'http://127.0.0.1:43210/mcp',
        headers: { 'x-aide-token': 'tok' },
        tabHeaders: { 'x-aide-tab': 'tab-oc-1' }
      }
      const isoLaunch = openCodeTool.prepareLaunch!({
        tabId: 'tab-oc-1',
        projectPath: isoProj,
        hook: { port: 43210, token: 'tok' },
        mcpServers: [mcp],
        isolation: isoCtx
      })
      const isoCfg = JSON.parse(isoLaunch.env!.OPENCODE_CONFIG_CONTENT) as Record<string, unknown>
      expect(isoCfg.theme).toBeUndefined()
      expect(isoCfg.plugins).toHaveLength(1)
      expect(String((isoCfg.plugins as string[])[0])).not.toContain('host-plugin')

      const stdLaunch = openCodeTool.prepareLaunch!({
        tabId: 'tab-oc-2',
        projectPath: stdProj,
        hook: { port: 43210, token: 'tok' },
        mcpServers: [mcp],
        isolation: stdCtx
      })
      const stdCfg = JSON.parse(stdLaunch.env!.OPENCODE_CONFIG_CONTENT) as Record<string, unknown>
      expect(stdCfg.theme).toBe('host-theme')
      expect(stdCfg.plugins).toContain('host-plugin')
    } finally {
      if (prevContent === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
      else process.env.OPENCODE_CONFIG_CONTENT = prevContent
    }
  })

  it('resolves opencode.db strictly under ctx.xdgDataHome/opencode and isolates scanner/history/cost/retry/models/watchers from host DB', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('oc-db-iso-')
    const { ctx: stdCtx } = makeStandardProject('oc-db-std-')

    const hostDataDir = makeTempDir('oc-host-data-')
    const hostXdgData = makeTempDir('oc-host-xdg-data-')
    const prevDataDir = process.env.OPENCODE_DATA_DIR
    const prevXdgData = process.env.XDG_DATA_HOME
    process.env.OPENCODE_DATA_DIR = hostDataDir
    process.env.XDG_DATA_HOME = hostXdgData

    try {
      // Path resolution: isolated ignores host OPENCODE_DATA_DIR and XDG_DATA_HOME
      expect(getOpenCodeDataDir(process.env, hoisted.fakeHostHome, isoCtx)).toBe(
        join(isoCtx.xdgDataHome, 'opencode')
      )
      expect(getOpenCodeDbPath(isoCtx)).toBe(join(isoCtx.xdgDataHome, 'opencode', 'opencode.db'))
      // Standard still honors OPENCODE_DATA_DIR
      expect(getOpenCodeDbPath(stdCtx)).toBe(join(hostDataDir, 'opencode.db'))

      // Populate host DB with decoy session/messages for isoProj
      const now = Date.now()
      const hostDb = createOpenCodeTestDb(join(hostDataDir, 'opencode.db'))
      hostDb
        .prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('ses-host', 'proj-1', null, isoProj, 'Host Session', 'host', now, now, null)
      hostDb
        .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('hm-1', 'ses-host', 'user', 1, now, now, JSON.stringify({ text: 'Host user msg' }))
      hostDb
        .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          'hm-2',
          'ses-host',
          'assistant',
          2,
          now + 10,
          now + 10,
          JSON.stringify({
            content: [{ type: 'text', text: 'Host reply' }],
            cost: 12.5,
            model: { providerID: 'host', id: 'm1' },
            time: { completed: now + 20 },
            retry: { attempt: 2, error: { type: 'provider.rate-limit', message: 'host retry', retryAfterMs: 5000 } }
          })
        )
      hostDb.close()

      // Isolated project sees nothing from host DB
      expect(await openCodeTool.scanSessions(isoProj, isoCtx)).toEqual([])
      expect(await openCodeTool.getSessionPreview!(isoProj, 'ses-host', isoCtx)).toEqual([])
      expect(await openCodeTool.getSessionHistory!(isoProj, 'ses-host', isoCtx)).toEqual([])
      expect(readOpenCodeRunCost('ses-host', now - 1000, isoCtx)).toBeNull()
      expect(readOpenCodeRetry('ses-host', isoCtx)).toBeNull()
      expect(readOpenCodeRunModels('ses-host', now - 1000, isoCtx)).toEqual([])

      // Watch before isolated DB exists, then create isolated DB with a session
      let resolveWatched!: (id: string) => void
      const watchedPromise = new Promise<string>((resolve) => {
        resolveWatched = resolve
      })
      const unsubWatch = openCodeTool.watchForNewSessions(
        isoProj,
        (session) => resolveWatched(session.sessionId),
        isoCtx
      )
      activeCleanups.push(unsubWatch)

      const isoDbPath = getOpenCodeDbPath(isoCtx)
      const isoDb = createOpenCodeTestDb(isoDbPath)
      isoDb
        .prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('ses-iso', 'proj-iso', null, isoProj, 'Isolated Session', 'iso', now, now, null)
      isoDb
        .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('im-1', 'ses-iso', 'user', 1, now, now, JSON.stringify({ text: 'Hello isolated OpenCode' }))
      isoDb
        .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          'im-2',
          'ses-iso',
          'assistant',
          2,
          now + 10,
          now + 10,
          JSON.stringify({
            content: [{ type: 'text', text: 'Isolated OpenCode reply' }],
            cost: 0.125,
            model: { providerID: 'deepseek', id: 'chat' },
            time: { completed: now + 20 },
            retry: { attempt: 3, error: { type: 'provider.quota', message: 'iso quota', retryAfterMs: 30_000 } }
          })
        )
      isoDb.close()

      expect(
        await Promise.race([
          watchedPromise,
          new Promise<string>((_, reject) => setTimeout(() => reject(new Error('OpenCode watcher timed out')), 3000))
        ])
      ).toBe('ses-iso')

      expect((await openCodeTool.scanSessions(isoProj, isoCtx)).map((s) => s.sessionId)).toEqual(['ses-iso'])
      expect(await openCodeTool.getSessionPreview!(isoProj, 'ses-iso', isoCtx)).toEqual([
        { role: 'user', text: 'Hello isolated OpenCode' },
        { role: 'assistant', text: 'Isolated OpenCode reply' }
      ])
      expect(await openCodeTool.getSessionHistory!(isoProj, 'ses-iso', isoCtx)).toHaveLength(2)
      expect(readOpenCodeRunCost('ses-iso', now - 1000, isoCtx)).toBe(0.125)
      expect(readOpenCodeRetry('ses-iso', isoCtx)).toMatchObject({
        attempt: 3,
        errorType: 'provider.quota',
        message: 'iso quota'
      })
      expect(readOpenCodeRunModels('ses-iso', now - 1000, isoCtx)).toEqual(['deepseek/chat'])

      // Live message subscription reads new completed messages from isolated DB
      const liveEntries: HistoryEntry[] = []
      let resolveLive!: () => void
      const livePromise = new Promise<void>((resolve) => {
        resolveLive = resolve
      })
      const unsubMsg = openCodeTool.subscribeToSessionHistory!(
        isoProj,
        'ses-iso',
        (entry) => {
          liveEntries.push(entry)
          resolveLive()
        },
        isoCtx
      )
      activeCleanups.push(unsubMsg)

      const isoDbAppend = createOpenCodeTestDb(isoDbPath)
      isoDbAppend
        .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          'im-3',
          'ses-iso',
          'assistant',
          3,
          now + 100,
          now + 100,
          JSON.stringify({
            content: [{ type: 'text', text: 'Live isolated OC message' }],
            time: { completed: now + 110 }
          })
        )
      isoDbAppend.close()

      await Promise.race([
        livePromise,
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('OpenCode message subscription timed out')), 3000))
      ])
      expect(liveEntries[0]).toEqual({
        role: 'assistant',
        blocks: [{ type: 'text', text: 'Live isolated OC message' }]
      })
    } finally {
      if (prevDataDir === undefined) delete process.env.OPENCODE_DATA_DIR
      else process.env.OPENCODE_DATA_DIR = prevDataDir
      if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = prevXdgData
    }
  })

  it('preserves Standard watcher behavior (absent and false isolation) when opencode.db appears after watching starts', () => {
    const prevDataDir = process.env.OPENCODE_DATA_DIR
    try {
      for (const mode of ['absent', 'false'] as const) {
        const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject(`oc-std-watch-${mode}-`)
        const hostDataDir = makeTempDir(`oc-std-watch-data-${mode}-`)
        process.env.OPENCODE_DATA_DIR = hostDataDir

        vi.useFakeTimers()
        const emitted: string[] = []
        let unsub: (() => void) | null = null
        try {
          unsub = openCodeTool.watchForNewSessions(
            stdProj,
            (session) => emitted.push(session.sessionId),
            mode === 'absent' ? undefined : stdCtx
          )

          // Create DB with an existing session BEFORE the 2000ms existence poll fires
          const now = Date.now()
          const db = createOpenCodeTestDb(join(hostDataDir, 'opencode.db'))
          db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
            `ses-std-${mode}`,
            'proj-std',
            null,
            stdProj,
            'Standard Session',
            'std',
            now,
            now,
            null
          )
          db.close()

          // At 2000ms the watcher detects the DB and attaches watchDb without an immediate scan
          vi.advanceTimersByTime(2000)
          expect(emitted).toEqual([])

          // Still nothing before the 5000ms poll cycle completes
          vi.advanceTimersByTime(1000)
          expect(emitted).toEqual([])

          // Next 5000ms poll cycle + 500ms debounce emits the session
          vi.advanceTimersByTime(4500)
          expect(emitted).toEqual([`ses-std-${mode}`])
        } finally {
          unsub?.()
          vi.useRealTimers()
        }
      }
    } finally {
      if (prevDataDir === undefined) delete process.env.OPENCODE_DATA_DIR
      else process.env.OPENCODE_DATA_DIR = prevDataDir
    }
  })

  it('scopes orphanIntegrations cache per DB path and passes case-insensitively filtered isolated env to openCodeAuth subprocesses', async () => {
    const { ctx: isoCtxA } = makeIsolatedProject('oc-auth-a-')
    const { ctx: isoCtxB } = makeIsolatedProject('oc-auth-b-')
    const { ctx: stdCtx } = makeStandardProject('oc-auth-std-')

    // Provide a fake opencode binary on PATH so resolveOpenCodeExecutable succeeds on any machine
    const fakeBinDir = makeTempDir('oc-fake-bin-')
    const fakeBinPath = join(fakeBinDir, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
    writeFileSync(fakeBinPath, '', 'utf-8')
    if (process.platform !== 'win32') chmodSync(fakeBinPath, 0o755)

    // Verify buildOpenCodeAuthEnv strips mixed-case inherited keys for isolated, returns undefined for Standard
    const authEnv = buildOpenCodeAuthEnv(isoCtxA, {
      PATH: fakeBinDir,
      opencode_data_dir: '/host/oc',
      OpenCode_Config: '/host/cfg.json',
      OPENCODE_CONFIG_CONTENT: '{"bad":1}',
      anthropic_api_key: 'sk-ant-host',
      OpenAI_Api_Key: 'sk-openai-host',
      xdg_data_home: '/host/xdg-data',
      KEEP_ME: 'yes'
    })
    expect(authEnv?.XDG_DATA_HOME).toBe(isoCtxA.xdgDataHome)
    expect(authEnv?.XDG_CONFIG_HOME).toBe(isoCtxA.xdgConfigHome)
    expect(authEnv?.xdg_data_home).toBeUndefined()
    expect(authEnv?.opencode_data_dir).toBeUndefined()
    expect(authEnv?.OpenCode_Config).toBeUndefined()
    expect(authEnv?.OPENCODE_CONFIG_CONTENT).toBeUndefined()
    expect(authEnv?.anthropic_api_key).toBeUndefined()
    expect(authEnv?.OpenAI_Api_Key).toBeUndefined()
    expect(authEnv?.KEEP_ME).toBe('yes')
    expect(buildOpenCodeAuthEnv(stdCtx)).toBeUndefined()

    // Seed identical provider 'custom_p' in both isoCtxA and isoCtxB DBs
    const seedCred = (ctx: ProjectIsolationContext, key: string) => {
      const db = createOpenCodeTestDb(getOpenCodeDbPath(ctx))
      db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?)').run(
        'cred-1',
        'custom_p',
        'Custom',
        JSON.stringify({ type: 'key', key }),
        1,
        1000
      )
      db.close()
    }
    seedCred(isoCtxA, 'sk-aaaa-1111')
    seedCred(isoCtxB, 'sk-bbbb-2222')

    // Config key providers in isolated A vs host
    const hostXdgConfig = makeTempDir('oc-host-cfg-')
    mkdirSync(join(hostXdgConfig, 'opencode'), { recursive: true })
    writeFileSync(
      join(hostXdgConfig, 'opencode', 'opencode.json'),
      JSON.stringify({ provider: { host_only: { options: { apiKey: 'sk-host' } } } })
    )
    mkdirSync(join(isoCtxA.xdgConfigHome, 'opencode'), { recursive: true })
    writeFileSync(
      join(isoCtxA.xdgConfigHome, 'opencode', 'opencode.json'),
      JSON.stringify({ provider: { iso_only: { options: { apiKey: 'sk-iso' } } } })
    )
    expect(configKeyProviders({ XDG_CONFIG_HOME: hostXdgConfig }, isoCtxA)).toEqual(['iso_only'])
    expect(configKeyProviders({ XDG_CONFIG_HOME: hostXdgConfig }, stdCtx)).toEqual(['host_only'])

    const prevPath = process.env.PATH
    const prevAnt = process.env.ANTHROPIC_API_KEY
    const prevOcData = process.env.OPENCODE_DATA_DIR
    process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ''}`
    process.env.ANTHROPIC_API_KEY = 'sk-host-leak'
    process.env.OPENCODE_DATA_DIR = makeTempDir('oc-host-leak-data-')

    try {
      // In scope A, `auth list` does NOT recognize 'custom_p' -> orphan in A
      hoisted.execFileMock.mockImplementationOnce(
        (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
          cb(null, '[]', '')
          return {}
        }
      )
      const orphansA = await refreshOrphanIntegrations(isoCtxA)
      expect(orphansA.has('custom_p')).toBe(true)

      // Verify execFile received isolated env with host vars stripped and --standalone
      const callA = hoisted.execFileMock.mock.calls[0]
      expect(callA[1]).toEqual(['auth', 'list', '--format', 'json', '--standalone'])
      const callAEnv = (callA[2] as { env: NodeJS.ProcessEnv }).env
      expect(callAEnv.XDG_DATA_HOME).toBe(isoCtxA.xdgDataHome)
      expect(callAEnv.ANTHROPIC_API_KEY).toBeUndefined()
      expect(callAEnv.OPENCODE_DATA_DIR).toBeUndefined()

      // In scope B, `auth list` DOES recognize 'custom_p' -> NOT an orphan in B
      hoisted.execFileMock.mockImplementationOnce(
        (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
          cb(null, JSON.stringify([{ id: 'custom_p' }]), '')
          return {}
        }
      )
      const orphansB = await refreshOrphanIntegrations(isoCtxB)
      expect(orphansB.has('custom_p')).toBe(false)

      // Cached lookups stay strictly scoped: A sees no active creds, B sees its active cred
      expect(await openCodeTool.isLoggedIn!(isoCtxA)).toBe(false)
      expect(await openCodeTool.getLoginIdentifier!(isoCtxA)).toBeNull()
      expect(await openCodeTool.isLoggedIn!(isoCtxB)).toBe(true)
      expect(await openCodeTool.getLoginIdentifier!(isoCtxB)).toContain('2222')
      expect(readOpenCodeCredentials(isoCtxB)).toHaveLength(1)

      // clearCredentials in scope B calls `auth logout` with isolated env
      hoisted.execFileMock.mockClear()
      hoisted.execFileMock.mockImplementation(
        (_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
          if (args[0] === 'auth' && args[1] === 'list') cb(null, JSON.stringify([{ id: 'custom_p' }]), '')
          else cb(null, '', '')
          return {}
        }
      )
      await openCodeTool.clearCredentials!(isoCtxB)
      const logoutCall = hoisted.execFileMock.mock.calls.find(
        (c) => Array.isArray(c[1]) && c[1][0] === 'auth' && c[1][1] === 'logout'
      )
      expect(logoutCall).toBeDefined()
      expect((logoutCall![2] as { env: NodeJS.ProcessEnv }).env.XDG_DATA_HOME).toBe(isoCtxB.xdgDataHome)
      expect((logoutCall![2] as { env: NodeJS.ProcessEnv }).env.ANTHROPIC_API_KEY).toBeUndefined()
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
      if (prevAnt === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = prevAnt
      if (prevOcData === undefined) delete process.env.OPENCODE_DATA_DIR
      else process.env.OPENCODE_DATA_DIR = prevOcData
    }
  })
})

describe('Cursor Agent isolation', () => {
  it('declares supportsIsolation, sets CURSOR_CONFIG_DIR/CURSOR_DATA_DIR, strips auth/WCM env vars case-insensitively, and isolates skillDirs.global', () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('cursor-env-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('cursor-env-std-')

    expect(cursorAgentTool.supportsIsolation).toBe(true)
    const expectedCursorDir = join(isoCtx.homeDir, '.cursor')
    const isoOverrides = cursorAgentTool.getIsolationEnvOverrides?.(isoCtx)
    expect(isoOverrides?.CURSOR_CONFIG_DIR).toBe(expectedCursorDir)
    expect(isoOverrides?.CURSOR_DATA_DIR).toBe(expectedCursorDir)
    for (const key of CURSOR_ISOLATION_UNSET_AUTH_ENV) {
      expect(Object.prototype.hasOwnProperty.call(isoOverrides, key)).toBe(true)
      expect(isoOverrides?.[key]).toBeUndefined()
    }
    expect(cursorAgentTool.getIsolationEnvOverrides?.(stdCtx)).toEqual({})

    // skillDirs.global
    expect(cursorAgentTool.skillDirs?.global?.(hoisted.fakeHostHome, isoCtx)).toEqual([
      join(expectedCursorDir, 'skills')
    ])
    expect(cursorAgentTool.skillDirs?.global?.(hoisted.fakeHostHome, stdCtx)).toEqual([
      join(hoisted.fakeHostHome, '.cursor', 'skills')
    ])

    // Populated host env with mixed-case variants: isolated PTY + headless strip them; Standard preserves them
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      cursor_auth_token: 'tok-host',
      Cursor_Api_Key: 'key-host',
      CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER: '1',
      cursor_config_dir: '/host/.cursor',
      UNRELATED_VAR: 'keep'
    }
    const isoPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-cursor-iso',
      isoProj,
      undefined,
      undefined,
      undefined,
      isoCtx,
      isoOverrides
    )
    expect(isoPtyEnv.CURSOR_CONFIG_DIR).toBe(expectedCursorDir)
    expect(isoPtyEnv.CURSOR_DATA_DIR).toBe(expectedCursorDir)
    expect(isoPtyEnv.cursor_config_dir).toBeUndefined()
    expect(isoPtyEnv.cursor_auth_token).toBeUndefined()
    expect(isoPtyEnv.Cursor_Api_Key).toBeUndefined()
    expect(isoPtyEnv.CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER).toBeUndefined()
    expect(isoPtyEnv.UNRELATED_VAR).toBe('keep')

    const stdPtyEnv = buildPtyLaunchEnv(
      hostEnv,
      'tab-cursor-std',
      stdProj,
      undefined,
      undefined,
      undefined,
      stdCtx,
      cursorAgentTool.getIsolationEnvOverrides?.(stdCtx)
    )
    expect(stdPtyEnv.cursor_auth_token).toBe('tok-host')
    expect(stdPtyEnv.CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER).toBe('1')

    // Headless strips them too
    const captured: HeadlessRunOptions[] = []
    const wrappedCursor: CliTool = {
      ...cursorAgentTool,
      headless: {
        run: (opts) => {
          captured.push(opts)
          return {
            result: Promise.resolve({
              ok: true,
              sessionId: 'c1',
              structured: null,
              finalText: 'ok',
              costUsd: null,
              warnings: [],
              error: null
            }),
            cancel: async () => {}
          }
        }
      }
    }
    startHeadless(wrappedCursor, {
      cwd: isoProj,
      runDir: isoProj,
      prompt: 'hi',
      permissions: 'read-only',
      label: 'cursor-iso-env',
      isolation: isoCtx,
      env: hostEnv
    })
    expect(captured).toHaveLength(1)
    expect(captured[0].env.CURSOR_CONFIG_DIR).toBe(expectedCursorDir)
    expect(captured[0].env.CURSOR_DATA_DIR).toBe(expectedCursorDir)
    expect(captured[0].env.cursor_auth_token).toBeUndefined()
    expect(captured[0].env.Cursor_Api_Key).toBeUndefined()
    expect(captured[0].env.CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER).toBeUndefined()
  })

  it('resolves platform-specific auth, state, root, and cli-config paths and isolates credential methods', async () => {
    // Cross-platform path layout verification (win32 vs linux)
    const winCtx = resolveProjectIsolationContext('E:\\Proj\\Iso', {
      isolated: true,
      platform: 'win32',
      userDir: 'E:\\Proj\\Iso\\.aide\\users\\u1'
    })
    expect(getCursorRootDir(winCtx, 'win32')).toBe(win32.join(winCtx.appDataDir, 'Cursor'))
    expect(getCursorAuthPath(winCtx, 'win32')).toBe(win32.join(winCtx.appDataDir, 'Cursor', 'auth.json'))
    expect(getCursorStateDbPath(winCtx, 'win32')).toBe(
      win32.join(winCtx.appDataDir, 'Cursor', 'User', 'globalStorage', 'state.vscdb')
    )
    expect(getCursorCliConfigPath(winCtx, 'win32')).toBe(win32.join(winCtx.homeDir, '.cursor', 'cli-config.json'))

    const linuxCtx = resolveProjectIsolationContext('/proj/iso', {
      isolated: true,
      platform: 'linux',
      userDir: '/proj/iso/.aide/users/u1'
    })
    expect(getCursorRootDir(linuxCtx, 'linux')).toBe(posix.join(linuxCtx.xdgConfigHome, 'Cursor'))
    expect(getCursorAuthPath(linuxCtx, 'linux')).toBe(posix.join(linuxCtx.xdgConfigHome, 'cursor', 'auth.json'))
    expect(getCursorStateDbPath(linuxCtx, 'linux')).toBe(
      posix.join(linuxCtx.xdgConfigHome, 'Cursor', 'User', 'globalStorage', 'state.vscdb')
    )
    expect(getCursorCliConfigPath(linuxCtx, 'linux')).toBe(posix.join(linuxCtx.homeDir, '.cursor', 'cli-config.json'))

    // Live credential operations on current platform
    const { ctx: isoCtx } = makeIsolatedProject('cursor-cred-iso-')
    const { ctx: stdCtx } = makeStandardProject('cursor-cred-std-')

    const hostAppData = makeTempDir('cursor-host-appdata-')
    const hostXdgConfig = makeTempDir('cursor-host-xdg-')
    const prevAppData = process.env.APPDATA
    const prevXdgConfig = process.env.XDG_CONFIG_HOME
    process.env.APPDATA = hostAppData
    process.env.XDG_CONFIG_HOME = hostXdgConfig

    try {
      // Seed host credentials
      const hostAuthPath = getCursorAuthPath(stdCtx)
      mkdirSync(dirname(hostAuthPath), { recursive: true })
      writeFileSync(hostAuthPath, JSON.stringify({ accessToken: 'host-acc', refreshToken: 'host-ref' }))
      const hostCliCfgPath = getCursorCliConfigPath(stdCtx)
      mkdirSync(dirname(hostCliCfgPath), { recursive: true })
      writeFileSync(hostCliCfgPath, JSON.stringify({ authInfo: { email: 'host@cursor.test' } }))

      // Isolated project starts logged out
      expect(await cursorAgentTool.isLoggedIn!(isoCtx)).toBe(false)
      expect(await cursorAgentTool.getLoginIdentifier!(isoCtx)).toBeNull()
      expect(await cursorAgentTool.exportCredentials!(isoCtx)).toBeNull()

      // Import into isolated project writes isolated auth.json + cli-config.json without touching host
      await cursorAgentTool.importCredentials!(
        { email: 'iso@cursor.test', accessToken: 'iso-acc', refreshToken: 'iso-ref' },
        isoCtx
      )
      expect(existsSync(getCursorAuthPath(isoCtx))).toBe(true)
      expect(existsSync(getCursorCliConfigPath(isoCtx))).toBe(true)
      expect(await cursorAgentTool.isLoggedIn!(isoCtx)).toBe(true)
      expect(await cursorAgentTool.getLoginIdentifier!(isoCtx)).toBe('iso@cursor.test')
      const exported = await cursorAgentTool.exportCredentials!(isoCtx)
      expect(exported?.accessToken).toBe('iso-acc')
      expect(exported?.refreshToken).toBe('iso-ref')
      expect(exported?.email).toBe('iso@cursor.test')

      // Host credentials untouched
      expect(await cursorAgentTool.getLoginIdentifier!(stdCtx)).toBe('host@cursor.test')

      // Clearing isolated credentials logs out isolated project without touching host
      await cursorAgentTool.clearCredentials!(isoCtx)
      expect(await cursorAgentTool.isLoggedIn!(isoCtx)).toBe(false)
      expect(await cursorAgentTool.getLoginIdentifier!(isoCtx)).toBeNull()
      expect(await cursorAgentTool.exportCredentials!(isoCtx)).toBeNull()
      expect(await cursorAgentTool.isLoggedIn!(stdCtx)).toBe(true)
      expect(await cursorAgentTool.getLoginIdentifier!(stdCtx)).toBe('host@cursor.test')
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA
      else process.env.APPDATA = prevAppData
      if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdgConfig
    }
  })

  it('isolates transcripts, chats store.db, scoped sessionDbPathCache, and watchers without host collisions', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('cursor-sess-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('cursor-sess-std-')

    // 1. Transcripts path isolation + decoy in host ~/.cursor/projects ignored when isolated
    const isoTranscriptPath = cursorAgentTool.getSessionFilePath!(isoProj, 'sess-1', isoCtx)!
    const hostDecoyTranscriptPath = cursorAgentTool.getSessionFilePath!(isoProj, 'sess-1', {
      ...isoCtx,
      isolated: false
    })!
    expect(isoTranscriptPath.startsWith(join(isoCtx.homeDir, '.cursor', 'projects'))).toBe(true)
    expect(hostDecoyTranscriptPath.startsWith(join(hoisted.fakeHostHome, '.cursor', 'projects'))).toBe(true)

    mkdirSync(dirname(hostDecoyTranscriptPath), { recursive: true })
    writeFileSync(
      hostDecoyTranscriptPath,
      JSON.stringify({ role: 'user', message: { content: 'Host transcript decoy' } }) + '\n',
      'utf-8'
    )
    expect(await cursorAgentTool.scanSessions(isoProj, isoCtx)).toEqual([])

    // Start isolated session watcher before transcriptsDir exists
    let resolveWatched!: (id: string) => void
    const watchedPromise = new Promise<string>((resolve) => {
      resolveWatched = resolve
    })
    const unsubWatch = cursorAgentTool.watchForNewSessions(
      isoProj,
      (session) => resolveWatched(session.sessionId),
      isoCtx
    )
    activeCleanups.push(unsubWatch)

    mkdirSync(dirname(isoTranscriptPath), { recursive: true })
    writeFileSync(
      isoTranscriptPath,
      [
        JSON.stringify({ role: 'user', message: { content: 'Isolated Cursor prompt' } }),
        JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'Isolated Cursor answer' }] } })
      ].join('\n') + '\n',
      'utf-8'
    )

    expect(
      await Promise.race([
        watchedPromise,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Cursor watcher timed out')), 3000))
      ])
    ).toBe('sess-1')

    expect((await cursorAgentTool.scanSessions(isoProj, isoCtx)).map((s) => s.sessionId)).toEqual(['sess-1'])
    expect(await cursorAgentTool.getSessionPreview!(isoProj, 'sess-1', isoCtx)).toEqual([
      { role: 'user', text: 'Isolated Cursor prompt' },
      { role: 'assistant', text: 'Isolated Cursor answer' }
    ])

    // 2. Scoped chats store.db cache: SAME sessionId in host and isolated chats roots must NOT collide!
    const sharedSessionId = 'shared-chat-id'
    const hostStorePath = join(getCursorChatsRoot(stdCtx), 'ws-hash-host', sharedSessionId, 'store.db')
    const isoStorePath = join(getCursorChatsRoot(isoCtx), 'ws-hash-iso', sharedSessionId, 'store.db')

    createCursorStoreTestDb(hostStorePath, [
      { role: 'user', content: 'Host store message' }
    ])
    createCursorStoreTestDb(isoStorePath, [
      { role: 'user', content: 'Isolated store message' }
    ])

    // Populate cache for Standard first, then resolve Isolated (and vice versa)
    expect(locateSessionStoreDbPath(sharedSessionId, stdCtx)).toBe(hostStorePath)
    expect(locateSessionStoreDbPath(sharedSessionId, isoCtx)).toBe(isoStorePath)

    expect(readCursorStoreHistory(sharedSessionId, stdCtx)).toEqual([
      { role: 'user', blocks: [{ type: 'text', text: 'Host store message' }] }
    ])
    expect(readCursorStoreHistory(sharedSessionId, isoCtx)).toEqual([
      { role: 'user', blocks: [{ type: 'text', text: 'Isolated store message' }] }
    ])

    expect(await cursorAgentTool.getSessionHistory!(stdProj, sharedSessionId, stdCtx)).toEqual([
      { role: 'user', blocks: [{ type: 'text', text: 'Host store message' }] }
    ])
    expect(await cursorAgentTool.getSessionHistory!(isoProj, sharedSessionId, isoCtx)).toEqual([
      { role: 'user', blocks: [{ type: 'text', text: 'Isolated store message' }] }
    ])

    // 3. Standard watcher regression: pre-existing session created before 500ms poll is seeded, not emitted; subsequent one IS emitted
    const stdTranscriptBefore = cursorAgentTool.getSessionFilePath!(stdProj, 'std-before', stdCtx)!
    const stdTranscriptAfter = cursorAgentTool.getSessionFilePath!(stdProj, 'std-after', stdCtx)!
    const stdEmitted: string[] = []
    let resolveStdAfter!: (id: string) => void
    const stdAfterPromise = new Promise<string>((resolve) => {
      resolveStdAfter = resolve
    })
    const unsubStd = cursorAgentTool.watchForNewSessions(
      stdProj,
      (s) => {
        stdEmitted.push(s.sessionId)
        if (s.sessionId === 'std-after') resolveStdAfter(s.sessionId)
      },
      stdCtx
    )
    activeCleanups.push(unsubStd)

    mkdirSync(dirname(stdTranscriptBefore), { recursive: true })
    writeFileSync(
      stdTranscriptBefore,
      JSON.stringify({ role: 'user', message: { content: 'Before detect' } }) + '\n',
      'utf-8'
    )
    await new Promise((r) => setTimeout(r, 700))
    expect(stdEmitted).toEqual([])

    mkdirSync(dirname(stdTranscriptAfter), { recursive: true })
    writeFileSync(
      stdTranscriptAfter,
      JSON.stringify({ role: 'user', message: { content: 'After detect' } }) + '\n',
      'utf-8'
    )
    expect(
      await Promise.race([
        stdAfterPromise,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Cursor Standard watcher timed out')), 3000))
      ])
    ).toBe('std-after')
    expect(stdEmitted).toEqual(['std-after'])
  })
})
