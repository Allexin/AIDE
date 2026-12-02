#!/usr/bin/env node
'use strict'

/**
 * Zero-dependency HTTP POST helper for AIDE CLI hooks (Claude Code, Antigravity, Devin).
 *
 * Used automatically when `curl` is not installed (e.g. minimal Linux environments).
 * Reads the hook event payload from stdin, POSTs it verbatim to `process.argv[2]`
 * with a 2-second overall timeout, writes the response body to stdout (required by
 * Antigravity's `title.command` hook), and always exits cleanly with status 0 so
 * hook transport failures never block or disrupt a CLI turn.
 */

const http = require('http')
const https = require('https')

const DEFAULT_TIMEOUT_MS = 2000

const urlArg = process.argv[2]
if (!urlArg) process.exit(0)

let parsed
try {
  parsed = new URL(urlArg)
} catch {
  process.exit(0)
}
if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
  process.exit(0)
}

const rawTimeout = Number(process.env.AIDE_HOOK_TIMEOUT_MS)
const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS

let finished = false
let activeReq = null

function finish() {
  if (finished) return
  finished = true
  clearTimeout(deadline)
  if (activeReq && !activeReq.destroyed) {
    activeReq.destroy()
  }
  process.exit(0)
}

const deadline = setTimeout(finish, timeoutMs)

process.stdout.on('error', finish)
process.stdin.on('error', finish)

const chunks = []
process.stdin.on('data', (chunk) => {
  chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
})

process.stdin.on('end', () => {
  if (finished) return
  const body = Buffer.concat(chunks)
  const transport = parsed.protocol === 'https:' ? https : http
  const req = transport.request(
    parsed,
    {
      method: 'POST',
      agent: false,
      headers: {
        'Content-Length': body.length,
        Connection: 'close'
      }
    },
    (res) => {
      const resChunks = []
      res.on('data', (chunk) => {
        resChunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      })
      res.on('error', finish)
      res.on('end', () => {
        if (finished) return
        const out = Buffer.concat(resChunks)
        if (out.length > 0) {
          process.stdout.write(out, finish)
        } else {
          finish()
        }
      })
    }
  )
  activeReq = req
  req.on('error', finish)
  req.end(body)
})

process.stdin.resume()
