import { HISTORY_RENDER_SCRIPT, HISTORY_STYLE } from './historyRender'
import { escapeHtml, safeJsJson } from './pageUtil'
import { SHIFT_RESET_LABELS } from '../../shared/plan'

/**
 * The remote pipeline page: the project's run as `RemoteRunView` draws it (run
 * header and controls, the pending escalation with its answers, the step list,
 * the report of a finished run) and any step visit opened from the list: its
 * live transcript, what its agent was sent, its output, a check's live log. Served by the aggregator like the terminal
 * page; its WebSocket goes through the aggregator to the instance. `tab` in the
 * URL is the terminal tab the "Agent" button goes back to. Above the run: the
 * active plan, each task with its execution history, down to the transcript of any
 * step visit of any of its runs and of every Orchestrator call.
 * The script is inside a template literal: no backticks, no backslashes.
 */

export function makePipelineHtml(port: number, projectId: string, projectName: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <title>${escapeHtml(projectName)} · Pipeline</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { min-height: 100%; background: #1e1e1e; color: #cccccc; font: 13px/1.45 system-ui, sans-serif; }
    button { font: inherit; }
    #bar { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: #252526; border-bottom: 1px solid #3d3d3d; }
    .nav { flex-shrink: 0; padding: 5px 10px; color: #4fc3f7; background: #3c3c3c; border: 1px solid #4fc3f7; border-radius: 4px; font: 12px/1 monospace; text-decoration: none; cursor: pointer; touch-action: manipulation; }
    #title { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 6px; white-space: nowrap; overflow: hidden; }
    #name { overflow: hidden; text-overflow: ellipsis; color: #e0e0e0; font-weight: 600; }
    #project { color: #777; font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
    #elapsed { flex-shrink: 0; color: #888; font: 11px/1 monospace; }
    #sub { padding: 6px 12px; color: #999; font-size: 12px; border-bottom: 1px solid #2d2d2d; overflow-wrap: anywhere; }
    #sub b { font-weight: 600; }
    #controls { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 12px; }
    #controls:empty { display: none; }
    .btn { padding: 7px 12px; color: #cccccc; background: #2d2d2d; border: 1px solid #555; border-radius: 4px; cursor: pointer; touch-action: manipulation; }
    .btn:active { background: #505050; }
    .btn:disabled { opacity: 0.5; }
    .btn.primary { color: #ffffff; background: #0e639c; border-color: #0e639c; }
    .note { margin: 6px 12px; padding: 7px 10px; border-radius: 4px; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
    .note.error { color: #f48771; background: #3a1f1f; }
    .note.info { color: #dcdcaa; background: #2f2f22; }
    .note.muted { color: #888; background: #252526; }
    #escalation:empty, #report:empty, #accounts:empty { display: none; }
    #accounts { margin: 6px 12px; padding: 6px 10px; background: #252526; border-radius: 4px; font-size: 12px; }
    .acc-head { color: #888; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 2px; }
    .acc-row { display: flex; flex-wrap: wrap; gap: 2px 8px; padding: 2px 0; overflow-wrap: anywhere; }
    .acc-name { color: #cccccc; font-weight: 600; }
    .acc-age { opacity: 0.6; }
    .esc-card { margin: 8px 12px; padding: 10px 12px; background: #2b1d1d; border: 1px solid #a33; border-radius: 6px; animation: attention 1.2s ease-in-out infinite alternate; }
    .esc-card.warn { background: #2f2a1c; border-color: #a78a2a; animation: attention-warn 1.2s ease-in-out infinite alternate; }
    @keyframes attention { from { border-color: #a33; } to { border-color: #f0a500; } }
    @keyframes attention-warn { from { border-color: #a78a2a; } to { border-color: #f0c674; } }
    .esc-title { color: #ffb3b3; font-weight: 600; }
    .esc-card.warn .esc-title { color: #f0c674; }
    .esc-meta { margin-top: 2px; color: #888; font-size: 11px; }
    .esc-message { margin: 8px 0; color: #dddddd; white-space: pre-wrap; overflow-wrap: anywhere; }
    .esc-text { width: 100%; min-height: 64px; padding: 7px; color: #d4d4d4; background: #1e1e1e; border: 1px solid #555; border-radius: 4px; font: 13px/1.4 system-ui, sans-serif; resize: vertical; outline: none; }
    .esc-text:focus { border-color: #4fc3f7; }
    .esc-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .esc-status { margin-top: 6px; font-size: 12px; }
    .esc-status.error { color: #f48771; }
    .esc-status.sent { color: #4ec9b0; }
    .report { margin: 8px 12px; padding: 8px 10px; background: #252526; border-radius: 6px; font-size: 12px; overflow-wrap: anywhere; }
    .report h3 { font-size: 13px; margin-bottom: 4px; }
    .report ul { margin: 2px 0 4px 18px; }
    .section { padding: 8px 12px 4px; color: #888; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; }
    #steps { padding-bottom: 24px; }
    .row { padding: 4px 12px 4px calc(12px + var(--depth) * 14px); border-left: 2px solid transparent; }
    .row.heading { color: #9cdcfe; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; padding-top: 8px; }
    .row.heading.branch { color: #c586c0; text-transform: none; letter-spacing: 0; }
    .row.block { display: flex; gap: 8px; align-items: baseline; color: #999; font-size: 12px; }
    .row.block.active { color: #dcdcaa; }
    .row.block .progress { margin-left: auto; font-size: 11px; }
    .row.leaf.current { background: #2a2d2e; border-left-color: #4ec9b0; }
    .row.leaf.waiting { border-left-color: #f48771; }
    .row.leaf.waiting.warn { border-left-color: #f0c674; }
    .leaf-head { display: flex; align-items: baseline; gap: 8px; }
    .leaf-icon { width: 14px; flex-shrink: 0; text-align: center; }
    .leaf-id { color: #cccccc; }
    .row.leaf.current .leaf-id { color: #ffffff; font-weight: 600; }
    .leaf-type { color: #666; font-size: 11px; }
    .leaf-count { margin-left: auto; color: #888; font-size: 11px; }
    .leaf-summary { margin-left: 22px; color: #777; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .leaf-error { margin-left: 22px; color: #f48771; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pulse { animation: pulse 1.2s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: 0.35; } }
    .empty { padding: 24px 16px; color: #858585; text-align: center; }
    .row.leaf.openable { cursor: pointer; }
    .row.leaf.open { background: #37373d; }
    .chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 3px 0 0 22px; }
    .chip { padding: 1px 7px; color: #aaa; background: transparent; border: 1px solid #444; border-radius: 3px; font-size: 11px; cursor: pointer; }
    .chip.ok { color: #4ec9b0; }
    .chip.warn { color: #f0c674; }
    .chip.fail { color: #f48771; }
    .chip.open { background: #37373d; color: #fff; }
    #visit { display: none; position: fixed; inset: 0; z-index: 20; flex-direction: column; background: #1e1e1e; }
    body.visit-open #visit { display: flex; }
    body.visit-open { overflow: hidden; }
    #visit-head { flex-shrink: 0; display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: #252526; border-bottom: 1px solid #3d3d3d; }
    #visit-title { flex: 1; min-width: 0; color: #e0e0e0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #visit-meta { flex-shrink: 0; padding: 5px 12px; color: #888; font-size: 12px; border-bottom: 1px solid #2d2d2d; overflow-wrap: anywhere; }
    #visit-meta .chips { margin: 4px 0 0; }
    #visit-tabs { flex-shrink: 0; display: flex; gap: 2px; padding: 4px 8px; border-bottom: 1px solid #2d2d2d; }
    #visit-tabs:empty { display: none; }
    .vtab { padding: 4px 10px; color: #888; background: transparent; border: 0; border-radius: 3px; cursor: pointer; }
    .vtab.active { color: #e0e0e0; background: #37373d; }
    #visit-error { flex-shrink: 0; }
    #visit-error:empty { display: none; }
    #visit-body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
    .vpre { margin: 0; padding: 8px 12px; color: #bbbbbb; font: 12px/1.45 Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
    .vstate { padding: 16px; color: #858585; font-size: 12px; text-align: center; }
    .input-record { padding: 8px 12px; border-bottom: 1px solid #2d2d2d; }
    .input-head { display: flex; flex-wrap: wrap; gap: 4px 10px; color: #888; font-size: 12px; }
    .input-head b { color: #e0e0e0; }
    .input-label { margin-top: 6px; color: #888; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; }
    .input-record details { margin-top: 4px; font-size: 12px; }
    .input-record summary { color: #888; cursor: pointer; }
    .input-record .vpre { padding: 4px 0; }
    #plan:empty { display: none; }
    .plan-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; padding: 8px 12px 2px; }
    .plan-title { color: #e0e0e0; font-weight: 600; }
    .plan-meta { color: #888; font-size: 11px; }
    .plan-goal { padding: 0 12px 4px; color: #999; font-size: 12px; overflow-wrap: anywhere; }
    .plan-bar { height: 3px; margin: 2px 12px 6px; background: #333; border-radius: 2px; overflow: hidden; }
    .plan-bar div { height: 100%; background: #4ec9b0; }
    .plan-controls { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 12px 6px; }
    .plan-attention { margin: 6px 12px; padding: 9px 11px; background: #2f2a1c; border: 1px solid #a78a2a; border-radius: 6px; }
    .plan-attention.quiet { background: #252526; border-color: #444; }
    .plan-attention b { color: #f0c674; }
    .plan-attention .why { margin: 5px 0; color: #ddd; white-space: pre-wrap; overflow-wrap: anywhere; }
    .plan-phase { padding: 7px 12px 2px; color: #9cdcfe; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; }
    .task { border-left: 2px solid transparent; }
    .task.live { border-left-color: #4ec9b0; background: #2a2d2e; }
    .task-head { display: flex; align-items: baseline; gap: 8px; padding: 4px 12px; cursor: pointer; }
    .task-head .leaf-id { flex-shrink: 0; color: #888; font-size: 11px; }
    .task-title { min-width: 0; color: #ccc; overflow-wrap: anywhere; }
    .task-badge { flex-shrink: 0; padding: 0 5px; border-radius: 3px; background: #1e3240; color: #9cdcfe; border: 1px solid #2f4d62; font-size: 10px; }
    .task.done .task-title, .task.dropped .task-title { color: #888; }
    .task-count { margin-left: auto; flex-shrink: 0; color: #777; font-size: 11px; }
    .task-body { padding: 2px 12px 8px 34px; font-size: 12px; overflow-wrap: anywhere; }
    .task-line { color: #999; margin: 2px 0; }
    .hist { margin-top: 5px; padding: 5px 8px; background: #252526; border-radius: 4px; }
    .hist.link { cursor: pointer; }
    .hist.link:active { background: #37373d; }
    .hist-head { display: flex; flex-wrap: wrap; gap: 2px 8px; align-items: baseline; }
    .hist-kind { font-weight: 600; }
    .hist-time { margin-left: auto; color: #777; font-size: 11px; }
    .hist-shift { margin-top: 2px; color: #888; font-size: 11px; }
    .hist-text { margin-top: 2px; color: #aaa; white-space: pre-wrap; }
    .visit-line { display: flex; gap: 8px; align-items: baseline; padding: 3px 0 3px 4px; border-top: 1px solid #2f2f2f; }
    .visit-line.link { cursor: pointer; }
    .visit-line .when { margin-left: auto; color: #777; font-size: 11px; white-space: nowrap; }
    .followup { padding: 2px 12px; color: #999; font-size: 12px; overflow-wrap: anywhere; }
    @media (min-width: 900px) {
      #visit { left: 45%; border-left: 1px solid #3d3d3d; }
      body.visit-open { overflow: auto; }
      body.visit-open #page { width: 45%; }
    }
${HISTORY_STYLE}
  </style>
</head>
<body>
  <div id="page">
  <header id="bar">
    <a id="back" class="nav">&#x2039; Agent</a>
    <div id="title"><span id="dot"></span><span id="name">Pipeline</span><span id="project"></span></div>
    <span id="elapsed"></span>
  </header>
  <div id="sub">Connecting...</div>
  <div id="controls"></div>
  <div id="notices"></div>
  <section id="accounts"></section>
  <section id="escalation"></section>
  <section id="report"></section>
  <section id="plan"></section>
  <main id="steps"></main>
  </div>
  <section id="visit">
    <div id="visit-head">
      <button id="visit-close" class="nav">&#x2039; Flow</button>
      <div id="visit-title"></div>
    </div>
    <div id="visit-meta"></div>
    <div id="visit-tabs"></div>
    <div id="visit-error" class="note error"></div>
    <div id="visit-body"></div>
  </section>
  <script src="/static/marked.js"></script>
  <script src="/static/purify.js"></script>
  <script>
    var port = ${port}
    var projectId = ${safeJsJson(projectId)}
    var projectName = ${safeJsJson(projectName)}
    var params = new URLSearchParams(location.search)
    var returnTab = params.get('tab') || ''
    var STATUS_LABEL = { running: 'Running', pausing: 'Pausing...', paused: 'Paused', waiting: 'Waiting for a decision', stopped: 'Stopped', finished: 'Finished', failed: 'Failed' }
    var STATUS_COLOR = { running: '#4ec9b0', pausing: '#dcdcaa', paused: '#dcdcaa', waiting: '#f48771', stopped: '#dcdcaa', finished: '#4ec9b0', failed: '#f48771' }
    var LEAF_ICON = { pending: '○', running: '●', waiting: '!', held: '❚❚', ok: '✓', warn: '⚠', fail: '✗', interrupted: '⏸', other: '·' }
    var LEAF_COLOR = { pending: '#555', running: '#4ec9b0', waiting: '#f48771', held: '#4ec9b0', ok: '#4ec9b0', warn: '#f0c674', fail: '#f48771', interrupted: '#dcdcaa', other: '#dcdcaa' }
    function isWarnEscalation(kind) { return kind === 'step' || kind === 'gate' }
    function runStatusColor(r) {
      if (r && r.status === 'waiting') return isWarnEscalation(r.pending && r.pending.kind) ? '#f0c674' : '#f48771'
      return (r && STATUS_COLOR[r.status]) || '#888'
    }

    var run = null
    var controlError = null
    var shownEscalationId = null
    var reportRunId = null
    var report = null
    var ws = null
    var wsReady = false
    var reconnectTimer = null
    var reconnectDelay = 1000
    // The step visit open in the visit panel, what AIDE sent of it, and the shown pane.
    var openVisit = null
    var visitData = null
    var visitInputs = null
    var visitPane = null
    var visitFinished = false
    // The current account and limits of the CLIs the run's machine uses (as the editor's pipeline tab shows them).
    var accounts = null
    var accountsRunId = null
    var ACCOUNTS_REFRESH_MS = 60000
    // The project's plans; which tasks and runs are open; the visits of the runs asked for.
    var planView = null
    var planError = null
    var openTasks = {}
    var openRuns = {}
    var runVisits = {}
    var shownAttention = null
    var TASK_ICON = { pending: '○', done: '✓', blocked: '!', dropped: '–' }
    var TASK_COLOR = { pending: '#666', done: '#4ec9b0', blocked: '#f48771', dropped: '#666' }
    var AUTOPILOT_LABEL = { idle: 'Autopilot off', deciding: 'Orchestrator deciding', running: 'Running', held: 'Held', finished: 'Finished' }
    var ATTENTION_TITLE = { run_failed: 'A run failed', wake: 'The Orchestrator asks for you', checkpoint: 'Checkpoint', review_due: 'Time for a review', no_machine: 'A task cannot start', stuck: 'No task can start', finished: 'The plan is finished', shadow: 'Shadow mode: decision to confirm', orchestrator_failed: 'The Orchestrator failed', paused: 'Paused', outside_run: 'Held for a run outside the plan', milestone: 'Milestone ready to expand' }
    var SHIFT_RESET_LABELS = ${safeJsJson(SHIFT_RESET_LABELS)}

    function formatPlanProgress(done, total, milestones) {
      var base = done + '/' + total
      var m = milestones || 0
      if (m <= 0) return base
      return base + ' (+' + m + ' ' + (m === 1 ? 'slice' : 'slices') + ')'
    }
    function planProgressPercent(done, total, milestones) {
      var m = milestones || 0
      var denom = total + m
      if (denom <= 0) return 0
      var pct = Math.round(done * 100 / denom)
      return m > 0 ? Math.min(99, pct) : pct
    }

    function formatShiftMeta(item) {
      if (!item || typeof item.shiftId !== 'number') return ''
      var text = 'shift #' + item.shiftId
      if (typeof item.turn === 'number') text += ' · turn ' + item.turn
      var tags = []
      if (item.resumed) tags.push('resumed')
      if (item.resetReason) tags.push('reset: ' + (SHIFT_RESET_LABELS[item.resetReason] || String(item.resetReason).replace(/_/g, ' ')))
      if (tags.length) text += ' (' + tags.join(', ') + ')'
      return text
    }
    function findDecisionItem(runId, decisionNumber) {
      var active = planView && planView.active
      if (!active || runId !== 'plan:' + active.id) return null
      var tasks = active.tasks || []
      for (var i = 0; i < tasks.length; i++) {
        var hist = tasks[i].history || []
        for (var j = 0; j < hist.length; j++) {
          if (hist[j].kind === 'decision' && hist[j].decision === decisionNumber) return hist[j]
        }
      }
      return null
    }
    function visitShiftMeta(record) {
      var direct = formatShiftMeta(record)
      if (direct) return direct
      if (!openVisit || !openVisit.past || openVisit.node !== 'orchestrator') return ''
      var found = findDecisionItem(openVisit.runId, openVisit.visit)
      if (found) return formatShiftMeta(found)
      var active = planView && planView.active
      if (active && openVisit.runId === 'plan:' + active.id && active.deciding === openVisit.visit && active.shift) {
        return formatShiftMeta({ shiftId: active.shift.shiftId, turn: active.shift.turns, resumed: !!active.shift.resumed })
      }
      return ''
    }

    document.getElementById('project').textContent = projectName
    var back = document.getElementById('back')
    back.href = returnTab
      ? '/terminal?port=' + port + '&project=' + encodeURIComponent(projectId) + '&tab=' + encodeURIComponent(returnTab)
      : '/tabs?port=' + port + '&project=' + encodeURIComponent(projectId)
    if (!returnTab) back.textContent = '‹ Tabs'

    function el(tag, className, text) {
      var node = document.createElement(tag)
      if (className) node.className = className
      if (text != null) node.textContent = text
      return node
    }
    function clock(iso) {
      if (!iso) return ''
      var d = new Date(iso)
      return isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    }
    function elapsed(fromIso, toIso) {
      var ms = (toIso ? Date.parse(toIso) : Date.now()) - Date.parse(fromIso)
      var minutes = Math.floor(ms / 60000)
      if (minutes < 1) return Math.max(0, Math.floor(ms / 1000)) + ' s'
      return minutes < 60 ? minutes + ' min' : Math.floor(minutes / 60) + ' h ' + (minutes % 60) + ' min'
    }
    function sendWs(msg) {
      if (!wsReady || !ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(JSON.stringify(msg))
      return true
    }

    // --- Header, controls, notices ---
    function renderHeader() {
      var dot = document.getElementById('dot')
      var sub = document.getElementById('sub')
      if (!run) {
        dot.textContent = ''
        document.getElementById('name').textContent = 'Pipeline'
        document.getElementById('elapsed').textContent = ''
        sub.textContent = wsReady ? 'No pipeline run in this project.' : sub.textContent
        return
      }
      dot.textContent = '●'
      var statusColor = runStatusColor(run)
      dot.style.color = statusColor
      dot.className = run.status === 'running' ? 'pulse' : ''
      document.getElementById('name').textContent = run.machineName
      renderElapsed()
      sub.innerHTML = ''
      var status = el('b', '', STATUS_LABEL[run.status] || run.status)
      status.style.color = statusColor
      sub.appendChild(status)
      if (run.active && run.current) sub.appendChild(document.createTextNode(' · ' + run.current))
      if (run.active && run.loopLabel) sub.appendChild(document.createTextNode(' · ↺ ' + run.loopLabel))
      sub.appendChild(document.createTextNode(' · ' + run.runId))
    }
    function renderElapsed() {
      document.getElementById('elapsed').textContent = run ? elapsed(run.startedAt, run.finishedAt) : ''
    }
    function controlButton(action, label, primary) {
      var b = el('button', 'btn' + (primary ? ' primary' : ''), label)
      b.addEventListener('click', function() {
        if (action === 'abandon' && !confirm('End this run for good?')) return
        controlError = null
        if (!sendWs({ type: 'pipeline-control', action: action })) controlError = 'Not connected.'
        renderNotices()
      })
      return b
    }
    function renderControls() {
      var box = document.getElementById('controls')
      box.innerHTML = ''
      if (!run) return
      var s = run.status
      if (s === 'running') box.appendChild(controlButton('pause', 'Pause'))
      if (s === 'running' || s === 'pausing') box.appendChild(controlButton('stop', 'Stop now'))
      if (s === 'paused' || s === 'stopped') box.appendChild(controlButton('resume', 'Resume', true))
      if (s === 'paused' || s === 'stopped') box.appendChild(controlButton('abandon', 'Abandon'))
    }
    function renderNotices() {
      var box = document.getElementById('notices')
      box.innerHTML = ''
      if (controlError) box.appendChild(el('div', 'note error', controlError))
      if (!run) return
      if (run.unavailable && run.active) {
        var u = run.unavailable
        box.appendChild(el('div', 'note info', u.node + ': ' + u.cli + ' is unavailable since ' + clock(u.since) + ', retrying every minute (attempt ' + u.attempts + '). ' + u.lastError))
      }
      if (run.limitResumeAt && run.active) {
        box.appendChild(el('div', 'note info', 'Waiting for the ' + (run.limitCli || 'CLI') + ' usage limit; the run resumes by itself at ' + clock(run.limitResumeAt) + '.'))
      }
      if (run.lastAnswer && !run.pending) {
        var a = run.lastAnswer
        box.appendChild(el('div', 'note muted', 'Last decision at ' + a.node + ': ' + a.action + ' by the ' + a.by + ' at ' + clock(a.at) + (a.text ? ' — ' + a.text : '')))
      }
    }

    // --- Escalation ---
    function renderEscalation() {
      var box = document.getElementById('escalation')
      var pending = run && run.pending
      if (!pending) { box.innerHTML = ''; shownEscalationId = null; return }
      // Redrawn only for a new escalation, so a state change does not wipe the answer being typed.
      if (shownEscalationId === pending.id) return
      shownEscalationId = pending.id
      box.innerHTML = ''
      var card = el('div', 'esc-card' + (isWarnEscalation(pending.kind) ? ' warn' : ''))
      card.appendChild(el('div', 'esc-title', pending.title + ' — ' + pending.node))
      card.appendChild(el('div', 'esc-meta', 'For ' + (pending.audience || pending.to) + ', whoever answers first · ' + clock(pending.raisedAt)))
      if (pending.orchestratorNote) card.appendChild(el('div', 'esc-meta', 'Orchestrator: ' + pending.orchestratorNote))
      card.appendChild(el('div', 'esc-message', pending.message))
      var text = el('textarea', 'esc-text')
      text.placeholder = 'Answer (available to the next steps)'
      card.appendChild(text)
      var actions = el('div', 'esc-actions')
      var status = el('div', 'esc-status')
      var buttons = []
      pending.actions.forEach(function(item, index) {
        var b = el('button', 'btn' + (index === 0 ? ' primary' : ''), item.label)
        b.addEventListener('click', function() {
          if (item.action === 'stop' && !confirm('Stop the run?')) return
          if (!sendWs({ type: 'pipeline-answer', escalationId: pending.id, action: item.action, text: text.value })) {
            status.className = 'esc-status error'
            status.textContent = 'Not connected.'
            return
          }
          buttons.forEach(function(other) { other.disabled = true })
          status.className = 'esc-status'
          status.textContent = 'Sending...'
        })
        buttons.push(b)
        actions.appendChild(b)
      })
      card.appendChild(actions)
      card.appendChild(status)
      card.answerResult = function(error) {
        buttons.forEach(function(other) { other.disabled = !!error ? false : true })
        status.className = 'esc-status ' + (error ? 'error' : 'sent')
        status.textContent = error || 'Answered.'
      }
      box.appendChild(card)
    }

    // --- Report of a finished run ---
    function renderReport() {
      var box = document.getElementById('report')
      box.innerHTML = ''
      if (!run || run.active) return
      if (reportRunId !== run.runId) {
        reportRunId = run.runId
        report = null
        sendWs({ type: 'pipeline-report', runId: run.runId })
      }
      if (!report) return
      var card = el('div', 'report')
      var head = el('h3', '', 'Run ' + report.result + (report.reason ? ' — ' + report.reason : ''))
      head.style.color = report.result === 'success' ? '#4ec9b0' : '#f48771'
      card.appendChild(head)
      var commits = report.commits || []
      // With several repos (only then the report has startCommits) each commit names its repo: reportHasSeveralRepos and commitLine of src/shared/pipelineCommits.ts, kept in step by hand.
      var withRepo = !!report.startCommits && Object.keys(report.startCommits).length > 1
      if (commits.length) {
        card.appendChild(el('div', '', 'Commits:'))
        var ul = el('ul')
        commits.forEach(function(c) { ul.appendChild(el('li', '', (withRepo && c.repo ? c.repo + ' ' : '') + String(c.sha).slice(0, 8) + ' ' + String(c.message).split(String.fromCharCode(10))[0])) })
        card.appendChild(ul)
      } else if (report.commitsSkipped) {
        card.appendChild(el('div', '', 'Commits: skipped (' + report.commitsSkipped + ')'))
      }
      var checks = report.checks || []
      if (checks.length) {
        card.appendChild(el('div', '', 'Checks:'))
        var cl = el('ul')
        checks.forEach(function(c) { cl.appendChild(el('li', '', (c.passed ? '✓ ' : '✗ ') + c.command + (c.runs > 1 ? ' (' + c.runs + ' runs)' : ''))) })
        card.appendChild(cl)
      }
      var findings = report.nonBlockingFindings || []
      if (findings.length) {
        card.appendChild(el('div', '', 'Non-blocking findings: ' + findings.length))
        var fl = el('ul')
        findings.slice(0, 8).forEach(function(f) { fl.appendChild(el('li', '', String(f))) })
        card.appendChild(fl)
      }
      if (typeof report.costUsd === 'number' && report.costUsd > 0) card.appendChild(el('div', '', 'Cost: $' + report.costUsd.toFixed(2)))
      box.appendChild(card)
    }

    // --- Steps ---
    function leafRow(row) {
      var waitingWarn = row.state === 'waiting' && isWarnEscalation(run && run.pending && run.pending.kind)
      var node = el('div', 'row leaf' + (row.current ? ' current' : '') + (row.state === 'waiting' ? ' waiting' + (waitingWarn ? ' warn' : '') : ''))
      node.style.setProperty('--depth', row.depth)
      var head = el('div', 'leaf-head')
      var icon = el('span', 'leaf-icon' + (row.state === 'running' ? ' pulse' : ''), LEAF_ICON[row.state] || '·')
      icon.style.color = waitingWarn ? '#f0c674' : (LEAF_COLOR[row.state] || '#888')
      head.appendChild(icon)
      head.appendChild(el('span', 'leaf-id', row.id))
      head.appendChild(el('span', 'leaf-type', row.type + (row.cli ? ' · ' + row.cli : '')))
      if (row.visits.length > 1) head.appendChild(el('span', 'leaf-count', '×' + row.visits.length))
      node.appendChild(head)
      if (row.summary) node.appendChild(el('div', 'leaf-summary', row.summary))
      var last = row.visits[row.visits.length - 1]
      if (last && last.error) node.appendChild(el('div', 'leaf-error', last.error))
      if (last) {
        node.classList.add('openable')
        if (openVisit && openVisit.node === row.id) node.classList.add('open')
        node.addEventListener('click', function() { showVisit(row.id, last.visit) })
        if (row.visits.length > 1) node.appendChild(visitChips(row))
      }
      return node
    }
    function visitChips(row) {
      var chips = el('div', 'chips')
      row.visits.forEach(function(v) {
        var open = openVisit && openVisit.node === row.id && openVisit.visit === v.visit
        var chip = el('button', 'chip' + (v.outcome === 'ok' ? ' ok' : v.outcome === 'warn' ? ' warn' : v.outcome === 'fail' ? ' fail' : '') + (open ? ' open' : ''), '#' + v.visit)
        chip.addEventListener('click', function(e) { e.stopPropagation(); showVisit(row.id, v.visit) })
        chips.appendChild(chip)
      })
      return chips
    }
    function renderSteps() {
      var box = document.getElementById('steps')
      box.innerHTML = ''
      if (!run) {
        if (wsReady && !planView) box.appendChild(el('div', 'empty', 'Nothing to show: no plan and no run in this project yet.'))
        return
      }
      box.appendChild(el('div', 'section', 'Flow'))
      ;(run.rows || []).forEach(function(row) {
        if (row.kind === 'leaf') { box.appendChild(leafRow(row)); return }
        var node
        if (row.kind === 'heading') {
          node = el('div', 'row heading' + (row.tone === 'branch' ? ' branch' : ''), row.label)
        } else {
          node = el('div', 'row block' + (row.active ? ' active' : ''))
          node.appendChild(el('span', '', row.type === 'commit' ? '⎇' : '↺'))
          node.appendChild(el('span', '', row.label))
          node.appendChild(el('span', 'progress', row.progress))
        }
        if (row.summary) node.title = row.summary
        node.style.setProperty('--depth', row.depth)
        box.appendChild(node)
      })
    }

    // --- Accounts and limits ---
    function requestAccounts() {
      accountsRunId = run ? run.runId : null
      if (run) sendWs({ type: 'pipeline-accounts' })
    }
    function usageAge(fetchedAt) {
      if (!fetchedAt) return ''
      var sec = Math.floor((Date.now() - fetchedAt) / 1000)
      if (sec < 5) return ''
      if (sec < 60) return sec + 's ago'
      var min = Math.floor(sec / 60)
      return min < 60 ? min + 'm ago' : Math.floor(min / 60) + 'h' + (min % 60) + 'm ago'
    }
    function renderAccounts() {
      var box = document.getElementById('accounts')
      box.innerHTML = ''
      if (!run || !accounts || accounts.length === 0) return
      box.appendChild(el('div', 'acc-head', 'Current accounts and limits'))
      accounts.forEach(function(cli) {
        var row = el('div', 'acc-row')
        row.appendChild(el('span', 'acc-name', cli.name))
        if (cli.account) {
          var account = el('span', '', cli.account.label)
          account.style.color = cli.account.saved ? '#e6e6e6' : '#cca700'
          account.title = cli.account.saved ? 'CLI account' : 'CLI account not saved in AIDE'
          row.appendChild(account)
        }
        if (cli.usage) {
          var usage = el('span', '', cli.usage.summary)
          var u = cli.usage
          usage.style.color = u.hasLimit === false ? '#e6e6e6' : u.level === 'critical' ? '#f44747' : u.level === 'warn' ? '#cca700' : '#e6e6e6'
          usage.title = u.tooltip || ''
          var age = usageAge(u.fetchedAt)
          if (age) usage.appendChild(el('span', 'acc-age', ' (' + age + ')'))
          row.appendChild(usage)
        }
        if (!cli.account && !cli.usage) row.appendChild(el('span', 'acc-age', '—'))
        box.appendChild(row)
      })
    }
    setInterval(function() { if (!document.hidden) requestAccounts() }, ACCOUNTS_REFRESH_MS)
    document.addEventListener('visibilitychange', function() { if (!document.hidden) requestAccounts() })

    // --- Plan ---
    function planControl(action, extra) {
      planError = null
      var msg = { type: 'plan-control', action: action }
      if (extra) Object.keys(extra).forEach(function(key) { msg[key] = extra[key] })
      if (!sendWs(msg)) planError = 'Not connected.'
      shownAttention = null
      renderPlan()
    }
    function orchestratorRecord(item, active) {
      return {
        row: { type: 'orchestrator', agent: true, cli: active.orchestratorCli, visits: [] },
        record: { outcome: item.verdict || null, startedAt: item.startedAt || item.at, finishedAt: item.finished === false ? null : item.at, costUsd: item.costUsd, error: null, shiftId: item.shiftId, turn: item.turn, resumed: item.resumed, resetReason: item.resetReason }
      }
    }
    function openOrchestrator(number, item, active) {
      var past = orchestratorRecord(item, active)
      showPastVisit('plan:' + active.id, 'orchestrator', number, past.row, past.record)
    }
    function attentionCard(active) {
      var a = active.attention
      if (!a) return null
      var quiet = a.kind === 'paused' || a.kind === 'outside_run' || a.kind === 'finished'
      var card = el('div', 'plan-attention' + (quiet ? ' quiet' : ''))
      card.appendChild(el('b', '', (ATTENTION_TITLE[a.kind] || a.kind) + (a.task ? ' — ' + a.task : '')))
      card.appendChild(el('div', 'why', a.reason))
      if (a.proposal) card.appendChild(el('div', 'why', 'Proposal: ' + a.proposal))
      if (active.pendingDecision) {
        var d = active.pendingDecision
        var params = Object.keys(d.decision.params || {}).filter(function(k) { return d.decision.params[k] !== null }).map(function(k) { return k + ': ' + JSON.stringify(d.decision.params[k]) }).join(', ')
        card.appendChild(el('div', 'why', 'Would start ' + d.task + (params ? ' with ' + params : '') + (d.decision.handoff ? '. Handoff: ' + d.decision.handoff : '')))
      }
      if (a.decision) {
        var link = el('button', 'btn', 'Orchestrator transcript')
        link.addEventListener('click', function() { openOrchestrator(a.decision, { at: a.at, costUsd: null }, active) })
        card.appendChild(link)
      }
      if (a.kind !== 'finished') {
        var text = el('textarea', 'esc-text')
        text.placeholder = 'Note for the Orchestrator (why it can go on)'
        text.style.marginTop = '6px'
        card.appendChild(text)
        var actions = el('div', 'esc-actions')
        var go = el('button', 'btn primary', active.pendingDecision ? 'Carry it out' : 'Continue the plan')
        go.addEventListener('click', function() { planControl('run', { note: text.value }) })
        actions.appendChild(go)
        card.appendChild(actions)
      }
      return card
    }
    function visitLine(runId, v) {
      var openable = v.agent || v.type === 'check'
      var line = el('div', 'visit-line' + (openable ? ' link' : ''))
      var icon = el('span', '', !v.finishedAt ? '●' : v.outcome === 'ok' ? '✓' : v.outcome === 'warn' ? '⚠' : v.outcome === 'fail' ? '✗' : '·')
      icon.style.color = !v.finishedAt ? '#4ec9b0' : v.outcome === 'ok' ? '#4ec9b0' : v.outcome === 'warn' ? '#f0c674' : v.outcome === 'fail' ? '#f48771' : '#dcdcaa'
      line.appendChild(icon)
      line.appendChild(el('span', '', v.node + (v.visit > 1 ? ' #' + v.visit : '')))
      line.appendChild(el('span', 'leaf-type', v.type + (v.cli ? ' · ' + v.cli : '')))
      line.appendChild(el('span', 'when', elapsed(v.startedAt, v.finishedAt) + (v.costUsd ? ' · $' + v.costUsd.toFixed(3) : '')))
      if (openable) line.addEventListener('click', function(e) {
        e.stopPropagation()
        showPastVisit(runId, v.node, v.visit, { type: v.type, agent: v.agent, cli: v.cli, visits: [] }, { outcome: v.outcome, startedAt: v.startedAt, finishedAt: v.finishedAt, costUsd: v.costUsd, error: v.error })
      })
      return line
    }
    function runBlock(runId, title, color, meta) {
      var box = el('div', 'hist link')
      var head = el('div', 'hist-head')
      var kind = el('span', 'hist-kind', title)
      kind.style.color = color
      head.appendChild(kind)
      if (meta) head.appendChild(el('span', 'hist-time', meta))
      box.appendChild(head)
      box.addEventListener('click', function() {
        openRuns[runId] = !openRuns[runId]
        if (openRuns[runId]) sendWs({ type: 'plan-run-visits', runId: runId })
        renderPlan()
      })
      if (openRuns[runId]) {
        var visits = runVisits[runId]
        if (!visits) box.appendChild(el('div', 'hist-text', 'Loading...'))
        else if (!visits.length) box.appendChild(el('div', 'hist-text', 'No steps recorded.'))
        else visits.forEach(function(v) { box.appendChild(visitLine(runId, v)) })
      }
      return box
    }
    function historyBlock(item, active) {
      if (item.kind === 'run') {
        var meta = clock(item.at) + (item.costUsd ? ' · $' + item.costUsd.toFixed(2) : '')
        var box = runBlock(item.runId, 'Run: ' + item.result, item.result === 'success' ? '#4ec9b0' : '#f48771', meta)
        if (item.commits.length) box.insertBefore(el('div', 'hist-text', 'Commits: ' + item.commits.map(function(c, i) { return (item.repos && item.repos[i] ? item.repos[i] + ' ' : '') + String(c).slice(0, 8) }).join(', ')), box.children[1] || null)
        else if (item.commitsSkipped) box.insertBefore(el('div', 'hist-text', 'Commits: skipped (' + item.commitsSkipped + ')'), box.children[1] || null)
        return box
      }
      var openable = item.kind === 'decision' || !!item.decision
      var block = el('div', 'hist' + (openable ? ' link' : ''))
      var head = el('div', 'hist-head')
      if (item.kind === 'decision') {
        var about = item.escalation ? ' (' + item.escalation.kind + ' escalation at ' + item.escalation.node + ')' : ''
        var kind = el('span', 'hist-kind', 'Orchestrator: ' + item.verdict + (item.escalation && item.escalation.action ? ' ' + item.escalation.action : '') + about + (item.shadow ? ' (shadow)' : ''))
        kind.style.color = item.verdict === 'next' || item.verdict === 'answer' ? '#4ec9b0' : '#f0c674'
        head.appendChild(kind)
      } else {
        var attention = el('span', 'hist-kind', ATTENTION_TITLE[item.attentionKind] || item.attentionKind)
        attention.style.color = '#f0c674'
        head.appendChild(attention)
      }
      head.appendChild(el('span', 'hist-time', clock(item.at) + (item.costUsd ? ' · $' + item.costUsd.toFixed(3) : '')))
      block.appendChild(head)
      if (item.kind === 'decision') {
        var shiftMeta = formatShiftMeta(item)
        if (shiftMeta) block.appendChild(el('div', 'hist-shift', shiftMeta))
      }
      block.appendChild(el('div', 'hist-text', item.reason))
      if (item.proposal) block.appendChild(el('div', 'hist-text', 'Proposal: ' + item.proposal))
      if (item.handoff) block.appendChild(el('div', 'hist-text', 'Handoff: ' + item.handoff))
      if (openable) block.addEventListener('click', function() { openOrchestrator(item.decision, item, active) })
      return block
    }
    function taskBlock(task, active) {
      var isMilestone = task.milestone === true
      var node = el('div', 'task ' + task.status + (task.live ? ' live' : ''))
      var head = el('div', 'task-head')
      var iconText = task.live ? '●' : isMilestone && task.status === 'pending' ? '◇' : TASK_ICON[task.status] || '·'
      var iconColor = task.live ? '#4ec9b0' : isMilestone && task.status === 'pending' ? '#9cdcfe' : TASK_COLOR[task.status] || '#888'
      var icon = el('span', 'leaf-icon' + (task.live ? ' pulse' : ''), iconText)
      icon.style.color = iconColor
      head.appendChild(icon)
      head.appendChild(el('span', 'task-title', task.title))
      if (isMilestone) head.appendChild(el('span', 'task-badge', 'milestone'))
      head.appendChild(el('span', 'leaf-id', task.id))
      if (task.history.length) head.appendChild(el('span', 'task-count', task.history.length + ' ›'))
      head.addEventListener('click', function() { openTasks[task.id] = !openTasks[task.id]; renderPlan() })
      node.appendChild(head)
      if (!openTasks[task.id]) return node
      var body = el('div', 'task-body')
      if (task.reason) body.appendChild(el('div', 'task-line', task.reason))
      if (task.machine) body.appendChild(el('div', 'task-line', 'Machine: ' + task.machine))
      if (task.spec) body.appendChild(el('div', 'task-line', 'Spec: ' + task.spec))
      if (task.after && task.after.length) body.appendChild(el('div', 'task-line', 'After: ' + task.after.join(', ')))
      if (task.acceptance && task.acceptance.length) body.appendChild(el('div', 'task-line', 'Acceptance: ' + task.acceptance.join('; ')))
      task.history.forEach(function(item) { body.appendChild(historyBlock(item, active)) })
      if (task.live && active.runId) body.appendChild(runBlock(active.runId, 'Run in progress', '#4ec9b0', ''))
      if (!task.history.length && !task.live) body.appendChild(el('div', 'task-line', isMilestone ? 'Milestone: unexpanded slice — expand with plan_edit (split) when ready.' : 'Not started yet.'))
      node.appendChild(body)
      return node
    }
    function renderPlan() {
      var box = document.getElementById('plan')
      // A state change does not wipe a note being typed.
      var typing = document.activeElement && document.activeElement.classList.contains('esc-text') && box.contains(document.activeElement)
      if (typing) return
      box.innerHTML = ''
      if (!planView) return
      box.appendChild(el('div', 'section', 'Plan'))
      if (planError) box.appendChild(el('div', 'note error', planError))
      var active = planView.active
      planView.plans.filter(function(p) { return !p.active }).forEach(function(p) {
        var line = el('div', 'followup')
        line.textContent = (p.title || p.id) + (p.state ? ' · ' + p.state + ' · ' + formatPlanProgress(p.done, p.total, p.milestones) : '') + (p.error ? ' · ' + p.error : '') + ' '
        if (p.state === 'approved' || p.state === 'draft') {
          var activate = el('button', 'chip', 'Activate')
          activate.addEventListener('click', function() { planControl('activate', { planId: p.id }) })
          line.appendChild(activate)
        }
        box.appendChild(line)
      })
      if (!active) return
      var head = el('div', 'plan-head')
      head.appendChild(el('span', 'plan-title', active.title))
      var planMeta = formatPlanProgress(active.done, active.total, active.milestones) + ' · ' + (AUTOPILOT_LABEL[active.status] || active.status) + (active.shadow ? ' · shadow' : '')
      if (active.persistent) {
        planMeta += ' · persistent'
        if (active.shift) planMeta += ' · shift #' + active.shift.shiftId + ' · ' + active.shift.turns + '/' + active.shift.maxTurns + ' turns'
      }
      head.appendChild(el('span', 'plan-meta', planMeta))
      box.appendChild(head)
      if (active.goal) box.appendChild(el('div', 'plan-goal', active.goal))
      var bar = el('div', 'plan-bar')
      var fill = el('div')
      fill.style.width = planProgressPercent(active.done, active.total, active.milestones) + '%'
      bar.appendChild(fill)
      box.appendChild(bar)
      var controls = el('div', 'plan-controls')
      if (active.status === 'deciding' || active.status === 'running') {
        var pause = el('button', 'btn', 'Pause the plan')
        pause.addEventListener('click', function() { planControl('pause') })
        controls.appendChild(pause)
      }
      if (active.status === 'idle' && (active.state === 'approved' || active.state === 'draft')) {
        var start = el('button', 'btn primary', 'Run the plan')
        start.addEventListener('click', function() { planControl('run') })
        controls.appendChild(start)
      }
      if (active.deciding) {
        var live = el('button', 'btn', 'Orchestrator transcript')
        live.addEventListener('click', function() { openOrchestrator(active.deciding, { at: new Date().toISOString(), finished: false, costUsd: null }, active) })
        controls.appendChild(live)
      }
      if (controls.children.length) box.appendChild(controls)
      var card = attentionCard(active)
      if (card) box.appendChild(card)
      var phase = null
      active.tasks.forEach(function(task) {
        if ((task.phase || null) !== phase) {
          phase = task.phase || null
          if (phase) box.appendChild(el('div', 'plan-phase', phase))
        }
        box.appendChild(taskBlock(task, active))
      })
      if (active.followups.length) {
        box.appendChild(el('div', 'section', 'Follow-ups (' + active.followups.length + ')'))
        active.followups.slice(0, 30).forEach(function(f) { box.appendChild(el('div', 'followup', f.from + ': ' + f.text)) })
      }
    }

    function render() {
      renderHeader()
      renderControls()
      renderNotices()
      renderAccounts()
      renderEscalation()
      renderReport()
      renderPlan()
      renderSteps()
      renderVisitMeta()
    }

${HISTORY_RENDER_SCRIPT}

    // --- Step visit panel ---
    function leafOf(node) {
      var rows = (run && run.rows) || []
      for (var i = 0; i < rows.length; i++) if (rows[i].kind === 'leaf' && rows[i].id === node) return rows[i]
      return null
    }
    function visitRow() {
      if (!openVisit) return null
      return openVisit.past ? openVisit.past.row : leafOf(openVisit.node)
    }
    function visitRecord() {
      if (openVisit && openVisit.past) return openVisit.past.record
      var row = visitRow()
      if (!row) return null
      for (var i = 0; i < row.visits.length; i++) if (row.visits[i].visit === openVisit.visit) return row.visits[i]
      return null
    }
    function requestVisit() {
      sendWs({ type: 'pipeline-visit', runId: openVisit.runId, node: openVisit.node, visit: openVisit.visit })
    }
    function showVisit(node, visit) {
      if (!run) return
      var row = leafOf(node)
      openVisit = { runId: run.runId, node: node, visit: visit }
      visitData = null
      visitInputs = null
      visitPane = row && row.agent ? 'transcript' : row && row.type === 'check' ? 'log' : 'output'
      var record = visitRecord()
      visitFinished = !!(record && record.finishedAt)
      document.body.classList.add('visit-open')
      requestVisit()
      renderSteps()
      renderVisitMeta()
      renderVisitBody()
    }
    // A visit from a plan task's history, of any run, or an Orchestrator call (run "plan:<id>").
    function showPastVisit(runId, node, visit, row, record) {
      openVisit = { runId: runId, node: node, visit: visit, past: { row: row, record: record } }
      visitData = null
      visitInputs = null
      visitPane = row.agent ? 'transcript' : row.type === 'check' ? 'log' : 'output'
      visitFinished = !!record.finishedAt
      document.body.classList.add('visit-open')
      requestVisit()
      renderSteps()
      renderVisitMeta()
      renderVisitBody()
    }
    function closeVisit() {
      openVisit = null
      visitData = null
      visitInputs = null
      document.body.classList.remove('visit-open')
      sendWs({ type: 'pipeline-visit-close' })
      renderSteps()
    }
    document.getElementById('visit-close').addEventListener('click', closeVisit)
    function renderVisitMeta() {
      if (!openVisit) return
      if (!openVisit.past && (!run || run.runId !== openVisit.runId)) { closeVisit(); return }
      var row = visitRow()
      var record = visitRecord()
      // A visit that ends while open gets its output now.
      if (record && record.finishedAt && !visitFinished) {
        visitFinished = true
        requestVisit()
      }
      document.getElementById('visit-title').textContent = openVisit.node === 'orchestrator' && openVisit.past ? 'Orchestrator · call ' + openVisit.visit : openVisit.node + ' · visit ' + openVisit.visit
      var meta = document.getElementById('visit-meta')
      meta.innerHTML = ''
      var parts = []
      if (row) parts.push(row.type + (row.cli ? ' · ' + row.cli : ''))
      var shiftMeta = visitShiftMeta(record)
      if (shiftMeta) parts.push(shiftMeta)
      if (record) {
        parts.push(record.outcome || (record.finishedAt ? 'ended' : 'running...'))
        parts.push(elapsed(record.startedAt, record.finishedAt))
        if (record.costUsd) parts.push('$' + record.costUsd.toFixed(3))
        if (record.retries) parts.push(record.retries + ' retries')
      }
      meta.appendChild(el('div', '', parts.join(' · ')))
      if (row && row.visits.length > 1) meta.appendChild(visitChips(row))
      document.getElementById('visit-error').textContent = record && record.error ? record.error : ''
      var tabs = document.getElementById('visit-tabs')
      tabs.innerHTML = ''
      var panes = row && row.agent ? ['transcript', 'input', 'output'] : row && row.type === 'check' ? ['log'] : []
      var labels = { transcript: 'Transcript', input: 'Input', output: 'Output', log: 'Log' }
      panes.forEach(function(pane) {
        var b = el('button', 'vtab' + (visitPane === pane ? ' active' : ''), labels[pane])
        b.addEventListener('click', function() {
          visitPane = pane
          if (pane === 'input' && visitInputs === null) sendWs({ type: 'pipeline-agent-input', runId: openVisit.runId, node: openVisit.node, visit: openVisit.visit })
          renderVisitMeta()
          renderVisitBody()
        })
        tabs.appendChild(b)
      })
    }
    function visitBody() { return document.getElementById('visit-body') }
    function visitBodyNearBottom() {
      var body = visitBody()
      return body.scrollHeight - body.scrollTop - body.clientHeight < 80
    }
    function visitEntry(entry) {
      var row = el('article', 'history-entry ' + (entry.role === 'user' ? 'user' : 'assistant'))
      row.appendChild(el('div', 'history-role', entry.role === 'user' ? 'AIDE' : 'Agent'))
      var body = el('div', 'history-md')
      body.innerHTML = renderHistoryMarkdown(entry)
      Array.prototype.forEach.call(body.querySelectorAll('a'), function(link) { link.target = '_blank'; link.rel = 'noopener noreferrer' })
      row.appendChild(body)
      return row
    }
    function renderVisitBody() {
      var body = visitBody()
      body.innerHTML = ''
      if (!openVisit) return
      if (!visitData) { body.appendChild(el('div', 'vstate', 'Loading...')); return }
      var record = visitRecord()
      var running = !!(record && !record.finishedAt)
      if (visitPane === 'transcript') {
        if (visitData.skippedEntries) body.appendChild(el('div', 'vstate', visitData.skippedEntries + ' earlier entries are not shown.'))
        visitData.entries.forEach(function(entry) { body.appendChild(visitEntry(entry)) })
        if (!visitData.entries.length) body.appendChild(el('div', 'vstate waiting-note', running ? 'Waiting for the agent...' : 'No transcript.'))
      } else if (visitPane === 'log') {
        if (visitData.skippedLog) body.appendChild(el('div', 'vstate', 'The beginning of the log is not shown.'))
        body.appendChild(el('pre', 'vpre', visitData.log || (running ? 'Waiting for output...' : '(no output)')))
      } else if (visitPane === 'input') {
        renderInputs(body)
      } else {
        body.appendChild(el('pre', 'vpre', visitData.output == null ? (running ? 'The step is still running.' : '(no output)') : JSON.stringify(visitData.output, null, 2)))
      }
    }
    var INPUT_KIND = { task: 'task', retry: 'invalid output sent back', continuation: 'continuation of an interrupted attempt', review: 'commit review' }
    function renderInputs(body) {
      if (visitInputs === null) { body.appendChild(el('div', 'vstate', 'Loading...')); return }
      if (!visitInputs.length) { body.appendChild(el('div', 'vstate', 'Not recorded.')); return }
      visitInputs.forEach(function(r, i) {
        var box = el('div', 'input-record')
        var head = el('div', 'input-head')
        head.appendChild(el('b', '', '#' + (i + 1) + ' ' + (INPUT_KIND[r.kind] || r.kind)))
        head.appendChild(el('span', '', clock(r.at)))
        head.appendChild(el('span', '', [r.cli, r.model, r.effort].filter(Boolean).join(' · ')))
        if (r.permissions) head.appendChild(el('span', '', r.permissions))
        head.appendChild(el('span', '', r.resumeSessionId ? 'continues the session' : 'new session'))
        box.appendChild(head)
        box.appendChild(el('div', 'input-label', 'Message'))
        box.appendChild(el('pre', 'vpre', r.prompt))
        if (r.systemAppend) {
          var details = el('details')
          details.appendChild(el('summary', '', 'System prompt append (' + r.systemAppend.length + ' characters)'))
          details.appendChild(el('pre', 'vpre', r.systemAppend))
          box.appendChild(details)
        }
        body.appendChild(box)
      })
    }
    function isOpenVisit(msg) {
      return !!openVisit && msg.runId === openVisit.runId && msg.node === openVisit.node && msg.visit === openVisit.visit
    }
    function receiveVisitMessage(msg) {
      if (!isOpenVisit(msg)) return
      var body = visitBody()
      var bottom = visitBodyNearBottom()
      if (msg.type === 'pipeline-visit') {
        visitData = { entries: msg.entries || [], skippedEntries: msg.skippedEntries || 0, log: msg.log || '', skippedLog: !!msg.skippedLog, output: msg.output }
        renderVisitBody()
      } else if (msg.type === 'pipeline-agent-input') {
        visitInputs = msg.records || []
        if (visitPane === 'input') renderVisitBody()
        return
      } else if (!visitData) {
        return
      } else if (msg.type === 'pipeline-visit-entry') {
        visitData.entries.push(msg.entry)
        if (visitPane !== 'transcript') return
        var note = body.querySelector('.waiting-note')
        if (note) note.remove()
        body.appendChild(visitEntry(msg.entry))
      } else if (msg.type === 'pipeline-visit-log') {
        visitData.log += msg.text
        if (visitPane !== 'log') return
        var pre = body.querySelector('.vpre')
        if (pre) pre.textContent = visitData.log
      }
      if (bottom) body.scrollTop = body.scrollHeight
    }
    setInterval(function() { if (run && run.active) renderElapsed() }, 1000)

    // --- WebSocket (through the aggregator) ---
    var proto = location.protocol === 'https:' ? 'wss' : 'ws'
    var wsUrl = proto + '://' + location.host + '/ws?port=' + port + '&project=' + encodeURIComponent(projectId)
    function setSub(text) { document.getElementById('sub').textContent = text }
    function connectWs() {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      wsReady = false
      ws = new WebSocket(wsUrl)
      ws.onopen = function() { ws.send(JSON.stringify({ type: 'auth', token: '' })) }
      ws.onmessage = handleWsMessage
      ws.onclose = function() { wsReady = false; scheduleReconnect() }
      ws.onerror = function() { wsReady = false }
    }
    function scheduleReconnect() {
      if (reconnectTimer) return
      setSub('Disconnected — reconnecting in ' + Math.round(reconnectDelay / 1000) + 's')
      reconnectTimer = setTimeout(function() {
        reconnectTimer = null
        reconnectDelay = Math.min(reconnectDelay * 2, 10000)
        connectWs()
      }, reconnectDelay)
    }
    function handleWsMessage(e) {
      var msg = JSON.parse(e.data)
      if (msg.type === 'auth-ok') {
        wsReady = true
        reconnectDelay = 1000
        reportRunId = null
        accountsRunId = null
        sendWs({ type: 'pipeline-subscribe' })
        if (openVisit) requestVisit()
      } else if (msg.type === 'auth-fail') {
        setSub('Auth failed — session expired, reload the page')
      } else if (msg.type === 'plan-view') {
        var wasDeciding = planView && planView.active ? planView.active.deciding : null
        planView = msg.plan
        var nowDeciding = planView && planView.active ? planView.active.deciding : null
        // The Orchestrator call open in the panel has ended: its answer is there now.
        if (openVisit && openVisit.past && openVisit.node === 'orchestrator') {
          if (openVisit.visit === wasDeciding && nowDeciding !== wasDeciding) {
            openVisit.past.record.finishedAt = new Date().toISOString()
            requestVisit()
          }
          renderVisitMeta()
        }
        // A run in progress that is open keeps its visits current.
        var liveRun = planView && planView.active ? planView.active.runId : null
        if (liveRun && openRuns[liveRun]) sendWs({ type: 'plan-run-visits', runId: liveRun })
        renderPlan()
        if (!run) renderSteps()
      } else if (msg.type === 'plan-run-visits') {
        runVisits[msg.runId] = msg.visits
        renderPlan()
      } else if (msg.type === 'plan-control-result') {
        planError = msg.error || null
        renderPlan()
      } else if (msg.type === 'pipeline-run') {
        var previous = run ? run.runId : null
        run = msg.run
        if (!run || run.runId !== previous) shownEscalationId = null
        if (!run) accounts = null
        else if (run.runId !== accountsRunId) { accounts = null; requestAccounts() }
        render()
      } else if (msg.type === 'pipeline-accounts') {
        accounts = msg.clis
        renderAccounts()
      } else if (msg.type === 'pipeline-control-result') {
        controlError = msg.error || null
        renderNotices()
      } else if (msg.type === 'pipeline-answer-result') {
        var card = document.querySelector('.esc-card')
        if (card && card.answerResult && msg.escalationId === shownEscalationId) card.answerResult(msg.error)
      } else if (msg.type === 'pipeline-report') {
        if (run && msg.runId === run.runId) { report = msg.report; renderReport() }
      } else if (msg.type === 'pipeline-visit' || msg.type === 'pipeline-visit-entry' || msg.type === 'pipeline-visit-log' || msg.type === 'pipeline-agent-input') {
        receiveVisitMessage(msg)
      }
    }
    connectWs()
  </script>
</body>
</html>`
}
