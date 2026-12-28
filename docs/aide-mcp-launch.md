# AIDE's MCP server in CLI tabs

AIDE gives its MCP server (`aide`) to every CLI tab it launches. Nothing is
registered in a CLI's own config: the server is added to each launch with the
paths of the running AIDE, so a moved or updated AIDE, a dev build next to a
stable one, or a renamed project folder never leaves a stale entry behind. The
server carries pipeline orchestration today and is meant to carry other AIDE
tools later; nothing in the mechanism is specific to orchestration.

This replaced the Orchestration setup wizard, which asked an agent to register
the server in its own config.

## How it works

- **Spec.** When AIDE's server is up, `startPipelineServer` registers a
  provider with the PTY manager (`setLaunchMcpProvider`). Before every spawn
  `PtyManager.prepareLaunch` asks it for the tab's servers
  (`aideMcpServers`, `src/main/aideMcp/launch.ts`), split into two scoped
  Streamable HTTP MCP endpoints on the single `PipelineServer`:
  - **`aide`** (`http://127.0.0.1:<port>/mcp/core`, eager): everyday editor and
    workspace tools (`view_show`, `web_view`, `filetree_highlight`, `agent_*`,
    `subagent_*`, `app_*`, `aide_guide`, plus the hidden `aide_session_context`
    hook tool).
  - **`aide_orchestration`** (`http://127.0.0.1:<port>/mcp/orchestration`,
    deferred/lazy): multi-step orchestration tools (`pipeline_*`, `plan_*`,
    `memory_*`). Omitted completely when both `pipelines` and `plans` features
    are turned off for the project.
  Both carry project auth headers (`x-aide-token`, UTF-8 base64
  `x-aide-project-b64`), per-tab `x-aide-tab` (`tabHeaders`), and a tool timeout
  of 3100 s (waiting for a run blocks a call for up to 50 minutes). Interactive
  tabs connect directly over HTTP with zero stdio shim subprocesses per tab;
  `POST` issues `Mcp-Session-Id` on `initialize`, `GET` opens an SSE stream
  (tab-scoped `notifications/message` events go only to `aide`/core streams so
  they are never duplicated), and `DELETE` closes the session. The legacy
  unscoped `/mcp` endpoint stays mounted for the stdio shim used by external
  sessions outside AIDE.
- **Module.** `CliTool.prepareLaunch(ctx)` (it replaced `hookLaunchArgs`)
  returns what to add to the launch, `{ args?, env? }`, for the hook wiring
  (`ctx.hook`) and for the servers (`ctx.mcpServers`). The module knows only how
  its CLI takes an MCP server; it does not know what the server is.
  `CliTool.aideMcp` declares whether the CLI supports it, with an optional note
  for the setting.
- **Setting.** A per-CLI checkbox, *Give AIDE's MCP server to this CLI*, on by
  default (`aideMcpServer` in the tool config), added to every CLI that
  declares `aideMcp` (`aideMcpField`). Unsupported CLIs show it disabled with
  the reason. Turning it off gives the CLI no server at its next launch.
- **The server says when to use it**: its `instructions` (`serverInstructions`)
  and Codex's `SessionStart` context tell the agent to use plans and
  pipelines on its own whenever a task is big enough that implementation
  details would crowd out its strategic view: the details go to pipeline runs,
  the agent stays the Strategist.
- **Work instruction setting.** That instruction (`AIDE_WORK_INSTRUCTION` in
  `src/main/pipeline/mcp/tools.ts`) is shown read-only in Settings → CLI
  Settings, next to an **Override** button. An override (`agents.
  workInstructionOverride` in the app config, `null` for AIDE's) replaces it in
  the server instructions (and Codex's `SessionStart` context); an empty one
  gives agents no instruction, and the tools stay available. AIDE's text is
  never copied into the config, so AIDE updates to it reach everyone who has
  not overridden it, and **Use AIDE's instruction** drops an override at any
  time. The server reads the setting at every `initialize`, so it applies to
  sessions started after saving.

A tab started before AIDE's server came up has no server; AIDE starts the
server before it opens any project.

## Headless subagents

With **Agent messaging** enabled, an AIDE CLI tab can delegate a task to an
installed headless CLI without opening another tab or running a pipeline.
Calling `subagent_spawn` without `cli` and `task` (including when a client
auto-fills optional arguments such as `permissions`) returns capabilities for
headless CLIs that are both enabled in Settings and installed:
`{ clis: [{ id, name, supportsMessage, supportsResume }] }`. Passing `cli` and
`task` starts a subagent. Give it a self-contained task, file references, and
the expected answer. AIDE does not forward the parent conversation or install
its MCP server in the child.

`permissions` has no schema `default` (so discovery calls work across clients)
and defaults in code to `"read-only"`, which is for inspection and review. Use
`permissions: "write"` for implementation, builds, or other work that needs
to change files or run commands beyond the read-only profile. This uses the
same permissions as [headless pipeline runs](headless-cli-matrix.md): some CLIs
disable their sandbox in write mode. The working directory is the project root,
not a filesystem boundary; write agents share the project's working tree with
the parent and each other.

Each turn runs in a per-attempt directory under
`.aide/users/<user>/subagents/<agentId>/<attemptId>/`. Before waking waiters or
publishing completion, AIDE persists the full untruncated `finalText` (including
partial output from `stopped` runs) to `<runDir>/result.txt` and exposes
`resultPath`. If disk persistence fails, AIDE preserves the full result in
memory and exposes a non-fatal `resultPersistError` instead of failing the turn.
Per-agent run directories are cleaned up best-effort when an idle subagent is
evicted past the per-tab retention limit (32) and when its owning tab closes.

| Tool | What it does |
|---|---|
| `subagent_status` | Gets state, `attemptId`, `elapsedSec`, live `latestActivity` (while running, with shell arguments redacted to the executable and safe subcommand), and paged result by `id` (`offset` >= 0, `maxChars` 1..50,000, default 8,000), returning `truncated`, `totalChars`, `offset`, `nextOffset`, and `resultPath` (or `resultPersistError`). Invalid pagination args return `isError: true`. Omit `id` to list the calling tab's subagents without results. |
| `subagent_wait` | Waits for any of the given ids to finish and returns the ready results within a 24,000-character global serialized response budget (omitting overflow results with `resultOmitted: true`, `totalChars`, `resultPath`, and `omittedResultIds`, and compacting oversized metadata if needed). Unknown or evicted ids are returned in `missing` instead of aborting the wait (erroring only if all requested ids are missing). When `ready` is empty (timeout or `user_input`), includes `stillRunning` (`{ id, cli, model?, state, elapsedSec, latestActivity? }`). A timeout, cancelled MCP call, or user input does not stop the work. |
| `subagent_message` | Sends input to an active turn only if the adapter implements `HeadlessRun.sendMessage`. Returns `{ status: "unavailable", reason }` with `isError: true` when unsupported or the subagent is inactive. Current headless adapters report `canMessage: false`; AIDE never interrupts or restarts a turn to deliver a message. |
| `subagent_stop` | Requests cancellation and preserves any partial `finalText` to `<runDir>/result.txt`. Wait for the terminal state before resuming. |
| `subagent_resume` | Starts a follow-up turn (with a new `attemptId`) in the same CLI session and original permissions once the subagent is inactive and reports `canResume: true`. |

Subagent ids and results belong to the calling tab; closing it cancels running
subagents and removes their per-agent run directories. Results are not restored
after an AIDE restart.

## Docs for agents

Agent-facing docs stay inside AIDE (`resources/docs/`) and reach agents only
through the server, so they always match the running AIDE:

| Tool / topic | Doc |
|---|---|
| `pipeline_hello` | Strategist rules and event delivery (`ORCHESTRATOR_RULES`, `eventDeliveryText` in `src/main/pipeline/mcp/tools.ts`) |
| `aide_guide` (`topic: "aide"`, default) | AIDE overview, GitHub source/docs links, and index of local `aide_guide` topics |
| `aide_guide` (`topic: "pipeline"`) | Enabled CLIs, `pipeline-authoring.md`, and engine version history (gated by `features.pipelines`) |
| `aide_guide` (`topic: "plan"`) | Enabled CLIs and `plan-guide.md` (gated by `features.plans`) |
| `aide_guide` (`topic: "toolbar"`) | `toolbar.md` |
| `aide_guide` (`topic: "viewer"`) | `viewer-guide.md` (`view_show` range bounds, image marks, HTML sandbox) |

The server instructions list `aide_guide` and its enabled topics, so a client
that defers tool schemas still knows they exist. Docs are not copied into
projects any more: on project open AIDE deletes the old copies
`.aide/docs/toolbar.md` and `.aide/docs/orchestration-mcp.md` when they were
created before 2027 (`src/main/config/legacyDocs.ts`). A prompt that depends on
a guide (the toolbar AI helper) tells the agent to call `aide_guide` with
`topic: "toolbar"` and report a missing AIDE MCP to the user instead of
guessing.

## A session started outside AIDE

The server is a stdio shim that finds the AIDE instance serving the project by
itself. A CLI not launched by AIDE can use this entry; it holds paths of one
AIDE installation and goes stale when AIDE moves.

| Field | Value |
|---|---|
| transport | stdio |
| command | the AIDE executable (absolute path) |
| args | `["<path to aide-mcp.cjs>", "mcp"]` |
| env | `ELECTRON_RUN_AS_NODE=1`, `AIDE_RUNTIME_DIR=<AIDE runtime directory>` |
| server name | `aide` (for Codex alongside AIDE tabs, use another name such as `aide_external` — see [Existing entries](#existing-entries)) |

## Per CLI

Verified live over Streamable HTTP MCP (zero stdio shim subprocesses per tab).

| CLI | How the server is added | Verified |
|---|---|---|
| Claude Code | per-tab JSON file, `--mcp-config "<file>"` (`type: "http"`, `url`, `headers`) | print and interactive: loaded without an approval prompt, `x-aide-tab` arrives, `GET /mcp` SSE connects |
| Codex | `-c mcp_servers.aide.url=…`, `.http_headers={…}`, `.tool_timeout_sec` + constant `-c hooks.SessionStart=…` MCP-tool hook | `codex exec` (`0.180.0`) with base64 project header (safe for single quotes and UTF-8 paths); removes legacy AIDE stdio `[mcp_servers.aide]` from `CODEX_HOME/config.toml` before launch |
| OpenCode | `OPENCODE_CONFIG_CONTENT` in the tab's environment (native v2 `mcp.servers` entries: `type: "remote"`, `url`, `headers`, `oauth: false`, `codemode: false` on `aide`, `codemode: true` on `aide_orchestration`, merged over an existing value) | `opencode run --standalone` (`v2.1.4`) |
| Cursor Agent | a per-tab plugin directory (`.cursor-plugin/plugin.json` with `mcpServers` `{ url, headers }`), `--plugin-dir "<dir>"` | Cursor plugin loader registers `url` entries as `type: "streamableHttp"` with `headers` |
| Devin | the project's `.devin/mcp_config.local.json` (`transport: "http"`, `url`, `headers` with `'x-aide-tab': '${AIDE_TAB_ID}'`) | `devin -p` (`3000.11.92`): expands `${AIDE_TAB_ID}` per tab from the tab's environment |
| Google Antigravity | the project's `.agents/mcp_config.json` (`url`, `headers`, `timeoutSeconds`, `tools.<name>.eager`) + per-tab `--settings` allowing `mcp(aide/*)` | `agy -p` (`1.6.4`): connects over Streamable HTTP and sends `antigravity.google/conversation_id` in `tools/call` `_meta`, which `PipelineServer` maps back to the owning tab |
| Qwen Code | not supported (legacy) | — |

Notes:

- **Claude Code**: `--mcp-config` takes several values, so it must stay the
  last argument of the command line (prompts are typed into the tab, never
  appended). AIDE also sets `ENABLE_TOOL_SEARCH=false` in the tab environment
  (unless already set by the user) so Claude Code loads AIDE's MCP tools eagerly
  into the cached prompt prefix instead of hiding them behind deferred `ToolSearch`.
- **Codex**: values are TOML literal strings (`url` and base64/hex `http_headers`
  contain no single quotes or double quotes, so even project paths containing
  apostrophes or UTF-8 characters pass cleanly through PowerShell 5.1). When
  the `aide` MCP server is wired, AIDE also passes a constant
  `-c hooks.SessionStart=…` MCP-tool hook so Codex receives the full AIDE
  guidance despite the ~250-char deferred namespace preview cap (see
  [Codex SessionStart discovery context](#codex-sessionstart-discovery-context)).
- **Cursor**: Cursor reads MCP servers only from `mcp.json` files, but a local
  plugin can carry them, and `--plugin-dir` loads one for a single launch.
- **Devin**: Devin takes MCP servers only from files (`~/.claude.json`,
  `~/.cursor/mcp.json`, its user, project and local configs). `--config`
  ignores `mcpServers`; `DEVIN_CONFIG_HOME` does load a per-tab
  `mcp_config.json`, but Devin then behaves as a fresh install (onboarding) and
  moves its sessions and state. So AIDE keeps its entry in Devin's local, not
  committed project config before each Devin launch, keeping the user's other
  servers there, and removes it when the setting is off. The file is shared by
  the project's Devin tabs, so `x-aide-tab` uses `${AIDE_TAB_ID}`, which Devin
  expands from each tab's environment. In a git repository rooted at the
  project, AIDE adds the file to `.git/info/exclude`. The setting says so.
- **Google Antigravity**: Antigravity loads MCP servers from
  `~/.gemini/config/mcp_config.json`, `<workspace>/.agents/mcp_config.json`, or
  plugins; it has no per-launch `--mcp-config` flag. Before each Antigravity
  launch, AIDE keeps its managed entries in `.agents/mcp_config.json` — `aide`
  with `tools.<name>.eager: true` for every enabled core tool, and
  `aide_orchestration` without eager overrides so orchestration tools stay lazy
  until called — keeping the user's other servers there, adds
  `/.agents/mcp_config.json` to `.git/info/exclude`, and removes AIDE's entries
  when turned off. The file is shared by the project's Antigravity tabs, so it
  carries no `tabHeaders`; Antigravity sends
  `antigravity.google/conversation_id` in `tools/call` `_meta`, which
  `PipelineServer` resolves back to the owning tab and binds to the session's
  SSE stream. Because Antigravity defaults MCP tools to Ask, the per-tab
  `--settings` file merges `mcp(<server>/*)` into `permissions.allow` for every
  wired server so AIDE's tools run without prompting.

## Existing entries

Codex deep-merges `-c mcp_servers.<name>.*` overrides onto any existing
`[mcp_servers.<name>]` table in `config.toml` (and project `.codex/config.toml`),
and rejects the merged table at bootstrap (`url is not supported for stdio`) if
it carries both `command` and `url`. When AIDE MCP is enabled for Codex,
`prepareProject` therefore strips legacy AIDE stdio entries (tables defining
`command` and referencing `aide-mcp.cjs` or `AIDE_RUNTIME_DIR`) for `aide` /
`aide_orchestration` from `CODEX_HOME/config.toml` while leaving unrelated
servers untouched. If a non-AIDE or project-scoped stdio `[mcp_servers.<name>]`
still exists, `prepareLaunch` skips the colliding HTTP override and logs the
conflicting file path so Codex still starts cleanly. Users who also want a
standalone stdio shim in `~/.codex/config.toml` for Codex sessions started
outside AIDE should register it under a different name (e.g. `aide_external`).

Other CLIs' earlier entries named `aide` (registered through the old wizard)
are left alone. Claude Code used the `--mcp-config` server over a same-named
entry in the project's `.mcp.json` (an unapproved one, so this may only show
that unapproved project servers do not load); a same-named user-scope entry was
not tested. If one wins over `--mcp-config`, AIDE's server needs another name.

## Codex SessionStart discovery context

Codex CLI (`0.171.0+`) always defers MCP tools behind `tool_search` and
truncates each MCP server's `instructions` string to ~250 characters in the
`Deferred tool namespaces` section. To deliver the full, feature-aware AIDE
guidance on startup, resume (including sessions originally started outside
AIDE), and compaction without synthetic turns, PTY injection, or editing the
user's Codex config files, interactive Codex launches in AIDE attach a native
Codex `SessionStart` MCP-tool hook when AIDE MCP is enabled and wired:

```text
-c 'hooks.SessionStart=[{hooks=[{type=''mcp_tool'',server=''aide'',tool=''aide_session_context'',timeout=15,statusMessage=''Load AIDE MCP guidance'',additionalContextLimit=10000}]}]'
```

### How delivery works

- **Single source of truth.** The hook calls the unlisted (`hidden: true`),
  read-only MCP tool `aide_session_context` on the tab-scoped `aide` server
  (`src/main/pipeline/mcp/tools.ts`). Because the tool is omitted from
  `tools/list` and `eagerTools`, other CLIs and Codex's deferred tool catalog
  are unaffected, and `PipelineServer` treats it as housekeeping so it does not
  mark an idle tab busy.
- **Native contextual output.** `aide_session_context` evaluates the current
  `workInstruction` override and `projectFeatures(context.projectPath)` live on
  every call and returns Codex's native `SessionStart` JSON envelope
  (`{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"..."}}`)
  containing full `serverInstructions(workInstruction, features)` plus a short
  Codex-specific cue to discover `mcp__aide` and the relevant named tool through
  Codex's tool-discovery interface.
- **Tab and project isolation.** Because the `aide` MCP server is launched per
  tab with `AIDE_TAB_ID` and `AIDE_PROJECT` in `mcp_servers.aide.env`, each
  tab receives only its own project's feature switches and live work
  instruction, including after `/compact` while the tab stays open. When
  `AIDE_PROJECT` is set, the shim (`resources/mcp/aide-mcp.cjs`) requires an
  exact project registration match (never falling back to an open ancestor
  project if a child project closes) and base64-encodes the UTF-8 project path
  in `x-aide-project-b64` so non-Latin-1 paths (Cyrillic, CJK, etc.) work over
  HTTP headers without `ERR_INVALID_CHAR`. Standalone
  Codex sessions and AIDE tabs with AIDE MCP disabled (or failed to wire) never
  receive the `-c hooks.SessionStart=…` flag, so no hook is registered or run
  and the launch has no access to AIDE's MCP server or previous tab/project
  state (no new hook output is generated). Note that Codex persists earlier
  `SessionStart` context in conversation rollout history and replays it when a
  previously AIDE-used thread is later resumed elsewhere (see
  [Limitations and verification](#limitations-and-verification)).
- **Existing user hooks preserved.** Codex's hook discovery iterates every
  configuration layer (`System`, `User` `hooks.json`/`config.toml`, `Project`,
  `SessionFlags`) independently and appends matching handlers. AIDE never writes
  to `~/.codex/hooks.json` or `~/.codex/config.toml`; any user- or
  project-defined `SessionStart` hooks stay untouched and run alongside AIDE's
  hook.

### One-time `/hooks` trust workflow

Codex requires explicit user trust before running non-managed hooks, storing the
approval hash in `<CODEX_HOME>/config.toml` under `[hooks.state."<key>"]`.

- Because AIDE's `-c hooks.SessionStart=…` definition is completely constant (no
  tab id, project path, AIDE install path, or dynamic description), Codex
  assigns it a fixed synthetic `SessionFlags` key
  (`C:\<session-flags>\config.toml:session_start:0:0` on Windows,
  `/<session-flags>/config.toml:session_start:0:0` on POSIX) and a constant
  declaration hash across every tab, project, and AIDE update.
- On the first AIDE Codex launch for a given effective `CODEX_HOME`, Codex shows
  the hook as untrusted in its startup hook review prompt and in `/hooks`
  (listed as `Load AIDE MCP guidance` → `mcpTool` `aide` /
  `aide_session_context`).
- Trusting it once via normal Codex `/hooks` (or the startup prompt) persists
  its `trusted_hash` into `<CODEX_HOME>/config.toml`. Subsequent AIDE Codex
  tabs in any project using that `CODEX_HOME` load it as trusted automatically,
  while standalone Codex launches ignore the stored trust entry because no
  `SessionFlags` hook is passed.
- AIDE never bypasses hook trust (`--dangerously-bypass-hook-trust` is never
  used).

### Shared daemon, `--no-daemon`, and MCP readiness (`0.175.0`)

Verified against Codex `0.175.0` source (`codex-rs`) and isolated local runs
(disposable `CODEX_HOME`, no changes to `~/.codex`, no GUI Electron launch):

- **Why a command hook via PTY env was avoided.** In Codex `0.175.0`,
  `build_hooks_config` does not forward per-launch `shell_environment_policy`
  into host command hooks, so PTY environment variables do not reliably reach
  command hooks running under a preexisting shared daemon.
- **Shared daemon vs `--no-daemon`.** AIDE does not force `--no-daemon`. In
  Codex `0.175.0`, both `-c mcp_servers.aide.*` and `-c hooks.SessionStart=…`
  lie outside the small daemon-compatible `-c` allowlist (`daemon_startup.rs`
  `config_exclusion`), so AIDE's existing `-c mcp_servers.aide.*` overrides
  already cause Codex TUI to select its embedded in-process app-server with
  the launch's `cli_kv_overrides`. Both default launches and explicit
  `--no-daemon` launches therefore deliver the exact same `SessionFlags` hook
  and tab-scoped `aide` MCP server.
- **MCP readiness on startup, resume, and compact.** Codex runs
  `SessionStart` hooks inside `run_turn` (`run_pending_session_start_hooks`)
  after `capture_step_context_with_required_mcp_servers`. `CoreHookMcpExecutor`
  invokes `McpRuntime::latest_call_tool` with `McpToolStartup::Wait`, which
  triggers startup (even with `mcp_lazy_stdio_startup = true`, the `0.175.0`
  default) and awaits the ready client before `tools/call`. Verified end-to-end
  against `codex-cli 0.175.0` on `startup`, `resume` (resuming a session created
  outside AIDE), reverse `resume` (resuming an AIDE-used thread standalone: zero
  hooks run and zero AIDE MCP requests arrive), `compact`, slow (300 ms) MCP
  initialization, long (~24,000-char) overrides unspilled at the model request
  boundary with `additionalContextLimit=10000`, concurrent tabs with distinct
  projects/UTF-8 paths, and PowerShell `-EncodedCommand` quoting.

### Limitations and verification

- **Upstream MCP hook context limit (10,000 tokens).** Codex `0.175.0` defaults
  `additionalContextLimit` to ~2,500 tokens when unset and enforces a hard MCP
  hook ceiling of `MAX_MCP_HOOK_CONTEXT_TOKENS = 10_000` (`0` or values above
  `10,000` trigger a warning and are clamped to `10,000`). AIDE sets
  `additionalContextLimit=10000` (the highest warning-free native MCP-hook
  limit) so realistic long `workInstructionOverride` texts arrive unspilled. If
  an override pushes total `SessionStart` context past ~10,000 tokens, Codex
  spills the full text to a temp file and gives the model a head/tail preview
  with the file path.
- **Historical context replay on reverse resume.** Codex records native
  `SessionStart` `additionalContext` in conversation rollout history and replays
  it on resume. If a thread that already ran a turn under enabled AIDE MCP is
  later resumed in standalone Codex or with AIDE MCP disabled, no hook runs and
  no new AIDE context or MCP connection is created, but Codex still replays the
  earlier historical guidance from the saved transcript. AIDE does not strip or
  rewrite Codex rollout transcripts; historical guidance in replayed turns is
  not proof of live `aide` MCP availability in the resumed session.
- Until the user trusts the hook once per `CODEX_HOME`, Codex skips it and falls
  back to the ~250-char leading summary line in `serverInstructions()`.
- If `codexMcpArgs` cannot pass a path (contains a single quote), AIDE skips
  both the MCP server and the `SessionStart` hook.
- If a user explicitly disables the `hooks` feature in Codex or sets
  `allow_managed_hooks_only = true`, Codex will not run non-managed hooks.
- **Verification**: automated Vitest suites cover hook generation, gating,
  feature-aware response formatting, hidden tool listing, and `tabActivity`;
  isolated `codex-cli 0.175.0` runs (disposable `CODEX_HOME`, real
  `resources/mcp/aide-mcp.cjs` shim) verified discovery, one-time `/hooks`
  trust persistence, `startup`/`resume`/reverse-`resume`/`compact`, long
  overrides with `additionalContextLimit=10000`, concurrent UTF-8 tabs, and
  existing `hooks.json` preservation; live interactive confirmation in an AIDE
  Codex tab also confirmed full developer context arrival (re-trust once in
  `/hooks` after the `additionalContextLimit=10000` hash update).

## Two-server MCP split & Codex deferred namespaces

Codex CLI (`0.171.0+`) always defers MCP tools behind `tool_search` and
truncates each MCP server's `instructions` string to ~250 characters in the
`Deferred tool namespaces` section; OpenCode 2.1+ defaults MCP servers to Code
Mode (`codemode: true`) with a 2,000-token preview budget sorted by shortest
signature; Antigravity supports per-tool eager vs lazy loading.

Splitting AIDE's local Streamable HTTP MCP endpoint into two servers on the
single `PipelineServer` (zero extra processes per tab) addresses all three:

1. **`aide` (`/mcp/core`, eager)** exposes everyday editor, viewer, app, agent,
   and subagent tools natively (`codemode: false` in OpenCode, `eager: true` in
   Antigravity, dedicated ~250-char namespace in Codex).
2. **`aide_orchestration` (`/mcp/orchestration`, deferred)** holds the 26
   multi-step `pipeline_*`, `plan_*`, and `memory_*` tools (`codemode: true` in
   OpenCode, lazy in Antigravity, dedicated ~250-char namespace in Codex) and is
   omitted entirely when both `pipelines` and `plans` features are off.
3. Interactive Codex launches still attach the constant `SessionStart` hook on
   `aide` (`aide_session_context`) so the one-time `/hooks` trust hash is
   preserved and trusted sessions receive the combined instructions and dual
   namespace cue (`mcp__aide` and `mcp__aide_orchestration`).
