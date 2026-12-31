import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readProjectIsolationFlag,
  redactProjectPathForDiagnostics,
  writeProjectIsolationFlag
} from '../config/projectIsolation'
import { checkAndAcquireLock, releaseLock } from '../lock'
import { resolveStartupArgs } from '../startupArgs'
import { sanitizeStartupArgv, sanitizeStartupCwd } from '../diagnostics/crashLog'
import {
  buildProjectTrustDialogContent,
  hasInFlightIsolationMarker,
  mapTrustDialogResponse,
  prepareProjectOpen,
  resolveProjectTrust,
  type ProjectTrustDialogContent
} from './projectTrust'

vi.mock('electron', () => ({
  dialog: { showMessageBox: vi.fn() }
}))

function baseDeps(overrides: Partial<Parameters<typeof prepareProjectOpen>[2]> = {}) {
  return {
    isAlreadyOpen: () => false,
    logEvent: vi.fn(),
    acquireLock: vi.fn(() => ({ acquired: true as const })),
    releaseLock: vi.fn(),
    ensureDefaultToolbar: vi.fn(),
    removeLegacyProjectDocs: vi.fn(),
    addRecentProject: vi.fn(),
    rebuildMenu: vi.fn(),
    ...overrides
  }
}

const tempDirs: string[] = []

function makeTempProject(withGit = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'aide-trust-test-'))
  tempDirs.push(dir)
  if (withGit) {
    mkdirSync(join(dir, '.git', 'info'), { recursive: true })
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors on Windows if handles are briefly held.
    }
  }
})

describe('project trust dialog content and response mapping', () => {
  it('builds clear English trust and mode copy defaulting safely to Cancel', () => {
    const projectPath = join('E:', 'Projects', 'sample-repo')
    const content = buildProjectTrustDialogContent(projectPath)

    expect(content.type).toBe('question')
    expect(content.title).toBe('Open New Project Folder')
    expect(content.message).toContain('sample-repo')
    expect(content.detail).toContain(projectPath)
    expect(content.detail).toContain('Trust & Standard')
    expect(content.detail).toContain('Trust & Isolated')
    expect(content.detail).toContain('Cancel')
    expect(content.buttons).toEqual(['Trust & Standard', 'Trust & Isolated', 'Cancel'])
    expect(content.defaultId).toBe(2)
    expect(content.cancelId).toBe(2)
  })

  it('maps dialog button responses safely', () => {
    expect(mapTrustDialogResponse(0)).toBe('standard')
    expect(mapTrustDialogResponse(1)).toBe('isolated')
    expect(mapTrustDialogResponse(2)).toBe('cancel')
    expect(mapTrustDialogResponse(-1)).toBe('cancel')
    expect(mapTrustDialogResponse(99)).toBe('cancel')
    expect(mapTrustDialogResponse(Number.NaN)).toBe('cancel')
  })
})

describe('resolveProjectTrust', () => {
  it('skips prompting when .aide/ already exists for a standard project', async () => {
    const showDialog = vi.fn()
    const decision = await resolveProjectTrust('/repo/standard', {
      hasMarker: () => true,
      readIsolationFlag: () => false,
      showDialog
    })

    expect(decision).toEqual({ proceed: true, isolated: false, isFirstOpen: false })
    expect(showDialog).not.toHaveBeenCalled()
  })

  it('skips prompting when .aide/ already exists for an isolated project', async () => {
    const showDialog = vi.fn()
    const decision = await resolveProjectTrust('/repo/isolated', {
      hasMarker: () => true,
      readIsolationFlag: () => true,
      showDialog
    })

    expect(decision).toEqual({ proceed: true, isolated: true, isFirstOpen: false })
    expect(showDialog).not.toHaveBeenCalled()
  })

  it('prompts when .aide/ does not exist and routes all three choices', async () => {
    const shown: ProjectTrustDialogContent[] = []

    const standardDecision = await resolveProjectTrust('/repo/new-a', {
      hasMarker: () => false,
      showDialog: async (content) => {
        shown.push(content)
        return 'standard'
      }
    })
    expect(standardDecision).toEqual({ proceed: true, isolated: false, isFirstOpen: true })

    const isolatedDecision = await resolveProjectTrust('/repo/new-b', {
      hasMarker: () => false,
      showDialog: async (content) => {
        shown.push(content)
        return 'isolated'
      }
    })
    expect(isolatedDecision).toEqual({ proceed: true, isolated: true, isFirstOpen: true })

    const cancelDecision = await resolveProjectTrust('/repo/new-c', {
      hasMarker: () => false,
      showDialog: async (content) => {
        shown.push(content)
        return 'cancel'
      }
    })
    expect(cancelDecision).toEqual({ proceed: false, canceled: true })
    expect(shown).toHaveLength(3)
  })

  it('skips prompting when caller passes a pre-confirmed mode', async () => {
    const showDialog = vi.fn()

    const isolated = await resolveProjectTrust('/repo/preconfirmed-iso', {
      confirmedMode: 'isolated',
      hasMarker: () => false,
      showDialog
    })
    const standard = await resolveProjectTrust('/repo/preconfirmed-std', {
      confirmedMode: 'standard',
      hasMarker: () => false,
      showDialog
    })

    expect(isolated).toEqual({ proceed: true, isolated: true, isFirstOpen: true })
    expect(standard).toEqual({ proceed: true, isolated: false, isFirstOpen: true })
    expect(showDialog).not.toHaveBeenCalled()
  })
})

describe('prepareProjectOpen', () => {
  it('leaves zero files on disk and zero state/diagnostic writes when trust is cancelled', async () => {
    const projectDir = makeTempProject(true)
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()
    const rebuildMenu = vi.fn()
    const acquireLock = vi.fn(() => ({ acquired: true as const }))
    const ensureDefaultToolbar = vi.fn()
    const removeLegacyProjectDocs = vi.fn()
    const showDialog = vi.fn(async () => 'cancel' as const)

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog,
        logEvent,
        acquireLock,
        ensureDefaultToolbar,
        removeLegacyProjectDocs,
        addRecentProject,
        rebuildMenu
      })
    )

    expect(result).toEqual({ status: 'canceled' })
    expect(showDialog).toHaveBeenCalledTimes(1)
    expect(existsSync(join(projectDir, '.aide'))).toBe(false)
    expect(readdirSync(projectDir)).toEqual(['.git'])
    expect(existsSync(join(projectDir, '.git', 'info', 'exclude'))).toBe(false)
    expect(logEvent).not.toHaveBeenCalled()
    expect(acquireLock).not.toHaveBeenCalled()
    expect(ensureDefaultToolbar).not.toHaveBeenCalled()
    expect(removeLegacyProjectDocs).not.toHaveBeenCalled()
    expect(addRecentProject).not.toHaveBeenCalled()
    expect(rebuildMenu).not.toHaveBeenCalled()
  })

  it('prompts before any writes and sets up marker, git exclude, isolated dirs, and redacted diagnostics on Trust & Isolated', async () => {
    const projectDir = makeTempProject(true)
    const order: string[] = []
    const logEvent = vi.fn((kind: string, data?: Record<string, unknown>) => {
      order.push(`log:${kind}`)
      return data
    })
    const addRecentProject = vi.fn(() => {
      order.push('addRecent')
    })
    const rebuildMenu = vi.fn(() => {
      order.push('rebuildMenu')
    })
    const acquireLock = vi.fn(() => {
      order.push('acquireLock')
      return { acquired: true as const }
    })
    const ensureDefaultToolbar = vi.fn(() => {
      order.push('toolbar')
    })
    const removeLegacyProjectDocs = vi.fn(() => {
      order.push('legacyDocs')
    })

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => {
          order.push('prompt')
          expect(existsSync(join(projectDir, '.aide'))).toBe(false)
          return 'isolated'
        },
        logEvent,
        acquireLock,
        ensureDefaultToolbar,
        removeLegacyProjectDocs,
        addRecentProject,
        rebuildMenu
      })
    )

    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('expected ready')

    expect(result.isolated).toBe(true)
    expect(result.isFirstOpen).toBe(true)
    expect(result.skipGlobalState).toBe(true)
    expect(result.isolationCtx.isolated).toBe(true)

    // Prompt must precede diagnostics and lock/setup
    expect(order[0]).toBe('prompt')
    expect(order.indexOf('prompt')).toBeLessThan(order.indexOf('log:project-opening'))
    expect(order.indexOf('log:project-opening')).toBeLessThan(order.indexOf('acquireLock'))

    // Marker persisted in .aide/project.json
    expect(readProjectIsolationFlag(projectDir)).toBe(true)
    const rawMarker = JSON.parse(readFileSync(join(projectDir, '.aide', 'project.json'), 'utf8'))
    expect(rawMarker).toEqual({ isolated: true })

    // Git exclude contains .aide/
    const excludeContent = readFileSync(join(projectDir, '.git', 'info', 'exclude'), 'utf8')
    expect(excludeContent).toContain('.aide/')

    // Isolated directories created
    expect(existsSync(result.isolationCtx.homeDir)).toBe(true)
    expect(existsSync(result.isolationCtx.appDataDir)).toBe(true)
    expect(existsSync(result.isolationCtx.localAppDataDir)).toBe(true)
    expect(existsSync(result.isolationCtx.tmpDir)).toBe(true)
    expect(existsSync(result.isolationCtx.hooksDir)).toBe(true)
    expect(existsSync(result.isolationCtx.headlessDir)).toBe(true)
    expect(existsSync(result.isolationCtx.usageCacheDir)).toBe(true)

    // Diagnostics path redacted and global recentProjects not touched
    expect(logEvent).toHaveBeenCalledWith('project-opening', {
      path: redactProjectPathForDiagnostics(projectDir, true),
      isolated: true
    })
    expect(addRecentProject).not.toHaveBeenCalled()
    expect(rebuildMenu).not.toHaveBeenCalled()
  })

  it('opens normally without isolation artifacts on Trust & Standard', async () => {
    const projectDir = makeTempProject(true)
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()
    const rebuildMenu = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => 'standard',
        logEvent,
        addRecentProject,
        rebuildMenu
      })
    )

    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('expected ready')

    expect(result.isolated).toBe(false)
    expect(result.isFirstOpen).toBe(true)
    expect(result.skipGlobalState).toBe(false)
    expect(result.isolationCtx.isolated).toBe(false)
    expect(existsSync(join(projectDir, '.aide'))).toBe(true)
    expect(existsSync(join(projectDir, '.aide', 'project.json'))).toBe(false)
    expect(existsSync(join(projectDir, '.git', 'info', 'exclude'))).toBe(false)
    expect(logEvent).toHaveBeenCalledWith('project-opening', {
      path: projectDir,
      isolated: false
    })
    expect(addRecentProject).toHaveBeenCalledWith(projectDir)
    expect(rebuildMenu).toHaveBeenCalledTimes(1)
  })

  it('opens existing standard .aide/ folders directly without prompting', async () => {
    const projectDir = makeTempProject(true)
    mkdirSync(join(projectDir, '.aide'), { recursive: true })
    const showDialog = vi.fn()
    const addRecentProject = vi.fn()
    const rebuildMenu = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog,
        addRecentProject,
        rebuildMenu
      })
    )

    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('expected ready')

    expect(showDialog).not.toHaveBeenCalled()
    expect(result.isolated).toBe(false)
    expect(result.isFirstOpen).toBe(false)
    expect(existsSync(join(projectDir, '.git', 'info', 'exclude'))).toBe(false)
    expect(addRecentProject).toHaveBeenCalledWith(projectDir)
    expect(rebuildMenu).toHaveBeenCalledTimes(1)
  })

  it('opens existing isolated .aide/ folders without prompting while ensuring git exclude and isolated dirs', async () => {
    const projectDir = makeTempProject(true)
    writeProjectIsolationFlag(projectDir, true)
    const showDialog = vi.fn()
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()
    const rebuildMenu = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog,
        logEvent,
        addRecentProject,
        rebuildMenu
      })
    )

    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('expected ready')

    expect(showDialog).not.toHaveBeenCalled()
    expect(result.isolated).toBe(true)
    expect(result.isFirstOpen).toBe(false)
    expect(result.skipGlobalState).toBe(true)
    expect(readFileSync(join(projectDir, '.git', 'info', 'exclude'), 'utf8')).toContain('.aide/')
    expect(existsSync(result.isolationCtx.homeDir)).toBe(true)
    expect(existsSync(result.isolationCtx.appDataDir)).toBe(true)
    expect(logEvent).toHaveBeenCalledWith('project-opening', {
      path: redactProjectPathForDiagnostics(projectDir, true),
      isolated: true
    })
    expect(addRecentProject).not.toHaveBeenCalled()
    expect(rebuildMenu).not.toHaveBeenCalled()
  })

  it('honors pre-confirmed mode without prompting again', async () => {
    const projectDir = makeTempProject(true)
    const showDialog = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      { confirmedMode: 'isolated' },
      baseDeps({ showDialog })
    )

    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('expected ready')

    expect(showDialog).not.toHaveBeenCalled()
    expect(result.isolated).toBe(true)
    expect(result.isFirstOpen).toBe(true)
    expect(readProjectIsolationFlag(projectDir)).toBe(true)
  })

  it('returns error without prompting or logging for non-existent path', async () => {
    const missingPath = join(tmpdir(), 'aide-trust-definitely-missing-dir-12345')
    const showDialog = vi.fn()
    const logEvent = vi.fn()

    const result = await prepareProjectOpen(missingPath, {}, baseDeps({ showDialog, logEvent }))

    expect(result.status).toBe('error')
    expect(showDialog).not.toHaveBeenCalled()
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('aborts cleanly when project is opened concurrently while trust dialog is shown', async () => {
    const projectDir = makeTempProject(false)
    let opened = false
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        isAlreadyOpen: () => opened,
        showDialog: async () => {
          opened = true
          return 'standard'
        },
        logEvent,
        addRecentProject
      })
    )

    expect(result.status).toBe('already-open')
    expect(existsSync(join(projectDir, '.aide'))).toBe(false)
    expect(logEvent).not.toHaveBeenCalled()
    expect(addRecentProject).not.toHaveBeenCalled()
  })

  it('preserves isolated flag on lock error for an existing isolated project', async () => {
    const projectDir = makeTempProject(false)
    writeProjectIsolationFlag(projectDir, true)

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        acquireLock: () => ({ acquired: false, pid: 4242 })
      })
    )

    expect(result).toEqual({
      status: 'error',
      error: 'This project is already open in another AIDE instance (PID 4242).',
      isolated: true
    })
  })

  it('leaves zero traces in startup diagnostics, disk, or global state on CLI --project cancellation', async () => {
    const projectDir = makeTempProject(true)
    const userArgs = ['--project', projectDir]
    const startupArgs = resolveStartupArgs(userArgs, projectDir)
    expect(startupArgs.projectPath).toBe(projectDir)

    const sanitizedArgv = sanitizeStartupArgv(['aide.exe', ...userArgs], true, projectDir)
    const sanitizedCwd = sanitizeStartupCwd(projectDir)
    expect(JSON.stringify({ sanitizedArgv, sanitizedCwd })).not.toContain(projectDir)

    const logEvent = vi.fn()
    const addRecentProject = vi.fn()
    const result = await prepareProjectOpen(
      startupArgs.projectPath!,
      { noGlobalState: startupArgs.noGlobalState },
      baseDeps({
        showDialog: async () => 'cancel',
        logEvent,
        addRecentProject
      })
    )

    expect(result).toEqual({ status: 'canceled' })
    expect(existsSync(join(projectDir, '.aide'))).toBe(false)
    expect(logEvent).not.toHaveBeenCalled()
    expect(addRecentProject).not.toHaveBeenCalled()
  })

  it('releases the project lock and returns a handled error when git exclude setup fails, allowing retry to succeed', async () => {
    const projectDir = makeTempProject(true)
    let failExclude = true

    const firstAttempt = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => 'isolated',
        acquireLock: checkAndAcquireLock,
        releaseLock,
        ensureGitExclude: () => {
          if (failExclude) {
            throw new Error('EACCES: permission denied, open .git/info/exclude')
          }
        }
      })
    )

    expect(firstAttempt.status).toBe('error')
    if (firstAttempt.status !== 'error') throw new Error('expected error')
    expect(firstAttempt.error).toContain('EACCES')
    expect(firstAttempt.isolated).toBe(true)
    // Isolation marker was already persisted before exclude failed, so next open stays Isolated.
    expect(readProjectIsolationFlag(projectDir)).toBe(true)

    // Retry with real lock acquisition succeeds because the failed attempt released the lock.
    failExclude = false
    const showDialogRetry = vi.fn()
    const secondAttempt = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: showDialogRetry,
        acquireLock: checkAndAcquireLock,
        releaseLock
      })
    )

    try {
      expect(secondAttempt.status).toBe('ready')
      if (secondAttempt.status !== 'ready') throw new Error('expected ready')
      expect(secondAttempt.isolated).toBe(true)
      expect(secondAttempt.isFirstOpen).toBe(false)
      expect(showDialogRetry).not.toHaveBeenCalled()
      expect(readFileSync(join(projectDir, '.git', 'info', 'exclude'), 'utf8')).toContain('.aide/')
    } finally {
      releaseLock(projectDir)
    }
  })

  it('rolls back freshly created .aide/ and releases lock when writing the isolation marker fails so next open cannot silently become Standard', async () => {
    const projectDir = makeTempProject(true)

    const firstAttempt = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => 'isolated',
        acquireLock: checkAndAcquireLock,
        releaseLock,
        writeIsolationFlag: () => {
          throw new Error('ENOSPC: no space left on device')
        }
      })
    )

    expect(firstAttempt.status).toBe('error')
    if (firstAttempt.status !== 'error') throw new Error('expected error')
    expect(firstAttempt.error).toContain('ENOSPC')
    expect(firstAttempt.isolated).toBe(true)
    // Incomplete .aide/ must be removed so retry prompts again instead of silently opening Standard.
    expect(existsSync(join(projectDir, '.aide'))).toBe(false)

    const showDialogRetry = vi.fn(async () => 'isolated' as const)
    const secondAttempt = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: showDialogRetry,
        acquireLock: checkAndAcquireLock,
        releaseLock
      })
    )

    try {
      expect(showDialogRetry).toHaveBeenCalledTimes(1)
      expect(secondAttempt.status).toBe('ready')
      if (secondAttempt.status !== 'ready') throw new Error('expected ready')
      expect(secondAttempt.isolated).toBe(true)
      expect(secondAttempt.isFirstOpen).toBe(true)
      expect(readProjectIsolationFlag(projectDir)).toBe(true)
    } finally {
      releaseLock(projectDir)
    }
  })

  it('releases lock without deleting existing .aide/ when setup fails on an existing isolated project', async () => {
    const projectDir = makeTempProject(true)
    writeProjectIsolationFlag(projectDir, true)

    const firstAttempt = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        acquireLock: checkAndAcquireLock,
        releaseLock,
        ensureIsolationDirs: () => {
          throw new Error('EPERM: cannot create isolated-home')
        }
      })
    )

    expect(firstAttempt.status).toBe('error')
    expect(existsSync(join(projectDir, '.aide', 'project.json'))).toBe(true)
    expect(readProjectIsolationFlag(projectDir)).toBe(true)

    // Retry succeeds because the lock was released and existing .aide/ was preserved.
    const secondAttempt = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        acquireLock: checkAndAcquireLock,
        releaseLock
      })
    )

    try {
      expect(secondAttempt.status).toBe('ready')
      if (secondAttempt.status !== 'ready') throw new Error('expected ready')
      expect(secondAttempt.isolated).toBe(true)
      expect(secondAttempt.isFirstOpen).toBe(false)
    } finally {
      releaseLock(projectDir)
    }
  })

  it('leaves zero traces in startup diagnostics, disk, or global state on CLI single-hyphen folder cancellation', async () => {
    const parentDir = makeTempProject(false)
    const hyphenDir = join(parentDir, '-private')
    mkdirSync(hyphenDir, { recursive: true })

    const userArgs = ['-private']
    const startupArgs = resolveStartupArgs(userArgs, parentDir)
    expect(startupArgs.projectPath).toBe(hyphenDir)

    const sanitizedArgv = sanitizeStartupArgv(['aide.exe', ...userArgs], true, parentDir)
    const sanitizedCwd = sanitizeStartupCwd(parentDir)
    expect(sanitizedArgv).toEqual(['[redacted]'])
    expect(JSON.stringify({ sanitizedArgv, sanitizedCwd })).not.toContain('-private')

    const logEvent = vi.fn()
    const addRecentProject = vi.fn()
    const result = await prepareProjectOpen(
      startupArgs.projectPath!,
      {},
      baseDeps({
        showDialog: async () => 'cancel',
        logEvent,
        addRecentProject
      })
    )

    expect(result).toEqual({ status: 'canceled' })
    expect(existsSync(join(hyphenDir, '.aide'))).toBe(false)
    expect(logEvent).not.toHaveBeenCalled()
    expect(addRecentProject).not.toHaveBeenCalled()
  })

  it('honors persisted isolated:true when another process initializes the folder as Isolated while the user clicks Standard', async () => {
    const projectDir = makeTempProject(true)
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()
    const rebuildMenu = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => {
          // Concurrent process initializes this folder as Isolated while our dialog is open.
          writeProjectIsolationFlag(projectDir, true)
          return 'standard'
        },
        acquireLock: checkAndAcquireLock,
        releaseLock,
        logEvent,
        addRecentProject,
        rebuildMenu
      })
    )

    try {
      expect(result.status).toBe('ready')
      if (result.status !== 'ready') throw new Error('expected ready')

      expect(result.isolated).toBe(true)
      expect(result.isFirstOpen).toBe(false)
      expect(result.skipGlobalState).toBe(true)
      expect(result.isolationCtx.isolated).toBe(true)

      // Raw path must never reach diagnostics or Recent Projects.
      expect(logEvent).toHaveBeenCalledTimes(1)
      expect(logEvent).toHaveBeenCalledWith('project-opening', {
        path: redactProjectPathForDiagnostics(projectDir, true),
        isolated: true
      })
      expect(JSON.stringify(logEvent.mock.calls)).not.toContain(projectDir)
      expect(addRecentProject).not.toHaveBeenCalled()
      expect(rebuildMenu).not.toHaveBeenCalled()

      // Isolation protections must still be applied.
      expect(readFileSync(join(projectDir, '.git', 'info', 'exclude'), 'utf8')).toContain('.aide/')
      expect(existsSync(result.isolationCtx.homeDir)).toBe(true)
    } finally {
      releaseLock(projectDir)
    }
  })

  it('aborts safely without downgrading or logging raw path when another process is mid-initialization (empty .aide/ or in-flight marker tmp)', async () => {
    for (const mode of ['empty', 'tmp'] as const) {
      const projectDir = makeTempProject(true)
      const tmpMarker = join(projectDir, '.aide', 'project.json.9999.abcd1234.tmp')
      const logEvent = vi.fn()
      const addRecentProject = vi.fn()

      const result = await prepareProjectOpen(
        projectDir,
        {},
        baseDeps({
          showDialog: async () => {
            mkdirSync(join(projectDir, '.aide'), { recursive: true })
            if (mode === 'tmp') {
              writeFileSync(tmpMarker, '{"isolated":true}\n', 'utf8')
            }
            return 'standard'
          },
          logEvent,
          addRecentProject
        })
      )

      expect(result.status).toBe('error')
      if (result.status !== 'error') throw new Error('expected error')
      expect(result.isolated).toBe(true)
      expect(result.error).toContain('currently being initialized')
      expect(existsSync(join(projectDir, '.aide'))).toBe(true)
      if (mode === 'tmp') {
        expect(existsSync(tmpMarker)).toBe(true)
      }
      expect(logEvent).not.toHaveBeenCalled()
      expect(addRecentProject).not.toHaveBeenCalled()
    }
  })

  it('aborts safely and preserves concurrent .aide/ files when another process initializes Standard while the user clicks Isolated', async () => {
    const projectDir = makeTempProject(true)
    const concurrentFile = join(projectDir, '.aide', 'concurrent-data.txt')
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()
    const writeIsolationFlag = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => {
          // Simulate another process creating and populating .aide/ without isolated:true while dialog is open.
          mkdirSync(join(projectDir, '.aide'), { recursive: true })
          writeFileSync(concurrentFile, 'unrelated concurrent data', 'utf8')
          return 'isolated'
        },
        acquireLock: checkAndAcquireLock,
        releaseLock,
        writeIsolationFlag,
        logEvent,
        addRecentProject
      })
    )

    expect(result.status).toBe('error')
    if (result.status !== 'error') throw new Error('expected error')
    expect(result.isolated).toBe(true)
    expect(result.error).toContain('initialized by another process')
    // Concurrent process data must NOT be deleted or mutated, and no lock is stranded.
    expect(existsSync(concurrentFile)).toBe(true)
    expect(readFileSync(concurrentFile, 'utf8')).toBe('unrelated concurrent data')
    expect(writeIsolationFlag).not.toHaveBeenCalled()
    expect(logEvent).not.toHaveBeenCalled()
    expect(addRecentProject).not.toHaveBeenCalled()

    const lockRetry = checkAndAcquireLock(projectDir)
    expect(lockRetry).toEqual({ acquired: true })
    releaseLock(projectDir)
  })

  it('preserves concurrent isolated .aide/ files and releases lock when setup fails after concurrent Isolated creation', async () => {
    const projectDir = makeTempProject(true)
    const concurrentFile = join(projectDir, '.aide', 'concurrent-data.txt')
    const logEvent = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => {
          writeProjectIsolationFlag(projectDir, true)
          writeFileSync(concurrentFile, 'keep concurrent isolated data', 'utf8')
          return 'standard'
        },
        acquireLock: checkAndAcquireLock,
        releaseLock,
        logEvent,
        ensureGitExclude: () => {
          throw new Error('EACCES: read-only exclude')
        }
      })
    )

    expect(result.status).toBe('error')
    if (result.status !== 'error') throw new Error('expected error')
    expect(result.isolated).toBe(true)
    expect(result.error).toContain('EACCES')
    expect(existsSync(concurrentFile)).toBe(true)
    expect(readFileSync(concurrentFile, 'utf8')).toBe('keep concurrent isolated data')
    expect(readProjectIsolationFlag(projectDir)).toBe(true)
    expect(JSON.stringify(logEvent.mock.calls)).not.toContain(projectDir)

    // Lock was released so a retry can acquire it cleanly.
    const lockRetry = checkAndAcquireLock(projectDir)
    expect(lockRetry).toEqual({ acquired: true })
    releaseLock(projectDir)
  })

  it('aborts safely without logging or downgrading when .aide/ already exists with an in-flight project.json.*.tmp marker at open start', async () => {
    const projectDir = makeTempProject(true)
    const tmpMarker = join(projectDir, '.aide', 'project.json.4321.deadbeef.tmp')
    mkdirSync(join(projectDir, '.aide'), { recursive: true })
    writeFileSync(tmpMarker, '{"isolated":true}\n', 'utf8')

    const showDialog = vi.fn()
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()
    const rebuildMenu = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog,
        logEvent,
        addRecentProject,
        rebuildMenu
      })
    )

    expect(result.status).toBe('error')
    if (result.status !== 'error') throw new Error('expected error')
    expect(result.isolated).toBe(true)
    expect(result.error).toContain('currently being initialized')
    expect(showDialog).not.toHaveBeenCalled()
    expect(logEvent).not.toHaveBeenCalled()
    expect(addRecentProject).not.toHaveBeenCalled()
    expect(rebuildMenu).not.toHaveBeenCalled()
    expect(existsSync(tmpMarker)).toBe(true)
  })

  it('honors isolated:true without race window when project.json.*.tmp is atomically renamed between directory enumeration and flag read', async () => {
    const projectDir = makeTempProject(true)
    const tmpMarker = join(projectDir, '.aide', 'project.json.4321.deadbeef.tmp')
    const finalMarker = join(projectDir, '.aide', 'project.json')
    mkdirSync(join(projectDir, '.aide'), { recursive: true })
    writeFileSync(tmpMarker, '{"isolated":true}\n', 'utf8')

    const callOrder: string[] = []
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        hasInFlightMarker: (dir) => {
          callOrder.push('enumerate')
          const seenTmp = hasInFlightIsolationMarker(dir)
          // Perform the real atomic rename right between enumeration and the flag read.
          renameSync(tmpMarker, finalMarker)
          return seenTmp
        },
        readIsolationFlag: (dir) => {
          callOrder.push('readFlag')
          return readProjectIsolationFlag(dir)
        },
        acquireLock: checkAndAcquireLock,
        releaseLock,
        logEvent,
        addRecentProject
      })
    )

    try {
      expect(callOrder).toEqual(['enumerate', 'readFlag'])
      expect(result.status).toBe('ready')
      if (result.status !== 'ready') throw new Error('expected ready')
      expect(result.isolated).toBe(true)
      expect(result.isFirstOpen).toBe(false)
      expect(result.skipGlobalState).toBe(true)
      expect(logEvent).toHaveBeenCalledWith('project-opening', {
        path: redactProjectPathForDiagnostics(projectDir, true),
        isolated: true
      })
      expect(JSON.stringify(logEvent.mock.calls)).not.toContain(projectDir)
      expect(addRecentProject).not.toHaveBeenCalled()
    } finally {
      releaseLock(projectDir)
    }
  })

  it('handles current-window confirmedMode race when another process creates .aide/ between confirmation and reopen', async () => {
    // Subcase 1: another process created empty .aide/ (mid-init) before reopen with confirmedMode: 'standard'.
    const midInitDir = makeTempProject(true)
    mkdirSync(join(midInitDir, '.aide'), { recursive: true })
    const logMid = vi.fn()
    const recentMid = vi.fn()

    const midResult = await prepareProjectOpen(
      midInitDir,
      { confirmedMode: 'standard' },
      baseDeps({ logEvent: logMid, addRecentProject: recentMid })
    )

    expect(midResult.status).toBe('error')
    if (midResult.status !== 'error') throw new Error('expected error')
    expect(midResult.isolated).toBe(true)
    expect(midResult.error).toContain('currently being initialized')
    expect(logMid).not.toHaveBeenCalled()
    expect(recentMid).not.toHaveBeenCalled()

    // Subcase 2: another process finished writing isolated:true before reopen with confirmedMode: 'standard'.
    const isoDir = makeTempProject(true)
    writeProjectIsolationFlag(isoDir, true)
    const logIso = vi.fn()
    const recentIso = vi.fn()

    const isoResult = await prepareProjectOpen(
      isoDir,
      { confirmedMode: 'standard' },
      baseDeps({
        acquireLock: checkAndAcquireLock,
        releaseLock,
        logEvent: logIso,
        addRecentProject: recentIso
      })
    )

    try {
      expect(isoResult.status).toBe('ready')
      if (isoResult.status !== 'ready') throw new Error('expected ready')
      expect(isoResult.isolated).toBe(true)
      expect(isoResult.skipGlobalState).toBe(true)
      expect(logIso).toHaveBeenCalledWith('project-opening', {
        path: redactProjectPathForDiagnostics(isoDir, true),
        isolated: true
      })
      expect(JSON.stringify(logIso.mock.calls)).not.toContain(isoDir)
      expect(recentIso).not.toHaveBeenCalled()
    } finally {
      releaseLock(isoDir)
    }
  })

  it('re-checks isolation marker after lock acquisition when concurrent .aide/ appeared during a Standard choice', async () => {
    const projectDir = makeTempProject(true)
    const logEvent = vi.fn()
    const addRecentProject = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => {
          // Concurrent process created a non-empty .aide/ directory before project.json finished writing.
          mkdirSync(join(projectDir, '.aide', 'users'), { recursive: true })
          return 'standard'
        },
        acquireLock: (dir) => {
          // Marker appears just before we hold the lock.
          writeProjectIsolationFlag(dir, true)
          return checkAndAcquireLock(dir)
        },
        releaseLock,
        logEvent,
        addRecentProject
      })
    )

    try {
      expect(result.status).toBe('ready')
      if (result.status !== 'ready') throw new Error('expected ready')
      expect(result.isolated).toBe(true)
      expect(result.skipGlobalState).toBe(true)
      expect(logEvent).toHaveBeenCalledWith('project-opening', {
        path: redactProjectPathForDiagnostics(projectDir, true),
        isolated: true
      })
      expect(JSON.stringify(logEvent.mock.calls)).not.toContain(projectDir)
      expect(addRecentProject).not.toHaveBeenCalled()
    } finally {
      releaseLock(projectDir)
    }
  })

  it('preserves unrelated files placed into .aide/ if writing the isolation marker fails', async () => {
    const projectDir = makeTempProject(true)
    const unrelatedFile = join(projectDir, '.aide', 'unrelated.txt')

    const result = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => 'isolated',
        writeIsolationFlag: () => {
          // Simulate another actor writing into .aide/ right before marker write fails.
          writeFileSync(unrelatedFile, 'keep me', 'utf8')
          throw new Error('EACCES: cannot write project.json')
        }
      })
    )

    expect(result.status).toBe('error')
    // Non-recursive rmdirSync must refuse ENOTEMPTY and preserve the unrelated file.
    expect(existsSync(unrelatedFile)).toBe(true)
    expect(readFileSync(unrelatedFile, 'utf8')).toBe('keep me')
  })

  it('preserves isolation decision on retry when acquireLock returns acquired:false with pid:0', async () => {
    const projectDir = makeTempProject(true)

    const firstAttempt = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: async () => 'isolated',
        acquireLock: () => ({ acquired: false, pid: 0 })
      })
    )

    expect(firstAttempt.status).toBe('error')
    if (firstAttempt.status !== 'error') throw new Error('expected error')
    expect(firstAttempt.isolated).toBe(true)
    expect(firstAttempt.error).toContain('lock')
    // Marker was persisted before lock acquisition, so the folder cannot silently become Standard.
    expect(readProjectIsolationFlag(projectDir)).toBe(true)

    const showDialogRetry = vi.fn()
    const secondAttempt = await prepareProjectOpen(
      projectDir,
      {},
      baseDeps({
        showDialog: showDialogRetry,
        acquireLock: checkAndAcquireLock,
        releaseLock
      })
    )

    try {
      expect(showDialogRetry).not.toHaveBeenCalled()
      expect(secondAttempt.status).toBe('ready')
      if (secondAttempt.status !== 'ready') throw new Error('expected ready')
      expect(secondAttempt.isolated).toBe(true)
      expect(readFileSync(join(projectDir, '.git', 'info', 'exclude'), 'utf8')).toContain('.aide/')
      expect(existsSync(secondAttempt.isolationCtx.homeDir)).toBe(true)
    } finally {
      releaseLock(projectDir)
    }
  })

  it('respects noGlobalState on standard projects', async () => {
    const projectDir = makeTempProject(false)
    writeFileSync(join(projectDir, 'README.md'), '# test\n', 'utf8')
    const addRecentProject = vi.fn()
    const rebuildMenu = vi.fn()

    const result = await prepareProjectOpen(
      projectDir,
      { noGlobalState: true },
      baseDeps({
        showDialog: async () => 'standard',
        addRecentProject,
        rebuildMenu
      })
    )

    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('expected ready')
    expect(result.skipGlobalState).toBe(true)
    expect(addRecentProject).not.toHaveBeenCalled()
    expect(rebuildMenu).not.toHaveBeenCalled()
  })
})
