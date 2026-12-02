# Building & running AIDE on Linux

Full Linux (x64) support (Stages 1–3 plus Phases 1 and 2 of
[`docs/linux-port-spec.md`](docs/linux-port-spec.md)) is complete for both
**running from source** via `npm run dev` and building **packaged AppImage / deb**
artifacts via `npm run pack:linux` or `scripts/release.mjs`.

Target: x64, glibc-based distros (Ubuntu 22.04+ / Debian 12+ / Linux Mint 21–22 / Fedora / Gentoo).
Wayland and X11 both work.

> **Status: Full Linux support complete.** Includes the `inotify`-safe filtered FS watcher,
> POSIX process-group toolbar termination, PNG window icons and OS-neutral UI, `PATH` +
> `~/.local/bin` executable discovery and non-POSIX shell quoting, case-sensitive and XDG
> paths, cross-PC **Remote Peers** pairing/messaging, `curl`-free CLI hooks (Node /
> `ELECTRON_RUN_AS_NODE` fallback), XDG "Open With..." associated apps, **AppImage
> self-update** (`.deb` stays notify-only), Linux release packaging and `SHA256SUMS`
> merging in `scripts/release.mjs`, and best-effort Linux crash corroboration
> (`coredumpctl` / `journalctl`) in `npm run diagnose`.

## System prerequisites

AIDE ships two native modules — `node-pty` and `better-sqlite3` — that must be
compiled against Electron's ABI. You need a working C/C++ toolchain, Python, and `git`
(`curl` is optional — preferred for CLI hooks when present, with an automatic Node /
`ELECTRON_RUN_AS_NODE` fallback via `resources/hooks/post-hook.cjs`):

### Debian / Ubuntu
```bash
sudo apt install build-essential python3 git
# Optional (lowest CLI hook overhead; AIDE falls back to post-hook.cjs without it):
# sudo apt install curl
```

### Linux Mint
Mint is Ubuntu-based, so the Debian/Ubuntu steps apply — with two version
caveats:

- **Mint 21.x** (based on Ubuntu 22.04): use the package names exactly as in the
  Debian/Ubuntu blocks below.
- **Mint 22.x** (based on Ubuntu 24.04): several runtime libraries were renamed
  with a `t64` suffix in the 64-bit `time_t` transition. Use the `t64` names:
  ```bash
  sudo apt install build-essential python3 git
  sudo apt install libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libgtk-3-0t64 \
       libgbm1 libasound2t64 libx11-xcb1
  ```
- **LMDE** (Debian-based Mint): follow the plain Debian/Ubuntu names.

If you are unsure which name a package has, `apt install` will suggest the
correct one when it can't find the requested package.

### Fedora
```bash
sudo dnf install @development-tools python3 git
```

### Gentoo
```bash
sudo emerge --ask sys-devel/gcc sys-devel/make dev-lang/python dev-vcs/git \
     net-libs/nodejs
```

Ensure that `python3`, `node`, and `npm` are on `PATH` before continuing.
On a minimal profile, install Electron's runtime libraries as well:
```bash
sudo emerge --ask dev-libs/nss media-libs/alsa-lib media-libs/mesa \
     x11-libs/gtk+:3 x11-libs/libX11 x11-libs/libXcomposite \
     x11-libs/libXdamage x11-libs/libXrandr x11-libs/libxcb
```

Electron itself pulls in a few shared libraries at runtime (X11, nss, etc.).
On a minimal/server install add:
```bash
# Debian / Ubuntu / Mint 21 / LMDE
sudo apt install libnss3 libatk1.0-0 libatk-bridge2.0-0 libgtk-3-0 \
     libgbm1 libasound2 libx11-xcb1

# Mint 22 / Ubuntu 24.04 (t64 package names)
sudo apt install libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libgtk-3-0t64 \
     libgbm1 libasound2t64 libx11-xcb1
```

A login shell is required for the integrated terminal. AIDE spawns
`$SHELL -l` (falling back to `/bin/bash -l`), and for non-POSIX login shells
(such as `fish` or `nu`) runs startup commands via `/bin/sh -c` before
`exec`ing your login `$SHELL`. Make sure `$SHELL` points at a real interactive shell.

## Build steps

```bash
npm install
npm run rebuild        # electron-rebuild -f -w node-pty,better-sqlite3
npm run dev            # launches the app
```

`npm run rebuild` is **required even for `dev`** — the prebuilt binaries that
`npm install` fetches target Node, not Electron, and will fail to load with an
ABI-mismatch error otherwise. Re-run it after any Electron version bump.

## Packaging (AppImage + deb)

```bash
npm run build          # electron-vite production build
npm run pack:linux     # electron-builder --linux --publish=never
```

> **Memory note:** On 4 GB RAM machines/VMs, bundling Monaco in the renderer can hit
> Node's default ~2 GB V8 heap cap (`JavaScript heap out of memory`). Either give the
> machine ≥8 GB RAM or raise the heap limit (with swap enabled):
> `NODE_OPTIONS="--max-old-space-size=3072" npm run build`.

Artifacts land in `release/` as `AIDE-<version>-x86_64.AppImage` and
`AIDE-<version>-amd64.deb` (`electron-builder` expands `${arch}` in
`electron-builder.yml` → `linux` to `x86_64` for AppImage and `amd64` for deb).
Native modules (`node-pty`, `better-sqlite3`), `resources/mcp/**`, `resources/hooks/**`,
and `resources/updater/**` are unpacked from the asar (`asarUnpack`) so they execute cleanly
at runtime.

### Releasing Linux artifacts (`scripts/release.mjs`)

For the combined Windows + Linux release from Windows, use
`node scripts/release-all.mjs --token-file <path>`. It sends a Git bundle of the
release tag to the Debian VM and builds from a fresh detached checkout. If Windows
is already published but Linux is missing or incomplete, running it again
finishes Linux for the same tag without bumping the version.

`scripts/release.mjs` supports both Windows and Linux releases via `--platform win|linux|auto`
(defaulting to the current OS):

```bash
# On Linux — builds, packages AppImage + deb, generates/merges SHA256SUMS, and publishes:
GITHUB_TOKEN=... node scripts/release.mjs --platform linux

# On 4 GB RAM machines/VMs:
NODE_OPTIONS="--max-old-space-size=3072" GITHUB_TOKEN=... node scripts/release.mjs
```

- When run on a new commit, it bumps the patch version, runs `npm run build` + `npm run pack:linux`,
  commits and tags `v<version>`, generates release notes, writes `release/SHA256SUMS`, and
  publishes `AIDE-<version>-x86_64.AppImage`, `AIDE-<version>-amd64.deb`, and `SHA256SUMS`.
- When run on an existing release tag already published from Windows (e.g. `v<version>` has
  `AIDE-<version>-portable.7z` and `SHA256SUMS`), it builds the Linux packages **without** bumping
  `package.json`, reuses the existing GitHub release notes, merges the Linux hashes into the
  existing `SHA256SUMS` (preserving Windows entries), and uploads the Linux artifacts and
  updated `SHA256SUMS`.

### Running the AppImage on Debian / Mint / Ubuntu 24.04

AppImages need FUSE 2, which Mint 22, Ubuntu 24.04, and minimal Debian 12 cloud images
do not install by default (you'll see `dlopen(): error loading libfuse.so.2` or
`fuse: failed to exec fusermount: No such file or directory`). On minimal Debian 12,
**both** `fuse` (for `fusermount`) and `libfuse2` (for `libfuse.so.2`) are required.
Either install FUSE 2:
```bash
sudo apt install libfuse2t64       # Mint 22 / Ubuntu 24.04
sudo apt install libfuse2          # Mint 21 / Ubuntu 22.04 (do not install `fuse` on Ubuntu 22.04)
sudo apt install fuse libfuse2     # Debian 12 (minimal — provides both fusermount and libfuse.so.2)
```
or run without FUSE by self-extracting:
```bash
chmod +x release/AIDE-<version>-x86_64.AppImage
./release/AIDE-<version>-x86_64.AppImage --appimage-extract-and-run
```
The `.deb` (`sudo apt install ./release/AIDE-<version>-amd64.deb`) has no FUSE
dependency and is the simpler route on Mint.

**Icon:** packaging uses `app_icon.png`. electron-builder expects at least a
512×512 source for crisp Linux desktop icons; the current icon is 388×388 and
will be upscaled with some quality loss. Replace `app_icon.png` with a ≥512²
export when convenient.

## Cross-platform validation

The repo is hosted on gitverse.ru (not GitHub), so there is no GitHub Actions
matrix. To validate a change on both targets before release, run on each OS:

```bash
npm ci
npm run rebuild
npm run typecheck
npm test
npm run build
npm run pack        # Windows
npm run pack:linux  # Linux
```

If a gitverse.ru CI pipeline is set up later, mirror these steps in a
`windows` + `ubuntu` matrix.

## CLI tools

Install detection and session binding are cross-platform across the supported AI CLI
tools (Claude Code, Codex, Cursor Agent, OpenCode, Qwen Code, Devin, and Antigravity).
On Linux, AIDE searches `PATH` and `~/.local/bin` for executable files. Confirm a
tool is discoverable with e.g.:
```bash
command -v claude
```
- **Session binding:** the PTY manager binds sessions through two paths (it does not
  call `/proc` process-tree owner-resolution helpers):
  1. **Sole waiting tab:** when a tool's session watcher discovers a new session and
     exactly one unbound tab for that tool is waiting, AIDE assigns the session to
     that tab directly.
  2. **Supported CLI hooks (deterministic binding):** Claude Code, Antigravity, and
     Devin report authoritative `tabId` + session/transcript metadata to AIDE's local
     hook server, binding deterministically even when multiple tabs are open.
  - **Limitation for hookless tools:** for tools without CLI hooks (Codex, Cursor
    Agent, OpenCode, Qwen Code), if multiple unbound tabs of the same tool are
    waiting simultaneously, assignment is ambiguous and deferred — wait for one new
    tab to bind before starting another unbound tab for the same tool.
- **Hook transport (`curl` optional):** Claude Code, Antigravity, and Devin hooks
  prefer `curl` when an executable `curl` binary is installed (lowest startup overhead)
  and automatically fall back to `resources/hooks/post-hook.cjs` via `node` or
  `ELECTRON_RUN_AS_NODE=1` when `curl` is absent.

## Platform behavior notes
- **File watcher:** on Linux, AIDE uses a filtered per-directory watcher that skips
  dot-prefixed directories (`.git`, `.aide`, etc.) and heavy build/dependency
  directories (`node_modules`, `dist`, `build`, `target`, etc.) with a per-project
  watch budget to reduce `inotify` usage. If the watch cap or OS `ENOSPC` / `EMFILE`
  limit is still reached, AIDE logs the limit event and keeps existing watches
  running instead of failing silently.
- **Toolbar processes:** commands spawn in their own POSIX process group and are
  terminated as a group (`SIGTERM` with `SIGKILL` escalation), so stopping a toolbar
  command cleans up child processes as well. "Open project in file manager" uses
  `xdg-open .` on Linux (`open .` on macOS, `explorer.exe .` on Windows).
- **"Open With..." associated apps:** on Linux, AIDE detects file MIME types via
  `xdg-mime` (falling back to `gio info`), discovers registered desktop handlers via
  `gio mime` plus XDG `mimeapps.list` / `mimeinfo.cache`, parses `.desktop` entries
  (skipping `NoDisplay=true`, `Hidden=true`, and `Terminal=true`), and launches apps
  detached with FreeDesktop `Exec` field-code expansion. "Open in File Manager" and
  "Show in Folder" work via the system file manager.
- **Remote Peers (Cross-PC Agents):** Remote Access is disabled by default and
  starts when AIDE launches. Enable **Allow remote connect** under
  **Settings → Remote Access**, save Settings, and restart all AIDE instances on
  each machine where you changed the setting. Then open **Remote Connect** from the
  destination machine's top menu bar to view its reusable 6-digit PIN, and enter
  that PIN in the source machine's **Settings → Remote Access → Remote Peers
  (Cross-PC Agents) → Add Peer** form (port `3847`). Pairing issues a per-peer
  bearer token; once paired, `agent_list` (`scope: "all"`) and `agent_send` reach
  remote interactive agent tabs via `@<peerName>:<projectKey>:<tabId>`.
- **Updater:** packaged Windows portable builds and packaged Linux **AppImage** builds
  (when `APPIMAGE` is set) support in-app self-update (downloading, verifying against
  `SHA256SUMS`, and swapping in place via a detached helper with rollback; see
  [`docs/self-update.md`](docs/self-update.md)). Packaged `.deb` installs and dev runs
  remain **notify-only** — they check GitHub Releases for newer versions and link to
  the release page.
- **Crash diagnostics (`npm run diagnose`):** reads `$XDG_CONFIG_HOME/aide/diagnostics`
  (default `~/.config/aide/diagnostics`) and adds best-effort Linux OS crash corroboration
  from `coredumpctl` and `journalctl -k` (each source degrades cleanly if unavailable or
  restricted, returning zero OS events if neither is usable).
- **Unreal/Unity integration:** Windows-only — their preset groups are hidden and
  project auto-detection is skipped off Windows (registry-based engine discovery has
  no Linux equivalent).

## Linux VM smoke-test checklist

Run through this checklist on a Linux VM (x64, e.g. Debian 12) to verify a release build:

1. **Dependencies, native rebuild & unit tests**
   - [ ] Install system prerequisites and Node/npm (`curl` is optional).
   - [ ] `npm ci` succeeds cleanly.
   - [ ] `npm run rebuild` compiles `node-pty` and `better-sqlite3` against Electron's ABI.
   - [ ] `npm run typecheck && npm test` passes on Linux.
2. **From-source launch (`npm run dev`)**
   - [ ] `npm run dev` opens the Project Picker and editor window cleanly with the PNG window/taskbar icon.
   - [ ] Context menu and binary viewer show OS-neutral labels ("Open in File Manager", "Show in Folder").
3. **Packaging & artifact launch (`npm run pack:linux`)**
   - [ ] `NODE_OPTIONS="--max-old-space-size=3072" npm run build && npm run pack:linux` produces `release/AIDE-<version>-x86_64.AppImage` and `release/AIDE-<version>-amd64.deb` (on 4 GB RAM machines, `NODE_OPTIONS` prevents V8 OOM while bundling Monaco).
   - [ ] Launch `./release/AIDE-<version>-x86_64.AppImage` (with `fuse` + `libfuse2` on Debian 12, `libfuse2t64` on Ubuntu 24.04 / Mint 22, or `--appimage-extract-and-run`): app boots and opens a project with working terminal + SQLite.
   - [ ] Install and launch the `.deb` (`sudo apt install ./release/AIDE-<version>-amd64.deb`): app boots and opens a project with working terminal + SQLite.
4. **Terminal & CLI tools**
   - [ ] Integrated terminal spawns your login shell and resizes cleanly.
   - [ ] Installed CLI tools (on `PATH` or `~/.local/bin`) are detected and can be activated.
   - [ ] Launch an AI CLI session (e.g. Claude Code): session binds to its tab, title updates, and resume works.
   - [ ] Verify CLI hooks work without `curl` (on a `curl`-less VM/container, or after removing `curl` from `/usr/bin`, `/bin`, `~/.local/bin`, and `PATH`): confirm the generated per-tab hook config invokes `resources/hooks/post-hook.cjs` (and `hook-transport-fallback` is recorded in diagnostics) and that session binding / title hooks succeed.
5. **File tree & git**
   - [ ] Open a repository containing `node_modules/` and `.git/`: file tree loads without `inotify` `ENOSPC` errors.
   - [ ] Create, edit, and delete files externally: file tree and git status indicators (`●`, `?`) auto-update; diff view renders HEAD vs disk.
6. **Toolbar process-group termination**
   - [ ] Run a toolbar command that spawns child processes (e.g. a dev server or `sh -c 'sleep 300 & wait'`).
   - [ ] Re-click the button and kill the process: confirm both the shell and its child processes exit cleanly (`ps` shows no orphans).
7. **MCP server**
   - [ ] Inside an AI agent tab connected to AIDE's MCP server, verify basic tools (e.g. `task_snapshot`, `agent_list`) respond without errors.
8. **Remote Peers pairing (Windows ↔ Linux VM)**
   - [ ] On each machine that needs Remote Access enabled, open **Settings → Remote Access**, enable **Allow remote connect**, save Settings, and restart all AIDE instances so the remote server starts on TCP port `3847` (ensure port `3847` is reachable between host and VM).
   - [ ] Open an interactive agent tab on the destination machine so there is a live agent to discover and message.
   - [ ] On the destination machine, click **Remote Connect** in the top menu bar to open the Remote Connect dialog and note its reusable 6-digit PIN.
   - [ ] On the source machine, open **Settings → Remote Access → Remote Peers (Cross-PC Agents)**, enter `Name`, the destination `Host:Port`, and that 6-digit PIN in **Add Peer**, and click **Pair**.
   - [ ] Click **Test** on the paired outbound peer and confirm it reports online with the expected agent count (at least 1).
   - [ ] From an agent tab on the source machine, call `agent_list` (`scope: "all"`) and verify the destination tab appears as `@<peerName>:<projectKey>:<tabId>`.
   - [ ] Call `agent_send` targeting `@<peerName>:<projectKey>:<tabId>` and confirm delivery to the interactive agent tab on the destination machine.
   - [ ] (Optional) Click **Revoke** on the destination machine's Authorized Clients list and verify subsequent peer requests are rejected.
9. **Desktop integration, self-update & diagnostics**
   - [ ] Right-click a file in the File Tree → **Open With...** lists installed XDG `.desktop` applications and opens the file cleanly.
   - [ ] In the packaged AppImage, confirm the update dialog supports in-place self-update (when a newer release with `AIDE-<version>-x86_64.AppImage` + `SHA256SUMS` exists); in the `.deb` install, confirm the dialog stays notify-only with a releases link.
   - [ ] Run `npm run diagnose` and verify it reads `~/.config/aide/diagnostics` and reports Linux system crash logs cleanly (returning 0 without errors even if `coredumpctl` is not installed).
