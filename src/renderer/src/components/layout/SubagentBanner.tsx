import React, { useEffect, useState } from 'react'
import { useSubagentStore } from '../../store/useSubagentStore'

const ROTATE_MS = 4000
const BLINK_MS = 500

interface SubagentBannerProps {
  tabId: string | null
}

/**
 * Displays active AIDE headless subagents for the active terminal tab (with
 * counter + rotation + latest thinking) and separately blinks finished
 * subagents whose notification is waiting for an empty input box.
 */
export default function SubagentBanner({ tabId }: SubagentBannerProps): React.ReactElement | null {
  const state = useSubagentStore((s) => (tabId ? s.byTab[tabId] : undefined))
  const [index, setIndex] = useState(0)
  const [hovered, setHovered] = useState(false)
  const [blinkDim, setBlinkDim] = useState(false)

  const running = state?.running ?? []
  const pendingFinished = state?.pendingFinished ?? []
  const blockedByDraft = state?.notificationBlockedByDraft ?? false

  // Reset rotation index when tab changes or list shrinks.
  useEffect(() => {
    setIndex(0)
  }, [tabId])

  useEffect(() => {
    if (running.length === 0) {
      setIndex(0)
      return
    }
    if (index >= running.length) {
      setIndex(0)
    }
  }, [running.length, index])

  // Rotate through running subagents every few seconds unless hovered.
  useEffect(() => {
    if (running.length <= 1 || hovered) return
    const timer = setInterval(() => {
      setIndex((prev) => (prev + 1) % running.length)
    }, ROTATE_MS)
    return () => clearInterval(timer)
  }, [running.length, hovered])

  // Blink finished-but-unnotified subagents (same cadence as tab/log attention).
  useEffect(() => {
    if (pendingFinished.length === 0) {
      setBlinkDim(false)
      return
    }
    const timer = setInterval(() => setBlinkDim((d) => !d), BLINK_MS)
    return () => clearInterval(timer)
  }, [pendingFinished.length])

  if (!tabId || (running.length === 0 && pendingFinished.length === 0)) return null

  const current = running.length > 0 ? running[index % running.length] : null
  const label = current ? (current.model ? `${current.cli} (${current.model})` : current.cli) : ''
  const detail = current
    ? current.state === 'stopping'
      ? 'Stopping…'
      : current.thinking || current.activity || 'Working…'
    : ''

  const finishedNames = pendingFinished.map((a) => (a.model ? `${a.cli}/${a.model}` : a.cli)).join(', ')
  const finishedPrefix = pendingFinished.length === 1
    ? `1 subagent finished (${finishedNames})`
    : `${pendingFinished.length} subagents finished (${finishedNames})`
  const finishedReason = blockedByDraft
    ? ' — notification paused: input field is not empty'
    : ' — waiting to notify agent'

  return (
    <div style={{ flexShrink: 0, fontFamily: 'Segoe UI, sans-serif', fontSize: 12 }}>
      {current && (
        <div
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onClick={() => {
            if (running.length > 1) setIndex((prev) => (prev + 1) % running.length)
          }}
          title={
            running.length > 1
              ? `${label}: ${detail}\nClick to show next subagent (${(index % running.length) + 1}/${running.length})`
              : `${label}: ${detail}`
          }
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 10px',
            background: '#222831',
            borderBottom: '1px solid #333c4a',
            color: '#c8d6e5',
            cursor: running.length > 1 ? 'pointer' : 'default',
            userSelect: 'none',
            overflow: 'hidden'
          }}
        >
          <span style={{ color: '#4fc3f7', flexShrink: 0, fontSize: 10 }}>●</span>
          {running.length > 1 && (
            <span
              style={{
                flexShrink: 0,
                padding: '0 5px',
                borderRadius: 3,
                background: '#2d3748',
                color: '#7dd3fc',
                fontSize: 11,
                fontVariantNumeric: 'tabular-nums'
              }}
            >
              {(index % running.length) + 1}/{running.length}
            </span>
          )}
          <span style={{ flexShrink: 0, color: '#e2e8f0', fontWeight: 500 }}>
            {label}
          </span>
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: current.thinking ? '#a0b3c6' : '#7f8c9b',
              fontStyle: current.thinking ? 'italic' : 'normal'
            }}
          >
            {detail}
          </span>
        </div>
      )}

      {pendingFinished.length > 0 && (
        <div
          title={`${finishedPrefix}${finishedReason}`}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 10px',
            background: blinkDim ? '#2b2414' : '#4a3810',
            borderBottom: '1px solid #6b5218',
            color: blinkDim ? '#c79a3b' : '#ffd866',
            userSelect: 'none',
            overflow: 'hidden',
            transition: 'background 120ms linear, color 120ms linear'
          }}
        >
          <span style={{ flexShrink: 0 }}>✓</span>
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
          >
            <strong>{finishedPrefix}</strong>
            <span>{finishedReason}</span>
          </span>
        </div>
      )}
    </div>
  )
}
