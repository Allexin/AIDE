# Terminal Clipboard Shortcuts & Font Size Settings Specification

Status: Implemented

## Goal

Make AIDE's integrated terminal feel intuitive to non-console users while protecting AI CLI sessions from accidental `Ctrl+C` exits to the underlying shell, and move hardcoded terminal/editor font sizes into Settings with live updates and per-CLI percentage scaling.

## Requirements Checklist

- **REQ-1 (AI CLI `Ctrl+C` copy & exit protection):** In AI CLI tabs (`toolId !== 'plain-shell'`), `Ctrl+C` copies the current selection to the clipboard and clears the selection when text is selected; when nothing is selected, `Ctrl+C` is suppressed (does NOT send `\x03` to the PTY, preventing accidental exit to PowerShell/bash).
- **REQ-2 (`plain-shell` `Ctrl+C` behavior):** In `plain-shell` tabs (`toolId === 'plain-shell'`), `Ctrl+C` copies and clears selection when text is selected, and forwards `\x03` (SIGINT) to the PTY when nothing is selected.
- **REQ-3 (`Ctrl+Break` interrupt):** Pressing `Ctrl+Break` in any unlocked terminal tab (both AI CLI and `plain-shell`) explicitly writes `\x03` to the PTY as an intentional interrupt shortcut.
- **REQ-4 (Unified paste + per-CLI clipboard image paste):** Pressing `Ctrl+V`, `Shift+Insert`, `Ctrl+Shift+V`, or right-clicking without a selection in an unlocked terminal tab pastes plain text via `terminal.paste(text)` when the clipboard contains non-empty text. When clipboard text is empty and the clipboard contains an image, in AI CLI tabs (`toolId !== 'plain-shell'`) AIDE sends the active CLI's platform-appropriate image-paste trigger sequence (`CliTool.imagePasteSequence?()`, defaulting to `\x16` / `Ctrl+V`; on `win32`, `claude-code` and `qwen-code` use `\x1bv` / `Alt+V`) via a dedicated main-process `terminal:paste-image` IPC handler so each CLI reads the clipboard image natively from the OS.
- **REQ-5 (Classic & Linux clipboard aliases + keyboard layout independence):** `Ctrl+Insert` and `Ctrl+Shift+C` copy selection; `Ctrl+V`, `Shift+Insert`, and `Ctrl+Shift+V` trigger the unified `paste` action (text or clipboard image). All letter shortcuts (`Ctrl+C`, `Ctrl+V`, `Ctrl+Shift+C`, `Ctrl+Shift+V`) match physical key codes (`e.code === 'KeyC'` / `'KeyV'`) so they work identically on non-Latin keyboard layouts (e.g., Russian).
- **REQ-6 (Remote lock safety):** When a terminal tab is remotely locked (`isLocked === true`), copy shortcuts (`Ctrl+C`, `Ctrl+Insert`, `Ctrl+Shift+C`, right-click with selection) remain allowed, while all input-mutating actions (`Ctrl+V`, `Shift+Insert`, `Ctrl+Shift+V`, `Ctrl+Break`, right-click paste) are blocked.
- **REQ-7 (Global editor & terminal base font sizes):** Settings → General exposes `Editor` font size (`editor.fontSize`, px, default `14`, clamped `8..32`) and `Terminal` base font size (`terminal.fontSize`, px, default `14`, clamped `8..32`), removing the hardcoded `fontSize: 14` from `TerminalPanel.tsx`.
- **REQ-8 (Per-CLI terminal font scale & live updates):** Settings → CLI Settings exposes a common `Terminal font scale (%)` field for every activated CLI (default `100`, clamped `50..200`, step `5`), displaying the computed pixel size. Effective terminal font size is `clamp(Math.round(terminal.fontSize * scalePercent / 100), 8, 40)`. `plain-shell` uses `100%` of `terminal.fontSize`. Saving Settings updates all open Monaco editors and mounted xterm tabs live (including `fitAddon.fit()` + `terminalResize`) without restarting sessions.

## Non-Goals

- Changing Remote Access mobile custom buttons (remote `Ctrl+C` writes `\x03` directly to PTY and stays unchanged).
- Adding `Ctrl+Wheel` / `Ctrl+=` / `Ctrl+-` interactive zoom shortcuts inside the terminal.
- Adding `fontFamily` pickers for Monaco or xterm (only `fontSize` and per-CLI `%` scale are in scope).
- Changing programmatic paste delivery (`src/main/pty/pasteDelivery.ts`) used by inter-agent messaging.

---

## 1. Terminal Clipboard & Interrupt Shortcuts

### 1.1 Key Resolution Helper (`src/renderer/src/components/layout/terminalShortcuts.ts`)

Extract pure keyboard-event classification into a dedicated, unit-testable helper module `terminalShortcuts.ts` used by `TerminalTab`'s `terminal.attachCustomKeyEventHandler(...)`.

Inputs:
- `event`: minimal KeyboardEvent shape (`type`, `code`, `key`, `keyCode`, `ctrlKey`, `shiftKey`, `altKey`, `metaKey`)
- `context`: `{ isPlainShell: boolean; hasSelection: boolean; isLocked: boolean }`

Rules (evaluated on `keydown`; for handled shortcuts, return `false` for `keypress`/`keyup` as well or prevent duplicate xterm processing so neither xterm nor native DOM paste triggers twice):

| Shortcut | Condition | Action (`keydown`) | Return to xterm |
|---|---|---|---|
| `Ctrl+C` (`ctrl && !shift && !alt && !meta && code === 'KeyC'`) | `hasSelection` | `copy` (copy selection, clear selection) | `false` |
| `Ctrl+C` | `!hasSelection && isPlainShell` | `passthrough` (xterm sends `\x03` unless locked) | `true` (if `!isLocked`) else `false` |
| `Ctrl+C` | `!hasSelection && !isPlainShell` | `suppress` (block `\x03`) | `false` |
| `Ctrl+Insert` (`ctrl && !shift && !alt && !meta && (code === 'Insert' \|\| key === 'Insert')`) | `hasSelection` | `copy` | `false` |
| `Ctrl+Insert` | `!hasSelection` | `suppress` | `false` |
| `Ctrl+Shift+C` (`ctrl && shift && !alt && !meta && code === 'KeyC'`) | `hasSelection` | `copy` | `false` |
| `Ctrl+Shift+C` | `!hasSelection` | `suppress` | `false` |
| `Ctrl+V` (`ctrl && !shift && !alt && !meta && code === 'KeyV'`) | `!isLocked` | `paste` | `false` |
| `Ctrl+V` | `isLocked` | `suppress` | `false` |
| `Shift+Insert` (`!ctrl && shift && !alt && !meta && (code === 'Insert' \|\| key === 'Insert')`) | `!isLocked` | `paste` | `false` |
| `Shift+Insert` | `isLocked` | `suppress` | `false` |
| `Ctrl+Shift+V` (`ctrl && shift && !alt && !meta && code === 'KeyV'`) | `!isLocked` | `paste` | `false` |
| `Ctrl+Shift+V` | `isLocked` | `suppress` | `false` |
| `Ctrl+Break` (`ctrl && !shift && !alt && !meta && (key === 'Cancel' \|\| keyCode === 3 \|\| code === 'Pause')`) | `!isLocked` | `send-interrupt` (`\x03`) | `false` |
| `Ctrl+Break` | `isLocked` | `suppress` | `false` |

### 1.2 Preventing Double Paste & Handling Clipboard Images

- **Preventing double paste:** When `Ctrl+V`, `Shift+Insert`, or `Ctrl+Shift+V` is handled by `attachCustomKeyEventHandler`, call `e.preventDefault()` on `keydown` AND return `false` so Chromium does not also fire a native `paste` event into xterm's hidden `<textarea>`.
- **Synchronous clipboard inspection & per-CLI image paste trigger:**
  - Expose `terminalReadClipboard()` on `window.editorApi` (in `src/preload/editor.ts` & `src/renderer/src/env.d.ts`, backed by Electron's `clipboard` module) returning `{ text: string; hasImage: boolean }`.
  - Add optional `imagePasteSequence?(platform?: NodeJS.Platform): string | null` on `CliTool` (`src/main/pty/cliTools/types.ts`) plus a pure helper `resolveImagePasteSequence(tool, platform?)` (default `'\x16'` when omitted; `null` disables image paste):
    - `plainShellTool`: returns `null`.
    - `claudeCodeTool`: returns `platform === 'win32' ? '\x1bv' : '\x16'` (`Alt+V` on native Windows where Claude Code binds `chat:imagePaste` to `Alt+V`; `Ctrl+V` elsewhere).
    - `qwenCodeTool`: returns `platform === 'win32' ? '\x1bv' : '\x16'` (`Alt+V` on native Windows where Qwen Code's default Ink UI binds `pasteClipboardImage` to `meta+v`/`command+v`; `Ctrl+V` elsewhere).
    - `antigravityTool`, `codexTool`, `openCodeTool`, `cursorAgentTool`, `devinTool`: omit `imagePasteSequence` and use the default `'\x16'`.
  - Expose `terminalPasteImage: (tabId: string) => void` on `window.editorApi` (`src/preload/editor.ts` interface & object literal + `src/renderer/src/env.d.ts`) sending IPC `terminal:paste-image`.
  - In `src/main/ipc/index.ts`, handle `terminal:paste-image`:
    - Ignore invalid `tabId`, missing window/PTY, or remotely locked tabs (`remoteServer?.isTabLocked?.(tabId)`).
    - Resolve the tab's `CliTool` via `pty.getTabTool(tabId)`.
    - If `!tool || tool.id === 'plain-shell'`, do nothing.
    - Compute `seq = resolveImagePasteSequence(tool)`. If `seq` is non-empty, write it to the PTY using the same input path as `terminal:write` (`pty.write(tabId, seq)`, `orchestrators.userInput(tabId, seq)`, `tabActivity.input(tabId, seq)`).
  - In `TerminalTab`, share one `pasteFromClipboard()` helper used by `paste` (`Ctrl+V`, `Shift+Insert`, `Ctrl+Shift+V`) and right-click paste (`handleContextMenu` when `!isLockedRef.current` and `!terminal.hasSelection()`):
    - If `text.length > 0`: call `terminal.paste(text)`.
    - Else if `hasImage && toolIdRef.current !== 'plain-shell'`: call `window.editorApi.terminalPasteImage(tabId)`.
    - Else: no-op.
- **Right-click (`handleContextMenu`) alignment:**
  - If `terminal.hasSelection()`: copy and clear selection (allowed even when `isLocked`).
  - Else: if `isLockedRef.current`, do nothing; otherwise call `pasteFromClipboard()`.
- **Ctrl-hover link selection cleanup:** When `copy` runs, also clear `ctrlHoverRef.current` active state and `xterm-cursor-pointer` class (matching `handleContextMenu`).
- **Wiring `toolId` into `TerminalTab`:** Pass `toolId={tab.toolId}` into `<TerminalTab>` in `TerminalPanel.tsx` and keep a `toolIdRef` (or prop) for the key handler.

### 1.3 Unit Tests

Add `src/renderer/src/components/layout/terminalShortcuts.test.ts` covering:
- `Ctrl+C` with/without selection in AI CLI vs `plain-shell` vs locked tab.
- `Ctrl+Break` (`Cancel`, `keyCode: 3`, `code: 'Pause'`) in AI CLI, `plain-shell`, and locked tab.
- `Ctrl+V`, `Shift+Insert`, `Ctrl+Shift+V` all resolving to unified `paste` when unlocked (both AI CLI and `plain-shell`) and `suppress` when locked, on both Latin (`key: 'v'`) and non-Latin (`key: 'м'`, `code: 'KeyV'`) layouts, plus `Ctrl+Insert` and `Ctrl+Shift+C`.
- Per-CLI `imagePasteSequence` / `resolveImagePasteSequence` unit tests covering `claude-code` (`win32` → `'\x1bv'`, `linux`/`darwin` → `'\x16'`), `qwen-code` (`win32` → `'\x1bv'`, `linux`/`darwin` → `'\x16'`), `plain-shell` (`null`), and default `'\x16'` for all other registered AI CLIs (`antigravity`, `codex`, `opencode`, `cursor-agent`, `devin`).
- `terminal:paste-image` IPC behavior unit tests (writes resolved sequence and records user input/activity; skips `plain-shell`, unknown tab, and remotely locked tabs).
- Non-matching keys (`Ctrl+A`, `Esc`, plain `c`, `Insert` without modifiers) returning `passthrough` (`true`).

---

## 2. Editor & Terminal Font Size Settings + Per-CLI Percentage Scale

### 2.1 Configuration Schema & Sanitization

1. **Pure calculation & sanitization helper (`src/shared/terminalFont.ts`):**
   - Constants:
     - `DEFAULT_EDITOR_FONT_SIZE = 14`, `MIN_FONT_SIZE = 8`, `MAX_FONT_SIZE = 32`
     - `DEFAULT_TERMINAL_FONT_SIZE = 14`
     - `DEFAULT_CLI_FONT_SCALE = 100`, `MIN_CLI_FONT_SCALE = 50`, `MAX_CLI_FONT_SCALE = 200`, `CLI_FONT_SCALE_STEP = 5`
     - `MIN_EFFECTIVE_TERMINAL_FONT_SIZE = 8`, `MAX_EFFECTIVE_TERMINAL_FONT_SIZE = 40`
     - `CLI_FONT_SCALE_KEY = 'terminalFontScale'`
   - Pure functions:
     - `sanitizeFontSize(raw: unknown, fallback = 14): number` — integer clamped to `[8, 32]`.
     - `sanitizeFontScale(raw: unknown, fallback = 100): number` — integer clamped to `[50, 200]`.
     - `computeTerminalFontSize(baseFontSize: number, scalePercent?: number): number` — `clamp(Math.round(sanitizeFontSize(baseFontSize) * sanitizeFontScale(scalePercent) / 100), 8, 40)`.

2. **`AppConfig` (`src/main/config/appConfig.ts`):**
   - Add `TerminalConfig`:
     ```ts
     export interface TerminalConfig {
       fontSize: number
     }
     ```
   - Add `terminal: TerminalConfig` to `AppConfig` with default `{ fontSize: 14 }`.
   - Merge & sanitize `editor.fontSize` and `terminal.fontSize` in `initAppConfig()` and `updateAppConfig()`.

3. **Common per-CLI setting (`src/main/ipc/index.ts`):**
   - Add `TERMINAL_FONT_SCALE_FIELD` (`key: CLI_FONT_SCALE_KEY`, `label: 'Terminal font scale (%)'`, `type: 'number'`, `default: 100`, `min: 50`, `max: 200`, `step: 5`, `description: 'Scales the global terminal font size for this CLI (50–200%).'`) alongside `EVENT_MESSAGES_FIELD` and `aideMcpField(tool)` in `tool-settings:get-all`.
   - In `tool-settings:update`:
     - Extract and sanitize `CLI_FONT_SCALE_KEY` before calling `tool.updateSettings(own)` (just like `EVENT_MESSAGES_KEY` and `AIDE_MCP_KEY`), then persist it back into `toolConfigs[toolId]`.
     - Broadcast updated terminal font config (`terminal:font-config-changed` carrying `{ fontSize: number; toolScales: Record<string, number> }`) to every open editor window in `openProjects`.

4. **`SettingsField` extension (`src/shared/settingsTypes.ts`):**
   - Add optional numeric bounds: `min?: number`, `max?: number`, `step?: number`.

### 2.2 IPC & Preload Wiring

- **Settings window (`src/preload/settings.ts`, `src/main/ipc/index.ts`, `src/renderer/src/env.d.ts`):**
  - Extend `settings:get-editor` / `settings:save-editor` to include `fontSize` (sanitized) alongside `swapPanelsOnFocus` and `saveMode`; saving continues to broadcast `editor:config-changed` to all open editor windows (so Monaco updates live immediately).
  - Add `settings:get-terminal` / `settings:save-terminal` returning/saving `TerminalConfig` (`{ fontSize }`), and on save broadcasting `terminal:font-config-changed` to all open editor windows.
- **Editor window (`src/preload/editor.ts`, `src/main/ipc/index.ts`, `src/renderer/src/env.d.ts`):**
  - Include `terminal: { fontSize: number; toolScales: Record<string, number> }` in `config:get` (or a dedicated `terminal:get-font-config`), and add `onTerminalFontConfigChanged(cb)` listener.
  - Keep preload interface declarations, implementations, and `src/renderer/src/env.d.ts` strictly in sync.

### 2.3 Settings UI (`src/renderer/src/windows/SettingsApp.tsx`)

- **General → Editor fieldset:** Add `Font size (px)` number input (`min={8}`, `max={32}`, `step={1}`) bound to `editorSettings.fontSize`.
- **General → Terminal fieldset:** Add `Font size (px)` number input (`min={8}`, `max={32}`, `step={1}`) bound to `terminalSettings.fontSize`.
- **CLI Settings → `ToolSettingsSection`:**
  - Honor `field.min`, `field.max`, `field.step` on `type === 'number'` inputs.
  - For the `terminalFontScale` field, display a subtle live hint showing the computed pixel size (e.g., `Effective size: 14 px` computed with `computeTerminalFontSize(terminalSettings.fontSize, val)`).
  - All labels, descriptions, and hints in English.

### 2.4 Live Terminal Font Updates (`TerminalPanel.tsx` & store)

- Store terminal font config (`baseFontSize`, `toolScales`) in a renderer store (e.g. `usePanelStore` or `useEditorStore`, initialized in `EditorApp.tsx` from `getConfig()` and updated on `onTerminalFontConfigChanged`).
- In `TerminalTab`:
  - Compute `effectiveFontSize = computeTerminalFontSize(baseFontSize, toolId === 'plain-shell' ? 100 : toolScales[toolId])`.
  - Initialize `new Terminal({ ..., fontSize: effectiveFontSize })`.
  - In a `useEffect([effectiveFontSize, tabId])`: when `terminalRef.current` exists and `terminal.options.fontSize !== effectiveFontSize`:
    - Set `terminal.options.fontSize = effectiveFontSize`.
    - If `isActiveRef.current && (!swapPanelsOnFocusRef.current || focusedPanelRef.current === 'terminal')`, call `fitAddonRef.current?.fit()` and `window.editorApi.terminalResize(tabId, terminal.cols, terminal.rows)` on the next animation frame.
    - Inactive tabs automatically re-fit when switched to active via the existing `useEffect([isActive, tabId])`.

### 2.5 Unit Tests

Add `src/shared/terminalFont.test.ts` testing:
- `sanitizeFontSize` & `sanitizeFontScale` (valid values, floats, negative/zero/out-of-range, `NaN`, non-numbers, `undefined`).
- `computeTerminalFontSize` rounding (`14 * 90% → 13`, `14 * 115% → 16`, clamping to `[8, 40]`, default scale 100%).
- `appConfig` persistence/sanitization test in `src/main/config/appConfig.test.ts` for `terminal.fontSize` and `editor.fontSize`.
