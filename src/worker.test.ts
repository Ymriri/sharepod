import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, test } from 'orca/testing'
import { sha256HexUtf8 } from './chunk-upload'
import type { OperationSnapshot, ShareRecord, ShareUpdatedEvent } from './protocol'
import { renderMarkdownHtmlBounded } from './renderer'
import activate, {
  buildCliSpawnSpec,
  deactivate,
  findOrcaCli,
  isPathWithinRoot,
  normalizeSessionId,
  pickInstalledPluginKey,
  safeSegment,
  setWorkerRuntimeOverrides
} from './worker'

async function waitForOp(
  call: (name: string, input?: unknown) => Promise<unknown>,
  initial: OperationSnapshot
): Promise<OperationSnapshot> {
  let cur = initial
  for (let i = 0; i < 60 && (cur.phase === 'queued' || cur.phase === 'running' || cur.phase === 'draining' || cur.phase === 'migrating'); i++) {
    await new Promise((r) => setTimeout(r, 20))
    cur = (await call('share.status', { operationId: cur.operationId })) as OperationSnapshot
  }
  return cur
}

test('pure worker helper invariants (CLI resolution, plugin key, path scoping, session normalization)', () => {
  assert.equal(safeSegment('My Report / v1..2', 'fallback'), 'My-Report-v1-2')
  assert.equal(normalizeSessionId('orca_session_id:abc-123:pane'), 'abc-123')
  assert.equal(normalizeSessionId('--bad'), '')
  assert.equal(isPathWithinRoot('/srv/repo', '/srv/repo/docs/a.md'), true)
  assert.equal(isPathWithinRoot('/srv/repo', '/etc/passwd'), false)
  assert.equal(
    pickInstalledPluginKey([
      { pluginKey: 'gh.sharepod', isDev: false, status: 'running' },
      { pluginKey: 'local.sharepod', isDev: true, status: 'running' }
    ]),
    'local.sharepod'
  )
  assert.equal(
    findOrcaCli({
      platform: 'win32',
      env: { ORCA_CLI_COMMAND: 'C:\\Orca\\resources\\bin\\orca.cmd' },
      exists: () => true
    }),
    'C:\\Orca\\resources\\bin\\orca.cmd'
  )
  const spec = buildCliSpawnSpec('C:\\Program Files\\Orca\\orca.cmd', ['agent', 'list'], 'win32', { ComSpec: 'cmd.exe' })
  assert.equal(spec.command, 'cmd.exe')
  assert.equal(spec.windowsVerbatimArguments, true)
})

test('renderMarkdownHtmlBounded enforces in-loop line, block, and output byte caps', () => {
  const hugeLine = 'x'.repeat(32_000)
  const r1 = renderMarkdownHtmlBounded(hugeLine, 'en')
  assert.equal(r1.truncated, true)
  assert.ok(r1.outputBytes < 20_000)

  const manyLines = Array.from({ length: 500 }, (_, i) => `- item ${i}`).join('\n')
  const r2 = renderMarkdownHtmlBounded(manyLines, 'en', { maxBlocks: 50 })
  assert.equal(r2.truncated, true)
  assert.ok(r2.html.includes('item 0'))
  assert.equal(r2.html.includes('item 499'), false)
})

test('end-to-end v0.9 worker: streaming 12 MiB file, /preview/ UTF-8 nosniff, Large Document Shell, privacy 403/404, dedup, pagination stale cursor, and fast 2s shutdown', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-v9-worker-'))
  const fileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-v9-files-'))
  const events: ShareUpdatedEvent[] = []
  const host = mockHost({
    settings: {
      mode: 'builtin-lan',
      port: 0,
      allowDirectoryBrowse: false,
      maxStorageMb: 64,
      maxStagingMb: 128,
      expireHours: 0,
      language: 'en'
    }
  })

  const handlers = new Map<string, (input: unknown, ctx?: unknown) => Promise<unknown>>()
  const orcaApi = {
    api: 1,
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    host: {
      call: async (name: string) => {
        if (name === 'workspace.list') return { workspaces: [], truncated: false }
        return null
      }
    },
    panels: {
      handle(name: string, fn: (input: unknown, ctx?: unknown) => Promise<unknown>) {
        handlers.set(name, fn)
        return { dispose() {} }
      },
      post(ev: string, payload: ShareUpdatedEvent) {
        if (ev === 'share.updated') {
          assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') < 1024)
          events.push(payload)
        }
      }
    },
    storage: {
      get: async (k: string) => host.data().storage[k] ?? null,
      set: async (k: string, v: unknown) => { host.data().storage[k] = v },
      delete: async (k: string) => { delete host.data().storage[k] },
      keys: async () => Object.keys(host.data().storage),
      onDidChange: () => ({ dispose() {} })
    },
    settings: {
      get: async () => ({ ...host.data().settings }),
      set: async (k: string, v: unknown) => { host.data().settings[k] = v },
      onDidChange: () => ({ dispose() {} })
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {}
    },
    grantedCapabilities: ['storage:own', 'settings:own', 'secrets:own', 'notifications:show', 'workspace:read', 'terminal:read'],
    log: () => {}
  }

  const call = (name: string, input?: unknown, ctx?: unknown) => handlers.get(name)!(input, ctx)

  setWorkerRuntimeOverrides({
    shareDirectory: dir,
    writeClipboard: async () => ({ ok: true }),
    runOrcaJson: async () => null,
    networkInterfaces: () => ({
      en0: [{ address: '192.168.1.25', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '192.168.1.25/24' }]
    })
  })

  try {
    activate(orcaApi as unknown as Parameters<typeof activate>[0])

    // 1. Streaming 12 MiB file directly from disk (bypasses RPC payload!)
    const bigFile = path.join(fileDir, 'big-report.md')
    const bigChunk = '# Heading\n' + '中文数据行\n'.repeat(1000)
    const repeatCount = Math.ceil((12 * 1024 * 1024) / Buffer.byteLength(bigChunk, 'utf8'))
    const bigBody = bigChunk.repeat(repeatCount)
    await fs.writeFile(bigFile, bigBody, 'utf8')

    const startSnap = (await call('share.start', {
      kind: 'file',
      clientRequestId: 'cr-big-1',
      filePath: bigFile,
      copyUrl: true
    })) as OperationSnapshot
    const doneSnap = await waitForOp(call, startSnap)
    assert.equal(doneSnap.phase, 'completed', doneSnap.error || JSON.stringify(doneSnap))
    assert.equal(doneSnap.result?.ok, true)
    const item = doneSnap.result!.item!
    const base = new URL(item.url).origin
    const localBase = `http://127.0.0.1:${new URL(item.url).port}`

    // ClientRequestId idempotency returns same operationId
    const replaySnap = (await call('share.start', {
      kind: 'file',
      clientRequestId: 'cr-big-1',
      filePath: bigFile,
      copyUrl: true
    })) as OperationSnapshot
    assert.equal(replaySnap.operationId, startSnap.operationId)

    // Privacy invariant: / and /d/<group>/ return 403, /s/<group>/ returns 404
    const rootRes = await fetch(`${localBase}/`)
    assert.equal(rootRes.status, 403)
    const dirRes = await fetch(`${localBase}/d/${encodeURIComponent(item.group)}/`)
    assert.equal(dirRes.status, 403)
    const groupSlashRes = await fetch(`${localBase}/s/${encodeURIComponent(item.group)}/`)
    assert.equal(groupSlashRes.status, 404)

    // Large Document Shell on /s/ (< 4 KiB, links to /preview/, /raw/, /download/, NO parent links!)
    const shellRes = await fetch(`${localBase}/s/${encodeURIComponent(item.group)}/${encodeURIComponent(item.filename)}`)
    assert.equal(shellRes.status, 200)
    const shellHtml = await shellRes.text()
    assert.ok(Buffer.byteLength(shellHtml, 'utf8') < 4096)
    assert.ok(shellHtml.includes(`/preview/${encodeURIComponent(item.group)}/`))
    assert.equal(shellHtml.includes('href="/"'), false)
    assert.equal(shellHtml.includes('href="/d/'), false)

    // /preview/ returns <= 64 KiB valid UTF-8 plain text with nosniff
    const prevRes = await fetch(`${localBase}/preview/${encodeURIComponent(item.group)}/${encodeURIComponent(item.filename)}`)
    assert.equal(prevRes.status, 200)
    assert.equal(prevRes.headers.get('x-content-type-options'), 'nosniff')
    assert.ok(String(prevRes.headers.get('content-type')).startsWith('text/plain'))
    const prevBuf = Buffer.from(await prevRes.arrayBuffer())
    assert.ok(prevBuf.length <= 64 * 1024)
    assert.equal(prevBuf.toString('utf8').includes('\uFFFD'), false)

    // HEAD /raw/ returns Content-Length with empty body
    const headRes = await fetch(`${localBase}/raw/${encodeURIComponent(item.group)}/${encodeURIComponent(item.filename)}`, { method: 'HEAD' })
    assert.equal(headRes.status, 200)
    assert.equal(Number(headRes.headers.get('content-length')), Buffer.byteLength(bigBody, 'utf8'))
    assert.equal((await headRes.text()).length, 0)

    // Full streaming download matches exact byte length
    const dlRes = await fetch(`${localBase}/download/${encodeURIComponent(item.group)}/${encodeURIComponent(item.filename)}`)
    assert.equal(dlRes.status, 200)
    const dlBuf = Buffer.from(await dlRes.arrayBuffer())
    assert.equal(dlBuf.length, Buffer.byteLength(bigBody, 'utf8'))

    // 2. Detached chunked upload with caller binding, replay-safe chunk retry, and repeated commit returning same operationId
    const uploadText = '# Chunked Doc\n' + 'hello chunk\n'.repeat(200)
    const totalBytes = Buffer.byteLength(uploadText, 'utf8')
    const callerCtx = { panel: { id: 'ed-1', surface: 'editor', contributionId: 'sharepod-doc' }, signal: new AbortController().signal }
    const otherCtx = { panel: { id: 'ed-2', surface: 'editor', contributionId: 'sharepod-doc' }, signal: new AbortController().signal }
    const beg = (await call('share.upload.begin', { format: 'md', totalBytes, sourceKind: 'file' }, callerCtx)) as { ok: boolean; uploadId: string }
    assert.equal(beg.ok, true)

    const cHash = sha256HexUtf8(uploadText)
    // Wrong caller rejected
    const badCaller = (await call('share.upload.chunk', { uploadId: beg.uploadId, seq: 0, data: uploadText, sha256: cHash }, otherCtx)) as { ok: boolean }
    assert.equal(badCaller.ok, false)
    // Valid chunk + idempotent replay of same seq & sha256
    assert.equal(((await call('share.upload.chunk', { uploadId: beg.uploadId, seq: 0, data: uploadText, sha256: cHash }, callerCtx)) as { ok: boolean }).ok, true)
    assert.equal(((await call('share.upload.chunk', { uploadId: beg.uploadId, seq: 0, data: uploadText, sha256: cHash }, callerCtx)) as { ok: boolean }).ok, true)
    // Commit returns detached op, and repeating commit returns exact same operationId
    const c1 = (await call('share.upload.commit', { uploadId: beg.uploadId, totalChunks: 1, clientRequestId: 'cr-chunk-1' }, callerCtx)) as OperationSnapshot
    const c2 = (await call('share.upload.commit', { uploadId: beg.uploadId, totalChunks: 1, clientRequestId: 'cr-chunk-1' }, callerCtx)) as OperationSnapshot
    assert.equal(c1.operationId, c2.operationId)
    const cDone = await waitForOp(call, c1)
    assert.equal(cDone.phase, 'completed')

    // 3. Revision-bound pagination + stale cursor detection
    const page1 = (await call('share.list', { limit: 1 })) as { items: ShareRecord[]; nextCursor?: string; hasMore: boolean; stale?: boolean }
    assert.equal(page1.items.length, 1)
    assert.equal(page1.hasMore, true)
    assert.ok(page1.nextCursor)
    // Mutating archive bumps archiveRev -> old cursor MUST return stale: true!
    await call('share.remove', { id: cDone.result!.item!.id })
    const stalePage = (await call('share.list', { limit: 1, cursor: page1.nextCursor })) as { stale?: boolean }
    assert.equal(stalePage.stale, true)

    // 4. Restart recovery: foreign workerInstanceId returns 'interrupted'
    const foreignStatus = (await call('share.status', { operationId: 'deadworkerid0000:1:abcd' })) as OperationSnapshot
    assert.equal(foreignStatus.phase, 'interrupted')

    // 5. Cooperative 2-second shutdown completes rapidly
    const tStop = Date.now()
    await deactivate()
    assert.ok(Date.now() - tStop < 1800)
    void base
    void events
  } finally {
    await deactivate()
    setWorkerRuntimeOverrides(null)
    await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(fileDir, { recursive: true, force: true })
  }
})

test('external http-put reserves destinations pre-PUT, records runtime outcome_unknown BEFORE releasing reservations, and blocks retry until dismissed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-v9-put-'))
  let hitCount = 0
  let mode = '500'
  const srv = http.createServer((req, res) => {
    hitCount += 1
    req.resume()
    if (mode === '500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('ambiguous failure')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ view_url: `http://192.168.1.10/view${req.url}` }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as { port: number }).port

  const host = mockHost({
    settings: {
      mode: 'http-put',
      putUrlTemplate: `http://127.0.0.1:${port}/share/{group}/fixed.md`,
      allowDirectoryBrowse: false,
      language: 'en'
    }
  })
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const orcaApi = {
    api: 1,
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    host: { call: async () => null },
    panels: {
      handle(name: string, fn: (input: unknown) => Promise<unknown>) { handlers.set(name, fn); return { dispose() {} } },
      post() {}
    },
    storage: {
      get: async (k: string) => host.data().storage[k] ?? null,
      set: async (k: string, v: unknown) => { host.data().storage[k] = v },
      delete: async (k: string) => { delete host.data().storage[k] },
      keys: async () => Object.keys(host.data().storage),
      onDidChange: () => ({ dispose() {} })
    },
    settings: {
      get: async () => ({ ...host.data().settings }),
      set: async (k: string, v: unknown) => { host.data().settings[k] = v },
      onDidChange: () => ({ dispose() {} })
    },
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    grantedCapabilities: ['storage:own', 'settings:own', 'secrets:own', 'notifications:show', 'workspace:read', 'terminal:read'],
    log: () => {}
  }
  const call = (name: string, input?: unknown) => handlers.get(name)!(input)

  setWorkerRuntimeOverrides({
    shareDirectory: dir,
    writeClipboard: async () => ({ ok: true }),
    runOrcaJson: async () => null
  })

  try {
    activate(orcaApi as unknown as Parameters<typeof activate>[0])

    // First PUT gets ambiguous 500 -> outcome_unknown registered BEFORE releasing reservations
    const op1 = await waitForOp(
      call,
      (await call('share.start', { kind: 'text', clientRequestId: 'cr-put-1', content: 'Doc A', format: 'md' })) as OperationSnapshot
    )
    assert.equal(op1.phase, 'outcome_unknown', op1.error || JSON.stringify(op1))
    assert.equal(hitCount, 1)

    // Second request to SAME static URL (different content!) MUST return outcome_unknown with remoteUrl without retransmitting!
    const op2 = await waitForOp(
      call,
      (await call('share.start', { kind: 'text', clientRequestId: 'cr-put-2', content: 'Doc B', format: 'md' })) as OperationSnapshot
    )
    assert.equal(op2.result?.ok, false)
    assert.equal(op2.result?.outcome, 'outcome_unknown')
    assert.ok(op2.result?.remoteUrl)
    assert.equal(hitCount, 1)

    // Verify bounded unresolved list and dismiss
    const unres = (await call('share.unresolved', {})) as { items: Array<{ opId: string }> }
    assert.equal(unres.items.length, 1)
    assert.equal(((await call('share.resolveIntent', { opId: unres.items[0].opId, action: 'dismiss' })) as { ok: boolean }).ok, true)

    // Now PUT succeeds once — retrying with exact same clientRequestId 'cr-put-1' works after dismiss (P2-13c)!
    mode = '200'
    const op3 = await waitForOp(
      call,
      (await call('share.start', { kind: 'text', clientRequestId: 'cr-put-1', content: 'Doc C', format: 'md' })) as OperationSnapshot
    )
    assert.equal(op3.phase, 'completed')
    assert.equal(hitCount, 2)

    // Static template collision against COMMITTED record rejected pre-PUT with destinationConflict!
    const op4 = await waitForOp(
      call,
      (await call('share.start', { kind: 'text', clientRequestId: 'cr-put-4', content: 'Doc D', format: 'md' })) as OperationSnapshot
    )
    assert.equal(op4.result?.ok, false)
    assert.equal(hitCount, 2)

    // Ensure SHA-256 export smoke test stays consistent
    assert.equal(crypto.createHash('sha256').update('x').digest('hex').length, 64)
  } finally {
    await deactivate()
    setWorkerRuntimeOverrides(null)
    srv.closeAllConnections?.()
    await new Promise<void>((r) => srv.close(() => r()))
    await fs.rm(dir, { recursive: true, force: true })
  }
})
