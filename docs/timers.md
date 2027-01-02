# Timers

A timer must never stand in for an event: "wait N ms, the thing has probably happened by
now" is a race that loses on a slow machine, a loaded disk or a cold start. When code waits
for something, it waits for the signal that the thing happened (a process `exit`, an fs
event, a hook, output from the PTY) and a timer only bounds that wait.

This file lists the timers that remain in the code on purpose and why each is not a race.
A new timer should fit one of these categories; if it does not, it is probably a race.

## Safety limits on event waits

The wait is on an event; the timer only stops it from hanging forever and is reported as a
failure, never treated as success.

| Where | Limit | Waits for | On timeout |
|---|---|---|---|
| `PtyManager.startHealthCheck` (`READY_TIMEOUT_MS`) | 15 s | the CLI's ready/dead signal in its output | verdict `unknown`; a queued prompt is not sent and a line is logged |
| `platform.hydratePosixShellPath` (`SHELL_PATH_PROBE_TIMEOUT_MS`) | 3 s | the user's interactive login shell printing its `PATH` markers on POSIX | kills the detached probe process group, logs `posix-shell-path-probe-failed`, and keeps the inherited `PATH` |
| `pasteDelivery.deliverBracketedPaste` (`PASTE_ECHO_TIMEOUT_MS`) | 3 s | the CLI rendering a bracketed paste and its output settling before Enter is sent | logs and submits anyway |
| `antigravity.preloadAntigravityMcp` (`PRELOAD_*_WAIT_MS`) | 0.5–4 s | Antigravity TUI startup settling, `/mcp` echo, MCP overlay listing `aide`, and `Esc` closing the overlay (temporary workaround for a known Antigravity CLI issue where workspace MCP servers do not attach until `/mcp` or turn 2) | advances to the next step / sends `Esc` so the overlay is never left open |
| `PtyManager.closeTabAndWaitExit` (`EXIT_TIMEOUT_MS`) | 5 s | the PTY's `onExit` before a session is resumed again | `pty-restart-exit-timeout` diagnostics event, resume proceeds |
| `toolbar/processManager.killProcessTree` (`POSIX_GRACE_MS`) | 2 s | process `exit` after `SIGTERM` to its process group on POSIX | escalates to `SIGKILL` |
| `toolbar/processManager.killProcessTree` (`KILL_TIMEOUT_MS`) | 5 s | `taskkill` (Windows) or process-group termination (POSIX) and the process `exit` | the restart proceeds |
| `pipeline/processRunner` | per call | the child process | process is killed, `process-timeout` event |
| `pipeline/mcp/tools` wait, `pipelineServer` wait | per request | a significant pipeline event | returns a `timeout` result to the caller. The MCP wait's limit (50 min) is also the point: it is under the 1-hour prompt-cache lifetime, so the tick keeps the waiting agent's cache warm (`docs/plan-mode-spec.md`) |
| `pipeline/plan/planService` Orchestrator call (`ORCHESTRATOR_TIMEOUT_MS`) | 15 min | the Orchestrator's answer | the plan holds and the Strategist is woken |
| `updater/selfUpdate` process list (`PROCESS_LIST_TIMEOUT_MS`) | 15 s | the PowerShell query for other AIDE instances | the gate sees none; the helper still waits for them |
| `apply-update.ps1` app exit (`exitLimitSeconds`) | 120 s | every process from the install folder to exit | nothing is touched, AIDE starts again and reports |
| `apply-update.ps1` new version (`startLimitSeconds`) | 60 s | the `started` marker, or the process exit (which rolls back) | the new version is kept |
| `apps/appEndpoints` compact warning (`DEFAULT_COMPACT_WARN_TIMEOUT_MS`) | 120 s | the bound tab returning to `idle` after the phase-1 warning prompt | cancels the scheduled `/compact` and notifies `POST /aide/event` (`compact_cancelled`, `reason: "timeout"`) |
| `apps/appEndpoints` compact execution (`DEFAULT_COMPACT_EXECUTION_TIMEOUT_MS`, `DEFAULT_COMPACT_IDLE_SETTLE_MS`) | 180 s / 3 s | the CLI's `compacted` signal (hook or transcript marker) after `/compact` is submitted | releases the in-progress compact lock without sending a false `compacted` event |

## Debounce

Coalesces a burst of events into one piece of work. The delay is the burst window, not a
guess about when something finishes.

- `filetree/watcher` — git refresh (300 ms) and FS change batches.
- `pty/ptyManager` — fixed-window coalescing of outgoing `terminal:data` IPC pushes per tab (8 ms window, 64 KB immediate-flush cap).
- `filetree/fileIndex` — index rebuild; the delay grows with the last build time.
- `toolbar/toolbarWatcher` — toolbar config reload.
- CLI scanners (`codexScanner`, `devinScanner`, `openCodeScanner`, `cursorAgentStoreScanner`) — re-scan after watch events.
- `cliTools/sessionMetaCache` — persisting the cache to disk.
- `viewer/viewerService` page reload (200 ms) — writes to the files an HTML page in the viewer loaded.
- Renderer file filter (`FileTree`) — search as you type.

## Polling as a fallback for unreliable change notification

`fs.watch` misses events (SQLite WAL files, network drives, a directory that does not exist
yet). Polling here is the backstop, not the primary signal; a late poll costs latency, not
correctness.

- Session scanners poll every 2–5 s alongside their watchers.
- Waiting for a directory or file that does not exist yet (`claudeCodeScanner`,
  `cursorAgentScanner`, `openCodeScanner`, `qwenCode` when isolated, `thinkingWatcher`) — `fs.watch` cannot watch a
  path that is not there. Watching the parent instead would remove this; low priority.

## Periodic work

The interval is the point: heartbeats, sampling, refresh.

- Remote: aggregator heartbeat and registry cleanup; remote page refreshes (tabs, usage, projects).
- `pipelineServer` SSE heartbeat — keeps idle connections alive and reveals dead peers.
- `diagnostics` memory sampling and the crash-log heartbeat.
- `updater` — daily update check.
- `models/modelUpdateChecker` — 24-hour background model catalog check for opt-in (`autoCheckModels`) activated headless CLIs (plus a startup check for stale `>24h` caches).
- Renderer `AccountUsage` — usage refresh, faster while the window has focus.

## Scheduled at a known time

- `pipeline/engine/runner` limit timer — resumes a run when the provider's usage limit resets
  (a timestamp the provider gave us, plus a minute of clock slack).

## Retry pacing

- Remote page WebSocket reconnect — exponential backoff up to 10 s.
- Aggregator port (`remote/index.ts`, `AGGREGATOR_RETRY_*`) — when another process holds the
  port, registration is retried with backoff from 500 ms to 30 s. The other holder may be an
  instance that is not serving yet, or something else entirely, so there is no event to wait for.
- `pipeline/engine/runner` unavailable-CLI retry (`UNAVAILABLE_RETRY_MS`, `UNAVAILABLE_WINDOW_MS`) —
  a step whose CLI failed because the service is unavailable (model at capacity, overloaded,
  network) is retried every minute; 20 minutes after the first failure the orchestrator gets an
  engine escalation. Nothing announces that the service is back, so the attempt is the probe.

## UI durations

How long something stays on screen is a design choice, not a synchronisation.

- Toasts, "Copied" / "Saved" confirmations, attention blinking (500 ms), elapsed-time ticks (1 s).
- Session Picker hover delay before loading a preview — avoids flicker on fast mouse-overs.
- Remote page long-press (550 ms) — the gesture's definition.
- `pasteDelivery.deliverBracketedPaste` (`PASTE_SETTLE_SHORT_MS` 50 ms / `PASTE_SETTLE_MULTILINE_MS` 150 ms / `postPasteSubmitDelayMs` 300 ms for Codex, plus `PASTE_CHUNK_PACE_MS` 10 ms between 1 KB ConPTY chunks) — gives Windows ConPTY time to drain each `INPUT_RECORD` chunk without overflowing, and waits for the CLI's TUI output to settle after `\x1b[201~` (so TUIs finish collapsing multi-line pastes into `[Pasted ...]` and Codex's ~120 ms `PasteBurst` window expires) before sending Enter.
- `EditorPanel.useDialogCooldown` — ignores input for a moment after a dialog opens so a key
  pressed for the editor does not answer the dialog.
- `utils/sound` — closes the audio context after the last note has played.

## Known heuristics, kept for lack of a signal

- **Inactivity as "waiting for input"** — Qwen Code, Devin and Cursor Agent emit
  `completeAndWait` after 5 s without PTY output. These CLIs give no other signal that a turn
  has ended. OpenCode 2 uses its TUI plugin hook (`openCodeHooks.ts`) and keeps the 5 s timer
  only as a fallback if hooks are unavailable. Replace per CLI when it gains hooks (as Claude
  Code, Antigravity and OpenCode 2 have).
- **Startup health markers** — `checkStartupHealth` in Cursor Agent accepts any ANSI escape
  (`\x1b[`) as "ready". ConPTY and PowerShell emit escape sequences before the CLI starts, so
  `ok` can come early. Not a timer, but the same kind of guess. Codex and OpenCode use the
  TUI-specific marker (`tuiReadyForInput`: alternate screen entered, then the cursor shown).
