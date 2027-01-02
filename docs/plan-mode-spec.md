# Plans

A plan is what a project moves along and what shows its progress. AIDE owns the plan as an
object; it does not wrap each harness's own planning mode. A model may think in its own plan
mode, but what it hands over is the same JSON file.

Status: implemented. The agent-facing guide is `resources/docs/plan-guide.md`
(the `aide_guide` tool with `topic: "plan"`); orchestration is `docs/pipeline-orchestration-plan.md`.

## Roles

| Role | What it is | What it does |
|---|---|---|
| **Strategist** | An interactive agent in a CLI tab, with the long context | Writes and changes plans, answers run escalations, handles what the Orchestrator wakes it for |
| **Orchestrator** | A headless read-only agent: a new session per call by default, or one bounded shift session when `orchestrator.persistent: true` | Wakes when a plan step ends, checks it against the whole plan, starts the next step's pipeline or wakes the Strategist. When the plan lets it, answers escalations inside a step's run or passes them on. Never changes the plan, never stops a run |
| **AIDE** | Deterministic code | Keeps the order of tasks, starts machines, writes statuses, stops the plan |
| **Pipeline** | A machine run | Does one task |

Machine files send a decision to `agent` (the default) or `user` (`escalateTo`, gate
`to`). `agent` is the Orchestrator when the run is a step of the plan's autopilot and the
plan lets it answer that kind, the Strategist otherwise. Engine 5 and older called it
`orchestrator`; runs from then are read with "orchestrator" as the Strategist. Answers and
instructions are recorded as by `strategist`, `orchestrator` or `user`.

## The plan file

`aide/plans/<id>.json`. Whether it is committed is the project's choice: AIDE never stages it,
since many repositories forbid files of tools. AIDE writes it, through MCP tools and the plan tab; nobody
maintains its formatting by hand. A hand edit is picked up at the next read; an invalid file is
shown as an error and AIDE refuses to write to it until it is fixed.

```json
{
  "id": "rendered-preview",
  "title": "Rendered preview",
  "goal": "Show rendered artifacts next to Edit and Diff",
  "spec": "docs/rendered-preview-spec.md",
  "state": "approved",
  "revision": 4,
  "orchestrator": {
    "cli": "claude-code",
    "model": "<id>",
    "effort": "low",
    "prompt": "Check that the step met its acceptance and that the next task still applies.",
    "maxUnreviewed": 5,
    "shadow": true,
    "escalations": ["step", "limit"],
    "persistent": false,
    "maxTurns": 12,
    "idleTtlMin": 720
  },
  "tasks": [
    {
      "id": "csp",
      "title": "Protocol and CSP for project files",
      "status": "pending",
      "phase": "Viewer",
      "after": ["kinds"],
      "machine": "code-feature",
      "params": { "scope": ["src/main/**"] },
      "spec": "docs/rendered-preview-spec.md#csp",
      "acceptance": ["Images from the project load in Render view"],
      "checkpoint": false
    }
  ],
  "followups": [{ "id": "f1", "text": "Finding", "from": "csp", "at": "2026-10-30T12:00:00.000Z" }]
}
```

- `state`: `draft | approved | done | dropped`. Newly created plans (`plan_create`) start in
  `approved` (ready to use, with optional `activate?: boolean` defaulting to `true` when no plan
  is active; show the plan to the user before calling `plan_run`). Legacy plan files on disk with
  `state: "draft"` remain readable and are automatically promoted to `approved` (incrementing
  `revision`) on `plan_activate` or `plan_run`; `done` and `dropped` plans cannot be activated.
- Task `status`: `pending | done | blocked | dropped`, with an optional `reason`. Live states
  (running, waiting on a decision) are never in the file: they come from the run.
- Task `milestone?: boolean`: marks an unexpanded coarse future slice placeholder for
  rolling-horizon planning (`docs/rolling-horizon-planning-spec.md`). A milestone task must not
  set `machine`, `params`, or `status: "done"` (`pending`, `blocked`, and `dropped` are valid).
  In `planOutline()` / `planDetail()`, pending milestones render with `[◇]` instead of `[ ]` and
  carry a `[milestone]` tag.
- `revision` counts edits by the Strategist and the user. AIDE's own status writes and follow-ups
  do not count, so a run finishing never fails the next `plan_edit`.
- Long reasoning does not belong in JSON. `spec` points at a document: on a task, the
  task's description; on the plan, where the whole plan is going.

Files under `aide/plans/` are left out of the run's diff, its changed files, the dirty-tree
warning and the commit coverage check: a plan edit is not part of a run's work.

## Per-user state

`.aide/users/<user>/plans/`:

```
active.json                    which plan is active
<planId>/autopilot.json        autopilot state of that plan
<planId>/journal.jsonl         decisions, runs, attentions, notes
<planId>/decisions/<n>/        run dir and transcript of each Orchestrator call
```

One plan is active per user per project. The pointer is per-user so collaborators on a shared
folder do not switch plans for each other. Activating does not start anything. Switching is
refused while the autopilot of the current plan is working; progress of the plan left behind
stays, because statuses are in its file and its autopilot state is per plan.

## Editing

`plan_edit(planId, baseRevision, ops[])` applies a batch atomically; every batch is validated at
once (unique ids, known dependencies, no cycles), so there is no separate validate step.

| Op | Effect |
|---|---|
| `add` | Add a task, optionally `before` another |
| `update` | Change fields of a task, including its status |
| `move` | Change a task's position |
| `split` | Replace a task with several; each inherits its `phase`, `spec` (unless overridden), and dependencies besides its own `after`, and its dependants wait for the last one. Does not copy `milestone: true` to children unless a child sets it explicitly. Returns `replacedAcceptance` (and a warning if no child sets `acceptance`) when replacing a task that had `acceptance` |
| `drop` | Set `dropped` with a reason |
| `set` | Change `title`, `goal`, `spec`, `orchestrator` |
| `dismiss` | Remove a follow-up |

The task a running step works on cannot be changed. To turn a milestone into a single concrete task,
use `update` to clear `milestone: null` and set `machine`. The result carries the new revision and the
changed tasks, not the whole plan.

## Progress: facts, not self-reports

`pipeline_start` takes an optional `planTask: {plan, task}`. Linking directly to a task with
`milestone: true` is rejected until the Strategist expands it with `plan_edit` (`split`) or clears
`milestone`. For a concrete task linked this way:

- The last commit step of the machine marks the task `done` and adds the run's non-blocking
  findings to `followups` in the working tree, and gives the task's commit a
  `Plan-Task: <plan>/<task>` trailer. The plan file is not staged; the commit prep agent does no
  plan bookkeeping.
- If the run ends with success without such a commit, the task is marked `done` in the working
  tree.

Progress counts concrete non-dropped tasks in `done` and `total`, and counts open milestones
(`milestone: true`, status neither `dropped` nor `done`) separately in `milestones`:

- When `milestones === 0`, progress displays as `done/total` and percentage is
  `Math.round(done * 100 / total)` (or `0` when `total === 0`).
- When `milestones > 0`, progress displays as `done/total (+N slice)` / `done/total (+N slices)`
  (or compact `done/total (+N)` in narrow surfaces such as the status bar sensor and pipeline tab),
  and percentage uses `denom = total + milestones` capped at `99%`
  (`Math.min(99, Math.round(done * 100 / denom))`) so rounding boundaries never show `100%` while
  unexpanded slices remain.

## Autopilot

`plan_run(planId?, note?)` starts the autopilot of the active plan, `plan_pause` holds it after
the current step.

```
plan_run ─▶ Orchestrator (new session) ─▶ next ─▶ pipeline of the task ─▶ run ends ─┐
                 ▲        │                                                         │
                 │        └▶ wake ─▶ plan_attention, plan holds                     │
                 └──────────────────────────────────────────────────────────────────┘
```

**Code can only wake the Strategist; only the model can say continue.** AIDE holds the plan and
sends `plan_attention`, without a model call, when a run failed; the next task has `milestone: true`
(`milestone` attention); the next task has no machine, or its machine is unknown or invalid; a task
with `checkpoint: true` ended; `maxUnreviewed` tasks (default 5) ended in a row since the
Strategist last acted (deferring to `milestone` when the next ready task is a milestone, while an
explicit `checkpoint: true` on the finished task still fires first); or no task is left. A failed
or invalid Orchestrator answer also wakes it. Escalations inside a run go to the Strategist as
before.

### Rolling-horizon planning

Plans support rolling-horizon hierarchical planning (`docs/rolling-horizon-planning-spec.md`) on top
of the flat ordered `tasks[]` array without changing pipeline machines or `ENGINE_VERSION`:

1. **Stable top-level `spec` with Requirements Ledger**: capture the overall goal, a compact numbered
   requirements/capabilities checklist (`REQ-*`), explicit `Non-Goals`, and coarse vertical slices
   (defer implementation breakdown, not product requirements).
2. **Concrete active slice + vertical milestones + final `spec-audit` milestone**: expand only the
   currently active slice into 3–5 concrete tasks (`machine`, `spec`, `acceptance`), represent future
   slices as `milestone: true` placeholders with observable vertical `acceptance` chained via
   `after`, and end multi-slice plans with a closing `spec-audit` milestone to check full spec
   coverage with fresh eyes.
3. **Ground-truth expansion & acceptance conservation**: when autopilot reaches a milestone, AIDE
   holds with non-quiet `plan_attention` kind `milestone` (surfacing the milestone's `spec`,
   `acceptance`, and open `followups`) without invoking the Orchestrator. The Strategist inspects the
   real codebase state, triages `followups`, updates the spec if needed, expands the milestone via
   `plan_edit` (`split`) preserving every acceptance item (`split` inherits `spec` and echoes
   `replacedAcceptance` / warns if children omit `acceptance`), and resumes with `plan_run`.
4. **Refusal → Regenerate tail**: the Orchestrator role instructs it not to treat `[milestone]`
   entries as missing `machine`, to `wake` if a required behavior or spec criterion was silently
   omitted/stubbed or left uncovered, and to `wake` / `escalate` instead of forcing workarounds when
   codebase reality contradicts the remaining tasks of the active slice. On structural refusal
   (`plan_wrong` / `blocked`) or mismatch wake, the Strategist regenerates the remaining tail of
   the slice atomically (`drop` stale pending tasks + `add`/`split` fresh tasks).
5. **Final coverage & follow-up check**: when the last task finishes, the `finished` hold reason
   surfaces any untriaged open `followups` and reminds to verify end-to-end coverage against
   `plan.spec` if a final spec audit has not yet run.

### The Orchestrator's call

A fresh session, read-only, no MCP, 15 minutes. The prompt starts with `orchestrator.prompt`, which
says what to check and when to wake; generated facts follow: the plan's title, goal and `spec`,
every task with its spec, acceptance and machine, the open follow-ups, the last report, commits
made outside the plan (per repo, prefixed `web: ` with several; none where AIDE does not commit,
see `pipeline-git-modes-spec.md` §6), the journal (including its own earlier answers to escalations) and the
Strategist's note. It may read the project's files. The answer's schema is generated from the next
machine's params that the plan leaves open:

```json
{ "verdict": "next", "reason": "…", "proposal": "", "handoff": "…", "params": { "taskSpec": "…" } }
{ "verdict": "wake", "reason": "…", "proposal": "Split csp in two", "handoff": "", "params": { "taskSpec": null } }
```

AIDE validates the params against the machine (a param written in the plan wins) with one retry in
the same session, then starts the run. The task's title, spec and acceptance and the `handoff` reach
every step of the run as a run instruction.

### Escalations inside a step

`orchestrator.escalations` lists the kinds (`step`, `gate`, `limit`, `engine`) the Orchestrator
answers first in a run the autopilot started. An escalation for `agent` of such a kind is then
not announced to the Strategist (its event is quiet). AIDE calls the Orchestrator, numbered with
the plan's decisions, with the plan as above, the task, the run so far (compact report), the
earlier decisions of the run, the escalation's message and the output of the step visit that
raised it:

```json
{ "verdict": "answer", "action": "retry", "text": "Create the file; the spec means src/new.ts.", "reason": "…", "proposal": "" }
{ "verdict": "escalate", "action": null, "text": "", "reason": "…", "proposal": "Drop the file from the spec" }
```

- `action` is one of the escalation's actions without `stop`: the Orchestrator never ends a run.
- `answer` is given as `pipeline_answer` would, by `orchestrator`; its text reaches every later step.
- `escalate`, an unusable answer or a failed call announce the escalation to the Strategist, with
  `orchestrator: { status, reason, proposal }` in the event.
- Shadow mode: the answer is not given; the escalation goes to the Strategist with `wouldAnswer`.
- After three answers to escalations of the same step in a run, AIDE passes the next one on
  without a call: a step that keeps coming back needs more than another answer.
- When `run.params` defines `scope`, escalation prompts also include `## Scope & changed files`
  comparing `params.scope` against the run's changed files (excluding `aide/plans/`).
- For `limit` escalations (`docs/orchestrator-limit-visibility-spec.md`), both stateless and
  persistent (bootstrap and resumed) turns additionally include:
  - `## Loop iteration history`: ordered `Iteration 1..N` reconstructed from `RunState.history`,
    loop leaf membership, per-visit outputs (`outputs/<node>-<visit>.json`), check failures,
    every reviewer visit's verdict and `blocking[]` findings, concise summaries, and prior retry
    instructions clipped to 800 characters (bounded to 16,000 characters while preserving the newest
    iterations).
  - `## Loop convergence signals`: factual signals for forward progress vs stagnation/regression
    along the loop chain, persistent reviewer divergence (`>= 2` consecutive recent iterations
    where upstream reviewer(s) accepted while the same downstream reviewer rejected), out-of-scope
    file drift, and Orchestrator answers used on the loop out of the per-step cap of three.
  - `## Loop limit escalations` guidance (injected on `kind === 'limit'` turns only), directing
    the Orchestrator to `"retry"` only when converging on a narrow in-scope defect and to
    `"escalate"` on contradiction/flip-flop, complexity spirals, synthetic out-of-spec edge cases,
    scope creep, or persistent reviewer divergence.
- Decisions a machine addresses to `user`, and runs outside the autopilot, never reach it.
- Whoever answers first wins: an answer from the user or the Strategist while the Orchestrator
  decides makes its answer void (noted in the journal). When the run ends, the call is cancelled;
  when AIDE restarts, the escalation is announced again and the Orchestrator asked again.

The escalation records what the Orchestrator did (`orchestrator` on the escalation in the run
state); views say whom it waits for. The autopilot state has `answering` while a call runs.

### Persistent Orchestrator shifts (opt-in)

By default (`orchestrator.persistent` omitted or `false`), every Orchestrator call runs in a fresh
session with byte-identical prompts, roles and schemas. Plans can opt into shift-scoped session
persistence (`docs/persistent-orchestrator-spec.md`) with three optional fields on `orchestrator`:

- `persistent?: boolean` (default `false`): reuse one read-only CLI session (`resumeSessionId`)
  across a bounded shift of between-task decisions and in-run escalations.
- `maxTurns?: number` (positive integer, default `12`): maximum actual CLI invocations (including
  schema-validation retries and escalation answers) inside one shift before AIDE forces a fresh
  shift. `maxUnreviewed` remains the separate task-review cap and is never reset by internal shift
  resets.
- `idleTtlMin?: number` (positive integer, default `720`, i.e. 12 hours): maximum idle gap between
  turns of the same shift before AIDE starts a fresh shift.

**Verified CLI adapters:** Because headless resume semantics vary across CLIs, persistent mode only
activates for verified adapters — default allowlist `claude-code`, `codex`, `antigravity`
(overridable via `PlanEnvironment.supportsPersistentCli` in tests). If a plan enables
`persistent: true` with an unverified CLI, AIDE falls back gracefully to stateless mode and records
a single journal `note` explaining why.

**Shift lifecycle and `shiftNote`:**
- Persistent mode uses one unified read-only role (`PERSISTENT_ORCHESTRATOR_ROLE`) for both
  between-task decisions and in-run escalations while keeping `decisionSchema` and
  `escalationSchema` separate per turn.
- Every turn requires a rewritten `shiftNote` field (concise summary of codebase/spec observations,
  open risks and non-obvious decisions, deterministically clipped to 800 characters).
- `autopilot.json` stores `shift` (`OrchestratorShiftState`) and `lastShiftNote` (`ShiftNoteRecord`)
  separately so the last accepted note survives clean or sudden session resets. Each decision entry
  in `journal.jsonl` records optional `shiftId`, `turn`, `resumed`, and `resetReason` while keeping
  numbered call directories (`decisions/<n>/`) separate.
- A fresh shift bootstrap sends the full prompt and, when `lastShiftNote` matches the current plan's
  `specHash` and `goalHash`, includes a `## Previous Orchestrator shift note` section (from the
  immediately preceding shift only, never chained). When `specHash` or `goalHash` changes, the stale
  `lastShiftNote` is discarded.
- A resumed turn sends a compact delta prompt: an explicit turn header declaring the turn type
  (between-task decision vs escalation) and superseding earlier turns, compact current plan state
  (revision, task statuses, follow-ups, next task), the new run report or escalation details,
  commits outside the plan, factual records of any user/Strategist answers and notes since the last
  turn, and the current turn's `## Output` schema contract.

**Transactional safety and hard reset rules:**
- Before launching a CLI call, AIDE persists `shift.inFlight = { decision, startedAt }` and
  increments `turns`; `inFlight` is cleared and `sessionId` / `lastShiftNote` are committed only
  after AIDE accepts the outcome. On project open, `recover()` immediately invalidates any leftover
  `inFlight` shift (`in_flight_recovery`).
- Before resuming an existing shift, AIDE resets (`sessionId = null`) and starts a new shift with an
  explicit `resetReason` if any of the following changed or expired: `inFlight` is set,
  `plan.revision` changed, the orchestrator config fingerprint (`configHash`) changed, the plan's
  `spec` file content hash (`specHash`) changed, the task `phase` changed, `turns >= maxTurns`,
  idle time exceeded `idleTtlMin`, or the CLI account check (`accountSnapshot` via
  `currentAccount`/`lastAccountSwitch`) is unreliable or switched accounts.
- AIDE also immediately clears `shift.sessionId = null` (never resetting `unreviewed`) on any
  `hold()` (`checkpoint`, `review_due`, `wake`, `milestone`, `run_failed`, `paused`, `outside_run`,
  `shadow`, `orchestrator_failed`, `stuck`, `finished`), on `plan_run` with `redecide: true` or a
  superseded
  shadow decision, and on any non-transactional outcome (cancelled call, lost escalation race,
  rejected escalation answer, stale `next` decision, or post-call account switch during the call).
  On non-transactional discards, `lastShiftNote` is never overwritten with the discarded turn's note.
- If a resumed CLI attempt fails (non-cancelled, including `prompt_too_large` or resume errors),
  AIDE clears `sessionId`, rebuilds a full fresh-bootstrap prompt for a new shift, and performs at
  most one automatic fresh attempt inside the same decision call.

### Shadow mode

With `orchestrator.shadow`, a `next` decision is not carried out: the plan holds, and `plan_attention`
carries the decision. `plan_run` carries it out, unless the plan's revision changed or `redecide: true`
is passed, when the Orchestrator is asked again. Use it to see how well the Orchestrator's judgement
holds before letting it go on alone.

### Runs outside the plan

`pipeline_start` without `planTask` touches nothing in the plan. While a plan step runs it is refused
as any second run is; `plan_pause` first. If the Orchestrator is deciding when such a run starts, the
call is cancelled and the plan holds. A held plan resumes only on `plan_run`, and the next Orchestrator
sees the commits made since the last step.

## Waiting

`pipeline_wait` always returns flat JSON: either a delivered `PipelineEvent` (`{ id, runId, type, at, data }`),
or a `{ type: 'user_input' | 'timeout' | 'short_cache', since, ... }` object. Without `runId`, it waits for
every event of the project that needs the Strategist, including `plan_attention`. A wait scoped to a run, and
`pipeline_start` / `pipeline_answer` / `pipeline_resume` with `wait` or `aide-pipeline wait/events --run`,
returns that run's events and `plan_attention`, which is a project-level event whatever its `runId` says;
events of other runs do not reach it. `pipeline_start`, `pipeline_answer`, `pipeline_resume`, and `plan_run`
capture the project-wide `lastProjectEventId` as `since` before acting and return pure JSON containing `since`
(and, when `wait` is passed, the wait payload nested under `event`), so a `plan_attention` raised earlier is
not returned as the new action's next event. Callers advance `since` to each delivered event's `id` and keep
the same `since` after `timeout` or `user_input`. The result of a step that went well is not such an event,
nor is an escalation the Orchestrator answers. An event that was dealt with since it was emitted (the
escalation answered, the plan continued with `plan_run`, the run resumed) is marked resolved and not handed
out again, so a wait from an old `since` does not return it.

Every significant event either goes to a live wait or stream that covers it, or `EventRelay` types
it into the Strategist's terminal once that tab is idle. Whether anybody received it is decided per
event: a wait scoped to another run does not count, and neither does a wait whose call was cancelled
(`notifications/cancelled`), whose connection closed, or whose response could not be written. The
outcome of each event is recorded in the diagnostics trail (`pipeline-event-delivery`, see
`docs/crash-diagnostics.md`).

The wait is capped at 50 minutes, under the 1-hour prompt-cache lifetime: a timeout is a cheap read
that keeps the cache warm, while a cold wake rewrites the context at twice the input price. A
timeout returns a flat JSON `timeout` object (`{ type: 'timeout', since, state, action: 'wait_again', summary }`)
with one line of state and tells the agent to wait again (or `{ type: 'short_cache', since, action: 'stop_waiting', summary }`
when the prompt cache lives only 5 minutes); AIDE does not stop waking it during a long task,
because corrections are frequent and ticks stay cheap once run context bypasses the Strategist.

The exception is a 5-minute cache (Claude Code in usage overage): every tick would then be a full
write. When the last call of the waiting Claude Code session wrote its cache with the 5-minute TTL
only, the timeout tells the agent to stop waiting; events reach it as typed messages (`EventRelay`).

## Views

The plan is the parent of the pipeline. The desktop pipeline tab is there as soon as the project has
a plan: the plans and the active plan's tasks on the left, the run on the right. A task's history
lists the Orchestrator's calls and the runs; a run opens with its whole step tree, transcripts and
report, and each numbered Orchestrator call (`decisions/<n>/`) stays separate and opens as its
transcript and answer, live while it runs. For persistent plans, both the desktop plan header and
the remote page show `persistent` (plus active `shift #N · M/K turns` while a shift session is
alive), and individual Orchestrator journal entries and decision headers show compact shift metadata
when present (e.g. `shift #2 · turn 3 (resumed)` or `shift #2 · turn 1 (reset: plan revision changed)`).
The remote pipeline page shows the same above the current run: tasks, their history, the step visits
of each run, the transcript of any visit and any Orchestrator call, and it can continue, pause
and activate (including auto-promoting legacy `draft` plans). Both desktop and remote views render pending milestones with `◇` in `#9cdcfe`,
an inline `milestone` badge, and an expanded slice-expansion hint, treat `milestone` attention as
non-quiet (`Milestone ready to expand`), format progress with open slices when `milestones > 0`, and
apply the `99%` progress-bar cap while unexpanded slices remain.

## Measurements behind the wait

An Opus 5.5 session in a real project, context 167k, 194 idle ticks (2026-10-30): one tick is two API
calls (Claude Code moves an MCP call that lasts over 120 s to the background and the model answers
again), about $0.09 at list price; a cold wake writes about 137k at twice the input price, about $1.10.
