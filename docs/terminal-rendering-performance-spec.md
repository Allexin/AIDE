# Terminal Rendering & PTY Hot-Path Performance Specification

Status: Implemented

## Context

Running high-frequency truecolor TUI agents such as OpenCode 2 inside AIDE on Linux causes ~104% CPU usage during generation while the window is visible, dropping to ~1% when AIDE is minimized.

Root causes confirmed in codebase analysis:
1. `@xterm/xterm` v6.0.0 runs exclusively on `DomRenderer` because `@xterm/addon-webgl` is not installed. Full-screen truecolor TUI animations cause `RenderDebouncer` to coalesce top/bottom dirty rows into one `[minRow, maxRow]` range and rebuild every row in between via `replaceChildren(...spans)` every `requestAnimationFrame`.
2. `PtyManager` forwards every `pty.onData` chunk as an unbatched `terminal:data` IPC message, and `TerminalPanel` registers one `ipcRenderer` listener per open tab.
3. OpenCode 2 wraps most frames in `\x1b[?2026h`/`\x1b[?2026l` (synchronized output) and `\x1b[?25l`/`\x1b[?25h`, triggering `stripMouseModeControlSequences` regex replacement and string rebuilding even when no mouse private mode is present.
4. `PtyManager.extractTitle` emits `terminal:tab-title` even when the title is unchanged, and `useSessionStore.updateSlug` allocates a new `tabs` array unconditionally, triggering `TerminalPanel`/`TabStrip` re-renders and synchronous `getBoundingClientRect()` forced reflows.

## Requirements Checklist

- **REQ-1 (Hardware WebGL2 terminal renderer with safe fallback):** Add `@xterm/addon-webgl` (version compatible with `@xterm/xterm@^6.0.0`) and attach it to the active visible terminal tab when hardware-accelerated WebGL2 is available. Reject software renderers (`failIfMajorPerformanceCaveat: true` plus renderer-string guard for SwiftShader/llvmpipe/softpipe/Software), dispose the addon on `onContextLoss` (permanently falling back to xterm's DOM renderer for that terminal without crash or retry loops), and wrap creation/loading in `try/catch`.
- **REQ-2 (Single active WebGL context across tabs):** Attach `WebglAddon` only while a `TerminalTab` has `isActive === true`; dispose it when `isActive` becomes `false` or on unmount so at most one terminal WebGL context is alive per window (avoiding Chromium's WebGL context limit alongside `Model3DViewer`).
- **REQ-3 (`PtyManager` fixed-window `terminal:data` coalescing):** Batch outgoing `terminal:data` IPC pushes per `tabId` using a fixed-window timer (`8 ms`) and an immediate-flush size cap (`64 KB`), following the same fixed-window pattern as `src/main/filetree/watcher.ts`. Keep `countPtyData`, `feedHealthCheck`, `extractTitle`, `tool.onPtyActivity`, `outputListeners`, and `rawLogEnabled` synchronous on raw `pty.onData`. Flush pending buffered output before emitting `terminal:tab-exited` in `pty.onExit`, and clear all pending timers/buffers in `closeTab`, `rollbackFailedTabSpawn`, `disposeAll`, and `disposeAllAndWaitExit`. Document the coalescing timer in `docs/timers.md` under `## Debounce`.
- **REQ-4 (Title extraction & store deduplication):** In `PtyManager.extractTitle`, fast-path return when `!this.titleBufs.has(tabId) && !data.includes('\x1b]')`, and skip sending `terminal:tab-title` (and calling `detectTitleEvent`) when `title === prev`. In `useSessionStore.updateSlug`, return `state` unchanged when the tab's `slug` already equals the incoming value.
- **REQ-5 (Renderer PTY data dispatch & mouse-mode fast-path):** Subscribe to `window.editorApi.onTerminalData` once in `TerminalPanel` and dispatch to the matching tab in `O(1)` via a `Map<tabId, handler>`. Fast-path `updateMouseTrackingFromData` and `stripMouseModeControlSequences` so chunks without any mouse private mode (`9`, `1000`, `1001`, `1002`, `1003`, `1005`, `1006`, `1015`, `1016`) — including `\x1b[?2026h`/`\x1b[?25l` frames — return the original string untouched without regex replacement or allocation.
- **REQ-6 (Unit test coverage & clean build):** Add focused unit tests covering all new pure logic and `PtyManager` batching/lifecycle/title dedup, keep `npm test`, `npm run typecheck`, and `npm run build` green, and follow all AIDE conventions (English-only UI strings, `logManager.append` instead of `console.*`, `package.json`/`package-lock.json` committed together).

## Non-Goals

- Adding a new Settings UI toggle for terminal GPU acceleration (automatic hardware WebGL2 detection with DOM fallback is sufficient for now).
- Refactoring `terminalCollapsed` unmount/remount behavior or remote-web-UI xterm templates (`src/main/remote/index.ts`).
- Adding artificial write-throttling timers in the renderer for the DOM fallback path.

---

## Design Details

### 1. Terminal WebGL Renderer Helper (`src/renderer/src/components/layout/terminalRenderer.ts`)

- Export pure/injectable helpers so they can be unit-tested in Vitest without a real GPU:
  - `isSoftwareWebglRenderer(rendererName: string | null | undefined): boolean` — matches `/swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render/i`.
  - `probeHardwareWebgl2(createCanvas?): boolean` — creates an offscreen `<canvas>`, requests `getContext('webgl2', { failIfMajorPerformanceCaveat: true })`, checks `WEBGL_debug_renderer_info` (`UNMASKED_RENDERER_WEBGL`) via `isSoftwareWebglRenderer`, immediately calls `gl.getExtension('WEBGL_lose_context')?.loseContext()`, and caches the boolean result for the window lifetime. Returns `false` safely if `document`/WebGL2 is unavailable or throws.
  - `attachWebglAddon(terminal, options?)` (or a small controller class/helper used by `TerminalTab`'s `useEffect([isActive, tabId])`):
    - Only attaches when `isActive` is `true`, `probeHardwareWebgl2()` is `true`, and this terminal has not previously lost its WebGL context.
    - Creates `new WebglAddon()`, binds `addon.onContextLoss(() => { ... dispose ... mark contextLost ... })`, calls `terminal.loadAddon(addon)` in `try/catch`. On failure, logs once via `logManager.append('terminal', ...)` and keeps DOM renderer.
    - On cleanup (`isActive` → `false` or unmount), disposes the `WebglAddon` safely (`try { addon.dispose() } catch {}`) so the terminal reverts cleanly to DOM and releases the WebGL context.
- Keep `TerminalTab`'s existing `fitAddon.fit()` + `terminalResize` effect working cleanly when `isActive` becomes `true` (ensure the WebGL addon loads before or alongside fitting and `terminal.refresh(0, terminal.rows - 1)` is triggered if needed so no blank frame appears on tab switch).

### 2. Mouse-Mode Filter & Single IPC Listener (`TerminalPanel.tsx` / helper)

- Extract mouse-mode helpers (`hasMousePrivateMode`, `updateMouseTrackingFromData`, `stripMouseModeControlSequences`) into a small pure module (e.g. `src/renderer/src/components/layout/terminalMouseMode.ts`) or export them cleanly for unit tests.
- Fast-path regex:
  - First check `if (!data.includes('\x1b[?')) return data` (or skip tracking).
  - Second check a non-global targeted regex `/\x1b\[\?(?:[0-9;]*;)?(?:9|100[0-356]|101[56])(?:;[0-9;]*)?[hl]/`. If it does not match, return `data` unchanged (zero allocations on `\x1b[?2026h`/`\x1b[?25l` frames).
  - If it does match, run the existing `updateMouseTrackingFromData` and `stripMouseModeControlSequences` logic so mixed sequences like `\x1b[?25l;1000h` preserve non-mouse modes (`\x1b[?25l`) and strip mouse modes (`1000`).
- In `TerminalPanel`, keep a `dataHandlersRef = useRef<Map<string, (data: string) => void>>(new Map())`, register a single `window.editorApi.onTerminalData((tabId, data) => dataHandlersRef.current.get(tabId)?.(data))` effect, and register/unregister each `TerminalTab`'s handler via callbacks (just like `fitFunctions`).

### 3. `PtyManager` Batching & Title Dedup (`src/main/pty/ptyManager.ts`)

- Constants:
  - `const PTY_DATA_FLUSH_MS = 8`
  - `const PTY_DATA_FLUSH_MAX_BYTES = 64 * 1024`
- Per-tab state maps:
  - `private pendingData = new Map<string, string>()`
  - `private pendingDataTimers = new Map<string, ReturnType<typeof setTimeout>>()`
- `enqueueTerminalData(tabId: string, data: string)`:
  - Append `data` to `this.pendingData.get(tabId) ?? ''`.
  - If accumulated length `>= PTY_DATA_FLUSH_MAX_BYTES`: call `this.flushTerminalData(tabId)` immediately.
  - Else if `!this.pendingDataTimers.has(tabId)`: schedule `setTimeout(() => this.flushTerminalData(tabId), PTY_DATA_FLUSH_MS)`.
- `flushTerminalData(tabId: string)`:
  - Clear and delete any timer in `this.pendingDataTimers` for `tabId`.
  - Take and delete buffered string from `this.pendingData`; if non-empty, call `this.send('terminal:data', { tabId, data: buffered })`.
- `clearPendingTerminalData(tabId: string)` and `clearAllPendingTerminalData()`:
  - Clear and delete timers and discard buffered strings without sending.
- Call sites:
  - `pty.onData`: call `this.enqueueTerminalData(tabId, data)` in place of `this.send('terminal:data', { tabId, data })`.
  - `pty.onExit`: call `this.flushTerminalData(tabId)` BEFORE `this.send('terminal:tab-exited', { tabId })`.
  - `closeTab(tabId)` and `rollbackFailedTabSpawn(tabId, ...)`: call `this.clearPendingTerminalData(tabId)`.
  - `disposeAll()` and `disposeAllAndWaitExit()`: call `this.clearAllPendingTerminalData()`.
- `extractTitle(tabId, data)`:
  - Fast-path: `if (!this.titleBufs.has(tabId) && !data.includes('\x1b]')) return`.
  - Dedup: if `title === prev`, clear `this.titleBufs.delete(tabId)` and return without sending `terminal:tab-title` or calling `detectTitleEvent`.
- Update `docs/timers.md` (`## Debounce`) to document `PtyManager` `terminal:data` fixed-window coalescing (`8 ms` / `64 KB`).

### 4. `useSessionStore.updateSlug` Deduplication (`src/renderer/src/store/useSessionStore.ts`)

- In `updateSlug(tabId, slug)`: check if the tab exists and already has `tab.slug === slug`; if so (or if `tabId` is not found), return `state` unchanged so Zustand does not notify subscribers.
