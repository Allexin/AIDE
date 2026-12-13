import type { ToolContext, ToolDefinition } from './protocol'

/** `filetree_highlight`: visually highlight one or more sibling files/folders in AIDE's file tree. */

export interface FileTreeToolEnvironment {
  highlight?: (projectPath: string, paths: unknown) => string
}

export function buildFileTreeTools(env: () => FileTreeToolEnvironment): ToolDefinition[] {
  return [
    {
      name: 'filetree_highlight',
      description:
        'Visually highlight one or more files or folders in AIDE\'s file tree so the user can spot them ("look, here are these files"). ' +
        'Expands parent folders, scrolls the items into view, and marks them without opening any file in the editor or changing selection. ' +
        'All paths in one call must share the same parent folder. ' +
        'Each call replaces the previous highlight; pass an empty array to clear it. ' +
        'Dot-prefixed entries are hidden in the file tree and cannot be highlighted.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Project-relative (or absolute, inside the project) paths of files or folders in the same parent folder. Pass [] to clear the highlight.'
          }
        },
        required: ['paths'],
        additionalProperties: false
      },
      handler: (args, context: ToolContext) => {
        const highlight = env().highlight
        if (!highlight) return { text: 'File tree highlighting is not available in this AIDE instance.', isError: true }
        try {
          return { text: highlight(context.projectPath, args.paths) }
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      }
    }
  ]
}
