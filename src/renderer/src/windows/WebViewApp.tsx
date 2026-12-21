import React, { useEffect, useState } from 'react'
import type { WebViewState } from '../../../shared/webView'
import WebViewPane from '../components/webview/WebViewPane'

/** Floating owned Web View window (`/?window=web-view`). */

export default function WebViewApp(): React.ReactElement {
  const [state, setState] = useState<WebViewState | null>(null)

  useEffect(() => {
    void window.webViewApi.getState().then(setState)
    return window.webViewApi.onState(setState)
  }, [])

  if (!state) {
    return <div style={{ background: '#1e1e1e', height: '100vh' }} />
  }

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: '#1e1e1e' }}>
      <WebViewPane state={state} mode="float" bridge={window.webViewApi} />
    </div>
  )
}
