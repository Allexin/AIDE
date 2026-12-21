import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ALL_FEATURES_ON, featureOffText, toolFeature, type FeatureSet } from '../../../shared/features'
import type { LessonCandidate, PipelineNote } from '../../../shared/pipelineMemory'
import { MemoryService } from '../memory/memoryService'
import { computeFileSha256 } from '../memory/memoryStore'
import { McpServer, type RequestContext } from './protocol'
import { buildPipelineTools } from './tools'
import { parseMemoryApplyOps } from './memoryTools'

vi.mock('../../diagnostics', () => ({ logEvent: vi.fn() }))

const tempDirs: string[] = []

function setupServer(features: FeatureSet = ALL_FEATURES_ON) {
  const root = mkdtempSync(join(tmpdir(), 'aide-memory-mcp-'))
  tempDirs.push(root)
  const projectPath = join(root, 'project')
  const memoryDir = join(root, 'user-memory')
  mkdirSync(projectPath, { recursive: true })
  const memory = new MemoryService({ memoryDir: () => memoryDir })
  const mcp = new McpServer(
    {
      name: 'aide',
      version: 't',
      instructions: '',
      unavailableTool: (name) => {
        const feature = toolFeature(name)
        return feature && !features[feature] ? featureOffText(feature) : null
      }
    },
    () => buildPipelineTools(() => ({ aideVersion: 't', launcherPath: 'L', memory, features }))
  )
  const ctx: RequestContext = { projectPath, connectionId: 'c1', tabId: null }

  const listTools = async (): Promise<string[]> => {
    const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx) as {
      result: { tools: Array<{ name: string }> }
    }
    return res.result.tools.map((t) => t.name)
  }

  const callTool = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError?: boolean }> => {
    const res = await mcp.handle(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
      ctx
    ) as { result: { content: Array<{ text: string }>; isError?: boolean } }
    return { text: res.result.content[0].text, isError: res.result.isError }
  }

  return { projectPath, memory, store: memory.store(projectPath), listTools, callTool }
}

function writeProjectFile(projectPath: string, relPath: string, content: string): string {
  const abs = join(projectPath, relPath)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content, 'utf8')
  return abs
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('memory MCP tools', () => {
  it('registers memory_list, memory_proposals, and memory_apply and handles full lifecycle', async () => {
    const { projectPath, store, listTools, callTool } = setupServer()
    const tools = await listTools()
    expect(tools).toContain('memory_list')
    expect(tools).toContain('memory_proposals')
    expect(tools).toContain('memory_apply')

    const fileAbs = writeProjectFile(projectPath, 'src/preload/editor.ts', 'export const a = 1\n')
    const hash1 = computeFileSha256(fileAbs)

    const cand1: LessonCandidate = {
      id: 'cand-1',
      runId: 'run-1',
      machineId: 'code-feature',
      stepId: 'implement',
      title: 'Keep preload synced',
      rule: 'Update interface and literal.',
      reason: 'Caught in review.',
      linkedFiles: [{ path: 'src/preload/editor.ts' }],
      steps: ['implement'],
      createdAt: '2026-12-21T12:00:00.000Z',
      status: 'pending'
    }
    const cand2: LessonCandidate = {
      id: 'cand-2',
      runId: 'run-2',
      machineId: 'code-feature',
      title: 'Noisy one-off',
      rule: 'Ignore.',
      reason: 'One-off.',
      createdAt: '2026-12-21T12:01:00.000Z',
      status: 'pending'
    }
    const note1: PipelineNote = {
      id: 'note-1',
      runId: 'run-3',
      machineId: 'code-feature',
      summary: 'Flaky test command',
      suggestion: 'Isolate temp dir.',
      evidence: 'Timed out on visit 1.',
      createdAt: '2026-12-21T12:02:00.000Z',
      status: 'open'
    }
    await store.appendCandidate(cand1)
    await store.appendCandidate(cand2)
    await store.appendPipelineNote(note1)

    // 1. memory_proposals lists pending candidates and open notes.
    const propsRes = await callTool('memory_proposals')
    expect(propsRes.isError).toBeUndefined()
    const props = JSON.parse(propsRes.text) as { candidates: LessonCandidate[]; notes: PipelineNote[] }
    expect(props.candidates.map((c) => c.id)).toEqual(['cand-1', 'cand-2'])
    expect(props.notes.map((n) => n.id)).toEqual(['note-1'])

    // 2. memory_apply atomic batch: approve_candidate + dismiss_candidate + dismiss_note + add_lesson.
    const applyRes = await callTool('memory_apply', {
      baseRevision: 0,
      ops: [
        { op: 'approve_candidate', candidateId: 'cand-1', lessonId: 'preload-sync', machines: ['code-feature'] },
        { op: 'dismiss_candidate', candidateId: 'cand-2' },
        { op: 'dismiss_note', noteId: 'note-1' },
        { op: 'add_lesson', id: 'no-console', title: 'No console logging', rule: 'Use logManager or logEvent instead of console.*.' }
      ]
    })
    expect(applyRes.isError).toBeUndefined()
    const applied = JSON.parse(applyRes.text) as { revision: number; lessonsChanged: boolean; applied: Array<{ op: string; id: string }> }
    expect(applied.revision).toBe(1)
    expect(applied.lessonsChanged).toBe(true)
    expect(applied.applied.map((a) => `${a.op}:${a.id}`)).toEqual([
      'approve_candidate:preload-sync',
      'dismiss_candidate:cand-2',
      'dismiss_note:note-1',
      'add_lesson:no-console'
    ])

    // 3. memory_proposals is now empty by default, full with includeResolved.
    const afterProps = JSON.parse((await callTool('memory_proposals')).text) as { candidates: unknown[]; notes: unknown[] }
    expect(afterProps).toEqual({ candidates: [], notes: [] })
    const allProps = JSON.parse((await callTool('memory_proposals', { includeResolved: true })).text) as { candidates: unknown[]; notes: unknown[] }
    expect(allProps.candidates).toHaveLength(2)
    expect(allProps.notes).toHaveLength(1)

    // 4. memory_list returns lessons with validation & usage; filtering works.
    await store.recordUsage(['preload-sync'], 'run-9')
    const listed = JSON.parse((await callTool('memory_list')).text) as {
      revision: number
      lessons: Array<{ lesson: { id: string; linkedFiles?: Array<{ sha256?: string }> }; validation: { status: string }; usage?: { hits: number } }>
    }
    expect(listed.revision).toBe(1)
    expect(listed.lessons).toHaveLength(2)
    const preloadEntry = listed.lessons.find((l) => l.lesson.id === 'preload-sync')!
    expect(preloadEntry.validation.status).toBe('ok')
    expect(preloadEntry.lesson.linkedFiles?.[0].sha256).toBe(hash1)
    expect(preloadEntry.usage?.hits).toBe(1)

    // Modify linked file -> memory_list status=needs_review finds only preload-sync.
    writeFileSync(fileAbs, 'export const a = 2\n', 'utf8')
    const staleOnly = JSON.parse((await callTool('memory_list', { status: 'needs_review' })).text) as {
      lessons: Array<{ lesson: { id: string }; validation: { status: string } }>
    }
    expect(staleOnly.lessons.map((l) => l.lesson.id)).toEqual(['preload-sync'])

    // 5. memory_apply update_lesson + revalidate_lesson + delete_lesson.
    const apply2 = await callTool('memory_apply', {
      baseRevision: 1,
      ops: [
        { op: 'update_lesson', id: 'preload-sync', title: 'Keep preload & env synced' },
        { op: 'revalidate_lesson', id: 'preload-sync' },
        { op: 'delete_lesson', id: 'no-console' }
      ]
    })
    expect(apply2.isError).toBeUndefined()
    const finalListed = JSON.parse((await callTool('memory_list')).text) as {
      revision: number
      lessons: Array<{ lesson: { id: string; title: string; linkedFiles?: Array<{ sha256?: string }> }; validation: { status: string } }>
    }
    expect(finalListed.revision).toBe(2)
    expect(finalListed.lessons).toHaveLength(1)
    expect(finalListed.lessons[0].lesson.title).toBe('Keep preload & env synced')
    expect(finalListed.lessons[0].validation.status).toBe('ok')
    expect(finalListed.lessons[0].lesson.linkedFiles?.[0].sha256).toBe(computeFileSha256(fileAbs))
  })

  it('returns readable tool errors on invalid args and baseRevision conflict', async () => {
    const { callTool } = setupServer()

    const emptyOps = await callTool('memory_apply', { ops: [] })
    expect(emptyOps.isError).toBe(true)
    expect(emptyOps.text).toContain('non-empty array')

    const badRev = await callTool('memory_apply', {
      baseRevision: -1,
      ops: [{ op: 'add_lesson', title: 'T', rule: 'R' }]
    })
    expect(badRev.isError).toBe(true)
    expect(badRev.text).toContain('non-negative integer')

    const conflict = await callTool('memory_apply', {
      baseRevision: 99,
      ops: [{ op: 'add_lesson', title: 'T', rule: 'R' }]
    })
    expect(conflict.isError).toBe(true)
    expect(conflict.text).toContain('changed on disk')

    expect(() => parseMemoryApplyOps([{ op: 'unknown_op' }])).toThrow('unsupported op')
    expect(() => parseMemoryApplyOps([{ op: 'add_lesson', title: 'Only title' }])).toThrow('"rule" is required')
  })

  it('hides memory_* tools when pipelines feature is turned off', async () => {
    const { listTools, callTool } = setupServer({ ...ALL_FEATURES_ON, pipelines: false })
    const tools = await listTools()
    expect(tools.filter((t) => t.startsWith('memory_'))).toEqual([])
    expect(await callTool('memory_list')).toEqual({ text: 'Pipelines are turned off in Settings.', isError: true })
    expect(await callTool('memory_proposals')).toEqual({ text: 'Pipelines are turned off in Settings.', isError: true })
    expect(await callTool('memory_apply', { ops: [] })).toEqual({ text: 'Pipelines are turned off in Settings.', isError: true })
  })
})
