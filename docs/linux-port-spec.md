# AIDE Linux Port Specification

Status: **Complete** — Phases 1 and 2 implemented.

## Goal

Bring AIDE to full Linux (x64) parity with Windows, delivered in two phases:

- **Phase 1 — Minimal Bootable Port + Remote Peers (implemented & unit-tested on Windows):** Fix every blocker and high-impact Linux bug so AIDE launches cleanly on a Linux VM (`npm run dev` and `npm run pack:linux`), opens projects without exhausting `inotify`, manages toolbar processes cleanly, shows proper window icons and OS-neutral labels, detects CLI tools reliably, handles POSIX shells and case-sensitive paths correctly, and supports authenticated cross-PC `agent_list` / `agent_send` over `RemoteServer`. Ends with a **checkpoint** so the user can spin up a Linux VM, launch AIDE there, pair Windows ↔ Linux VM, and continue Phase 2 with live Linux testing and cross-machine agent collaboration.
- **Phase 2 — Full Linux Parity (implemented & verified on the Linux VM):** Remove the hard `curl` dependency from CLI hooks, implement XDG "Open With..." associated apps, implement AppImage self-update, extend `scripts/release.mjs` for Linux artifacts, and finalize Linux docs.

Existing foundation (from `docs/linux-migration.md`, Stages 1–3): `src/main/platform/{index,processTree}.ts`, `electron-builder.yml` (`AppImage` + `deb`), `BUILDING-linux.md`, cross-platform pipeline engine, `processRunner`, headless adapters, `aide-mcp.cjs`, remote access, diagnostics, and task tracker.

---

## Phase 1 — Minimal Bootable Port

### 1. Linux-safe FS Watcher (`linux-fs-watcher`)

**Problem:** `src/main/filetree/watcher.ts` calls `fs.watch(projectPath, { recursive: true }, onFsEvent)`. On Linux (Node 20+ / Electron 33), recursive `fs.watch` creates one `inotify` watch per subdirectory across the entire tree — **including `node_modules/`, `.git/`, `dist/`, `build/`, and other ignored/dot directories** — because dot-segment filtering currently runs only inside the `onFsEvent` callback. Medium/large repositories exhaust `fs.inotify.max_user_watches` (`ENOSPC`), and the `catch {}` block swallows the error silently, killing live file-tree updates, auto git-status refresh, and disk-change observers (`aide/config.json`, `aide/tasks/`, etc.).

**Design:**
- Keep the existing `fs.watch(projectPath, { recursive: true })` path on `win32` and `darwin` (where the OS uses native directory-tree watchers without per-dir watch limits).
- On `linux`, introduce a dedicated helper module `src/main/filetree/linuxWatcher.ts` (pure, testable on any OS via exported functions):
  - Exports `createFilteredTreeWatcher(rootDir, options, onChange)` returning `{ close(): void; watchedDirCount(): number; limitHit: boolean }`.
  - Walks `rootDir` non-following symlinks (`withFileTypes: true`, ignoring `dirent.isSymbolicLink()`) and attaches a non-recursive `fs.watch(dir, ...)` to each non-ignored directory.
  - **Ignored directory names** (skipped during walk and when newly created): any segment starting with `.` (`.git`, `.aide`, `.vscode`, `.next`, etc.) plus heavy build/dependency directories: `node_modules`, `dist`, `out`, `build`, `target`, `__pycache__`, `.venv`, `venv`, `Intermediate`, `Binaries`, `Saved`, `DerivedDataCache`, `Library`, `Temp`, `Obj`.
  - **Dynamic subdirs:** when an event arrives for a relative path that is a newly created non-ignored directory (verify with `lstatSync` — not symlink, `isDirectory()`), attach watches to it and its non-ignored children. When a watched directory is removed or emits an error (`ENOENT` / `EACCES`), close and remove its watch cleanly.
  - **Relative paths:** emit events with the path relative to `rootDir` (using `/` or platform separator — `onFsEvent` already splits on `[/\\]` and joins with `projectPath`), matching the contract of recursive `fs.watch`.
  - **Watch budget & `ENOSPC` handling:** cap watches at a safe ceiling (configurable, default e.g. `4096`) and handle `ENOSPC` / `EMFILE` explicitly: stop adding further watches, set `limitHit = true`, invoke an `onLimit(reason)` callback once, and **do not throw** so already-attached watches keep working.
- In `src/main/filetree/watcher.ts`:
  - Use `createFilteredTreeWatcher` when `process.platform === 'linux'`; keep `fs.watch(..., { recursive: true })` otherwise.
  - Log watch errors and `ENOSPC`/budget limits via `logEvent('fs-watcher-error' | 'fs-watcher-limit', ...)` from `src/main/diagnostics` instead of swallowing them silently.
  - Ensure `stopProjectWatcher` closes all per-dir watchers cleanly.

**Unit tests (`src/main/filetree/linuxWatcher.test.ts`):**
- Skips dot-prefixed dirs (`.git`, `.aide`) and `node_modules` — no watches attached to them, changes inside them do not emit events.
- Emits relative paths for file changes in root and nested non-ignored dirs.
- Dynamically watches a newly created non-ignored subdirectory and emits events for files created inside it.
- Respects `maxWatches` cap and invokes `onLimit` once without crashing.
- `close()` closes every watcher and stops further callbacks.

---

### 2. Toolbar Process-Group Termination (`toolbar-process-group`)

**Problem:** `src/main/toolbar/processManager.ts` spawns toolbar commands with `spawn(command, [], { cwd, shell: true, windowsHide: true })` (no `detached: true`) and kills them on non-Windows with `proc.kill('SIGTERM')`. On Linux, that only terminates `/bin/sh`, leaving child processes (dev servers, `npm run ...`, compilers) orphaned and holding ports/files.

**Design:**
- Match the proven POSIX pattern already used in `src/main/pipeline/processRunner.ts`:
  - On `process.platform !== 'win32'`, spawn with `detached: true` so the shell becomes the leader of its own process group (`pgid === proc.pid`).
  - Extract a small testable helper (e.g. `killProcessTree(proc, opts)` or in `src/main/platform/index.ts` as `killTree`) that:
    - On `win32`: runs `taskkill /pid <pid> /f /t` (existing behavior).
    - On POSIX: sends `SIGTERM` to the process group via `process.kill(-pid, 'SIGTERM')` (falling back to `proc.kill('SIGTERM')` if `-pid` throws `ESRCH`/`EPERM`), waits up to a grace period (e.g. 2000ms) for `proc` to exit, and if still alive sends `process.kill(-pid, 'SIGKILL')` (with fallback `proc.kill('SIGKILL')`), bounded overall by `KILL_TIMEOUT_MS` (5000ms).
  - Never leave unhandled errors if the process already exited (`ESRCH`).
  - Ensure `forceKill` resolves promptly when the process exits without waiting for the timeout.

**Unit tests (`src/main/toolbar/processManager.test.ts` or `src/main/platform/killTree.test.ts`):**
- Verifies Windows path invokes `taskkill /pid <pid> /f /t`.
- Verifies POSIX path calls `kill(-pid, 'SIGTERM')`, resolves immediately on exit without sending `SIGKILL`, and escalates to `kill(-pid, 'SIGKILL')` if the process ignores `SIGTERM`.
- Verifies `ESRCH` is ignored cleanly.

---

### 3. Window Icons and OS-Neutral UI (`window-icons-and-ui`)

**Problem:**
1. All 10 `BrowserWindow` constructors pass `icon: join(__dirname, '../../app_icon.ico')`. On Linux (GTK/X11/Wayland), Electron requires a PNG (`app_icon.png`, already present at repo root) — `.ico` produces missing/blank window and taskbar icons.
2. Renderer UI has Windows-specific labels: `"Open in Explorer"` (`FileTree.tsx:196, 300`) and `"Show in Explorer"` (`BinaryViewer.tsx:454`).
3. `src/main/startupArgs.ts:28-30` shows only `E:\Projects\Foo` in `--help`.

**Design:**
- Add `appIconPath(baseDir: string): string` (or `APP_ICON_FILENAME = isWindows ? 'app_icon.ico' : 'app_icon.png'`) in `src/main/platform/index.ts`.
- Update all 10 window files in `src/main/windows/` (`accountManager.ts`, `cliTools.ts`, `editor.ts`, `fileViewer.ts`, `historyViewer.ts`, `picker.ts`, `remoteConnect.ts`, `sessionPicker.ts`, `settings.ts`, `startupPicker.ts`) to use the platform helper (`app_icon.ico` on Windows, `app_icon.png` on Linux/macOS).
- Update renderer labels:
  - `src/renderer/src/components/filetree/FileTree.tsx`: change `"Open in Explorer"` → `"Open in File Manager"` (or OS-aware if `platform` is exposed; neutral `"Open in File Manager"` / `"Reveal in File Manager"` is clean and matches `toolbarConfig.ts`'s `"Open project in file manager"`).
  - `src/renderer/src/components/editor/BinaryViewer.tsx`: change `"Show in Explorer"` → `"Show in Folder"`.
- Update `src/main/startupArgs.ts` `--help` usage examples to use a platform-appropriate path (`E:\Projects\Foo` on Windows, `/path/to/project` on POSIX).

---

### 4. Platform Executable Discovery, Shell Quoting & Case-Sensitive / XDG Paths (`platform-exec-and-shell`)

**Problem:**
1. `findExecutablePosix` (`src/main/platform/index.ts:123-135`) calls `accessSync(join(dir, name), constants.X_OK)`, which returns `true` for a directory named `name` on `PATH` (directories have `+x`), and does not check `~/.local/bin` (which GUI-launched AppImage/deb sessions often omit from `PATH`).
2. `resolveExecutable` (`src/main/pipeline/headless/common.ts:13-27`) checks `existsSync(candidate)` without verifying `statSync(candidate).isFile()` and `X_OK` on POSIX.
3. `defaultShell(command)` (`src/main/platform/index.ts:33-34`) runs `${process.env.SHELL} -l -c "${command}; exec \"${file}\" -l"`. If `$SHELL` is `fish`, `nu`, or `csh`/`tcsh`, POSIX syntax (`; exec`, `shellLiteral`'s `'\''` quoting, etc.) breaks.
4. `claudeCode.ts:241,251`, `antigravity.ts:308`, `devin.ts:250` interpolate config/settings paths in double quotes (`--settings "${path}"`), which expands `$` and `` ` `` in POSIX shells. `shellLiteral()` already exists in `launchFiles.ts`.
5. Unconditional `.toLowerCase()` on paths in `antigravityScanner.ts:48-55`, `devinScanner.ts:83-85` (which also forces `\` separators), `codexScanner.ts:33-35`, and `src/renderer/src/components/tasks/taskLinks.ts:23` causes collisions on case-sensitive Linux filesystems.
6. `openCodeScanner.ts:34-35` hardcodes `~/.local/share/opencode` ignoring `XDG_DATA_HOME`; `scripts/analyze-crashes.mjs:38-41` hardcodes `~/.config/aide` ignoring `XDG_CONFIG_HOME`.

**Design:**
- `src/main/platform/index.ts`:
  - Export a helper `isExecutableFilePosix(filePath: string): boolean` that checks `statSync(filePath).isFile()` and `accessSync(filePath, constants.X_OK)`.
  - In `findExecutablePosix(name)`: scan `PATH` entries plus `~/.local/bin` (deduplicated) using `isExecutableFilePosix`.
  - In `defaultShell(command)`: on POSIX, if `command` is provided and the basename of `$SHELL` is not a known POSIX-compatible shell (`bash`, `zsh`, `sh`, `dash`, `ash`, `ksh`, `mksh`), run the bootstrap via `/bin/sh -c "${command}; exec \"${userShell}\" -l"` (or pass `userShell` safely) so POSIX command quoting always works while still dropping the user into their login `$SHELL` afterwards.
- `src/main/pipeline/headless/common.ts`:
  - In `resolveExecutable`, on POSIX verify `statSync(candidate).isFile()` and `accessSync(candidate, constants.X_OK)` before returning a candidate.
- `src/main/pty/cliTools/{claudeCode,antigravity,devin}.ts`:
  - Use `shellLiteral(path)` instead of `"${path}"` when appending `--settings`, `--mcp-config`, `--config` paths to interactive PTY commands.
- Case-sensitive path normalization:
  - Add a small helper (e.g. `normalizePathForCompare(p, platform)` in `src/main/platform/index.ts` or per-scanner): lowercase only when `platform === 'win32' || platform === 'darwin'`; preserve case on Linux. Normalize trailing slashes consistently without forcing `\` on POSIX.
  - Apply in `antigravityScanner.ts`, `devinScanner.ts`, `codexScanner.ts`, and `src/renderer/src/components/tasks/taskLinks.ts` (for renderer, only lowercase when path looks like a Windows drive/UNC path or on Windows).
- XDG paths:
  - `openCodeScanner.ts`: use `process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')`.
  - `scripts/analyze-crashes.mjs`: use `process.env.XDG_CONFIG_HOME || join(homedir(), '.config')`.

**Unit tests:**
- `findExecutablePosix` rejects directories with `+x`, finds executable files in `PATH` and `~/.local/bin`.
- `defaultShell(command)` uses `$SHELL -l -c` for `bash`/`zsh` and falls back to `/bin/sh -c` for `fish`/`nu`.
- Path normalization preserves case on `linux` and lowercases on `win32`.

---

### 5. Remote Peers Backend & Authentication (`remote-peers-backend`)

**Goal:** Enable cross-PC inter-agent discovery and messaging (`agent_list` / `agent_send`) between paired AIDE instances over the existing `RemoteServer` aggregator (port 3847), with secure one-time PIN pairing → 256-bit bearer tokens and per-peer revocation.

**Design:**
- **Peer store (`src/main/remote/peerStore.ts`, pure + testable):**
  - Stored in `join(app.getPath('userData'), 'remote-peers.json')` (written with `mode: 0o600` on POSIX).
  - Schema:
    - `outbound`: array of `{ id: string; name: string; url: string; token: string; addedAt: string }` (remote AIDE hosts this machine can call; `name` validated as `[a-zA-Z0-9._-]{1,32}`, unique case-insensitively; `url` normalized `http://<host>:<port>`).
    - `inbound`: array of `{ id: string; name: string; tokenHash: string; pairedAt: string; lastUsedAt?: string }` (remote machines allowed to call this machine; stores SHA-256 hex digest of the bearer token, never the plaintext token).
  - Helpers:
    - `hashToken(token)` (SHA-256 hex) and `verifyBearerToken(header, inboundList)` using `crypto.timingSafeEqual`.
    - CRUD operations for adding/removing outbound peers and issuing/revoking inbound peers.
- **PIN-based pairing & rate limiting (`src/main/remote/index.ts`):**
  - Add a simple in-memory per-IP rate limiter for pairing (e.g. max 5 failed attempts per minute → HTTP 429).
  - On the aggregator server (port 3847), add three endpoints:
    - `POST /api/peers/pair`: accepts `{ pin: string; peerName: string }`. Validates `pin` with `validatePin(pin)` (returns 401 on invalid PIN, 429 on rate limit). Generates a 256-bit token (`randomBytes(32).toString('hex')`), records an `inbound` entry (`{ id, name: peerName, tokenHash }`), and responds `200 { ok: true, id, token }`.
    - `GET /api/peers/agents`: requires valid `Authorization: Bearer <token>` matching an `inbound` peer (returns 401 otherwise). Updates `lastUsedAt` and returns `{ agents: AgentInfo[] }` from this machine's local `AgentMessagingService` (`scope: 'all'`, local only — **never** recursively fans out to this machine's own outbound peers, preventing loops!).
    - `POST /api/peers/send`: requires valid `Authorization: Bearer <token>`. Accepts `{ target: string; message: string; from: { id: string; title?: string; toolName?: string; projectName?: string; host?: string } }`. Routes to this machine's local `AgentMessagingService` (preserving all safety checks: idle/busy queuing, `hasUserDraft` rejection) and returns `AgentSendResult`.
  - Add a client helper `pairWithRemotePeer(url, pin, localPeerName)` in `src/main/remote/peerClient.ts` that calls `POST <url>/api/peers/pair`, saves the returned token in `outbound` peers, and supports `listRemotePeerAgents(peer, timeoutMs = 2500)` and `sendRemotePeerMessage(peer, req, timeoutMs = 4000)`.
- **MCP & `AgentMessagingService` integration (`src/main/agents/agentMessaging.ts`, `src/main/pipeline/mcp/agentTools.ts`):**
  - Extend `AgentInfo` with optional `host?: string` (absent for local agents; set to `<peerName>` for remote agents).
  - Addressing syntax:
    - Local: `<projectKey>:<tabId>` (unchanged).
    - Remote: `@<peerName>:<projectKey>:<tabId>`.
    - Update `parseAgentTarget` to recognize `@<peerName>:<projectKey>:<tabId>` and return `{ peer?: string; projectKey: string; tabId: string }`.
  - In `agent_list(scope: 'all')`:
    - Query local projects/processes as before, AND in parallel query all configured `outbound` peers with a short timeout (2.5s).
    - Prefix remote agent IDs with `@<peerName>:` and set `host: peer.name`, `sameProject: false`, `isSelf: false`.
    - If any peer is unreachable/times out/returns 401, do not fail `agent_list`; include `unreachablePeers: Array<{ name: string; error: string }>` in the `agent_list` JSON response when non-empty.
  - In `agent_send(to, message)`:
    - When `to` has `@<peerName>:`, look up that outbound peer and call `sendRemotePeerMessage`.
    - Format the sender's `from` metadata cleanly (including `host: os.hostname()` and a reply hint: if the receiving machine has a matching outbound peer or knows the sender's address, agents can reply via `agent_send`; otherwise note that it came from remote host `<hostname>`).
  - Update `agent_list` / `agent_send` tool descriptions in `agentTools.ts` to document `@<peer>:<projectKey>:<tabId>` addressing.

**Unit tests (`src/main/remote/peerStore.test.ts`, `src/main/agents/agentMessaging.test.ts`):**
- `peerStore`: save/load round-trip, token hashing & `timingSafeEqual` verification, revocation invalidates token immediately, duplicate/invalid peer names rejected.
- Pairing rate limiter blocks after 5 failed attempts.
- `parseAgentTarget` handles bare `tabId`, `<projectKey>:<tabId>`, and `@<peerName>:<projectKey>:<tabId>`.
- `AgentMessagingService`: `scope: 'all'` merges local + remote peer agents with `@peer:` prefix, skips unreachable peers without failing, never fans out recursively on remote requests, and routes `agent_send` to the matching peer.

---

### 6. Remote Peers Settings UI (`remote-peers-ui`)

**Goal:** Give the user a clean UI in **Settings → Remote Access** to pair with another AIDE machine via host + 6-digit PIN, test/remove outbound peers, and view/revoke inbound paired PCs.

**Design:**
- **IPC (`src/main/ipc/index.ts`, `src/preload/settings.ts`, `src/renderer/src/env.d.ts`):**
  - `remote-peers:list` → returns `{ outbound: Array<{ id, name, url, addedAt }>, inbound: Array<{ id, name, pairedAt, lastUsedAt? }> }` (never sends plaintext tokens to the renderer).
  - `remote-peers:pair` (`{ name, url, pin }`) → calls `pairWithRemotePeer`, returns `{ ok: true, peer }` or `{ ok: false, error }`.
  - `remote-peers:remove-outbound` (`{ id }`) → removes an outbound peer.
  - `remote-peers:revoke-inbound` (`{ id }`) → revokes an inbound peer's token immediately.
  - `remote-peers:ping` (`{ id }`) → calls `GET /api/peers/agents` with short timeout and returns `{ ok: true, agentCount }` or `{ ok: false, error }` so the user can verify connectivity in one click.
  - Remember preload convention: update both the interface and object literal in `src/preload/settings.ts`, plus `src/renderer/src/env.d.ts`.
- **UI (`src/renderer/src/windows/SettingsApp.tsx` — Remote Access tab):**
  - Add a **Remote Peers (Cross-PC Agents)** section (all UI text in English):
    - **Connected Peers (outbound):** list showing name, URL, "Test" button (shows online + agent count or error), and "Remove" button; plus an inline **"Add Peer"** form (`Name`, `Host:Port` e.g. `192.168.1.50:3847`, `6-digit PIN`, `Pair` button with inline error/success feedback).
    - **Authorized Clients (inbound):** list of remote PCs that paired with this machine (`name`, `pairedAt`, `lastUsedAt`), each with a **"Revoke"** button.

---

### 7. Update Linux Documentation & VM Smoke-Test Checklist (`linux-docs-v1`) — **Checkpoint**

**Design:**
- Update `BUILDING-linux.md`:
  - Add `curl` to system prerequisites (Debian/Ubuntu, Mint, Fedora, Gentoo) until Phase 2 removes the hard `curl` dependency.
  - Fix stale statements (e.g. update the updater note to explain Windows self-update vs Linux notify-only until Phase 2; remove the stale "Stage 2" note for non-Claude CLI session binding).
  - Add a concise **Linux VM Smoke-Test Checklist** covering `npm ci`, `npm run rebuild`, `npm test`, `npm run dev`, `npm run pack:linux`, AppImage & `.deb` launch, terminal + CLI tools, file tree + git, toolbar kill, MCP, and pairing Windows ↔ Linux VM via Remote Peers.
- Update `docs/linux-migration.md` to link to `docs/linux-port-spec.md` as the active specification.

**Checkpoint:** Plan autopilot pauses here. The user sets up the Linux VM, brings up the minimal Linux build, pairs Windows ↔ Linux VM via Remote Peers, and verifies Phase 1 live before continuing to Phase 2.

---

## Phase 2 — Full Linux Parity (Developed on Windows, Verified on `aide-linux` VM over SSH)

### 7b. Linux Smoke-Test Fixes (`linux-smoke-fixes`)

**Problem:** The first live `npm test` run on Debian 12 (`aide-linux` VM) surfaced two Linux-only test failures:
1. `src/main/pipeline/processRunner.test.ts:69` (`runProcess > killAllProcessTreesSync kills live trees immediately`): `expect(isAlive(grandchild)).toBe(false)` received `true`. On POSIX, `process.kill(-pid, 'SIGKILL')` is asynchronous (the kernel marks the process dead asynchronously, and a child may briefly remain as a zombie until reaped — `process.kill(pid, 0)` still returns success for zombies!).
2. `src/main/viewer/previewFiles.test.ts:37` (`resolvePreviewPath > refuses paths out of the project`): `resolvePreviewPath(project, '/..%5Coutside%5Csecret.txt')` returned `status: 404` instead of `403`. On Linux, `\` is not a path separator, so `..\outside\secret.txt` is treated as a literal filename inside the project instead of a traversal attempt.

**Design:**
- `src/main/viewer/previewFiles.ts`: normalize backslashes `\` → `/` (or reject paths containing `\` after URL decoding) **before** path-traversal validation so URL-encoded backslash traversal payloads (`%5C`) are consistently rejected with `403` on all platforms.
- `src/main/pipeline/processRunner.test.ts`: on POSIX, wait briefly (bounded poll, e.g. up to 500ms) for `grandchild` to actually exit (and treat a Linux zombie `/proc/<pid>/stat` state `Z` as dead if the parent hasn't reaped it yet, or ensure the helper/test checks non-zombie liveness), while verifying `killAllProcessTreesSync` sends `SIGKILL` to the process group immediately.

**Acceptance:**
- Both `src/main/pipeline/processRunner.test.ts` and `src/main/viewer/previewFiles.test.ts` pass on both Windows and Linux.

---

### 8. `curl`-Independent CLI Hooks (`linux-hooks-transport`)

**Problem:** `claudeHooks.ts`, `antigravityHooks.ts`, and `devinHooks.ts` all generate hook commands invoking `curl -s -m 2 -X POST ... --data-binary @-`. Minimal Linux installs may lack `curl`, silently breaking deterministic session binding and Antigravity title/quota hooks.

**Design:**
- Deduplicate `resolveCurl()` into a shared helper `src/main/pty/cliTools/hookTransport.ts`.
- Provide a tiny zero-dependency Node script `resources/hooks/post-hook.cjs` (unpacked via `asarUnpack` in `electron-builder.yml`, just like `resources/mcp/**`) that reads stdin and POSTs it to the URL passed in `process.argv[2]` with a 2-second timeout, writing the response body to stdout (needed by Antigravity's `title.command` hook).
- Transport selection in `buildHookPostCommand(url)`:
  - If `curl` is found (`resolveCurl()` locates an actual executable file), keep using `curl` (fastest startup, ~5ms).
  - Otherwise on POSIX, fall back to `ELECTRON_RUN_AS_NODE=1 "<process.execPath>" "<post-hook.cjs>" "<url>"` (or `node` if on PATH) so hooks work even without `curl` installed, and log a one-time diagnostic note.
- Update `claudeHooks.ts`, `antigravityHooks.ts`, and `devinHooks.ts` to use `buildHookPostCommand(url)` (with proper quoting).
- Update `electron-builder.yml` `asarUnpack` to include `resources/hooks/**`.

**Unit tests (`src/main/pty/cliTools/hookTransport.test.ts`):**
- Uses `curl` when present, falls back to `post-hook.cjs` when absent.
- Integration test of `post-hook.cjs` against a local ephemeral `http.createServer`: forwards stdin payload, returns response body on stdout, exits 0 on success and exits cleanly within timeout on connection refusal.

---

### 9. Linux "Open With..." Associated Apps (`linux-associated-apps`)

**Problem:** `src/main/shell/associatedApps.ts:145` returns `[]` on non-Windows, leaving the "Open With..." menu empty on Linux.

**Design:**
- Keep the Windows implementation unchanged.
- Add a Linux implementation in `src/main/shell/associatedApps.ts` (extracting pure parsers into testable functions):
  1. Determine MIME type of `filePath` via `xdg-mime query filetype <filePath>` (fallback: `gio info -a standard::content-type <filePath>`).
  2. Discover associated `.desktop` ids via `gio mime <mimeType>` (which prints both the default and registered/recommended `.desktop` handlers) plus scanning `mimeapps.list` / `mimeinfo.cache` in `$XDG_DATA_HOME/applications`, `~/.local/share/applications`, `/usr/local/share/applications`, `/usr/share/applications`.
  3. Parse each `.desktop` file (`[Desktop Entry]`): read `Name`, `Exec`, `NoDisplay`, `Hidden`, `Terminal`. Skip `NoDisplay=true` or `Hidden=true`.
  4. Return deduplicated `AssociatedApp[]` (`{ id, name, exePath }`), caching the parsed `Exec` template by `id`.
  5. In `openFileWithApp(appId, filePath)`: on Linux, expand FreeDesktop `Exec` field codes (`%f`, `%F`, `%u`, `%U`, stripping `%i`, `%c`, `%k`, unescaping `%%`) and spawn detached with `stdio: 'ignore'` + `child.unref()`. (If `Terminal=true`, skip or run via default terminal — skipping terminal-only apps or handling them cleanly is fine; document the choice).

**Unit tests (`src/main/shell/associatedApps.test.ts`):**
- Parse `gio mime` output into ordered `.desktop` ids.
- Parse `.desktop` `[Desktop Entry]` sections (handling `Name`, `Exec`, `NoDisplay=true`, comments, other sections).
- Expand FreeDesktop `Exec` templates (`%f`, `%F`, `%u`, `%U`, quoted args, stripping `%i`/`%c`/`%k`, appending `filePath` when no placeholder is present).

---

### 10. Linux AppImage Self-Update (`linux-self-update`)

**Problem:** `src/main/updater/selfUpdate.ts` is Windows-only (`AIDE-${version}-portable.7z`, `7za.exe`, `apply-update.ps1`, `Win32_Process`). On Linux, `canSelfUpdate()` returns `false`.

**Design:**
- **Scope:** Support self-update for **AppImage** installations (`process.platform === 'linux' && app.isPackaged && Boolean(process.env.APPIMAGE)`). Packaged `.deb` installations stay notify-only (updating a system `.deb` requires root/apt; the existing notify-only dialog with download link is the right UX).
- `src/main/updater/installer.ts`:
  - Make `selectInstallAssets(assets, version, platform = process.platform)` platform-aware:
    - `win32`: `AIDE-${version}-portable.7z` + `SHA256SUMS`
    - `linux`: `AIDE-${version}-x86_64.AppImage` + `SHA256SUMS` (note: `electron-builder`'s `${arch}` resolves to `x86_64` for AppImage and `amd64` for deb, verified on Debian 12)
- `src/main/updater/selfUpdate.ts`:
  - `canSelfUpdate()`: returns `true` on `win32 && app.isPackaged`, or `linux && app.isPackaged && Boolean(process.env.APPIMAGE)`.
  - `updateDir()`: on Linux AppImage, store staging/result files in `join(app.getPath('userData'), 'self-update')` (since `dirname(process.execPath)` is inside the read-only `/tmp/.mount_*` FUSE mount, whereas `process.env.APPIMAGE` is the writable path to the `.AppImage` file).
  - `downloadAndStage`: on Linux AppImage, download the `.AppImage` file, verify SHA-256 against `SHA256SUMS`, `chmodSync(staged, 0o755)` — no `7za` unpacking needed!
  - `listAideProcesses()`: on Linux, read `/proc/<pid>/environ` or `/proc/<pid>/cmdline` + `/proc/<pid>/exe` (using `platform` helpers) to find other AIDE instances running from the same `$APPIMAGE` path.
  - `startHelper`: write a POSIX shell helper `resources/updater/apply-update.sh` (copied out of asar to `updateDir()`, `chmod 0o755`), spawn `/bin/sh <script> <config.json>` detached with `stdio: 'ignore'`, `unref()`.
  - `resources/updater/apply-update.sh`: waits for old PIDs to exit (up to `exitLimitSeconds`), atomically replaces `$APPIMAGE` (preserving backup `<appimage>.old` until the new AppImage starts, or rolling back on failure), writes `result.json` matching the exact schema `settleUpdateFolder` expects, and launches the new `$APPIMAGE` with original args.
- Update `docs/self-update.md` to document the Linux AppImage flow alongside Windows.

**Unit tests (`src/main/updater/installer.test.ts`):**
- `selectInstallAssets` selects `.7z` on `win32` and `-x86_64.AppImage` on `linux`, returning `null` if checksums or artifact are missing.
- Verify `settleUpdateFolder` handles result files from the Linux helper identically to Windows.

---

### 11. Release Script, Icon & Final Linux Polish (`linux-release-and-polish`)

**Design:**
- `scripts/release.mjs`:
  - Support building and releasing Linux artifacts (`npm run pack:linux` → `AIDE-${version}-x86_64.AppImage` and `AIDE-${version}-amd64.deb`) alongside or independently of Windows (`--platform win|linux|auto`, defaulting to current OS), including generating/merging `SHA256SUMS` entries for Linux artifacts and platform-appropriate CLI hints (not hardcoded `agy.exe`).
- `scripts/analyze-crashes.mjs`:
  - Add optional Linux crash corroboration (`coredumpctl` / `journalctl` best-effort when available, returning `[]` cleanly if unavailable).
- `electron-builder.yml` & `app_icon.png`:
  - Verify `app_icon.png` resolution (if <512×512, note or upscale cleanly if a higher-res source exists in the repo; do not degrade visual quality).
  - Verify `asarUnpack` covers `**/*.node`, `node_modules/node-pty/**`, `node_modules/better-sqlite3/**`, `resources/mcp/**`, `resources/hooks/**`.
- Finalize `BUILDING-linux.md` and `docs/linux-migration.md` with verified Linux VM results, self-update behavior (AppImage vs `.deb`), required `fuse` package alongside `libfuse2` on minimal Debian 12 (`sudo apt install fuse libfuse2` for `fusermount`), `NODE_OPTIONS="--max-old-space-size=3072"` recommendation for `npm run build` on 4 GB RAM machines, and close/update the `linux-smoke-test` task in the tracker once verified.
