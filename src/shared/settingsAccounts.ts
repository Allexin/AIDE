export interface SettingsAccountTool {
  id: string
  name: string
  hasAccountSystem: boolean
  hasLoginIdentifier: boolean
  unsupportedReason: string | null
}

/**
 * Load login identifiers for every tool returned by `accounts:get-tools` that
 * supports account management or login detection.
 */
export async function loadSettingsAccountIdentifiers(
  tools: readonly SettingsAccountTool[],
  getLoginIdentifier: (toolId: string) => Promise<string | null>
): Promise<Record<string, string | null>> {
  const ids: Record<string, string | null> = {}
  for (const tool of tools) {
    if (tool.hasAccountSystem || tool.hasLoginIdentifier) {
      ids[tool.id] = await getLoginIdentifier(tool.id)
    }
  }
  return ids
}
