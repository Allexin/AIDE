import { describe, expect, it } from 'vitest'
import { PURIFY_CONFIG, parseMarkdownHtml, parseTaskMarkdownHtml } from './markdown'

describe('markdown file URL handling', () => {
  it('does not allow file: URLs in the shared DOMPurify config', () => {
    expect('ALLOWED_URI_REGEXP' in PURIFY_CONFIG).toBe(false)
  })

  it('never emits raw file: hrefs in shared Markdown markup', () => {
    const html = parseMarkdownHtml('[secret](file:///etc/passwd) and [web](https://example.com)')
    expect(html).not.toMatch(/href\s*=\s*["']?\s*file:/i)
    expect(html).toContain('<a>secret</a>')
    expect(html).toContain('<a href="https://example.com">web</a>')
  })

  it('routes task description file:// links via data-task-file without an href attribute', () => {
    const html = parseTaskMarkdownHtml(
      '[`notes`](file:///home/u/App/docs/notes%23v2.md "Notes") [bad](file:relative.txt) [rel](docs/a.md) [web](https://example.com)'
    )
    expect(html).not.toMatch(/href\s*=\s*["']?\s*file:/i)
    expect(html).toContain('<a data-task-file="file:///home/u/App/docs/notes%23v2.md" title="Notes"><code>notes</code></a>')
    expect(html).toContain('<a>bad</a>')
    expect(html).toContain('<a href="docs/a.md">rel</a>')
    expect(html).toContain('<a href="https://example.com">web</a>')
  })
})
