# Self-update

AIDE updates in place on a click for **Windows portable** builds and **Linux AppImage**
builds (when `APPIMAGE` is set). Dev runs and Linux `.deb` packages keep the "Download Update"
button, which opens the releases page (updating a system `.deb` requires root/`apt`).

## Decisions

- **Portable.** No installer; the Windows portable folder or Linux `.AppImage` file can live
  anywhere the user can write.
- **On click only.** Nothing is downloaded until "Update" is pressed in the update dialog.
  The dialog opens from the reminder and from a click on the version in the status bar.
- **Work blocks the update.** A pipeline run (running, pausing, waiting) or a plan autopilot
  (running, deciding) shows "Stop all pipeline runs first", at "Update" and again at
  "Restart to Update". A paused run does not block: it resumes as paused after any restart.
- **No code signing.** `SHA256SUMS` comes from the same release as the artifact, over HTTPS.
  It catches a corrupted download, not a compromised release; anyone who can publish a
  release on the repository can reach every user who presses "Update".

## Flow

1. **Find.** `updater.ts` keeps the release assets. `selectInstallAssets` requires both the
   platform artifact (`AIDE-windows-x64-<version>-portable.7z` on Windows, `AIDE-linux-x64-<version>.AppImage`
   on Linux) and `SHA256SUMS`, both from the repository's release URL. Releases without them
   stay manual.
2. **Download** (`selfUpdate.ts`). With progress and cancel: the checksum file first, then the
   artifact, hashed as it arrives:
   - **Windows:** into `<install>\.update\staging-<pid>\`.
   - **Linux AppImage:** into `<userData>/self-update/<appImageHash>/staging-<pid>/` (since
     `dirname(process.execPath)` is inside a read-only `/tmp/.mount_*` FUSE mount; hashing the
     canonical `$APPIMAGE` path isolates transactions between different AppImages sharing one
     profile). The target AppImage's parent directory is checked for write permission before
     downloading.
3. **Prepare.**
   - **Windows:** unpacks with the bundled `resources\7za.exe` (from `7zip-bin`);
     `findBuildRoot` checks the result is a build.
   - **Linux AppImage:** no unpacking is needed; the verified `.AppImage` is marked executable
     (`chmod 0755`).
   The dialog then offers "Restart to Update"; it can wait for days.
4. **Gate.** At restart: work, toolbar processes, and other AIDE instances from the same
   install (detected via `Win32_Process` on Windows, or `/proc/<pid>/{environ,exe,cmdline}`
   matching `$APPIMAGE` on Linux; the user closes them, then "Check Again").
5. **Quit.** On `will-quit`, past the point where a window can refuse to close, AIDE writes
   `apply.json`, copies the platform helper (`apply-update.ps1` on Windows; `apply-update.sh`
   with `chmod 0755` on Linux) out of `app.asar` into the update directory, and starts it
   detached.
6. **Swap.** The helper replaces the install and starts the new version (see below).
7. **Settle.** Every start calls `settleUpdateFolder`, see below.

## The Windows helper (`resources/updater/apply-update.ps1`)

A running AIDE holds its exe, asar and `.node` files, so the helper:

1. Waits for every process running from the install folder to exit (`Wait-Process`, 120 s).
   If some are still there, it starts AIDE again and reports; nothing has been touched.
2. Stops the remaining MCP shims. These are `AIDE.exe` in Node mode, and one started by an
   agent outside AIDE outlives AIDE. It is useless without AIDE and only holds the files;
   that agent loses its AIDE tools until its next start.
3. Moves each entry of the new build into place, the old one into `.update\old\`. Only names
   the new build has are replaced, so files the user keeps in the folder stay. A file removed
   from a later build stays behind too, which is harmless.
4. Starts the new `AIDE.exe` with the original arguments and working directory, and waits
   for it to report in. If it exits first, every move is undone and the old version starts.
   A slow start is not a failure: after 60 s the new version is kept.

## The Linux AppImage helper (`resources/updater/apply-update.sh`)

Run via `/bin/sh <updateDir>/apply-update.sh <updateDir>/apply.json`:

1. Waits for the quitting PID and any other AIDE Electron processes from `$APPIMAGE`
   (detected via `/proc` with symlink canonicalization, ignoring `ELECTRON_RUN_AS_NODE=1`
   MCP/hook shims and zombies) to exit (up to 120 s). If any remain at the limit, nothing is
   touched (including any pre-existing `<appimage>.old`), `result.json` reports the error,
   and AIDE starts again.
2. Copies the staged `.AppImage` to `<appimage>.new.<pid>` in the same directory as `$APPIMAGE`
   and runs `chmod 0755` so the swap is always a same-filesystem atomic rename.
3. Backs up the existing `$APPIMAGE` to `<appimage>.old` (or an unoccupied
   `<appimage>.old.<pid>` path if `<appimage>.old` is already an existing file, symlink, or
   directory — preserving whatever is there), using a hard link when supported and `cp -p`
   otherwise, then atomically replaces `$APPIMAGE` via `mv -f`.
4. Launches the new `$APPIMAGE` with the original arguments, working directory (`OWD`),
   `--appimage-extract-and-run` when the session was launched in FUSE-free extract-and-run
   mode, and a one-time `AIDE_SELF_UPDATE_ATTEMPT` token matching `apply.json`'s `attemptId`,
   clearing stale mount variables (`APPIMAGE`, `APPDIR`, `ARGV0`, `OWD`). Waits up to 60 s
   for `started` containing that exact `attemptId` (so an unrelated launch cannot acknowledge
   startup or delete the rollback copy).
   - On success (or slow start past 60 s): removes `<appimage>.old` and writes `result.json`
     with `{"ok":true,"error":""}`.
   - If the new AppImage exits before writing a matching `started`: atomically restores
     `<appimage>.old` over `$APPIMAGE`, writes `result.json` with `{"ok":false,"error":"..."}`,
     and restarts the previous version (preserving `--appimage-extract-and-run` when set).

## Update directory protocol

The update directory is `<install>\.update\` on Windows and
`<userData>/self-update/<appImageHash>/` on Linux AppImage. Both platforms share the same file
protocol:

| File | Written by | Meaning |
|---|---|---|
| `staging-<pid>/` | AIDE | A download; kept at start while that process lives |
| `apply.json` | AIDE, at quit | The helper's input (`appImagePath`, `attemptId`, `extractAndRun` on Linux); its presence means an update was applied |
| `started` | New version, at start | The helper may stop waiting (contains `attemptId` on Linux) |
| `result.json` | Helper | The outcome; on failure it exists before the old version starts |
| `helper.pid` | Linux helper | Present while the helper runs so a concurrent launch does not delete the folder before `result.json` is written |
| `old/` (Win), `helper.log` | Helper | Replaced files (Linux keeps `<appimage>.old` beside `$APPIMAGE`); the log goes to the diagnostics trail on failure |

At start, `settleUpdateFolder` settles the update directory:

- **Windows:** writes `started` when `apply.json` has neither `started` nor `result.json`.
  When `result.json` exists it reads the outcome and removes the folder; with `started` but
  no `result.json` the helper died and the folder is removed as well.
- **Linux AppImage:** ignores the directory unless `apply.json`'s `appImagePath` matches the
  running AppImage. When neither `started` nor `result.json` exists, it writes `started`
  (containing `attemptId`) **only** if `AIDE_SELF_UPDATE_ATTEMPT` matches `apply.json`'s
  `attemptId`; unrelated launches leave the directory untouched. When `started` exists without
  `result.json`, the directory is preserved while `helper.pid` is still alive and removed once
  the helper has exited. When `result.json` exists, it reads the outcome and removes the
  folder.

On both platforms, a failed update reopens the dialog with its error.

## Release

`scripts/release.mjs` writes `release/SHA256SUMS` and uploads it with the release artifacts.
See [`release-format.md`](release-format.md).

## Tests

`installer.test.ts` covers the pure logic (platform asset selection, `isSelfUpdateSupported`,
`resolveUpdateDir`, Linux `/proc` inspection, and `settleUpdateFolder`). `selfUpdate.test.ts`
tests `canSelfUpdate()` across Windows, Linux AppImage, Linux `.deb`, and dev runs.
`applyUpdateScript.test.ts` runs the real platform helper against a fake install: on Windows,
`apply-update.ps1` with a copy of `cmd.exe` standing in for `AIDE.exe`; on Linux,
`apply-update.sh` with fake executable AppImage scripts (swap, rollback, running-process
timeout). The Electron side (`selfUpdate.ts`, the dialog) is tested by hand on a packaged
build; only a release that carries `SHA256SUMS` can be the target, so the first real update
needs two such releases.
