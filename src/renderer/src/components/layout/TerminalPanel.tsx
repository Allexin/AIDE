import React, { useEffect, useLayoutEffect, useRef, useCallback, useState } from 'react'
import { flushSync } from 'react-dom'
import { Terminal, type IBufferRange } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  extractTerminalToken,
  oscRangeToToken,
  type TerminalToken
} from './terminalToken'
import {
  applyCtrlHoverToken,
  classifyTerminalShortcut,
  clearCtrlHoverState
} from './terminalShortcuts'
import {
  DEFAULT_CLI_FONT_SCALE,
  computeTerminalFontSize
} from '../../../../shared/terminalFont'
import { usePanelStore } from '../../store/usePanelStore'
import { useSessionStore } from '../../store/useSessionStore'
import { buildProjectSelectableTools, type SelectableToolEntry } from '../../../../shared/cliToolSelection'
import { useFileTreeStore } from '../../store/useFileTreeStore'
import { useEditorStore } from '../../store/useEditorStore'
import RunStateBanner from '../pipeline/RunStateBanner'
import SubagentBanner from './SubagentBanner'
import PipelineView, { PipelineTabButton } from '../pipeline/PipelineView'
import { useSubagentStore } from '../../store/useSubagentStore'
import { hasPipelineTab, usePipelineStore } from '../../store/usePipelineStore'
import { hasPlans, usePlanStore } from '../../store/usePlanStore'
import { pipelineTabShown, shownFeatures, useFeatureStore } from '../../store/useFeatureStore'

// VS Dark terminal theme
const VS_DARK_THEME = {
  background: '#1e1e1e',
  foreground: '#d4d4d4',
  black: '#000000',
  red: '#cd3131',
  green: '#0dbc79',
  yellow: '#e5e510',
  blue: '#2472c8',
  magenta: '#bc3fbc',
  cyan: '#11a8cd',
  white: '#e5e5e5',
  brightBlack: '#666666',
  brightRed: '#f14c4c',
  brightGreen: '#23d18b',
  brightYellow: '#f5f543',
  brightBlue: '#3b8eea',
  brightMagenta: '#d670d6',
  brightCyan: '#29b8db',
  brightWhite: '#e5e5e5',
  cursor: '#d4d4d4',
  selectionBackground: '#264f78'
}

const headerBtnStyle: React.CSSProperties = {
  background: 'none',
  border: 'none',
  color: '#858585',
  cursor: 'pointer',
  fontSize: 16,
  padding: '2px 6px',
  lineHeight: 1,
  flexShrink: 0
}

interface FitFn {
  fit: () => void
  focus: () => void
}

const SGR_MOUSE_EVENT_RE = /^\x1b\[<(\d+);(\d+);(\d+)([mM])$/
const X10_MOUSE_EVENT_RE = /^\x1b\[M[\x00-\xff]{3}$/
const MOUSE_PRIVATE_MODES = new Set(['9', '1000', '1001', '1002', '1003', '1005', '1006', '1015', '1016'])

function isMouseReportEvent(data: string): boolean {
  return SGR_MOUSE_EVENT_RE.test(data) || X10_MOUSE_EVENT_RE.test(data)
}

function stripMouseModeControlSequences(data: string): string {
  // Drop DEC private mouse mode toggles so xterm keeps normal text selection.
  return data.replace(/\x1b\[\?([0-9;]+)([hl])/g, (_full, modes: string, action: string) => {
    const kept = modes
      .split(';')
      .map((m) => m.trim())
      .filter((m) => m.length > 0 && !MOUSE_PRIVATE_MODES.has(m))

    if (kept.length === 0) return ''
    return `\x1b[?${kept.join(';')}${action}`
  })
}

// Tracks whether the foreground app (e.g. Claude Code) enabled mouse tracking and
// which encoding it requested. We strip these modes from xterm's view to keep text
// selection working, but we still need to know they're active so the mouse wheel can
// be forwarded to the app as scroll reports instead of being turned into arrow keys.
interface MouseTrackingState {
  enabled: boolean
  sgr: boolean
}

function updateMouseTrackingFromData(data: string, state: MouseTrackingState): void {
  const re = /\x1b\[\?([0-9;]+)([hl])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(data)) !== null) {
    const on = m[2] === 'h'
    for (const mode of m[1].split(';').map((s) => s.trim())) {
      if (mode === '1000' || mode === '1002' || mode === '1003') state.enabled = on
      else if (mode === '1006') state.sgr = on
    }
  }
}

function buildWheelReport(state: MouseTrackingState, up: boolean, col: number, row: number): string {
  const btn = up ? 64 : 65
  if (state.sgr) {
    return `\x1b[<${btn};${col};${row}M`
  }
  // X10 encoding fallback (button + coordinates offset by 32)
  return `\x1b[M${String.fromCharCode(32 + btn)}${String.fromCharCode(32 + col)}${String.fromCharCode(32 + row)}`
}

// ── TerminalTab: one xterm.js instance per session tab ───────────────────────

interface TerminalTabProps {
  tabId: string
  toolId: string
  isActive: boolean
  isLocked: boolean
  onMount: (tabId: string, fit: FitFn) => void
  onUnmount: (tabId: string) => void
  onAttention: (tabId: string) => void
}

function TerminalTab({ tabId, toolId, isActive, isLocked, onMount, onUnmount, onAttention }: TerminalTabProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const toolIdRef = useRef(toolId)
  const isLockedRef = useRef(isLocked)
  // Tracks the foreground app's mouse-tracking state so the wheel can be forwarded
  // as scroll reports (e.g. to Claude Code) instead of xterm's arrow-key emulation.
  const mouseTrackingRef = useRef<MouseTrackingState>({ enabled: false, sgr: false })
  const ctrlHoverRef = useRef<{
    token: TerminalToken | null
    oscLink: { uri: string; range: IBufferRange } | null
    lastX: number
    lastY: number
    pointerInside: boolean
    active: boolean
  }>({
    token: null,
    oscLink: null,
    lastX: 0,
    lastY: 0,
    pointerInside: false,
    active: false
  })
  // Ref so OSC handler can read current isActive without stale closure
  const isActiveRef = useRef(isActive)
  const onAttentionRef = useRef(onAttention)
  // Refs so fit calls can check whether the terminal should fit its visible area
  const focusedPanel = usePanelStore((s) => s.focusedPanel)
  const swapPanelsOnFocus = usePanelStore((s) => s.swapPanelsOnFocus)
  const terminalFontConfig = usePanelStore((s) => s.terminalFontConfig)
  const focusedPanelRef = useRef(focusedPanel)
  const swapPanelsOnFocusRef = useRef(swapPanelsOnFocus)

  const effectiveFontSize = computeTerminalFontSize(
    terminalFontConfig.fontSize,
    toolId === 'plain-shell' ? DEFAULT_CLI_FONT_SCALE : terminalFontConfig.toolScales[toolId]
  )
  const effectiveFontSizeRef = useRef(effectiveFontSize)
  effectiveFontSizeRef.current = effectiveFontSize

  useEffect(() => { toolIdRef.current = toolId }, [toolId])
  useEffect(() => { isLockedRef.current = isLocked }, [isLocked])
  useEffect(() => { isActiveRef.current = isActive }, [isActive])
  useEffect(() => { onAttentionRef.current = onAttention }, [onAttention])
  useEffect(() => { focusedPanelRef.current = focusedPanel }, [focusedPanel])
  useEffect(() => { swapPanelsOnFocusRef.current = swapPanelsOnFocus }, [swapPanelsOnFocus])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const terminal = new Terminal({
      theme: VS_DARK_THEME,
      fontFamily: 'Cascadia Code, Consolas, monospace',
      fontSize: effectiveFontSizeRef.current,
      cursorBlink: true,
      allowTransparency: false,
      scrollback: 10000,
      linkHandler: {
        // Opening is handled uniformly by Ctrl+click in onMouseDownCapture so OSC 8
        // links never open without Ctrl or trigger twice.
        activate: () => {},
        hover: (_event, text, range) => {
          ctrlHoverRef.current.oscLink = { uri: text, range }
        },
        leave: () => {
          ctrlHoverRef.current.oscLink = null
        },
        allowNonHttpProtocols: true
      }
    })

    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(container)

    terminalRef.current = terminal
    fitAddonRef.current = fitAddon

    // Ctrl+hover highlights the token under the cursor using terminal selection;
    // Ctrl+click opens that token via the OS (URL or local path).
    const setPointerCursor = (enabled: boolean): void => {
      terminal.element?.classList.toggle('xterm-cursor-pointer', enabled)
    }

    const ctrlHoverSelectionOps = {
      hasSelection: () => terminal.hasSelection(),
      select: (col: number, row: number, length: number) => terminal.select(col, row, length),
      clearSelection: () => terminal.clearSelection(),
      setPointerCursor
    }

    const clearCtrlHover = (): void => {
      clearCtrlHoverState(ctrlHoverRef.current, ctrlHoverSelectionOps)
    }

    const resolveTokenAtPoint = (clientX: number, clientY: number): TerminalToken | null => {
      const screenEl = container.querySelector('.xterm-screen') as HTMLElement | null
      if (!screenEl) return null
      const rect = screenEl.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return null
      const x = clientX - rect.left
      const y = clientY - rect.top
      if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null

      const cols = terminal.cols
      const rows = terminal.rows
      if (cols <= 0 || rows <= 0) return null
      const col = Math.min(cols - 1, Math.floor((x / rect.width) * cols))
      const viewportRow = Math.min(rows - 1, Math.floor((y / rect.height) * rows))
      const bufferRow = terminal.buffer.active.viewportY + viewportRow

      // Prefer an active OSC 8 hyperlink when the cursor cell is within its range.
      const oscLink = ctrlHoverRef.current.oscLink
      if (oscLink) {
        const oscToken = oscRangeToToken(oscLink.uri, oscLink.range, cols)
        if (oscToken) {
          const cursorLinear = bufferRow * cols + col
          const startLinear = oscToken.row * cols + oscToken.col
          if (cursorLinear >= startLinear && cursorLinear < startLinear + oscToken.length) {
            return oscToken
          }
        }
      }

      return extractTerminalToken(terminal.buffer.active, col, bufferRow, cols)
    }

    const updateCtrlHover = (clientX: number, clientY: number): void => {
      const next = resolveTokenAtPoint(clientX, clientY)
      applyCtrlHoverToken(ctrlHoverRef.current, next, ctrlHoverSelectionOps)
    }

    const onMouseMove = (e: MouseEvent): void => {
      const state = ctrlHoverRef.current
      state.lastX = e.clientX
      state.lastY = e.clientY
      state.pointerInside = true
      if (e.ctrlKey && e.buttons === 0) {
        updateCtrlHover(e.clientX, e.clientY)
      } else if (!e.ctrlKey && state.active) {
        clearCtrlHover()
      }
    }

    const onMouseLeave = (): void => {
      ctrlHoverRef.current.pointerInside = false
      clearCtrlHover()
    }

    const openTerminalLinkTarget = async (target: string): Promise<void> => {
      try {
        const res = await window.editorApi.terminalOpenLink(target)
        if (!res.opened) return
        if (res.kind === 'project-file') {
          const fileTree = useFileTreeStore.getState()
          const node = await fileTree.revealPath(res.relativePath, 'file')
          const absPath = node?.path ?? res.path
          const relPath = node?.relativePath ?? res.relativePath
          useEditorStore.getState().openFileInEditor(absPath, relPath, {
            line: res.line,
            column: res.column,
            preserveFocus: true
          })
          if (node) fileTree.scrollToPath(node.path)
        } else if (res.kind === 'project-dir') {
          const fileTree = useFileTreeStore.getState()
          const node = await fileTree.revealPath(res.relativePath, 'directory')
          if (node) fileTree.scrollToPath(node.path)
        }
      } catch {
        // Ignore IPC errors on link open
      }
    }

    const onMouseDownCapture = (e: MouseEvent): void => {
      if (!e.ctrlKey || e.button !== 0) return
      const token = resolveTokenAtPoint(e.clientX, e.clientY)
      e.preventDefault()
      e.stopPropagation()
      clearCtrlHover()
      terminal.clearSelection()
      if (token) {
        void openTerminalLinkTarget(token.text)
      }
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (!isActiveRef.current) return
      const state = ctrlHoverRef.current
      if (e.key === 'Control' && !e.repeat && state.pointerInside) {
        updateCtrlHover(state.lastX, state.lastY)
      }
    }

    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key === 'Control') {
        clearCtrlHover()
      }
    }

    const onWindowBlur = (): void => {
      clearCtrlHover()
    }

    container.addEventListener('mousemove', onMouseMove)
    container.addEventListener('mouseleave', onMouseLeave)
    container.addEventListener('mousedown', onMouseDownCapture, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onWindowBlur)

    const copyTerminalSelection = (): void => {
      const selected = terminal.getSelection()
      if (selected) {
        navigator.clipboard.writeText(selected).catch(() => {})
      }
      terminal.clearSelection()
      ctrlHoverRef.current.active = false
      ctrlHoverRef.current.token = null
      setPointerCursor(false)
    }

    terminal.attachCustomKeyEventHandler((e) => {
      const isPlainShell = toolIdRef.current === 'plain-shell'
      const decision = classifyTerminalShortcut(e, {
        isPlainShell,
        hasSelection: terminal.hasSelection(),
        isLocked: isLockedRef.current
      })

      if (decision.preventDefault) {
        e.preventDefault()
      }

      switch (decision.action) {
        case 'copy':
          copyTerminalSelection()
          break
        case 'paste-or-image': {
          const { text, hasImage } = window.editorApi.terminalReadClipboard()
          if (text.length > 0) {
            terminal.paste(text)
          } else if (hasImage && !isPlainShell) {
            window.editorApi.terminalWrite(tabId, '\x16')
          }
          break
        }
        case 'paste-text': {
          const { text } = window.editorApi.terminalReadClipboard()
          if (text.length > 0) {
            terminal.paste(text)
          }
          break
        }
        case 'send-interrupt':
          window.editorApi.terminalWrite(tabId, '\x03')
          break
        case 'suppress':
        case 'passthrough':
          break
      }

      return decision.allowXterm
    })

    // Mouse wheel handling. When the foreground app (e.g. Claude Code) has mouse
    // tracking on, it lives on the alternate screen buffer where xterm has no
    // scrollback and would otherwise translate the wheel into cursor up/down keys
    // (which Claude Code reads as input-history navigation). Instead we forward the
    // wheel to the app as scroll reports so it scrolls its own transcript. When the
    // app has no mouse tracking (e.g. PowerShell), we let xterm scroll its scrollback.
    terminal.attachCustomWheelEventHandler((e) => {
      const state = mouseTrackingRef.current
      if (!state.enabled) return true // default: scroll xterm's own viewport
      if (isLockedRef.current) return false
      if (e.deltaY === 0) return false

      const rect = container.getBoundingClientRect()
      const cols = terminal.cols
      const rows = terminal.rows
      let col = 1
      let row = 1
      if (rect.width > 0 && rect.height > 0) {
        col = Math.min(cols, Math.max(1, Math.round(((e.clientX - rect.left) / rect.width) * cols)))
        row = Math.min(rows, Math.max(1, Math.round(((e.clientY - rect.top) / rect.height) * rows)))
      }

      // Approximate a line count from the wheel delta (pixels → ~3 lines per notch).
      let lines: number
      if (e.deltaMode === 1) lines = Math.abs(e.deltaY) // already in lines
      else if (e.deltaMode === 2) lines = Math.abs(e.deltaY) * rows // pages
      else lines = Math.abs(e.deltaY) / 33 // pixels
      lines = Math.min(15, Math.max(1, Math.round(lines)))

      const up = e.deltaY < 0
      let seq = ''
      for (let i = 0; i < lines; i++) seq += buildWheelReport(state, up, col, row)
      window.editorApi.terminalWrite(tabId, seq)
      return false
    })

    // D1: flash tab when Claude Code signals it's waiting (OSC 9)
    const oscDisposable = terminal.parser.registerOscHandler(9, (_data) => {
      if (!isActiveRef.current) {
        onAttentionRef.current(tabId)
      }
      return true
    })

    // Expose fit + focus to parent
    onMount(tabId, {
      fit: () => {
        try {
          fitAddon.fit()
          window.editorApi.terminalResize(tabId, terminal.cols, terminal.rows)
        } catch {}
      },
      focus: () => { terminal.focus() }
    })

    // Forward keypresses to PTY (blocked when tab is remotely locked)
    terminal.onData((data) => {
      if (isLockedRef.current) return
      // Some CLIs leave mouse-tracking enabled and xterm starts sending mouse
      // reports (SGR/X10). If the CLI does not consume them, they appear as
      // visible garbage in the prompt, so we drop those sequences here.
      if (isMouseReportEvent(data)) return
      window.editorApi.terminalWrite(tabId, data)
    })

    // Subscribe to PTY data for this tab
    const removeData = window.editorApi.onTerminalData((receivedTabId, data) => {
      if (receivedTabId === tabId) {
        // Track mouse-mode toggles before stripping them from xterm's view, so the
        // wheel handler knows whether to forward scroll reports to the app.
        updateMouseTrackingFromData(data, mouseTrackingRef.current)
        terminal.write(stripMouseModeControlSequences(data))
      }
    })



    // Initial fit if active and terminal fits its visible container
    if (isActive && (!swapPanelsOnFocusRef.current || focusedPanelRef.current === 'terminal')) {
      requestAnimationFrame(() => {
        try {
          fitAddon.fit()
          window.editorApi.terminalResize(tabId, terminal.cols, terminal.rows)
        } catch {}
      })
    }

    return () => {
      container.removeEventListener('mousemove', onMouseMove)
      container.removeEventListener('mouseleave', onMouseLeave)
      container.removeEventListener('mousedown', onMouseDownCapture, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onWindowBlur)
      oscDisposable.dispose()
      removeData()
      onUnmount(tabId)
      terminal.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
    }
  }, [tabId]) // eslint-disable-line react-hooks/exhaustive-deps

  // Live-update xterm font size when global terminal font size or per-CLI scale changes
  useEffect(() => {
    const terminal = terminalRef.current
    if (!terminal || terminal.options.fontSize === effectiveFontSize) return
    terminal.options.fontSize = effectiveFontSize
    if (isActiveRef.current && (!swapPanelsOnFocusRef.current || focusedPanelRef.current === 'terminal')) {
      const frame = requestAnimationFrame(() => {
        try {
          fitAddonRef.current?.fit()
          const term = terminalRef.current
          if (term) {
            window.editorApi.terminalResize(tabId, term.cols, term.rows)
          }
        } catch {}
      })
      return () => cancelAnimationFrame(frame)
    }
    return undefined
  }, [effectiveFontSize, tabId])

  // Fit when becoming the active tab — when focus-swap is off, or when terminal has focus
  useEffect(() => {
    if (isActive && (!swapPanelsOnFocusRef.current || focusedPanelRef.current === 'terminal') && fitAddonRef.current && terminalRef.current) {
      // Next frame: the now-visible container has been laid out.
      const frame = requestAnimationFrame(() => {
        try {
          fitAddonRef.current?.fit()
          const term = terminalRef.current
          if (term) {
            window.editorApi.terminalResize(tabId, term.cols, term.rows)
          }
        } catch {}
      })
      return () => cancelAnimationFrame(frame)
    }
    return undefined
  }, [isActive, tabId])

  // H1: Right-click = copy selection or paste (no context menu)
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    const terminal = terminalRef.current
    if (!terminal) return
    if (terminal.hasSelection()) {
      const selected = terminal.getSelection()
      if (selected) {
        navigator.clipboard.writeText(selected).catch(() => {})
      }
      terminal.clearSelection()
      ctrlHoverRef.current.active = false
      ctrlHoverRef.current.token = null
      terminal.element?.classList.remove('xterm-cursor-pointer')
    } else {
      if (isLockedRef.current) return
      const { text } = window.editorApi.terminalReadClipboard()
      if (text.length > 0) terminal.paste(text)
    }
  }

  return (
    <div
      ref={containerRef}
      onContextMenu={handleContextMenu}
      style={{
        position: 'absolute',
        inset: 0,
        display: isActive ? 'block' : 'none',
        overflow: 'hidden'
      }}
    />
  )
}

// ── TerminalPanel: tab strip + xterm.js instances ────────────────────────────

interface TerminalPanelProps {
  style?: React.CSSProperties
}

export default function TerminalPanel({ style }: TerminalPanelProps): React.ReactElement {
  const { terminalCollapsed, collapsedWidthPx, toggleTerminalCollapse, focusTerminal, focusedPanel, swapPanelsOnFocus } =
    usePanelStore()

  const { tabs, activeTabId, initialized, remoteLockedTabs, initWithTab, initWithTabs, resetTabs, addTab, setActiveTab, closeTab, updateSlug, updateSessionId, markExited, setAttention, setRemoteLocked } =
    useSessionStore()

  const projectPath = useFileTreeStore((s) => s.projectPath)

  useEffect(() => {
    const store = useSubagentStore.getState()
    if (!projectPath) {
      store.setAll([])
      return
    }
    let cancelled = false
    window.editorApi.subagentList().then((states) => {
      if (!cancelled) useSubagentStore.getState().setAll(states)
    }).catch(() => {})
    const unsub = window.editorApi.onSubagentState((state) => {
      useSubagentStore.getState().setTab(state)
    })
    return () => {
      cancelled = true
      unsub()
    }
  }, [projectPath])

  const [deadSessionDialog, setDeadSessionDialog] = useState(false)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [addMenuTools, setAddMenuTools] = useState<SelectableToolEntry[]>([])
  const addMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!addMenuOpen) return
    let cancelled = false
    Promise.all([
      window.editorApi.getCliTools(),
      window.editorApi.getActivatedTools()
    ]).then(([allTools, activated]) => {
      if (cancelled) return
      const tools = buildProjectSelectableTools(allTools, activated)
      if (!tools.some((t) => t.id === 'plain-shell')) {
        tools.push({ id: 'plain-shell', name: 'Terminal', disabled: false })
      }
      setAddMenuTools(tools)
    }).catch(() => {})
    const onDown = (e: MouseEvent): void => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) setAddMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setAddMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      cancelled = true
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [addMenuOpen])

  // The pipeline tab sits in the same strip but outside the session store: while it is
  // selected the session tabs keep their selection (PTY input, history, remote stay bound to it).
  // The plan is the parent of the pipeline in this tab, so it is there as soon as the project has a plan.
  // A feature turned off in Settings hides its tab (docs/task-tracker-implementation.md §10).
  const features = useFeatureStore(shownFeatures)
  const planExists = usePlanStore(hasPlans)
  const hasRunTab = usePipelineStore(hasPipelineTab)
  const pipelineTabDismissed = usePipelineStore((s) => s.tabDismissed)
  const pipelineTabForced = usePipelineStore((s) => s.tabForced)
  const pipelineViewActive = usePipelineStore((s) => s.viewActive)
  const setPipelineActive = usePipelineStore((s) => s.setViewActive)
  const pipelineAvailable = features.pipelines || features.plans
  const pipelineTab = pipelineAvailable && (pipelineTabForced || (!pipelineTabDismissed && pipelineTabShown(features, hasRunTab, planExists)))
  const pipelineActive = pipelineViewActive && pipelineTab
  const terminalVisible = !pipelineActive

  // Any session tab switch (click, keyboard, main process) leaves the pipeline tab.
  useEffect(() => { setPipelineActive(false) }, [activeTabId, setPipelineActive])

  const activeTab = tabs.find((tab) => tab.tabId === activeTabId)

  // Tool name for the collapsed label — derived reactively from the active tab
  const currentToolName = useSessionStore(
    (s) => s.tabs.find((t) => t.tabId === s.activeTabId)?.toolName ?? 'terminal'
  )

  // Map of tabId → fit+focus functions (populated by TerminalTab on mount)
  const fitFunctions = useRef<Map<string, FitFn>>(new Map())
  const containerRef = useRef<HTMLDivElement>(null)

  // Track whether fit() calls are allowed: always when focus-swap is disabled,
  // or when the terminal panel has focus while focus-swap is enabled.
  // useLayoutEffect runs synchronously after DOM updates, so the ref is current
  // before any ResizeObserver callbacks fire for that same DOM change.
  const shouldFitRef = useRef(!swapPanelsOnFocus || focusedPanel === 'terminal')
  useLayoutEffect(() => {
    const allowFit = !swapPanelsOnFocus || focusedPanel === 'terminal'
    shouldFitRef.current = allowFit
    // Re-fit immediately when terminal regains focus or focus-swap is turned off
    if (allowFit && activeTabId) {
      fitFunctions.current.get(activeTabId)?.fit()
    }
  }, [focusedPanel, swapPanelsOnFocus, activeTabId])

  const handleMount = useCallback((tabId: string, fitFn: FitFn) => {
    fitFunctions.current.set(tabId, fitFn)
  }, [])

  const handleUnmount = useCallback((tabId: string) => {
    fitFunctions.current.delete(tabId)
  }, [])

  const handleAttention = useCallback((tabId: string) => {
    setAttention(tabId, true)
  }, [setAttention])

  // H2: Focus xterm when clicking a tab (including the already-active one)
  const handleSelectTab = useCallback((tabId: string) => {
    // Render the switch synchronously: a terminal that is still hidden cannot take focus.
    flushSync(() => {
      setPipelineActive(false)
      setActiveTab(tabId)
    })
    fitFunctions.current.get(tabId)?.focus()
  }, [setActiveTab, setPipelineActive])

  // H3: Close tab — kill PTY, remove from store
  const handleCloseTab = useCallback((tabId: string) => {
    if (tabs.length <= 1) return // can't close the last tab
    window.editorApi.terminalCloseTab(tabId)
    closeTab(tabId)
  }, [tabs.length, closeTab])

  // C1/C2: drag & drop files into terminal
  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }, [])

  const handleDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    if (!activeTabId) return

    // Files and folders, from Explorer or from AIDE's own file tree (an OS-level drag)
    if (e.dataTransfer.files.length === 0) return
    const absPath = window.editorApi.getPathForFile(e.dataTransfer.files[0])
    if (!absPath) return

    let text: string
    if (projectPath && (absPath.startsWith(projectPath + '\\') || absPath.startsWith(projectPath + '/'))) {
      const rel = absPath.slice(projectPath.length + 1).replace(/\\/g, '/')
      text = `@${rel} `
    } else {
      text = `${absPath} `
    }

    window.editorApi.terminalWrite(activeTabId, text)
    fitFunctions.current.get(activeTabId)?.focus()
  }, [activeTabId, projectPath])

  // Initialize on first mount: restore saved sessions or create initial PTY tab
  const initCalledRef = useRef(false)
  useEffect(() => {
    if (initialized || initCalledRef.current) return
    initCalledRef.current = true
    window.editorApi.terminalCreateInitial().then((result) => {
      if (!result) return
      if (result.tabs.length === 1) {
        initWithTab(result.tabs[0])
      } else if (result.tabs.length > 1) {
        const activeTab = result.activeSessionId
          ? result.tabs.find((t) => t.sessionId === result.activeSessionId)
          : null
        initWithTabs(result.tabs, activeTab?.tabId ?? null)
      }
    })
  }, [initialized, initWithTab, initWithTabs])

  // Sessions are now saved on window close from the main process (editor.ts)
  // No debounced persistence needed here

  // Listen for push events from main process
  useEffect(() => {
    const removeTitle = window.editorApi.onTerminalTabTitle((tabId, title) => updateSlug(tabId, title))
    const removeSessionId = window.editorApi.onTerminalTabSessionId((tabId, sessionId) =>
      updateSessionId(tabId, sessionId)
    )
    const removeExited = window.editorApi.onTerminalTabExited((tabId) => markExited(tabId))
    const removeSwitch = window.editorApi.onTerminalSwitchTab((tabId) => setActiveTab(tabId))
    const removeNewTab = window.editorApi.onTerminalNewTab((tab) => addTab(tab))
    const removeDeadSession = window.editorApi.onTerminalDeadSession((tabId, _sessionId) => {
      // Close the dead tab (unless it's the last one)
      if (useSessionStore.getState().tabs.length > 1) {
        window.editorApi.terminalCloseTab(tabId)
        closeTab(tabId)
      }
      setDeadSessionDialog(true)
    })

    // Silent tab close from restore (dead session during startup)
    const removeTabClosed = window.editorApi.onTerminalTabClosed((tabId) => {
      closeTab(tabId)
    })

    // Atomic tab reset (e.g. Standard <-> Isolated mode switch, including when fresh spawn fails)
    const removeResetTabs = window.editorApi.onTerminalResetTabs((nextTabs) => {
      resetTabs(nextTabs)
    })

    const removeRemoteLock = window.editorApi.onRemoteTabLockChanged((tabId, locked) => {
      setRemoteLocked(tabId, locked)
      // While taken, the PTY had the remote client's size: give the tab the desktop's size back.
      if (!locked && useSessionStore.getState().activeTabId === tabId) fitFunctions.current.get(tabId)?.fit()
    })

    return () => {
      removeTitle()
      removeSessionId()
      removeExited()
      removeSwitch()
      removeNewTab()
      removeDeadSession()
      removeTabClosed()
      removeResetTabs()
      removeRemoteLock()
    }
  }, [updateSessionId, markExited, setActiveTab, addTab, updateSlug, closeTab, resetTabs, setRemoteLocked])

  // Resize active terminal when the panel container resizes — but only when the
  // terminal panel has focus. When the editor takes focus the container shrinks,
  // but we intentionally skip fit() so xterm keeps its cols/rows intact and the
  // content is merely clipped by overflow:hidden rather than reflown.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const observer = new ResizeObserver(() => {
      if (activeTabId && shouldFitRef.current) {
        fitFunctions.current.get(activeTabId)?.fit()
      }
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [activeTabId])

  // Collapsed state: 20px vertical strip
  if (terminalCollapsed) {
    return (
      <div
        style={{
          width: collapsedWidthPx,
          flexShrink: 0,
          background: '#1e1e1e',
          borderLeft: '1px solid #3d3d3d',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'pointer',
          overflow: 'hidden',
          ...style
        }}
        onClick={() => {
          toggleTerminalCollapse()
          focusTerminal()
        }}
        title="Restore terminal"
      >
        <span
          style={{
            writingMode: 'vertical-rl',
            transform: 'rotate(180deg)',
            fontSize: 11,
            color: '#555',
            letterSpacing: 1,
            userSelect: 'none',
            whiteSpace: 'nowrap'
          }}
        >
          {currentToolName}
        </span>
      </div>
    )
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        background: '#1e1e1e',
        ...style
      }}
      onMouseDown={focusTerminal}
    >
      <RunStateBanner />

      {/* Terminal panel header */}
      <div
        style={{
          height: 35,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          paddingLeft: 6,
          paddingRight: 4,
          gap: 2,
          background: '#2d2d2d',
          borderBottom: '1px solid #3d3d3d'
        }}
      >
        {/* Session tab strip — scrolls horizontally on overflow */}
        {pipelineTab && <PipelineTabButton isActive={pipelineActive} onSelect={() => setPipelineActive(true)} />}
        <TabStrip
          tabs={tabs}
          activeTabId={terminalVisible ? activeTabId : null}
          remoteLockedTabs={remoteLockedTabs}
          onSelectTab={handleSelectTab}
          onCloseTab={handleCloseTab}
        />

        {/* 📱 Take back — shown when active tab is remotely locked */}
        {terminalVisible && activeTabId && remoteLockedTabs.has(activeTabId) && (
          <button
            title="Take back control from mobile"
            style={{ ...headerBtnStyle, color: '#4fc3f7', fontSize: 13 }}
            onClick={(e) => {
              e.stopPropagation()
              window.editorApi.remoteTakeBack(activeTabId)
            }}
          >
            Take back
          </button>
        )}

        {/* [ history ] open history viewer for current tab */}
        {(() => {
          if (!terminalVisible || !activeTab?.sessionId) return null
          return (
            <button
              title="Open session history"
              style={headerBtnStyle}
              onClick={(e) => {
                e.stopPropagation()
                window.editorApi.terminalOpenHistory(
                  activeTab.sessionId!,
                  activeTab.toolId,
                  activeTab.slug
                )
              }}
            >
              ☰
            </button>
          )
        })()}

        {/* [ + ] open session, viewer, or plans/pipelines */}
        <div ref={addMenuRef} style={{ position: 'relative', flexShrink: 0 }}>
          <button
            title="Open session, viewer, or panel"
            style={{ ...headerBtnStyle, color: addMenuOpen ? '#d4d4d4' : '#858585' }}
            onClick={(e) => {
              e.stopPropagation()
              setAddMenuOpen((o) => !o)
            }}
          >
            +
          </button>
          {addMenuOpen && (
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                position: 'absolute',
                top: '100%',
                right: 0,
                marginTop: 2,
                zIndex: 100,
                minWidth: 180,
                background: '#252526',
                border: '1px solid #454545',
                borderRadius: 4,
                boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
                padding: '4px 0',
                fontFamily: 'Segoe UI, sans-serif',
                fontSize: 12
              }}
            >
              <AddMenuItem
                label="Session…"
                onClick={() => {
                  setAddMenuOpen(false)
                  window.editorApi.terminalOpenSessionPicker()
                }}
              />
              {addMenuTools.length > 0 && (
                <>
                  <div style={{ height: 1, background: '#3d3d3d', margin: '4px 0' }} />
                  {addMenuTools.map((tool) => (
                    <AddMenuItem
                      key={tool.id}
                      label={`New ${tool.name}`}
                      disabled={tool.disabled}
                      title={tool.disabledReason}
                      onClick={() => {
                        if (tool.disabled) return
                        setAddMenuOpen(false)
                        window.editorApi.terminalCreateNew(tool.id).then((tab) => {
                          if (tab) addTab(tab)
                        }).catch(() => {})
                      }}
                    />
                  ))}
                </>
              )}
              <div style={{ height: 1, background: '#3d3d3d', margin: '4px 0' }} />
              <AddMenuItem
                label="File Viewer"
                onClick={() => {
                  setAddMenuOpen(false)
                  window.editorApi.openFileViewer()
                }}
              />
              {features.webView && (
                <AddMenuItem
                  label="Web View"
                  onClick={() => {
                    setAddMenuOpen(false)
                    window.editorApi.openWebView()
                  }}
                />
              )}
              {pipelineAvailable && (
                <AddMenuItem
                  label="Plans & Pipelines"
                  onClick={() => {
                    setAddMenuOpen(false)
                    usePipelineStore.getState().openTab()
                  }}
                />
              )}
            </div>
          )}
        </div>

        {/* [ collapse ] */}
        <button
          title="Collapse terminal"
          style={headerBtnStyle}
          onClick={(e) => {
            e.stopPropagation()
            toggleTerminalCollapse()
          }}
        >
          ⌄
        </button>
      </div>

      {/* Running / finished AIDE subagents for the active terminal tab */}
      <SubagentBanner tabId={terminalVisible ? activeTabId : null} />

      {/* xterm.js instances (one per tab, stacked with position:absolute) */}
      <div
        ref={containerRef}
        style={{ flex: 1, position: 'relative', overflow: 'hidden' }}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
      >
        {tabs.map((tab) => (
          <TerminalTab
            key={tab.tabId}
            tabId={tab.tabId}
            toolId={tab.toolId}
            isActive={terminalVisible && tab.tabId === activeTabId}
            isLocked={remoteLockedTabs.has(tab.tabId)}
            onMount={handleMount}
            onUnmount={handleUnmount}
            onAttention={handleAttention}
          />
        ))}
        {pipelineActive && <PipelineView />}
        {!initialized && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#444',
              fontSize: 12
            }}
          >
            Starting terminal…
          </div>
        )}
      </div>

      {/* Dead session notification dialog */}
      {deadSessionDialog && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0,0,0,0.5)',
            zIndex: 100
          }}
        >
          <div style={{
            background: '#252526',
            border: '1px solid #3d3d3d',
            borderRadius: 6,
            padding: '20px 24px',
            maxWidth: 360,
            textAlign: 'center'
          }}>
            <div style={{ color: '#d4d4d4', fontSize: 13, marginBottom: 16 }}>
              Session not found. The tab has been closed.
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
              <button
                onClick={() => setDeadSessionDialog(false)}
                style={{
                  background: '#3d3d3d',
                  color: '#d4d4d4',
                  border: 'none',
                  borderRadius: 4,
                  padding: '6px 16px',
                  cursor: 'pointer',
                  fontSize: 12
                }}
              >
                OK
              </button>
              <button
                onClick={() => {
                  setDeadSessionDialog(false)
                  window.editorApi.terminalCreateNew().then((tab) => {
                    if (tab) addTab(tab)
                  })
                }}
                style={{
                  background: '#0e639c',
                  color: '#fff',
                  border: 'none',
                  borderRadius: 4,
                  padding: '6px 16px',
                  cursor: 'pointer',
                  fontSize: 12
                }}
              >
                Start New Session
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}

// ── TabButton ─────────────────────────────────────────────────────────────────

interface TabButtonProps {
  tab: { tabId: string; sessionId: string | null; slug: string; exited: boolean; attention: boolean }
  isActive: boolean
  isLocked: boolean
  canClose: boolean
  tabRef?: (el: HTMLDivElement | null) => void
  onSelect: () => void
  onClose: () => void
}

function TabButton({ tab, isActive, isLocked, canClose, tabRef, onSelect, onClose }: TabButtonProps): React.ReactElement {
  const [dim, setDim] = useState(false)
  const [hovered, setHovered] = useState(false)
  const subagentState = useSubagentStore((s) => s.byTab[tab.tabId])
  const runningSubagents = subagentState?.running.length ?? 0
  const pendingFinishedSubagents = subagentState?.pendingFinished.length ?? 0
  const tooltip = [tab.slug, ...(tab.sessionId ? [`[${tab.sessionId}]`] : [])].join('\n')

  useEffect(() => {
    if (!tab.attention && pendingFinishedSubagents === 0) {
      setDim(false)
      return
    }
    const id = setInterval(() => setDim((d) => !d), 500)
    return () => clearInterval(id)
  }, [tab.attention, pendingFinishedSubagents])

  const color = tab.attention
    ? dim ? '#555' : '#f0a500'  // amber blink — same as log panel
    : tab.exited
      ? '#555'
      : isActive
        ? '#d4d4d4'
        : '#858585'

  return (
    <div
      ref={tabRef}
      onClick={onSelect}
      onMouseDown={(e) => {
        if (e.button === 1 && canClose) {
          e.preventDefault()
        }
      }}
      onAuxClick={(e) => {
        if (e.button === 1 && canClose) {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={tooltip}
      style={{
        background: isActive ? '#1e1e1e' : '#2d2d2d',
        color,
        fontSize: 12,
        padding: '4px 6px 4px 10px',
        borderRadius: '3px 3px 0 0',
        cursor: 'pointer',
        border: '1px solid #3d3d3d',
        borderBottom: isActive ? '1px solid #1e1e1e' : 'none',
        whiteSpace: 'nowrap',
        lineHeight: 1.5,
        flexShrink: 0,
        maxWidth: 200,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        userSelect: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 4
      }}
    >
      {isLocked && <span title="Remotely controlled" style={{ flexShrink: 0, fontSize: 12 }}>📱</span>}
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{tab.slug}</span>
      {runningSubagents > 0 && (
        <span
          title={`${runningSubagents} running subagent${runningSubagents === 1 ? '' : 's'}`}
          style={{
            flexShrink: 0,
            fontSize: 10,
            padding: '0 4px',
            borderRadius: 3,
            background: '#22303c',
            color: '#4fc3f7',
            fontVariantNumeric: 'tabular-nums'
          }}
        >
          {runningSubagents}
        </span>
      )}
      {pendingFinishedSubagents > 0 && (
        <span
          title={`${pendingFinishedSubagents} finished subagent${pendingFinishedSubagents === 1 ? '' : 's'} waiting to notify`}
          style={{
            flexShrink: 0,
            fontSize: 10,
            color: dim ? '#6b5218' : '#ffd866'
          }}
        >
          ✓
        </span>
      )}
      {canClose && (hovered || isActive) && (
        <span
          onClick={(e) => { e.stopPropagation(); onClose() }}
          title="Close tab"
          style={{
            fontSize: 14,
            lineHeight: 1,
            color: '#858585',
            cursor: 'pointer',
            flexShrink: 0,
            padding: '0 2px',
            borderRadius: 3
          }}
          onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = '#d4d4d4'; (e.currentTarget as HTMLElement).style.background = '#3d3d3d' }}
          onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = '#858585'; (e.currentTarget as HTMLElement).style.background = 'none' }}
        >
          ×
        </span>
      )}
    </div>
  )
}

// ── TabStrip ─────────────────────────────────────────────────────────────────

interface TabStripItem {
  tabId: string
  sessionId: string | null
  slug: string
  exited: boolean
  attention: boolean
}

interface TabStripProps {
  tabs: TabStripItem[]
  activeTabId: string | null
  remoteLockedTabs: Set<string>
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) {
    if (!b.has(v)) return false
  }
  return true
}

function getTabStripFadeMask(canScrollLeft: boolean, canScrollRight: boolean): string | undefined {
  if (canScrollLeft && canScrollRight) {
    return 'linear-gradient(to right, transparent 0, black 20px, black calc(100% - 20px), transparent 100%)'
  }
  if (canScrollLeft) {
    return 'linear-gradient(to right, transparent 0, black 20px, black 100%)'
  }
  if (canScrollRight) {
    return 'linear-gradient(to right, black 0, black calc(100% - 20px), transparent 100%)'
  }
  return undefined
}

function TabStrip({ tabs, activeTabId, remoteLockedTabs, onSelectTab, onCloseTab }: TabStripProps): React.ReactElement {
  const stripRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const tabElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)
  const [hiddenTabIds, setHiddenTabIds] = useState<Set<string>>(() => new Set())
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuBtnHovered, setMenuBtnHovered] = useState(false)
  const [attentionDim, setAttentionDim] = useState(false)
  const subagentsByTab = useSubagentStore((s) => s.byTab)

  const hasOverflow = canScrollLeft || canScrollRight

  const hiddenHasAttention = tabs.some(
    (tab) =>
      hiddenTabIds.has(tab.tabId) &&
      (tab.attention || (subagentsByTab[tab.tabId]?.pendingFinished.length ?? 0) > 0)
  )

  const updateScrollState = useCallback(() => {
    const el = stripRef.current
    if (!el) return
    setCanScrollLeft(el.scrollLeft > 1)
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1)

    const stripRect = el.getBoundingClientRect()
    const nextHidden = new Set<string>()
    for (const [id, tabEl] of tabElsRef.current) {
      const r = tabEl.getBoundingClientRect()
      if (r.left < stripRect.left - 4 || r.right > stripRect.right + 4) {
        nextHidden.add(id)
      }
    }
    setHiddenTabIds((prev) => (setsEqual(prev, nextHidden) ? prev : nextHidden))
  }, [])

  // Recompute overflow when tabs or subagent badges change layout
  useLayoutEffect(() => {
    updateScrollState()
  }, [tabs, subagentsByTab, updateScrollState])

  // Recompute overflow when the strip resizes (window resize, 25%/75% panel swap)
  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    const ro = new ResizeObserver(updateScrollState)
    ro.observe(el)
    return () => ro.disconnect()
  }, [updateScrollState])

  // Translate vertical mouse wheel into horizontal scroll over the tab strip
  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth) return
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
      e.preventDefault()
      let delta = e.deltaY
      if (e.deltaMode === 1) delta *= 32
      else if (e.deltaMode === 2) delta *= el.clientWidth
      el.scrollLeft += delta
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // Keep the active tab scrolled into view when switched or created
  useEffect(() => {
    if (!activeTabId) return
    tabElsRef.current.get(activeTabId)?.scrollIntoView({
      inline: 'nearest',
      block: 'nearest',
      behavior: 'smooth'
    })
  }, [activeTabId])

  // Close the overflow dropdown once all tabs fit again
  useEffect(() => {
    if (!hasOverflow && menuOpen) setMenuOpen(false)
  }, [hasOverflow, menuOpen])

  // Close the overflow dropdown on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  // Blink the overflow button when an off-screen tab requires attention
  useEffect(() => {
    if (!hiddenHasAttention) {
      setAttentionDim(false)
      return
    }
    const id = setInterval(() => setAttentionDim((d) => !d), 500)
    return () => clearInterval(id)
  }, [hiddenHasAttention])

  const fadeMask = getTabStripFadeMask(canScrollLeft, canScrollRight)

  return (
    <>
      <div
        ref={stripRef}
        onScroll={updateScrollState}
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          alignItems: 'flex-end',
          overflowX: 'auto',
          overflowY: 'hidden',
          gap: 2,
          scrollbarWidth: 'none',
          maskImage: fadeMask,
          WebkitMaskImage: fadeMask
        }}
      >
        {tabs.map((tab) => (
          <TabButton
            key={tab.tabId}
            tab={tab}
            isActive={tab.tabId === activeTabId}
            isLocked={remoteLockedTabs.has(tab.tabId)}
            canClose={tabs.length > 1}
            tabRef={(el) => {
              if (el) tabElsRef.current.set(tab.tabId, el)
              else tabElsRef.current.delete(tab.tabId)
            }}
            onSelect={() => onSelectTab(tab.tabId)}
            onClose={() => onCloseTab(tab.tabId)}
          />
        ))}
      </div>

      {hasOverflow && (
        <div ref={menuRef} style={{ position: 'relative', flexShrink: 0 }}>
          <button
            title={hiddenHasAttention ? 'All tabs (hidden tab needs attention)' : 'All open tabs'}
            onMouseDown={(e) => e.stopPropagation()}
            onMouseEnter={() => setMenuBtnHovered(true)}
            onMouseLeave={() => setMenuBtnHovered(false)}
            onClick={(e) => {
              e.stopPropagation()
              setMenuOpen((o) => !o)
            }}
            style={{
              background: menuOpen ? '#3d3d3d' : menuBtnHovered ? '#363636' : 'transparent',
              border: 'none',
              borderRadius: 3,
              color: hiddenHasAttention
                ? attentionDim ? '#6b5218' : '#f0a500'
                : menuOpen || menuBtnHovered ? '#d4d4d4' : '#9a9a9a',
              cursor: 'pointer',
              fontSize: 11,
              padding: '3px 6px',
              lineHeight: 1,
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              fontVariantNumeric: 'tabular-nums',
              userSelect: 'none'
            }}
          >
            {hiddenHasAttention && (
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  background: attentionDim ? '#6b5218' : '#f0a500',
                  flexShrink: 0
                }}
              />
            )}
            <span style={{ fontSize: 10 }}>▾</span>
            <span>{tabs.length}</span>
          </button>

          {menuOpen && (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              style={{
                position: 'absolute',
                top: '100%',
                right: 0,
                marginTop: 2,
                zIndex: 100,
                minWidth: 220,
                maxWidth: 320,
                maxHeight: 360,
                overflowY: 'auto',
                background: '#252526',
                border: '1px solid #454545',
                borderRadius: 4,
                boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
                padding: '4px 0',
                fontFamily: 'Segoe UI, sans-serif',
                fontSize: 12
              }}
            >
              {tabs.map((tab) => (
                <TabOverflowMenuItem
                  key={tab.tabId}
                  tab={tab}
                  isActive={tab.tabId === activeTabId}
                  isLocked={remoteLockedTabs.has(tab.tabId)}
                  canClose={tabs.length > 1}
                  onSelect={() => {
                    setMenuOpen(false)
                    onSelectTab(tab.tabId)
                    tabElsRef.current.get(tab.tabId)?.scrollIntoView({
                      inline: 'nearest',
                      block: 'nearest',
                      behavior: 'smooth'
                    })
                  }}
                  onClose={() => onCloseTab(tab.tabId)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </>
  )
}

interface TabOverflowMenuItemProps {
  tab: TabStripItem
  isActive: boolean
  isLocked: boolean
  canClose: boolean
  onSelect: () => void
  onClose: () => void
}

function TabOverflowMenuItem({
  tab,
  isActive,
  isLocked,
  canClose,
  onSelect,
  onClose
}: TabOverflowMenuItemProps): React.ReactElement {
  const [hovered, setHovered] = useState(false)
  const [closeHovered, setCloseHovered] = useState(false)
  const [dim, setDim] = useState(false)
  const subagentState = useSubagentStore((s) => s.byTab[tab.tabId])
  const runningSubagents = subagentState?.running.length ?? 0
  const pendingFinishedSubagents = subagentState?.pendingFinished.length ?? 0
  const tooltip = [tab.slug, ...(tab.sessionId ? [`[${tab.sessionId}]`] : [])].join('\n')

  useEffect(() => {
    if (!tab.attention && pendingFinishedSubagents === 0) {
      setDim(false)
      return
    }
    const id = setInterval(() => setDim((d) => !d), 500)
    return () => clearInterval(id)
  }, [tab.attention, pendingFinishedSubagents])

  const textColor = tab.attention
    ? dim ? '#8a6820' : '#f0a500'
    : tab.exited
      ? '#666'
      : hovered || isActive
        ? '#ffffff'
        : '#cccccc'

  return (
    <div
      role="menuitem"
      title={tooltip}
      onClick={onSelect}
      onMouseDown={(e) => {
        if (e.button === 1 && canClose) {
          e.preventDefault()
        }
      }}
      onAuxClick={(e) => {
        if (e.button === 1 && canClose) {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '6px 8px 6px 10px',
        background: hovered ? '#094771' : isActive ? '#2a2d2e' : 'transparent',
        borderLeft: `2px solid ${isActive ? '#0e639c' : 'transparent'}`,
        color: textColor,
        fontWeight: isActive ? 600 : 400,
        cursor: 'pointer',
        userSelect: 'none'
      }}
    >
      {isLocked && <span title="Remotely controlled" style={{ flexShrink: 0, fontSize: 12 }}>📱</span>}
      <span
        style={{
          flex: 1,
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap'
        }}
      >
        {tab.slug}
      </span>
      {runningSubagents > 0 && (
        <span
          title={`${runningSubagents} running subagent${runningSubagents === 1 ? '' : 's'}`}
          style={{
            flexShrink: 0,
            fontSize: 10,
            padding: '0 4px',
            borderRadius: 3,
            background: '#22303c',
            color: '#4fc3f7',
            fontVariantNumeric: 'tabular-nums',
            fontWeight: 400
          }}
        >
          {runningSubagents}
        </span>
      )}
      {pendingFinishedSubagents > 0 && (
        <span
          title={`${pendingFinishedSubagents} finished subagent${pendingFinishedSubagents === 1 ? '' : 's'} waiting to notify`}
          style={{
            flexShrink: 0,
            fontSize: 10,
            color: dim ? '#6b5218' : '#ffd866',
            fontWeight: 400
          }}
        >
          ✓
        </span>
      )}
      {canClose && (
        <button
          type="button"
          title="Close tab"
          onClick={(e) => {
            e.stopPropagation()
            onClose()
          }}
          onMouseEnter={() => setCloseHovered(true)}
          onMouseLeave={() => setCloseHovered(false)}
          style={{
            background: closeHovered ? 'rgba(255,255,255,0.15)' : 'none',
            border: 'none',
            borderRadius: 3,
            color: closeHovered ? '#ffffff' : hovered ? '#cccccc' : '#6e6e6e',
            cursor: 'pointer',
            fontSize: 14,
            lineHeight: 1,
            padding: '0 3px',
            flexShrink: 0
          }}
        >
          ×
        </button>
      )}
    </div>
  )
}

function AddMenuItem({
  label,
  onClick,
  disabled = false,
  title
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  title?: string
}): React.ReactElement {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      disabled={disabled}
      title={title}
      onClick={disabled ? undefined : onClick}
      onMouseEnter={() => { if (!disabled) setHovered(true) }}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'block',
        width: '100%',
        textAlign: 'left',
        padding: '6px 12px',
        background: !disabled && hovered ? '#094771' : 'transparent',
        color: disabled ? '#666666' : hovered ? '#ffffff' : '#d4d4d4',
        border: 'none',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.65 : 1,
        fontSize: 12,
        fontFamily: 'inherit',
        whiteSpace: 'nowrap'
      }}
    >
      {label}
    </button>
  )
}
