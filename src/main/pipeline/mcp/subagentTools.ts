import {
  DEFAULT_SUBAGENT_RESULT_MAX_CHARS,
  MAX_SUBAGENT_RESULT_MAX_CHARS,
  type SubagentLiveness,
  type SubagentService,
  type SubagentSnapshot
} from '../../agents/subagents'
import type { CheckModelAllowedResult, CliModelInfo } from '../../models/modelAllowlist'
import { orchestrators } from '../orchestrators'
import { validatePagination } from './spill'
import type { ToolContext, ToolDefinition } from './protocol'

export interface SubagentCliCapability {
  id: string
  name: string
  supportsMessage: boolean
  supportsResume: boolean
}

export interface SubagentToolEnvironment {
  service: SubagentService
  liveTab(projectPath: string, tabId: string): boolean
  installedClis(): Promise<SubagentCliCapability[]>
  enabledClis?(): string[]
  /** Optional §4 isolation guard checked during discovery and before spawning. */
  checkCliAllowed?(projectPath: string, cli: string): { allowed: true } | { allowed: false; reason: string }
  /** Optional per-CLI shared models view included inline in `subagent_spawn()` discovery. */
  cliModels?(cliId: string): { restricted: boolean; models: CliModelInfo[] }
  /** Optional per-CLI model allowlist check enforced before spawning. */
  checkModelAllowed?(cli: string, model: string | undefined): CheckModelAllowedResult
}

export const WAIT_RESPONSE_BUDGET_CHARS = 24_000
const MIN_WAIT_INLINE_PREVIEW_CHARS = 512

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

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 0) return '…'
  return `${text.slice(0, maxChars - 1)}…`
}

function compactSnapshotErrors(item: SubagentSnapshot, maxMsgChars: number): SubagentSnapshot {
  let next = item
  if (next.error && next.error.message.length > maxMsgChars) {
    next = {
      ...next,
      error: { code: next.error.code, message: clipText(next.error.message, maxMsgChars) }
    }
  }
  if (next.resultPersistError && next.resultPersistError.length > maxMsgChars) {
    if (maxMsgChars > 0) {
      next = { ...next, resultPersistError: clipText(next.resultPersistError, maxMsgChars) }
    } else {
      const { resultPersistError: _drop, ...rest } = next
      next = rest
    }
  }
  return next
}

type WaitReadyItem = Omit<SubagentSnapshot, 'permissions' | 'canMessage' | 'canResume'> & {
  permissions?: SubagentSnapshot['permissions']
  canMessage?: boolean
  canResume?: boolean
}

function compactSnapshot(item: SubagentSnapshot): WaitReadyItem {
  return {
    id: item.id,
    cli: item.cli,
    state: item.state,
    elapsedSec: item.elapsedSec,
    ...(item.resultOmitted ? { resultOmitted: true } : {}),
    ...(item.totalChars !== undefined ? { totalChars: item.totalChars } : {}),
    ...(item.resultPath ? { resultPath: item.resultPath } : {}),
    ...(item.error ? { error: item.error } : {})
  }
}

function dropResultPath(item: WaitReadyItem): WaitReadyItem {
  if (!item.resultPath) return item
  const { resultPath: _path, ...rest } = item
  return rest
}

function bareReadyItem(item: WaitReadyItem): Record<string, unknown> {
  return {
    id: item.id,
    state: item.state,
    ...(item.resultOmitted ? { resultOmitted: true } : {}),
    ...(item.totalChars !== undefined ? { totalChars: item.totalChars } : {}),
    ...(item.error ? { error: { code: item.error.code } } : {})
  }
}

function bareOtherFinishedItem(item: SubagentSnapshot): Record<string, unknown> {
  return {
    id: item.id,
    state: item.state,
    ...(item.error ? { error: { code: item.error.code } } : {})
  }
}

function compactLiveness(item: SubagentLiveness, maxActivityChars: number): SubagentLiveness {
  if (!item.latestActivity) return item
  if (maxActivityChars <= 0) {
    const { latestActivity: _drop, ...rest } = item
    return rest
  }
  if (item.latestActivity.length <= maxActivityChars) return item
  return { ...item, latestActivity: clipText(item.latestActivity, maxActivityChars) }
}

function minimalLiveness(item: SubagentLiveness): SubagentLiveness {
  return {
    id: item.id,
    cli: item.cli,
    state: item.state,
    elapsedSec: item.elapsedSec
  }
}

function omitResult(item: SubagentSnapshot): SubagentSnapshot {
  const {
    result: _result,
    truncated: _truncated,
    offset: _offset,
    nextOffset: _nextOffset,
    ...rest
  } = item
  return {
    ...rest,
    resultOmitted: true,
    totalChars: item.totalChars ?? item.result?.length ?? 0
  }
}

function withInlineResult(baseItem: WaitReadyItem, source: SubagentSnapshot, maxChars: number): WaitReadyItem {
  const { resultOmitted: _omitted, ...rest } = baseItem
  const text = source.result ?? ''
  const totalChars = source.totalChars ?? text.length
  const sliced = text.slice(0, maxChars)
  const truncated = sliced.length < totalChars
  return {
    ...rest,
    result: sliced,
    truncated,
    totalChars,
    offset: 0,
    nextOffset: sliced.length < totalChars ? sliced.length : null
  }
}

export function formatWaitResponse(
  input: {
    ready: SubagentSnapshot[]
    otherFinished: SubagentSnapshot[]
    missing: string[]
    stillRunning: SubagentLiveness[]
    reason?: unknown
  },
  budgetChars = WAIT_RESPONSE_BUDGET_CHARS,
  onOmitOtherFinished?: (omittedIds: string[]) => void
): Record<string, unknown> {
  if (input.ready.length === 0) {
    let stillRunning: Array<SubagentLiveness | Record<string, unknown>> = input.stillRunning.map((item) => ({ ...item }))
    let otherFinished: Array<SubagentSnapshot | Record<string, unknown>> = input.otherFinished.map((item) => ({ ...item }))
    const missing = [...input.missing]
    const omittedOtherIds: string[] = []

    const makeEmptyPayload = (): Record<string, unknown> => ({
      ready: [],
      reason: input.reason ?? 'timeout',
      stillRunning,
      ...(otherFinished.length ? { otherFinished } : {}),
      ...(omittedOtherIds.length ? { otherFinishedOmittedCount: omittedOtherIds.length } : {}),
      ...(missing.length ? { missing } : {})
    })

    const fits = (): boolean => JSON.stringify(makeEmptyPayload()).length <= budgetChars
    if (fits()) return makeEmptyPayload()

    // 1. Compact verbose error fields on otherFinished while keeping every ID and state.
    for (const limit of [240, 120, 60, 0]) {
      otherFinished = (otherFinished as SubagentSnapshot[]).map((item) => compactSnapshotErrors(item, limit))
      if (fits()) return makeEmptyPayload()
    }
    otherFinished = (otherFinished as SubagentSnapshot[]).map(bareOtherFinishedItem)
    if (fits()) return makeEmptyPayload()

    // 2. Compact optional metadata on stillRunning while preserving every requested ID and state.
    for (const limit of [80, 40, 0]) {
      stillRunning = (stillRunning as SubagentLiveness[]).map((item) => compactLiveness(item, limit))
      if (fits()) return makeEmptyPayload()
    }
    stillRunning = (stillRunning as SubagentLiveness[]).map(minimalLiveness)
    if (fits()) return makeEmptyPayload()
    stillRunning = input.stillRunning.map((item) => ({ id: item.id, state: item.state, elapsedSec: item.elapsedSec }))
    if (fits()) return makeEmptyPayload()

    // 3. Only if an unusually tight budget still overflows, omit trailing otherFinished
    //    entries and report their IDs so the caller can keep them pending for delivery.
    while (otherFinished.length > 0 && !fits()) {
      const dropped = otherFinished.pop() as { id: string }
      omittedOtherIds.push(dropped.id)
    }
    if (omittedOtherIds.length) onOmitOtherFinished?.(omittedOtherIds)
    return makeEmptyPayload()
  }

  // Start every result-bearing item in omitted form so metadata, totalChars, and
  // resultPath are accounted for before allocating inline previews within budget.
  let items: WaitReadyItem[] = input.ready.map((item) =>
    item.result !== undefined ? omitResult(item) : { ...item }
  )
  let bareItems: Array<Record<string, unknown>> | null = null
  let otherFinished: Array<SubagentSnapshot | Record<string, unknown>> = input.otherFinished.map((item) => ({ ...item }))
  const missing: string[] = [...input.missing]
  const omittedOtherIds: string[] = []
  const omittedIds = new Set<string>(
    input.ready.filter((item) => item.result !== undefined).map((item) => item.id)
  )

  const makePayload = (readyList: Array<WaitReadyItem | Record<string, unknown>>, omitted: Set<string>): Record<string, unknown> => ({
    ready: readyList,
    ...(omitted.size > 0 ? { omittedResultIds: [...omitted] } : {}),
    ...(otherFinished.length ? { otherFinished } : {}),
    ...(omittedOtherIds.length ? { otherFinishedOmittedCount: omittedOtherIds.length } : {}),
    ...(missing.length ? { missing } : {})
  })

  const skeletonFits = (): boolean => JSON.stringify(makePayload(bareItems ?? items, omittedIds)).length <= budgetChars

  // If metadata alone exceeds budget (e.g. 32 failed agents with 1000-char errors, or
  // long Windows result paths), compact optional metadata progressively while preserving
  // EVERY ready ID, otherFinished ID, missing ID, and omittedResultIds entry.
  if (!skeletonFits()) {
    for (const limit of [240, 120, 60, 0]) {
      otherFinished = (otherFinished as SubagentSnapshot[]).map((item) => compactSnapshotErrors(item, limit))
      if (skeletonFits()) break
    }
  }
  if (!skeletonFits()) {
    otherFinished = (otherFinished as SubagentSnapshot[]).map(bareOtherFinishedItem)
  }
  if (!skeletonFits()) {
    for (const limit of [240, 120, 60, 0]) {
      items = (items as SubagentSnapshot[]).map((item) => compactSnapshotErrors(item, limit))
      if (skeletonFits()) break
    }
  }
  if (!skeletonFits()) {
    // Strip optional non-identity fields while keeping resultPath when possible.
    items = (items as SubagentSnapshot[]).map(compactSnapshot)
  }
  if (!skeletonFits()) {
    // Drop resultPath from trailing items first so as many items as fit retain their path
    // (omitted paths remain retrievable via subagent_status(id)).
    for (let i = items.length - 1; i >= 0 && !skeletonFits(); i--) {
      items[i] = dropResultPath(items[i])
    }
  }
  if (!skeletonFits()) {
    // Preserve every requested ID, state, resultOmitted, totalChars, missing[], omittedResultIds,
    // and every otherFinished ID/state.
    bareItems = items.map(bareReadyItem)
    while (otherFinished.length > 0 && !skeletonFits()) {
      const dropped = otherFinished.pop() as { id: string }
      omittedOtherIds.push(dropped.id)
    }
    if (omittedOtherIds.length) onOmitOtherFinished?.(omittedOtherIds)
    return makePayload(bareItems, omittedIds)
  }

  for (let i = 0; i < items.length; i++) {
    const source = input.ready[i]
    if (source.result === undefined) continue

    const omittedBase = items[i]
    const fullPreviewLen = source.result.length
    const tryLen = (len: number): boolean => {
      items[i] = withInlineResult(omittedBase, source, len)
      omittedIds.delete(source.id)
      const fits = JSON.stringify(makePayload(items, omittedIds)).length <= budgetChars
      if (!fits) {
        items[i] = omittedBase
        omittedIds.add(source.id)
      }
      return fits
    }

    if (tryLen(fullPreviewLen)) continue
    if (fullPreviewLen <= MIN_WAIT_INLINE_PREVIEW_CHARS) continue
    if (!tryLen(MIN_WAIT_INLINE_PREVIEW_CHARS)) continue

    let lo = MIN_WAIT_INLINE_PREVIEW_CHARS
    let hi = fullPreviewLen - 1
    let best = lo
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      items[i] = withInlineResult(omittedBase, source, mid)
      omittedIds.delete(source.id)
      if (JSON.stringify(makePayload(items, omittedIds)).length <= budgetChars) {
        best = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    items[i] = withInlineResult(omittedBase, source, best)
    omittedIds.delete(source.id)
  }

  return makePayload(items, omittedIds)
}

const ID = { type: 'string', description: 'Subagent id returned by subagent_spawn.' }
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
      name: 'subagent_spawn',
      description: 'Start a headless subagent in this project using an enabled CLI. Returns an id immediately. Use permissions: "write" for implementation or commands that change state; otherwise defaults to "read-only". Give it a self-contained task, not your conversation. Call models_list (or call subagent_spawn without cli and task) to discover enabled CLIs and their shared allowed models; omit model to use the CLI default, and never bypass disabled CLIs or model allowlists via shell.',
      inputSchema: object({
        cli: { type: 'string', description: 'Enabled AIDE CLI id (omit cli and task to list available CLIs, capabilities, and shared allowed models).' },
        task: { type: 'string', maxLength: 32000 },
        model: { type: 'string', description: 'Optional model id for the selected CLI (must be in the CLI\'s shared allowlist when restricted; omit to use the CLI default).' },
        permissions: {
          type: 'string',
          enum: ['read-only', 'write'],
          description: 'Defaults to "read-only". Use "write" only for authorized work that needs edits or mutating commands. The write profile can run outside the project without a sandbox, depending on the CLI.'
        },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 3600, description: 'Time limit per turn. Default 900.' }
      }),
      handler: async (args, context) => {
        const { runtime, owner } = scope(context)
        if (args.cli === undefined && args.task === undefined) {
          const installed = await runtime.installedClis()
          const enabled = runtime.enabledClis?.()
          const clis = (enabled ? installed.filter((cli) => enabled.includes(cli.id)) : installed)
            .filter((cli) => runtime.checkCliAllowed ? runtime.checkCliAllowed(owner.projectPath, cli.id).allowed : true)
            .map((cli) => {
              if (!runtime.cliModels) return cli
              const { restricted, models } = runtime.cliModels(cli.id)
              return { ...cli, restricted, models }
            })
          return data({ clis })
        }
        const permissions = args.permissions
        if (permissions !== undefined && permissions !== 'read-only' && permissions !== 'write') {
          throw new Error('"permissions" must be "read-only" or "write".')
        }
        const cli = requiredText(args.cli, 'cli', 64)
        const isoCheck = runtime.checkCliAllowed?.(owner.projectPath, cli)
        if (isoCheck && !isoCheck.allowed) {
          throw new Error(isoCheck.reason)
        }
        const enabled = runtime.enabledClis?.()
        if (enabled && !enabled.includes(cli)) {
          throw new Error(`CLI "${cli}" is not enabled in AIDE Settings (enabled headless CLIs: ${enabled.length ? enabled.join(', ') : 'none'}).`)
        }
        let model: string | undefined
        if (args.model !== undefined) {
          if (typeof args.model !== 'string' || args.model.length > 128) {
            throw new Error('"model" must be text of at most 128 characters.')
          }
          const trimmed = args.model.trim()
          model = trimmed.length > 0 ? trimmed : undefined
        }
        const modelCheck = runtime.checkModelAllowed?.(cli, model)
        if (modelCheck && !modelCheck.allowed) {
          throw new Error(modelCheck.reason)
        }
        return data(runtime.service.spawn(owner, {
          cli,
          task: requiredText(args.task, 'task', 32000),
          model,
          permissions,
          timeoutMs: seconds(args.timeoutSec, 900, 3600) * 1000
        }))
      }
    },
    {
      name: 'subagent_status',
      description: 'Check a headless subagent and get its final result if ready (supports offset and maxChars pagination). Omit id to list your tab’s subagents without their results. Does not block.',
      inputSchema: object({
        id: ID,
        offset: { type: 'integer', minimum: 0, description: 'Character offset into result (non-negative integer, default 0).' },
        maxChars: { type: 'integer', minimum: 1, maximum: MAX_SUBAGENT_RESULT_MAX_CHARS, description: `Maximum characters of result to return (integer 1..${MAX_SUBAGENT_RESULT_MAX_CHARS}, default ${DEFAULT_SUBAGENT_RESULT_MAX_CHARS}).` }
      }),
      handler: (args, context) => {
        const { runtime, owner } = scope(context)
        const paging = validatePagination(
          { offset: args.offset, maxChars: args.maxChars },
          { defaultMaxChars: DEFAULT_SUBAGENT_RESULT_MAX_CHARS, minMaxChars: 1, maxMaxChars: MAX_SUBAGENT_RESULT_MAX_CHARS }
        )
        if (!paging.ok) return { text: paging.error, isError: true }
        if (args.id === undefined) return data(runtime.service.status(owner))
        return data(runtime.service.status(owner, idOf(args.id), { offset: paging.offset, maxChars: paging.maxChars }))
      }
    },
    {
      name: 'subagent_wait',
      description: 'Wait for any of the given headless subagents to finish, fail, or stop; return all that are then ready with bounded results (and omittedResultIds if the global response budget is reached). When none are ready, returns stillRunning liveness info. Prefer this to polling status. A timeout or user input does not stop the subagents.',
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
          const waited = await runtime.service.waitDetailed(
            owner,
            args.ids.map(idOf),
            seconds(args.timeoutSec, 60, 3000) * 1000,
            controller.signal
          )
          return data(formatWaitResponse(
            { ...waited, reason: controller.signal.reason },
            WAIT_RESPONSE_BUDGET_CHARS,
            (omittedOtherIds) => runtime.service.requeueUnnotified(owner, omittedOtherIds)
          ))
        } finally {
          context.signal?.removeEventListener('abort', onAbort)
          orchestrators.off('input', onInput)
        }
      }
    },
    {
      name: 'subagent_message',
      description: 'Send a message inside a running subagent’s current turn. Only available when its CLI supports this natively (canMessage in status). Never interrupts, restarts, or queues a follow-up.',
      inputSchema: object({ id: ID, message: { type: 'string', maxLength: 8000 } }, ['id', 'message']),
      handler: async (args, context) => {
        const { runtime, owner } = scope(context)
        const result = await runtime.service.message(owner, idOf(args.id), requiredText(args.message, 'message', 8000))
        return result.status === 'unavailable'
          ? { text: JSON.stringify(result), isError: true }
          : data(result)
      }
    },
    {
      name: 'subagent_resume',
      description: 'Start a follow-up turn in the same CLI session and with the original permissions. The subagent must be inactive and report canResume: true.',
      inputSchema: object({ id: ID, task: { type: 'string', maxLength: 32000 } }, ['id', 'task']),
      handler: (args, context) => {
        const { runtime, owner } = scope(context)
        return data(runtime.service.resume(owner, idOf(args.id), requiredText(args.task, 'task', 32000)))
      }
    },
    {
      name: 'subagent_stop',
      description: 'Request a stop for a headless subagent. Use subagent_wait to wait for the stop to finish. Its CLI session can be continued with subagent_resume if canResume is true.',
      inputSchema: object({ id: ID }, ['id']),
      handler: (args, context) => {
        const { runtime, owner } = scope(context)
        return data(runtime.service.stop(owner, idOf(args.id)))
      }
    }
  ]
}
