# AIDE MCP Tools Redesign Specification

Status: in-progress (Slices 1–3 implemented; Slice 4 planned as rolling-horizon milestone).
Companion docs: `docs/plan-mode-spec.md`, `docs/pipeline-orchestration-plan.md`, `docs/aide-mcp-launch.md`.

## 1. Goals

Redesign AIDE's MCP tool surface for **LLM agents** as the primary consumer:
1. **Eliminate silent data loss and context blowups:** persist full oversized outputs safely under `.aide/users/<user>/mcp-spill/` (or subagent `runDir`) with bounded inline previews, pagination, global response budgets, and deterministic cleanup.
2. **Fix concrete safety, validation, and adapter bugs:** enforce strict argument validation on destructive tools (`pipeline_stop`), enforce path containment in `RunStore`, select `pipeline_output` log-tail mode by step type rather than JSON key sniffing, make `pipeline_smoke` fail-closed/abortable/bounded, and fix headless Antigravity empty-response handling.
3. **Agent-first JSON contracts & observability:** pure single-object JSON outputs (no `"Prose\n{JSON}"` hybrids), consistent `isError` semantics, flat JSON `pipeline_wait` responses, `since` cursors on every action, live subagent pulse (`elapsedSec`, redacted `latestActivity`, `stillRunning`), and lightweight cached memory counters.
4. **Leaner, clearer tool surface (no legacy aliases):**
   - Remove `plan_approve`; `plan_create` creates plans directly in `approved` state with optional `activate?: boolean`.
   - Merge prose guides (`aide`, `pipeline`, `plan`, `toolbar`, `viewer`) into `aide_guide(topic)` while keeping `pipeline_schema` and `pipeline_validate` separate; trim bloated `view_show` and `pipeline_hello` descriptions.
   - Merge `pipeline_runs` into `pipeline_status`.
   - Rename headless subagent tools `agent_spawn`/`agent_status`/`agent_wait`/`agent_message`/`agent_resume`/`agent_stop` → `subagent_*` (keeping `agent_list`/`agent_send` for interactive tabs), updating `toolFeature()`, discovery cues, UI strings, docs, and tests directly without legacy aliases.

## 2. Non-Goals

- Do **not** change pipeline machine JSON format or bump `ENGINE_VERSION`.
- Do **not** alter `compactReport` in ways that degrade or break Orchestrator prompt budgets/behavior (any MCP-only projection stays separate from the Orchestrator's `compactReport`, or uses explicit stored provenance).
- Do **not** break on-disk backwards compatibility for existing `aide/plans/*.json` (including legacy `state: "draft"` files), `aide/memory/lessons.json`, or historical run directories.
- Do **not** add hidden legacy MCP tool aliases for removed or renamed tools (clean break per user decision).
- Do **not** duplicate JSON into MCP `structuredContent` (keep text-only MCP results in `protocol.ts`).

---

## 3. Slice 1 — Safety Fixes, Shared Paging/Spill Helpers & Subagent Overhaul (Active)

### 3.1 Task 1 (`mcp-safety-and-helpers`): Safety Fixes, Spill/Paging Helpers & Adapter Bug Fix

1. **Shared paging & spill helper (`src/main/pipeline/mcp/spill.ts`):**
   - Provide reusable pure/IO helpers for MCP tools:
     - `pageText(text: string, options?: { offset?: number; maxChars?: number; keep?: 'head' | 'tail' })`:
       - Validates `offset` (non-negative integer, default `0`) and `maxChars` (positive integer within caller bounds).
       - Slices cleanly using JS UTF-16 code units with explicit `{ text, truncated, totalChars, offset, nextOffset: number | null }` (no invalid-JSON mid-string surprises; callers decide whether to return `text` or parsed object when `!truncated`).
       - When `keep === 'tail'` and `offset === undefined`, returns the last `maxChars` chars with exact `offset` = `Math.max(0, totalChars - maxChars)` and `nextOffset: null` so callers know where the tail starts.
     - `SpillStore` rooted at per-user `.aide/users/<user>/mcp-spill/` (via `getProjectUserPath(projectPath, 'mcp-spill')` — inside the project's dot-folder so sandboxed CLIs can read it, FS watcher ignores it, and pipeline commit steps never stage/commit it):
       - Writes immutable spill files (`<prefix>-<timestamp>-<uuid>.txt` / `.json`) with strict filename sanitization and path containment checks.
       - Automatic cleanup on write: prunes files older than TTL (default 24h) and enforces a total directory byte cap (default 20 MB, deleting oldest files first).
       - Never throws fatal errors if spill persistence fails when a caller supplies a fallback path: return `{ path: null, persistError: string }` so callers can still deliver inline previews plus an explicit `persistError`.
2. **Strict validation on `pipeline_stop` (`src/main/pipeline/mcp/tools.ts`):**
   - Explicitly check `args.mode === 'pause' || args.mode === 'stop' || args.mode === 'abandon'` before acting; return `fail('"mode" must be one of "pause", "stop", or "abandon".')` on missing or invalid `mode` (never fall through to `abandon`).
3. **Path containment in `RunStore` & visit validation in `PipelineManager.output()` (`src/main/pipeline/engine/runStore.ts`, `src/main/pipeline/manager.ts`):**
   - Add safe single-segment identifier validation (`assertSafeSegment` / resolved containment check under `this.runsRoot`) in `RunStore.dir(runId)` and all node/check/output/transcript path builders (`nodeRunDir`, `writeOutput`, `readOutput`, `appendCheckLog`, `checkLogPath`, `readCheckLog`, `readTranscript`, `readAgentInputs`, `readReport`, `load`). Invalid IDs (containing `/`, `\`, `..`, control chars, or escaping `runsRoot`) must throw or return `null`/`undefined` safely without touching external paths.
   - In `PipelineManager.output(projectPath, step, visit?, runId?)`:
     - Validate that `visit`, when provided, is a positive integer that actually exists in `state.history` for `step` (otherwise return `null`).
     - Resolve the step's actual `stepType` (`'check' | 'agent' | 'commit' | 'gate' | null`) from the active or stored machine definition (`walkSteps`) and return `{ runId: state.runId, step, visit: chosen, stepType, output, artifactPath }` (where `artifactPath` is the on-disk check log path or output JSON path if present on disk).
4. **Fix `pipeline_output` (`src/main/pipeline/mcp/tools.ts`):**
   - Add optional `offset?: number` (non-negative integer) alongside `maxChars?: number` (integer, default `4000`, min `200`, max `50_000`; reject non-integer or out-of-range pagination values with `fail(...)` instead of silently coercing garbage).
   - Select check-log tail mode strictly when `found.stepType === 'check'` (not by sniffing `.output` or `.log` properties on agent JSON objects!).
   - Return pure structured JSON:
     - When `found.stepType === 'check'` (or `output` is a string): `{ runId, step, visit, stepType, exitCode?, output: paged.text, truncated, totalChars, offset, nextOffset, ...(truncated && found.artifactPath ? { path: found.artifactPath } : {}) }` (defaulting to tail when `offset` is omitted for check logs).
     - When structured non-check output fits within `maxChars` and `offset === 0`: `{ runId, step, visit, stepType, output: found.output, truncated: false, totalChars }`.
     - When structured output exceeds `maxChars` (or `offset > 0`): page the serialized JSON string and return `{ runId, step, visit, stepType, outputText: paged.text, truncated: paged.truncated, totalChars: paged.totalChars, offset: paged.offset, nextOffset: paged.nextOffset, ...(found.artifactPath ? { path: found.artifactPath } : {}) }`.
5. **Fix `pipeline_smoke` (`src/main/pipeline/smoke.ts`, `src/main/pipeline/mcp/tools.ts`, `src/main/pipeline/index.ts`):**
   - Accept optional `signal?: AbortSignal` and `checkTimeoutMs?: number` (default 120,000 ms per check instead of 10 minutes; bounded stdout/stderr rolling tail buffer of at most 32 KB per check rather than unbounded concatenation).
   - Return structured result `{ machineId, ok: boolean, validation: { ok, errors }, clis: [...], checks: [{ id, command, status: 'passed' | 'failed' | 'skipped' | 'aborted', exitCode?, tail?, reason? }] }` (do NOT run shell checks or agent pings when machine validation failed — fail closed!).
   - Respect `signal`: abort/kill running check processes cleanly when cancelled.
   - In `pipeline_smoke` MCP handler (`tools.ts`): pass `context.signal`, return pure JSON, and set `isError: true` when `Unknown machine` or `ok === false`.
6. **Fix Antigravity headless empty-response bug (`src/main/pipeline/headless/antigravityHeadless.ts`):**
   - When `status === 'SUCCESS'` and `!options.outputSchema`, if `base.finalText` is null or empty/whitespace-only (`!base.finalText?.trim()`), do **not** report `ok: true` with empty output — return `{ ...base, ok: false, error: { code: 'no_output', message: 'Google Antigravity finished without producing a response (it may have hit a read-only tool permission restriction).' } }`.

### 3.2 Task 2 (`mcp-subagents-bounded-and-liveness`): Subagent Persistence, Paging, Global Budgets & Liveness

*(Note: tool names remain `agent_*` in Slice 1 and are renamed cleanly to `subagent_*` in Slice 4 so Slice 1 is strictly additive/safe before the surface migration.)*

1. **Per-attempt persistence & cleanup (`src/main/agents/subagents.ts`):**
   - Store `runDir?: string`, `attemptId?: string`, `resultPath?: string`, `resultPersistError?: string`, `fullResult?: string` (the untruncated text for the latest finished attempt, cleared on new turn) on `Subagent`.
   - When an attempt finishes (including when **stopped** — preserve partial `outcome.finalText` instead of discarding it!):
     - Persist full `outcome.finalText` to `join(agent.runDir, 'result.txt')` **before** notifying waiters / publishing completion.
     - If disk write fails, catch safely, set `agent.resultPersistError`, and still wake waiters with the inline preview.
   - Clean up per-agent run directories (`rmSync(agentRoot, { recursive: true, force: true })` best-effort) when an agent is evicted past `MAX_RETAINED_PER_TAB` and in `forgetTab(tabId)` (after stopping active runs).
2. **Bounded inline previews & pagination (`src/main/agents/subagents.ts`, `src/main/pipeline/mcp/subagentTools.ts`):**
   - In `agent_status(id, offset?, maxChars?)`:
     - Validate `offset` (integer >= 0, default `0`) and `maxChars` (integer 1..50,000, default `8000`). Reject invalid values with error.
     - Return paged result using `pageText`: `result`, plus when truncated (or paged with `offset > 0`): `truncated: true`, `totalChars`, `offset`, `nextOffset`, `resultPath` (and `resultPersistError` if disk write failed).
     - Expose `attemptId`, `elapsedSec` (`Math.max(0, Math.round(((agent.finishedAt ?? Date.now()) - agent.startedAt) / 1000))`), and `latestActivity` (when running).
   - **Redact shell command arguments** in `describeToolBlock()` (`subagents.ts`): for `view.kind === 'shell'`, expose only the executable/subcommand token(s) (e.g. `Run: npm test` or `Run: git status`, max 40 chars, stripping flags/values that could contain tokens/secrets), rather than raw full command lines.
3. **Global response budget, `missing`, and `stillRunning` in `agent_wait` (`src/main/agents/subagents.ts`, `src/main/pipeline/mcp/subagentTools.ts`):**
   - Never throw and abort the entire `agent_wait` if one requested `id` is unknown or evicted — collect unknown IDs into `missing: string[]` (only error if ALL requested IDs are missing and none exist).
   - Enforce a **global serialized response budget** (e.g. `24,000` chars across all items in `ready`):
     - Allocate inline result previews within the total budget (e.g. fair share or sequential fill with a minimum preview; if budget is exhausted for remaining ready agents, omit their inline `result` and set `resultOmitted: true` with `totalChars` and `resultPath`, and list their IDs in `omittedResultIds`).
   - When `ready.length === 0` (timeout or `user_input`), include `stillRunning: [{ id, cli, model?, state, elapsedSec, latestActivity? }]` for all requested IDs still active so the caller doesn't burn an extra turn polling `agent_status`.
4. **Fix `agent_spawn` discovery & `agent_message` `isError` (`src/main/pipeline/mcp/subagentTools.ts`, `src/main/pipeline/index.ts`):**
   - Remove `default: 'read-only'` from `permissions` in `agent_spawn`'s `inputSchema` (keep the default behavior in code and description) AND detect discovery when `args.cli === undefined && args.task === undefined` so clients that auto-fill schema defaults still reach discovery cleanly.
   - Return rich CLI capability objects in discovery: `{ clis: [{ id, name, supportsMessage: boolean, supportsResume: boolean }] }` (distinguishing CLI adapter capability from live-instance `canMessage`/`canResume`), filtered to CLIs that are **both enabled in Settings and installed**.
   - In `agent_message`: set `isError: true` when `result.status === 'unavailable'` (matching `agent_send` behavior on `rejected`/`failed`).

---

## 4. Slice 2 — Bounded Reports/Memory/Apps & Pure JSON Contracts (Active)

### 4.1 Task 1 (`mcp-bounded-reports-memory-apps`): Bounded Reports, Memory Tools, Cached Counters & App Caps

1. **Bounded sanitized `pipeline_report` & `compactReport` polish (`src/main/pipeline/mcp/tools.ts`, `src/main/pipeline/engine/reportView.ts`):**
   - In `reportView.ts`:
     - Guard `durationMin` against missing/unparseable `startedAt` or `finishedAt` (return `0` instead of `NaN` / `null`).
     - When `pipelineIssues` exceeds `MAX_FINDINGS` (20), append an explicit omitted-count entry (`{ step: '...', issue: '… and N more (pipeline_report detail: true)' }`) instead of silently dropping items.
     - Keep `compactReport` sizes and fields compatible with Orchestrator prompts (no `ENGINE_VERSION` bump).
   - In `pipeline_report` (`tools.ts`):
     - Make `runId` optional: default to the active run, or when none is active, the latest run from `manager().runs(projectPath)[0]?.runId` (return `fail('No runs found.')` if none exist).
     - Add optional `offset?: number` and `maxChars?: number` (validated via `validatePagination`, default `32_000`, min `200`, max `50_000`) for `detail: true`.
     - For `detail: true`, always strip `params` (`const { params: _params, ...full } = report`). Never return a path to raw on-disk `report.json` (which contains `params` and may not exist for interim runs).
     - If serialized `full` fits within `maxChars` and `offset` is omitted or `0`: return `full` directly as JSON.
     - Otherwise, page the serialized sanitized JSON with `pageText` and persist the sanitized `full` JSON via `SpillStore.forProject(projectPath).writeJson('pipeline-report', full)`, returning `{ runId: report.runId, machine: report.machine.id, result: report.result, reportText: paged.text, truncated: paged.truncated, totalChars: paged.totalChars, offset: paged.offset, nextOffset: paged.nextOffset, ...(spill.path ? { path: spill.path } : { persistError: spill.persistError }) }`.

2. **Noise-free `memory_list`, cursor-paged `memory_proposals`, conflict JSON in `memory_apply`, and non-blocking cached counters (`src/main/pipeline/memory/memoryService.ts`, `src/main/pipeline/mcp/memoryTools.ts`, `src/main/pipeline/mcp/tools.ts`, `src/main/pipeline/plan/planService.ts`, `src/main/pipeline/index.ts`):**
   - **`memory_list`**: add optional `includeMeta?: boolean` (default `false`). When `false`, omit 64-char `sha256` digests from each `lesson.linkedFiles` entry (keep `path` and optional `repo`) and omit `validation.checkedAt` (keep `validation.status`, `validation.reason`, and `usage`), keeping `MemoryService.listLessons()` unchanged for UI callers.
   - **`memory_proposals`**: add optional `limit?: number` (integer 1..200, default `50`), `afterCandidateId?: string`, and `afterNoteId?: string` (stable per-collection ID cursors so dismissing items never skips records). Look up the cursor ID in the full list (so even if the cursor item was dismissed/resolved, slicing resumes cleanly after its position) and return `{ candidates, notes, totalCandidates, totalNotes, hasMoreCandidates, hasMoreNotes, nextCandidateCursor, nextNoteCursor }`. Validate `limit` strictly.
   - **`memory_apply`**: on `LessonsConflictError` when `expectedRevision`/`actualRevision` are known, return `isError: true` with JSON `{ error: err.message, code: 'revision_conflict', expectedRevision, currentRevision }`.
   - **Cached non-blocking memory summary (`MemoryService.cachedSummary(projectPath)`):**
     - Read ONLY lightweight per-user local files (`candidates.jsonl`, `pipeline-notes.jsonl`, `validation.json`) without acquiring file locks, running git, or hashing files. Cache per `projectPath` with a short TTL (e.g. 5s) and invalidate on `'changed'`. Return `{ pendingCandidates, openNotes, staleLessons }`.
     - Surface this summary **only when at least one count > 0 and `features.pipelines` is enabled**:
       - `pipeline_hello`: append one concise line (`Pipeline memory: ... (memory_proposals / memory_list).`).
       - `plan_status`: include `memory: { pendingCandidates, openNotes, staleLessons }`.

3. **Bounded external app outputs (`src/main/pipeline/mcp/appTools.ts`):**
   - Enforce a `32_000` char cap on `app_call` inline output (and `4_000` chars on `app_call` error strings): when exceeded, spill the full payload via `SpillStore.forProject(projectPath)` (`writeText` for strings, `writeJson` for objects) and return `{ truncated: true, totalChars, preview, ...(spill.path ? { artifactPath: spill.path } : { persistError: spill.persistError }) }` without re-invoking the app.
   - Enforce a `32_000` char cap on `app_list` and `app_attach` JSON responses: if exceeded, spill full JSON via `SpillStore.forProject(projectPath)` and return a compact preview + `{ truncated: true, totalChars, ...(spill.path ? { artifactPath: spill.path } : { persistError: spill.persistError }) }`.

### 4.2 Task 2 (`mcp-pure-json-and-wait-contracts`): Pure JSON Contracts, Flat `pipeline_wait`, Cursors & Validation Polish

1. **Flat JSON `pipeline_wait` & consistent `since` cursors (`src/main/pipeline/mcp/tools.ts`, `src/main/pipeline/mcp/planTools.ts`):**
   - `pipeline_wait` ALWAYS returns valid flat JSON:
     - Delivered `PipelineEvent`: unchanged `{ id, runId, type, at, data }`
     - User input: `{ type: 'user_input', since, summary }`
     - Timeout: `{ type: 'timeout', since, state: string | null, action: 'wait_again', summary }`
     - 5-minute prompt cache: `{ type: 'short_cache', since, action: 'stop_waiting', summary: SHORT_CACHE_TEXT }`
   - Use `lastProjectEventId(projectPath)` consistently as `since` across `pipeline_start`, `pipeline_answer`, `pipeline_resume`, and `plan_run` (since run-scoped waits also cover project-level `plan_attention`).
   - Fix `pipeline_answer` and `pipeline_resume` silently skipping `wait` when `runId` was omitted (resolve `runId` cleanly and always wait when `args.wait !== undefined`).

2. **Eliminate `"Prose\n{JSON}"` hybrids and empty-list prose across pipeline & plan tools (`src/main/pipeline/mcp/tools.ts`, `src/main/pipeline/mcp/planTools.ts`):**
   - `pipeline_list`: return `{ machines: [] }` when empty (never prose).
   - `pipeline_validate`: return pure JSON `{ valid: boolean, project, machines, unreadableFiles }` (no `"All valid.\n"` / `"Problems found.\n"` prefix). When `machineId` is specified, compute `valid` from the selected machine(s) + `project.errors` only (do NOT poison targeted validation with unrelated `unreadableFiles`).
   - `pipeline_start`:
     - Hide `planTask` from `inputSchema` and reject it cleanly when `features.plans === false`.
     - Return pure JSON: `{ runId, since, ...(warnings.length ? { warnings } : {}), ...(wait !== undefined ? { event } : {}) }` (removing repetitive `launcherPath` prose and broken `--since 0` advice).
   - `pipeline_status`:
     - When no active run: pure JSON `{ active: false, recentRuns }` (no `"No active run.\n"` prefix).
     - When `runId` refers to an inactive stored run: return `{ runId, machine, status, result, startedAt, finishedAt }` (instead of only `status` and `result`).
   - `pipeline_stop`: pure JSON `{ ok: true, mode, ...(mode === 'abandon' ? { uncommitted: left, clean: left.length === 0 } : {}) }`.
   - `pipeline_amend`: pure JSON `{ ok: true, outcome }`.
   - `pipeline_reload`: pure JSON `{ ok: true }` on success; on problems return `isError: true` with JSON `{ error: 'Not reloaded', problems }`.
   - `pipeline_answer` / `pipeline_resume`: pure JSON `{ ok: true, runId, since, ...(wait !== undefined ? { event } : {}) }`.
   - `plan_list`: return `{ plans: [] }` when empty (never prose).
   - `plan_run`: pure JSON `{ ok: true, planId, since, ...(wait !== undefined ? { event } : {}) }`.
   - `plan_pause`: pure JSON `{ ok: true, outcome }`.
   - `plan_activate`: pure JSON `{ ok: true, planId }`.
   - `plan_edit`: on revision mismatch (`PlanRevisionConflictError` or structured check), return `isError: true` with JSON `{ error: err.message, code: 'revision_conflict', expectedRevision, currentRevision }`.

---

## 5. Slice 3 — Remove `plan_approve` & Approved-by-Default Plans (Active)

### 5.1 Task (`mcp-remove-plan-approve`): Remove `plan_approve`, Whitelist `newPlan()`, Add `plan_create(activate)` & Update UI/Docs

1. **Whitelist `newPlan()` & default to `approved` (`src/main/pipeline/plan/planFile.ts`):**
   - Explicitly whitelist allowed creation fields (`id`, `title`, `goal`, `spec`, `orchestrator`, `tasks`) in `newPlan()` — never spread arbitrary `input` properties over `state`, `revision`, or `followups`, and never persist unknown creation options like `activate`.
   - Default newly created plans to `state: 'approved'`, `revision: 1`, `followups: []`.
   - Keep `'draft'` in `PLAN_STATES` and `PlanState` (`src/shared/plan.ts`) for backwards-compatible reading of legacy plan files on disk.

2. **Legacy `draft` promotion & busy-check ordering (`src/main/pipeline/plan/planService.ts`):**
   - In `activate(projectPath, planId)`:
     - Accept `plan.state === 'approved' || plan.state === 'draft'` (continue rejecting `done` and `dropped`).
     - Verify the current active plan's autopilot is not working **before** mutating any file on disk.
     - If `plan.state === 'draft'`, promote it on disk to `{ ...plan, state: 'approved', revision: plan.revision + 1 }` before setting it active.
   - In `run(projectPath, options)`:
     - If an active legacy plan on disk is in `state === 'draft'`, promote it to `{ ...plan, state: 'approved', revision: plan.revision + 1 }` (after passing `runRefusal`, active-op, and active-run checks) rather than refusing to run.

3. **Remove `plan_approve` & upgrade `plan_create` (`src/main/pipeline/mcp/planTools.ts`, `src/main/pipeline/mcp/tools.ts`):**
   - Remove the `plan_approve` tool completely from `buildPlanTools()` (no hidden alias).
   - Update `plan_create`:
     - Description: instruct the Strategist that the plan is created ready to use (`state: "approved"`), to show it to the user before calling `plan_run`, and explain `activate`.
     - Add optional `activate?: boolean` to `inputSchema` (validate strictly as boolean when provided; strip before calling `plans().create()`).
     - Default activation behavior when `activate` is omitted: activate automatically if no plan is currently active (`!plans().snapshot(projectPath).activeId`), otherwise leave `active: false`.
     - **Partial-success safety:** after `plans().create()` succeeds, wrap `plans().activate()` in `try/catch`; if activation fails (e.g., another plan's autopilot is busy), return a **non-error** JSON result `{ id, state, revision, tasks, active: false, activateError }` so the caller does not blindly retry `plan_create` and hit a duplicate-ID failure.
     - On normal success, return pure JSON `{ id, state, revision, tasks, active }`.
   - Update `ORCHESTRATOR_RULES` in `src/main/pipeline/mcp/tools.ts` to remove references to approving plans before activation.

4. **Desktop & Remote UI + Documentation (`PlanView.tsx`, `pipelinePage.ts`, `plan-guide.md`, `plan-mode-spec.md`):**
   - In `src/renderer/src/components/pipeline/PlanView.tsx` and `src/main/remote/pipelinePage.ts`:
     - Remove the `Approve` button for plans; show `Activate` for both `approved` and legacy `draft` plans in the other-plans list (activating a legacy `draft` auto-promotes it), and allow `Run plan` when an active plan is `approved` or legacy `draft`.
   - Update `resources/docs/plan-guide.md` and `docs/plan-mode-spec.md` to remove `plan_approve`, document `plan_create` defaulting to `approved` with optional `activate`, keep the instruction to show the plan to the user before `plan_run`, and note backwards-compatible auto-promotion of legacy `draft` files on activation.
   - Update existing unit/live tests (`planFile.test.ts`, `planService.test.ts`, `planTools.test.ts`, `tools.test.ts`, `plan.live.test.ts`, `orchestratorPersistence.live.test.ts`) and add regression tests for: `newPlan()` field whitelisting, `plan_create` pure JSON + default/explicit `activate` + partial-success `activateError`, legacy `draft` promotion ordering against busy autopilot, and `plan_approve` removal.

---

## 6. Future Rolling-Horizon Slices (Milestones — Expanded from Ground Truth)

- **Slice 4 (`slice-4-consolidate-and-rename`, milestone):**
  - Consolidate prose guides (`aide`, `pipeline`, `plan`, `toolbar`, `viewer`) into `aide_guide(topic)` with feature-filtered topic enum and deferred-discovery keywords (keeping `pipeline_schema` and `pipeline_validate` separate); trim `view_show` and `pipeline_hello` descriptions.
  - Merge `pipeline_runs` into `pipeline_status(runId?, recentLimit?)` (up to 20, works during active runs).
  - Rename `agent_spawn`/`agent_status`/`agent_wait`/`agent_message`/`agent_resume`/`agent_stop` → `subagent_*` (no legacy aliases), updating `toolFeature()` in `src/shared/features.ts`, `SettingsApp.tsx`, `serverInstructions()` (keep compact index <= 240 chars), `codexDiscoveryCue()`, completion notifications, docs, and tests; mark this spec `implemented`.
