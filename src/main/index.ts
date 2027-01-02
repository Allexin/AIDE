// Must be first: captures the electron-vite dev URL and strips dev-only env
// vars before anything spawns a child process that would inherit them.
import { strippedDevEnv } from './devEnv'
import { app, BrowserWindow } from 'electron'
import { initDiagnostics, logEvent } from './diagnostics'
import { initAppConfig } from './config/appConfig'
import { initAppState, isOnboardingCompleted, setActivatedTools, setOnboardingCompleted } from './config/appState'
import { initAccountStorage, registerAccountStorageShutdown } from './config/accountStorage'
import { runFirstRunOnboarding } from './onboarding'
import { getRegisteredTools } from './pty/cliTools/registry'
import { initUpdater } from './updater/updater'
import { initModelUpdateChecker, stopModelUpdateChecker } from './models/modelUpdateChecker'
import { releaseLock } from './lock'
import { createPickerWindow } from './windows/picker'
import { openProjectAndTrack } from './windows/editor'
import { redactProjectPathForDiagnostics } from './config/projectIsolation'
import { setupIpcHandlers } from './ipc'
import { setupMenu, isSwitchingProject, setRemoteServer } from './menu'
import { RemoteServer } from './remote'
import { ptyRegistry } from './pty/registry'
import { startHookServer } from './hooks/hookServer'
import { startPipelineServer, stopPipelineServer } from './pipeline'
import { viewerService } from './viewer/viewerService'
import { webViewService } from './webView/webViewService'
import { installPreviewProtocol, registerPreviewScheme } from './viewer/previewProtocol'
import { getCommandLineArgumentsHelp, hasCommandLineHelpArg, resolveStartupArgs } from './startupArgs'
import { flush as flushSessionMetaCache } from './pty/cliTools/sessionMetaCache'
import { startPosixShellPathHydration, waitForPosixShellPathHydration } from './platform'

// Started before anything else so that a crash during startup is still recorded.
initDiagnostics()

// Privileged schemes must be registered before the app is ready.
registerPreviewScheme()

// Recorded after diagnostics is up: a dev launch strips launcher-injected env
// vars so child processes see the same environment a packaged build gives them.
if (strippedDevEnv.vars.length > 0 || strippedDevEnv.pathEntries.length > 0) {
  logEvent('dev-env-stripped', {
    vars: strippedDevEnv.vars,
    pathEntries: strippedDevEnv.pathEntries
  })
}

// Map of projectPath → editor BrowserWindow
const openProjects = new Map<string, BrowserWindow>()

function getUserArgs(): string[] {
  // Packaged apps receive user args after the executable; dev/defaultApp
  // launches also include the app path as argv[1].
  return process.argv.slice(app.isPackaged ? 1 : 2)
}

const userArgs = getUserArgs()
if (hasCommandLineHelpArg(userArgs)) {
  process.stdout.write(`${getCommandLineArgumentsHelp()}\n`)
  process.exit(0)
} else app.whenReady().then(async () => {
  // Probe the user's login shell PATH in the background so opening PickerWindow /
  // EditorWindow is never blocked by slow ~/.bashrc or ~/.zshrc scripts; first-run
  // onboarding and PTY / CLI detection await waitForPosixShellPathHydration().
  void startPosixShellPathHydration().then((shellPathResult) => {
    if (shellPathResult.timedOut || shellPathResult.error) {
      logEvent(
        'posix-shell-path-probe-failed',
        {
          shell: shellPathResult.shell ?? null,
          timedOut: shellPathResult.timedOut ?? false,
          error: shellPathResult.error ?? null
        },
        'warn'
      )
    } else if (shellPathResult.updated) {
      logEvent('posix-shell-path-hydrated', { shell: shellPathResult.shell ?? null })
    }
  })

  initAppConfig()
  initAppState()

  const startupArgs = resolveStartupArgs(userArgs, process.cwd())

  if (!startupArgs.noGlobalState) {
    if (!isOnboardingCompleted()) {
      await waitForPosixShellPathHydration()
    }
    const onboarding = await runFirstRunOnboarding({
      isCompleted: isOnboardingCompleted,
      tools: getRegisteredTools(),
      activateTools: setActivatedTools,
      markCompleted: () => setOnboardingCompleted(true)
    })
    if (onboarding.action === 'quit') {
      logEvent('onboarding-no-cli-quit')
      app.quit()
      return
    }
    if (onboarding.action === 'continue') {
      logEvent('onboarding-completed', { activatedTools: onboarding.activatedIds })
    }
  }

  initAccountStorage()

  // Start the hook server before any tab spawns so port/token are available when
  // a Claude Code session launches (deterministic tab -> transcript binding).
  await startHookServer()
    .then((srv) => logEvent('hook-server-started', { port: srv.getPort() }))
    .catch((err: Error) => {
      // If it fails to bind, tabs launch without hooks and fall back to file-watch
      // session assignment; nothing else breaks.
      logEvent('hook-server-start-failed', { message: err?.message ?? String(err) }, 'warn')
    })

  // Before any project opens, so each project's discovery file gets the port.
  await startPipelineServer()

  const remoteServer = new RemoteServer(ptyRegistry, openProjects)
  remoteServer.start()
  logEvent('remote-server-started')
  setRemoteServer(remoteServer)
  viewerService.setRemoteLockCheck((tabId) => remoteServer.isTabLocked(tabId))
  webViewService.setRemoteLockCheck((tabId) => remoteServer.isTabLocked(tabId))

  setupIpcHandlers(openProjects, remoteServer)
  installPreviewProtocol()
  viewerService.install()
  webViewService.install()
  initUpdater()
  initModelUpdateChecker()
  setupMenu(openProjects, (path, options) =>
    openProjectAndTrack(path, openProjects, () => remoteServer.refreshProjects(), options)
  )

  if (startupArgs.projectPath) {
    const result = await openProjectAndTrack(startupArgs.projectPath, openProjects, () => remoteServer.refreshProjects(), {
      terminal: startupArgs.terminal,
      noGlobalState: startupArgs.noGlobalState
    })
    if (!result.canceled) {
      logEvent('project-open', {
        path: redactProjectPathForDiagnostics(startupArgs.projectPath, Boolean(result.isolated)),
        success: result.success
      })
    }
    if (!result.success) {
      // Path exists but couldn't be opened (locked, cancelled, etc.) — fall back to Picker
      createPickerWindow()
    }
  } else {
    createPickerWindow()
    logEvent('picker-open')
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createPickerWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !isSwitchingProject()) {
    app.quit()
  }
})

app.on('before-quit', () => {
  stopModelUpdateChecker()
  // Persist any session metadata learned this run; the cache writes are
  // debounced, so a quit can otherwise discard the last few minutes of scanning.
  flushSessionMetaCache()
  for (const [projectPath] of openProjects) {
    releaseLock(projectPath)
  }
  // Removes this instance's discovery files so agents do not find a dead AIDE.
  void stopPipelineServer()
})

registerAccountStorageShutdown(app)
