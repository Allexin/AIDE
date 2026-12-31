# Pipeline Account Pool

When a pipeline step stops on a CLI usage limit, AIDE can switch that CLI to
another saved account and resume the run by itself. Implemented in
`src/main/pipeline/accountPool.ts`; the switch itself is
`src/main/accounts/accountSwitch.ts`.

## Setup

In the Account Manager, every saved account has a checkbox: checked accounts are
the pool, switched to top to bottom (the ↑ / ↓ buttons set the order). Nothing is
switched while no account is checked.

- The active account does not have to be checked: AIDE switches away from an
  unchecked account to a checked one, and never back to an unchecked one.
- With one checked account that is also the active one there is nothing to
  switch to; the Account Manager says so under the list.
- The orchestrator is not told about accounts or switches: the setup is the
  user's, in the Account Manager, and a switch only goes on with the run. It is
  told when the pool cannot go on.

## What happens on a limit

Only pipeline runs trigger a switch (limits in interactive tabs are not detected), and only
a limit a step has just hit: after an AIDE restart the run waiting for a limit resumes by
itself at its time, and hitting the limit again then triggers the pool.
The engine stops the run with `run_stopped` (`reason: "usage_limit"`, `cli`,
`visitStartedAt`, `resumeAt` when the CLI said when the limit resets) and keeps the
step's session. When the CLI has checked accounts the event is `quiet` (engine dep
`accountPool` → `poolHandles`): it stays in the run's event log but does not wake
the orchestrator's `pipeline_wait` or event stream, nor is it typed into its tab.
The step's visit continues as the same record after the switch, and the limit
error is cleared from it once the step gets through. The pool queues switches
one at a time per `(scope, CLI)` — Standard projects share the `'global'` queue
for each CLI, while each isolated project has its own independent queue:

1. Skips the switch when AIDE changed this CLI's account after the step started —
   the limit belongs to the previous account — and only resumes the run.
2. Marks the active account exhausted until `resumeAt`, or until it is loaded by
   hand when the reset time is unknown. The active account is the saved one the
   CLI is logged in to, matched by its login (`currentAccount`): AIDE's record of
   the active account is stale after a login outside AIDE, and is corrected then.
   A login that is not a saved account marks nothing.
3. Loads the next checked account that is not exhausted. The current credentials
   are saved into the active account's record first, so a rotated token is kept —
   only when the login is that account's, so another login never overwrites it.
4. Notifies (`accounts:changed`) and restarts the CLI's tabs only within the
   matching scope when the CLI needs a restart for that scope:
   - **Standard projects (`'global'` scope):** notifies and restarts only
     non-isolated windows (never touching isolated projects).
   - **Isolated projects:** notifies and restarts only that isolated project's
     window (never touching Standard windows or other isolated projects). Isolated
     Codex sessions always run with `--no-daemon`, so isolated Codex tabs are
     restarted on switch even when the global `noDaemon` setting is off.
   An orchestrator in a restarted tab is not told: its cut-off `pipeline_wait`
   is replaced by the event messages AIDE types into an idle tab that is not
   waiting (see `eventRelay.ts`).
5. Records `account_switched` in the run (report, not the orchestrator feed),
   logs to the Log Panel (`Accounts`) and the diagnostics trail, and resumes the
   run. Pool `Accounts` log lines are scoped to matching windows: Standard
   rotations deliver to non-isolated windows and global log observers (never to
   isolated windows), while isolated rotations deliver only to that project's
   window (never to other windows or global remote log watchers) and redact
   isolated account names in the global diagnostics trail.

When every checked account is exhausted, the account that resets soonest — among
the checked ones and the active one — is loaded (if it is not already active), and
the run's automatic resume is moved to that time (`run_stopped` again, with
`rescheduled: true`, quiet as well). When no exhausted account reports a reset time,
or an account cannot be loaded, the run stays stopped until `pipeline_resume`, and
the pool announces a (not quiet) `run_stopped` so the orchestrator learns it.

Loading an account by hand (Account Manager or the Load Account menu) clears its
exhausted mark.

## Storage

Account storage is scoped:

- **Standard projects (`'global'` scope):** `<userData>/aide-accounts.db`,
  initialized eagerly at startup (with one-time legacy JSON migration).
- **Isolated projects:** `<project>/.aide/users/<userHash>/aide-accounts.db`,
  created lazily on first access without legacy JSON migration and closed when
  the project window closes (all remaining handles close on `will-quit`).

`poolHandles(cli, isolationCtx?)` checks only the database for the project's
scope; an isolated project never falls back to global pool accounts.

Table `accounts`: `in_pool`, `sort_order` (list and switching
order), `exhausted_at_ms`, `exhausted_until_ms` (null with `exhausted_at_ms` set:
until cleared). Columns are added to databases created before the pool.

## CLIs

Every CLI with an account system and a headless adapter takes part: Claude Code,
Codex, Cursor, Devin and OpenCode 2.

- **OpenCode 2** accounts are AIDE's, not OpenCode's own: an account is the set of
  active provider credentials (`credential` table, one per provider; a credential
  with `active` unset — migrated from OpenCode 1.x — is in effect while its provider
  has no active one, verified by the key OpenCode sends). Loading it
  logs out each of its providers' credentials and imports the saved one
  (`opencode auth logout` / `auth import --standalone`; `auth import` only adds
  unknown ids and a sole credential becomes active). A credential is sent over a key
  in `opencode.json`, so a key kept only in the config file cannot be pooled —
  add it with `opencode auth login` and save the account.
- OpenCode limits: `provider.quota` (e.g. DeepSeek 402 "Insufficient Balance") ends
  the run at once; a rate limit (429) is retried by OpenCode forever, so after three
  empty attempts the adapter reads the retry from the database
  (`session_message.data.retry`), stops the process and reports a limit with
  "try again in N minutes" from `retryAfterMs`.
- Limit texts of Cursor and Devin are not verified (it takes an exhausted account);
  they are matched by the generic limit markers.
