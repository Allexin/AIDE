# Project Trust Prompt & Full Isolated Environment Specification

Status: In progress (Slice 1 implemented: §1 `isolation-core`, §3.1 `trust-open-flow`, §3.2/§4/§5 `aide-host-silence-and-guards`; Slice 2 implemented: §2 `claude-code`, `codex`, `qwen-code`, `open-code`, `cursor-agent`, `devin`, `antigravity` defense-in-depth, REQ-10 callers `ThinkingWatcher`/`HistoryViewer`/`Skills`/`Remote`/login IPC; Slice 3 part 1 implemented: §6.1/§6.2 `scoped-account-storage-and-pool`; Slice 3 part 2 implemented: §6.2 `scoped-account-manager-and-menu`; Slice 3 part 3 implemented: §6.3 `isolation-mode-switching`; rolling-horizon spec)

## Goal

Give AIDE an explicit first-open trust and environment-mode prompt for new folders, and a full **Isolated Environment** mode that makes a project completely self-contained: all CLI transcripts, configs, caches, credentials/logins, shell history, toolbar child processes, AIDE hooks/headless state, session metadata, and accounts stay inside the project folder with zero leaks to the host user profile or global AIDE state.

## Requirements Checklist

- **REQ-1 (First-open Trust + Mode dialog):** Opening a folder that does not yet have a `.aide/` directory prompts the user BEFORE creating `.aide/`, writing global state/diagnostics, or launching any CLI. The prompt asks both to confirm trusting the folder (explaining that AIDE pre-trusts the folder for CLIs) and to choose **Standard** (shared system environment) vs **Isolated** (self-contained project environment).
- **REQ-2 (Refusing trust leaves zero traces):** Cancelling or declining trust in the first-open dialog aborts opening the folder without creating `.aide/`, without adding it to `recentProjects`, and without writing the folder path to `diagnostics/`.
- **REQ-3 (Project-level isolation marker & git protection):** Isolation mode is recorded at project level in `<project>/.aide/project.json` (`{ "isolated": true }`) so moving/opening the folder on another machine preserves isolation. Whenever an isolated project is opened or switched into isolated mode and contains a git repo/worktree, `.aide/` is automatically added to `.git/info/exclude`.
- **REQ-4 (Defense-in-depth `isolated-home` environment):** In an isolated project, AIDE builds a `ProjectIsolationContext` rooted at `<project>/.aide/users/<userHash>/isolated-home/` (pre-creating `AppData/Roaming`, `AppData/Local`, `.local/share`, `.config`, `.cache`, `.local/state`, `tmp`) and overrides `USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `TMP`, `TEMP`, `TMPDIR` for every isolated child process — protecting against silent leaks even when upstream CLIs add new files/caches.
- **REQ-5 (All 7 CLIs isolated with native anti-daemon / file-auth flags):** All 7 built-in AI CLIs (`claude-code`, `codex`, `open-code`, `qwen-code`, `cursor-agent`, `devin`, `antigravity`) run with defense-in-depth isolation (both `isolated-home` env AND CLI-specific env/flags to defeat shared daemons and OS keyrings), resetting all logins so each isolated project starts unauthenticated with zero global leaks.
- **REQ-6 (`plain-shell` permitted with isolated history):** `plain-shell` is allowed in isolated projects, runs inside `isolated-home`, and redirects shell command history inside `.aide/users/<userHash>/` (`Set-PSReadLineOption -HistorySavePath` for Windows PowerShell; `HISTFILE` for bash/zsh; `fish_private_mode=1` for fish) — applied to both `plain-shell` and host shells wrapping CLI tabs.
- **REQ-7 (Toolbar isolation by default with explicit opt-out):** Toolbar buttons (`toolbar.json`) run inside `isolated-home` by default in isolated projects. An explicit per-button boolean flag `"useHostProfile": true` opts a button out to run with the host user's normal profile. Documented in AIDE's toolbar guide.
- **REQ-8 (`CliTool` isolation contract & universal blocking guards):** `CliTool` declares isolation support (`supportsIsolation`, `isolationUnsupportedReason`). Every CLI launch and selection surface (`StartupPicker`, `SessionPicker`, `+` menu, `PtyManager` initial/new/resume/prompt/dead-session/remote, `startHeadless`, `SubagentService`) enforces a unified guard that blocks any CLI with `supportsIsolation === false` in an isolated project and falls back to the first supported activated CLI (or `plain-shell`) on initial tab creation.
- **REQ-9 (AIDE host-leak elimination):** Isolated projects never write their path, tab titles, messages, or files to global AIDE state:
  - Excluded from global `aide-state.json` (`recentProjects` and `openSessions`); tab restore state lives in `<project>/.aide/users/<userHash>/open-sessions.json`.
  - Session metadata cache lives in `<project>/.aide/users/<userHash>/session-meta-cache.json` (never touches global `session-meta-cache.json`).
  - Launch hooks/MCP configs and headless profiles live under `<project>/.aide/users/<userHash>/aide-hooks/` and `headless/`.
  - Diagnostics (`logEvent`) redact the isolated project's path (`[isolated:<hash>]`).
  - Excluded from global `<userData>/runtime/` discovery and cross-project `agent_list(scope: "all")` / remote peers (intra-project `agent_list(scope: "project")` still works).
  - Pipeline/git temp files (`aide-index-*`, `aide-shadow-index-*`, `aide-opencode-auth-*`, `aide-smoke-*`) and CLI usage caches live under `<project>/.aide/users/<userHash>/`.
- **REQ-10 (Scanners, trust, ThinkingWatcher, HistoryViewer, Skills, Headless all project-aware):** Every CLI adapter's `prepareProject`, `scanSessions`, `watchForNewSessions`, `getSessionPreview`, `getSessionHistory`, `getSessionFilePath`, `ThinkingWatcher`, `skillDirs.global`, `getLoginIdentifier`, `getUsageInfo`, and `headless` runner resolve paths against the project's `ProjectIsolationContext` when isolated, and remain byte-for-byte unchanged for standard projects.
- **REQ-11 (Project-scoped accounts & Account Manager):** Isolated projects use their own `<project>/.aide/users/<userHash>/aide-accounts.db`. Opening Account Manager or `CLI → Load Account` from an isolated project window scopes it to that project (`Account Manager — <name> [Isolated]`) and its isolated CLI credential paths. Global account switches / logouts / `AccountPool` never affect isolated project tabs, and isolated `AccountPool` only rotates accounts from the project's own DB.
- **REQ-12 (Mode switching `Standard ↔ Isolated` on existing projects):** Users can inspect and switch isolation mode from Settings (This project) or by clicking the `Isolated` status-bar badge. Switching is refused while any pipeline run, plan autopilot, or headless subagent is active.
  - **Isolated → Standard:** Explicitly warns that all locally stored CLI transcripts, sessions, and local logins/accounts in this project will be permanently deleted (project code, git repo, and `aide/plans/` are kept). On confirm: cleanly terminates all PTY tabs (awaiting exit so Windows DB locks release), closes local `aide-accounts.db`, deletes local CLI/isolation artifacts, clears `isolated` in `.aide/project.json`, and starts a fresh session.
  - **Standard → Isolated:** Explicitly warns that existing transcripts will disappear from access inside this project (and logins will be reset), while remaining in the system's global CLI directories because AIDE cannot reliably purge third-party CLI databases. On confirm: closes all PTY tabs (awaiting exit), writes `isolated: true`, ensures `.git/info/exclude`, removes the project from global `aide-state.json` and `session-meta-cache.json`, initializes `isolated-home/`, and starts a fresh session.
- **REQ-13 (Visual indicator):** Isolated projects display a clear `Isolated` indicator badge in the status bar.

## Non-Goals

- OS-level sandboxing / containers / kernel namespaces / firewalling (isolation is filesystem/profile/auth/AIDE-state isolation, not a security sandbox against malicious code execution).
- Automatic migration or selective scrubbing of existing transcripts out of third-party global CLI databases when switching `Standard → Isolated`.
- Bridging host `git` / `ssh` / `cargo` / `rustup` profiles into `isolated-home` automatically (users configure repo-local `.git/config` or opt-out specific toolbar buttons via `useHostProfile: true`).
- Changing behavior of existing Standard projects (projects with an existing `.aide/` directory and no `isolated: true` marker continue opening and working identically).

---

## 1. Architecture & Storage Layout

### 1.1 Project Marker (`.aide/project.json`)

```json
{
  "isolated": true
}
```

- Helper module `src/main/config/projectIsolation.ts`:
  - `hasAideProjectMarker(projectDir: string): boolean` — returns `existsSync(join(projectDir, '.aide'))`.
  - `readProjectIsolationFlag(projectDir: string): boolean` — reads `<project>/.aide/project.json`, returns `Boolean(parsed.isolated)`. Missing/unreadable file returns `false`.
  - `writeProjectIsolationFlag(projectDir: string, isolated: boolean): void` — atomically writes `.aide/project.json` (preserving any unknown future keys).
  - `ensureAideGitExclude(projectDir: string): void` — if `projectDir` is inside a git repo/worktree (resolves `.git` dir or `.git` file `gitdir:` pointer, following `commondir` for linked worktrees), ensures `.aide/` is listed in `<commonGitDir>/info/exclude` without duplicating entries.
  - `redactProjectPathForDiagnostics(projectDir: string, isolated: boolean): string` — returns `projectDir` when `!isolated`, or `[isolated:<8-char-sha256>]` when `isolated`.

### 1.2 `ProjectIsolationContext`

```ts
export interface ProjectIsolationContext {
  readonly isolated: boolean
  readonly projectPath: string
  /** `<project>/.aide/users/<userHash>/isolated-home` (only populated/created when isolated) */
  readonly homeDir: string
  readonly appDataDir: string       // win32: <homeDir>/AppData/Roaming; posix: <homeDir>/.config
  readonly localAppDataDir: string  // win32: <homeDir>/AppData/Local;   posix: <homeDir>/.local/share
  readonly xdgDataHome: string      // <homeDir>/.local/share
  readonly xdgConfigHome: string    // <homeDir>/.config
  readonly xdgCacheHome: string     // <homeDir>/.cache
  readonly xdgStateHome: string     // <homeDir>/.local/state
  readonly tmpDir: string           // <homeDir>/tmp
  readonly hooksDir: string         // <project>/.aide/users/<userHash>/aide-hooks
  readonly headlessDir: string      // <project>/.aide/users/<userHash>/headless
  readonly usageCacheDir: string    // <project>/.aide/users/<userHash>/usage-cache
  readonly accountsDbPath: string   // <project>/.aide/users/<userHash>/aide-accounts.db
  readonly sessionMetaCachePath: string // <project>/.aide/users/<userHash>/session-meta-cache.json
  readonly openSessionsPath: string // <project>/.aide/users/<userHash>/open-sessions.json
  readonly shellHistoryPath: string // <project>/.aide/users/<userHash>/shell-history.txt
}
```

When `isolated === false`, `buildBaseIsolationEnv(ctx)` returns `{}` and helpers fall back to the existing global paths (`homedir()`, `app.getPath('userData')`, `os.tmpdir()`).

When `isolated === true`, `ensureIsolationDirectories(ctx)` creates:
- `homeDir`, `appDataDir`, `localAppDataDir`, `xdgDataHome`, `xdgConfigHome`, `xdgCacheHome`, `xdgStateHome`, `tmpDir`, `hooksDir`, `headlessDir`, `usageCacheDir`.
- Specifically on Windows, pre-creating `<homeDir>\AppData\Roaming` and `<homeDir>\AppData\Local` is **mandatory** (verified empirically: `devin.exe` exits with `Error: Failed to determine config directory` if `USERPROFILE` lacks `AppData\Roaming`).

`buildBaseIsolationEnv(ctx)`:
- Sets `USERPROFILE: ctx.homeDir`, `HOME: ctx.homeDir`, `APPDATA: ctx.appDataDir`, `LOCALAPPDATA: ctx.localAppDataDir`, `XDG_DATA_HOME: ctx.xdgDataHome`, `XDG_CONFIG_HOME: ctx.xdgConfigHome`, `XDG_CACHE_HOME: ctx.xdgCacheHome`, `XDG_STATE_HOME: ctx.xdgStateHome`, `TMP: ctx.tmpDir`, `TEMP: ctx.tmpDir`, `TMPDIR: ctx.tmpDir`.
- On Windows, also sets `HOMEDRIVE` and `HOMEPATH` derived from `ctx.homeDir` (e.g. `E:` and `\Projects\...`) so legacy Windows tools that reconstruct home from `HOMEDRIVE + HOMEPATH` stay inside `isolated-home`.

---

## 2. Per-CLI Defense-in-Depth Matrix (Empirically Verified)

Every CLI below was verified on Windows with before/after global directory diffs (0 global leaks, logged-out initial state):

| CLI (`toolId`) | Extra Env Overrides (on top of `buildBaseIsolationEnv`) | Extra CLI Args / Config | Scanner / Storage Root under `ctx` |
|---|---|---|---|
| `claude-code` | `CLAUDE_CONFIG_DIR: join(ctx.homeDir, '.claude')` | None (trust written to `CLAUDE_CONFIG_DIR/.claude.json`) | `CLAUDE_CONFIG_DIR` (`.claude.json`, `.credentials.json`, `projects/`, `skills/`) |
| `codex` | `CODEX_HOME: join(ctx.homeDir, '.codex')` | `--no-daemon -c cli_auth_credentials_store="file"` (interactive); `-c cli_auth_credentials_store="file"` (headless) | `CODEX_HOME` (`config.toml`, `auth.json`, `sessions/`, `skills/`) |
| `open-code` | `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` (already in base; do NOT rely on non-existent `OPENCODE_DATA_DIR`) | `--standalone` (already passed) | `join(ctx.xdgDataHome, 'opencode', 'opencode.db')`, `join(ctx.xdgConfigHome, 'opencode')` |
| `qwen-code` | `QWEN_HOME: join(ctx.homeDir, '.qwen')`, `QWEN_RUNTIME_DIR: join(ctx.homeDir, '.qwen')` | None | `QWEN_HOME` (`oauth_creds.json`, `projects/`, `skills/`) |
| `cursor-agent` | `CURSOR_CONFIG_DIR: join(ctx.homeDir, '.cursor')`, `CURSOR_DATA_DIR: join(ctx.homeDir, '.cursor')` | None (with `APPDATA`/`XDG_CONFIG_HOME` in base, `auth.json`/`auth.dpapi` are isolated; headless uses `ctx.headlessDir/cursor-agent`) | `CURSOR_CONFIG_DIR` (`cli-config.json`, `chats/`), `CURSOR_DATA_DIR` (`projects/`), auth under `ctx.appDataDir/Cursor` (win) or `ctx.xdgConfigHome/cursor` (linux) |
| `devin` | Base `USERPROFILE` with pre-created `AppData/Roaming` & `AppData/Local` (Linux: `HOME` + `XDG_*`) | Interactive & headless `--config` forces `read_config_from: { claude: false, cursor: false }` so Devin never imports host `~/.claude` or `~/.cursor` | `join(ctx.appDataDir, 'devin')` (win) / `join(ctx.xdgDataHome, 'devin')` (linux) for `credentials.toml`, `cli/sessions.db`, `cli/trusted_workspaces.json`, `cli/transcripts/` |
| `antigravity` | Base `USERPROFILE`/`HOME` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1'` + `AGY_CLI_DISABLE_AUTO_UPDATE: 'true'`; strip inherited `ANTIGRAVITY_*` / `AGY_*` / `GEMINI_*` before applying | `--no-server` (both interactive and headless) | `join(ctx.homeDir, '.gemini', 'antigravity-cli')` (`conversation_summaries.db`, `brain/`, `settings.json`) |
| `plain-shell` | Base `isolated-home` env + `HISTFILE: ctx.shellHistoryPath` (bash/zsh) + `fish_private_mode: '1'` (fish) | Windows PowerShell prepends `if (Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue) { Set-PSReadLineOption -HistorySavePath '<shellHistoryPath>' }` | None |

---

## 3. First-Open Trust & Isolation Flow

### 3.1 Trigger Point
In `openProjectAndTrack` (`src/main/windows/editor.ts`) — called from Picker, `File → Open Folder`, `Open Recent`, and CLI launch (`src/main/index.ts`):
1. Normalize `projectPath`.
2. Check if `!hasAideProjectMarker(projectPath)` (no `.aide/` directory exists yet) and caller did not already pass a confirmed decision:
   - Show a modal dialog (native Electron dialog or dedicated compact modal BrowserWindow — prefer a clean, consistent AIDE dark-themed modal or native `dialog.showMessageBox` with clear English copy and 3 unambiguous actions):
     - Title: `Open New Project Folder`
     - Body explains:
       - AIDE pre-trusts opened folders for AI CLIs and may run project toolbar commands. Only open folders you trust.
       - Choose how AI CLIs store transcripts, caches, and logins for this folder:
         - **Trust & Standard** — uses your shared system CLI profiles and logins.
         - **Trust & Isolated** — keeps all CLI transcripts, logins, shell history, toolbar profiles, and AIDE session state inside this project folder (`.aide/`); starts with clean logins and does not appear in Recent Projects.
         - **Cancel** — do not open this folder.
   - If the user clicks **Cancel** (or closes the dialog): return `null` immediately. Do NOT create `.aide/`, do NOT call `addRecentProject`, do NOT call `logEvent('project-opening', ...)`.
   - If **Trust & Isolated**: call `ensureAideDirectory(projectPath)`, `writeProjectIsolationFlag(projectPath, true)`, `ensureAideGitExclude(projectPath)`, `ensureIsolationDirectories(ctx)`.
   - If **Trust & Standard**: proceed normally (`ensureAideDirectory(projectPath)`).
3. If `.aide/` already exists:
   - Read `isolated = readProjectIsolationFlag(projectPath)`.
   - If `isolated`: call `ensureAideGitExclude(projectPath)` and `ensureIsolationDirectories(ctx)`.
   - Proceed without re-prompting.

### 3.2 `openProjectAndTrack` & Host-Leak Guards
When `isolated === true`:
- `logEvent('project-opening', { path: redactProjectPathForDiagnostics(projectPath, true) })` (and same redaction for `project-open`, `pty-spawn`, and other project-path diagnostic events).
- Do NOT call `addRecentProject(projectPath, ...)`.
- Do NOT write or read `openSessions[projectPath]` in global `aide-state.json`; instead read/write `<project>/.aide/users/<userHash>/open-sessions.json`.
- Do NOT register the project in global `<userData>/runtime/` discovery files, and exclude it from `agent_list(scope: "all")` / inbound remote peer listing.
- Pass `isolationCtx` to `PtyManager`, `PipelineManager`/project attachment, `SubagentService`, `ThinkingWatcher`, `ToolbarRunner`, and `IPC` window context.

---

## 4. `CliTool` Isolation Contract & Blocking Guards

Add to `CliTool` (`src/main/pty/cliTools/types.ts`):
- `readonly supportsIsolation?: boolean` (default `true` for tools that implement context-aware storage & env; explicitly `false` if a CLI cannot be isolated).
- `readonly isolationUnsupportedReason?: string`
- `getIsolationEnvOverrides?(ctx: ProjectIsolationContext): Record<string, string>` (returns extra CLI-specific env vars, e.g. `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`; may also return keys to unset via `envToUnset` or `undefined` sentinel).
- `getIsolationExtraArgs?(ctx: ProjectIsolationContext): string` (e.g. ` --no-daemon -c cli_auth_credentials_store="file"` for Codex, ` --no-server` for Antigravity).
- Context parameter `isolation?: ProjectIsolationContext` threaded into `prepareProject`, `prepareLaunch`, `scanSessions`, `watchForNewSessions`, `watchSessionLabel`, `getSessionPreview`, `getSessionHistory`, `getSessionFilePath`, `subscribeToSessionHistory`, `getLoginIdentifier`, `isLoggedIn`, `exportCredentials`, `importCredentials`, `clearCredentials`, `getUsageInfo`, `skillDirs.global`, and `headless.start`.

Unified guard helper `assertToolAllowedInProject(tool: CliTool, isolated: boolean)`:
- Returns `{ allowed: true }` or `{ allowed: false; reason: string }`.
- Enforced in:
  1. `PtyManager`: `createInitialTabs` (falls back to first supported activated tool, or `plain-shell` if none), `createNewSessionTab`, `resumeSessionTab`, `createNewSessionWithPrompt`, dead-session fallback.
  2. `StartupPicker` & `SessionPicker` & `TerminalPanel` `+` menu & `settings:ask-ai-remote`: disabled/filtered with reason tooltip.
  3. `Remote` (`PtyBridge`): refuses unsupported CLI in isolated project.
  4. `startHeadless` (`src/main/pipeline/headless/index.ts`): throws clear error before spawning process if `!tool.supportsIsolation` in an isolated project.
  5. `SubagentService` (`subagent_spawn` discovery list & launch): excludes unsupported CLIs from discovery list and refuses spawn.

---

## 5. Toolbar Isolation

- `ToolbarButton` (`src/main/config/toolbarConfig.ts` / renderer toolbar types): add optional `useHostProfile?: boolean` (default `false`).
- When spawning a toolbar button process inside an isolated project:
  - Unless `button.useHostProfile === true`, apply `buildBaseIsolationEnv(isolationCtx)` to the child process environment.
  - When `button.useHostProfile === true`, use the standard host environment (documented clearly as an explicit opt-out).
- Update `resources/docs/toolbar.md` (served by `aide_guide(topic: "toolbar")`) to document `useHostProfile`.

---

## 6. Project-Scoped Accounts, Account Manager & Mode Switching

### 6.1 Scoped Account Storage (`src/main/config/accountStorage.ts`)
- Maintain a map of open SQLite handles keyed by scope (`'global'` → `<userData>/aide-accounts.db`, or normalized `projectPath` → `ctx.accountsDbPath`).
- Existing functions default to `'global'` scope so all non-isolated callers stay backward-compatible.
- Add `closeProjectAccountStorage(projectPath: string)` called when an isolated project window closes (or before deleting the DB on `Isolated → Standard` switch).

### 6.2 Scoped Account Manager & `AccountPool`
- `openAccountManagerWindow(parentWin, projectPath?)`:
  - Standard project → opens/focuses the shared global Account Manager window (`scope = 'global'`).
  - Isolated project → opens/focuses a project-scoped Account Manager window keyed by `projectPath`, titled `Account Manager — <projectName> [Isolated]`, with all `accounts:*` IPC calls bound to that project's `ProjectIsolationContext` and `aide-accounts.db`.
- `CLI → Load Account` submenu builds its items from the focused window's account scope.
- `offerRestartAfterAccountChange(toolId, parent, scope)`:
  - When `scope === 'global'`: only considers/restarts tabs in **non-isolated** projects (`!ptyMgr.isIsolated()`).
  - When `scope` is an isolated `projectPath`: only considers/restarts tabs in **that** project.
- `AccountPool`: keyed by `(scope, cli)` so limit rotations in an isolated project only read/mutate that project's `aide-accounts.db` and isolated CLI credential files and only restart tabs in that project; global pool rotations never touch isolated projects.

### 6.3 Mode Switching (`Standard ↔ Isolated`)
- Exposed via Settings → General → "This project — Environment" (when Settings is opened from a project window) AND via clicking the `Isolated` status-bar badge (opens Settings to that section or shows the switch dialog).
- Guard: if `pipelineManager.hasActiveRun(projectPath)` or plan autopilot is active or any headless subagent is running in `projectPath`, refuse the switch with a clear message (`Cannot change project isolation mode while a pipeline run, plan autopilot, or subagent is active.`).
- **Isolated → Standard:**
  - Confirmation dialog explicitly states: *"Switching to Standard mode will permanently delete all locally stored CLI transcripts, session history, cached state, and local logins/accounts inside this project's `.aide/` folder. Your project files, git repository, and plans will not be touched."*
  - Execution sequence:
    1. Close all PTY tabs in `projectPath` and await every PTY process exit (bounded by timeout, ensuring Windows releases SQLite WAL locks).
    2. Close `ThinkingWatcher` / tool watchers and close project `aide-accounts.db`.
    3. Remove `isolated-home/`, `aide-accounts.db*`, `aide-hooks/`, `headless/`, `usage-cache/`, `open-sessions.json`, `session-meta-cache.json`, `shell-history.txt` under `.aide/users/<userHash>/`.
    4. Write `isolated: false` in `.aide/project.json`.
    5. Refresh window isolation state (`isolated = false`), register in `recentProjects` / `runtime/`, broadcast state update to renderer (hides `Isolated` badge), and create a fresh initial tab.
- **Standard → Isolated:**
  - Confirmation dialog explicitly states: *"Switching to Isolated mode creates a clean, self-contained environment inside `.aide/`. Existing CLI transcripts and sessions will no longer be visible in this project and you will need to sign in again. Existing transcripts will remain in your system's global CLI directories because AIDE cannot cleanly remove individual project entries from third-party CLI databases."*
  - Execution sequence:
    1. Close all PTY tabs in `projectPath` and await every PTY process exit.
    2. Stop watchers, remove project from global `recentProjects` / `openSessions` (`aide-state.json`), global `session-meta-cache.json`, and global `runtime/`.
    3. Write `isolated: true` in `.aide/project.json`, call `ensureAideGitExclude(projectPath)` and `ensureIsolationDirectories(ctx)`.
    4. Refresh window isolation state (`isolated = true`), broadcast state update to renderer (shows `Isolated` badge), and create a fresh initial tab.

---

## 7. Vertical Slices (Rolling-Horizon Plan)

1. **Slice 1 — Isolation Core, First-Open Trust+Mode Dialog, Host-Leak Elimination, Guards, Shell & Toolbar** *(expanded into concrete tasks now)*:
   - `isolation-core`: `projectIsolation.ts` (`ProjectIsolationContext`, `.aide/project.json`, `.git/info/exclude`, `buildBaseIsolationEnv`, diagnostics path redaction), unit tests.
   - `trust-open-flow`: First-open Trust + Standard/Isolated prompt before `.aide/` creation, clean cancellation with zero traces, status bar `Isolated` badge.
   - `aide-host-silence`: Eliminate AIDE host leaks for isolated projects (`aide-state.json` / local `open-sessions.json`, local `session-meta-cache.json`, local `aide-hooks/` & `headless/` dirs, `diagnostics` redaction, hiding from global `runtime/` & `agent_list(scope: "all")`, local pipeline/git tmp dir), `plain-shell` history redirection, `toolbar.json` isolation + `useHostProfile` opt-out + toolbar guide update, `CliTool` isolation contract + universal blocking guards across PTY/UI/Headless/Subagents.
2. **Slice 2 — Per-CLI Defense-in-Depth Adapters, Scanners, Trust & Headless** *(milestone — expand after Slice 1)*:
   - Thread `ProjectIsolationContext` through all 7 CLI adapters (`claude-code`, `codex`, `open-code`, `qwen-code`, `cursor-agent`, `devin`, `antigravity`), their scanners, `prepareProject`, `ThinkingWatcher`, `HistoryViewer`, `Skills` scanner, usage caches, and headless runners with unit tests proving zero global path fallback when isolated.
3. **Slice 3 — Project-Scoped Accounts, Account Manager, `AccountPool` & Mode Switching** *(milestone — expand after Slice 2)*:
   - Multi-scope `aide-accounts.db`, scoped `AccountManager` & `CLI → Load Account`, isolated `AccountPool` & tab-restart boundaries, and `Standard ↔ Isolated` mode switching UI + teardown/cleanup + tests.
4. **Slice 4 — Final `spec-audit`** *(milestone)*:
   - Fresh read-only audit against every `REQ-1..REQ-13` and `Non-Goal`, verifying Windows & POSIX behavior, full typecheck & test suite, and updating status to Implemented.
