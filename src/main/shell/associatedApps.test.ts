import { describe, expect, it } from 'vitest'
import { expandEnvVars, parseOpenCommand, parseRegQueryOutput } from './associatedApps'

describe('associatedApps helpers', () => {
  it('expands Windows environment variables case-insensitively', () => {
    const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' }
    expect(expandEnvVars('%SYSTEMROOT%\\notepad.exe', env)).toBe('C:\\Windows\\notepad.exe')
    expect(expandEnvVars('"%programfiles%\\App\\app.exe"', env)).toBe('"C:\\Program Files\\App\\app.exe"')
  })

  it('parses quoted and unquoted open command templates', () => {
    const env = { ProgramFiles: 'C:\\Program Files' }
    expect(
      parseOpenCommand('"%ProgramFiles%\\7-Zip\\7zFM.exe" "%1"', 'E:\\test\\a.zip', env)
    ).toEqual({
      exe: 'C:\\Program Files\\7-Zip\\7zFM.exe',
      args: ['E:\\test\\a.zip']
    })

    expect(
      parseOpenCommand('C:\\Tools\\hex.exe --readonly %L', 'E:\\test\\data.bin', env)
    ).toEqual({
      exe: 'C:\\Tools\\hex.exe',
      args: ['--readonly', 'E:\\test\\data.bin']
    })

    // Appends filePath if template has no %1 placeholder
    expect(parseOpenCommand('"C:\\Tools\\viewer.exe"', 'E:\\test\\data.bin', env)).toEqual({
      exe: 'C:\\Tools\\viewer.exe',
      args: ['E:\\test\\data.bin']
    })
  })

  it('parses reg.exe query output rows', () => {
    const sample = [
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.zip\\OpenWithList',
      '    a    REG_SZ    7zFM.exe',
      '    b    REG_SZ    explorer.exe',
      '    MRUList    REG_SZ    ab',
      '    (Default)    REG_SZ    C:\\Program Files\\App\\app.exe "%1"',
      ''
    ].join('\r\n')

    expect(parseRegQueryOutput(sample)).toEqual([
      { name: 'a', type: 'REG_SZ', value: '7zFM.exe' },
      { name: 'b', type: 'REG_SZ', value: 'explorer.exe' },
      { name: 'MRUList', type: 'REG_SZ', value: 'ab' },
      { name: '(Default)', type: 'REG_SZ', value: 'C:\\Program Files\\App\\app.exe "%1"' }
    ])
  })
})
