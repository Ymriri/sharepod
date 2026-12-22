// Streaming node:http/https PUT client for SharePod v0.9:
// - Explicit Content-Length (excludes turns sidecar) & streaming backpressure
// - Connect timeout (10s) + idle timeout (30s) + detached AbortSignal
// - Early response destroys source stream immediately
// - Rejects ALL HTTP redirects (3xx) — never follows or replays redirects
// - Caps success & error response bodies at 64 KiB
// - Exhaustive outcome classification: non_write allowlist vs ok vs default outcome_unknown
import http from 'node:http'
import https from 'node:https'
import type { Readable } from 'node:stream'
import type { ShareFormat } from './protocol'

export const MAX_RESPONSE_BODY_BYTES = 64 * 1024
const CONNECT_TIMEOUT_MS = 10_000
const IDLE_TIMEOUT_MS = 30_000

// Strict allowlist of statuses that deterministically prove the target did NOT commit the PUT body.
const DETERMINISTIC_NON_WRITE_4XX = new Set([400, 401, 403, 404, 405, 411, 413, 415, 422])

export type HttpPutResult =
  | {
      kind: 'ok'
      status: number
      viewUrl: string
      downloadUrl: string
    }
  | {
      kind: 'non_write'
      status?: number
      redirectLocation?: string
      body?: string
      error: string
    }
  | {
      kind: 'outcome_unknown'
      status?: number
      error: string
    }

export function contentTypeForFormat(format: ShareFormat): string {
  if (format === 'html') return 'text/html; charset=utf-8'
  if (format === 'md') return 'text/markdown; charset=utf-8'
  return 'text/plain; charset=utf-8'
}

export function sanitizeUrlNoUserinfo(raw: string): string {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    parsed.username = ''
    parsed.password = ''
    return parsed.toString()
  } catch {
    return ''
  }
}

export function fillTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl
    .replace(/\{group\}/g, encodeURIComponent(vars.group))
    .replace(/\{filename\}/g, encodeURIComponent(vars.filename))
    .replace(/\{id\}/g, encodeURIComponent(vars.id))
    .replace(/\{hash\}/g, encodeURIComponent(vars.hash || ''))
}

export function templateHasUniquePlaceholder(tpl: string): boolean {
  return /\{(?:filename|id|hash)\}/.test(tpl)
}

function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export async function streamingHttpPut(opts: {
  putUrl: string
  viewUrlFallback: string
  hasExplicitViewTemplate: boolean
  format: ShareFormat
  contentLength: number
  token?: string
  openBody: () => Promise<Readable>
  signal?: AbortSignal
  connectTimeoutMs?: number
  idleTimeoutMs?: number
}): Promise<HttpPutResult> {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(opts.putUrl)
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { kind: 'non_write', error: `Unsupported URL protocol: ${parsedUrl.protocol}` }
    }
  } catch (err) {
    return { kind: 'non_write', error: `Invalid PUT URL: ${String(err)}` }
  }

  if (opts.signal?.aborted) {
    return { kind: 'non_write', error: 'Cancelled before transmission' }
  }

  const transport = parsedUrl.protocol === 'https:' ? https : http
  const headers: Record<string, string | number> = {
    'Content-Type': contentTypeForFormat(opts.format),
    'Content-Length': opts.contentLength
  }
  if (opts.token) {
    headers.Authorization = `Bearer ${opts.token}`
  }

  let bodyStream: Readable
  try {
    bodyStream = await opts.openBody()
  } catch (err) {
    return { kind: 'non_write', error: `Failed to open staged payload: ${String(err)}` }
  }
  if (opts.signal?.aborted) {
    if (!bodyStream.destroyed) bodyStream.destroy()
    return { kind: 'non_write', error: 'Cancelled before transmission' }
  }

  const connectMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const idleMs = opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS

  return new Promise<HttpPutResult>((resolve) => {
    let bytesSent = false
    let settled = false
    let connectTimer: ReturnType<typeof setTimeout> | null = null
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let req: http.ClientRequest | null = null

    const clearTimers = () => {
      if (connectTimer) {
        clearTimeout(connectTimer)
        connectTimer = null
      }
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }

    const destroySource = () => {
      if (!bodyStream.destroyed) bodyStream.destroy()
    }

    const finish = (result: HttpPutResult) => {
      if (settled) return
      settled = true
      clearTimers()
      opts.signal?.removeEventListener('abort', onAbort)
      destroySource()
      resolve(result)
    }

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        req?.destroy(new Error('HTTP PUT idle timeout'))
      }, idleMs)
    }

    // Pause source until TCP/TLS connection succeeds so pre-connect failures (ECONNREFUSED, DNS, TLS)
    // deterministically return non_write instead of poisoning .intents/ as outcome_unknown!
    let connected = false
    bodyStream.pause()

    const onConnected = () => {
      if (connected || settled) return
      connected = true
      if (connectTimer) {
        clearTimeout(connectTimer)
        connectTimer = null
      }
      resetIdle()
      if (opts.contentLength === 0) {
        destroySource()
        if (req && !req.destroyed) {
          bytesSent = true
          req.end()
        }
        return
      }
      bodyStream.on('data', (chunk: Buffer | string) => {
        if (settled || !req || req.destroyed) return
        bytesSent = true
        resetIdle()
        const ok = req.write(chunk)
        if (!ok) {
          bodyStream.pause()
          req.once('drain', () => {
            if (!settled && !bodyStream.destroyed) bodyStream.resume()
          })
        }
      })
      bodyStream.on('end', () => {
        if (settled || !req || req.destroyed) return
        resetIdle()
        req.end()
      })
      bodyStream.resume()
    }

    const onAbort = () => {
      const msg = bytesSent ? 'Aborted after payload transmission began' : 'Cancelled before transmission'
      req?.destroy(new Error(msg))
      finish(
        bytesSent
          ? { kind: 'outcome_unknown', error: msg }
          : { kind: 'non_write', error: msg }
      )
    }

    opts.signal?.addEventListener('abort', onAbort, { once: true })

    connectTimer = setTimeout(() => {
      req?.destroy(new Error('HTTP PUT connect timeout'))
    }, connectMs)

    try {
      req = transport.request(
        parsedUrl,
        {
          method: 'PUT',
          headers
        },
        (res) => {
          // Early response (e.g. 4xx/3xx/5xx): destroy upload source immediately
          destroySource()
          if (connectTimer) {
            clearTimeout(connectTimer)
            connectTimer = null
          }
          resetIdle()

          const status = res.statusCode ?? 0
          const chunks: Buffer[] = []
          let respBytes = 0
          let overflowed = false

          res.on('data', (chunk: Buffer) => {
            resetIdle()
            if (respBytes + chunk.length > MAX_RESPONSE_BODY_BYTES) {
              const remain = MAX_RESPONSE_BODY_BYTES - respBytes
              if (remain > 0) chunks.push(chunk.subarray(0, remain))
              respBytes = MAX_RESPONSE_BODY_BYTES
              overflowed = true
              res.destroy()
              return
            }
            respBytes += chunk.length
            chunks.push(chunk)
          })

          const finalizeResponse = () => {
            const bodyText = Buffer.concat(chunks).toString('utf8')

            // Reject ALL HTTP redirects (3xx) — never follow or replay PUT
            if (status >= 300 && status < 400) {
              const rawLoc = typeof res.headers.location === 'string' ? res.headers.location : ''
              let safeLoc = ''
              if (rawLoc) {
                try {
                  safeLoc = sanitizeUrlNoUserinfo(new URL(rawLoc, opts.putUrl).toString())
                } catch {
                  safeLoc = sanitizeUrlNoUserinfo(rawLoc)
                }
              }
              if (status === 307 || status === 308) {
                finish({
                  kind: 'non_write',
                  status,
                  redirectLocation: safeLoc || '(invalid location)',
                  error: `Redirect ${status} rejected`
                })
                return
              }
              finish({
                kind: 'outcome_unknown',
                status,
                error: `Unexpected redirect ${status} after transmission`
              })
              return
            }

            if (status >= 200 && status < 300) {
              let viewUrl = opts.viewUrlFallback
              let downloadUrl = sanitizeUrlNoUserinfo(opts.putUrl) || opts.putUrl
              if (!overflowed && bodyText.trim()) {
                try {
                  const json = JSON.parse(bodyText) as Record<string, unknown>
                  if (!opts.hasExplicitViewTemplate && isSafeHttpUrl(json.view_url)) {
                    viewUrl = sanitizeUrlNoUserinfo(json.view_url)
                  } else if (!opts.hasExplicitViewTemplate && isSafeHttpUrl(json.url)) {
                    viewUrl = sanitizeUrlNoUserinfo(json.url)
                  }
                  if (isSafeHttpUrl(json.download_url)) {
                    downloadUrl = sanitizeUrlNoUserinfo(json.download_url)
                  }
                } catch {
                  // Non-JSON 2xx responses are valid
                }
              }
              finish({ kind: 'ok', status, viewUrl, downloadUrl })
              return
            }

            // Explicit deterministic non-write 4xx allowlist
            if (DETERMINISTIC_NON_WRITE_4XX.has(status)) {
              finish({
                kind: 'non_write',
                status,
                body: bodyText.slice(0, 200),
                error: `Server returned ${status}`
              })
              return
            }

            // Exhaustive fallback: every other post-transmission outcome (412, 423, 5xx, 408, 409, etc.) -> outcome_unknown
            finish({
              kind: bytesSent ? 'outcome_unknown' : 'non_write',
              status,
              error: `Ambiguous server status ${status}`
            })
          }

          res.on('end', finalizeResponse)
          res.on('close', () => {
            if (overflowed) finalizeResponse()
            else if (!settled) {
              finish(
                bytesSent
                  ? { kind: 'outcome_unknown', status, error: 'Response closed prematurely' }
                  : { kind: 'non_write', status, error: 'Response closed before transmission' }
              )
            }
          })
          res.on('error', (err) => {
            finish(
              bytesSent
                ? { kind: 'outcome_unknown', status, error: err.message }
                : { kind: 'non_write', status, error: err.message }
            )
          })
        }
      )

      req.on('socket', (sock) => {
        if (parsedUrl.protocol === 'https:') {
          if (!sock.connecting && (sock as { authorized?: boolean }).authorized !== undefined) {
            onConnected()
          } else {
            sock.once('secureConnect', onConnected)
          }
        } else if (sock.connecting) {
          sock.once('connect', onConnected)
        } else {
          onConnected()
        }
      })

      req.on('error', (err) => {
        finish(
          bytesSent
            ? { kind: 'outcome_unknown', error: err.message }
            : { kind: 'non_write', error: err.message }
        )
      })

      bodyStream.on('error', (err) => {
        req?.destroy(err)
        finish(
          bytesSent
            ? { kind: 'outcome_unknown', error: err.message }
            : { kind: 'non_write', error: err.message }
        )
      })
    } catch (err) {
      finish(
        bytesSent
          ? { kind: 'outcome_unknown', error: String(err) }
          : { kind: 'non_write', error: String(err) }
      )
    }
  })
}
