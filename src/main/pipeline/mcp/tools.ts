import type { ToolContext, ToolDefinition, ToolResult } from './protocol'
import { logEvent } from '../../diagnostics'
import { orchestrators } from '../orchestrators'
import { inWaitScope, isSignificant, pipelineEvents, type PipelineEvent } from '../events'
import type { PipelineManager } from '../manager'
import type { SmokeResult } from '../smoke'
import { SpillStore, pageText, validatePagination } from './spill'
import { machineFileSchema } from '../engine/machineSchema'
import { compactReport } from '../engine/reportView'
import { ENGINE_CHANGES, ENGINE_VERSION, outdatedMachine } from '../engine/compat'
import type { PlanService } from '../plan/planService'
import type { MemoryService } from '../memory/memoryService'
import type { MemorySummary } from '../../../shared/pipelineMemory'
import { buildPlanTools } from './planTools'
import { buildMemoryTools } from './memoryTools'
import { buildViewTools, type ViewToolEnvironment } from './viewTools'
import { buildWebViewTools, type WebViewToolEnvironment } from './webViewTools'
import { buildFileTreeTools, type FileTreeToolEnvironment } from './fileTreeTools'
import { buildAgentTools, type AgentToolEnvironment } from './agentTools'
import { buildSubagentTools, type SubagentToolEnvironment } from './subagentTools'
import { buildAppTools, type AppToolEnvironment } from './appTools'
import { buildModelTools, type ModelToolEnvironment } from './modelTools'
import { ALL_FEATURES_ON, PLAN_RUN_OFF_TEXT, featureOffText, toolFeature, type FeatureSet } from '../../../shared/features'

/**
 * Pipeline MCP tools — the orchestrator's interface to AIDE (plan §4.2).
 *
 * Everything returned here lands in the orchestrator's context, so results are
 * compact: decisions and outcomes, not logs. Details are fetched on demand
 * (`pipeline_output`, `pipeline_report detail: true`). Results are text only —
 * data as one line of JSON, never duplicated into `structuredContent`.
 */

export interface EnabledCliInfo {
  id: string
  name: string
}

export interface ToolEnvironment {
  aideVersion: string
  /** Shell launcher for the event feed (`<launcher> events --run <id>`). */
  launcherPath: string
  /** Absent in contexts without an engine (tests of the handshake). */
  manager?: PipelineManager
  /** Headless CLIs currently enabled in AIDE Settings. */
  enabledClis?: () => EnabledCliInfo[]
  /** Authoring guide text (`aide_guide` topic `"pipeline"`). */
  authoringGuide?: () => string
  /** Smoke test of a machine (`pipeline_smoke`). */
  smoke?: (projectPath: string, machineId: string, pingAgents: boolean, options?: { signal?: AbortSignal }) => Promise<SmokeResult>
  /** Plans (`plan_*` tools). */
  plans?: PlanService
  /** Project lessons and Curator proposals (`memory_*` tools). */
  memory?: MemoryService
  /** Plan guide text (`aide_guide` topic `"plan"`). */
  planGuide?: () => string
  /** Toolbar guide text (`aide_guide` topic `"toolbar"`). */
  toolbarGuide?: () => string
  /** File viewer guide text (`aide_guide` topic `"viewer"`). */
  viewerGuide?: () => string
  /** The work instruction in effect (AIDE's or the user's override); empty for none. */
  workInstruction?: () => string
  /** The prompt-cache lifetime of the agent in a tab, when AIDE can tell. */
  cacheTtl?: (projectPath: string, tabId: string | null) => '5m' | '1h' | null
  /** The feature switches of the project asking (src/shared/features.ts); all on when absent. */
  features?: FeatureSet
  /** The file viewer (`view_show`). */
  viewShow?: ViewToolEnvironment['show']
  /** Built-in Web View (`web_view`). */
  webView?: WebViewToolEnvironment
  /** File tree visual highlighting (`filetree_highlight`). */
  fileTree?: FileTreeToolEnvironment
  /** Inter-agent messaging (`agent_list`, `agent_send`). */
  agents?: AgentToolEnvironment
  subagents?: SubagentToolEnvironment
  /** External app access points (`app_list`, `app_attach`, `app_call`, `app_detach`). */
  apps?: AppToolEnvironment
  /** Shared CLI model catalog (`models_list`). */
  models?: ModelToolEnvironment
}

export const ORCHESTRATOR_RULES = [
  'You are the Strategist of this project: you decide what gets done, and AIDE and other agents do it.',
  'AIDE executes pipeline machines deterministically: it spawns step agents, runs checks, repeats loops, commits and reports. Work that takes several tasks goes into an AIDE plan (aide_guide(topic: "plan"), plan_create): once shown to the user and active, plan_run walks it task by task, and an Orchestrator, a short-lived agent with no context of its own, checks each step and starts the next one, or wakes you; when the plan lets it, it also answers the escalations inside a step, and passes on to you what it cannot decide. You write and change the plan, answer what the runs and the Orchestrator bring you, and talk to the user. For one concrete task, plan or no plan, pipeline_start runs a machine directly.',
  'While a run is executing, leave the working tree to it: do not edit files yourself. Plan edits go through plan_edit and are safe at any time.',
  'Do not give step agents a way out in task texts or params ("if you cannot finish, escalate"): they take it early. A step that should stop has blocked / plan_wrong and escalations for real obstacles. When an implementer reports blocked without naming a real obstacle, retry the step with a concrete instruction to start implementing.',
  'Never start a run in the same batch of calls as the edits it depends on: if an edit fails, the run starts on stale documents.',
  'Every call you make re-reads your whole context, so keep each cycle to the few calls it needs. Do not re-verify what the machine\'s checks and reviewers already verified: the report\'s `checks` lists every check command with its last result, and a check that passed there ran on the final code — do not run it again. Inspect results yourself only on a signal (a reviewer flagged something, a first capture of a new visual stage, a failed run).'
]

/** The rules with plans turned off in Settings: nothing about plans, the Orchestrator or plan_edit. */
export const ORCHESTRATOR_RULES_WITHOUT_PLANS = [
  ORCHESTRATOR_RULES[0],
  'AIDE executes pipeline machines deterministically: it spawns step agents, runs checks, repeats loops, commits and reports. You decide what gets done, answer what the runs bring you, and talk to the user. For one concrete task, pipeline_start runs a machine directly.',
  'While a run is executing, leave the working tree to it: do not edit files yourself.',
  ...ORCHESTRATOR_RULES.slice(3)
]

/**
 * AIDE's instruction on when an agent turns to plans and pipelines on its own.
 * The user can override it in Settings; the override replaces it, AIDE's text
 * stays here and keeps being updated, and dropping the override brings it back.
 * Without any instruction the tools are still there and usable.
 */
export const AIDE_WORK_INSTRUCTION = 'Use plans and pipelines whenever you work, not only when the user asks for them: when a task is big enough that its implementation details would crowd out your strategic view (a feature across many files, a series of tasks), hand the details to pipeline runs and act as the Strategist yourself — keep the vision, decide what gets done, and review the results.'

/** AIDE's instruction with plans turned off in Settings: pipelines only. */
export const AIDE_WORK_INSTRUCTION_WITHOUT_PLANS = 'Use pipelines whenever you work, not only when the user asks for them: when a task is big enough that its implementation details would crowd out your strategic view (a feature across many files, a series of tasks), hand the details to pipeline runs and act as the Strategist yourself — keep the vision, decide what gets done, and review the results.'

/**
 * The work instruction for a project's switches: AIDE's own text loses its plans with plans
 * off; a user's override is theirs and passes as written.
 */
export function workInstructionFor(text: string, features: FeatureSet): string {
  return !features.plans && text.trim() === AIDE_WORK_INSTRUCTION ? AIDE_WORK_INSTRUCTION_WITHOUT_PLANS : text
}

/**
 * MCP tool scopes:
 * - `core` (`aide`): everyday editor/workspace tools (viewer, web view, file tree, apps, agents, subagents, guides)
 * - `orchestration` (`aide_orchestration`): multi-step pipeline, plan, and pipeline memory tools
 * - `all`: combined set (used by the legacy `/mcp` stdio-shim endpoint and Codex SessionStart hook)
 */
export type McpScope = 'all' | 'core' | 'orchestration'

export function isOrchestrationTool(toolName: string): boolean {
  return toolName.startsWith('pipeline_') || toolName.startsWith('plan_') || toolName.startsWith('memory_')
}

export function filterToolsByScope(tools: ToolDefinition[], scope: McpScope): ToolDefinition[] {
  if (scope === 'all') return tools
  if (scope === 'orchestration') return tools.filter((t) => isOrchestrationTool(t.name))
  return tools.filter((t) => !isOrchestrationTool(t.name))
}

/**
 * The server's instructions, shown by clients that read them: what AIDE's MCP
 * server is and when to turn to it. Scoped to `'core'`, `'orchestration'`, or
 * `'all'` (default).
 */
export function serverInstructions(
  workInstruction: string = AIDE_WORK_INSTRUCTION,
  features: FeatureSet = ALL_FEATURES_ON,
  scope: McpScope = 'all'
): string {
  const includeCore = scope !== 'orchestration'
  const includeOrch = scope !== 'core'

  // A feature turned off in Settings leaves its sentences out.
  // Start with a compact index (<= 240 chars) so clients that truncate server instructions in
  // deferred tool listings (e.g. Codex CLI at ~250 chars) still expose every enabled domain;
  // full per-domain details follow for clients that read the entire instructions string.
  const summaryParts = [
    ...(includeOrch && features.plans ? ['plans (plan_*)'] : []),
    ...(includeOrch && features.pipelines ? ['pipelines (pipeline_*, memory_*)'] : []),
    ...(includeCore ? [
      'viewer (view_show)',
      ...(features.webView ? ['web (web_view)'] : []),
      'tree (filetree_highlight)',
      'apps (app_*)',
      'models (models_list)',
      ...(features.agents ? ['agents (agent_list, agent_send)', 'subagents (subagent_*)'] : []),
      'guides (aide_guide)'
    ] : [])
  ]
  const summaryPrefix = scope === 'orchestration' ? 'AIDE orchestration tools' : 'AIDE tools'
  const intro = [
    ...(summaryParts.length > 0 ? [`${summaryPrefix}: ${summaryParts.join(', ')}.`] : []),
    ...(includeOrch && features.pipelines ? ['Pipeline orchestration (pipeline_* tools): AIDE runs pipeline machines — multi-step agent work with checks, review loops and commits — deterministically, and you orchestrate them.'] : []),
    ...(includeOrch && features.pipelines ? ['Project lessons (memory_list, memory_proposals, memory_apply): inspect approved pipeline lessons and Curator proposals, and approve, update, revalidate, or dismiss them.'] : []),
    ...(includeOrch && features.plans ? [`Plans (plan_* tools): when the user asks for a plan, or work needs several tasks tracked over sessions, make it an AIDE plan, whatever way of planning your client has; aide_guide(topic: "plan") says how. AIDE shows its progress${features.pipelines ? ' and can walk it task by task' : ''}.`] : []),
    ...(includeCore && features.agents ? ['Agent messaging (agent_list, agent_send): list other running agent tabs in this project or across open AIDE windows and send them messages.'] : []),
    ...(includeCore && features.agents ? ['Subagents (subagent_spawn): delegate a task to an installed CLI without opening a tab. Pass permissions: "write" when it needs to make changes. Use subagent_wait for results.'] : []),
    ...(includeCore ? [
      'File viewer (view_show): whenever the user asks to see, inspect, or review any project file — including existing images, textures, HTML pages, Markdown, or files you wrote — show it with view_show instead of reading it into context; AIDE marks changes since the last show and returns user comments as a message.',
      ...(features.webView ? ['Web view (web_view): open or close AIDE\'s built-in browser panel/window for local web apps or web pages (full web context with WebSockets, localStorage, WebAudio, autoplay, and media permissions).'] : []),
      'File tree (filetree_highlight): visually highlight one or more files or folders in the same directory inside AIDE\'s file tree (expands parents and scrolls into view without opening them).',
      'External apps (app_list, app_attach, app_call, app_detach): discover local apps exposing an AIDE access point, attach to get their actions and bidirectional input channel, and invoke their actions on demand.',
      'Models (models_list): list enabled headless CLIs and their user-shared allowed models from cached config (no live CLI queries); never bypass disabled CLIs or model allowlists by invoking another AI CLI via shell.'
    ] : [])
  ].join(' ')

  const guideTopics = [
    ...(includeCore ? ['aide (questions about AIDE itself — GitHub source & docs)'] : []),
    ...(features.pipelines ? ['pipeline (writing machines)'] : []),
    ...(features.plans ? ['plan (writing plans)'] : []),
    ...(includeCore ? [
      'toolbar (toolbar buttons in aide/toolbar.json)',
      'viewer (view_show ranges, image marks, HTML sandbox)'
    ] : [])
  ]
  const rest = [
    // The work instruction sends agents to pipeline runs: it goes with pipelines.
    includeOrch && features.pipelines ? workInstructionFor(workInstruction, features).trim() : '',
    includeOrch && features.pipelines ? 'Start with pipeline_hello: it returns the rules and how to receive pipeline events.' : '',
    guideTopics.length > 0
      ? (scope === 'orchestration'
        ? `Guides via aide_guide(topic) on the \`aide\` server, read when the task calls for them: ${guideTopics.join(', ')}.`
        : `Guides via aide_guide(topic), read when the task calls for them: ${guideTopics.join(', ')}.`)
      : ''
  ].filter(Boolean).join(' ')
  return [intro, rest].filter(Boolean).join('\n\n')
}

/** Internal read-only MCP tool invoked by Codex's SessionStart MCP-tool hook (hidden from tools/list). */
export const CODEX_SESSION_CONTEXT_TOOL = 'aide_session_context'

/** Short Codex-specific cue directing the agent to discover deferred AIDE MCP tools. */
export function codexDiscoveryCue(features: FeatureSet = ALL_FEATURES_ON): string {
  const coreExamples = [
    '`aide_guide`',
    '`view_show`',
    ...(features.webView ? ['`web_view`'] : []),
    '`filetree_highlight`',
    ...(features.agents ? ['`agent_list`', '`subagent_spawn`'] : []),
    '`app_list`',
    '`models_list`'
  ]
  const orchExamples = [
    ...(features.pipelines ? ['`pipeline_hello`'] : []),
    ...(features.plans ? ['`plan_list`'] : [])
  ]
  if (orchExamples.length === 0) {
    return `AIDE MCP tools are deferred under the \`mcp__aide\` namespace. When a task calls for any AIDE tool or guide named above, discover \`mcp__aide\` and the relevant named tool (such as ${coreExamples.join(', ')}) through your tool-discovery interface before calling it.`
  }
  return `AIDE MCP tools are deferred across two namespaces: core editor/agent tools under \`mcp__aide\` (such as ${coreExamples.join(', ')}) and orchestration tools under \`mcp__aide_orchestration\` (such as ${orchExamples.join(', ')}). When a task calls for any tool or guide named above, discover the relevant namespace and named tool through your tool-discovery interface before calling it.`
}

/** Full AIDE discovery text for Codex SessionStart: single-source serverInstructions plus Codex cue. */
export function codexSessionContextText(
  workInstruction: string = AIDE_WORK_INSTRUCTION,
  features: FeatureSet = ALL_FEATURES_ON
): string {
  const instructions = serverInstructions(workInstruction, features).trim()
  return [instructions, codexDiscoveryCue(features)].filter(Boolean).join('\n\n')
}

/** Native Codex SessionStart hook JSON envelope delivering full AIDE instructions as additionalContext. */
export function codexSessionStartHookOutput(
  workInstruction: string = AIDE_WORK_INSTRUCTION,
  features: FeatureSet = ALL_FEATURES_ON
): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: codexSessionContextText(workInstruction, features)
    }
  })
}

/** How the Strategist receives pipeline events; with plans off, nothing about plans. */
function eventDeliveryText(launcherPath: string, plans: boolean = true): string {
  const planAttention = 'plan_attention (the plan holds and needs you: see its kind, reason and proposal; change the plan with plan_edit if needed, then plan_run with a note), '
  const passedOn = ' — one the Orchestrator of a plan passed on carries its reason and proposal in "orchestrator"'
  return [
    'Waiting for runs, cheapest first:',
    `1. Stay in one turn and block: pass \`wait\` to pipeline_start / pipeline_answer / pipeline_resume${plans ? ' / plan_run' : ''} (they act and return pure JSON with \`since\` and, when \`wait\` is passed, the next wait result in \`event\`), or call pipeline_wait (returns flat JSON: either a delivered event with \`id\`, or a \`user_input\`, \`timeout\` with action "wait_again", or \`short_cache\` with action "stop_waiting" object carrying \`since\`). The event comes back as the call result — no output files, no extra turns. When the user types in your terminal, the wait returns early with type "user_input", so their message reaches you right away; handle it, then wait again with the same \`since\`.`,
    `2. If your client cannot block on a tool call for long: a background command or monitor — "${launcherPath}" events --run <runId> --since <lastEventId> (one JSON line per event that needs you) or "${launcherPath}" wait --run <runId> --since <lastEventId> (prints the next one and exits). Each wake-up costs extra calls.`,
    '3. Last resort: poll pipeline_status.',
    ...(plans ? ['While a plan\'s autopilot is on, wait without runId: runs change, and pipeline_wait then covers every run and the plan. A wait for one run also returns plan_attention: a plan that needs you reaches every wait; events of other runs do not.'] : []),
    `Events that need you: ${plans ? planAttention : ''}escalation (a decision; answer with pipeline_answer${plans ? passedOn : ''}), run_paused / run_stopped (the run changed hands, possibly by the user or an AIDE restart; continue with pipeline_resume — reason "usage_limit" means a CLI hit its usage limit: the run resumes by itself at resumeAt when the message said when, keeping the step\'s session; when AIDE switches the CLI to another account of the user\'s pool and goes on, you are not told), run_finished / run_failed (the event carries the compact report; read all of it — when you wait in code, return the report whole rather than a few fields; recurring findings are your signal to plan a refactoring task). Step progress is not sent, nor are retries of a CLI that is temporarily unavailable (model at capacity, overloaded, network): AIDE retries the step every minute and sends an engine escalation only after 20 minutes.`,
    'Escalation kinds and their actions: step (a step asks for a decision, e.g. plan_wrong or a check failed outside any loop): continue / retry / stop; gate (approval): continue / reject / stop; limit (a loop used up its iterations): retry for one more / continue to accept as it is / stop; engine (a step could not run): retry continues the failed session / stop. stop ends the run for good; to hold a run without deciding, do not answer: it waits and survives AIDE restarts.',
    `Pass the last event id you have seen as \`since\` (start from the \`since\` returned by pipeline_start / pipeline_answer / pipeline_resume${plans ? ' / plan_run' : ''}, advance \`since\` to each delivered event's \`id\`, and keep the same \`since\` after \`timeout\` or \`user_input\`), also when waiting without runId; ids continue across AIDE restarts, and after a restart AIDE re-announces a pending escalation or paused run, so nothing is lost. An event that has been dealt with since (the escalation answered, ${plans ? 'the plan continued, ' : ''}the run resumed) is not handed out again.`,
    'If an event that needs you arrives while no wait covers it (you are not waiting, or you wait for another run) and your session is idle, AIDE types it into your terminal as a message starting with "AIDE pipeline:"; act on it as on a waited event, then wait again with the since it gives.',
    'Claude Code moves an MCP call that runs longer than 120 s to the background and delivers its result in the task notification: the event arrives there, with no output file to read. Clients that cut long calls: pass a wait shorter than their limit.'
  ].join('\n')
}

/** The engine version history, appended to the guide: what to check when raising a machine's engineVersion. */
function engineVersionsText(): string {
  const lines = [`## Engine versions`, '', `This AIDE runs pipeline engine ${ENGINE_VERSION}. Set "engineVersion": ${ENGINE_VERSION} in machines you write or review. Changes per version:`]
  for (const change of [...ENGINE_CHANGES].reverse()) {
    lines.push('', `Engine ${change.version}:`, ...change.changes.map((c) => `- ${c}`), ...change.actions.map((a) => `- To do: ${a}`))
  }
  return lines.join('\n')
}

export function enabledClisSection(clis: EnabledCliInfo[]): string {
  if (clis.length === 0) {
    return [
      '## Enabled CLIs in this AIDE',
      '',
      'No headless CLIs are currently enabled in AIDE Settings. Ask the user to enable at least one CLI in AIDE Settings before writing or running pipelines or plans.'
    ].join('\n')
  }
  return [
    '## Enabled CLIs in this AIDE',
    '',
    'Use ONLY the headless CLIs enabled in this AIDE instance (listed below). Any other CLI id in examples below is a placeholder — always substitute from this list; disabled CLIs are rejected by validation and execution:',
    ...clis.map((c) => `- \`${c.id}\` (${c.name})`)
  ].join('\n')
}

function ok(text: string): ToolResult {
  return { text }
}

/** Data as compact JSON. */
function data(value: unknown): ToolResult {
  return { text: JSON.stringify(value) }
}

function fail(text: string): ToolResult {
  return { text, isError: true }
}

const OBJECT = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> =>
  ({ type: 'object', properties, required, additionalProperties: false })

const RUN_ID = { type: 'string', description: 'Run id; defaults to the active run.' }

/** Under the 1-hour prompt-cache lifetime of the waiting agent: a timeout is a cheap read that keeps its cache warm. */
const DEFAULT_WAIT_SEC = 3000
const MAX_WAIT_SEC = 3000

export type WaitPayload =
  | PipelineEvent
  | { type: 'user_input'; since: number; summary: string }
  | { type: 'timeout'; since: number; state: string | null; action: 'wait_again'; summary: string }
  | { type: 'short_cache'; since: number; action: 'stop_waiting'; summary: string }

type WaitResult = PipelineEvent | { type: 'user_input'; since: number; summary: string } | null

/**
 * Next significant event after `since` that a wait scoped to `runId` covers.
 * Returns early when the user submits input in the calling agent's terminal
 * tab, so a blocked orchestrator does not hold the user's message until the
 * next event. Ends at once when the call is cancelled or its connection closes:
 * an abandoned wait must not keep counting as an observer.
 */
function waitForEvent(context: ToolContext, runId: string | null, since: number, timeoutSec: number): Promise<WaitResult> {
  const { projectPath, tabId, signal, onEventHandedOut } = context
  const ended = (reason: unknown): void => { logEvent('pipeline-wait-ended', { projectPath, runId, tabId, via: 'mcp', reason: String(reason) }) }
  if (signal?.aborted) { ended(signal.reason); return Promise.resolve(null) }
  const covers = (event: PipelineEvent): boolean => inWaitScope(runId, event) && isSignificant(event)
  const pending = pipelineEvents.since(projectPath, null, since).find(covers)
  if (pending) {
    pipelineEvents.handOut(projectPath, pending.id)
    onEventHandedOut?.(pending)
    return Promise.resolve(pending)
  }
  return new Promise((resolve) => {
    const finish = (result: WaitResult): void => { clearTimeout(timer); unsubscribe(); orchestrators.off('input', onInput); signal?.removeEventListener('abort', onAbort); resolve(result) }
    const unsubscribe = pipelineEvents.subscribe(projectPath, {
      covers,
      deliver: (event) => {
        if (signal?.aborted) return false
        onEventHandedOut?.(event)
        finish(event)
        return true
      }
    })
    const onInput = (inputTab: string): void => { if (tabId && inputTab === tabId) finish({ type: 'user_input', since, summary: 'The user sent you a message; it follows this result. Wait again afterwards with the same since.' }) }
    orchestrators.on('input', onInput)
    const onAbort = (): void => { ended(signal?.reason); finish(null) }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(null), timeoutSec * 1000)
  })
}

const lastProjectEventId = (projectPath: string): number => pipelineEvents.since(projectPath, null, 0).at(-1)?.id ?? 0

const WAIT_ARG = { type: 'number', description: `Then block up to this many seconds (max ${MAX_WAIT_SEC}) and return the run's next event, as pipeline_wait does.` }

function waitSeconds(value: unknown, fallback: number): number {
  return Math.min(Math.max(Number(value ?? fallback) || fallback, 1), MAX_WAIT_SEC)
}

export const SHORT_CACHE_TEXT = 'Your prompt cache lives only 5 minutes now, so waiting keeps nothing warm and every wake-up rewrites your context. Stop waiting and end your turn: AIDE types each event into your terminal as a message.'

/** Structured flat payload for a wait that ended (event, user_input, timeout, or short_cache). */
function toWaitPayload(result: WaitResult, since: number, env: ToolEnvironment, projectPath: string, tabId: string | null): WaitPayload {
  if (result) return result
  if (env.cacheTtl?.(projectPath, tabId) === '5m') {
    return { type: 'short_cache', since, action: 'stop_waiting', summary: SHORT_CACHE_TEXT }
  }
  const state = env.plans?.tickLine(projectPath) ?? null
  const summary = `${state ? `${state}. ` : ''}No event: all is in order and nothing needs checking. Wait again with the same since.`
  return { type: 'timeout', since, state, action: 'wait_again', summary }
}

async function waitPayload(context: ToolContext, runId: string | null, since: number, timeoutSec: number, currentEnv: ToolEnvironment): Promise<WaitPayload> {
  const result = await waitForEvent(context, runId, since, timeoutSec)
  return toWaitPayload(result, since, currentEnv, context.projectPath, context.tabId)
}

function formatMemorySummaryLine(summary: MemorySummary): string | null {
  const parts: string[] = []
  if (summary.pendingCandidates > 0) {
    parts.push(`${summary.pendingCandidates} pending ${summary.pendingCandidates === 1 ? 'candidate' : 'candidates'}`)
  }
  if (summary.openNotes > 0) {
    parts.push(`${summary.openNotes} open ${summary.openNotes === 1 ? 'note' : 'notes'}`)
  }
  if (summary.staleLessons > 0) {
    parts.push(`${summary.staleLessons} stale ${summary.staleLessons === 1 ? 'lesson' : 'lessons'}`)
  }
  if (parts.length === 0) return null
  return `Pipeline memory: ${parts.join(', ')} (memory_proposals / memory_list).`
}

export function buildPipelineTools(env: () => ToolEnvironment): ToolDefinition[] {
  const features = env().features ?? ALL_FEATURES_ON
  const tools: ToolDefinition[] = [
    {
      name: 'pipeline_hello',
      description: 'Start here for pipeline orchestration. Confirms the connection to AIDE and returns the Strategist rules, enabled CLIs, project git setup, and how to receive pipeline events.',
      inputSchema: OBJECT({}),
      handler: async (_args, context) => {
        const { aideVersion, launcherPath, manager: pipelines, memory, features = ALL_FEATURES_ON } = env()
        orchestrators.hello({ projectPath: context.projectPath, connectionId: context.connectionId, tabId: context.tabId, client: context.clientInfo })
        // The project's git mode in one line (docs/pipeline-git-modes-spec.md §7); pipeline_validate lists the problems of an invalid config.
        const git = pipelines ? (await pipelines.projectCheck(context.projectPath)).git : null
        const clis = env().enabledClis?.()
        const cliLine = clis ? `Enabled headless CLIs: ${clis.length ? clis.map((c) => `${c.id} (${c.name})`).join(', ') : 'none (enable a CLI in AIDE Settings)'}.` : null
        const memoryLine = features.pipelines && memory ? formatMemorySummaryLine(await memory.cachedSummary(context.projectPath)) : null
        const text = [
          `Connected to AIDE ${aideVersion} for project ${context.projectPath}.`,
          ...(git ? [`Project ${git}${git === 'git: invalid config' ? ' (pipeline_validate lists the problems)' : ''}.`] : []),
          ...(cliLine ? [cliLine] : []),
          ...(memoryLine ? [memoryLine] : []),
          '',
          ...(features.plans ? ORCHESTRATOR_RULES : ORCHESTRATOR_RULES_WITHOUT_PLANS),
          '',
          eventDeliveryText(launcherPath, features.plans)
        ].join('\n')
        return ok(text)
      }
    }
  ]

  const manager = (): PipelineManager => {
    const m = env().manager
    if (!m) throw new Error('The pipeline engine is not available in this AIDE instance.')
    return m
  }

  tools.push(
    {
      name: 'pipeline_list',
      description: 'List the pipeline machines of this project: id, description (when to use it), params, and whether each one is valid.',
      inputSchema: OBJECT({}),
      handler: (_args, { projectPath }) => {
        const { machines, errors } = manager().listMachines(projectPath)
        const list = machines.map((m) => {
          const entry = manager().machineEntry(projectPath, m.id)
          const outdated = entry ? outdatedMachine(entry.machine) : null
          return { id: m.id, name: m.name, description: m.description, params: m.params ?? {}, source: m.source, valid: m.validation.errors.length === 0, errors: m.validation.errors, ...(outdated ? { outdated: `written for engine ${outdated.declared ?? '(not declared)'}, AIDE runs ${ENGINE_VERSION}` } : {}) }
        })
        return data(errors.length ? { machines: list, unreadableFiles: errors } : { machines: list })
      }
    },
    {
      name: 'pipeline_validate',
      description: 'Validate machine files (all, or one by id): step tree, ids, references, role files, loop bounds and targets, sessions. Also checks the project: its git setup (the "git" setting of aide/config.json). Fix every error before starting a run.',
      inputSchema: OBJECT({ machineId: { type: 'string' } }),
      handler: async (args, { projectPath }) => {
        const { machines, errors } = manager().listMachines(projectPath)
        const targeted = typeof args.machineId === 'string'
        const selected = targeted ? machines.filter((m) => m.id === args.machineId) : machines
        if (targeted && selected.length === 0) return fail(`Unknown machine "${args.machineId}".`)
        const project = await manager().projectCheck(projectPath)
        const unreadableFiles = targeted ? [] : errors
        const validatedMachines = selected.map((m) => ({ id: m.id, file: m.file, errors: m.validation.errors, warnings: m.validation.warnings }))
        const valid = validatedMachines.every((m) => m.errors.length === 0) && unreadableFiles.length === 0 && project.errors.length === 0
        return data({ valid, project, machines: validatedMachines, unreadableFiles })
      }
    },
    {
      name: 'pipeline_start',
      description: features.plans
        ? 'Start a run of a machine with params: one concrete task, with or without a plan. Only one run per project can be active. Without planTask the run touches no plan. With planTask, the last commit marks that task done and adds the review findings to the plan\'s follow-ups. A machine written for an older pipeline engine is refused with the list of what changed since; review it with the user (or pass acceptOutdated: true to run it unchanged). With wait, blocks until the run\'s first event that needs you (usually its end) and returns it.'
        : 'Start a run of a machine with params: one concrete task. Only one run per project can be active. A machine written for an older pipeline engine is refused with the list of what changed since; review it with the user (or pass acceptOutdated: true to run it unchanged). With wait, blocks until the run\'s first event that needs you (usually its end) and returns it.',
      inputSchema: OBJECT({
        machine: { type: 'string', description: 'Machine id from pipeline_list.' },
        params: { type: 'object', description: 'Values for the machine params.' },
        ...(features.plans ? { planTask: OBJECT({ plan: { type: 'string' }, task: { type: 'string' } }, ['plan', 'task']) } : {}),
        acceptOutdated: { type: 'boolean', description: 'Run a machine written for an older engine without reviewing it.' },
        wait: WAIT_ARG
      }, ['machine']),
      handler: async (args, context) => {
        const { projectPath } = context
        try {
          const currentFeatures = env().features ?? ALL_FEATURES_ON
          if (args.planTask !== undefined && !currentFeatures.plans) {
            return fail(`${featureOffText('plans')} "planTask" cannot be used.`)
          }
          const link = args.planTask as { plan?: unknown; task?: unknown } | undefined
          const planTask = link && typeof link.plan === 'string' && typeof link.task === 'string' ? { plan: link.plan, task: link.task } : undefined
          // Taken before the start, so a plan_attention raised earlier is not this run's next event, and the run's first event is not missed.
          const since = lastProjectEventId(projectPath)
          const { runId, warnings } = await manager().start(projectPath, String(args.machine), (args.params as Record<string, unknown>) ?? {}, { acceptOutdated: args.acceptOutdated === true, planTask })
          if (args.wait !== undefined) {
            const event = await waitPayload(context, runId, since, waitSeconds(args.wait, DEFAULT_WAIT_SEC), env())
            return data({ runId, since, ...(warnings.length ? { warnings } : {}), event })
          }
          return data({ runId, since, ...(warnings.length ? { warnings } : {}) })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      }
    },
    {
      name: 'pipeline_status',
      description: 'Status of the active run (or a given run): current step, loop iterations, visits per step, pending escalation, the last few events, and optionally recent project runs (defaults to 5 recent runs when inactive; pass recentLimit 0..20 to list up to 20 recent runs even when a run is active or a runId is specified).',
      inputSchema: OBJECT({
        runId: RUN_ID,
        recentLimit: {
          type: 'integer',
          minimum: 0,
          maximum: 20,
          description: 'Number of recent project runs to include (0..20). Defaults to 5 when no run is active; pass > 0 to also include recentRuns when querying an active or specific run.'
        }
      }),
      handler: (args, { projectPath }) => {
        if (args.runId !== undefined && (typeof args.runId !== 'string' || !args.runId.trim())) {
          return fail('"runId" must be a non-empty string.')
        }
        let explicitRecentLimit: number | undefined
        if (args.recentLimit !== undefined) {
          if (typeof args.recentLimit !== 'number' || !Number.isInteger(args.recentLimit) || args.recentLimit < 0 || args.recentLimit > 20) {
            return fail('"recentLimit" must be an integer between 0 and 20.')
          }
          explicitRecentLimit = args.recentLimit
        }
        const m = manager()
        const run = m.activeRun(projectPath)
        const runId = typeof args.runId === 'string' ? args.runId : run?.runId
        if (!runId) {
          const limit = explicitRecentLimit ?? 5
          return data({ active: false, recentRuns: limit > 0 ? m.runs(projectPath).slice(0, limit) : [] })
        }
        const recentRunsField = () => explicitRecentLimit !== undefined && explicitRecentLimit > 0
          ? { recentRuns: m.runs(projectPath).slice(0, explicitRecentLimit) }
          : {}
        if (run && run.runId === runId) {
          const recent = pipelineEvents.since(projectPath, runId, 0).slice(-5).map((e) => ({ id: e.id, type: e.type, summary: e.data.summary }))
          return data({ ...run.describe(), recentEvents: recent, ...recentRunsField() })
        }
        const state = m.runState(projectPath, runId)
        return state
          ? data({ runId, machine: state.machineId, status: state.status, result: state.result, startedAt: state.startedAt, finishedAt: state.finishedAt, ...recentRunsField() })
          : fail(`Unknown run ${runId}.`)
      }
    },
    {
      name: 'pipeline_wait',
      description: `Block until the next event that needs you (escalation, pause, stop, end of a run, a plan asking for you), the user typing in your terminal (type "user_input"), a timeout (type "timeout"), or a 5-minute cache notice (type "short_cache"). Returns flat JSON. The cheapest way to wait: the event is the result of this call. Without runId it covers the whole project: use that while a plan's autopilot is on.`,
      inputSchema: OBJECT({ runId: { type: 'string', description: 'Only this run, and a plan asking for you (plan_attention reaches every wait); the whole project when absent.' }, since: { type: 'number', description: 'Last event id you have seen.' }, timeoutSec: { type: 'number', description: `Default ${DEFAULT_WAIT_SEC}, max ${MAX_WAIT_SEC}. Pass less if your client cuts tool calls earlier.` } }),
      handler: async (args, context) => {
        const since = Number(args.since ?? 0) || 0
        const payload = await waitPayload(context, typeof args.runId === 'string' ? args.runId : null, since, waitSeconds(args.timeoutSec, DEFAULT_WAIT_SEC), env())
        return data(payload)
      }
    },
    {
      name: 'pipeline_answer',
      description: 'Answer a pending escalation. action: continue (go on after the step; approve a gate; leave an exhausted loop as if it passed), reject (reject a gate: repeats its loop; outside loops the run holds at the gate — pipeline_resume asks again), retry (run the step again — after an engine failure it continues the failed session; for an exhausted loop: one more iteration), stop (end the run for good; it cannot be resumed). To hold the run without deciding, do not answer: a run waiting on an escalation does nothing and survives AIDE restarts. Your text is shown to every later agent of the run.',
      inputSchema: OBJECT({ escalationId: { type: 'string' }, action: { type: 'string', enum: ['continue', 'retry', 'reject', 'stop'] }, text: { type: 'string', description: 'Your answer; shown to the later agents of the run.' }, params: { type: 'object', description: 'Change machine params for the rest of the run, e.g. {"stageId": "S5.7a"} after approving a split. Validated against the machine params; later templates, inputs and conditions use the new values.' }, runId: RUN_ID, wait: WAIT_ARG }, ['escalationId', 'action']),
      handler: async (args, context) => {
        const { projectPath } = context
        try {
          if (args.runId !== undefined && (typeof args.runId !== 'string' || !args.runId.trim())) {
            return fail('"runId" must be a non-empty string.')
          }
          const m = manager()
          const explicitRunId = typeof args.runId === 'string' ? args.runId : undefined
          const since = lastProjectEventId(projectPath)
          const beforeRunId = explicitRunId ?? m.activeRun?.(projectPath)?.runId ?? null
          await m.answer(projectPath, String(args.escalationId), { action: args.action as 'continue' | 'retry' | 'reject' | 'stop', text: String(args.text ?? ''), by: 'strategist', ...(args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? { params: args.params as Record<string, unknown> } : {}) }, explicitRunId)
          const runId = beforeRunId ?? m.activeRun?.(projectPath)?.runId ?? null
          if (args.wait !== undefined) {
            const event = await waitPayload(context, runId, since, waitSeconds(args.wait, DEFAULT_WAIT_SEC), env())
            return data({ ok: true, runId, since, event })
          }
          return data({ ok: true, runId, since })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      }
    },
    {
      name: 'pipeline_stop',
      description: 'pause: finish the current step, then hold. stop: interrupt the current step now (resumable; the step continues its session on resume). abandon: end a stopped/paused/waiting run for good; the result lists the uncommitted files left in the working tree.',
      inputSchema: OBJECT({ mode: { type: 'string', enum: ['pause', 'stop', 'abandon'] }, reason: { type: 'string' }, runId: RUN_ID }, ['mode']),
      handler: async (args, { projectPath }) => {
        const mode = args.mode
        if (mode !== 'pause' && mode !== 'stop' && mode !== 'abandon') {
          return fail('"mode" must be one of "pause", "stop", or "abandon".')
        }
        const runId = typeof args.runId === 'string' ? args.runId : undefined
        try {
          if (mode === 'pause') {
            manager().pause(projectPath, runId)
            return data({ ok: true, mode })
          }
          if (mode === 'stop') {
            await manager().stop(projectPath, runId)
            return data({ ok: true, mode })
          }
          const left = await manager().abandon(projectPath, String(args.reason ?? 'abandoned by the Strategist'), runId)
          return data({ ok: true, mode, uncommitted: left, clean: left.length === 0 })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      }
    },
    {
      name: 'pipeline_amend',
      description: 'Add an instruction to the active run — a new requirement or a ruling while a step works. A running agent step is interrupted and continues at once in its own session with the instruction (its work so far is kept); every later step of the run sees it in its context. When no agent step is running, the instruction is only recorded for the later steps. Cheaper than stop, abandon and restart.',
      inputSchema: OBJECT({ text: { type: 'string', description: 'The instruction, written for the step agents.' }, runId: RUN_ID }, ['text']),
      handler: async (args, { projectPath }) => {
        try {
          const outcome = await manager().amend(projectPath, String(args.text ?? ''), 'strategist', typeof args.runId === 'string' ? args.runId : undefined)
          return data({ ok: true, outcome })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      }
    },
    {
      name: 'pipeline_reload',
      description: 'Make the active run use its edited machine file (a timeout, a task text, a model) for the steps still to come. The run must be paused, stopped or waiting on an escalation; the steps and loops it is in must still exist. Role files need no reload: every visit reads them afresh.',
      inputSchema: OBJECT({ runId: RUN_ID }),
      handler: (args, { projectPath }) => {
        try {
          const problems = manager().reload(projectPath, typeof args.runId === 'string' ? args.runId : undefined)
          return problems.length ? { text: JSON.stringify({ error: 'Not reloaded', problems }), isError: true } : data({ ok: true })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      }
    },
    {
      name: 'pipeline_resume',
      description: 'Continue a paused or stopped run from where it stopped. With wait, then blocks until its next event that needs you.',
      inputSchema: OBJECT({ runId: RUN_ID, wait: WAIT_ARG }),
      handler: async (args, context) => {
        const { projectPath } = context
        try {
          if (args.runId !== undefined && (typeof args.runId !== 'string' || !args.runId.trim())) {
            return fail('"runId" must be a non-empty string.')
          }
          const m = manager()
          const explicitRunId = typeof args.runId === 'string' ? args.runId : undefined
          const since = lastProjectEventId(projectPath)
          const beforeRunId = explicitRunId ?? m.activeRun?.(projectPath)?.runId ?? null
          m.resume(projectPath, explicitRunId)
          const runId = beforeRunId ?? m.activeRun?.(projectPath)?.runId ?? null
          if (args.wait !== undefined) {
            const event = await waitPayload(context, runId, since, waitSeconds(args.wait, DEFAULT_WAIT_SEC), env())
            return data({ ok: true, runId, since, event })
          }
          return data({ ok: true, runId, since })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      }
    },
    {
      name: 'pipeline_report',
      description: 'Report of a run (defaults to the active run, or the latest run when none is active): result, commits, visits per step, loop iterations, agent summaries, non-blocking findings (first 20), pipeline issues the agents reported, instructions added, decisions taken, cost. detail: true returns the sanitized full report (params stripped), paged and spilled when larger than maxChars.',
      inputSchema: OBJECT({
        runId: { type: 'string', description: 'Run id; defaults to the active run, or the latest run when none is active.' },
        detail: { type: 'boolean', description: 'Return the sanitized full report (params stripped), paged/spilled if larger than maxChars.' },
        offset: { type: 'number', description: 'Character offset into the full report JSON when detail is true (non-negative integer, default 0).' },
        maxChars: { type: 'number', description: 'Maximum characters to return for detail: true (integer 200..50000, default 32000).' }
      }),
      handler: (args, { projectPath }) => {
        if (args.runId !== undefined && (typeof args.runId !== 'string' || !args.runId.trim())) {
          return fail('"runId" must be a non-empty string.')
        }
        const paging = validatePagination(
          { offset: args.offset, maxChars: args.maxChars },
          { defaultMaxChars: 32_000, minMaxChars: 200, maxMaxChars: 50_000 }
        )
        if (!paging.ok) return fail(paging.error)

        const m = manager()
        const runId = typeof args.runId === 'string'
          ? args.runId.trim()
          : (m.activeRun(projectPath)?.runId ?? m.runs(projectPath)[0]?.runId)
        if (!runId) return fail('No runs found.')

        const report = m.report(projectPath, runId)
        if (!report) return fail(`No report for run ${runId}.`)
        if (args.detail !== true) return data(compactReport(report))

        const { params: _params, ...full } = report
        const serialized = JSON.stringify(full)
        if (serialized.length <= paging.maxChars && (paging.offset === undefined || paging.offset === 0)) {
          return data(full)
        }
        const paged = pageText(serialized, {
          offset: paging.offset ?? 0,
          maxChars: paging.maxChars,
          keep: 'head',
          minMaxChars: 200,
          maxMaxChars: 50_000
        })
        const spill = SpillStore.forProject(projectPath).writeJson('pipeline-report', full)
        return data({
          runId: report.runId,
          machine: report.machine.id,
          result: report.result,
          reportText: paged.text,
          truncated: paged.truncated,
          totalChars: paged.totalChars,
          offset: paged.offset,
          nextOffset: paged.nextOffset,
          ...(spill.path ? { path: spill.path } : { persistError: spill.persistError })
        })
      }
    },
    {
      name: 'pipeline_output',
      description: 'Output of one step visit when you need details for a decision: an agent\'s JSON answer, a check\'s exit code and log tail, a commit result, a gate answer. Defaults to the step\'s last visit of the active run.',
      inputSchema: OBJECT({
        step: { type: 'string' },
        visit: { type: 'number' },
        runId: RUN_ID,
        offset: { type: 'number', description: 'Character offset to start from (non-negative integer). Omit for check logs to read the tail.' },
        maxChars: { type: 'number', description: 'Maximum characters to return (integer 200..50000, default 4000).' }
      }, ['step']),
      handler: (args, { projectPath }) => {
        if (typeof args.step !== 'string' || !args.step.trim()) {
          return fail('"step" must be a non-empty string.')
        }
        if (args.visit !== undefined && (typeof args.visit !== 'number' || !Number.isInteger(args.visit) || args.visit < 1)) {
          return fail('"visit" must be a positive integer.')
        }
        const paging = validatePagination(
          { offset: args.offset, maxChars: args.maxChars },
          { defaultMaxChars: 4000, minMaxChars: 200, maxMaxChars: 50_000 }
        )
        if (!paging.ok) return fail(paging.error)

        const m = manager()
        const found = m.output(
          projectPath,
          args.step,
          args.visit as number | undefined,
          typeof args.runId === 'string' ? args.runId : undefined
        )
        if (!found) {
          return fail(`No output for step "${args.step}"${args.visit !== undefined ? ` visit ${String(args.visit)}` : ''}.`)
        }

        if (found.stepType === 'check' || typeof found.output === 'string') {
          let rawText: string
          let exitCode: unknown
          if (typeof found.output === 'string') {
            rawText = found.output
          } else {
            const outObj = found.output && typeof found.output === 'object' ? found.output as Record<string, unknown> : null
            if (outObj && 'exitCode' in outObj) exitCode = outObj.exitCode
            const fullLog = typeof m.checkLog === 'function' ? m.checkLog(projectPath, found.runId, found.step, found.visit) : ''
            const storedOutput = outObj && typeof outObj.output === 'string' ? outObj.output : null
            const storedLog = outObj && typeof outObj.log === 'string' ? outObj.log : null
            if (fullLog) {
              const timeoutMarker = storedOutput?.match(/\n\(timed out after [^)]+\)$/)?.[0]
              rawText = timeoutMarker && !fullLog.includes(timeoutMarker) ? fullLog + timeoutMarker : fullLog
            } else if (storedOutput !== null) {
              rawText = storedOutput
            } else if (storedLog !== null) {
              rawText = storedLog
            } else {
              rawText = JSON.stringify(found.output ?? null)
            }
          }
          const paged = pageText(rawText, {
            offset: paging.offset,
            maxChars: paging.maxChars,
            keep: found.stepType === 'check' ? 'tail' : 'head',
            minMaxChars: 200,
            maxMaxChars: 50_000
          })
          return data({
            runId: found.runId,
            step: found.step,
            visit: found.visit,
            stepType: found.stepType,
            ...(exitCode !== undefined ? { exitCode } : {}),
            output: paged.text,
            truncated: paged.truncated,
            totalChars: paged.totalChars,
            offset: paged.offset,
            nextOffset: paged.nextOffset,
            ...(paged.truncated && found.artifactPath ? { path: found.artifactPath } : {})
          })
        }

        const serialized = JSON.stringify(found.output ?? null)
        if (serialized.length <= paging.maxChars && (paging.offset === undefined || paging.offset === 0)) {
          return data({
            runId: found.runId,
            step: found.step,
            visit: found.visit,
            stepType: found.stepType,
            output: found.output,
            truncated: false,
            totalChars: serialized.length
          })
        }

        const paged = pageText(serialized, {
          offset: paging.offset ?? 0,
          maxChars: paging.maxChars,
          keep: 'head',
          minMaxChars: 200,
          maxMaxChars: 50_000
        })
        return data({
          runId: found.runId,
          step: found.step,
          visit: found.visit,
          stepType: found.stepType,
          outputText: paged.text,
          truncated: paged.truncated,
          totalChars: paged.totalChars,
          offset: paged.offset,
          nextOffset: paged.nextOffset,
          ...(found.artifactPath ? { path: found.artifactPath } : {})
        })
      }
    },
    {
      name: 'pipeline_schema',
      description: 'JSON Schema of a machine file (aide/pipelines/*.json), for authoring machines.',
      inputSchema: OBJECT({}),
      handler: () => {
        const clis = env().enabledClis?.()
        return data(machineFileSchema(clis?.map((c) => c.id)))
      }
    },
    (() => {
      const enabledTopics = (f: FeatureSet): string[] => [
        'aide',
        ...(f.pipelines ? ['pipeline'] : []),
        ...(f.plans ? ['plan'] : []),
        'toolbar',
        'viewer'
      ]
      const listedTopics = enabledTopics(features)
      const keywordParts = [
        'AIDE docs (UI, settings, shortcuts, remote access, troubleshooting)',
        ...(features.plans ? ['plans (plan format, tasks, Orchestrator prompt, autopilot)'] : []),
        ...(features.pipelines ? ['pipeline authoring (step tree, loops, contracts, role files)'] : []),
        'toolbar buttons (aide/toolbar.json)',
        'viewer HTML/image marks (view_show range, marks, sandbox)'
      ]
      return {
        name: 'aide_guide',
        description: `Read AIDE reference guides by topic (default "aide"): ${keywordParts.join(', ')}.`,
        inputSchema: OBJECT({
          topic: {
            type: 'string',
            enum: listedTopics,
            description: `Guide topic (default "aide"): ${listedTopics.join(', ')}.`
          }
        }),
        handler: (args) => {
          const current = env()
          const currentFeatures = current.features ?? ALL_FEATURES_ON
          const activeTopics = enabledTopics(currentFeatures)
          if (args.topic !== undefined && typeof args.topic !== 'string') {
            return fail(`"topic" must be a string. Available topics: ${activeTopics.join(', ')}.`)
          }
          const topic = args.topic === undefined ? 'aide' : args.topic
          if (topic === 'aide') {
            const version = current.aideVersion
            const localTopics = [
              ...(currentFeatures.pipelines ? ['- `pipeline` — authoring pipeline machines, role files, enabled CLIs, and engine version history'] : []),
              ...(currentFeatures.plans ? ['- `plan` — writing plans, tasks, Orchestrator prompts, autopilot, and enabled CLIs'] : []),
              '- `toolbar` — configuring toolbar buttons in `aide/toolbar.json` and personal `toolbar.json`',
              '- `viewer` — `view_show` range bounds, image mark schemas/coordinates, and HTML sandbox messaging'
            ]
            return ok([
              `AIDE v${version} is open-source: https://github.com/Allexin/AIDE`,
              '',
              'When the user asks how to use AIDE, where a feature or setting lives, what shortcuts exist, or how something works internally, inspect the actual docs and source on GitHub instead of guessing:',
              '- Repository: https://github.com/Allexin/AIDE',
              `- Raw files (main / release tag v${version}): https://raw.githubusercontent.com/Allexin/AIDE/main/<path> (or replace \`main\` with \`v${version}\`)`,
              '- File tree API: https://api.github.com/repos/Allexin/AIDE/git/trees/main?recursive=1',
              '',
              'Where to look first:',
              '- `README.md` — user-facing overview of AIDE features and UI',
              '- `docs/development.md` — architecture, project structure, build commands, and doc links',
              '- `docs/` — feature specs (remote access, self-update, file viewer, crash diagnostics, etc.)',
              '- `src/main/` and `src/renderer/src/` — exact implementation, shortcuts, settings, and UI',
              '',
              'Bundled local `aide_guide(topic)` references (no network needed):',
              ...localTopics
            ].join('\n'))
          }
          if (topic === 'pipeline') {
            if (!currentFeatures.pipelines) return fail(featureOffText('pipelines'))
            const guide = current.authoringGuide?.()
            if (!guide) return fail('The authoring guide is not available.')
            const clis = current.enabledClis?.()
            const header = clis ? `${enabledClisSection(clis)}\n\n` : ''
            return ok(`${header}${guide}\n\n${engineVersionsText()}`)
          }
          if (topic === 'plan') {
            if (!currentFeatures.plans) return fail(featureOffText('plans'))
            const guide = current.planGuide?.()
            if (!guide) return fail('The plan guide is not available.')
            const clis = current.enabledClis?.()
            const header = clis ? `${enabledClisSection(clis)}\n\n` : ''
            return ok(`${header}${guide}`)
          }
          if (topic === 'toolbar') {
            const guide = current.toolbarGuide?.()
            return guide ? ok(guide) : fail('The toolbar guide is not available.')
          }
          if (topic === 'viewer') {
            const guide = current.viewerGuide?.()
            return guide ? ok(guide) : fail('The viewer guide is not available.')
          }
          return fail(`Unknown guide topic "${topic}". Available topics: ${activeTopics.join(', ')}.`)
        }
      }
    })(),
    {
      name: CODEX_SESSION_CONTEXT_TOOL,
      description: 'Return full feature-aware AIDE discovery guidance formatted for the Codex SessionStart hook.',
      inputSchema: OBJECT({}),
      hidden: true,
      handler: () => {
        const current = env()
        return ok(codexSessionStartHookOutput(
          current.workInstruction?.() ?? AIDE_WORK_INSTRUCTION,
          current.features ?? ALL_FEATURES_ON
        ))
      }
    },
    {
      name: 'pipeline_smoke',
      description: 'Smoke-test a machine on this computer: every check command runs once, every CLI is found; with pingAgents, every agent CLI answers a trivial headless prompt (costs a little).',
      inputSchema: OBJECT({ machineId: { type: 'string' }, pingAgents: { type: 'boolean' } }, ['machineId']),
      handler: async (args, context) => {
        const smoke = env().smoke
        if (!smoke) return fail('Smoke testing is not available.')
        if (typeof args.machineId !== 'string' || !args.machineId.trim()) return fail('"machineId" must be a non-empty string.')
        const result = await smoke(context.projectPath, args.machineId, args.pingAgents === true, { signal: context.signal })
        return { text: JSON.stringify(result), ...(result.ok ? {} : { isError: true }) }
      }
    },
    ...buildPlanTools(() => ({
      plans: env().plans,
      memory: env().memory,
      pipelinesEnabled: (env().features ?? ALL_FEATURES_ON).pipelines,
      lastEvent: lastProjectEventId,
      waitAfter: async (context, since, seconds) => {
        return waitPayload(context, null, since, waitSeconds(seconds, DEFAULT_WAIT_SEC), env())
      }
    })),
    ...buildMemoryTools(() => ({ memory: env().memory })),
    ...buildViewTools(() => ({ show: env().viewShow })),
    ...buildWebViewTools(() => env().webView ?? {}),
    ...buildFileTreeTools(() => env().fileTree ?? {}),
    ...buildAgentTools(() => env().agents ?? {}),
    ...buildSubagentTools(() => env().subagents),
    ...buildAppTools(() => env().apps ?? {}),
    ...buildModelTools(() => env().models)
  )
  // Feature switches: the tools of a feature that is off are not offered, and plan_run says
  // up front that it cannot run while pipelines are off.
  return tools
    .filter((tool) => { const feature = toolFeature(tool.name); return feature === null || features[feature] })
    .map((tool) => tool.name === 'plan_run' && !features.pipelines ? { ...tool, description: `${PLAN_RUN_OFF_TEXT} ${tool.description}`, handler: () => fail(PLAN_RUN_OFF_TEXT) } : tool)
}
