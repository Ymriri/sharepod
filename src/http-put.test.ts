import http from 'node:http'
import { Readable } from 'node:stream'
import { assert, test } from 'orca/testing'
import { streamingHttpPut, sanitizeUrlNoUserinfo, templateHasUniquePlaceholder } from './http-put'

function startTestServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const srv = http.createServer(handler)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            srv.closeAllConnections?.()
            srv.close(() => r())
          })
      })
    })
  })
}

test('streamingHttpPut handles 2xx JSON view URL, auth header, Content-Length, and 64 KiB body cap', async () => {
  let gotAuth = ''
  let gotLength = ''
  let gotBody = ''
  const srv = await startTestServer((req, res) => {
    gotAuth = String(req.headers.authorization || '')
    gotLength = String(req.headers['content-length'] || '')
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      gotBody = Buffer.concat(chunks).toString('utf8')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ view_url: 'http://192.168.1.10/view/a.md', download_url: 'http://192.168.1.10/dl/a.md' }))
    })
  })
  try {
    const payload = Buffer.from('# Hello Streaming PUT\n', 'utf8')
    const res = await streamingHttpPut({
      putUrl: `${srv.url}/put/a.md`,
      viewUrlFallback: `${srv.url}/put/a.md`,
      hasExplicitViewTemplate: false,
      format: 'md',
      contentLength: payload.length,
      token: 'secret-tok',
      openBody: async () => Readable.from([payload])
    })
    assert.equal(res.kind, 'ok')
    if (res.kind === 'ok') {
      assert.equal(res.viewUrl, 'http://192.168.1.10/view/a.md')
      assert.equal(res.downloadUrl, 'http://192.168.1.10/dl/a.md')
    }
    assert.equal(gotAuth, 'Bearer secret-tok')
    assert.equal(gotLength, String(payload.length))
    assert.equal(gotBody, payload.toString('utf8'))

    // Oversized 2xx response (> 64 KiB) falls back cleanly without buffering entire response
    const bigSrv = await startTestServer((req, res) => {
      req.resume()
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('X'.repeat(128 * 1024))
    })
    try {
      const bigRes = await streamingHttpPut({
        putUrl: `${bigSrv.url}/put/big.md`,
        viewUrlFallback: `${bigSrv.url}/view/big.md`,
        hasExplicitViewTemplate: true,
        format: 'md',
        contentLength: payload.length,
        openBody: async () => Readable.from([payload])
      })
      assert.equal(bigRes.kind, 'ok')
      if (bigRes.kind === 'ok') assert.equal(bigRes.viewUrl, `${bigSrv.url}/view/big.md`)
    } finally {
      await bigSrv.close()
    }
  } finally {
    await srv.close()
  }
})

test('streamingHttpPut rejects all 3xx redirects and classifies unclassified post-transmission statuses as outcome_unknown', async () => {
  const srv = await startTestServer((req, res) => {
    const code = Number((req.url || '/400').slice(1))
    req.resume()
    if (code >= 300 && code < 400) {
      res.writeHead(code, { Location: 'http://other.local/target.md' })
      res.end('redirect')
      return
    }
    res.writeHead(code, { 'Content-Type': 'text/plain' })
    res.end(`status ${code}`)
  })
  try {
    const send = (status: number) =>
      streamingHttpPut({
        putUrl: `${srv.url}/${status}`,
        viewUrlFallback: `${srv.url}/${status}`,
        hasExplicitViewTemplate: false,
        format: 'md',
        contentLength: 5,
        openBody: async () => Readable.from([Buffer.from('hello', 'utf8')])
      })

    // Deterministic non-write 4xx allowlist
    for (const st of [400, 401, 403, 404, 405, 411, 413, 415, 422]) {
      const res = await send(st)
      assert.equal(res.kind, 'non_write', `expected non_write for ${st}`)
    }

    // 307/308 rejected cleanly as non_write with redirectLocation
    for (const st of [307, 308]) {
      const res = await send(st)
      assert.equal(res.kind, 'non_write')
      if (res.kind === 'non_write') assert.ok(res.redirectLocation?.includes('other.local'))
    }

    // Other 3xx, 5xx, 412, 423, 408, 409, 429 MUST exhaustively fall back to outcome_unknown
    for (const st of [301, 302, 408, 409, 412, 423, 425, 429, 500, 502, 503]) {
      const res = await send(st)
      assert.equal(res.kind, 'outcome_unknown', `expected outcome_unknown for ${st}`)
    }

    assert.equal(sanitizeUrlNoUserinfo('http://user:pass@192.168.1.10/a'), 'http://192.168.1.10/a')
    assert.equal(templateHasUniquePlaceholder('http://x/{group}/{filename}'), true)
    assert.equal(templateHasUniquePlaceholder('http://x/{group}/fixed.md'), false)
  } finally {
    await srv.close()
  }

  // Closed port (ECONNREFUSED pre-connect) MUST return non_write so .intents/ is never poisoned!
  const closedSrv = await startTestServer((_req, res) => { res.end('x') })
  const closedUrl = closedSrv.url
  await closedSrv.close()
  const refRes = await streamingHttpPut({
    putUrl: `${closedUrl}/put/refused.md`,
    viewUrlFallback: `${closedUrl}/put/refused.md`,
    hasExplicitViewTemplate: false,
    format: 'md',
    contentLength: 1024,
    openBody: async () => Readable.from([Buffer.alloc(1024, 65)])
  })
  assert.equal(refRes.kind, 'non_write')
})
