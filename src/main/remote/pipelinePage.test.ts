import { describe, expect, it } from 'vitest'
import { formatDecisionShiftMeta, formatPlanProgress, planProgressPercent, SHIFT_RESET_LABELS } from '../../shared/plan'
import { makePipelineHtml } from './pipelinePage'

function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
}

/** Extract and evaluate the page's shift helper functions from the inline script. */
function extractShiftHelpers(script: string): {
  formatShiftMeta: (item: Record<string, unknown> | null) => string
  visitShiftMeta: (state: { planView: unknown; openVisit: unknown; record: Record<string, unknown> | null }) => string
} {
  const labelsMatch = script.match(/var SHIFT_RESET_LABELS = (\{[\s\S]*?\})\r?\n/)
  const fmtMatch = script.match(/function formatShiftMeta\(item\) \{[\s\S]*?\n    \}/)
  const findMatch = script.match(/function findDecisionItem\(runId, decisionNumber\) \{[\s\S]*?\n    \}/)
  const visitMatch = script.match(/function visitShiftMeta\(record\) \{[\s\S]*?\n    \}/)
  if (!labelsMatch || !fmtMatch || !findMatch || !visitMatch) throw new Error('Could not locate shift helpers in pipelinePage script')
  const factory = new Function(
    'state',
    `var planView = state.planView;\nvar openVisit = state.openVisit;\nvar SHIFT_RESET_LABELS = ${labelsMatch[1]};\n${fmtMatch[0]}\n${findMatch[0]}\n${visitMatch[0]}\nreturn { formatShiftMeta: formatShiftMeta, visitShiftMeta: visitShiftMeta };`
  ) as (state: { planView: unknown; openVisit: unknown }) => {
    formatShiftMeta: (item: Record<string, unknown> | null) => string
    visitShiftMeta: (record: Record<string, unknown> | null) => string
  }
  return {
    formatShiftMeta: (item) => factory({ planView: null, openVisit: null }).formatShiftMeta(item),
    visitShiftMeta: ({ planView, openVisit, record }) => factory({ planView, openVisit }).visitShiftMeta(record)
  }
}

/** Extract and evaluate the page's plan progress helpers from the inline script. */
function extractProgressHelpers(script: string): {
  formatPlanProgress: (done: number, total: number, milestones?: number) => string
  planProgressPercent: (done: number, total: number, milestones?: number) => number
} {
  const fmtMatch = script.match(/function formatPlanProgress\(done, total, milestones\) \{[\s\S]*?\n    \}/)
  const pctMatch = script.match(/function planProgressPercent\(done, total, milestones\) \{[\s\S]*?\n    \}/)
  if (!fmtMatch || !pctMatch) throw new Error('Could not locate progress helpers in pipelinePage script')
  return new Function(
    `${fmtMatch[0]}\n${pctMatch[0]}\nreturn { formatPlanProgress: formatPlanProgress, planProgressPercent: planProgressPercent };`
  )() as {
    formatPlanProgress: (done: number, total: number, milestones?: number) => string
    planProgressPercent: (done: number, total: number, milestones?: number) => number
  }
}

describe('makePipelineHtml', () => {
  it('produces a page whose script compiles, with the project embedded safely', () => {
    const html = makePipelineHtml(4100, 'E:/Projects/</script><b>x', 'Mech "3"')
    const scripts = inlineScripts(html)
    expect(scripts).toHaveLength(1)
    expect(() => new Function(scripts[0])).not.toThrow()
    expect(html).not.toContain('</script><b>x')
    expect(scripts[0]).toContain('var port = 4100')
  })

  it('formats persistent shift metadata in English in lockstep with shared helper and leaves stateless calls empty', () => {
    const html = makePipelineHtml(4100, 'proj', 'Project')
    const script = inlineScripts(html)[0]
    const { formatShiftMeta } = extractShiftHelpers(script)

    expect(formatShiftMeta(null)).toBe('')
    expect(formatShiftMeta({})).toBe('')
    expect(formatShiftMeta({ shiftId: 1, turn: 1, resumed: false })).toBe('shift #1 · turn 1')
    expect(formatShiftMeta({ shiftId: 2, turn: 3, resumed: true })).toBe('shift #2 · turn 3 (resumed)')
    for (const reason of Object.keys(SHIFT_RESET_LABELS)) {
      const sample = { shiftId: 2, turn: 1, resumed: false, resetReason: reason }
      expect(formatShiftMeta(sample)).toBe(formatDecisionShiftMeta(sample))
    }
    expect(formatShiftMeta({ shiftId: 4, turn: 1, resumed: false, resetReason: 'custom_reason' }))
      .toBe('shift #4 · turn 1 (reset: custom reason)')
  })

  it('resolves decision header shift metadata from direct record, task history, or live active shift', () => {
    const html = makePipelineHtml(4100, 'proj', 'Project')
    const script = inlineScripts(html)[0]
    const { visitShiftMeta } = extractShiftHelpers(script)
    const planView = {
      active: {
        id: 'demo',
        deciding: 3,
        shift: { shiftId: 2, turns: 2, maxTurns: 12, resumed: true },
        tasks: [
          {
            id: 't1',
            history: [
              { kind: 'decision', decision: 1, shiftId: 1, turn: 1, resumed: false },
              { kind: 'decision', decision: 2, shiftId: 2, turn: 1, resumed: false, resetReason: 'plan_revision_changed' }
            ]
          }
        ]
      }
    }

    expect(visitShiftMeta({
      planView,
      openVisit: { runId: 'plan:demo', node: 'orchestrator', visit: 2, past: {} },
      record: { outcome: 'next' }
    })).toBe('shift #2 · turn 1 (reset: plan revision changed)')

    expect(visitShiftMeta({
      planView,
      openVisit: { runId: 'plan:demo', node: 'orchestrator', visit: 3, past: {} },
      record: { outcome: null }
    })).toBe('shift #2 · turn 2 (resumed)')

    expect(visitShiftMeta({
      planView: { active: { id: 'demo', deciding: null, tasks: [{ id: 't1', history: [{ kind: 'decision', decision: 1 }] }] } },
      openVisit: { runId: 'plan:demo', node: 'orchestrator', visit: 1, past: {} },
      record: { outcome: 'next' }
    })).toBe('')
  })

  it('renders persistent header status and keeps numbered Orchestrator calls inspectable', () => {
    const html = makePipelineHtml(4100, 'proj', 'Project')
    const script = inlineScripts(html)[0]
    expect(script).toContain("planMeta += ' · persistent'")
    expect(script).toContain("planMeta += ' · shift #' + active.shift.shiftId + ' · ' + active.shift.turns + '/' + active.shift.maxTurns + ' turns'")
    expect(script).toContain("'Orchestrator · call ' + openVisit.visit")
    expect(script).toContain('var shiftMeta = visitShiftMeta(record)')
  })

  it('formats plan progress and caps progress bar at 99% when milestones remain in lockstep with shared helpers', () => {
    const html = makePipelineHtml(4100, 'proj', 'Project')
    const script = inlineScripts(html)[0]
    const helpers = extractProgressHelpers(script)

    const cases = [
      { done: 0, total: 0, milestones: 0 },
      { done: 1, total: 3, milestones: 0 },
      { done: 199, total: 199, milestones: 0 },
      { done: 0, total: 0, milestones: 1 },
      { done: 1, total: 2, milestones: 1 },
      { done: 2, total: 2, milestones: 2 },
      { done: 199, total: 199, milestones: 1 },
      { done: 500, total: 500, milestones: 1 }
    ]
    for (const c of cases) {
      expect(helpers.formatPlanProgress(c.done, c.total, c.milestones)).toBe(formatPlanProgress(c))
      expect(helpers.planProgressPercent(c.done, c.total, c.milestones)).toBe(planProgressPercent(c))
    }
    expect(helpers.planProgressPercent(199, 199, 1)).toBe(99)
    expect(helpers.planProgressPercent(199, 199, 0)).toBe(100)
    expect(helpers.formatPlanProgress(1, 2, undefined)).toBe('1/2')
    expect(helpers.planProgressPercent(1, 2, undefined)).toBe(50)
  })

  it('renders milestone attention title, pending milestone icon/color, badge, and expanded hint', () => {
    const html = makePipelineHtml(4100, 'proj', 'Project')
    const script = inlineScripts(html)[0]
    expect(script).toContain("milestone: 'Milestone ready to expand'")
    expect(script).toContain("isMilestone && task.status === 'pending' ? '◇'")
    expect(script).toContain("isMilestone && task.status === 'pending' ? '#9cdcfe'")
    expect(script).toContain("el('span', 'task-badge', 'milestone')")
    expect(script).toContain('Milestone: unexpanded slice — expand with plan_edit (split) when ready.')
    expect(script).toContain('formatPlanProgress(p.done, p.total, p.milestones)')
    expect(script).toContain('formatPlanProgress(active.done, active.total, active.milestones)')
    expect(script).toContain('planProgressPercent(active.done, active.total, active.milestones)')
  })

  it('removes the plan Approve button and allows Activate/Run on both approved and legacy draft plans', () => {
    const html = makePipelineHtml(4100, 'proj', 'Project')
    const script = inlineScripts(html)[0]
    expect(script).not.toContain("planControl('approve'")
    expect(script).toContain("if (p.state === 'approved' || p.state === 'draft')")
    expect(script).toContain("planControl('activate', { planId: p.id })")
    expect(script).toContain("if (active.status === 'idle' && (active.state === 'approved' || active.state === 'draft'))")
  })

  it('renders amber warn triangle/chips and distinguishes step/gate escalations from failure escalations', () => {
    const html = makePipelineHtml(4100, 'proj', 'Project')
    const script = inlineScripts(html)[0]
    expect(html).toContain('.chip.warn { color: #f0c674; }')
    expect(html).toContain('.esc-card.warn')
    expect(html).toContain('.row.leaf.waiting.warn { border-left-color: #f0c674; }')
    expect(script).toContain("warn: '⚠'")
    expect(script).toContain("warn: '#f0c674'")
    expect(script).toContain("function isWarnEscalation(kind) { return kind === 'step' || kind === 'gate' }")
    expect(script).toContain("v.outcome === 'warn' ? ' warn'")
  })
})
