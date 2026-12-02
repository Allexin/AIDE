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
  (`aideMcpServers`, `src/main/aideMcp/launch.ts`): AIDE's executable running
  the shim (`resources/mcp/aide-mcp.cjs mcp`) with `ELECTRON_RUN_AS_NODE` and
  `AIDE_RUNTIME_DIR` in `env`, the tab and project in `tabEnv`
  (`AIDE_TAB_ID`, `AIDE_PROJECT`), and a tool timeout of 3100 s (waiting for a
  run blocks a call for up to 50 minutes).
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
  and the `pipeline_hello` description tell the agent to use plans and
  pipelines on its own whenever a task is big enough that implementation
  details would crowd out its strategic view: the details go to pipeline runs,
  the agent stays the Strategist.
- **Work instruction setting.** That instruction (`AIDE_WORK_INSTRUCTION` in
  `src/main/pipeline/mcp/tools.ts`) is shown read-only in Settings → CLI
  Settings, next to an **Override** button. An override (`agents.
  workInstructionOverride` in the app config, `null` for AIDE's) replaces it in
  the server instructions and the `pipeline_hello` description; an empty one
  gives agents no instruction, and the tools stay available. AIDE's text is
  never copied into the config, so AIDE updates to it reach everyone who has
  not overridden it, and **Use AIDE's instruction** drops an override at any
  time. The server reads the setting at every `initialize`, so it applies to
  sessions started after saving. Not every client shows server instructions; every client shows tool
  descriptions.

A tab started before AIDE's server came up has no server; AIDE starts the
server before it opens any project.

## Headless subagents

With **Agent messaging** enabled, an AIDE CLI tab can delegate a task to an
installed headless CLI without opening another tab or running a pipeline.
`agent_spawn` with no arguments lists eligible CLI ids; with `cli` and `task`
it starts a subagent. Give it a self-contained task, file references,
and the expected answer. AIDE does not forward the parent conversation or
install its MCP server in the child.

The default `permissions: "read-only"` is for inspection and review. Use
`permissions: "write"` for implementation, builds, or other work that needs
to change files or run commands beyond the read-only profile. This uses the
same permissions as [headless pipeline runs](headless-cli-matrix.md): some CLIs
disable their sandbox in write mode. The working directory is the project root,
not a filesystem boundary; write agents share the project's working tree with
the parent and each other.

| Tool | What it does |
|---|---|
| `agent_status` | Gets state and final result by id, or lists the calling tab's subagents without results. |
| `agent_wait` | Waits for any of the given ids to finish and returns the ready results. A timeout, cancelled MCP call, or user input does not stop the work. |
| `agent_message` | Sends input to an active turn only if the adapter implements `HeadlessRun.sendMessage`. Current headless adapters report `canMessage: false`; AIDE never interrupts or restarts a turn to deliver a message. |
| `agent_stop` | Requests cancellation. Wait for the terminal state before resuming. |
| `agent_resume` | Starts a follow-up turn in the same CLI session with the original permissions once the subagent is inactive and reports `canResume: true`. |

Subagent ids and results belong to the calling tab; closing it cancels running
subagents. Results are not sent unsolicited or restored after an AIDE restart.

## Docs for agents

Agent-facing docs stay inside AIDE (`resources/docs/`) and reach agents only
through the server, so they always match the running AIDE:

| Tool | Doc |
|---|---|
| `pipeline_hello` | Strategist rules and event delivery (`ORCHESTRATOR_RULES`, `eventDeliveryText` in `src/main/pipeline/mcp/tools.ts`) |
| `pipeline_guide` | `pipeline-authoring.md` plus the engine version history |
| `plan_guide` | `plan-guide.md` |
| `toolbar_guide` | `toolbar.md` |

The server instructions name the three guides, so a client that defers tool
schemas still knows they exist. Docs are not copied into projects any more: on
project open AIDE deletes the old copies `.aide/docs/toolbar.md` and
`.aide/docs/orchestration-mcp.md` when they were created before 2027
(`src/main/config/legacyDocs.ts`). A prompt that depends on a guide (the
toolbar AI helper) tells the agent to report a missing AIDE MCP to the user
instead of guessing.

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
| server name | `aide` |

## Per CLI

Verified live on 2026-10-29 with a probe server that reports its environment.

| CLI | How the server is added | Verified |
|---|---|---|
| Claude Code | per-tab JSON file, `--mcp-config "<file>"` | print and interactive: loaded without an approval prompt, `AIDE_TAB_ID` arrives |
| Codex | `-c mcp_servers.aide.command=…`, `.args`, `.env`, `.tool_timeout_sec` | `codex exec` through Windows PowerShell (`-EncodedCommand`, as AIDE launches), paths with spaces; overrides a same-named `[mcp_servers.aide]` of the user's config |
| OpenCode | `OPENCODE_CONFIG_CONTENT` in the tab's environment (merged over an existing value) | `opencode run --standalone` |
| Cursor Agent | a per-tab plugin directory (`.cursor-plugin/plugin.json` with `mcpServers`), `--plugin-dir "<dir>"` | print and interactive: loaded without an approval prompt, nothing stored in `~/.cursor` |
| Devin | the project's `.devin/mcp_config.local.json` | print and interactive: loaded without an approval prompt; `AIDE_TAB_ID` arrives from Devin's own environment |
| Google Antigravity | the project's `.agents/mcp_config.json` + per-tab `--settings` allowing `mcp(aide/*)` | print (`--input-format stream-json`): loaded and called without an approval prompt; `AIDE_TAB_ID` arrives from Antigravity's own environment |
| Qwen Code | not supported (legacy) | — |

Notes:

- **Claude Code**: `--mcp-config` takes several values, so it must stay the
  last argument of the command line (prompts are typed into the tab, never
  appended). AIDE also sets `ENABLE_TOOL_SEARCH=false` in the tab environment
  (unless already set by the user) so Claude Code loads AIDE's MCP tools eagerly
  into the cached prompt prefix instead of hiding them behind deferred `ToolSearch`.
- **Codex**: values are TOML literal strings, so paths need no escaping; a
  value with a single quote cannot be passed and the server is left out (logged).
  The arguments contain no double quotes, which Windows PowerShell 5.1 would
  mangle on the way to the program.
- **Cursor**: Cursor reads MCP servers only from `mcp.json` files, but a local
  plugin can carry them, and `--plugin-dir` loads one for a single launch.
- **Devin**: Devin takes MCP servers only from files (`~/.claude.json`,
  `~/.cursor/mcp.json`, its user, project and local configs). `--config`
  ignores `mcpServers`; `DEVIN_CONFIG_HOME` does load a per-tab
  `mcp_config.json`, but Devin then behaves as a fresh install (onboarding) and
  moves its sessions and state. So AIDE keeps its entry in Devin's local, not
  committed project config before each Devin launch, keeping the user's other
  servers there, and removes it when the setting is off. The file is shared by
  the project's Devin tabs, so it carries no `tabEnv`; Devin passes its own
  environment, with the tab's `AIDE_TAB_ID`, to MCP servers. In a git repository
  rooted at the project, AIDE adds the file to `.git/info/exclude`. The setting
  says so.
- **Google Antigravity**: Antigravity loads MCP servers from
  `~/.gemini/config/mcp_config.json`, `<workspace>/.agents/mcp_config.json`, or
  plugins; it has no per-launch `--mcp-config` flag. Before each Antigravity
  launch, AIDE keeps its `aide` entry (with `timeoutSeconds: 3100` and
  `tools.<name>.eager: true` for every tool enabled in the project, so tools
  load into the cached prefix instead of lazily) in
  `.agents/mcp_config.json`, keeping the user's other servers there, adds
  `/.agents/mcp_config.json` to `.git/info/exclude`, and removes `aide` when the
  setting is off. The file is shared by the project's Antigravity tabs, so it
  carries no `tabEnv`; Antigravity passes its own environment (`AIDE_TAB_ID`,
  `AIDE_PROJECT`) to stdio MCP servers. Because Antigravity defaults MCP tools
  to Ask, the per-tab `--settings` file merges `mcp(aide/*)` into
  `permissions.allow` so AIDE's tools run without prompting.

## Existing entries

Entries named `aide` that an agent registered earlier (through the old wizard)
are left alone. Codex's `-c` overrides a same-named entry for AIDE's launches.
Claude Code used the `--mcp-config` server over a same-named entry in the
project's `.mcp.json` (an unapproved one, so this may only show that unapproved
project servers do not load); a same-named user-scope entry was not tested. If
one wins over `--mcp-config`, AIDE's server needs another name.

## Technical debt: Codex deferred MCP & domain split

Codex CLI (`0.171.0+`) always defers MCP tools behind `tool_search`
(`tool_search_always_defer_mcp_tools` was removed and fixed to `true`; setting
`features.deferred_tool_world_state=false` removes the `Deferred tool
namespaces` listing from the prompt altogether instead of making tools eager).
In the `Deferred tool namespaces` section, Codex truncates each MCP server's
`instructions` string to ~250 characters.

- **Current mitigation**: `serverInstructions()` in
  `src/main/pipeline/mcp/tools.ts` opens with a compact summary line (≤240
  chars) listing every enabled domain (`task_*`, `plan_*`, `pipeline_*`,
  `view_show`, `agent_*`), followed by the full detailed instructions for
  clients that read them in full.
- **Planned refactor (debt)**: Split AIDE's MCP server into separate
  domain-scoped servers/namespaces (e.g. `aide-tasks`, `aide-plans`,
  `aide-pipelines`, `aide-editor`) so that:
  1. Each domain gets its own ~250-char instruction budget in Codex's deferred
     namespace list and acts as a clear namespace-level trigger for
     `tool_search`.
  2. Loading one domain via `tool_search` pulls only that domain's tools instead
     of the entire 40+ tool catalog.
  3. **Transport prerequisite**: Spawning 4 stdio `electron.exe`
     (`ELECTRON_RUN_AS_NODE=1`) shim processes per CLI tab would multiply
     per-tab startup cost and process count. The split should either sit on top
     of a local HTTP / Streamable-HTTP MCP endpoint hosted directly by AIDE
     (zero extra processes per namespace) or be enabled selectively for Codex,
     while preserving backwards compatibility for existing tool names, guides,
     and permission rules (`mcp(aide/*)` in Antigravity) in other CLIs.
