import { describe, expect, it } from 'vitest'
import { compactReport } from './reportView'
import type { RunReport } from './runner'

function makeReport(overrides: Partial<RunReport & { reason?: string | null; note?: string }> = {}): RunReport & { reason?: string | null; note?: string } {
  return {
    runId: 'run-1',
    machine: { id: 'code-feature', name: 'Code feature' },
    params: { secret: 'should-not-leak' },
    result: 'success',
    startedAt: '2026-12-21T10:00:00.000Z',
    finishedAt: '2026-12-21T10:12:30.000Z',
    startCommit: null,
    costUsd: 0.4256,
    commits: [],
    visits: [{ node: 'implement', visit: 1, outcome: 'pass', durationMs: 1000, costUsd: 0.4256, error: null }],
    loops: { build: 1 },
    summaries: [{ node: 'implement', visit: 1, summary: 'Implemented feature.' }],
    nonBlockingFindings: [],
    checks: [{ node: 'checks', command: 'npm test', passed: true, runs: 1 }],
    pipelineIssues: [],
    amendments: [],
    escalations: [],
    ...overrides
  }
}

describe('compactReport', () => {
  it('computes rounded durationMin for valid timestamps', () => {
    const compact = compactReport(makeReport())
    expect(compact.durationMin).toBe(12.5)
    expect(compact.costUsd).toBe(0.426)
    expect(compact.visits).toEqual({ implement: 1 })
    expect(compact.checks).toEqual([{ step: 'checks', command: 'npm test', result: 'passed', runs: 1 }])
  })

  it('guards durationMin against missing, unparseable, or reversed timestamps', () => {
    const cases: Array<Partial<RunReport>> = [
      { startedAt: '', finishedAt: '2026-12-21T10:12:30.000Z' },
      { startedAt: '2026-12-21T10:00:00.000Z', finishedAt: '' },
      { startedAt: 'not-a-date', finishedAt: '2026-12-21T10:12:30.000Z' },
      { startedAt: '2026-12-21T10:00:00.000Z', finishedAt: 'invalid' },
      { startedAt: undefined as unknown as string, finishedAt: undefined as unknown as string },
      { startedAt: '2026-12-21T10:20:00.000Z', finishedAt: '2026-12-21T10:10:00.000Z' }
    ]
    for (const overrides of cases) {
      const compact = compactReport(makeReport(overrides))
      expect(compact.durationMin).toBe(0)
      expect(Number.isNaN(compact.durationMin)).toBe(false)
      expect(JSON.parse(JSON.stringify(compact)).durationMin).toBe(0)
    }
  })

  it('keeps up to 20 pipelineIssues unchanged and appends an omitted-count entry beyond 20', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({ step: `step-${i + 1}`, visit: 1, issue: `Issue ${i + 1}` }))
    const exact = compactReport(makeReport({ pipelineIssues: twenty }))
    expect(exact.pipelineIssues).toHaveLength(20)
    expect(exact.pipelineIssues[19]).toEqual({ step: 'step-20', issue: 'Issue 20' })

    const twentyFour = Array.from({ length: 24 }, (_, i) => ({ step: `step-${i + 1}`, visit: 1, issue: `Issue ${i + 1}` }))
    const overflow = compactReport(makeReport({ pipelineIssues: twentyFour }))
    expect(overflow.pipelineIssues).toHaveLength(21)
    expect(overflow.pipelineIssues[0]).toEqual({ step: 'step-1', issue: 'Issue 1' })
    expect(overflow.pipelineIssues[19]).toEqual({ step: 'step-20', issue: 'Issue 20' })
    expect(overflow.pipelineIssues[20]).toEqual({
      step: '...',
      issue: '… and 4 more (pipeline_report detail: true)'
    })
  })
})
