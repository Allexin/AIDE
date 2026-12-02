import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

interface LinuxCrashEntry {
  ts: string
  source: 'coredumpctl' | 'journalctl'
  pid: number | null
  signal: string | null
  msg: string
}

interface AnalyzeCrashesModule {
  resolveDefaultUserData: (platform?: string, env?: Record<string, string>, home?: string) => string
  formatSystemdSince: (sinceIso?: string) => string | null
  formatLinuxSignal: (sig?: string | number | null) => string | null
  isAideProcessName: (value?: string | null) => boolean
  parseCoredumpctlJson: (stdout: string) => LinuxCrashEntry[]
  parseJournalctlJson: (stdout: string) => LinuxCrashEntry[]
  readLinuxCrashes: (
    sinceIso?: string,
    opts?: { platform?: string; run?: (file: string, args: string[]) => string }
  ) => LinuxCrashEntry[]
}

const SCRIPTS_DIR = resolve(__dirname, '..', '..', '..', 'scripts')
const SCRIPT_PATH = join(SCRIPTS_DIR, 'analyze-crashes.mjs')
const SCRIPT_URL = pathToFileURL(SCRIPT_PATH).href

let mod: AnalyzeCrashesModule

beforeAll(async () => {
  mod = (await import(/* @vite-ignore */ SCRIPT_URL)) as AnalyzeCrashesModule
})

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function callResolveDefaultUserData(platform: string, env: Record<string, string>, home: string): string {
  const code = `
    import { resolveDefaultUserData } from ${JSON.stringify(SCRIPT_URL)};
    process.stdout.write(resolveDefaultUserData(${JSON.stringify(platform)}, ${JSON.stringify(env)}, ${JSON.stringify(home)}));
  `
  return execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
}

describe('scripts/analyze-crashes.mjs resolveDefaultUserData', () => {
  it('honors XDG_CONFIG_HOME on non-Windows without trimming and falls back to ~/.config/aide', () => {
    expect(callResolveDefaultUserData('linux', { XDG_CONFIG_HOME: '/custom/cfg' }, '/home/u')).toBe(
      join('/custom/cfg', 'aide')
    )
    expect(callResolveDefaultUserData('linux', { XDG_CONFIG_HOME: '/custom/cfg ' }, '/home/u')).toBe(
      join('/custom/cfg ', 'aide')
    )
    expect(callResolveDefaultUserData('linux', { XDG_CONFIG_HOME: '' }, '/home/u')).toBe(
      join('/home/u', '.config', 'aide')
    )
    expect(callResolveDefaultUserData('linux', {}, '/home/u')).toBe(join('/home/u', '.config', 'aide'))
    expect(callResolveDefaultUserData('darwin', { XDG_CONFIG_HOME: '/mac/cfg' }, '/Users/u')).toBe(
      join('/mac/cfg', 'aide')
    )
    expect(callResolveDefaultUserData('darwin', {}, '/Users/u')).toBe(join('/Users/u', '.config', 'aide'))
  })

  it('uses APPDATA on Windows with Roaming fallback', () => {
    expect(callResolveDefaultUserData('win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'C:\\Users\\u')).toBe(
      join('C:\\Users\\u\\AppData\\Roaming', 'aide')
    )
    expect(callResolveDefaultUserData('win32', {}, 'C:\\Users\\u')).toBe(
      join('C:\\Users\\u', 'AppData', 'Roaming', 'aide')
    )
  })

  it('runs main() when invoked directly or through a symlink', () => {
    const temp = mkdtempSync(join(tmpdir(), 'aide-analyze-cli-'))
    tempDirs.push(temp)
    const missingDiag = join(temp, 'missing-diagnostics')

    const directOut = execFileSync(process.execPath, [SCRIPT_PATH, '--dir', missingDiag, '--no-os'], {
      encoding: 'utf8'
    })
    expect(directOut).toContain(`No diagnostics directory yet: ${missingDiag}`)

    // Symlink the scripts directory (junction on Windows requires no elevated privilege) and invoke through it.
    const linkedScripts = join(temp, 'linked-scripts')
    symlinkSync(SCRIPTS_DIR, linkedScripts, process.platform === 'win32' ? 'junction' : 'dir')
    const viaLinkOut = execFileSync(
      process.execPath,
      [join(linkedScripts, 'analyze-crashes.mjs'), '--dir', missingDiag, '--no-os'],
      { encoding: 'utf8' }
    )
    expect(viaLinkOut).toContain(`No diagnostics directory yet: ${missingDiag}`)
  })
})

describe('scripts/analyze-crashes.mjs Linux crash corroboration', () => {
  it('formats ISO timestamps for systemd --since and handles invalid inputs', () => {
    expect(mod.formatSystemdSince('2026-12-02T09:05:04.500Z')).toBe('2026-12-02 09:05:04 UTC')
    expect(mod.formatSystemdSince('not-a-date')).toBeNull()
    expect(mod.formatSystemdSince('')).toBeNull()
  })

  it('formats numeric and string Linux signals', () => {
    expect(mod.formatLinuxSignal(11)).toBe('SIGSEGV')
    expect(mod.formatLinuxSignal(6)).toBe('SIGABRT')
    expect(mod.formatLinuxSignal(31)).toBe('SIG31')
    expect(mod.formatLinuxSignal('SIGBUS')).toBe('SIGBUS')
    expect(mod.formatLinuxSignal(null)).toBeNull()
  })

  it('parses coredumpctl JSON and filters to AIDE/Electron entries', () => {
    const payload = JSON.stringify([
      {
        time: 1733140000000000,
        pid: 4321,
        sig: 11,
        corefile: 'present',
        exe: '/opt/AIDE/aide'
      },
      {
        time: 1733140001000000,
        pid: 9999,
        sig: 6,
        corefile: 'missing',
        exe: '/usr/bin/firefox'
      },
      // Unrelated binary living under a directory named AIDE — must NOT match
      {
        time: 1733140001500000,
        pid: 7777,
        sig: 11,
        corefile: 'present',
        exe: '/home/u/AIDE/node_modules/esbuild/bin/esbuild'
      },
      {
        time: 1733140002000000,
        pid: 5555,
        sig: 6,
        corefile: 'present',
        exe: '/home/u/AIDE/node_modules/electron/dist/electron'
      }
    ])

    const entries = mod.parseCoredumpctlJson(payload)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toEqual({
      ts: new Date(1733140000000).toISOString(),
      source: 'coredumpctl',
      pid: 4321,
      signal: 'SIGSEGV',
      msg: '/opt/AIDE/aide (pid=4321, core=present)'
    })
    expect(entries[1].signal).toBe('SIGABRT')
    expect(entries[1].pid).toBe(5555)
    expect(mod.parseCoredumpctlJson('')).toEqual([])
    expect(mod.parseCoredumpctlJson('No coredumps found.')).toEqual([])
  })

  it('parses journalctl NDJSON kernel messages for segfaults and OOM kills', () => {
    const oomBytes = Array.from(Buffer.from('Out of memory: Killed process 8123 (aide) total-vm:4194304kB', 'utf8'))
    const ndjson = [
      JSON.stringify({
        __REALTIME_TIMESTAMP: '1733140010000000',
        _PID: '4321',
        SYSLOG_IDENTIFIER: 'kernel',
        MESSAGE: 'aide[4321]: segfault at 0 ip 00007f0000 sp 00007fff00 error 4 in aide[55a000+1000]'
      }),
      JSON.stringify({
        __REALTIME_TIMESTAMP: '1733140020000000',
        SYSLOG_IDENTIFIER: 'kernel',
        MESSAGE: oomBytes
      }),
      // Harmless message mentioning aide (not a crash) — ignored
      JSON.stringify({
        __REALTIME_TIMESTAMP: '1733140025000000',
        SYSLOG_IDENTIFIER: 'kernel',
        MESSAGE: 'audit: aide started successfully'
      }),
      // Crash in unrelated process — ignored
      JSON.stringify({
        __REALTIME_TIMESTAMP: '1733140030000000',
        SYSLOG_IDENTIFIER: 'kernel',
        MESSAGE: 'chrome[100]: segfault at 0 ip 0000'
      }),
      // Unrelated process crashing inside a directory named AIDE — ignored
      JSON.stringify({
        __REALTIME_TIMESTAMP: '1733140035000000',
        SYSLOG_IDENTIFIER: 'kernel',
        MESSAGE: 'esbuild[200]: segfault at 0 ip 0000 in /home/u/AIDE/node_modules/esbuild'
      }),
      'malformed json line'
    ].join('\n')

    const entries = mod.parseJournalctlJson(ndjson)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      ts: new Date(1733140010000).toISOString(),
      source: 'journalctl',
      pid: 4321,
      signal: 'SIGSEGV'
    })
    expect(entries[1]).toMatchObject({
      ts: new Date(1733140020000).toISOString(),
      source: 'journalctl',
      signal: 'OOM'
    })
    expect(entries[1].msg).toContain('Killed process 8123 (aide)')
  })

  it('combines coredumpctl and journalctl on Linux and returns [] cleanly when unavailable', () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const combined = mod.readLinuxCrashes('2026-12-01T00:00:00.000Z', {
      platform: 'linux',
      run: (file, args) => {
        calls.push({ file, args })
        if (file === 'coredumpctl') {
          return JSON.stringify([
            { time: 1733140000000000, pid: 100, sig: 11, corefile: 'present', exe: '/opt/AIDE/aide' }
          ])
        }
        return JSON.stringify({
          __REALTIME_TIMESTAMP: '1733140050000000',
          SYSLOG_IDENTIFIER: 'kernel',
          MESSAGE: 'aide[100]: segfault at 0 ip 0000'
        })
      }
    })
    expect(calls.map((c) => c.file)).toEqual(['coredumpctl', 'journalctl'])
    expect(calls[0].args).toContain('--since')
    expect(calls[1].args).toContain('2026-12-01 00:00:00 UTC')
    expect(combined).toHaveLength(2)
    // Sorted newest-first
    expect(combined[0].source).toBe('journalctl')
    expect(combined[1].source).toBe('coredumpctl')

    // Falls back cleanly when coredumpctl is missing (ENOENT)
    const journalOnly = mod.readLinuxCrashes('2026-12-01T00:00:00.000Z', {
      platform: 'linux',
      run: (file) => {
        if (file === 'coredumpctl') throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
        return JSON.stringify({
          __REALTIME_TIMESTAMP: '1733140050000000',
          SYSLOG_IDENTIFIER: 'kernel',
          MESSAGE: 'Out of memory: Killed process 200 (electron)'
        })
      }
    })
    expect(journalOnly).toHaveLength(1)
    expect(journalOnly[0].signal).toBe('OOM')

    // Returns [] cleanly when neither tool is available
    const unavailable = mod.readLinuxCrashes('2026-12-01T00:00:00.000Z', {
      platform: 'linux',
      run: () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      }
    })
    expect(unavailable).toEqual([])

    // Skips entirely on non-Linux platforms
    let invoked = false
    expect(
      mod.readLinuxCrashes('2026-12-01T00:00:00.000Z', {
        platform: 'win32',
        run: () => {
          invoked = true
          return ''
        }
      })
    ).toEqual([])
    expect(invoked).toBe(false)
  })

  it('emits osEvents and linuxEvents fields cleanly in --json mode with --no-os', () => {
    const temp = mkdtempSync(join(tmpdir(), 'aide-analyze-json-'))
    tempDirs.push(temp)
    const raw = execFileSync(process.execPath, [SCRIPT_PATH, '--dir', temp, '--json', '--no-os'], {
      encoding: 'utf8'
    })
    const parsed = JSON.parse(raw) as {
      windowsEvents: unknown[]
      linuxEvents: unknown[]
      osEvents: unknown[]
    }
    expect(parsed.windowsEvents).toEqual([])
    expect(parsed.linuxEvents).toEqual([])
    expect(parsed.osEvents).toEqual([])
  })
})
