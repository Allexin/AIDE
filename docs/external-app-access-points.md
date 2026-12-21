# External App Access Points — Developer Integration Guide

**External App Access Points** let any local desktop or web application connect bidirectionally to AI coding agents running inside AIDE — **without** registering a static MCP server in every CLI (Claude Code, Codex, Cursor, OpenCode, Antigravity, …) and **without** polluting the agent's context window when your app is not being used.

Once connected:
- **Agent -> App:** The agent discovers your running app via AIDE MCP, attaches to it on demand, receives your app's instructions and action schemas, and invokes actions dynamically.
- **App -> Agent:** Your app can send tasks directly into the attached agent's terminal chat (e.g. an *"Ask Agent"* button on a selected item or document section) and optionally display a live *"Agent is working"* indicator.

---

## Architecture & Flow

```text
┌──────────────────────────────┐        1. Writes manifest on startup
│  Your External App           │ ─────────────────────────────────────► <aideRuntimeDir>/endpoints/<id>.json
│  http://127.0.0.1:<appPort>  │
│                              │        2. app_list / app_attach / app_call / app_detach
│  GET  /aide/health           │ ◄─────────────────────────────────────┐
│  POST /aide/attach           │   Authorization: Bearer <secret>      │
│  POST /aide/call             │                                       │
│  POST /aide/detach           │                               ┌───────┴───────────────────────┐
│  POST /aide/status (optional)│                               │  AIDE Main Process            │
│  POST /aide/event  (optional)│        3. Tasks & commands    │  http://127.0.0.1:<aidePort>  │
│  [Ask Agent] / [Compact] ────┼──────────────────────────────►│  POST /apps/send              │
└──────────────────────────────┘   Authorization: Bearer       │  POST /apps/command           │
                                     <callback.sendToken>      │    │                          │
                                                               │    ▼ PTY delivery             │
                                                               │  Bound Agent Tab              │
                                                               │  (Claude / Codex / OpenCode…) │
                                                               └───────────────────────────────┘
```

### Typical End-to-End Session

1. **User launches your app.** Your app starts a localhost HTTP server on an ephemeral port (`127.0.0.1:0`), generates a random `secret`, and writes `<id>.json` into AIDE's `endpoints/` directory.
2. **User asks an agent in AIDE to connect** (e.g. *"Connect to Cloud Editor"*).
   - Agent calls `app_list()` -> sees your app, its description, and live `context` (e.g. the currently open file).
   - Agent calls `app_attach({ id })` -> AIDE calls `POST /aide/attach` with agent metadata and a per-session `{ sendUrl, sendToken }`. Your app responds with `{ ok: true, instructions, actions }`.
3. **Your app shows "Connected to `<agent.title>`".** The agent now knows all of your actions and can call them via `app_call`.
4. **User triggers a task from your app** (e.g. selects item `#4`, types *"Make this more concise"*, clicks **Ask Agent**).
   - Your app sends `POST <callback.sendUrl>` with `Authorization: Bearer <callback.sendToken>` and `{ text, context }`.
   - AIDE delivers `[App: <name> (<id>) — <context>]:\n<text>` directly into the bound agent tab.
   - As the agent works, AIDE optionally pushes `POST /aide/status` (`busy` -> `idle`).
5. **Agent acts on your app** via `app_call({ action, args })` and updates your app's live state.
6. **Disconnect:** When the agent runs `app_detach()`, the tab closes, or AIDE quits, AIDE revokes `sendToken` and notifies `POST /aide/detach`. On clean shutdown of your app, delete `<id>.json`.

---

## Integration Checklist

To make your app AIDE-ready:

1. **Start a loopback HTTP server** bound strictly to `127.0.0.1` (port `0` for an OS-assigned free port) and generate a random `secret` (at least 32 bytes / 64 hex chars).
2. **Write the manifest JSON** atomically into AIDE's `endpoints/<id>.json` directory and delete it on exit.
3. **Implement 4 required routes** (verifying `Authorization: Bearer <secret>` in constant time):
   - `GET /aide/health`
   - `POST /aide/attach`
   - `POST /aide/call`
   - `POST /aide/detach`
4. *(Optional)* **Implement `POST /aide/status`** to drive a live busy/idle indicator in your UI, and **`POST /aide/event`** to react to lifecycle events such as context compaction (`compacted`, `compact_cancelled`).
5. *(Optional)* **Send user prompts or whitelisted commands back to the agent** with `POST <callback.sendUrl>` or `POST <callback.commandUrl>` (`Authorization: Bearer <callback.sendToken>`), handling `409 Conflict` (user typing in terminal or compact already in progress) and `401 Unauthorized` (disconnected / AIDE restarted).

---

## 1. Discovery Directory & Manifest

Startup order does not matter: your app can start before AIDE, after AIDE, or survive an AIDE restart.

### Canonical Directory

| Platform | Path |
| --- | --- |
| Windows | `%APPDATA%\aide\runtime\endpoints\<id>.json` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/aide/runtime/endpoints/<id>.json` |
| macOS | `~/Library/Application Support/aide/runtime/endpoints/<id>.json` |
| Override | `${AIDE_RUNTIME_DIR}/endpoints/<id>.json` (if `AIDE_RUNTIME_DIR` env var is set) |

Create the directory recursively if it does not exist yet (AIDE may not have been launched yet). Write the manifest **atomically** (write to `<id>.json.tmp`, then rename to `<id>.json`) with `0o600` permissions on POSIX so other local users cannot read `secret`. Delete the file on graceful shutdown.

### Manifest Schema

```json
{
  "version": 1,
  "id": "cloud-editor",
  "name": "Cloud Editor",
  "description": "Standalone article editor with live cloud sections",
  "context": {
    "file": "E:\\Articles\\habr-draft.md",
    "title": "How we built Cloud Editor"
  },
  "pid": 12345,
  "baseUrl": "http://127.0.0.1:41234",
  "secret": "a3f9c0...64-hex-chars",
  "startedAt": "2026-12-05T14:30:00.000Z"
}
```

### Validation Rules Enforced by AIDE

| Field | Required | Rules |
| --- | --- | --- |
| `version` | No | Protocol version integer (default `1`). |
| `id` | **Yes** | Must match `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/` **and** match the filename stem `<id>.json`. For multi-instance apps, append a suffix such as `my-app-<pid>`. |
| `name` | **Yes** | Non-empty display name shown in `app_list` and `[App: <name>]` message headers. |
| `description` | No | Short summary of what your app does. |
| `context` | No | Any JSON value describing current state (open file, project, scene, URL). Prefer returning fresh `context` in `GET /aide/health` so you don't need to rewrite the manifest on every document switch. |
| `pid` | **Yes** | Positive integer OS process ID. During discovery, AIDE checks liveness (`process.kill(pid, 0)`) and automatically deletes manifest files whose owning process has exited or crashed. |
| `baseUrl` | **Yes** | **Must be loopback HTTP:** `http://127.0.0.1:<port>`, `http://[::1]:<port>`, or `http://localhost:<port>` (explicit port required, no trailing slash, no credentials/query/hash). Non-loopback URLs and `https://` are rejected for SSRF protection. |
| `secret` | **Yes** | Non-empty random secret generated per launch. |
| `startedAt` | No | ISO 8601 timestamp string. |

---

## 2. App HTTP API (AIDE -> App)

Every request from AIDE goes to `<baseUrl>/aide/...` and includes:

- `Authorization: Bearer <secret>`
- `Content-Type: application/json` (on `POST`)

Verify the Bearer token using a constant-time comparison (`crypto.timingSafeEqual` / `hmac.compare_digest`). Return `401 Unauthorized` if missing or invalid.

### Timeouts

| Endpoint | AIDE Timeout |
| --- | --- |
| `GET /aide/health` | `1 s` |
| `POST /aide/attach` | `3 s` |
| `POST /aide/call` | `30 s` |
| `POST /aide/detach` | `2 s` (`500 ms` during AIDE shutdown) |
| `POST /aide/status` | `1 s` |
| `POST /aide/event` | `1 s` |

---

### 2.1 `GET /aide/health`

Called by AIDE during `app_list` and right before `app_attach` to confirm your server is alive and fetch up-to-date metadata and attachment status.

**Response `200 OK`:**

```json
{
  "ok": true,
  "name": "Cloud Editor",
  "description": "Standalone article editor",
  "context": {
    "file": "E:\\Articles\\habr-draft.md",
    "sections": 12
  },
  "attached": null
}
```

- Every field except `ok: true` is optional; omitted fields fall back to the manifest file.
- When currently attached to an agent, return `attached` so other AIDE windows/processes on the same PC see that the endpoint is occupied:

```json
{
  "ok": true,
  "attached": {
    "sessionId": "550e8400-e29b-41d4-a716-446655440000",
    "aidePid": 9876,
    "agent": {
      "id": "57ed2b43645b2d41:tab-10",
      "title": "allex-habr-style",
      "tool": "Claude Code",
      "project": "allex-habr-style"
    }
  }
}
```

> **Crash recovery:** Store the `aidePid` from `POST /aide/attach` and return it in `health.attached.aidePid`. If AIDE crashes without calling `/aide/detach`, the next AIDE instance detects that `aidePid` is dead, treats the app as `free`, and automatically reconnects with `force: true`.

---

### 2.2 `POST /aide/attach`

Called when an agent claims your app via `app_attach({ id, force? })`.

**Request body:**

```json
{
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "force": false,
  "aidePid": 9876,
  "agent": {
    "id": "57ed2b43645b2d41:tab-10",
    "tabId": "tab-10",
    "title": "allex-habr-style",
    "tool": "Claude Code",
    "toolId": "claude-code",
    "project": "allex-habr-style",
    "projectPath": "E:\\Projects\\allex-habr-style",
    "status": "busy"
  },
  "callback": {
    "sendUrl": "http://127.0.0.1:54321/apps/send",
    "commandUrl": "http://127.0.0.1:54321/apps/command",
    "sendToken": "9d81e4...64-hex-chars"
  }
}
```

**Required behavior in your app:**

1. **Same `sessionId` (idempotent re-attach):** Accept (`200 OK`), refresh stored `agent` and `callback`, and return your current `instructions` and `actions`. Agents call `app_attach` again after `/compact` to reload your action schemas.
2. **Different `sessionId` and `force: false`:** Reject with `409 Conflict` and `{ "ok": false, "error": "Already attached to another agent" }`.
3. **Different `sessionId` and `force: true`:** Replace the previous attachment with the new `sessionId`, `aidePid`, `agent`, and `callback`, and return `200 OK`.

**Response `200 OK`:**

```json
{
  "ok": true,
  "instructions": "You are connected to Cloud Editor. Read the outline with get_outline before editing sections. Always propose edits with propose_draft rather than overwriting without review.",
  "actions": [
    {
      "name": "get_outline",
      "description": "Return the list of clouds (id, title, wordCount, status).",
      "inputSchema": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    },
    {
      "name": "read_cloud",
      "description": "Read the full markdown of a cloud by id, optionally with neighboring clouds.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "id": { "type": "integer", "description": "Cloud id." },
          "neighbors": { "type": "integer", "description": "Number of surrounding clouds to include (default 0)." }
        },
        "required": ["id"],
        "additionalProperties": false
      }
    },
    {
      "name": "propose_draft",
      "description": "Attach a proposed rewrite draft to a cloud for the user to review.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "id": { "type": "integer" },
          "content": { "type": "string" }
        },
        "required": ["id", "content"],
        "additionalProperties": false
      }
    }
  ]
}
```

Each action in `actions` has:
- `name` (required, string): identifier passed to `app_call`.
- `description` (optional, string): concise explanation for the agent.
- `inputSchema` (optional, JSON Schema object): parameters schema for `args`.

---

### 2.3 `POST /aide/call`

Called when the attached agent runs `app_call({ action, args?, appId? })`.

**Request body:**

```json
{
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "action": "read_cloud",
  "args": {
    "id": 4,
    "neighbors": 1
  }
}
```

Verify that `sessionId` matches your currently attached session (if not, return `409 Conflict` or `403 Forbidden` with `{ "ok": false, "error": "Session mismatch; call app_attach again." }`).

**Success response (`200 OK`):**

```json
{
  "ok": true,
  "result": {
    "id": 4,
    "title": "Discovery",
    "content": "..."
  }
}
```

`result` may be a plain string or any JSON value (strings are returned verbatim to the agent; objects/arrays are compact-JSON serialized).

**Error response (`200` or `4xx`/`5xx`):**

```json
{
  "ok": false,
  "error": "Cloud #4 does not exist."
}
```

(`{ "isError": true, "error": "..." }` is also recognized.) AIDE returns the error message to the agent as a tool error (`isError: true`).

---

### 2.4 `POST /aide/detach`

Called when the agent runs `app_detach()`, the tab closes, the project closes, another tab takes over with `force: true`, or AIDE shuts down.

**Request body:**

```json
{
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "reason": "detached"
}
```

`reason` is one of:
- `"detached"` — agent called `app_detach`
- `"tab_closed"` — owning tab or project window was closed
- `"force_reattach"` — another tab is taking over with `force: true`
- `"aide_shutdown"` — AIDE is exiting

**Response `200 OK`:**

```json
{ "ok": true }
```

Clear your stored attachment and `callback` if `sessionId` matches, and update your UI to *Disconnected*.

---

### 2.5 `POST /aide/status` *(Optional)*

Whenever the attached tab transitions between `idle` and `busy`, AIDE sends a fire-and-forget notification:

```json
{
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "status": "busy",
  "hasUserDraft": false
}
```

- `status`: `"idle"` | `"busy"`
- `hasUserDraft`: `boolean` — whether the user currently has unsent text in the terminal prompt box

If your app does not implement `/aide/status`, return `404` — AIDE silently ignores `404` and network errors on status pushes.

---

### 2.6 `POST /aide/event` *(Optional)*

Fire-and-forget lifecycle notifications from AIDE to your app (authenticated with `Authorization: Bearer <secret>`). If your app does not implement `/aide/event`, return `404` — AIDE silently ignores `404` and network errors.

#### `compacted`

Fired when the bound agent tab completes context compaction — whether triggered automatically by the CLI, manually by the user (`/compact`), or by your app via `POST /apps/command`.

```json
{
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "event": "compacted",
  "source": "app",
  "timestamp": "2026-12-21T07:30:00.000Z"
}
```

- `source`: `"auto"` | `"manual"` | `"app"` | `"unknown"`
- `timestamp`: ISO 8601 UTC timestamp string

When your app receives `compacted`, it can prompt the agent (via `callback.sendUrl`) to re-call `app_attach` or restore working state/schemas after context compaction.

#### `compact_cancelled`

Fired only to the app that initiated a two-phase `compact` (`warnAgent: true`) if the scheduled `/compact` step is aborted before running:

```json
{
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "event": "compact_cancelled",
  "reason": "user_draft",
  "timestamp": "2026-12-21T07:30:00.000Z"
}
```

- `reason`: `"user_draft"` (user began typing in the terminal) | `"timeout"` (warning turn did not reach `idle` within 2 minutes) | `"unsupported"` (CLI does not support compaction)

---

## 3. Reverse Channels: App -> Agent

### 3.1 Sending Tasks (`callback.sendUrl` -> `POST /apps/send`)

To send a prompt directly into the attached agent's chat, send an HTTP `POST` to `callback.sendUrl` (provided during `POST /aide/attach`):

```http
POST http://127.0.0.1:<aidePort>/apps/send
Authorization: Bearer <callback.sendToken>
Content-Type: application/json
```

**Request body:**

```json
{
  "text": "Rewrite cloud #4 to be tighter and add a concrete example.",
  "context": "Cloud #4"
}
```

- `text` (required, non-empty string, max `65,536` chars): prompt sent to the agent. AIDE strips ANSI/VT escape sequences and control characters before writing to the PTY.
- `context` (optional, short single-line string): appended to the message header in the agent's terminal.

**What the agent sees in its chat:**

```text
[App: Cloud Editor (cloud-editor) — Cloud #4]:
Rewrite cloud #4 to be tighter and add a concrete example.
```

(Without `context`, the header is `[App: Cloud Editor (cloud-editor)]:`.)

### Handling Responses in Your App UI

| HTTP Status | Body | Meaning & Recommended UI Action |
| --- | --- | --- |
| `200 OK` | `{ "ok": true, "status": "delivered" }` | Submitted to the agent's terminal (runs immediately if idle, or queued inside the CLI if busy). Show *"Sent to agent"*. |
| `202 Accepted` | `{ "ok": true, "status": "queued", "reason": "..." }` | Agent tab is still starting up; AIDE queued the message and will deliver it once ready. Show *"Queued"*. |
| `400 Bad Request` | `{ "ok": false, "error": "..." }` | Empty `text`, invalid JSON, or exceeds 64 KB. Show validation error. |
| `401 Unauthorized` | `{ "ok": false, "error": "..." }` | Token was revoked (`detach`, `force` takeover, or AIDE restarted). Clear stored attachment and switch UI to **Disconnected** (the user can re-attach without restarting your app). |
| `409 Conflict` | `{ "ok": false, "status": "rejected", "error": "..." }` | User currently has unsent draft text in the agent's terminal input box. Show *"Finish or clear your draft in AIDE terminal, then retry"* — do **not** disconnect. |
| `410 Gone` | `{ "ok": false, "status": "failed", "error": "..." }` | Attached agent tab was closed. Switch UI to **Disconnected**. |
| Network error / `ECONNREFUSED` | — | AIDE was closed or restarted on a new port. Switch UI to **Disconnected**; keep your manifest file in `endpoints/` so the next AIDE instance finds your app immediately. |

---

### 3.2 Whitelisted Control Commands (`callback.commandUrl` -> `POST /apps/command`)

Instead of raw PTY injection, AIDE exposes a small whitelist of safe control commands authenticated with the same `Authorization: Bearer <callback.sendToken>`.

```http
POST http://127.0.0.1:<aidePort>/apps/command
Authorization: Bearer <callback.sendToken>
Content-Type: application/json
```

#### Command: `compact`

Triggers the bound CLI's native context compaction command (e.g. `/compact` for Claude Code, Antigravity CLI, Codex, OpenCode 2, and Devin).

```json
{
  "command": "compact",
  "warnAgent": true,
  "warnText": "Optional warning text sent to the agent before compacting."
}
```

- `command` (required): `"compact"`
- `warnAgent` (optional, boolean, default `false`):
  - `false`: AIDE immediately sends the CLI's native compact command into the bound tab.
  - `true` *(graceful two-phase compact)*:
    1. AIDE first sends `warnText` (or a built-in default notice asking the agent to save important state) formatted as `[App: <name> (<id>) — Compact Notice]:\n...`.
    2. AIDE waits for the agent to finish that turn and become `idle` (2-minute timeout; automatically cancelled if the user starts typing a message in the terminal, the tab closes, or the app detaches; single permission-prompt hotkeys while busy do not cancel).
    3. Once `idle`, AIDE automatically sends the CLI's native compact command. If auto-compaction already ran during the warning turn, AIDE skips the duplicate `/compact` and forwards the `compacted` event directly.
    4. When compaction finishes, AIDE fires `POST /aide/event` with `{ event: "compacted", source: "app", timestamp }`.
- `warnText` (optional, string, max `65,536` chars): custom warning prompt for `warnAgent: true` (ANSI/control sequences are stripped). Omitted or blank text uses AIDE's default notice.

#### Responses for `POST /apps/command`

| HTTP Status | Body | Meaning |
| --- | --- | --- |
| `200 OK` | `{ "ok": true, "command": "compact", "status": "delivered", "phase": "compacting" }` | Immediate compact (`warnAgent: false`) was sent to the bound tab. |
| `202 Accepted` | `{ "ok": true, "command": "compact", "status": "scheduled", "phase": "warning" }` | Two-phase compact (`warnAgent: true`) delivered the warning prompt; `/compact` will run automatically when the tab returns to `idle`. |
| `400 Bad Request` | `{ "ok": false, "error": "..." }` | Invalid JSON, unknown `command`, or invalid field types/length. |
| `401 Unauthorized` | `{ "ok": false, "error": "..." }` | Missing, invalid, or revoked `sendToken`. |
| `409 Conflict` | `{ "ok": false, "command": "compact", "status": "rejected", "error": "..." }` | User has an unsent draft, tab is still starting, or a compact operation is already in progress for this tab. |
| `410 Gone` | `{ "ok": false, "command": "compact", "status": "failed", "error": "..." }` | Bound agent tab was closed. |
| `501 Not Implemented` | `{ "ok": false, "command": "compact", "status": "unsupported", "error": "..." }` | The bound tab's CLI does not support interactive compaction. |

---

## 4. AIDE MCP Tools & Topology Rules

AIDE exposes 4 built-in MCP tools to every agent tab automatically:

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `app_list` | *(none)* | Lists live healthy endpoints on this machine (`id`, `name`, `description?`, `context?`, `status: "free" \| "attached"`, `attachedBy?`). Prunes dead PID manifests. |
| `app_attach` | `{ id: string, force?: boolean }` | Claims the endpoint for the calling tab and returns `{ app, sessionId, instructions?, actions }`. Idempotent for the current owner. |
| `app_call` | `{ action: string, args?: object, appId?: string }` | Invokes an action on an attached app. `appId` is optional when the tab owns exactly 1 app; required when it owns >1. |
| `app_detach` | `{ appId?: string }` | Releases the app, revokes `sendToken`, and notifies `/aide/detach`. `appId` is optional when the tab owns exactly 1 app. |

### Topology

- **1 app -> at most 1 tab** (exclusive ownership). Another tab must pass `force: true` to take over.
- **1 tab -> N apps** simultaneously. One agent can be attached to both a document editor and a diagram tool at the same time (passing `appId` in `app_call`/`app_detach` once >1 app is attached).
- **Localhost only (v1).** External app access points are strictly local to the user's machine and are not bridged over AIDE's remote peers.

---

## 5. Reference Implementations

### Node.js / TypeScript (Zero Dependencies)

```ts
import http from 'http'
import { randomBytes, timingSafeEqual } from 'crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

interface Attachment {
  sessionId: string
  aidePid?: number
  agent: { id: string; title: string; tool: string; project: string; status?: string }
  callback: { sendUrl: string; sendToken: string }
}

function getEndpointsDir(): string {
  if (process.env.AIDE_RUNTIME_DIR) {
    return join(process.env.AIDE_RUNTIME_DIR, 'endpoints')
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    return join(appData, 'aide', 'runtime', 'endpoints')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'aide', 'runtime', 'endpoints')
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(xdg, 'aide', 'runtime', 'endpoints')
}

function verifyBearer(header: string | undefined, secret: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec((header ?? '').trim())
  if (!m) return false
  const a = Buffer.from(m[1], 'utf8')
  const b = Buffer.from(secret, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function startAideAccessPoint() {
  const id = 'my-editor'
  const name = 'My Editor'
  const secret = randomBytes(32).toString('hex')
  let attached: Attachment | null = null
  let agentStatus: 'idle' | 'busy' = 'idle'

  const actions = [
    {
      name: 'get_document',
      description: 'Return the currently open document text.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'replace_selection',
      description: 'Replace the currently selected text.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false
      }
    }
  ]

  const server = http.createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    }

    if (!verifyBearer(req.headers.authorization, secret)) {
      return json(401, { ok: false, error: 'Unauthorized' })
    }

    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}

    if (req.method === 'GET' && req.url === '/aide/health') {
      return json(200, {
        ok: true,
        name,
        context: { openFile: 'draft.md' },
        attached: attached
          ? { sessionId: attached.sessionId, aidePid: attached.aidePid, agent: attached.agent }
          : null
      })
    }

    if (req.method === 'POST' && req.url === '/aide/attach') {
      const sessionId = String(body.sessionId ?? '')
      const force = body.force === true
      if (attached && attached.sessionId !== sessionId && !force) {
        return json(409, { ok: false, error: `Already attached to ${attached.agent.title}` })
      }
      attached = {
        sessionId,
        aidePid: typeof body.aidePid === 'number' ? body.aidePid : undefined,
        agent: body.agent as Attachment['agent'],
        callback: body.callback as Attachment['callback']
      }
      agentStatus = attached.agent.status === 'idle' ? 'idle' : 'busy'
      return json(200, {
        ok: true,
        instructions: 'Read the open document with get_document before making edits.',
        actions
      })
    }

    if (req.method === 'POST' && req.url === '/aide/call') {
      if (!attached || body.sessionId !== attached.sessionId) {
        return json(409, { ok: false, error: 'Session mismatch; call app_attach again.' })
      }
      const action = String(body.action ?? '')
      const args = (body.args ?? {}) as Record<string, unknown>
      if (action === 'get_document') {
        return json(200, { ok: true, result: { text: '# Hello from My Editor' } })
      }
      if (action === 'replace_selection') {
        return json(200, { ok: true, result: { replaced: true, length: String(args.text ?? '').length } })
      }
      return json(400, { ok: false, error: `Unknown action: ${action}` })
    }

    if (req.method === 'POST' && req.url === '/aide/detach') {
      if (attached && body.sessionId === attached.sessionId) {
        attached = null
      }
      return json(200, { ok: true })
    }

    if (req.method === 'POST' && req.url === '/aide/status') {
      if (attached && body.sessionId === attached.sessionId) {
        agentStatus = body.status === 'idle' ? 'idle' : 'busy'
      }
      return json(200, { ok: true })
    }

    json(404, { ok: false, error: 'Not found' })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  // Write manifest atomically
  const dir = getEndpointsDir()
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, `${id}.json`)
  const tmpPath = `${manifestPath}.${process.pid}.tmp`
  writeFileSync(
    tmpPath,
    JSON.stringify({
      version: 1,
      id,
      name,
      description: 'Example external editor',
      pid: process.pid,
      baseUrl: `http://127.0.0.1:${port}`,
      secret,
      startedAt: new Date().toISOString()
    }, null, 2),
    { encoding: 'utf8', mode: 0o600 }
  )
  renameSync(tmpPath, manifestPath)

  // Send a user prompt from the app back to the attached agent
  async function askAgent(text: string, context?: string) {
    if (!attached) throw new Error('Not connected to an AIDE agent')
    const resp = await fetch(attached.callback.sendUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${attached.callback.sendToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ text, ...(context ? { context } : {}) })
    })
    if (resp.status === 401 || resp.status === 410) {
      attached = null // disconnected or AIDE restarted
    }
    return { httpStatus: resp.status, body: await resp.json() }
  }

  // Clean up manifest on exit
  function stop() {
    try { rmSync(manifestPath, { force: true }) } catch {}
    server.close()
  }

  return { askAgent, stop, getStatus: () => ({ attached, agentStatus }) }
}
```

### Python (Standard Library `http.server` + `urllib`)

```python
import hmac
import json
import os
import secrets
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError


def endpoints_dir() -> Path:
    if os.environ.get("AIDE_RUNTIME_DIR"):
        return Path(os.environ["AIDE_RUNTIME_DIR"]) / "endpoints"
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return base / "aide" / "runtime" / "endpoints"


def write_manifest(app_id: str, name: str, port: int, secret: str) -> Path:
    directory = endpoints_dir()
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{app_id}.json"
    tmp = directory / f"{app_id}.{os.getpid()}.tmp"
    payload = {
        "version": 1,
        "id": app_id,
        "name": name,
        "pid": os.getpid(),
        "baseUrl": f"http://127.0.0.1:{port}",
        "secret": secret,
    }
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    if sys.platform != "win32":
        os.chmod(tmp, 0o600)
    tmp.replace(target)
    return target


def send_to_agent(callback: dict, text: str, context: str | None = None) -> tuple[int, dict]:
    body = {"text": text}
    if context:
        body["context"] = context
    req = Request(
        callback["sendUrl"],
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {callback['sendToken']}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))
```

---

## 6. Best Practices for Action Design

- **Keep `actions` focused and high-level.** Prefer domain actions (`get_outline`, `read_section`, `propose_draft`) over low-level keystroke/DOM primitives. 4–12 clear actions work best for LLMs.
- **Write crisp `instructions`.** Return 3–6 bullet points in `/aide/attach` explaining your app's workflow (e.g. *"Always inspect `get_outline` first; use `propose_draft` instead of mutating published text"*). Remember that agents reload these instructions when re-calling `app_attach` after `/compact`.
- **Return compact, structured JSON from `/aide/call`.** Avoid dumping megabytes of raw binary/HTML; provide pagination or focused getters (`neighbors`, `range`, `summary`).
- **Include live `context` in `/aide/health`.** When the user switches documents in your app, returning the current file/title in `health.context` immediately makes `app_list` useful without touching the manifest file on disk.
- **Make your UI resilient to `409 Conflict` and `401 Unauthorized`.**
  - On `409`, keep the user's prompt text in your input box and let them click *Retry* once they clear their AIDE terminal draft.
  - On `401` / `410` / connection refused, transition cleanly to *Disconnected* and keep listening — the manifest stays valid and AIDE can re-attach at any time.

---

## 7. Quick Manual Testing

Before testing from an AIDE agent, you can verify your app's HTTP endpoints directly with `curl`:

```bash
# 1. Check health
curl -s -H "Authorization: Bearer $SECRET" http://127.0.0.1:$PORT/aide/health

# 2. Simulate attach
curl -s -X POST -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" \
  -d '{"sessionId":"test-1","force":false,"aidePid":1,"agent":{"id":"test:tab-1","tabId":"tab-1","title":"Test","tool":"CLI","toolId":"cli","project":"demo","projectPath":"/tmp","status":"idle"},"callback":{"sendUrl":"http://127.0.0.1:1/apps/send","sendToken":"dummy"}}' \
  http://127.0.0.1:$PORT/aide/attach

# 3. Simulate action call
curl -s -X POST -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" \
  -d '{"sessionId":"test-1","action":"get_document","args":{}}' \
  http://127.0.0.1:$PORT/aide/call

# 4. Simulate detach
curl -s -X POST -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" \
  -d '{"sessionId":"test-1","reason":"detached"}' \
  http://127.0.0.1:$PORT/aide/detach
```

### Common Pitfalls

- **App doesn't appear in `app_list`:**
  - Filename stem `<id>.json` does not match `"id"` inside the JSON.
  - `"baseUrl"` uses `https://`, a non-loopback IP, or omits the port.
  - `GET /aide/health` took >1 second, returned non-2xx, or returned `{ "ok": false }`.
  - `"pid"` is wrong (e.g. a launcher wrapper PID that already exited -> AIDE deletes the manifest as stale).
- **`app_attach` fails with `"Already attached"`:**
  - Your app didn't handle idempotent re-attach for the same `sessionId`, or didn't return `aidePid` in `/aide/health` after an AIDE crash.
- **`POST /apps/send` returns `401`:**
  - AIDE was restarted or another tab took over with `force: true`. Switch to *Disconnected* and wait for the next `/aide/attach`.
