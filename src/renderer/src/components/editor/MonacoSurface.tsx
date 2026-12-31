import React from 'react'
import Editor, { DiffEditor, type OnMount } from '@monaco-editor/react'
import type * as MonacoNS from 'monaco-editor'
import '../../monacoSetup'

export interface MonacoSurfaceProps {
  language: string
  onMount: OnMount
  options: MonacoNS.editor.IStandaloneEditorConstructionOptions
  hidden: boolean
  diffMode: boolean
  mountDiff: boolean
  headContent: string
  diffDiskContent: string
}

export default function MonacoSurface({
  language,
  onMount,
  options,
  hidden,
  diffMode,
  mountDiff,
  headContent,
  diffDiskContent
}: MonacoSurfaceProps): React.ReactElement {
  return (
    <>
      {/* Regular Monaco Editor */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: hidden || diffMode ? 'none' : 'block'
        }}
      >
        <Editor
          theme="vs-dark"
          defaultValue=""
          language={language}
          onMount={onMount}
          options={options}
        />
      </div>

      {/* Monaco Diff Editor */}
      {mountDiff && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: !hidden && diffMode ? 'block' : 'none'
          }}
        >
          <DiffEditor
            theme="vs-dark"
            original={headContent}
            modified={diffDiskContent}
            options={{
              readOnly: true,
              renderSideBySide: true,
              automaticLayout: true,
              scrollBeyondLastLine: false,
              minimap: { enabled: false },
              fontFamily: options.fontFamily,
              fontSize: options.fontSize
            }}
          />
        </div>
      )}
    </>
  )
}
