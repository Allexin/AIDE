import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  attachWebglAddon,
  createTerminalWebglState,
  isSoftwareWebglRenderer,
  probeHardwareWebgl2,
  resetHardwareWebgl2Cache,
  type CanvasLike,
  type Webgl2ContextLike,
  type WebglAddonLike,
  type WebglTerminalLike
} from './terminalRenderer'
import { useLogStore } from '../../store/useLogStore'

const UNMASKED_RENDERER_WEBGL = 0x9246
const GL_RENDERER = 0x1f01

function makeMockCanvas(options: {
  glNull?: boolean
  throwOnGetContext?: boolean
  unmaskedRenderer?: string | null
  noDebugExt?: boolean
  glRenderer?: string | null
  loseContext?: () => void
}): { canvas: CanvasLike; getContextSpy: ReturnType<typeof vi.fn>; loseContextSpy: ReturnType<typeof vi.fn> } {
  const loseContextSpy = vi.fn(options.loseContext ?? (() => {}))
  const getContextSpy = vi.fn((contextId: string, attrs?: { failIfMajorPerformanceCaveat?: boolean }) => {
    void contextId
    void attrs
    if (options.throwOnGetContext) throw new Error('WebGL2 blocked')
    if (options.glNull) return null
    const gl: Webgl2ContextLike = {
      RENDERER: GL_RENDERER,
      getExtension: (name: string) => {
        if (name === 'WEBGL_debug_renderer_info') {
          return options.noDebugExt ? null : { UNMASKED_RENDERER_WEBGL }
        }
        if (name === 'WEBGL_lose_context') {
          return { loseContext: loseContextSpy }
        }
        return null
      },
      getParameter: (pname: number) => {
        if (pname === UNMASKED_RENDERER_WEBGL) return options.unmaskedRenderer ?? null
        if (pname === GL_RENDERER) return options.glRenderer ?? null
        return null
      }
    }
    return gl
  })

  return {
    canvas: { getContext: getContextSpy as CanvasLike['getContext'] },
    getContextSpy,
    loseContextSpy
  }
}

function makeMockTerminal(options?: { throwOnLoad?: Error; rows?: number }) {
  const loaded: WebglAddonLike[] = []
  const loadAddon = vi.fn((addon: WebglAddonLike) => {
    if (options?.throwOnLoad) throw options.throwOnLoad
    loaded.push(addon)
  })
  const refresh = vi.fn()
  const terminal: WebglTerminalLike = {
    rows: options?.rows ?? 24,
    loadAddon,
    refresh
  }
  return { terminal, loaded, loadAddon, refresh }
}

function makeMockAddon() {
  let contextLossListener: (() => void) | null = null
  const contextLossSubDispose = vi.fn()
  const dispose = vi.fn()
  const addon: WebglAddonLike = {
    activate: vi.fn(),
    onContextLoss: (listener) => {
      contextLossListener = listener
      return { dispose: contextLossSubDispose }
    },
    dispose
  }
  return {
    addon,
    dispose,
    contextLossSubDispose,
    triggerContextLoss: () => contextLossListener?.()
  }
}

afterEach(() => {
  resetHardwareWebgl2Cache()
  vi.unstubAllGlobals()
  useLogStore.getState().close('terminal')
})

describe('isSoftwareWebglRenderer', () => {
  it('flags known software WebGL renderers', () => {
    expect(isSoftwareWebglRenderer('Google SwiftShader')).toBe(true)
    expect(isSoftwareWebglRenderer('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))')).toBe(true)
    expect(isSoftwareWebglRenderer('llvmpipe (LLVM 15.0.6, 256 bits)')).toBe(true)
    expect(isSoftwareWebglRenderer('softpipe')).toBe(true)
    expect(isSoftwareWebglRenderer('Software Rasterizer')).toBe(true)
    expect(isSoftwareWebglRenderer('Microsoft Basic Render Driver')).toBe(true)
    expect(isSoftwareWebglRenderer('Apple Software Renderer')).toBe(true)
  })

  it('allows hardware GPU renderers and empty values', () => {
    expect(isSoftwareWebglRenderer('ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 Direct3D11 vs_5_0 ps_5_0)')).toBe(false)
    expect(isSoftwareWebglRenderer('Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2)')).toBe(false)
    expect(isSoftwareWebglRenderer('AMD Radeon RX 7900 XTX')).toBe(false)
    expect(isSoftwareWebglRenderer('Apple M3 Pro')).toBe(false)
    expect(isSoftwareWebglRenderer(null)).toBe(false)
    expect(isSoftwareWebglRenderer(undefined)).toBe(false)
    expect(isSoftwareWebglRenderer('')).toBe(false)
  })
})

describe('probeHardwareWebgl2', () => {
  it('accepts hardware WebGL2 with failIfMajorPerformanceCaveat and immediately loses probe context', () => {
    const { canvas, getContextSpy, loseContextSpy } = makeMockCanvas({
      unmaskedRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070)'
    })

    expect(probeHardwareWebgl2(() => canvas)).toBe(true)
    expect(getContextSpy).toHaveBeenCalledWith('webgl2', { failIfMajorPerformanceCaveat: true })
    expect(loseContextSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects when WebGL2 context is unavailable or throws', () => {
    const { canvas: nullCanvas } = makeMockCanvas({ glNull: true })
    expect(probeHardwareWebgl2(() => nullCanvas)).toBe(false)

    const { canvas: throwingCanvas } = makeMockCanvas({ throwOnGetContext: true })
    expect(probeHardwareWebgl2(() => throwingCanvas)).toBe(false)

    expect(probeHardwareWebgl2(() => null)).toBe(false)
    // Without document in Node environment
    expect(probeHardwareWebgl2()).toBe(false)
  })

  it('rejects software renderers and still releases the probe WebGL context', () => {
    for (const renderer of [
      'Google SwiftShader',
      'llvmpipe (LLVM 15.0.6, 256 bits)',
      'softpipe',
      'Microsoft Basic Render Driver'
    ]) {
      const { canvas, loseContextSpy } = makeMockCanvas({ unmaskedRenderer: renderer })
      expect(probeHardwareWebgl2(() => canvas)).toBe(false)
      expect(loseContextSpy).toHaveBeenCalledTimes(1)
    }
  })

  it('falls back to gl.RENDERER when WEBGL_debug_renderer_info is unavailable', () => {
    const soft = makeMockCanvas({ noDebugExt: true, glRenderer: 'llvmpipe (LLVM 16)' })
    expect(probeHardwareWebgl2(() => soft.canvas)).toBe(false)
    expect(soft.loseContextSpy).toHaveBeenCalledTimes(1)

    const hw = makeMockCanvas({ noDebugExt: true, glRenderer: 'WebKit WebGL' })
    expect(probeHardwareWebgl2(() => hw.canvas)).toBe(true)
    expect(hw.loseContextSpy).toHaveBeenCalledTimes(1)
  })

  it('caches the default document probe result for the window lifetime', () => {
    const { canvas, loseContextSpy } = makeMockCanvas({
      unmaskedRenderer: 'Mesa Intel(R) Arc(tm) Graphics'
    })
    const createElement = vi.fn(() => canvas)
    vi.stubGlobal('document', { createElement })

    expect(probeHardwareWebgl2()).toBe(true)
    expect(probeHardwareWebgl2()).toBe(true)
    expect(createElement).toHaveBeenCalledTimes(1)
    expect(loseContextSpy).toHaveBeenCalledTimes(1)
  })
})

describe('attachWebglAddon lifecycle and fallback', () => {
  it('attaches only when active and hardware WebGL2 is available, and disposes on inactive/unmount', () => {
    const { terminal, loadAddon, refresh } = makeMockTerminal()
    const state = createTerminalWebglState()
    const first = makeMockAddon()
    const second = makeMockAddon()
    const createAddon = vi.fn().mockReturnValueOnce(first.addon).mockReturnValueOnce(second.addon)

    // Inactive tab: must not create or load addon
    const cleanupInactive = attachWebglAddon(terminal, {
      isActive: false,
      state,
      probe: () => true,
      createAddon
    })
    expect(createAddon).not.toHaveBeenCalled()
    expect(loadAddon).not.toHaveBeenCalled()
    cleanupInactive()

    // Hardware unavailable: must not create or load addon
    const cleanupNoHw = attachWebglAddon(terminal, {
      isActive: true,
      state,
      probe: () => false,
      createAddon
    })
    expect(createAddon).not.toHaveBeenCalled()
    cleanupNoHw()

    // Tab becomes active: attaches first addon and refreshes viewport
    const cleanupActive1 = attachWebglAddon(terminal, {
      isActive: true,
      state,
      probe: () => true,
      createAddon
    })
    expect(createAddon).toHaveBeenCalledTimes(1)
    expect(loadAddon).toHaveBeenCalledWith(first.addon)
    expect(refresh).toHaveBeenCalledWith(0, 23)

    // Tab becomes inactive: disposes first addon cleanly
    cleanupActive1()
    expect(first.contextLossSubDispose).toHaveBeenCalledTimes(1)
    expect(first.dispose).toHaveBeenCalledTimes(1)

    // Calling cleanup again is idempotent
    cleanupActive1()
    expect(first.dispose).toHaveBeenCalledTimes(1)

    // Tab becomes active again: attaches fresh second addon
    const cleanupActive2 = attachWebglAddon(terminal, {
      isActive: true,
      state,
      probe: () => true,
      createAddon
    })
    expect(createAddon).toHaveBeenCalledTimes(2)
    expect(loadAddon).toHaveBeenCalledWith(second.addon)
    cleanupActive2()
    expect(second.dispose).toHaveBeenCalledTimes(1)
  })

  it('disposes on context loss and permanently falls back to DOM without retry loops', () => {
    const { terminal, loadAddon, refresh } = makeMockTerminal()
    const state = createTerminalWebglState()
    const first = makeMockAddon()
    const createAddon = vi.fn(() => first.addon)
    const logs: string[] = []

    const cleanup = attachWebglAddon(terminal, {
      isActive: true,
      state,
      probe: () => true,
      createAddon,
      onLog: (msg) => logs.push(msg)
    })

    expect(loadAddon).toHaveBeenCalledTimes(1)
    refresh.mockClear()

    // Context loss fires while active
    first.triggerContextLoss()
    expect(state.contextLost).toBe(true)
    expect(first.dispose).toHaveBeenCalledTimes(1)
    expect(first.contextLossSubDispose).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith(0, 23)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/context lost/i)

    // Subsequent cleanup does not double-dispose
    cleanup()
    expect(first.dispose).toHaveBeenCalledTimes(1)

    // Switching back to active does NOT retry WebGL on this terminal
    const retryCleanup = attachWebglAddon(terminal, {
      isActive: true,
      state,
      probe: () => true,
      createAddon,
      onLog: (msg) => logs.push(msg)
    })
    expect(createAddon).toHaveBeenCalledTimes(1)
    expect(loadAddon).toHaveBeenCalledTimes(1)
    expect(logs).toHaveLength(1)
    retryCleanup()
  })

  it('catches creation/load errors gracefully and logs once via logManager', () => {
    const { terminal } = makeMockTerminal({ throwOnLoad: new Error('GPU context limit reached') })
    const state = createTerminalWebglState()
    const failing = makeMockAddon()
    const createAddon = vi.fn(() => failing.addon)

    expect(() => {
      const cleanup = attachWebglAddon(terminal, {
        isActive: true,
        state,
        probe: () => true,
        createAddon
      })
      cleanup()
    }).not.toThrow()

    expect(failing.dispose).toHaveBeenCalledTimes(1)
    const terminalLog = useLogStore.getState().channels.find((c) => c.id === 'terminal')
    expect(terminalLog).toBeDefined()
    expect(terminalLog!.lines.some((line) => line.includes('GPU context limit reached'))).toBe(true)

    // A second failure on the same terminal state does not spam logs
    const linesBefore = terminalLog!.lines.length
    attachWebglAddon(terminal, {
      isActive: true,
      state,
      probe: () => true,
      createAddon: () => {
        throw new Error('second failure')
      }
    })
    const terminalLogAfter = useLogStore.getState().channels.find((c) => c.id === 'terminal')
    expect(terminalLogAfter!.lines.length).toBe(linesBefore)
  })
})
