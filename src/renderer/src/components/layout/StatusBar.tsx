import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { CliModelsSummary } from '../../../../shared/cliModelsTypes'
import type { SkillsScanResult } from '../../../../shared/skillsTypes'
import { PlanSensor } from '../pipeline/PlanView'
import { useFileTreeStore } from '../../store/useFileTreeStore'
import { useEditorStore } from '../../store/useEditorStore'
import { useSessionStore } from '../../store/useSessionStore'
import UpdateDialog from './UpdateDialog'
import StaleSkillsDialog from './StaleSkillsDialog'
import { formatCliModelsStatusSensor } from './cliModelsStatusLogic'
import {
  createLatestScanRunner,
  formatStaleSkillsLabel,
  formatStaleSkillsTooltip,
  scheduleIdleScan,
  shouldRefreshSkillsOnFocus,
  shouldShowStaleSkillsSensor,
  type LatestScanRunner
} from './staleSkillsLogic'
import { AccountLabel, UsageLabel, useAccountUsage } from '../cli/AccountUsage'

// Maps Monaco language IDs to display names for the language sensor.
const LANG_DISPLAY: Record<string, string> = {
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  json: 'JSON',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  html: 'HTML',
  xml: 'XML',
  markdown: 'Markdown',
  python: 'Python',
  rust: 'Rust',
  go: 'Go',
  java: 'Java',
  kotlin: 'Kotlin',
  cpp: 'C++',
  c: 'C',
  csharp: 'C#',
  shell: 'Shell Script',
  yaml: 'YAML',
  ini: 'TOML',
  sql: 'SQL',
  ruby: 'Ruby',
  php: 'PHP',
  swift: 'Swift',
  r: 'R',
  dockerfile: 'Dockerfile',
  graphql: 'GraphQL',
  plaintext: 'Plain Text'
}

const sensorStyle: React.CSSProperties = {
  fontSize: 11,
  color: 'rgba(255,255,255,0.9)',
  whiteSpace: 'nowrap',
  userSelect: 'none'
}

export default function StatusBar(): React.ReactElement {
  const { gitStatus } = useFileTreeStore()
  const { openRelativePath, cursorPosition, currentLanguage } = useEditorStore()

  // ── Project isolation badge (left) ───────────────────────────────────────────
  const [isIsolated, setIsIsolated] = useState(false)

  useEffect(() => {
    let active = true
    window.editorApi
      .getProjectIsolation()
      .then((state) => {
        if (active) setIsIsolated(Boolean(state?.isolated))
      })
      .catch(() => {})
    const unsubscribe = window.editorApi.onProjectIsolationChanged((state) => {
      if (active) setIsIsolated(Boolean(state?.isolated))
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  // ── Update checker sensor ────────────────────────────────────────────────────
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null)
  const [showUpdateDialog, setShowUpdateDialog] = useState(false)

  useEffect(() => {
    window.editorApi.updaterGetStatus().then((s) => {
      setUpdateStatus(s)
      if (s.shouldNotify) setShowUpdateDialog(true)
    })
    return window.editorApi.onUpdaterStatusChanged((s) => {
      setUpdateStatus(s)
      if (s.shouldNotify) setShowUpdateDialog(true)
    })
  }, [])

  // ── Stale skills sensor (non-blocking background scan) ──────────────────────
  const [skillsStatus, setSkillsStatus] = useState<SkillsScanResult | null>(null)
  const [showSkillsDialog, setShowSkillsDialog] = useState(false)
  const lastSkillsScanAtRef = useRef(0)
  const skillsRunnerRef = useRef<LatestScanRunner<SkillsScanResult> | null>(null)

  useEffect(() => {
    const runner = createLatestScanRunner(
      () => {
        lastSkillsScanAtRef.current = Date.now()
        return window.editorApi.skillsScan()
      },
      (result) => {
        lastSkillsScanAtRef.current = Math.max(lastSkillsScanAtRef.current, result.scannedAt)
        setSkillsStatus(result)
      }
    )
    skillsRunnerRef.current = runner

    const cancelIdle = scheduleIdleScan(() => {
      void runner.run()
    })

    const unsubscribeChanged = window.editorApi.onSkillsChanged(() => {
      cancelIdle()
      void runner.run()
    })

    const handleFocus = (): void => {
      if (shouldRefreshSkillsOnFocus(lastSkillsScanAtRef.current, Date.now())) {
        void runner.run()
      }
    }
    window.addEventListener('focus', handleFocus)

    return () => {
      cancelIdle()
      unsubscribeChanged()
      window.removeEventListener('focus', handleFocus)
      runner.dispose()
      if (skillsRunnerRef.current === runner) {
        skillsRunnerRef.current = null
      }
    }
  }, [])

  const refreshSkills = useCallback(async (): Promise<SkillsScanResult | null> => {
    const runner = skillsRunnerRef.current
    if (!runner) return null
    return runner.run()
  }, [])

  // ── CLI model updates / allowlist sensor (left) ─────────────────────────────
  const [cliModelsSummary, setCliModelsSummary] = useState<CliModelsSummary | null>(null)

  useEffect(() => {
    let active = true
    window.editorApi
      .getCliModelsSummary()
      .then((summary) => {
        if (active) setCliModelsSummary(summary)
      })
      .catch(() => {})
    const unsubscribe = window.editorApi.onCliModelsStatusChanged((summary) => {
      if (active) setCliModelsSummary(summary)
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const cliModelsSensor = formatCliModelsStatusSensor(cliModelsSummary)

  // ── Git branch sensor (left) ─────────────────────────────────────────────────
  const branch = gitStatus?.available ? gitStatus.branch : null

  // ── File git status sensor (left) ───────────────────────────────────────────
  let fileStatus: '●' | '?' | '' = ''
  if (openRelativePath && gitStatus?.available) {
    if (gitStatus.untracked.includes(openRelativePath)) {
      fileStatus = '?'
    } else if (gitStatus.changed.includes(openRelativePath)) {
      fileStatus = '●'
    }
  }

  // ── CLI account and usage limits sensors (left) ─────────────────────────────
  const activeToolId = useSessionStore((s) => {
    const tab = s.tabs.find((t) => t.tabId === s.activeTabId)
    return tab?.toolId ?? null
  })
  const accountUsage = useAccountUsage(activeToolId)

  // ── File language sensor (right) ────────────────────────────────────────────
  const langDisplay = currentLanguage ? (LANG_DISPLAY[currentLanguage] ?? currentLanguage) : null

  return (
    <div
      style={{
        height: 22,
        flexShrink: 0,
        background: '#007acc',
        display: 'flex',
        alignItems: 'center',
        paddingLeft: 10,
        paddingRight: 10,
        overflow: 'hidden'
      }}
    >
      {/* Left sensors */}
      <div style={{ display: 'flex', gap: 12, flex: 1, overflow: 'hidden', alignItems: 'center' }}>
        {isIsolated && (
          <span
            role="button"
            tabIndex={0}
            onClick={() => {
              void window.editorApi.openProjectEnvironmentSettings()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                void window.editorApi.openProjectEnvironmentSettings()
              }
            }}
            style={{
              ...sensorStyle,
              background: 'rgba(255, 255, 255, 0.18)',
              border: '1px solid rgba(255, 255, 255, 0.35)',
              borderRadius: 3,
              padding: '0 6px',
              fontWeight: 600,
              lineHeight: '16px',
              letterSpacing: '0.02em',
              cursor: 'pointer'
            }}
            title="Isolated environment: CLI transcripts, logins, shell history, and AIDE session state stay inside this project's .aide/ directory. Click to manage environment mode in Settings."
          >
            Isolated
          </span>
        )}
        {branch && (
          <span style={sensorStyle} title="Git branch">
            ⎇ {branch}
          </span>
        )}
        {openRelativePath && fileStatus !== '' && (
          <span
            style={sensorStyle}
            title={fileStatus === '?' ? 'Untracked file' : 'File has uncommitted changes'}
          >
            {fileStatus}
          </span>
        )}
        <PlanSensor style={sensorStyle} />
        <AccountLabel info={accountUsage} style={sensorStyle} />
        <UsageLabel info={accountUsage} style={sensorStyle} />
        {shouldShowStaleSkillsSensor(skillsStatus) && skillsStatus && (
          <span
            title={formatStaleSkillsTooltip(skillsStatus.staleCount, skillsStatus.staleDays)}
            onClick={() => setShowSkillsDialog(true)}
            style={{ ...sensorStyle, color: '#ffe066', cursor: 'pointer' }}
          >
            {formatStaleSkillsLabel(skillsStatus.staleCount)}
          </span>
        )}
        {cliModelsSensor && (
          <span
            role="button"
            tabIndex={0}
            title={cliModelsSensor.tooltip}
            onClick={() => {
              void window.editorApi.openCliModelsSettings(cliModelsSensor.targetCliId ?? undefined)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                void window.editorApi.openCliModelsSettings(cliModelsSensor.targetCliId ?? undefined)
              }
            }}
            style={{
              ...sensorStyle,
              color: cliModelsSensor.severity === 'warning' ? '#ffe066' : '#bfe8ff',
              cursor: 'pointer'
            }}
          >
            {cliModelsSensor.label}
          </span>
        )}
      </div>

      {/* Right sensors */}
      <div style={{ display: 'flex', gap: 12, flexShrink: 0, alignItems: 'center' }}>
        {cursorPosition && (
          <span style={sensorStyle} title="Cursor position">
            Ln {cursorPosition.line}, Col {cursorPosition.column}
          </span>
        )}
        {langDisplay && (
          <span style={sensorStyle} title="File language">
            {langDisplay}
          </span>
        )}
        {openRelativePath && (
          <span style={sensorStyle} title="File encoding">
            UTF-8
          </span>
        )}
        {updateStatus?.hasUpdate ? (
          <span
            title={`Version v${updateStatus.latestVersion} is available. Click to view updates.`}
            onClick={() => setShowUpdateDialog(true)}
            style={{ cursor: 'pointer', display: 'flex', gap: 4, alignItems: 'center' }}
          >
            <span style={{ ...sensorStyle, color: '#f44747' }}>v{__APP_VERSION__}</span>
            <span style={{ ...sensorStyle, opacity: 0.6 }}>→</span>
            <span style={{ ...sensorStyle, color: '#4ec9b0' }}>v{updateStatus.latestVersion}</span>
          </span>
        ) : (
          <span style={{ ...sensorStyle, opacity: 0.7 }} title="App version">
            v{__APP_VERSION__}
          </span>
        )}
      </div>

      {showUpdateDialog && updateStatus?.hasUpdate && (
        <UpdateDialog
          status={updateStatus}
          onClose={() => setShowUpdateDialog(false)}
        />
      )}

      {showSkillsDialog && skillsStatus && (
        <StaleSkillsDialog
          scanResult={skillsStatus}
          onRefresh={refreshSkills}
          onClose={() => setShowSkillsDialog(false)}
        />
      )}
    </div>
  )
}
