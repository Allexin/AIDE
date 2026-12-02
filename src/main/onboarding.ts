import { dialog } from 'electron'
import type { CliTool } from './pty/cliTools/types'

export interface OnboardingDialogContent {
  type: 'info' | 'warning'
  title: string
  message: string
  detail: string
  buttons: string[]
}

export interface OnboardingTool {
  id: string
  name: string
  isInstalled: () => Promise<boolean>
}

export async function detectInstalledTools(tools: readonly OnboardingTool[]): Promise<OnboardingTool[]> {
  const checks = await Promise.allSettled(
    tools.map(async (tool) => ((await tool.isInstalled()) ? tool : null))
  )
  return checks.flatMap((result) => (result.status === 'fulfilled' && result.value ? [result.value] : []))
}

export function buildNoCliDialogContent(supportedTools: ReadonlyArray<Pick<CliTool, 'name'>>): OnboardingDialogContent {
  const list = supportedTools.map((tool) => `• ${tool.name}`).join('\n')
  return {
    type: 'warning',
    title: 'AIDE — Welcome',
    message: 'No supported AI CLI found',
    detail: [
      'AIDE could not find any supported AI CLI tool on your system.',
      '',
      'Please install at least one of the following CLIs first, then launch AIDE again:',
      list
    ].join('\n'),
    buttons: ['OK']
  }
}

export function buildWelcomeDialogContent(activatedTools: ReadonlyArray<Pick<CliTool, 'name'>>): OnboardingDialogContent {
  const list = activatedTools.map((tool) => `• ${tool.name}`).join('\n')
  return {
    type: 'info',
    title: 'Welcome to AIDE',
    message: 'AIDE is ready to use',
    detail: [
      'The following AI CLIs were detected and automatically activated:',
      list,
      '',
      'Next steps:',
      '1. Choose a folder for your project.',
      '2. Pick which CLI to start.',
      '3. Ask the agent: "How do I use AIDE?"'
    ].join('\n'),
    buttons: ['OK']
  }
}

export interface OnboardingDeps {
  isCompleted: () => boolean
  tools: readonly OnboardingTool[]
  activateTools: (ids: string[]) => void
  markCompleted: () => void
  showDialog?: (content: OnboardingDialogContent) => Promise<void>
}

export type OnboardingOutcome =
  | { action: 'skipped' }
  | { action: 'quit' }
  | { action: 'continue'; activatedIds: string[] }

/**
 * First-run onboarding: scans installed AI CLIs, auto-activates them, and shows
 * a short welcome message. If no CLI is installed, informs the user which CLIs
 * are supported and signals the caller to quit AIDE.
 */
export async function runFirstRunOnboarding(deps: OnboardingDeps): Promise<OnboardingOutcome> {
  if (deps.isCompleted()) return { action: 'skipped' }

  const show = deps.showDialog ?? (async (content) => {
    await dialog.showMessageBox({
      type: content.type,
      title: content.title,
      message: content.message,
      detail: content.detail,
      buttons: content.buttons,
      defaultId: 0
    })
  })

  const installed = await detectInstalledTools(deps.tools)

  if (installed.length === 0) {
    await show(buildNoCliDialogContent(deps.tools))
    return { action: 'quit' }
  }

  const activatedIds = installed.map((tool) => tool.id)
  deps.activateTools(activatedIds)
  deps.markCompleted()
  await show(buildWelcomeDialogContent(installed))
  return { action: 'continue', activatedIds }
}
