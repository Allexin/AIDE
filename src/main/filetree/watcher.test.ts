import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'events'
import type * as fsTypes from 'fs'
import type { BrowserWindow } from 'electron'
import type { FilteredTreeWatcherOptions, TreeChangeListener } from './linuxWatcher'

class MockFSWatcher extends EventEmitter {
  close = vi.fn()
  ref = vi.fn().mockReturnThis()
  unref = vi.fn().mockReturnThis()
}

const mockWatch = vi.fn()
const mockCreateFilteredTreeWatcher = vi.fn()

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fsTypes>()
  return {
    ...actual,
    watch: (...args: unknown[]) => mockWatch(...args)
  }
})

vi.mock('../diagnostics', () => ({
  logEvent: vi.fn()
}))

vi.mock('./gitStatus', () => ({
  runGitStatus: vi.fn().mockResolvedValue({ changed: [], deleted: [], untracked: [] })
}))

vi.mock('./linuxWatcher', () => ({
  createFilteredTreeWatcher: (
    rootDir: string,
    options: FilteredTreeWatcherOptions,
    onChange: TreeChangeListener
  ) => mockCreateFilteredTreeWatcher(rootDir, options, onChange)
}))

import { logEvent } from '../diagnostics'
import { startProjectWatcher, stopProjectWatcher } from './watcher'

function fakeWindow(): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: { send: vi.fn() }
  } as unknown as BrowserWindow
}

describe('watcher platform selection and error logging', () => {
  const originalPlatform = process.platform
  const startedProjects: string[] = []

  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockWatch.mockImplementation(() => new MockFSWatcher())
    mockCreateFilteredTreeWatcher.mockImplementation(() => ({
      close: vi.fn(),
      watchedDirCount: () => 1,
      limitHit: false
    }))
  })

  afterEach(() => {
    while (startedProjects.length > 0) {
      stopProjectWatcher(startedProjects.pop()!)
    }
    setPlatform(originalPlatform)
  })

  it('uses createFilteredTreeWatcher on linux, logs limits/errors via logEvent, and closes cleanly', () => {
    setPlatform('linux')
    const closeTree = vi.fn()
    let capturedOpts: FilteredTreeWatcherOptions | undefined
    mockCreateFilteredTreeWatcher.mockImplementation((_root: string, opts: FilteredTreeWatcherOptions) => {
      capturedOpts = opts
      return { close: closeTree, watchedDirCount: () => 3, limitHit: false }
    })

    const gitWatcher = new MockFSWatcher()
    mockWatch.mockReturnValue(gitWatcher)

    const projectPath = '/tmp/linux-project'
    startedProjects.push(projectPath)
    startProjectWatcher(projectPath, fakeWindow())

    expect(mockCreateFilteredTreeWatcher).toHaveBeenCalledTimes(1)
    expect(mockCreateFilteredTreeWatcher).toHaveBeenCalledWith(projectPath, expect.any(Object), expect.any(Function))
    // fs.watch should only be called once for .git, NOT recursively on projectPath
    expect(mockWatch).toHaveBeenCalledTimes(1)
    expect(mockWatch.mock.calls[0][0]).toContain('.git')

    // Trigger onLimit and onError callbacks and verify logEvent records them
    capturedOpts?.onLimit?.('ENOSPC', {
      reason: 'ENOSPC',
      watchedDirs: 42,
      maxWatches: 4096,
      dirPath: '/tmp/linux-project/src',
      message: 'no space'
    })
    expect(logEvent).toHaveBeenCalledWith(
      'fs-watcher-limit',
      expect.objectContaining({
        projectPath,
        reason: 'ENOSPC',
        watchedDirs: 42,
        maxWatches: 4096
      }),
      'warn'
    )

    capturedOpts?.onError?.(Object.assign(new Error('permission denied'), { code: 'EACCES' }), '/tmp/linux-project/priv')
    expect(logEvent).toHaveBeenCalledWith(
      'fs-watcher-error',
      expect.objectContaining({
        projectPath,
        dirPath: '/tmp/linux-project/priv',
        code: 'EACCES'
      }),
      'warn'
    )

    stopProjectWatcher(projectPath)
    expect(closeTree).toHaveBeenCalledTimes(1)
    expect(gitWatcher.close).toHaveBeenCalledTimes(1)
  })

  it('uses recursive fs.watch on win32 and darwin and closes watchers on stopProjectWatcher', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      vi.clearAllMocks()
      setPlatform(platform)

      const treeWatcher = new MockFSWatcher()
      const gitWatcher = new MockFSWatcher()
      mockWatch.mockReturnValueOnce(treeWatcher).mockReturnValueOnce(gitWatcher)

      const projectPath = `/tmp/${platform}-project`
      startedProjects.push(projectPath)
      startProjectWatcher(projectPath, fakeWindow())

      expect(mockCreateFilteredTreeWatcher).not.toHaveBeenCalled()
      expect(mockWatch).toHaveBeenCalledWith(projectPath, { recursive: true }, expect.any(Function))

      stopProjectWatcher(projectPath)
      expect(treeWatcher.close).toHaveBeenCalledTimes(1)
      expect(gitWatcher.close).toHaveBeenCalledTimes(1)
    }
  })

  it('logs recursive fs.watch errors and ENOSPC via logEvent instead of swallowing silently', () => {
    setPlatform('win32')
    mockWatch.mockImplementationOnce(() => {
      throw Object.assign(new Error('watch limit reached'), { code: 'ENOSPC' })
    })
    mockWatch.mockImplementationOnce(() => {
      throw Object.assign(new Error('no .git'), { code: 'ENOENT' })
    })

    const projectPath = 'C:\\Projects\\failing-project'
    startedProjects.push(projectPath)
    expect(() => startProjectWatcher(projectPath, fakeWindow())).not.toThrow()

    expect(logEvent).toHaveBeenCalledWith(
      'fs-watcher-limit',
      expect.objectContaining({ projectPath, reason: 'ENOSPC' }),
      'warn'
    )
    // ENOENT on .git (non-git repo) must NOT log an error
    expect(logEvent).not.toHaveBeenCalledWith(
      'fs-watcher-error',
      expect.anything(),
      expect.anything()
    )
  })
})
