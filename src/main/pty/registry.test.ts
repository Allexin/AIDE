import { tmpdir } from 'os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { PtyManager } from './ptyManager'
import { resolveProjectIsolationContext, type ProjectIsolationContext } from '../config/projectIsolation'

const hoisted = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  needsRestart: true as boolean | undefined,
  codexNoDaemon: false
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: class {},
  dialog: {
    showMessageBox: hoisted.showMessageBox
  }
}))

vi.mock('../config/appConfig', () => ({
  getAppConfig: () => ({
    privacy: { maskEmails: false },
    proxy: { enabled: false, url: '' }
  }),
  getToolConfig: () => ({ noDaemon: hoisted.codexNoDaemon })
}))

import { codexTool } from './cliTools/codex'

vi.mock('./cliTools/registry', () => ({
  getToolById: (id: string) => {
    if (id === 'codex') return codexTool
    return {
      id,
      name: id === 'claude-code' ? 'Claude Code' : id,
      accountSwitchNeedsRestart: () => hoisted.needsRestart
    }
  }
}))

import { offerRestartAfterAccountChange, ptyMatchesAccountScope, ptyRegistry } from './registry'

function makeWindow(): BrowserWindow {
  return {
    isDestroyed: () => false
  } as unknown as BrowserWindow
}

function makeFakePtyManager(options: {
  projectPath: string
  isolated: boolean
  tabCount: number
}): {
  mgr: PtyManager
  setIsolated: (v: boolean) => void
  restartCalls: string[]
} {
  let isolated = options.isolated
  const restartCalls: string[] = []
  const mgr = {
    isIsolated: () => isolated,
    getProjectPath: () => options.projectPath,
    getIsolationContext: (): ProjectIsolationContext =>
      resolveProjectIsolationContext(options.projectPath, { isolated }),
    countToolTabs: () => options.tabCount,
    restartToolTabs: vi.fn(async (toolId: string) => {
      restartCalls.push(toolId)
      return []
    })
  } as unknown as PtyManager
  return {
    mgr,
    setIsolated: (v: boolean) => { isolated = v },
    restartCalls
  }
}

beforeEach(() => {
  ptyRegistry.clear()
  hoisted.showMessageBox.mockReset()
  hoisted.showMessageBox.mockResolvedValue({ response: 0 })
  hoisted.needsRestart = true
  hoisted.codexNoDaemon = false
})

afterEach(() => {
  ptyRegistry.clear()
})

describe('ptyMatchesAccountScope', () => {
  it('matches standard windows for global/standard scopes and only the exact isolated project for isolated scopes', () => {
    const isoAPath = process.platform === 'win32' ? 'E:\\Work\\IsoA' : '/work/IsoA'
    const isoAAltPath = process.platform === 'win32' ? 'E:/Work/IsoA/' : '/work/IsoA/'
    const isoBPath = process.platform === 'win32' ? 'E:\\Work\\IsoB' : '/work/IsoB'

    const std = makeFakePtyManager({ projectPath: '/work/std', isolated: false, tabCount: 1 })
    const isoA = makeFakePtyManager({ projectPath: isoAPath, isolated: true, tabCount: 1 })
    const isoB = makeFakePtyManager({ projectPath: isoBPath, isolated: true, tabCount: 1 })

    const stdCtx = resolveProjectIsolationContext('/work/std', { isolated: false })
    const isoACtx = resolveProjectIsolationContext(isoAAltPath, { isolated: true })

    expect(ptyMatchesAccountScope(std.mgr)).toBe(true)
    expect(ptyMatchesAccountScope(std.mgr, null)).toBe(true)
    expect(ptyMatchesAccountScope(std.mgr, stdCtx)).toBe(true)
    expect(ptyMatchesAccountScope(isoA.mgr)).toBe(false)
    expect(ptyMatchesAccountScope(isoA.mgr, stdCtx)).toBe(false)

    expect(ptyMatchesAccountScope(isoA.mgr, isoACtx)).toBe(true)
    expect(ptyMatchesAccountScope(isoB.mgr, isoACtx)).toBe(false)
    expect(ptyMatchesAccountScope(std.mgr, isoACtx)).toBe(false)
  })
})

describe('offerRestartAfterAccountChange', () => {
  it('global account change counts and restarts only non-isolated project tabs', async () => {
    const std1 = makeFakePtyManager({ projectPath: '/work/std-1', isolated: false, tabCount: 2 })
    const std2 = makeFakePtyManager({ projectPath: '/work/std-2', isolated: false, tabCount: 1 })
    const isoA = makeFakePtyManager({ projectPath: '/work/iso-a', isolated: true, tabCount: 5 })

    ptyRegistry.set(makeWindow(), std1.mgr)
    ptyRegistry.set(makeWindow(), std2.mgr)
    ptyRegistry.set(makeWindow(), isoA.mgr)

    await offerRestartAfterAccountChange('claude-code')

    expect(hoisted.showMessageBox).toHaveBeenCalledTimes(1)
    expect(hoisted.showMessageBox.mock.calls[0][0]).toMatchObject({
      message: 'Restart 3 Claude Code sessions?'
    })
    expect(std1.restartCalls).toEqual(['claude-code'])
    expect(std2.restartCalls).toEqual(['claude-code'])
    expect(isoA.restartCalls).toEqual([])
  })

  it('global account change does not prompt when only isolated projects have tabs', async () => {
    const isoA = makeFakePtyManager({ projectPath: '/work/iso-a', isolated: true, tabCount: 4 })
    ptyRegistry.set(makeWindow(), isoA.mgr)

    const stdCtx = resolveProjectIsolationContext('/work/std', { isolated: false })
    await offerRestartAfterAccountChange('claude-code', null, stdCtx)

    expect(hoisted.showMessageBox).not.toHaveBeenCalled()
    expect(isoA.restartCalls).toEqual([])
  })

  it('isolated account change counts and restarts only tabs in that specific isolated project', async () => {
    const isoAPath = process.platform === 'win32' ? 'E:\\Work\\IsoA' : '/work/IsoA'
    const isoAAltPath = process.platform === 'win32' ? 'E:/Work/IsoA/' : '/work/IsoA/'
    const isoBPath = process.platform === 'win32' ? 'E:\\Work\\IsoB' : '/work/IsoB'

    const std = makeFakePtyManager({ projectPath: '/work/std', isolated: false, tabCount: 3 })
    const isoA = makeFakePtyManager({ projectPath: isoAPath, isolated: true, tabCount: 2 })
    const isoB = makeFakePtyManager({ projectPath: isoBPath, isolated: true, tabCount: 4 })

    ptyRegistry.set(makeWindow(), std.mgr)
    ptyRegistry.set(makeWindow(), isoA.mgr)
    ptyRegistry.set(makeWindow(), isoB.mgr)

    const isoACtx = resolveProjectIsolationContext(isoAAltPath, { isolated: true })
    await offerRestartAfterAccountChange('claude-code', null, isoACtx)

    expect(hoisted.showMessageBox).toHaveBeenCalledTimes(1)
    expect(hoisted.showMessageBox.mock.calls[0][0]).toMatchObject({
      message: 'Restart 2 Claude Code sessions?'
    })
    expect(isoA.restartCalls).toEqual(['claude-code'])
    expect(isoB.restartCalls).toEqual([])
    expect(std.restartCalls).toEqual([])
  })

  it('restarts isolated Codex tabs even when global codex.noDaemon is false, while skipping restart for global Codex', async () => {
    hoisted.codexNoDaemon = false
    const std = makeFakePtyManager({ projectPath: '/work/std', isolated: false, tabCount: 2 })
    const isoA = makeFakePtyManager({ projectPath: '/work/iso-a', isolated: true, tabCount: 2 })
    const isoB = makeFakePtyManager({ projectPath: '/work/iso-b', isolated: true, tabCount: 1 })
    ptyRegistry.set(makeWindow(), std.mgr)
    ptyRegistry.set(makeWindow(), isoA.mgr)
    ptyRegistry.set(makeWindow(), isoB.mgr)

    const stdCtx = resolveProjectIsolationContext('/work/std', { isolated: false })
    const isoACtx = resolveProjectIsolationContext('/work/iso-a', { isolated: true })

    expect(codexTool.accountSwitchNeedsRestart!()).toBe(false)
    expect(codexTool.accountSwitchNeedsRestart!(stdCtx)).toBe(false)
    expect(codexTool.accountSwitchNeedsRestart!(isoACtx)).toBe(true)

    // Standard/global Codex with noDaemon=false: daemon handles reconnect, no restart prompt
    await offerRestartAfterAccountChange('codex', null, stdCtx)
    expect(hoisted.showMessageBox).not.toHaveBeenCalled()
    expect(std.restartCalls).toEqual([])
    expect(isoA.restartCalls).toEqual([])

    // Isolated Codex always uses --no-daemon: prompts and restarts ONLY isoA
    await offerRestartAfterAccountChange('codex', null, isoACtx)
    expect(hoisted.showMessageBox).toHaveBeenCalledTimes(1)
    expect(hoisted.showMessageBox.mock.calls[0][0]).toMatchObject({
      message: 'Restart 2 Codex sessions?'
    })
    expect(isoA.restartCalls).toEqual(['codex'])
    expect(isoB.restartCalls).toEqual([])
    expect(std.restartCalls).toEqual([])
  })

  it('does not restart a project whose isolation mode changed while the prompt was open', async () => {
    const isoA = makeFakePtyManager({ projectPath: '/work/iso-a', isolated: true, tabCount: 1 })
    ptyRegistry.set(makeWindow(), isoA.mgr)

    const isoACtx = resolveProjectIsolationContext('/work/iso-a', { isolated: true })
    hoisted.showMessageBox.mockImplementationOnce(async () => {
      isoA.setIsolated(false)
      return { response: 0 }
    })

    await offerRestartAfterAccountChange('claude-code', null, isoACtx)

    expect(hoisted.showMessageBox).toHaveBeenCalledTimes(1)
    expect(isoA.restartCalls).toEqual([])
  })
})
