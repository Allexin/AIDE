import { mkdtempSync, mkdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const tempRoot = mkdtempSync(join(tmpdir(), 'aide-quoting-'))
// Include characters (`$` and space) that double quotes expand in POSIX shells.
const fakeUserData = join(tempRoot, 'user $HOME dir')
mkdirSync(fakeUserData, { recursive: true })

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? fakeUserData : tempRoot)
  },
  session: {
    fromPartition: () => ({ setProxy: async () => {}, fetch: async () => ({ ok: false }) })
  }
}))

import { claudeCodeTool } from './claudeCode'
import { antigravityTool } from './antigravity'
import { devinTool } from './devin'
import { shellLiteral } from './launchFiles'
import { isSameDevinProject } from './devinScanner'
import { isSameProject as isSameCodexProject } from './codexScanner'
import { getOpenCodeDataDir } from './openCodeScanner'
import type { LaunchMcpServer } from './types'

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

const sampleServer: LaunchMcpServer = {
  name: 'aide',
  url: 'http://127.0.0.1:45678/mcp',
  headers: { 'x-aide-token': 'tok', 'x-aide-project-b64': 'cHJvag==' },
  tabHeaders: { 'x-aide-tab': 'tab-q' },
  toolTimeoutSec: 3100
}

describe('CLI tool prepareLaunch path quoting', () => {
  it('quotes Claude Code --settings and --mcp-config paths with shellLiteral instead of double quotes', () => {
    const projectDir = join(tempRoot, 'proj-claude')
    mkdirSync(projectDir, { recursive: true })

    const res = claudeCodeTool.prepareLaunch!({
      tabId: 'tab-q',
      projectPath: projectDir,
      hook: { port: 12345, token: 'tok' },
      mcpServers: [sampleServer]
    })

    const expectedSettings = join(fakeUserData, 'aide-hooks', 'tab-q.json')
    const expectedMcp = join(fakeUserData, 'aide-hooks', 'claude-mcp-tab-q.json')
    expect(res.args).toBe(` --settings ${shellLiteral(expectedSettings)} --mcp-config ${shellLiteral(expectedMcp)}`)
    expect(res.args).not.toContain('"')
  })

  it('quotes Antigravity --settings path with shellLiteral instead of double quotes', () => {
    const projectDir = join(tempRoot, 'proj-agy')
    mkdirSync(projectDir, { recursive: true })

    const res = antigravityTool.prepareLaunch!({
      tabId: 'tab-q',
      projectPath: projectDir,
      hook: { port: 12345, token: 'tok' },
      mcpServers: []
    })

    const expectedSettings = join(fakeUserData, 'aide-hooks', 'antigravity-settings-tab-q.json')
    expect(res.args).toBe(` --settings ${shellLiteral(expectedSettings)}`)
    expect(res.args).not.toContain('"')
  })

  it('quotes Devin --config path with shellLiteral instead of double quotes', () => {
    const projectDir = join(tempRoot, 'proj-devin')
    mkdirSync(projectDir, { recursive: true })

    const res = devinTool.prepareLaunch!({
      tabId: 'tab-q',
      projectPath: projectDir,
      hook: { port: 12345, token: 'tok' },
      mcpServers: []
    })

    const expectedConfig = join(fakeUserData, 'aide-hooks', 'devin-tab-q.json')
    expect(res.args).toBe(` --config ${shellLiteral(expectedConfig)}`)
    expect(res.args).not.toContain('"')
  })
})

describe('scanner path normalization and XDG paths', () => {
  it('Devin scanner preserves case on Linux and matches case-insensitively on Windows/macOS', () => {
    expect(isSameDevinProject('E:\\Projects\\AIDE', '\\\\?\\e:\\projects\\aide\\', 'win32')).toBe(true)
    expect(isSameDevinProject('/Users/Allex/AIDE', '/users/allex/aide/', 'darwin')).toBe(true)
    expect(isSameDevinProject('/home/Allex/AIDE', '/home/Allex/AIDE/', 'linux')).toBe(true)
    expect(isSameDevinProject('/home/Allex/AIDE', '/home/allex/aide', 'linux')).toBe(false)
  })

  it('Codex scanner preserves case on Linux and matches case-insensitively on Windows/macOS', () => {
    expect(isSameCodexProject('E:\\Projects\\AIDE', 'e:/projects/aide/', 'win32')).toBe(true)
    expect(isSameCodexProject('/Users/Allex/AIDE', '/users/allex/aide/', 'darwin')).toBe(true)
    expect(isSameCodexProject('/home/Allex/AIDE', '/home/Allex/AIDE/', 'linux')).toBe(true)
    expect(isSameCodexProject('/home/Allex/AIDE', '/home/allex/aide', 'linux')).toBe(false)
  })

  it('OpenCode scanner honors OPENCODE_DATA_DIR and XDG_DATA_HOME verbatim with ~/.local/share fallback', () => {
    expect(getOpenCodeDataDir({ OPENCODE_DATA_DIR: '/custom/oc ', XDG_DATA_HOME: '/xdg/data' }, '/home/u')).toBe('/custom/oc ')
    expect(getOpenCodeDataDir({ XDG_DATA_HOME: '/xdg/data' }, '/home/u')).toBe(join('/xdg/data', 'opencode'))
    expect(getOpenCodeDataDir({ XDG_DATA_HOME: '/xdg/data ' }, '/home/u')).toBe(join('/xdg/data ', 'opencode'))
    expect(getOpenCodeDataDir({ XDG_DATA_HOME: '' }, '/home/u')).toBe(join('/home/u', '.local', 'share', 'opencode'))
    expect(getOpenCodeDataDir({}, '/home/u')).toBe(join('/home/u', '.local', 'share', 'opencode'))
  })
})
