// Read-only streaming LAN HTTP server for SharePod v0.9:
// - Consumes monotonic cached public config snapshot (allowDirectoryBrowse fails closed to false)
// - Never reads orca.settings, orca.secrets, or index.json per HTTP request
// - Atomic StoreSnapshot lookup + OpenShare read leases (zero unlink race during downloads)
// - GET/HEAD parity across /s/, /preview/, /raw/, /download/ (HEAD never reads body bytes)
// - /preview/ serves bounded 64 KiB valid UTF-8 plain text with X-Content-Type-Options: nosniff
// - Bounded render concurrency (max 2) + instant < 4 KiB Large Document Shell
import http from 'node:http'
import type { Readable } from 'node:stream'
import { contentTypeForFormat } from './http-put'
import type { UiLocale } from './i18n'
import { trimTrailingIncompleteUtf8 } from './ingest'
import type { ChatTurn } from './protocol'
import {
  MAX_RENDER_MARKDOWN_BYTES,
  MAX_RENDER_TURNS_BYTES,
  renderChatPage,
  renderIndexPage,
  renderLargeDocumentShell,
  renderSharePage
} from './renderer'
import type { ShareStore } from './share-store'

export const PREVIEW_MAX_BYTES = 64 * 1024
export const MAX_CONCURRENT_RENDERS = 2

export interface LanPublicConfig {
  allowDirectoryBrowse: boolean
  locale: UiLocale
  expireHours: number
}

function decodeUriSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

async function readStreamBounded(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const raw of stream) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as string, 'utf8')
      const remaining = maxBytes - total
      if (remaining <= 0) break
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining))
        total += remaining
        break
      }
      chunks.push(buf)
      total += buf.length
    }
    return Buffer.concat(chunks)
  } finally {
    if (!stream.destroyed) stream.destroy()
  }
}

export interface LanServerController {
  isRunning(): boolean
  getPort(): number
  getBindHost(): string
  ensure(desiredPort: number, desiredBindHost?: string): Promise<number>
  stop(): Promise<void>
  beginShutdown(): void
}

export function createLanServer(opts: {
  store: ShareStore
  getPublicConfig: () => LanPublicConfig
  onLog?: (msg: string) => void
  onExpiryObserved?: () => void
}): LanServerController {
  let activeServer: http.Server | null = null
  let activePort = 0
  let activeBindHost = '0.0.0.0'
  let closing = false
  let activeRenders = 0
  let serverOpPending = Promise.resolve()

  function serializeServerOp<T>(fn: () => Promise<T>): Promise<T> {
    const result = serverOpPending.then(fn)
    serverOpPending = result.then(
      () => {},
      () => {}
    )
    return result
  }

  async function stopUnlocked(): Promise<void> {
    if (!activeServer) return
    const srv = activeServer
    activeServer = null
    activePort = 0
    activeBindHost = '0.0.0.0'
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }

  function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    void (async () => {
      let releaseOpen: (() => Promise<void>) | null = null
      let handedOffToPipe = false
      try {
        if (closing) {
          res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Service Unavailable')
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' })
          res.end('Method Not Allowed')
          return
        }

        let pathname: string
        try {
          pathname = new URL(req.url || '/', 'http://localhost').pathname
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Bad Request')
          return
        }

        const pubCfg = opts.getPublicConfig()
        const sendText = (body: string) => {
          if (req.method === 'HEAD') res.end()
          else res.end(body)
        }

        if (pathname === '/' || pathname === '') {
          if (!pubCfg.allowDirectoryBrowse) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
            sendText('403 Forbidden: Directory browsing is disabled. Please use an exact shared link.')
            return
          }
          const snap = opts.store.getSnapshot()
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
          sendText(renderIndexPage(snap.items, undefined, pubCfg.locale))
          return
        }

        const dirMatch = pathname.match(/^\/d\/([^/]+)\/?$/)
        if (dirMatch) {
          if (!pubCfg.allowDirectoryBrowse) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
            sendText('403 Forbidden: Directory browsing is disabled. Please use an exact shared link.')
            return
          }
          const grp = decodeUriSegment(dirMatch[1])
          if (grp === null) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            sendText('Bad Request')
            return
          }
          const snap = opts.store.getSnapshot()
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
          sendText(renderIndexPage(snap.items, grp, pubCfg.locale))
          return
        }

        // Match /s|raw|download|preview/<group>/<filename> and legacy /s|raw|download|preview/<id>
        let kind = ''
        let open = null
        const prevSeq = opts.store.getSnapshot().archiveSeq
        const pathMatch = pathname.match(/^\/(s|raw|download|preview)\/([^/]+)\/([^/]+)$/)
        const idMatch = pathname.match(/^\/(s|raw|download|preview)\/([^/]+)$/)

        if (pathMatch) {
          kind = pathMatch[1]
          const grp = decodeUriSegment(pathMatch[2])
          const fn = decodeUriSegment(pathMatch[3])
          if (grp === null || fn === null) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            sendText('Bad Request')
            return
          }
          open = opts.store.openByRoute(grp, fn, { expireHours: pubCfg.expireHours })
        } else if (idMatch) {
          kind = idMatch[1]
          const id = decodeUriSegment(idMatch[2])
          if (id === null) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            sendText('Bad Request')
            return
          }
          open = opts.store.openById(id, { expireHours: pubCfg.expireHours })
        }

        if (opts.store.getSnapshot().archiveSeq !== prevSeq) {
          opts.onExpiryObserved?.()
        }

        if (!kind || !open) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          sendText('Share not found or expired')
          return
        }

        releaseOpen = () => open!.release()
        const rec = open.record
        res.once('close', () => {
          void open!.release()
        })

        // /preview/: bounded 64 KiB plain UTF-8 text + nosniff (identical lease/visibility/expiry rules)
        if (kind === 'preview') {
          if (req.method === 'HEAD') {
            res.writeHead(200, {
              'Content-Type': 'text/plain; charset=utf-8',
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'no-cache'
            })
            await open.release()
            res.end()
            return
          }
          const stream = open.openStream()
          stream.on('error', () => {
            if (!res.headersSent) {
              res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
              res.end('Share not found or expired')
            } else if (!res.destroyed) {
              res.destroy()
            }
          })
          const rawBuf = await readStreamBounded(stream, PREVIEW_MAX_BYTES)
          const safeBuf = trimTrailingIncompleteUtf8(rawBuf)
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-cache'
          })
          res.end(safeBuf)
          return
        }

        // Direct stream for /raw/, /download/, and standalone non-chat HTML
        const canStreamDirect =
          kind === 'raw' ||
          kind === 'download' ||
          (kind === 's' && rec.format === 'html' && rec.sourceKind !== 'chat')

        if (canStreamDirect) {
          const headers: Record<string, string> = {
            'Content-Type': kind === 's' ? 'text/html; charset=utf-8' : contentTypeForFormat(rec.format),
            'Cache-Control': 'no-cache',
            'Content-Length': String(open.size)
          }
          if (kind === 'download') {
            headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(rec.filename)}`
          }
          if (req.method === 'HEAD') {
            res.writeHead(200, headers)
            await open.release()
            res.end()
            return
          }
          res.setTimeout(30_000, () => {
            if (!res.destroyed) res.destroy()
          })
          const stream = open.openStream()
          stream.on('error', () => {
            if (!res.headersSent) {
              res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
              res.end('Share not found or expired')
            } else if (!res.destroyed) {
              res.destroy()
            }
            void open!.release()
          })
          res.on('close', () => {
            if (!stream.destroyed) stream.destroy()
          })
          res.writeHead(200, headers)
          handedOffToPipe = true
          stream.pipe(res)
          return
        }

        // /s/ for Markdown, plain text, and Chat threads
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
          await open.release()
          res.end()
          return
        }

        if (open.size > MAX_RENDER_MARKDOWN_BYTES || activeRenders >= MAX_CONCURRENT_RENDERS) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
          res.end(
            renderLargeDocumentShell({
              group: rec.group,
              filename: rec.filename,
              size: open.size,
              locale: pubCfg.locale
            })
          )
          return
        }

        activeRenders += 1
        try {
          let htmlBody: string
          if (rec.sourceKind === 'chat' && open.hasTurns && open.openTurnsStream) {
            const turnsStream = await open.openTurnsStream()
            turnsStream.on('error', () => {})
            const turnsBuf = await readStreamBounded(turnsStream, MAX_RENDER_TURNS_BYTES + 1)
            let parsedTurns: ChatTurn[] | null = null
            if (turnsBuf.length <= MAX_RENDER_TURNS_BYTES) {
              try {
                const parsed = JSON.parse(turnsBuf.toString('utf8')) as unknown
                if (Array.isArray(parsed)) parsedTurns = parsed as ChatTurn[]
              } catch {
                parsedTurns = null
              }
            }
            htmlBody = parsedTurns
              ? renderChatPage({
                  id: rec.id,
                  group: rec.group,
                  filename: rec.filename,
                  title: rec.chatMeta?.title || rec.filename,
                  agent: rec.chatMeta?.agent || 'Assistant',
                  sessionId: rec.chatMeta?.sessionId || rec.id,
                  turns: parsedTurns,
                  createdAt: rec.createdAt,
                  locale: pubCfg.locale,
                  ...(rec.chatMeta?.hostName ? { hostName: rec.chatMeta.hostName } : {})
                })
              : renderLargeDocumentShell({
                  group: rec.group,
                  filename: rec.filename,
                  size: open.size,
                  locale: pubCfg.locale
                })
          } else {
            const contentStream = open.openStream()
            contentStream.on('error', () => {})
            const contentBuf = await readStreamBounded(contentStream, MAX_RENDER_MARKDOWN_BYTES + 1)
            htmlBody =
              contentBuf.length > MAX_RENDER_MARKDOWN_BYTES
                ? renderLargeDocumentShell({
                    group: rec.group,
                    filename: rec.filename,
                    size: open.size,
                    locale: pubCfg.locale
                  })
                : renderSharePage({
                    id: rec.id,
                    group: rec.group,
                    filename: rec.filename,
                    format: rec.format,
                    content: contentBuf.toString('utf8'),
                    createdAt: rec.createdAt,
                    locale: pubCfg.locale
                  })
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
          res.end(htmlBody)
        } finally {
          activeRenders = Math.max(0, activeRenders - 1)
        }
      } catch (err) {
        opts.onLog?.(`LAN server error: ${String(err)}`)
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        }
        res.end('Internal Server Error')
      } finally {
        if (releaseOpen && !handedOffToPipe) await releaseOpen().catch(() => {})
      }
    })()
  }

  return {
    isRunning: () => Boolean(activeServer),
    getPort: () => activePort,
    getBindHost: () => activeBindHost,
    ensure(desiredPort: number, desiredBindHost = '0.0.0.0') {
      return serializeServerOp(async () => {
        if (closing) throw new Error('LAN server is shutting down')
        if (activeServer && activeBindHost === desiredBindHost && (desiredPort === 0 || activePort === desiredPort)) {
          return activePort
        }
        await stopUnlocked()
        if (closing) throw new Error('LAN server is shutting down')
        const srv = http.createServer(handleRequest)
        await new Promise<void>((resolve, reject) => {
          srv.once('error', reject)
          srv.listen(desiredPort, desiredBindHost, () => {
            srv.removeListener('error', reject)
            resolve()
          })
        })
        const addr = srv.address()
        activeServer = srv
        activePort = typeof addr === 'object' && addr ? addr.port : desiredPort
        activeBindHost = desiredBindHost
        return activePort
      })
    },
    stop() {
      return serializeServerOp(() => stopUnlocked())
    },
    beginShutdown() {
      closing = true
      if (activeServer && typeof activeServer.closeAllConnections === 'function') {
        activeServer.closeAllConnections()
      }
    }
  }
}
