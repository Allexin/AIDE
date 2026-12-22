# Rolling-Horizon Hierarchical Planning in AIDE Plans

Status: implemented.
Companion docs: `docs/plan-mode-spec.md`, `resources/docs/plan-guide.md`.

## 1. Goal

Support **Rolling-Horizon Hierarchical Planning** (top-down pyramid: stable spec with explicit `Non-Goals` + coarse vertical slices, Just-In-Time expansion of only the active slice, ground-truth feedback between slices, and `Refusal → Regenerate` on structural mismatch) as a lightweight, backwards-compatible extension of AIDE Plans.

## 2. Non-Goals

- Do **not** change pipeline machine files, step schemas, or `ENGINE_VERSION`.
- Do **not** introduce a nested tree of tasks or a separate `phases[]` file schema — plans remain a flat ordered `tasks[]` array with `phase`, `after`, and `split`.
- Do **not** allow the Orchestrator to mutate the plan or expand milestones automatically; expansion remains exclusively the Strategist's responsibility via `plan_edit` (`split`).
- Do **not** change behavior or JSON serialization for existing plans that do not use `milestone: true`.

## 3. Data Model, Validation, and Progress (`Task 1`)

### 3.1 `PlanTask.milestone` (`src/shared/plan.ts`, `src/main/pipeline/plan/planFile.ts`)

Add an optional boolean field to `PlanTask`:

```ts
/**
 * Unexpanded coarse slice/milestone placeholder (rolling-horizon planning).
 * Autopilot holds with `milestone` attention when it becomes the next task so
 * the Strategist reads ground truth and expands it with `plan_edit` (`split`).
 */
milestone?: boolean
```

Include `'milestone'` in `TASK_KEYS` in `src/main/pipeline/plan/planFile.ts` (for stable serialization key order, placed right after `checkpoint`).

Validation rules in `taskProblems()`:
- If `task.milestone !== undefined && typeof task.milestone !== 'boolean'`, report an error.
- When `task.milestone === true`:
  - `machine` and `params` MUST NOT be set (`milestone task cannot set "machine" or "params"; expand it with "split" or clear "milestone"`).
  - `status` MUST NOT be `'done'` (`milestone task cannot have status "done"; expand it with "split", clear "milestone", or drop it`).
  - `pending`, `blocked`, and `dropped` are valid statuses.

`applyOps()` behavior:
- `split`: inherits `phase`, `spec` (unless overridden by the child), and `after`, does **not** copy `milestone: true` to child tasks (unless a child explicitly sets `milestone: true`, e.g. splitting a large milestone into concrete tasks plus a remaining follow-on milestone), and rewrites downstream `after` references from the split milestone's `id` to the last generated child's `id`. When splitting a task that defines `acceptance`, `applyOps()` / `PlanService.edit()` returns `replacedAcceptance` (`[{ id, acceptance }]`) and emits a non-blocking `warnings` entry if none of the generated child tasks define `acceptance`, preventing silent requirement drops across expansion.
- `update`: clearing `milestone: null` and setting `machine` converts a milestone into a single concrete task cleanly.

### 3.2 `planOutline()` and `planDetail()` (`src/main/pipeline/plan/planFile.ts`)

- In `planOutline()`:
  - When `task.milestone === true && task.status === 'pending'`, render the status prefix as `[◇]` instead of `[ ]` (keep `[!]` for `blocked` and `[-]` for `dropped`).
  - Append `[milestone]` in the task line parts when `task.milestone === true`.
- `planDetail()` inherits the updated outline line automatically so both the Strategist and the Orchestrator clearly see which upcoming entries are unexpanded milestones rather than concrete tasks missing a `machine`.

### 3.3 Progress Helpers (`src/shared/plan.ts`)

Extend `planProgress(plan)`:

```ts
export interface PlanProgress {
  done: number
  total: number
  milestones: number
}
```

Computation:
- Live concrete tasks: `t.milestone !== true && t.status !== 'dropped'`
  - `done`: live concrete tasks with `status === 'done'`
  - `total`: count of live concrete tasks
- `milestones`: tasks with `t.milestone === true && t.status !== 'dropped' && t.status !== 'done'`

Formatting and percentage helpers in `src/shared/plan.ts`:
- `formatPlanProgress(progress: PlanProgress, options?: { compact?: boolean }): string`
  - When `progress.milestones === 0`: `${progress.done}/${progress.total}` (identical to current display).
  - When `progress.milestones > 0` and `options?.compact === true`: `${progress.done}/${progress.total} (+${progress.milestones})`.
  - When `progress.milestones > 0` and not compact: `${progress.done}/${progress.total} (+${progress.milestones} ${progress.milestones === 1 ? 'slice' : 'slices'})`.
- `planProgressPercent(progress: PlanProgress): number`
  - `const denom = progress.total + progress.milestones`
  - When `denom === 0`, returns `0`.
  - When `progress.milestones > 0`, returns `Math.min(99, Math.round((progress.done * 100) / denom))` (capping at `99` so rounding boundaries such as `199` done + `1` open milestone never display `100%` while unexpanded slices remain).
  - When `progress.milestones === 0`, returns `Math.round((progress.done * 100) / progress.total)` (identical to previous behavior).

### 3.4 Autopilot & Attention (`src/shared/plan.ts`, `src/main/pipeline/plan/planService.ts`)

- Add `'milestone'` to `AttentionKind`.
- Add `milestone: 'milestone reached'` to `SHIFT_RESET_LABELS`.
- In `PlanService.decide()`:
  - Immediately after checking `!next` and **before** checking `!next.machine`, check `if (next.milestone)`:
    - Release the operation slot and call `this.hold(projectPath, id, 'milestone', milestoneHoldReason(plan, next), { task: next.id })`. The hold reason includes the milestone's `spec` (and plan `spec` if different), every milestone `acceptance` item to preserve across `split`, any open `followups` to triage (up to 5 inline, with `+N more` if overflow), and instructions to inspect ground truth and expand via `plan_edit` (`split`) (or update/drop it), then call `plan_run`.
    - Do **not** invoke the Orchestrator CLI.
    - Calling `this.hold(..., 'milestone', ...)` automatically resets any active persistent Orchestrator shift with `resetReason: 'milestone'` while preserving `lastShiftNote`.
  - When `!next` and no open tasks remain (`finished` hold), `finishedHoldReason(plan)` preserves `'Every task of the plan is done or dropped.'` and appends counts of any untriaged open `followups` and a reminder to verify end-to-end coverage against `plan.spec` if a final spec audit has not yet run.
- In `PlanService.afterStep()`:
  - When checking `maxUnreviewed` (`review_due`), check `const upcoming = nextTask(plan)`: if `upcoming && !upcoming.milestone && auto.unreviewed >= limit`, hold with `review_due`; if `upcoming?.milestone`, proceed to `startOrDeferDecide()` so `decide()` holds immediately with the more specific `milestone` attention. (Explicit `checkpoint: true` on the finished task still triggers `checkpoint` first.)
- In `PlanService.checkLink()`:
  - Reject linking a manual `pipeline_start` (`planTask`) to a task with `milestone === true` with a clear error message telling the caller to expand it with `plan_edit` (`split`) first.
- In `PlanService.tickLine()` and `compactPlanStateSection()`:
  - Use `formatPlanProgress(planProgress(plan))` so ticks and compact prompts show open milestones when present.
- In `PlanService.list()` and `PlanService.status()`:
  - Continue spreading `...planProgress(plan)` (which now includes `done`, `total`, `milestones`).

### 3.5 Orchestrator Role Guidance (`src/main/pipeline/plan/planService.ts`)

Update both `ORCHESTRATOR_ROLE` and `PERSISTENT_ORCHESTRATOR_ROLE` with three concise rules:
1. Tasks marked `[milestone]` in the plan outline are unexpanded future slices; do not treat their lack of `machine` or leaf-level detail as a plan error (AIDE automatically holds for the Strategist when a milestone becomes next).
2. If a completed step or an escalation reveals a structural mismatch between codebase reality (ground truth) and the remaining tasks of the active slice or the spec, do **not** try to force stale tasks through via workarounds in `handoff` or `retry` text — answer `"wake"` / `"escalate"` and propose regenerating the remaining tail of the slice from ground truth.
3. During between-task decisions, if a required behavior or acceptance criterion from the task or plan spec was silently omitted, stubbed, or left uncovered by any remaining task or milestone, wake the Strategist.

### 3.6 MCP Tool Schemas (`src/main/pipeline/mcp/planTools.ts`)

- Add `milestone: { type: 'boolean', description: 'Unexpanded future slice placeholder (no machine/params). Autopilot holds with attention "milestone" when reached so you read ground truth and expand it with plan_edit (op "split").' }` to `TASK_SCHEMA`.

## 4. Desktop UI, Remote UI, and Documentation (`Task 2`)

### 4.1 Desktop UI (`src/renderer/src/components/pipeline/PlanView.tsx`, `PipelineView.tsx`)

All UI strings strictly in English:
- `ATTENTION_TITLE`: add `milestone: 'Milestone ready to expand'`. `milestone` is **not** in `QUIET` (it blinks the tab and highlights the status bar sensor because Strategist action is required).
- `PlanSensor`:
  - Display `Plan ${formatPlanProgress(progress, { compact: true })}` (unchanged when `milestones === 0`).
  - Include open milestone count in `title` tooltip when `progress.milestones > 0`.
- `PlanPanel` (other plans list) & `ActivePlan` (header + progress bar):
  - Display `formatPlanProgress(progress)` (shows `done/total (+N slice(s))` when milestones exist).
  - Progress bar fill uses `planProgressPercent(progress)`.
- `TaskRow`:
  - When `task.milestone` is true:
    - Pending icon: `◇` in `#9cdcfe` (keep `–` for `dropped`, `!` for `blocked`).
    - Show a subtle inline `milestone` label/badge next to the title.
    - When expanded, show `Milestone: unexpanded slice — expand with plan_edit (split) when ready.` (instead of `Not started yet.` when there are no entries).
- `PipelineView.tsx`:
  - Tab label uses `formatPlanProgress(planProgress(activePlan), { compact: true })`.

### 4.2 Remote UI (`src/main/remote/planView.ts`, `src/main/remote/pipelinePage.ts`)

- `RemotePlanTask`: add `'milestone'` to the `Pick<PlanTask, ...>` union and copy `milestone: task.milestone` when building tasks.
- `RemotePlanView`: include `milestones: number` (from `...planProgress(...)`, default `0` for unreadable plans) on `plans[]` items and `active`.
- `pipelinePage.ts`:
  - Add `milestone: 'Milestone ready to expand'` to `ATTENTION_TITLE`.
  - Format plan header and other-plan progress using the same `+N slice` / `+N slices` suffix when `milestones > 0`, and compute the progress bar percentage with the same rule as `planProgressPercent()` (`denom = total + milestones`, capped at `99%` whenever `milestones > 0`).
  - Render milestone tasks with `◇` icon (`#9cdcfe`) when pending, a subtle `milestone` badge, and the expanded milestone hint.

### 4.3 Agent Guide and Spec Docs (`resources/docs/plan-guide.md`, `docs/plan-mode-spec.md`)

- Update `resources/docs/plan-guide.md`:
  - Add `milestone` to task field docs and `milestone` to `plan_attention` kinds.
  - Add a **"Rolling-horizon planning (for larger work)"** section explaining:
    1. Stable top-level `spec` with goals, acceptance criteria, explicit `Non-Goals`, and coarse vertical slices.
    2. Expand only the currently active slice into 3–5 concrete tasks; represent future slices as `milestone: true` tasks linked via `after`.
    3. When `plan_attention` kind `milestone` arrives, inspect actual codebase state (ground truth), update the spec if needed, expand via `plan_edit` `split` (downstream `after` links rewire automatically), and resume with `plan_run`.
    4. On structural refusal (`plan_wrong` / `blocked`) or an Orchestrator structural-mismatch wake, regenerate the remaining tail of the active slice atomically (`drop` stale pending tasks + `add`/`split` fresh tasks) rather than patching stale tasks one by one.
- Update `docs/plan-mode-spec.md` with `milestone`, `AttentionKind` `'milestone'`, progress semantics, and rolling-horizon workflow.
- Mark this spec (`docs/rolling-horizon-planning-spec.md`) as `Status: implemented`.

## 5. Planned Tasks

1. **`milestone-schema-autopilot-mcp`**: §3 — `PlanTask.milestone`, `AttentionKind` `'milestone'`, `planProgress` / `formatPlanProgress` / `planProgressPercent`, validation & `planOutline`, autopilot milestone hold & `checkLink`, Orchestrator role guidance, MCP schema, unit tests.
2. **`milestone-ui-remote-docs`**: §4 — Desktop `PlanView.tsx` & `PipelineView.tsx`, Remote `planView.ts` & `pipelinePage.ts`, `resources/docs/plan-guide.md`, `docs/plan-mode-spec.md`, mark `docs/rolling-horizon-planning-spec.md` implemented, unit tests.
