# Stale Skills Warning — Specification

Status: **in progress** (§1 implemented; §2 pending)

## Goal

AI CLI skill formats and model conventions evolve over time, so skills left untouched for months quietly drift out of date. AIDE should watch discovered skills in the background without slowing down project startup, surface a subtle status bar warning when one or more skills have not been updated within a configurable threshold (default: 90 days / ~3 months), and let the user inspect those skills, mark them up to date, or launch an interactive CLI agent tab to review them (matching the toolbar AI Helper pattern).

---

## 1. Configuration, CLI Skill Roots, Async Scanner & IPC

### 1.1 AppConfig (`src/main/config/appConfig.ts`)

Add a `skills` section to `AppConfig`:

```ts
export interface SkillsConfig {
  /** Warn when a skill's SKILL.md has not been modified for at least this many days. 0 disables the warning. */
  staleDays: number
}
```

- Default: `{ staleDays: 90 }`.
- Sanitization helper (applied on load in `initAppConfig()` and on save via IPC): if `staleDays` is a finite number `>= 0`, store `Math.floor(staleDays)` (clamped to a reasonable upper bound such as `3650`); otherwise fall back to `90`. `0` explicitly disables staleness warnings.

### 1.2 Shared Types & Prompt Builder (`src/shared/skillsTypes.ts`)

Define shared types imported by main, preload, and renderer:

```ts
export type SkillScope = 'project' | 'global'

export interface SkillsConfig {
  staleDays: number
}

export interface SkillInfo {
  /** Canonical realpath of SKILL.md (deduplication key). */
  realPath: string
  /** Skill name from YAML frontmatter `name`, or parent directory basename as fallback. */
  name: string
  /** Optional short description from YAML frontmatter `description`. */
  description?: string
  /** Scopes where this canonical skill was discovered (at least one). */
  scopes: SkillScope[]
  /** Human-readable CLI / shared source labels (e.g. ["Shared (.agents)", "Codex", "Antigravity"]). */
  sources: string[]
  /** Last modification timestamp (ms since epoch) of the real SKILL.md file. */
  mtimeMs: number
  /** Whole days elapsed since mtimeMs (clamped >= 0). */
  ageDays: number
  /** True when staleDays > 0 && ageDays >= staleDays. */
  isStale: boolean
}

export interface SkillsScanResult {
  skills: SkillInfo[]
  staleCount: number
  staleDays: number
  scannedAt: number
}

export interface SkillActionResult {
  ok: boolean
  error?: string
}
```

Also export pure helpers in `src/shared/skillsTypes.ts`:
- `formatSkillAge(ageDays: number): string` — concise English age label (`Today`, `1d ago`, `45d ago`, `3 mo ago`, `1 yr ago`).
- `buildSkillReviewPrompt(skills: SkillInfo[]): string` — builds the English prompt passed to `terminalCreateWithPrompt`:
  - Lists each selected skill with its name, canonical `SKILL.md` path, scopes, connected sources, and age.
  - Instructs the agent to review each skill's frontmatter, structure, and instructions against current CLI and model conventions, discuss proposed changes with the user before rewriting files, and clearly say when a skill is still up to date.

### 1.3 CLI Skill Directory Declarations (`src/main/pty/cliTools/`)

Add an optional field to `CliTool` in `src/main/pty/cliTools/types.ts`:

```ts
export interface CliSkillDirs {
  /** Relative paths inside a project root, e.g. ['.claude/skills']. */
  project?: string[]
  /** Function returning absolute global skill directories for the given home directory. */
  global?: (home: string) => string[]
}
```

Add `readonly skillDirs?: CliSkillDirs` to `CliTool` and populate it on the 7 registered AI CLI adapters:

| CLI ID | Project roots | Global roots |
|---|---|---|
| `claude-code` | `.claude/skills` | `<home>/.claude/skills` |
| `codex` | `.codex/skills` | `<CODEX_HOME or home/.codex>/skills` |
| `antigravity` | `.agent/skills`, `.gemini/skills` | `<home>/.gemini/config/skills`, `<home>/.gemini/skills` |
| `open-code` | `.opencode/skills` | `<XDG_CONFIG_HOME or home/.config>/opencode/skills` |
| `cursor-agent` | `.cursor/skills` | `<home>/.cursor/skills` |
| `qwen-code` | `.qwen/skills` | `<home>/.qwen/skills` |
| `devin` | `.devin/skills` | `<XDG_CONFIG_HOME or home/.config>/devin/skills`, `<home>/.devin/skills` |

Shared Agent Skills roots (always included regardless of activated CLIs):
- Project: `<projectPath>/.agents/skills` (source label `Shared (.agents)`)
- Global: `<home>/.agents/skills` (source label `Shared (.agents)`)

### 1.4 Async Skill Scanner & Service (`src/main/skills/skillScanner.ts`, `src/main/skills/skillService.ts`)

**Performance & Non-Blocking Startup Guarantee:**
- **Zero synchronous filesystem calls** (`fs.promises.*` only).
- **Nothing runs inside `openProjectAndTrack()`** (`src/main/windows/editor.ts`) so project startup latency is completely unaffected.
- Scans are initiated asynchronously after the editor UI renders (from renderer idle callback) or on explicit events (dialog open, Refresh, Settings save, CLI activation change, Mark up to date, throttled window focus).
- Concurrent scan calls for the same `(projectPath, staleDays, activatedTools)` are coalesced so duplicate scans do not pile up.

**Discovery & Deduplication Algorithm (`scanSkills`):**
1. Build the list of roots to scan:
   - Shared project + global `.agents/skills`
   - For each tool ID in `activatedToolIds`, look up its `CliTool` via `getToolById(id)` and add its `skillDirs.project` (resolved against `projectPath`) and `skillDirs.global(home)`.
   - Deduplicate identical root `(dirPath, scope, sourceLabel)` entries before touching disk.
2. For each root directory (processed concurrently via `Promise.all`):
   - Call `fs.promises.readdir(rootDir, { withFileTypes: true })`; silently skip on `ENOENT`/`EACCES`/`ENOTDIR`.
   - For each direct child entry:
     - Skip dot-prefixed entries (`entry.name.startsWith('.')`, e.g. `.trash`, `.system`, `.git`).
     - Accept entries where `entry.isDirectory() || entry.isSymbolicLink()` (required for Windows NTFS junctions, where `isDirectory()` is `false` and `isSymbolicLink()` is `true`).
     - Candidate file: `join(rootDir, entry.name, 'SKILL.md')`.
     - Resolve `realPath = await fs.promises.realpath(candidate)` and `st = await fs.promises.stat(realPath)`; skip if missing, broken link, or `!st.isFile()`.
     - Canonical key: `process.platform === 'win32' ? realPath.toLowerCase() : realPath`.
     - Merge into the result map:
       - Keep one `SkillInfo` per canonical key (so a skill linked into Claude, Codex, OpenCode, and Antigravity via junctions is counted **once**, not four times).
       - Merge `scopes` (preserving `project` before `global`, deduplicated) and `sources` (deduplicated).
       - Use `st.mtimeMs` from the **real `SKILL.md`** (never the junction/directory mtime).
3. For each unique canonical skill, read up to the first 4096 bytes of `realPath` asynchronously (`fh.open` + `fh.read` + `fh.close`) to parse optional YAML frontmatter (`---` ... `---`) for `name` and single-line `description`. Fall back to parent directory basename for `name` if absent or malformed.
4. Compute `ageDays = Math.max(0, Math.floor((nowMs - mtimeMs) / 86_400_000))` and `isStale = staleDays > 0 && ageDays >= staleDays`.
5. Sort: stale skills first (`isStale === true`), then oldest first (`mtimeMs` ascending), tie-breaking by `name.localeCompare(...)`.
6. Return `{ skills, staleCount, staleDays, scannedAt: nowMs }`.

**Mark Up To Date (`markSkillReviewed`):**
- Uses **`fs.promises.utimes(realPath, now, now)`** directly on the canonical `SKILL.md` file — no extra state file or config table, and git remains clean because file contents do not change.
- **Security boundary:** `skillService` tracks the set of canonical `realPath` values discovered for each project (and refreshes if empty). `markSkillReviewed(projectPath, targetRealPath)` and `revealSkill(projectPath, targetRealPath)` MUST verify that `targetRealPath` matches a known discovered skill before touching disk or calling `shell.showItemInFolder`. Reject unknown paths with `{ ok: false, error: 'Skill not found in discovered skills.' }`.
- Catch `EACCES`/`EPERM`/`ENOENT` and return `{ ok: false, error: err.message }`.

### 1.5 IPC Channels & Cross-Window Broadcast (`src/main/ipc/index.ts`)

Add IPC handlers:
- `skills:scan` → scans skills asynchronously for `projectOf(event.sender)` using `getActivatedTools()` and `getAppConfig().skills.staleDays`; returns `SkillsScanResult`.
- `skills:mark-reviewed` (`realPath: string`) → validates and touches `SKILL.md` `mtime = now`; on success broadcasts `skills:changed` to **all** open editor windows (since global skills appear in every project window); returns `SkillActionResult`.
- `skills:reveal` (`realPath: string`) → validates against discovered skills and calls `shell.showItemInFolder(realPath)`; returns `SkillActionResult`.
- `settings:get-skills` → returns `getAppConfig().skills`.
- `settings:save-skills` (`skills: SkillsConfig`) → sanitizes, saves via `updateAppConfig({ skills })`, and broadcasts `skills:changed` to all open editor windows.

Also broadcast `skills:changed` to all open editor windows when CLI tool activation changes in `cli-tools:activate` and `cli-tools:deactivate`.

---

## 2. Preload Bridges, Settings UI, Status Bar Sensor & Review Dialog

### 2.1 Preload & Renderer Type Definitions

Keep preload interfaces, object implementations, and `src/renderer/src/env.d.ts` strictly in sync:
- `src/preload/editor.ts` (`EditorAPI` + exposed object) and `src/renderer/src/env.d.ts`:
  - `skillsScan: () => Promise<SkillsScanResult>`
  - `skillsMarkReviewed: (realPath: string) => Promise<SkillActionResult>`
  - `skillsReveal: (realPath: string) => Promise<SkillActionResult>`
  - `onSkillsChanged: (cb: () => void) => () => void`
- `src/preload/settings.ts` (`SettingsAPI` + exposed object) and `src/renderer/src/env.d.ts`:
  - `getSkillsConfig: () => Promise<SkillsConfig>`
  - `saveSkillsConfig: (config: SkillsConfig) => Promise<void>`

### 2.2 Settings Window (`src/renderer/src/windows/SettingsApp.tsx`)

In the **General** tab (directly after the **Updates** fieldset), add a **Skills** fieldset:
- Label: `Warn when a skill has not been updated for (days)`
- Numeric input (`type="number"`, `min={0}`, `max={3650}`, `step={1}`) bound to `skills.staleDays`.
- Helper text: `Skills older than this show a warning in the status bar. Set to 0 to disable.`
- Load via `window.settingsApi.getSkillsConfig()` and save alongside the other General settings via `window.settingsApi.saveSkillsConfig(skills)`.

### 2.3 Status Bar Sensor (`src/renderer/src/components/layout/StatusBar.tsx`)

- **Background load after project open:** inside a `useEffect`, schedule the initial `window.editorApi.skillsScan()` via `window.requestIdleCallback` (with fallback to `Promise.resolve().then(...)` when unavailable). Cancel the idle callback on unmount. Never block initial render or project open.
- **Event-driven refresh (no polling timers):**
  - Subscribe to `window.editorApi.onSkillsChanged` → trigger async `skillsScan()`.
  - Listen to `window` `'focus'` event → if at least `60_000` ms have elapsed since `lastScanAt` (timestamp comparison only, no timers), trigger async `skillsScan()`.
- **Visual presentation:**
  - Render **only** when `skillsStatus && skillsStatus.staleDays > 0 && skillsStatus.staleCount > 0`.
  - Place cleanly in the status bar (left sensor group after `<UsageLabel />` or right sensor group before cursor/version — prefer left group alongside `<PlanSensor />` and `<UsageLabel />` so it is clearly visible even when no file is open).
  - Text: `⚠ 1 stale skill` / `⚠ N stale skills` in `#ffe066` (high-contrast warm warning yellow against `#007acc`), `cursor: 'pointer'`.
  - Tooltip (`title`): `${staleCount} ${staleCount === 1 ? 'skill has' : 'skills have'} not been updated in over ${staleDays} days. Click to review.`
  - Clicking opens `<StaleSkillsDialog />`.

### 2.4 Stale Skills Review Dialog (`src/renderer/src/components/layout/StaleSkillsDialog.tsx`)

Modal dialog styled consistently with `UpdateDialog.tsx` and `MainToolbar.tsx`'s `PresetDialog` (all UI text strictly in **English**, zero `console.*` calls):
- **Header:**
  - Title: `Skills Review`
  - Subtitle: `Skills not updated in over ${staleDays} days are flagged as stale.`
  - `Refresh` button to trigger a manual re-scan.
- **Body (scrollable):**
  - Inline error banner if a `Mark up to date` or `Reveal` action fails.
  - **Stale Skills** section (top):
    - Select all / deselect all convenience toggle when multiple stale skills exist.
    - All stale skills are checked by default when the dialog opens (preserving manual checkbox changes across refreshes when skills remain present).
    - Each row displays:
      - Checkbox
      - Skill `name` (bold) + scope badge (`Project`, `Global`, or `Project + Global`)
      - Age (`4 mo ago` / `95d ago`) + connected sources (`Codex, Antigravity`)
      - Canonical `realPath` (subtle muted monospace line with ellipsis)
      - Row actions: `Reveal` (opens folder in OS file manager) and `Mark up to date` (touches `SKILL.md` `mtime = now` via `skillsMarkReviewed` and refreshes immediately).
  - Empty stale state: `All discovered skills are up to date.`
  - **Up to date** section (below):
    - Collapsed toggle button `Show up-to-date skills (N)` / `Hide up-to-date skills (N)`.
    - Expanded rows show the same metadata + checkbox (unchecked by default, allowing the user to review an up-to-date skill too if desired) + `Reveal`.
- **Footer:**
  - Left: split-button matching `MainToolbar.tsx`'s `PresetDialog`:
    - Loads activated CLI tools via `window.editorApi.getCliTools()`.
    - Primary button: `Ask ${selectedTool.name} to review` (disabled when 0 skills are selected or no CLI tools are available).
    - Dropdown arrow `▾` when `cliTools.length > 1` to pick which CLI tab to launch.
    - Clicking calls `window.editorApi.terminalCreateWithPrompt(tool.id, buildSkillReviewPrompt(selectedSkills))` and closes the dialog.
  - Right: `Close` button.
- Closing via backdrop click or `Escape` key.

---

## 3. Verification & Constraints

- Strictly English UI text and documentation.
- Zero `console.log`/`console.warn`/`console.error` calls.
- Zero synchronous FS calls on project open; zero new polling timers (`docs/timers.md` untouched).
- `npm run typecheck` and `npm test` pass cleanly.
- Unit tests cover:
  - `skillScanner`: project + global scanning, activated-CLI filtering, dot-directory skipping, symlink/junction `realpath` deduplication with merged scopes/sources, `SKILL.md` frontmatter parsing & fallback, `staleDays` boundary and `0` disabled behavior, `markSkillReviewed` updating `mtime` & rejecting unknown paths, `formatSkillAge`, and `buildSkillReviewPrompt`.
  - `appConfig`: `skills.staleDays` default & sanitization.
