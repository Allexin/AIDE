import { createHash } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { electronMock, spawnMock } = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  const listeners = new Map<string, Listener[]>()
  const getList = (event: string): Listener[] => {
    let list = listeners.get(event)
    if (!list) {
      list = []
      listeners.set(event, list)
    }
    return list
  }
  const app = {
    isPackaged: false,
    getPath: vi.fn(() => '/tmp/aide-user-data'),
    quit: vi.fn(),
    once(event: string, fn: Listener) {
      getList(event).push(fn)
      return app
    },
    removeListener(event: string, fn: Listener) {
      const list = listeners.get(event)
      if (list) {
        const idx = list.indexOf(fn)
        if (idx !== -1) list.splice(idx, 1)
      }
      return app
    },
    removeAllListeners(event?: string) {
      if (event) listeners.delete(event)
      else listeners.clear()
      return app
    },
    listenerCount(event: string) {
      return getList(event).length
    },
    emit(event: string, ...args: unknown[]) {
      const fns = [...getList(event)]
      listeners.set(event, [])
      for (const fn of fns) fn(...args)
      return fns.length > 0
    }
  }
  const spawnMock = vi.fn((..._args: unknown[]) => ({
    on: vi.fn(),
    unref: vi.fn()
  }))
  return {
    electronMock: {
      app,
      BrowserWindow: { getAllWindows: vi.fn(() => []) },
      net: { fetch: vi.fn() }
    },
    spawnMock
  }
})

vi.mock('electron', () => electronMock)
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, spawn: spawnMock }
})
vi.mock('../diagnostics', () => ({ logEvent: vi.fn() }))
vi.mock('../pipeline', () => ({
  pipelineManager: { activeRun: vi.fn(() => undefined) },
  planService: { snapshot: vi.fn(() => ({})) }
}))
vi.mock('../toolbar/processManager', () => ({ getRunningCount: vi.fn(() => 0) }))

import { applyInstall, cancelInstall, canSelfUpdate, getInstallState, startInstall } from './selfUpdate'

describe('selfUpdate', () => {
  const originalPlatform = process.platform
  const originalExecPath = process.execPath
  const originalAppImage = process.env.APPIMAGE
  const originalAppDir = process.env.APPDIR
  const tempDirs: string[] = []

  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  }

  function setExecPath(execPath: string): void {
    Object.defineProperty(process, 'execPath', { value: execPath, configurable: true })
  }

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'aide-selfupdate-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    cancelInstall()
    electronMock.app.removeAllListeners('will-quit')
    electronMock.app.quit.mockReset()
    electronMock.app.getPath.mockReset()
    electronMock.app.getPath.mockReturnValue('/tmp/aide-user-data')
    electronMock.net.fetch.mockReset()
    spawnMock.mockClear()

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    Object.defineProperty(process, 'execPath', { value: originalExecPath, configurable: true })
    if (originalAppImage === undefined) delete process.env.APPIMAGE
    else process.env.APPIMAGE = originalAppImage
    if (originalAppDir === undefined) delete process.env.APPDIR
    else process.env.APPDIR = originalAppDir
    electronMock.app.isPackaged = false

    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('canSelfUpdate returns true for packaged Linux AppImage when execPath is inside APPDIR', () => {
    setPlatform('linux')
    electronMock.app.isPackaged = true
    process.env.APPIMAGE = '/home/user/bin/AIDE-0.1.500-x86_64.AppImage'
    process.env.APPDIR = '/tmp/.mount_AIDE123'
    setExecPath('/tmp/.mount_AIDE123/aide')
    expect(canSelfUpdate()).toBe(true)
  })

  it('canSelfUpdate returns false for packaged Linux .deb including when launched from an AppImage terminal', () => {
    setPlatform('linux')
    electronMock.app.isPackaged = true
    setExecPath('/opt/AIDE/aide')

    // Plain .deb launch (no APPIMAGE)
    delete process.env.APPIMAGE
    delete process.env.APPDIR
    expect(canSelfUpdate()).toBe(false)

    // .deb launched from an AppImage integrated terminal inherits both APPIMAGE and APPDIR,
    // but its execPath (/opt/AIDE/aide) does not belong to APPDIR.
    process.env.APPIMAGE = '/home/user/bin/AIDE-0.1.500-x86_64.AppImage'
    process.env.APPDIR = '/tmp/.mount_AIDE123'
    expect(canSelfUpdate()).toBe(false)

    // Empty APPIMAGE or missing APPDIR
    process.env.APPIMAGE = ''
    setExecPath('/tmp/.mount_AIDE123/aide')
    expect(canSelfUpdate()).toBe(false)
    process.env.APPIMAGE = '/home/user/bin/AIDE-0.1.500-x86_64.AppImage'
    delete process.env.APPDIR
    expect(canSelfUpdate()).toBe(false)
  })

  it('canSelfUpdate returns false for dev runs even when APPIMAGE and APPDIR match', () => {
    setPlatform('linux')
    electronMock.app.isPackaged = false
    process.env.APPIMAGE = '/home/user/bin/AIDE-0.1.500-x86_64.AppImage'
    process.env.APPDIR = '/tmp/.mount_AIDE123'
    setExecPath('/tmp/.mount_AIDE123/aide')
    expect(canSelfUpdate()).toBe(false)

    setPlatform('win32')
    electronMock.app.isPackaged = false
    expect(canSelfUpdate()).toBe(false)
  })

  it('canSelfUpdate returns true for packaged Windows builds and false for macOS', () => {
    setPlatform('win32')
    electronMock.app.isPackaged = true
    expect(canSelfUpdate()).toBe(true)

    setPlatform('darwin')
    electronMock.app.isPackaged = true
    expect(canSelfUpdate()).toBe(false)
  })

  it('refuses startInstall and applyInstall when self-update is unsupported (.deb, inherited env, or dev)', async () => {
    const assets = {
      archive: { name: 'AIDE-1.2.3-x86_64.AppImage', url: 'https://github.com/Allexin/AIDE/releases/download/v1.2.3/AIDE-1.2.3-x86_64.AppImage' },
      checksums: { name: 'SHA256SUMS', url: 'https://github.com/Allexin/AIDE/releases/download/v1.2.3/SHA256SUMS' }
    }

    // Packaged Linux .deb inheriting parent AppImage env vars
    setPlatform('linux')
    electronMock.app.isPackaged = true
    process.env.APPIMAGE = '/home/user/AIDE.AppImage'
    process.env.APPDIR = '/tmp/.mount_AIDE123'
    setExecPath('/opt/AIDE/aide')
    expect(startInstall('1.2.3', assets)).toEqual({
      ok: false,
      blockers: { work: [], toolbarProcesses: 0, otherInstances: [] }
    })
    expect(getInstallState().phase).toBe('idle')
    expect(electronMock.net.fetch).not.toHaveBeenCalled()
    expect(await applyInstall()).toEqual({
      ok: false,
      blockers: { work: [], toolbarProcesses: 0, otherInstances: [] }
    })

    // Dev run with matching APPIMAGE/APPDIR/execPath
    electronMock.app.isPackaged = false
    setExecPath('/tmp/.mount_AIDE123/aide')
    expect(startInstall('1.2.3', assets)).toEqual({
      ok: false,
      blockers: { work: [], toolbarProcesses: 0, otherInstances: [] }
    })
    expect(getInstallState().phase).toBe('idle')
  })

  it('spawns only one helper when quit is canceled and applyInstall is retried, and none after cancelInstall', async () => {
    const dir = makeTempDir()
    const userData = join(dir, 'userData')
    const appImage = join(dir, 'AIDE-0.1.0-x86_64.AppImage')
    writeFileSync(appImage, 'old-appimage', 'utf8')

    setPlatform('linux')
    electronMock.app.isPackaged = true
    electronMock.app.getPath.mockReturnValue(userData)
    process.env.APPIMAGE = appImage
    process.env.APPDIR = '/tmp/.mount_AIDE123'
    setExecPath('/tmp/.mount_AIDE123/aide')

    const payload = Buffer.from('new-appimage-binary')
    const sha = createHash('sha256').update(payload).digest('hex')
    const assets = {
      archive: { name: 'AIDE-0.1.1-x86_64.AppImage', url: 'https://github.com/Allexin/AIDE/releases/download/v0.1.1/AIDE-0.1.1-x86_64.AppImage' },
      checksums: { name: 'SHA256SUMS', url: 'https://github.com/Allexin/AIDE/releases/download/v0.1.1/SHA256SUMS' }
    }

    const stageReady = async (): Promise<void> => {
      electronMock.net.fetch.mockImplementation(async (url: string) => {
        if (url === assets.checksums.url) return new Response(`${sha}  ${assets.archive.name}\n`, { status: 200 })
        return new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } })
      })
      expect(startInstall('0.1.1', assets)).toEqual({ ok: true })
      const deadline = Date.now() + 5000
      while (getInstallState().phase !== 'ready' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(getInstallState().phase).toBe('ready')
    }

    // 1. Canceled quit followed by retry spawns only a single helper on will-quit.
    await stageReady()
    expect(await applyInstall()).toEqual({ ok: true })
    // Simulate canceled quit (will-quit not emitted), then user clicks Restart to Update again:
    expect(await applyInstall()).toEqual({ ok: true })
    expect(electronMock.app.quit).toHaveBeenCalledTimes(2)
    expect(electronMock.app.listenerCount('will-quit')).toBe(1)

    electronMock.app.emit('will-quit')
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(spawnMock).toHaveBeenCalledWith('/bin/sh', expect.any(Array), expect.any(Object))

    // 2. Canceled quit followed by cancelInstall disarms the will-quit handoff completely.
    spawnMock.mockClear()
    await stageReady()
    expect(await applyInstall()).toEqual({ ok: true })
    cancelInstall()
    expect(electronMock.app.listenerCount('will-quit')).toBe(0)
    electronMock.app.emit('will-quit')
    expect(spawnMock).not.toHaveBeenCalled()
  })
})
