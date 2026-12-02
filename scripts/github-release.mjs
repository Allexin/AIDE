/**
 * Minimal GitHub Releases client for the release script.
 *
 * Authenticates with a token taken from GITHUB_TOKEN or from a file passed via
 * `--token-file <path>` (the toolbar button passes the per-user
 * `.aide/users/<user>/github-token`, which is never committed).
 */

import https from 'https'
import { createHash } from 'crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'fs'
import { basename } from 'path'

const OWNER = 'Allexin'
const REPO = 'AIDE'
export const GITHUB_REPOSITORY_URL = `https://github.com/${OWNER}/${REPO}.git`
const API = `https://api.github.com/repos/${OWNER}/${REPO}`
const UPLOADS = `https://uploads.github.com/repos/${OWNER}/${REPO}`

/** Resolve the token from GITHUB_TOKEN or `--token-file`; throws with a fix-it message. */
export function resolveToken(argv) {
  const envToken = process.env.GITHUB_TOKEN?.trim()
  if (envToken) return envToken

  const idx = argv.indexOf('--token-file')
  const tokenFile = idx >= 0 ? argv[idx + 1] : undefined
  if (!tokenFile) {
    throw new Error('No GitHub token: set GITHUB_TOKEN or pass --token-file <path>.')
  }
  if (!existsSync(tokenFile)) {
    throw new Error(`GitHub token file not found: ${tokenFile}`)
  }
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) {
    throw new Error(`GitHub token file is empty: ${tokenFile}\n` +
      `       Put a fine-grained token with "Contents: read and write" on ${OWNER}/${REPO} there.`)
  }
  return token
}

function requestRaw(url, { method = 'GET', headers = {}, body, file, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, agent: false }, (res) => {
      if (
        redirects > 0 &&
        res.statusCode &&
        [301, 302, 303, 307, 308].includes(res.statusCode) &&
        res.headers.location &&
        method === 'GET'
      ) {
        res.resume()
        const nextUrl = new URL(res.headers.location, url).toString()
        const nextHeaders = { ...headers }
        delete nextHeaders.Authorization
        nextHeaders.Accept = '*/*'
        requestRaw(nextUrl, { method: 'GET', headers: nextHeaders, redirects: redirects - 1 }).then(resolve, reject)
        return
      }
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          const error = new Error(`${method} ${url} → HTTP ${res.statusCode}: ${text.slice(0, 500)}`)
          error.statusCode = res.statusCode
          reject(error)
          return
        }
        resolve(text)
      })
      res.on('error', reject)
    })
    req.on('error', reject)

    if (file) {
      const total = statSync(file).size
      let sent = 0
      let nextReport = 10
      const stream = createReadStream(file)
      stream.on('data', (chunk) => {
        sent += chunk.length
        const pct = Math.floor((sent / total) * 100)
        if (pct >= nextReport) {
          console.log(`   uploaded ${pct}%`)
          nextReport = pct - (pct % 10) + 10
        }
      })
      stream.on('error', (err) => req.destroy(err))
      stream.pipe(req)
    } else {
      req.end(body)
    }
  })
}

function request(token, method, url, { json, file, contentType } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'AIDE-ReleaseScript/1.0',
    'X-GitHub-Api-Version': '2022-11-28'
  }
  let body
  if (json !== undefined) {
    body = Buffer.from(JSON.stringify(json), 'utf8')
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = body.length
  } else if (file) {
    headers['Content-Type'] = contentType
    headers['Content-Length'] = statSync(file).size
  }

  // A fresh connection per request: the build blocks the event loop for minutes
  // (execSync), so a pooled keep-alive socket is dead by the time it is reused
  // and the next write fails with ECONNABORTED.
  return requestRaw(url, { method, headers, body, file }).then((text) => (text ? JSON.parse(text) : null))
}

/** Content-Type header for an uploaded GitHub release asset. */
export function assetContentType(assetName) {
  if (assetName.endsWith('.7z')) return 'application/x-7z-compressed'
  if (assetName.endsWith('.deb')) return 'application/vnd.debian.binary-package'
  if (assetName.endsWith('.AppImage')) return 'application/octet-stream'
  if (assetName === 'SHA256SUMS' || assetName.endsWith('.txt')) return 'text/plain'
  return 'application/octet-stream'
}

/** Extract a lowercase SHA-256 hex digest from a GitHub release asset's `digest` field, or null. */
export function parseAssetSha256Digest(asset) {
  if (typeof asset?.digest !== 'string') return null
  const match = /^sha256:([0-9a-fA-F]{64})$/i.exec(asset.digest.trim())
  return match ? match[1].toLowerCase() : null
}

/**
 * True only when an already-uploaded release asset is cryptographically proven to
 * match the local bytes being published. Never reuses an asset on byte length alone,
 * so a same-size rebuild cannot leave GitHub holding stale bytes that disagree with SHA256SUMS.
 */
export function canReuseUploadedAsset(asset, { size, sha256, forceReplace = false } = {}) {
  if (!asset || forceReplace) return false
  if (asset.state !== 'uploaded' || asset.size !== size) return false
  if (!sha256) return false
  const remoteDigest = parseAssetSha256Digest(asset)
  return remoteDigest !== null && remoteDigest === sha256.toLowerCase()
}

function streamUrlSha256(url, headers, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET', headers, agent: false }, (res) => {
      if (
        redirects > 0 &&
        res.statusCode &&
        [301, 302, 303, 307, 308].includes(res.statusCode) &&
        res.headers.location
      ) {
        res.resume()
        const nextUrl = new URL(res.headers.location, url).toString()
        const nextHeaders = { ...headers }
        delete nextHeaders.Authorization
        nextHeaders.Accept = '*/*'
        streamUrlSha256(nextUrl, nextHeaders, redirects - 1).then(resolve, reject)
        return
      }
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          reject(new Error(`GET ${url} → HTTP ${res.statusCode}: ${text.slice(0, 500)}`))
        })
        res.on('error', reject)
        return
      }
      const hash = createHash('sha256')
      res.on('data', (chunk) => hash.update(chunk))
      res.on('end', () => resolve(hash.digest('hex')))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

/** Stream a release asset from GitHub and return its lowercase SHA-256 hex digest. */
export async function downloadReleaseAssetSha256(token, asset) {
  if (!asset || !asset.id) throw new Error('Invalid GitHub release asset')
  const headers = {
    Accept: 'application/octet-stream',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'AIDE-ReleaseScript/1.0',
    'X-GitHub-Api-Version': '2022-11-28'
  }
  return streamUrlSha256(`${API}/releases/assets/${asset.id}`, headers)
}

/** Download a text asset from an existing release (draft or published), or null if absent. */
export async function downloadReleaseAssetText(token, release, assetName) {
  const asset = release?.assets?.find((a) => a.name === assetName && a.state === 'uploaded')
  if (!asset) return null
  const headers = {
    Accept: 'application/octet-stream',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'AIDE-ReleaseScript/1.0',
    'X-GitHub-Api-Version': '2022-11-28'
  }
  return requestRaw(`${API}/releases/assets/${asset.id}`, { method: 'GET', headers })
}

/** Fail fast on a bad token before any heavy work. */
export async function checkAccess(token) {
  const repo = await request(token, 'GET', API)
  if (repo.permissions && !repo.permissions.push) {
    throw new Error(`The GitHub token has no write access to ${OWNER}/${REPO}.`)
  }
}

/** Find a release (drafts included) by tag, or null. */
export async function findRelease(token, tag) {
  // The published release is available by tag before it appears in the listing.
  try {
    return await request(token, 'GET', `${API}/releases/tags/${encodeURIComponent(tag)}`)
  } catch (err) {
    if (err.statusCode !== 404) throw err
  }
  // The releases list is also needed to find drafts, which may not resolve by tag.
  for (let page = 1; ; page++) {
    const releases = await request(token, 'GET', `${API}/releases?per_page=100&page=${page}`)
    const found = releases.find((r) => r.tag_name === tag)
    if (found) return found
    if (releases.length < 100) return null
  }
}

/** True when the release for `tag` is published and carries all `assetNames` fully uploaded. */
export function isComplete(release, assetNames) {
  return !!release && !release.draft && assetNames.every((name) =>
    release.assets.some((a) => a.name === name && a.state === 'uploaded'))
}

/**
 * Create (or resume) the release for `tag`: a draft is created first, the assets
 * are uploaded into it, and only then is it published, so a half-uploaded release
 * is never visible as the latest stable one.
 */
export async function publishRelease(
  token,
  { tag, name, body, assetPaths, replaceAssets = [], assetDigests = {} }
) {
  let release = await findRelease(token, tag)
  if (!release) {
    console.log(`   creating draft release ${tag}`)
    release = await request(token, 'POST', `${API}/releases`, {
      json: { tag_name: tag, name, body, draft: true, prerelease: false }
    })
  } else {
    console.log(`   resuming existing release ${tag}`)
    if (!release.body?.trim()) {
      release = await request(token, 'PATCH', `${API}/releases/${release.id}`, { json: { body } })
    }
  }

  const replaceSet = new Set(replaceAssets)
  for (const assetPath of assetPaths) {
    const assetName = basename(assetPath)
    const asset = release.assets.find((a) => a.name === assetName)
    const size = statSync(assetPath).size
    const reuse = canReuseUploadedAsset(asset, {
      size,
      sha256: assetDigests[assetName] ?? null,
      forceReplace: replaceSet.has(assetName)
    })
    if (asset && !reuse) {
      console.log(`   removing existing asset ${assetName}`)
      await request(token, 'DELETE', `${API}/releases/assets/${asset.id}`)
    }
    if (!reuse) {
      console.log(`   uploading ${assetName} (${(size / 1024 / 1024).toFixed(1)} MB)`)
      await request(token, 'POST',
        `${UPLOADS}/releases/${release.id}/assets?name=${encodeURIComponent(assetName)}`,
        { file: assetPath, contentType: assetContentType(assetName) })
    } else {
      console.log(`   reusing verified asset ${assetName}`)
    }
  }

  if (release.draft) {
    release = await request(token, 'PATCH', `${API}/releases/${release.id}`, {
      json: { draft: false }
    })
  }
  return release.html_url
}
