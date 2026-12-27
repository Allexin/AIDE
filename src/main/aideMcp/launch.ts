import { getToolConfig } from '../config/appConfig'
import type { McpHttpEndpoint } from '../pipeline/server/pipelineServer'
import type { CliTool, LaunchMcpServer, SettingsField } from '../pty/cliTools/types'

/**
 * AIDE's MCP server in CLI tabs. AIDE connects every launch of a supported CLI
 * directly to its local Streamable HTTP MCP endpoint (no per-tab stdio shim
 * subprocesses), with the running AIDE's port and token, so no CLI config holds
 * a stale path. A per-CLI setting, on by default. See docs/aide-mcp-launch.md.
 */

export const AIDE_MCP_KEY = 'aideMcpServer'
export const AIDE_MCP_SERVER_NAME = 'aide'
export const AIDE_ORCHESTRATION_MCP_SERVER_NAME = 'aide_orchestration'
export const AIDE_MANAGED_MCP_SERVERS = [AIDE_MCP_SERVER_NAME, AIDE_ORCHESTRATION_MCP_SERVER_NAME] as const

/** Waiting for a pipeline run blocks a tool call for up to 50 minutes. */
const TOOL_TIMEOUT_SEC = 3100

const DEFAULT_NOTE = "Adds AIDE's MCP servers (core editor/agent tools and orchestration tools) to every launch of this CLI from AIDE, pointing directly at the running AIDE's local HTTP endpoints; the CLI's own config is not changed"

/** The per-CLI setting, or null for a CLI that does not declare AIDE MCP support either way. */
export function aideMcpField(tool: CliTool): SettingsField | null {
  if (!tool.aideMcp) return null
  return {
    key: AIDE_MCP_KEY,
    label: "Give AIDE's MCP server to this CLI",
    description: tool.aideMcp.note ?? DEFAULT_NOTE,
    type: 'boolean',
    default: tool.aideMcp.supported,
    disabled: !tool.aideMcp.supported
  }
}

export function aideMcpEnabled(tool: CliTool): boolean {
  return tool.aideMcp?.supported === true && getToolConfig(tool.id)[AIDE_MCP_KEY] !== false
}

export interface AideMcpEndpoints {
  core: McpHttpEndpoint
  orchestration?: McpHttpEndpoint | null
}

/**
 * The MCP servers for one launch of a tab:
 * - `aide` (core editor, viewer, apps, agents, subagents, guides): loaded eagerly.
 * - `aide_orchestration` (pipelines, plans, memory): loaded lazily/deferred; omitted when both pipelines and plans are off.
 */
export function aideMcpServers(
  tool: CliTool,
  endpoints: AideMcpEndpoints,
  coreEagerTools?: string[]
): LaunchMcpServer[] {
  if (!aideMcpEnabled(tool)) return []
  const servers: LaunchMcpServer[] = [{
    name: AIDE_MCP_SERVER_NAME,
    url: endpoints.core.url,
    headers: endpoints.core.headers,
    tabHeaders: endpoints.core.tabHeaders,
    toolTimeoutSec: TOOL_TIMEOUT_SEC,
    ...(coreEagerTools && coreEagerTools.length > 0 ? { eagerTools: coreEagerTools } : {})
  }]
  if (endpoints.orchestration) {
    servers.push({
      name: AIDE_ORCHESTRATION_MCP_SERVER_NAME,
      url: endpoints.orchestration.url,
      headers: endpoints.orchestration.headers,
      tabHeaders: endpoints.orchestration.tabHeaders,
      toolTimeoutSec: TOOL_TIMEOUT_SEC,
      defer: true
    })
  }
  return servers
}
