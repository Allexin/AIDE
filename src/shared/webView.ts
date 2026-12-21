/**
 * Pure types and helpers for AIDE's built-in Web View (docked column or owned floating window).
 * Shared by the main process, preload bridges, and renderer UI.
 */

export type WebViewMode = 'docked' | 'float'

export interface WebViewState {
  open: boolean
  mode: WebViewMode
  url: string | null
  title: string | null
  partition: string
  /** Incremented whenever a new navigation/open command is issued. */
  seq: number
  /** Incremented when the caller explicitly asks to reload the current URL. */
  reloadSeq: number
  /** Last opened URL for this project (convenience for manual open). */
  lastUrl: string | null
}

export interface WebViewOpenArgs {
  url: string
  title?: string | null
  reload?: boolean
  focus?: boolean
}

export const DEFAULT_WEBVIEW_WIDTH_PX = 480
export const MIN_WEBVIEW_WIDTH_PX = 260
export const MAX_WEBVIEW_WIDTH_PX = 1600

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])

/**
 * Validate and normalize a URL for the Web View.
 * Accepts `http://` and `https://` URLs only; rejects `file:`, `javascript:`, `aide-preview:`, etc.
 * Returns the normalized URL string, or throws an Error explaining why it was rejected.
 */
export function parseWebViewUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('"url" is required and must be a non-empty http:// or https:// URL.')
  }
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid URL "${trimmed}". Expected a full http:// or https:// URL.`)
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}". Only http:// and https:// URLs are allowed in Web View.`)
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid URL "${trimmed}": missing host.`)
  }
  return parsed.toString()
}

/**
 * Normalize a user-typed address bar string into a valid http(s) URL.
 * Adds `http://` automatically for bare loopback hosts (`localhost:5173`, `127.0.0.1:8000`)
 * and `https://` for bare domain names (`example.com`).
 */
export function normalizeAddressInput(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, error: 'Enter a URL.' }

  let candidate = trimmed
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)
  const isBareHostPort = /^[a-zA-Z0-9.-]+:\d+(\/|$|\?|#)/.test(candidate)
  if (!hasScheme || isBareHostPort) {
    const isLoopback = /^(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(candidate)
    candidate = `${isLoopback ? 'http' : 'https'}://${candidate}`
  }

  try {
    return { ok: true, url: parseWebViewUrl(candidate) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Display fallback when neither explicit title nor page title is available. */
export function fallbackWebViewTitle(url: string | null): string {
  if (!url) return 'Web View'
  try {
    const parsed = new URL(url)
    return parsed.host || url
  } catch {
    return url
  }
}

/** Deterministic FNV-1a / simple non-crypto fallback is NOT used in main; main passes hex hash. */
export function formatWebViewPartition(projectHash: string): string {
  return `persist:aide-webview-${projectHash}`
}

export function clampWebViewWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_WEBVIEW_WIDTH_PX
  return Math.round(Math.min(MAX_WEBVIEW_WIDTH_PX, Math.max(MIN_WEBVIEW_WIDTH_PX, width)))
}
