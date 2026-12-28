import { existsSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join, parse } from 'path'
import { AIDE_MANAGED_MCP_SERVERS } from '../../aideMcp/launch'

type MultilineQuote = '"""' | "'''" | null

interface TomlSection {
  /** Parsed dotted key path for `[a.b]`, `[]` for top-level preamble, or `null` for `[[array]]` / unparseable headers. */
  path: string[] | null
  /** Original lines including their trailing line endings. */
  lines: string[]
  /** Whether each line started inside a multiline string (so it cannot be a key assignment or header). */
  inMultilineAtStart: boolean[]
}

const LEGACY_AIDE_MARKER = /aide-mcp\.cjs|\bAIDE_RUNTIME_DIR\b/i

/** Strip `# ...` comments outside TOML string literals on a single line, updating multiline string state. */
function scanTomlLine(line: string, state: MultilineQuote): { code: string; nextState: MultilineQuote } {
  let cur = state
  let i = 0
  let code = ''

  while (i < line.length) {
    if (cur === '"""') {
      if (line[i] === '\\' && i + 1 < line.length) {
        code += line.slice(i, i + 2)
        i += 2
        continue
      }
      if (line.startsWith('"""', i)) {
        code += '"""'
        i += 3
        cur = null
        continue
      }
      code += line[i++]
      continue
    }
    if (cur === "'''") {
      if (line.startsWith("'''", i)) {
        code += "'''"
        i += 3
        cur = null
        continue
      }
      code += line[i++]
      continue
    }

    const ch = line[i]
    if (ch === '#') break

    if (line.startsWith('"""', i)) {
      code += '"""'
      i += 3
      cur = '"""'
      continue
    }
    if (line.startsWith("'''", i)) {
      code += "'''"
      i += 3
      cur = "'''"
      continue
    }
    if (ch === '"') {
      const start = i++
      while (i < line.length) {
        if (line[i] === '\\' && i + 1 < line.length) {
          i += 2
        } else if (line[i] === '"') {
          i++
          break
        } else {
          i++
        }
      }
      code += line.slice(start, i)
      continue
    }
    if (ch === "'") {
      const start = i++
      while (i < line.length && line[i] !== "'") i++
      if (i < line.length) i++
      code += line.slice(start, i)
      continue
    }

    code += ch
    i++
  }

  return { code, nextState: cur }
}

/** Parse a TOML dotted key starting at `start`, returning segments and the index immediately after the key. */
function parseDottedKey(text: string, start: number): { segments: string[]; end: number } | null {
  const segments: string[] = []
  let i = start

  while (i < text.length) {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
    if (i >= text.length) return null

    if (text[i] === '"') {
      i++
      let seg = ''
      let closed = false
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) {
          seg += text[i + 1]
          i += 2
        } else if (text[i] === '"') {
          i++
          closed = true
          break
        } else {
          seg += text[i++]
        }
      }
      if (!closed) return null
      segments.push(seg)
    } else if (text[i] === "'") {
      i++
      const segStart = i
      while (i < text.length && text[i] !== "'") i++
      if (i >= text.length) return null
      segments.push(text.slice(segStart, i))
      i++
    } else {
      const segStart = i
      while (i < text.length && /[A-Za-z0-9_-]/.test(text[i])) i++
      if (i === segStart) return null
      segments.push(text.slice(segStart, i))
    }

    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
    if (text[i] === '.') {
      i++
      continue
    }
    return { segments, end: i }
  }

  return segments.length > 0 ? { segments, end: i } : null
}

/** Parse a TOML `[table.header]` line (after stripping comments). Returns `null` for `[[array]]` or non-headers. */
function parseTableHeader(code: string): { isHeader: boolean; path: string[] | null } {
  const trimmed = code.trim()
  if (!trimmed.startsWith('[')) return { isHeader: false, path: null }
  if (trimmed.startsWith('[[')) return { isHeader: true, path: null }
  const parsed = parseDottedKey(trimmed, 1)
  if (!parsed) return { isHeader: true, path: null }
  let i = parsed.end
  while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++
  if (trimmed[i] !== ']') return { isHeader: true, path: null }
  if (trimmed.slice(i + 1).trim() !== '') return { isHeader: true, path: null }
  return { isHeader: true, path: parsed.segments }
}

/** Parse a TOML `key.path = value` assignment line (comment already stripped). */
function parseAssignment(code: string): { key: string[]; value: string } | null {
  const trimmed = code.trim()
  if (!trimmed || trimmed.startsWith('[')) return null
  const parsed = parseDottedKey(trimmed, 0)
  if (!parsed) return null
  let i = parsed.end
  while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++
  if (trimmed[i] !== '=') return null
  return { key: parsed.segments, value: trimmed.slice(i + 1).trim() }
}

/** Whether an inline TOML table `{ ... }` defines a top-level `command = ...` key. */
function inlineTableHasCommand(value: string): boolean {
  if (!value.startsWith('{')) return false
  let depth = 0
  let i = 0
  while (i < value.length) {
    const ch = value[i]
    if (ch === '"' || ch === "'") {
      const q = ch
      i++
      while (i < value.length) {
        if (q === '"' && value[i] === '\\' && i + 1 < value.length) i += 2
        else if (value[i] === q) { i++; break }
        else i++
      }
      continue
    }
    if (ch === '{' || ch === '[') {
      depth++
      i++
      if (depth === 1 && ch === '{') {
        const parsed = parseDottedKey(value, i)
        if (parsed && parsed.segments.length === 1 && parsed.segments[0] === 'command') {
          let j = parsed.end
          while (j < value.length && (value[j] === ' ' || value[j] === '\t')) j++
          if (value[j] === '=') return true
        }
      }
      continue
    }
    if (ch === '}' || ch === ']') {
      depth--
      i++
      continue
    }
    if (depth === 1 && ch === ',') {
      i++
      const parsed = parseDottedKey(value, i)
      if (parsed && parsed.segments.length === 1 && parsed.segments[0] === 'command') {
        let j = parsed.end
        while (j < value.length && (value[j] === ' ' || value[j] === '\t')) j++
        if (value[j] === '=') return true
      }
      continue
    }
    i++
  }
  return false
}

function splitSections(toml: string): { sections: TomlSection[]; codeByLine: Map<TomlSection, string[]> } {
  const rawLines = toml.match(/[^\n]*\n|[^\n]+/g) ?? []
  const sections: TomlSection[] = [{ path: [], lines: [], inMultilineAtStart: [] }]
  const codeByLine = new Map<TomlSection, string[]>([[sections[0], []]])

  let ml: MultilineQuote = null
  for (const rawLine of rawLines) {
    const startedInMultiline = ml !== null
    const { code, nextState } = scanTomlLine(rawLine, ml)
    ml = nextState

    if (!startedInMultiline) {
      const header = parseTableHeader(code)
      if (header.isHeader) {
        const section: TomlSection = { path: header.path, lines: [rawLine], inMultilineAtStart: [false] }
        sections.push(section)
        codeByLine.set(section, [code])
        continue
      }
    }

    const current = sections[sections.length - 1]
    current.lines.push(rawLine)
    current.inMultilineAtStart.push(startedInMultiline)
    codeByLine.get(current)!.push(code)
  }

  return { sections, codeByLine }
}

/**
 * Return the subset of `serverNames` configured as stdio (`command = ...`) in a
 * Codex `config.toml` document. Codex deep-merges `-c mcp_servers.<name>.*`
 * overrides onto existing `[mcp_servers.<name>]` tables and rejects any table
 * carrying both `command` and `url` (`url is not supported for stdio`).
 */
export function findCodexStdioMcpServers(toml: string, serverNames: readonly string[]): string[] {
  if (!toml || serverNames.length === 0) return []
  const wanted = new Set(serverNames)
  const found = new Set<string>()
  const { sections, codeByLine } = splitSections(toml)

  for (const section of sections) {
    const path = section.path
    if (!path) continue
    const codes = codeByLine.get(section)!

    // [mcp_servers.<name>]
    if (path.length === 2 && path[0] === 'mcp_servers' && wanted.has(path[1])) {
      for (let i = 1; i < codes.length; i++) {
        if (section.inMultilineAtStart[i]) continue
        const assign = parseAssignment(codes[i])
        if (assign && assign.key.length === 1 && assign.key[0] === 'command') {
          found.add(path[1])
          break
        }
      }
      continue
    }

    // [mcp_servers] with `<name> = { command = ... }` or `<name>.command = ...`
    if (path.length === 1 && path[0] === 'mcp_servers') {
      for (let i = 1; i < codes.length; i++) {
        if (section.inMultilineAtStart[i]) continue
        const assign = parseAssignment(codes[i])
        if (!assign || !wanted.has(assign.key[0])) continue
        if (assign.key.length === 2 && assign.key[1] === 'command') found.add(assign.key[0])
        else if (assign.key.length === 1 && inlineTableHasCommand(assign.value)) found.add(assign.key[0])
      }
      continue
    }

    // Top-level dotted keys: `mcp_servers.<name>.command = ...` or `mcp_servers.<name> = { command = ... }`
    if (path.length === 0) {
      for (let i = 0; i < codes.length; i++) {
        if (section.inMultilineAtStart[i]) continue
        const assign = parseAssignment(codes[i])
        if (!assign || assign.key[0] !== 'mcp_servers' || !wanted.has(assign.key[1])) continue
        if (assign.key.length === 3 && assign.key[2] === 'command') found.add(assign.key[1])
        else if (assign.key.length === 2 && inlineTableHasCommand(assign.value)) found.add(assign.key[1])
      }
    }
  }

  return serverNames.filter((name) => found.has(name))
}

/**
 * Remove legacy AIDE stdio `[mcp_servers.<name>]` entries (and subtables such as
 * `[mcp_servers.<name>.env]`) from a Codex `config.toml` string when they point
 * to AIDE's stdio shim (`aide-mcp.cjs` / `AIDE_RUNTIME_DIR`). Leaves unrelated
 * servers, HTTP entries, and all surrounding formatting intact.
 */
export function stripLegacyCodexAideMcp(
  toml: string,
  serverNames: readonly string[] = AIDE_MANAGED_MCP_SERVERS
): { content: string; removed: string[] } {
  if (!toml || serverNames.length === 0) return { content: toml, removed: [] }

  const wanted = new Set(serverNames)
  const { sections, codeByLine } = splitSections(toml)

  // Determine which target servers are legacy AIDE stdio entries defined as `[mcp_servers.<name>]` sections.
  const hasStdio = new Set<string>()
  const hasAideMarker = new Set<string>()
  for (const section of sections) {
    const path = section.path
    if (!path || path.length < 2 || path[0] !== 'mcp_servers' || !wanted.has(path[1])) continue
    const name = path[1]
    const codes = codeByLine.get(section)!
    for (let i = 1; i < codes.length; i++) {
      if (LEGACY_AIDE_MARKER.test(codes[i])) hasAideMarker.add(name)
      if (path.length === 2 && !section.inMultilineAtStart[i]) {
        const assign = parseAssignment(codes[i])
        if (assign && assign.key.length === 1 && assign.key[0] === 'command') hasStdio.add(name)
      }
    }
  }

  const removeTableNames = new Set<string>()
  for (const name of serverNames) {
    if (hasStdio.has(name) && hasAideMarker.has(name)) removeTableNames.add(name)
  }

  const removedSet = new Set<string>(removeTableNames)
  const keptChunks: string[] = []
  let changed = false

  for (const section of sections) {
    const path = section.path
    if (path && path.length >= 2 && path[0] === 'mcp_servers' && removeTableNames.has(path[1])) {
      changed = true
      continue
    }

    // Also strip single-line inline `[mcp_servers]` entries like `aide = { command = "...", args = ["...aide-mcp.cjs"] }`.
    if (path && path.length === 1 && path[0] === 'mcp_servers') {
      const codes = codeByLine.get(section)!
      const keptLines: string[] = []
      for (let i = 0; i < section.lines.length; i++) {
        if (i > 0 && !section.inMultilineAtStart[i]) {
          const assign = parseAssignment(codes[i])
          if (
            assign &&
            assign.key.length === 1 &&
            wanted.has(assign.key[0]) &&
            inlineTableHasCommand(assign.value) &&
            LEGACY_AIDE_MARKER.test(codes[i])
          ) {
            removedSet.add(assign.key[0])
            changed = true
            continue
          }
        }
        keptLines.push(section.lines[i])
      }
      keptChunks.push(keptLines.join(''))
      continue
    }

    keptChunks.push(section.lines.join(''))
  }

  if (!changed) return { content: toml, removed: [] }

  const eol = toml.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingNewline = toml.endsWith('\n')
  const hadLeadingBlankLine = /^\s*\r?\n/.test(toml)
  let next = keptChunks.join('')
  if (!hadLeadingBlankLine) next = next.replace(/^(?:[ \t]*\r?\n)+/, '')
  next = next.replace(/(?:\r?\n[ \t]*){3,}/g, `${eol}${eol}`)
  if (next.trim() === '') {
    next = ''
  } else {
    next = next.replace(/(?:\r?\n[ \t]*)+$/, hadTrailingNewline ? eol : '')
  }

  return {
    content: next,
    removed: serverNames.filter((name) => removedSet.has(name))
  }
}

/**
 * Remove legacy AIDE stdio MCP entries from a Codex `config.toml` file on disk.
 * Returns the removed server names (empty when nothing changed or file is missing).
 */
export function cleanupLegacyCodexAideMcpFile(
  configPath: string,
  serverNames: readonly string[] = AIDE_MANAGED_MCP_SERVERS
): string[] {
  if (!existsSync(configPath)) return []
  const current = readFileSync(configPath, 'utf-8')
  const { content, removed } = stripLegacyCodexAideMcp(current, serverNames)
  if (removed.length === 0 || content === current) return []
  writeFileSync(configPath, content, 'utf-8')
  return removed
}

export interface CodexStdioMcpConflict {
  serverName: string
  configPath: string
}

/** Walk `projectPath` up to the filesystem root (or `.git` root) for project-scoped `.codex/config.toml` files. */
function projectCodexConfigPaths(projectPath: string): string[] {
  if (!projectPath) return []
  const paths: string[] = []
  let dir = projectPath
  const root = parse(dir).root
  while (dir) {
    paths.push(join(dir, '.codex', 'config.toml'))
    if (existsSync(join(dir, '.git')) || dir === root) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return paths
}

/**
 * Inspect user (`<CODEX_HOME>/config.toml`) and project (`.codex/config.toml`)
 * configs for stdio `[mcp_servers.<name>]` entries that would collide with
 * HTTP `-c mcp_servers.<name>.url=...` launch overrides.
 */
export function findConflictingCodexStdioMcp(
  userConfigPath: string,
  projectPath: string,
  serverNames: readonly string[]
): CodexStdioMcpConflict[] {
  if (serverNames.length === 0) return []
  const seen = new Set<string>()
  const conflicts: CodexStdioMcpConflict[] = []
  const candidates = [userConfigPath, ...projectCodexConfigPaths(projectPath)]

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    let content: string
    try {
      content = readFileSync(candidate, 'utf-8')
    } catch {
      continue
    }
    for (const serverName of findCodexStdioMcpServers(content, serverNames)) {
      if (seen.has(serverName)) continue
      seen.add(serverName)
      conflicts.push({ serverName, configPath: candidate })
    }
  }

  return conflicts
}
