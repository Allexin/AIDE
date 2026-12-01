import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { afterAll, describe, expect, it } from 'vitest'

const SCRIPTS_DIR = resolve(__dirname, '..', '..', '..', 'scripts')
const SCRIPT_PATH = join(SCRIPTS_DIR, 'analyze-crashes.mjs')
const SCRIPT_URL = pathToFileURL(SCRIPT_PATH).href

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
