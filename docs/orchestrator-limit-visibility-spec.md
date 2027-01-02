# Orchestrator Loop-Limit Visibility & Contradiction Detection Specification

Status: Implemented

## Context

In multi-reviewer pipeline runs (for example, `implement -> checks -> review_neon -> review_carbon -> review_astra -> review_opus`), when a loop exceeds `maxIterations` and raises a `kind: 'limit'` escalation to the Plan Orchestrator, the Orchestrator currently makes decisions nearly blind:

1. `PlanService.escalationPrompt()` sends only `compactReport(report)` (which keeps only the latest visit's summary per step and omits `blocking[]`), the single latest visit output of the step that triggered the last repeat, and 240–300 character clips of earlier escalation answers. Even though AIDE already persists every visit output (`outputs/<node>-<visit>.json`) and keeps the full ordered `RunState.history`, earlier reviewer `blocking[]` findings and full `retry` instructions are not surfaced.
2. `escalationPrompt()` and `compactReport()` omit `run.params` (including `params.scope`) and the list of currently changed files, so the Orchestrator cannot see when a reviewer demands out-of-scope edits.
3. `ESCALATION_ROLE` and `PERSISTENT_ORCHESTRATOR_ROLE` contain no `kind === 'limit'` guidance for distinguishing healthy convergence (e.g., advancing further down a sequential review chain) from self-contradictions/flip-flops, complexity spirals, synthetic out-of-spec demands, or persistent reviewer divergence.

No `ENGINE_VERSION` bump is required: machine definitions, step schemas, and loop execution semantics remain unchanged, and `MAX_ORCHESTRATOR_ANSWERS_PER_STEP = 3` remains the hard safety cap.

## Requirements Checklist

- **REQ-1 (Full loop iteration history for `kind === 'limit'`):** When answering a `limit` escalation (both stateless and persistent Orchestrator turns), reconstruct and include a structured `## Loop iteration history` section (`Iteration 1..N`) from `RunState.history`, loop membership in the machine definition, per-visit saved outputs (`outputs/<node>-<visit>.json`), and prior escalations. Include check outcomes, every reviewer visit's outcome/verdict, all `blocking[]` findings, concise summaries, and prior escalation/retry instructions (clipped up to `800` chars). Bound the section size while prioritizing the newest iterations in full so recent contradictions are never truncated.
- **REQ-2 (Scope & changed-files visibility):** Expose read-only `runParams(projectPath, runId)` and `runChangedFiles(projectPath, runId)` helpers from `PipelineManager` (reusing `git.status(state.git)` / `shadow.changes(...)` with safe `null` fallback). When `run.params` defines `scope` (path/glob string or array of strings), compute which changed files fall outside `scope` and include a `## Scope & changed files` section in escalation prompts (both stateless and persistent).
- **REQ-3 (Deterministic convergence, divergence & scope-drift signals):** Compute objective factual signals from the reconstructed loop history and scope check and render them under `## Loop convergence signals` on `limit` escalations without lowering `MAX_ORCHESTRATOR_ANSWERS_PER_STEP = 3`:
  - **Reviewer divergence:** flag when `>= 2` consecutive recent iterations had all earlier review steps in the loop accept while the same single downstream review step rejected.
  - **Progress vs stagnation:** report whether the latest iteration advanced further along the loop's step chain than the previous iteration or failed at the same step for `N` consecutive iterations.
  - **Scope drift:** list any changed files outside `params.scope`.
  - **Retry budget:** show `Orchestrator answers on this loop so far: <used> / <max>`.
- **REQ-4 (`limit`-specific Orchestrator judgment rules):** Inject a dedicated `## Loop limit escalations` guidance block into the Orchestrator's escalation instructions **only when `escalation.kind === 'limit'`** (for both stateless `ESCALATION_ROLE` and persistent `PERSISTENT_ORCHESTRATOR_ROLE`), instructing it to choose `"retry"` when converging on a narrow in-scope defect and `"escalate"` on reviewer flip-flop/contradiction, complexity spiral, synthetic out-of-spec edge cases, scope creep, or persistent reviewer divergence. Non-`limit` escalations must remain unchanged.
- **REQ-5 (Tests & documentation):** Add thorough unit tests for loop pass reconstruction, divergence/progress signals, scope matching, and stateless/persistent `PlanService` escalation prompts. Update `docs/plan-mode-spec.md` (`### Escalations inside a step`), mark this spec `Implemented`, and keep `npm run typecheck` and `npm test` green.

## Non-Goals

- Lowering `MAX_ORCHESTRATOR_ANSWERS_PER_STEP` below `3` or adding an automatic hard-block on reviewer divergence (the Orchestrator must still be able to steer converging multi-reviewer runs, e.g. advancing from `review_astra` to `review_opus`).
- Changing pipeline machine JSON schemas or bumping `ENGINE_VERSION`.
- Changing `compactReport()`'s general between-task report format or non-`limit` escalation prompts (`step`, `gate`, `engine`) except for optional scope visibility when `params.scope` is present.

---

## Design Details

### 1. Pure Limit-Context Module (`src/main/pipeline/plan/limitContext.ts`)

Keep all reconstruction, scope matching, signal computation, and formatting pure and unit-testable:

1. **Loop pass reconstruction (`buildLoopIterations`):**
   - Inputs: `blockId`, `machine: MachineDefinition`, `history: NodeVisit[]`, `escalations: Escalation[]`, `readOutput: (node: string, visit: number) => unknown`.
   - Find the loop/commit block `blockId` in `machine.steps` and collect its ordered leaf step IDs (`loopLeafOrder: string[]`) plus a lookup of leaf step definitions (`kind`: `'agent' | 'check' | 'commit'`, `outputSchema`).
   - Filter `history` to visits whose `node` is in `loopLeafOrder`.
   - Group visits into sequential 1-based passes (`LoopPass[]`): start a new pass whenever a visit's index in `loopLeafOrder` is `<=` the previous visit's index in the current pass (or the same `node` already appeared in the current pass).
   - Attach each visit's structured output via `readOutput(visit.node, visit.visit)`:
     - Detect reviewer steps via `verdict === 'accept' | 'reject'` (or `outputSchema === 'reviewVerdict'`).
     - Extract `verdict`, `blocking: string[]`, `nonBlockingCount: number`, `summary: string`, `failures: string[]` (for check steps), and `status` / `issues` when present.
   - Attach answered `escalations` for `blockId` (or leaf nodes in `blockId`) chronologically after the pass whose latest visit timestamp `<= escalation.at` (or matched via `escalation.source` `{ step, visit }`, falling back to timestamp order), preserving `kind`, `by`, `action`, and `answer.text` (clipped to `800` chars).

2. **Scope matching (`analyzeScopeDrift`):**
   - Extract `scope` from `params`: accept `string[]` (trimmed non-empty strings) or a single non-empty `string`. Return `null` when `scope` is absent/empty.
   - Normalize path separators (`\` -> `/`, strip leading `./` and trailing `/`).
   - Match each changed file against scope patterns:
     - Exact file match (`src/dx7/dx7_device.cpp`).
     - Directory prefix match if pattern ends with `/` or matches a directory prefix (`src/dx7/` or `src/dx7` matches `src/dx7/a.cpp`).
     - Glob match supporting `*` (single path segment), `**` (any depth including zero segments), and `?` (single non-slash char).
     - Case-insensitive comparison when `caseInsensitive` is true (default `process.platform === 'win32'`).
   - Return `{ scopePatterns: string[]; changedFiles: string[]; outOfScopeFiles: string[] }`.

3. **Convergence & divergence signals (`computeLimitSignals`):**
   - Given `passes: LoopPass[]`, `loopLeafOrder: string[]`, `scopeAnalysis`, `orchestratorAnswersUsed: number`, `maxOrchestratorAnswers: number`:
   - **Failing/blocking step per pass**: the last visit in the pass with `verdict === 'reject'` or `outcome === 'fail'`.
   - **Progress vs stagnation**: compare the failing step's index in `loopLeafOrder` on the last two passes:
     - If latest failing step index `>` previous failing step index: emit `Progress: loop advanced further along the chain (<prevNode> -> <latestNode>).`
     - If the same step failed/rejected for `streak >= 2` consecutive latest passes: emit `Stagnation: loop stopped at the same step "<node>" for <streak> consecutive iterations.`
   - **Reviewer divergence**: inspect the consecutive suffix of passes ending at the latest pass where a single review step `R` returned `verdict === 'reject'` AND at least one earlier review step in `loopLeafOrder` returned `verdict === 'accept'` in the same pass (with zero earlier review steps rejecting). When this consecutive streak is `>= 2`, emit:
     `Reviewer divergence: upstream reviewer(s) (<acceptors>) accepted while "<R>" rejected for <streak> consecutive iterations.`
   - **Scope drift**: when `scopeAnalysis && scopeAnalysis.outOfScopeFiles.length > 0`, emit:
     `Scope drift: <N> changed file(s) are outside params.scope: <paths>.`
   - **Orchestrator budget**: always emit:
     `Orchestrator answers on "<blockId>" so far: <used> / <max>.`

4. **Prompt section formatting (`formatLoopHistorySection`, `formatScopeSection`, `formatSignalsSection`):**
   - `LOOP_HISTORY_CHARS = 16_000`: render each pass compactly (`### Iteration K`, bullet per visit showing `node (visit V): outcome/verdict`, `blocking` list items, concise `summary`, and any escalation decision with `text` up to 800 chars).
   - If the combined text exceeds `LOOP_HISTORY_CHARS`, drop/summarize the **oldest** iterations first (`(Earlier iterations 1..M omitted for space)`), always keeping the most recent iterations intact.

### 2. Read-Only Manager Helpers (`src/main/pipeline/manager.ts`)

Add two lightweight read-only methods on `PipelineManager` for `PlanService`:
- `runParams(projectPath: string, runId?: string): Record<string, unknown> | null`: returns live `activeRun.params` (or loads `params.json` from `RunStore` if inactive).
- `runChangedFiles(projectPath: string, runId?: string): Promise<string[] | null>`: uses the existing project git/shadow deps (`git.status(state.git)` or `shadow.changes(...)` when commits are skipped), normalizes to sorted unique project-relative paths (excluding `aide/plans/` as elsewhere), and returns `null` safely on any error or when no active/known run state exists.

### 3. Wiring Into `PlanService` (`src/main/pipeline/plan/planService.ts`)

- Define `LIMIT_ESCALATION_GUIDANCE` constant with concrete instructions for `kind === 'limit'` escalations:
  - Compare the full `## Loop iteration history` (prior `blocking[]` and prior `retry` instructions) against the latest rejection, plus `## Loop convergence signals` and `## Scope & changed files`.
  - Choose `"retry"` only when the loop is genuinely converging on a narrow, in-scope defect grounded in the spec; keep retry instructions concise and strictly within `params.scope`.
  - Choose `"escalate"` (waking the Strategist with a clear `reason` and `proposal`) when the history shows:
    1. **Contradiction / flip-flop** (a reviewer rejects the direct consequence of its own or another reviewer's earlier requirement, or asks to revert/replace a previously requested design).
    2. **Complexity spiral** (recent retries are fixing defects introduced by previous retry workarounds rather than converging on the original task spec).
    3. **Synthetic / out-of-spec edge cases** (the blocking objection depends on hypothetical scenarios outside the spec, acceptance criteria, or target runtime).
    4. **Scope creep** (resolving the objection requires editing files outside `params.scope` or widening acceptance criteria, or out-of-scope edits already occurred).
    5. **Persistent reviewer divergence** (upstream reviewers repeatedly accept while one reviewer repeatedly rejects with shifting or escalating demands).
- In `PlanService.answerEscalation()` / `escalationPrompt()` / `persistentEscalationResumedPrompt()`:
  - Keep `MAX_ORCHESTRATOR_ANSWERS_PER_STEP = 3` unchanged.
  - When `escalation.kind === 'limit'`, assemble loop history, signals, and scope/changed-files sections and include them in **both** stateless and persistent (bootstrap & resumed) prompts, and include `LIMIT_ESCALATION_GUIDANCE` in the system/turn instructions for that turn only.
  - For non-`limit` escalations (`step`, `gate`, `engine`): do NOT inject `LIMIT_ESCALATION_GUIDANCE`, `## Loop iteration history`, or `## Loop convergence signals` (if `params.scope` is present, including `## Scope & changed files` is optional/helpful or keep non-`limit` prompts clean — specifically include `## Scope & changed files` whenever `params.scope` is present on any escalation, and keep `LIMIT_ESCALATION_GUIDANCE` + loop history/signals strictly for `kind === 'limit'`).

### 4. Documentation (`docs/plan-mode-spec.md`)

- Update `### Escalations inside a step` in `docs/plan-mode-spec.md` to document that `limit` escalations provide the reconstructed loop iteration history (including per-visit reviewer `blocking[]` findings and prior `retry` instructions), `params.scope` vs changed files, convergence/divergence signals, and `limit`-specific rules for escalating contradictions, complexity spirals, and scope creep while keeping the per-step cap of three answers.
