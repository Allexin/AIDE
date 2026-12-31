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
  const appConfigOverrides: { defaultToolId?: string | null } = {}

  return {
    root,
    fakeHostHome,
    fakeUserData,
    toolConfigState,
    execFileMock,
    appConfigOverrides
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

vi.mock('../../config/appState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/appState')>()
  return {
    ...actual,
    getDefaultToolId: () =>
      hoisted.appConfigOverrides.defaultToolId !== undefined
        ? hoisted.appConfigOverrides.defaultToolId
        : actual.getDefaultToolId()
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

import type { BrowserWindow } from 'electron'
import * as nodePty from 'node-pty'
import {
  ensureIsolationDirectories,
  resolveProjectIsolationContext,
  writeProjectIsolationFlag,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { PtyManager, buildPtyLaunchEnv } from '../ptyManager'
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
import {
  DEVIN_ISOLATION_UNSET_ENV,
  buildDevinAuthStatusEnv,
  buildDevinIsolationEnvOverrides,
  devinTool,
  getDevinCredentialsPath,
  getDevinTrustedWorkspacesPath
} from './devin'
import { getDevinUserConfigPath, writeTabHookConfig } from './devinHooks'
import {
  getDevinCliDir,
  getDevinDataDir,
  getDevinDbPath,
  getDevinTranscriptPath
} from './devinScanner'
import {
  ANTIGRAVITY_ISOLATION_UNSET_ENV,
  antigravityTool,
  buildAntigravityIsolationEnvOverrides
} from './antigravity'
import {
  getAntigravityDataDir,
  getAntigravityDbPath,
  getAntigravityTranscriptPath
} from './antigravityScanner'
import {
  getCachedAntigravityEmail,
  recordAntigravityEmail
} from './antigravityUsage'
import { disposeCache, flush } from './sessionMetaCache'
import type { CliTool, HistoryEntry, LaunchContext, LaunchMcpServer } from './types'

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
  hoisted.appConfigOverrides.defaultToolId = undefined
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

function createDevinTestDb(dbPath: string): NodeSqliteDb {
  mkdirSync(dirname(dbPath), { recursive: true })
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3') as new (p: string) => NodeSqliteDb
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      working_directory TEXT,
      title TEXT,
      last_activity_at INTEGER,
      hidden INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS message_nodes (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      node_id INTEGER,
      parent_node_id INTEGER,
      chat_message TEXT
    );
    CREATE TABLE IF NOT EXISTS prompt_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      content TEXT,
      is_shell INTEGER DEFAULT 0
    );
  `)
  return db
}

function createAntigravityTestDb(dbPath: string): NodeSqliteDb {
  mkdirSync(dirname(dbPath), { recursive: true })
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3') as new (p: string) => NodeSqliteDb
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT DEFAULT '',
      nesting_depth INTEGER DEFAULT 0
    );
  `)
  return db
}

function toFileUri(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`
}

describe('Devin isolation', () => {
  it('declares supportsIsolation, strips inherited DEVIN_* env vars case-insensitively in PTY/headless/auth-status, and isolates skillDirs.global', () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('devin-env-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('devin-env-std-')

    expect(devinTool.supportsIsolation).toBe(true)
    expect(devinTool.getIsolationEnvOverrides?.(stdCtx)).toEqual({})

    const prevCustom = process.env.devin_custom_override
    const prevApiKey = process.env.Devin_Api_Key
    process.env.devin_custom_override = 'custom-host-val'
    process.env.Devin_Api_Key = 'host-devin-key'
    try {
      const isoOverrides = devinTool.getIsolationEnvOverrides?.(isoCtx)
      for (const key of DEVIN_ISOLATION_UNSET_ENV) {
        expect(Object.prototype.hasOwnProperty.call(isoOverrides, key)).toBe(true)
        expect(isoOverrides?.[key]).toBeUndefined()
      }
      expect(Object.prototype.hasOwnProperty.call(isoOverrides, 'devin_custom_override')).toBe(true)
      expect(isoOverrides?.devin_custom_override).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(isoOverrides, 'Devin_Api_Key')).toBe(true)
      expect(isoOverrides?.Devin_Api_Key).toBeUndefined()

      // Populated host env with mixed-case Devin keys: isolated PTY + headless strip them; Standard preserves them
      const hostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        devin_api_key: 'sk-devin-host',
        Devin_Config_Home: '/host/devin-cfg',
        DEVIN_SESSIONS_DIR: '/host/devin-sessions',
        DEVIN_WORKER_CACHE_DIR: '/host/devin-worker',
        DEVIN_REMOTE_STATE_DIR: '/host/devin-remote',
        devin_custom_override: 'custom-host-val',
        UNRELATED_VAR: 'keep'
      }

      const isoPtyEnv = buildPtyLaunchEnv(
        hostEnv,
        'tab-devin-iso',
        isoProj,
        undefined,
        undefined,
        undefined,
        isoCtx,
        isoOverrides
      )
      expect(isoPtyEnv.devin_api_key).toBeUndefined()
      expect(isoPtyEnv.Devin_Config_Home).toBeUndefined()
      expect(isoPtyEnv.DEVIN_SESSIONS_DIR).toBeUndefined()
      expect(isoPtyEnv.DEVIN_WORKER_CACHE_DIR).toBeUndefined()
      expect(isoPtyEnv.DEVIN_REMOTE_STATE_DIR).toBeUndefined()
      expect(isoPtyEnv.devin_custom_override).toBeUndefined()
      expect(isoPtyEnv.UNRELATED_VAR).toBe('keep')

      const stdPtyEnv = buildPtyLaunchEnv(
        hostEnv,
        'tab-devin-std',
        stdProj,
        undefined,
        undefined,
        undefined,
        stdCtx,
        devinTool.getIsolationEnvOverrides?.(stdCtx)
      )
      expect(stdPtyEnv.devin_api_key).toBe('sk-devin-host')
      expect(stdPtyEnv.DEVIN_SESSIONS_DIR).toBe('/host/devin-sessions')

      // Headless strips them too
      const captured: HeadlessRunOptions[] = []
      const wrappedDevin: CliTool = {
        ...devinTool,
        headless: {
          run: (opts) => {
            captured.push(opts)
            return {
              result: Promise.resolve({
                ok: true,
                sessionId: 'd1',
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
      startHeadless(wrappedDevin, {
        cwd: isoProj,
        runDir: isoProj,
        prompt: 'hi',
        permissions: 'read-only',
        label: 'devin-iso-env',
        isolation: isoCtx,
        env: hostEnv
      })
      expect(captured).toHaveLength(1)
      expect(captured[0].env.devin_api_key).toBeUndefined()
      expect(captured[0].env.Devin_Config_Home).toBeUndefined()
      expect(captured[0].env.DEVIN_SESSIONS_DIR).toBeUndefined()
      expect(captured[0].env.devin_custom_override).toBeUndefined()
      expect(captured[0].env.HOME).toBe(isoCtx.homeDir)

      // buildDevinAuthStatusEnv strips mixed-case DEVIN_* and applies base isolation env; Standard returns undefined
      const authStatusEnv = buildDevinAuthStatusEnv(isoCtx, {
        ...hostEnv,
        appdata: '/host/appdata',
        xdg_data_home: '/host/xdg-data'
      })
      expect(authStatusEnv?.APPDATA).toBe(isoCtx.appDataDir)
      expect(authStatusEnv?.XDG_DATA_HOME).toBe(isoCtx.xdgDataHome)
      expect(authStatusEnv?.appdata).toBeUndefined()
      expect(authStatusEnv?.xdg_data_home).toBeUndefined()
      expect(authStatusEnv?.devin_api_key).toBeUndefined()
      expect(authStatusEnv?.DEVIN_REMOTE_STATE_DIR).toBeUndefined()
      expect(authStatusEnv?.devin_custom_override).toBeUndefined()
      expect(buildDevinAuthStatusEnv(stdCtx)).toBeUndefined()
      expect(buildDevinIsolationEnvOverrides(stdCtx, hostEnv)).toEqual({})
    } finally {
      if (prevCustom === undefined) delete process.env.devin_custom_override
      else process.env.devin_custom_override = prevCustom
      if (prevApiKey === undefined) delete process.env.Devin_Api_Key
      else process.env.Devin_Api_Key = prevApiKey
    }

    // skillDirs.global ignores host XDG_CONFIG_HOME when isolated, honors it when Standard
    const prevXdg = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = makeTempDir('devin-host-xdg-')
    try {
      expect(devinTool.skillDirs?.global?.(hoisted.fakeHostHome, isoCtx)).toEqual([
        join(isoCtx.xdgConfigHome, 'devin', 'skills'),
        join(isoCtx.homeDir, '.devin', 'skills')
      ])
      expect(devinTool.skillDirs?.global?.(hoisted.fakeHostHome, stdCtx)).toEqual([
        join(process.env.XDG_CONFIG_HOME, 'devin', 'skills'),
        join(hoisted.fakeHostHome, '.devin', 'skills')
      ])
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdg
    }
  })

  it('resolves platform-specific data/config/cred/trust paths and always passes --config with read_config_from disabled when isolated', async () => {
    // Cross-platform layout verification (win32 vs linux)
    const winCtx = resolveProjectIsolationContext('E:\\Proj\\DevinIso', {
      isolated: true,
      platform: 'win32',
      userDir: 'E:\\Proj\\DevinIso\\.aide\\users\\u1'
    })
    expect(getDevinDataDir(winCtx, 'win32')).toBe(win32.join(winCtx.appDataDir, 'devin'))
    expect(getDevinCliDir(winCtx, 'win32')).toBe(win32.join(winCtx.appDataDir, 'devin', 'cli'))
    expect(getDevinDbPath(winCtx, 'win32')).toBe(win32.join(winCtx.appDataDir, 'devin', 'cli', 'sessions.db'))
    expect(getDevinTranscriptPath('s1', winCtx, 'win32')).toBe(
      win32.join(winCtx.appDataDir, 'devin', 'cli', 'transcripts', 's1.json')
    )
    expect(getDevinCredentialsPath(winCtx, 'win32')).toBe(win32.join(winCtx.appDataDir, 'devin', 'credentials.toml'))
    expect(getDevinTrustedWorkspacesPath(winCtx, 'win32')).toBe(
      win32.join(winCtx.appDataDir, 'devin', 'cli', 'trusted_workspaces.json')
    )
    expect(getDevinUserConfigPath(winCtx, 'win32')).toBe(win32.join(winCtx.appDataDir, 'devin', 'config.json'))

    const linuxCtx = resolveProjectIsolationContext('/proj/devin-iso', {
      isolated: true,
      platform: 'linux',
      userDir: '/proj/devin-iso/.aide/users/u1'
    })
    expect(getDevinDataDir(linuxCtx, 'linux')).toBe(posix.join(linuxCtx.xdgDataHome, 'devin'))
    expect(getDevinCliDir(linuxCtx, 'linux')).toBe(posix.join(linuxCtx.xdgDataHome, 'devin', 'cli'))
    expect(getDevinDbPath(linuxCtx, 'linux')).toBe(posix.join(linuxCtx.xdgDataHome, 'devin', 'cli', 'sessions.db'))
    expect(getDevinTranscriptPath('s1', linuxCtx, 'linux')).toBe(
      posix.join(linuxCtx.xdgDataHome, 'devin', 'cli', 'transcripts', 's1.json')
    )
    expect(getDevinCredentialsPath(linuxCtx, 'linux')).toBe(posix.join(linuxCtx.xdgDataHome, 'devin', 'credentials.toml'))
    expect(getDevinTrustedWorkspacesPath(linuxCtx, 'linux')).toBe(
      posix.join(linuxCtx.xdgDataHome, 'devin', 'cli', 'trusted_workspaces.json')
    )
    expect(getDevinUserConfigPath(linuxCtx, 'linux')).toBe(posix.join(linuxCtx.xdgConfigHome, 'devin', 'config.json'))

    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('devin-cfg-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('devin-cfg-std-')
    const hostAppData = makeTempDir('devin-host-appdata-')
    const hostXdgConfig = makeTempDir('devin-host-xdg-cfg-')
    const hostXdgData = makeTempDir('devin-host-xdg-data-')
    const prevAppData = process.env.APPDATA
    const prevXdgConfig = process.env.XDG_CONFIG_HOME
    const prevXdgData = process.env.XDG_DATA_HOME
    process.env.APPDATA = hostAppData
    process.env.XDG_CONFIG_HOME = hostXdgConfig
    process.env.XDG_DATA_HOME = hostXdgData

    try {
      // Seed host config.json with host-only settings and claude/cursor enabled
      const hostUserCfg = getDevinUserConfigPath(stdCtx)
      mkdirSync(dirname(hostUserCfg), { recursive: true })
      writeFileSync(
        hostUserCfg,
        JSON.stringify({ theme: 'host-theme', read_config_from: { claude: true, cursor: true } }),
        'utf-8'
      )

      // Seed isolated config.json with isolated setting + claude/cursor=true (must be overridden to false)
      const isoUserCfg = getDevinUserConfigPath(isoCtx)
      mkdirSync(dirname(isoUserCfg), { recursive: true })
      writeFileSync(
        isoUserCfg,
        JSON.stringify({ theme: 'iso-theme', read_config_from: { claude: true, cursor: true } }),
        'utf-8'
      )

      // Standard prepareLaunch with hook: null emits no --config
      expect(
        devinTool.prepareLaunch!({
          tabId: 'tab-std-nohook',
          projectPath: stdProj,
          hook: null,
          mcpServers: [],
          isolation: stdCtx
        })
      ).toEqual({})

      // Isolated prepareLaunch with hook: null STILL emits --config with read_config_from: { claude: false, cursor: false }
      const isoNoHook = devinTool.prepareLaunch!({
        tabId: 'tab-iso-nohook',
        projectPath: isoProj,
        hook: null,
        mcpServers: [],
        isolation: isoCtx
      })
      activeCleanups.push(() => devinTool.deregisterTab!('tab-iso-nohook'))
      expect(isoNoHook.args).toContain(' --config ')
      const noHookCfgPath = join(isoCtx.hooksDir, 'devin-tab-iso-nohook.json')
      expect(existsSync(noHookCfgPath)).toBe(true)
      const noHookCfg = JSON.parse(readFileSync(noHookCfgPath, 'utf-8')) as Record<string, unknown>
      expect(noHookCfg.theme).toBe('iso-theme')
      expect(noHookCfg.read_config_from).toEqual({ claude: false, cursor: false })
      expect(noHookCfg.hooks).toBeUndefined()

      // Isolated prepareLaunch with hook merges hooks AND forces read_config_from: { claude: false, cursor: false }
      const isoWithHook = devinTool.prepareLaunch!({
        tabId: 'tab-iso-hook',
        projectPath: isoProj,
        hook: { port: 43210, token: 'tok-1' },
        mcpServers: [],
        isolation: isoCtx
      })
      activeCleanups.push(() => devinTool.deregisterTab!('tab-iso-hook'))
      expect(isoWithHook.args).toContain(' --config ')
      const withHookCfgPath = join(isoCtx.hooksDir, 'devin-tab-iso-hook.json')
      const withHookCfg = JSON.parse(readFileSync(withHookCfgPath, 'utf-8')) as {
        theme?: string
        read_config_from?: Record<string, boolean>
        hooks?: Record<string, unknown[]>
      }
      expect(withHookCfg.theme).toBe('iso-theme')
      expect(withHookCfg.read_config_from).toEqual({ claude: false, cursor: false })
      expect(withHookCfg.hooks?.SessionStart).toHaveLength(1)
      expect(withHookCfg.hooks?.Stop).toHaveLength(1)

      // writeTabHookConfig with hook: null returns null for Standard
      expect(writeTabHookConfig('tab-std-direct', null, stdCtx)).toBeNull()

      // prepareProject writes trusted_workspaces.json inside isolated dir without touching host
      await devinTool.prepareProject!(isoProj, isoCtx)
      expect(existsSync(getDevinTrustedWorkspacesPath(isoCtx))).toBe(true)
      expect(existsSync(getDevinTrustedWorkspacesPath(stdCtx))).toBe(false)

      await devinTool.prepareProject!(stdProj, stdCtx)
      expect(existsSync(getDevinTrustedWorkspacesPath(stdCtx))).toBe(true)
      const hostTrusted = JSON.parse(readFileSync(getDevinTrustedWorkspacesPath(stdCtx), 'utf-8')) as {
        trusted_paths: string[]
      }
      expect(hostTrusted.trusted_paths.some((p) => p.includes('devin-cfg-iso-'))).toBe(false)

      // Aborts isolated launch (both devinTool.prepareLaunch and PtyManager) if writing isolated config fails;
      // preserves Standard fallback behavior when config writing fails in Standard mode.
      const { projectPath: failIsoProj, ctx: failIsoCtx } = makeIsolatedProject('devin-cfg-fail-iso-')
      rmSync(failIsoCtx.hooksDir, { recursive: true, force: true })
      writeFileSync(failIsoCtx.hooksDir, 'not-a-directory', 'utf-8')

      expect(() =>
        devinTool.prepareLaunch!({
          tabId: 'tab-fail-iso',
          projectPath: failIsoProj,
          hook: null,
          mcpServers: [],
          isolation: failIsoCtx
        })
      ).toThrow(/Cannot launch Devin in Isolated mode/)

      const spawnMock = vi.mocked(nodePty.spawn)
      spawnMock.mockClear()
      const fakeWin = {
        isDestroyed: () => false,
        webContents: { send: vi.fn() }
      } as unknown as BrowserWindow
      const isoMgr = new PtyManager(fakeWin, failIsoProj, {}, false, failIsoCtx)
      await expect(isoMgr.createNewSessionTab('devin', ['devin'])).rejects.toThrow(
        /Cannot launch Devin in Isolated mode/
      )
      await expect(isoMgr.resumeSessionTab('sess-1', 'devin', ['devin'])).rejects.toThrow(
        /Cannot launch Devin in Isolated mode/
      )
      expect(spawnMock).not.toHaveBeenCalled()

      // Standard mode: if writing hook config fails (or prepareLaunch throws), Standard falls back and still spawns
      const stdHooksDir = join(hoisted.fakeUserData, 'aide-hooks')
      rmSync(stdHooksDir, { recursive: true, force: true })
      writeFileSync(stdHooksDir, 'not-a-directory', 'utf-8')
      try {
        expect(
          devinTool.prepareLaunch!({
            tabId: 'tab-fail-std',
            projectPath: stdProj,
            hook: { port: 43210, token: 'tok-std' },
            mcpServers: [],
            isolation: stdCtx
          })
        ).toEqual({})

        const fakePty = {
          pid: 12345,
          write: vi.fn(),
          resize: vi.fn(),
          kill: vi.fn(),
          onData: vi.fn(() => ({ dispose: () => {} })),
          onExit: vi.fn(() => ({ dispose: () => {} }))
        }
        spawnMock.mockReturnValue(fakePty as unknown as nodePty.IPty)
        const stdMgr = new PtyManager(fakeWin, stdProj, {}, true, stdCtx)
        const stdTab = await stdMgr.createNewSessionTab('devin', ['devin'])
        activeCleanups.push(() => stdMgr.disposeAll())
        expect(stdTab.toolId).toBe('devin')
        expect(spawnMock).toHaveBeenCalledTimes(1)
      } finally {
        rmSync(stdHooksDir, { recursive: true, force: true })
      }

      // Session restoration regression: partial Devin config failure in createInitialTabs returns
      // earlier restored PTYs without rejecting or leaking, and dead-session fallback catches
      // isolated Devin launch errors inside the health-check callback and falls back to plain-shell.
      const { projectPath: restoreIsoProj, ctx: restoreIsoCtx } = makeIsolatedProject('devin-restore-iso-')
      const realDevinPrepareLaunch = devinTool.prepareLaunch!.bind(devinTool)
      const devinWithPrepare = devinTool as Required<Pick<CliTool, 'prepareLaunch'>>
      const devinPrepareSpy = vi.spyOn(devinWithPrepare, 'prepareLaunch').mockImplementation((ctx: LaunchContext) =>
        realDevinPrepareLaunch({
          ...ctx,
          // Point only Devin's config write at a file-occupied hooksDir so real writeTabHookConfig fails
          // while codex and plain-shell can still initialize restoreIsoCtx cleanly.
          isolation: ctx.isolation ? { ...ctx.isolation, hooksDir: failIsoCtx.hooksDir } : ctx.isolation
        })
      )
      try {
        const makeMockPty = (pid: number) => {
          const dataHandlers: Array<(chunk: string) => void> = []
          const pty = {
            pid,
            write: vi.fn(),
            resize: vi.fn(),
            kill: vi.fn(),
            onData: vi.fn((cb: (chunk: string) => void) => {
              dataHandlers.push(cb)
              return { dispose: () => {} }
            }),
            onExit: vi.fn(() => ({ dispose: () => {} })),
            emitData: (chunk: string) => {
              for (const cb of dataHandlers) cb(chunk)
            }
          }
          return pty
        }

        const spawnedPtys: Array<ReturnType<typeof makeMockPty>> = []
        spawnMock.mockReset()
        spawnMock.mockImplementation(() => {
          const next = makeMockPty(20000 + spawnedPtys.length)
          spawnedPtys.push(next)
          return next as unknown as nodePty.IPty
        })

        const sendMock = vi.fn()
        const restoreWin = {
          isDestroyed: () => false,
          webContents: { send: sendMock }
        } as unknown as BrowserWindow

        // 1. Partial restore: codex succeeds, Devin fails isolated config write -> returns codex tab without rejecting
        hoisted.appConfigOverrides.defaultToolId = 'devin'
        const restoreMgr = new PtyManager(restoreWin, restoreIsoProj, {}, false, restoreIsoCtx)
        activeCleanups.push(() => restoreMgr.disposeAll())
        const partial = await restoreMgr.createInitialTabs(
          [
            { sessionId: 'codex-s1', title: 'Codex Session', toolId: 'codex' },
            { sessionId: 'devin-s1', title: 'Devin Session', toolId: 'devin' }
          ],
          undefined,
          ['codex', 'devin']
        )
        expect(partial.tabs).toHaveLength(1)
        expect(partial.tabs[0]).toMatchObject({ toolId: 'codex', sessionId: 'codex-s1' })
        expect(partial.activeSessionId).toBe('codex-s1')
        expect(spawnMock).toHaveBeenCalledTimes(1)

        // 2. When that restored codex session turns out dead and defaultTool is isolated Devin (which fails),
        //    the error does NOT escape the health-check callback and falls back cleanly to plain-shell.
        expect(() => spawnedPtys[0].emitData('command not found')).not.toThrow()
        expect(sendMock).toHaveBeenCalledWith('terminal:tab-closed', { tabId: partial.tabs[0].tabId })
        expect(sendMock).toHaveBeenCalledWith(
          'terminal:new-tab',
          expect.objectContaining({ toolId: 'plain-shell', sessionId: null })
        )
        expect(spawnMock).toHaveBeenCalledTimes(2)

        // 3. When ALL selected restore entries fail isolated config write (and defaultTool also fails),
        //    createInitialTabs falls back cleanly to plain-shell with zero orphaned PTYs.
        const allFailMgr = new PtyManager(restoreWin, restoreIsoProj, {}, false, restoreIsoCtx)
        activeCleanups.push(() => allFailMgr.disposeAll())
        const allFail = await allFailMgr.createInitialTabs(
          [{ sessionId: 'devin-only', title: 'Devin Only', toolId: 'devin' }],
          'devin',
          ['devin']
        )
        expect(allFail.tabs).toHaveLength(1)
        expect(allFail.tabs[0].toolId).toBe('plain-shell')
        expect(allFail.activeSessionId).toBeNull()

        // 4. Post-PTY failure rollback: if onSessionAssigned or ensureToolWatcher throws AFTER spawnPty,
        //    the spawned PTY is killed, deregistered, and removed from PtyManager.getTabs() before recovery.
        const postPtyResumePtys: Array<ReturnType<typeof makeMockPty>> = []
        spawnMock.mockReset()
        spawnMock.mockImplementation(() => {
          const next = makeMockPty(30000 + postPtyResumePtys.length)
          postPtyResumePtys.push(next)
          return next as unknown as nodePty.IPty
        })
        const rollbackResumeMgr = new PtyManager(restoreWin, restoreIsoProj, {}, false, restoreIsoCtx)
        activeCleanups.push(() => rollbackResumeMgr.disposeAll())
        rollbackResumeMgr.onSessionAssigned = (_tabId, sid) => {
          if (sid === 'codex-post-pty-fail') throw new Error('post-pty assign boom')
        }
        const rolledBackRestore = await rollbackResumeMgr.createInitialTabs(
          [
            { sessionId: 'codex-ok', title: 'Codex OK', toolId: 'codex' },
            { sessionId: 'codex-post-pty-fail', title: 'Codex Fail', toolId: 'codex' }
          ],
          undefined,
          ['codex']
        )
        expect(rolledBackRestore.tabs).toHaveLength(1)
        expect(rolledBackRestore.tabs[0].sessionId).toBe('codex-ok')
        expect(postPtyResumePtys).toHaveLength(2)
        expect(postPtyResumePtys[0].kill).not.toHaveBeenCalled()
        expect(postPtyResumePtys[1].kill).toHaveBeenCalledTimes(1)
        expect(rollbackResumeMgr.getTabs().map((t) => t.sessionId)).toEqual(['codex-ok'])

        // Post-PTY failure inside ensureToolWatcher during spawnNewSessionTab rolls back the PTY before plain-shell fallback
        const postPtyNewPtys: Array<ReturnType<typeof makeMockPty>> = []
        spawnMock.mockReset()
        spawnMock.mockImplementation(() => {
          const next = makeMockPty(31000 + postPtyNewPtys.length)
          postPtyNewPtys.push(next)
          return next as unknown as nodePty.IPty
        })
        const watchSpy = vi.spyOn(codexTool, 'watchForNewSessions').mockImplementationOnce(() => {
          throw new Error('post-pty watcher boom')
        })
        try {
          const rollbackNewMgr = new PtyManager(restoreWin, restoreIsoProj, {}, false, restoreIsoCtx)
          activeCleanups.push(() => rollbackNewMgr.disposeAll())
          const rolledBackNew = await rollbackNewMgr.createInitialTabs([], 'codex', ['codex'])
          expect(rolledBackNew.tabs).toHaveLength(1)
          expect(rolledBackNew.tabs[0].toolId).toBe('plain-shell')
          expect(postPtyNewPtys).toHaveLength(2)
          expect(postPtyNewPtys[0].kill).toHaveBeenCalledTimes(1)
          expect(postPtyNewPtys[1].kill).not.toHaveBeenCalled()
          expect(rollbackNewMgr.getTabs().map((t) => t.toolId)).toEqual(['plain-shell'])
        } finally {
          watchSpy.mockRestore()
        }

        // 5. Standard projects (both omitted isolation and explicitly false isolation) preserve original error
        //    propagation in createInitialTabs (restore + initial launch) and handleRestoreDeadSessions.
        hoisted.appConfigOverrides.defaultToolId = 'codex'
        for (const mode of ['absent', 'false'] as const) {
          const stdIsoArg = mode === 'absent' ? undefined : stdCtx

          // 5a. Restore launch failure propagates instead of silently skipping
          spawnMock.mockReset()
          spawnMock.mockImplementationOnce(() => {
            throw new Error(`std-restore-boom-${mode}`)
          })
          const stdRestoreMgr = new PtyManager(restoreWin, stdProj, {}, true, stdIsoArg)
          activeCleanups.push(() => stdRestoreMgr.disposeAll())
          await expect(
            stdRestoreMgr.createInitialTabs(
              [{ sessionId: 'codex-std-1', title: 'Codex Std', toolId: 'codex' }],
              undefined,
              ['codex']
            )
          ).rejects.toThrow(`std-restore-boom-${mode}`)

          // 5b. Initial tab launch failure propagates instead of silently opening plain-shell
          spawnMock.mockReset()
          spawnMock.mockImplementationOnce(() => {
            throw new Error(`std-initial-boom-${mode}`)
          })
          const stdInitMgr = new PtyManager(restoreWin, stdProj, {}, true, stdIsoArg)
          activeCleanups.push(() => stdInitMgr.disposeAll())
          await expect(stdInitMgr.createInitialTabs([], 'codex', ['codex'])).rejects.toThrow(
            `std-initial-boom-${mode}`
          )

          // 5c. Dead-session fallback failure propagates instead of silently falling back to plain-shell
          const stdDeadPty = makeMockPty(32000)
          spawnMock.mockReset()
          spawnMock
            .mockImplementationOnce(() => stdDeadPty as unknown as nodePty.IPty)
            .mockImplementationOnce(() => {
              throw new Error(`std-dead-fallback-boom-${mode}`)
            })
          const stdDeadMgr = new PtyManager(restoreWin, stdProj, {}, true, stdIsoArg)
          activeCleanups.push(() => stdDeadMgr.disposeAll())
          await stdDeadMgr.createInitialTabs(
            [{ sessionId: 'codex-std-dead', title: 'Codex Dead', toolId: 'codex' }],
            undefined,
            ['codex']
          )
          expect(() => stdDeadPty.emitData('command not found')).toThrow(`std-dead-fallback-boom-${mode}`)
        }
      } finally {
        devinPrepareSpy.mockRestore()
      }
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA
      else process.env.APPDATA = prevAppData
      if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdgConfig
      if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = prevXdgData
    }
  })

  it('isolates credentials.toml, devin auth status env, and scoped loginIdentifierCache across host and isolated projects', async () => {
    const { ctx: isoCtxA } = makeIsolatedProject('devin-cred-a-')
    const { ctx: isoCtxB } = makeIsolatedProject('devin-cred-b-')
    const { ctx: stdCtx } = makeStandardProject('devin-cred-std-')

    const hostAppData = makeTempDir('devin-cred-host-appdata-')
    const hostXdgData = makeTempDir('devin-cred-host-xdg-')
    const prevAppData = process.env.APPDATA
    const prevXdgData = process.env.XDG_DATA_HOME
    const prevDevinKey = process.env.DEVIN_API_KEY
    process.env.APPDATA = hostAppData
    process.env.XDG_DATA_HOME = hostXdgData
    process.env.DEVIN_API_KEY = 'host-leak-key'

    try {
      // Import distinct credentials for host, project A, and project B
      await devinTool.importCredentials!({ credentialsToml: 'windsurf_api_key = "host-tok"\n' }, stdCtx)
      expect(await devinTool.isLoggedIn!(stdCtx)).toBe(true)
      expect(await devinTool.isLoggedIn!(isoCtxA)).toBe(false)
      expect(await devinTool.getLoginIdentifier!(isoCtxA)).toBeNull()
      expect(await devinTool.exportCredentials!(isoCtxA)).toBeNull()

      await devinTool.importCredentials!({ credentialsToml: 'windsurf_api_key = "iso-a-tok"\n' }, isoCtxA)
      await devinTool.importCredentials!({ credentialsToml: 'windsurf_api_key = "iso-b-tok"\n' }, isoCtxB)

      expect(await devinTool.exportCredentials!(isoCtxA)).toEqual({
        credentialsToml: 'windsurf_api_key = "iso-a-tok"\n'
      })
      expect(await devinTool.exportCredentials!(isoCtxB)).toEqual({
        credentialsToml: 'windsurf_api_key = "iso-b-tok"\n'
      })
      expect(await devinTool.exportCredentials!(stdCtx)).toEqual({
        credentialsToml: 'windsurf_api_key = "host-tok"\n'
      })

      // Mock `devin auth status` to return different emails depending on env
      hoisted.execFileMock.mockImplementation(
        (
          _cmd: string,
          _args: string[],
          opts: { env?: NodeJS.ProcessEnv },
          cb?: (err: Error | null, stdout: string, stderr: string) => void
        ) => {
          if (!opts.env) {
            cb?.(null, 'Email: host@devin.test\n', '')
          } else if (opts.env.HOME === isoCtxA.homeDir) {
            cb?.(null, 'Email: iso-a@devin.test\n', '')
          } else if (opts.env.HOME === isoCtxB.homeDir) {
            cb?.(null, 'Email: iso-b@devin.test\n', '')
          } else {
            cb?.(new Error('unexpected env'), '', '')
          }
          return {}
        }
      )

      // Host, A, and B resolve and cache independently without cross-contamination
      expect(await devinTool.getLoginIdentifier!(stdCtx)).toBe('host@devin.test')
      expect(await devinTool.getLoginIdentifier!(isoCtxA)).toBe('iso-a@devin.test')
      expect(await devinTool.getLoginIdentifier!(isoCtxB)).toBe('iso-b@devin.test')
      expect(hoisted.execFileMock).toHaveBeenCalledTimes(3)

      // Verify isolated auth status calls received isolated env with DEVIN_API_KEY stripped
      const callAOpts = hoisted.execFileMock.mock.calls[1][2] as { env?: NodeJS.ProcessEnv }
      expect(callAOpts.env?.HOME).toBe(isoCtxA.homeDir)
      expect(callAOpts.env?.APPDATA).toBe(isoCtxA.appDataDir)
      expect(callAOpts.env?.DEVIN_API_KEY).toBeUndefined()

      // Subsequent lookups hit per-scope caches (no extra subprocess calls)
      expect(await devinTool.getLoginIdentifier!(stdCtx)).toBe('host@devin.test')
      expect(await devinTool.getLoginIdentifier!(isoCtxA)).toBe('iso-a@devin.test')
      expect(await devinTool.getLoginIdentifier!(isoCtxB)).toBe('iso-b@devin.test')
      expect(hoisted.execFileMock).toHaveBeenCalledTimes(3)

      // Clearing A invalidates A only, leaving B and host intact
      await devinTool.clearCredentials!(isoCtxA)
      expect(await devinTool.isLoggedIn!(isoCtxA)).toBe(false)
      expect(await devinTool.getLoginIdentifier!(isoCtxA)).toBeNull()
      expect(await devinTool.isLoggedIn!(isoCtxB)).toBe(true)
      expect(await devinTool.getLoginIdentifier!(isoCtxB)).toBe('iso-b@devin.test')
      expect(await devinTool.isLoggedIn!(stdCtx)).toBe(true)
      expect(await devinTool.getLoginIdentifier!(stdCtx)).toBe('host@devin.test')
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA
      else process.env.APPDATA = prevAppData
      if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = prevXdgData
      if (prevDevinKey === undefined) delete process.env.DEVIN_API_KEY
      else process.env.DEVIN_API_KEY = prevDevinKey
    }
  })

  it('isolates sessions.db scanner, preview, history, live subscription, label watcher, transcript path, and preserves Standard watcher timing', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('devin-sess-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('devin-sess-std-')

    const hostAppData = makeTempDir('devin-sess-host-appdata-')
    const hostXdgData = makeTempDir('devin-sess-host-xdg-')
    const prevAppData = process.env.APPDATA
    const prevXdgData = process.env.XDG_DATA_HOME
    process.env.APPDATA = hostAppData
    process.env.XDG_DATA_HOME = hostXdgData

    try {
      // Seed decoy session in host sessions.db for isoProj — isolated queries must ignore it
      const hostDb = createDevinTestDb(getDevinDbPath(stdCtx))
      hostDb
        .prepare('INSERT INTO sessions (id, working_directory, title, last_activity_at, hidden) VALUES (?, ?, ?, ?, 0)')
        .run('dev-host', isoProj, 'Host Decoy', Math.floor(Date.now() / 1000))
      hostDb
        .prepare('INSERT INTO prompt_history (session_id, content, is_shell) VALUES (?, ?, 0)')
        .run('dev-host', 'Host prompt')
      hostDb
        .prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message) VALUES (?, ?, ?, ?)')
        .run(
          'dev-host',
          1,
          null,
          JSON.stringify({ message_id: 'hm1', role: 'user', content: 'Host prompt', metadata: { is_user_input: true } })
        )
      hostDb.close()

      expect(await devinTool.scanSessions(isoProj, isoCtx)).toEqual([])
      expect(await devinTool.getSessionPreview!(isoProj, 'dev-host', isoCtx)).toEqual([])
      expect(await devinTool.getSessionHistory!(isoProj, 'dev-host', isoCtx)).toEqual([])
      expect(devinTool.getSessionFilePath!(isoProj, 'dev-iso-1', isoCtx)).toBe(
        getDevinTranscriptPath('dev-iso-1', isoCtx)
      )

      // Start isolated session watcher before isolated cliDir exists
      let resolveWatched!: (id: string) => void
      const watchedPromise = new Promise<string>((resolve) => {
        resolveWatched = resolve
      })
      const unsubWatch = devinTool.watchForNewSessions(
        isoProj,
        (session) => resolveWatched(session.sessionId),
        isoCtx
      )
      activeCleanups.push(unsubWatch)

      const isoDbPath = getDevinDbPath(isoCtx)
      const isoDb = createDevinTestDb(isoDbPath)
      isoDb
        .prepare('INSERT INTO sessions (id, working_directory, title, last_activity_at, hidden) VALUES (?, ?, ?, ?, 0)')
        .run('dev-iso-1', isoProj, 'Initial Title', Math.floor(Date.now() / 1000))
      isoDb
        .prepare('INSERT INTO prompt_history (session_id, content, is_shell) VALUES (?, ?, 0)')
        .run('dev-iso-1', 'Isolated Devin prompt')
      isoDb
        .prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message) VALUES (?, ?, ?, ?)')
        .run(
          'dev-iso-1',
          1,
          null,
          JSON.stringify({
            message_id: 'im1',
            role: 'user',
            content: 'Isolated Devin prompt',
            metadata: { is_user_input: true }
          })
        )
      isoDb
        .prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message) VALUES (?, ?, ?, ?)')
        .run(
          'dev-iso-1',
          2,
          1,
          JSON.stringify({ message_id: 'im2', role: 'assistant', content: 'Isolated Devin reply' })
        )
      isoDb.close()

      expect(
        await Promise.race([
          watchedPromise,
          new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Devin watcher timed out')), 3000))
        ])
      ).toBe('dev-iso-1')

      const scanned = await devinTool.scanSessions(isoProj, isoCtx)
      expect(scanned).toHaveLength(1)
      expect(scanned[0]).toMatchObject({
        sessionId: 'dev-iso-1',
        slug: 'Initial Title',
        firstMessage: 'Isolated Devin prompt'
      })
      expect(await devinTool.getSessionPreview!(isoProj, 'dev-iso-1', isoCtx)).toEqual([
        { role: 'user', text: 'Isolated Devin prompt' },
        { role: 'assistant', text: 'Isolated Devin reply' }
      ])
      expect(await devinTool.getSessionHistory!(isoProj, 'dev-iso-1', isoCtx)).toHaveLength(2)

      // Label watcher picks up updated title in isolated sessions.db
      let resolveLabel!: (label: string) => void
      const labelPromise = new Promise<string>((resolve) => {
        resolveLabel = resolve
      })
      const unsubLabel = devinTool.watchSessionLabel!(isoProj, 'dev-iso-1', (label) => resolveLabel(label), isoCtx)
      activeCleanups.push(unsubLabel)

      // Live history subscription picks up appended node in isolated sessions.db
      const liveEntries: HistoryEntry[] = []
      let resolveLive!: () => void
      const livePromise = new Promise<void>((resolve) => {
        resolveLive = resolve
      })
      const unsubHist = devinTool.subscribeToSessionHistory!(
        isoProj,
        'dev-iso-1',
        (entry) => {
          liveEntries.push(entry)
          resolveLive()
        },
        isoCtx
      )
      activeCleanups.push(unsubHist)

      const isoDbUpdate = createDevinTestDb(isoDbPath)
      isoDbUpdate.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('Renamed Isolated Title', 'dev-iso-1')
      isoDbUpdate
        .prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message) VALUES (?, ?, ?, ?)')
        .run(
          'dev-iso-1',
          3,
          2,
          JSON.stringify({ message_id: 'im3', role: 'assistant', content: 'Live isolated Devin message' })
        )
      isoDbUpdate.close()

      expect(
        await Promise.race([
          labelPromise,
          new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Devin label watcher timed out')), 3000))
        ])
      ).toBe('Renamed Isolated Title')

      await Promise.race([
        livePromise,
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Devin history subscription timed out')), 3000))
      ])
      expect(liveEntries[0]).toEqual({
        role: 'assistant',
        blocks: [{ type: 'text', text: 'Live isolated Devin message' }]
      })

      // Standard watcher regression (absent and explicit false): keeps 5000ms poll timing when cliDir does not yet exist
      for (const mode of ['absent', 'false'] as const) {
        const freshHostAppData = makeTempDir(`devin-std-watch-appdata-${mode}-`)
        const freshHostXdgData = makeTempDir(`devin-std-watch-xdg-${mode}-`)
        process.env.APPDATA = freshHostAppData
        process.env.XDG_DATA_HOME = freshHostXdgData

        vi.useFakeTimers()
        const emitted: string[] = []
        let unsub: (() => void) | null = null
        try {
          unsub = devinTool.watchForNewSessions(
            stdProj,
            (s) => emitted.push(s.sessionId),
            mode === 'absent' ? undefined : stdCtx
          )

          const stdDb = createDevinTestDb(getDevinDbPath(stdCtx))
          stdDb
            .prepare('INSERT INTO sessions (id, working_directory, title, last_activity_at, hidden) VALUES (?, ?, ?, ?, 0)')
            .run(`dev-std-${mode}`, stdProj, 'Std Session', Math.floor(Date.now() / 1000))
          stdDb.close()

          // Should NOT fire early at 1000ms (no 500ms isolated fast-poll in Standard mode)
          vi.advanceTimersByTime(1000)
          expect(emitted).toEqual([])

          // Fires at the 5000ms Standard poll interval
          vi.advanceTimersByTime(4000)
          expect(emitted).toEqual([`dev-std-${mode}`])
        } finally {
          unsub?.()
          vi.useRealTimers()
        }
      }
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA
      else process.env.APPDATA = prevAppData
      if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = prevXdgData
    }
  })
})

describe('Antigravity isolation', () => {
  it('declares supportsIsolation, strips ANTIGRAVITY_*/AGY_*/GEMINI_*/AMSC_TOKEN/GOOGLE_GEMINI_BASE_URL case-insensitively, sets forced file storage & auto-update vars, emits --no-server, and isolates skillDirs.global', () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('agy-env-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('agy-env-std-')

    expect(antigravityTool.supportsIsolation).toBe(true)
    expect(antigravityTool.getIsolationEnvOverrides?.(stdCtx)).toEqual({})
    expect(antigravityTool.getIsolationExtraArgs?.(isoCtx)).toBe(' --no-server')
    expect(antigravityTool.getIsolationExtraArgs?.(stdCtx)).toBe('')

    expect(antigravityTool.skillDirs?.global?.(hoisted.fakeHostHome, isoCtx)).toEqual([
      join(isoCtx.homeDir, '.gemini', 'config', 'skills'),
      join(isoCtx.homeDir, '.gemini', 'skills')
    ])
    expect(antigravityTool.skillDirs?.global?.(hoisted.fakeHostHome, stdCtx)).toEqual([
      join(hoisted.fakeHostHome, '.gemini', 'config', 'skills'),
      join(hoisted.fakeHostHome, '.gemini', 'skills')
    ])

    const savedEnv: Record<string, string | undefined> = {
      ANTIGRAVITY_SESSION_TOKEN: process.env.ANTIGRAVITY_SESSION_TOKEN,
      agy_custom_flag: process.env.agy_custom_flag,
      agy_cli_force_file_token_storage: process.env.agy_cli_force_file_token_storage,
      Gemini_Api_Key: process.env.Gemini_Api_Key,
      amsc_token: process.env.amsc_token,
      GOOGLE_GEMINI_BASE_URL: process.env.GOOGLE_GEMINI_BASE_URL
    }
    process.env.ANTIGRAVITY_SESSION_TOKEN = 'host-agy-session'
    process.env.agy_custom_flag = '1'
    process.env.agy_cli_force_file_token_storage = '0'
    process.env.Gemini_Api_Key = 'host-gemini-key'
    process.env.amsc_token = 'host-amsc'
    process.env.GOOGLE_GEMINI_BASE_URL = 'https://host.invalid'

    try {
      const isoOverrides = antigravityTool.getIsolationEnvOverrides?.(isoCtx)
      for (const key of ANTIGRAVITY_ISOLATION_UNSET_ENV) {
        expect(Object.prototype.hasOwnProperty.call(isoOverrides, key)).toBe(true)
        expect(isoOverrides?.[key]).toBeUndefined()
      }
      expect(isoOverrides?.ANTIGRAVITY_SESSION_TOKEN).toBeUndefined()
      expect(isoOverrides?.agy_custom_flag).toBeUndefined()
      expect(isoOverrides?.Gemini_Api_Key).toBeUndefined()
      expect(isoOverrides?.amsc_token).toBeUndefined()
      expect(isoOverrides?.GOOGLE_GEMINI_BASE_URL).toBeUndefined()
      expect(isoOverrides?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
      expect(isoOverrides?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
      // Mixed-case unset must not linger to delete the forced uppercase override
      expect(Object.prototype.hasOwnProperty.call(isoOverrides, 'agy_cli_force_file_token_storage')).toBe(false)

      const hostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        ANTIGRAVITY_SESSION_TOKEN: 'host-agy-session',
        agy_custom_flag: '1',
        agy_cli_force_file_token_storage: '0',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
        Gemini_Api_Key: 'host-gemini-key',
        amsc_token: 'host-amsc',
        GOOGLE_GEMINI_BASE_URL: 'https://host.invalid',
        UNRELATED_VAR: 'keep'
      }

      const isoPtyEnv = buildPtyLaunchEnv(
        hostEnv,
        'tab-agy-iso',
        isoProj,
        undefined,
        undefined,
        undefined,
        isoCtx,
        isoOverrides
      )
      expect(isoPtyEnv.ANTIGRAVITY_SESSION_TOKEN).toBeUndefined()
      expect(isoPtyEnv.agy_custom_flag).toBeUndefined()
      expect(isoPtyEnv.agy_cli_force_file_token_storage).toBeUndefined()
      expect(isoPtyEnv.Gemini_Api_Key).toBeUndefined()
      expect(isoPtyEnv.amsc_token).toBeUndefined()
      expect(isoPtyEnv.GOOGLE_GEMINI_BASE_URL).toBeUndefined()
      expect(isoPtyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
      expect(isoPtyEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
      expect(isoPtyEnv.UNRELATED_VAR).toBe('keep')

      const stdPtyEnv = buildPtyLaunchEnv(
        hostEnv,
        'tab-agy-std',
        stdProj,
        undefined,
        undefined,
        undefined,
        stdCtx,
        antigravityTool.getIsolationEnvOverrides?.(stdCtx)
      )
      expect(stdPtyEnv.ANTIGRAVITY_SESSION_TOKEN).toBe('host-agy-session')
      expect(stdPtyEnv.amsc_token).toBe('host-amsc')
      expect(stdPtyEnv.GOOGLE_GEMINI_BASE_URL).toBe('https://host.invalid')

      // Headless applies the same stripping and overrides
      const captured: HeadlessRunOptions[] = []
      const wrappedAgy: CliTool = {
        ...antigravityTool,
        headless: {
          run: (opts) => {
            captured.push(opts)
            return {
              result: Promise.resolve({
                ok: true,
                sessionId: 'a1',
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
      startHeadless(wrappedAgy, {
        cwd: isoProj,
        runDir: isoProj,
        prompt: 'hi',
        permissions: 'read-only',
        label: 'agy-iso-env',
        isolation: isoCtx,
        env: hostEnv
      })
      expect(captured).toHaveLength(1)
      expect(captured[0].env.ANTIGRAVITY_SESSION_TOKEN).toBeUndefined()
      expect(captured[0].env.agy_custom_flag).toBeUndefined()
      expect(captured[0].env.Gemini_Api_Key).toBeUndefined()
      expect(captured[0].env.amsc_token).toBeUndefined()
      expect(captured[0].env.GOOGLE_GEMINI_BASE_URL).toBeUndefined()
      expect(captured[0].env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
      expect(captured[0].env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
      expect(buildAntigravityIsolationEnvOverrides(stdCtx, hostEnv)).toEqual({})
    } finally {
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) delete process.env[key]
        else process.env[key] = val
      }
    }
  })

  it('reads hook settings strictly from isolated home, routes onHookEvent transcriptPath through isolated home, and isolates getLoginIdentifier/getCachedAntigravityEmail from global state', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('agy-hooks-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('agy-hooks-std-')

    // Host ~/.gemini/antigravity-cli/settings.json has host trustedWorkspaces, permissions, and custom title.command
    const hostSettingsPath = join(getAntigravityDataDir(hoisted.fakeHostHome), 'settings.json')
    mkdirSync(dirname(hostSettingsPath), { recursive: true })
    writeFileSync(
      hostSettingsPath,
      JSON.stringify({
        trustedWorkspaces: ['/host/secret-repo'],
        permissions: { allow: ['mcp(host-only/*)'] },
        title: { type: 'command', enabled: true, command: 'host-custom-title' }
      }),
      'utf-8'
    )

    // Isolated home has its own settings.json
    const isoSettingsPath = join(getAntigravityDataDir(isoCtx.homeDir), 'settings.json')
    mkdirSync(dirname(isoSettingsPath), { recursive: true })
    writeFileSync(
      isoSettingsPath,
      JSON.stringify({
        trustedWorkspaces: ['/iso/already-trusted'],
        permissions: { allow: ['mcp(iso-tool/*)'] }
      }),
      'utf-8'
    )

    // prepareLaunch for isolated tab reads isolated settings.json (NOT host settings.json)
    const isoLaunch = antigravityTool.prepareLaunch!({
      tabId: 'tab-agy-iso-1',
      projectPath: isoProj,
      hook: { port: 44444, token: 'tok-iso' },
      mcpServers: [
        { name: 'aide', url: 'http://127.0.0.1:44444/mcp', headers: {}, tabHeaders: {} }
      ],
      isolation: isoCtx
    })
    activeCleanups.push(() => antigravityTool.deregisterTab!('tab-agy-iso-1'))
    expect(isoLaunch.args).toContain(' --settings ')
    const writtenIsoSettings = JSON.parse(
      readFileSync(join(isoCtx.hooksDir, 'antigravity-settings-tab-agy-iso-1.json'), 'utf-8')
    ) as {
      trustedWorkspaces?: string[]
      permissions?: { allow?: string[] }
      title?: { command?: string }
    }
    expect(writtenIsoSettings.trustedWorkspaces).toEqual(['/iso/already-trusted', isoProj])
    expect(writtenIsoSettings.trustedWorkspaces).not.toContain('/host/secret-repo')
    expect(writtenIsoSettings.permissions?.allow).toEqual(['mcp(iso-tool/*)', 'mcp(aide/*)'])
    expect(writtenIsoSettings.permissions?.allow).not.toContain('mcp(host-only/*)')
    // Host title.command did NOT suppress isolated AIDE title hook!
    expect(writtenIsoSettings.title?.command).toBeTruthy()

    // Populate global email via a Standard tab hook event + global recordAntigravityEmail
    recordAntigravityEmail('host-global@agy.test')
    antigravityTool.prepareLaunch!({
      tabId: 'tab-agy-std-1',
      projectPath: stdProj,
      hook: null,
      mcpServers: [],
      isolation: stdCtx
    })
    activeCleanups.push(() => antigravityTool.deregisterTab!('tab-agy-std-1'))
    antigravityTool.onHookEvent!({
      tabId: 'tab-agy-std-1',
      event: 'Title',
      sessionId: 'std-conv-1',
      transcriptPath: null,
      payload: { agent_state: 'idle', email: 'host-global@agy.test' }
    })
    expect(await antigravityTool.getLoginIdentifier!(stdCtx)).toBe('host-global@agy.test')

    // Isolated project MUST NOT see global cachedEmail or global memorySnapshot!
    expect(getCachedAntigravityEmail(isoCtx)).toBeNull()
    expect(await antigravityTool.getLoginIdentifier!(isoCtx)).toBeNull()

    // Isolated tab hook event sets transcriptPath under isolated homeDir and stores email strictly in isolated disk cache
    const isoBinding = {
      tabId: 'tab-agy-iso-1',
      event: 'Title',
      sessionId: 'iso-conv-1',
      transcriptPath: join(isoCtx.homeDir, '.gemini', 'antigravity', 'brain', 'iso-conv-1', 'missing.jsonl'),
      payload: { agent_state: 'idle', email: 'isolated@agy.test' }
    }
    antigravityTool.onHookEvent!(isoBinding)
    expect(isoBinding.transcriptPath).toBe(getAntigravityTranscriptPath('iso-conv-1', false, isoCtx.homeDir))

    // Even when a hook supplies an EXISTING host transcript_path, isolated mode MUST overwrite it
    // with the isolated transcript path (and clear it when sessionId is absent) so ThinkingWatcher
    // never reads a host transcript.
    const existingHostTranscript = getAntigravityTranscriptPath('iso-conv-host-leak', false, hoisted.fakeHostHome)
    mkdirSync(dirname(existingHostTranscript), { recursive: true })
    writeFileSync(
      existingHostTranscript,
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', thinking: 'host secret thought' }) + '\n',
      'utf-8'
    )
    expect(existsSync(existingHostTranscript)).toBe(true)

    const isoExistingHostBinding = {
      tabId: 'tab-agy-iso-1',
      event: 'Title',
      sessionId: 'iso-conv-host-leak',
      transcriptPath: existingHostTranscript,
      payload: { agent_state: 'working' }
    }
    antigravityTool.onHookEvent!(isoExistingHostBinding)
    expect(isoExistingHostBinding.transcriptPath).toBe(
      getAntigravityTranscriptPath('iso-conv-host-leak', false, isoCtx.homeDir)
    )
    expect(isoExistingHostBinding.transcriptPath).not.toBe(existingHostTranscript)

    const isoNoSessionHostBinding: {
      tabId: string
      event: string
      sessionId: string | null
      transcriptPath: string | null
      payload: Record<string, unknown>
    } = {
      tabId: 'tab-agy-iso-1',
      event: 'Title',
      sessionId: null,
      transcriptPath: existingHostTranscript,
      payload: { agent_state: 'working' }
    }
    antigravityTool.onHookEvent!(isoNoSessionHostBinding)
    expect(isoNoSessionHostBinding.transcriptPath).toBeNull()

    // Standard mode preserves an existing transcriptPath supplied by the hook
    const stdExistingBinding = {
      tabId: 'tab-agy-std-1',
      event: 'Title',
      sessionId: 'iso-conv-host-leak',
      transcriptPath: existingHostTranscript,
      payload: { agent_state: 'working' }
    }
    antigravityTool.onHookEvent!(stdExistingBinding)
    expect(stdExistingBinding.transcriptPath).toBe(existingHostTranscript)

    expect(getCachedAntigravityEmail(isoCtx)).toBe('isolated@agy.test')
    expect(await antigravityTool.getLoginIdentifier!(isoCtx)).toBe('isolated@agy.test')
    // Global login remains host-global@agy.test (no cross-contamination)
    expect(getCachedAntigravityEmail(stdCtx)).toBe('host-global@agy.test')
    expect(await antigravityTool.getLoginIdentifier!(stdCtx)).toBe('host-global@agy.test')
  })

  it('isolates Antigravity scanner, preview, history, live subscription, filePath, and preserves Standard watcher timing', async () => {
    const { projectPath: isoProj, ctx: isoCtx } = makeIsolatedProject('agy-sess-iso-')
    const { projectPath: stdProj, ctx: stdCtx } = makeStandardProject('agy-sess-std-')

    // Seed decoy session + transcript in host ~/.gemini/antigravity-cli for isoProj
    const hostDb = createAntigravityTestDb(getAntigravityDbPath(hoisted.fakeHostHome))
    hostDb
      .prepare(
        'INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?, ?)'
      )
      .run('conv-host', 'Host Conv', 'Host preview', '2026-12-01 10:00:00+00:00', JSON.stringify([toFileUri(isoProj)]))
    hostDb.close()

    const hostTranscript = getAntigravityTranscriptPath('conv-host', false, hoisted.fakeHostHome)
    mkdirSync(dirname(hostTranscript), { recursive: true })
    writeFileSync(
      hostTranscript,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nHost prompt\n</USER_REQUEST>' }) + '\n',
      'utf-8'
    )

    // Isolated queries ignore host DB and host transcripts
    expect(await antigravityTool.scanSessions(isoProj, isoCtx)).toEqual([])
    expect(await antigravityTool.getSessionPreview!(isoProj, 'conv-host', isoCtx)).toEqual([])
    expect(await antigravityTool.getSessionHistory!(isoProj, 'conv-host', isoCtx)).toEqual([])
    expect(antigravityTool.getSessionFilePath!(isoProj, 'conv-iso-1', isoCtx)).toBe(
      getAntigravityTranscriptPath('conv-iso-1', false, isoCtx.homeDir)
    )

    // Start isolated watcher before isolated dataDir exists
    let resolveWatched!: (id: string) => void
    const watchedPromise = new Promise<string>((resolve) => {
      resolveWatched = resolve
    })
    const unsubWatch = antigravityTool.watchForNewSessions(
      isoProj,
      (s) => resolveWatched(s.sessionId),
      isoCtx
    )
    activeCleanups.push(unsubWatch)

    const isoDb = createAntigravityTestDb(getAntigravityDbPath(isoCtx.homeDir))
    isoDb
      .prepare(
        'INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?, ?)'
      )
      .run('conv-iso-1', 'Iso Conv', 'Iso preview', '2026-12-02 10:00:00+00:00', JSON.stringify([toFileUri(isoProj)]))
    isoDb.close()

    const isoTranscript = getAntigravityTranscriptPath('conv-iso-1', false, isoCtx.homeDir)
    mkdirSync(dirname(isoTranscript), { recursive: true })
    writeFileSync(
      isoTranscript,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nIsolated Agy prompt\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Isolated Agy reply' })
      ].join('\n') + '\n',
      'utf-8'
    )

    expect(
      await Promise.race([
        watchedPromise,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Antigravity watcher timed out')), 3000))
      ])
    ).toBe('conv-iso-1')

    const scanned = await antigravityTool.scanSessions(isoProj, isoCtx)
    expect(scanned).toHaveLength(1)
    expect(scanned[0]).toMatchObject({
      sessionId: 'conv-iso-1',
      slug: 'Iso Conv',
      firstMessage: 'Isolated Agy prompt'
    })
    expect(await antigravityTool.getSessionPreview!(isoProj, 'conv-iso-1', isoCtx)).toEqual([
      { role: 'user', text: 'Isolated Agy prompt' },
      { role: 'assistant', text: 'Isolated Agy reply' }
    ])
    expect(await antigravityTool.getSessionHistory!(isoProj, 'conv-iso-1', isoCtx)).toHaveLength(2)

    // Live history subscription reads appends from isolated transcript
    const liveEntries: HistoryEntry[] = []
    let resolveLive!: () => void
    const livePromise = new Promise<void>((resolve) => {
      resolveLive = resolve
    })
    const unsubHist = antigravityTool.subscribeToSessionHistory!(
      isoProj,
      'conv-iso-1',
      (entry) => {
        liveEntries.push(entry)
        resolveLive()
      },
      isoCtx
    )
    activeCleanups.push(unsubHist)

    appendFileSync(
      isoTranscript,
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Appended Agy line' }) + '\n',
      'utf-8'
    )
    await Promise.race([
      livePromise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Antigravity history subscription timed out')), 3000))
    ])
    expect(liveEntries[0]).toEqual({
      role: 'assistant',
      blocks: [{ type: 'text', text: 'Appended Agy line' }]
    })

    // Standard watcher regression (absent and explicit false): keeps 5000ms poll timing when dataDir does not yet exist
    for (const mode of ['absent', 'false'] as const) {
      rmSync(getAntigravityDataDir(hoisted.fakeHostHome), { recursive: true, force: true })
      vi.useFakeTimers()
      const emitted: string[] = []
      let unsub: (() => void) | null = null
      try {
        unsub = antigravityTool.watchForNewSessions(
          stdProj,
          (s) => emitted.push(s.sessionId),
          mode === 'absent' ? undefined : stdCtx
        )

        const stdDb = createAntigravityTestDb(getAntigravityDbPath(hoisted.fakeHostHome))
        stdDb
          .prepare(
            'INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?, ?)'
          )
          .run(`conv-std-${mode}`, 'Std Conv', 'Std preview', '2026-12-03 10:00:00+00:00', JSON.stringify([toFileUri(stdProj)]))
        stdDb.close()

        // Should NOT fire early at 1000ms (no 500ms isolated fast-poll in Standard mode)
        vi.advanceTimersByTime(1000)
        expect(emitted).toEqual([])

        // Fires at the 5000ms Standard poll interval
        vi.advanceTimersByTime(4000)
        expect(emitted).toEqual([`conv-std-${mode}`])
      } finally {
        unsub?.()
        vi.useRealTimers()
      }
    }
  })
})
