# AIDE Plans

A plan is what a project moves along and what shows its progress. It is a JSON
file, `aide/plans/<id>.json`, that AIDE writes; you change it with tools, never
by hand. Think the way you think best, in your client's own plan mode if it has
one; what you hand over is this plan.

If your client's plan mode forbids tool calls that change something, finish
planning, leave that mode, then call `plan_create`.

## Who does what

- **Strategist** (you): writes and changes the plan, answers what the runs and
  the Orchestrator bring you, talks to the user.
- **Orchestrator**: a headless read-only agent (a new session per call by
  default, or a bounded persistent shift session when
  `orchestrator.persistent: true` is set). It wakes when a task ends, checks all
  is well against the prompt you wrote into the plan, and starts the next task's
  machine or wakes you. When the plan lets it, it also answers the escalations
  inside a task's run (a blocked implementer, a loop at its limit) and passes on
  to you what it cannot decide. It never changes the plan and never stops a run.
- **AIDE**: keeps the order, starts machines, marks tasks done, holds the plan.

## Writing a plan

1. Read the project and agree the goal with the user.
2. Make sure machines exist for the work (`pipeline_list`, `aide_guide` with `topic: "pipeline"`).
3. `plan_create` with the tasks: the plan is created ready to use
   (`state: "approved"`). Give it a `goal` and, for more than a few tasks, a
   `spec`: the document that says where the whole plan is going. The
   Orchestrator reads both with every decision. Pass `activate: true` or
   `activate: false` to control activation; when omitted, AIDE activates the
   new plan automatically if no plan is currently active (otherwise it stays
   inactive and you can switch later with `plan_activate`). If activation
   cannot proceed (for example, another plan's autopilot is busy), `plan_create`
   still succeeds and returns `active: false` with `activateError`.
4. Show the plan to the user before calling `plan_run`. If another plan was
   active and you are ready to switch, call `plan_activate`. (Legacy plan files
   on disk with `state: "draft"` are automatically promoted to `"approved"` on
   activation or `plan_run`.)
5. Once they agree: `plan_run` with `wait`, or walk it by hand with
   `pipeline_start` and `planTask`.

### Tasks

```json
{
  "id": "csp",
  "title": "Protocol and CSP for project files",
  "phase": "Viewer",
  "after": ["kinds"],
  "machine": "code-feature",
  "params": { "scope": ["src/main/**"] },
  "spec": "docs/rendered-preview-spec.md#csp",
  "acceptance": ["Images from the project load in Render view"],
  "checkpoint": false
}
```

- **Write each task so someone who knows nothing can do it.** The Orchestrator
  and the step agents do not have your context. What you know must be in `spec`
  and `acceptance`, not in your head.
- **Long text goes into a document** and `spec` points at it. Your reasoning
  belongs there too.
- `machine` is required for the autopilot: a task without one wakes you. Params
  you fix in `params` win; the Orchestrator fills the ones you leave open from
  the spec and the last step.
- `checkpoint: true` wakes you after the task. Put one where a wrong turn would
  be expensive: the end of a phase, the first task of a new kind. The Orchestrator
  sees one step at a time and cannot notice a slow drift; you can.
- `milestone: true` marks an unexpanded future slice placeholder. A milestone
  must not set `machine`, `params`, or status `done` (`pending`, `blocked`, and
  `dropped` are valid). When a milestone becomes the next task, AIDE holds with
  `plan_attention` kind `milestone` without calling the Orchestrator so you
  inspect ground truth and expand it with `plan_edit` (`split`). Open milestones
  are counted separately in progress (`done/total (+N slices)`), and the
  progress bar caps at `99%` while any open milestone remains.

### Rolling-horizon planning (for larger work)

For multi-phase or larger work, avoid planning dozens of fragile leaf tasks up
front. Defer **implementation breakdown** (HOW), not **product requirements**
(WHAT). Use a top-down rolling-horizon workflow:

1. **Stable spec with Requirements Ledger, `Non-Goals`, and vertical slices**:
   write a top-level `spec` document containing:
   - a compact numbered **Requirements Checklist** (`REQ-1`, `REQ-2`, …) of
     concrete capabilities and user-visible outcomes (so essential details are
     fixed up front without freezing fragile file-level tasks),
   - explicit **`Non-Goals`** (what stays out of scope), and
   - coarse **vertical slices** (end-to-end user scenarios, not isolated
     horizontal layers).
2. **Concrete active slice + vertical milestones + final `spec-audit` milestone**:
   expand only the active slice into 3–5 concrete tasks (`machine`, `spec`,
   `acceptance`). Represent future slices as `milestone: true` tasks (no
   `machine` or `params`) chained via `after`, giving each milestone observable
   vertical `acceptance` criteria tied to the spec's `REQ-*` items. End
   multi-slice plans with a final `spec-audit` milestone (or `checkpoint: true`
   audit task) dedicated to end-to-end spec coverage verification.
3. **Ground-truth inspection & acceptance conservation before `split`**: when
   `plan_attention` kind `milestone` arrives (which includes the milestone's
   `spec`, `acceptance`, and any open `followups`), read the actual codebase
   state, triage open `followups`, update the spec if reality diverged, and
   expand the milestone with `plan_edit` op `split`. Ensure every milestone
   `acceptance` item is preserved across the expanded child tasks (or explicitly
   deferred to a follow-on milestone / dropped with a reason). `split` inherits
   `phase` and `spec` (unless overridden), rewires downstream `after` references
   to the last child, and echoes `replacedAcceptance` (plus a warning if no
   child specifies `acceptance`). Then resume with `plan_run`.
4. **Refusal → Regenerate tail**: if a step reports `plan_wrong` / `blocked`
   due to a structural mismatch, or the Orchestrator wakes you because codebase
   reality diverged from the remaining slice (or omitted a required spec
   behavior), do not patch stale tasks one by one. Regenerate the remaining tail
   of the active slice atomically in a single `plan_edit` batch (`drop` stale
   pending tasks with a reason + `add`/`split` fresh tasks grounded in current
   code).
5. **Final Spec Coverage Audit**: at the closing `spec-audit` milestone, use a
   fresh read-only check comparing every `REQ-*` and `Non-Goal` in the top-level
   `spec` against the real codebase, UI, and tests (plus any remaining
   `followups`). Expand any discovered gaps into concrete tasks before letting
   the plan finish.

### The Orchestrator's prompt

```json
"orchestrator": {
  "cli": "claude-code",
  "model": "<a mid-size model>",
  "effort": "low",
  "prompt": "Check that the step met its acceptance and that the next task still makes sense after it. Wake the Strategist if the step changed something a later task relies on, or if the report shows a recurring finding.",
  "maxUnreviewed": 5,
  "shadow": true,
  "escalations": ["step", "limit"],
  "persistent": false,
  "maxTurns": 12,
  "idleTtlMin": 720
}
```

- Call `models_list` before choosing `orchestrator.cli` and `orchestrator.model`
  to inspect enabled CLIs and any user-configured shared model allowlist
  (`restricted: true`). Omit `model` to use the CLI's default (always allowed);
  never bypass disabled CLIs or allowlists by invoking another AI CLI via shell.
- The prompt says **what to check and when to wake you**. It is this plan's policy:
  stricter for a risky migration, looser for routine work.
- AIDE adds the facts: tasks, the last report, commits outside the plan, the
  journal, your notes.
- `shadow: true` shows you each decision instead of carrying it out; `plan_run`
  then carries it out. Start a project's first plan this way and turn it off once
  the Orchestrator's judgement holds (`plan_edit`, op `set`).
- `maxUnreviewed`: tasks in a row without you before you are woken anyway.
- `escalations`: the kinds of decision inside a run the Orchestrator answers first
  — `step` (a step asks, e.g. the implementer reports `plan_wrong`), `gate`,
  `limit` (a loop used up its iterations), `engine` (a step could not run). It
  answers `continue`, `retry` or `reject` with a text every later step reads, or
  passes the decision on to you with its reason and proposal. Decisions a machine
  addresses to the user never go to it. After it answered three escalations of the
  same step in a run, the next one comes to you. Without `escalations` every
  decision comes to you. In shadow mode its answer is shown to you instead of
  being given. Say in the prompt what it may decide alone and when it must pass
  on: the prompt is the policy here too.

### Persistent Orchestrator shifts (opt-in)

Leave `persistent` omitted or `false` for the default stateless Orchestrator (a
fresh session on every call). Set `persistent: true` when you want the
Orchestrator to keep one read-only CLI session across a bounded shift of tasks
and in-run escalations:

- `persistent`: default `false`. Enabled only for verified CLI adapters
  (`claude-code`, `codex`, `antigravity`). With an unverified CLI, AIDE falls
  back gracefully to stateless mode and records a single journal note.
- `maxTurns`: positive integer, default `12`. Maximum actual CLI invocations
  (including schema-validation retries and escalation answers) in one shift
  before AIDE starts a fresh shift. `maxUnreviewed` remains separate and is
  never reset by internal shift resets.
- `idleTtlMin`: positive integer, default `720` (12 hours). Maximum idle gap
  between turns of the same shift before AIDE starts a fresh shift.
- **Shift lifecycle and `shiftNote`**: in persistent mode, AIDE uses one unified
  read-only role across between-task decisions and in-run escalations while
  keeping their output JSON schemas separate per turn. On every turn, the
  Orchestrator rewrites a concise `shiftNote` (clipped to 800 characters). AIDE
  stores the last accepted `shiftNote` separately from the CLI session so a new
  shift receives the immediately preceding shift's note (when `spec` and `goal`
  have not changed). Resumed turns receive a compact delta prompt with the
  current plan state, new run report or escalation, outside commits, your latest
  answers/notes, and the current turn's output contract.
- **Automatic resets**: AIDE automatically starts a fresh shift (and records the
  reset reason) whenever `plan.revision` changes (`plan_edit`), `orchestrator`
  settings change, the plan's `spec` file changes on disk, the task `phase`
  changes, `maxTurns` or `idleTtlMin` is reached, the CLI account switches or
  cannot be verified, the plan holds (`checkpoint`, `review_due`, `wake`,
  `milestone`, `shadow`, `paused`, `outside_run`, `run_failed`,
  `orchestrator_failed`, `stuck`, `finished`), `plan_run` runs with
  `redecide: true` or a superseded
  shadow decision, a prior call crashed in flight, or a call outcome is
  discarded (cancelled, lost escalation race, rejected answer, stale decision,
  or mid-call account switch — discarded turns never overwrite `shiftNote`). If
  a resumed call fails (including `prompt_too_large`), AIDE automatically runs
  at most one fresh-bootstrap retry inside the same decision call.

## While the plan runs

Wait with `pipeline_wait` **without `runId`**, passing the last event id you have
seen as `since`. A timeout returns one line of state and means nothing needs
checking: wait again. These reach you:

| Event | What to do |
|---|---|
| `plan_attention` | See `kind`, `reason`, `proposal`. Change the plan with `plan_edit` if needed, then `plan_run`. If you change nothing, say why in `note`: the next Orchestrator reads it and would otherwise wake you again |
| `escalation` | A decision inside a run: `pipeline_answer`, as always. One the Orchestrator passed on has `orchestrator` with its reason and proposal (`wouldAnswer` in shadow mode) |
| `run_paused`, `run_stopped` | As always; the plan goes on when the run ends |

`plan_attention` kinds: `wake` (the Orchestrator asks for you), `milestone` (an
unexpanded slice is ready to inspect and expand), `run_failed`, `checkpoint`,
`review_due`, `no_machine`, `stuck`, `orchestrator_failed`, `shadow`,
`finished`.

## Changing a plan

`plan_edit` with `baseRevision` and `ops`: `add`, `update`, `move`, `split`, `drop`,
`set`, `dismiss`. A batch is validated at once and applied all or nothing, so
errors come back in the call. You can edit at any time; only the task a running
step works on is locked. `split` gives every new task the parent's `phase`,
`spec` (unless overridden), and dependencies (besides its own `after`), rewires
downstream dependants to the last child, and echoes `replacedAcceptance` (plus a
warning if none of the new tasks set `acceptance`) when replacing a task that
had `acceptance`; it does not copy `milestone: true` to children unless a child
sets it explicitly (for example, concrete tasks plus a remaining follow-on
milestone). To turn a milestone into a single concrete task, use `update` to
clear `milestone: null` and set `machine`. Read with `plan_status` first:
`plan_get` with a `taskId` when you need more. The whole plan stays in your
context.

Review findings land in the plan's `followups` by themselves. Go through them at
checkpoints: turn them into tasks or `dismiss` them.

## Several plans

A project can have several plans; one is active for you, and it is the one views
show and `plan_run` walks. `plan_activate` switches, and a plan you leave keeps its
progress.

## One task outside the plan

`pipeline_start` without `planTask` touches nothing in the plan. While the autopilot
is on, `plan_pause` first: it holds after the current step. After your run,
`plan_run` continues, and the next Orchestrator sees your commits.

To do a plan task by hand, pass `planTask: {plan, task}`: its last commit marks the
task done, with a `Plan-Task` trailer. Work done without a run: `plan_edit` with
`update`, `fields: {status: "done"}`.

## What not to do

- Do not edit `aide/plans/*.json` directly, and do not have step agents touch it:
  AIDE marks tasks done and records findings itself. AIDE never stages the plan
  file; whether it is committed is the project's choice.
- Do not check on a run because time passed. AIDE tells you when something needs
  you.
