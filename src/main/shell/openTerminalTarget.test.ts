import { describe, it, expect } from 'vitest'
import { resolve } from 'path'
import { pathToFileURL } from 'url'
import { resolveTerminalTarget, type TerminalTargetFs } from './openTerminalTarget'

const isWin = process.platform === 'win32'

function makeFs(files: string[], dirs: string[] = []): TerminalTargetFs {
  const norm = (p: string): string => (isWin ? p.toLowerCase() : p)
  const fileSet = new Set(files.map(norm))
  const dirSet = new Set(dirs.map(norm))
  return {
    existsSync: (p: string) => fileSet.has(norm(p)) || dirSet.has(norm(p)),
    isDirectory: (p: string) => dirSet.has(norm(p)),
    homedir: () => (isWin ? 'C:\\Users\\test' : '/home/test')
  }
}

describe('resolveTerminalTarget', () => {
  const projectPath = isWin ? 'E:\\Projects\\demo' : '/projects/demo'

  it('opens http, https, and mailto URLs externally', () => {
    const fs = makeFs([])
    expect(resolveTerminalTarget('https://example.com/path?a=1', projectPath, fs)).toEqual({
      action: 'open-external',
      target: 'https://example.com/path?a=1'
    })
    expect(resolveTerminalTarget('http://example.com', projectPath, fs)).toEqual({
      action: 'open-external',
      target: 'http://example.com'
    })
    expect(resolveTerminalTarget('mailto:test@example.com', projectPath, fs)).toEqual({
      action: 'open-external',
      target: 'mailto:test@example.com'
    })
  })

  it('adds scheme for localhost:port and www. domains', () => {
    const fs = makeFs([])
    expect(resolveTerminalTarget('localhost:5173/app', projectPath, fs)).toEqual({
      action: 'open-external',
      target: 'http://localhost:5173/app'
    })
    expect(resolveTerminalTarget('127.0.0.1:8080', projectPath, fs)).toEqual({
      action: 'open-external',
      target: 'http://127.0.0.1:8080'
    })
    expect(resolveTerminalTarget('www.example.com/docs', projectPath, fs)).toEqual({
      action: 'open-external',
      target: 'https://www.example.com/docs'
    })
  })

  it('blocks unsupported and dangerous URL schemes', () => {
    const fs = makeFs([])
    expect(resolveTerminalTarget('ms-msdt:/id', projectPath, fs)).toEqual({
      action: 'blocked',
      target: 'ms-msdt:/id',
      reason: 'unsupported-scheme'
    })
    expect(resolveTerminalTarget('javascript:alert(1)', projectPath, fs)).toEqual({
      action: 'blocked',
      target: 'javascript:alert(1)',
      reason: 'unsupported-scheme'
    })
    expect(resolveTerminalTarget('ftp://example.com/file', projectPath, fs)).toEqual({
      action: 'blocked',
      target: 'ftp://example.com/file',
      reason: 'unsupported-scheme'
    })
  })

  it('opens files and folders inside the project in AIDE with line/column info', () => {
    const relTarget = resolve(projectPath, 'src/main/index.ts')
    const scriptInProject = resolve(projectPath, 'scripts/deploy.ps1')
    const dirInProject = resolve(projectPath, 'src/main')
    const fs = makeFs([relTarget, scriptInProject], [dirInProject])

    expect(resolveTerminalTarget('src/main/index.ts', projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: relTarget,
      relativePath: 'src/main/index.ts',
      isDirectory: false
    })
    expect(resolveTerminalTarget('src/main/index.ts:42:10', projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: relTarget,
      relativePath: 'src/main/index.ts',
      isDirectory: false,
      line: 42,
      column: 10
    })
    expect(resolveTerminalTarget('src/main/index.ts:75-80', projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: relTarget,
      relativePath: 'src/main/index.ts',
      isDirectory: false,
      line: 75
    })
    expect(resolveTerminalTarget('src/main/index.ts:75:1-80:10', projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: relTarget,
      relativePath: 'src/main/index.ts',
      isDirectory: false,
      line: 75,
      column: 1
    })
    expect(resolveTerminalTarget('src/main/index.ts#L75-L80', projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: relTarget,
      relativePath: 'src/main/index.ts',
      isDirectory: false,
      line: 75
    })
    expect(resolveTerminalTarget('src/main/index.ts(42,10)', projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: relTarget,
      relativePath: 'src/main/index.ts',
      isDirectory: false,
      line: 42,
      column: 10
    })
    // Scripts inside the project open safely as text inside AIDE rather than executing
    expect(resolveTerminalTarget('scripts/deploy.ps1', projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: scriptInProject,
      relativePath: 'scripts/deploy.ps1',
      isDirectory: false
    })
    expect(resolveTerminalTarget('src/main', projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: dirInProject,
      relativePath: 'src/main',
      isDirectory: true
    })
  })

  it('opens outside-project files via OS and blocks outside-project executables', () => {
    const absDoc = isWin ? 'D:\\docs\\notes.md' : '/outside/docs/notes.md'
    const absExe = isWin ? 'C:\\tools\\app.exe' : '/outside/tools/app.exe'
    const absBat = isWin ? 'D:\\scripts\\run.bat' : '/outside/scripts/run.bat'
    const absDir = isWin ? 'D:\\tools.cmd' : '/outside/tools.cmd'
    const fs = makeFs([absDoc, absExe, absBat], [absDir])

    expect(resolveTerminalTarget(absDoc, projectPath, fs)).toEqual({
      action: 'open-path',
      target: absDoc
    })
    expect(resolveTerminalTarget(absExe, projectPath, fs)).toEqual({
      action: 'blocked',
      target: absExe,
      reason: 'blocked-executable'
    })
    expect(resolveTerminalTarget(absBat, projectPath, fs)).toEqual({
      action: 'blocked',
      target: absBat,
      reason: 'blocked-executable'
    })
    expect(resolveTerminalTarget(absDir, projectPath, fs)).toEqual({
      action: 'open-path',
      target: absDir
    })
  })

  it('handles file:// URLs both inside and outside the project', () => {
    const docInProject = resolve(projectPath, 'README.md')
    const batOutside = isWin ? 'D:\\outside\\run.bat' : '/outside/run.bat'
    const fs = makeFs([docInProject, batOutside])

    const docUrl = pathToFileURL(docInProject).href
    const batUrl = pathToFileURL(batOutside).href

    expect(resolveTerminalTarget(docUrl, projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: docInProject,
      relativePath: 'README.md',
      isDirectory: false
    })
    expect(resolveTerminalTarget(`${docUrl}#L75-L80`, projectPath, fs)).toEqual({
      action: 'open-in-aide',
      target: docInProject,
      relativePath: 'README.md',
      isDirectory: false,
      line: 75
    })
    expect(resolveTerminalTarget(batUrl, projectPath, fs)).toEqual({
      action: 'blocked',
      target: batOutside,
      reason: 'blocked-executable'
    })
  })

  it('ignores empty strings and unknown plain tokens', () => {
    const fs = makeFs([])
    expect(resolveTerminalTarget('   ', projectPath, fs)).toEqual({
      action: 'ignore',
      reason: 'empty'
    })
    expect(resolveTerminalTarget('someRandomWord', projectPath, fs)).toEqual({
      action: 'ignore',
      reason: 'not-found'
    })
  })
})
