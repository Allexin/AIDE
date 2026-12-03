import type { SubagentService } from '../../agents/subagents'
import { orchestrators } from '../orchestrators'
import type { ToolContext, ToolDefinition } from './protocol'

export interface SubagentToolEnvironment {
  service: SubagentService
  liveTab(projectPath: string, tabId: string): boolean
  installedClis(): Promise<string[]>
  enabledClis?(): string[]
}

function object(properties: Record<string, unknown> = {}, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

function requiredText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`"${name}" must be nonempty text of at most ${max} characters.`)
  }
  return value.trim()
}

function seconds(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`"timeoutSec" must be an integer from 1 to ${max}.`)
  }
  return value
}

const ID = { type: 'string', description: 'Subagent id returned by agent_spawn.' }
const IDS = { type: 'array', items: ID, minItems: 1, maxItems: 32 }
const idOf = (value: unknown) => requiredText(value, 'id', 64)
const data = (value: unknown) => ({ text: JSON.stringify(value) })

export function buildSubagentTools(env: () => SubagentToolEnvironment | undefined): ToolDefinition[] {
  function scope({ projectPath, tabId, signal }: ToolContext) {
    const runtime = env()
    if (!runtime || !tabId || !runtime.liveTab(projectPath, tabId)) {
      throw new Error('Subagent tools require an open AIDE agent tab in this project.')
    }
    signal?.throwIfAborted()
    return { runtime, owner: { projectPath, tabId } }
  }

  return [
    {
      name: 'agent_spawn',
      description: 'Start a headless subagent in this project using a different CLI if desired. Returns an id immediately. Use permissions: "write" for implementation or commands that change state; otherwise use the read-only default. Give it a self-contained task, not your conversation. Call with no arguments to discover enabled and installed headless CLIs.',
      inputSchema: object({
        cli: { type: 'string', description: 'Enabled AIDE CLI id (call agent_spawn with no arguments to list available CLIs).' },
        task: { type: 'string', maxLength: 32000 },
        model: { type: 'string', description: 'Optional model id for the selected CLI.' },
        permissions: {
          type: 'string',
          enum: ['read-only', 'write'],
          default: 'read-only',
          description: 'Use write only for authorized work that needs edits or mutating commands. The write profile can run outside the project without a sandbox, depending on the CLI.'
        },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 3600, description: 'Time limit per turn. Default 900.' }
      }),
      handler: async (args, context) => {
        const { runtime, owner } = scope(context)
        if (!Object.keys(args).length) return data({ clis: await runtime.installedClis() })
        const permissions = args.permissions
        if (permissions !== undefined && permissions !== 'read-only' && permissions !== 'write') {
          throw new Error('"permissions" must be "read-only" or "write".')
        }
        const cli = requiredText(args.cli, 'cli', 64)
        const enabled = runtime.enabledClis?.()
        if (enabled && !enabled.includes(cli)) {
          throw new Error(`CLI "${cli}" is not enabled in AIDE Settings (enabled headless CLIs: ${enabled.length ? enabled.join(', ') : 'none'}).`)
        }
        return data(runtime.service.spawn(owner, {
          cli,
          task: requiredText(args.task, 'task', 32000),
          model: args.model === undefined ? undefined : requiredText(args.model, 'model', 128),
          permissions,
          timeoutMs: seconds(args.timeoutSec, 900, 3600) * 1000
        }))
      }
    },
    {
      name: 'agent_status',
      description: 'Check a headless subagent and get its final result if ready. Omit id to list your tab’s subagents without their results. Does not block.',
      inputSchema: object({ id: ID }),
      handler: (args, context) => {
        const { runtime, owner } = scope(context)
        return data(runtime.service.status(owner, args.id === undefined ? undefined : idOf(args.id)))
      }
    },
    {
      name: 'agent_wait',
      description: 'Wait for any of the given headless subagents to finish, fail, or stop; return all that are then ready with their results. Prefer this to polling status. A timeout or user input does not stop the subagents.',
      inputSchema: object({
        ids: IDS,
        timeoutSec: { type: 'integer', minimum: 1, maximum: 3000, description: 'Maximum wait, default 60 seconds. Use less than your client’s tool timeout.' }
      }, ['ids']),
      handler: async (args, context) => {
        const { runtime, owner } = scope(context)
        if (!Array.isArray(args.ids) || !args.ids.length || args.ids.length > 32) {
          throw new Error('"ids" must be an array of 1 to 32 subagent ids.')
        }
        const controller = new AbortController()
        const onAbort = () => controller.abort(context.signal?.reason)
        const onInput = (tabId: string) => { if (tabId === owner.tabId) controller.abort('user_input') }
        context.signal?.addEventListener('abort', onAbort, { once: true })
        orchestrators.on('input', onInput)
        try {
          const { ready, otherFinished } = await runtime.service.waitDetailed(
            owner,
            args.ids.map(idOf),
            seconds(args.timeoutSec, 60, 3000) * 1000,
            controller.signal
          )
          const extra = otherFinished.length ? { otherFinished } : {}
          if (ready.length) return data({ ready, ...extra })
          return data({ ready, reason: controller.signal.reason ?? 'timeout', ...extra })
        } finally {
          context.signal?.removeEventListener('abort', onAbort)
          orchestrators.off('input', onInput)
        }
      }
    },
    {
      name: 'agent_message',
      description: 'Send a message inside a running subagent’s current turn. Only available when its CLI supports this natively (canMessage in status). Never interrupts, restarts, or queues a follow-up.',
      inputSchema: object({ id: ID, message: { type: 'string', maxLength: 8000 } }, ['id', 'message']),
      handler: async (args, context) => {
        const { runtime, owner } = scope(context)
        return data(await runtime.service.message(owner, idOf(args.id), requiredText(args.message, 'message', 8000)))
      }
    },
    {
      name: 'agent_resume',
      description: 'Start a follow-up turn in the same CLI session and with the original permissions. The subagent must be inactive and report canResume: true.',
      inputSchema: object({ id: ID, task: { type: 'string', maxLength: 32000 } }, ['id', 'task']),
      handler: (args, context) => {
        const { runtime, owner } = scope(context)
        return data(runtime.service.resume(owner, idOf(args.id), requiredText(args.task, 'task', 32000)))
      }
    },
    {
      name: 'agent_stop',
      description: 'Request a stop for a headless subagent. Use agent_wait to wait for the stop to finish. Its CLI session can be continued with agent_resume if canResume is true.',
      inputSchema: object({ id: ID }, ['id']),
      handler: (args, context) => {
        const { runtime, owner } = scope(context)
        return data(runtime.service.stop(owner, idOf(args.id)))
      }
    }
  ]
}
