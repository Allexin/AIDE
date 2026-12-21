import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getProjectUserPath } from '../../config/projectUserData'
import type { ToolContext } from './protocol'
import { APP_ERROR_MAX_CHARS, APP_INLINE_MAX_CHARS, buildAppTools, type AppToolEnvironment } from './appTools'

const tempDirs: string[] = []

function makeProject(): { projectPath: string; ctx: ToolContext } {
  const projectPath = mkdtempSync(join(tmpdir(), 'aide-app-tools-'))
  tempDirs.push(projectPath)
  return {
    projectPath,
    ctx: { projectPath, connectionId: 'c1', tabId: 'tab-1', clientInfo: null }
  }
}

function getTool(env: AppToolEnvironment, name: string) {
  const tool = buildAppTools(() => env).find((t) => t.name === name)
  if (!tool) throw new Error(`Tool "${name}" not found`)
  return tool
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('app MCP tools size caps & spill (§4.1)', () => {
  it('returns small app_call string, object, and error payloads inline without spilling', async () => {
    const { ctx } = makeProject()
    const call = vi.fn(async (_p, _t, action) => {
      if (action === 'str') return { ok: true as const, result: 'hello world' }
      if (action === 'obj') return { ok: true as const, result: { value: 42 } }
      return { ok: false as const, error: 'short error' }
    })
    const tool = getTool({ call }, 'app_call')

    expect(await tool.handler({ action: 'str' }, ctx)).toEqual({ text: 'hello world' })
    expect(await tool.handler({ action: 'obj' }, ctx)).toEqual({ text: '{"value":42}' })
    expect(await tool.handler({ action: 'err' }, ctx)).toEqual({ text: 'short error', isError: true })
    expect(call).toHaveBeenCalledTimes(3)
  })

  it('spills oversized app_call string output via SpillStore without re-invoking the app', async () => {
    const { projectPath, ctx } = makeProject()
    const huge = 'X'.repeat(APP_INLINE_MAX_CHARS + 5000)
    const call = vi.fn(async () => ({ ok: true as const, result: huge }))
    const tool = getTool({ call }, 'app_call')

    const res = await tool.handler({ action: 'dump_text' }, ctx)
    expect(call).toHaveBeenCalledTimes(1)
    expect(res.isError).toBeUndefined()
    expect(res.text.length).toBeLessThanOrEqual(APP_INLINE_MAX_CHARS)

    const parsed = JSON.parse(res.text) as { truncated: boolean; totalChars: number; preview: string; artifactPath: string }
    expect(parsed.truncated).toBe(true)
    expect(parsed.totalChars).toBe(huge.length)
    expect(parsed.preview.length).toBeGreaterThan(0)
    expect(huge.startsWith(parsed.preview)).toBe(true)
    expect(parsed.artifactPath).toContain(getProjectUserPath(projectPath, 'mcp-spill'))
    expect(parsed.artifactPath.endsWith('.txt')).toBe(true)
    expect(readFileSync(parsed.artifactPath, 'utf8')).toBe(huge)
  })

  it('spills oversized app_call JSON object output (including quote-heavy payloads) within cap', async () => {
    const { ctx } = makeProject()
    const hugeObj = { items: Array.from({ length: 1200 }, (_, i) => ({ id: i, quote: `"value-${i}"` })) }
    const rawSerialized = JSON.stringify(hugeObj)
    expect(rawSerialized.length).toBeGreaterThan(APP_INLINE_MAX_CHARS)

    const call = vi.fn(async () => ({ ok: true as const, result: hugeObj }))
    const tool = getTool({ call }, 'app_call')

    const res = await tool.handler({ action: 'dump_json' }, ctx)
    expect(call).toHaveBeenCalledTimes(1)
    expect(res.isError).toBeUndefined()
    expect(res.text.length).toBeLessThanOrEqual(APP_INLINE_MAX_CHARS)

    const parsed = JSON.parse(res.text) as { truncated: boolean; totalChars: number; preview: string; artifactPath: string }
    expect(parsed.truncated).toBe(true)
    expect(parsed.totalChars).toBe(rawSerialized.length)
    expect(rawSerialized.startsWith(parsed.preview)).toBe(true)
    expect(parsed.artifactPath.endsWith('.json')).toBe(true)
    expect(JSON.parse(readFileSync(parsed.artifactPath, 'utf8'))).toEqual(hugeObj)
  })

  it('caps app_call error strings at 4000 chars and spills oversized errors with isError: true', async () => {
    const { ctx } = makeProject()
    const hugeErr = 'ERR: ' + 'E'.repeat(APP_ERROR_MAX_CHARS + 2500)
    const call = vi.fn(async () => ({ ok: false as const, error: hugeErr }))
    const tool = getTool({ call }, 'app_call')

    const res = await tool.handler({ action: 'fail_big' }, ctx)
    expect(call).toHaveBeenCalledTimes(1)
    expect(res.isError).toBe(true)
    expect(res.text.length).toBeLessThanOrEqual(APP_ERROR_MAX_CHARS)

    const parsed = JSON.parse(res.text) as { truncated: boolean; totalChars: number; preview: string; artifactPath: string }
    expect(parsed.truncated).toBe(true)
    expect(parsed.totalChars).toBe(hugeErr.length)
    expect(hugeErr.startsWith(parsed.preview)).toBe(true)
    expect(readFileSync(parsed.artifactPath, 'utf8')).toBe(hugeErr)
  })

  it('caps and spills oversized app_list and app_attach responses', async () => {
    const { ctx } = makeProject()
    const bigApps = Array.from({ length: 120 }, (_, i) => ({
      id: `app-${i}`,
      name: `App ${i}`,
      description: 'D'.repeat(350),
      status: 'free' as const
    }))
    const list = vi.fn(async () => bigApps as never)
    const listRes = await getTool({ list }, 'app_list').handler({}, ctx)
    expect(list).toHaveBeenCalledTimes(1)
    expect(listRes.isError).toBeUndefined()
    expect(listRes.text.length).toBeLessThanOrEqual(APP_INLINE_MAX_CHARS)
    const listParsed = JSON.parse(listRes.text) as { truncated: boolean; totalChars: number; preview: string; artifactPath: string }
    expect(listParsed.truncated).toBe(true)
    expect(listParsed.totalChars).toBe(JSON.stringify({ apps: bigApps }).length)
    expect(JSON.parse(readFileSync(listParsed.artifactPath, 'utf8'))).toEqual({ apps: bigApps })

    const bigAttach = {
      id: 'app-0',
      name: 'App 0',
      instructions: 'I'.repeat(APP_INLINE_MAX_CHARS + 2000),
      actions: []
    }
    const attach = vi.fn(async () => bigAttach as never)
    const attachRes = await getTool({ attach }, 'app_attach').handler({ id: 'app-0' }, ctx)
    expect(attach).toHaveBeenCalledTimes(1)
    expect(attachRes.isError).toBeUndefined()
    expect(attachRes.text.length).toBeLessThanOrEqual(APP_INLINE_MAX_CHARS)
    const attachParsed = JSON.parse(attachRes.text) as { truncated: boolean; totalChars: number; preview: string; artifactPath: string }
    expect(attachParsed.truncated).toBe(true)
    expect(attachParsed.totalChars).toBe(JSON.stringify(bigAttach).length)
    expect(JSON.parse(readFileSync(attachParsed.artifactPath, 'utf8'))).toEqual(bigAttach)
  })

  it('returns bounded preview with persistError when spill persistence fails without re-invoking the app', async () => {
    const { projectPath, ctx } = makeProject()
    const spillRoot = getProjectUserPath(projectPath, 'mcp-spill')
    mkdirSync(dirname(spillRoot), { recursive: true })
    // Place a regular file where the spill directory must be created so writes fail non-fatally.
    writeFileSync(spillRoot, 'not-a-directory', 'utf8')

    const huge = 'Z'.repeat(APP_INLINE_MAX_CHARS + 1000)
    const call = vi.fn(async () => ({ ok: true as const, result: huge }))
    const res = await getTool({ call }, 'app_call').handler({ action: 'side_effect' }, ctx)

    expect(call).toHaveBeenCalledTimes(1)
    expect(res.isError).toBeUndefined()
    expect(res.text.length).toBeLessThanOrEqual(APP_INLINE_MAX_CHARS)

    const parsed = JSON.parse(res.text) as { truncated: boolean; totalChars: number; preview: string; artifactPath?: string; persistError?: string }
    expect(parsed.truncated).toBe(true)
    expect(parsed.totalChars).toBe(huge.length)
    expect(parsed.preview.length).toBeGreaterThan(0)
    expect(parsed.artifactPath).toBeUndefined()
    expect(typeof parsed.persistError).toBe('string')
    expect(parsed.persistError!.length).toBeGreaterThan(0)
  })

  it('caps and spills oversized app_attach rejection messages with isError: true without repeating attach', async () => {
    const { projectPath, ctx } = makeProject()

    // Short rejection stays verbatim with isError: true.
    const shortAttach = vi.fn(async () => { throw new Error('Already owned by another tab.') })
    const shortRes = await getTool({ attach: shortAttach }, 'app_attach').handler({ id: 'app-0' }, ctx)
    expect(shortRes).toEqual({ text: 'Already owned by another tab.', isError: true })
    expect(shortAttach).toHaveBeenCalledTimes(1)

    // Oversized rejection spills via SpillStore, caps response <= 32000 chars, preserves isError: true.
    const hugeReason = 'REJECTED: ' + 'R'.repeat(APP_INLINE_MAX_CHARS + 4000)
    const bigAttach = vi.fn(async () => { throw new Error(hugeReason) })
    const bigRes = await getTool({ attach: bigAttach }, 'app_attach').handler({ id: 'app-0' }, ctx)
    expect(bigAttach).toHaveBeenCalledTimes(1)
    expect(bigRes.isError).toBe(true)
    expect(bigRes.text.length).toBeLessThanOrEqual(APP_INLINE_MAX_CHARS)

    const parsed = JSON.parse(bigRes.text) as {
      truncated: boolean
      totalChars: number
      preview: string
      artifactPath: string
    }
    expect(parsed.truncated).toBe(true)
    expect(parsed.totalChars).toBe(hugeReason.length)
    expect(hugeReason.startsWith(parsed.preview)).toBe(true)
    expect(parsed.artifactPath).toContain(getProjectUserPath(projectPath, 'mcp-spill'))
    expect(parsed.artifactPath.endsWith('.txt')).toBe(true)
    expect(readFileSync(parsed.artifactPath, 'utf8')).toBe(hugeReason)

    // Spill persistence failure on oversized rejection falls back non-fatally with isError: true and persistError.
    const { projectPath: brokenProject, ctx: brokenCtx } = makeProject()
    const spillRoot = getProjectUserPath(brokenProject, 'mcp-spill')
    mkdirSync(dirname(spillRoot), { recursive: true })
    writeFileSync(spillRoot, 'not-a-dir', 'utf8')
    const failAttach = vi.fn(async () => { throw new Error(hugeReason) })
    const failRes = await getTool({ attach: failAttach }, 'app_attach').handler({ id: 'app-0' }, brokenCtx)
    expect(failAttach).toHaveBeenCalledTimes(1)
    expect(failRes.isError).toBe(true)
    expect(failRes.text.length).toBeLessThanOrEqual(APP_INLINE_MAX_CHARS)
    const failParsed = JSON.parse(failRes.text) as { truncated: boolean; totalChars: number; preview: string; artifactPath?: string; persistError?: string }
    expect(failParsed.truncated).toBe(true)
    expect(failParsed.totalChars).toBe(hugeReason.length)
    expect(failParsed.artifactPath).toBeUndefined()
    expect(typeof failParsed.persistError).toBe('string')
  })
})
