import { describe, expect, it } from 'vitest'
import {
  clampWebViewWidth,
  DEFAULT_WEBVIEW_WIDTH_PX,
  fallbackWebViewTitle,
  formatWebViewPartition,
  MAX_WEBVIEW_WIDTH_PX,
  MIN_WEBVIEW_WIDTH_PX,
  normalizeAddressInput,
  parseWebViewUrl
} from './webView'

describe('webView shared helpers', () => {
  it('parseWebViewUrl accepts http and https URLs and normalizes them', () => {
    expect(parseWebViewUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/')
    expect(parseWebViewUrl('  http://localhost:8080/app?x=1#top  ')).toBe('http://localhost:8080/app?x=1#top')
    expect(parseWebViewUrl('https://example.com/path')).toBe('https://example.com/path')
  })

  it('parseWebViewUrl rejects empty, malformed, and non-http(s) URLs', () => {
    expect(() => parseWebViewUrl('')).toThrow(/required/i)
    expect(() => parseWebViewUrl('   ')).toThrow(/required/i)
    expect(() => parseWebViewUrl(null)).toThrow(/required/i)
    expect(() => parseWebViewUrl('not-a-url')).toThrow(/Invalid URL/i)
    expect(() => parseWebViewUrl('file:///C:/Windows/win.ini')).toThrow(/Unsupported URL scheme/i)
    expect(() => parseWebViewUrl('javascript:alert(1)')).toThrow(/Unsupported URL scheme/i)
    expect(() => parseWebViewUrl('aide-preview://abc/index.html')).toThrow(/Unsupported URL scheme/i)
  })

  it('normalizeAddressInput adds http:// for loopback hosts and https:// for domains', () => {
    expect(normalizeAddressInput('localhost:5173')).toEqual({ ok: true, url: 'http://localhost:5173/' })
    expect(normalizeAddressInput('127.0.0.1:3000/ui')).toEqual({ ok: true, url: 'http://127.0.0.1:3000/ui' })
    expect(normalizeAddressInput('example.com')).toEqual({ ok: true, url: 'https://example.com/' })
    expect(normalizeAddressInput('http://example.com:8080')).toEqual({ ok: true, url: 'http://example.com:8080/' })
    expect(normalizeAddressInput('file:///etc/passwd').ok).toBe(false)
    expect(normalizeAddressInput('   ').ok).toBe(false)
  })

  it('fallbackWebViewTitle extracts host or falls back cleanly', () => {
    expect(fallbackWebViewTitle(null)).toBe('Web View')
    expect(fallbackWebViewTitle('http://127.0.0.1:5173/dashboard')).toBe('127.0.0.1:5173')
    expect(fallbackWebViewTitle('https://example.com/')).toBe('example.com')
  })

  it('formatWebViewPartition creates a persist: partition name', () => {
    expect(formatWebViewPartition('a1b2c3')).toBe('persist:aide-webview-a1b2c3')
  })

  it('clampWebViewWidth bounds widths and handles non-finite values', () => {
    expect(clampWebViewWidth(Number.NaN)).toBe(DEFAULT_WEBVIEW_WIDTH_PX)
    expect(clampWebViewWidth(50)).toBe(MIN_WEBVIEW_WIDTH_PX)
    expect(clampWebViewWidth(9999)).toBe(MAX_WEBVIEW_WIDTH_PX)
    expect(clampWebViewWidth(512.6)).toBe(513)
  })
})
