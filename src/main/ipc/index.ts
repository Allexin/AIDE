import { ipcMain, dialog, shell, BrowserWindow } from 'electron'
import { AIDE_MCP_KEY, aideMcpEnabled, aideMcpField } from '../aideMcp/launch'
import { currentAccountDisplay } from '../accounts/accountInfo'
import {
  broadcastScopedAccountsChanged,
  sendScopedAccountLog
} from '../accounts/accountScopeBroadcast'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, writeFileSync, statSync, promises as fsAsync } from 'fs'
import { join } from 'path'
import { spawn } from 'child_process'
import { getMediaKind, isBinaryMediaKind, type GalleryMode } from '../../shared/mediaTypes'
import { getAssociatedApps, openFileWithApp } from '../shell/associatedApps'
import { openTerminalTarget } from '../shell/openTerminalTarget'
import { addRecentProject, clearOpenSessions, removeRecentProject, getAppState, loadProjectOpenSessions, getActivatedTools, setActivatedTools, getDefaultToolId, setDefaultToolId } from '../config/appState'
import { getAppConfig, getTerminalFontConfig, getToolConfig, sanitizeSkillsConfig, updateAppConfig, updateToolConfig } from '../config/appConfig'
import type { EditorSaveMode, PrivacyConfig, ReasoningConfig, SessionsConfig, SkillsConfig, TerminalConfig, UpdatesConfig } from '../config/appConfig'
import type { SettingsField } from '../../shared/settingsTypes'
import {
  CLI_FONT_SCALE_KEY,
  CLI_FONT_SCALE_STEP,
  DEFAULT_CLI_FONT_SCALE,
  DEFAULT_EDITOR_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_CLI_FONT_SCALE,
  MIN_CLI_FONT_SCALE,
  sanitizeFontScale,
  sanitizeFontSize
} from '../../shared/terminalFont'
import { createSkillService } from '../skills/skillService'
import { AIDE_WORK_INSTRUCTION } from '../pipeline/mcp/tools'
import { getUpdateStatus, skipVersion, dismissNotification, getInstallTarget, RELEASES_URL } from '../updater/updater'
import { applyInstall, cancelInstall, canSelfUpdate, getInstallState, initSelfUpdate, startInstall, type InstallAnswer } from '../updater/selfUpdate'
import { readProjectSettings, writeProjectSettings } from '../config/projectConfig'
import {
  readToolbarButtons,
  readLocalToolbarConfig,
  writeLocalToolbarConfig,
  detectProjectType,
  getAvailablePresetGroups,
  type ToolbarButton,
  type ToolbarItem
} from '../config/toolbarConfig'
import { getWindowIsolationContext, openProjectAndTrack, setWindowIsolationContext } from '../windows/editor'
import { buildSettingsAskAiTools, executeAskAiRemote } from './askAiRemote'
import { createCliModelsIpcHandlers } from './cliModelsIpc'
import { broadcastCliModelsStatus } from '../models/modelUpdateChecker'
import type { CliModelSharingConfig } from '../../shared/cliModelsTypes'
import { readProjectIsolationFlag, resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'
import { featureBusy, memoryService, peerStore, pipelineManager, pipelineServer, pipelineView, planService, subagents } from '../pipeline'
import { logEvent, registerIsolatedDiagnosticPath, unregisterIsolatedDiagnosticPath } from '../diagnostics'
import { evictCacheWithoutFlush, removeProjectEntriesFromGlobalCache } from '../pty/cliTools/sessionMetaCache'
import {
  confirmProjectIsolationSwitch,
  getProjectIsolationSwitchBlocker,
  switchProjectIsolationMode,
  type SwitchProjectIsolationResult
} from '../windows/projectIsolationSwitch'
import { parseMemoryApplyOps } from '../pipeline/mcp/memoryTools'
import { createRemotePeersIpcHandlers } from '../remote/peerIpc'
import { featureRefusal, featureSaveRefusal, projectFeatures, readFeatureLayers, requireFeature, writeGlobalFeatures, writePersonalFeatures } from '../config/features'
import { ALL_FEATURES_ON, applyFeatureLayerPatch, parseFeatureLayer, type FeatureLayerPatch, type FeatureName } from '../../shared/features'
import type { AnswerAction, RunControl } from '../pipeline/viewService'
import { orchestrators } from '../pipeline/orchestrators'
import { hydratePosixShellPath, isWindows, osDisplayName, waitForPosixShellPathHydration } from '../platform'
import { runGitStatus } from '../filetree/gitStatus'
import { searchProjectFileIndex } from '../filetree/fileIndex'
import { startNativeDrag } from '../filetree/nativeDrag'
import { ptyRegistry, pickerEditorMap, offerRestartAfterAccountChange } from '../pty/registry'
import { assertToolAllowedInProject, getRegisteredTools, getToolById, getDefaultTool, orderToolsWithDefault } from '../pty/cliTools/registry'
import { resolveImagePasteSequence } from '../pty/cliTools/types'
import {
  accountScopeFromIsolation,
  closeProjectAccountStorage,
  listAccounts,
  listAccountInfos,
  setAccountInPool,
  moveAccount,
  saveAccount,
  deleteAccount as deleteStoredAccount,
  updateAccount as updateStoredAccount,
  getActiveAccount,
  setActiveAccount
} from '../config/accountStorage'
import { initCliLogger, notifyLogObservers } from '../pty/cliTools/cliLogger'
import {
  closeProjectAccountManagerWindow,
  getAccountManagerIsolation,
  getAccountManagerWindow,
  isAccountManagerWindow
} from '../windows/accountManager'
import { closeProjectSessionPickerWindows, createSessionPickerWindow } from '../windows/sessionPicker'
import {
  closeProjectHistoryViewerWindows,
  historyViewerDataMap,
  openHistoryViewerIfScopeUnchanged
} from '../windows/historyViewer'
import {
  buildStartupPickerToolsAndSavedCandidates,
  createStartupPickerWindow,
  getStartupPickerContext,
  resolveStartupPicker,
  type StartupPickerCandidate
} from '../windows/startupPicker'
import {
  spawnButtonProcess,
  killButtonProcess
} from '../toolbar/processManager'
import { setEditorFileOpen, rebuildMenu } from '../menu'
import { createSettingsWindow } from '../windows/settings'
import { thinkingRegistry } from '../thinking/thinkingRegistry'
import { accountLoadedByUser } from '../accounts/accountSwitch'
import { tabActivity } from '../pty/tabActivity'
import { EVENT_MESSAGES_FIELD, EVENT_MESSAGES_KEY, eventMessagesEnabled } from '../pipeline/eventRelay'
import { viewerService } from '../viewer/viewerService'
import { webViewService } from '../webView/webViewService'
import { clampWebViewWidth } from '../../shared/webView'

// Helper: spawn one git subcommand, stream stdout/stderr lines, return success/error.
function runGitSubcommand(
  projectPath: string,
  args: string[],
  onLine: (line: string, stream: 'stdout' | 'stderr') => void
): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const proc = spawn('git', args, { cwd: projectPath })
    const stderrChunks: Buffer[] = []

    proc.stdout.on('data', (d: Buffer) => {
      d.toString()
        .split('\n')
        .filter((l: string) => l.length > 0)
        .forEach((l: string) => onLine(l, 'stdout'))
    })

    proc.stderr.on('data', (d: Buffer) => {
      stderrChunks.push(d)
      d.toString()
        .split('\n')
        .filter((l: string) => l.length > 0)
        .forEach((l: string) => onLine(l, 'stderr'))
    })

    proc.on('close', (code: number | null) => {
      if (code === 0) {
        resolve({ success: true })
      } else {
        const errMsg = Buffer.concat(stderrChunks).toString().trim()
        resolve({ success: false, error: errMsg || `git exited with code ${code}` })
      }
    })

    proc.on('error', (err: Error) => resolve({ success: false, error: err.message }))
  })
}

const TERMINAL_FONT_SCALE_FIELD: SettingsField = {
  key: CLI_FONT_SCALE_KEY,
  label: 'Terminal font scale (%)',
  description: 'Scales the global terminal font size for this CLI (50–200%).',
  type: 'number',
  default: DEFAULT_CLI_FONT_SCALE,
  min: MIN_CLI_FONT_SCALE,
  max: MAX_CLI_FONT_SCALE,
  step: CLI_FONT_SCALE_STEP
}

export function setupIpcHandlers(openProjects: Map<string, BrowserWindow>, remoteServer?: { forceReleaseTab: (tabId: string) => void; isTabLocked?: (tabId: string) => boolean; refreshProjects?: () => void }): void {
  const projectOf = (sender: Electron.WebContents): string | undefined => {
    const senderWin = BrowserWindow.fromWebContents(sender)
    return senderWin ? [...openProjects].find(([, win]) => win === senderWin)?.[0] : undefined
  }
  const senderIsolation = (sender: Electron.WebContents): ProjectIsolationContext | null => {
    const win = BrowserWindow.fromWebContents(sender)
    if (!win) return null
    const direct = getWindowIsolationContext(win)
    if (direct) return direct
    const linkedEditor = pickerEditorMap.get(win)
    if (linkedEditor) return getWindowIsolationContext(linkedEditor)
    const parent = win.getParentWindow?.()
    if (parent) {
      const parentCtx = getWindowIsolationContext(parent)
      if (parentCtx) return parentCtx
      const parentProject = [...openProjects].find(([, w]) => w === parent)?.[0]
      if (parentProject) return resolveProjectIsolationContext(parentProject)
    }
    const projectPath = projectOf(sender)
    return projectPath ? resolveProjectIsolationContext(projectPath) : null
  }
  const accountIsolationOf = (sender: Electron.WebContents): ProjectIsolationContext | undefined => {
    const win = BrowserWindow.fromWebContents(sender)
    if (!win) return undefined
    const amIso = getAccountManagerIsolation(win)
    if (amIso) return amIso
    if (isAccountManagerWindow(win)) return undefined
    return senderIsolation(sender) ?? undefined
  }
  const skillService = createSkillService({
    getActivatedTools,
    getStaleDays: () => getAppConfig().skills.staleDays,
    revealInFolder: (filePath) => shell.showItemInFolder(filePath),
    resolveIsolation: (projectPath) => {
      const win = openProjects.get(projectPath)
      return (win ? getWindowIsolationContext(win) : null) ?? resolveProjectIsolationContext(projectPath)
    }
  })
  /** Notify all editor windows that discovered skills or staleness settings changed. */
  function broadcastSkillsChanged(): void {
    for (const win of openProjects.values()) {
      if (!win.isDestroyed()) win.webContents.send('skills:changed')
    }
  }
  /** Notify all editor windows that terminal base font size or per-CLI font scale changed. */
  function broadcastTerminalFontConfig(): void {
    const payload = getTerminalFontConfig()
    for (const win of openProjects.values()) {
      if (!win.isDestroyed()) win.webContents.send('terminal:font-config-changed', payload)
    }
  }
  // Wire up CLI logger so any cliLog() call broadcasts to all renderer windows
  initCliLogger(() => openProjects.values())

  // ── Picker: open native folder dialog ──────────────────────────────────────
  ipcMain.handle('pick:select-folder', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return result.canceled ? null : result.filePaths[0]
  })

  // ── Picker: open a project path ─────────────────────────────────────────────
  ipcMain.handle('project:open', async (event, projectPath: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    const result = await openProjectAndTrack(
      projectPath,
      openProjects,
      () => remoteServer?.refreshProjects?.(),
      { parentWindow: senderWin ?? undefined }
    )

    if (result.success && senderWin && !senderWin.isDestroyed()) {
      // Close the picker that triggered this
      senderWin.close()
    }

    return result
  })

  // ── Picker: validate path exists (no side effects) ──────────────────────────
  ipcMain.handle('path:validate', (_event, projectPath: string): boolean => {
    return existsSync(projectPath)
  })

  // ── Picker: remove a stale project from recent list ─────────────────────────
  ipcMain.handle('state:remove-recent', (_event, projectPath: string): void => {
    removeRecentProject(projectPath)
  })

  // ── Editor: get project path for this window ────────────────────────────────
  ipcMain.handle('editor:get-project-path', event => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return null

    for (const [path, win] of openProjects) {
      if (win === senderWin) return path
    }
    return null
  })

  // ── Editor: get project isolation status for this window ───────────────────
  ipcMain.handle('editor:get-project-isolation', (event): { isolated: boolean } => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return { isolated: false }
    const ctx = getWindowIsolationContext(senderWin)
    if (ctx) return { isolated: ctx.isolated }
    const projectPath = projectOf(event.sender)
    return { isolated: projectPath ? readProjectIsolationFlag(projectPath) : false }
  })

  // ── App config: get ─────────────────────────────────────────────────────────
  ipcMain.handle('config:get', () => ({
    ...getAppConfig(),
    terminal: getTerminalFontConfig()
  }))

  // ── App state: get ──────────────────────────────────────────────────────────
  ipcMain.handle('state:get', () => getAppState())

  // ── Editor: get project panel settings (activePanelRatio, collapsedWidthPx) ─
  ipcMain.handle('editor:get-project-settings', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return { activePanelRatio: 0.75, collapsedWidthPx: 20, fileTreeWidth: 250 }

    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        const s = readProjectSettings(projectPath)
        return {
          activePanelRatio: s.activePanelRatio,
          editorSplitRatio: s.editorSplitRatio,
          collapsedWidthPx: s.collapsedWidthPx,
          fileTreeWidth: s.fileTreeWidth,
          editorSaveMode: s.editorSaveMode
        }
      }
    }
    return { activePanelRatio: 0.75, collapsedWidthPx: 20, fileTreeWidth: 250 }
  })

  // ── Editor: save panel split ratio (per-project) and optional global swap flag
  ipcMain.handle(
    'editor:save-panel-split',
    (
      event,
      payload: { activePanelRatio?: number; editorSplitRatio?: number; swapPanelsOnFocus?: boolean }
    ) => {
      const senderWin = BrowserWindow.fromWebContents(event.sender)
      if (senderWin) {
        for (const [projectPath, win] of openProjects) {
          if (win === senderWin) {
            const s = readProjectSettings(projectPath)
            if (typeof payload.activePanelRatio === 'number') {
              s.activePanelRatio = payload.activePanelRatio
            }
            if (typeof payload.editorSplitRatio === 'number') {
              s.editorSplitRatio = payload.editorSplitRatio
            }
            writeProjectSettings(projectPath, s)
            break
          }
        }
      }
      if (typeof payload.swapPanelsOnFocus === 'boolean') {
        const cfg = getAppConfig()
        if (cfg.editor.swapPanelsOnFocus !== payload.swapPanelsOnFocus) {
          updateAppConfig({ editor: { ...cfg.editor, swapPanelsOnFocus: payload.swapPanelsOnFocus } })
          const nextEditor = getAppConfig().editor
          for (const [, win] of openProjects) {
            if (!win.isDestroyed()) win.webContents.send('editor:config-changed', nextEditor)
          }
        }
      }
    }
  )

  // ── Editor: save per-project save mode ───────────────────────────────────────
  ipcMain.handle('editor:save-project-save-mode', (event, mode: EditorSaveMode) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return

    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        const s = readProjectSettings(projectPath)
        s.editorSaveMode = mode
        writeProjectSettings(projectPath, s)
        return
      }
    }
  })

  // ── Editor: save file tree width to project settings ──────────────────────────
  ipcMain.handle('editor:save-file-tree-width', (event, width: number) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return

    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        const s = readProjectSettings(projectPath)
        s.fileTreeWidth = width
        writeProjectSettings(projectPath, s)
        return
      }
    }
  })

  // ── Editor: preview base URL for serving project media files ──────────────────
  ipcMain.handle('editor:get-preview-base-url', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return null

    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        return viewerService.getPreviewBaseUrl(projectPath)
      }
    }
    return null
  })

  // ── Editor: save gallery mode (global) / width (per-project) ──────────────────
  ipcMain.handle(
    'editor:save-gallery-settings',
    (event, payload: { galleryMode?: GalleryMode; galleryWidth?: number }) => {
      if (payload.galleryMode === 'hidden' || payload.galleryMode === 'shown' || payload.galleryMode === 'auto') {
        const cfg = getAppConfig()
        updateAppConfig({ ui: { ...cfg.ui, galleryMode: payload.galleryMode } })
      }
      if (typeof payload.galleryWidth === 'number' && Number.isFinite(payload.galleryWidth)) {
        const senderWin = BrowserWindow.fromWebContents(event.sender)
        if (!senderWin) return
        for (const [projectPath, win] of openProjects) {
          if (win === senderWin) {
            const s = readProjectSettings(projectPath)
            s.galleryWidth = payload.galleryWidth
            writeProjectSettings(projectPath, s)
            return
          }
        }
      }
    }
  )

  // ── Editor: save docked Web View column width (per-project) ───────────────────
  ipcMain.handle('editor:save-webview-width', (event, width: number) => {
    if (typeof width !== 'number' || !Number.isFinite(width)) return
    const projectPath = projectOf(event.sender)
    if (!projectPath) return
    const s = readProjectSettings(projectPath)
    s.webViewWidth = clampWebViewWidth(width)
    writeProjectSettings(projectPath, s)
  })

  // ── Editor: save log panel height to app config ────────────────────────────────
  ipcMain.handle('editor:save-log-panel-height', (_event, height: number) => {
    const cfg = getAppConfig()
    updateAppConfig({ ui: { ...cfg.ui, logPanelExpandedHeightPx: height } })
  })

  // ── File tree: OS-level drag of a file or folder out of the tree ────────────
  ipcMain.on('filetree:start-drag', (event, path: string) => {
    void startNativeDrag(event.sender, path)
  })

  // ── File tree: read a single directory level ─────────────────────────────────
  // Returns sorted TreeNode[]: directories first, then files, alphabetical within each group.
  // Dot-prefixed entries are excluded. relativePath uses forward slashes for git comparison.
  ipcMain.handle('filetree:read-dir', (event, dirPath: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    let projectPath = ''
    for (const [p, win] of openProjects) {
      if (win === senderWin) {
        projectPath = p
        break
      }
    }

    try {
      const entries = readdirSync(dirPath, { withFileTypes: true })
      const filtered = entries.filter((e) => !e.name.startsWith('.'))

      const dirs = filtered
        .filter((e) => e.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))
      const files = filtered
        .filter((e) => !e.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))

      return [...dirs, ...files].map((entry) => {
        const fullPath = join(dirPath, entry.name)
        const relativePath = projectPath
          ? fullPath.slice(projectPath.length + 1).replace(/\\/g, '/')
          : entry.name
        return {
          name: entry.name,
          path: fullPath,
          relativePath,
          type: entry.isDirectory() ? 'directory' : 'file'
        }
      })
    } catch {
      return []
    }
  })

  // ── File tree: search the in-memory background index ────────────────────────
  ipcMain.handle('filetree:search-files', (event, query: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    for (const [p, win] of openProjects) {
      if (win === senderWin) {
        return searchProjectFileIndex(p, query)
      }
    }
    return { ready: false, files: [] }
  })

  // ── File tree: git status for the current window's project ──────────────────
  ipcMain.handle('filetree:git-status', async (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        return runGitStatus(projectPath)
      }
    }
    return { available: false, changed: [], deleted: [] }
  })

  // ── Terminal: choose and create initial tabs ────────────────────────────────
  ipcMain.handle('terminal:create-initial', async (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return null
    const ptyMgr = ptyRegistry.get(senderWin)
    if (!ptyMgr) return null
    let projectPath = ''
    for (const [p, win] of openProjects) {
      if (win === senderWin) { projectPath = p; break }
    }

    const startupOptions = ptyMgr.consumeStartupOptions()
    const restoreEnabled = ptyMgr.isGlobalProjectStateEnabled()
    const isolationCtx = ptyMgr.getIsolationContext()
    const isolated = isolationCtx.isolated
    const activatedTools = getActivatedTools()
    if (activatedTools.length === 0 && !startupOptions.toolId) {
      const { openCliToolsWindow } = await import('../windows/cliTools')
      const cliWin = openCliToolsWindow(senderWin)
      await new Promise<void>((resolve) => {
        const onIpc = (): void => { cliWin.removeListener('closed', onClose); resolve() }
        const onClose = (): void => { ipcMain.removeListener('cli-tools:closed', onIpc); resolve() }
        ipcMain.once('cli-tools:closed', onIpc)
        cliWin.once('closed', onClose)
      })
    }

    const activated = getActivatedTools()
    const globalDefaultId = getDefaultToolId()
    const saved = projectPath && restoreEnabled && !startupOptions.noRestore
      ? loadProjectOpenSessions(projectPath, isolationCtx)
      : null
    const savedTabs = saved?.tabs
      .map((entry) => ({ ...entry, toolId: entry.toolId ?? 'claude-code' }))
      .filter((entry) => !!entry.sessionId) ?? []
    const { tools: selectableTools, defaultToolId, savedCandidates } =
      buildStartupPickerToolsAndSavedCandidates({
        registeredTools: getRegisteredTools(),
        activatedTools: activated,
        globalDefaultId,
        startupToolId: startupOptions.toolId,
        isolated,
        savedTabs,
        resolveToolById: getToolById
      })
    let candidates: StartupPickerCandidate[]

    if (savedTabs.length > 0) {
      candidates = savedCandidates
    } else {
      const scanned = await Promise.all(activated.map(async (toolId) => {
        const tool = getToolById(toolId)
        if (!tool) return []
        if (!assertToolAllowedInProject(tool, isolated).allowed) return []
        try {
          const sessions = await tool.scanSessions(projectPath, isolationCtx)
          return sessions.map((session) => ({
            sessionId: session.sessionId,
            title: session.slug,
            toolId: tool.id,
            key: `recent:${tool.id}:${session.sessionId}`,
            firstMessage: session.firstMessage ?? '',
            mtime: session.lastModified.getTime(),
            toolName: tool.name,
            available: true
          }))
        } catch {
          return []
        }
      }))
      candidates = scanned.flat().sort((a, b) => b.mtime - a.mtime).slice(0, 5)
    }

    const initialSessionKey = candidates[0]?.key ?? null
    const selection = await createStartupPickerWindow({
      editorWin: senderWin,
      projectPath,
      candidates,
      tools: selectableTools,
      defaultToolId,
      initialSessionKey
    })
    if (senderWin.isDestroyed()) return null
    const result = await ptyMgr.createInitialTabs(selection.sessions, selection.newToolId, activated)

    return result
  })

  ipcMain.handle('startup-picker:get-data', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return null
    const context = getStartupPickerContext(win)
    if (!context) return null
    return {
      candidates: context.candidates,
      tools: context.tools,
      defaultToolId: context.defaultToolId,
      initialSessionKey: context.initialSessionKey
    }
  })

  ipcMain.handle('startup-picker:get-history', async (event, sessionKey: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return []
    const context = getStartupPickerContext(win)
    const candidate = context?.candidates.find((entry) => entry.key === sessionKey)
    if (!context || !candidate?.sessionId || !candidate.available) return []
    const tool = getToolById(candidate.toolId)
    if (!tool?.getSessionHistory) return []
    const isolationCtx = getWindowIsolationContext(context.editorWin) ?? resolveProjectIsolationContext(context.projectPath)
    try {
      return await tool.getSessionHistory(context.projectPath, candidate.sessionId, isolationCtx)
    } catch {
      return []
    }
  })

  ipcMain.handle('startup-picker:confirm', (event, selectedKeys: string[], newToolId: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) resolveStartupPicker(win, selectedKeys, newToolId)
  })

  // ── Terminal: create new session tab ─────────────────────────────────────────
  ipcMain.handle('terminal:create-new', async (event, toolId?: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return null
    const ptyMgr = ptyRegistry.get(senderWin)
    if (!ptyMgr) return null
    return ptyMgr.createNewSessionTab(toolId, getActivatedTools())
  })

  // ── Terminal: resume a session by ID ─────────────────────────────────────────
  ipcMain.handle('terminal:resume-session', async (event, sessionId: string, toolId?: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return null
    const ptyMgr = ptyRegistry.get(senderWin)
    if (!ptyMgr) return null
    return ptyMgr.resumeSessionTab(sessionId, toolId, getActivatedTools())
  })

  const writeTerminalUserInput = (
    ptyMgr: { write: (tabId: string, data: string) => void } | undefined,
    tabId: string,
    data: string
  ): void => {
    ptyMgr?.write(tabId, data)
    orchestrators.userInput(tabId, data)
    tabActivity.input(tabId, data)
  }

  // ── Terminal: write data to PTY (fire-and-forget) ─────────────────────────────
  ipcMain.on('terminal:write', (event, tabId: string, data: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return
    writeTerminalUserInput(ptyRegistry.get(senderWin), tabId, data)
  })

  // ── Terminal: paste clipboard image into active AI CLI (fire-and-forget) ─────
  ipcMain.on('terminal:paste-image', (event, tabId: unknown) => {
    if (typeof tabId !== 'string' || tabId.length === 0) return
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return
    if (remoteServer?.isTabLocked?.(tabId)) return
    const ptyMgr = ptyRegistry.get(senderWin)
    if (!ptyMgr) return
    const tool = ptyMgr.getTabTool(tabId)
    const seq = resolveImagePasteSequence(tool)
    if (!seq) return
    writeTerminalUserInput(ptyMgr, tabId, seq)
  })

  // ── Terminal: resize PTY (fire-and-forget) ────────────────────────────────────
  ipcMain.on('terminal:resize', (event, tabId: string, cols: number, rows: number) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return
    // A tab taken by a remote client keeps the client's size; the desktop fits it again when the tab is given back.
    if (remoteServer?.isTabLocked?.(tabId)) return
    ptyRegistry.get(senderWin)?.resize(tabId, cols, rows)
  })

  // ── Terminal: open link/path clicked with Ctrl ────────────────────────────────
  ipcMain.handle('terminal:open-link', async (event, target: string) => {
    if (typeof target !== 'string') return { opened: false, reason: 'invalid' }
    const projectPath = projectOf(event.sender) ?? null
    return openTerminalTarget(target, projectPath)
  })

  // ── Terminal: close a single tab (kill PTY) ──────────────────────────────────
  ipcMain.on('terminal:close-tab', (event, tabId: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return
    ptyRegistry.get(senderWin)?.closeTab(tabId)
  })

  // ── Terminal: get current tabs ────────────────────────────────────────────────
  ipcMain.handle('terminal:get-tabs', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return []
    return ptyRegistry.get(senderWin)?.getTabs() ?? []
  })

  // ── Terminal: create new session with prompt ──────────────────────────────────
  ipcMain.handle('terminal:create-with-prompt', async (event, toolId: string | undefined, prompt: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return null
    const ptyMgr = ptyRegistry.get(senderWin)
    if (!ptyMgr) return null
    const tabInfo = await ptyMgr.createNewSessionWithPrompt(prompt, toolId, getActivatedTools())
    senderWin.webContents.send('terminal:new-tab', tabInfo)
    return tabInfo
  })

  // ── Pipeline: run view and controls (overlay) ─────────────────────────────────
  // A feature turned off in Settings (docs/task-tracker-implementation.md §10): reads throw
  // the "turned off in Settings" error, controls and writes answer it as their error text.
  const projectWith = (event: Electron.IpcMainInvokeEvent, feature: FeatureName): string | undefined => {
    const projectPath = projectOf(event.sender)
    if (projectPath) requireFeature(projectPath, feature)
    return projectPath
  }
  ipcMain.handle('pipeline:get-run', (event) => {
    const projectPath = projectWith(event, 'pipelines')
    return projectPath ? pipelineView.snapshot(projectPath) : null
  })
  ipcMain.handle('pipeline:control', async (event, action: RunControl) => {
    const projectPath = projectOf(event.sender)
    if (!projectPath) return 'No project.'
    return featureRefusal(projectPath, 'pipelines') ?? pipelineView.control(projectPath, action)
  })
  ipcMain.handle('pipeline:answer', async (event, escalationId: string, action: AnswerAction, text: string) => {
    const projectPath = projectOf(event.sender)
    if (!projectPath) return 'No project.'
    return featureRefusal(projectPath, 'pipelines') ?? pipelineView.answer(projectPath, escalationId, action, text)
  })
  ipcMain.handle('pipeline:get-transcript', (event, runId: string, node: string, visit: number) => {
    const projectPath = projectWith(event, 'pipelines')
    return projectPath ? pipelineView.transcript(projectPath, runId, node, visit) : []
  })
  ipcMain.handle('pipeline:get-agent-input', (event, runId: string, node: string, visit: number) => {
    const projectPath = projectWith(event, 'pipelines')
    return projectPath ? pipelineView.agentInputs(projectPath, runId, node, visit) : []
  })
  ipcMain.handle('pipeline:get-check-log', (event, runId: string, node: string, visit: number) => {
    const projectPath = projectWith(event, 'pipelines')
    return projectPath ? pipelineView.checkLog(projectPath, runId, node, visit) : ''
  })
  ipcMain.handle('pipeline:get-output', (event, runId: string, node: string, visit: number) => {
    const projectPath = projectWith(event, 'pipelines')
    return projectPath ? pipelineView.output(projectPath, runId, node, visit) : null
  })
  // ── Plans: the plan tab ─────────────────────────────────────────────────────────
  ipcMain.handle('plan:get', (event) => {
    const projectPath = projectWith(event, 'plans')
    return projectPath ? planService.snapshot(projectPath) : null
  })
  ipcMain.handle('plan:control', async (event, action: string, options: { planId?: string; note?: string; redecide?: boolean }) => {
    const projectPath = projectOf(event.sender)
    if (!projectPath) return 'No project.'
    // With pipelines off, "run" is refused by the plan service itself, with the reason.
    return featureRefusal(projectPath, 'plans') ?? planService.control(projectPath, action, options ?? {})
  })
  ipcMain.handle('plan:run-snapshot', (event, runId: string) => {
    const projectPath = projectWith(event, 'plans')
    return projectPath ? planService.runSnapshot(projectPath, runId) : null
  })
  ipcMain.handle('plan:decision', (event, planId: string, decision: number) => {
    const projectPath = projectWith(event, 'plans')
    return projectPath ? planService.decisionRecord(projectPath, planId, decision) : null
  })
  ipcMain.handle('pipeline:get-report', (event, runId: string) => {
    const projectPath = projectWith(event, 'pipelines')
    return projectPath ? pipelineView.report(projectPath, runId) : null
  })
  // ── Pipeline memory: lessons, candidates & health notes ────────────────────────
  ipcMain.handle('pipeline-memory:get', async (event) => {
    const projectPath = projectWith(event, 'pipelines')
    return projectPath ? memoryService.snapshot(projectPath) : null
  })
  ipcMain.handle('pipeline-memory:apply', async (event, ops: unknown, baseRevision?: unknown) => {
    const projectPath = projectOf(event.sender)
    if (!projectPath) return { ok: false as const, error: 'No project.' }
    const refused = featureRefusal(projectPath, 'pipelines')
    if (refused) return { ok: false as const, error: refused }
    try {
      const parsedOps = parseMemoryApplyOps(ops)
      let parsedRevision: number | undefined
      if (baseRevision !== undefined && baseRevision !== null) {
        if (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 0) {
          return { ok: false as const, error: '"baseRevision" must be a non-negative integer.' }
        }
        parsedRevision = baseRevision
      }
      const result = await memoryService.apply(projectPath, parsedOps, { baseRevision: parsedRevision, actor: 'user' })
      return { ok: true as const, result }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('subagent:list', (event) => {
    const projectPath = projectOf(event.sender)
    return projectPath ? subagents.getProjectUiStates(projectPath) : []
  })

  // ── CLI tools: list registered tools ──────────────────────────────────────────
  ipcMain.handle('cli-tools:list', (event) => {
    const isolated = Boolean(senderIsolation(event.sender)?.isolated)
    return orderToolsWithDefault(getRegisteredTools(), getDefaultToolId()).map((t) => {
      const check = assertToolAllowedInProject(t, isolated)
      return {
        id: t.id,
        name: t.name,
        supportsIsolation: t.supportsIsolation !== false,
        ...(t.supportsIsolation === false
          ? { isolationUnsupportedReason: t.isolationUnsupportedReason ?? `${t.name} is not supported in Isolated projects.` }
          : {}),
        ...(!check.allowed ? { disabledInProject: true, disabledReason: check.reason } : {})
      }
    })
  })

  // ── CLI tools: get activated list ─────────────────────────────────────────────
  ipcMain.handle('cli-tools:get-activated', () => getActivatedTools())

  // ── CLI tools: get all with activation state ───────────────────────────────────
  ipcMain.handle('cli-tools:get-all', async () => {
    const activated = getActivatedTools()
    const effectiveDefaultId = activated.length > 0 ? getDefaultTool(activated, getDefaultToolId()).id : null
    return getRegisteredTools().map((t) => ({
      id: t.id,
      name: t.name,
      installUrl: t.installUrl ?? null,
      activated: activated.includes(t.id),
      isDefault: t.id === effectiveDefaultId
    }))
  })

  // ── CLI tools: activate ───────────────────────────────────────────────────────
  ipcMain.handle('cli-tools:activate', async (_e, toolId: string) => {
    const tool = getToolById(toolId)
    if (!tool) return { ok: false, error: 'Unknown tool' }
    try {
      const checkProblem = async (): Promise<string | null> =>
        tool.installProblem ? await tool.installProblem() : (await tool.isInstalled() ? null : 'Not found in PATH')
      await waitForPosixShellPathHydration()
      let problem = await checkProblem()
      if (problem && !isWindows) {
        const refreshed = await hydratePosixShellPath()
        if (refreshed.updated) problem = await checkProblem()
      }
      if (problem) return { ok: false, error: problem }
      const current = getActivatedTools()
      if (!current.includes(toolId)) {
        setActivatedTools([...current, toolId])
        broadcastSkillsChanged()
        broadcastCliModelsStatus({ onlyIfChanged: true })
      }
      rebuildMenu()
      return { ok: true }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  })

  // ── CLI tools: deactivate ─────────────────────────────────────────────────────
  ipcMain.handle('cli-tools:deactivate', (_e, toolId: string) => {
    const current = getActivatedTools()
    const next = current.filter((id) => id !== toolId)
    setActivatedTools(next)
    rebuildMenu()
    if (next.length !== current.length) {
      broadcastSkillsChanged()
      broadcastCliModelsStatus({ onlyIfChanged: true })
    }
  })

  // ── CLI shared models (allowlist, catalog refresh, status summary) ────────────
  const cliModelsIpc = createCliModelsIpcHandlers()
  ipcMain.handle('cli-models:get-state', () => cliModelsIpc.getState())
  ipcMain.handle('cli-models:update-config', (_e, toolId: string, patch: Partial<CliModelSharingConfig>) =>
    cliModelsIpc.updateConfig(toolId, patch)
  )
  ipcMain.handle('cli-models:refresh', (_e, toolId: string) => cliModelsIpc.refresh(toolId))
  ipcMain.handle('cli-models:mark-seen', (_e, toolId: string) => cliModelsIpc.markSeen(toolId))
  ipcMain.handle('cli-models:get-summary', () => cliModelsIpc.getSummary())

  // ── CLI tools: set global default ─────────────────────────────────────────────
  ipcMain.handle('cli-tools:set-default', (_e, toolId: string) => {
    const activated = getActivatedTools()
    if (!activated.includes(toolId) || !getToolById(toolId)) return
    setDefaultToolId(toolId)
    rebuildMenu()
  })

  // ── Tool settings: get all ────────────────────────────────────────────────────
  ipcMain.handle('tool-settings:get-all', async () => {
    const activated = getActivatedTools()
    const results = []
    for (const tool of orderToolsWithDefault(getRegisteredTools(), getDefaultToolId())) {
      if (!activated.includes(tool.id)) continue
      // Every CLI can be an orchestrator: the pipeline event messages setting is common to all,
      // as is AIDE's MCP server for the CLIs that declare whether they can take it,
      // and the per-CLI terminal font scale.
      const mcpField = aideMcpField(tool)
      const fields = [
        ...(tool.settingsFields?.() ?? []),
        ...(mcpField ? [mcpField] : []),
        EVENT_MESSAGES_FIELD,
        TERMINAL_FONT_SCALE_FIELD
      ]
      const values = {
        ...(tool.getSettings ? await tool.getSettings() : {}),
        ...(mcpField ? { [AIDE_MCP_KEY]: aideMcpEnabled(tool) } : {}),
        [EVENT_MESSAGES_KEY]: eventMessagesEnabled(tool.id),
        [CLI_FONT_SCALE_KEY]: sanitizeFontScale(getToolConfig(tool.id)[CLI_FONT_SCALE_KEY])
      }
      results.push({ toolId: tool.id, name: tool.name, fields, values })
    }
    return results
  })

  // ── Tool settings: update (serialized per toolId so concurrent partial patches merge atomically) ──
  const toolSettingsQueues = new Map<string, Promise<void>>()
  const enqueueToolSettingsUpdate = (toolId: string, fn: () => Promise<void>): Promise<void> => {
    const prev = toolSettingsQueues.get(toolId) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    toolSettingsQueues.set(toolId, next)
    return next
  }

  ipcMain.handle('tool-settings:update', (_e, toolId: string, values: Record<string, unknown>) =>
    enqueueToolSettingsUpdate(toolId, async () => {
      const tool = getToolById(toolId)
      const prevConfig = { ...getToolConfig(toolId) }
      const {
        [EVENT_MESSAGES_KEY]: eventMessages,
        [AIDE_MCP_KEY]: aideMcp,
        [CLI_FONT_SCALE_KEY]: terminalFontScale,
        ...own
      } = values
      if (Object.keys(own).length > 0 && tool?.updateSettings) {
        const currentOwn = tool.getSettings ? await tool.getSettings() : {}
        await tool.updateSettings({ ...currentOwn, ...own })
      }
      // Tools replace their config with what they are given, so the common settings are written after them.
      const effectiveEventMessages =
        eventMessages !== undefined ? eventMessages === true : prevConfig[EVENT_MESSAGES_KEY]
      if (effectiveEventMessages !== undefined) {
        updateToolConfig(toolId, { ...getToolConfig(toolId), [EVENT_MESSAGES_KEY]: effectiveEventMessages })
      }
      const effectiveAideMcp =
        aideMcp !== undefined ? aideMcp === true : prevConfig[AIDE_MCP_KEY]
      if (effectiveAideMcp !== undefined && tool?.aideMcp?.supported) {
        updateToolConfig(toolId, { ...getToolConfig(toolId), [AIDE_MCP_KEY]: effectiveAideMcp })
      }
      if (terminalFontScale !== undefined) {
        updateToolConfig(toolId, {
          ...getToolConfig(toolId),
          [CLI_FONT_SCALE_KEY]: sanitizeFontScale(terminalFontScale)
        })
        broadcastTerminalFontConfig()
      } else if (prevConfig[CLI_FONT_SCALE_KEY] !== undefined) {
        updateToolConfig(toolId, {
          ...getToolConfig(toolId),
          [CLI_FONT_SCALE_KEY]: sanitizeFontScale(prevConfig[CLI_FONT_SCALE_KEY])
        })
      }
    })
  )

  // ── Project settings: get default tool ───────────────────────────────────────
  ipcMain.handle('project-settings:get-default-tool', () => getDefaultToolId())

  // ── Terminal: open session picker window ──────────────────────────────────────
  ipcMain.on('terminal:open-session-picker', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return
    createSessionPickerWindow(senderWin)
  })

  // ── Terminal: open history viewer directly for a session ──────────────────────
  ipcMain.on('terminal:open-history', async (event, sessionId: string, toolId: string, sessionTitle: string) => {
    const editorWin = BrowserWindow.fromWebContents(event.sender)
    if (!editorWin) return

    let projectPath: string | undefined
    for (const [p, w] of openProjects) {
      if (w === editorWin) { projectPath = p; break }
    }
    if (!projectPath) return

    const tool = getToolById(toolId)
    if (!tool?.getSessionHistory) return

    await openHistoryViewerIfScopeUnchanged({
      projectPath,
      sessionId,
      toolId,
      title: sessionTitle || 'Session History',
      editorWin,
      getWindowIsolation: getWindowIsolationContext,
      resolveIsolation: resolveProjectIsolationContext,
      loadEntries: (proj, sid, iso) => tool.getSessionHistory!(proj, sid, iso)
    })
  })

  // ── Session picker: get sessions (all activated tools + open tabs) ────────────
  ipcMain.handle('session-picker:get-sessions', async (event, offset: number = 0, limit: number = 30) => {
    const pickerWin = BrowserWindow.fromWebContents(event.sender)
    if (!pickerWin) return { sessions: [], openTabs: [], total: 0 }

    const editorWin = pickerEditorMap.get(pickerWin)
    if (!editorWin) return { sessions: [], openTabs: [], total: 0 }

    const ptyMgr = ptyRegistry.get(editorWin)
    const openTabs = ptyMgr?.getTabs() ?? []

    let projectPath: string | undefined
    for (const [p, w] of openProjects) {
      if (w === editorWin) { projectPath = p; break }
    }

    if (!projectPath) return { sessions: [], openTabs, total: 0 }

    const activated = getActivatedTools()
    const isolationCtx = getWindowIsolationContext(editorWin) ?? resolveProjectIsolationContext(projectPath)
    const allSessions: Array<{ sessionId: string; summary: string; firstMessage: string; title: string; mtime: number; toolId: string }> = []

    for (const toolId of activated) {
      const tool = getToolById(toolId)
      if (!tool) continue
      if (!assertToolAllowedInProject(tool, isolationCtx.isolated).allowed) continue
      try {
        const toolSessions = await tool.scanSessions(projectPath, isolationCtx)
        for (const s of toolSessions) {
          allSessions.push({
            sessionId: s.sessionId,
            summary: s.summary ?? '',
            firstMessage: s.firstMessage ?? '',
            title: s.slug,
            mtime: s.lastModified.getTime(),
            toolId: tool.id
          })
        }
      } catch { /* skip tools that fail to scan */ }
    }

    allSessions.sort((a, b) => b.mtime - a.mtime)
    const total = allSessions.length

    return { sessions: allSessions.slice(offset, offset + limit), openTabs, total }
  })

  // ── Session picker: get session preview messages ──────────────────────────────
  ipcMain.handle('session-picker:get-preview', async (event, sessionId: string, toolId: string) => {
    const pickerWin = BrowserWindow.fromWebContents(event.sender)
    if (!pickerWin) return []

    const editorWin = pickerEditorMap.get(pickerWin)
    if (!editorWin) return []

    let projectPath: string | undefined
    for (const [p, w] of openProjects) {
      if (w === editorWin) { projectPath = p; break }
    }
    if (!projectPath) return []

    const tool = getToolById(toolId)
    if (!tool?.getSessionPreview) return []
    const isolationCtx = getWindowIsolationContext(editorWin) ?? resolveProjectIsolationContext(projectPath)

    return tool.getSessionPreview(projectPath, sessionId, isolationCtx)
  })

  // ── Session picker: open history viewer window ───────────────────────────────
  ipcMain.on('session-picker:open-history', async (event, sessionId: string, toolId: string, sessionTitle: string) => {
    const pickerWin = BrowserWindow.fromWebContents(event.sender)
    if (!pickerWin) return

    const editorWin = pickerEditorMap.get(pickerWin)
    if (!editorWin) return

    let projectPath: string | undefined
    for (const [p, w] of openProjects) {
      if (w === editorWin) { projectPath = p; break }
    }
    if (!projectPath) return

    const tool = getToolById(toolId)
    if (!tool?.getSessionHistory) return

    await openHistoryViewerIfScopeUnchanged({
      projectPath,
      sessionId,
      toolId,
      title: sessionTitle || 'Session History',
      editorWin,
      getWindowIsolation: getWindowIsolationContext,
      resolveIsolation: resolveProjectIsolationContext,
      loadEntries: (proj, sid, iso) => tool.getSessionHistory!(proj, sid, iso)
    })
  })

  // ── History viewer: get data ──────────────────────────────────────────────────
  ipcMain.handle('history-viewer:get-data', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { title: '', toolName: '', entries: [] }
    const ctx = historyViewerDataMap.get(win)
    if (!ctx) return { title: '', toolName: '', entries: [] }
    const tool = getToolById(ctx.toolId)
    return { title: ctx.title, toolName: tool?.name ?? ctx.toolId, entries: ctx.entries }
  })

  // ── Session picker: switch to already-open tab ────────────────────────────────
  ipcMain.on('session-picker:switch-tab', (event, tabId: string) => {
    const pickerWin = BrowserWindow.fromWebContents(event.sender)
    if (!pickerWin) return
    const editorWin = pickerEditorMap.get(pickerWin)
    if (editorWin && !editorWin.isDestroyed()) {
      editorWin.webContents.send('terminal:switch-tab', { tabId })
    }
    pickerWin.close()
  })

  // ── Session picker: resume session (create new tab) ───────────────────────────
  ipcMain.handle('session-picker:resume-session', async (event, sessionId: string, toolId?: string) => {
    const pickerWin = BrowserWindow.fromWebContents(event.sender)
    if (!pickerWin) return
    const editorWin = pickerEditorMap.get(pickerWin)
    if (!editorWin || editorWin.isDestroyed()) return

    const ptyMgr = ptyRegistry.get(editorWin)
    if (!ptyMgr) return

    const tabInfo = await ptyMgr.resumeSessionTab(sessionId, toolId, getActivatedTools())
    editorWin.webContents.send('terminal:new-tab', tabInfo)
    pickerWin.close()
  })

  // ── Editor: read file sync (content + mtime + size) ────────────────────────────
  ipcMain.on('editor:read-file-sync', (event, filePath: string) => {
    try {
      const stat = statSync(filePath)
      // Fast path for known binary media (images, audio, video, pdf): skip reading into memory
      if (isBinaryMediaKind(getMediaKind(filePath))) {
        event.returnValue = { content: '', mtime: stat.mtimeMs, size: stat.size, isBinary: true }
        return
      }
      // Probe first 512 bytes for a NUL byte before reading the whole file
      const probeLen = Math.min(512, stat.size)
      if (probeLen > 0) {
        const probe = Buffer.allocUnsafe(probeLen)
        const fd = openSync(filePath, 'r')
        try {
          readSync(fd, probe, 0, probeLen, 0)
        } finally {
          closeSync(fd)
        }
        if (probe.includes(0)) {
          event.returnValue = { content: '', mtime: stat.mtimeMs, size: stat.size, isBinary: true }
          return
        }
      }
      const content = readFileSync(filePath, 'utf-8')
      event.returnValue = { content, mtime: stat.mtimeMs, size: stat.size, isBinary: false }
    } catch (err) {
      event.returnValue = { error: (err as Error).message }
    }
  })

  // ── Editor: write file sync (returns new mtime) ────────────────────────────────
  ipcMain.on('editor:write-file-sync', (event, filePath: string, content: string) => {
    try {
      writeFileSync(filePath, content, 'utf-8')
      const stat = statSync(filePath)
      event.returnValue = { mtime: stat.mtimeMs }
    } catch (err) {
      event.returnValue = { error: (err as Error).message }
    }
  })

  // ── Editor: git show HEAD:<relPath> ───────────────────────────────────────────
  // Returns { content } on success, or { error: 'untracked' | 'other' } on failure.
  ipcMain.handle('editor:git-show-head', async (event, relPath: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    let projectPath = ''
    for (const [p, win] of openProjects) {
      if (win === senderWin) {
        projectPath = p
        break
      }
    }
    if (!projectPath) return { error: 'other' as const }

    return new Promise<{ content: string } | { error: 'untracked' | 'other' }>((resolve) => {
      const proc = spawn('git', ['show', `HEAD:${relPath}`], { cwd: projectPath })
      const chunks: Buffer[] = []
      const errChunks: Buffer[] = []
      proc.stdout.on('data', (d: Buffer) => chunks.push(d))
      proc.stderr.on('data', (d: Buffer) => errChunks.push(d))
      proc.on('close', (code) => {
        if (code !== 0) {
          const errMsg = Buffer.concat(errChunks).toString()
          if (
            errMsg.includes('exists on disk') ||
            errMsg.includes('did not match any') ||
            errMsg.includes('does not exist')
          ) {
            resolve({ error: 'untracked' })
          } else {
            resolve({ error: 'other' })
          }
        } else {
          resolve({ content: Buffer.concat(chunks).toString('utf-8') })
        }
      })
      proc.on('error', () => resolve({ error: 'other' }))
    })
  })

  // ── Toolbar: get info (buttons + projectType + suggestedType) ────────────────
  ipcMain.handle('toolbar:get-info', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return { buttons: [], projectType: '', suggestedType: null }
    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        const localConfig = readLocalToolbarConfig(projectPath)
        const projectType = localConfig.projectType ?? ''
        const buttons = readToolbarButtons(projectPath)
        const suggestedType = projectType === '' ? detectProjectType(projectPath) : null
        return { buttons, projectType, suggestedType }
      }
    }
    return { buttons: [], projectType: '', suggestedType: null }
  })

  // ── Toolbar: get all preset groups ───────────────────────────────────────────
  ipcMain.handle('toolbar:get-presets', () => getAvailablePresetGroups())

  // ── Toolbar: save current user's buttons ────────────────────────────────────
  ipcMain.handle('toolbar:save-buttons', (event, buttons: ToolbarItem[]) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return []
    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        const localConfig = readLocalToolbarConfig(projectPath)
        localConfig.buttons = buttons
        writeLocalToolbarConfig(projectPath, localConfig)
        return readToolbarButtons(projectPath)
      }
    }
    return []
  })

  // ── Toolbar: set project type in the current user's config ──────────────────
  ipcMain.handle('toolbar:set-project-type', (event, type: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return
    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        const localConfig = readLocalToolbarConfig(projectPath)
        localConfig.projectType = type
        writeLocalToolbarConfig(projectPath, localConfig)
        return
      }
    }
  })

  // ── Toolbar: run a button process ─────────────────────────────────────────────
  ipcMain.handle('toolbar:run-button', (event, buttonId: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return { success: false, error: 'No window' }
    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        const items = readToolbarButtons(projectPath)
        const button = items.find((b): b is ToolbarButton => !('type' in b) && b.id === buttonId)
        if (!button) return { success: false, error: 'Button not found' }
        spawnButtonProcess(senderWin, button, projectPath, getWindowIsolationContext(senderWin))
        return { success: true }
      }
    }
    return { success: false, error: 'Project not found' }
  })

  // ── Toolbar: kill a running button process ────────────────────────────────────
  ipcMain.handle('toolbar:kill-button', (event, buttonId: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (senderWin) void killButtonProcess(senderWin, buttonId)
  })

  // ── Toolbar: kill and restart a button process ────────────────────────────────
  ipcMain.handle('toolbar:kill-restart-button', async (event, buttonId: string) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return

    // Wait for the old process tree to be gone so the new one does not race it for
    // its port or file handles.
    await killButtonProcess(senderWin, buttonId)

    for (const [projectPath, win] of openProjects) {
      if (win === senderWin) {
        const items = readToolbarButtons(projectPath)
        const button = items.find((b): b is ToolbarButton => !('type' in b) && b.id === buttonId)
        if (button) spawnButtonProcess(senderWin, button, projectPath, getWindowIsolationContext(senderWin))
        break
      }
    }
  })

  // ── Git: get individual files for commit dialog ──────────────────────────────
  // Uses --untracked-files=all to expand untracked directories into individual files.
  // Capped at 2000 entries to avoid freezing on non-gitignored node_modules etc.
  ipcMain.handle('git:get-commit-files', async (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin)
      return { available: false, changed: [], deleted: [], untracked: [], truncated: false }

    let projectPath = ''
    for (const [p, win] of openProjects) {
      if (win === senderWin) {
        projectPath = p
        break
      }
    }
    if (!projectPath)
      return { available: false, changed: [], deleted: [], untracked: [], truncated: false }

    return new Promise<{
      available: boolean
      changed: string[]
      deleted: string[]
      untracked: string[]
      truncated: boolean
    }>((resolve) => {
      const proc = spawn('git', ['status', '--porcelain', '--untracked-files=all'], {
        cwd: projectPath,
        windowsHide: true
      })
      const chunks: Buffer[] = []
      proc.stdout.on('data', (d: Buffer) => chunks.push(d))
      proc.on('close', (code: number | null) => {
        if (code !== 0) {
          resolve({ available: false, changed: [], deleted: [], untracked: [], truncated: false })
          return
        }
        const output = Buffer.concat(chunks).toString()
        const changed: string[] = []
        const deleted: string[] = []
        const untracked: string[] = []
        const MAX = 2000
        const lines = output.split('\n').filter((l) => l.length >= 4)
        for (const line of lines) {
          if (changed.length + deleted.length + untracked.length >= MAX) break
          const xy = line.substring(0, 2)
          let filePath = line.substring(3)
          if (filePath.includes(' -> ')) filePath = filePath.split(' -> ')[1]
          filePath = filePath.trim()
          if (!filePath || filePath.endsWith('/')) continue
          if (xy === '??') untracked.push(filePath)
          else if (xy[0] === 'D' || xy[1] === 'D') deleted.push(filePath)
          else changed.push(filePath)
        }
        resolve({ available: true, changed, deleted, untracked, truncated: lines.length > MAX })
      })
      proc.on('error', () =>
        resolve({ available: false, changed: [], deleted: [], untracked: [], truncated: false })
      )
    })
  })

  // ── Git: run commit (git add batched + git commit, streams output) ────────────
  ipcMain.handle(
    'git:run-commit',
    async (event, { files, message, stageAll }: { files: string[]; message: string; stageAll?: boolean }) => {
      const senderWin = BrowserWindow.fromWebContents(event.sender)
      if (!senderWin) return { success: false, error: 'No window' }

      let projectPath = ''
      for (const [p, win] of openProjects) {
        if (win === senderWin) {
          projectPath = p
          break
        }
      }
      if (!projectPath) return { success: false, error: 'Project not found' }

      const sendLine = (line: string, stream: 'stdout' | 'stderr'): void => {
        if (!senderWin.isDestroyed()) {
          senderWin.webContents.send('git:commit-output', { line, stream })
        }
      }

      // Step 1: git add — either "add -A" (stage everything) or batched individual files
      if (stageAll) {
        sendLine('> git add -A', 'stdout')
        const addResult = await runGitSubcommand(projectPath, ['add', '-A'], sendLine)
        if (!addResult.success) return { success: false, error: addResult.error }
      } else {
        const batchSize = Math.max(1, getAppConfig().git.addBatchSize)
        const totalBatches = Math.ceil(files.length / batchSize)
        for (let i = 0; i < files.length; i += batchSize) {
          const batch = files.slice(i, i + batchSize)
          const batchNum = Math.floor(i / batchSize) + 1
          const label =
            totalBatches > 1
              ? `> git add [batch ${batchNum}/${totalBatches}: ${batch.length} files]`
              : `> git add [${batch.length} file${batch.length !== 1 ? 's' : ''}]`
          sendLine(label, 'stdout')
          const addResult = await runGitSubcommand(projectPath, ['add', '--', ...batch], sendLine)
          if (!addResult.success) return { success: false, error: addResult.error }
        }
      }

      // Step 2: git commit
      const msgPreview = message.includes('\n')
        ? message.split('\n')[0].trimEnd() + ' …'
        : message
      sendLine(`> git commit -m "${msgPreview}"`, 'stdout')
      const commitResult = await runGitSubcommand(
        projectPath,
        ['commit', '-m', message],
        sendLine
      )
      return { success: commitResult.success, error: commitResult.error }
    }
  )

  // ── Shell: reveal file in Explorer ────────────────────────────────────────────
  ipcMain.handle('shell:show-item-in-folder', (_event, filePath: string) => {
    shell.showItemInFolder(filePath)
  })

  // ── Shell: open with default application (file) or Explorer (folder) ──────────
  ipcMain.handle('shell:open-path', (_event, filePath: string) => {
    shell.openPath(filePath)
  })

  // ── Shell: discover Windows associated applications for a file ────────────────
  ipcMain.handle('shell:get-associated-apps', async (_event, filePath: string) => {
    return getAssociatedApps(filePath)
  })

  // ── Shell: open file with a specific discovered associated application ────────
  ipcMain.handle('shell:open-with-app', (_event, filePath: string, appId: string) => {
    return openFileWithApp(filePath, appId)
  })

  // ── FS: delete file permanently ───────────────────────────────────────────────
  ipcMain.handle('fs:delete-file', async (_event, filePath: string) => {
    await fsAsync.unlink(filePath)
  })

  // ── FS: move file to trash ────────────────────────────────────────────────────
  ipcMain.handle('fs:trash-file', async (_event, filePath: string) => {
    await shell.trashItem(filePath)
  })

  // ── FS: rename file ───────────────────────────────────────────────────────────
  ipcMain.handle('fs:rename-file', async (_event, oldPath: string, newPath: string) => {
    await fsAsync.rename(oldPath, newPath)
  })

  // ── FS: copy file ─────────────────────────────────────────────────────────────
  ipcMain.handle('fs:copy-file', async (_event, src: string, dest: string) => {
    await fsAsync.copyFile(src, dest)
  })

  // ── FS: create empty file ─────────────────────────────────────────────────────
  ipcMain.handle('fs:create-file', async (_event, filePath: string) => {
    await fsAsync.writeFile(filePath, '', 'utf-8')
  })

  // ── Menu: editor file open state ──────────────────────────────────────────────
  // Renderer notifies when a file is opened/closed so Edit menu can be enabled/disabled
  ipcMain.on('menu:editor-file-changed', (event, hasFile: boolean) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (senderWin) setEditorFileOpen(senderWin, hasFile)
  })

  // ── Accounts: get current account display info ──────────────────────────────
  ipcMain.handle('accounts:get-current-info', (event, toolId: string) =>
    currentAccountDisplay(toolId, accountIsolationOf(event.sender))
  )

  // ── Usage info: get usage/limits for a CLI tool ────────────────────────────
  ipcMain.handle('usage:get-info', async (event, toolId: string) => {
    const tool = getToolById(toolId)
    if (!tool?.getUsageInfo) return null
    const editorWindow = BrowserWindow.fromWebContents(event.sender)
    const isolationCtx = editorWindow ? getWindowIsolationContext(editorWindow) : null
    const cacheMaxAgeMs = editorWindow?.isFocused() ? 5 * 60_000 : 20 * 60_000
    return tool.getUsageInfo(cacheMaxAgeMs, isolationCtx ?? undefined)
  })

  // ── Context insert: get text to insert for a file path ───────────────────
  ipcMain.handle('editor:context-insert', (_event, toolId: string, relPath: string) => {
    const tool = getToolById(toolId)
    return tool?.contextInsert?.(relPath) ?? null
  })

  // ── Accounts: get tools list ─────────────────────────────────────────────────
  ipcMain.handle('accounts:get-tools', () => {
    const activated = getActivatedTools()
    return orderToolsWithDefault(getRegisteredTools(), getDefaultToolId())
      .filter((t) => activated.includes(t.id))
      .map((t) => {
        const supported = t.hasAccountSystem()
        return {
          id: t.id,
          name: t.name,
          hasAccountSystem: supported,
          hasLoginIdentifier: Boolean(t.getLoginIdentifier),
          unsupportedReason: supported ? null : (t.accountUnsupportedReason ?? 'Account management is not supported for this CLI.')
        }
      })
  })

  function logAccountsScoped(iso: ProjectIsolationContext | undefined, message: string): void {
    sendScopedAccountLog(
      openProjects,
      iso,
      'Accounts',
      message,
      getWindowIsolationContext,
      notifyLogObservers
    )
  }

  // ── Accounts: check if logged in ───────────────────────────────────────────
  ipcMain.handle('accounts:is-logged-in', async (event, toolId: string) => {
    const tool = getToolById(toolId)
    if (!tool?.isLoggedIn) return false
    return tool.isLoggedIn(accountIsolationOf(event.sender))
  })

  // ── Accounts: bring the tool's cached account state up to date (Account Manager shows it) ──
  ipcMain.handle('accounts:refresh-state', async (event, toolId: string) => {
    const iso = accountIsolationOf(event.sender)
    try {
      await getToolById(toolId)?.refreshAccountState?.(iso)
    } catch (err) {
      logAccountsScoped(
        iso,
        `${toolId}: refreshing the account state failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  })

  // ── Accounts: what to tell about the current login (why there may be nothing to save) ──
  ipcMain.handle('accounts:get-hint', async (event, toolId: string) => {
    const tool = getToolById(toolId)
    return tool?.accountHint ? tool.accountHint(accountIsolationOf(event.sender)) : null
  })

  // ── Accounts: get current login identifier ──────────────────────────────────
  ipcMain.handle('accounts:get-login-identifier', async (event, toolId: string) => {
    const tool = getToolById(toolId)
    if (!tool?.getLoginIdentifier) return null
    return tool.getLoginIdentifier(accountIsolationOf(event.sender))
  })

  interface AccountSwitchConflict {
    savedName: string
    savedIdentifier: string
    currentIdentifier: string
  }

  /**
   * Re-export current credentials into the tracked active account so tokens stay fresh.
   * Returns a ConflictInfo if the currently logged-in user doesn't match the saved account
   * and forceOverwrite is false. Returns null if auto-save succeeded or was not needed.
   */
  async function autoSaveCurrentCredentials(
    toolId: string,
    forceOverwrite: boolean,
    iso?: ProjectIsolationContext
  ): Promise<AccountSwitchConflict | null> {
    const scope = accountScopeFromIsolation(iso)
    const activeId = getActiveAccount(toolId, scope)
    if (!activeId) return null

    const tool = getToolById(toolId)
    if (!tool?.exportCredentials || !tool?.getLoginIdentifier) return null

    // Capture the revision before reading credentials. If another process
    // rotates this account's token afterwards, our stale snapshot cannot
    // overwrite it.
    const saved = listAccounts(toolId, scope).find((a) => a.id === activeId)
    if (!saved) return null

    const [creds, currentIdentifier] = await Promise.all([
      tool.exportCredentials(iso),
      tool.getLoginIdentifier(iso)
    ])
    if (!creds || !currentIdentifier) return null

    if (!forceOverwrite && saved.identifier !== currentIdentifier) {
      return {
        savedName: saved.name,
        savedIdentifier: saved.identifier,
        currentIdentifier
      }
    }

    updateStoredAccount(toolId, activeId, currentIdentifier, creds, saved.revision, scope)
    return null
  }

  /** Notify editor windows (and scoped Account Manager) in `iso` scope that accounts changed. */
  function broadcastAccountsChanged(iso?: ProjectIsolationContext | null): void {
    broadcastScopedAccountsChanged(openProjects, iso, getWindowIsolationContext, getAccountManagerWindow)
  }

  /** Notify every open editor window (used for global display settings such as email masking). */
  function broadcastAccountsChangedAll(): void {
    for (const win of openProjects.values()) {
      if (!win.isDestroyed()) win.webContents.send('accounts:changed')
    }
  }

  // ── Accounts: list saved accounts (no credentials exposed) ──────────────────
  ipcMain.handle('accounts:list', (event, toolId: string) => {
    const scope = accountScopeFromIsolation(accountIsolationOf(event.sender))
    return listAccountInfos(toolId, undefined, scope)
  })

  // ── Accounts: save current credentials ─────────────────────────────────────
  ipcMain.handle('accounts:save-current', async (event, toolId: string, name: string) => {
    const iso = accountIsolationOf(event.sender)
    const scope = accountScopeFromIsolation(iso)
    const tool = getToolById(toolId)
    if (!tool?.exportCredentials || !tool?.getLoginIdentifier) return null
    const [creds, identifier] = await Promise.all([
      tool.exportCredentials(iso),
      tool.getLoginIdentifier(iso)
    ])
    if (!creds || !identifier) return null
    const result = saveAccount(toolId, name, identifier, creds, scope)
    setActiveAccount(toolId, result.id, scope)
    rebuildMenu()
    broadcastAccountsChanged(iso)
    return result
  })

  // ── Accounts: pipeline account pool (checked accounts, their order) ─────────
  ipcMain.handle('accounts:get-active', async (event, toolId: string) => {
    const iso = accountIsolationOf(event.sender)
    const scope = accountScopeFromIsolation(iso)
    // Logged out (in AIDE or in the CLI itself): no saved account is active, whatever was loaded last.
    const tool = getToolById(toolId)
    if (tool?.isLoggedIn && !(await tool.isLoggedIn(iso))) return null
    return getActiveAccount(toolId, scope)
  })
  ipcMain.handle('accounts:set-in-pool', (event, toolId: string, accountId: string, inPool: boolean) => {
    const scope = accountScopeFromIsolation(accountIsolationOf(event.sender))
    setAccountInPool(toolId, accountId, inPool, scope)
  })
  ipcMain.handle('accounts:move', (event, toolId: string, accountId: string, delta: -1 | 1) => {
    const scope = accountScopeFromIsolation(accountIsolationOf(event.sender))
    moveAccount(toolId, accountId, delta === -1 ? -1 : 1, scope)
    rebuildMenu()
  })

  // ── Accounts: delete saved account ─────────────────────────────────────────
  ipcMain.handle('accounts:delete', (event, toolId: string, accountId: string) => {
    const iso = accountIsolationOf(event.sender)
    const scope = accountScopeFromIsolation(iso)
    deleteStoredAccount(toolId, accountId, scope)
    rebuildMenu()
    broadcastAccountsChanged(iso)
  })

  // ── Accounts: update saved account with current credentials ────────────────
  ipcMain.handle('accounts:update', async (event, toolId: string, accountId: string) => {
    const iso = accountIsolationOf(event.sender)
    const scope = accountScopeFromIsolation(iso)
    const tool = getToolById(toolId)
    if (!tool?.exportCredentials || !tool?.getLoginIdentifier) return null
    // See autoSaveCurrentCredentials: revision must precede the external read.
    const stored = listAccounts(toolId, scope).find((account) => account.id === accountId)
    if (!stored) return null
    const [creds, identifier] = await Promise.all([
      tool.exportCredentials(iso),
      tool.getLoginIdentifier(iso)
    ])
    if (!creds || !identifier) return null
    const result = updateStoredAccount(toolId, accountId, identifier, creds, stored.revision, scope)
    if (result) setActiveAccount(toolId, accountId, scope)
    broadcastAccountsChanged(iso)
    return result
  })

  // ── Accounts: load saved credentials into CLI tool ─────────────────────────
  // autoSaveMode: 'check' = detect conflict and return it | 'force' = overwrite regardless | 'skip' = skip auto-save
  ipcMain.handle('accounts:load', async (
    event,
    toolId: string,
    accountId: string,
    autoSaveMode: 'check' | 'force' | 'skip' = 'check'
  ) => {
    const iso = accountIsolationOf(event.sender)
    const scope = accountScopeFromIsolation(iso)
    const tool = getToolById(toolId)
    if (!tool?.importCredentials) return false
    const stored = listAccounts(toolId, scope).find((a) => a.id === accountId)
    if (!stored) return false

    if (autoSaveMode !== 'skip') {
      const conflict = await autoSaveCurrentCredentials(toolId, autoSaveMode === 'force', iso)
      if (conflict) return { conflict }
    }

    try {
      await tool.importCredentials(stored.credentials, iso)
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
    setActiveAccount(toolId, accountId, scope)
    accountLoadedByUser(toolId, accountId, iso)
    broadcastAccountsChanged(iso)
    await offerRestartAfterAccountChange(toolId, BrowserWindow.fromWebContents(event.sender), iso)
    return true
  })

  // ── Settings: get/save editor config ─────────────────────────────────────────
  ipcMain.handle('settings:get-editor', () => {
    const ed = getAppConfig().editor
    return {
      swapPanelsOnFocus: ed.swapPanelsOnFocus,
      saveMode: ed.saveMode,
      fontSize: sanitizeFontSize(ed.fontSize, DEFAULT_EDITOR_FONT_SIZE)
    }
  })

  ipcMain.handle(
    'settings:save-editor',
    (_event, next: Partial<{ swapPanelsOnFocus: boolean; saveMode: EditorSaveMode; fontSize: number }>) => {
      const cfg = getAppConfig()
      const updated = {
        ...cfg.editor,
        ...(next?.swapPanelsOnFocus !== undefined ? { swapPanelsOnFocus: Boolean(next.swapPanelsOnFocus) } : {}),
        ...(next?.saveMode !== undefined ? { saveMode: next.saveMode } : {}),
        ...(next?.fontSize !== undefined ? { fontSize: sanitizeFontSize(next.fontSize, cfg.editor.fontSize) } : {})
      }
      updateAppConfig({ editor: updated })
      const savedEditor = getAppConfig().editor
      for (const [, win] of openProjects) {
        if (!win.isDestroyed()) win.webContents.send('editor:config-changed', savedEditor)
      }
    }
  )

  // ── Settings: get/save terminal config ───────────────────────────────────────
  ipcMain.handle('settings:get-terminal', () => {
    const term = getAppConfig().terminal
    return { fontSize: sanitizeFontSize(term.fontSize, DEFAULT_TERMINAL_FONT_SIZE) }
  })

  ipcMain.handle('settings:save-terminal', (_event, next: Partial<TerminalConfig>) => {
    const cfg = getAppConfig()
    const updated: TerminalConfig = {
      ...cfg.terminal,
      ...(next?.fontSize !== undefined ? { fontSize: sanitizeFontSize(next.fontSize, cfg.terminal.fontSize) } : {})
    }
    updateAppConfig({ terminal: updated })
    broadcastTerminalFontConfig()
  })

  // ── Settings: get/save reasoning config ──────────────────────────────────────
  ipcMain.handle('settings:get-reasoning', () => getAppConfig().reasoning)

  ipcMain.handle('settings:save-reasoning', (_event, reasoning: Partial<ReasoningConfig>) => {
    updateAppConfig({ reasoning: { ...getAppConfig().reasoning, ...reasoning } })
  })

  // ── Settings: get/save privacy config ────────────────────────────────────────
  ipcMain.handle('settings:get-privacy', () => getAppConfig().privacy)

  ipcMain.handle('settings:save-privacy', (_event, privacy: Partial<PrivacyConfig>) => {
    const current = getAppConfig().privacy
    const updated: PrivacyConfig = { ...current, ...privacy }
    const changed = updated.maskEmails !== current.maskEmails
    updateAppConfig({ privacy: updated })
    if (!changed) return
    // The status bar, the pipeline tab and the Load Account menu show account data.
    broadcastAccountsChangedAll()
    rebuildMenu()
  })

  // ── Feature switches (docs/task-tracker-implementation.md §10) ─────────────────
  // The editor window reads the effective switches of its project; Settings edits the
  // global layer and the personal layer of the project whose window opened it.
  ipcMain.handle('features:get', (event) => {
    const projectPath = projectOf(event.sender)
    return projectPath ? projectFeatures(projectPath) : ALL_FEATURES_ON
  })
  const settingsProject = (sender: Electron.WebContents): string | null => {
    const parent = BrowserWindow.fromWebContents(sender)?.getParentWindow?.()
    return parent ? [...openProjects].find(([, win]) => win === parent)?.[0] ?? null : null
  }
  ipcMain.handle('settings:get-features', (event) => {
    const projectPath = settingsProject(event.sender)
    const layers = projectPath ? readFeatureLayers(projectPath) : null
    return {
      global: parseFeatureLayer(getAppConfig().features),
      project: projectPath && layers ? { path: projectPath, config: parseFeatureLayer(layers.project), personal: parseFeatureLayer(layers.personal) } : null
    }
  })

  // ── Settings: project isolation status, mode switching & navigation ─────────
  ipcMain.handle(
    'settings:get-project-isolation',
    (event): { projectPath: string; isolated: boolean } | null => {
      const projectPath = settingsProject(event.sender)
      if (!projectPath) return null
      const editorWin = openProjects.get(projectPath)
      const ctx = editorWin ? getWindowIsolationContext(editorWin) : null
      return {
        projectPath,
        isolated: ctx ? ctx.isolated : readProjectIsolationFlag(projectPath)
      }
    }
  )

  ipcMain.handle(
    'settings:switch-project-isolation',
    async (
      event,
      targetIsolated: boolean,
      options?: { skipConfirmation?: boolean }
    ): Promise<SwitchProjectIsolationResult> => {
      const projectPath = settingsProject(event.sender)
      const editorWin = projectPath ? openProjects.get(projectPath) : undefined
      if (!projectPath || !editorWin || editorWin.isDestroyed()) {
        return {
          ok: false,
          error: 'No open project window is associated with this Settings window.'
        }
      }
      const ptyMgr = ptyRegistry.get(editorWin)
      if (!ptyMgr) {
        return { ok: false, error: 'Project terminal manager is unavailable.' }
      }

      const currentIso =
        getWindowIsolationContext(editorWin) ?? resolveProjectIsolationContext(projectPath)
      const nextIsolated = Boolean(targetIsolated)
      if (currentIso.isolated === nextIsolated) {
        return { ok: true, isolated: currentIso.isolated }
      }

      const blockerDeps = {
        getActivePipelineStatus: (p: string) => pipelineManager.activeRun(p)?.state.status ?? null,
        getPlanAutopilotStatus: (p: string) => planService.snapshot(p).autopilot?.status ?? null,
        getPlanAutopilotWorking: (p: string) => planService.autopilotWorking(p),
        hasActiveSubagents: (p: string) => subagents.hasActiveSubagents(p)
      }

      const blocker = getProjectIsolationSwitchBlocker(projectPath, blockerDeps)
      if (blocker) {
        return { ok: false, error: blocker }
      }

      if (options?.skipConfirmation !== true) {
        const settingsWin = BrowserWindow.fromWebContents(event.sender)
        const confirmed = await confirmProjectIsolationSwitch(
          settingsWin ?? editorWin,
          nextIsolated
        )
        if (!confirmed) {
          return { ok: false, cancelled: true }
        }
      }

      return switchProjectIsolationMode(projectPath, nextIsolated, {
        blocker: blockerDeps,
        editorWin,
        isEditorStillActive: () =>
          !editorWin.isDestroyed() && openProjects.get(projectPath) === editorWin,
        ptyMgr,
        thinkingWatcher: thinkingRegistry.get(editorWin) ?? null,
        getWindowIsolation: getWindowIsolationContext,
        setWindowIsolation: setWindowIsolationContext,
        closeProjectAccountManagerWindow,
        closeProjectAccountStorage,
        closeProjectHistoryViewerWindows,
        closeProjectSessionPickerWindows,
        evictSessionMetaCacheWithoutFlush: evictCacheWithoutFlush,
        removeProjectEntriesFromGlobalCache,
        removeRecentProject,
        clearOpenSessions,
        addRecentProject,
        getMaxRecentProjects: () => getAppConfig().sessions.maxRecentProjects,
        getActivatedTools,
        registerIsolatedDiagnosticPath,
        unregisterIsolatedDiagnosticPath,
        registerPipelineProject: (p, opts) => pipelineServer.registerProject(p, opts),
        rebuildMenu,
        refreshRemoteProjects: () => remoteServer?.refreshProjects?.(),
        broadcastAccountsChanged: (iso) => broadcastAccountsChanged(iso),
        broadcastSkillsChanged: () => {
          if (!editorWin.isDestroyed()) editorWin.webContents.send('skills:changed')
        },
        logEvent
      })
    }
  )

  ipcMain.handle('settings:open-project-environment', (event): void => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    createSettingsWindow(senderWin ?? undefined, {
      tab: 'general',
      section: 'project-environment'
    })
  })

  ipcMain.handle('settings:open-cli-models', (event, cliId?: string): void => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    const section = typeof cliId === 'string' && cliId.trim() ? cliId.trim() : undefined
    createSettingsWindow(senderWin ?? undefined, {
      tab: 'cli',
      ...(section ? { section } : {})
    })
  })
  ipcMain.handle(
    'settings:save-features',
    (event, global: FeatureLayerPatch, personal: FeatureLayerPatch | null, options?: { patch?: boolean }) => {
      const projectPath = settingsProject(event.sender)
      const isPatch = options?.patch === true
      const nextGlobal = isPatch
        ? applyFeatureLayerPatch(parseFeatureLayer(getAppConfig().features), global)
        : parseFeatureLayer(global)
      const nextPersonal =
        projectPath && personal
          ? {
              projectPath,
              layer: isPatch
                ? applyFeatureLayerPatch(parseFeatureLayer(readFeatureLayers(projectPath).personal), personal)
                : parseFeatureLayer(personal)
            }
          : null
      // Nothing is written when a switch would go off where it is busy (a run, the plan autopilot).
      const refusal = featureSaveRefusal([...openProjects.keys()], nextGlobal, nextPersonal, readFeatureLayers, featureBusy)
      if (refusal) return refusal
      writeGlobalFeatures(nextGlobal)
      if (nextPersonal) writePersonalFeatures(nextPersonal.projectPath, nextPersonal.layer)
      for (const [path, win] of openProjects) {
        webViewService.closeIfDisabled(path)
        if (!win.isDestroyed()) win.webContents.send('features:changed', path)
      }
      return null
    }
  )

  // ── Settings: agents' work instruction (AIDE's text and the user's override) ─
  ipcMain.handle('settings:get-work-instruction', () => ({
    aide: AIDE_WORK_INSTRUCTION,
    override: getAppConfig().agents.workInstructionOverride
  }))

  ipcMain.handle('settings:save-work-instruction', (_event, override: string | null) => {
    updateAppConfig({ agents: { ...getAppConfig().agents, workInstructionOverride: typeof override === 'string' ? override : null } })
  })

  // ── Settings: get/save sessions config ───────────────────────────────────────
  ipcMain.handle('settings:get-sessions', () => getAppConfig().sessions)

  ipcMain.handle('settings:save-sessions', (_event, sessions: Partial<SessionsConfig>) => {
    updateAppConfig({ sessions: { ...getAppConfig().sessions, ...sessions } })
  })

  ipcMain.on('settings:resize', (event, height: number) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) {
      const [width] = win.getContentSize()
      win.setContentSize(width, height)
    }
  })

  // ── Thinking: get one block by index ─────────────────────────────────────────
  ipcMain.handle('thinking:get-block', (event, { tabId, index }: { tabId: string; index: number | 'last' }) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return null
    return thinkingRegistry.get(senderWin)?.getBlock(tabId, index) ?? null
  })

  // ── PTY raw log toggle ────────────────────────────────────────────────────────
  ipcMain.handle('pty:set-raw-log', (event, enabled: boolean) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin) return
    const ptyMgr = ptyRegistry.get(senderWin)
    if (ptyMgr) ptyMgr.rawLogEnabled = enabled
  })

  // ── Updater ───────────────────────────────────────────────────────────────────
  ipcMain.handle('updater:get-status', () => getUpdateStatus())
  ipcMain.handle('updater:skip-version', (_, version: string) => { skipVersion(version) })
  ipcMain.handle('updater:dismiss-notification', () => { dismissNotification() })
  ipcMain.on('updater:open-releases', () => { void shell.openExternal(RELEASES_URL) })
  initSelfUpdate(() => openProjects)
  ipcMain.handle('updater:install-state', () => getInstallState())
  ipcMain.handle('updater:install-start', (): InstallAnswer => {
    if (!canSelfUpdate()) return { ok: false, blockers: { work: [], toolbarProcesses: 0, otherInstances: [] } }
    const target = getInstallTarget()
    if (!target) return { ok: false, blockers: { work: [], toolbarProcesses: 0, otherInstances: [] } }
    return startInstall(target.version, target)
  })
  ipcMain.handle('updater:install-cancel', () => { cancelInstall() })
  ipcMain.handle('updater:install-apply', () => applyInstall())
  ipcMain.handle('settings:get-updates', () => getAppConfig().updates)
  ipcMain.handle('settings:save-updates', (_, config: Partial<UpdatesConfig>) => {
    updateAppConfig({ updates: { ...getAppConfig().updates, ...config } })
  })

  // ── Skills: async scan, review & settings ─────────────────────────────────────
  ipcMain.handle('skills:scan', async (event) => {
    const projectPath = projectOf(event.sender)
    if (!projectPath) {
      return {
        skills: [],
        staleCount: 0,
        staleDays: getAppConfig().skills.staleDays,
        scannedAt: Date.now()
      }
    }
    return skillService.scanProjectSkills(projectPath)
  })

  ipcMain.handle('skills:mark-reviewed', async (event, realPath: string) => {
    const projectPath = projectOf(event.sender)
    if (!projectPath) return { ok: false, error: 'No active project.' }
    const result = await skillService.markSkillReviewed(projectPath, realPath)
    if (result.ok) broadcastSkillsChanged()
    return result
  })

  ipcMain.handle('skills:reveal', async (event, realPath: string) => {
    const projectPath = projectOf(event.sender)
    if (!projectPath) return { ok: false, error: 'No active project.' }
    return skillService.revealSkill(projectPath, realPath)
  })

  ipcMain.handle('settings:get-skills', () => getAppConfig().skills)

  ipcMain.handle('settings:save-skills', (_event, skills: Partial<SkillsConfig>) => {
    updateAppConfig({ skills: sanitizeSkillsConfig({ ...getAppConfig().skills, ...skills }) })
    broadcastSkillsChanged()
  })

  // ── Settings: remote config ───────────────────────────────────────────────────
  ipcMain.handle('settings:get-remote', () => getAppConfig().remote)

  ipcMain.handle('settings:save-remote', (_, remote: Partial<import('../config/appConfig').RemoteConfig>) => {
    updateAppConfig({ remote: { ...getAppConfig().remote, ...remote } })
  })

  // ── Remote peers (cross-PC agents) ───────────────────────────────────────────
  const remotePeersIpc = createRemotePeersIpcHandlers({ peerStore })
  ipcMain.handle('remote-peers:list', () => remotePeersIpc.list())
  ipcMain.handle('remote-peers:pair', (_event, input: unknown) => remotePeersIpc.pair(input))
  ipcMain.handle('remote-peers:remove-outbound', (_event, input: unknown) => remotePeersIpc.removeOutbound(input))
  ipcMain.handle('remote-peers:revoke-inbound', (_event, input: unknown) => remotePeersIpc.revokeInbound(input))
  ipcMain.handle('remote-peers:ping', (_event, input: unknown) => remotePeersIpc.ping(input))

  const findAskAiTargetWindow = (sender: Electron.WebContents): [BrowserWindow, import('../pty/ptyManager').PtyManager] | null => {
    const parent = BrowserWindow.fromWebContents(sender)?.getParentWindow()
    if (parent && !parent.isDestroyed()) {
      const parentMgr = ptyRegistry.get(parent)
      if (parentMgr) return [parent, parentMgr]
    }
    const entry = [...ptyRegistry.entries()].find(([win]) => !win.isDestroyed())
    return entry ?? null
  }

  ipcMain.handle('settings:get-activated-tools', (event) => {
    const target = findAskAiTargetWindow(event.sender)
    const isolated = Boolean(target?.[1].isIsolated())
    return buildSettingsAskAiTools(getRegisteredTools(), getActivatedTools(), getDefaultToolId(), isolated)
  })

  ipcMain.handle('settings:ask-ai-remote', async (event, toolId: string) => {
    const entry = findAskAiTargetWindow(event.sender)
    if (!entry) return
    const [win, ptyMgr] = entry
    const prompt = `I need help setting up secure internet access to AIDE (a desktop app I use). AIDE has a remote access feature that works on the local network automatically on port 3847 — I need it accessible from outside my home network. I am an end user and do not have access to AIDE source code. Here are the options I know of: (1) Cloudflare Tunnel — run "cloudflared tunnel --url localhost:3847", gives a public HTTPS URL, no VPS needed, but may be blocked by some ISPs/firewalls; (2) Tailscale — mesh VPN, install on PC and phone, gives a private IP, no public URL, requires app on every device; (3) SSH Reverse Tunnel through your own VPS — ssh -N -R forwards port 3847, set up nginx + HTTPS on VPS, works through most firewalls, requires a Linux VPS; (4) NAT Port Forwarding — open port 3847 on your home router and forward it to your PC, simplest if you have router access, requires knowing your home IP; (5) Static IP — if your ISP provides a static public IP, combine with port forwarding for a permanent address; (6) Dynamic DNS (DDNS) — if your home IP changes, use a DDNS service (e.g. DuckDNS, No-IP) to get a stable hostname that always points to your current IP, combine with port forwarding. Please clearly explain all these options covering ease of setup, security, reliability, cost, and requirements — then ask me which one fits my situation. Once I choose, give me step-by-step setup instructions for ${osDisplayName()}. After setup I will paste the external address into AIDE Settings → Remote Access → Remote host field.`

    const tabInfo = await executeAskAiRemote(
      toolId,
      prompt,
      getActivatedTools(),
      ptyMgr,
      getToolById
    )
    if (tabInfo) {
      win.webContents.send('terminal:new-tab', tabInfo)
      win.focus()
    }
  })

  // ── Remote: open settings from connect window ────────────────────────────────
  ipcMain.on('remote:open-settings', () => {
    createSettingsWindow()
  })

  // ── Session picker: new session ───────────────────────────────────────────────
  ipcMain.handle('session-picker:new-session', async (event, toolId?: string) => {
    const pickerWin = BrowserWindow.fromWebContents(event.sender)
    if (!pickerWin) return
    const editorWin = pickerEditorMap.get(pickerWin)
    if (!editorWin || editorWin.isDestroyed()) return

    const ptyMgr = ptyRegistry.get(editorWin)
    if (!ptyMgr) return

    const activated = getActivatedTools()
    const effectiveToolId = toolId ?? (ptyMgr.isIsolated() ? undefined : (getDefaultToolId() ?? undefined))
    const tabInfo = await ptyMgr.createNewSessionTab(effectiveToolId, activated)
    editorWin.webContents.send('terminal:new-tab', tabInfo)
    pickerWin.close()
  })

  // ── Remote access ─────────────────────────────────────────────────────────────
  ipcMain.on('remote:take-back', (_, tabId: string) => {
    remoteServer?.forceReleaseTab(tabId)
  })

  // ── File viewer ──────────────────────────────────────────────────────────────
  ipcMain.on('viewer:open', (event) => {
    const projectPath = projectOf(event.sender)
    if (projectPath) viewerService.open(projectPath)
  })

  // ── Web View (manual open) ───────────────────────────────────────────────────
  ipcMain.on('webview:open-manual', (event) => {
    const projectPath = projectOf(event.sender)
    if (projectPath) webViewService.openManual(projectPath)
  })
}
