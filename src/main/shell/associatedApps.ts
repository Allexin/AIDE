import { execFile, spawn } from 'child_process'
import { existsSync } from 'fs'
import { basename, extname } from 'path'
import { createHash } from 'crypto'

export interface AssociatedApp {
  id: string
  name: string
  exePath: string
}

interface ResolvedCommand {
  exe: string
  args: string[]
}

/** Cached command templates discovered from the Windows registry, keyed by app id. */
const discoveredCommands = new Map<string, { exePath: string; commandTemplate: string }>()

const IGNORED_EXES = new Set(['openwith.exe', 'rundll32.exe'])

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

/**
 * Discover Windows applications associated with `filePath`'s extension via the registry.
 * Returns deduplicated, existing executables ready to launch via `openFileWithApp`.
 */
export async function getAssociatedApps(filePath: string): Promise<AssociatedApp[]> {
  if (process.platform !== 'win32') return []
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
    discoveredCommands.set(id, { exePath, commandTemplate })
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

/** Launch `filePath` with a previously discovered associated app (`id` from `getAssociatedApps`). */
export function openFileWithApp(filePath: string, appId: string): { ok: boolean; error?: string } {
  const entry = discoveredCommands.get(appId)
  if (!entry) return { ok: false, error: 'Application entry is no longer available' }
  const parsed = parseOpenCommand(entry.commandTemplate, filePath)
  if (!parsed || !existsSync(parsed.exe)) {
    return { ok: false, error: 'Application executable not found' }
  }
  try {
    const child = spawn(parsed.exe, parsed.args, {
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
