import type http from 'http'
import { createReadStream, statSync } from 'fs'
import { isAbsolute, relative, resolve, sep } from 'path'
import { logEvent } from '../diagnostics'
import { contentType, isHtml, parseRange, remotePageCsp, resolvePreviewPath } from '../viewer/previewFiles'
import { notifyPreviewServed, resolvePreviewToken } from '../viewer/previewProtocol'
import { escapeHtml, safeJsJson } from './pageUtil'

/**
 * Helpers for exposing `view_show` through Remote Control:
 * - capability-token HTTP preview serving (`/preview/<port>/<token>/<relPath>`),
 * - built renderer asset serving (`/assets/<file>`),
 * - HTML bootstrap that injects a browser `window.fileViewerApi` shim into FileViewerApp.
 */

export interface AggPreviewRoute {
  port: number
  token: string
  relUrlPath: string
}

export interface InstancePreviewRoute {
  token: string
  relUrlPath: string
}

/** Parse `/preview/<port>/<token>/<relPath...>` on the aggregator. */
export function parsePreviewRoute(pathname: string): AggPreviewRoute | null {
  const m = /^\/preview\/(\d+)\/([0-9a-f]{16,64})(\/.*)$/i.exec(pathname)
  if (!m) return null
  const port = Number(m[1])
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return { port, token: m[2], relUrlPath: m[3] }
}

/** Parse `/api/viewer/preview/<token>/<relPath...>` on the owning instance. */
export function parseInstancePreviewRoute(pathname: string): InstancePreviewRoute | null {
  const m = /^\/api\/viewer\/preview\/([0-9a-f]{16,64})(\/.*)$/i.exec(pathname)
  if (!m) return null
  return { token: m[1], relUrlPath: m[2] }
}

/**
 * Build safe `http://` and `https://` preview URL prefixes from a client `Host` header
 * so sandboxed HTML pages (opaque `null` origin) can load only their own project files.
 */
export function buildPreviewCspOrigins(hostHeader: string | undefined, port: number, token: string): string[] {
  const host = (hostHeader ?? '').trim()
  if (!host || !/^[a-z0-9._:\[\]-]+$/i.test(host)) return []
  if (!Number.isInteger(port) || port <= 0 || !/^[0-9a-f]{16,64}$/i.test(token)) return []
  return [
    `http://${host}/preview/${port}/${token}/`,
    `https://${host}/preview/${port}/${token}/`
  ]
}

function sendPlain(res: http.ServerResponse, status: number, text: string): void {
  if (res.headersSent) return
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end(text)
}

/** Serve a project file for a preview capability token over Node HTTP (supports Range & HEAD). */
export function serveRemotePreviewFile(
  token: string,
  relUrlPath: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cspOrigins: string[]
): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendPlain(res, 405, 'Method not allowed')
    return
  }
  const root = resolvePreviewToken(token)
  if (!root) {
    sendPlain(res, 404, 'Not found')
    return
  }
  const resolved = resolvePreviewPath(root.projectPath, relUrlPath)
  if (!resolved.ok) {
    if (resolved.status === 403) logEvent('remote-preview-denied', { path: relUrlPath }, 'warn')
    sendPlain(res, resolved.status, resolved.status === 403 ? 'Forbidden' : 'Not found')
    return
  }
  notifyPreviewServed(root.projectPath, resolved.absolute)

  let size: number
  try {
    const st = statSync(resolved.absolute)
    if (!st.isFile()) {
      sendPlain(res, 404, 'Not found')
      return
    }
    size = st.size
  } catch (err) {
    logEvent('remote-preview-stat-failed', { path: relUrlPath, message: err instanceof Error ? err.message : String(err) }, 'warn')
    sendPlain(res, 500, 'Cannot read the file')
    return
  }

  const headers: Record<string, string> = {
    'Content-Type': contentType(resolved.absolute),
    // Sandboxed HTML pages have an opaque `null` origin: module scripts and fetch are cross-origin.
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  }
  if (isHtml(resolved.absolute)) {
    headers['Content-Security-Policy'] = remotePageCsp(root.network, cspOrigins)
  }

  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : null
  const range = parseRange(rangeHeader, size)
  if (range === 'bad') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` })
    res.end()
    return
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { ...headers, 'Content-Length': String(size) })
    res.end()
    return
  }

  const stream = range
    ? createReadStream(resolved.absolute, { start: range.start, end: range.end })
    : createReadStream(resolved.absolute)

  if (range) {
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': String(range.end - range.start + 1)
    })
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': String(size) })
    if (size === 0) {
      stream.destroy()
      res.end()
      return
    }
  }

  stream.on('error', (err) => {
    logEvent('remote-preview-stream-failed', { path: relUrlPath, message: err.message }, 'warn')
    if (!res.headersSent) sendPlain(res, 500, 'Cannot read the file')
    else res.destroy()
  })
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
  stream.pipe(res)
}

/** Resolve a static file under `<rendererDir>/assets/` safely against path traversal. */
export function resolveRendererAssetPath(rendererDir: string, pathname: string): { filePath: string; type: string } | null {
  if (!pathname.startsWith('/assets/')) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname.slice('/assets/'.length))
  } catch {
    return null
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null
  const assetsRoot = resolve(rendererDir, 'assets')
  const fullPath = resolve(assetsRoot, decoded)
  const rel = relative(assetsRoot, fullPath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return { filePath: fullPath, type: contentType(fullPath) }
}

/**
 * Adapt the renderer's `index.html` for Remote Control `/viewer`:
 * - widens CSP for remote WebSocket (`ws: wss:`) and same-origin preview iframes (`'self'`),
 * - injects `window.fileViewerApi` backed by Remote Control HTTP + WebSocket before the app bundle runs.
 */
export function buildRemoteViewerHtml(opts: {
  port: number
  projectId: string
  projectName: string
  tabId: string
  baseHtml: string
}): string {
  const port = opts.port
  const projectIdJson = safeJsJson(opts.projectId)
  const tabIdJson = safeJsJson(opts.tabId)
  const title = `${escapeHtml(opts.projectName)} · Viewer`

  const remoteCsp =
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' data: blob:; " +
    "connect-src 'self' ws: wss: data: blob:; frame-src 'self' https: http:"

  const shim = `<script>
(function() {
  var port = ${port};
  var projectId = ${projectIdJson};
  var tabId = ${tabIdJson};
  var qs = '?port=' + port + '&project=' + encodeURIComponent(projectId);
  var backUrl = tabId
    ? ('/terminal' + qs + '&tab=' + encodeURIComponent(tabId))
    : ('/tabs' + qs);
  var backLabel = tabId ? 'Agent' : 'Tabs';

  function rewritePreviewUrl(u) {
    if (typeof u !== 'string') return u;
    var m = /^aide-preview:\\/\\/([0-9a-f]+)\\/(.*)$/i.exec(u);
    if (!m) return u;
    return location.origin + '/preview/' + port + '/' + m[1] + '/' + m[2];
  }

  var viewerSeenKey = 'aide.remote.viewerSeen.' + projectId;
  function markSeen(p) {
    if (p && typeof p.seq === 'number' && p.seq > 0) {
      try { sessionStorage.setItem(viewerSeenKey, String(p.seq)); } catch (e) {}
    }
  }

  function rewritePayload(p) {
    if (!p || typeof p !== 'object') return p;
    markSeen(p);
    var out = Object.assign({}, p);
    if (typeof out.assetBase === 'string') out.assetBase = rewritePreviewUrl(out.assetBase);
    if (out.page && typeof out.page === 'object') {
      out.page = {
        offline: rewritePreviewUrl(out.page.offline),
        network: rewritePreviewUrl(out.page.network)
      };
    }
    return out;
  }

  function postJson(path, body) {
    return fetch(path + qs, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function(r) {
      if (r.status === 401) { location.replace('/'); throw new Error('Session expired'); }
      return r.json();
    });
  }

  var listeners = {
    show: new Set(),
    live: new Set(),
    reply: new Set(),
    pageChanged: new Set(),
    history: new Set()
  };

  function emit(kind, payload) {
    listeners[kind].forEach(function(cb) {
      try { cb(payload); } catch (e) {}
    });
  }

  function on(kind, cb) {
    listeners[kind].add(cb);
    return function() { listeners[kind].delete(cb); };
  }

  var pendingCount = 0;
  window.addEventListener('beforeunload', function(e) {
    if (pendingCount > 0) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  var ws = null;
  var reconnectTimer = null;
  var reconnectDelay = 1000;
  var shouldReconnect = true;
  var hasConnectedOnce = false;
  var proto = location.protocol === 'https:' ? 'wss' : 'ws';
  var wsUrl = proto + '://' + location.host + '/ws' + qs;

  function fetchState() {
    return fetch('/api/viewer/state' + qs)
      .then(function(r) {
        if (r.status === 401) { location.replace('/'); return null; }
        if (!r.ok) return null;
        return r.json();
      })
      .then(function(p) { return p ? rewritePayload(p) : null; })
      .catch(function() { return null; });
  }

  function connectWs() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    ws = new WebSocket(wsUrl);
    ws.onopen = function() {
      ws.send(JSON.stringify({ type: 'auth', token: '' }));
    };
    ws.onmessage = function(ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'auth-ok') {
        reconnectDelay = 1000;
        ws.send(JSON.stringify({ type: 'viewer-subscribe' }));
        if (hasConnectedOnce) {
          fetchState().then(function(p) { if (p) emit('show', p); });
        }
        hasConnectedOnce = true;
      } else if (msg.type === 'auth-fail') {
        shouldReconnect = false;
        location.replace('/');
      } else if (msg.type === 'viewer-show' && msg.payload) {
        emit('show', rewritePayload(msg.payload));
      } else if (msg.type === 'viewer-live' && msg.payload) {
        emit('live', msg.payload);
      } else if (msg.type === 'viewer-reply' && msg.reply) {
        emit('reply', msg.reply);
      } else if (msg.type === 'viewer-page-changed' && msg.payload) {
        emit('pageChanged', msg.payload);
      } else if (msg.type === 'viewer-history' && msg.history) {
        emit('history', msg.history);
      }
    };
    ws.onclose = function() {
      if (!shouldReconnect) return;
      reconnectTimer = setTimeout(function() {
        reconnectTimer = null;
        reconnectDelay = Math.min(reconnectDelay * 2, 10000);
        connectWs();
      }, reconnectDelay);
    };
    ws.onerror = function() {
      try { ws.close(); } catch (e) {}
    };
  }

  window.addEventListener('pagehide', function() {
    shouldReconnect = false;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  });
  window.addEventListener('pageshow', function(e) {
    if (!e.persisted) return;
    shouldReconnect = true;
    reconnectDelay = 1000;
    connectWs();
  });

  connectWs();

  window.fileViewerApi = {
    remote: { backUrl: backUrl, backLabel: backLabel },
    getState: fetchState,
    onShow: function(cb) { return on('show', cb); },
    onLive: function(cb) { return on('live', cb); },
    onReply: function(cb) { return on('reply', cb); },
    onPageChanged: function(cb) { return on('pageChanged', cb); },
    onHistory: function(cb) { return on('history', cb); },
    navigateHistory: function(direction) {
      return postJson('/api/viewer/navigate', { direction: direction })
        .catch(function() { return { ok: false, error: 'Connection error' }; });
    },
    openHistoryFile: function(relPath) {
      return postJson('/api/viewer/open-history', { relPath: relPath })
        .catch(function() { return { ok: false, error: 'Connection error' }; });
    },
    send: function(text) {
      return postJson('/api/viewer/send', { text: text })
        .catch(function() { return { ok: false, error: 'Connection error' }; });
    },
    setPending: function(count) {
      pendingCount = typeof count === 'number' && count > 0 ? count : 0;
    },
    openInEditor: function() {},
    saveMarksImage: function(dataUrl) {
      return postJson('/api/viewer/save-marks-image', { dataUrl: dataUrl })
        .then(function(d) { return d && typeof d.path === 'string' ? d.path : null; })
        .catch(function() { return null; });
    }
  };
})();
</script>`

  let html = opts.baseHtml
  html = html.replace(
    /<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i,
    `<meta http-equiv="Content-Security-Policy" content="${remoteCsp}" />`
  )
  html = html.replace(/<title>[^<]*<\/title>/i, `<title>${title}</title>`)
  const headClose = html.indexOf('</head>')
  if (headClose >= 0) {
    html = html.slice(0, headClose) + shim + '\n  ' + html.slice(headClose)
  } else {
    html = shim + html
  }
  return html
}
