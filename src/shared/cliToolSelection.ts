/**
 * Shared CLI tool option types and selection helpers for UI surfaces
 * (StartupPicker, SessionPicker, TerminalPanel + menu, MainToolbar, Settings).
 */

export interface CliToolOptionItem {
  id: string
  name: string
  supportsIsolation?: boolean
  isolationUnsupportedReason?: string
  disabledInProject?: boolean
  disabledReason?: string
}

export interface SelectableToolEntry {
  id: string
  name: string
  disabled: boolean
  disabledReason?: string
}

/**
 * Filter registered tools to those activated (preserving order) and annotate
 * isolation-unsupported entries as disabled with their reason tooltip.
 * When `includePlainShellFallback` is true and no activated tool is enabled,
 * appends `Terminal` (`plain-shell`) so the user can always open a shell tab.
 */
export function buildProjectSelectableTools(
  allTools: readonly CliToolOptionItem[],
  activatedIds: readonly string[],
  options?: { includePlainShellFallback?: boolean }
): SelectableToolEntry[] {
  const activated = new Set(activatedIds)
  const items: SelectableToolEntry[] = allTools
    .filter((tool) => activated.has(tool.id))
    .map((tool) => {
      const disabled = Boolean(tool.disabledInProject)
      const disabledReason = disabled
        ? (tool.disabledReason ?? tool.isolationUnsupportedReason ?? `${tool.name} is not supported in Isolated projects.`)
        : undefined
      return {
        id: tool.id,
        name: tool.name,
        disabled,
        ...(disabledReason ? { disabledReason } : {})
      }
    })

  if (options?.includePlainShellFallback && !items.some((item) => !item.disabled)) {
    items.push({ id: 'plain-shell', name: 'Terminal', disabled: false })
  }

  return items
}

/**
 * Pick the default enabled tool id from a list of selectable entries,
 * preferring `preferredId` if present and enabled, else the first enabled entry.
 */
export function pickEnabledToolId(
  tools: readonly SelectableToolEntry[],
  preferredId?: string | null
): string | null {
  if (preferredId) {
    const preferred = tools.find((tool) => tool.id === preferredId && !tool.disabled)
    if (preferred) return preferred.id
  }
  return tools.find((tool) => !tool.disabled)?.id ?? null
}
