import { describe, expect, it } from 'vitest'
import { getCommandLineArgumentsHelp, hasCommandLineHelpArg } from './startupArgs'

describe('getCommandLineArgumentsHelp', () => {
  it('uses Windows example paths on win32', () => {
    const help = getCommandLineArgumentsHelp('win32')
    expect(help).toContain('  aide E:\\Projects\\Foo\n')
    expect(help).toContain('  aide --project E:\\Projects\\Foo --no-restore\n')
    expect(help).toContain('  aide E:\\Projects\\Foo --no-restore --cli codex\n')
    expect(help).not.toContain('/path/to/project')
  })

  it('uses POSIX example paths on linux and darwin', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const help = getCommandLineArgumentsHelp(platform)
      expect(help).toContain('  aide /path/to/project\n')
      expect(help).toContain('  aide --project /path/to/project --no-restore\n')
      expect(help).toContain('  aide /path/to/project --no-restore --cli codex\n')
      expect(help).not.toContain('E:\\Projects\\Foo')
    }
  })

  it('defaults to the current runtime platform', () => {
    const help = getCommandLineArgumentsHelp()
    const expectedPath = process.platform === 'win32' ? 'E:\\Projects\\Foo' : '/path/to/project'
    expect(help).toContain(`  aide ${expectedPath}\n`)
  })
})

describe('hasCommandLineHelpArg', () => {
  it('recognizes --help and -h', () => {
    expect(hasCommandLineHelpArg(['--help'])).toBe(true)
    expect(hasCommandLineHelpArg(['-h'])).toBe(true)
    expect(hasCommandLineHelpArg(['--project', '/path/to/project'])).toBe(false)
  })
})
