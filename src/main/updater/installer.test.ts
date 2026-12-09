import { createHash } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  detectAppImageExtractAndRun, downloadFile, findBuildRoot, findChecksum, isSelfUpdateSupported,
  listLinuxAppImageProcesses, otherInstances, parseProcCmdline, parseProcEnviron, resolveUpdateDir,
  rmSyncNoAsar, selectInstallAssets, settleUpdateFolder
} from './installer'

const BASE = 'https://github.com/Allexin/AIDE/releases/download/v1.2.3/'

let dir: string

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aide-updater-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('selectInstallAssets', () => {
  const winArchive = { name: 'AIDE-1.2.3-portable.7z', url: `${BASE}AIDE-1.2.3-portable.7z` }
  const linuxAppImage = { name: 'AIDE-1.2.3-x86_64.AppImage', url: `${BASE}AIDE-1.2.3-x86_64.AppImage` }
  const linuxDeb = { name: 'AIDE-1.2.3-amd64.deb', url: `${BASE}AIDE-1.2.3-amd64.deb` }
  const checksums = { name: 'SHA256SUMS', url: `${BASE}SHA256SUMS` }

  it('selects portable.7z + SHA256SUMS on win32', () => {
    expect(selectInstallAssets([winArchive, linuxAppImage, checksums], '1.2.3', 'win32')).toEqual({ archive: winArchive, checksums })
    expect(selectInstallAssets([winArchive], '1.2.3', 'win32')).toBeNull()
    expect(selectInstallAssets([checksums], '1.2.3', 'win32')).toBeNull()
    expect(selectInstallAssets([linuxAppImage, checksums], '1.2.3', 'win32')).toBeNull()
    expect(selectInstallAssets([winArchive, checksums], '1.2.4', 'win32')).toBeNull()
    expect(selectInstallAssets(undefined, '1.2.3', 'win32')).toBeNull()
  })

  it('selects x86_64.AppImage + SHA256SUMS on linux and ignores .deb/.7z', () => {
    expect(selectInstallAssets([winArchive, linuxDeb, linuxAppImage, checksums], '1.2.3', 'linux')).toEqual({ archive: linuxAppImage, checksums })
    expect(selectInstallAssets([linuxAppImage], '1.2.3', 'linux')).toBeNull()
    expect(selectInstallAssets([linuxDeb, checksums], '1.2.3', 'linux')).toBeNull()
    expect(selectInstallAssets([winArchive, checksums], '1.2.3', 'linux')).toBeNull()
    expect(selectInstallAssets([linuxAppImage, checksums], '1.2.4', 'linux')).toBeNull()
    expect(selectInstallAssets(undefined, '1.2.3', 'linux')).toBeNull()
  })

  it('returns null on unsupported platforms', () => {
    expect(selectInstallAssets([winArchive, linuxAppImage, checksums], '1.2.3', 'darwin')).toBeNull()
  })

  it('prefers platform-first names over compatibility copies', () => {
    const winName = 'AIDE-windows-x64-1.2.3-portable.7z'
    const linuxName = 'AIDE-linux-x64-1.2.3.AppImage'
    const windows = { name: winName, url: `${BASE}${winName}` }
    const linux = { name: linuxName, url: `${BASE}${linuxName}` }
    const assets = [winArchive, linuxAppImage, checksums, windows, linux]
    expect(selectInstallAssets(assets, '1.2.3', 'win32')).toEqual({ archive: windows, checksums })
    expect(selectInstallAssets(assets, '1.2.3', 'linux')).toEqual({ archive: linux, checksums })
  })

  it('refuses a download from anywhere but the release page of the repository', () => {
    expect(selectInstallAssets([{ ...winArchive, url: 'https://example.com/AIDE-1.2.3-portable.7z' }, checksums], '1.2.3', 'win32')).toBeNull()
    expect(selectInstallAssets([{ ...linuxAppImage, url: 'https://example.com/AIDE-1.2.3-x86_64.AppImage' }, checksums], '1.2.3', 'linux')).toBeNull()
  })
})

describe('isSelfUpdateSupported', () => {
  it('allows packaged Windows builds and rejects dev runs', () => {
    expect(isSelfUpdateSupported('win32', true, {}, 'C:\\AIDE\\AIDE.exe')).toBe(true)
    expect(isSelfUpdateSupported('win32', false, {}, 'C:\\AIDE\\AIDE.exe')).toBe(false)
  })

  it('allows packaged Linux AppImage only when execPath lives inside APPDIR', () => {
    const appImageEnv = { APPIMAGE: '/home/user/AIDE-0.1.0-x86_64.AppImage', APPDIR: '/tmp/.mount_AIDEabc' }
    expect(isSelfUpdateSupported('linux', true, appImageEnv, '/tmp/.mount_AIDEabc/aide')).toBe(true)
    expect(isSelfUpdateSupported('linux', true, { ...appImageEnv, APPDIR: '/tmp/.mount_AIDEabc/' }, '/tmp/.mount_AIDEabc/aide')).toBe(true)
    // .deb without APPIMAGE
    expect(isSelfUpdateSupported('linux', true, {}, '/opt/AIDE/aide')).toBe(false)
    // .deb launched from an AppImage integrated terminal (inherits APPIMAGE + APPDIR, but execPath is /opt/AIDE/aide)
    expect(isSelfUpdateSupported('linux', true, appImageEnv, '/opt/AIDE/aide')).toBe(false)
    // Prefix-similar directory outside APPDIR must not match
    expect(isSelfUpdateSupported('linux', true, appImageEnv, '/tmp/.mount_AIDEabc2/aide')).toBe(false)
    // Missing APPDIR or blank APPIMAGE
    expect(isSelfUpdateSupported('linux', true, { APPIMAGE: '/home/user/AIDE-0.1.0-x86_64.AppImage' }, '/tmp/.mount_AIDEabc/aide')).toBe(false)
    expect(isSelfUpdateSupported('linux', true, { APPIMAGE: '', APPDIR: '/tmp/.mount_AIDEabc' }, '/tmp/.mount_AIDEabc/aide')).toBe(false)
    expect(isSelfUpdateSupported('linux', true, { APPIMAGE: '   ', APPDIR: '/tmp/.mount_AIDEabc' }, '/tmp/.mount_AIDEabc/aide')).toBe(false)
    // Dev run
    expect(isSelfUpdateSupported('linux', false, appImageEnv, '/tmp/.mount_AIDEabc/aide')).toBe(false)
  })

  it('rejects unsupported platforms', () => {
    expect(isSelfUpdateSupported('darwin', true, { APPIMAGE: '/Applications/AIDE', APPDIR: '/Applications/AIDE' }, '/Applications/AIDE/aide')).toBe(false)
  })
})

describe('resolveUpdateDir', () => {
  it('uses .update next to execPath on Windows and isolates Linux AppImages under userData/self-update', () => {
    expect(resolveUpdateDir('win32', join('C:', 'AIDE', 'AIDE.exe'), join('C:', 'Users', 'u', 'AppData', 'Roaming', 'aide')))
      .toBe(join('C:', 'AIDE', '.update'))
    expect(resolveUpdateDir('linux', '/tmp/.mount_AIDE123/aide', '/home/u/.config/aide'))
      .toBe(join('/home/u/.config/aide', 'self-update'))

    const dirA = resolveUpdateDir('linux', '/tmp/.mount_A1/aide', '/home/u/.config/aide', '/home/u/AIDE-a.AppImage')
    const dirB = resolveUpdateDir('linux', '/tmp/.mount_A2/aide', '/home/u/.config/aide', '/home/u/AIDE-b.AppImage')
    expect(dirA).toContain(join('/home/u/.config/aide', 'self-update'))
    expect(dirB).toContain(join('/home/u/.config/aide', 'self-update'))
    expect(dirA).not.toBe(dirB)
  })
})

describe('detectAppImageExtractAndRun', () => {
  const sampleMountinfo = [
    '22 1 0:20 / / rw,relatime - ext4 /dev/sda1 rw',
    '105 22 0:55 / /tmp/.mount_AIDEabc123 ro,nosuid,nodev - fuse.AIDE-0.1.500-x86_64.AppImage AIDE rw'
  ].join('\n')

  it('detects APPIMAGE_EXTRACT_AND_RUN env var and CLI flag', () => {
    expect(detectAppImageExtractAndRun({ APPIMAGE_EXTRACT_AND_RUN: '1' }, [], sampleMountinfo)).toBe(true)
    expect(detectAppImageExtractAndRun({ APPIMAGE_EXTRACT_AND_RUN: '0', APPDIR: '/tmp/.mount_AIDEabc123' }, [], sampleMountinfo)).toBe(false)
    expect(detectAppImageExtractAndRun({}, ['aide', '--appimage-extract-and-run'], sampleMountinfo)).toBe(true)
  })

  it('detects extracted APPDIR even when the runtime consumed --appimage-extract-and-run', () => {
    expect(detectAppImageExtractAndRun({ APPDIR: '/tmp/appimage_extracted_0123456789abcdef' }, ['aide'], sampleMountinfo)).toBe(true)
    expect(detectAppImageExtractAndRun({ APPDIR: '/tmp/custom-extract-dir' }, ['aide'], sampleMountinfo)).toBe(true)
    expect(detectAppImageExtractAndRun({ APPDIR: '/tmp/.mount_AIDEabc123' }, ['aide'], sampleMountinfo)).toBe(false)
    expect(detectAppImageExtractAndRun({ APPDIR: '/tmp/.mount_AIDEabc123' }, ['aide'], null)).toBe(false)
  })
})

describe('findChecksum', () => {
  const hash = 'A'.repeat(64)

  it('finds the line of the file, in text or binary mode, on any line ending', () => {
    expect(findChecksum(`${hash}  a.7z\n`, 'a.7z')).toBe('a'.repeat(64))
    expect(findChecksum(`${'b'.repeat(64)} *other\r\n${hash} *a.7z\r\n`, 'a.7z')).toBe('a'.repeat(64))
  })

  it('finds nothing for another file or a malformed line', () => {
    expect(findChecksum(`${hash}  b.7z\n`, 'a.7z')).toBeNull()
    expect(findChecksum('abc  a.7z\n', 'a.7z')).toBeNull()
  })
})

describe('downloadFile', () => {
  const body = Buffer.from('portable build')

  it('writes the file, reports progress and returns its hash', async () => {
    const dest = join(dir, 'out')
    const seen: number[] = []
    const hash = await downloadFile(async () => new Response(body, { headers: { 'content-length': String(body.length) } }), 'u', dest, {
      onProgress: (received) => seen.push(received)
    })
    expect(readFileSync(dest)).toEqual(body)
    expect(hash).toBe(createHash('sha256').update(body).digest('hex'))
    expect(seen.at(-1)).toBe(body.length)
  })

  it('fails on an HTTP error and on a short body', async () => {
    await expect(downloadFile(async () => new Response('no', { status: 404 }), 'u', join(dir, 'a'))).rejects.toThrow('HTTP 404')
    await expect(downloadFile(async () => new Response(body, { headers: { 'content-length': '999' } }), 'u', join(dir, 'b'))).rejects.toThrow('incomplete')
  })
})

describe('findBuildRoot', () => {
  const makeBuild = (root: string): void => {
    mkdirSync(join(root, 'resources'), { recursive: true })
    writeFileSync(join(root, 'AIDE.exe'), '')
    writeFileSync(join(root, 'resources', 'app.asar'), '')
  }

  it('accepts the archive root and its only subfolder', () => {
    makeBuild(dir)
    expect(findBuildRoot(dir, 'AIDE.exe')).toBe(dir)
  })

  it('looks one level down', () => {
    makeBuild(join(dir, 'win-unpacked'))
    expect(findBuildRoot(dir, 'AIDE.exe')).toBe(join(dir, 'win-unpacked'))
  })

  it('refuses anything else', () => {
    writeFileSync(join(dir, 'AIDE.exe'), '')
    expect(findBuildRoot(dir, 'AIDE.exe')).toBeNull()
  })
})

describe('otherInstances', () => {
  it('counts main processes only and keeps Windows project paths intact', () => {
    const others = otherInstances([
      { pid: 1, commandLine: 'AIDE.exe' },
      { pid: 2, commandLine: 'AIDE.exe E:\\project' },
      { pid: 3, commandLine: 'AIDE.exe --type=renderer --user-data-dir=x' },
      { pid: 4, commandLine: 'AIDE.exe C:\\AIDE\\resources\\app.asar.unpacked\\resources\\mcp\\aide-mcp.cjs serve' },
      { pid: 5, commandLine: null },
      { pid: 6, commandLine: 'AIDE.exe E:\\projects\\post-hook.cjs' }
    ], 1)
    expect(others.map((process) => process.pid)).toEqual([2, 5, 6])
  })
})

describe('Linux /proc AppImage process inspection', () => {
  it('parses NUL-delimited environ and cmdline payloads', () => {
    expect(parseProcEnviron('FOO=bar\0APPIMAGE=/opt/AIDE=1.AppImage\0EMPTY=\0')).toEqual({
      FOO: 'bar',
      APPIMAGE: '/opt/AIDE=1.AppImage',
      EMPTY: ''
    })
    expect(parseProcCmdline('/tmp/.mount_AIDE/aide\0/home/u/proj\0')).toBe('/tmp/.mount_AIDE/aide /home/u/proj')
    expect(parseProcCmdline('\0\0')).toBeNull()
  })

  it('finds only AIDE Electron GUI processes running from the same AppImage', () => {
    const procRoot = join(dir, 'proc')
    mkdirSync(procRoot)
    const exeMap = new Map<string, string>()

    const addProc = (pid: number, env: Record<string, string>, exe: string, cmdArgs: string[]): void => {
      const pidDir = join(procRoot, String(pid))
      mkdirSync(pidDir)
      const envPayload = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\0') + '\0'
      writeFileSync(join(pidDir, 'environ'), envPayload, 'utf8')
      writeFileSync(join(pidDir, 'cmdline'), cmdArgs.join('\0') + '\0', 'utf8')
      exeMap.set(pidDir, exe)
    }

    const appImage = '/home/user/bin/AIDE-0.1.500-x86_64.AppImage'
    // Self main process & renderer
    addProc(100, { APPIMAGE: appImage, APPDIR: '/tmp/.mount_AIDE1' }, '/tmp/.mount_AIDE1/aide', ['/tmp/.mount_AIDE1/aide', '/proj1'])
    addProc(101, { APPIMAGE: appImage, APPDIR: '/tmp/.mount_AIDE1' }, '/tmp/.mount_AIDE1/aide', ['/tmp/.mount_AIDE1/aide', '--type=renderer'])
    // Integrated terminal shell inheriting APPIMAGE & APPDIR — must NOT match
    addProc(102, { APPIMAGE: appImage, APPDIR: '/tmp/.mount_AIDE1' }, '/bin/bash', ['/bin/bash', '-l'])
    // AppImage FUSE runtime parent — exe is the AppImage itself, not $APPDIR/aide — must NOT match
    addProc(103, { APPIMAGE: appImage, APPDIR: '/tmp/.mount_AIDE1' }, appImage, [appImage])
    // Second AIDE GUI instance from same AppImage (even if its project path contains post-hook.cjs)
    addProc(200, { APPIMAGE: appImage, APPDIR: '/tmp/.mount_AIDE2/' }, '/tmp/.mount_AIDE2/aide', ['/tmp/.mount_AIDE2/aide', '/home/user/post-hook.cjs'])
    // MCP shim & hook fallback launched with ELECTRON_RUN_AS_NODE=1 — excluded by invocation
    addProc(201, { APPIMAGE: appImage, APPDIR: '/tmp/.mount_AIDE2', ELECTRON_RUN_AS_NODE: '1' }, '/tmp/.mount_AIDE2/aide', ['/tmp/.mount_AIDE2/aide', '/tmp/.mount_AIDE2/resources/app.asar.unpacked/resources/mcp/aide-mcp.cjs'])
    addProc(202, { APPIMAGE: appImage, APPDIR: '/tmp/.mount_AIDE2', ELECTRON_RUN_AS_NODE: '1' }, '/tmp/.mount_AIDE2/aide', ['/tmp/.mount_AIDE2/aide', '/tmp/.mount_AIDE2/resources/app.asar.unpacked/resources/hooks/post-hook.cjs'])
    // Different AppImage path — must NOT match
    addProc(300, { APPIMAGE: '/opt/other/AIDE.AppImage', APPDIR: '/tmp/.mount_AIDE3' }, '/tmp/.mount_AIDE3/aide', ['/tmp/.mount_AIDE3/aide'])
    // Another instance with kernel ' (deleted)' suffix on exe symlink
    addProc(400, { APPIMAGE: appImage, APPDIR: '/tmp/.mount_AIDE4' }, '/tmp/.mount_AIDE4/aide (deleted)', ['/tmp/.mount_AIDE4/aide'])
    // Non-numeric /proc entry
    writeFileSync(join(procRoot, 'uptime'), '123.45 67.89\n', 'utf8')

    const procs = listLinuxAppImageProcesses(appImage, 'aide', {
      procRoot,
      readExe: (pidDir) => exeMap.get(pidDir) ?? null,
      realpath: (p) => p
    })

    expect(procs.map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 101, 200, 400])
    expect(otherInstances(procs, 100).map((p) => p.pid).sort((a, b) => a - b)).toEqual([200, 400])
  })
})

describe('settleUpdateFolder', () => {
  const update = (): string => join(dir, '.update')
  const dead = (): boolean => false

  beforeEach(() => { mkdirSync(update()) })

  it('tells the waiting helper it runs, and leaves its files alone', () => {
    writeFileSync(join(update(), 'apply.json'), '{}')
    expect(settleUpdateFolder(update(), dead)).toEqual({})
    expect(existsSync(join(update(), 'started'))).toBe(true)
    expect(existsSync(join(update(), 'apply.json'))).toBe(true)
  })

  it('removes the folder after a success', () => {
    writeFileSync(join(update(), 'apply.json'), '{}')
    writeFileSync(join(update(), 'result.json'), JSON.stringify({ ok: true, error: '' }))
    expect(settleUpdateFolder(update(), dead)).toEqual({})
    expect(existsSync(update())).toBe(false)
  })

  it('reports a failure with what the helper logged', () => {
    writeFileSync(join(update(), 'apply.json'), '{}')
    writeFileSync(join(update(), 'helper.log'), 'moved nothing')
    writeFileSync(join(update(), 'result.json'), JSON.stringify({ ok: false, error: 'locked' }))
    expect(settleUpdateFolder(update(), dead)).toEqual({ error: 'locked', log: 'moved nothing' })
    expect(existsSync(update())).toBe(false)
  })

  it('clears up after a helper that died without a result', () => {
    writeFileSync(join(update(), 'apply.json'), '{}')
    writeFileSync(join(update(), 'started'), '1')
    expect(settleUpdateFolder(update(), dead)).toEqual({})
    expect(existsSync(update())).toBe(false)
  })

  it('keeps the download of a live instance and removes that of a dead one', () => {
    mkdirSync(join(update(), 'staging-111'))
    mkdirSync(join(update(), 'staging-222'))
    settleUpdateFolder(update(), (pid) => pid === 111)
    expect(existsSync(join(update(), 'staging-111'))).toBe(true)
    expect(existsSync(join(update(), 'staging-222'))).toBe(false)
  })

  it('removes an abandoned download entirely', () => {
    mkdirSync(join(update(), 'staging-222'))
    settleUpdateFolder(update(), dead)
    expect(existsSync(update())).toBe(false)
  })

  it('handles Linux self-update helper result.json identically to Windows for the owning AppImage', () => {
    const linuxUpdate = join(dir, 'self-update')
    mkdirSync(linuxUpdate)
    writeFileSync(join(linuxUpdate, 'apply.json'), JSON.stringify({
      appImagePath: '/home/user/AIDE.AppImage',
      attemptId: 'attempt-123',
      stagedAppImage: '/home/user/.config/aide/self-update/staging-1/AIDE-1.2.3-x86_64.AppImage',
      oldPids: [1]
    }))
    writeFileSync(join(linuxUpdate, 'helper.log'), '2026-01-01T00:00:00Z failed: rollback\n')
    writeFileSync(join(linuxUpdate, 'result.json'), '{"ok":false,"error":"The new version exited during startup, so the previous version was restored."}\n')

    // A different AppImage must NOT consume or delete this AppImage's failure report.
    expect(settleUpdateFolder(linuxUpdate, dead, { appImagePath: '/opt/other/AIDE.AppImage' })).toEqual({})
    expect(existsSync(linuxUpdate)).toBe(true)

    // The owning AppImage reads the error and cleans up.
    expect(settleUpdateFolder(linuxUpdate, dead, { appImagePath: '/home/user/AIDE.AppImage' })).toEqual({
      error: 'The new version exited during startup, so the previous version was restored.',
      log: '2026-01-01T00:00:00Z failed: rollback\n'
    })
    expect(existsSync(linuxUpdate)).toBe(false)
  })

  it('prevents a second unrelated AppImage launch from acknowledging startup or clearing a live helper', () => {
    const linuxUpdate = join(dir, 'self-update-attempt')
    mkdirSync(linuxUpdate)
    writeFileSync(join(linuxUpdate, 'apply.json'), JSON.stringify({
      appImagePath: '/home/user/AIDE.AppImage',
      attemptId: 'tok-abc'
    }))
    writeFileSync(join(linuxUpdate, 'helper.pid'), '9999\n')

    // Second launch of a different AppImage while helper is waiting: ignored.
    expect(settleUpdateFolder(linuxUpdate, (pid) => pid === 9999, { appImagePath: '/home/user/other.AppImage' })).toEqual({})
    expect(existsSync(join(linuxUpdate, 'started'))).toBe(false)

    // Second manual launch of the SAME AppImage without matching attemptId: ignored.
    expect(settleUpdateFolder(linuxUpdate, (pid) => pid === 9999, { appImagePath: '/home/user/AIDE.AppImage' })).toEqual({})
    expect(existsSync(join(linuxUpdate, 'started'))).toBe(false)

    // Replacement launch WITH matching appImagePath and attemptId writes `started` with the token.
    expect(settleUpdateFolder(linuxUpdate, (pid) => pid === 9999, {
      appImagePath: '/home/user/AIDE.AppImage',
      attemptId: 'tok-abc'
    })).toEqual({})
    expect(readFileSync(join(linuxUpdate, 'started'), 'utf8')).toBe('tok-abc')

    // Another launch while helper.pid is still alive (before result.json is written) leaves the folder alone.
    expect(settleUpdateFolder(linuxUpdate, (pid) => pid === 9999, { appImagePath: '/home/user/AIDE.AppImage' })).toEqual({})
    expect(existsSync(linuxUpdate)).toBe(true)

    // Once the helper is dead without result.json, the folder is cleaned up.
    expect(settleUpdateFolder(linuxUpdate, dead, { appImagePath: '/home/user/AIDE.AppImage' })).toEqual({})
    expect(existsSync(linuxUpdate)).toBe(false)
  })

  it('rmSyncNoAsar deletes directories cleanly and restores process.noAsar', () => {
    const proc = process as { noAsar?: boolean }
    const hadNoAsar = 'noAsar' in proc
    const prev = proc.noAsar
    try {
      proc.noAsar = false
      const staged = join(dir, 'staged')
      mkdirSync(join(staged, 'resources'), { recursive: true })
      writeFileSync(join(staged, 'resources', 'app.asar'), 'fake-asar')
      rmSyncNoAsar(staged, { recursive: true, force: true })
      expect(existsSync(staged)).toBe(false)
      expect(proc.noAsar).toBe(false)
    } finally {
      if (!hadNoAsar) delete proc.noAsar
      else proc.noAsar = prev
    }
  })
})
