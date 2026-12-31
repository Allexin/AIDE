export const DEFAULT_EDITOR_FONT_SIZE = 14
export const DEFAULT_TERMINAL_FONT_SIZE = 14
export const MIN_FONT_SIZE = 8
export const MAX_FONT_SIZE = 32

export const DEFAULT_CLI_FONT_SCALE = 100
export const MIN_CLI_FONT_SCALE = 50
export const MAX_CLI_FONT_SCALE = 200
export const CLI_FONT_SCALE_STEP = 5

export const MIN_EFFECTIVE_TERMINAL_FONT_SIZE = 8
export const MAX_EFFECTIVE_TERMINAL_FONT_SIZE = 40

export const CLI_FONT_SCALE_KEY = 'terminalFontScale'

export interface TerminalFontConfig {
  fontSize: number
  toolScales: Record<string, number>
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function sanitizeFontSize(raw: unknown, fallback = DEFAULT_TERMINAL_FONT_SIZE): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback)
      ? clampInt(fallback, MIN_FONT_SIZE, MAX_FONT_SIZE)
      : DEFAULT_TERMINAL_FONT_SIZE
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return safeFallback
  }
  return clampInt(raw, MIN_FONT_SIZE, MAX_FONT_SIZE)
}

export function sanitizeFontScale(raw: unknown, fallback = DEFAULT_CLI_FONT_SCALE): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback)
      ? clampInt(fallback, MIN_CLI_FONT_SCALE, MAX_CLI_FONT_SCALE)
      : DEFAULT_CLI_FONT_SCALE
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return safeFallback
  }
  return clampInt(raw, MIN_CLI_FONT_SCALE, MAX_CLI_FONT_SCALE)
}

export function computeTerminalFontSize(baseFontSize: number, scalePercent?: number): number {
  const base = sanitizeFontSize(baseFontSize, DEFAULT_TERMINAL_FONT_SIZE)
  const scale = sanitizeFontScale(scalePercent, DEFAULT_CLI_FONT_SCALE)
  return clampInt(
    Math.round((base * scale) / 100),
    MIN_EFFECTIVE_TERMINAL_FONT_SIZE,
    MAX_EFFECTIVE_TERMINAL_FONT_SIZE
  )
}

export function extractToolFontScales(
  toolConfigs: Record<string, Record<string, unknown>> | null | undefined
): Record<string, number> {
  const scales: Record<string, number> = {}
  if (!toolConfigs || typeof toolConfigs !== 'object') return scales
  for (const [toolId, cfg] of Object.entries(toolConfigs)) {
    if (!cfg || typeof cfg !== 'object') continue
    if (CLI_FONT_SCALE_KEY in cfg && cfg[CLI_FONT_SCALE_KEY] !== undefined) {
      scales[toolId] = sanitizeFontScale(cfg[CLI_FONT_SCALE_KEY])
    }
  }
  return scales
}
