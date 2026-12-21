import type { ToolContext, ToolDefinition, ToolResult } from './protocol'
import { SpillStore, type SpillWriteResult } from './spill'
import type {
  AppAttachResult,
  AppCallResult,
  AppDetachResult,
  AppEndpointInfo
} from '../../apps/appEndpoints'

/** External App Access Points MCP tools (`app_list`, `app_attach`, `app_call`, `app_detach`). */

export const APP_INLINE_MAX_CHARS = 32_000
export const APP_ERROR_MAX_CHARS = 4_000
const MAX_PERSIST_ERROR_CHARS = 500

export interface AppToolEnvironment {
  list?: (projectPath: string, tabId: string | null) => Promise<AppEndpointInfo[]>
  attach?: (projectPath: string, tabId: string | null, id: string, force: boolean) => Promise<AppAttachResult>
  call?: (projectPath: string, tabId: string | null, action: string, args: Record<string, unknown>, appId?: string) => Promise<AppCallResult>
  detach?: (projectPath: string, tabId: string | null, appId?: string) => Promise<AppDetachResult>
}

function clipError(message: string, maxChars: number): string {
  if (message.length <= maxChars) return message
  return `${message.slice(0, Math.max(0, maxChars - 1))}…`
}

function buildTruncatedAppPayload(rawText: string, maxChars: number, spill: SpillWriteResult): string {
  const location = spill.path !== null
    ? { artifactPath: spill.path }
    : { persistError: clipError(spill.persistError, MAX_PERSIST_ERROR_CHARS) }
  const make = (previewLen: number): string => JSON.stringify({
    truncated: true,
    totalChars: rawText.length,
    preview: rawText.slice(0, previewLen),
    ...location
  })

  let lo = 0
  let hi = Math.min(rawText.length, maxChars)
  let best = make(0)
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const candidate = make(mid)
    if (candidate.length <= maxChars) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

function capAppText(
  projectPath: string,
  prefix: string,
  text: string,
  maxChars: number = APP_INLINE_MAX_CHARS,
  isError: boolean = false
): ToolResult {
  if (text.length <= maxChars) {
    return isError ? { text, isError: true } : { text }
  }
  const spill = SpillStore.forProject(projectPath).writeText(prefix, text, 'txt')
  const payload = buildTruncatedAppPayload(text, maxChars, spill)
  return isError ? { text: payload, isError: true } : { text: payload }
}

function capAppJson(
  projectPath: string,
  prefix: string,
  value: unknown,
  maxChars: number = APP_INLINE_MAX_CHARS
): ToolResult {
  const serialized = JSON.stringify(value)
  if (serialized.length <= maxChars) {
    return { text: serialized }
  }
  const spill = SpillStore.forProject(projectPath).writeJson(prefix, value)
  return { text: buildTruncatedAppPayload(serialized, maxChars, spill) }
}

export function buildAppTools(env: () => AppToolEnvironment): ToolDefinition[] {
  return [
    {
      name: 'app_list',
      description:
        'List live external application access points running on this machine (discovered from AIDE runtime endpoints). ' +
        'Returns each app\'s id, name, description, live context, status ("free" or "attached"), and who owns it if attached.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      handler: async (_args, context: ToolContext) => {
        const list = env().list
        if (!list) return { text: 'External app access points are not available in this AIDE instance.', isError: true }
        const apps = await list(context.projectPath, context.tabId)
        return capAppJson(context.projectPath, 'app-list', { apps })
      }
    },
    {
      name: 'app_attach',
      description:
        'Attach this agent tab to an external application access point by id. ' +
        'Establishes a bidirectional link (the app receives a per-session callback to send tasks into this tab) ' +
        'and returns the app\'s instructions and available actions for use with app_call. ' +
        'Idempotent when called again by the owning tab (e.g. after /compact to refresh actions). ' +
        'Refuses if owned by another tab unless force: true is passed.',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Endpoint id from app_list.'
          },
          force: {
            type: 'boolean',
            description: 'Set true to take over an endpoint currently attached to another agent tab.'
          }
        },
        required: ['id'],
        additionalProperties: false
      },
      handler: async (args, context: ToolContext) => {
        const attach = env().attach
        if (!attach) return { text: 'External app access points are not available in this AIDE instance.', isError: true }
        if (typeof args.id !== 'string' || !args.id.trim()) {
          return { text: '"id" is required.', isError: true }
        }
        try {
          const result = await attach(context.projectPath, context.tabId, args.id.trim(), args.force === true)
          return capAppJson(context.projectPath, 'app-attach', result)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return capAppText(context.projectPath, 'app-attach-error', message, APP_INLINE_MAX_CHARS, true)
        }
      }
    },
    {
      name: 'app_call',
      description:
        'Invoke an action exposed by an external application currently attached to this tab (from app_attach). ' +
        'Omit appId when this tab is attached to only one external app.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: 'Action name listed in the app\'s actions from app_attach.'
          },
          args: {
            type: 'object',
            description: 'Arguments object matching the action\'s inputSchema.'
          },
          appId: {
            type: 'string',
            description: 'Target attached app id. Optional when only one external app is attached to this tab.'
          }
        },
        required: ['action'],
        additionalProperties: false
      },
      handler: async (args, context: ToolContext) => {
        const call = env().call
        if (!call) return { text: 'External app access points are not available in this AIDE instance.', isError: true }
        if (typeof args.action !== 'string' || !args.action.trim()) {
          return { text: '"action" is required.', isError: true }
        }
        let actionArgs: Record<string, unknown> = {}
        if (args.args !== undefined && args.args !== null) {
          if (typeof args.args !== 'object' || Array.isArray(args.args)) {
            return { text: '"args" must be a JSON object.', isError: true }
          }
          actionArgs = args.args as Record<string, unknown>
        }
        const appId = typeof args.appId === 'string' && args.appId.trim() ? args.appId.trim() : undefined
        const result = await call(context.projectPath, context.tabId, args.action.trim(), actionArgs, appId)
        if (!result.ok) {
          return capAppText(
            context.projectPath,
            'app-call-error',
            result.error ?? 'External app action failed.',
            APP_ERROR_MAX_CHARS,
            true
          )
        }
        if (typeof result.result === 'string') {
          return capAppText(context.projectPath, 'app-call', result.result, APP_INLINE_MAX_CHARS)
        }
        return capAppJson(context.projectPath, 'app-call', result.result ?? null, APP_INLINE_MAX_CHARS)
      }
    },
    {
      name: 'app_detach',
      description:
        'Detach an external application from this tab, revoking its callback token and notifying the app. ' +
        'Omit appId when this tab is attached to only one external app.',
      inputSchema: {
        type: 'object',
        properties: {
          appId: {
            type: 'string',
            description: 'Attached app id to detach. Optional when only one external app is attached to this tab.'
          }
        },
        additionalProperties: false
      },
      handler: async (args, context: ToolContext) => {
        const detach = env().detach
        if (!detach) return { text: 'External app access points are not available in this AIDE instance.', isError: true }
        const appId = typeof args.appId === 'string' && args.appId.trim() ? args.appId.trim() : undefined
        try {
          const result = await detach(context.projectPath, context.tabId, appId)
          return { text: JSON.stringify(result) }
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      }
    }
  ]
}
