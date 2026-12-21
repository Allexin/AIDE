import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  fallbackWebViewTitle,
  normalizeAddressInput,
  type WebViewMode,
  type WebViewState
} from '../../../../shared/webView'

export interface WebViewPaneBridge {
  setMode: (mode: WebViewMode) => Promise<WebViewState | null>
  navigate: (url: string) => Promise<{ ok: true; state: WebViewState } | { ok: false; error: string }>
  close: () => Promise<void>
  toggleDevTools: () => Promise<void>
  openExternal: (url?: string) => Promise<void>
  reportPage: (info: { url?: string; title?: string }) => void
}

interface ElectronWebviewElement extends HTMLElement {
  src: string
  partition: string
  loadURL: (url: string) => Promise<void>
  reload: () => void
  stop: () => void
  goBack: () => void
  goForward: () => void
  canGoBack: () => boolean
  canGoForward: () => boolean
  getURL: () => string
  getTitle: () => string
}

interface WebViewPaneProps {
  state: WebViewState
  mode: WebViewMode
  bridge: WebViewPaneBridge
  /** Disable pointer events on the guest webview while dragging a resize splitter. */
  interactionDisabled?: boolean
}

const iconBtnStyle: React.CSSProperties = {
  background: 'none',
  border: '1px solid transparent',
  color: '#cccccc',
  cursor: 'pointer',
  fontSize: 13,
  padding: '2px 5px',
  borderRadius: 3,
  lineHeight: 1.2,
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: 22,
  height: 22
}

const disabledBtnStyle: React.CSSProperties = {
  ...iconBtnStyle,
  color: '#5a5a5a',
  cursor: 'default'
}

export default function WebViewPane({
  state,
  mode,
  bridge,
  interactionDisabled = false
}: WebViewPaneProps): React.ReactElement {
  const webviewRef = useRef<ElectronWebviewElement | null>(null)
  const domReadyRef = useRef(false)
  const initialSrcRef = useRef<string | null>(null)
  const handledSeqRef = useRef<number>(state.seq)
  const handledReloadSeqRef = useRef<number>(state.reloadSeq)
  const pendingUrlRef = useRef<string | null>(null)
  const addressInputRef = useRef<HTMLInputElement | null>(null)

  const [currentUrl, setCurrentUrl] = useState<string>(state.url ?? '')
  const [addressValue, setAddressValue] = useState<string>(state.url ?? state.lastUrl ?? '')
  const [addressEditing, setAddressEditing] = useState(false)
  const [addressError, setAddressError] = useState<string | null>(null)
  const [pageTitle, setPageTitle] = useState<string>('')
  const [loading, setLoading] = useState<boolean>(Boolean(state.url))
  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)
  const [loadError, setLoadError] = useState<{ code: number; description: string; url: string } | null>(null)

  // Capture the first URL when mounting a fresh <webview> so React never re-mutates `src` on re-renders.
  if (state.url && initialSrcRef.current === null) {
    initialSrcRef.current = state.url
  } else if (!state.url) {
    initialSrcRef.current = null
    domReadyRef.current = false
  }

  const syncNavButtons = useCallback(() => {
    const el = webviewRef.current
    if (!el || !domReadyRef.current) return
    try {
      setCanGoBack(el.canGoBack())
      setCanGoForward(el.canGoForward())
    } catch {
      /* webview may be mid-teardown */
    }
  }, [])

  // Wire Electron <webview> lifecycle events whenever a webview element is mounted.
  const hasUrl = Boolean(state.url)
  useEffect(() => {
    const el = webviewRef.current
    if (!el || !hasUrl) return

    domReadyRef.current = false

    const onDomReady = (): void => {
      domReadyRef.current = true
      syncNavButtons()
      const pending = pendingUrlRef.current
      if (pending) {
        pendingUrlRef.current = null
        try {
          if (el.getURL() !== pending) void el.loadURL(pending)
        } catch {
          /* ignore */
        }
      }
    }

    const onStartLoading = (): void => {
      setLoading(true)
      setLoadError(null)
    }

    const onStopLoading = (): void => {
      setLoading(false)
      syncNavButtons()
    }

    const onNavigated = (e: Event): void => {
      const navUrl = (e as Event & { url?: string }).url ?? ''
      if (navUrl && /^https?:/i.test(navUrl)) {
        setCurrentUrl(navUrl)
        setAddressError(null)
        setLoadError(null)
        if (!addressEditing) setAddressValue(navUrl)
        bridge.reportPage({ url: navUrl })
      }
      syncNavButtons()
    }

    const onTitleUpdated = (e: Event): void => {
      const title = (e as Event & { title?: string }).title ?? ''
      setPageTitle(title)
      if (title.trim()) bridge.reportPage({ title: title.trim() })
    }

    const onFailLoad = (e: Event): void => {
      const fail = e as Event & {
        errorCode?: number
        errorDescription?: string
        validatedURL?: string
        isMainFrame?: boolean
      }
      // -3 is ERR_ABORTED (normal when a navigation supersedes another or reload interrupts load)
      if (fail.errorCode === -3 || fail.isMainFrame === false) return
      setLoading(false)
      setLoadError({
        code: fail.errorCode ?? -1,
        description: fail.errorDescription || 'Failed to load page',
        url: fail.validatedURL || currentUrl || state.url || ''
      })
    }

    el.addEventListener('dom-ready', onDomReady)
    el.addEventListener('did-start-loading', onStartLoading)
    el.addEventListener('did-stop-loading', onStopLoading)
    el.addEventListener('did-navigate', onNavigated)
    el.addEventListener('did-navigate-in-page', onNavigated)
    el.addEventListener('page-title-updated', onTitleUpdated)
    el.addEventListener('did-fail-load', onFailLoad)

    return () => {
      el.removeEventListener('dom-ready', onDomReady)
      el.removeEventListener('did-start-loading', onStartLoading)
      el.removeEventListener('did-stop-loading', onStopLoading)
      el.removeEventListener('did-navigate', onNavigated)
      el.removeEventListener('did-navigate-in-page', onNavigated)
      el.removeEventListener('page-title-updated', onTitleUpdated)
      el.removeEventListener('did-fail-load', onFailLoad)
    }
  }, [hasUrl, state.partition, bridge, syncNavButtons]) // eslint-disable-line react-hooks/exhaustive-deps

  // Handle explicit open/navigate commands from main process (web_view tool or address bar).
  useEffect(() => {
    if (state.seq === handledSeqRef.current) return
    handledSeqRef.current = state.seq
    if (!state.url) return

    setCurrentUrl(state.url)
    setAddressValue(state.url)
    setAddressEditing(false)
    setAddressError(null)
    setLoadError(null)
    setPageTitle('')

    const el = webviewRef.current
    if (el && domReadyRef.current) {
      pendingUrlRef.current = null
      void el.loadURL(state.url)
    } else {
      pendingUrlRef.current = state.url
    }
  }, [state.seq, state.url])

  // Handle explicit reload command from web_view({ reload: true }).
  useEffect(() => {
    if (state.reloadSeq === handledReloadSeqRef.current) return
    handledReloadSeqRef.current = state.reloadSeq
    setLoadError(null)
    const el = webviewRef.current
    if (el && domReadyRef.current) {
      el.reload()
    }
  }, [state.reloadSeq])

  // Focus the address bar automatically when opened manually with no URL yet.
  useEffect(() => {
    if (!state.url) {
      setAddressValue(state.lastUrl ?? '')
      addressInputRef.current?.focus()
      addressInputRef.current?.select()
    }
  }, [state.url, state.lastUrl])

  const submitUrl = useCallback(
    async (raw: string) => {
      const normalized = normalizeAddressInput(raw)
      if (!normalized.ok) {
        setAddressError(normalized.error)
        return
      }
      setAddressError(null)
      setAddressEditing(false)
      const res = await bridge.navigate(normalized.url)
      if (!res.ok) {
        setAddressError(res.error)
      }
    },
    [bridge]
  )

  const handleReloadOrStop = useCallback(() => {
    const el = webviewRef.current
    if (!el || !domReadyRef.current) {
      if (state.url) void bridge.navigate(state.url)
      return
    }
    if (loading) {
      el.stop()
      setLoading(false)
    } else {
      setLoadError(null)
      el.reload()
    }
  }, [loading, state.url, bridge])

  const handleBack = useCallback(() => {
    const el = webviewRef.current
    if (el && domReadyRef.current && el.canGoBack()) el.goBack()
  }, [])

  const handleForward = useCallback(() => {
    const el = webviewRef.current
    if (el && domReadyRef.current && el.canGoForward()) el.goForward()
  }, [])

  // Keyboard shortcuts when focus is in the Web View header/chrome (guest shortcuts live in main).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'F12' || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'i')) {
        if (mode === 'float') {
          e.preventDefault()
          void bridge.toggleDevTools()
        }
      } else if (e.key === 'F5' && mode === 'float') {
        e.preventDefault()
        handleReloadOrStop()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mode, bridge, handleReloadOrStop])

  const displayTitle = state.title || pageTitle || fallbackWebViewTitle(currentUrl || state.url)
  const activeUrl = currentUrl || state.url || ''

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        height: '100%',
        background: '#1e1e1e',
        overflow: 'hidden'
      }}
    >
      {/* Minimal chrome header */}
      <div
        style={{
          height: 35,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          padding: '0 6px',
          background: '#252526',
          borderBottom: '1px solid #3d3d3d',
          userSelect: 'none'
        }}
      >
        <button
          title="Back"
          disabled={!canGoBack}
          onClick={handleBack}
          style={canGoBack ? iconBtnStyle : disabledBtnStyle}
        >
          ‹
        </button>
        <button
          title="Forward"
          disabled={!canGoForward}
          onClick={handleForward}
          style={canGoForward ? iconBtnStyle : disabledBtnStyle}
        >
          ›
        </button>
        <button
          title={loading ? 'Stop loading' : 'Reload (F5)'}
          disabled={!hasUrl}
          onClick={handleReloadOrStop}
          style={hasUrl ? iconBtnStyle : disabledBtnStyle}
        >
          {loading ? '✕' : '↻'}
        </button>

        {/* Compact title badge when a title is known */}
        {hasUrl && (
          <span
            title={displayTitle}
            style={{
              maxWidth: 140,
              fontSize: 12,
              fontWeight: 600,
              color: '#d4d4d4',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              flexShrink: 0,
              padding: '0 4px'
            }}
          >
            {displayTitle}
          </span>
        )}

        {/* Editable address bar */}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void submitUrl(addressValue)
          }}
          style={{ flex: 1, minWidth: 80, display: 'flex', alignItems: 'center' }}
        >
          <input
            ref={addressInputRef}
            type="text"
            value={addressValue}
            placeholder="http://127.0.0.1:3000"
            title={addressError ?? (activeUrl || 'Enter URL and press Enter')}
            onFocus={(e) => {
              setAddressEditing(true)
              e.currentTarget.select()
            }}
            onBlur={() => {
              setAddressEditing(false)
              if (activeUrl) setAddressValue(activeUrl)
            }}
            onChange={(e) => {
              setAddressValue(e.target.value)
              if (addressError) setAddressError(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setAddressEditing(false)
                setAddressError(null)
                setAddressValue(activeUrl)
                e.currentTarget.blur()
              }
            }}
            style={{
              width: '100%',
              height: 23,
              boxSizing: 'border-box',
              background: '#1e1e1e',
              border: `1px solid ${addressError ? '#f14c4c' : '#3d3d3d'}`,
              borderRadius: 3,
              color: '#cccccc',
              fontSize: 12,
              padding: '0 7px',
              outline: 'none',
              fontFamily: 'Cascadia Code, Consolas, monospace'
            }}
          />
        </form>

        <button
          title="Open in system browser"
          disabled={!activeUrl}
          onClick={() => void bridge.openExternal(activeUrl)}
          style={activeUrl ? iconBtnStyle : disabledBtnStyle}
        >
          ↗
        </button>

        <button
          title="Toggle DevTools (F12)"
          disabled={!hasUrl}
          onClick={() => void bridge.toggleDevTools()}
          style={hasUrl ? { ...iconBtnStyle, fontSize: 11, fontFamily: 'Consolas, monospace' } : { ...disabledBtnStyle, fontSize: 11, fontFamily: 'Consolas, monospace' }}
        >
          {'</>'}
        </button>

        <button
          title={mode === 'docked' ? 'Undock to floating window' : 'Dock inside AIDE'}
          onClick={() => void bridge.setMode(mode === 'docked' ? 'float' : 'docked')}
          style={iconBtnStyle}
        >
          {mode === 'docked' ? '❐' : '◧'}
        </button>

        {mode === 'docked' && (
          <button
            title="Close Web View"
            onClick={() => void bridge.close()}
            style={{ ...iconBtnStyle, fontSize: 15 }}
          >
            ×
          </button>
        )}
      </div>

      {/* Inline validation error under address bar if any */}
      {addressError && (
        <div
          style={{
            flexShrink: 0,
            padding: '4px 10px',
            background: '#3c1e1e',
            borderBottom: '1px solid #6e3b3b',
            color: '#f48771',
            fontSize: 11
          }}
        >
          {addressError}
        </div>
      )}

      {/* Main viewport */}
      <div style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
        {hasUrl ? (
          <>
            <webview
              ref={(node) => {
                webviewRef.current = node as unknown as ElectronWebviewElement | null
              }}
              src={initialSrcRef.current ?? state.url ?? 'about:blank'}
              partition={state.partition}
              style={{
                flex: 1,
                width: '100%',
                height: '100%',
                border: 'none',
                background: '#ffffff',
                pointerEvents: interactionDisabled ? 'none' : 'auto'
              }}
            />

            {loadError && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  background: '#1e1e1e',
                  color: '#cccccc',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 24,
                  textAlign: 'center',
                  gap: 10
                }}
              >
                <div style={{ fontSize: 14, fontWeight: 600, color: '#e0e0e0' }}>
                  Unable to load page
                </div>
                <div style={{ fontSize: 12, color: '#9d9d9d', maxWidth: 420, wordBreak: 'break-all' }}>
                  {loadError.url}
                </div>
                <div style={{ fontSize: 11, color: '#f48771', fontFamily: 'Cascadia Code, Consolas, monospace' }}>
                  {loadError.description} ({loadError.code})
                </div>
                <button
                  onClick={handleReloadOrStop}
                  style={{
                    marginTop: 6,
                    background: '#0e639c',
                    border: '1px solid #0e639c',
                    borderRadius: 3,
                    color: '#ffffff',
                    fontSize: 12,
                    padding: '5px 14px',
                    cursor: 'pointer'
                  }}
                >
                  Retry
                </button>
              </div>
            )}
          </>
        ) : (
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 24,
              color: '#9d9d9d',
              gap: 12,
              textAlign: 'center'
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 600, color: '#d4d4d4' }}>Web View</div>
            <div style={{ fontSize: 12, maxWidth: 340, lineHeight: 1.5 }}>
              Enter a local or web URL above (e.g.{' '}
              <span style={{ color: '#9cdcfe', fontFamily: 'Cascadia Code, Consolas, monospace' }}>
                http://127.0.0.1:5173
              </span>
              ) to open it here, or let an agent open one with{' '}
              <span style={{ color: '#9cdcfe', fontFamily: 'Cascadia Code, Consolas, monospace' }}>
                web_view
              </span>
              .
            </div>
            {state.lastUrl && (
              <button
                onClick={() => void submitUrl(state.lastUrl!)}
                style={{
                  background: '#2d2d30',
                  border: '1px solid #454545',
                  borderRadius: 3,
                  color: '#cccccc',
                  fontSize: 12,
                  padding: '5px 12px',
                  cursor: 'pointer',
                  maxWidth: '100%',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap'
                }}
                title={state.lastUrl}
              >
                Reopen {state.lastUrl}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
