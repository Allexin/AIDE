import { execFile } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir, tmpdir } from 'os'
import {
  applyIsolationEnvOverrides,
  buildBaseIsolationEnv,
  buildCaseInsensitiveEnvUnsets,
  type ProjectIsolationContext
} from '../../config/projectIsolation'
import { normalizePathForCompare } from '../../platform'
import { getDbPath, readOpenCodeCredentials, type OpenCodeCredential } from './openCodeScanner'
import { readJsonc, resolveOpenCodeExecutable } from '../../pipeline/headless/openCodeHeadless'
import { cliLog } from './cliLogger'

/**
 * OpenCode 2 accounts for AIDE's account storage. OpenCode keeps credentials per
 * provider in its database (`credential`: provider, label, value, active), and
 * sends a provider the active one. An AIDE account is the set of active
 * credentials at the time it was saved, one per provider.
 *
 * Reads come from the database; writes go through `opencode auth logout` /
 * `opencode auth import` (with --standalone, so no background service holds a
 * stale copy). `auth import` only adds credentials with ids it does not have and
 * ignores `active`, and a credential imported into a provider without others
 * becomes active — so loading an account first logs out the provider's
 * credentials, then imports the saved one. Verified against opencode 2.1.4.
 */

const LOG_CH = 'OpenCode'

/**
 * Inherited host config, database, and provider API key environment variables
 * stripped from isolated OpenCode 2 launches and auth subprocesses (REQ-5).
 */
export const OPENCODE_ISOLATION_UNSET_ENV = [
  'OPENCODE_DATA_DIR',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_DB',
  'OPENCODE_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'ZHIPU_API_KEY',
  'ZAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'CEREBRAS_API_KEY',
  'COHERE_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'PERPLEXITY_API_KEY',
  'MOONSHOT_API_KEY',
  'DASHSCOPE_API_KEY'
] as const

export interface OpenCodeAccount {
  credentials: OpenCodeCredential[]
}

/**
 * Build the child-process environment for `opencode auth` commands. Returns
 * `undefined` for Standard projects (preserving host env unchanged) and an
 * isolated environment with case-insensitive unsets for Isolated projects.
 */
export function buildOpenCodeAuthEnv(
  isolation?: ProjectIsolationContext | null,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv | undefined {
  if (!isolation?.isolated) return undefined
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  applyIsolationEnvOverrides(env, buildBaseIsolationEnv(isolation))
  applyIsolationEnvOverrides(env, buildCaseInsensitiveEnvUnsets(OPENCODE_ISOLATION_UNSET_ENV, env))
  return env
}

function run(args: string[], isolation?: ProjectIsolationContext | null): Promise<string> {
  const executable = resolveOpenCodeExecutable()
  if (!executable) return Promise.reject(new Error('OpenCode 2 executable was not found'))
  const env = buildOpenCodeAuthEnv(isolation)
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      [...args, '--standalone'],
      { timeout: 60_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) },
      (err, stdout, stderr) => {
        // eslint-disable-next-line no-control-regex
        const detail = String(stderr || stdout || err?.message || '').replace(/\x1b\[[0-9;]*m/g, '').replace(/[│└■◇◆┌]/g, ' ').replace(/\s+/g, ' ').trim()
        if (err) reject(new Error(`opencode ${args.slice(0, 2).join(' ')} failed: ${detail.slice(0, 300)}`))
        else resolve(String(stdout))
      }
    )
  })
}

/**
 * Providers whose stored credentials OpenCode does not show (`auth list` lists the providers
 * that have credentials it recognises). Such a credential — e.g. of a custom provider migrated
 * from 1.x and no longer configured — is invisible to OpenCode: it is never sent, and
 * `auth logout` refuses it ("Integration not found"). AIDE leaves such credentials out.
 *
 * The orphans are remembered per database scope, not globally: isolated projects and the host
 * maintain independent caches. Refreshed by every account operation.
 */
const orphanIntegrationsByScope = new Map<string, Set<string>>()

function orphanScopeKey(isolation?: ProjectIsolationContext | null): string {
  return normalizePathForCompare(getDbPath(isolation))
}

export async function refreshOrphanIntegrations(
  isolation?: ProjectIsolationContext | null
): Promise<Set<string>> {
  const listed: unknown = JSON.parse(await run(['auth', 'list', '--format', 'json'], isolation))
  const shown = new Set((Array.isArray(listed) ? listed : []).map((entry) => String((entry as { id?: unknown }).id ?? '')).filter(Boolean))
  const orphans = new Set(readOpenCodeCredentials(isolation).map((c) => c.integrationID).filter((id) => !shown.has(id)))
  orphanIntegrationsByScope.set(orphanScopeKey(isolation), orphans)
  return orphans
}

/**
 * The credentials OpenCode sends, one set per provider: the active ones, or — for a
 * provider without an active one — those with `active` unset (migrated from 1.x).
 */
export function effectiveOpenCodeCredentials(all: OpenCodeCredential[], orphans: Set<string> | null = null): OpenCodeCredential[] {
  const usable = orphans ? all.filter((c) => !orphans.has(c.integrationID)) : all
  const withActive = new Set(usable.filter((c) => c.active === true).map((c) => c.integrationID))
  return usable.filter((c) => c.active === true || (c.active === null && !withActive.has(c.integrationID)))
}

/**
 * The credentials in effect, as far as the remembered orphans allow without starting
 * OpenCode (the status bar asks often). Until they are known, every credential is
 * counted; the first call looks them up in the background.
 */
export function activeOpenCodeCredentials(
  isolation?: ProjectIsolationContext | null
): OpenCodeCredential[] {
  const cached = orphanIntegrationsByScope.get(orphanScopeKey(isolation)) ?? null
  if (!cached) {
    refreshOrphanIntegrations(isolation).catch((err) =>
      cliLog(LOG_CH, `[auth] ${err instanceof Error ? err.message : String(err)}`)
    )
  }
  return effectiveOpenCodeCredentials(readOpenCodeCredentials(isolation), cached)
}

/** The credentials in effect, after asking OpenCode which providers it knows — for saving an account. */
export async function exportOpenCodeCredentials(
  isolation?: ProjectIsolationContext | null
): Promise<OpenCodeCredential[]> {
  return effectiveOpenCodeCredentials(
    readOpenCodeCredentials(isolation),
    await refreshOrphanIntegrations(isolation)
  )
}

/**
 * "deepseek: DeepSeek …a1b2, opencode: Personal (me@example.com)" — enough to tell saved
 * accounts apart without showing a secret: the end of an API key, the email of an OAuth login.
 */
export function describeOpenCodeCredentials(credentials: OpenCodeCredential[]): string | null {
  if (credentials.length === 0) return null
  return credentials.map((credential) => {
    const key = typeof credential.value.key === 'string' ? credential.value.key : ''
    const metadata = credential.value.metadata as { email?: unknown } | undefined
    const email = typeof metadata?.email === 'string' && metadata.email ? ` (${metadata.email})` : ''
    const tail = key.length >= 8 ? ` …${key.slice(-4)}` : ''
    return `${credential.integrationID}: ${credential.label}${email || tail}`
  }).join(', ')
}

/** Providers whose API key is written in the user's opencode.json — keys OpenCode uses but AIDE cannot save. */
export function configKeyProviders(
  env: NodeJS.ProcessEnv = process.env,
  isolation?: ProjectIsolationContext | null
): string[] {
  const dir =
    isolation?.isolated && isolation.xdgConfigHome
      ? join(isolation.xdgConfigHome, 'opencode')
      : env.XDG_CONFIG_HOME
        ? join(env.XDG_CONFIG_HOME, 'opencode')
        : join(homedir(), '.config', 'opencode')
  const providers = new Set<string>()
  for (const name of ['opencode.json', 'opencode.jsonc', 'config.json']) {
    const provider = readJsonc(join(dir, name))?.provider
    if (!provider || typeof provider !== 'object') continue
    for (const [id, entry] of Object.entries(provider as Record<string, unknown>)) {
      const options = (entry as { options?: { apiKey?: unknown } } | null)?.options
      if (typeof options?.apiKey === 'string' && options.apiKey) providers.add(id)
    }
  }
  return [...providers]
}

/** The Account Manager's explanation when OpenCode works without a credential AIDE can save. */
export function openCodeAccountHint(credentials: OpenCodeCredential[], keyedProviders: string[]): string | null {
  const saved = new Set(credentials.map((c) => c.integrationID))
  const outside = keyedProviders.filter((id) => !saved.has(id))
  const howTo = 'Add a key with "opencode auth login <provider>", then save the account here.'
  if (credentials.length === 0) {
    return 'OpenCode has no provider credentials stored, so there is nothing to save. Free models need none' +
      (outside.length ? `; the key${outside.length > 1 ? 's' : ''} of ${outside.join(', ')} in opencode.json ${outside.length > 1 ? 'are' : 'is'} not a stored credential and cannot be saved. ` : '. ') + howTo
  }
  if (outside.length) {
    return `The key${outside.length > 1 ? 's' : ''} of ${outside.join(', ')} in opencode.json ${outside.length > 1 ? 'are' : 'is'} not part of a saved account. ${howTo}`
  }
  return null
}

/**
 * Remove every stored credential, so OpenCode asks for a new login. `auth logout`
 * (Credential.remove) only deletes the local record — tokens are not revoked, so
 * accounts saved in AIDE stay usable.
 */
export async function clearOpenCodeCredentials(
  isolation?: ProjectIsolationContext | null
): Promise<void> {
  const orphans = await refreshOrphanIntegrations(isolation)
  for (const credential of readOpenCodeCredentials(isolation).filter((c) => !orphans.has(c.integrationID))) {
    await run(['auth', 'logout', credential.integrationID, credential.id], isolation)
  }
}

export interface ImportOpenCodeAccountOptions {
  tmpDir?: string
  isolation?: ProjectIsolationContext | null
  /** Injectable test hooks for verifying temp staging without spawning the real CLI. */
  runCommand?: (args: string[]) => Promise<void>
  readCredentials?: () => OpenCodeCredential[]
  refreshOrphans?: () => Promise<Set<string>>
}

/** Resolve the staging directory for `opencode auth import` temp files. */
export function resolveOpenCodeAuthTmpBase(options?: ImportOpenCodeAccountOptions): string {
  if (options?.tmpDir) {
    mkdirSync(options.tmpDir, { recursive: true })
    return options.tmpDir
  }
  if (options?.isolation?.isolated && options.isolation.tmpDir) {
    mkdirSync(options.isolation.tmpDir, { recursive: true })
    return options.isolation.tmpDir
  }
  return tmpdir()
}

export async function importOpenCodeAccount(
  account: OpenCodeAccount,
  options?: ImportOpenCodeAccountOptions
): Promise<void> {
  const isolation = options?.isolation
  const execCmd = options?.runCommand ?? ((args: string[]) => run(args, isolation))
  const readCreds = options?.readCredentials ?? (() => readOpenCodeCredentials(isolation))
  const getOrphans = options?.refreshOrphans ?? (() => refreshOrphanIntegrations(isolation))
  const orphans = await getOrphans()
  const current = readCreds().filter((c) => !orphans.has(c.integrationID))
  const dir = mkdtempSync(join(resolveOpenCodeAuthTmpBase(options), 'aide-opencode-auth-'))
  try {
    for (const saved of account.credentials.filter((c) => !orphans.has(c.integrationID))) {
      for (const existing of current.filter((c) => c.integrationID === saved.integrationID)) {
        await execCmd(['auth', 'logout', saved.integrationID, existing.id])
      }
      const file = join(dir, `${saved.integrationID}.json`)
      writeFileSync(file, JSON.stringify([{ ...saved, active: true }]), 'utf8')
      await execCmd(['auth', 'import', file])
    }
  } catch (err) {
    cliLog(LOG_CH, `[auth] loading the account failed: ${err instanceof Error ? err.message : String(err)}`)
    throw err
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
