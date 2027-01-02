import { describe, expect, it } from 'vitest'
import { ENGINE_VERSION } from '../engine/compat'
import type { Escalation, MachineDefinition, NodeVisit } from '../engine/types'
import {
  analyzeScopeDrift,
  buildLoopIterations,
  computeLimitSignals,
  ESCALATION_TEXT_CHARS,
  extractScopePatterns,
  formatLoopHistorySection,
  formatScopeSection,
  formatSignalsSection,
  LOOP_HISTORY_CHARS,
  normalizeRelativePath
} from './limitContext'

const MULTI_REVIEW_MACHINE: MachineDefinition = {
  id: 'multi-review',
  name: 'Multi Review',
  description: 'Implement, check, and run sequential reviewers',
  engineVersion: ENGINE_VERSION,
  params: { taskSpec: { type: 'string' }, scope: { type: 'string[]', required: false } },
  defaults: { cli: 'claude-code' },
  steps: [
    {
      type: 'loop',
      id: 'build',
      name: 'Implement and review',
      maxIterations: 2,
      steps: [
        { type: 'agent', id: 'implement', role: 'roles/implementer.md', summary: 'Implements', output: 'implementerReport' },
        { type: 'check', id: 'checks', command: 'npm test', summary: 'Checks' },
        { type: 'agent', id: 'review_neon', role: 'roles/review.md', summary: 'Neon review', output: 'reviewVerdict', repeatIf: "outputs.review_neon.verdict != 'accept'" },
        { type: 'agent', id: 'review_carbon', role: 'roles/review.md', summary: 'Carbon review', output: 'reviewVerdict', repeatIf: "outputs.review_carbon.verdict != 'accept'" },
        { type: 'agent', id: 'review_astra', role: 'roles/review.md', summary: 'Astra review', output: 'reviewVerdict', repeatIf: "outputs.review_astra.verdict != 'accept'" },
        { type: 'agent', id: 'review_opus', role: 'roles/review.md', summary: 'Opus review', output: 'reviewVerdict', repeatIf: "outputs.review_opus.verdict != 'accept'" }
      ]
    },
    {
      type: 'commit',
      id: 'commit',
      review: 'algorithmic',
      prep: { type: 'agent', id: 'commitPrep', role: 'roles/prep.md', summary: 'Prepares commit', output: 'commitPrep' }
    }
  ]
} as unknown as MachineDefinition

function visit(
  node: string,
  visitNum: number,
  outcome: NodeVisit['outcome'],
  at: string,
  error: string | null = null
): NodeVisit {
  return { node, visit: visitNum, outcome, startedAt: at, finishedAt: at, sessionId: null, costUsd: 0.01, error }
}

describe('buildLoopIterations', () => {
  it('reconstructs ordered passes with reviewer blocking[], check failures, summaries, and answered escalations clipped to 800 chars', () => {
    const history: NodeVisit[] = [
      // Interrupted visit should be ignored without creating a phantom pass.
      visit('implement', 1, 'interrupted', '2026-01-01T00:00:05Z'),
      // Pass 1: fails at checks
      visit('implement', 1, 'ok', '2026-01-01T00:01:00Z'),
      visit('checks', 1, 'fail', '2026-01-01T00:02:00Z'),
      // Pass 2: checks pass, review_neon accepts, review_opus rejects
      visit('implement', 2, 'ok', '2026-01-01T00:03:00Z'),
      visit('checks', 2, 'ok', '2026-01-01T00:04:00Z'),
      visit('review_neon', 1, 'ok', '2026-01-01T00:05:00Z'),
      visit('review_carbon', 1, 'ok', '2026-01-01T00:06:00Z'),
      visit('review_astra', 1, 'ok', '2026-01-01T00:07:00Z'),
      visit('review_opus', 1, 'fail', '2026-01-01T00:08:00Z'),
      // Pass 3: after limit retry escalation, review_opus rejects again
      visit('implement', 3, 'ok', '2026-01-01T00:10:00Z'),
      visit('checks', 3, 'ok', '2026-01-01T00:11:00Z'),
      visit('review_neon', 2, 'ok', '2026-01-01T00:12:00Z'),
      visit('review_carbon', 2, 'ok', '2026-01-01T00:13:00Z'),
      visit('review_astra', 2, 'ok', '2026-01-01T00:14:00Z'),
      visit('review_opus', 2, 'fail', '2026-01-01T00:15:00Z'),
      // Outside-loop visit ignored
      visit('commitPrep', 1, 'ok', '2026-01-01T00:20:00Z')
    ]

    const outputs = new Map<string, unknown>([
      ['implement:1', { status: 'done', summary: 'Initial implementation' }],
      ['checks:1', { exitCode: 1, failures: ['FAIL src/foo.test.ts: expected 1 to be 2'] }],
      ['implement:2', { status: 'done', summary: 'Fixed test assertion' }],
      ['checks:2', { exitCode: 0 }],
      ['review_neon:1', { verdict: 'accept', blocking: [], non_blocking: ['minor naming'], summary: 'Neon LGTM' }],
      ['review_carbon:1', { verdict: 'accept', blocking: [], non_blocking: [], summary: 'Carbon LGTM' }],
      ['review_astra:1', { verdict: 'accept', blocking: [], non_blocking: [], summary: 'Astra LGTM' }],
      ['review_opus:1', { verdict: 'reject', blocking: ['Use helper A instead of B', 'Add boundary check'], non_blocking: [], summary: 'Two blocking issues' }],
      ['implement:3', { status: 'done', summary: 'Switched to helper A and added check' }],
      ['checks:3', { exitCode: 0 }],
      ['review_neon:2', { verdict: 'accept', blocking: [], non_blocking: [], summary: 'Neon LGTM again' }],
      ['review_carbon:2', { verdict: 'accept', blocking: [], non_blocking: [], summary: 'Carbon LGTM again' }],
      ['review_astra:2', { verdict: 'accept', blocking: [], non_blocking: [], summary: 'Astra LGTM again' }],
      ['review_opus:2', { verdict: 'reject', blocking: ['Revert helper A back to B'], non_blocking: [], summary: 'Helper A is worse' }]
    ])

    const longInstruction = 'R'.repeat(ESCALATION_TEXT_CHARS + 120)
    const escalations: Escalation[] = [
      {
        id: 'esc-1',
        node: 'build',
        kind: 'limit',
        to: 'agent',
        message: 'Loop build reached limit',
        source: { step: 'review_opus', visit: 1 },
        raisedAt: '2026-01-01T00:08:30Z',
        answer: { action: 'retry', text: longInstruction, by: 'orchestrator', at: '2026-01-01T00:09:00Z' }
      },
      // Open escalation should not be attached as a prior answered escalation
      {
        id: 'esc-open',
        node: 'build',
        kind: 'limit',
        to: 'agent',
        message: 'Loop build reached limit again',
        source: { step: 'review_opus', visit: 2 },
        raisedAt: '2026-01-01T00:15:30Z',
        answer: null
      },
      // Unrelated block escalation should be excluded
      {
        id: 'esc-commit',
        node: 'commit',
        kind: 'limit',
        to: 'agent',
        message: 'Commit limit',
        raisedAt: '2026-01-01T00:21:00Z',
        answer: { action: 'retry', text: 'stage all', by: 'user', at: '2026-01-01T00:21:30Z' }
      }
    ]

    const result = buildLoopIterations('build', MULTI_REVIEW_MACHINE, history, escalations, (n, v) => outputs.get(`${n}:${v}`))
    expect(result.loopLeafOrder).toEqual(['implement', 'checks', 'review_neon', 'review_carbon', 'review_astra', 'review_opus'])
    expect(result.passes).toHaveLength(3)

    expect(result.passes[0].iteration).toBe(1)
    expect(result.passes[0].visits.map((v) => `${v.node}:${v.visit}`)).toEqual(['implement:1', 'checks:1'])
    expect(result.passes[0].visits[1].failures).toEqual(['FAIL src/foo.test.ts: expected 1 to be 2'])
    expect(result.passes[0].visits[1].exitCode).toBe(1)

    expect(result.passes[1].iteration).toBe(2)
    expect(result.passes[1].visits.find((v) => v.node === 'review_neon')).toMatchObject({
      isReviewer: true,
      verdict: 'accept',
      nonBlockingCount: 1,
      summary: 'Neon LGTM'
    })
    expect(result.passes[1].visits.find((v) => v.node === 'review_opus')).toMatchObject({
      isReviewer: true,
      verdict: 'reject',
      blocking: ['Use helper A instead of B', 'Add boundary check']
    })
    expect(result.passes[1].escalations).toHaveLength(1)
    expect(result.passes[1].escalations[0]).toMatchObject({
      id: 'esc-1',
      kind: 'limit',
      by: 'orchestrator',
      action: 'retry'
    })
    expect(result.passes[1].escalations[0].text).toContain('R'.repeat(ESCALATION_TEXT_CHARS))
    expect(result.passes[1].escalations[0].text).toContain('[truncated]')

    expect(result.passes[2].iteration).toBe(3)
    expect(result.passes[2].escalations).toEqual([])
  })

  it('matches escalations without source by timestamp fallback and supports commit blocks', () => {
    const history: NodeVisit[] = [
      visit('commitPrep', 1, 'ok', '2026-01-01T00:01:00Z'),
      visit('commit', 1, 'fail', '2026-01-01T00:02:00Z'),
      visit('commitPrep', 2, 'ok', '2026-01-01T00:04:00Z'),
      visit('commit', 2, 'fail', '2026-01-01T00:05:00Z')
    ]
    const outputs = new Map<string, unknown>([
      ['commit:1', { issues: ['src/b.ts is unstaged'] }],
      ['commit:2', { issues: ['Commit message is empty'] }]
    ])
    const escalations: Escalation[] = [
      {
        id: 'esc-ts',
        node: 'commit',
        kind: 'engine',
        to: 'agent',
        message: 'Transient failure',
        raisedAt: '2026-01-01T00:02:30Z',
        answer: { action: 'retry', text: 'Retry commit prep', by: 'strategist', at: '2026-01-01T00:03:00Z' }
      }
    ]

    const result = buildLoopIterations('commit', MULTI_REVIEW_MACHINE, history, escalations, (n, v) => outputs.get(`${n}:${v}`))
    expect(result.loopLeafOrder).toEqual(['commitPrep', 'commit'])
    expect(result.passes).toHaveLength(2)
    expect(result.passes[0].visits[1].issues).toEqual(['src/b.ts is unstaged'])
    expect(result.passes[0].escalations).toHaveLength(1)
    expect(result.passes[0].escalations[0].text).toBe('Retry commit prep')
    expect(result.passes[1].escalations).toEqual([])
  })

  it('returns empty structure for unknown blockId', () => {
    const result = buildLoopIterations('missing', MULTI_REVIEW_MACHINE, [], [], () => undefined)
    expect(result).toEqual({ blockId: 'missing', loopLeafOrder: [], passes: [] })
  })

  it('skips refunded engine-escalation visits (outcome === null) without splitting passes, duplicating outputs, or skewing signals, and attaches mid-pass escalations to the active pass', () => {
    const history: NodeVisit[] = [
      // Pass 1: neon accepts, opus crashes with refunded engine escalation (outcome: null, visit: 1) then retries (visit: 1) and rejects.
      visit('implement', 1, 'ok', '2026-01-01T00:01:00Z'),
      visit('checks', 1, 'ok', '2026-01-01T00:02:00Z'),
      visit('review_neon', 1, 'ok', '2026-01-01T00:03:00Z'),
      visit('review_opus', 1, null, '2026-01-01T00:04:00Z', 'claude-code failed (timeout)'),
      visit('review_opus', 1, 'fail', '2026-01-01T00:05:00Z'),
      // Pass 2: implement crashes with refunded engine escalation (outcome: null, visit: 2) then retries (visit: 2), neon accepts, opus crashes mid-pass then retries and accepts.
      visit('implement', 2, null, '2026-01-01T00:06:00Z', 'transient crash'),
      visit('implement', 2, 'ok', '2026-01-01T00:07:00Z'),
      visit('checks', 2, 'ok', '2026-01-01T00:08:00Z'),
      visit('review_neon', 2, 'ok', '2026-01-01T00:09:00Z'),
      visit('review_opus', 2, null, '2026-01-01T00:10:00Z', 'network error'),
      visit('review_opus', 2, 'fail', '2026-01-01T00:11:00Z')
    ]
    const readCalls: string[] = []
    const outputs = new Map<string, unknown>([
      ['implement:1', { status: 'done', summary: 'impl 1' }],
      ['review_neon:1', { verdict: 'accept', blocking: [], summary: 'neon 1 ok' }],
      ['review_opus:1', { verdict: 'reject', blocking: ['opus issue 1'], summary: 'opus 1 reject' }],
      ['implement:2', { status: 'done', summary: 'impl 2' }],
      ['review_neon:2', { verdict: 'accept', blocking: [], summary: 'neon 2 ok' }],
      ['review_opus:2', { verdict: 'reject', blocking: ['opus issue 2'], summary: 'opus 2 reject' }]
    ])
    const escalations: Escalation[] = [
      {
        id: 'eng-1',
        node: 'review_opus',
        kind: 'engine',
        to: 'agent',
        message: 'timeout',
        raisedAt: '2026-01-01T00:04:05Z',
        answer: { action: 'retry', text: 'retry opus pass 1', by: 'orchestrator', at: '2026-01-01T00:04:30Z' }
      },
      {
        id: 'eng-2-start',
        node: 'implement',
        kind: 'engine',
        to: 'agent',
        message: 'transient crash',
        raisedAt: '2026-01-01T00:06:05Z',
        answer: { action: 'retry', text: 'retry implement pass 2', by: 'orchestrator', at: '2026-01-01T00:06:30Z' }
      },
      {
        id: 'eng-2-mid',
        node: 'review_opus',
        kind: 'engine',
        to: 'agent',
        message: 'network error',
        raisedAt: '2026-01-01T00:10:05Z',
        answer: { action: 'retry', text: 'retry opus pass 2', by: 'orchestrator', at: '2026-01-01T00:10:30Z' }
      }
    ]

    const { loopLeafOrder, passes } = buildLoopIterations('build', MULTI_REVIEW_MACHINE, history, escalations, (n, v) => {
      readCalls.push(`${n}:${v}`)
      return outputs.get(`${n}:${v}`)
    })

    // Exactly 2 passes (not split into 5 by the 3 outcome === null attempts), and each completed visit read once.
    expect(passes).toHaveLength(2)
    expect(passes[0].visits.map((v) => `${v.node}:${v.visit}`)).toEqual(['implement:1', 'checks:1', 'review_neon:1', 'review_opus:1'])
    expect(passes[1].visits.map((v) => `${v.node}:${v.visit}`)).toEqual(['implement:2', 'checks:2', 'review_neon:2', 'review_opus:2'])
    expect(readCalls.filter((k) => k === 'review_opus:1')).toHaveLength(1)
    expect(readCalls.filter((k) => k === 'review_opus:2')).toHaveLength(1)
    expect(readCalls.filter((k) => k === 'implement:2')).toHaveLength(1)

    // Mid-pass and start-of-pass engine escalations attach to their own passes, not the preceding pass.
    expect(passes[0].escalations.map((e) => e.id)).toEqual(['eng-1'])
    expect(passes[1].escalations.map((e) => e.id)).toEqual(['eng-2-start', 'eng-2-mid'])

    // Signals see exactly 2 consecutive iterations (not inflated to 4).
    const signals = computeLimitSignals({
      blockId: 'build',
      passes,
      loopLeafOrder,
      scopeAnalysis: null,
      orchestratorAnswersUsed: 0,
      maxOrchestratorAnswers: 3
    })
    expect(signals.stagnation).toEqual({ node: 'review_opus', streak: 2 })
    expect(signals.reviewerDivergence).toEqual({ rejector: 'review_opus', acceptors: ['review_neon'], streak: 2 })
  })
})

describe('formatLoopHistorySection', () => {
  it('prioritizes newest iterations when truncating to maxChars and keeps total within bound', () => {
    const history: NodeVisit[] = []
    const outputs = new Map<string, unknown>()
    for (let i = 1; i <= 5; i++) {
      const t1 = `2026-01-01T00:0${i}:00Z`
      const t2 = `2026-01-01T00:0${i}:30Z`
      history.push(visit('implement', i, 'ok', t1), visit('review_opus', i, 'fail', t2))
      outputs.set(`implement:${i}`, { status: 'done', summary: `Impl pass ${i} ${'x'.repeat(200)}` })
      outputs.set(`review_opus:${i}`, {
        verdict: 'reject',
        blocking: [`Blocking issue for pass ${i}: ${'y'.repeat(250)}`],
        non_blocking: [],
        summary: `Reject pass ${i}`
      })
    }

    const { passes } = buildLoopIterations('build', MULTI_REVIEW_MACHINE, history, [], (n, v) => outputs.get(`${n}:${v}`))
    const formatted = formatLoopHistorySection(passes, 1400)

    expect(formatted.length).toBeLessThanOrEqual(1400)
    expect(formatted).toContain('## Loop iteration history')
    expect(formatted).toMatch(/\(Earlier iterations 1\.\.\d+ omitted for space\)/)
    expect(formatted).toContain('### Iteration 5')
    expect(formatted).toContain('Blocking issue for pass 5')
    expect(formatted).not.toContain('### Iteration 1')
  })

  it('strictly bounds output even when the single newest iteration alone exceeds maxChars', () => {
    const history: NodeVisit[] = [
      visit('review_opus', 1, 'fail', '2026-01-01T00:01:00Z'),
      visit('review_opus', 2, 'fail', '2026-01-01T00:02:00Z')
    ]
    const outputs = new Map<string, unknown>([
      ['review_opus:1', { verdict: 'reject', blocking: ['Old finding'], summary: 'Old' }],
      ['review_opus:2', { verdict: 'reject', blocking: ['Newest finding ' + 'Z'.repeat(500)], summary: 'Latest' }]
    ])
    const { passes } = buildLoopIterations('build', MULTI_REVIEW_MACHINE, history, [], (n, v) => outputs.get(`${n}:${v}`))
    const formatted = formatLoopHistorySection(passes, 220)

    expect(formatted.length).toBeLessThanOrEqual(220)
    expect(formatted).toContain('(Earlier iterations 1..1 omitted for space)')
    expect(formatted).toContain('### Iteration 2')
    expect(LOOP_HISTORY_CHARS).toBe(16_000)
  })
})

describe('analyzeScopeDrift & formatScopeSection', () => {
  it('returns null when params.scope is absent or empty', () => {
    expect(analyzeScopeDrift(null, ['src/a.ts'])).toBeNull()
    expect(analyzeScopeDrift({}, ['src/a.ts'])).toBeNull()
    expect(analyzeScopeDrift({ scope: '' }, ['src/a.ts'])).toBeNull()
    expect(analyzeScopeDrift({ scope: ['  ', ''] }, ['src/a.ts'])).toBeNull()
    expect(extractScopePatterns({ scope: '  src/a.ts  ' })).toEqual(['src/a.ts'])
  })

  it('matches exact paths, directory prefixes, *, **, ?, and normalized Windows slashes', () => {
    const analysis = analyzeScopeDrift(
      {
        scope: [
          'src\\dx7\\dx7_device.cpp',
          'src/audio/',
          'docs/specs',
          'src/main/*.ts',
          'src/**/util?.ts',
          '**/README.md'
        ]
      },
      [
        '.\\src\\dx7\\dx7_device.cpp',
        'src/dx7/dx7_device.cpp', // duplicate
        'src/audio/mix.cpp',
        'src/audio/sub/eq.cpp',
        'src/audio', // literal file should NOT match trailing-slash dir pattern `src/audio/`
        'docs/specs', // exact match for `docs/specs`
        'docs/specs/v1.md', // directory prefix match for `docs/specs`
        'docs/specs_other/v1.md', // must NOT match `docs/specs`
        'src/main/index.ts', // matches `src/main/*.ts`
        'src/main/nested/index.ts', // must NOT match single-segment `*`
        'src/util1.ts', // zero-segment `**` match for `src/**/util?.ts`
        'src/a/b/utilX.ts', // multi-segment `**` match for `src/**/util?.ts`
        'src/a/util12.ts', // `?` matches only 1 char
        'README.md', // zero-segment `**/README.md`
        'packages/app/README.md', // deep `**/README.md`
        'other/file.ts'
      ],
      { caseInsensitive: false }
    )!

    expect(analysis.outOfScopeFiles).toEqual([
      'docs/specs_other/v1.md',
      'other/file.ts',
      'src/a/util12.ts',
      'src/audio',
      'src/main/nested/index.ts'
    ])
  })

  it('supports ** trailing glob and respects caseInsensitive option', () => {
    const ci = analyzeScopeDrift({ scope: 'src/DX7/**' }, ['src/dx7/a.cpp', 'src/dx7/sub/b.cpp', 'src/dx7_other/c.cpp'], { caseInsensitive: true })!
    expect(ci.outOfScopeFiles).toEqual(['src/dx7_other/c.cpp'])

    const cs = analyzeScopeDrift({ scope: 'src/DX7/**' }, ['src/dx7/a.cpp', 'src/DX7/b.cpp'], { caseInsensitive: false })!
    expect(cs.outOfScopeFiles).toEqual(['src/dx7/a.cpp'])
  })

  it('normalizes root scope patterns (. / ./. / ./ / /) to cover the whole workspace without affecting dot-prefixed filenames', () => {
    expect(normalizeRelativePath('.')).toBe('')
    expect(normalizeRelativePath('./.')).toBe('')
    expect(normalizeRelativePath('./')).toBe('')
    expect(normalizeRelativePath('/')).toBe('')
    expect(normalizeRelativePath('.gitignore')).toBe('.gitignore')
    expect(normalizeRelativePath('./.gitignore')).toBe('.gitignore')
    expect(normalizeRelativePath('src/.env')).toBe('src/.env')

    for (const rootScope of ['.', './.', './', '/']) {
      const analysis = analyzeScopeDrift(
        { scope: rootScope },
        ['README.md', 'src/main/index.ts', '.gitignore'],
        { caseInsensitive: false }
      )!
      expect(analysis.outOfScopeFiles).toEqual([])
    }

    const dotFileScope = analyzeScopeDrift(
      { scope: '.gitignore' },
      ['.gitignore', 'src/a.ts'],
      { caseInsensitive: false }
    )!
    expect(dotFileScope.outOfScopeFiles).toEqual(['src/a.ts'])
  })

  it('formats scope section with in-scope, out-of-scope, and unavailable changed-files fallbacks', () => {
    const drift = analyzeScopeDrift({ scope: ['src/main/**'] }, ['src/main/a.ts', 'src/renderer/b.ts'], { caseInsensitive: false })!
    const driftText = formatScopeSection(drift)
    expect(driftText).toContain('## Scope & changed files')
    expect(driftText).toContain('params.scope: src/main/**')
    expect(driftText).toContain('Out-of-scope changed files (1):')
    expect(driftText).toContain('src/renderer/b.ts')

    const clean = analyzeScopeDrift({ scope: ['src/main/**'] }, ['src/main/a.ts'], { caseInsensitive: false })!
    expect(formatScopeSection(clean)).toContain('Out-of-scope changed files: none')

    const unavailable = formatScopeSection(null, { scopePatterns: ['src/main/**'] })
    expect(unavailable).toContain('params.scope: src/main/**')
    expect(unavailable).toContain('Changed files: (unavailable)')

    expect(formatScopeSection(null)).toBe('')
  })
})

describe('computeLimitSignals & formatSignalsSection', () => {
  const leafOrder = ['implement', 'checks', 'review_neon', 'review_carbon', 'review_astra', 'review_opus']

  it('reports forward progress (not reviewer divergence) when loop advances from review_astra to review_opus', () => {
    const history: NodeVisit[] = [
      // Iteration 1: neon & carbon accept, astra rejects
      visit('implement', 1, 'ok', '2026-01-01T00:01:00Z'),
      visit('checks', 1, 'ok', '2026-01-01T00:02:00Z'),
      visit('review_neon', 1, 'ok', '2026-01-01T00:03:00Z'),
      visit('review_carbon', 1, 'ok', '2026-01-01T00:04:00Z'),
      visit('review_astra', 1, 'fail', '2026-01-01T00:05:00Z'),
      // Iteration 2: neon, carbon, astra all accept, opus rejects
      visit('implement', 2, 'ok', '2026-01-01T00:06:00Z'),
      visit('checks', 2, 'ok', '2026-01-01T00:07:00Z'),
      visit('review_neon', 2, 'ok', '2026-01-01T00:08:00Z'),
      visit('review_carbon', 2, 'ok', '2026-01-01T00:09:00Z'),
      visit('review_astra', 2, 'ok', '2026-01-01T00:10:00Z'),
      visit('review_opus', 1, 'fail', '2026-01-01T00:11:00Z')
    ]
    const outputs = new Map<string, unknown>([
      ['review_neon:1', { verdict: 'accept', blocking: [], summary: 'ok' }],
      ['review_carbon:1', { verdict: 'accept', blocking: [], summary: 'ok' }],
      ['review_astra:1', { verdict: 'reject', blocking: ['fix astra issue'], summary: 'no' }],
      ['review_neon:2', { verdict: 'accept', blocking: [], summary: 'ok' }],
      ['review_carbon:2', { verdict: 'accept', blocking: [], summary: 'ok' }],
      ['review_astra:2', { verdict: 'accept', blocking: [], summary: 'ok' }],
      ['review_opus:1', { verdict: 'reject', blocking: ['fix opus issue'], summary: 'no' }]
    ])

    const { passes } = buildLoopIterations('build', MULTI_REVIEW_MACHINE, history, [], (n, v) => outputs.get(`${n}:${v}`))
    const signals = computeLimitSignals({
      blockId: 'build',
      passes,
      loopLeafOrder: leafOrder,
      scopeAnalysis: null,
      orchestratorAnswersUsed: 0,
      maxOrchestratorAnswers: 3
    })

    expect(signals.progress).toEqual({ from: 'review_astra', to: 'review_opus' })
    expect(signals.stagnation).toBeNull()
    expect(signals.reviewerDivergence).toBeNull()
    expect(signals.lines).toContain('Progress: loop advanced further along the chain (review_astra -> review_opus).')
    expect(signals.lines).toContain('Orchestrator answers on "build" so far: 0 / 3.')
    expect(signals.lines.some((l) => l.startsWith('Reviewer divergence:'))).toBe(false)
  })

  it('flags reviewer divergence, stagnation, scope drift, and orchestrator budget when upstream reviewers accept while same downstream reviewer rejects for >= 2 iterations', () => {
    const history: NodeVisit[] = [
      // Iteration 1: neon, carbon, astra accept; opus rejects
      visit('implement', 1, 'ok', '2026-01-01T00:01:00Z'),
      visit('checks', 1, 'ok', '2026-01-01T00:02:00Z'),
      visit('review_neon', 1, 'ok', '2026-01-01T00:03:00Z'),
      visit('review_carbon', 1, 'ok', '2026-01-01T00:04:00Z'),
      visit('review_astra', 1, 'ok', '2026-01-01T00:05:00Z'),
      visit('review_opus', 1, 'fail', '2026-01-01T00:06:00Z'),
      // Iteration 2: neon, carbon, astra accept; opus rejects again
      visit('implement', 2, 'ok', '2026-01-01T00:07:00Z'),
      visit('checks', 2, 'ok', '2026-01-01T00:08:00Z'),
      visit('review_neon', 2, 'ok', '2026-01-01T00:09:00Z'),
      visit('review_carbon', 2, 'ok', '2026-01-01T00:10:00Z'),
      visit('review_astra', 2, 'ok', '2026-01-01T00:11:00Z'),
      visit('review_opus', 2, 'fail', '2026-01-01T00:12:00Z')
    ]
    const outputs = new Map<string, unknown>([
      ['review_neon:1', { verdict: 'accept', blocking: [] }],
      ['review_carbon:1', { verdict: 'accept', blocking: [] }],
      ['review_astra:1', { verdict: 'accept', blocking: [] }],
      ['review_opus:1', { verdict: 'reject', blocking: ['issue 1'] }],
      ['review_neon:2', { verdict: 'accept', blocking: [] }],
      ['review_carbon:2', { verdict: 'accept', blocking: [] }],
      ['review_astra:2', { verdict: 'accept', blocking: [] }],
      ['review_opus:2', { verdict: 'reject', blocking: ['issue 2'] }]
    ])

    const { passes } = buildLoopIterations('build', MULTI_REVIEW_MACHINE, history, [], (n, v) => outputs.get(`${n}:${v}`))
    const scopeAnalysis = analyzeScopeDrift({ scope: ['src/main/**'] }, ['src/main/a.ts', 'src/other/x.ts'], { caseInsensitive: false })
    const signals = computeLimitSignals({
      blockId: 'build',
      passes,
      loopLeafOrder: leafOrder,
      scopeAnalysis,
      orchestratorAnswersUsed: 1,
      maxOrchestratorAnswers: 3
    })

    expect(signals.stagnation).toEqual({ node: 'review_opus', streak: 2 })
    expect(signals.reviewerDivergence).toEqual({
      rejector: 'review_opus',
      acceptors: ['review_neon', 'review_carbon', 'review_astra'],
      streak: 2
    })
    expect(signals.scopeDrift).toEqual(['src/other/x.ts'])
    expect(signals.lines).toEqual([
      'Stagnation: loop stopped at the same step "review_opus" for 2 consecutive iterations.',
      'Reviewer divergence: upstream reviewer(s) (review_neon, review_carbon, review_astra) accepted while "review_opus" rejected for 2 consecutive iterations.',
      'Scope drift: 1 changed file(s) are outside params.scope: src/other/x.ts.',
      'Orchestrator answers on "build" so far: 1 / 3.'
    ])

    const section = formatSignalsSection(signals)
    expect(section).toContain('## Loop convergence signals')
    expect(section).toContain('- Reviewer divergence: upstream reviewer(s)')
  })

  it('does not flag reviewer divergence when only a single reviewer exists or when latest pass regresses to checks', () => {
    const history: NodeVisit[] = [
      visit('implement', 1, 'ok', '2026-01-01T00:01:00Z'),
      visit('checks', 1, 'ok', '2026-01-01T00:02:00Z'),
      visit('review_neon', 1, 'fail', '2026-01-01T00:03:00Z'),
      visit('implement', 2, 'ok', '2026-01-01T00:04:00Z'),
      visit('checks', 2, 'ok', '2026-01-01T00:05:00Z'),
      visit('review_neon', 2, 'fail', '2026-01-01T00:06:00Z')
    ]
    const outputs = new Map<string, unknown>([
      ['review_neon:1', { verdict: 'reject', blocking: ['bad'] }],
      ['review_neon:2', { verdict: 'reject', blocking: ['still bad'] }]
    ])

    const { passes } = buildLoopIterations('build', MULTI_REVIEW_MACHINE, history, [], (n, v) => outputs.get(`${n}:${v}`))
    const signals = computeLimitSignals({
      blockId: 'build',
      passes,
      loopLeafOrder: leafOrder,
      scopeAnalysis: null,
      orchestratorAnswersUsed: 0,
      maxOrchestratorAnswers: 3
    })
    expect(signals.stagnation).toEqual({ node: 'review_neon', streak: 2 })
    expect(signals.reviewerDivergence).toBeNull()

    // Now regress to checks on iteration 3
    history.push(
      visit('implement', 3, 'ok', '2026-01-01T00:07:00Z'),
      visit('checks', 3, 'fail', '2026-01-01T00:08:00Z')
    )
    const { passes: passes3 } = buildLoopIterations('build', MULTI_REVIEW_MACHINE, history, [], (n, v) => outputs.get(`${n}:${v}`))
    const regressed = computeLimitSignals({
      blockId: 'build',
      passes: passes3,
      loopLeafOrder: leafOrder,
      scopeAnalysis: null,
      orchestratorAnswersUsed: 1,
      maxOrchestratorAnswers: 3
    })
    expect(regressed.regression).toEqual({ from: 'review_neon', to: 'checks' })
    expect(regressed.stagnation).toBeNull()
    expect(regressed.reviewerDivergence).toBeNull()
  })
})
