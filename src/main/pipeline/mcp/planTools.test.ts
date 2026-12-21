import { describe, expect, it } from 'vitest'
import { buildPlanTools } from './planTools'

interface SchemaObj {
  type?: string
  properties?: Record<string, SchemaObj>
  required?: string[]
  additionalProperties?: boolean
  minimum?: number
  items?: SchemaObj
}

function getToolSchema(name: string): SchemaObj {
  const tools = buildPlanTools(() => ({
    waitAfter: async () => '',
    lastEvent: () => 0
  }))
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`Tool "${name}" not found`)
  return tool.inputSchema as SchemaObj
}

describe('plan MCP tool schemas', () => {
  it('exposes optional persistent, maxTurns, and idleTtlMin on plan_create orchestrator schema', () => {
    const schema = getToolSchema('plan_create')
    const orch = schema.properties?.orchestrator
    expect(orch).toBeDefined()
    expect(orch?.additionalProperties).toBe(false)
    expect(orch?.required).toEqual(['cli', 'prompt'])
    expect(orch?.properties?.persistent).toMatchObject({ type: 'boolean' })
    expect(orch?.properties?.maxTurns).toMatchObject({ type: 'integer', minimum: 1 })
    expect(orch?.properties?.idleTtlMin).toMatchObject({ type: 'integer', minimum: 1 })
  })

  it('exposes optional persistent, maxTurns, and idleTtlMin on plan_edit set.orchestrator schema', () => {
    const schema = getToolSchema('plan_edit')
    const orch = schema.properties?.ops?.items?.properties?.orchestrator
    expect(orch).toBeDefined()
    expect(orch?.additionalProperties).toBe(false)
    expect(orch?.required).toEqual(['cli', 'prompt'])
    expect(orch?.properties?.persistent).toMatchObject({ type: 'boolean' })
    expect(orch?.properties?.maxTurns).toMatchObject({ type: 'integer', minimum: 1 })
    expect(orch?.properties?.idleTtlMin).toMatchObject({ type: 'integer', minimum: 1 })
  })

  it('exposes optional milestone boolean on plan_create and plan_edit task schemas', () => {
    const createSchema = getToolSchema('plan_create')
    const createTask = createSchema.properties?.tasks?.items
    expect(createTask?.properties?.milestone).toMatchObject({ type: 'boolean' })
    expect(createTask?.required).toEqual(['id', 'title'])

    const editSchema = getToolSchema('plan_edit')
    const opProps = editSchema.properties?.ops?.items?.properties
    expect(opProps?.task?.properties?.milestone).toMatchObject({ type: 'boolean' })
    expect(opProps?.into?.items?.properties?.milestone).toMatchObject({ type: 'boolean' })
  })
})
