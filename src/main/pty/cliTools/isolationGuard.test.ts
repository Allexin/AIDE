import { describe, expect, it, vi } from 'vitest'
import { assertToolAllowedInProject, ToolIsolationError } from './isolationGuard'
import { getDefaultTool } from './registry'
import { plainShellTool } from './plainShell'
import type { CliTool } from './types'
import { buildProjectSelectableTools, pickEnabledToolId } from '../../../shared/cliToolSelection'
import {
  buildStartupPickerToolsAndSavedCandidates,
  selectStartupPickerChoice
} from '../../windows/startupPickerLogic'
import { buildSettingsAskAiTools, executeAskAiRemote } from '../../ipc/askAiRemote'

function fakeTool(
  id: string,
  name: string,
  opts: { supportsIsolation?: boolean; isolationUnsupportedReason?: string } = {}
): CliTool {
  return {
    id,
    name,
    ...opts,
    isInstalled: async () => true,
    newSessionCommand: () => id,
    resumeCommand: (sid: string) => `${id} --resume ${sid}`,
    scanSessions: async () => [],
    watchForNewSessions: () => () => {},
    hasAccountSystem: () => false
  }
}

describe('assertToolAllowedInProject (§4 isolation contract)', () => {
  const supported = fakeTool('cli-ok', 'Supported CLI', { supportsIsolation: true })
  const implicitSupported = fakeTool('cli-default', 'Implicit CLI')
  const unsupportedCustom = fakeTool('cli-no', 'Blocked CLI', {
    supportsIsolation: false,
    isolationUnsupportedReason: 'Blocked CLI shares a system daemon.'
  })
  const unsupportedDefaultReason = fakeTool('cli-no2', 'Legacy CLI', {
    supportsIsolation: false
  })

  it('allows every tool in Standard projects', () => {
    expect(assertToolAllowedInProject(supported, false)).toEqual({ allowed: true })
    expect(assertToolAllowedInProject(implicitSupported, false)).toEqual({ allowed: true })
    expect(assertToolAllowedInProject(unsupportedCustom, false)).toEqual({ allowed: true })
    expect(assertToolAllowedInProject(plainShellTool, false)).toEqual({ allowed: true })
  })

  it('blocks only tools with supportsIsolation === false in Isolated projects', () => {
    expect(assertToolAllowedInProject(supported, true)).toEqual({ allowed: true })
    expect(assertToolAllowedInProject(implicitSupported, true)).toEqual({ allowed: true })
    expect(assertToolAllowedInProject(plainShellTool, true)).toEqual({ allowed: true })
    expect(assertToolAllowedInProject(unsupportedCustom, true)).toEqual({
      allowed: false,
      reason: 'Blocked CLI shares a system daemon.'
    })
    expect(assertToolAllowedInProject(unsupportedDefaultReason, true)).toEqual({
      allowed: false,
      reason: 'Legacy CLI is not supported in Isolated projects.'
    })
  })

  it('getDefaultTool falls back to first supported activated CLI or plain-shell in isolated projects', () => {
    const tools = [unsupportedCustom, supported]

    // Preferred default is unsupported in isolated mode -> falls back to first supported activated CLI
    expect(getDefaultTool(['cli-no', 'cli-ok'], 'cli-no', true, tools).id).toBe('cli-ok')
    // Preferred default is allowed in standard mode
    expect(getDefaultTool(['cli-no', 'cli-ok'], 'cli-no', false, tools).id).toBe('cli-no')
    // All activated CLIs unsupported in isolated mode -> falls back to plain-shell
    expect(getDefaultTool(['cli-no'], 'cli-no', true, tools).id).toBe('plain-shell')
  })

  it('UI selectable tool helpers disable unsupported CLIs with reason tooltip and fall back to plain-shell', () => {
    const items = buildProjectSelectableTools(
      [
        {
          id: 'cli-no',
          name: 'Blocked CLI',
          supportsIsolation: false,
          disabledInProject: true,
          disabledReason: 'Blocked CLI shares a system daemon.'
        },
        {
          id: 'cli-ok',
          name: 'Supported CLI',
          supportsIsolation: true
        }
      ],
      ['cli-no', 'cli-ok']
    )

    expect(items).toEqual([
      {
        id: 'cli-no',
        name: 'Blocked CLI',
        disabled: true,
        disabledReason: 'Blocked CLI shares a system daemon.'
      },
      {
        id: 'cli-ok',
        name: 'Supported CLI',
        disabled: false
      }
    ])
    expect(pickEnabledToolId(items, 'cli-no')).toBe('cli-ok')

    const allBlocked = buildProjectSelectableTools(
      [
        {
          id: 'cli-no',
          name: 'Blocked CLI',
          supportsIsolation: false,
          disabledInProject: true,
          disabledReason: 'No isolation'
        }
      ],
      ['cli-no'],
      { includePlainShellFallback: true }
    )
    expect(allBlocked.map((t) => t.id)).toEqual(['cli-no', 'plain-shell'])
    expect(pickEnabledToolId(allBlocked, 'cli-no')).toBe('plain-shell')
  })

  it('StartupPicker disables unsupported defaults/candidates and falls back to supported CLI or plain-shell', () => {
    const tools = [unsupportedCustom, supported]
    const resolveById = (id: string): CliTool | undefined =>
      [...tools, plainShellTool].find((t) => t.id === id)

    // 1. Unsupported global default in isolated project -> disabled with reason, default falls back to supported CLI
    const mixed = buildStartupPickerToolsAndSavedCandidates({
      registeredTools: tools,
      activatedTools: ['cli-no', 'cli-ok'],
      globalDefaultId: 'cli-no',
      isolated: true,
      savedTabs: [
        { sessionId: 's-blocked', title: 'Old Blocked', toolId: 'cli-no' },
        { sessionId: 's-ok', title: 'Old Supported', toolId: 'cli-ok' }
      ],
      resolveToolById: resolveById
    })
    expect(mixed.defaultToolId).toBe('cli-ok')
    expect(mixed.tools).toEqual([
      { id: 'cli-no', name: 'Blocked CLI', disabled: true, disabledReason: 'Blocked CLI shares a system daemon.' },
      { id: 'cli-ok', name: 'Supported CLI' }
    ])
    expect(mixed.savedCandidates[0]).toMatchObject({
      key: 'saved:0',
      available: false,
      unavailableReason: 'Blocked CLI shares a system daemon.'
    })
    expect(mixed.savedCandidates[1]).toMatchObject({
      key: 'saved:1',
      available: true
    })

    // Confirming with disabled requested tool and blocked candidate rejects both
    const resolvedMixed = selectStartupPickerChoice(
      { candidates: mixed.savedCandidates, tools: mixed.tools, defaultToolId: mixed.defaultToolId },
      ['saved:0', 'saved:1'],
      'cli-no'
    )
    expect(resolvedMixed.newToolId).toBe('cli-ok')
    expect(resolvedMixed.sessions.map((s) => s.sessionId)).toEqual(['s-ok'])

    // 2. All activated CLIs unsupported in isolated project -> plain-shell appended and selected as default
    const allBlocked = buildStartupPickerToolsAndSavedCandidates({
      registeredTools: tools,
      activatedTools: ['cli-no'],
      globalDefaultId: 'cli-no',
      isolated: true,
      savedTabs: [],
      resolveToolById: resolveById
    })
    expect(allBlocked.tools.map((t) => ({ id: t.id, disabled: t.disabled }))).toEqual([
      { id: 'cli-no', disabled: true },
      { id: 'plain-shell', disabled: undefined }
    ])
    expect(allBlocked.defaultToolId).toBe('plain-shell')

    // 3. Standard project keeps all tools enabled and picks global default
    const standard = buildStartupPickerToolsAndSavedCandidates({
      registeredTools: tools,
      activatedTools: ['cli-no', 'cli-ok'],
      globalDefaultId: 'cli-no',
      isolated: false,
      savedTabs: [{ sessionId: 's-blocked', title: 'Old Blocked', toolId: 'cli-no' }],
      resolveToolById: resolveById
    })
    expect(standard.defaultToolId).toBe('cli-no')
    expect(standard.tools.every((t) => !t.disabled)).toBe(true)
    expect(standard.savedCandidates[0].available).toBe(true)
  })

  it('settings:ask-ai-remote marks unsupported CLIs disabled and refuses launching them in isolated projects', async () => {
    const tools = [unsupportedCustom, supported]
    const resolveById = (id: string): CliTool | undefined => tools.find((t) => t.id === id)

    // Tool listing for an isolated target window
    const isoList = buildSettingsAskAiTools(tools, ['cli-no', 'cli-ok'], 'cli-no', true)
    expect(isoList).toEqual([
      {
        id: 'cli-no',
        name: 'Blocked CLI',
        supportsIsolation: false,
        disabledInProject: true,
        disabledReason: 'Blocked CLI shares a system daemon.'
      },
      {
        id: 'cli-ok',
        name: 'Supported CLI',
        supportsIsolation: true
      }
    ])

    // Tool listing for a standard target window leaves unsupported tool enabled
    const stdList = buildSettingsAskAiTools(tools, ['cli-no', 'cli-ok'], 'cli-no', false)
    expect(stdList.every((t) => !t.disabledInProject)).toBe(true)

    const createWithPrompt = vi.fn(async (_prompt: string, toolId?: string) => ({
      tabId: 'tab-1',
      sessionId: null,
      toolId: toolId ?? 'cli-ok',
      toolName: 'Supported CLI'
    }))

    // Isolated target refuses blocked CLI without calling createNewSessionWithPrompt
    const blockedRes = await executeAskAiRemote(
      'cli-no',
      'help with remote',
      ['cli-no', 'cli-ok'],
      { isIsolated: () => true, createNewSessionWithPrompt: createWithPrompt },
      resolveById
    )
    expect(blockedRes).toBeNull()
    expect(createWithPrompt).not.toHaveBeenCalled()

    // Isolated target allows supported CLI
    const okRes = await executeAskAiRemote(
      'cli-ok',
      'help with remote',
      ['cli-no', 'cli-ok'],
      { isIsolated: () => true, createNewSessionWithPrompt: createWithPrompt },
      resolveById
    )
    expect(okRes?.toolId).toBe('cli-ok')
    expect(createWithPrompt).toHaveBeenCalledTimes(1)

    // Standard target allows even supportsIsolation === false CLI
    const stdRes = await executeAskAiRemote(
      'cli-no',
      'help with remote',
      ['cli-no', 'cli-ok'],
      { isIsolated: () => false, createNewSessionWithPrompt: createWithPrompt },
      resolveById
    )
    expect(stdRes?.toolId).toBe('cli-no')
    expect(createWithPrompt).toHaveBeenCalledTimes(2)
    expect(new ToolIsolationError('reason').code).toBe('TOOL_ISOLATION_BLOCKED')
  })
})
