import { tmpdir } from 'os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import type {
  CliModelCacheEntry,
  CliModelSharingConfig,
  CliModelsState,
  CliModelsSummary,
  RefreshCliModelsResult
} from '../../shared/cliModelsTypes'
import type { CliTool } from '../pty/cliTools/types'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
type SendHandler = (event: IpcMainEvent, ...args: unknown[]) => unknown

const emptySummary = (): CliModelsSummary => ({
  clis: [],
  totalMissingAllowedCount: 0,
  totalNewModelsCount: 0,
  missingCliIds: [],
  newModelCliIds: [],
  firstAffectedCliId: null,
  hasAlerts: false
})

const hoisted = vi.hoisted(() => ({
  invokeHandlers: new Map<string, InvokeHandler>(),
  onHandlers: new Map<string, SendHandler>(),
  senderToWindow: new Map<WebContents, BrowserWindow>(),
  tools: new Map<string, CliTool>(),
  activatedTools: [] as string[],
  defaultToolId: null as string | null,
  sharingConfigs: new Map<string, CliModelSharingConfig>(),
  catalogs: new Map<string, CliModelCacheEntry>(),
  summary: {
    clis: [],
    totalMissingAllowedCount: 0,
    totalNewModelsCount: 0,
    missingCliIds: [],
    newModelCliIds: [],
    firstAffectedCliId: null,
    hasAlerts: false
  } as CliModelsSummary,
  updateSharingMock: vi.fn(),
  broadcastCliModelsStatusMock: vi.fn(),
  refreshCliModelsMock: vi.fn(),
  markCliModelsSeenMock: vi.fn(),
  getCliModelsSummaryMock: vi.fn(),
  createSettingsWindowMock: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false, on: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: InvokeHandler) => {
      hoisted.invokeHandlers.set(channel, handler)
    }),
    on: vi.fn((channel: string, handler: SendHandler) => {
      hoisted.onHandlers.set(channel, handler)
    })
  },
  dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
  session: { fromPartition: () => ({}), defaultSession: {} },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  nativeImage: { createFromPath: vi.fn() },
  clipboard: { readText: vi.fn(), writeText: vi.fn() },
  BrowserWindow: Object.assign(class {}, {
    fromWebContents: (sender: WebContents) => hoisted.senderToWindow.get(sender) ?? null,
    getAllWindows: () => []
  })
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

vi.mock('../windows/editor', () => ({
  getWindowIsolationContext: () => null,
  setWindowIsolationContext: vi.fn(),
  openProjectAndTrack: vi.fn()
}))

vi.mock('../windows/settings', () => ({
  createSettingsWindow: (...args: unknown[]) => hoisted.createSettingsWindowMock(...args)
}))

vi.mock('../pty/cliTools/registry', () => ({
  assertToolAllowedInProject: () => ({ allowed: true }),
  getRegisteredTools: () => [...hoisted.tools.values()],
  getToolById: (id: string) => hoisted.tools.get(id),
  getDefaultTool: () => undefined,
  orderToolsWithDefault: <T extends { id: string }>(tools: T[], defaultId: string | null | undefined): T[] => {
    if (!defaultId) return tools
    const idx = tools.findIndex((t) => t.id === defaultId)
    if (idx <= 0) return tools
    return [tools[idx], ...tools.slice(0, idx), ...tools.slice(idx + 1)]
  }
}))

vi.mock('../config/appState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/appState')>()
  return {
    ...actual,
    getActivatedTools: () => [...hoisted.activatedTools],
    setActivatedTools: vi.fn((next: string[]) => {
      hoisted.activatedTools = [...next]
    }),
    getDefaultToolId: () => hoisted.defaultToolId
  }
})

vi.mock('../config/appConfig', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/appConfig')>()
  return {
    ...actual,
    getCliModelSharingConfig: (toolId: string) =>
      hoisted.sharingConfigs.get(toolId) ?? {
        restrictModels: false,
        allowedModels: [],
        autoCheckModels: false
      },
    updateCliModelSharingConfig: (toolId: string, patch: Partial<CliModelSharingConfig>) => {
      hoisted.updateSharingMock(toolId, patch)
      const prev = hoisted.sharingConfigs.get(toolId) ?? {
        restrictModels: false,
        allowedModels: [],
        autoCheckModels: false
      }
      const next: CliModelSharingConfig = {
        restrictModels: patch.restrictModels ?? prev.restrictModels,
        allowedModels: patch.allowedModels ? [...patch.allowedModels] : [...prev.allowedModels],
        autoCheckModels: patch.autoCheckModels ?? prev.autoCheckModels
      }
      hoisted.sharingConfigs.set(toolId, next)
      return next
    }
  }
})

vi.mock('../models/modelCatalogStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../models/modelCatalogStore')>()
  return {
    ...actual,
    getCliModelCatalog: (toolId: string) => hoisted.catalogs.get(toolId) ?? null
  }
})

vi.mock('../models/modelUpdateChecker', () => ({
  getCliModelsSummary: () => hoisted.getCliModelsSummaryMock(),
  broadcastCliModelsStatus: (opts?: { onlyIfChanged?: boolean }) =>
    hoisted.broadcastCliModelsStatusMock(opts),
  refreshCliModels: (toolId: string) => hoisted.refreshCliModelsMock(toolId),
  markCliModelsSeen: (toolId: string) => hoisted.markCliModelsSeenMock(toolId)
}))

vi.mock('../menu', () => ({
  setEditorFileOpen: vi.fn(),
  rebuildMenu: vi.fn()
}))

import { CLAUDE_CODE_MODEL_ALIASES } from '../models/cliModelDiscovery'
import { buildCliModelsState, createCliModelsIpcHandlers } from './cliModelsIpc'
import { setupIpcHandlers } from './index'

function makeWindowWithSender(): { win: BrowserWindow; sender: WebContents } {
  const sender = {} as WebContents
  const win = {
    isDestroyed: () => false,
    isFocused: () => true,
    webContents: sender
  } as unknown as BrowserWindow
  hoisted.senderToWindow.set(sender, win)
  return { win, sender }
}

function makeTool(id: string, name: string, opts?: { headless?: boolean; installed?: boolean }): CliTool {
  return {
    id,
    name,
    ...(opts?.headless !== false ? { headless: {} } : {}),
    isInstalled: vi.fn(async () => opts?.installed ?? true)
  } as unknown as CliTool
}

beforeEach(() => {
  hoisted.invokeHandlers.clear()
  hoisted.onHandlers.clear()
  hoisted.senderToWindow.clear()
  hoisted.tools.clear()
  hoisted.activatedTools = []
  hoisted.defaultToolId = null
  hoisted.sharingConfigs.clear()
  hoisted.catalogs.clear()
  hoisted.summary = emptySummary()
  hoisted.updateSharingMock.mockReset()
  hoisted.broadcastCliModelsStatusMock.mockReset().mockImplementation(() => hoisted.summary)
  hoisted.refreshCliModelsMock.mockReset()
  hoisted.markCliModelsSeenMock.mockReset()
  hoisted.getCliModelsSummaryMock.mockReset().mockImplementation(() => hoisted.summary)
  hoisted.createSettingsWindowMock.mockReset()
})

describe('cli-models IPC handlers & settings:open-cli-models', () => {
  it('cli-models:get-state enumerates activated headless CLIs ordered with default first and supplies claude-code aliases when uncached', () => {
    hoisted.tools.set('claude-code', makeTool('claude-code', 'Claude Code'))
    hoisted.tools.set('qwen-code', makeTool('qwen-code', 'Qwen Code', { headless: false }))
    hoisted.tools.set('open-code', makeTool('open-code', 'OpenCode'))
    hoisted.tools.set('codex', makeTool('codex', 'Codex'))
    hoisted.tools.set('devin', makeTool('devin', 'Devin'))

    hoisted.activatedTools = ['claude-code', 'qwen-code', 'open-code', 'codex']
    hoisted.defaultToolId = 'open-code'

    hoisted.sharingConfigs.set('open-code', {
      restrictModels: true,
      allowedModels: ['opencode/hy4-flash-free', 'opencode/removed-model'],
      autoCheckModels: true
    })
    hoisted.catalogs.set('open-code', {
      models: [
        { id: 'opencode/hy4-flash-free', name: 'Hy4 Flash Free', provider: 'opencode' },
        { id: 'opencode/new-model', name: 'New Model', provider: 'opencode' }
      ],
      seenModelIds: ['opencode/hy4-flash-free'],
      lastCheckedAt: 1_700_000_000_000,
      lastError: null,
      source: 'cli'
    })

    hoisted.summary = {
      clis: [],
      totalMissingAllowedCount: 1,
      totalNewModelsCount: 1,
      missingCliIds: ['open-code'],
      newModelCliIds: ['open-code'],
      firstAffectedCliId: 'open-code',
      hasAlerts: true
    }

    setupIpcHandlers(new Map())
    const getState = hoisted.invokeHandlers.get('cli-models:get-state')!
    expect(getState).toBeDefined()

    const state = getState({} as IpcMainInvokeEvent) as CliModelsState
    // Default tool first, non-headless (qwen-code) and deactivated (devin) excluded
    expect(state.clis.map((c) => c.cliId)).toEqual(['open-code', 'claude-code', 'codex'])

    // OpenCode uses cached catalog + computed diff
    expect(state.clis[0]).toEqual({
      cliId: 'open-code',
      cliName: 'OpenCode',
      supportsAutoCheck: true,
      config: {
        restrictModels: true,
        allowedModels: ['opencode/hy4-flash-free', 'opencode/removed-model'],
        autoCheckModels: true
      },
      models: [
        { id: 'opencode/hy4-flash-free', name: 'Hy4 Flash Free', provider: 'opencode' },
        { id: 'opencode/new-model', name: 'New Model', provider: 'opencode' }
      ],
      source: 'cli',
      lastCheckedAt: 1_700_000_000_000,
      lastError: null,
      missingAllowedModels: ['opencode/removed-model'],
      newModelIds: ['opencode/new-model']
    })

    // Uncached Claude Code supplies built-in aliases with source: 'aliases'
    expect(state.clis[1]).toEqual({
      cliId: 'claude-code',
      cliName: 'Claude Code',
      supportsAutoCheck: false,
      config: { restrictModels: false, allowedModels: [], autoCheckModels: false },
      models: [...CLAUDE_CODE_MODEL_ALIASES],
      source: 'aliases',
      lastCheckedAt: null,
      lastError: null,
      missingAllowedModels: [],
      newModelIds: []
    })

    // Uncached Codex has empty models and source: null
    expect(state.clis[2]).toEqual({
      cliId: 'codex',
      cliName: 'Codex',
      supportsAutoCheck: true,
      config: { restrictModels: false, allowedModels: [], autoCheckModels: false },
      models: [],
      source: null,
      lastCheckedAt: null,
      lastError: null,
      missingAllowedModels: [],
      newModelIds: []
    })

    expect(state.summary).toEqual(hoisted.summary)
  })

  it('cli-models:update-config persists patch, broadcasts with onlyIfChanged: false, and returns updated state', () => {
    hoisted.tools.set('codex', makeTool('codex', 'Codex'))
    hoisted.activatedTools = ['codex']

    setupIpcHandlers(new Map())
    const updateHandler = hoisted.invokeHandlers.get('cli-models:update-config')!
    expect(updateHandler).toBeDefined()

    const updated = updateHandler({} as IpcMainInvokeEvent, 'codex', {
      restrictModels: true,
      allowedModels: ['gpt-5-codex'],
      autoCheckModels: true
    }) as CliModelsState

    expect(hoisted.updateSharingMock).toHaveBeenCalledWith('codex', {
      restrictModels: true,
      allowedModels: ['gpt-5-codex'],
      autoCheckModels: true
    })
    expect(hoisted.broadcastCliModelsStatusMock).toHaveBeenCalledWith({ onlyIfChanged: false })
    expect(updated.clis[0].config).toEqual({
      restrictModels: true,
      allowedModels: ['gpt-5-codex'],
      autoCheckModels: true
    })
  })

  it('cli-models:refresh calls refreshCliModels and returns { result, state }', async () => {
    hoisted.tools.set('codex', makeTool('codex', 'Codex'))
    hoisted.activatedTools = ['codex']

    const refreshedEntry: CliModelCacheEntry = {
      models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
      seenModelIds: ['gpt-5-codex'],
      lastCheckedAt: 1_700_000_001_000,
      lastError: null,
      source: 'cache'
    }
    const refreshResult: RefreshCliModelsResult = {
      ok: true,
      cliId: 'codex',
      entry: refreshedEntry,
      diff: { missingAllowedModels: [], newModelIds: [] },
      error: null
    }
    hoisted.refreshCliModelsMock.mockImplementation(async (toolId: string) => {
      hoisted.catalogs.set(toolId, refreshedEntry)
      return refreshResult
    })

    setupIpcHandlers(new Map())
    const refreshHandler = hoisted.invokeHandlers.get('cli-models:refresh')!
    const response = (await refreshHandler({} as IpcMainInvokeEvent, 'codex')) as {
      result: RefreshCliModelsResult
      state: CliModelsState
    }

    expect(hoisted.refreshCliModelsMock).toHaveBeenCalledWith('codex')
    expect(response.result).toEqual(refreshResult)
    expect(response.state.clis[0].models).toEqual([{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }])
    expect(response.state.clis[0].source).toBe('cache')
    expect(response.state.clis[0].lastCheckedAt).toBe(1_700_000_001_000)
  })

  it('cli-models:mark-seen calls markCliModelsSeen and returns updated state', () => {
    hoisted.tools.set('codex', makeTool('codex', 'Codex'))
    hoisted.activatedTools = ['codex']
    hoisted.catalogs.set('codex', {
      models: [{ id: 'm1' }, { id: 'm2' }],
      seenModelIds: ['m1'],
      lastCheckedAt: 100,
      lastError: null,
      source: 'cache'
    })
    hoisted.markCliModelsSeenMock.mockImplementation((toolId: string) => {
      const prev = hoisted.catalogs.get(toolId)!
      const next: CliModelCacheEntry = { ...prev, seenModelIds: ['m1', 'm2'] }
      hoisted.catalogs.set(toolId, next)
      return next
    })

    setupIpcHandlers(new Map())
    const markSeenHandler = hoisted.invokeHandlers.get('cli-models:mark-seen')!
    const state = markSeenHandler({} as IpcMainInvokeEvent, 'codex') as CliModelsState

    expect(hoisted.markCliModelsSeenMock).toHaveBeenCalledWith('codex')
    expect(state.clis[0].newModelIds).toEqual([])
  })

  it('cli-models:get-summary returns getCliModelsSummary()', () => {
    hoisted.summary = {
      clis: [],
      totalMissingAllowedCount: 2,
      totalNewModelsCount: 0,
      missingCliIds: ['codex'],
      newModelCliIds: [],
      firstAffectedCliId: 'codex',
      hasAlerts: true
    }

    setupIpcHandlers(new Map())
    const getSummary = hoisted.invokeHandlers.get('cli-models:get-summary')!
    expect(getSummary({} as IpcMainInvokeEvent)).toEqual(hoisted.summary)
    expect(hoisted.getCliModelsSummaryMock).toHaveBeenCalledTimes(1)
  })

  it('settings:open-cli-models opens Settings at tab "cli" with optional section cliId for the sender window', () => {
    const editor = makeWindowWithSender()
    setupIpcHandlers(new Map())

    const openHandler = hoisted.invokeHandlers.get('settings:open-cli-models')!
    expect(openHandler).toBeDefined()

    openHandler({ sender: editor.sender } as IpcMainInvokeEvent, 'open-code')
    expect(hoisted.createSettingsWindowMock).toHaveBeenLastCalledWith(editor.win, {
      tab: 'cli',
      section: 'open-code'
    })

    openHandler({ sender: editor.sender } as IpcMainInvokeEvent)
    expect(hoisted.createSettingsWindowMock).toHaveBeenLastCalledWith(editor.win, {
      tab: 'cli'
    })

    openHandler({ sender: {} as WebContents } as IpcMainInvokeEvent, '   ')
    expect(hoisted.createSettingsWindowMock).toHaveBeenLastCalledWith(undefined, {
      tab: 'cli'
    })
  })

  it('cli-tools:activate and cli-tools:deactivate broadcast CLI models status with onlyIfChanged: true when activation changes', async () => {
    hoisted.tools.set('codex', makeTool('codex', 'Codex', { installed: true }))
    hoisted.tools.set('devin', makeTool('devin', 'Devin', { installed: false }))
    hoisted.activatedTools = []

    setupIpcHandlers(new Map())
    const activateHandler = hoisted.invokeHandlers.get('cli-tools:activate')!
    const deactivateHandler = hoisted.invokeHandlers.get('cli-tools:deactivate')!

    // Failed activation (not installed) does not broadcast
    const failRes = await activateHandler({} as IpcMainInvokeEvent, 'devin')
    expect(failRes).toEqual({ ok: false, error: 'Not found in PATH' })
    expect(hoisted.broadcastCliModelsStatusMock).not.toHaveBeenCalled()

    // First activation broadcasts with onlyIfChanged: true
    const okRes = await activateHandler({} as IpcMainInvokeEvent, 'codex')
    expect(okRes).toEqual({ ok: true })
    expect(hoisted.broadcastCliModelsStatusMock).toHaveBeenCalledTimes(1)
    expect(hoisted.broadcastCliModelsStatusMock).toHaveBeenLastCalledWith({ onlyIfChanged: true })

    // Re-activating an already-activated tool does not broadcast again
    await activateHandler({} as IpcMainInvokeEvent, 'codex')
    expect(hoisted.broadcastCliModelsStatusMock).toHaveBeenCalledTimes(1)

    // Deactivating an inactive tool does not broadcast
    deactivateHandler({} as IpcMainInvokeEvent, 'devin')
    expect(hoisted.broadcastCliModelsStatusMock).toHaveBeenCalledTimes(1)

    // Deactivating an active tool broadcasts with onlyIfChanged: true
    deactivateHandler({} as IpcMainInvokeEvent, 'codex')
    expect(hoisted.broadcastCliModelsStatusMock).toHaveBeenCalledTimes(2)
    expect(hoisted.broadcastCliModelsStatusMock).toHaveBeenLastCalledWith({ onlyIfChanged: true })
  })

  it('buildCliModelsState uses cached catalog for claude-code when present instead of uncached fallback', () => {
    const state = buildCliModelsState({
      getRegisteredTools: () => [
        { id: 'claude-code', name: 'Claude Code', headless: {} }
      ],
      getActivatedTools: () => ['claude-code'],
      getDefaultToolId: () => null,
      getCliModelSharingConfig: () => ({
        restrictModels: true,
        allowedModels: ['opus'],
        autoCheckModels: false
      }),
      getCliModelCatalog: () => ({
        models: [{ id: 'opus', name: 'Claude Opus' }],
        seenModelIds: ['opus'],
        lastCheckedAt: 42,
        lastError: null,
        source: 'aliases'
      }),
      getCliModelsSummary: () => emptySummary()
    })

    expect(state.clis).toHaveLength(1)
    expect(state.clis[0]).toMatchObject({
      cliId: 'claude-code',
      models: [{ id: 'opus', name: 'Claude Opus' }],
      source: 'aliases',
      lastCheckedAt: 42,
      lastError: null
    })
  })

  it('keeps custom pinned claude-code slugs available with missingAllowedModels: [] and hasAlerts: false after Refresh', async () => {
    hoisted.tools.set('claude-code', makeTool('claude-code', 'Claude Code'))
    hoisted.activatedTools = ['claude-code']
    hoisted.sharingConfigs.set('claude-code', {
      restrictModels: true,
      allowedModels: ['opus', 'claude-sonnet-4-5-20250929'],
      autoCheckModels: false
    })

    const refreshedEntry: CliModelCacheEntry = {
      models: [...CLAUDE_CODE_MODEL_ALIASES],
      seenModelIds: CLAUDE_CODE_MODEL_ALIASES.map((m) => m.id),
      lastCheckedAt: 1_700_000_005_000,
      lastError: null,
      source: 'aliases'
    }
    const refreshResult: RefreshCliModelsResult = {
      ok: true,
      cliId: 'claude-code',
      entry: refreshedEntry,
      diff: { missingAllowedModels: [], newModelIds: [] },
      error: null
    }
    hoisted.refreshCliModelsMock.mockImplementation(async (toolId: string) => {
      hoisted.catalogs.set(toolId, refreshedEntry)
      return refreshResult
    })

    setupIpcHandlers(new Map())
    const refreshHandler = hoisted.invokeHandlers.get('cli-models:refresh')!
    const response = (await refreshHandler({} as IpcMainInvokeEvent, 'claude-code')) as {
      result: RefreshCliModelsResult
      state: CliModelsState
    }

    expect(response.result.ok).toBe(true)
    expect(response.result.diff.missingAllowedModels).toEqual([])
    expect(response.state.clis).toHaveLength(1)
    expect(response.state.clis[0]).toMatchObject({
      cliId: 'claude-code',
      source: 'aliases',
      lastCheckedAt: 1_700_000_005_000,
      missingAllowedModels: [],
      newModelIds: []
    })
    expect(response.state.summary.hasAlerts).toBe(false)
  })
})

describe('createCliModelsIpcHandlers runtime argument validation', () => {
  function makeValidatedDeps() {
    const updateSharing = vi.fn((_toolId: string, patch: Partial<CliModelSharingConfig>) => ({
      restrictModels: Boolean(patch.restrictModels),
      allowedModels: patch.allowedModels ?? [],
      autoCheckModels: Boolean(patch.autoCheckModels)
    }))
    const broadcastStatus = vi.fn(() => emptySummary())
    const refresh = vi.fn(
      async (cliId: string): Promise<RefreshCliModelsResult> => ({
        ok: true,
        cliId,
        entry: null,
        diff: { missingAllowedModels: [], newModelIds: [] },
        error: null
      })
    )
    const markSeen = vi.fn(() => null)
    const handlers = createCliModelsIpcHandlers({
      getRegisteredTools: () => [
        { id: 'codex', name: 'Codex', headless: {} },
        { id: 'qwen-code', name: 'Qwen Code' } // non-headless
      ],
      getActivatedTools: () => ['codex', 'qwen-code'],
      getDefaultToolId: () => 'codex',
      getCliModelSharingConfig: () => ({
        restrictModels: false,
        allowedModels: [],
        autoCheckModels: false
      }),
      updateCliModelSharingConfig: updateSharing,
      getCliModelCatalog: () => null,
      getCliModelsSummary: () => emptySummary(),
      broadcastCliModelsStatus: broadcastStatus,
      refreshCliModels: refresh,
      markCliModelsSeen: markSeen
    })

    return { handlers, updateSharing, broadcastStatus, refresh, markSeen }
  }

  it('rejects non-string, blank, unknown, and non-headless toolId in updateConfig without mutating config', () => {
    const { handlers, updateSharing, broadcastStatus } = makeValidatedDeps()

    const invalidToolIds: unknown[] = [null, undefined, 123, {}, ['codex'], '', '   ', 'unknown-cli', 'qwen-code']
    for (const badId of invalidToolIds) {
      expect(() =>
        handlers.updateConfig(badId as string, { restrictModels: true })
      ).toThrow(/CLI tool id/i)
    }

    expect(updateSharing).not.toHaveBeenCalled()
    expect(broadcastStatus).not.toHaveBeenCalled()
  })

  it('rejects malformed non-plain-object patch in updateConfig without mutating config', () => {
    const { handlers, updateSharing, broadcastStatus } = makeValidatedDeps()

    const invalidPatches: unknown[] = [null, undefined, 'restrictModels', 42, true, ['gpt-5'], new Date()]
    for (const badPatch of invalidPatches) {
      expect(() =>
        handlers.updateConfig('codex', badPatch as Partial<CliModelSharingConfig>)
      ).toThrow(/plain object/i)
    }

    expect(updateSharing).not.toHaveBeenCalled()
    expect(broadcastStatus).not.toHaveBeenCalled()
  })

  it('returns structured error without invoking refreshCliModels for invalid toolId in refresh', async () => {
    const { handlers, refresh } = makeValidatedDeps()

    const nonStringRes = await handlers.refresh(123 as unknown as string)
    expect(nonStringRes.result).toEqual({
      ok: false,
      cliId: '',
      entry: null,
      diff: { missingAllowedModels: [], newModelIds: [] },
      error: expect.stringMatching(/non-empty string/i)
    })
    expect(nonStringRes.state.clis.map((c) => c.cliId)).toEqual(['codex'])

    const blankRes = await handlers.refresh('   ')
    expect(blankRes.result).toEqual({
      ok: false,
      cliId: '',
      entry: null,
      diff: { missingAllowedModels: [], newModelIds: [] },
      error: expect.stringMatching(/non-empty string/i)
    })

    const unknownRes = await handlers.refresh('not-a-cli')
    expect(unknownRes.result).toEqual({
      ok: false,
      cliId: 'not-a-cli',
      entry: null,
      diff: { missingAllowedModels: [], newModelIds: [] },
      error: expect.stringMatching(/Unknown or non-headless/i)
    })

    const nonHeadlessRes = await handlers.refresh('qwen-code')
    expect(nonHeadlessRes.result).toEqual({
      ok: false,
      cliId: 'qwen-code',
      entry: null,
      diff: { missingAllowedModels: [], newModelIds: [] },
      error: expect.stringMatching(/Unknown or non-headless/i)
    })

    expect(refresh).not.toHaveBeenCalled()
  })

  it('rejects non-string, blank, unknown, and non-headless toolId in markSeen without mutating catalog', () => {
    const { handlers, markSeen } = makeValidatedDeps()

    const invalidToolIds: unknown[] = [null, undefined, 0, {}, '', '   ', 'unknown-cli', 'qwen-code']
    for (const badId of invalidToolIds) {
      expect(() => handlers.markSeen(badId as string)).toThrow(/CLI tool id/i)
    }

    expect(markSeen).not.toHaveBeenCalled()
  })

  it('trims valid headless toolId before forwarding to updateConfig, refresh, and markSeen', async () => {
    const { handlers, updateSharing, broadcastStatus, refresh, markSeen } = makeValidatedDeps()

    handlers.updateConfig('  codex  ', { restrictModels: true })
    expect(updateSharing).toHaveBeenCalledWith('codex', { restrictModels: true })
    expect(broadcastStatus).toHaveBeenCalledWith({ onlyIfChanged: false })

    const refreshRes = await handlers.refresh('  codex  ')
    expect(refresh).toHaveBeenCalledWith('codex')
    expect(refreshRes.result.ok).toBe(true)

    handlers.markSeen('  codex  ')
    expect(markSeen).toHaveBeenCalledWith('codex')
  })
})
