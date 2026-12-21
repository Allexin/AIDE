# Pipeline Hardening & Project Lessons Spec

Status: implemented (§1.1, §1.2, §2.1, §2.2, §2.3, and §2.4 implemented).

This specification covers two sequential workstreams in AIDE's pipeline and plan engine:
1. **Hardening fixes** for concurrency races, stale-plan application, and accidental commits of AIDE service files.
2. **Pipeline Lessons & Async Curator** — project-scoped, Strategist/user-approved procedural lessons injected opt-in into pipeline runs, fed by an asynchronous friction-driven Curator.

No `ENGINE_VERSION` bump is required: existing machines behave identically unless they explicitly opt in to `lessons`.

---

## 1. Hardening Fixes (Phase 1)

### 1.1 Synchronous Orchestrator Slot & Freshness Checks (`src/main/pipeline/plan/planService.ts`)

**Problems fixed:**
1. `callOrchestrator()` currently persists `status: 'deciding'`, allocates a decision number, and awaits `orchestratorPrompt()` (which runs async git reads) **before** registering a cancel token in `this.deciding`. Concurrent `plan_run`, `plan_pause`, outside starts, or project close in that window do not see the active decision.
2. `afterStep()` reads `AutopilotState` before `await this.lastCommits(...)` and writes back the stale object, potentially clobbering concurrent state updates.
3. `decide()` does not re-verify the plan before calling `startStep()`. If the Strategist edits the plan (`revision` bumps, next task changes, machine or params change) while the Orchestrator is thinking, `startStep()` runs against the stale `plan` and `task`.

**Requirements:**
- Maintain a single synchronous per-project Orchestrator operation slot (`deciding`) with a monotonically increasing **operation generation id** (`gen`).
- Reserve the slot **synchronously before the first `await`** in `decide()` / `callOrchestrator()` and release it in `finally` only if the slot still holds the same generation.
- Cancellation (`plan_pause`, `onOutsideStart`, `dispose` / project close) marks the active slot cancelled and cancels any running CLI handle; if cancellation happens during async prompt preparation, `callOrchestrator()` exits immediately without spawning the CLI or writing results.
- In `afterStep()`, re-read `AutopilotState` *after* `await this.lastCommits(...)` and merge only the step-completion fields (`runId`, `task`, `lastCommits`, `unreviewed`, `status`) so concurrent updates are not overwritten.
- Immediately before applying a non-shadow `next` decision in `decide()` (and before writing a shadow `pending` decision), re-read the plan from `PlanStore` and verify:
  - the operation generation is still current and not cancelled,
  - the plan is still active,
  - `currentPlan.revision === plan.revision`,
  - `nextTask(currentPlan)?.id === next.id`,
  - the task's `machine` and fixed `params` have not changed.
  If any check fails, discard the stale decision (log a journal `note` explaining why) and do not start the step.

### 1.2 Staged AIDE Service-File Commit Guard (`src/main/pipeline/git.ts`, `src/main/pipeline/engine/runner.ts`, `src/main/pipeline/shadow.ts`)

**Problem fixed:**
`git.ts` filters AIDE service paths (`aide/plans/`, and later `aide/memory/`) out of `status()`, `workingDiff()`, and `stagedDiff()`. However, `commitIndex()` executes `git commit -F -` over the entire real git index. If an agent runs `git add -A`, staged AIDE service files bypass commit coverage and staged review yet get committed silently.

**Requirements:**
- Extract a shared helper `isAideRecordPath(path: string): boolean` (covering `aide/plans/` now, and `aide/memory/` once §2.1 is added) and `AIDE_RECORD_DIRS` constant reused by `git.ts` and `shadow.ts`.
- Add `stagedRecordPaths(setup: GitSetup, repoId?: string): Promise<string[]>` (and single-repo helper) in `git.ts` that queries the **real** git index (`git diff --cached --name-only -z`) without excluding AIDE record dirs, maps paths to project-relative, and returns any paths matching `isAideRecordPath`.
- In `runner.ts` (`runCommit`), before running agent commit review or `commitIndex()`, check `stagedRecordPaths` for the target repo. If non-empty, fail the commit review (`outcome: 'fail'`) with clear, actionable issue strings telling `commitPrep` to unstage those AIDE record paths (`git reset HEAD -- <path>`).
- **Never** automatically unstage user or agent changes in `commitIndex()`. Also add a final defensive check inside `commitIndex()` (or immediately before calling it) so no commit can slip through with staged service files.
- Ensure consistent path handling across root repo, multi-repo (`repo.path !== '.'`), nested repos, and `shadow.ts` excludes.

---

## 2. Pipeline Lessons & Async Curator (Phase 2)

### 2.1 Storage Split: Committed Knowledge vs Per-User Local State

Runtime usage statistics, validation caches, and unapproved proposals must **never** dirty the git working tree. Storage is split cleanly into two locations:

1. **Committed shared knowledge (`<project>/aide/memory/lessons.json`):**
   - Edited **only** when the Strategist or user explicitly approves, updates, merges, or deletes a lesson.
   - Treated as an AIDE record path (`aide/memory/`) excluded from pipeline task diffs, commit coverage, shadow snapshots, and guarded against accidental staging (§1.2).
   - Format (`src/shared/pipelineMemory.ts`):
     ```json
     {
       "version": 1,
       "lessons": [
         {
           "id": "preload-dual-update",
           "title": "Preload API requires both interface and literal",
           "rule": "When adding a method in src/preload/editor.ts, update both the EditorAPI interface and the exported object literal, plus src/renderer/src/env.d.ts.",
           "machines": ["code-feature"],
           "steps": ["implement"],
           "linkedFiles": [
             { "repo": "root", "path": "src/preload/editor.ts", "sha256": "..." }
           ],
           "createdAt": "2026-12-21T12:00:00.000Z",
           "updatedAt": "2026-12-21T12:00:00.000Z",
           "approvedBy": "strategist"
         }
       ]
     }
     ```
   - `machines` and `steps` are optional filters (absent/empty = applies to any opt-in machine/step).
   - Atomic writes via unique temp file (`${path}.${process.pid}.${Date.now()}.tmp`) + rename, with revision/concurrency guard to avoid silent clobbering.

2. **Per-user local state (`.aide/users/<user>/memory/`):**
   - `candidates.jsonl` — pending `LESSON_CANDIDATE` proposals produced by the Curator (with `id`, `runId`, `machineId`, `stepId`, `title`, `rule`, `reason`, `linkedFiles`, `createdAt`, `status: 'pending' | 'approved' | 'dismissed'`).
   - `pipeline-notes.jsonl` — `PIPELINE_ISSUE` diagnostics produced by the Curator (with `id`, `runId`, `machineId`, `summary`, `suggestion`, `evidence`, `createdAt`, `status: 'open' | 'dismissed'`).
   - `usage.json` — local hit counts and `lastUsedRun` per lesson id.
   - `validation.json` — cached staleness check results per lesson id (`ok` | `needs_review` with reason: missing file or `sha256` content mismatch).
   - `curated-runs.json` — set of `runId`s already processed by the Curator (for idempotency).

### 2.2 Staleness Validation, Opt-In Injection & Immutable Run Snapshot

- **Opt-in per machine/step (no `ENGINE_VERSION` bump):**
  - Add optional `lessons?: boolean` on `MachineDefinition` (or `defaults.lessons?: boolean`) and optional override `lessons?: boolean` on `AgentStep` (`src/shared/pipelineMachine.ts`, `machineSchema.ts`, `validate.ts`).
  - Default is `false` — existing machines are completely unaffected.
- **Immutable run snapshot at run start:**
  - Do **not** run filesystem/git checks inside synchronous `buildPipelineContext()`.
  - When `PipelineManager.start()` creates a run for a machine that opts into `lessons`, evaluate `aide/memory/lessons.json` once:
    - For each lesson with `linkedFiles`, verify file existence and (when `sha256` is recorded) current file content hash. Record results locally in `validation.json`.
    - Lessons marked `needs_review` are **not** injected (they remain visible in UI/MCP for review).
    - Select active valid lessons matching the machine (`!machines?.length || machines.includes(machineId)`), bounded by a hard injection budget (`MAX_INJECTED_LESSONS = 12`, `MAX_INJECTED_CHARS = 4000`).
    - Store the frozen `lessonsSnapshot` in `RunState` so every iteration of every loop — and run recovery after restart — sees the exact same rules.
    - Record local usage (`hits`, `lastUsedRun`) in `.aide/users/<user>/memory/usage.json`.
- **Prompt injection (`src/main/pipeline/engine/context.ts`):**
  - For any `AgentStep` with lessons enabled, filter `state.lessonsSnapshot` by `stepId` (`!steps?.length || steps.includes(step.id)`) and append a clearly demarcated `## Project lessons` section **after** the stable role/pipeline-context/output-contract prefix (or as a dedicated section in the task prompt) so prompt-cache stability is preserved and agents know these are project-specific gotchas.

### 2.3 Asynchronous Friction-Driven Curator (`src/main/pipeline/memory/curator.ts`)

- **Off the critical path:**
  - Triggered asynchronously on `run_finished` / `run_failed` (never blocks `afterStep`, `decide`, `plan_attention`, or `startStep`).
  - Idempotent per `runId` (checks `curated-runs.json`), serialized through a bounded in-memory queue (e.g. max 5 pending runs; drops oldest if overloaded).
  - Any error is logged with `logEvent('pipeline-curator-error', ...)` and never alters run or plan state.
- **Deterministic friction detector (reads `history` + visit outputs, NOT `RunState.iterations`):**
  - Because `clearNested()` in `runner.ts` resets inner loop counters on outer-loop repeats, compute friction strictly from `state.history`, saved visit outputs on disk, `state.escalations`, and collected `pipelineIssues` (same approach as `PipelineRun.report()`).
  - Trigger Curator **only** when at least one friction condition holds:
    1. Any step has `>= 3` finished visits in `state.history` (abnormal loop churn, e.g., review loop repeated multiple times),
    2. `state.escalations.length > 0`,
    3. Any step reported non-empty `pipelineIssues`,
    4. Run ended in `failed`.
  - Clean 1-pass runs incur **zero** LLM calls.
- **Curator CLI & strict 3-outcome contract:**
  - Uses a configured headless CLI (defaults to the plan's orchestrator CLI or machine default CLI; configurable in project/user config, can be disabled).
  - Read-only permissions, bounded timeout (e.g. 5 min), receives a compact, size-capped friction package (run summary, step visit sequence, failure reasons/review feedback vs final fix summary, escalations, `pipelineIssues`, list of touched files, and existing lesson titles to avoid exact duplicates).
  - Output schema (`additionalProperties: false`, strict Codex/Claude/AGY compatible):
    ```json
    {
      "outcome": "NOOP | LESSON_CANDIDATE | PIPELINE_ISSUE",
      "lesson": {
        "title": "string",
        "rule": "string",
        "steps": ["string"],
        "linkedFiles": ["string"],
        "reason": "string"
      },
      "pipelineIssue": {
        "summary": "string",
        "suggestion": "string",
        "evidence": "string"
      }
    }
    ```
  - **Hard guardrail:** If the run did **not** finish with a confirmed passing fix (`run_failed`, or a loop exited via escalation `continue` without passing checks/review), AIDE deterministically downgrades or rejects `LESSON_CANDIDATE` (only `PIPELINE_ISSUE` or `NOOP` is accepted).
  - Never writes to `aide/memory/lessons.json` directly — only appends to local `candidates.jsonl` or `pipeline-notes.jsonl`.

### 2.4 Strategist MCP Tools & Pipeline Tab UI

- **MCP tools (`src/main/pipeline/mcp/memoryTools.ts`, registered in `tools.ts`):**
  - `memory_list`: lists approved lessons in `aide/memory/lessons.json` along with local `validation` status (`ok` / `needs_review`) and `usage` stats.
  - `memory_proposals`: lists pending `candidates` and open `pipeline_notes` from `.aide/users/<user>/memory/`.
  - `memory_apply`: atomic batch of Strategist operations on `aide/memory/lessons.json` and local proposals:
    - `approve_candidate` (promotes a pending candidate into `aide/memory/lessons.json`, computing current `sha256` for `linkedFiles`, optionally overriding `title`/`rule`/`machines`/`steps`),
    - `dismiss_candidate`,
    - `dismiss_note`,
    - `add_lesson` / `update_lesson` / `delete_lesson` / `revalidate_lesson` (refreshes `sha256` after Strategist confirms a `needs_review` lesson still holds).
- **IPC, Preload & Pipeline Tab UI (all UI text in English):**
  - Main-process IPC handlers + preload bridge (`src/preload/editor.ts` interface AND object literal + `src/renderer/src/env.d.ts`).
  - A **"Lessons"** panel/sub-view inside the Pipeline/Plan tab (`src/renderer/src/components/pipeline/`) showing:
    - Approved lessons (`aide/memory/lessons.json`) with `needs review` warning badge, linked files, scope, and Delete / Revalidate actions.
    - Pending Curator candidates with Approve / Dismiss actions.
    - Open Pipeline health notes with Dismiss action.

---

## 3. Implementation Order

1. **Task 1 (`hardening-orchestrator-races`)**: §1.1 — synchronous Orchestrator operation slot + generation ID, `afterStep` fresh read-modify-write, pre-apply freshness check before `startStep()` / shadow pending, unit tests.
2. **Task 2 (`hardening-git-record-guard`)**: §1.2 — shared `AIDE_RECORD_DIRS` / `isAideRecordPath`, `stagedRecordPaths` check in `git.ts` and `runner.ts`, defensive guard before `commitIndex`, `shadow.ts` alignment, unit tests. (Checkpoint after Phase 1.)
3. **Task 3 (`lessons-storage-snapshot`)**: §2.1 & §2.2 — `src/shared/pipelineMemory.ts`, `MemoryStore` (committed `aide/memory/lessons.json` + local `.aide/users/<user>/memory/`), `sha256` staleness validation, opt-in `lessons` flag in machine/step schema & validator, immutable `RunState.lessonsSnapshot` at run start, injection in `context.ts`, unit tests.
4. **Task 4 (`lessons-async-curator`)**: §2.3 — deterministic friction detector from `state.history` + visit outputs, async bounded idempotent Curator runner, strict 3-outcome schema + confirmed-fix guardrail, wiring to `PipelineManager` run-end events, unit tests.
5. **Task 5 (`lessons-mcp-and-ui`)**: §2.4 — `memory_list` / `memory_proposals` / `memory_apply` MCP tools, IPC + preload + `env.d.ts`, English "Lessons" view in Pipeline/Plan tab, unit tests, mark spec implemented.
