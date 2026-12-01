import { existsSync } from 'fs'
import { join, resolve } from 'path'
import { describe, expect, it } from 'vitest'
import { APP_ICON_FILENAME, appIconFilename, appIconPath, isWindows } from './index'

describe('platform window icon helpers', () => {
  it('selects .ico on Windows and .png on Linux and macOS', () => {
    expect(appIconFilename('win32')).toBe('app_icon.ico')
    expect(appIconFilename('linux')).toBe('app_icon.png')
    expect(appIconFilename('darwin')).toBe('app_icon.png')
  })

  it('defaults to the current runtime platform', () => {
    const expected = isWindows ? 'app_icon.ico' : 'app_icon.png'
    expect(appIconFilename()).toBe(expected)
    expect(APP_ICON_FILENAME).toBe(expected)
  })

  it('joins baseDir with the platform-appropriate icon filename', () => {
    const baseDir = resolve('fake', 'app', 'root')
    expect(appIconPath(baseDir, 'win32')).toBe(join(baseDir, 'app_icon.ico'))
    expect(appIconPath(baseDir, 'linux')).toBe(join(baseDir, 'app_icon.png'))
    expect(appIconPath(baseDir, 'darwin')).toBe(join(baseDir, 'app_icon.png'))
    expect(appIconPath(baseDir)).toBe(join(baseDir, APP_ICON_FILENAME))
  })

  it('points to icon assets that exist at the repository root', () => {
    const repoRoot = resolve(__dirname, '..', '..', '..')
    expect(existsSync(appIconPath(repoRoot, 'win32'))).toBe(true)
    expect(existsSync(appIconPath(repoRoot, 'linux'))).toBe(true)
  })
})
