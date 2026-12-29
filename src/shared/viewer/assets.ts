/** Images of Markdown in the file viewer (docs/file-viewer-spec.md, "Images and Mermaid in Markdown"). */

/** Extract `/preview/<port>/<token>` prefix when `assetBase` is a Remote Control HTTP preview URL. */
function previewRootPrefix(assetBase: string): string {
  try {
    const parsed = new URL(assetBase)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    const match = /^(\/preview\/\d+\/[0-9a-f]+)(?:\/|$)/i.exec(parsed.pathname)
    return match ? match[1] : ''
  } catch {
    return ''
  }
}

/** A relative or root-relative `src` of a Markdown image → the project file through aide-preview:// or HTTP preview. */
export function resolveAsset(src: string, assetBase: string, version: number): string {
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('#')) return src
  try {
    const url = new URL(src, assetBase)
    // A root-relative path ("/docs/a.png") means the project root, as on GitHub.
    if (src.startsWith('/')) url.pathname = previewRootPrefix(assetBase) + src
    if (version > 0) url.searchParams.set('v', String(version))
    return url.href
  } catch {
    return src
  }
}
