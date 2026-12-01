/**
 * A doc or description link of a task as a file of the project, for the Tasks tab
 * (docs/task-tracker-implementation.md §8). A link is project-relative ("docs/x.md",
 * "./docs/x.md", "/docs/x.md") or an unambiguous full path inside the project (Windows
 * drive "E:/...", UNC/double-slash "//...", or "file:///..." URI); an "#anchor" is
 * dropped, "." and ".." are resolved; a link that resolves outside the project root
 * (above it, another drive, a network path, or a different-case path on Linux) is
 * refused, so a task file cannot make the editor open a file elsewhere on the machine.
 */
export interface ProjectFile {
  /** The full path, with the project's separator. */
  absolute: string
  /** Relative to the project root, with "/". */
  relative: string
}

function isCaseInsensitivePath(projectPath: string, platform?: string): boolean {
  if (platform !== undefined) return platform === 'win32' || platform === 'darwin'
  // Prefer the renderer's actual OS when available (e.g. "Linux x86_64", "MacIntel", "Win32").
  if (typeof navigator !== 'undefined' && navigator.platform) {
    return /mac|win/i.test(navigator.platform)
  }
  // Without navigator.platform (e.g. Node unit tests), only infer case-insensitivity
  // from unambiguously Windows-formatted roots (drive letter or backslash UNC).
  return /^[a-z]:[\\/]/i.test(projectPath) || projectPath.startsWith('\\\\')
}

export function projectFileOfLink(projectPath: string, link: string, platform?: string): ProjectFile | null {
  const sep = projectPath.includes('\\') ? '\\' : '/'
  const trimmedLink = link.trim()
  if (!trimmedLink) return null
  const root = projectPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const caseInsensitive = isCaseInsensitivePath(projectPath, platform)
  const inside = (a: string, b: string): boolean => (caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b)

  let path: string
  let absolute = false
  if (/^file:\/\//i.test(trimmedLink)) {
    absolute = true
    const rawBeforeHash = trimmedLink.split('#')[0]
    // Reject raw or percent-encoded path separators before URL parsing/decoding so
    // encoded backslashes (%5c) or slashes (%2f) cannot smuggle traversal segments.
    if (rawBeforeHash.includes('\\') || /%5c/i.test(rawBeforeHash) || /%2f/i.test(rawBeforeHash)) return null
    let parsed: URL
    try {
      parsed = new URL(trimmedLink)
    } catch {
      return null
    }
    if (/%5c/i.test(parsed.pathname) || /%2f/i.test(parsed.pathname)) return null
    let decodedPathname: string
    try {
      decodedPathname = decodeURIComponent(parsed.pathname)
    } catch {
      return null
    }
    if (decodedPathname.includes('\\')) return null
    const host = parsed.host
    if (host && host.toLowerCase() !== 'localhost') {
      path = `//${host}${decodedPathname}`
    } else {
      path = decodedPathname
    }
    if (/^[a-z]:\//i.test(root) && /^\/[a-z]:\//i.test(path)) {
      path = path.slice(1)
    }
  } else {
    path = trimmedLink.split('#')[0].replace(/\\/g, '/').trim()
    if (!path) return null
    absolute = /^[a-z]:\//i.test(path) || path.startsWith('//')
  }

  if (absolute) {
    // A full path counts only when it is inside the project (case-insensitive on Windows/macOS, case-sensitive on Linux).
    if (!inside(path.slice(0, root.length), root) || (path.length > root.length && path[root.length] !== '/')) return null
    path = path.slice(root.length)
  }
  const segments: string[] = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    // "C:" further in, or an alternate data stream ("x.md:hidden"): not a plain project file.
    if (segment.includes(':')) return null
    if (segment === '..') {
      if (!segments.length) return null
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  if (!segments.length) return null
  const base = projectPath.replace(/[\\/]+$/, '')
  return { absolute: `${base}${sep}${segments.join(sep)}`, relative: segments.join('/') }
}

export type DescriptionLinkAction =
  | { kind: 'external'; url: string }
  | { kind: 'file'; file: ProjectFile }
  | { kind: 'rejected'; path: string }
  | { kind: 'ignore' }

/**
 * Resolve a clicked `<a href>` inside a task's Markdown description:
 * - `http:` / `https:` URLs open externally in the browser.
 * - `file://` URLs and project-relative links are validated by `projectFileOfLink`
 *   (`file://` URLs are passed un-decoded so encoded separators are rejected first).
 * - Other URI schemes (`mailto:`, `javascript:`, etc.) are ignored.
 */
export function resolveDescriptionLink(
  projectPath: string,
  href: string,
  platform?: string
): DescriptionLinkAction {
  const trimmed = href.trim()
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    if (/^https?:/i.test(trimmed)) return { kind: 'external', url: trimmed }
    if (/^file:\/\//i.test(trimmed)) {
      const file = projectFileOfLink(projectPath, trimmed, platform)
      return file ? { kind: 'file', file } : { kind: 'rejected', path: trimmed }
    }
    return { kind: 'ignore' }
  }
  let path = trimmed
  try {
    path = decodeURI(trimmed)
  } catch {
    // Not percent-encoded after all: the link as written.
  }
  const file = projectFileOfLink(projectPath, path, platform)
  return file ? { kind: 'file', file } : { kind: 'rejected', path }
}
