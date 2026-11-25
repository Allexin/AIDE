import React, { useEffect, useState } from 'react'
import type { SettingsField } from '../../../shared/settingsTypes'
import { maskEmails } from '../../../shared/emailMask'
import { FEATURE_LABEL, FEATURE_NAMES, describeFeatureValue, resolveFeature, withFeatureChoice, type FeatureName, type FeatureSettings } from '../../../shared/features'

interface EditorSettingsConfig {
  swapPanelsOnFocus: boolean
  saveMode: 'auto' | 'ask' | 'readonly'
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

interface AccountToolEntry {
  id: string
  name: string
  hasAccount: boolean
}

type TabId = 'general' | 'features' | 'cli' | 'remote'

const TABS: { id: TabId; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'features', label: 'Features' },
  { id: 'cli', label: 'CLI Settings' },
  { id: 'remote', label: 'Remote Access' }
]

const FEATURE_NOTE: Record<FeatureName, string> = {
  pipelines: 'The Pipeline tab and the pipeline_* tools of agents.',
  plans: 'The plan views, the plan sensor in the status bar and the plan_* tools. Plans run through pipelines: with pipelines off, the plan autopilot cannot run.',
  tracker: 'The Tasks tab, the current task on terminal tabs and the task_* tools.',
  agents: 'Inter-agent messaging (agent_list, agent_send) within a project and across open AIDE windows.'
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

/**
 * Feature switches (docs/task-tracker-implementation.md §10): the global part for every
 * project, and this user's choice for the project whose window opened Settings. The project
 * layer (`features` in aide/config.json) has no UI; it shows here as what a project inherits.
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
        A switch that is off hides its views and its MCP tools; nothing on disk is deleted (aide/plans/, aide/tasks/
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

function ToolSettingsSection({ entry, onChange }: {
  entry: ToolSettingsEntry
  onChange: (values: Record<string, unknown>) => void
}): React.ReactElement | null {
  if (entry.fields.length === 0) return null

  return (
    <fieldset style={fieldsetStyle}>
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
                onChange={(e) => update(field.type === 'number' ? Number(e.target.value) : e.target.value)}
                style={inputStyle}
              />
            )}
            {field.description && (
              <p style={{ margin: '4px 0 0', fontSize: 11, color: '#777' }}>{field.description}</p>
            )}
          </div>
        )
      })}
    </fieldset>
  )
}

export default function SettingsApp(): React.ReactElement {
  const [activeTab, setActiveTab] = useState<TabId>('general')
  const [editorSettings, setEditorSettings] = useState<EditorSettingsConfig>({ swapPanelsOnFocus: true, saveMode: 'ask' })
  const [reasoning, setReasoning] = useState<ReasoningConfig>({ showPanel: false })
  const [privacy, setPrivacy] = useState<PrivacyConfig>({ maskEmails: false, viewerPagesStayInProject: false, viewerPagesNetwork: true })
  const [updates, setUpdates] = useState<UpdatesConfig>({ notifyFrequency: 'daily' })
  const [sessions, setSessions] = useState<SessionsConfig>({ maxSessionsInPicker: 20, maxRecentProjects: 20 })
  const [remote, setRemote] = useState<RemoteConfig>({ enabled: false, remoteHost: '', buttonSize: 'medium', buttonRows: [] })
  const [initialRemoteEnabled, setInitialRemoteEnabled] = useState(false)
  const [activatedTools, setActivatedTools] = useState<{ id: string; name: string }[]>([])
  const [selectedToolId, setSelectedToolId] = useState('')
  const [toolSettings, setToolSettings] = useState<ToolSettingsEntry[]>([])
  const [accountTools, setAccountTools] = useState<AccountToolEntry[]>([])
  const [accountIdentifiers, setAccountIdentifiers] = useState<Record<string, string | null>>({})
  const [workInstruction, setWorkInstruction] = useState<{ aide: string; override: string | null }>({ aide: '', override: null })
  const [features, setFeatures] = useState<FeatureSettings | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    window.settingsApi.getEditorConfig().then(setEditorSettings)
    window.settingsApi.getReasoningConfig().then(setReasoning)
    window.settingsApi.getPrivacyConfig().then(setPrivacy)
    window.settingsApi.getWorkInstruction().then(setWorkInstruction)
    window.settingsApi.getFeatures().then(setFeatures)
    window.settingsApi.getUpdatesConfig().then(setUpdates)
    window.settingsApi.getSessionsConfig().then(setSessions)
    window.settingsApi.getRemoteConfig().then((cfg) => {
      setRemote(cfg)
      setInitialRemoteEnabled(cfg.enabled)
    })
    window.settingsApi.getActivatedTools().then((tools) => {
      setActivatedTools(tools)
      if (tools.length > 0) setSelectedToolId(tools[0].id)
    })
    window.settingsApi.getToolSettings().then(setToolSettings)
    window.settingsApi.getAccountTools().then(async (tools) => {
      setAccountTools(tools)
      const ids: Record<string, string | null> = {}
      for (const t of tools) {
        if (t.hasAccount) {
          ids[t.id] = await window.settingsApi.getLoginIdentifier(t.id)
        }
      }
      setAccountIdentifiers(ids)
    })
  }, [])

  const handleSave = async (): Promise<void> => {
    const saves: Promise<void>[] = [
      window.settingsApi.saveEditorConfig(editorSettings),
      window.settingsApi.saveReasoningConfig(reasoning),
      window.settingsApi.savePrivacyConfig(privacy),
      window.settingsApi.saveWorkInstruction(workInstruction.override),
      window.settingsApi.saveUpdatesConfig(updates),
      window.settingsApi.saveSessionsConfig(sessions),
      window.settingsApi.saveRemoteConfig(remote)
    ]
    for (const entry of toolSettings) {
      saves.push(window.settingsApi.updateToolSettings(entry.toolId, entry.values))
    }
    // The switches are refused as a whole when one would go off where it is busy (a run, the plan autopilot).
    const featureError = features ? window.settingsApi.saveFeatures(features.global, features.project?.personal ?? null) : Promise.resolve(null)
    const [refusal] = await Promise.all([featureError, ...saves])
    setSaveError(refusal)
    if (refusal) return
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  const handleAskAiRemote = (): void => {
    if (!selectedToolId) return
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
            <button key={tab.id} onClick={() => setActiveTab(tab.id)} style={tabBtnStyle(tab.id)}>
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
            {accountTools.length > 0 && (
              <fieldset style={fieldsetStyle}>
                <legend style={legendStyle}>Accounts</legend>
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
              <div style={{ marginBottom: 4 }}>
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
            {toolSettings.map((entry) => (
              <ToolSettingsSection
                key={entry.toolId}
                entry={entry}
                onChange={(values) => updateToolValues(entry.toolId, values)}
              />
            ))}
          </>
        )}

        {/* Remote Access tab */}
        {activeTab === 'remote' && (
          <>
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
                      <option key={t.id} value={t.id}>{t.name}</option>
                    ))}
                  </select>
                  <button
                    onClick={handleAskAiRemote}
                    style={{
                      padding: '6px 14px', background: '#0e639c', border: 'none',
                      borderRadius: 3, color: '#fff', fontSize: 13, cursor: 'pointer', flexShrink: 0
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
          </>
        )}

      </div>

      {/* Footer */}
      <div style={{ flexShrink: 0, padding: '10px 20px', borderTop: '1px solid #2a2a2a', display: 'flex', alignItems: 'center', gap: 12 }}>
        <button
          onClick={handleSave}
          style={{
            padding: '6px 20px',
            background: '#0e639c',
            border: 'none',
            borderRadius: 3,
            color: '#fff',
            fontSize: 13,
            cursor: 'pointer'
          }}
        >
          Save
        </button>
        {saved && <span style={{ color: '#4ec9b0', fontSize: 12 }}>Saved</span>}
        {saveError && <span style={{ color: '#f48771', fontSize: 12 }}>Feature switches not saved: {saveError}</span>}
      </div>
    </div>
  )
}
