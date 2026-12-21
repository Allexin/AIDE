import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildSkillReviewPrompt,
  formatSkillAge,
  type SkillInfo,
  type SkillsScanResult
} from '../../../../shared/skillsTypes'
import {
  formatSkillScopes,
  reconcileSkillSelection,
  resolveReviewCliTools,
  type CliToolOption
} from './staleSkillsLogic'

interface Props {
  scanResult: SkillsScanResult
  onRefresh: () => Promise<SkillsScanResult | null>
  onClose: () => void
}

const secondaryButtonStyle: React.CSSProperties = {
  padding: '5px 14px',
  background: 'transparent',
  border: '1px solid #555',
  borderRadius: 3,
  color: '#ccc',
  fontSize: 12,
  cursor: 'pointer'
}

const rowActionButtonStyle: React.CSSProperties = {
  padding: '3px 9px',
  background: '#2d2d2d',
  border: '1px solid #555',
  borderRadius: 3,
  color: '#ccc',
  fontSize: 11,
  cursor: 'pointer',
  whiteSpace: 'nowrap'
}

function SkillRow({
  skill,
  checked,
  marking,
  onToggle,
  onReveal,
  onMarkReviewed
}: {
  skill: SkillInfo
  checked: boolean
  marking: boolean
  onToggle: (realPath: string, checked: boolean) => void
  onReveal: (realPath: string) => void
  onMarkReviewed?: (realPath: string) => void
}): React.ReactElement {
  const [hovered, setHovered] = useState(false)
  const scopeLabel = formatSkillScopes(skill.scopes)
  const sourcesLabel = skill.sources.length > 0 ? skill.sources.join(', ') : 'Unknown source'
  const ageLabel = formatSkillAge(skill.ageDays)
  const exactAgeTitle = `${skill.ageDays} ${skill.ageDays === 1 ? 'day' : 'days'} since last update`

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        padding: '8px 10px',
        borderRadius: 4,
        border: '1px solid #333',
        background: hovered ? '#282829' : '#242425',
        marginBottom: 6
      }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onToggle(skill.realPath, e.target.checked)}
        aria-label={`Select ${skill.name}`}
        style={{
          marginTop: 2,
          flexShrink: 0,
          accentColor: '#0e639c',
          width: 14,
          height: 14,
          cursor: 'pointer'
        }}
      />

      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span
            style={{
              fontWeight: 600,
              fontSize: 12,
              color: '#e0e0e0',
              wordBreak: 'break-word'
            }}
            title={skill.description}
          >
            {skill.name}
          </span>
          <span
            style={{
              fontSize: 10,
              padding: '1px 6px',
              borderRadius: 3,
              background: '#333',
              border: '1px solid #484848',
              color: '#bbb',
              whiteSpace: 'nowrap'
            }}
          >
            {scopeLabel}
          </span>
        </div>

        <div
          style={{
            marginTop: 3,
            fontSize: 11,
            color: '#999',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap'
          }}
        >
          <span
            title={exactAgeTitle}
            style={{ color: skill.isStale ? '#ffe066' : '#89d185', fontWeight: 500 }}
          >
            {ageLabel}
          </span>
          <span style={{ color: '#555' }}>·</span>
          <span>{sourcesLabel}</span>
        </div>

        <div
          title={skill.realPath}
          style={{
            marginTop: 3,
            fontSize: 11,
            color: '#777',
            fontFamily: 'Cascadia Code, Consolas, monospace',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          {skill.realPath}
        </div>
      </div>

      <div style={{ display: 'flex', gap: 6, flexShrink: 0, alignItems: 'center' }}>
        <button
          type="button"
          onClick={() => onReveal(skill.realPath)}
          style={rowActionButtonStyle}
          title="Reveal SKILL.md in file explorer"
        >
          Reveal
        </button>
        {onMarkReviewed && (
          <button
            type="button"
            onClick={() => onMarkReviewed(skill.realPath)}
            disabled={marking}
            style={{
              ...rowActionButtonStyle,
              opacity: marking ? 0.6 : 1,
              cursor: marking ? 'default' : 'pointer'
            }}
            title="Update file modification time to mark this skill up to date"
          >
            {marking ? 'Updating...' : 'Mark up to date'}
          </button>
        )}
      </div>
    </div>
  )
}

export default function StaleSkillsDialog({
  scanResult,
  onRefresh,
  onClose
}: Props): React.ReactElement {
  const [selection, setSelection] = useState(() =>
    reconcileSkillSelection(new Set(), new Map(), scanResult.skills)
  )
  const [showUpToDate, setShowUpToDate] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [markingPaths, setMarkingPaths] = useState<Set<string>>(() => new Set())
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [cliTools, setCliTools] = useState<CliToolOption[]>([])
  const [selectedToolIdx, setSelectedToolIdx] = useState(0)
  const [showToolDropdown, setShowToolDropdown] = useState(false)
  const [launching, setLaunching] = useState(false)

  const mountedRef = useRef(true)
  const cliLoadGenRef = useRef(0)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const selectedToolIdRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Preserve manual checkbox choices across refreshes while keeping newly discovered stale
  // skills checked and unchecking skills that became up to date.
  useEffect(() => {
    setSelection((prev) =>
      reconcileSkillSelection(prev.selected, prev.staleByPath, scanResult.skills)
    )
  }, [scanResult])

  const loadCliTools = useCallback(async () => {
    const gen = ++cliLoadGenRef.current
    try {
      const [allTools, activatedIds, defaultToolId] = await Promise.all([
        window.editorApi.getCliTools(),
        window.editorApi.getActivatedTools(),
        window.editorApi.getDefaultToolId()
      ])
      if (!mountedRef.current || gen !== cliLoadGenRef.current) return
      const resolved = resolveReviewCliTools(allTools, activatedIds, defaultToolId)
      setCliTools(resolved.tools)
      setSelectedToolIdx(() => {
        const previousId = selectedToolIdRef.current
        if (previousId) {
          const preservedIdx = resolved.tools.findIndex((tool) => tool.id === previousId)
          if (preservedIdx >= 0) return preservedIdx
        }
        return resolved.defaultIndex
      })
    } catch {
      if (!mountedRef.current || gen !== cliLoadGenRef.current) return
      setCliTools([])
      setSelectedToolIdx(0)
    }
  }, [])

  const handleRefresh = useCallback(async () => {
    setRefreshing(true)
    setErrorMessage(null)
    try {
      await onRefresh()
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }, [onRefresh])

  // Refresh skills and load activated CLI tools on dialog open, and reload tools on skills:changed
  // (which also fires when CLI tools are activated or deactivated).
  useEffect(() => {
    void loadCliTools()
    void handleRefresh()
    return window.editorApi.onSkillsChanged(() => {
      void loadCliTools()
    })
  }, [loadCliTools, handleRefresh])

  // Close dropdown on outside click
  useEffect(() => {
    if (!showToolDropdown) return
    const handleMouseDown = (e: MouseEvent): void => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowToolDropdown(false)
      }
    }
    window.addEventListener('mousedown', handleMouseDown)
    return () => window.removeEventListener('mousedown', handleMouseDown)
  }, [showToolDropdown])

  // Close dropdown first (if open) or dialog on Escape
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      if (showToolDropdown) {
        setShowToolDropdown(false)
      } else {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose, showToolDropdown])

  const staleSkills = useMemo(
    () => scanResult.skills.filter((skill) => skill.isStale),
    [scanResult.skills]
  )
  const upToDateSkills = useMemo(
    () => scanResult.skills.filter((skill) => !skill.isStale),
    [scanResult.skills]
  )
  const selectedSkills = useMemo(
    () => scanResult.skills.filter((skill) => selection.selected.has(skill.realPath)),
    [scanResult.skills, selection.selected]
  )

  const allStaleSelected =
    staleSkills.length > 0 && staleSkills.every((skill) => selection.selected.has(skill.realPath))

  const selectedTool = cliTools[selectedToolIdx] ?? cliTools[0] ?? null
  useEffect(() => {
    selectedToolIdRef.current = selectedTool?.id ?? null
  }, [selectedTool])

  const handleToggleSkill = useCallback((realPath: string, checked: boolean) => {
    setSelection((prev) => {
      const nextSelected = new Set(prev.selected)
      if (checked) {
        nextSelected.add(realPath)
      } else {
        nextSelected.delete(realPath)
      }
      return { selected: nextSelected, staleByPath: prev.staleByPath }
    })
  }, [])

  const handleToggleAllStale = useCallback(() => {
    setSelection((prev) => {
      const nextSelected = new Set(prev.selected)
      if (allStaleSelected) {
        for (const skill of staleSkills) nextSelected.delete(skill.realPath)
      } else {
        for (const skill of staleSkills) nextSelected.add(skill.realPath)
      }
      return { selected: nextSelected, staleByPath: prev.staleByPath }
    })
  }, [allStaleSelected, staleSkills])

  const handleReveal = useCallback(async (realPath: string) => {
    setErrorMessage(null)
    try {
      const result = await window.editorApi.skillsReveal(realPath)
      if (!mountedRef.current) return
      if (!result.ok) {
        setErrorMessage(result.error ?? 'Failed to reveal skill file.')
      }
    } catch (err) {
      if (!mountedRef.current) return
      setErrorMessage(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleMarkReviewed = useCallback(
    async (realPath: string) => {
      setErrorMessage(null)
      setMarkingPaths((prev) => {
        const next = new Set(prev)
        next.add(realPath)
        return next
      })
      try {
        const result = await window.editorApi.skillsMarkReviewed(realPath)
        if (!mountedRef.current) return
        if (!result.ok) {
          setErrorMessage(result.error ?? 'Failed to mark skill up to date.')
          return
        }
        await onRefresh()
      } catch (err) {
        if (!mountedRef.current) return
        setErrorMessage(err instanceof Error ? err.message : String(err))
      } finally {
        if (mountedRef.current) {
          setMarkingPaths((prev) => {
            if (!prev.has(realPath)) return prev
            const next = new Set(prev)
            next.delete(realPath)
            return next
          })
        }
      }
    },
    [onRefresh]
  )

  const handleAskToReview = useCallback(async () => {
    if (!selectedTool || selectedSkills.length === 0 || launching) return
    const prompt = buildSkillReviewPrompt(selectedSkills)
    if (!prompt) return
    setLaunching(true)
    setErrorMessage(null)
    try {
      await window.editorApi.terminalCreateWithPrompt(selectedTool.id, prompt)
      if (mountedRef.current) onClose()
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : String(err))
        setLaunching(false)
      }
    }
  }, [launching, onClose, selectedSkills, selectedTool])

  const canReview = Boolean(selectedTool && selectedSkills.length > 0 && !launching)
  const subtitle =
    scanResult.staleDays > 0
      ? `Skills not updated in over ${scanResult.staleDays} days are flagged as stale.`
      : 'Stale skill warnings are currently disabled (threshold is 0 days).'

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.6)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 9999
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Skills Review"
        style={{
          background: '#1e1e1e',
          border: '1px solid #444',
          borderRadius: 6,
          width: 640,
          maxWidth: '92vw',
          maxHeight: '80vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 8px 32px rgba(0,0,0,0.6)',
          color: '#ccc',
          fontFamily: 'Segoe UI, sans-serif'
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '16px 20px 12px',
            borderBottom: '1px solid #333',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 12
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: '#e0e0e0' }}>Skills Review</div>
            <div style={{ fontSize: 12, color: '#888', marginTop: 4 }}>{subtitle}</div>
          </div>
          <button
            type="button"
            onClick={() => {
              void handleRefresh()
            }}
            disabled={refreshing}
            style={{
              ...secondaryButtonStyle,
              padding: '4px 12px',
              flexShrink: 0,
              opacity: refreshing ? 0.6 : 1,
              cursor: refreshing ? 'default' : 'pointer'
            }}
          >
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>

        {/* Scrollable body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '14px 20px', minHeight: 0 }}>
          {errorMessage && (
            <div
              style={{
                marginBottom: 12,
                padding: '8px 12px',
                background: '#2e2020',
                border: '1px solid #6e3b3b',
                borderRadius: 4,
                color: '#f48771',
                fontSize: 12,
                wordBreak: 'break-word'
              }}
            >
              {errorMessage}
            </div>
          )}

          {/* Stale skills section */}
          {staleSkills.length > 0 ? (
            <div style={{ marginBottom: 14 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 8
                }}
              >
                <span
                  style={{
                    color: '#888',
                    fontSize: 11,
                    fontWeight: 600,
                    textTransform: 'uppercase',
                    letterSpacing: 1
                  }}
                >
                  Stale Skills ({staleSkills.length})
                </span>
                {staleSkills.length > 1 && (
                  <button
                    type="button"
                    onClick={handleToggleAllStale}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#4fc3f7',
                      fontSize: 11,
                      cursor: 'pointer',
                      padding: 0
                    }}
                  >
                    {allStaleSelected ? 'Deselect all' : 'Select all'}
                  </button>
                )}
              </div>

              {staleSkills.map((skill) => (
                <SkillRow
                  key={skill.realPath}
                  skill={skill}
                  checked={selection.selected.has(skill.realPath)}
                  marking={markingPaths.has(skill.realPath)}
                  onToggle={handleToggleSkill}
                  onReveal={(path) => {
                    void handleReveal(path)
                  }}
                  onMarkReviewed={(path) => {
                    void handleMarkReviewed(path)
                  }}
                />
              ))}
            </div>
          ) : (
            <div
              style={{
                padding: '14px 12px',
                borderRadius: 4,
                background: '#232924',
                border: '1px solid #354738',
                color: '#89d185',
                fontSize: 12,
                marginBottom: upToDateSkills.length > 0 ? 14 : 0
              }}
            >
              All discovered skills are up to date.
            </div>
          )}

          {/* Collapsible up-to-date skills section */}
          {upToDateSkills.length > 0 && (
            <div style={{ borderTop: '1px solid #333', paddingTop: 12 }}>
              <button
                type="button"
                onClick={() => setShowUpToDate((prev) => !prev)}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#aaa',
                  fontSize: 12,
                  cursor: 'pointer',
                  padding: '2px 0',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  marginBottom: showUpToDate ? 8 : 0
                }}
              >
                <span style={{ fontSize: 10 }}>{showUpToDate ? '▾' : '▸'}</span>
                <span>
                  {showUpToDate
                    ? `Hide up-to-date skills (${upToDateSkills.length})`
                    : `Show up-to-date skills (${upToDateSkills.length})`}
                </span>
              </button>

              {showUpToDate &&
                upToDateSkills.map((skill) => (
                  <SkillRow
                    key={skill.realPath}
                    skill={skill}
                    checked={selection.selected.has(skill.realPath)}
                    marking={false}
                    onToggle={handleToggleSkill}
                    onReveal={(path) => {
                      void handleReveal(path)
                    }}
                  />
                ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '12px 20px',
            borderTop: '1px solid #333',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12
          }}
        >
          {/* Left: Split CLI review button (matching MainToolbar.tsx PresetDialog) */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div ref={dropdownRef} style={{ display: 'flex', gap: 0, position: 'relative' }}>
              <button
                type="button"
                onClick={() => {
                  void handleAskToReview()
                }}
                disabled={!canReview}
                style={{
                  padding: '5px 14px',
                  fontSize: 12,
                  borderRadius: cliTools.length > 1 ? '3px 0 0 3px' : 3,
                  cursor: canReview ? 'pointer' : 'default',
                  border: '1px solid #555',
                  background: canReview ? '#0e639c' : '#2d2d2d',
                  color: canReview ? '#ffffff' : '#666',
                  flexShrink: 0
                }}
              >
                {selectedTool ? `Ask ${selectedTool.name} to review` : 'Ask AI to review'}
              </button>

              {cliTools.length > 1 && (
                <button
                  type="button"
                  onClick={() => setShowToolDropdown((prev) => !prev)}
                  disabled={launching}
                  aria-label="Select AI CLI tool"
                  style={{
                    padding: '5px 6px',
                    fontSize: 10,
                    borderRadius: '0 3px 3px 0',
                    cursor: launching ? 'default' : 'pointer',
                    border: '1px solid #555',
                    borderLeft: 'none',
                    background: showToolDropdown ? '#1177bb' : canReview ? '#0e639c' : '#2d2d2d',
                    color: canReview || showToolDropdown ? '#ffffff' : '#aaa',
                    flexShrink: 0
                  }}
                >
                  ▾
                </button>
              )}

              {showToolDropdown && (
                <div
                  style={{
                    position: 'absolute',
                    bottom: '100%',
                    left: 0,
                    marginBottom: 2,
                    background: '#252526',
                    border: '1px solid #454545',
                    borderRadius: 4,
                    boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
                    zIndex: 10,
                    minWidth: 150
                  }}
                >
                  {cliTools.map((tool, idx) => (
                    <button
                      key={tool.id}
                      type="button"
                      onClick={() => {
                        setSelectedToolIdx(idx)
                        setShowToolDropdown(false)
                      }}
                      style={{
                        display: 'block',
                        width: '100%',
                        padding: '6px 12px',
                        fontSize: 12,
                        background: idx === selectedToolIdx ? '#0e639c' : 'transparent',
                        color: idx === selectedToolIdx ? '#ffffff' : '#cccccc',
                        border: 'none',
                        cursor: 'pointer',
                        textAlign: 'left'
                      }}
                    >
                      {tool.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {selectedSkills.length > 0 && (
              <span style={{ fontSize: 11, color: '#888', whiteSpace: 'nowrap' }}>
                {selectedSkills.length} selected
              </span>
            )}
          </div>

          {/* Right: Close button */}
          <button type="button" onClick={onClose} style={secondaryButtonStyle}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
