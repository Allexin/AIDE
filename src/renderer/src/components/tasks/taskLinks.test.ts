import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectFileOfLink, resolveDescriptionLink } from './taskLinks'

const WIN = 'E:\\Projects\\app'
const POSIX = '/home/u/app'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('task links as project files', () => {
  it('opens project-relative links, with the anchor dropped', () => {
    expect(projectFileOfLink(WIN, 'docs/spec.md#csp')).toEqual({ absolute: 'E:\\Projects\\app\\docs\\spec.md', relative: 'docs/spec.md' })
    expect(projectFileOfLink(WIN, './docs/spec.md')).toEqual({ absolute: 'E:\\Projects\\app\\docs\\spec.md', relative: 'docs/spec.md' })
    expect(projectFileOfLink(WIN, '/docs\\spec.md')).toEqual({ absolute: 'E:\\Projects\\app\\docs\\spec.md', relative: 'docs/spec.md' })
    expect(projectFileOfLink(POSIX, 'docs/a/../spec.md')).toEqual({ absolute: '/home/u/app/docs/spec.md', relative: 'docs/spec.md' })
    // Leading single "/" remains project-relative even when its prefix matches the project path.
    expect(projectFileOfLink('/home/u/App', '/home/u/App/docs/x.md')).toEqual({
      absolute: '/home/u/App/home/u/App/docs/x.md',
      relative: 'home/u/App/docs/x.md'
    })
    expect(projectFileOfLink('/home/u/App', '/home/u/app/docs/x.md')).toEqual({
      absolute: '/home/u/App/home/u/app/docs/x.md',
      relative: 'home/u/app/docs/x.md'
    })
  })

  it('refuses a link that resolves outside the project root', () => {
    expect(projectFileOfLink(WIN, '../secret.txt')).toBeNull()
    expect(projectFileOfLink(WIN, 'docs/../../secret.txt')).toBeNull()
    expect(projectFileOfLink(WIN, '..\\..\\Windows\\win.ini')).toBeNull()
    expect(projectFileOfLink(WIN, 'C:/Windows/win.ini')).toBeNull()
    expect(projectFileOfLink(WIN, 'E:/Projects/app-other/x.md')).toBeNull()
    expect(projectFileOfLink(WIN, '\\\\server\\share\\x.md')).toBeNull()
    expect(projectFileOfLink(POSIX, '//etc/passwd')).toBeNull()
    expect(projectFileOfLink(POSIX, 'file:///etc/passwd')).toBeNull()
    expect(projectFileOfLink(WIN, 'docs/x.md:hidden')).toBeNull()
    // Encoded or raw Windows separators (%5c, \), encoded slashes (%2f), or traversal segments must not escape the project root.
    expect(projectFileOfLink(WIN, 'file:///E:/Projects/app/..%5C..%5Csecret.txt', 'win32')).toBeNull()
    expect(projectFileOfLink(WIN, 'file:///E:/Projects/app/docs/..%5c..%5csecret.txt', 'win32')).toBeNull()
    expect(projectFileOfLink(WIN, 'file:///E:/Projects/app/docs/..\\..\\secret.txt', 'win32')).toBeNull()
    expect(projectFileOfLink(WIN, 'file:///E:/Projects/app/docs/..%2F..%2Fsecret.txt', 'win32')).toBeNull()
    expect(projectFileOfLink(WIN, 'file:///E:/Projects/app/%2e%2e/secret.txt', 'win32')).toBeNull()
    expect(projectFileOfLink('/home/u/App', 'file:///home/u/App/..%5csecret.txt', 'linux')).toBeNull()
    expect(projectFileOfLink('/home/u/App', 'file:///home/u/App/docs/..%2f..%2fsecret.txt', 'linux')).toBeNull()
  })

  it('uses the renderer OS (TasksView two-argument call) for case sensitivity', () => {
    vi.stubGlobal('navigator', { platform: 'Linux x86_64' })
    expect(projectFileOfLink('//mnt/share/App', '//mnt/share/App/docs/x.md')).toEqual({
      absolute: '//mnt/share/App/docs/x.md',
      relative: 'docs/x.md'
    })
    expect(projectFileOfLink('//mnt/share/App', '//mnt/share/app/docs/x.md')).toBeNull()
    expect(projectFileOfLink('/home/u/App', 'file:///home/u/App/docs/x.md')).toEqual({
      absolute: '/home/u/App/docs/x.md',
      relative: 'docs/x.md'
    })
    expect(projectFileOfLink('/home/u/App', 'file:///home/u/App/docs/notes%23v2.md#section-1')).toEqual({
      absolute: '/home/u/App/docs/notes#v2.md',
      relative: 'docs/notes#v2.md'
    })
    expect(projectFileOfLink('/home/u/App', 'file:///home/u/app/docs/x.md')).toBeNull()

    vi.stubGlobal('navigator', { platform: 'MacIntel' })
    expect(projectFileOfLink('//mnt/share/App', '//mnt/share/app/docs/x.md')).toEqual({
      absolute: '//mnt/share/App/docs/x.md',
      relative: 'docs/x.md'
    })
    expect(projectFileOfLink('/Users/Allex/App', 'file:///users/allex/app/docs/x.md')).toEqual({
      absolute: '/Users/Allex/App/docs/x.md',
      relative: 'docs/x.md'
    })

    vi.stubGlobal('navigator', { platform: 'Win32' })
    expect(projectFileOfLink(WIN, 'e:/projects/APP/docs/x.md')).toEqual({
      absolute: 'E:\\Projects\\app\\docs\\x.md',
      relative: 'docs/x.md'
    })
    expect(projectFileOfLink(WIN, 'file:///e:/projects/APP/docs/x.md')).toEqual({
      absolute: 'E:\\Projects\\app\\docs\\x.md',
      relative: 'docs/x.md'
    })
    expect(projectFileOfLink('\\\\server\\share\\App', '\\\\SERVER\\SHARE\\app\\docs\\x.md')).toEqual({
      absolute: '\\\\server\\share\\App\\docs\\x.md',
      relative: 'docs/x.md'
    })
  })

  it('refuses an empty link or the root itself', () => {
    expect(projectFileOfLink(WIN, '#anchor')).toBeNull()
    expect(projectFileOfLink(WIN, './')).toBeNull()
    expect(projectFileOfLink(WIN, 'docs/..')).toBeNull()
    expect(projectFileOfLink('/home/u/App', 'file:///home/u/App', 'linux')).toBeNull()
  })

  it('routes task description links (external, file://, relative, and unsupported schemes)', () => {
    vi.stubGlobal('navigator', { platform: 'Linux x86_64' })
    expect(resolveDescriptionLink('/home/u/App', 'https://example.com/doc')).toEqual({
      kind: 'external',
      url: 'https://example.com/doc'
    })
    expect(resolveDescriptionLink('/home/u/App', 'file:///home/u/App/docs/spec.md#s4')).toEqual({
      kind: 'file',
      file: { absolute: '/home/u/App/docs/spec.md', relative: 'docs/spec.md' }
    })
    expect(resolveDescriptionLink('/home/u/App', 'file:///home/u/App/docs/notes%23v2.md#top')).toEqual({
      kind: 'file',
      file: { absolute: '/home/u/App/docs/notes#v2.md', relative: 'docs/notes#v2.md' }
    })
    expect(resolveDescriptionLink('/home/u/App', 'file:///home/u/app/docs/spec.md')).toEqual({
      kind: 'rejected',
      path: 'file:///home/u/app/docs/spec.md'
    })
    expect(resolveDescriptionLink('/home/u/App', 'docs/my%20spec.md')).toEqual({
      kind: 'file',
      file: { absolute: '/home/u/App/docs/my spec.md', relative: 'docs/my spec.md' }
    })
    expect(resolveDescriptionLink('/home/u/App', '../outside.md')).toEqual({
      kind: 'rejected',
      path: '../outside.md'
    })
    expect(resolveDescriptionLink('/home/u/App', 'mailto:dev@example.com')).toEqual({ kind: 'ignore' })
    expect(resolveDescriptionLink('/home/u/App', 'javascript:alert(1)')).toEqual({ kind: 'ignore' })

    vi.stubGlobal('navigator', { platform: 'Win32' })
    expect(resolveDescriptionLink(WIN, 'file:///e:/projects/APP/docs/my%20spec.md')).toEqual({
      kind: 'file',
      file: { absolute: 'E:\\Projects\\app\\docs\\my spec.md', relative: 'docs/my spec.md' }
    })
    expect(resolveDescriptionLink(WIN, 'file:///e:/projects/APP/docs/notes%23v2.md#heading')).toEqual({
      kind: 'file',
      file: { absolute: 'E:\\Projects\\app\\docs\\notes#v2.md', relative: 'docs/notes#v2.md' }
    })
    expect(resolveDescriptionLink(WIN, 'file:///E:/Projects/app/..%5C..%5Csecret.txt')).toEqual({
      kind: 'rejected',
      path: 'file:///E:/Projects/app/..%5C..%5Csecret.txt'
    })
  })
})
