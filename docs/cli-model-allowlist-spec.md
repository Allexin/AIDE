# Per-CLI Shared Models Allowlist, Model Update Checker & `models_list` MCP Tool

Status: In progress (§1 core data model, allowlist matcher, and catalog cache store; §2 per-CLI model discovery adapters; §3 background model update checker; §4 `models_list` MCP tool, `subagent_spawn` discovery/enforcement, pipeline/Curator/Plan Orchestrator enforcement, and agent docs; §5 shared CLI model DTOs, IPC handlers, preload APIs, Settings -> CLI Shared Models UI, Settings navigation, and Status Bar model-update sensor implemented; pending final spec audit)

## Overview

AIDE lets users activate multiple headless CLIs (`antigravity`, `codex`, `open-code`, `cursor-agent`, `devin`, `claude-code`). Previously, activation was binary per CLI and AIDE exposed no model catalog to agents or pipeline authors. As a result, agents had to guess which CLI hosted a requested model (e.g. Opus or Astra) and could even bypass disabled CLIs via shell commands — risking unintended API charges.

This specification introduces a **user-curated per-CLI Shared Models Allowlist**, an optional **background model update checker**, a standalone **`models_list` MCP tool**, and **strict allowlist enforcement** across subagents and pipelines — with **zero live CLI queries during agent or pipeline execution**.

---

## Requirements Checklist

- **REQ-1 (Per-CLI Allowlist Data Model & Semantics)**:
  - Each headless CLI has an optional model-sharing configuration persisted in `aide-config.json` (`appConfig.ts`):
    - `restrictModels: boolean` (default `false`, meaning allowlist is **not configured**),
    - `allowedModels: string[]` (user-selected model IDs),
    - `autoCheckModels: boolean` (default `false`).
  - **Default always allowed**: omitting `model` (`undefined` or empty string) is always permitted in both subagents and pipelines, regardless of allowlist configuration.
  - **Configured vs unconfigured**:
    - When `restrictModels === true` (allowlist configured): only omitted `model` (CLI default) or a model in `allowedModels` is permitted. Note: `restrictModels: true` with `allowedModels: []` explicitly restricts the CLI to default-only.
    - When `restrictModels === false` (not configured): any model is permitted (full backwards compatibility).
  - **OpenCode `#variant` matching**: for `open-code`, a model with an explicit variant suffix (`provider/model#variant`) is allowed if either the exact string or its base model (`model.split('#')[0]`) is in `allowedModels`.
- **REQ-2 (Per-CLI Model Discovery Adapters)**:
  - Implement read-only discovery for all 6 headless CLIs, respecting each CLI's executable resolution, AIDE proxy overrides (`getEnvOverrides()`), and optional `ProjectIsolationContext`:
    - `antigravity`: `agy models` (`id\tDisplay Name`), `supportsAutoCheck: true`.
    - `codex`: local `CODEX_HOME/models_cache.json` (`models[].slug`, `display_name`), `supportsAutoCheck: true`.
    - `open-code`: `opencode models --standalone` (already scoped to connected providers + built-in `opencode` free models), enriched with `provider` (prefix before `/`) and human-readable `name` from `opencode.db` (`kv['models-dev:v7:catalog']` gzipped `base` JSON; graceful fallback to slug if DB/catalog unavailable), `supportsAutoCheck: true`.
    - `cursor-agent`: resolved cursor executable with `--list-models` (with `NODE_USE_ENV_PROXY: '1'` proxy env), parsing `id - Display Name` (stripping ANSI, skipping headers/auto-default line as appropriate), `supportsAutoCheck: true`.
    - `devin`: `devin models list`, parsing indented model IDs and display names/families, `supportsAutoCheck: true`.
    - `claude-code`: no live CLI list command (`supportsAutoCheck: false`); returns standard aliases (`opus`, `sonnet`, `haiku`, `opus[1m]`, `sonnet[1m]`) with `source: 'aliases'`.
  - Subprocess queries use a bounded timeout (e.g. 20s), `windowsHide: true`, and return structured `{ ok: false, error }` without throwing unhandled errors.
- **REQ-3 (Catalog Cache & Background Update Checker)**:
  - Persist fetched catalogs and check state in `<userData>/aide-cli-models.json` (separate from `aide-config.json`): per-CLI `models[]`, `seenModelIds[]`, `lastCheckedAt`, `lastError`.
  - On first successful fetch for a CLI (`seenModelIds` not yet initialized), seed `seenModelIds` with the fetched IDs so first-time setup does not spam "new model" notifications.
  - Background checker initializes in `src/main/index.ts` (startup check if stale + 24h interval, documented in `docs/timers.md`) and checks **only** CLIs that are activated, installed, `supportsAutoCheck: true`, and have `autoCheckModels === true`.
  - Diff computation:
    - **Missing allowed models**: IDs in `allowedModels` absent from the latest **successful non-empty** catalog fetch. Transient fetch errors NEVER mark models as missing and NEVER silently uncheck user selections.
    - **Unseen new models**: IDs in the latest catalog absent from `seenModelIds`.
  - Broadcast `cli-models:status-changed` to all open `BrowserWindow`s whenever status changes. Support manual `Refresh` and `Mark seen` actions.
- **REQ-4 (Settings -> CLI UI & Status Bar Sensor)**:
  - All UI text MUST be in English.
  - Inside each activated headless CLI section on the **CLI** tab of Settings (`SettingsApp.tsx`), add a **Shared Models (Allowlist)** block:
    - Checkbox/toggle: `Restrict subagents & pipelines to selected models` (auto-enables when the user checks a model if not yet enabled; can be turned off to restore unrestricted mode, or left on with 0 checked for default-only).
    - Checkbox (hidden for `claude-code`): `Check for model updates automatically`.
    - `Refresh models` button (loading state, last-checked timestamp, inline error display).
    - Search/filter input for the model list; group models by `provider` when `provider` is present (e.g. OpenCode: `opencode`, `zai-coding-plan`, `deepseek`, `anthropic`, `aitunnel`). Do NOT synthesize a fake `Free` badge from `$0` cost (flat-rate coding plans report `$0` per token).
    - Each row displays checkbox, display name (when different from ID), monospace ID, and `New` / `Unavailable` badges where applicable (unavailable checked models remain visible so the user can uncheck them).
    - Custom model ID input + `Add` button (essential for `claude-code` pinned slugs; usable for any CLI).
    - `Mark new as seen` action (and/or clearing `New` markers on review).
  - Status Bar (`StatusBar.tsx`): subscribe to `cli-models:status-changed`; display a clickable English sensor when any enabled CLI has missing allowed models (warning style) or unseen new models (info style). Clicking opens/focuses Settings directly at the `cli` tab (targeting the first affected CLI via `settings:navigate`).
  - Keep preload interfaces, object implementations (`src/preload/settings.ts`, `src/preload/editor.ts`), and `src/renderer/src/env.d.ts` strictly in sync.
- **REQ-5 (`models_list` Standalone Core MCP Tool)**:
  - Register `models_list` in `buildPipelineTools()` so it is automatically placed in the `aide` core MCP server, always-on (`toolFeature === null`), and included in `coreEagerTools`.
  - Input: `{ cli?: string, query?: string }`.
  - **Zero live CLI subprocess calls**: reads strictly from persisted allowlist config + cached metadata.
  - Scope: returns **only** enabled (activated), installed, project-allowed CLIs (`assertToolAllowedInProject`). Never discloses disabled CLIs.
  - Normalized search (`query`): case-insensitive matching against `id`, `name`, and `provider`, normalizing separators and minor version punctuation (e.g. `"hy4.1"` matches `opencode/hy4-flash-free` / `Hy4 flash Free`; `"Opus"` matches `claude-opus-5-5-high` / `Claude Opus 5.5 (High)`).
  - Output per CLI: `{ id, name, restricted, defaultAllowed: true, models: Array<{ id, name?, provider? }> }`. When `query` is provided, return only CLIs with matching shared models (filtering `models` to matches).
- **REQ-6 (`subagent_spawn` Discovery & Hard Enforcement)**:
  - `subagent_spawn()` discovery (without `cli` and `task`) includes `restricted` and `models` (shared model IDs/names) inline on each enabled CLI.
  - `subagent_spawn(cli, task, model?)`: if `model` is provided and `cli` has `restrictModels === true`, validate via `checkModelAllowed(cli, model)` and reject disallowed models with a clear English error naming the allowed models and noting that omitting `model` uses the CLI default.
- **REQ-7 (`pipeline_validate`, `pipeline_start` & Plan/Orchestrator Enforcement)**:
  - Extend `ValidationEnvironment` in `src/main/pipeline/engine/validate.ts` with `checkModelAllowed?(cli: string, model: string)`.
  - Validate effective `(cli, model)` across `machine.defaults`, every `agent` step (inheriting `defaults.cli`/`defaults.model`), and every `commit` step `reviewer`.
  - Validate explicit `model` on plan `orchestrator` (`plan_create` / `plan_edit` / `plan_run`) and Curator when configured.
  - Hard error in `pipeline_validate` and `pipeline_start` whenever `restrictModels === true` and `model` is not in `allowedModels` (respecting OpenCode `#variant` base-model match). Omitted `model` (default) and unconfigured CLIs (`restrictModels === false`) always pass.
- **REQ-8 (Agent Instructions & Documentation)**:
  - Update `serverInstructions()` in `src/main/pipeline/mcp/tools.ts` (preserving the `<= 240` char first-sentence compact index invariant tested in `tools.test.ts`), `subagent_spawn` description, and `resources/docs/pipeline-authoring.md`:
    - Direct agents and pipeline authors to call `models_list` to discover allowed models across enabled CLIs.
    - Explicitly state not to bypass disabled CLIs or model allowlists by invoking another AI CLI directly via shell.
  - Document the 24h model update check interval in `docs/timers.md`.

---

## Non-Goals

- No live CLI invocation during `models_list`, `subagent_spawn`, `pipeline_validate`, or `pipeline_start`.
- No automatic unchecking or removal of user-selected models on fetch failures or model deprecation.
- No per-project model allowlists in v1 (allowlists are global per CLI in `aide-config.json`; project isolation still filters allowed CLIs).
- No per-model free-text user notes or priority tags in v1.
- No `ENGINE_VERSION` bump in `src/main/pipeline/engine/compat.ts` (no change to pipeline machine syntax or step semantics).
- No fake `Free` badge inferred from `$0` per-token cost.

---

## Architecture & Module Plan

### 1. Data Model & Storage (`src/main/config/appConfig.ts`, `src/main/models/`)

**User settings in `AppConfig` (`<userData>/aide-config.json`)**:

```ts
export interface CliModelSharingConfig {
  restrictModels: boolean
  allowedModels: string[]
  autoCheckModels: boolean
}
```

Stored under `AppConfig.cliModels?: Record<string, CliModelSharingConfig>` (with typed helpers `getCliModelSharingConfig(toolId)` and `updateCliModelSharingConfig(toolId, patch)`).

**Catalog cache in `<userData>/aide-cli-models.json`** (`src/main/models/modelCatalogStore.ts`):

```ts
export interface CliModelInfo {
  id: string
  name?: string
  provider?: string
}

export interface CliModelCacheEntry {
  models: CliModelInfo[]
  seenModelIds: string[]
  lastCheckedAt: number | null
  lastError: string | null
  source?: 'cli' | 'cache' | 'aliases'
}
```

**Core helpers (`src/main/models/modelAllowlist.ts`)**:
- `normalizeModelForCheck(cli: string, model: string): string` — trims whitespace; for `'open-code'`, strips `#variant` suffix (`split('#')[0]`).
- `checkModelAllowed(cli: string, model: string | undefined, config?: CliModelSharingConfig): { allowed: true } | { allowed: false; reason: string }`:
  - Returns `{ allowed: true }` if `!model?.trim()` or `!config?.restrictModels`.
  - Checks exact match in `config.allowedModels` OR (for `'open-code'`) base-model match.
  - Otherwise returns `{ allowed: false, reason }` listing allowed models (or default-only message when `allowedModels` is empty).
- `matchModelQuery(model: CliModelInfo, query: string): boolean`:
  - Tokenizes `query` on whitespace; every token must match `id`, `name`, or `provider` (case-insensitive).
  - Supports normalized matching: stripping `-`, `_`, `/`, `.`, spaces, AND stripping minor version dot-suffixes on tokens (e.g. `hy4.1` → fallback stem `hy4` when direct/normalized match fails, while still keeping precision so unrelated models do not match).

### 2. Per-CLI Discovery Adapters (`src/main/models/cliModelDiscovery.ts`)

Single module exporting:
- `supportsModelAutoCheck(cliId: string): boolean` (`false` for `'claude-code'`, `true` for the other 5 headless CLIs).
- `discoverCliModels(cliId: string, opts?: { isolation?: ProjectIsolationContext; timeoutMs?: number }): Promise<DiscoverCliModelsResult>`:
  - `{ ok: true; models: CliModelInfo[]; source: 'cli' | 'cache' | 'aliases' }`
  - `{ ok: false; error: string }`
- Pure exported parser functions for every CLI so unit tests verify parsing thoroughly without spawning live binaries:
  - `parseAntigravityModelsOutput(stdout: string): CliModelInfo[]`
  - `parseCodexModelsCache(jsonText: string): CliModelInfo[]`
  - `parseOpenCodeModelsOutput(stdout: string, catalogMeta?: Map<string, { name?: string }>): CliModelInfo[]` + `readOpenCodeCatalogNames(isolation?: ProjectIsolationContext): Map<string, { name?: string }>` (reads `opencode.db` `kv['models-dev:v7:catalog']` gzipped `base` safely via `better-sqlite3` / `openDb` in read-only mode)
  - `parseCursorModelsOutput(stdout: string): CliModelInfo[]`
  - `parseDevinModelsOutput(stdout: string): CliModelInfo[]`
  - `CLAUDE_CODE_MODEL_ALIASES: readonly CliModelInfo[]`

### 3. Background Model Update Checker (`src/main/models/modelUpdateChecker.ts`)

- Follows `src/main/updater/updater.ts` lifecycle:
  - `initModelUpdateChecker(deps?)` called in `src/main/index.ts` after `initAppConfig()` and `initAppState()`.
  - `stopModelUpdateChecker()` called on app quit.
  - `refreshCliModels(cliId: string)` (on-demand refresh for Settings UI, deduplicated per CLI so concurrent clicks share one in-flight promise).
  - `checkAutoEnabledCliModels(opts?: { force?: boolean })` (runs at startup if `lastCheckedAt` is older than 24h or null, and on a 24h `setInterval`; checks only activated + installed + `supportsAutoCheck` + `autoCheckModels === true` CLIs in parallel).
  - `getCliModelsSummary()` returns per-CLI status including `missingAllowedModels: string[]` and `newModelIds: string[]`, plus aggregate counts for `StatusBar.tsx`.
  - `markCliModelsSeen(cliId: string)` updates `seenModelIds` to include all current `models[].id` and re-broadcasts status.
  - Broadcasts `'cli-models:status-changed'` to all non-destroyed `BrowserWindow`s when summary changes.

### 4. MCP & Pipeline Integration

- `src/main/pipeline/mcp/modelTools.ts`: builds `models_list` tool; wired into `buildPipelineTools()` in `src/main/pipeline/mcp/tools.ts`.
- `src/main/pipeline/mcp/subagentTools.ts`: extends `SubagentToolEnvironment` with `allowedModelsForCli` / `checkModelAllowed`; enriches `subagent_spawn()` discovery output with `restricted` and `models`; enforces `checkModelAllowed` on `subagent_spawn`.
- `src/main/pipeline/engine/validate.ts`, `src/main/pipeline/manager.ts`, `src/main/pipeline/plan/planService.ts`: enforces `checkModelAllowed` during `pipeline_validate`, `pipeline_start`, and plan orchestrator validation.
- `src/main/pipeline/mcp/tools.ts` & `resources/docs/pipeline-authoring.md`: updates instructions (`<= 240` char compact index!) and pipeline authoring guide.

### 5. Settings UI, IPC & Status Bar

- IPC channels in `src/main/ipc/index.ts`:
  - `cli-models:get-state` (all activated headless CLIs' sharing configs + cached catalogs + diff summary)
  - `cli-models:update-config` (update `restrictModels`, `allowedModels`, `autoCheckModels` for a CLI; re-broadcasts status)
  - `cli-models:refresh` (manual refresh for one CLI)
  - `cli-models:mark-seen` (mark unseen models as seen for a CLI)
  - `cli-models:get-summary` (compact summary for StatusBar)
  - `settings:open-cli-models` (opens/focuses parent's Settings window at `tab: 'cli'`, optional `section: cliId`)
  - Push event: `cli-models:status-changed`
- Preload & types: `src/preload/settings.ts`, `src/preload/editor.ts`, `src/renderer/src/env.d.ts`.
- UI: `src/renderer/src/windows/SettingsApp.tsx` (Shared Models block inside each headless CLI's `<ToolSettingsSection>`), `src/renderer/src/components/layout/StatusBar.tsx` (clickable sensor).

---

## Vertical Slices

1. **Slice 1 — Core Allowlist, Discovery Adapters & Background Update Checker** (backend foundations + unit tests, zero UI/MCP changes yet).
2. **Slice 2 — `models_list` MCP Tool, `subagent_spawn` & Pipeline Validation/Start Enforcement** (agent & pipeline end-to-end enforcement + guidance docs).
3. **Slice 3 — Settings -> CLI Shared Models UI & Status Bar Notification** (user-facing controls, manual refresh, missing/new alerts).
4. **Slice 4 — Final Spec Audit** (independent read-only verification of every `REQ-*` and `Non-Goal`).
