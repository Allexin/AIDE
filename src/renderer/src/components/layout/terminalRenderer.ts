import type { ITerminalAddon } from '@xterm/xterm'
import { WebglAddon } from '@xterm/addon-webgl'
import { logManager } from '../../store/useLogStore'

const SOFTWARE_WEBGL_RENDERER_RE =
  /swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render|\bsoftware\b/i

export interface Webgl2ContextLike {
  RENDERER?: number
  getExtension: (name: string) => unknown
  getParameter?: (pname: number) => unknown
}

export interface CanvasLike {
  getContext: (
    contextId: 'webgl2',
    options?: { failIfMajorPerformanceCaveat?: boolean }
  ) => Webgl2ContextLike | null
}

export interface WebglAddonLike extends ITerminalAddon {
  onContextLoss: (listener: () => void) => { dispose: () => void }
}

export interface WebglTerminalLike {
  rows: number
  loadAddon: (addon: WebglAddonLike) => void
  refresh: (start: number, end: number) => void
}

export interface TerminalWebglState {
  contextLost: boolean
  fallbackLogged: boolean
}

export interface AttachWebglOptions {
  isActive: boolean
  state: TerminalWebglState
  probe?: () => boolean
  createAddon?: () => WebglAddonLike
  onLog?: (message: string) => void
}

let cachedHardwareWebgl2: boolean | null = null

export function createTerminalWebglState(): TerminalWebglState {
  return { contextLost: false, fallbackLogged: false }
}

export function resetHardwareWebgl2Cache(): void {
  cachedHardwareWebgl2 = null
}

export function isSoftwareWebglRenderer(rendererName: string | null | undefined): boolean {
  if (!rendererName) return false
  return SOFTWARE_WEBGL_RENDERER_RE.test(rendererName)
}

function runHardwareWebgl2Probe(createCanvas?: () => CanvasLike | null): boolean {
  try {
    const canvas: CanvasLike | null = createCanvas
      ? createCanvas()
      : typeof document !== 'undefined'
        ? document.createElement('canvas')
        : null
    if (!canvas || typeof canvas.getContext !== 'function') return false

    const gl = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: true })
    if (!gl) return false

    try {
      let renderer: unknown = null
      const debugInfo = gl.getExtension('WEBGL_debug_renderer_info') as
        | { UNMASKED_RENDERER_WEBGL?: number }
        | null
        | undefined
      if (
        debugInfo &&
        typeof debugInfo.UNMASKED_RENDERER_WEBGL === 'number' &&
        typeof gl.getParameter === 'function'
      ) {
        renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
      } else if (typeof gl.RENDERER === 'number' && typeof gl.getParameter === 'function') {
        renderer = gl.getParameter(gl.RENDERER)
      }

      if (typeof renderer === 'string' && isSoftwareWebglRenderer(renderer)) {
        return false
      }
      return true
    } finally {
      try {
        const loseCtx = gl.getExtension('WEBGL_lose_context') as
          | { loseContext?: () => void }
          | null
          | undefined
        loseCtx?.loseContext?.()
      } catch {}
    }
  } catch {
    return false
  }
}

export function probeHardwareWebgl2(createCanvas?: () => CanvasLike | null): boolean {
  if (!createCanvas && cachedHardwareWebgl2 !== null) {
    return cachedHardwareWebgl2
  }
  const result = runHardwareWebgl2Probe(createCanvas)
  if (!createCanvas) {
    cachedHardwareWebgl2 = result
  }
  return result
}

export function attachWebglAddon(
  terminal: WebglTerminalLike | null,
  options: AttachWebglOptions
): () => void {
  if (!terminal || !options.isActive || options.state.contextLost) {
    return () => {}
  }

  const probe = options.probe ?? probeHardwareWebgl2
  if (!probe()) {
    return () => {}
  }

  const logOnce = (message: string): void => {
    if (options.state.fallbackLogged) return
    options.state.fallbackLogged = true
    if (options.onLog) {
      options.onLog(message)
    } else {
      logManager.append('terminal', message)
    }
  }

  let addon: WebglAddonLike | null = null
  let contextLossDisposable: { dispose: () => void } | null = null
  let disposed = false

  const disposeAddon = (): void => {
    if (disposed) return
    disposed = true
    try {
      contextLossDisposable?.dispose()
    } catch {}
    contextLossDisposable = null
    const current = addon
    addon = null
    if (current) {
      try {
        current.dispose()
      } catch {}
    }
  }

  try {
    const createAddon = options.createAddon ?? (() => new WebglAddon())
    addon = createAddon()
    contextLossDisposable = addon.onContextLoss(() => {
      options.state.contextLost = true
      logOnce('WebGL terminal context lost; falling back to DOM renderer.')
      disposeAddon()
      if (terminal.rows > 0) {
        try {
          terminal.refresh(0, terminal.rows - 1)
        } catch {}
      }
    })
    terminal.loadAddon(addon)
    if (!disposed && terminal.rows > 0) {
      try {
        terminal.refresh(0, terminal.rows - 1)
      } catch {}
    }
    return disposeAddon
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    logOnce(`WebGL terminal renderer unavailable (${reason}); using DOM renderer.`)
    disposeAddon()
    return () => {}
  }
}
