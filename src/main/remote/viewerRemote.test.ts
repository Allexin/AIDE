import { describe, expect, it } from 'vitest'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import {
  buildPreviewCspOrigins,
  buildRemoteViewerHtml,
  parseInstancePreviewRoute,
  parsePreviewRoute,
  resolveRendererAssetPath
} from './viewerRemote'

describe('parsePreviewRoute', () => {
  it('parses valid aggregator preview routes', () => {
    expect(parsePreviewRoute('/preview/51234/0123456789abcdef0123456789abcdef/docs/index.html')).toEqual({
      port: 51234,
      token: '0123456789abcdef0123456789abcdef',
      relUrlPath: '/docs/index.html'
    })
  })

  it('rejects invalid ports, short/non-hex tokens, and missing paths', () => {
    expect(parsePreviewRoute('/preview/0/0123456789abcdef/a.png')).toBeNull()
    expect(parsePreviewRoute('/preview/99999/0123456789abcdef/a.png')).toBeNull()
    expect(parsePreviewRoute('/preview/51234/short/a.png')).toBeNull()
    expect(parsePreviewRoute('/preview/51234/zzzzzzzzzzzzzzzz/a.png')).toBeNull()
    expect(parsePreviewRoute('/preview/51234/0123456789abcdef')).toBeNull()
    expect(parsePreviewRoute('/other/51234/0123456789abcdef/a.png')).toBeNull()
  })
})

describe('parseInstancePreviewRoute', () => {
  it('parses valid instance preview routes', () => {
    expect(parseInstancePreviewRoute('/api/viewer/preview/0123456789abcdef/img/a%20b.png')).toEqual({
      token: '0123456789abcdef',
      relUrlPath: '/img/a%20b.png'
    })
    expect(parseInstancePreviewRoute('/api/viewer/preview/bad/a.png')).toBeNull()
  })
})

describe('buildPreviewCspOrigins', () => {
  it('returns http and https prefixes for safe hosts', () => {
    expect(buildPreviewCspOrigins('192.168.1.5:3847', 51234, '0123456789abcdef')).toEqual([
      'http://192.168.1.5:3847/preview/51234/0123456789abcdef/',
      'https://192.168.1.5:3847/preview/51234/0123456789abcdef/'
    ])
    expect(buildPreviewCspOrigins('[::1]:3847', 51234, '0123456789abcdef')).toEqual([
      'http://[::1]:3847/preview/51234/0123456789abcdef/',
      'https://[::1]:3847/preview/51234/0123456789abcdef/'
    ])
  })

  it('rejects host headers with whitespace or CSP separators', () => {
    expect(buildPreviewCspOrigins('evil.com; default-src *', 51234, '0123456789abcdef')).toEqual([])
    expect(buildPreviewCspOrigins('evil.com/path', 51234, '0123456789abcdef')).toEqual([])
    expect(buildPreviewCspOrigins(undefined, 51234, '0123456789abcdef')).toEqual([])
  })
})

describe('resolveRendererAssetPath', () => {
  const rendererDir = resolve(tmpdir(), 'aide-renderer')

  it('resolves valid files inside assets/', () => {
    const res = resolveRendererAssetPath(rendererDir, '/assets/FileViewerApp-abc123.js')
    expect(res).not.toBeNull()
    expect(res?.type).toBe('text/javascript; charset=utf-8')
    expect(res?.filePath).toBe(join(rendererDir, 'assets', 'FileViewerApp-abc123.js'))
  })

  it('blocks traversal, backslashes, and non-asset paths', () => {
    expect(resolveRendererAssetPath(rendererDir, '/assets/../index.html')).toBeNull()
    expect(resolveRendererAssetPath(rendererDir, '/assets/%2e%2e/index.html')).toBeNull()
    expect(resolveRendererAssetPath(rendererDir, '/assets/..\\index.html')).toBeNull()
    expect(resolveRendererAssetPath(rendererDir, '/assets/')).toBeNull()
    expect(resolveRendererAssetPath(rendererDir, '/static/xterm.js')).toBeNull()
  })
})

describe('buildRemoteViewerHtml', () => {
  const baseHtml = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'self'; connect-src 'self' aide-preview:;"
    />
    <title>AIDE</title>
    <script type="module" src="./assets/index.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>`

  it('widens CSP for remote WS/preview, sets title, and injects valid window.fileViewerApi shim', () => {
    const html = buildRemoteViewerHtml({
      port: 51234,
      projectId: 'E:\\Projects\\My</script>App',
      projectName: 'My<App>',
      tabId: 'tab-1',
      baseHtml
    })
    expect(html).toContain("connect-src 'self' ws: wss: data: blob:")
    expect(html).toContain("frame-src 'self' https: http:")
    expect(html).toContain('<title>My&lt;App&gt; · Viewer</title>')
    expect(html).toContain('window.fileViewerApi = {')
    expect(html).not.toContain('My</script>App')
    expect(html.indexOf('window.fileViewerApi')).toBeLessThan(html.indexOf('</head>'))
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html)
    expect(scriptMatch).not.toBeNull()
    expect(() => new Function(scriptMatch![1])).not.toThrow()
  })
})
