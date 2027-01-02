import { app, BrowserWindow } from 'electron'
import { viewerService } from '../viewer/viewerService'
import { webViewService } from '../webView/webViewService'
import { readFileSync } from 'fs'
import { join, relative, sep } from 'path'
import { logEvent } from '../diagnostics'
import { pipelineServer } from './server/pipelineServer'
export { pipelineServer }
import { writeLauncher } from './server/runtimeFiles'
import { AIDE_WORK_INSTRUCTION, buildPipelineTools, filterToolsByScope, serverInstructions } from './mcp/tools'
import { resolveSharedCliModels } from './mcp/modelTools'
import { getAppConfig, getCliModelSharingConfig } from '../config/appConfig'
import { checkModelAllowed } from '../models/modelAllowlist'
import { getCliModelCatalog } from '../models/modelCatalogStore'
import { getActivatedTools } from '../config/appState'
import { orchestrators } from './orchestrators'
import { setLaunchMcpProvider } from '../pty/ptyManager'
import { AIDE_MCP_SERVER_NAME, AIDE_ORCHESTRATION_MCP_SERVER_NAME, aideMcpServers } from '../aideMcp/launch'
import { PipelineManager } from './manager'
import { PipelineViewService } from './viewService'
import { sharedPipelinesDir } from './engine/library'
import { getProjectUserPath } from '../config/projectUserData'
import {
  resolveProjectTmpDir,
  type ensureIsolationDirectories,
  type ProjectIsolationContext
} from '../config/projectIsolation'
import {
  isProjectIsolationSwitching,
  PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE
} from '../config/projectIsolationSwitchState'
import { assertToolAllowedInProject, getRegisteredTools, getToolById } from '../pty/cliTools/registry'
import { startHeadless } from './headless'
import { AccountPool, poolHandles } from './accountPool'
import { currentAccount, lastAccountSwitch } from '../accounts/accountSwitch'
import { EventRelay } from './eventRelay'
import { failedRun } from './headless/common'
import { buildIsolatedShellEnv, killAllProcessTreesSync, runShellCommand } from './processRunner'
import { commitIndex, commitsSince, headSha, stagedDiff, stagedRecordPaths, status, workingDiff } from './git'
import { checkRepos, resolveGitSetup } from './gitConfig'
import { ShadowStore } from './shadow'
import { PlanService, readAccountSnapshot } from './plan/planService'
import { MemoryService } from './memory/memoryService'
import { LESSONS_FILE } from '../../shared/pipelineMemory'
import { tabCacheTtl } from './promptCache'
import { smokeTestMachine } from './smoke'
import {
  findPtyManagerByProjectPath,
  ptyRegistry,
  resolveProjectIsolationFromRegistry
} from '../pty/registry'
import { tabActivity } from '../pty/tabActivity'
import { AgentMessagingService } from '../agents/agentMessaging'
import { SubagentService, type SubagentOwner } from '../agents/subagents'
import { AppEndpointService } from '../apps/appEndpoints'
import type { TabSubagentsState } from '../../shared/subagentTypes'
import { PeerStore, REMOTE_PEERS_FILENAME } from '../remote/peerStore'
import { addFsChangeObserver } from '../filetree/watcher'
import { fileTreeHighlightService } from '../filetree/highlight'
import { projectFeatures } from '../config/features'
import { featureBusyReason } from './featureBusy'
import { PLAN_RUN_OFF_TEXT, featureOffText, toolFeature, type FeatureName } from '../../shared/features'

/**
 * Pipeline bootstrap for the main process: the local pipeline server, the
 * agent-facing shim/launcher, and per-project wiring.
 * See docs/pipeline-orchestration-plan.md §1A.
 */


let launcherPath = ''
let detachAppEndpointsActivity: (() => void) | null = null

function activeHeadlessTools() {
  const activated = new Set(getActivatedTools())
  return getRegisteredTools().filter((tool) => tool.headless && activated.has(tool.id))
}

function isProjectIsolated(projectPath: string): boolean {
  return resolveProjectIsolationFromRegistry(projectPath).isolated
}

function activeHeadlessToolsForProject(projectPath: string) {
  const isolated = isProjectIsolated(projectPath)
  return activeHeadlessTools().filter((tool) => assertToolAllowedInProject(tool, isolated).allowed)
}

function isCliEnabled(cli: string): boolean {
  return getActivatedTools().includes(cli)
}

export interface LivePipelineDepsOverrides {
  resolveIsolation?: (projectPath: string) => ProjectIsolationContext
  resolveTmpDir?: (projectPath: string, isolation: ProjectIsolationContext) => string
  getTool?: typeof getToolById
  isEnabled?: (cli: string) => boolean
  getSharingConfig?: typeof getCliModelSharingConfig
  startHeadlessRun?: typeof startHeadless
  openResultChannel?: typeof pipelineServer.openResultChannel
  workingDiffFn?: typeof workingDiff
  poolHandlesFn?: typeof poolHandles
  shadowRoot?: (projectPath: string) => string
  runShellCommandFn?: typeof runShellCommand
  ensureIsolationDirsFn?: typeof ensureIsolationDirectories
  platform?: NodeJS.Platform
  baseEnv?: NodeJS.ProcessEnv
}

/**
 * Build per-project `EngineDeps` whose closures resolve the live `ProjectIsolationContext`
 * dynamically on every call (startAgent, runCheck, accountPool, workingDiff, shadow). A paused or
 * stopped run resumed after a live `Standard <-> Isolated` switch therefore always uses
 * the current project scope rather than a frozen open-time context.
 */
export function createLivePipelineDeps(
  projectPath: string,
  overrides: LivePipelineDepsOverrides = {}
) {
  const resolveIso = overrides.resolveIsolation ?? resolveProjectIsolationFromRegistry
  const resolveTmp = overrides.resolveTmpDir ?? resolveProjectTmpDir
  const getTool = overrides.getTool ?? getToolById
  const enabledCheck = overrides.isEnabled ?? isCliEnabled
  const getSharing = overrides.getSharingConfig ?? getCliModelSharingConfig
  const startHeadlessFn = overrides.startHeadlessRun ?? startHeadless
  const openChannel = overrides.openResultChannel ?? ((cwd, schema) => pipelineServer.openResultChannel(cwd, schema))
  const workingDiffFn = overrides.workingDiffFn ?? workingDiff
  const poolHandlesFn = overrides.poolHandlesFn ?? poolHandles
  const shadowRoot = overrides.shadowRoot ?? ((p: string) => getProjectUserPath(p, 'shadow'))
  const runShellCommandFn = overrides.runShellCommandFn ?? runShellCommand

  const liveIsolation = (): ProjectIsolationContext => resolveIso(projectPath)
  const liveTmpDir = (): string | undefined => {
    const isolation = liveIsolation()
    return isolation.isolated ? resolveTmp(projectPath, isolation) : undefined
  }

  return {
    startAgent: ({ cli, ...options }: Parameters<ReturnType<import('./manager').ManagerEnvironment['deps']>['startAgent']>[0]) => {
      const isolation = liveIsolation()
      const tool = getTool(cli)
      if (!tool) return failedRun('not_installed', `CLI "${cli}" is not registered in AIDE`)
      const isoCheck = assertToolAllowedInProject(tool, isolation.isolated)
      if (!isoCheck.allowed) return failedRun('not_installed', isoCheck.reason)
      if (!enabledCheck(cli)) return failedRun('not_installed', `CLI "${cli}" is disabled in AIDE Settings`)
      const modelCheck = checkModelAllowed(cli, options.model, getSharing(cli))
      if (!modelCheck.allowed) return failedRun('failed', modelCheck.reason)
      // CLIs without a structured-output mode take the answer as a tool call (see ResultTool).
      const channel = tool.headless?.resultTool && options.outputSchema ? openChannel(options.cwd, options.outputSchema) : null
      if (!channel) return startHeadlessFn(tool, { ...options, isolation })
      const run = startHeadlessFn(tool, { ...options, isolation, resultTool: channel })
      return { result: run.result.finally(() => channel.close()), cancel: () => run.cancel() }
    },
    runCheck: ({ commandLine, cwd, timeoutMs, label, onOutput }: Parameters<ReturnType<import('./manager').ManagerEnvironment['deps']>['runCheck']>[0]) => {
      const env = buildIsolatedShellEnv(liveIsolation(), {
        baseEnv: overrides.baseEnv,
        platform: overrides.platform,
        ensureDirs: overrides.ensureIsolationDirsFn
      })
      return runShellCommandFn({
        commandLine,
        cwd,
        ...(env ? { env } : {}),
        timeoutMs,
        label,
        onStdoutLine: (line) => onOutput(line + '\n'),
        onStderr: onOutput
      })
    },
    git: {
      workingDiff: (target: Parameters<typeof workingDiff>[0]) => {
        const projectTmpDir = liveTmpDir()
        return workingDiffFn(target, projectTmpDir ? { tmpDir: projectTmpDir } : undefined)
      },
      stagedDiff,
      status,
      stagedRecordPaths,
      headSha,
      commitIndex,
      checkRepos
    },
    shadow: new ShadowStore(shadowRoot(projectPath), undefined, liveTmpDir),
    accountPool: (cli: string) => poolHandlesFn(cli, liveIsolation())
  }
}

export const pipelineManager = new PipelineManager({
  runsRoot: (projectPath) => getProjectUserPath(projectPath, 'runs'),
  memoryDir: (projectPath) => getProjectUserPath(projectPath, 'memory'),
  libraryDirs: (projectPath) => [
    { dir: sharedPipelinesDir(projectPath), source: 'shared' },
    { dir: getProjectUserPath(projectPath, 'pipelines'), source: 'personal' }
  ],
  headlessClis: () => getRegisteredTools().filter((tool) => tool.headless).map((tool) => tool.id),
  enabledHeadlessClis: () => activeHeadlessTools().map((tool) => tool.id),
  checkModelAllowed: (cli, model) => checkModelAllowed(cli, model, getCliModelSharingConfig(cli)),
  deps: (projectPath) => createLivePipelineDeps(projectPath),
  gitSetup: (projectPath) => resolveGitSetup(projectPath),
  startRefusal: (projectPath) =>
    isProjectIsolationSwitching(projectPath)
      ? PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE
      : null
})

/** Run views (the desktop pipeline tab, the remote pipeline page) read and control runs through this. */
export const pipelineView = new PipelineViewService(pipelineManager)

/** Plans of the open projects; the MCP tools, the plan tab and the remote page work through this. */
export const planService = new PlanService(pipelineManager, {
  userDir: (projectPath) => getProjectUserPath(projectPath, 'plans'),
  headSha,
  commitsSince,
  // Plans run through pipelines: with pipelines off the autopilot cannot start (§10 of the tracker implementation doc).
  runRefusal: (projectPath) => {
    if (isProjectIsolationSwitching(projectPath)) {
      return PROJECT_ISOLATION_SWITCH_IN_PROGRESS_MESSAGE
    }
    return projectFeatures(projectPath).pipelines ? null : PLAN_RUN_OFF_TEXT
  },
  accountSnapshot: (cli, projectPath) => {
    const isolation = resolveProjectIsolationFromRegistry(projectPath)
    return readAccountSnapshot(
      cli,
      (c) => currentAccount(c, isolation),
      (c) => lastAccountSwitch(c, isolation)
    )
  }
})

/** Project lessons and Curator proposals; MCP memory_* tools and the Pipeline tab Lessons view work through this. */
export const memoryService = new MemoryService({
  memoryDir: (projectPath) => getProjectUserPath(projectPath, 'memory'),
  gitSetup: (projectPath) => resolveGitSetup(projectPath)
})
pipelineManager.on('memory-changed', (projectPath: string) => memoryService.invalidateSummary(projectPath))

/**
 * Why `feature` cannot be turned off in `projectPath` now, or null: pipelines while a run
 * is running or the plan autopilot is working, plans while the autopilot is working.
 */
export function featureBusy(projectPath: string, feature: FeatureName): string | null {
  const run = pipelineManager.activeRun(projectPath)
  return featureBusyReason(projectPath, feature, {
    run: run ? { runId: run.runId, status: run.state.status } : null,
    autopilotPlan: planService.autopilotWorking(projectPath)
  })
}

/** Paired remote AIDE peers stored in userData (`remote-peers.json`). */
export const peerStore = new PeerStore(() => join(app.getPath('userData'), REMOTE_PEERS_FILENAME))

/** Inter-agent discovery and messaging across local windows and paired remote peers. */
export const agentMessaging = new AgentMessagingService({
  managers: () => ptyRegistry.values(),
  agentsEnabled: (projectPath) => projectFeatures(projectPath).agents,
  isProjectIsolated,
  runtimeDir,
  localPort: () => pipelineServer.getPort(),
  peerStore
})

/** External App Access Points discovery, ownership, and reverse input delivery. */
export const appEndpoints = new AppEndpointService({
  managers: () => ptyRegistry.values(),
  runtimeDir,
  localPort: () => pipelineServer.getPort()
})

export interface LiveSubagentStarterOverrides {
  getTool?: typeof getToolById
  resolveIsolation?: (projectPath: string) => ProjectIsolationContext
  isEnabled?: (cli: string) => boolean
  getSharingConfig?: typeof getCliModelSharingConfig
  startHeadlessRun?: typeof startHeadless
}

export function createLiveSubagentStarter(overrides: LiveSubagentStarterOverrides = {}) {
  return (cli: string, options: Parameters<ConstructorParameters<typeof SubagentService>[1]>[1]) => {
    const getTool = overrides.getTool ?? getToolById
    const resolveIso = overrides.resolveIsolation ?? resolveProjectIsolationFromRegistry
    const enabledCheck = overrides.isEnabled ?? isCliEnabled
    const getSharing = overrides.getSharingConfig ?? getCliModelSharingConfig
    const startHeadlessFn = overrides.startHeadlessRun ?? startHeadless

    const tool = getTool(cli)
    if (!tool?.headless) return failedRun('not_installed', `CLI "${cli}" does not support headless runs`)
    const isolation = resolveIso(options.cwd)
    const isoCheck = assertToolAllowedInProject(tool, isolation.isolated)
    if (!isoCheck.allowed) return failedRun('not_installed', isoCheck.reason)
    if (!enabledCheck(cli)) return failedRun('not_installed', `CLI "${cli}" is disabled in AIDE Settings`)
    const modelCheck = checkModelAllowed(cli, options.model, getSharing(cli))
    if (!modelCheck.allowed) return failedRun('failed', modelCheck.reason)
    return startHeadlessFn(tool, { ...options, isolation, env: { AIDE_TAB_ID: undefined } })
  }
}

export const subagents = new SubagentService(
  (projectPath) => getProjectUserPath(projectPath, 'subagents'),
  createLiveSubagentStarter(),
  (error, id) => logEvent('subagent-error', { id, message: error instanceof Error ? error.message : String(error) }, 'warn'),
  (projectPath, cli) => {
    const tool = getToolById(cli)
    if (!tool) return { allowed: true }
    return assertToolAllowedInProject(tool, isProjectIsolated(projectPath))
  },
  (cli, model) => checkModelAllowed(cli, model, getCliModelSharingConfig(cli))
)

const subagentUiListeners = new Set<(projectPath: string, state: TabSubagentsState) => void>()
const forgetSubagents = (tabId: string): void => subagents.forgetTab(tabId)
const onSubagentTabActivity = (tabId: string): void => subagents.onTabInputChanged(tabId)

subagents.setNotificationHooks({
  notifyMcp: (owner: SubagentOwner, method, params) => {
    pipelineServer.sendMcpNotification(owner.projectPath, owner.tabId, method, params)
  },
  isTabReady: (owner: SubagentOwner) => {
    const mgr = findPtyManagerByProjectPath(owner.projectPath)
    return Boolean(mgr?.isTabReady(owner.tabId))
  },
  hasUserDraft: (tabId: string) => tabActivity.hasUserDraft(tabId),
  submitToTab: async (owner: SubagentOwner, text: string) => {
    const mgr = findPtyManagerByProjectPath(owner.projectPath)
    if (!mgr) return false
    return mgr.submitText(owner.tabId, text)
  },
  onUiChange: (projectPath, state) => {
    for (const listener of subagentUiListeners) listener(projectPath, state)
  }
})

function planGuide(): string {
  return readFileSync(join(__dirname, '../../resources/docs/plan-guide.md'), 'utf8')
}

function authoringGuide(): string {
  return readFileSync(join(__dirname, '../../resources/docs/pipeline-authoring.md'), 'utf8')
}

function toolbarGuide(): string {
  return readFileSync(join(__dirname, '../../resources/docs/toolbar.md'), 'utf8')
}

function viewerGuide(): string {
  return readFileSync(join(__dirname, '../../resources/docs/viewer-guide.md'), 'utf8')
}

/** The work instruction in effect: the user's override from Settings, or AIDE's. */
function workInstruction(): string {
  return getAppConfig().agents.workInstructionOverride ?? AIDE_WORK_INSTRUCTION
}

function runtimeDir(): string {
  return join(app.getPath('userData'), 'runtime')
}

/** The shim must live outside app.asar so a plain Node-mode process can execute it. */
function shimPath(): string {
  return join(__dirname, '../../resources/mcp/aide-mcp.cjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
}

export async function startPipelineServer(): Promise<void> {
  new AccountPool(pipelineManager).attach()
  new EventRelay(pipelineManager).attach()
  agentMessaging.attach()
  detachAppEndpointsActivity = appEndpoints.attach()
  try {
    launcherPath = writeLauncher(runtimeDir(), process.execPath, shimPath())
    const buildToolsForProject = (projectPath: string) => {
      const features = projectFeatures(projectPath)
      return buildPipelineTools(() => ({
        aideVersion: app.getVersion(),
        launcherPath,
        manager: pipelineManager,
        enabledClis: () => activeHeadlessToolsForProject(projectPath).map((tool) => ({ id: tool.id, name: tool.name })),
        authoringGuide,
        smoke: (proj, machineId, pingAgents, options) =>
          smokeTestMachine(pipelineManager, proj, machineId, pingAgents, {
            isEnabled: isCliEnabled,
            signal: options?.signal,
            resolveIsolation: resolveProjectIsolationFromRegistry
          }),
        plans: planService,
        memory: memoryService,
        planGuide,
        toolbarGuide,
        viewerGuide,
        workInstruction,
        cacheTtl: tabCacheTtl,
        features,
        viewShow: (proj, tabId, args) => viewerService.show(proj, tabId, args),
        webView: {
          open: (proj, tabId, args) => webViewService.openFromAgent(proj, tabId, args),
          close: (proj) => webViewService.closeFromAgent(proj)
        },
        fileTree: {
          highlight: (proj, paths) => fileTreeHighlightService.highlight(proj, paths)
        },
        agents: {
          list: (proj, tabId, scope) => agentMessaging.listAgentsWithPeers(proj, tabId, scope),
          send: (proj, tabId, to, message) => agentMessaging.sendMessage(proj, tabId, to, message)
        },
        subagents: {
          service: subagents,
          liveTab: (proj, tabId) => [...ptyRegistry.values()].some((mgr) =>
            mgr.getProjectPath() === proj && mgr.getTabs().some((tab) => tab.tabId === tabId)
          ),
          installedClis: async () => {
            const candidates = activeHeadlessToolsForProject(projectPath)
            const installed = await Promise.allSettled(candidates.map(async (tool) =>
              await tool.isInstalled()
                ? [{
                    id: tool.id,
                    name: tool.name,
                    supportsMessage: Boolean(tool.headless?.supportsMessage),
                    supportsResume: Boolean(tool.headless?.supportsResume)
                  }]
                : []
            ))
            return installed.flatMap((check) => check.status === 'fulfilled' ? check.value : [])
          },
          enabledClis: () => activeHeadlessToolsForProject(projectPath).map((tool) => tool.id),
          checkCliAllowed: (proj, cli) => {
            const tool = getToolById(cli)
            if (!tool) return { allowed: true }
            return assertToolAllowedInProject(tool, isProjectIsolated(proj))
          },
          cliModels: (cliId) =>
            resolveSharedCliModels(cliId, getCliModelSharingConfig(cliId), getCliModelCatalog(cliId)),
          checkModelAllowed: (cli, model) =>
            checkModelAllowed(cli, model, getCliModelSharingConfig(cli))
        },
        apps: {
          list: (proj, tabId) => appEndpoints.listApps(proj, tabId),
          attach: (proj, tabId, id, force) => appEndpoints.attachApp(proj, tabId, id, force),
          call: (proj, tabId, action, args, appId) => appEndpoints.callAction(proj, tabId, action, args, appId),
          detach: (proj, tabId, appId) => appEndpoints.detachApp(proj, tabId, appId)
        },
        models: {
          listClis: async (proj) => {
            const candidates = activeHeadlessToolsForProject(proj)
            const installed = await Promise.allSettled(
              candidates.map(async (tool) => (await tool.isInstalled()) ? [{ id: tool.id, name: tool.name }] : [])
            )
            return installed.flatMap((check) => check.status === 'fulfilled' ? check.value : [])
          },
          getSharingConfig: getCliModelSharingConfig,
          getCatalog: getCliModelCatalog,
          checkCliAllowed: (proj, cli) => {
            const tool = getToolById(cli)
            if (!tool) return { allowed: true }
            return assertToolAllowedInProject(tool, isProjectIsolated(proj))
          }
        }
      }))
    }
    await pipelineServer.start({
      runtimeDir: runtimeDir(),
      serverName: AIDE_MCP_SERVER_NAME,
      serverVersion: app.getVersion(),
      agentHandlers: {
        list: () => agentMessaging.listLocal(),
        send: (req) => agentMessaging.deliverLocal(req)
      },
      resolveTabBySession: (projectPath, sessionId) => {
        const mgr = findPtyManagerByProjectPath(projectPath)
        const tab = mgr?.getTabs().find((t) => t.sessionId === sessionId)
        return tab?.tabId ?? null
      },
      appSendHandler: (authHeader, rawBody) => appEndpoints.handleIncomingSend(authHeader, rawBody),
      appCommandHandler: (authHeader, rawBody) => appEndpoints.handleIncomingCommand(authHeader, rawBody),
      // A feature switched off in Settings leaves its part out.
      instructions: (context) => {
        const features = projectFeatures(context.projectPath)
        return serverInstructions(workInstruction(), features, 'all')
      },
      // The switches of the asking project, read for every request (a client reads the list at initialize).
      unavailableTool: (name, context) => {
        const feature = toolFeature(name)
        return feature && !projectFeatures(context.projectPath)[feature] ? featureOffText(feature) : null
      },
      tools: (context) => buildToolsForProject(context.projectPath),
      scopes: {
        core: {
          serverName: AIDE_MCP_SERVER_NAME,
          instructions: (context) => serverInstructions(workInstruction(), projectFeatures(context.projectPath), 'core'),
          tools: (context) => filterToolsByScope(buildToolsForProject(context.projectPath), 'core')
        },
        orchestration: {
          serverName: AIDE_ORCHESTRATION_MCP_SERVER_NAME,
          instructions: (context) => serverInstructions(workInstruction(), projectFeatures(context.projectPath), 'orchestration'),
          tools: (context) => filterToolsByScope(buildToolsForProject(context.projectPath), 'orchestration')
        }
      }
    })
    tabActivity.on('forget', forgetSubagents)
    tabActivity.on('draft-changed', onSubagentTabActivity)
    tabActivity.on('idle', onSubagentTabActivity)
    logEvent('pipeline-server-started', { port: pipelineServer.getPort() })
    // CLI tabs connect directly to AIDE's scoped Streamable HTTP MCP endpoints:
    // `aide` (core, eager) and `aide_orchestration` (pipelines/plans/memory, deferred).
    setLaunchMcpProvider((tool, tabId, projectPath) => {
      const core = pipelineServer.mcpEndpoint(projectPath, tabId, 'core')
      if (!core) return []
      const features = projectFeatures(projectPath)
      const orchestration = (features.pipelines || features.plans)
        ? pipelineServer.mcpEndpoint(projectPath, tabId, 'orchestration')
        : null
      const coreEagerTools = filterToolsByScope(
        buildPipelineTools(() => ({
          aideVersion: app.getVersion(),
          launcherPath,
          features
        })),
        'core'
      ).filter((t) => !t.hidden).map((t) => t.name)
      return aideMcpServers(tool, { core, orchestration }, coreEagerTools)
    })
  } catch (err) {
    // Orchestration becomes unavailable; the editor itself is unaffected.
    logEvent('pipeline-server-start-failed', { message: err instanceof Error ? err.message : String(err) }, 'warn')
  }
}

/**
 * On quit: kill running agents and checks synchronously (the process may exit
 * before async work completes), then drop the discovery files. Interrupted runs
 * are recovered as paused when the project opens next time.
 */
export async function stopPipelineServer(): Promise<void> {
  tabActivity.off('forget', forgetSubagents)
  tabActivity.off('draft-changed', onSubagentTabActivity)
  tabActivity.off('idle', onSubagentTabActivity)
  detachAppEndpointsActivity?.()
  detachAppEndpointsActivity = null
  await appEndpoints.shutdown()
  planService.prepareShutdown()
  pipelineManager.prepareShutdown()
  killAllProcessTreesSync()
  await pipelineServer.stop()
}

/** Wire a newly opened project: discovery file (standard only), run notifications to its window. */
export function attachPipelineProject(
  projectPath: string,
  win: BrowserWindow,
  isolationCtx?: ProjectIsolationContext | null
): () => void {
  pipelineServer.registerProject(projectPath, { isolated: Boolean(isolationCtx?.isolated) })
  const detachHighlight = fileTreeHighlightService.attachProject(projectPath, win)
  const send = (channel: string, payload: unknown): void => { if (!win.isDestroyed()) win.webContents.send(channel, payload) }
  const unsubscribe = pipelineView.subscribe(projectPath, {
    onState: (snapshot) => send('pipeline:run-state', snapshot),
    onTranscript: (runId, node, visit, entry) => send('pipeline:transcript', { runId, node, visit, entry })
  })
  const onPlanChanged = (path: string): void => { if (path === projectPath) send('plan:snapshot', planService.snapshot(projectPath)) }
  planService.on('changed', onPlanChanged)
  const onDecisionEntry = (path: string, planId: string, decision: number): void => { if (path === projectPath) send('plan:decision-entry', { planId, decision }) }
  planService.on('decision-entry', onDecisionEntry)
  const onMemoryChanged = (path: string): void => { if (path === projectPath) send('pipeline-memory:changed', undefined) }
  memoryService.on('changed', onMemoryChanged)
  pipelineManager.on('memory-changed', onMemoryChanged)
  const onSubagentUi = (path: string, state: TabSubagentsState): void => { if (path === projectPath) send('subagent:state', state) }
  subagentUiListeners.add(onSubagentUi)
  // aide/config.json may carry the project layer of the feature switches (put there by hand):
  // the window reads its switches again, as it does after Settings saves them.
  const stopConfigWatch = addFsChangeObserver((path, fullPath) => {
    if (path !== projectPath) return
    const rel = relative(projectPath, fullPath).split(sep).join('/')
    if (rel === 'aide/config.json') {
      webViewService.closeIfDisabled(projectPath)
      send('features:changed', projectPath)
    } else if (rel === LESSONS_FILE) {
      send('pipeline-memory:changed', undefined)
    }
  })
  try {
    pipelineManager.recover(projectPath)
    planService.recover(projectPath)
  } catch (err) {
    logEvent('pipeline-recover-failed', { message: err instanceof Error ? err.message : String(err) }, 'warn')
  }

  return () => {
    detachHighlight()
    unsubscribe()
    planService.off('changed', onPlanChanged)
    planService.off('decision-entry', onDecisionEntry)
    memoryService.off('changed', onMemoryChanged)
    pipelineManager.off('memory-changed', onMemoryChanged)
    subagentUiListeners.delete(onSubagentUi)
    stopConfigWatch()
    planService.forget(projectPath)
    pipelineManager.forget(projectPath)
    memoryService.invalidateSummary(projectPath)
    orchestrators.forgetProject(projectPath)
    void appEndpoints.detachProject(projectPath)
    pipelineServer.unregisterProject(projectPath)
  }
}
