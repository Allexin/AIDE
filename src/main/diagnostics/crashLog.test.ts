import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readProjectIsolationFlag,
  redactProjectPathForDiagnostics,
  writeProjectIsolationFlag
} from '../config/projectIsolation'

const mockUserDataState = vi.hoisted(() => ({ userDataDir: '', isPackaged: true }))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => mockUserDataState.userDataDir),
    getVersion: vi.fn(() => '0.0.0-test'),
    get isPackaged() {
      return mockUserDataState.isPackaged
    }
  }
}))

import {
  logEvent,
  markCleanExit,
  redactDataForIsolatedPaths,
  registerIsolatedDiagnosticPath,
  sanitizeDiagnosticProjectPath,
  sanitizeStartupArgv,
  sanitizeStartupCwd,
  startRecorder,
  unregisterIsolatedDiagnosticPath
} from './crashLog'

const tempDirs: string[] = []

function makeTempDir(prefix = 'aide-crashlog-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  markCleanExit('test-cleanup')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors on Windows.
    }
  }
})

describe('startup diagnostics path sanitization', () => {
  it('redacts untrusted folders without .aide/ across all CLI argument forms and cwd', () => {
    const untrustedDir = makeTempDir('aide-secret-untrusted-')
    const otherCwd = makeTempDir('aide-neutral-cwd-')

    expect(sanitizeDiagnosticProjectPath(untrustedDir, otherCwd)).toBe('[redacted]')
    expect(sanitizeStartupCwd(untrustedDir)).toBe('[redacted]')

    expect(sanitizeStartupArgv(['aide.exe', '--project', untrustedDir], true, otherCwd)).toEqual([
      '--project',
      '[redacted]'
    ])
    expect(sanitizeStartupArgv(['aide.exe', `--project=${untrustedDir}`], true, otherCwd)).toEqual([
      '--project=[redacted]'
    ])
    expect(sanitizeStartupArgv(['aide.exe', untrustedDir], true, otherCwd)).toEqual(['[redacted]'])
    expect(sanitizeStartupArgv(['aide.exe', '--', untrustedDir], true, otherCwd)).toEqual([
      '--',
      '[redacted]'
    ])
    expect(sanitizeStartupArgv(['aide.exe', '.', '--no-restore'], true, untrustedDir)).toEqual([
      '[redacted]',
      '--no-restore'
    ])
  })

  it('redacts single-hyphen positional folder names like -private to match startupArgs parsing', () => {
    const parentDir = makeTempDir('aide-hyphen-parent-')
    const untrustedHyphen = join(parentDir, '-private')
    mkdirSync(untrustedHyphen, { recursive: true })

    expect(sanitizeStartupArgv(['aide.exe', '-private'], true, parentDir)).toEqual(['[redacted]'])
    expect(sanitizeStartupArgv(['aide.exe', '-h'], true, parentDir)).toEqual(['-h'])
    expect(sanitizeStartupArgv(['aide.exe', '--cli=codex', '--help'], true, parentDir)).toEqual([
      '--cli=codex',
      '--help'
    ])

    // Existing isolated single-hyphen folder is redacted to [isolated:<hash>].
    const isolatedHyphen = join(parentDir, '-iso-dir')
    mkdirSync(isolatedHyphen, { recursive: true })
    writeProjectIsolationFlag(isolatedHyphen, true)
    expect(sanitizeStartupArgv(['aide.exe', '-iso-dir'], true, parentDir)).toEqual([
      redactProjectPathForDiagnostics(isolatedHyphen, true)
    ])

    // Existing standard single-hyphen folder is preserved.
    const standardHyphen = join(parentDir, '-std-dir')
    mkdirSync(join(standardHyphen, '.aide'), { recursive: true })
    expect(sanitizeStartupArgv(['aide.exe', '-std-dir'], true, parentDir)).toEqual(['-std-dir'])
  })

  it('redacts existing isolated project paths to [isolated:<hash>]', () => {
    const isolatedDir = makeTempDir('aide-secret-isolated-')
    writeProjectIsolationFlag(isolatedDir, true)
    const expected = redactProjectPathForDiagnostics(isolatedDir, true)

    expect(sanitizeStartupCwd(isolatedDir)).toBe(expected)
    expect(sanitizeStartupArgv(['aide.exe', '--project', isolatedDir], true, isolatedDir)).toEqual([
      '--project',
      expected
    ])
    expect(sanitizeStartupArgv(['aide.exe', `--project=${isolatedDir}`], true, isolatedDir)).toEqual([
      `--project=${expected}`
    ])

    // In-flight project.json.*.tmp marker is also redacted until finalized.
    const midInitDir = makeTempDir('aide-mid-init-')
    mkdirSync(join(midInitDir, '.aide'), { recursive: true })
    writeFileSync(join(midInitDir, '.aide', 'project.json.1234.abcd.tmp'), '{"isolated":true}\n', 'utf8')
    expect(sanitizeStartupArgv(['aide.exe', '--project', midInitDir], true, midInitDir)).toEqual([
      '--project',
      '[redacted]'
    ])
    expect(sanitizeStartupCwd(midInitDir)).toBe('[redacted]')
  })

  it('redacts without race window when project.json.*.tmp is atomically renamed between enumeration and flag read', () => {
    const raceDir = makeTempDir('aide-rename-race-')
    const tmpMarker = join(raceDir, '.aide', 'project.json.5678.feedface.tmp')
    const finalMarker = join(raceDir, '.aide', 'project.json')
    mkdirSync(join(raceDir, '.aide'), { recursive: true })
    writeFileSync(tmpMarker, '{"isolated":true}\n', 'utf8')

    const callOrder: string[] = []
    const sanitized = sanitizeDiagnosticProjectPath(raceDir, raceDir, {
      hasInFlightMarker: (dir) => {
        callOrder.push('enumerate')
        const seenTmp = readdirSync(join(dir, '.aide')).some(
          (name) => name.startsWith('project.json.') && name.endsWith('.tmp')
        )
        // Perform the real atomic rename right between enumeration and flag read.
        renameSync(tmpMarker, finalMarker)
        return seenTmp
      },
      readIsolationFlag: (dir) => {
        callOrder.push('readFlag')
        return readProjectIsolationFlag(dir)
      }
    })

    expect(callOrder).toEqual(['enumerate', 'readFlag'])
    expect(sanitized).toBe(redactProjectPathForDiagnostics(raceDir, true))
    expect(sanitized).not.toContain(raceDir)
  })

  it('preserves existing standard project paths and non-path CLI options', () => {
    const standardDir = makeTempDir('aide-standard-proj-')
    mkdirSync(join(standardDir, '.aide'), { recursive: true })

    expect(sanitizeStartupCwd(standardDir)).toBe(standardDir)
    expect(
      sanitizeStartupArgv(
        ['aide.exe', '--project', standardDir, '--no-restore', '--cli', 'codex'],
        true,
        standardDir
      )
    ).toEqual(['--project', standardDir, '--no-restore', '--cli', 'codex'])

    // Dev mode preserves Electron's app entry at argv[1] and sanitizes user args from argv[2].
    const untrustedDir = makeTempDir('aide-dev-untrusted-')
    expect(
      sanitizeStartupArgv(
        ['electron.exe', 'out/main/index.js', '--project', untrustedDir],
        false,
        standardDir
      )
    ).toEqual(['out/main/index.js', '--project', '[redacted]'])
  })

  it('writes session-start diagnostics without leaking an untrusted --project CLI path', () => {
    const userDataDir = makeTempDir('aide-userdata-')
    const untrustedDir = makeTempDir('aide-cli-cancel-secret-')
    mockUserDataState.userDataDir = userDataDir
    mockUserDataState.isPackaged = true

    const origArgv = process.argv
    const origCwd = process.cwd
    process.argv = ['aide.exe', '--project', untrustedDir]
    process.cwd = () => untrustedDir
    try {
      startRecorder()
    } finally {
      process.argv = origArgv
      process.cwd = origCwd
    }

    const eventsRaw = readFileSync(join(userDataDir, 'diagnostics', 'events.jsonl'), 'utf8')
    expect(eventsRaw).toContain('"kind":"session-start"')
    expect(eventsRaw).not.toContain(untrustedDir)
    expect(eventsRaw).not.toContain('aide-cli-cancel-secret-')
    expect(eventsRaw).toContain('"[redacted]"')
  })

  it('redacts registered isolated project paths in diagnostic payloads without altering sibling prefixes', () => {
    const isolatedWinPath = 'E:\\Work\\SecretProj'
    const siblingWinPath = 'E:\\Work\\SecretProj2'
    const expectedTag = redactProjectPathForDiagnostics(isolatedWinPath, true, 'win32')

    const redacted = redactDataForIsolatedPaths(
      {
        cwd: isolatedWinPath,
        nested: {
          file: 'e:/work/secretproj/src/app.ts',
          message: `Failed reading ${isolatedWinPath}\\.aide\\docs\\toolbar.md`,
          sibling: siblingWinPath
        },
        list: [isolatedWinPath, `${siblingWinPath}\\README.md`]
      },
      [isolatedWinPath],
      'win32'
    )

    expect(redacted).toEqual({
      cwd: expectedTag,
      nested: {
        file: `${expectedTag}/src/app.ts`,
        message: `Failed reading ${expectedTag}\\.aide\\docs\\toolbar.md`,
        sibling: siblingWinPath
      },
      list: [expectedTag, `${siblingWinPath}\\README.md`]
    })

    // End-to-end through logEvent when an isolated project is registered
    const userDataDir = makeTempDir('aide-diag-iso-log-')
    const isolatedDir = makeTempDir('aide-diag-secret-proj-')
    mockUserDataState.userDataDir = userDataDir
    mockUserDataState.isPackaged = true
    startRecorder()
    registerIsolatedDiagnosticPath(isolatedDir)
    try {
      logEvent('pty-spawn', { tabId: 'tab-1', cwd: isolatedDir, nested: { p: join(isolatedDir, 'a.txt') } })
    } finally {
      unregisterIsolatedDiagnosticPath(isolatedDir)
    }
    const raw = readFileSync(join(userDataDir, 'diagnostics', 'events.jsonl'), 'utf8')
    const line = raw.trim().split('\n').find((l) => l.includes('"kind":"pty-spawn"'))
    expect(line).toBeDefined()
    expect(line).not.toContain(isolatedDir)
    expect(line).toContain(redactProjectPathForDiagnostics(isolatedDir, true))
  })

  it('redacts shared object references under multiple keys and cyclic payloads safely', () => {
    const isolatedPath = 'E:\\Work\\SharedSecret'
    const expectedTag = redactProjectPathForDiagnostics(isolatedPath, true, 'win32')
    const shared: Record<string, unknown> = { cwd: isolatedPath, file: `${isolatedPath}\\a.ts` }
    shared.self = shared

    const redacted = redactDataForIsolatedPaths(
      { first: shared, second: shared },
      [isolatedPath],
      'win32'
    ) as Record<string, Record<string, unknown>>

    expect(redacted.first.cwd).toBe(expectedTag)
    expect(redacted.first.file).toBe(`${expectedTag}\\a.ts`)
    expect(redacted.second.cwd).toBe(expectedTag)
    expect(redacted.second.file).toBe(`${expectedTag}\\a.ts`)
    expect(redacted.first).toBe(redacted.second)
    expect(redacted.first.self).toBe(redacted.first)
  })
})
