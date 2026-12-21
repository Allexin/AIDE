# Persistent Slice-Scoped Orchestrator Spec

Status: implemented.

This specification adds an **opt-in persistent shift mode** for the Plan Orchestrator (`PlanOrchestrator.persistent: true`), allowing it to keep one read-only CLI session (`resumeSessionId`) across a bounded slice of tasks and escalations while strictly preserving AIDE's transactional safety, account-pool isolation, and stateless default for existing plans.

No `ENGINE_VERSION` bump is required: pipeline machine definitions and step semantics are unchanged, and plans without `orchestrator.persistent: true` behave identically to today.

---

## 1. Configuration, Verified Adapter Gate, and Shared Data Model

### 1.1 Plan Configuration (`src/shared/plan.ts`, `src/main/pipeline/plan/planFile.ts`, `src/main/pipeline/mcp/planTools.ts`)

Add optional fields to `PlanOrchestrator`:
- `persistent?: boolean` — default `false`. Enables shift-scoped session persistence for this plan's Orchestrator.
- `maxTurns?: number` — positive integer, default `12`. Maximum actual CLI invocations (including schema-validation retries and escalation answers) inside one shift before AIDE forces a fresh shift.
- `idleTtlMin?: number` — positive integer, default `720` (12 hours). Maximum idle gap between turns of the same shift before AIDE starts a fresh shift.

`maxUnreviewed` remains the single task-review limit; there is no duplicate task cap. **An internal session reset must NEVER reset `AutopilotState.unreviewed`.**

Validate the new fields in `planFile.ts` (`ORCHESTRATOR_KEYS`, `orchestratorProblems`, `orderedOrchestrator`) and expose them in `plan_create` / `plan_edit` schemas in `planTools.ts`.

### 1.2 Verified CLI Adapter Gate (`src/main/pipeline/plan/planService.ts`, `src/main/pipeline/index.ts`)

Multi-CLI `resume` semantics differ across adapters. Persistent mode is enabled **only** for verified adapters:
- Default verified allowlist: `['claude-code', 'codex', 'antigravity']`.
- Expose an optional `PlanEnvironment.supportsPersistentCli?(cli: string): boolean` hook (defaulting to the allowlist) so tests can control it cleanly.
- If a plan sets `persistent: true` with an unverified CLI, AIDE falls back gracefully to stateless mode and records a single journal `note` explaining why (never fails the plan).

### 1.3 Account Identity & Switch Generation Hook (`src/main/pipeline/index.ts`, `src/main/pipeline/plan/planService.ts`)

Because CLI credentials are shared across projects on the machine (`src/main/pipeline/accountPool.ts`), add an optional `PlanEnvironment.accountSnapshot?(cli: string): Promise<{ accountId: string | null; switchedAt: number | null; reliable: boolean }>` hook.
- In `src/main/pipeline/index.ts`, wire it using `currentAccount(cli)` and `lastAccountSwitch(cli)` from `src/main/accounts/accountSwitch.ts`.
- When `accountSnapshot` is absent (unit tests without account pool) or `reliable` is true and matches, persistence proceeds; when identity/switch generation changed or `reliable === false`, AIDE resets to a fresh session.

### 1.4 Autopilot Shift State & Separate Shift Note (`src/shared/plan.ts`, `src/main/pipeline/plan/planStore.ts`)

Extend `AutopilotState` with two backward-compatible optional fields (old `autopilot.json` files load with both absent/`null`):

```ts
export interface OrchestratorShiftState {
  /** Monotonic shift counter per plan (1, 2, 3, ...). */
  shiftId: number
  /** Active CLI session id to resume, or null when the next call must bootstrap fresh. */
  sessionId: string | null
  cli: string
  model: string | null
  effort: string | null
  /** Account identity and lastAccountSwitch timestamp captured when the session started. */
  accountId: string | null
  accountSwitchAt: number | null
  /** Fingerprints bound to this session. */
  planRevision: number
  configHash: string
  specHash: string | null
  /** Phase of the active slice (null when the current/next task has no phase). */
  phase: string | null
  /** Actual CLI invocations made in this shift (including schema-validation retries). */
  turns: number
  startedAt: string
  lastUsedAt: string
  /** Set BEFORE launching a CLI call and cleared ONLY after AIDE commits the outcome. */
  inFlight?: { decision: number; startedAt: string } | null
}

export interface ShiftNoteRecord {
  text: string
  shiftId: number
  decision: number
  planRevision: number
  specHash: string | null
  goalHash: string
  endedReason: string | null
  savedAt: string
}
```

- `autopilot.shift?: OrchestratorShiftState | null`
- `autopilot.lastShiftNote?: ShiftNoteRecord | null` — stored **separately** from `sessionId` so the last accepted `shiftNote` survives clean or sudden session resets.
- Extend `JournalEntry` (`kind: 'decision'`) with optional fields:
  - `shiftId?: number`
  - `turn?: number`
  - `resumed?: boolean`
  - `resetReason?: string`

---

## 2. Unified Role, Separate Schemas, and Prompt Composition (`src/main/pipeline/plan/planService.ts`)

### 2.1 Single Stable Role for Persistent Mode

When persistent mode is active (`config.persistent === true` and CLI is verified):
- Use **one unified role** (`PERSISTENT_ORCHESTRATOR_ROLE`) for both between-task decisions and in-run escalations, instead of the conflicting stateless `ORCHESTRATOR_ROLE` / `ESCALATION_ROLE` texts that say "you work in a new session with no memory of earlier calls".
- `PERSISTENT_ORCHESTRATOR_ROLE` explicitly states:
  1. You are the Plan Orchestrator working in a bounded read-only session across a shift of tasks and escalations until AIDE starts a fresh shift.
  2. You never edit files, never modify the plan (propose changes in `proposal`), and never stop a run.
  3. On every turn, the user message specifies the **current turn type** (`between-task decision` vs `escalation inside a step`), allowed actions, and the **current output JSON schema**, which take precedence over any previous turn's task or schema.
  4. On every turn, rewrite `shiftNote` from scratch (concise <= 800 characters, 3–5 short facts covering key codebase/spec observations, unresolved risks, and non-obvious decisions in this shift; never append blindly).
- When `persistent` is `false` (default): keep `ORCHESTRATOR_ROLE`, `ESCALATION_ROLE`, `decisionSchema`, and `escalationSchema` **byte-identical** to today.

### 2.2 Separate Per-Turn Schemas

Keep `decisionSchema` and `escalationSchema` separate (never merge them into one giant nullable schema):
- `decisionSchema(open, { includeShiftNote?: boolean })`: when `includeShiftNote` is true, add required string field `shiftNote` (`description: 'Concise <= 800 char rewritten summary of key observations, open risks, and decisions from this shift.'`).
- `escalationSchema(actions, { includeShiftNote?: boolean })`: same `shiftNote` field when `includeShiftNote` is true.
- Deterministically clip saved `shiftNote` to `800` characters (`SHIFT_NOTE_MAX_CHARS = 800`).

### 2.3 Bootstrap vs Resumed Turn Prompts

- **Fresh shift bootstrap** (`resumeSessionId === undefined`):
  - Full prompt as today (plan heading, goal, spec path, all tasks, next task or escalation details, last report / run context, outside commits, recent journal).
  - If `autopilot.lastShiftNote` exists and its `specHash` and `goalHash` match the current plan (i.e. spec/goal were not substantially rewritten), include a `## Previous Orchestrator shift note` section showing the note and why the previous shift ended (only the immediately preceding shift — never chained).
- **Resumed turn** (`resumeSessionId` is set):
  - Start with an explicit turn header declaring the current turn type (`# Turn N: Between-task decision` or `# Turn N: Escalation inside task "<id>"`) and restating that this turn's schema and instructions supersede the previous turn's.
  - Always include a **compact current plan state** (revision, task statuses, open follow-ups, next task details) so hand edits, status updates, and SMB changes are always visible on every turn.
  - Include the new delta: latest run report or escalation message + source output, outside commits since last step, and **explicit factual records** of any user or Strategist answers / notes recorded since the previous Orchestrator turn.
  - Include the current turn's `## Output` contract explicitly in the turn prompt (so adapters like Codex where `systemAppend` is prepended only on turn 1 or merged into user prompt always see the exact active schema).

---

## 3. Transactional Session Lifecycle & Hard Reset Rules (`src/main/pipeline/plan/planService.ts`)

### 3.1 Fingerprints

Compute deterministic fingerprints before every persistent Orchestrator call:
- `configHash`: sha256 of canonical JSON `{ cli, model, effort, prompt, escalations, shadow, persistent, maxTurns, idleTtlMin }`.
- `specHash`: if `plan.spec` is set and the referenced project-relative file exists on disk (stripping any `#anchor`), sha256 of its UTF-8 content; otherwise `null`.
- `goalHash`: sha256 of `plan.goal ?? ''`.

### 3.2 Hard Reset Triggers (Set `shift.sessionId = null`, Record `resetReason`)

Before attempting to resume an existing `autopilot.shift`, AIDE MUST reset (`sessionId = null`) with an explicit `resetReason` if **ANY** of the following holds:
1. `shift.inFlight` is non-null (previous process crashed or ended with an uncertain CLI transcript).
2. `shift.planRevision !== plan.revision` (plan was edited).
3. `shift.configHash !== currentConfigHash` (CLI, model, effort, prompt, or orchestrator settings changed).
4. `shift.specHash !== currentSpecHash` (the plan's `spec` file changed on disk).
5. `shift.phase !== (targetTask.phase ?? null)` (phase / vertical slice boundary changed).
6. `shift.turns >= maxTurns` (default 12).
7. `Date.now() - Date.parse(shift.lastUsedAt) > idleTtlMin * 60_000` (idle TTL expired).
8. Account drift: `accountSnapshot` reports `reliable === false`, or `accountId !== shift.accountId`, or `switchedAt !== shift.accountSwitchAt`.

Additionally, AIDE MUST immediately clear `shift.sessionId = null` (recording `endedReason` on `lastShiftNote` if present, without clearing `unreviewed`) whenever:
9. `hold()` is called for **any** reason (`checkpoint`, `review_due`, `wake`, `run_failed`, `paused`, `outside_run`, `shadow`, `orchestrator_failed`, `stuck`, `finished`).
10. `plan_run` executes a `redecide: true` or detects a superseded/rejected shadow decision.
11. **Non-transactional CLI outcome (critical!):**
    - The CLI call is cancelled (`slot.cancelled`),
    - An escalation call loses the "first answer wins" race (user or Strategist already answered),
    - `manager.answer()` rejects the Orchestrator's escalation answer,
    - `staleDecisionReason(...)` discards a `next` decision before `startStep()`,
    - A post-call account check shows the CLI's account switched *during* the call!
    In **all** of these cases: destroy `sessionId = null`, clear `inFlight = null`, and do **NOT** overwrite `autopilot.lastShiftNote` with the discarded turn's `shiftNote`!

When `specHash` or `goalHash` changes relative to `autopilot.lastShiftNote`, discard `autopilot.lastShiftNote` as stale so outdated shift notes do not mislead a rewritten plan.

### 3.3 Pre-Call `inFlight` Marker & Post-Acceptance Commit

1. Before invoking the CLI in `consult()`: persist `shift.inFlight = { decision: number, startedAt }` to `autopilot.json` and increment `turns` for each actual CLI invocation (including schema-validation retries).
2. On `recover()` at project open: if `autopilot.shift?.inFlight` is set, clear `sessionId = null` and `inFlight = null` immediately so recovery never resumes a partial/uncertain session.
3. Only **after** AIDE accepts and commits the decision (e.g., `next` passed freshness check and `startStep` started, or `wake` accepted, or `shadow` saved, or escalation `answer`/`escalate` accepted):
   - Clear `inFlight = null`,
   - Persist `sessionId` (unless this turn itself triggers `hold()` like `wake`/`shadow`, in which case `sessionId` becomes `null`!), `turns`, `lastUsedAt`, and update `autopilot.lastShiftNote` with the accepted turn's clipped `shiftNote`.

### 3.4 Resume Failure & `prompt_too_large` Fallback

If a **resumed** CLI call (`resumeSessionId` was set) fails with `prompt_too_large` or a resume/session failure (any non-cancelled CLI failure while resuming an existing session):
- Clear `sessionId = null` and record `resetReason` (e.g. `prompt_too_large` or `resume_failed`),
- Rebuild the full fresh-bootstrap prompt (for a new `shiftId`) and perform **at most ONE** automatic fresh attempt in the same decision call (recording a new `input.jsonl` entry in the same `decisions/<n>/` directory),
- If the fresh attempt also fails, report normal `orchestrator_failed` / forward escalation.

---

## 4. UI, Remote View, and Documentation

### 4.1 Desktop Pipeline Tab (`src/renderer/src/components/pipeline/PlanView.tsx`) & Remote Page (`src/main/remote/pipelinePage.ts`)

All UI text strictly in English:
- Keep individual numbered Orchestrator calls (`decisions/<n>/`) separate and inspectable as before.
- Show compact shift metadata on Orchestrator journal entries and decision headers when present: e.g. `shift #2 · turn 3 (resumed)` or `shift #2 · turn 1 (reset: plan revision changed)`.
- In the plan header / status line, show `persistent` (and active `shift #N · M/K turns` when a shift session is alive).

### 4.2 Documentation

- Update `docs/plan-mode-spec.md` and `resources/docs/plan-guide.md` to document `orchestrator.persistent`, `maxTurns`, `idleTtlMin`, shift lifecycle, `shiftNote`, verified adapters, and transactional reset rules.
- Mark this spec's Status line as `implemented` when Task 3 completes.

---

## 5. Verification & Implementation Order

1. **Task 1 (`persistent-orch-schema-state`)**: §1 — `PlanOrchestrator` opt-in fields, `OrchestratorShiftState` & `ShiftNoteRecord` types, `planFile.ts` validation/serialization, `planTools.ts` MCP schema, `PlanEnvironment.accountSnapshot` & `supportsPersistentCli` wired in `src/main/pipeline/index.ts`, backward-compatibility tests.
2. **Task 2 (`persistent-orch-engine`)**: §2 & §3 — unified `PERSISTENT_ORCHESTRATOR_ROLE`, `shiftNote` schema option, bootstrap vs resumed delta prompts, `inFlight` recovery, all hard reset triggers & transactional discard rules, post-call account drift check, one-shot fresh fallback on resume failure / `prompt_too_large`, journal metadata, comprehensive unit tests, and opt-in live test `src/main/pipeline/plan/orchestratorPersistence.live.test.ts` covering `decision(machine A) → escalation → retry → decision(machine B)`.
3. **Task 3 (`persistent-orch-ui-docs`)**: §4 — Desktop `PlanView.tsx` & Remote `pipelinePage.ts` shift/turn/reset labels (all English), update `docs/plan-mode-spec.md`, `resources/docs/plan-guide.md`, mark `docs/persistent-orchestrator-spec.md` implemented, unit tests.
