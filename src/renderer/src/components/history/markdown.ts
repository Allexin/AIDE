import { useEffect, useState } from 'react'
import { Marked } from 'marked'
import DOMPurify from 'dompurify'

/**
 * Markdown and code rendering for transcripts.
 *
 * Rendering is two-stage: a synchronous sanitized HTML pass (shown immediately)
 * and an asynchronous pass that syntax-highlights fenced code with Monaco's
 * colorizer. Both results are cached by content, because virtualized rows
 * unmount and remount constantly while scrolling.
 */

class BoundedCache<V> {
  private readonly map = new Map<string, V>()
  constructor(private readonly limit: number) {}
  get(key: string): V | undefined { return this.map.get(key) }
  set(key: string, value: V): void {
    if (this.map.size >= this.limit) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
    this.map.set(key, value)
  }
}

const MAX_HIGHLIGHT_CHARS = 200_000

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const codeRenderer = {
  code({ text, lang }: { text: string; lang?: string }): string {
    const language = (lang ?? '').trim().split(/\s+/)[0] ?? ''
    return `<div class="md-code-wrap"><pre class="md-code" data-lang="${escapeHtml(language)}"><code>${escapeHtml(text)}</code></pre><span class="md-code-copy" role="button" title="Copy" aria-label="Copy"></span></div>`
  }
}

const marked = new Marked({ gfm: true, breaks: true, async: false })
marked.use({
  renderer: {
    ...codeRenderer,
    link({ href, tokens }: { href: string; title?: string | null; tokens: Parameters<typeof marked.Parser.parseInline>[0] }): string | false {
      // Never emit raw `file:` hrefs in shared Markdown (session transcripts, etc.).
      if (href && /^file:/i.test(href.trim())) {
        return `<a>${this.parser.parseInline(tokens)}</a>`
      }
      return false
    }
  }
})

const taskMarked = new Marked({ gfm: true, breaks: true, async: false })
taskMarked.use({
  renderer: {
    ...codeRenderer,
    link({ href, title, tokens }: { href: string; title?: string | null; tokens: Parameters<typeof marked.Parser.parseInline>[0] }): string | false {
      const trimmed = href?.trim() ?? ''
      if (/^file:\/\//i.test(trimmed)) {
        // Store task file URLs in data-task-file without an href so native link
        // actions (middle-click, drag, open-in-new-window) cannot bypass TasksView's
        // project-root containment check or reach shell.openExternal.
        const body = this.parser.parseInline(tokens)
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
        return `<a data-task-file="${escapeHtml(trimmed)}"${titleAttr}>${body}</a>`
      }
      if (/^file:/i.test(trimmed)) {
        return `<a>${this.parser.parseInline(tokens)}</a>`
      }
      return false
    }
  }
})

export const PURIFY_CONFIG = {
  // No remote loads or interactive elements inside a read-only transcript.
  FORBID_TAGS: ['img', 'style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'video', 'audio'],
  FORBID_ATTR: ['style']
}

const syncCache = new BoundedCache<string>(3000)
const highlightedCache = new BoundedCache<string>(3000)
const codeCache = new BoundedCache<string>(1000)

/** Parse shared Markdown to HTML (never emits raw `file:` hrefs). */
export function parseMarkdownHtml(text: string): string {
  return marked.parse(text) as string
}

/** Parse task-description Markdown to HTML (`file://` links emit `data-task-file`, never `href`). */
export function parseTaskMarkdownHtml(text: string): string {
  return taskMarked.parse(text) as string
}

function sanitizeMarkdown(cacheKey: string, text: string, parse: (src: string) => string): string {
  const cached = syncCache.get(cacheKey)
  if (cached !== undefined) return cached
  let html: string
  try {
    html = DOMPurify.sanitize(parse(text), PURIFY_CONFIG)
  } catch {
    html = `<p>${escapeHtml(text)}</p>`
  }
  syncCache.set(cacheKey, html)
  return html
}

export function renderMarkdown(text: string): string {
  return sanitizeMarkdown(text, text, parseMarkdownHtml)
}

export function renderTaskMarkdown(text: string): string {
  return sanitizeMarkdown(`\u0000task\u0000${text}`, text, parseTaskMarkdownHtml)
}

// ── Monaco colorizer (lazy) ──────────────────────────────────────────────────

type Monaco = typeof import('monaco-editor')
let monacoPromise: Promise<Monaco> | null = null

function loadMonaco(): Promise<Monaco> {
  monacoPromise ??= (async () => {
    await import('../../monacoSetup')
    const monaco = await import('monaco-editor')
    // Installs the vs-dark token colours the colorizer's `mtk*` classes rely on.
    monaco.editor.setTheme('vs-dark')
    return monaco
  })()
  return monacoPromise
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  sh: 'shell', bash: 'shell', zsh: 'shell', console: 'shell',
  ps: 'powershell', ps1: 'powershell', psm1: 'powershell', pwsh: 'powershell',
  py: 'python', yml: 'yaml', md: 'markdown', htm: 'html',
  cs: 'csharp', 'c#': 'csharp', c: 'cpp', cc: 'cpp', 'c++': 'cpp', h: 'cpp', hpp: 'cpp',
  rs: 'rust', golang: 'go', kt: 'kotlin', rb: 'ruby', jsonc: 'json', json5: 'json'
}

export function languageForPath(path: string): string {
  const match = /\.([A-Za-z0-9+#]+)$/.exec(path)
  return match ? match[1].toLowerCase() : ''
}

export async function colorize(code: string, language: string): Promise<string | null> {
  const requested = language.toLowerCase()
  if (!requested || code.length > MAX_HIGHLIGHT_CHARS) return null
  const monaco = await loadMonaco()
  const id = LANGUAGE_ALIASES[requested] ?? requested
  if (!monaco.languages.getLanguages().some((l) => l.id === id)) return null
  try {
    return await monaco.editor.colorize(code, id, { tabSize: 4 })
  } catch {
    return null
  }
}

async function highlightMarkdown(cacheKey: string, render: () => string): Promise<void> {
  const template = document.createElement('template')
  template.innerHTML = render()
  for (const pre of Array.from(template.content.querySelectorAll('pre.md-code'))) {
    const code = pre.querySelector('code')
    if (!code) continue
    const html = await colorize(code.textContent ?? '', pre.getAttribute('data-lang') ?? '')
    if (html !== null) code.innerHTML = html
  }
  highlightedCache.set(cacheKey, template.innerHTML)
}

function useHighlightedMarkdown(cacheKey: string, render: () => string): string {
  const sync = render()
  const needsHighlight = sync.includes('class="md-code"')
  const highlighted = needsHighlight ? highlightedCache.get(cacheKey) : sync
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!needsHighlight || highlighted !== undefined) return
    let alive = true
    void highlightMarkdown(cacheKey, render).then(() => { if (alive) setTick((tick) => tick + 1) })
    return () => { alive = false }
  }, [cacheKey, needsHighlight, highlighted])
  return highlighted ?? sync
}

/** Sanitized Markdown HTML; re-renders once fenced code has been highlighted. */
export function useMarkdownHtml(text: string): string {
  return useHighlightedMarkdown(text, () => renderMarkdown(text))
}

/** Sanitized Markdown HTML for task descriptions (`file://` links use `data-task-file`, never `href`). */
export function useTaskMarkdownHtml(text: string): string {
  return useHighlightedMarkdown(`\u0000task\u0000${text}`, () => renderTaskMarkdown(text))
}

/** Colorized HTML for a code snippet, or null while pending / unsupported. */
export function useHighlightedCode(code: string, language: string): string | null {
  const key = `${language}\u0000${code}`
  const cached = codeCache.get(key)
  const [, setTick] = useState(0)
  useEffect(() => {
    if (cached !== undefined) return
    let alive = true
    void colorize(code, language).then((html) => {
      codeCache.set(key, html ?? '')
      if (alive && html) setTick((tick) => tick + 1)
    })
    return () => { alive = false }
  }, [key, cached, code, language])
  return cached ? cached : null
}
