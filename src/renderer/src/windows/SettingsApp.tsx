import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { SettingsField } from '../../../shared/settingsTypes'
import type { SkillsConfig } from '../../../shared/skillsTypes'
import type {
  CliModelSharingConfig,
  CliModelsState,
  CliModelsStateEntry
} from '../../../shared/cliModelsTypes'
import { maskEmails } from '../../../shared/emailMask'
import { FEATURE_LABEL, FEATURE_NAMES, describeFeatureValue, resolveFeature, withFeatureChoice, type FeatureName, type FeatureSettings } from '../../../shared/features'
import { isValidRemotePeerPin, type RemoteInboundPeerInfo, type RemoteOutboundPeerInfo } from '../../../shared/remotePeers'
import { DEFAULT_STALE_DAYS, MAX_STALE_DAYS, parseStaleDaysInput } from '../components/layout/staleSkillsLogic'
import {
  addCustomAllowedModel,
  buildSharedModelRows,
  formatModelLastChecked,
  groupModelRowsByProvider,
  mergeCliModelsStateSnapshot,
  toggleAllowedModelSelection
} from '../components/layout/cliModelsStatusLogic'
import { loadSettingsAccountIdentifiers, type SettingsAccountTool } from '../../../shared/settingsAccounts'
import {
  cloneSettingsValue,
  createSettingsSaveController,
  type SettingsSaveController
} from '../../../shared/settingsMerge'
import {
  CLI_FONT_SCALE_KEY,
  DEFAULT_CLI_FONT_SCALE,
  DEFAULT_EDITOR_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  computeTerminalFontSize,
  sanitizeFontScale,
  sanitizeFontSize
} from '../../../shared/terminalFont'

interface EditorSettingsConfig {
  swapPanelsOnFocus: boolean
  saveMode: 'auto' | 'ask' | 'readonly'
  fontSize: number
}

interface TerminalSettingsConfig {
  fontSize: number
}

function parseFontSizeInput(raw: string, fallback: number): number {
  const trimmed = raw.trim()
  if (trimmed === '') return sanitizeFontSize(fallback)
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return sanitizeFontSize(fallback)
  return sanitizeFontSize(parsed, fallback)
}

interface ReasoningConfig {
  showPanel: boolean
}

interface PrivacyConfig {
  maskEmails: boolean
  viewerPagesStayInProject: boolean
  viewerPagesNetwork: boolean
}

interface UpdatesConfig {
  notifyFrequency: 'never' | 'daily' | 'weekly' | 'monthly'
}

interface SessionsConfig {
  maxSessionsInPicker: number
  maxRecentProjects: number
}

interface RemoteCustomButton {
  label: string
  send: string
}

interface RemoteButtonRow {
  buttons: RemoteCustomButton[]
}

interface RemoteConfig {
  enabled: boolean
  remoteHost: string
  buttonSize: 'small' | 'medium' | 'large'
  buttonRows: RemoteButtonRow[]
}

interface ToolSettingsEntry {
  toolId: string
  name: string
  fields: SettingsField[]
  values: Record<string, unknown>
}

type AccountToolEntry = SettingsAccountTool

type TabId = 'general' | 'features' | 'cli' | 'remote'

const TABS: { id: TabId; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'features', label: 'Features' },
  { id: 'cli', label: 'CLI Settings' },
  { id: 'remote', label: 'Remote Access' }
]

function isTabId(value: string | null): value is TabId {
  return value === 'general' || value === 'features' || value === 'cli' || value === 'remote'
}

interface ProjectIsolationInfo {
  projectPath: string
  isolated: boolean
}

const FEATURE_NOTE: Record<FeatureName, string> = {
  pipelines: 'The Pipeline tab and the pipeline_* tools of agents.',
  plans: 'The plan views, the plan sensor in the status bar and the plan_* tools. Plans run through pipelines: with pipelines off, the plan autopilot cannot run.',
  agents: 'Inter-agent messaging across AIDE windows and headless subagents (subagent_*) in this project.',
  webView: 'Built-in Web View panel/window for local web apps and web pages, plus the web_view agent tool.'
}

const fieldsetStyle: React.CSSProperties = {
  border: '1px solid #444',
  borderRadius: 4,
  padding: '12px 16px',
  margin: '0 0 14px'
}

const legendStyle: React.CSSProperties = {
  color: '#aaa',
  fontSize: 12,
  padding: '0 6px'
}

const inputStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '6px 8px',
  background: '#2a2a2a',
  border: '1px solid #555',
  borderRadius: 3,
  color: '#ddd',
  fontSize: 13,
  outline: 'none'
}

/**
 * AIDE's instruction to agents on when to use plans and pipelines on their own.
 * AIDE's text is read-only and follows AIDE updates; the user's override
 * replaces it until it is dropped, so an AIDE update is never hidden behind
 * an edited copy.
 */
function WorkInstructionSection({ value, onChange }: {
  value: { aide: string; override: string | null }
  onChange: (override: string | null) => void
}): React.ReactElement {
  const overridden = value.override !== null
  const textareaStyle: React.CSSProperties = { ...inputStyle, minHeight: 84, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.45 }
  return (
    <fieldset style={fieldsetStyle}>
      <legend style={legendStyle}>Agent instruction: plans and pipelines</legend>
      <p style={{ margin: '0 0 8px', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
        AIDE&apos;s MCP server gives this instruction to agents in CLI tabs. It says when an agent turns to
        plans and pipelines on its own; the tools stay available either way. Applies to sessions started after saving.
      </p>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <span style={{ color: '#999', fontSize: 12 }}>AIDE&apos;s instruction{overridden ? ' (not in use)' : ''}</span>
        {!overridden && (
          <button onClick={() => onChange(value.aide)} style={smallBtnStyle}>Override</button>
        )}
      </div>
      <textarea readOnly value={value.aide} style={{ ...textareaStyle, color: overridden ? '#777' : '#ddd', background: '#252525' }} />
      {overridden && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '10px 0 4px' }}>
            <span style={{ color: '#999', fontSize: 12 }}>Your instruction (in use; empty gives agents none)</span>
            <button onClick={() => onChange(null)} style={smallBtnStyle}>Use AIDE&apos;s instruction</button>
          </div>
          <textarea value={value.override ?? ''} onChange={(e) => onChange(e.target.value)} style={textareaStyle} />
        </>
      )}
    </fieldset>
  )
}

const smallBtnStyle: React.CSSProperties = {
  padding: '3px 10px',
  background: '#333',
  border: '1px solid #555',
  borderRadius: 3,
  color: '#ccc',
  fontSize: 12,
  cursor: 'pointer'
}

const dangerBtnStyle: React.CSSProperties = {
  ...smallBtnStyle,
  background: '#2e2020',
  border: '1px solid #6e3b3b',
  color: '#f48771'
}

type PeerPingState =
  | { status: 'testing' }
  | { status: 'ok'; agentCount: number }
  | { status: 'error'; error: string }

function formatPeerTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function RemotePeersSection({ remoteEnabled, active }: { remoteEnabled: boolean; active: boolean }): React.ReactElement {
  const [outbound, setOutbound] = useState<RemoteOutboundPeerInfo[]>([])
  const [inbound, setInbound] = useState<RemoteInboundPeerInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [pingStates, setPingStates] = useState<Record<string, PeerPingState>>({})

  const [peerName, setPeerName] = useState('')
  const [peerUrl, setPeerUrl] = useState('')
  const [peerPin, setPeerPin] = useState('')
  const [pairing, setPairing] = useState(false)
  const [pairError, setPairError] = useState<string | null>(null)
  const [pairSuccess, setPairSuccess] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const outboundIdsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refreshPeers = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const result = await window.settingsApi.listRemotePeers()
      if (!mountedRef.current) return
      setOutbound(result.outbound)
      setInbound(result.inbound)
      outboundIdsRef.current = new Set(result.outbound.map((p) => p.id))
    } catch (err) {
      if (!mountedRef.current) return
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (active) void refreshPeers()
  }, [active, refreshPeers])

  const handleTestPeer = async (peer: RemoteOutboundPeerInfo): Promise<void> => {
    setActionError(null)
    setPingStates((prev) => ({ ...prev, [peer.id]: { status: 'testing' } }))
    try {
      const res = await window.settingsApi.pingRemotePeer(peer.id)
      if (!mountedRef.current || !outboundIdsRef.current.has(peer.id)) return
      if (res.ok) {
        setPingStates((prev) => ({ ...prev, [peer.id]: { status: 'ok', agentCount: res.agentCount } }))
      } else {
        setPingStates((prev) => ({ ...prev, [peer.id]: { status: 'error', error: res.error } }))
      }
    } catch (err) {
      if (!mountedRef.current || !outboundIdsRef.current.has(peer.id)) return
      setPingStates((prev) => ({
        ...prev,
        [peer.id]: { status: 'error', error: err instanceof Error ? err.message : String(err) }
      }))
    }
  }

  const handleRemoveOutbound = async (peer: RemoteOutboundPeerInfo): Promise<void> => {
    setActionError(null)
    setBusyId(peer.id)
    try {
      const res = await window.settingsApi.removeOutboundPeer(peer.id)
      if (!mountedRef.current) return
      if (!res.ok) {
        setActionError(`Could not remove peer "${peer.name}": ${res.error}`)
        return
      }
      setPingStates((prev) => {
        if (!(peer.id in prev)) return prev
        const next = { ...prev }
        delete next[peer.id]
        return next
      })
      await refreshPeers()
    } catch (err) {
      if (!mountedRef.current) return
      setActionError(`Could not remove peer "${peer.name}": ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      if (mountedRef.current) setBusyId(null)
    }
  }

  const handleRevokeInbound = async (client: RemoteInboundPeerInfo): Promise<void> => {
    setActionError(null)
    setBusyId(client.id)
    try {
      const res = await window.settingsApi.revokeInboundPeer(client.id)
      if (!mountedRef.current) return
      if (!res.ok) {
        setActionError(`Could not revoke client "${client.name}": ${res.error}`)
        return
      }
      await refreshPeers()
    } catch (err) {
      if (!mountedRef.current) return
      setActionError(`Could not revoke client "${client.name}": ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      if (mountedRef.current) setBusyId(null)
    }
  }

  const handlePairSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (pairing) return
    const name = peerName.trim()
    const url = peerUrl.trim()
    const pin = peerPin
    if (!name || !url || !pin) {
      setPairError('Name, Host:Port, and 6-digit PIN are required.')
      setPairSuccess(null)
      return
    }
    if (!isValidRemotePeerPin(pin)) {
      setPairError('PIN must be exactly 6 digits.')
      setPairSuccess(null)
      return
    }

    setPairing(true)
    setPairError(null)
    setPairSuccess(null)
    setActionError(null)
    try {
      const res = await window.settingsApi.pairRemotePeer({ name, url, pin })
      if (!mountedRef.current) return
      if (!res.ok) {
        setPairError(res.error)
        return
      }
      setPeerName('')
      setPeerUrl('')
      setPeerPin('')
      setPairSuccess(`Paired with "${res.peer.name}" (${res.peer.url}).`)
      await refreshPeers()
    } catch (err) {
      if (!mountedRef.current) return
      setPairError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current) setPairing(false)
    }
  }

  const pinValid = isValidRemotePeerPin(peerPin)
  const showPinFormatHint = peerPin.length > 0 && !pinValid
  const canPair = !pairing && Boolean(peerName.trim() && peerUrl.trim() && pinValid)

  return (
    <fieldset style={fieldsetStyle}>
      <legend style={legendStyle}>Remote Peers (Cross-PC Agents)</legend>

      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, marginBottom: 10 }}>
        <p style={{ margin: 0, fontSize: 11, color: '#777', lineHeight: 1.5 }}>
          Pair with other AIDE machines to list and message their agents using <code style={{ color: '#aaa' }}>@peer:project:tab</code>.
          Pairing, removal, and revocation apply immediately.
        </p>
        <button
          type="button"
          onClick={() => { void refreshPeers() }}
          disabled={loading}
          style={{ ...smallBtnStyle, flexShrink: 0, opacity: loading ? 0.6 : 1 }}
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {loadError && (
        <p style={{ margin: '0 0 10px', fontSize: 12, color: '#f48771' }}>
          Failed to load remote peers: {loadError}
        </p>
      )}
      {actionError && (
        <p style={{ margin: '0 0 10px', fontSize: 12, color: '#f48771' }}>
          {actionError}
        </p>
      )}

      {/* Outbound peers */}
      <div style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: '#d4d4d4', marginBottom: 6 }}>
          Connected Peers (outbound)
        </div>

        {!loading && outbound.length === 0 && (
          <p style={{ margin: '0 0 10px', fontSize: 12, color: '#777' }}>
            No remote peers connected yet.
          </p>
        )}

        {outbound.map((peer) => {
          const ping = pingStates[peer.id]
          const isTesting = ping?.status === 'testing'
          const isBusy = busyId === peer.id
          return (
            <div
              key={peer.id}
              style={{
                border: '1px solid #333',
                borderRadius: 3,
                padding: '8px 10px',
                marginBottom: 6,
                background: '#242424'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, color: '#e0e0e0', wordBreak: 'break-word' }}>{peer.name}</div>
                  <div style={{ fontSize: 11, color: '#999', fontFamily: 'monospace', wordBreak: 'break-all' }}>{peer.url}</div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => { void handleTestPeer(peer) }}
                    disabled={isTesting || isBusy}
                    style={{ ...smallBtnStyle, opacity: isTesting || isBusy ? 0.6 : 1 }}
                  >
                    {isTesting ? 'Testing…' : 'Test'}
                  </button>
                  <button
                    type="button"
                    onClick={() => { void handleRemoveOutbound(peer) }}
                    disabled={isBusy}
                    style={{ ...dangerBtnStyle, opacity: isBusy ? 0.6 : 1 }}
                  >
                    Remove
                  </button>
                </div>
              </div>
              {ping?.status === 'ok' && (
                <div style={{ marginTop: 6, fontSize: 11, color: '#4ec9b0' }}>
                  Online — {ping.agentCount} {ping.agentCount === 1 ? 'agent' : 'agents'}
                </div>
              )}
              {ping?.status === 'error' && (
                <div style={{ marginTop: 6, fontSize: 11, color: '#f48771', wordBreak: 'break-word' }}>
                  Error: {ping.error}
                </div>
              )}
            </div>
          )
        })}

        {/* Inline Add Peer form */}
        <form
          onSubmit={(e) => { void handlePairSubmit(e) }}
          style={{
            border: '1px solid #333',
            borderRadius: 3,
            padding: '10px',
            marginTop: 8,
            background: '#222'
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600, color: '#ccc', marginBottom: 8 }}>Add Peer</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
            <div style={{ flex: '1 1 110px', minWidth: 110 }}>
              <label htmlFor="remote-peer-name" style={{ display: 'block', marginBottom: 3, color: '#999', fontSize: 11 }}>Name</label>
              <input
                id="remote-peer-name"
                type="text"
                placeholder="e.g. linux-vm"
                maxLength={32}
                value={peerName}
                onChange={(e) => {
                  setPeerName(e.target.value)
                  if (pairError) setPairError(null)
                  if (pairSuccess) setPairSuccess(null)
                }}
                style={inputStyle}
              />
            </div>
            <div style={{ flex: '1.5 1 160px', minWidth: 150 }}>
              <label htmlFor="remote-peer-url" style={{ display: 'block', marginBottom: 3, color: '#999', fontSize: 11 }}>Host:Port</label>
              <input
                id="remote-peer-url"
                type="text"
                placeholder="192.168.1.50:3847"
                value={peerUrl}
                onChange={(e) => {
                  setPeerUrl(e.target.value)
                  if (pairError) setPairError(null)
                  if (pairSuccess) setPairSuccess(null)
                }}
                style={inputStyle}
              />
            </div>
            <div style={{ flex: '0 1 110px', minWidth: 96 }}>
              <label htmlFor="remote-peer-pin" style={{ display: 'block', marginBottom: 3, color: '#999', fontSize: 11 }}>6-digit PIN</label>
              <input
                id="remote-peer-pin"
                type="text"
                inputMode="numeric"
                pattern="[0-9]{6}"
                autoComplete="off"
                placeholder="123456"
                maxLength={12}
                value={peerPin}
                onChange={(e) => {
                  setPeerPin(e.target.value.trim())
                  if (pairError) setPairError(null)
                  if (pairSuccess) setPairSuccess(null)
                }}
                style={{ ...inputStyle, fontFamily: 'monospace' }}
              />
            </div>
          </div>
          {showPinFormatHint && (
            <p style={{ margin: '0 0 8px', fontSize: 11, color: '#f5a623' }}>
              PIN must be exactly 6 digits.
            </p>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <button
              type="submit"
              disabled={!canPair}
              style={{
                padding: '5px 14px',
                background: '#0e639c',
                border: 'none',
                borderRadius: 3,
                color: '#fff',
                fontSize: 12,
                cursor: canPair ? 'pointer' : 'default',
                opacity: canPair ? 1 : 0.55
              }}
            >
              {pairing ? 'Pairing…' : 'Pair'}
            </button>
            <span style={{ fontSize: 11, color: '#777' }}>
              Enter the 6-digit PIN shown in the remote AIDE&apos;s Remote Connect dialog.
            </span>
          </div>
          {pairError && (
            <p style={{ margin: '8px 0 0', fontSize: 12, color: '#f48771', wordBreak: 'break-word' }}>{pairError}</p>
          )}
          {pairSuccess && (
            <p style={{ margin: '8px 0 0', fontSize: 12, color: '#4ec9b0', wordBreak: 'break-word' }}>{pairSuccess}</p>
          )}
        </form>
      </div>

      {/* Inbound authorized clients */}
      <div style={{ borderTop: '1px solid #333', paddingTop: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: '#d4d4d4', marginBottom: 6 }}>
          Authorized Clients (inbound)
        </div>

        {!remoteEnabled && (
          <p style={{ margin: '0 0 8px', fontSize: 11, color: '#f5a623', lineHeight: 1.5 }}>
            Enable &quot;Allow remote connect&quot; above so other AIDE machines can pair with this PC.
          </p>
        )}

        {!loading && inbound.length === 0 && (
          <p style={{ margin: 0, fontSize: 12, color: '#777' }}>
            No remote clients authorized.
          </p>
        )}

        {inbound.map((client) => {
          const isBusy = busyId === client.id
          return (
            <div
              key={client.id}
              style={{
                border: '1px solid #333',
                borderRadius: 3,
                padding: '8px 10px',
                marginBottom: 6,
                background: '#242424',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, color: '#e0e0e0', wordBreak: 'break-word' }}>{client.name}</div>
                <div style={{ fontSize: 11, color: '#888', lineHeight: 1.4 }}>
                  Paired: {formatPeerTimestamp(client.pairedAt)}
                  {' · '}
                  {client.lastUsedAt ? `Last used: ${formatPeerTimestamp(client.lastUsedAt)}` : 'Last used: Never'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => { void handleRevokeInbound(client) }}
                disabled={isBusy}
                style={{ ...dangerBtnStyle, flexShrink: 0, opacity: isBusy ? 0.6 : 1 }}
              >
                Revoke
              </button>
            </div>
          )
        })}
      </div>
    </fieldset>
  )
}

/**
 * Feature switches: the global part for every project, and this user's choice for the
 * project whose window opened Settings. The project layer (`features` in aide/config.json)
 * has no UI; it shows here as what a project inherits.
 */
function FeaturesSection({ value, onChange }: {
  value: FeatureSettings
  onChange: (value: FeatureSettings) => void
}): React.ReactElement {
  const noteStyle: React.CSSProperties = { margin: '0 0 10px', fontSize: 11, color: '#777', lineHeight: 1.5 }
  const project = value.project
  return (
    <>
      <p style={noteStyle}>
        A switch that is off hides its views and its MCP tools; nothing on disk is deleted (aide/plans/
        and the run history stay and come back when it is on again). Views change when you save; agents get the change
        in CLI sessions started after saving, since a session reads its tool list when it starts.
      </p>
      <fieldset style={fieldsetStyle}>
        <legend style={legendStyle}>All projects</legend>
        {FEATURE_NAMES.map((name) => {
          const on = resolveFeature({ global: value.global }, name, 'global').on
          return (
            <label key={name} style={{ display: 'flex', alignItems: 'baseline', gap: 8, cursor: 'pointer', marginBottom: 8 }}>
              <input type="checkbox" checked={on} onChange={(e) => onChange({ ...value, global: withFeatureChoice(value.global, name, e.target.checked ? 'default' : 'off') })} />
              <span>
                {FEATURE_LABEL[name]}
                <span style={{ display: 'block', color: '#777', fontSize: 11 }}>{FEATURE_NOTE[name]}</span>
              </span>
            </label>
          )
        })}
        <p style={{ ...noteStyle, margin: 0 }}>A project that sets a switch in its aide/config.json keeps its value, and your choice for a project below wins over both.</p>
      </fieldset>
      <fieldset style={fieldsetStyle}>
        <legend style={legendStyle}>This project{project ? ` — ${project.path}` : ''}</legend>
        {!project && <p style={{ ...noteStyle, margin: 0 }}>Open Settings from a project window to choose switches for that project.</p>}
        {project && FEATURE_NAMES.map((name) => {
          const inherited = resolveFeature({ global: value.global, project: project.config }, name, 'project')
          const choice = project.personal[name] === undefined ? 'default' : project.personal[name] ? 'on' : 'off'
          return (
            <div key={name} style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
              <span style={{ width: 120, flexShrink: 0 }}>{FEATURE_LABEL[name]}</span>
              <select
                value={choice}
                onChange={(e) => onChange({ ...value, project: { ...project, personal: withFeatureChoice(project.personal, name, e.target.value as 'default' | 'on' | 'off') } })}
                style={{ ...inputStyle, width: 'auto' }}
              >
                <option value="default">Default</option>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
              <span style={{ color: '#888', fontSize: 12 }}>Default: {describeFeatureValue(inherited)}</span>
            </div>
          )
        })}
        {project && <p style={{ ...noteStyle, margin: 0 }}>
          Your choice for this project only; Default follows the project&apos;s aide/config.json when it sets the switch, else the global part.
        </p>}
      </fieldset>
    </>
  )
}

function SharedModelsSection({
  entry,
  refreshing,
  busy,
  actionError,
  onUpdateConfig,
  onRefresh,
  onMarkSeen
}: {
  entry: CliModelsStateEntry
  refreshing: boolean
  busy: boolean
  actionError: string | null
  onUpdateConfig: (patch: Partial<CliModelSharingConfig>) => void
  onRefresh: () => void
  onMarkSeen: () => void
}): React.ReactElement {
  const [searchQuery, setSearchQuery] = useState('')
  const [customModelInput, setCustomModelInput] = useState('')

  const allRows = buildSharedModelRows(entry)
  const filteredRows = searchQuery.trim() ? buildSharedModelRows(entry, searchQuery) : allRows
  const groups = groupModelRowsByProvider(filteredRows)
  const showProviderHeaders = groups.some((g) => g.provider !== null)

  const handleAddCustom = (): void => {
    const { nextConfig, addedId } = addCustomAllowedModel(entry.config, customModelInput)
    if (!addedId) return
    onUpdateConfig(nextConfig)
    setCustomModelInput('')
  }

  return (
    <div
      style={{
        background: '#222',
        border: '1px solid #333',
        borderRadius: 3,
        padding: '10px 12px',
        marginTop: 12
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: 8
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: '#d4d4d4' }}>
            Shared Models (Allowlist)
          </span>
          {entry.missingAllowedModels.length > 0 && (
            <span
              style={{
                fontSize: 10,
                padding: '1px 6px',
                borderRadius: 3,
                background: 'rgba(245, 166, 35, 0.16)',
                border: '1px solid #f5a623',
                color: '#f5a623'
              }}
            >
              {entry.missingAllowedModels.length} missing
            </span>
          )}
          {entry.newModelIds.length > 0 && (
            <span
              style={{
                fontSize: 10,
                padding: '1px 6px',
                borderRadius: 3,
                background: 'rgba(79, 195, 247, 0.16)',
                border: '1px solid #4fc3f7',
                color: '#9cdcfe'
              }}
            >
              +{entry.newModelIds.length} new
            </span>
          )}
        </div>
        <span style={{ fontSize: 11, color: '#777' }}>
          Changes apply immediately.
        </span>
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: 4 }}>
        <input
          type="checkbox"
          checked={entry.config.restrictModels}
          onChange={(e) => onUpdateConfig({ restrictModels: e.target.checked })}
        />
        <span>Restrict subagents &amp; pipelines to selected models</span>
      </label>
      <p style={{ margin: '0 0 8px 22px', fontSize: 11, color: '#777', lineHeight: 1.45 }}>
        CLI default is always allowed; when off, all models are allowed.
        {entry.config.restrictModels && entry.config.allowedModels.length === 0 && (
          <span style={{ display: 'block', color: '#9cdcfe', marginTop: 2 }}>
            No models selected — restricted to CLI default only.
          </span>
        )}
      </p>

      {entry.supportsAutoCheck && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: 8 }}>
          <input
            type="checkbox"
            checked={entry.config.autoCheckModels}
            onChange={(e) => onUpdateConfig({ autoCheckModels: e.target.checked })}
          />
          <span>Check for model updates automatically</span>
        </label>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          marginBottom: 8
        }}
      >
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          style={{
            ...smallBtnStyle,
            opacity: refreshing ? 0.6 : 1,
            cursor: refreshing ? 'default' : 'pointer'
          }}
        >
          {refreshing ? 'Refreshing...' : 'Refresh models'}
        </button>
        {entry.newModelIds.length > 0 && (
          <button
            type="button"
            onClick={onMarkSeen}
            disabled={busy}
            style={{
              ...smallBtnStyle,
              border: '1px solid #4fc3f7',
              color: '#9cdcfe',
              opacity: busy ? 0.6 : 1,
              cursor: busy ? 'default' : 'pointer'
            }}
          >
            Mark new as seen
          </button>
        )}
        <span style={{ fontSize: 11, color: '#888' }}>
          {formatModelLastChecked(entry.lastCheckedAt, entry.source)}
        </span>
      </div>

      {entry.lastError && (
        <p style={{ margin: '0 0 8px', fontSize: 11, color: '#f48771', lineHeight: 1.4, wordBreak: 'break-word' }}>
          Last refresh failed: {entry.lastError}
        </p>
      )}
      {actionError && actionError !== entry.lastError && (
        <p style={{ margin: '0 0 8px', fontSize: 11, color: '#f48771', lineHeight: 1.4, wordBreak: 'break-word' }}>
          {actionError}
        </p>
      )}

      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
        <input
          type="text"
          placeholder="Filter models..."
          aria-label={`Filter ${entry.cliName} models`}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          style={{ ...inputStyle, fontSize: 12, padding: '4px 8px' }}
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            style={{ ...smallBtnStyle, padding: '4px 8px', flexShrink: 0 }}
          >
            Clear
          </button>
        )}
      </div>

      <div
        style={{
          maxHeight: 220,
          overflowY: 'auto',
          background: '#242424',
          border: '1px solid #333',
          borderRadius: 3,
          marginBottom: 8
        }}
      >
        {allRows.length === 0 ? (
          <div style={{ padding: '8px 10px', fontSize: 11, color: '#777' }}>
            No models cached yet. Click &quot;Refresh models&quot; or add a custom model ID below.
          </div>
        ) : filteredRows.length === 0 ? (
          <div style={{ padding: '8px 10px', fontSize: 11, color: '#777' }}>
            No models match &quot;{searchQuery.trim()}&quot;.
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.provider ?? '__ungrouped__'}>
              {showProviderHeaders && (
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    color: '#9cdcfe',
                    background: '#1f1f1f',
                    padding: '4px 8px',
                    borderBottom: '1px solid #333',
                    position: 'sticky',
                    top: 0
                  }}
                >
                  {group.provider ?? 'Other'}
                </div>
              )}
              {group.rows.map((row) => {
                const showDisplayName = Boolean(row.name && row.name !== row.id)
                return (
                  <label
                    key={row.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '5px 8px',
                      borderBottom: '1px solid #2c2c2c',
                      cursor: 'pointer'
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={row.checked}
                      onChange={(e) =>
                        onUpdateConfig(toggleAllowedModelSelection(entry.config, row.id, e.target.checked))
                      }
                    />
                    <span
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 6,
                        minWidth: 0,
                        flex: 1
                      }}
                    >
                      {showDisplayName && (
                        <span style={{ color: '#e0e0e0', fontSize: 12, wordBreak: 'break-word' }}>
                          {row.name}
                        </span>
                      )}
                      <span
                        style={{
                          fontFamily: 'monospace',
                          fontSize: 11,
                          color: showDisplayName ? '#999' : '#e0e0e0',
                          wordBreak: 'break-all'
                        }}
                      >
                        {row.id}
                      </span>
                      {row.isNew && (
                        <span
                          style={{
                            fontSize: 10,
                            padding: '0 5px',
                            borderRadius: 3,
                            background: 'rgba(79, 195, 247, 0.16)',
                            border: '1px solid #4fc3f7',
                            color: '#9cdcfe',
                            flexShrink: 0
                          }}
                        >
                          New
                        </span>
                      )}
                      {row.unavailable && (
                        <span
                          title="This model was not found in the latest catalog. Uncheck to remove it from the allowlist."
                          style={{
                            fontSize: 10,
                            padding: '0 5px',
                            borderRadius: 3,
                            background: 'rgba(245, 166, 35, 0.16)',
                            border: '1px solid #f5a623',
                            color: '#f5a623',
                            flexShrink: 0
                          }}
                        >
                          Unavailable
                        </span>
                      )}
                    </span>
                  </label>
                )
              })}
            </div>
          ))
        )}
      </div>

      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <input
          type="text"
          placeholder="Add custom model ID (e.g. pinned model slug)"
          aria-label={`Custom model ID for ${entry.cliName}`}
          value={customModelInput}
          onChange={(e) => setCustomModelInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              handleAddCustom()
            }
          }}
          style={{ ...inputStyle, fontSize: 12, padding: '4px 8px', fontFamily: 'monospace' }}
        />
        <button
          type="button"
          onClick={handleAddCustom}
          disabled={!customModelInput.trim()}
          style={{
            ...smallBtnStyle,
            padding: '4px 12px',
            flexShrink: 0,
            opacity: customModelInput.trim() ? 1 : 0.55,
            cursor: customModelInput.trim() ? 'pointer' : 'default'
          }}
        >
          Add
        </button>
      </div>
    </div>
  )
}

function ToolSettingsSection({
  entry,
  terminalFontSize,
  onChange,
  cliModelsEntry,
  refreshingModels,
  updatingModels,
  modelsActionError,
  onUpdateCliModels,
  onRefreshCliModels,
  onMarkCliModelsSeen,
  fieldsetRef,
  highlighted
}: {
  entry: ToolSettingsEntry
  terminalFontSize: number
  onChange: (values: Record<string, unknown>) => void
  cliModelsEntry?: CliModelsStateEntry
  refreshingModels?: boolean
  updatingModels?: boolean
  modelsActionError?: string | null
  onUpdateCliModels?: (patch: Partial<CliModelSharingConfig>) => void
  onRefreshCliModels?: () => void
  onMarkCliModelsSeen?: () => void
  fieldsetRef?: (el: HTMLFieldSetElement | null) => void
  highlighted?: boolean
}): React.ReactElement | null {
  if (entry.fields.length === 0 && !cliModelsEntry) return null

  return (
    <fieldset
      ref={fieldsetRef}
      id={`cli-section-${entry.toolId}`}
      tabIndex={-1}
      style={{
        ...fieldsetStyle,
        outline: 'none',
        borderColor: highlighted ? '#4fc3f7' : '#444',
        boxShadow: highlighted ? '0 0 0 1px rgba(79, 195, 247, 0.45)' : 'none',
        transition: 'border-color 0.25s ease, box-shadow 0.25s ease'
      }}
    >
      <legend style={legendStyle}>{entry.name}</legend>
      {entry.fields.map((field) => {
        if (field.visibleWhen) {
          const condVal = entry.values[field.visibleWhen.key] ?? entry.fields.find(f => f.key === field.visibleWhen!.key)?.default
          if (condVal !== field.visibleWhen.value) return null
        }
        const val = entry.values[field.key] ?? field.default
        const update = (v: unknown): void => onChange({ ...entry.values, [field.key]: v })

        if (field.type === 'boolean') {
          return (
            <label key={field.key} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: field.disabled ? 'default' : 'pointer', marginBottom: 8, opacity: field.disabled ? 0.5 : 1 }}>
              <input type="checkbox" checked={!!val} disabled={field.disabled} onChange={(e) => update(e.target.checked)} />
              {field.label}
              {field.description && <span style={{ color: '#777', fontSize: 11 }}>{field.description}</span>}
            </label>
          )
        }

        const isFontScaleField = field.key === CLI_FONT_SCALE_KEY

        return (
          <div key={field.key} style={{ marginBottom: 10 }}>
            <label style={{ display: 'block', marginBottom: 4, color: '#999', fontSize: 12 }}>{field.label}</label>
            {field.type === 'select' ? (
              <select
                value={String(val ?? '')}
                onChange={(e) => update(e.target.value)}
                style={{ ...inputStyle }}
              >
                {field.options?.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            ) : (
              <input
                type={field.type === 'password' ? 'password' : field.type === 'number' ? 'number' : 'text'}
                value={String(val ?? '')}
                min={field.type === 'number' ? field.min : undefined}
                max={field.type === 'number' ? field.max : undefined}
                step={field.type === 'number' ? field.step : undefined}
                onChange={(e) => {
                  if (field.type === 'number') {
                    update(e.target.value === '' ? '' : Number(e.target.value))
                  } else {
                    update(e.target.value)
                  }
                }}
                onBlur={isFontScaleField ? () => update(sanitizeFontScale(val, DEFAULT_CLI_FONT_SCALE)) : undefined}
                style={isFontScaleField ? { ...inputStyle, width: 140 } : inputStyle}
              />
            )}
            {isFontScaleField && (
              <p style={{ margin: '4px 0 0', fontSize: 11, color: '#9cdcfe' }}>
                Effective size: {computeTerminalFontSize(terminalFontSize, typeof val === 'number' ? val : undefined)} px
              </p>
            )}
            {field.description && (
              <p style={{ margin: '4px 0 0', fontSize: 11, color: '#777' }}>{field.description}</p>
            )}
          </div>
        )
      })}
      {cliModelsEntry && onUpdateCliModels && onRefreshCliModels && onMarkCliModelsSeen && (
        <SharedModelsSection
          entry={cliModelsEntry}
          refreshing={Boolean(refreshingModels)}
          busy={Boolean(updatingModels)}
          actionError={modelsActionError ?? null}
          onUpdateConfig={onUpdateCliModels}
          onRefresh={onRefreshCliModels}
          onMarkSeen={onMarkCliModelsSeen}
        />
      )}
    </fieldset>
  )
}

export default function SettingsApp(): React.ReactElement {
  const initialSearch = new URLSearchParams(window.location.search)
  const initialTabParam = initialSearch.get('tab')
  const initialSectionParam = initialSearch.get('section')
  const [activeTab, setActiveTab] = useState<TabId>(() => {
    if (isTabId(initialTabParam)) return initialTabParam
    if (initialSectionParam === 'project-environment') return 'general'
    return 'general'
  })
  const [pendingSection, setPendingSection] = useState<string | null>(() => {
    const trimmed = initialSectionParam?.trim()
    return trimmed ? trimmed : null
  })
  const [highlightedCliId, setHighlightedCliId] = useState<string | null>(null)
  const [navigateSeq, setNavigateSeq] = useState(0)
  const [projectIsolation, setProjectIsolation] = useState<ProjectIsolationInfo | null>(null)
  const [projectIsolationLoaded, setProjectIsolationLoaded] = useState(false)
  const [switchingIsolation, setSwitchingIsolation] = useState(false)
  const [isolationError, setIsolationError] = useState<string | null>(null)
  const [isolationNotice, setIsolationNotice] = useState<string | null>(null)
  const projectEnvRef = useRef<HTMLFieldSetElement | null>(null)
  const switchEnvBtnRef = useRef<HTMLButtonElement | null>(null)
  const cliSectionRefs = useRef<Map<string, HTMLFieldSetElement>>(new Map())
  const mountedRef = useRef(true)
  const [cliModelsState, setCliModelsState] = useState<CliModelsState | null>(null)
  const [cliModelsLoaded, setCliModelsLoaded] = useState(false)
  const [refreshingCliIds, setRefreshingCliIds] = useState<Record<string, boolean>>({})
  const [updatingCliIds, setUpdatingCliIds] = useState<Record<string, boolean>>({})
  const [cliModelsActionErrors, setCliModelsActionErrors] = useState<Record<string, string | null>>({})
  const cliModelsUpdateQueuesRef = useRef<Map<string, Promise<void>>>(new Map())
  const cliModelsUpdateSeqRef = useRef<Record<string, number>>({})
  const cliModelsCompletedSeqRef = useRef<Record<string, number>>({})
  const [editorSettings, setEditorSettings] = useState<EditorSettingsConfig>({
    swapPanelsOnFocus: true,
    saveMode: 'ask',
    fontSize: DEFAULT_EDITOR_FONT_SIZE
  })
  const [editorFontSizeInput, setEditorFontSizeInput] = useState(String(DEFAULT_EDITOR_FONT_SIZE))
  const [terminalSettings, setTerminalSettings] = useState<TerminalSettingsConfig>({
    fontSize: DEFAULT_TERMINAL_FONT_SIZE
  })
  const [terminalFontSizeInput, setTerminalFontSizeInput] = useState(String(DEFAULT_TERMINAL_FONT_SIZE))
  const [reasoning, setReasoning] = useState<ReasoningConfig>({ showPanel: false })
  const [privacy, setPrivacy] = useState<PrivacyConfig>({ maskEmails: false, viewerPagesStayInProject: false, viewerPagesNetwork: true })
  const [updates, setUpdates] = useState<UpdatesConfig>({ notifyFrequency: 'daily' })
  const [skills, setSkills] = useState<SkillsConfig>({ staleDays: DEFAULT_STALE_DAYS })
  const [staleDaysInput, setStaleDaysInput] = useState(String(DEFAULT_STALE_DAYS))
  const [sessions, setSessions] = useState<SessionsConfig>({ maxSessionsInPicker: 20, maxRecentProjects: 20 })
  const [remote, setRemote] = useState<RemoteConfig>({ enabled: false, remoteHost: '', buttonSize: 'medium', buttonRows: [] })
  const [initialRemoteEnabled, setInitialRemoteEnabled] = useState(false)
  const [activatedTools, setActivatedTools] = useState<import('../../../shared/cliToolSelection').CliToolOptionItem[]>([])
  const [selectedToolId, setSelectedToolId] = useState('')
  const [toolSettings, setToolSettings] = useState<ToolSettingsEntry[]>([])
  const [accountTools, setAccountTools] = useState<AccountToolEntry[]>([])
  const [accountIdentifiers, setAccountIdentifiers] = useState<Record<string, string | null>>({})
  const [workInstruction, setWorkInstruction] = useState<{ aide: string; override: string | null }>({ aide: '', override: null })
  const [features, setFeatures] = useState<FeatureSettings | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const saveControllerRef = useRef<SettingsSaveController | null>(null)
  if (!saveControllerRef.current) {
    saveControllerRef.current = createSettingsSaveController()
  }

  const refreshAccounts = useCallback(async (): Promise<void> => {
    const tools = await window.settingsApi.getAccountTools()
    setAccountTools(tools)
    const ids = await loadSettingsAccountIdentifiers(tools, (toolId) =>
      window.settingsApi.getLoginIdentifier(toolId)
    )
    setAccountIdentifiers(ids)
  }, [])

  const refreshProjectIsolation = useCallback(async (): Promise<void> => {
    try {
      const info = await window.settingsApi.getProjectIsolation()
      setProjectIsolation(info)
    } catch {
      setProjectIsolation(null)
    } finally {
      setProjectIsolationLoaded(true)
    }
  }, [])

  const refreshActivatedTools = useCallback(async (): Promise<void> => {
    const tools = await window.settingsApi.getActivatedTools()
    setActivatedTools(tools)
    const firstEnabled = tools.find((t) => !t.disabledInProject)
    setSelectedToolId((prev) => {
      if (prev && tools.some((t) => t.id === prev && !t.disabledInProject)) return prev
      return firstEnabled?.id ?? ''
    })
  }, [])

  const mergeCliModelsState = useCallback(
    (prev: CliModelsState | null, next: CliModelsState): CliModelsState =>
      mergeCliModelsStateSnapshot(
        prev,
        next,
        cliModelsUpdateSeqRef.current,
        cliModelsCompletedSeqRef.current
      ),
    []
  )

  const refreshCliModelsState = useCallback(async (): Promise<void> => {
    try {
      const state = await window.settingsApi.getCliModelsState()
      if (mountedRef.current) {
        setCliModelsState((prev) => mergeCliModelsState(prev, state))
      }
    } catch {
      // Preserve last known state on transient IPC failure
    } finally {
      if (mountedRef.current) {
        setCliModelsLoaded(true)
      }
    }
  }, [mergeCliModelsState])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const controller = saveControllerRef.current!
    window.settingsApi.getEditorConfig().then((cfg) => {
      const fontSize = sanitizeFontSize(cfg.fontSize, DEFAULT_EDITOR_FONT_SIZE)
      const normalized = { ...cfg, fontSize }
      controller.setBaselineSection('editor', normalized)
      setEditorSettings(normalized)
      setEditorFontSizeInput(String(fontSize))
    })
    window.settingsApi.getTerminalConfig().then((cfg) => {
      const fontSize = sanitizeFontSize(cfg.fontSize, DEFAULT_TERMINAL_FONT_SIZE)
      const normalized = { fontSize }
      controller.setBaselineSection('terminal', normalized)
      setTerminalSettings(normalized)
      setTerminalFontSizeInput(String(fontSize))
    })
    window.settingsApi.getReasoningConfig().then((cfg) => {
      controller.setBaselineSection('reasoning', cfg)
      setReasoning(cfg)
    })
    window.settingsApi.getPrivacyConfig().then((cfg) => {
      controller.setBaselineSection('privacy', cfg)
      setPrivacy(cfg)
    })
    window.settingsApi.getWorkInstruction().then((wi) => {
      controller.setBaselineSection('workInstructionOverride', wi.override)
      setWorkInstruction(wi)
    })
    window.settingsApi.getFeatures().then((f) => {
      controller.setBaselineSection('features', f)
      setFeatures(f)
    })
    window.settingsApi.getUpdatesConfig().then((cfg) => {
      controller.setBaselineSection('updates', cfg)
      setUpdates(cfg)
    })
    window.settingsApi.getSkillsConfig().then((cfg) => {
      controller.setBaselineSection('skills', cfg)
      setSkills(cfg)
      setStaleDaysInput(String(cfg.staleDays))
    })
    window.settingsApi.getSessionsConfig().then((cfg) => {
      controller.setBaselineSection('sessions', cfg)
      setSessions(cfg)
    })
    window.settingsApi.getRemoteConfig().then((cfg) => {
      controller.setBaselineSection('remote', cfg)
      setRemote(cfg)
      setInitialRemoteEnabled(cfg.enabled)
    })
    void refreshActivatedTools()
    window.settingsApi.getToolSettings().then((entries) => {
      controller.setBaselineSection(
        'toolSettings',
        entries.map((e) => ({
          toolId: e.toolId,
          values: cloneSettingsValue(e.values)
        }))
      )
      setToolSettings(entries)
    })
    void refreshAccounts()
    void refreshProjectIsolation()
    void refreshCliModelsState()
    const unsubscribeCliModels = window.settingsApi.onCliModelsStatusChanged(() => {
      void refreshCliModelsState()
    })
    const unsubscribeNavigate = window.settingsApi.onNavigate((target) => {
      if (target.tab && isTabId(target.tab)) {
        setActiveTab(target.tab)
      } else if (target.section === 'project-environment') {
        setActiveTab('general')
      }
      const section = target.section?.trim()
      if (section) {
        setPendingSection(section)
        setNavigateSeq((n) => n + 1)
      }
    })
    const onFocus = (): void => {
      void refreshAccounts()
      void refreshProjectIsolation()
      void refreshCliModelsState()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      unsubscribeCliModels()
      unsubscribeNavigate()
      window.removeEventListener('focus', onFocus)
    }
  }, [refreshAccounts, refreshActivatedTools, refreshCliModelsState, refreshProjectIsolation])

  useEffect(() => {
    if (activeTab !== 'general' || pendingSection !== 'project-environment') return
    const sectionEl = projectEnvRef.current
    if (!sectionEl) return
    sectionEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    const focusTarget = switchEnvBtnRef.current ?? sectionEl
    focusTarget.focus()
    setPendingSection(null)
  }, [activeTab, pendingSection, navigateSeq, projectIsolationLoaded])

  useEffect(() => {
    if (activeTab !== 'cli' || !pendingSection || !cliModelsLoaded) return
    const sectionEl = cliSectionRefs.current.get(pendingSection)
    if (!sectionEl) return
    sectionEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    sectionEl.focus()
    setHighlightedCliId(pendingSection)
    setPendingSection(null)
  }, [activeTab, pendingSection, navigateSeq, toolSettings, cliModelsLoaded])

  useEffect(() => {
    if (!highlightedCliId) return
    const timer = setTimeout(() => {
      setHighlightedCliId(null)
    }, 2500)
    return () => clearTimeout(timer)
  }, [highlightedCliId, navigateSeq])

  const handleUpdateCliModelSharing = useCallback(
    (toolId: string, patch: Partial<CliModelSharingConfig>): void => {
      setCliModelsActionErrors((prev) => ({ ...prev, [toolId]: null }))
      setCliModelsState((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          clis: prev.clis.map((entry) =>
            entry.cliId === toolId
              ? { ...entry, config: { ...entry.config, ...patch } }
              : entry
          )
        }
      })

      const seq = (cliModelsUpdateSeqRef.current[toolId] ?? 0) + 1
      cliModelsUpdateSeqRef.current[toolId] = seq

      const prevQueue = cliModelsUpdateQueuesRef.current.get(toolId) ?? Promise.resolve()
      const nextQueue = prevQueue
        .catch(() => {})
        .then(async () => {
          try {
            const nextState = await window.settingsApi.updateCliModelSharing(toolId, patch)
            cliModelsCompletedSeqRef.current[toolId] = Math.max(
              cliModelsCompletedSeqRef.current[toolId] ?? 0,
              seq
            )
            if (mountedRef.current && cliModelsUpdateSeqRef.current[toolId] === seq) {
              setCliModelsState((prev) => mergeCliModelsState(prev, nextState))
            }
          } catch (err) {
            if (mountedRef.current && cliModelsUpdateSeqRef.current[toolId] === seq) {
              setCliModelsActionErrors((prev) => ({
                ...prev,
                [toolId]: err instanceof Error ? err.message : String(err)
              }))
              void refreshCliModelsState()
            }
          } finally {
            cliModelsCompletedSeqRef.current[toolId] = Math.max(
              cliModelsCompletedSeqRef.current[toolId] ?? 0,
              seq
            )
          }
        })
      cliModelsUpdateQueuesRef.current.set(toolId, nextQueue)
    },
    [mergeCliModelsState, refreshCliModelsState]
  )

  const handleRefreshCliModels = useCallback(async (toolId: string): Promise<void> => {
    setRefreshingCliIds((prev) => ({ ...prev, [toolId]: true }))
    setCliModelsActionErrors((prev) => ({ ...prev, [toolId]: null }))
    try {
      const { result, state } = await window.settingsApi.refreshCliModels(toolId)
      if (!mountedRef.current) return
      setCliModelsState((prev) => mergeCliModelsState(prev, state))
      if (!result.ok && result.error) {
        const entryError = state.clis.find((c) => c.cliId === toolId)?.lastError
        if (!entryError) {
          setCliModelsActionErrors((prev) => ({ ...prev, [toolId]: result.error }))
        }
      }
    } catch (err) {
      if (!mountedRef.current) return
      setCliModelsActionErrors((prev) => ({
        ...prev,
        [toolId]: err instanceof Error ? err.message : String(err)
      }))
    } finally {
      if (mountedRef.current) {
        setRefreshingCliIds((prev) => ({ ...prev, [toolId]: false }))
      }
    }
  }, [mergeCliModelsState])

  const handleMarkCliModelsSeen = useCallback(async (toolId: string): Promise<void> => {
    setUpdatingCliIds((prev) => ({ ...prev, [toolId]: true }))
    setCliModelsActionErrors((prev) => ({ ...prev, [toolId]: null }))
    try {
      const state = await window.settingsApi.markCliModelsSeen(toolId)
      if (mountedRef.current) {
        setCliModelsState((prev) => mergeCliModelsState(prev, state))
      }
    } catch (err) {
      if (mountedRef.current) {
        setCliModelsActionErrors((prev) => ({
          ...prev,
          [toolId]: err instanceof Error ? err.message : String(err)
        }))
      }
    } finally {
      if (mountedRef.current) {
        setUpdatingCliIds((prev) => ({ ...prev, [toolId]: false }))
      }
    }
  }, [mergeCliModelsState])

  const handleSwitchProjectIsolation = async (): Promise<void> => {
    if (!projectIsolation || switchingIsolation) return
    const targetIsolated = !projectIsolation.isolated
    setSwitchingIsolation(true)
    setIsolationError(null)
    setIsolationNotice(null)
    try {
      const res = await window.settingsApi.switchProjectIsolation(targetIsolated)
      if (res.cancelled) return
      if (!res.ok) {
        setIsolationError(res.error ?? 'Failed to change project environment mode.')
        // Refresh from the actual committed project state so partial failures
        // (e.g. mode switched on disk/live but fresh-tab spawn failed) never leave
        // Settings displaying the previous mode or stale account info.
        await Promise.all([
          refreshProjectIsolation(),
          refreshAccounts(),
          refreshActivatedTools()
        ])
        return
      }
      const nextIsolated = Boolean(res.isolated)
      setProjectIsolation((prev) => (prev ? { ...prev, isolated: nextIsolated } : prev))
      setIsolationNotice(
        nextIsolated
          ? 'Switched to Isolated mode. A fresh terminal session has been started.'
          : 'Switched to Standard mode. A fresh terminal session has been started.'
      )
      await Promise.all([refreshAccounts(), refreshActivatedTools()])
    } catch (err) {
      setIsolationError(
        err instanceof Error ? err.message : String(err)
      )
      await Promise.all([
        refreshProjectIsolation(),
        refreshAccounts(),
        refreshActivatedTools()
      ])
    } finally {
      setSwitchingIsolation(false)
    }
  }

  const handleSave = async (): Promise<void> => {
    const controller = saveControllerRef.current!
    if (controller.isSaving) return
    setSaving(true)
    setSaveError(null)
    try {
      const nextEditor: EditorSettingsConfig = {
        ...editorSettings,
        fontSize: parseFontSizeInput(editorFontSizeInput, editorSettings.fontSize)
      }
      setEditorSettings(nextEditor)
      setEditorFontSizeInput(String(nextEditor.fontSize))

      const nextTerminal: TerminalSettingsConfig = {
        fontSize: parseFontSizeInput(terminalFontSizeInput, terminalSettings.fontSize)
      }
      setTerminalSettings(nextTerminal)
      setTerminalFontSizeInput(String(nextTerminal.fontSize))

      const nextSkills: SkillsConfig = {
        staleDays: parseStaleDaysInput(staleDaysInput, skills.staleDays)
      }
      setSkills(nextSkills)
      setStaleDaysInput(String(nextSkills.staleDays))

      const nextToolSettings = toolSettings.map((entry) => {
        if (!entry.fields.some((f) => f.key === CLI_FONT_SCALE_KEY)) return entry
        return {
          ...entry,
          values: {
            ...entry.values,
            [CLI_FONT_SCALE_KEY]: sanitizeFontScale(entry.values[CLI_FONT_SCALE_KEY], DEFAULT_CLI_FONT_SCALE)
          }
        }
      })
      setToolSettings(nextToolSettings)

      // Advance only the baseline for committed patches — never overwrite live form
      // state so edits made while an async save is pending stay intact and dirty.
      const result = await controller.save(window.settingsApi, {
        editor: nextEditor,
        terminal: nextTerminal,
        reasoning,
        privacy,
        workInstructionOverride: workInstruction.override,
        updates,
        skills: nextSkills,
        sessions,
        remote,
        toolSettings: nextToolSettings.map((entry) => ({ toolId: entry.toolId, values: entry.values })),
        features
      })
      if (!result) return

      if (result.refusal) {
        setSaveError(`Feature switches not saved: ${result.refusal}`)
        return
      }
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setSaveError(`Failed to save settings: ${message}`)
    } finally {
      setSaving(false)
    }
  }

  const handleAskAiRemote = (): void => {
    if (!selectedToolId) return
    const selected = activatedTools.find((t) => t.id === selectedToolId)
    if (!selected || selected.disabledInProject) return
    void window.settingsApi.askAiAboutRemote(selectedToolId)
  }

  const updateToolValues = (toolId: string, values: Record<string, unknown>): void => {
    setToolSettings((prev) =>
      prev.map((e) => (e.toolId === toolId ? { ...e, values } : e))
    )
  }

  const tabBtnStyle = (id: TabId): React.CSSProperties => ({
    padding: '7px 18px',
    background: 'none',
    border: 'none',
    borderBottom: activeTab === id ? '2px solid #0e639c' : '2px solid transparent',
    color: activeTab === id ? '#fff' : '#999',
    fontSize: 13,
    cursor: 'pointer',
    marginBottom: -1,
    outline: 'none'
  })

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', color: '#ccc', fontFamily: 'Segoe UI, sans-serif', fontSize: 13, background: '#1e1e1e' }}>

      {/* Header */}
      <div style={{ flexShrink: 0, padding: '14px 20px 0' }}>
        <h2 style={{ margin: '0 0 10px', fontSize: 15, color: '#e0e0e0' }}>Settings</h2>
        <div style={{ display: 'flex', borderBottom: '1px solid #333' }}>
          {TABS.map((tab) => (
            <button
              key={tab.id}
              onClick={() => {
                setPendingSection(null)
                setActiveTab(tab.id)
              }}
              style={tabBtnStyle(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Scrollable content */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '16px 20px 0' }}>

        {/* General tab */}
        {activeTab === 'general' && (
          <>
            <fieldset
              ref={projectEnvRef}
              id="project-environment"
              tabIndex={-1}
              style={{ ...fieldsetStyle, outline: 'none' }}
            >
              <legend style={legendStyle}>Project Environment (This project)</legend>
              {!projectIsolationLoaded && (
                <p style={{ margin: 0, fontSize: 12, color: '#777' }}>Loading…</p>
              )}
              {projectIsolationLoaded && !projectIsolation && (
                <p style={{ margin: 0, fontSize: 12, color: '#777', lineHeight: 1.5 }}>
                  Open Settings from a project window to view or change that project&apos;s environment mode.
                </p>
              )}
              {projectIsolationLoaded && projectIsolation && (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontWeight: 600, color: '#e0e0e0' }}>Current mode:</span>
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            padding: '1px 7px',
                            borderRadius: 3,
                            background: projectIsolation.isolated ? 'rgba(0, 122, 204, 0.25)' : '#2b2b2b',
                            border: projectIsolation.isolated ? '1px solid #0e639c' : '1px solid #555',
                            color: projectIsolation.isolated ? '#75beff' : '#ccc'
                          }}
                        >
                          {projectIsolation.isolated ? 'Isolated' : 'Standard'}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: '#888', marginTop: 3, wordBreak: 'break-all' }}>
                        {projectIsolation.projectPath}
                      </div>
                    </div>
                    <button
                      ref={switchEnvBtnRef}
                      type="button"
                      disabled={switchingIsolation}
                      onClick={() => { void handleSwitchProjectIsolation() }}
                      style={{
                        ...(projectIsolation.isolated ? dangerBtnStyle : smallBtnStyle),
                        flexShrink: 0,
                        padding: '5px 12px',
                        opacity: switchingIsolation ? 0.6 : 1,
                        cursor: switchingIsolation ? 'default' : 'pointer'
                      }}
                    >
                      {switchingIsolation
                        ? 'Switching…'
                        : projectIsolation.isolated
                          ? 'Switch to Standard Mode…'
                          : 'Switch to Isolated Mode…'}
                    </button>
                  </div>
                  <p style={{ margin: 0, fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                    {projectIsolation.isolated
                      ? "Isolated mode keeps CLI transcripts, logins, shell history, toolbar profiles, and AIDE session state inside this project's .aide/ folder without writing to global AIDE state."
                      : 'Standard mode shares your system CLI profiles, logins, and global AIDE state (Recent Projects and session history).'}
                  </p>
                  {isolationError && (
                    <p style={{ margin: '8px 0 0', fontSize: 12, color: '#f48771', lineHeight: 1.4 }}>
                      {isolationError}
                    </p>
                  )}
                  {isolationNotice && (
                    <p style={{ margin: '8px 0 0', fontSize: 12, color: '#4ec9b0', lineHeight: 1.4 }}>
                      {isolationNotice}
                    </p>
                  )}
                </>
              )}
            </fieldset>

            {accountTools.length > 0 && (
              <fieldset style={fieldsetStyle}>
                <legend style={legendStyle}>
                  {projectIsolation?.isolated ? 'Accounts (This project — Isolated)' : 'Accounts'}
                </legend>
                {accountTools.map((tool) => (
                  <div key={tool.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                    <span style={{ fontWeight: 600, color: '#d4d4d4' }}>{tool.name}</span>
                    <span style={{ fontSize: 12, color: '#999' }}>
                      {(() => {
                        const identifier = accountIdentifiers[tool.id]
                        if (!identifier) return 'Not logged in'
                        return privacy.maskEmails ? maskEmails(identifier) : identifier
                      })()}
                    </span>
                  </div>
                ))}
              </fieldset>
            )}

            <fieldset style={fieldsetStyle}>
              <legend style={legendStyle}>Editor</legend>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: 6 }}>
                <input
                  type="checkbox"
                  checked={editorSettings.swapPanelsOnFocus}
                  onChange={(e) => setEditorSettings({ ...editorSettings, swapPanelsOnFocus: e.target.checked })}
                />
                Resize panels on focus change
              </label>
              <p style={{ margin: '0 0 12px', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                When on, clicking the editor or terminal expands it to the active share (saved per project) and keeps the
                terminal width fixed while unfocused. Dragging the divider so the inactive panel exceeds 50% turns this off
                automatically; when off, the terminal always fits its visible area.
              </p>
              <div style={{ marginBottom: 12 }}>
                <label style={{ display: 'block', marginBottom: 4, color: '#999', fontSize: 12 }}>
                  Default save mode
                </label>
                <select
                  value={editorSettings.saveMode}
                  title="Global default save mode for projects without a per-project override. You can also override this per project in the file editor header next to the Diff button."
                  onChange={(e) => setEditorSettings({ ...editorSettings, saveMode: e.target.value as EditorSettingsConfig['saveMode'] })}
                  style={{ ...inputStyle }}
                >
                  <option value="ask">Ask before saving</option>
                  <option value="auto">Auto-save</option>
                  <option value="readonly">Read-only</option>
                </select>
                <p style={{ margin: '4px 0 0', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                  Default for all projects. Can be overridden per project in the file editor header next to the Diff button.
                </p>
              </div>
              <div style={{ marginBottom: 4 }}>
                <label
                  htmlFor="settings-editor-font-size"
                  style={{ display: 'block', marginBottom: 4, color: '#999', fontSize: 12 }}
                >
                  Font size (px)
                </label>
                <input
                  id="settings-editor-font-size"
                  type="number"
                  min={MIN_FONT_SIZE}
                  max={MAX_FONT_SIZE}
                  step={1}
                  value={editorFontSizeInput}
                  onChange={(e) => {
                    const raw = e.target.value
                    setEditorFontSizeInput(raw)
                    if (raw.trim() !== '') {
                      const parsed = Number(raw)
                      if (Number.isFinite(parsed)) {
                        setEditorSettings((prev) => ({ ...prev, fontSize: sanitizeFontSize(parsed, prev.fontSize) }))
                      }
                    }
                  }}
                  onBlur={() => {
                    const normalized = parseFontSizeInput(editorFontSizeInput, editorSettings.fontSize)
                    setEditorSettings((prev) => ({ ...prev, fontSize: normalized }))
                    setEditorFontSizeInput(String(normalized))
                  }}
                  style={{ ...inputStyle, width: 140 }}
                />
                <p style={{ margin: '4px 0 0', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                  Code editor font size ({MIN_FONT_SIZE}–{MAX_FONT_SIZE} px). Updates all open editors immediately on save.
                </p>
              </div>
            </fieldset>

            <fieldset style={fieldsetStyle}>
              <legend style={legendStyle}>Terminal</legend>
              <div style={{ marginBottom: 4 }}>
                <label
                  htmlFor="settings-terminal-font-size"
                  style={{ display: 'block', marginBottom: 4, color: '#999', fontSize: 12 }}
                >
                  Font size (px)
                </label>
                <input
                  id="settings-terminal-font-size"
                  type="number"
                  min={MIN_FONT_SIZE}
                  max={MAX_FONT_SIZE}
                  step={1}
                  value={terminalFontSizeInput}
                  onChange={(e) => {
                    const raw = e.target.value
                    setTerminalFontSizeInput(raw)
                    if (raw.trim() !== '') {
                      const parsed = Number(raw)
                      if (Number.isFinite(parsed)) {
                        setTerminalSettings({ fontSize: sanitizeFontSize(parsed, terminalSettings.fontSize) })
                      }
                    }
                  }}
                  onBlur={() => {
                    const normalized = parseFontSizeInput(terminalFontSizeInput, terminalSettings.fontSize)
                    setTerminalSettings({ fontSize: normalized })
                    setTerminalFontSizeInput(String(normalized))
                  }}
                  style={{ ...inputStyle, width: 140 }}
                />
                <p style={{ margin: '4px 0 0', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                  Base font size for terminal tabs ({MIN_FONT_SIZE}–{MAX_FONT_SIZE} px). Individual CLIs can adjust this with a percentage scale in CLI Settings.
                </p>
              </div>
            </fieldset>

            <fieldset style={fieldsetStyle}>
              <legend style={legendStyle}>Privacy</legend>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: 8 }}>
                <input
                  type="checkbox"
                  checked={privacy.maskEmails}
                  onChange={(e) => setPrivacy({ ...privacy, maskEmails: e.target.checked })}
                />
                Hide account emails
              </label>
              <p style={{ margin: 0, fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                Shows ***@****.*** instead of account emails in AIDE and on the remote pages.<br />
                The Account Manager still shows them. Output of the CLIs in terminals is not changed.
              </p>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', margin: '12px 0 8px' }}>
                <input
                  type="checkbox"
                  checked={privacy.viewerPagesStayInProject}
                  onChange={(e) => setPrivacy({ ...privacy, viewerPagesStayInProject: e.target.checked })}
                />
                Keep HTML pages in the viewer inside the project
              </label>
              <p style={{ margin: 0, fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                Pages the agent shows in the viewer cannot open websites in their inner frames (embedded maps, videos). Links still open in the browser.<br />
                What a page loads is limited by its Network button either way.
              </p>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', margin: '12px 0 8px' }}>
                <input
                  type="checkbox"
                  checked={privacy.viewerPagesNetwork}
                  onChange={(e) => setPrivacy({ ...privacy, viewerPagesNetwork: e.target.checked })}
                />
                Let HTML pages in the viewer use the network
              </label>
              <p style={{ margin: 0, fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                Where the Network button of a page starts: on, pages load libraries and images from the internet (https);<br />
                off, only files of the project, until you press the button. The button still switches it for the page shown.
              </p>
            </fieldset>

            <fieldset style={fieldsetStyle}>
              <legend style={legendStyle}>Updates</legend>
              <div style={{ marginBottom: 10 }}>
                <label style={{ display: 'block', marginBottom: 4, color: '#999', fontSize: 12 }}>
                  Notify about new versions
                </label>
                <select
                  value={updates.notifyFrequency}
                  onChange={(e) => setUpdates({ ...updates, notifyFrequency: e.target.value as UpdatesConfig['notifyFrequency'] })}
                  style={{ ...inputStyle }}
                >
                  <option value="never">Never</option>
                  <option value="daily">Every day</option>
                  <option value="weekly">Every week</option>
                  <option value="monthly">Every month</option>
                </select>
                <p style={{ margin: '4px 0 0', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                  Updates are always checked daily. This controls how often a notification dialog appears.
                </p>
              </div>
            </fieldset>

            <fieldset style={fieldsetStyle}>
              <legend style={legendStyle}>Skills</legend>
              <div style={{ marginBottom: 4 }}>
                <label
                  htmlFor="settings-skills-stale-days"
                  style={{ display: 'block', marginBottom: 4, color: '#999', fontSize: 12 }}
                >
                  Warn when a skill has not been updated for (days)
                </label>
                <input
                  id="settings-skills-stale-days"
                  type="number"
                  min={0}
                  max={MAX_STALE_DAYS}
                  step={1}
                  value={staleDaysInput}
                  onChange={(e) => {
                    const raw = e.target.value
                    setStaleDaysInput(raw)
                    if (raw.trim() !== '') {
                      const parsed = Number(raw)
                      if (Number.isFinite(parsed) && parsed >= 0) {
                        setSkills({ staleDays: Math.min(MAX_STALE_DAYS, Math.floor(parsed)) })
                      }
                    }
                  }}
                  onBlur={() => {
                    const normalized = parseStaleDaysInput(staleDaysInput, skills.staleDays)
                    setSkills({ staleDays: normalized })
                    setStaleDaysInput(String(normalized))
                  }}
                  style={{ ...inputStyle, width: 140 }}
                />
                <p style={{ margin: '4px 0 0', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                  Skills older than this show a warning in the status bar. Set to 0 to disable.
                </p>
              </div>
            </fieldset>

            <fieldset style={fieldsetStyle}>
              <legend style={legendStyle}>Reasoning</legend>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: 8 }}>
                <input
                  type="checkbox"
                  checked={reasoning.showPanel}
                  onChange={(e) => setReasoning({ ...reasoning, showPanel: e.target.checked })}
                />
                Show reasoning panel
              </label>
              <p style={{ margin: 0, fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                Displays AI reasoning blocks above the log panel.<br />
                Data may be absent if your client requests responses with reasoning disabled.
              </p>
            </fieldset>
          </>
        )}

        {/* Features tab */}
        {activeTab === 'features' && (
          features ? <FeaturesSection value={features} onChange={(value) => { setFeatures(value); setSaveError(null) }} />
            : <p style={{ color: '#777', fontSize: 12 }}>Loading…</p>
        )}

        {/* CLI Settings tab */}
        {activeTab === 'cli' && (
          <>
            <WorkInstructionSection
              value={workInstruction}
              onChange={(override) => setWorkInstruction({ ...workInstruction, override })}
            />
            {toolSettings.length === 0 && (
              <p style={{ color: '#777', fontSize: 12 }}>No CLI tool settings available.</p>
            )}
            {toolSettings.map((entry) => {
              const cliModelsEntry = cliModelsState?.clis.find((c) => c.cliId === entry.toolId)
              return (
                <ToolSettingsSection
                  key={entry.toolId}
                  entry={entry}
                  terminalFontSize={terminalSettings.fontSize}
                  onChange={(values) => updateToolValues(entry.toolId, values)}
                  cliModelsEntry={cliModelsEntry}
                  refreshingModels={Boolean(refreshingCliIds[entry.toolId])}
                  updatingModels={Boolean(updatingCliIds[entry.toolId])}
                  modelsActionError={cliModelsActionErrors[entry.toolId] ?? null}
                  onUpdateCliModels={(patch) => handleUpdateCliModelSharing(entry.toolId, patch)}
                  onRefreshCliModels={() => { void handleRefreshCliModels(entry.toolId) }}
                  onMarkCliModelsSeen={() => { void handleMarkCliModelsSeen(entry.toolId) }}
                  fieldsetRef={(el) => {
                    if (el) {
                      cliSectionRefs.current.set(entry.toolId, el)
                    } else {
                      cliSectionRefs.current.delete(entry.toolId)
                    }
                  }}
                  highlighted={highlightedCliId === entry.toolId}
                />
              )
            })}
          </>
        )}

        {/* Remote Access tab (kept mounted so in-flight pairing state persists across tab switches) */}
        <div style={{ display: activeTab === 'remote' ? undefined : 'none' }}>
            <fieldset style={fieldsetStyle}>
              <legend style={legendStyle}>Connection</legend>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: 4 }}>
                <input
                  type="checkbox"
                  checked={remote.enabled}
                  onChange={(e) => setRemote({ ...remote, enabled: e.target.checked })}
                />
                Allow remote connect
              </label>

              {remote.enabled !== initialRemoteEnabled && (
                <p style={{ margin: '0 0 10px 24px', fontSize: 11, color: '#f5a623', lineHeight: 1.5 }}>
                  Restart all AIDE instances for this change to take effect.
                </p>
              )}

              <div style={{ marginTop: 12, marginBottom: 10 }}>
                <label style={{ display: 'block', marginBottom: 4, color: '#999', fontSize: 12 }}>
                  Remote host (optional)
                </label>
                <input
                  type="text"
                  placeholder="e.g. 100.64.1.5:3847 or abc123.trycloudflare.com"
                  value={remote.remoteHost}
                  onChange={(e) => setRemote({ ...remote, remoteHost: e.target.value })}
                  style={inputStyle}
                />
                <p style={{ margin: '4px 0 0', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                  External address shown as an extra QR code in the Remote Connect dialog.<br />
                  Leave blank to show local network URLs only.
                </p>
              </div>

              {activatedTools.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                  <select
                    value={selectedToolId}
                    onChange={(e) => setSelectedToolId(e.target.value)}
                    style={{ ...inputStyle, width: 'auto', flex: '0 0 auto' }}
                  >
                    {activatedTools.map((t) => (
                      <option
                        key={t.id}
                        value={t.id}
                        disabled={Boolean(t.disabledInProject)}
                        title={t.disabledReason}
                      >
                        {t.disabledInProject && t.disabledReason ? `${t.name} (${t.disabledReason})` : t.name}
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={handleAskAiRemote}
                    disabled={!selectedToolId || Boolean(activatedTools.find((t) => t.id === selectedToolId)?.disabledInProject)}
                    title={activatedTools.find((t) => t.id === selectedToolId)?.disabledReason}
                    style={{
                      padding: '6px 14px', background: '#0e639c', border: 'none',
                      borderRadius: 3, color: '#fff', fontSize: 13,
                      cursor: !selectedToolId ? 'not-allowed' : 'pointer',
                      opacity: !selectedToolId ? 0.55 : 1,
                      flexShrink: 0
                    }}
                  >
                    Ask AI
                  </button>
                  <span style={{ fontSize: 11, color: '#777' }}>
                    Help me set up secure internet access
                  </span>
                </div>
              )}
            </fieldset>

            <RemotePeersSection remoteEnabled={remote.enabled} active={activeTab === 'remote'} />

            <fieldset style={fieldsetStyle}>
              <legend style={legendStyle}>Button rows</legend>

              <div style={{ marginBottom: 12 }}>
                <label style={{ display: 'block', marginBottom: 8, color: '#999', fontSize: 12 }}>Button size</label>
                <div style={{ display: 'flex', gap: 6 }}>
                  {(['small', 'medium', 'large'] as const).map((s) => (
                    <button
                      key={s}
                      onClick={() => setRemote({ ...remote, buttonSize: s })}
                      style={{
                        padding: '4px 12px', border: '1px solid #555', borderRadius: 3,
                        background: remote.buttonSize === s ? '#0e639c' : '#2a2a2a',
                        color: remote.buttonSize === s ? '#fff' : '#ccc', fontSize: 12, cursor: 'pointer'
                      }}
                    >
                      {s[0].toUpperCase() + s.slice(1)}
                    </button>
                  ))}
                </div>
              </div>

              <p style={{ margin: '0 0 8px', fontSize: 11, color: '#777', lineHeight: 1.5 }}>
                Row 1 is always visible. Additional rows appear in the shutter above the log.<br />
                Use escape notation in Send: <code style={{ color: '#aaa' }}>\r</code> = Enter,{' '}
                <code style={{ color: '#aaa' }}>\x03</code> = Ctrl+C,{' '}
                <code style={{ color: '#aaa' }}>\x1b</code> = Esc.
              </p>

              {(remote.buttonRows ?? []).map((row, rowIdx) => (
                <div key={rowIdx} style={{ border: '1px solid #333', borderRadius: 3, padding: '8px 10px', marginBottom: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ fontSize: 11, color: '#777' }}>
                      {rowIdx === 0 ? 'Row 1 — always visible' : `Row ${rowIdx + 1} — in shutter`}
                    </span>
                    {rowIdx > 0 && (
                      <button
                        onClick={() => {
                          const rows = [...(remote.buttonRows ?? [])]
                          rows.splice(rowIdx, 1)
                          setRemote({ ...remote, buttonRows: rows })
                        }}
                        style={{ background: 'none', border: 'none', color: '#888', fontSize: 12, cursor: 'pointer', padding: 0 }}
                      >
                        Remove row
                      </button>
                    )}
                  </div>
                  {row.buttons.map((btn, btnIdx) => (
                    <div key={btnIdx} style={{ display: 'flex', gap: 4, marginBottom: 4, alignItems: 'center' }}>
                      <input
                        value={btn.label}
                        onChange={(e) => {
                          const rows = (remote.buttonRows ?? []).map((r, ri) =>
                            ri !== rowIdx ? r : { ...r, buttons: r.buttons.map((b, bi) => bi !== btnIdx ? b : { ...b, label: e.target.value }) }
                          )
                          setRemote({ ...remote, buttonRows: rows })
                        }}
                        placeholder="Label"
                        style={{ ...inputStyle, width: 80, flex: '0 0 auto' }}
                      />
                      <input
                        value={btn.send}
                        onChange={(e) => {
                          const rows = (remote.buttonRows ?? []).map((r, ri) =>
                            ri !== rowIdx ? r : { ...r, buttons: r.buttons.map((b, bi) => bi !== btnIdx ? b : { ...b, send: e.target.value }) }
                          )
                          setRemote({ ...remote, buttonRows: rows })
                        }}
                        placeholder="\r  \x03  text…"
                        style={{ ...inputStyle, flex: 1, fontFamily: 'monospace', fontSize: 12 }}
                      />
                      <button
                        onClick={() => {
                          const rows = (remote.buttonRows ?? []).map((r, ri) =>
                            ri !== rowIdx ? r : { ...r, buttons: r.buttons.filter((_, bi) => bi !== btnIdx) }
                          )
                          setRemote({ ...remote, buttonRows: rows })
                        }}
                        style={{ background: 'none', border: 'none', color: '#888', fontSize: 16, cursor: 'pointer', padding: '0 4px', flex: '0 0 auto', lineHeight: 1 }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <button
                    onClick={() => {
                      const rows = (remote.buttonRows ?? []).map((r, ri) =>
                        ri !== rowIdx ? r : { ...r, buttons: [...r.buttons, { label: '', send: '' }] }
                      )
                      setRemote({ ...remote, buttonRows: rows })
                    }}
                    style={{ fontSize: 11, color: '#4fc3f7', background: 'none', border: 'none', cursor: 'pointer', padding: '2px 0' }}
                  >
                    + Add button
                  </button>
                </div>
              ))}
              <button
                onClick={() => setRemote({ ...remote, buttonRows: [...(remote.buttonRows ?? []), { buttons: [] }] })}
                style={{ fontSize: 11, color: '#4fc3f7', background: 'none', border: 'none', cursor: 'pointer', padding: '2px 0' }}
              >
                + Add row
              </button>
            </fieldset>
        </div>

      </div>

      {/* Footer */}
      <div style={{ flexShrink: 0, padding: '10px 20px', borderTop: '1px solid #2a2a2a', display: 'flex', alignItems: 'center', gap: 12 }}>
        <button
          onClick={handleSave}
          disabled={saving}
          style={{
            padding: '6px 20px',
            background: '#0e639c',
            border: 'none',
            borderRadius: 3,
            color: '#fff',
            fontSize: 13,
            cursor: saving ? 'default' : 'pointer',
            opacity: saving ? 0.6 : 1
          }}
        >
          {saving ? 'Saving...' : 'Save'}
        </button>
        {saved && <span style={{ color: '#4ec9b0', fontSize: 12 }}>Saved</span>}
        {saveError && <span style={{ color: '#f48771', fontSize: 12 }}>{saveError}</span>}
      </div>
    </div>
  )
}
