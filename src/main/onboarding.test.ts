import { describe, expect, it, vi } from 'vitest'
import {
  buildNoCliDialogContent,
  buildWelcomeDialogContent,
  detectInstalledTools,
  runFirstRunOnboarding,
  type OnboardingDialogContent,
  type OnboardingTool
} from './onboarding'

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }))

const tool = (id: string, name: string, installed: boolean | 'throw'): OnboardingTool => ({
  id,
  name,
  isInstalled: async () => {
    if (installed === 'throw') throw new Error('probe failed')
    return installed
  }
})

describe('first-run onboarding', () => {
  it('skips detection and dialog when already completed', async () => {
    const probe = vi.fn(async () => true)
    const activateTools = vi.fn()
    const markCompleted = vi.fn()
    const showDialog = vi.fn(async () => {})

    const outcome = await runFirstRunOnboarding({
      isCompleted: () => true,
      tools: [{ id: 'claude-code', name: 'Claude Code', isInstalled: probe }],
      activateTools,
      markCompleted,
      showDialog
    })

    expect(outcome).toEqual({ action: 'skipped' })
    expect(probe).not.toHaveBeenCalled()
    expect(activateTools).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
    expect(showDialog).not.toHaveBeenCalled()
  })

  it('detects installed tools in parallel and ignores failed probes', async () => {
    const installed = await detectInstalledTools([
      tool('claude-code', 'Claude Code', true),
      tool('codex', 'Codex', 'throw'),
      tool('opencode', 'OpenCode', false),
      tool('antigravity', 'Google Antigravity', true)
    ])
    expect(installed.map((t) => t.id)).toEqual(['claude-code', 'antigravity'])
  })

  it('shows supported CLIs and requests quit without marking completed when no CLI is found', async () => {
    const activateTools = vi.fn()
    const markCompleted = vi.fn()
    const shown: OnboardingDialogContent[] = []

    const tools = [
      tool('claude-code', 'Claude Code', false),
      tool('codex', 'Codex', false)
    ]

    const outcome = await runFirstRunOnboarding({
      isCompleted: () => false,
      tools,
      activateTools,
      markCompleted,
      showDialog: async (content) => { shown.push(content) }
    })

    expect(outcome).toEqual({ action: 'quit' })
    expect(activateTools).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
    expect(shown).toHaveLength(1)
    expect(shown[0]).toEqual(buildNoCliDialogContent(tools))
    expect(shown[0].buttons).toEqual(['OK'])
    expect(shown[0].detail).toContain('Claude Code')
    expect(shown[0].detail).toContain('Codex')
  })

  it('auto-activates detected CLIs, marks completed, and shows welcome instructions', async () => {
    const activateTools = vi.fn()
    const markCompleted = vi.fn()
    const shown: OnboardingDialogContent[] = []

    const tools = [
      tool('claude-code', 'Claude Code', true),
      tool('codex', 'Codex', false),
      tool('antigravity', 'Google Antigravity', true)
    ]

    const outcome = await runFirstRunOnboarding({
      isCompleted: () => false,
      tools,
      activateTools,
      markCompleted,
      showDialog: async (content) => { shown.push(content) }
    })

    expect(outcome).toEqual({ action: 'continue', activatedIds: ['claude-code', 'antigravity'] })
    expect(activateTools).toHaveBeenCalledWith(['claude-code', 'antigravity'])
    expect(markCompleted).toHaveBeenCalledTimes(1)
    expect(shown).toHaveLength(1)
    expect(shown[0]).toEqual(buildWelcomeDialogContent([tools[0], tools[2]]))
    expect(shown[0].buttons).toEqual(['OK'])
    expect(shown[0].detail).toContain('Claude Code')
    expect(shown[0].detail).toContain('Google Antigravity')
    expect(shown[0].detail).not.toContain('Codex')
    expect(shown[0].detail).toContain('How do I use AIDE?')
  })
})
