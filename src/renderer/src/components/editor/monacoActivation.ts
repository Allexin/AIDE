export interface MonacoActivationInput {
  /** True when a text-capable file's content is loaded (false when empty, pure binary, or awaiting large-file confirmation). */
  hasTextContent: boolean
  /** True when BinaryViewer is currently shown (binary/media file, or Markdown/SVG in preview mode). */
  isShowingBinary: boolean
  /** True when HEAD-vs-disk diff view is active. */
  diffMode: boolean
  /** Sticky latch: true once Monaco has been mounted in this EditorPanel instance. */
  alreadyActivated: boolean
}

/**
 * Decides whether the lazy Monaco Editor bundle (~7 MB) should be mounted.
 * Defers loading Monaco while no file is open, while viewing binary/media files,
 * while waiting on the large-file confirmation dialog, or while reading Markdown/SVG
 * in rendered preview mode. Once activated, stays latched so file switches and
 * Code/Preview toggles preserve the live editor instance.
 */
export function shouldMountMonaco(input: MonacoActivationInput): boolean {
  if (input.alreadyActivated) return true
  return input.hasTextContent && (!input.isShowingBinary || input.diffMode)
}

/**
 * Decides whether Monaco's DiffEditor instance should be mounted.
 * Avoids allocating two extra hidden Monaco editor instances until diff mode is used.
 */
export function shouldMountDiffEditor(diffMode: boolean, alreadyDiffActivated: boolean): boolean {
  return alreadyDiffActivated || diffMode
}
