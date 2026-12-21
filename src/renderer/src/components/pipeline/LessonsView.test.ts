import { describe, expect, it } from 'vitest'
import type { LessonViewEntry } from '../../../../shared/pipelineMemory'
import { lessonMutationDisabledReason } from './LessonsView'

function entry(id: string, status: 'ok' | 'needs_review' = 'ok', reason?: string): LessonViewEntry {
  return {
    lesson: {
      id,
      title: `Title ${id}`,
      rule: `Rule ${id}`,
      createdAt: '2026-12-21T10:00:00.000Z',
      updatedAt: '2026-12-21T10:00:00.000Z'
    },
    validation: {
      status,
      checkedAt: '2026-12-21T10:00:00.000Z',
      ...(reason ? { reason } : {})
    }
  }
}

describe('lessonMutationDisabledReason', () => {
  it('allows mutations on unique lessons, including stale needs_review lessons', () => {
    const lessons = [
      entry('valid-1', 'ok'),
      entry('stale-1', 'needs_review', 'Linked file changed (sha256 mismatch): src/a.ts')
    ]
    expect(lessonMutationDisabledReason(lessons, lessons[0])).toBeNull()
    expect(lessonMutationDisabledReason(lessons, lessons[1])).toBeNull()
  })

  it('disables mutations on every entry sharing a duplicate lesson ID', () => {
    const lessons = [
      entry('dup-id', 'ok'),
      entry(' dup-id ', 'needs_review', 'Duplicate lesson id "dup-id".'),
      entry('unique-id', 'ok')
    ]
    expect(lessonMutationDisabledReason(lessons, lessons[0])).toContain('Multiple lessons share ID "dup-id"')
    expect(lessonMutationDisabledReason(lessons, lessons[1])).toContain('Multiple lessons share ID "dup-id"')
    expect(lessonMutationDisabledReason(lessons, lessons[2])).toBeNull()
  })

  it('disables mutations on entries missing a valid ID', () => {
    const lessons = [entry('(invalid-1)', 'needs_review', 'Lesson is missing a valid "id".')]
    expect(lessonMutationDisabledReason(lessons, lessons[0])).toContain('missing a valid ID')
  })
})
