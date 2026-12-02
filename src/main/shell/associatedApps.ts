import { execFile, spawn } from 'child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { basename, extname, join, posix } from 'path'
import { createHash } from 'crypto'
import {
  isExecutableFilePosix,
  stripTrailingPathSeparators,
  type FindExecutablePosixOptions
} from '../platform'

export interface AssociatedApp {
  id: string
  name: string
  exePath: string
}

interface ResolvedCommand {
  exe: string
  args: string[]
}

interface DiscoveredCommand {
  exePath: string
  commandTemplate: string
  kind: 'win32' | 'linux'
}

export interface DesktopEntry {
  type?: string
  name: string
  exec: string
  tryExec?: string
  icon?: string
  mimeTypes?: string[]
  noDisplay: boolean
  hidden: boolean
  terminal: boolean
}

export interface ParsedMimeList {
  defaults: string[]
  added: string[]
  removed: string[]
}

export interface LinuxDiscoveryDeps {
  execCommand: (cmd: string, args: string[]) => Promise<string>
  readTextFile: (filePath: string) => string | null
  fileExists: (filePath: string) => boolean
  readSubdirs: (dirPath: string) => string[]
  resolveExecutable: (exe: string) => string | null
  env: NodeJS.ProcessEnv
  homeDir: string
}

/** Cached command templates discovered from the Windows registry or Linux XDG `.desktop` files, keyed by app id. */
const discoveredCommands = new Map<string, DiscoveredCommand>()

const IGNORED_EXES = new Set(['openwith.exe', 'rundll32.exe'])

const MIME_TYPE_RE = /^[a-zA-Z0-9][a-zA-Z0-9.+_-]*\/[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/

/** Field codes stripped during FreeDesktop `Exec` expansion (`%i`, `%c`, `%k`, plus deprecated codes). */
const STRIPPED_EXEC_CODES = new Set(['i', 'c', 'k', 'd', 'D', 'n', 'N', 'v', 'm'])

/** Expand Windows `%VAR%` environment placeholders using `env`. */
export function expandEnvVars(input: string, env: NodeJS.ProcessEnv = process.env): string {
  return input.replace(/%([^%]+)%/g, (match, name: string) => {
    // Windows env vars are case-insensitive
    const exact = env[name]
    if (exact !== undefined) return exact
    const lower = name.toLowerCase()
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower && v !== undefined) return v
    }
    return match
  })
}

/**
 * Parse a Windows shell open command template (e.g. `"C:\Program Files\App\app.exe" "%1"`)
 * into `{ exe, args }` with `%1` / `%L` / `%*` substituted by `filePath`.
 */
export function parseOpenCommand(
  commandTemplate: string,
  filePath: string,
  env: NodeJS.ProcessEnv = process.env
): ResolvedCommand | null {
  const expanded = expandEnvVars(commandTemplate.trim(), env)
  if (!expanded) return null

  const tokens: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < expanded.length; i++) {
    const ch = expanded[i]
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (!inQuotes && /\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur)
        cur = ''
      }
    } else {
      cur += ch
    }
  }
  if (cur.length > 0) tokens.push(cur)
  if (tokens.length === 0) return null

  const exe = tokens[0]
  let replaced = false
  const args: string[] = []
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]
    if (/%[1lL*]/.test(tok)) {
      args.push(tok.replace(/%[1lL*]/g, filePath))
      replaced = true
    } else {
      args.push(tok)
    }
  }
  if (!replaced) args.push(filePath)
  return { exe, args }
}

/** Parse `reg.exe query` output into `{ name, type, value }` rows. */
export function parseRegQueryOutput(stdout: string): Array<{ name: string; type: string; value: string }> {
  const rows: Array<{ name: string; type: string; value: string }> = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('HKEY_') || line.startsWith('End of search')) continue
    const match = /^(.+?)\s+(REG_[A-Z_]+)\s*(.*)$/.exec(line)
    if (!match) continue
    rows.push({
      name: match[1].trim(),
      type: match[2].trim(),
      value: match[3].trim()
    })
  }
  return rows
}

function queryReg(keyPath: string, valueName?: string): Promise<string> {
  return new Promise((resolve) => {
    const args = ['query', keyPath]
    if (valueName === '(Default)') {
      args.push('/ve')
    } else if (valueName) {
      args.push('/v', valueName)
    }
    execFile('reg.exe', args, { windowsHide: true, timeout: 2500 }, (err, stdout) => {
      if (err) resolve('')
      else resolve(stdout || '')
    })
  })
}

async function queryDefaultValue(keyPath: string): Promise<string | null> {
  const out = await queryReg(keyPath, '(Default)')
  const rows = parseRegQueryOutput(out)
  const row = rows.find((r) => r.name === '(Default)') ?? rows[0]
  return row && row.value ? row.value : null
}

function friendlyNameFromExe(exePath: string): string {
  const base = basename(exePath).replace(/\.exe$/i, '')
  if (!base) return exePath
  return base.charAt(0).toUpperCase() + base.slice(1)
}

function cleanFriendlyName(raw: string | null, exePath: string): string {
  if (!raw) return friendlyNameFromExe(exePath)
  const trimmed = raw.trim()
  // Skip indirect resource references like "@%SystemRoot%\system32\shell32.dll,-1234"
  if (!trimmed || trimmed.startsWith('@')) return friendlyNameFromExe(exePath)
  return trimmed
}

function makeAppId(exePath: string): string {
  return createHash('sha1').update(exePath.toLowerCase()).digest('hex').slice(0, 12)
}

function makeLinuxAppId(desktopId: string): string {
  return createHash('sha1').update(`linux:${desktopId}`).digest('hex').slice(0, 12)
}

function isValidDesktopId(id: string): boolean {
  if (!id || id === '.desktop' || !id.endsWith('.desktop')) return false
  if (id.includes('/') || id.includes('\\') || id.includes('..')) return false
  return true
}

function joinPathForBase(base: string, ...segments: string[]): string {
  return base.startsWith('/') ? posix.join(base, ...segments) : join(base, ...segments)
}

/** Parse `xdg-mime query filetype <file>` stdout into a MIME type (stripping `; charset=...`). */
export function parseXdgMimeOutput(stdout: string): string | null {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const semiIdx = trimmed.indexOf(';')
    const candidate = (semiIdx >= 0 ? trimmed.slice(0, semiIdx) : trimmed).trim().toLowerCase()
    if (MIME_TYPE_RE.test(candidate)) return candidate
    return null
  }
  return null
}

/** Parse `gio info -a standard::content-type <file>` stdout into a MIME type. */
export function parseGioContentType(stdout: string): string | null {
  const match = /^\s*standard::content-type:\s*([^\s;]+)/m.exec(stdout)
  if (!match) return null
  const candidate = match[1].trim().toLowerCase()
  return MIME_TYPE_RE.test(candidate) ? candidate : null
}

/**
 * Parse `gio mime <mimeType>` stdout into deduplicated, ordered `.desktop` IDs
 * (Default → Registered → Recommended). Resilient to localized section headers.
 */
export function parseGioMimeOutput(stdout: string): string[] {
  const ids: string[] = []
  const seen = new Set<string>()

  const add = (candidate: string): void => {
    const cleaned = candidate.trim()
    if (!isValidDesktopId(cleaned) || seen.has(cleaned)) return
    seen.add(cleaned)
    ids.push(cleaned)
  }

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue

    const colonIdx = trimmed.lastIndexOf(':')
    if (colonIdx !== -1) {
      const afterColon = trimmed.slice(colonIdx + 1).trim()
      if (afterColon.endsWith('.desktop')) {
        add(afterColon)
      }
      continue
    }

    if (trimmed.endsWith('.desktop') && !/\s/.test(trimmed)) {
      add(trimmed)
    } else if (/^\s+/.test(rawLine) && trimmed.endsWith('.desktop')) {
      add(trimmed)
    }
  }

  return ids
}

/**
 * Parse `mimeapps.list` or `mimeinfo.cache` INI content for a single `mimeType`.
 * Supports `[Default Applications]`, `[Added Associations]`, `[Removed Associations]`, and `[MIME Cache]`.
 */
export function parseMimeListFile(content: string, mimeType: string): ParsedMimeList {
  const targetMime = mimeType.trim().toLowerCase()
  const defaults: string[] = []
  const added: string[] = []
  const removed: string[] = []
  const seenDefaults = new Set<string>()
  const seenAdded = new Set<string>()
  const seenRemoved = new Set<string>()

  let section = ''
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim()
      continue
    }
    const eqIdx = line.indexOf('=')
    if (eqIdx === -1) continue
    const key = line.slice(0, eqIdx).trim().toLowerCase()
    if (key !== targetMime) continue

    const rawValues = line.slice(eqIdx + 1).split(';')
    for (const rawVal of rawValues) {
      const id = rawVal.trim()
      if (!isValidDesktopId(id)) continue
      if (section === 'Default Applications') {
        if (!seenDefaults.has(id)) {
          seenDefaults.add(id)
          defaults.push(id)
        }
      } else if (section === 'Added Associations' || section === 'MIME Cache') {
        if (!seenAdded.has(id)) {
          seenAdded.add(id)
          added.push(id)
        }
      } else if (section === 'Removed Associations') {
        if (!seenRemoved.has(id)) {
          seenRemoved.add(id)
          removed.push(id)
        }
      }
    }
  }

  return { defaults, added, removed }
}

/**
 * Return ordered, deduplicated XDG `applications` directories:
 * `$XDG_DATA_HOME/applications`, `~/.local/share/applications`,
 * `$XDG_DATA_DIRS` entries + `/applications`, `/usr/local/share/applications`, `/usr/share/applications`.
 */
export function getXdgApplicationDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir()
): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()

  const add = (dir: string): void => {
    if (!dir) return
    const key = stripTrailingPathSeparators(dir, dir.startsWith('/') ? 'linux' : 'win32')
    if (seen.has(key)) return
    seen.add(key)
    dirs.push(key)
  }

  if (env.XDG_DATA_HOME) {
    add(joinPathForBase(env.XDG_DATA_HOME, 'applications'))
  }
  add(joinPathForBase(homeDir, '.local', 'share', 'applications'))

  if (env.XDG_DATA_DIRS) {
    for (const dataDir of env.XDG_DATA_DIRS.split(':')) {
      const trimmed = dataDir.trim()
      if (trimmed) add(joinPathForBase(trimmed, 'applications'))
    }
  }

  add('/usr/local/share/applications')
  add('/usr/share/applications')

  return dirs
}

function unescapeDesktopString(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]
      if (next === 's') {
        out += ' '
        i++
      } else if (next === 'n') {
        out += '\n'
        i++
      } else if (next === 't') {
        out += '\t'
        i++
      } else if (next === 'r') {
        out += '\r'
        i++
      } else if (next === '\\') {
        out += '\\'
        i++
      } else {
        out += raw[i]
      }
    } else {
      out += raw[i]
    }
  }
  return out
}

/**
 * Parse the `[Desktop Entry]` section of a FreeDesktop `.desktop` file.
 * Ignores comments, localized keys (`Name[de]`), and other sections (`[Desktop Action ...]`).
 * Returns `null` if `[Desktop Entry]` is missing, `Type` is not `Application`, or required
 * `Name`/`Exec` keys are absent (except `Hidden=true` override stubs which return `hidden: true`).
 */
export function parseDesktopEntry(content: string): DesktopEntry | null {
  let inDesktopEntry = false
  let foundDesktopEntry = false

  let type: string | undefined
  let name = ''
  let fallbackEnName = ''
  let exec = ''
  let tryExec: string | undefined
  let icon: string | undefined
  let mimeTypes: string[] | undefined
  let noDisplay = false
  let hidden = false
  let terminal = false

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const sectionName = trimmed.slice(1, -1).trim()
      if (sectionName === 'Desktop Entry') {
        inDesktopEntry = true
        foundDesktopEntry = true
      } else if (inDesktopEntry) {
        // Stop reading once [Desktop Entry] ends
        break
      }
      continue
    }
    if (!inDesktopEntry) continue

    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const rawVal = trimmed.slice(eqIdx + 1).trim()

    switch (key) {
      case 'Type':
        type = rawVal
        break
      case 'Name':
        name = unescapeDesktopString(rawVal)
        break
      case 'Name[en]':
      case 'Name[en_US]':
        if (!fallbackEnName) fallbackEnName = unescapeDesktopString(rawVal)
        break
      case 'Exec':
        exec = unescapeDesktopString(rawVal)
        break
      case 'TryExec':
        tryExec = unescapeDesktopString(rawVal) || undefined
        break
      case 'Icon':
        icon = unescapeDesktopString(rawVal) || undefined
        break
      case 'MimeType': {
        const parsedTypes: string[] = []
        const seenTypes = new Set<string>()
        for (const rawMime of rawVal.split(';')) {
          const normalized = rawMime.trim().toLowerCase()
          if (MIME_TYPE_RE.test(normalized) && !seenTypes.has(normalized)) {
            seenTypes.add(normalized)
            parsedTypes.push(normalized)
          }
        }
        if (parsedTypes.length > 0) mimeTypes = parsedTypes
        break
      }
      case 'NoDisplay':
        noDisplay = rawVal.toLowerCase() === 'true'
        break
      case 'Hidden':
        hidden = rawVal.toLowerCase() === 'true'
        break
      case 'Terminal':
        terminal = rawVal.toLowerCase() === 'true'
        break
      default:
        break
    }
  }

  if (!foundDesktopEntry) return null
  if (type && type !== 'Application') return null

  const resolvedName = name || fallbackEnName
  if (hidden && (!resolvedName || !exec)) {
    return {
      type,
      name: resolvedName,
      exec,
      tryExec,
      icon,
      mimeTypes,
      noDisplay,
      hidden: true,
      terminal
    }
  }

  if (!resolvedName || !exec) return null

  return {
    type,
    name: resolvedName,
    exec,
    tryExec,
    icon,
    mimeTypes,
    noDisplay,
    hidden,
    terminal
  }
}

/** Convert a POSIX file path to a `file://` URI without OS-specific drive-letter resolution. */
export function posixPathToFileUrl(filePath: string): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(filePath)) return filePath
  const normalized = filePath.startsWith('/') ? filePath : `/${filePath}`
  const encodedPath = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
  return `file://${encodedPath}`
}

/**
 * Tokenize and expand a FreeDesktop `.desktop` `Exec` template for a single `filePath`.
 * - Expands `%f` and `%F` to `filePath`, `%u` and `%U` to `file://` URI, and `%%` to literal `%`.
 * - Strips `%i`, `%c`, `%k` (and deprecated field codes); removes arguments that become empty
 *   solely due to stripped field codes.
 * - Appends `filePath` as a final argument when no file/URL placeholder was present.
 */
export function expandDesktopExec(execTemplate: string, filePath: string): ResolvedCommand | null {
  const trimmed = execTemplate.trim()
  if (!trimmed) return null

  const tokens: string[] = []
  let cur = ''
  let hasToken = false
  let inDouble = false
  let inSingle = false

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (inDouble) {
      if (ch === '"') {
        inDouble = false
      } else if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next
          i++
        } else {
          cur += ch
        }
      } else {
        cur += ch
      }
      hasToken = true
    } else if (inSingle) {
      if (ch === "'") {
        inSingle = false
      } else {
        cur += ch
      }
      hasToken = true
    } else if (ch === '"') {
      inDouble = true
      hasToken = true
    } else if (ch === "'") {
      inSingle = true
      hasToken = true
    } else if (ch === '\\' && i + 1 < trimmed.length) {
      cur += trimmed[i + 1]
      i++
      hasToken = true
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur)
        cur = ''
        hasToken = false
      }
    } else {
      cur += ch
      hasToken = true
    }
  }
  if (hasToken) tokens.push(cur)
  if (tokens.length === 0 || !tokens[0]) return null

  const exe = tokens[0].replace(/%%/g, '%')
  if (!exe) return null
  const fileUrl = posixPathToFileUrl(filePath)
  let hasFileArg = false
  const args: string[] = []

  for (let t = 1; t < tokens.length; t++) {
    const tok = tokens[t]
    let out = ''
    let hadStripCode = false
    let hadOtherContent = false

    for (let i = 0; i < tok.length; i++) {
      if (tok[i] === '%' && i + 1 < tok.length) {
        const code = tok[i + 1]
        i++
        if (code === '%') {
          out += '%'
          hadOtherContent = true
        } else if (code === 'f' || code === 'F') {
          out += filePath
          hasFileArg = true
          hadOtherContent = true
        } else if (code === 'u' || code === 'U') {
          out += fileUrl
          hasFileArg = true
          hadOtherContent = true
        } else if (STRIPPED_EXEC_CODES.has(code)) {
          hadStripCode = true
        } else {
          out += `%${code}`
          hadOtherContent = true
        }
      } else {
        out += tok[i]
        hadOtherContent = true
      }
    }

    if (hadStripCode && !hadOtherContent) continue
    args.push(out)
  }

  if (!hasFileArg) {
    args.push(filePath)
  }

  return { exe, args }
}

/** Resolve a POSIX executable path directly (when containing `/`) or via `PATH` + `~/.local/bin`. */
export function resolvePosixExecutablePath(
  exe: string,
  opts: FindExecutablePosixOptions = {}
): string | null {
  if (!exe) return null
  const check = opts.isExecutable ?? isExecutableFilePosix
  if (exe.includes('/')) {
    return check(exe) ? exe : null
  }
  const pathVar = opts.pathVar ?? process.env.PATH ?? ''
  const home = opts.homeDir ?? homedir()
  const sep = opts.pathDelimiter ?? ':'
  const localBin = joinPathForBase(home, '.local', 'bin')
  const pathEntries = pathVar.split(sep).filter(Boolean)
  const dirs =
    pathEntries.length > 0 ? [...pathEntries, localBin] : ['/usr/local/bin', '/usr/bin', '/bin', localBin]
  const seen = new Set<string>()
  for (const dir of dirs) {
    if (!dir) continue
    const key = stripTrailingPathSeparators(dir, 'linux')
    if (seen.has(key)) continue
    seen.add(key)
    const candidate = joinPathForBase(dir, exe)
    if (check(candidate)) return candidate
  }
  return null
}

function safeFileExists(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function safeReadSubdirs(dirPath: string): string[] {
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true })
    const dirs: string[] = []
    for (const entry of entries) {
      if (entry.isDirectory()) {
        dirs.push(entry.name)
      } else if (entry.isSymbolicLink()) {
        try {
          if (statSync(joinPathForBase(dirPath, entry.name)).isDirectory()) {
            dirs.push(entry.name)
          }
        } catch {
          // Ignore broken symlinks
        }
      }
    }
    return dirs
  } catch {
    return []
  }
}

/**
 * Resolve a desktop file ID inside an XDG `applications/` directory using the
 * FreeDesktop path-to-ID rule (where subdirectory `/` separators become `-`).
 *
 * Checks the flat file first, then traverses subdirectories whose name matches
 * a hyphen-delimited prefix of the remaining ID — supporting arbitrary nesting
 * depths and any number of hyphens without combinatorial blowup.
 */
export function findDesktopFileInDir(
  dir: string,
  desktopId: string,
  fileExists: (filePath: string) => boolean = safeFileExists,
  readSubdirs: (dirPath: string) => string[] = safeReadSubdirs
): string | null {
  if (!isValidDesktopId(desktopId)) return null

  const search = (currentDir: string, remainingId: string): string | null => {
    const directPath = joinPathForBase(currentDir, remainingId)
    if (fileExists(directPath)) return directPath
    if (!remainingId.includes('-')) return null

    const subdirs = [...readSubdirs(currentDir)].sort()
    for (const subdir of subdirs) {
      if (!subdir || subdir === '.' || subdir === '..' || subdir.includes('/') || subdir.includes('\\')) {
        continue
      }
      const prefix = `${subdir}-`
      if (remainingId.length > prefix.length && remainingId.startsWith(prefix)) {
        const found = search(
          joinPathForBase(currentDir, subdir),
          remainingId.slice(prefix.length)
        )
        if (found) return found
      }
    }
    return null
  }

  return search(dir, desktopId)
}

function execLinuxCommand(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        timeout: 2500,
        env: { ...process.env, LC_ALL: 'C' }
      },
      (err, stdout) => {
        if (err) resolve('')
        else resolve(stdout || '')
      }
    )
  })
}

function safeReadTextFile(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

/**
 * Discover Linux desktop applications associated with `filePath`'s MIME type via XDG tools
 * (`xdg-mime`, `gio`) and XDG `.desktop` / `mimeapps.list` / `mimeinfo.cache` files.
 *
 * Design choice: entries with `Terminal=true` are skipped because AIDE launches associated
 * apps detached without a terminal emulator (and provides its own integrated terminal).
 */
export async function discoverLinuxAssociatedApps(
  filePath: string,
  overrides: Partial<LinuxDiscoveryDeps> = {}
): Promise<AssociatedApp[]> {
  const env = overrides.env ?? process.env
  const homeDir = overrides.homeDir ?? homedir()
  const deps: LinuxDiscoveryDeps = {
    execCommand: overrides.execCommand ?? execLinuxCommand,
    readTextFile: overrides.readTextFile ?? safeReadTextFile,
    fileExists: overrides.fileExists ?? safeFileExists,
    readSubdirs:
      overrides.readSubdirs ?? (overrides.fileExists !== undefined ? () => [] : safeReadSubdirs),
    resolveExecutable:
      overrides.resolveExecutable ??
      ((exe) => resolvePosixExecutablePath(exe, { pathVar: env.PATH, homeDir })),
    env,
    homeDir
  }

  // 1. Detect MIME type via xdg-mime, falling back to gio info
  let mimeType = parseXdgMimeOutput(await deps.execCommand('xdg-mime', ['query', 'filetype', filePath]))
  if (!mimeType) {
    mimeType = parseGioContentType(
      await deps.execCommand('gio', ['info', '-a', 'standard::content-type', filePath])
    )
  }
  if (!mimeType) return []

  const appDirs = getXdgApplicationDirs(deps.env, deps.homeDir)
  const configHome = deps.env.XDG_CONFIG_HOME || joinPathForBase(deps.homeDir, '.config')

  const subdirsCache = new Map<string, string[]>()
  const getSubdirs = (dirPath: string): string[] => {
    if (subdirsCache.has(dirPath)) return subdirsCache.get(dirPath)!
    const dirs = deps.readSubdirs(dirPath)
    subdirsCache.set(dirPath, dirs)
    return dirs
  }

  interface DesktopFileLocation {
    dir: string
    dirIndex: number
    path: string
  }

  const desktopFileCache = new Map<string, DesktopFileLocation | null>()
  const findHighestPriorityDesktopFile = (desktopId: string): DesktopFileLocation | null => {
    if (desktopFileCache.has(desktopId)) return desktopFileCache.get(desktopId) ?? null
    for (let dirIndex = 0; dirIndex < appDirs.length; dirIndex++) {
      const dir = appDirs[dirIndex]
      const found = findDesktopFileInDir(dir, desktopId, deps.fileExists, getSubdirs)
      if (found) {
        const loc = { dir, dirIndex, path: found }
        desktopFileCache.set(desktopId, loc)
        return loc
      }
    }
    desktopFileCache.set(desktopId, null)
    return null
  }

  const parsedEntryCache = new Map<string, DesktopEntry | null>()
  const readDesktopEntry = (desktopPath: string): DesktopEntry | null => {
    if (parsedEntryCache.has(desktopPath)) return parsedEntryCache.get(desktopPath) ?? null
    const content = deps.readTextFile(desktopPath)
    const entry = content ? parseDesktopEntry(content) : null
    parsedEntryCache.set(desktopPath, entry)
    return entry
  }

  // 2. Discover candidate .desktop IDs via gio mime (+ xdg-mime default fallback) and XDG MIME lists
  //    in strict XDG directory precedence order so lower-priority removals never suppress higher-priority
  //    user-local handlers or caches, lower-priority MIME caches / directory-scoped additions never
  //    reintroduce handlers owned by a higher-priority directory, and [Default Applications] entries
  //    are validated against the effective MIME associations.
  const primaryIds: string[] = []
  const primaryIdSet = new Set<string>()
  const addPrimaryId = (id: string): void => {
    if (!isValidDesktopId(id) || primaryIdSet.has(id)) return
    primaryIdSet.add(id)
    primaryIds.push(id)
  }

  const gioMimeIds = parseGioMimeOutput(await deps.execCommand('gio', ['mime', mimeType]))
  if (gioMimeIds.length > 0) {
    for (const id of gioMimeIds) addPrimaryId(id)
  } else {
    const defaultOut = (await deps.execCommand('xdg-mime', ['query', 'default', mimeType])).trim()
    for (const line of defaultOut.split(/\r?\n/)) {
      addPrimaryId(line.trim())
    }
  }

  const parsedMimeAppsCache = new Map<string, ParsedMimeList | null>()
  const readMimeAppsList = (listPath: string): ParsedMimeList | null => {
    if (parsedMimeAppsCache.has(listPath)) return parsedMimeAppsCache.get(listPath) ?? null
    const content = deps.readTextFile(listPath)
    const parsed = content ? parseMimeListFile(content, mimeType) : null
    parsedMimeAppsCache.set(listPath, parsed)
    return parsed
  }

  const configMimeAppsPath = joinPathForBase(configHome, 'mimeapps.list')
  const mimeAppsPaths: string[] = [configMimeAppsPath]
  for (const dir of appDirs) {
    const p = joinPathForBase(dir, 'mimeapps.list')
    if (!mimeAppsPaths.includes(p)) mimeAppsPaths.push(p)
  }

  // Pass 2a: Merge [Added Associations], [Removed Associations], and mimeinfo.cache
  // strictly one directory precedence level at a time to build the effective MIME associations.
  const assocIds: string[] = []
  const effectiveAssocSet = new Set<string>(primaryIds)
  const removedIds = new Set<string>()
  const addAssocId = (id: string): void => {
    if (!isValidDesktopId(id) || removedIds.has(id)) return
    if (!effectiveAssocSet.has(id)) {
      effectiveAssocSet.add(id)
      assocIds.push(id)
    }
  }

  const seenMimeAppsInPass = new Set<string>()
  const applyMimeAppsAssociations = (listPath: string, dirIndex: number): void => {
    if (seenMimeAppsInPass.has(listPath)) return
    seenMimeAppsInPass.add(listPath)
    const parsed = readMimeAppsList(listPath)
    if (!parsed) return
    for (const id of parsed.added) {
      if (dirIndex >= 0) {
        const owner = findHighestPriorityDesktopFile(id)
        if (!owner || owner.dirIndex < dirIndex) continue
      }
      addAssocId(id)
    }
    for (const id of parsed.removed) removedIds.add(id)
  }

  applyMimeAppsAssociations(configMimeAppsPath, -1)

  for (let dirIndex = 0; dirIndex < appDirs.length; dirIndex++) {
    const dir = appDirs[dirIndex]
    applyMimeAppsAssociations(joinPathForBase(dir, 'mimeapps.list'), dirIndex)
    const cacheContent = deps.readTextFile(joinPathForBase(dir, 'mimeinfo.cache'))
    if (!cacheContent) continue
    const parsedCache = parseMimeListFile(cacheContent, mimeType)
    for (const id of parsedCache.added) {
      const owner = findHighestPriorityDesktopFile(id)
      if (!owner || owner.dirIndex !== dirIndex) continue
      addAssocId(id)
    }
  }

  // Pass 2b: Collect [Default Applications] from highest to lowest precedence,
  // validating each candidate against higher-priority removals and effective MIME associations
  // (including the winning .desktop file's own MimeType= list) so a shadowed system default
  // whose user-level override does not handle `mimeType` is not added.
  const validatedDefaultIds: string[] = []
  const seenDefaultIds = new Set<string>()
  const removedForDefaults = new Set<string>()
  for (const listPath of mimeAppsPaths) {
    const parsed = readMimeAppsList(listPath)
    if (!parsed) continue
    for (const id of parsed.defaults) {
      if (!isValidDesktopId(id) || seenDefaultIds.has(id) || removedForDefaults.has(id)) continue
      const owner = findHighestPriorityDesktopFile(id)
      if (!owner) continue
      const supportsMime =
        effectiveAssocSet.has(id) ||
        (readDesktopEntry(owner.path)?.mimeTypes?.includes(mimeType) ?? false)
      if (!supportsMime) continue
      seenDefaultIds.add(id)
      validatedDefaultIds.push(id)
    }
    for (const id of parsed.removed) removedForDefaults.add(id)
  }

  // Final candidate ordering: gio mime (or xdg-mime default) -> validated defaults -> effective associations
  const orderedIds: string[] = []
  const seenIds = new Set<string>()
  const addOrderedId = (id: string): void => {
    if (!isValidDesktopId(id) || seenIds.has(id)) return
    seenIds.add(id)
    orderedIds.push(id)
  }
  for (const id of primaryIds) addOrderedId(id)
  for (const id of validatedDefaultIds) addOrderedId(id)
  for (const id of assocIds) addOrderedId(id)

  // 3. Resolve each .desktop file (highest-priority XDG dir wins) and build deduplicated results
  const results: AssociatedApp[] = []
  const seenCommands = new Set<string>()

  for (const desktopId of orderedIds) {
    const desktopLoc = findHighestPriorityDesktopFile(desktopId)
    if (!desktopLoc) continue

    const entry = readDesktopEntry(desktopLoc.path)
    if (!entry) continue
    if (entry.noDisplay || entry.hidden || entry.terminal) continue

    if (entry.tryExec && !deps.resolveExecutable(entry.tryExec)) continue

    const parsedExec = expandDesktopExec(entry.exec, filePath)
    if (!parsedExec) continue

    const exePath = deps.resolveExecutable(parsedExec.exe)
    if (!exePath) continue

    // Deduplicate identical launch commands (e.g. symlinked desktop aliases) while keeping
    // distinct apps sharing a wrapper binary (e.g. flatpak run org.gimp.GIMP vs Inkscape).
    const commandKey = JSON.stringify([exePath, ...parsedExec.args])
    if (seenCommands.has(commandKey)) continue
    seenCommands.add(commandKey)

    const id = makeLinuxAppId(desktopId)
    discoveredCommands.set(id, { exePath, commandTemplate: entry.exec, kind: 'linux' })
    results.push({
      id,
      name: entry.name,
      exePath
    })
  }

  return results
}

async function getAssociatedAppsWindows(filePath: string): Promise<AssociatedApp[]> {
  const ext = extname(filePath).toLowerCase()
  if (!ext) return []

  const userExtKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}`
  const crExtKey = `HKCR\\${ext}`

  const [
    userChoiceOut,
    userOpenWithListOut,
    userOpenWithProgidsOut,
    crDefaultProgId,
    crOpenWithProgidsOut,
    crOpenWithListOut
  ] = await Promise.all([
    queryReg(`${userExtKey}\\UserChoice`, 'ProgId'),
    queryReg(`${userExtKey}\\OpenWithList`),
    queryReg(`${userExtKey}\\OpenWithProgids`),
    queryDefaultValue(crExtKey),
    queryReg(`${crExtKey}\\OpenWithProgids`),
    queryReg(`${crExtKey}\\OpenWithList`)
  ])

  const progIds = new Set<string>()
  const appExes = new Set<string>()

  // 1. UserChoice ProgId
  for (const r of parseRegQueryOutput(userChoiceOut)) {
    if (r.name.toLowerCase() === 'progid' && r.value) progIds.add(r.value)
  }

  // 2. HKCR\<ext> default ProgId
  if (crDefaultProgId) progIds.add(crDefaultProgId)

  // 3. OpenWithProgids (value names are the ProgIDs)
  for (const out of [userOpenWithProgidsOut, crOpenWithProgidsOut]) {
    for (const r of parseRegQueryOutput(out)) {
      if (r.name && r.name !== '(Default)') progIds.add(r.name)
    }
  }

  // 4. HKCU OpenWithList (values like a = "app.exe", ignore MRUList)
  for (const r of parseRegQueryOutput(userOpenWithListOut)) {
    if (r.name.toLowerCase() === 'mrulist' || r.name === '(Default)') continue
    if (r.value && /\.exe$/i.test(r.value)) appExes.add(r.value)
  }

  // 5. HKCR OpenWithList (subkeys are exe names)
  for (const rawLine of crOpenWithListOut.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('HKEY_')) continue
    const lastSeg = line.split('\\').pop() ?? ''
    if (/\.exe$/i.test(lastSeg)) appExes.add(lastSeg)
  }

  const results: AssociatedApp[] = []
  const seenExes = new Set<string>()

  const registerCandidate = (commandTemplate: string | null, friendlyRaw: string | null): void => {
    if (!commandTemplate) return
    const parsed = parseOpenCommand(commandTemplate, filePath)
    if (!parsed) return
    const exePath = parsed.exe
    const exeKey = exePath.toLowerCase()
    if (seenExes.has(exeKey)) return
    if (IGNORED_EXES.has(basename(exeKey))) return
    if (!existsSync(exePath)) return
    seenExes.add(exeKey)
    const id = makeAppId(exePath)
    discoveredCommands.set(id, { exePath, commandTemplate, kind: 'win32' })
    results.push({
      id,
      name: cleanFriendlyName(friendlyRaw, exePath),
      exePath
    })
  }

  // Resolve ProgIDs in parallel
  await Promise.all(
    Array.from(progIds).map(async (progId) => {
      const [cmd, friendly] = await Promise.all([
        queryDefaultValue(`HKCR\\${progId}\\shell\\open\\command`),
        queryDefaultValue(`HKCR\\${progId}`)
      ])
      registerCandidate(cmd, friendly)
    })
  )

  // Resolve HKCR\Applications\<exe> in parallel
  await Promise.all(
    Array.from(appExes).map(async (exeName) => {
      const [cmd, friendlyOut] = await Promise.all([
        queryDefaultValue(`HKCR\\Applications\\${exeName}\\shell\\open\\command`),
        queryReg(`HKCR\\Applications\\${exeName}`, 'FriendlyAppName')
      ])
      const friendlyRow = parseRegQueryOutput(friendlyOut).find(
        (r) => r.name.toLowerCase() === 'friendlyappname'
      )
      registerCandidate(cmd, friendlyRow?.value ?? null)
    })
  )

  return results
}

/**
 * Discover OS applications associated with `filePath` (Windows registry on win32,
 * XDG MIME / `.desktop` entries on Linux).
 * Returns deduplicated, existing executables ready to launch via `openFileWithApp`.
 */
export async function getAssociatedApps(filePath: string): Promise<AssociatedApp[]> {
  if (process.platform === 'win32') return getAssociatedAppsWindows(filePath)
  if (process.platform === 'linux') return discoverLinuxAssociatedApps(filePath)
  return []
}

export interface OpenFileWithAppOptions {
  spawnFn?: typeof spawn
  resolvePosixExecutable?: (exe: string) => string | null
}

/** Launch `filePath` with a previously discovered associated app (`id` from `getAssociatedApps`). */
export async function openFileWithApp(
  filePath: string,
  appId: string,
  opts?: OpenFileWithAppOptions
): Promise<{ ok: boolean; error?: string }> {
  const entry = discoveredCommands.get(appId)
  if (!entry) return { ok: false, error: 'Application entry is no longer available' }
  const spawnFn = opts?.spawnFn ?? spawn
  if (entry.kind === 'linux') {
    const parsed = expandDesktopExec(entry.commandTemplate, filePath)
    if (!parsed) {
      return { ok: false, error: 'Application executable not found' }
    }
    const resolveExe = opts?.resolvePosixExecutable ?? resolvePosixExecutablePath
    const exe = resolveExe(parsed.exe)
    if (!exe) {
      return { ok: false, error: 'Application executable not found' }
    }
    try {
      const child = spawnFn(exe, parsed.args, {
        detached: true,
        stdio: 'ignore'
      })
      return await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        let settled = false
        const settle = (result: { ok: boolean; error?: string }): void => {
          if (settled) return
          settled = true
          resolve(result)
        }
        child.once('spawn', () => {
          child.unref()
          settle({ ok: true })
        })
        child.on('error', (err) => {
          settle({ ok: false, error: err instanceof Error ? err.message : String(err) })
        })
      })
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
  const parsed = parseOpenCommand(entry.commandTemplate, filePath)
  if (!parsed || !existsSync(parsed.exe)) {
    return { ok: false, error: 'Application executable not found' }
  }
  try {
    const child = spawnFn(parsed.exe, parsed.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    child.unref()
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
