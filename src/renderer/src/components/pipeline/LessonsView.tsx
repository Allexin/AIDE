import React, { useState } from 'react'
import type {
  LessonCandidate,
  LessonViewEntry,
  MemoryApplyOp,
  MemorySnapshot,
  PipelineNote
} from '../../../../shared/pipelineMemory'

/**
 * Project Lessons & Curator Proposals sub-view inside the Pipeline/Plan tab
 * (docs/pipeline-lessons-and-hardening-spec.md §2.4).
 *
 * Displays:
 *   - Pending Curator lesson candidates (Approve / Dismiss)
 *   - Open Pipeline health notes (Dismiss)
 *   - Approved project lessons from `aide/memory/lessons.json` with validation status
 *     (`Valid` / `Needs review`), linked files, scope, usage stats, Revalidate and Delete.
 */

const BUTTON: React.CSSProperties = {
  background: '#3c3c3c',
  color: '#ccc',
  border: '1px solid #555',
  borderRadius: 3,
  padding: '3px 10px',
  fontSize: 12,
  cursor: 'pointer'
}
const PRIMARY_BUTTON: React.CSSProperties = {
  ...BUTTON,
  background: '#0e639c',
  color: '#fff',
  borderColor: '#0e639c'
}
const WARN_BUTTON: React.CSSProperties = {
  ...BUTTON,
  background: '#4a3d1a',
  color: '#f0c674',
  borderColor: '#a78a2a'
}
const DANGER_BUTTON: React.CSSProperties = {
  ...BUTTON,
  background: '#4a2020',
  color: '#f48771',
  borderColor: '#8c3b3b'
}
const CARD: React.CSSProperties = {
  background: '#252526',
  border: '1px solid #333',
  borderRadius: 4,
  padding: '8px 10px',
  marginBottom: 8
}
const SECTION_HEADER: React.CSSProperties = {
  fontSize: 11,
  color: '#9cdcfe',
  textTransform: 'uppercase',
  letterSpacing: 1,
  margin: '12px 0 6px'
}
const META_CHIP: React.CSSProperties = {
  fontSize: 11,
  color: '#999',
  background: '#1e1e1e',
  border: '1px solid #3a3a3a',
  borderRadius: 3,
  padding: '1px 6px'
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export interface LessonsViewProps {
  snapshot: MemorySnapshot | null
  loading: boolean
  onRefresh: () => void
  onApply: (ops: MemoryApplyOp[], baseRevision?: number) => Promise<string | null>
}

/**
 * Returns a human-readable reason why UI mutations (`Revalidate`, `Delete`) must be
 * disabled for `entry` (duplicate or missing ID in `aide/memory/lessons.json`), or null when safe.
 */
export function lessonMutationDisabledReason(lessons: readonly LessonViewEntry[], entry: LessonViewEntry): string | null {
  const id = entry.lesson.id.trim()
  if (!id || entry.validation.reason?.includes('missing a valid "id"')) {
    return 'This entry is missing a valid ID in aide/memory/lessons.json. Edit the file to repair it before modifying this lesson.'
  }
  let count = 0
  for (const item of lessons) {
    if (item.lesson.id.trim() === id) count += 1
    if (count > 1) {
      return `Multiple lessons share ID "${id}" in aide/memory/lessons.json. Resolve duplicate IDs in the file before revalidating or deleting.`
    }
  }
  return null
}

export function LessonsView({ snapshot, loading, onRefresh, onApply }: LessonsViewProps): React.ReactElement {
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const runAction = async (key: string, ops: MemoryApplyOp[], baseRevision?: number): Promise<void> => {
    setBusyKey(key)
    setActionError(null)
    try {
      const err = await onApply(ops, baseRevision)
      if (err) setActionError(err)
      else setConfirmDeleteId(null)
    } finally {
      setBusyKey(null)
    }
  }

  const lessons = snapshot?.lessons ?? []
  const candidates = snapshot?.candidates ?? []
  const notes = snapshot?.notes ?? []
  const needsReviewCount = lessons.filter(
    (entry) => entry.validation.status === 'needs_review' || lessonMutationDisabledReason(lessons, entry) !== null
  ).length

  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', background: '#1e1e1e', fontFamily: 'Segoe UI, sans-serif', color: '#ccc', fontSize: 12 }}>
      <div style={{ height: 34, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 10, padding: '0 12px', background: '#252526', borderBottom: '1px solid #3d3d3d' }}>
        <span style={{ fontWeight: 600, fontSize: 13 }}>Project Lessons</span>
        <span style={{ color: '#888' }}>{lessons.length} approved</span>
        {needsReviewCount > 0 && <span style={{ color: '#f0c674' }}>{needsReviewCount} needs review</span>}
        {candidates.length > 0 && <span style={{ color: '#4ec9b0' }}>{candidates.length} pending</span>}
        {notes.length > 0 && <span style={{ color: '#dcdcaa' }}>{notes.length} {notes.length === 1 ? 'note' : 'notes'}</span>}
        <button
          style={{ ...BUTTON, marginLeft: 'auto', opacity: loading ? 0.6 : 1 }}
          disabled={loading}
          onClick={onRefresh}
          title="Re-validate lessons against files on disk and reload Curator proposals"
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {snapshot?.error && (
        <div style={{ padding: '6px 12px', color: '#f48771', background: '#3a1f1f', borderBottom: '1px solid #5c2a2a' }}>
          Could not read aide/memory/lessons.json: {snapshot.error}
        </div>
      )}
      {actionError && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', color: '#f48771', background: '#3a1f1f', borderBottom: '1px solid #5c2a2a' }}>
          <span style={{ flex: 1 }}>{actionError}</span>
          <button style={BUTTON} onClick={() => setActionError(null)}>Dismiss</button>
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 12px 16px' }}>
        {loading && !snapshot ? (
          <div style={{ padding: '12px 0', color: '#777' }}>Loading project lessons…</div>
        ) : (
          <>
            <div style={SECTION_HEADER}>Pending Candidates ({candidates.length})</div>
            {candidates.length === 0 ? (
              <div style={{ color: '#777', marginBottom: 8 }}>No pending Curator candidates.</div>
            ) : (
              candidates.map((candidate) => (
                <CandidateCard
                  key={candidate.id}
                  candidate={candidate}
                  busy={busyKey !== null}
                  onApprove={() => void runAction(`approve:${candidate.id}`, [{ op: 'approve_candidate', candidateId: candidate.id }])}
                  onDismiss={() => void runAction(`dismiss-cand:${candidate.id}`, [{ op: 'dismiss_candidate', candidateId: candidate.id }])}
                />
              ))
            )}

            <div style={SECTION_HEADER}>Pipeline Health Notes ({notes.length})</div>
            {notes.length === 0 ? (
              <div style={{ color: '#777', marginBottom: 8 }}>No open pipeline health notes.</div>
            ) : (
              notes.map((note) => (
                <PipelineNoteCard
                  key={note.id}
                  note={note}
                  busy={busyKey !== null}
                  onDismiss={() => void runAction(`dismiss-note:${note.id}`, [{ op: 'dismiss_note', noteId: note.id }])}
                />
              ))
            )}

            <div style={SECTION_HEADER}>Approved Lessons ({lessons.length})</div>
            {lessons.length === 0 ? (
              <div style={{ color: '#777' }}>No approved lessons in aide/memory/lessons.json yet.</div>
            ) : (
              lessons.map((entry, index) => {
                const disabledReason = lessonMutationDisabledReason(lessons, entry)
                return (
                  <ApprovedLessonCard
                    key={`${entry.lesson.id}:${index}`}
                    entry={entry}
                    busy={busyKey !== null}
                    disabledReason={disabledReason}
                    confirmingDelete={!disabledReason && confirmDeleteId === entry.lesson.id}
                    onRequestDelete={() => { if (!disabledReason) setConfirmDeleteId(entry.lesson.id) }}
                    onCancelDelete={() => setConfirmDeleteId(null)}
                    onConfirmDelete={() => void runAction(`delete:${entry.lesson.id}`, [{ op: 'delete_lesson', id: entry.lesson.id }], snapshot?.revision)}
                    onRevalidate={() => void runAction(`revalidate:${entry.lesson.id}`, [{ op: 'revalidate_lesson', id: entry.lesson.id }], snapshot?.revision)}
                  />
                )
              })
            )}
          </>
        )}
      </div>
    </div>
  )
}

function CandidateCard({
  candidate,
  busy,
  onApprove,
  onDismiss
}: {
  candidate: LessonCandidate
  busy: boolean
  onApprove: () => void
  onDismiss: () => void
}): React.ReactElement {
  const steps = candidate.steps?.length ? candidate.steps : candidate.stepId ? [candidate.stepId] : []
  return (
    <div style={{ ...CARD, borderColor: '#2d5a52' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 600, color: '#e0e0e0' }}>{candidate.title}</span>
        <span style={{ color: '#4ec9b0', fontSize: 11 }}>Pending candidate</span>
        <span style={{ color: '#777', fontSize: 11, marginLeft: 'auto' }}>{formatTimestamp(candidate.createdAt)}</span>
      </div>
      <div style={{ marginTop: 4, color: '#d4d4d4', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{candidate.rule}</div>
      {candidate.reason && (
        <div style={{ marginTop: 4, color: '#999', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          <strong style={{ color: '#aaa', fontWeight: 600 }}>Reason:</strong> {candidate.reason}
        </div>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
        <span style={META_CHIP}>Machine: {candidate.machineId}</span>
        <span style={META_CHIP}>Run: {candidate.runId}</span>
        {steps.length > 0 && <span style={META_CHIP}>Steps: {steps.join(', ')}</span>}
        {candidate.linkedFiles?.map((lf, i) => (
          <span key={i} style={{ ...META_CHIP, fontFamily: 'Cascadia Code, Consolas, monospace' }}>
            {lf.repo ? `${lf.repo}:${lf.path}` : lf.path}
          </span>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
        <button
          style={{ ...PRIMARY_BUTTON, opacity: busy ? 0.6 : 1 }}
          disabled={busy}
          onClick={onApprove}
          title="Promote this candidate into committed aide/memory/lessons.json and record current linked file SHA-256 hashes"
        >
          Approve
        </button>
        <button
          style={{ ...BUTTON, opacity: busy ? 0.6 : 1 }}
          disabled={busy}
          onClick={onDismiss}
          title="Dismiss this candidate from your local queue"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}

function PipelineNoteCard({
  note,
  busy,
  onDismiss
}: {
  note: PipelineNote
  busy: boolean
  onDismiss: () => void
}): React.ReactElement {
  return (
    <div style={{ ...CARD, borderColor: '#6a5d2a' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 600, color: '#f0c674' }}>{note.summary}</span>
        <span style={{ color: '#777', fontSize: 11, marginLeft: 'auto' }}>{formatTimestamp(note.createdAt)}</span>
      </div>
      {note.suggestion && (
        <div style={{ marginTop: 4, color: '#d4d4d4', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          <strong style={{ color: '#aaa', fontWeight: 600 }}>Suggestion:</strong> {note.suggestion}
        </div>
      )}
      {note.evidence && (
        <div style={{ marginTop: 4, color: '#999', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          <strong style={{ color: '#aaa', fontWeight: 600 }}>Evidence:</strong> {note.evidence}
        </div>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 8 }}>
        <span style={META_CHIP}>Machine: {note.machineId}</span>
        <span style={META_CHIP}>Run: {note.runId}</span>
        <button
          style={{ ...BUTTON, marginLeft: 'auto', opacity: busy ? 0.6 : 1 }}
          disabled={busy}
          onClick={onDismiss}
          title="Dismiss this pipeline health note"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}

function ApprovedLessonCard({
  entry,
  busy,
  disabledReason,
  confirmingDelete,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onRevalidate
}: {
  entry: LessonViewEntry
  busy: boolean
  disabledReason: string | null
  confirmingDelete: boolean
  onRequestDelete: () => void
  onCancelDelete: () => void
  onConfirmDelete: () => void
  onRevalidate: () => void
}): React.ReactElement {
  const { lesson, validation, usage } = entry
  const needsReview = validation.status === 'needs_review' || disabledReason !== null
  const actionsDisabled = busy || disabledReason !== null
  const issuePaths = new Set((validation.issues ?? []).map((issue) => `${issue.repo ?? ''}:${issue.path}`))

  return (
    <div style={{ ...CARD, borderColor: needsReview ? '#a78a2a' : '#333', background: needsReview ? '#2b2619' : '#252526' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 600, color: '#e0e0e0' }}>{lesson.title}</span>
        <span style={{ color: '#777', fontFamily: 'Cascadia Code, Consolas, monospace', fontSize: 11 }}>{lesson.id}</span>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            padding: '1px 6px',
            borderRadius: 3,
            color: needsReview ? '#f0c674' : '#4ec9b0',
            background: needsReview ? '#4a3d1a' : '#1b3832',
            border: `1px solid ${needsReview ? '#a78a2a' : '#2d5a52'}`
          }}
          title={disabledReason ?? validation.reason ?? 'All linked files match recorded hashes'}
        >
          {needsReview ? 'Needs review' : 'Valid'}
        </span>
        {lesson.approvedBy && (
          <span style={{ color: '#777', fontSize: 11, marginLeft: 'auto' }}>Approved by {lesson.approvedBy}</span>
        )}
      </div>

      {validation.status === 'needs_review' && validation.reason && (
        <div style={{ marginTop: 4, color: '#f0c674', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {validation.reason}
        </div>
      )}
      {disabledReason && (
        <div style={{ marginTop: 4, color: '#f0c674', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {disabledReason}
        </div>
      )}

      <div style={{ marginTop: 5, color: '#d4d4d4', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{lesson.rule}</div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
        <span style={META_CHIP}>
          Machines: {lesson.machines?.length ? lesson.machines.join(', ') : 'All opt-in'}
        </span>
        <span style={META_CHIP}>
          Steps: {lesson.steps?.length ? lesson.steps.join(', ') : 'All opt-in'}
        </span>
        {usage && (
          <span style={META_CHIP} title={`Last used in run ${usage.lastUsedRun}`}>
            Used {usage.hits} {usage.hits === 1 ? 'time' : 'times'}
          </span>
        )}
      </div>

      {lesson.linkedFiles && lesson.linkedFiles.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
          {lesson.linkedFiles.map((lf, i) => {
            const hasIssue = issuePaths.has(`${lf.repo ?? ''}:${lf.path}`)
            return (
              <span
                key={i}
                style={{
                  ...META_CHIP,
                  fontFamily: 'Cascadia Code, Consolas, monospace',
                  ...(hasIssue ? { color: '#f0c674', borderColor: '#a78a2a' } : {})
                }}
                title={lf.sha256 ? `Recorded SHA-256: ${lf.sha256}` : 'Existence-checked file'}
              >
                {lf.repo ? `${lf.repo}:${lf.path}` : lf.path}
              </span>
            )
          })}
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
        {(needsReview || (lesson.linkedFiles && lesson.linkedFiles.length > 0)) && (
          <button
            style={{ ...(needsReview ? WARN_BUTTON : BUTTON), opacity: actionsDisabled ? 0.5 : 1, cursor: actionsDisabled ? 'not-allowed' : 'pointer' }}
            disabled={actionsDisabled}
            onClick={onRevalidate}
            title={disabledReason ?? 'Confirm this lesson still holds and refresh SHA-256 hashes of its linked files'}
          >
            Revalidate
          </button>
        )}
        {confirmingDelete ? (
          <>
            <button style={{ ...DANGER_BUTTON, opacity: actionsDisabled ? 0.5 : 1 }} disabled={actionsDisabled} onClick={onConfirmDelete}>
              Confirm delete
            </button>
            <button style={{ ...BUTTON, opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={onCancelDelete}>
              Cancel
            </button>
          </>
        ) : (
          <button
            style={{ ...BUTTON, opacity: actionsDisabled ? 0.5 : 1, cursor: actionsDisabled ? 'not-allowed' : 'pointer' }}
            disabled={actionsDisabled}
            onClick={onRequestDelete}
            title={disabledReason ?? 'Remove this lesson from committed aide/memory/lessons.json'}
          >
            Delete
          </button>
        )}
      </div>
    </div>
  )
}
