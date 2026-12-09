import { spawn, spawnSync } from 'child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WINDOWS_HELPER_LAUNCH_COMMAND } from './installer'

// The real helper against a fake install folder: a copy of cmd.exe stands in for AIDE.exe on Windows,
// and fake executable shell scripts stand in for the AppImage on Linux.
const SCRIPT = resolve(__dirname, '../../../resources/updater/apply-update.ps1')
const LINUX_SCRIPT = resolve(__dirname, '../../../resources/updater/apply-update.sh')
const GITATTRIBUTES = resolve(__dirname, '../../../.gitattributes')
const CMD = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')

describe('apply-update.sh static checks', () => {
  it('uses a POSIX sh shebang, LF-only line endings, and a git eol=lf rule', () => {
    const content = readFileSync(LINUX_SCRIPT, 'utf8')
    expect(content.startsWith('#!/bin/sh\n')).toBe(true)
    expect(content).not.toContain('\r')

    const attrs = readFileSync(GITATTRIBUTES, 'utf8')
    expect(attrs).toMatch(/resources\/updater\/apply-update\.sh\s+.*eol=lf/)
  })
})

describe.runIf(process.platform === 'win32')('apply-update.ps1', () => {
  let root: string
  let install: string
  let update: string
  let build: string

  function config(args: string[], limits: { exit?: number; start?: number } = {}): string {
    const path = join(update, 'apply.json')
    writeFileSync(path, JSON.stringify({
      installDir: install,
      newDir: build,
      exeName: 'AIDE.exe',
      args,
      workingDir: root,
      exitLimitSeconds: limits.exit ?? 10,
      startLimitSeconds: limits.start ?? 10
    }))
    return path
  }

  function runHelper(configPath: string): void {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-ConfigPath', configPath], { encoding: 'utf8', timeout: 60_000 })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  }

  const result = (): { ok: boolean; error: string } => JSON.parse(readFileSync(join(update, 'result.json'), 'utf8'))
  const marker = (name: string): string => readFileSync(join(install, name), 'utf8')

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aide-apply-'))
    install = join(root, 'AIDE')
    update = join(install, '.update')
    build = join(update, 'staging-1', 'unpacked')
    mkdirSync(join(install, 'resources'), { recursive: true })
    mkdirSync(join(build, 'resources'), { recursive: true })
    copyFileSync(CMD, join(install, 'AIDE.exe'))
    copyFileSync(CMD, join(build, 'AIDE.exe'))
    writeFileSync(join(install, 'resources', 'version.txt'), 'old')
    writeFileSync(join(build, 'resources', 'version.txt'), 'new')
    writeFileSync(join(install, 'keep-me.txt'), 'user file')
  })

  afterEach(() => {
    // The fake app has just run: an antivirus may hold the fresh executable for a while.
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    } catch {
      // Left in the temp folder.
    }
  })

  it('swaps the build, starts it and removes the old files', () => {
    // "AIDE" reports in as the new version does, and stays for a moment.
    runHelper(config(['/c', `echo 1> ${join(update, 'started')}`]))
    expect(result().ok).toBe(true)
    expect(marker('resources/version.txt')).toBe('new')
    expect(marker('keep-me.txt')).toBe('user file')
    expect(existsSync(join(update, 'old'))).toBe(false)
  }, 60_000)

  it('restores the old build when the new one exits without reporting in', () => {
    runHelper(config(['/c', 'exit 1']))
    expect(result().ok).toBe(false)
    expect(result().error).toContain('previous version was restored')
    expect(marker('resources/version.txt')).toBe('old')
    expect(existsSync(join(build, 'resources', 'version.txt'))).toBe(true)
  }, 60_000)

  it('waits for the running app and gives up at the limit without touching anything', async () => {
    // cmd.exe with an open stdin: runs until killed, with no child to outlive it.
    const running = spawn(join(install, 'AIDE.exe'), ['/k'], { stdio: ['pipe', 'ignore', 'ignore'] })
    try {
      runHelper(config(['/c', 'exit 0'], { exit: 1 }))
    } finally {
      running.kill()
      await new Promise((done) => running.once('exit', done))
    }
    expect(result().ok).toBe(false)
    expect(result().error).toContain('still running')
    expect(marker('resources/version.txt')).toBe('old')
  }, 60_000)

  it('stops an MCP shim, which only holds the files', () => {
    const shim = spawn(join(install, 'AIDE.exe'), ['/k', 'rem aide-mcp.cjs'], { stdio: ['pipe', 'ignore', 'ignore'] })
    const exited = new Promise((done) => shim.once('exit', done))
    runHelper(config(['/c', `echo 1> ${join(update, 'started')}`]))
    expect(result().ok).toBe(true)
    expect(marker('resources/version.txt')).toBe('new')
    return exited
  }, 60_000)

  it('survives parent exit and swaps the build when launched via WINDOWS_HELPER_LAUNCH_COMMAND', async () => {
    const configPath = config(['/c', `echo 1> ${join(update, 'started')}`])
    const psExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const launcher = spawnSync(process.execPath, [
      '-e',
      'const { spawnSync } = require("child_process"); const r = spawnSync(process.env.AIDE_UPDATE_PS, ["-NoProfile", "-NonInteractive", "-Command", process.env.LAUNCH_CMD], { cwd: process.env.AIDE_UPDATE_DIR, stdio: "pipe", encoding: "utf8", windowsHide: true }); if (r.status !== 0) { console.error(r.stderr); process.exit(r.status || 1); } process.exit(0);'
    ], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        LAUNCH_CMD: WINDOWS_HELPER_LAUNCH_COMMAND,
        AIDE_UPDATE_PS: psExe,
        AIDE_UPDATE_SCRIPT: SCRIPT,
        AIDE_UPDATE_CONFIG: configPath,
        AIDE_UPDATE_DIR: update
      }
    })
    expect(launcher.stderr).toBe('')
    expect(launcher.status).toBe(0)

    const resultPath = join(update, 'result.json')
    const deadline = Date.now() + 20_000
    while (!existsSync(resultPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(existsSync(resultPath)).toBe(true)
    expect(result().ok).toBe(true)
    expect(marker('resources/version.txt')).toBe('new')
    expect(existsSync(join(update, 'old'))).toBe(false)
  }, 60_000)
})

describe.runIf(process.platform === 'linux')('apply-update.sh', () => {
  let root: string
  let appImage: string
  let update: string
  let staged: string
  let versionFile: string
  let argsFile: string
  let oldArgsFile: string

  function writeExecutable(filePath: string, script: string): void {
    writeFileSync(filePath, script, { encoding: 'utf8', mode: 0o755 })
    chmodSync(filePath, 0o755)
  }

  function writeConfig(opts: {
    oldPids?: number[]
    args?: string[]
    exeName?: string
    attemptId?: string
    extractAndRun?: boolean
    exit?: number
    start?: number
  } = {}): string {
    const path = join(update, 'apply.json')
    writeFileSync(path, JSON.stringify({
      appImagePath: appImage,
      stagedAppImage: staged,
      attemptId: opts.attemptId ?? 'attempt-test-1',
      extractAndRun: opts.extractAndRun ?? false,
      exeName: opts.exeName ?? '',
      oldPids: opts.oldPids ?? [],
      args: opts.args ?? [],
      workingDir: root,
      exitLimitSeconds: opts.exit ?? 10,
      startLimitSeconds: opts.start ?? 10
    }))
    return path
  }

  function runHelper(configPath: string): void {
    const res = spawnSync('/bin/sh', [LINUX_SCRIPT, configPath], { encoding: 'utf8', timeout: 30_000 })
    expect(res.stderr).toBe('')
    expect(res.status).toBe(0)
  }

  const readResult = (): { ok: boolean; error: string } => JSON.parse(readFileSync(join(update, 'result.json'), 'utf8'))

  async function waitForFile(filePath: string, timeoutMs = 5000): Promise<string> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (existsSync(filePath)) return readFileSync(filePath, 'utf8')
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error(`Timed out waiting for ${filePath}`)
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aide-apply-linux-'))
    appImage = join(root, 'AIDE-0.1.0-x86_64.AppImage')
    update = join(root, 'self-update')
    staged = join(update, 'staging-1', 'AIDE-0.1.1-x86_64.AppImage')
    versionFile = join(root, 'ran-version.txt')
    argsFile = join(root, 'ran-args.txt')
    oldArgsFile = join(root, 'old-args.txt')
    mkdirSync(join(update, 'staging-1'), { recursive: true })

    writeExecutable(
      appImage,
      `#!/bin/sh\nprintf 'old' > '${versionFile}'\nprintf '%s\\n' "$@" > '${oldArgsFile}'\n`
    )
    writeExecutable(
      staged,
      `#!/bin/sh\nprintf 'new' > '${versionFile}'\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf '%s' "$AIDE_SELF_UPDATE_ATTEMPT" > '${join(update, 'started')}'\n`
    )
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('atomically swaps the AppImage, passes attempt token and original args, removes backup, and reports success', () => {
    runHelper(writeConfig({ args: ['--flag', 'path with spaces'], attemptId: 'tok-ok' }))
    expect(readResult()).toEqual({ ok: true, error: '' })
    expect(readFileSync(versionFile, 'utf8')).toBe('new')
    expect(readFileSync(argsFile, 'utf8')).toBe('--flag\npath with spaces\n')
    expect(readFileSync(join(update, 'started'), 'utf8')).toBe('tok-ok')
    expect(existsSync(`${appImage}.old`)).toBe(false)
    expect(statSync(appImage).mode & 0o111).not.toBe(0)
  }, 30_000)

  it('rolls back when the new AppImage exits without a matching attemptId acknowledgement', () => {
    // Simulate a stray `started` file from an unrelated launch with a different token.
    writeFileSync(join(update, 'started'), 'unrelated-attempt', 'utf8')
    writeExecutable(staged, '#!/bin/sh\nexit 1\n')
    runHelper(writeConfig({ attemptId: 'tok-expected' }))
    const res = readResult()
    expect(res.ok).toBe(false)
    expect(res.error).toContain('previous version was restored')
    expect(readFileSync(appImage, 'utf8')).toContain("printf 'old'")
    expect(existsSync(`${appImage}.old`)).toBe(false)
  }, 30_000)

  it('preserves --appimage-extract-and-run on both replacement and rollback relaunches', async () => {
    // 1. Replacement launch path
    runHelper(writeConfig({ args: ['/proj'], extractAndRun: true }))
    expect(readResult()).toEqual({ ok: true, error: '' })
    expect(readFileSync(argsFile, 'utf8')).toBe('--appimage-extract-and-run\n/proj\n')

    // 2. Rollback launch path: reset appImage to old and make staged crash
    rmSync(join(update, 'started'), { force: true })
    rmSync(join(update, 'result.json'), { force: true })
    rmSync(oldArgsFile, { force: true })
    writeExecutable(appImage, `#!/bin/sh\nprintf 'old' > '${versionFile}'\nprintf '%s\\n' "$@" > '${oldArgsFile}'\n`)
    writeExecutable(staged, '#!/bin/sh\nexit 1\n')

    runHelper(writeConfig({ args: ['/proj'], extractAndRun: true }))
    expect(readResult().ok).toBe(false)
    expect(await waitForFile(oldArgsFile)).toBe('--appimage-extract-and-run\n/proj\n')
  }, 30_000)

  it('waits for running old PIDs, aborts at the limit, and preserves any pre-existing backup', async () => {
    const existingBackup = `${appImage}.old`
    writeFileSync(existingBackup, 'pre-existing-backup-sentinel', 'utf8')

    const sleeper = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
    try {
      runHelper(writeConfig({ oldPids: [sleeper.pid!], exit: 1 }))
    } finally {
      sleeper.kill('SIGKILL')
      await new Promise((done) => sleeper.once('exit', done))
    }
    const res = readResult()
    expect(res.ok).toBe(false)
    expect(res.error).toContain('still running')
    expect(readFileSync(appImage, 'utf8')).toContain("printf 'old'")
    expect(readFileSync(existingBackup, 'utf8')).toBe('pre-existing-backup-sentinel')
  }, 30_000)

  it('preserves a pre-existing .old file across both successful swap and rollback', () => {
    const existingBackup = `${appImage}.old`
    writeFileSync(existingBackup, 'user-manual-backup', 'utf8')

    // 1. Successful swap preserves the pre-existing .old file
    runHelper(writeConfig())
    expect(readResult()).toEqual({ ok: true, error: '' })
    expect(readFileSync(versionFile, 'utf8')).toBe('new')
    expect(readFileSync(existingBackup, 'utf8')).toBe('user-manual-backup')

    // 2. Rollback restores old AppImage and still preserves the pre-existing .old file
    rmSync(join(update, 'started'), { force: true })
    rmSync(join(update, 'result.json'), { force: true })
    writeExecutable(appImage, `#!/bin/sh\nprintf 'old' > '${versionFile}'\n`)
    writeExecutable(staged, '#!/bin/sh\nexit 1\n')

    runHelper(writeConfig())
    expect(readResult().ok).toBe(false)
    expect(readResult().error).toContain('previous version was restored')
    expect(readFileSync(appImage, 'utf8')).toContain("printf 'old'")
    expect(readFileSync(existingBackup, 'utf8')).toBe('user-manual-backup')
  }, 30_000)

  it('preserves a pre-existing .old directory and still rolls back cleanly', () => {
    const existingBackupDir = `${appImage}.old`
    mkdirSync(existingBackupDir)
    const nestedFile = join(existingBackupDir, 'keep.txt')
    writeFileSync(nestedFile, 'do-not-touch', 'utf8')

    // 1. Successful swap leaves the .old directory untouched
    runHelper(writeConfig())
    expect(readResult()).toEqual({ ok: true, error: '' })
    expect(readFileSync(versionFile, 'utf8')).toBe('new')
    expect(statSync(existingBackupDir).isDirectory()).toBe(true)
    expect(readFileSync(nestedFile, 'utf8')).toBe('do-not-touch')

    // 2. Rollback restores old AppImage without moving into the .old directory
    rmSync(join(update, 'started'), { force: true })
    rmSync(join(update, 'result.json'), { force: true })
    writeExecutable(appImage, `#!/bin/sh\nprintf 'old' > '${versionFile}'\n`)
    writeExecutable(staged, '#!/bin/sh\nexit 1\n')

    runHelper(writeConfig())
    expect(readResult().ok).toBe(false)
    expect(readResult().error).toContain('previous version was restored')
    expect(readFileSync(appImage, 'utf8')).toContain("printf 'old'")
    expect(statSync(existingBackupDir).isDirectory()).toBe(true)
    expect(readFileSync(nestedFile, 'utf8')).toBe('do-not-touch')
  }, 30_000)

  it('discovers running instances via /proc with symlinked APPIMAGE and ignores ELECTRON_RUN_AS_NODE shims', async () => {
    const fakeAppDir = join(root, 'fake-appdir')
    mkdirSync(fakeAppDir, { recursive: true })
    const fakeExe = join(fakeAppDir, 'aide')
    copyFileSync('/bin/sleep', fakeExe)
    chmodSync(fakeExe, 0o755)

    const symlinkAppImage = join(root, 'aide-symlink.AppImage')
    symlinkSync(appImage, symlinkAppImage)

    // 1. Live GUI instance with symlinked APPIMAGE blocks via /proc even when oldPids is empty.
    const guiProc = spawn(fakeExe, ['30'], {
      stdio: 'ignore',
      env: { ...process.env, APPIMAGE: symlinkAppImage, APPDIR: fakeAppDir }
    })
    try {
      runHelper(writeConfig({ oldPids: [], exeName: 'aide', exit: 1 }))
    } finally {
      guiProc.kill('SIGKILL')
      await new Promise((done) => guiProc.once('exit', done))
    }
    expect(readResult().ok).toBe(false)
    expect(readResult().error).toContain('still running')
    expect(readFileSync(appImage, 'utf8')).toContain("printf 'old'")

    // 2. Node-mode shim (ELECTRON_RUN_AS_NODE=1) does NOT block the swap.
    rmSync(join(update, 'result.json'), { force: true })
    const shimProc = spawn(fakeExe, ['30'], {
      stdio: 'ignore',
      env: { ...process.env, APPIMAGE: symlinkAppImage, APPDIR: fakeAppDir, ELECTRON_RUN_AS_NODE: '1' }
    })
    try {
      runHelper(writeConfig({ oldPids: [], exeName: 'aide', exit: 2 }))
    } finally {
      shimProc.kill('SIGKILL')
      await new Promise((done) => shimProc.once('exit', done))
    }
    expect(readResult()).toEqual({ ok: true, error: '' })
    expect(readFileSync(versionFile, 'utf8')).toBe('new')
  }, 30_000)
})
