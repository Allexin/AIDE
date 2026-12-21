import type { ToolContext, ToolDefinition } from './protocol'
import { parseWebViewUrl, type WebViewOpenArgs } from '../../../shared/webView'

/** `web_view`: open or close AIDE's built-in Web View (docked column or floating window). */

export interface WebViewToolEnvironment {
  open?: (projectPath: string, tabId: string | null, args: WebViewOpenArgs) => string | Promise<string>
  close?: (projectPath: string, tabId: string | null) => string | Promise<string>
}

export type ParsedWebViewArgs =
  | { action: 'open'; openArgs: WebViewOpenArgs }
  | { action: 'close' }

export function parseWebViewArgs(args: Record<string, unknown>): ParsedWebViewArgs {
  const rawAction = args.action
  const action = rawAction === undefined || rawAction === null ? 'open' : rawAction
  if (action !== 'open' && action !== 'close') {
    throw new Error('"action" must be "open" or "close".')
  }
  if (action === 'close') {
    return { action: 'close' }
  }

  const url = parseWebViewUrl(args.url)
  let title: string | null | undefined
  if (args.title !== undefined && args.title !== null) {
    if (typeof args.title !== 'string') throw new Error('"title" must be a string.')
    title = args.title.trim() || null
  }
  if (args.reload !== undefined && typeof args.reload !== 'boolean') {
    throw new Error('"reload" must be a boolean.')
  }
  if (args.focus !== undefined && typeof args.focus !== 'boolean') {
    throw new Error('"focus" must be a boolean.')
  }

  return {
    action: 'open',
    openArgs: {
      url,
      ...(title !== undefined ? { title } : {}),
      reload: args.reload === true,
      focus: args.focus === true
    }
  }
}

export function buildWebViewTools(env: () => WebViewToolEnvironment): ToolDefinition[] {
  return [
    {
      name: 'web_view',
      description:
        'Open or close AIDE\'s built-in Web View for this project — a full browser context (docked column or owned floating window, remembered per project) ' +
        'for local web applications (e.g. http://127.0.0.1:<port>) or web pages. ' +
        'Unlike sandboxed view_show, Web View runs with a real origin, per-project persistent storage (localStorage/cookies), WebSockets, WebAudio, autoplay, embedded media, and microphone/media permissions, with no Node/preload access into the page. ' +
        'Use action: "open" (default) with url to open or reveal a page (calling again with the same url reveals without reloading unless reload: true). ' +
        'Use action: "close" to close Web View and unload the page.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['open', 'close'],
            description: 'Action to perform: "open" (default) opens/navigates Web View; "close" closes it and unloads the page.'
          },
          url: {
            type: 'string',
            description: 'Full http:// or https:// URL to open (required for action "open").'
          },
          title: {
            type: 'string',
            description: 'Optional label shown in the Web View header (defaults to the page title or URL host).'
          },
          reload: {
            type: 'boolean',
            description: 'When true and the same URL is already open, reload it instead of just revealing.'
          },
          focus: {
            type: 'boolean',
            description: 'When true, focus the Web View window/panel. Default false (reveals without stealing focus).'
          }
        },
        additionalProperties: false
      },
      handler: async (args, context: ToolContext) => {
        try {
          const parsed = parseWebViewArgs(args)
          if (parsed.action === 'close') {
            const close = env().close
            if (!close) return { text: 'Web View is not available in this AIDE instance.', isError: true }
            return { text: await close(context.projectPath, context.tabId) }
          }
          const open = env().open
          if (!open) return { text: 'Web View is not available in this AIDE instance.', isError: true }
          return { text: await open(context.projectPath, context.tabId, parsed.openArgs) }
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      }
    }
  ]
}
