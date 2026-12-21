import type { ToolDefinition, ToolResult } from './protocol'
import type { LessonLinkedFileInput, LessonViewEntry, MemoryApplyOp } from '../../../shared/pipelineMemory'
import type { MemoryService } from '../memory/memoryService'
import { LessonsConflictError } from '../memory/memoryStore'

/**
 * Strategist MCP tools for project lessons and pipeline memory
 * (docs/pipeline-lessons-and-hardening-spec.md §2.4).
 *
 * Results are compact JSON so everything returned stays small in the Strategist's context.
 */

export interface MemoryToolEnvironment {
  memory?: MemoryService
}

const OBJECT = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> =>
  ({ type: 'object', properties, required, additionalProperties: false })

const LINKED_FILES_SCHEMA = {
  type: 'array',
  description: 'Files tracked by SHA-256 for staleness detection: project-relative path strings or { repo?, path } objects. Pass an empty array to clear.',
  items: {
    oneOf: [
      { type: 'string' },
      {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
        properties: {
          repo: { type: 'string', description: 'Optional repo id from aide/config.json (omitted or "root" for project root).' },
          path: { type: 'string', description: 'Repo-relative or project-relative path with forward slashes.' }
        }
      }
    ]
  }
}

const APPLY_OPS_SCHEMA = {
  type: 'array',
  description: 'Operations applied in order, all or nothing.',
  items: {
    type: 'object',
    required: ['op'],
    additionalProperties: false,
    properties: {
      op: {
        type: 'string',
        enum: [
          'approve_candidate',
          'dismiss_candidate',
          'dismiss_note',
          'add_lesson',
          'update_lesson',
          'delete_lesson',
          'revalidate_lesson'
        ]
      },
      candidateId: { type: 'string', description: 'approve_candidate, dismiss_candidate: id of the pending Curator candidate.' },
      noteId: { type: 'string', description: 'dismiss_note: id of the open pipeline health note.' },
      id: { type: 'string', description: 'add_lesson (optional), update_lesson, delete_lesson, revalidate_lesson: lesson id.' },
      lessonId: { type: 'string', description: 'approve_candidate (optional): custom id for the promoted lesson (defaults to a slug of the title).' },
      title: { type: 'string', description: 'add_lesson, update_lesson, approve_candidate (optional override): short descriptive title.' },
      rule: { type: 'string', description: 'add_lesson, update_lesson, approve_candidate (optional override): actionable project rule.' },
      machines: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional machine id filter (empty array clears in update_lesson or approve_candidate).'
      },
      steps: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional step id filter (empty array clears in update_lesson or approve_candidate).'
      },
      linkedFiles: LINKED_FILES_SCHEMA
    }
  }
}

function ok(value: unknown): ToolResult {
  return { text: JSON.stringify(value) }
}

function fail(err: unknown): ToolResult {
  return { text: err instanceof Error ? err.message : String(err), isError: true }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readOptionalString(obj: Record<string, unknown>, key: string, prefix: string): string | undefined {
  if (obj[key] === undefined) return undefined
  if (typeof obj[key] !== 'string') throw new Error(`${prefix}: "${key}" must be a string.`)
  return obj[key] as string
}

function readRequiredString(obj: Record<string, unknown>, key: string, prefix: string): string {
  const val = readOptionalString(obj, key, prefix)
  if (!val || !val.trim()) throw new Error(`${prefix}: "${key}" is required.`)
  return val
}

function readOptionalStringArray(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  allowNull: boolean
): string[] | null | undefined {
  const raw = obj[key]
  if (raw === undefined) return undefined
  if (raw === null) {
    if (allowNull) return null
    throw new Error(`${prefix}: "${key}" must be an array of strings.`)
  }
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) {
    throw new Error(`${prefix}: "${key}" must be an array of strings.`)
  }
  return raw as string[]
}

function readOptionalLinkedFiles(
  obj: Record<string, unknown>,
  prefix: string,
  allowNull: boolean
): LessonLinkedFileInput[] | null | undefined {
  const raw = obj.linkedFiles
  if (raw === undefined) return undefined
  if (raw === null) {
    if (allowNull) return null
    throw new Error(`${prefix}: "linkedFiles" must be an array.`)
  }
  if (!Array.isArray(raw)) throw new Error(`${prefix}: "linkedFiles" must be an array.`)
  const out: LessonLinkedFileInput[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push(item)
    } else if (isPlainObject(item) && typeof item.path === 'string') {
      if (item.repo !== undefined && typeof item.repo !== 'string') {
        throw new Error(`${prefix}: "linkedFiles" entry "repo" must be a string.`)
      }
      out.push({ ...(item.repo !== undefined ? { repo: item.repo as string } : {}), path: item.path })
    } else {
      throw new Error(`${prefix}: "linkedFiles" entries must be path strings or { repo?, path } objects.`)
    }
  }
  return out
}

export function parseMemoryApplyOps(raw: unknown): MemoryApplyOp[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('"ops" must be a non-empty array.')
  }
  return raw.map((item, idx): MemoryApplyOp => {
    const prefix = `ops[${idx}]`
    if (!isPlainObject(item) || typeof item.op !== 'string') {
      throw new Error(`${prefix}: must be an object with an "op" string.`)
    }
    const opPrefix = `${prefix} (${item.op})`
    switch (item.op) {
      case 'approve_candidate': {
        const candidateId = readRequiredString(item, 'candidateId', opPrefix)
        const lessonId = readOptionalString(item, 'lessonId', opPrefix) ?? readOptionalString(item, 'id', opPrefix)
        const title = readOptionalString(item, 'title', opPrefix)
        const rule = readOptionalString(item, 'rule', opPrefix)
        const machines = readOptionalStringArray(item, 'machines', opPrefix, true)
        const steps = readOptionalStringArray(item, 'steps', opPrefix, true)
        const linkedFiles = readOptionalLinkedFiles(item, opPrefix, true)
        return {
          op: 'approve_candidate',
          candidateId,
          ...(lessonId !== undefined ? { lessonId } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(rule !== undefined ? { rule } : {}),
          ...(machines !== undefined ? { machines } : {}),
          ...(steps !== undefined ? { steps } : {}),
          ...(linkedFiles !== undefined ? { linkedFiles } : {})
        }
      }
      case 'dismiss_candidate': {
        const candidateId = readOptionalString(item, 'candidateId', opPrefix) ?? readOptionalString(item, 'id', opPrefix)
        if (!candidateId || !candidateId.trim()) throw new Error(`${opPrefix}: "candidateId" is required.`)
        return { op: 'dismiss_candidate', candidateId }
      }
      case 'dismiss_note': {
        const noteId = readOptionalString(item, 'noteId', opPrefix) ?? readOptionalString(item, 'id', opPrefix)
        if (!noteId || !noteId.trim()) throw new Error(`${opPrefix}: "noteId" is required.`)
        return { op: 'dismiss_note', noteId }
      }
      case 'add_lesson': {
        const id = readOptionalString(item, 'id', opPrefix)
        const title = readRequiredString(item, 'title', opPrefix)
        const rule = readRequiredString(item, 'rule', opPrefix)
        const machines = readOptionalStringArray(item, 'machines', opPrefix, false) ?? undefined
        const steps = readOptionalStringArray(item, 'steps', opPrefix, false) ?? undefined
        const linkedFiles = readOptionalLinkedFiles(item, opPrefix, false) ?? undefined
        return {
          op: 'add_lesson',
          ...(id !== undefined ? { id } : {}),
          title,
          rule,
          ...(machines !== undefined ? { machines } : {}),
          ...(steps !== undefined ? { steps } : {}),
          ...(linkedFiles !== undefined ? { linkedFiles } : {})
        }
      }
      case 'update_lesson': {
        const id = readRequiredString(item, 'id', opPrefix)
        const title = readOptionalString(item, 'title', opPrefix)
        const rule = readOptionalString(item, 'rule', opPrefix)
        const machines = readOptionalStringArray(item, 'machines', opPrefix, true)
        const steps = readOptionalStringArray(item, 'steps', opPrefix, true)
        const linkedFiles = readOptionalLinkedFiles(item, opPrefix, true)
        return {
          op: 'update_lesson',
          id,
          ...(title !== undefined ? { title } : {}),
          ...(rule !== undefined ? { rule } : {}),
          ...(machines !== undefined ? { machines } : {}),
          ...(steps !== undefined ? { steps } : {}),
          ...(linkedFiles !== undefined ? { linkedFiles } : {})
        }
      }
      case 'delete_lesson': {
        const id = readRequiredString(item, 'id', opPrefix)
        return { op: 'delete_lesson', id }
      }
      case 'revalidate_lesson': {
        const id = readRequiredString(item, 'id', opPrefix)
        return { op: 'revalidate_lesson', id }
      }
      default:
        throw new Error(`${prefix}: unsupported op "${item.op}".`)
    }
  })
}

const DEFAULT_PROPOSALS_LIMIT = 50
const MIN_PROPOSALS_LIMIT = 1
const MAX_PROPOSALS_LIMIT = 200

function stripLessonMeta(entry: LessonViewEntry): Record<string, unknown> {
  const linkedFiles = entry.lesson.linkedFiles?.map((lf) => ({
    ...(lf.repo !== undefined ? { repo: lf.repo } : {}),
    path: lf.path
  }))
  const lesson = linkedFiles
    ? { ...entry.lesson, linkedFiles }
    : entry.lesson
  const validation = {
    status: entry.validation.status,
    ...(entry.validation.reason !== undefined ? { reason: entry.validation.reason } : {})
  }
  return {
    lesson,
    validation,
    ...(entry.usage ? { usage: entry.usage } : {})
  }
}

interface CursorPage<T> {
  items: T[]
  total: number
  hasMore: boolean
  nextCursor: string | null
}

function pageByIdCursor<T extends { id: string }>(
  allItems: T[],
  matches: (item: T) => boolean,
  afterId: string | undefined,
  limit: number
): CursorPage<T> {
  let total = 0
  for (const item of allItems) {
    if (matches(item)) total++
  }

  let afterCursor: T[]
  if (afterId !== undefined) {
    const idx = allItems.findIndex((item) => item.id === afterId)
    afterCursor = idx >= 0 ? allItems.slice(idx + 1) : []
  } else {
    afterCursor = allItems
  }

  const matching = afterCursor.filter(matches)
  const items = matching.slice(0, limit)
  const hasMore = matching.length > limit
  const nextCursor = hasMore ? items[items.length - 1].id : null
  return { items, total, hasMore, nextCursor }
}

export function buildMemoryTools(env: () => MemoryToolEnvironment): ToolDefinition[] {
  const memory = (): MemoryService => {
    const service = env().memory
    if (!service) throw new Error('Pipeline memory is not available in this AIDE instance.')
    return service
  }
  const guarded = (body: ToolDefinition['handler']): ToolDefinition['handler'] => async (args, context) => {
    try { return await body(args, context) } catch (err) { return fail(err) }
  }

  return [
    {
      name: 'memory_list',
      description: 'List approved project lessons in aide/memory/lessons.json along with local staleness validation status (ok / needs_review) and local usage stats.',
      inputSchema: OBJECT({
        status: {
          type: 'string',
          enum: ['all', 'ok', 'needs_review'],
          description: 'Filter lessons by validation status (default: all).'
        },
        machineId: {
          type: 'string',
          description: 'Optional machine id: return only lessons that apply to this machine.'
        },
        includeMeta: {
          type: 'boolean',
          description: 'Include full metadata (linkedFiles sha256 digests and validation checkedAt/issues). Default: false.'
        }
      }),
      handler: guarded(async (args, { projectPath }) => {
        const statusFilter = args.status === undefined ? 'all' : args.status
        if (statusFilter !== 'all' && statusFilter !== 'ok' && statusFilter !== 'needs_review') {
          return fail('"status" must be "all", "ok", or "needs_review".')
        }
        if (args.includeMeta !== undefined && typeof args.includeMeta !== 'boolean') {
          return fail('"includeMeta" must be a boolean.')
        }
        const includeMeta = args.includeMeta === true
        const machineId = typeof args.machineId === 'string' && args.machineId.trim() ? args.machineId.trim() : undefined
        const result = await memory().listLessons(projectPath)
        const filtered = result.lessons.filter((entry) => {
          if (statusFilter !== 'all' && entry.validation.status !== statusFilter) return false
          if (machineId && entry.lesson.machines?.length && !entry.lesson.machines.includes(machineId)) return false
          return true
        })
        const lessons = includeMeta ? filtered : filtered.map(stripLessonMeta)
        return ok({ revision: result.revision, lessons })
      })
    },
    {
      name: 'memory_proposals',
      description: 'List pending Curator lesson candidates and open pipeline health notes from per-user local memory (.aide/users/<user>/memory/) with stable ID cursor pagination.',
      inputSchema: OBJECT({
        includeResolved: {
          type: 'boolean',
          description: 'Include already approved/dismissed candidates and dismissed notes (default: false).'
        },
        limit: {
          type: 'integer',
          minimum: MIN_PROPOSALS_LIMIT,
          maximum: MAX_PROPOSALS_LIMIT,
          description: `Maximum items to return per collection (integer ${MIN_PROPOSALS_LIMIT}..${MAX_PROPOSALS_LIMIT}, default: ${DEFAULT_PROPOSALS_LIMIT}).`
        },
        afterCandidateId: {
          type: 'string',
          description: 'Stable cursor from nextCandidateCursor to resume listing candidates after that id.'
        },
        afterNoteId: {
          type: 'string',
          description: 'Stable cursor from nextNoteCursor to resume listing notes after that id.'
        }
      }),
      handler: guarded(async (args, { projectPath }) => {
        if (args.includeResolved !== undefined && typeof args.includeResolved !== 'boolean') {
          return fail('"includeResolved" must be a boolean.')
        }
        let limit = DEFAULT_PROPOSALS_LIMIT
        if (args.limit !== undefined) {
          if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < MIN_PROPOSALS_LIMIT || args.limit > MAX_PROPOSALS_LIMIT) {
            return fail(`"limit" must be an integer between ${MIN_PROPOSALS_LIMIT} and ${MAX_PROPOSALS_LIMIT}.`)
          }
          limit = args.limit
        }
        if (args.afterCandidateId !== undefined && (typeof args.afterCandidateId !== 'string' || !args.afterCandidateId.trim())) {
          return fail('"afterCandidateId" must be a non-empty string.')
        }
        if (args.afterNoteId !== undefined && (typeof args.afterNoteId !== 'string' || !args.afterNoteId.trim())) {
          return fail('"afterNoteId" must be a non-empty string.')
        }
        const includeResolved = args.includeResolved === true
        const afterCandidateId = typeof args.afterCandidateId === 'string' ? args.afterCandidateId.trim() : undefined
        const afterNoteId = typeof args.afterNoteId === 'string' ? args.afterNoteId.trim() : undefined

        // Read the full lists so cursors remain valid even if the cursor item was dismissed/approved.
        const all = await memory().listProposals(projectPath, { includeResolved: true })
        const candPage = pageByIdCursor(
          all.candidates,
          (c) => includeResolved || c.status === 'pending',
          afterCandidateId,
          limit
        )
        const notePage = pageByIdCursor(
          all.notes,
          (n) => includeResolved || n.status === 'open',
          afterNoteId,
          limit
        )
        return ok({
          candidates: candPage.items,
          notes: notePage.items,
          totalCandidates: candPage.total,
          totalNotes: notePage.total,
          hasMoreCandidates: candPage.hasMore,
          hasMoreNotes: notePage.hasMore,
          nextCandidateCursor: candPage.nextCursor,
          nextNoteCursor: notePage.nextCursor
        })
      })
    },
    {
      name: 'memory_apply',
      description: 'Apply an atomic batch of operations to aide/memory/lessons.json and local Curator proposals: approve_candidate, dismiss_candidate, dismiss_note, add_lesson, update_lesson, delete_lesson, and revalidate_lesson. Validated all-or-nothing while preserving concurrent Curator appends.',
      inputSchema: OBJECT({
        baseRevision: {
          type: 'number',
          description: 'Optional optimistic-concurrency revision from memory_list; refused if aide/memory/lessons.json changed since.'
        },
        ops: APPLY_OPS_SCHEMA
      }, ['ops']),
      handler: guarded(async (args, { projectPath }) => {
        const ops = parseMemoryApplyOps(args.ops)
        let baseRevision: number | undefined
        if (args.baseRevision !== undefined) {
          if (typeof args.baseRevision !== 'number' || !Number.isInteger(args.baseRevision) || args.baseRevision < 0) {
            return fail('"baseRevision" must be a non-negative integer.')
          }
          baseRevision = args.baseRevision
        }
        try {
          const result = await memory().apply(projectPath, ops, { baseRevision, actor: 'strategist' })
          return ok(result)
        } catch (err) {
          if (err instanceof LessonsConflictError && (err.expectedRevision !== undefined || err.actualRevision !== undefined)) {
            return {
              text: JSON.stringify({
                error: err.message,
                code: 'revision_conflict',
                ...(err.expectedRevision !== undefined ? { expectedRevision: err.expectedRevision } : {}),
                ...(err.actualRevision !== undefined ? { currentRevision: err.actualRevision } : {})
              }),
              isError: true
            }
          }
          throw err
        }
      })
    }
  ]
}
