---
id: linux-smoke-test
title: Smoke-test AIDE and its build artifact on Linux
status: planned
rank: null
tags: [platform]
docs: [docs/linux-migration.md, docs/linux-port-spec.md, BUILDING-linux.md]
code: []
reason: null
blockedFrom: null
label: null
claim: null
decidedAgainst: null
reopened: false
history: null
confirmed: null
acknowledged: null
check: null
source: docs/linux-port-spec.md (§11 final Linux release verification)
activeBy: []
created: 2026-11-20T16:24:35.574Z
closed: null
---

## Description
Stages 1–3 and Phases 1–2 of `docs/linux-port-spec.md` (including POSIX process-group toolbar termination in `src/main/toolbar/processManager.ts`) are implemented.

**Completed on Debian 12 (`aide-linux` VM):**
- Provisioning, `npm ci`, and native `npm run rebuild` (`node-pty` + `better-sqlite3`).
- `npm test` on Linux (the two initial Debian 12 failures were fixed in §7b `linux-smoke-fixes`).
- Production build (`NODE_OPTIONS="--max-old-space-size=3072" npm run build` for 4 GB RAM VMs) and `npm run pack:linux`, confirming `AIDE-<version>-x86_64.AppImage` and `AIDE-<version>-amd64.deb` outputs.
- AppImage boot on minimal Debian 12 after installing `fuse` and `libfuse2` (XFCE4/xrdp desktop and headless `xvfb-run`).

**Remaining final release checks on Debian 12 (`aide-linux` VM) before closing:**
- Re-run `npm run typecheck`, `npm test`, `NODE_OPTIONS="--max-old-space-size=3072" npm run build`, and `npm run pack:linux` on the final Phase 2 tree (confirming `resources/hooks/**` and `resources/updater/**` unpack cleanly).
- Verify `curl`-free CLI hook fallback (`resources/hooks/post-hook.cjs`) without `curl` on `PATH`.
- Verify XDG "Open With..." associated app discovery and launch.
- Verify packaged AppImage in-place self-update against a GitHub release carrying `AIDE-<version>-x86_64.AppImage` + `SHA256SUMS` (and confirm `.deb` stays notify-only).
- Verify `scripts/release.mjs --platform linux` packaging, `SHA256SUMS` merge, and GitHub publish end-to-end.
- Verify `npm run diagnose` Linux `coredumpctl` / `journalctl` corroboration.

## Journal
- 2026-11-20 created by Allex/tab 2
- 2026-12-02 moved to planned; recorded completed Debian 12 VM smoke tests (npm ci, rebuild, npm test + §7b fixes, 4 GB RAM build with NODE_OPTIONS, pack:linux AppImage/deb, FUSE boot with fuse+libfuse2) and listed remaining Phase 2 final release checks.
- 2026-12-02 Allex/tab 7: Verified final Phase 2 tree (commit 79c4cf0) on Debian 12 VM (aide-linux, static 192.168.1.97): npm run typecheck PASS, npm test PASS (78/78 files, 806 passed, 0 failed), electron-vite build PASS, npm run pack:linux PASS (AIDE-0.1.499-x86_64.AppImage + AIDE-0.1.499-amd64.deb), xvfb-run boot PASS, and Allex confirmed basic interactive launch over RDP. Remaining for next release: live scripts/release.mjs --platform linux publish + packaged AppImage self-update E2E test.
