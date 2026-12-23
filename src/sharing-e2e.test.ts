// End-to-end integration tests covering:
// - Zero disk pollution on dry-run activate() (e.g. `orca plugin check`) + empty V2 index recovery vs non-empty fail-closed
// - Small file sharing (.md, standalone .html, .txt) + CRLF/LF normalized deduplication
// - Huge file sharing (64 MiB streaming from disk with byte-exact SHA-256 download parity & quota protection)
// - Full 4-tier session sharing (GUI Antigravity, CLI Antigravity, official `orca agent read`, fallback + zero-turn turns.json validity)
// - Cross-host sharing (paired remote runtime:env-build, SSH host files, remote isolation & explicit local file host routing)
// - Bot workspace discovery, Bot label/tag propagation, search by "bot"/"机器人", Bots scope filter, and Bot sharing
import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, test } from 'orca/testing'
import { STORAGE_ITEMS, StoreError, createShareStore } from './share-store'
import type { ChatSessionItem, OperationSnapshot, PageResult, RecentFileItem, ShareRecord, ShareSummary } from './protocol'
import activate, { deactivate, setWorkerRuntimeOverrides, type WorkerRuntimeOverrides } from './worker'

function createMockOrca(settingsOverrides: Record<string, unknown> = {}, initialStorage: Record<string, unknown> = {}) {
  const settingsData: Record<string, unknown> = {
    mode: 'builtin-lan',
    port: 0,
    allowDirectoryBrowse: false,
    maxStorageMb: 256,
    maxStagingMb: 512,
    expireHours: 0,
    language: 'en',
    ...settingsOverrides
  }
  const host = mockHost({ settings: settingsData })
  const storageData = host.data().storage
  for (const [k, v] of Object.entries(initialStorage)) {
    storageData[k] = structuredClone(v)
  }

  const handlers = new Map<string, (input: unknown, ctx?: unknown) => Promise<unknown>>()
  const logs: string[] = []
  let activeWorkspaces: Array<Record<string, unknown>> = []
  let activeWorkspaceCtx: Record<string, unknown> | null = null
  const terminalReadCalls: Array<Record<string, unknown>> = []
  let terminalReadImpl: (params: Record<string, unknown>) => Promise<{ lines: string[]; truncated?: boolean }> = async () => ({
    lines: ['local terminal output line'],
    truncated: false
  })

  const orcaApi = {
    api: 1,
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    host: {
      call: async (name: string, params?: Record<string, unknown>) => {
        if (name === 'workspace.readContext') return activeWorkspaceCtx
        if (name === 'workspace.list') return { workspaces: activeWorkspaces, truncated: false }
        if (name === 'terminal.read') {
          terminalReadCalls.push(params || {})
          return terminalReadImpl(params || {})
        }
        return null
      }
    },
    panels: {
      handle(name: string, fn: (input: unknown, ctx?: unknown) => Promise<unknown>) {
        handlers.set(name, fn)
        return { dispose() {} }
      },
      post() {}
    },
    storage: {
      get: async (k: string) => (k in storageData ? structuredClone(storageData[k]) : null),
      set: async (k: string, v: unknown) => {
        storageData[k] = structuredClone(v)
      },
      delete: async (k: string) => {
        delete storageData[k]
      },
      keys: async () => Object.keys(storageData),
      onDidChange: () => ({ dispose() {} })
    },
    settings: {
      get: async () => ({ ...settingsData }),
      set: async (k: string, v: unknown) => {
        settingsData[k] = v
      },
      onDidChange: () => ({ dispose() {} })
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {}
    },
    grantedCapabilities: ['storage:own', 'settings:own', 'secrets:own', 'notifications:show', 'workspace:read', 'terminal:read'],
    log: (msg: string) => logs.push(msg)
  }

  return {
    orcaApi,
    logs,
    storageData,
    terminalReadCalls,
    call: (name: string, input?: unknown, ctx?: unknown) => handlers.get(name)!(input, ctx),
    setWorkspaceState: (ctx: Record<string, unknown> | null, workspaces: Array<Record<string, unknown>>) => {
      activeWorkspaceCtx = ctx
      activeWorkspaces = workspaces
    },
    setTerminalReadImpl: (fn: typeof terminalReadImpl) => {
      terminalReadImpl = fn
    }
  }
}

async function waitForOp(call: (name: string, input?: unknown) => Promise<unknown>, initial: OperationSnapshot): Promise<OperationSnapshot> {
  let cur = initial
  for (let i = 0; i < 200 && (cur.phase === 'queued' || cur.phase === 'running' || cur.phase === 'draining' || cur.phase === 'migrating'); i++) {
    await new Promise((r) => setTimeout(r, 25))
    cur = (await call('share.status', { operationId: cur.operationId })) as OperationSnapshot
  }
  return cur
}

async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer)
  }
  return hash.digest('hex')
}

async function startWorker(
  mock: ReturnType<typeof createMockOrca>,
  overrides: WorkerRuntimeOverrides
): Promise<void> {
  setWorkerRuntimeOverrides({
    writeClipboard: async () => ({ ok: true }),
    networkInterfaces: () => ({
      en0: [{ address: '192.168.1.25', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '192.168.1.25/24' }]
    }),
    ...overrides
  })
  activate(mock.orcaApi as unknown as Parameters<typeof activate>[0])
}

test('dry-run activate() does not create index.json, valid orphan V2 index re-links after reinstall, and corrupt/migrating orphan index fails closed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-e2e-init-'))
  const dryDir = path.join(root, 'dry')
  const validOrphanDir = path.join(root, 'valid-orphan')
  const invalidOrphanDir = path.join(root, 'invalid-orphan')
  const migratingOrphanDir = path.join(root, 'migrating-orphan')
  await fs.mkdir(path.join(validOrphanDir, 'blobs'), { recursive: true })
  await fs.writeFile(
    path.join(validOrphanDir, 'index.json'),
    JSON.stringify({
      version: 2,
      items: [{ id: 'keep0001', group: '2026-12-22', filename: 'keep.md', format: 'md', mode: 'builtin-lan', url: 'http://x', rawUrl: 'http://x', downloadUrl: 'http://x', size: 10, createdAt: 1 }]
    }),
    'utf8'
  )
  await fs.mkdir(path.join(invalidOrphanDir, 'blobs'), { recursive: true })
  await fs.writeFile(path.join(invalidOrphanDir, 'index.json'), JSON.stringify({ version: 2, items: [{ bad: true }] }), 'utf8')
  await fs.mkdir(path.join(migratingOrphanDir, 'blobs'), { recursive: true })
  await fs.writeFile(path.join(migratingOrphanDir, 'index.json'), JSON.stringify({ version: 2, items: [] }), 'utf8')
  await fs.writeFile(
    path.join(migratingOrphanDir, '.migration-pending.json'),
    JSON.stringify({ version: 1, migrationId: 'm1', sourceDir: invalidOrphanDir, targetDir: migratingOrphanDir, sourcePointerFingerprint: 'none', startedAt: 1 }),
    'utf8'
  )

  try {
    // 1. Fresh activate() without shares.v1 MUST NOT touch disk (prevents `orca plugin check` pollution!)
    const dryMock = createMockOrca()
    await startWorker(dryMock, { shareDirectory: dryDir, runOrcaJson: async () => null })
    await new Promise((r) => setTimeout(r, 80))
    await assert.rejects(() => fs.access(path.join(dryDir, 'index.json')))
    await deactivate()

    // 2. Valid orphan V2 index.json (e.g. after uninstall/reinstall) re-links cleanly & preserves existing items!
    const validOrca = createMockOrca()
    const validStore = createShareStore(validOrca.orcaApi as unknown as Parameters<typeof createShareStore>[0], validOrphanDir)
    await validStore.init({ directory: validOrphanDir, maxStorageBytes: 0, maxStagingBytes: 64 * 1024 * 1024, expireHours: 0 })
    assert.equal((validOrca.storageData[STORAGE_ITEMS] as { version: number; dir: string }).version, 2)
    assert.equal(validStore.getSnapshot().items.length, 1)
    assert.equal(validStore.getSnapshot().items[0].id, 'keep0001')
    await validStore.close()

    // 3. Invalid item schema OR interrupted .migration-pending.json without Orca pointer MUST still fail closed!
    const invalidOrca = createMockOrca()
    const invalidStore = createShareStore(invalidOrca.orcaApi as unknown as Parameters<typeof createShareStore>[0], invalidOrphanDir)
    await assert.rejects(
      () => invalidStore.init({ directory: invalidOrphanDir, maxStorageBytes: 0, maxStagingBytes: 64 * 1024 * 1024, expireHours: 0 }),
      (err: unknown) => err instanceof StoreError && err.code === 'indexCorrupt'
    )
    await invalidStore.close()

    const migOrca = createMockOrca()
    const migStore = createShareStore(migOrca.orcaApi as unknown as Parameters<typeof createShareStore>[0], migratingOrphanDir)
    await assert.rejects(
      () => migStore.init({ directory: migratingOrphanDir, maxStorageBytes: 0, maxStagingBytes: 64 * 1024 * 1024, expireHours: 0 }),
      (err: unknown) => err instanceof StoreError && err.code === 'indexCorrupt'
    )
    await migStore.close()
  } finally {
    await deactivate()
    setWorkerRuntimeOverrides(null)
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('small files (.md, .html, .txt) share with full rendering/passthrough/download and CRLF/LF dedup, and 64 MiB huge file streams byte-exact', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-e2e-files-'))
  const shareDir = path.join(root, 'store')
  const docsDir = path.join(root, 'docs')
  await fs.mkdir(docsDir, { recursive: true })
  const mock = createMockOrca({ maxStorageMb: 96, maxStagingMb: 128 })

  try {
    await startWorker(mock, { shareDirectory: shareDir, runOrcaJson: async () => null })

    // Small Markdown + CRLF duplicate
    const mdLf = path.join(docsDir, 'notes-lf.md')
    const mdCrlf = path.join(docsDir, 'notes-crlf.md')
    await fs.writeFile(mdLf, '# Small Notes\n\nHello **SharePod**!\n', 'utf8')
    await fs.writeFile(mdCrlf, '# Small Notes\r\n\r\nHello **SharePod**!\r\n', 'utf8')

    const mdOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-sm-md', filePath: mdLf, hostId: 'local' })) as OperationSnapshot
    )
    assert.equal(mdOp.phase, 'completed', mdOp.error)
    const mdItem = mdOp.result!.item!
    const localBase = `http://127.0.0.1:${new URL(mdItem.url).port}`

    const mdPage = await fetch(`${localBase}/s/${encodeURIComponent(mdItem.group)}/${encodeURIComponent(mdItem.filename)}`)
    assert.equal(mdPage.status, 200)
    const mdHtml = await mdPage.text()
    assert.ok(mdHtml.includes('Small Notes'))
    assert.ok(mdHtml.includes('<strong>SharePod</strong>'))

    const mdDup = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-sm-md-crlf', filePath: mdCrlf, hostId: 'local' })) as OperationSnapshot
    )
    assert.equal(mdDup.phase, 'completed')
    assert.equal(mdDup.result?.deduplicated, true)
    assert.equal(mdDup.result?.item?.id, mdItem.id)

    // Small standalone HTML passthrough
    const htmlFile = path.join(docsDir, 'demo.html')
    const htmlBody = '<!doctype html><html><body><h1>Demo HTML Page</h1></body></html>'
    await fs.writeFile(htmlFile, htmlBody, 'utf8')
    const htmlOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-sm-html', filePath: htmlFile, hostId: 'local' })) as OperationSnapshot
    )
    assert.equal(htmlOp.phase, 'completed')
    const htmlItem = htmlOp.result!.item!
    const htmlRes = await fetch(`${localBase}/s/${encodeURIComponent(htmlItem.group)}/${encodeURIComponent(htmlItem.filename)}`)
    assert.equal(await htmlRes.text(), htmlBody)

    // Small plain text (.txt) with HTML escaping & attachment download
    const txtFile = path.join(docsDir, 'log.txt')
    await fs.writeFile(txtFile, 'line1 <script>alert(1)</script>\nline2 & ok\n', 'utf8')
    const txtOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-sm-txt', filePath: txtFile, hostId: 'local' })) as OperationSnapshot
    )
    assert.equal(txtOp.phase, 'completed')
    const txtItem = txtOp.result!.item!
    const txtPage = await (await fetch(`${localBase}/s/${encodeURIComponent(txtItem.group)}/${encodeURIComponent(txtItem.filename)}`)).text()
    assert.equal(txtPage.includes('<script>alert(1)</script>'), false)
    assert.ok(txtPage.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    const txtDl = await fetch(`${localBase}/download/${encodeURIComponent(txtItem.group)}/${encodeURIComponent(txtItem.filename)}`)
    assert.ok(String(txtDl.headers.get('content-disposition')).includes('attachment;'))
    assert.equal(await txtDl.text(), 'line1 <script>alert(1)</script>\nline2 & ok\n')

    // Huge 64 MiB streaming file with byte-exact SHA-256 verification
    const hugeFile = path.join(docsDir, 'huge-64mb.txt')
    const oneMb = Buffer.from(('0123456789abcdef'.repeat(64) + '\n').repeat(1024), 'utf8').subarray(0, 1024 * 1024)
    const fh = await fs.open(hugeFile, 'w')
    try {
      for (let i = 0; i < 64; i++) {
        await fh.write(oneMb)
      }
    } finally {
      await fh.close()
    }
    const expectedSize = (await fs.stat(hugeFile)).size
    const expectedSha = await sha256File(hugeFile)

    const hugeOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-huge-64', filePath: hugeFile, hostId: 'local' })) as OperationSnapshot
    )
    assert.equal(hugeOp.phase, 'completed', hugeOp.error)
    const hugeItem = hugeOp.result!.item!
    assert.equal(hugeItem.size, expectedSize)

    // Large Document Shell on /s/ (< 4 KiB, no parent links)
    const shellRes = await fetch(`${localBase}/s/${encodeURIComponent(hugeItem.group)}/${encodeURIComponent(hugeItem.filename)}`)
    const shellHtml = await shellRes.text()
    assert.ok(Buffer.byteLength(shellHtml, 'utf8') < 4096)
    assert.equal(shellHtml.includes('href="/"'), false)

    // HEAD /raw/ matches exact Content-Length
    const headRes = await fetch(`${localBase}/raw/${encodeURIComponent(hugeItem.group)}/${encodeURIComponent(hugeItem.filename)}`, { method: 'HEAD' })
    assert.equal(Number(headRes.headers.get('content-length')), expectedSize)

    // /preview/ capped at 64 KiB nosniff
    const prevRes = await fetch(`${localBase}/preview/${encodeURIComponent(hugeItem.group)}/${encodeURIComponent(hugeItem.filename)}`)
    assert.equal(prevRes.headers.get('x-content-type-options'), 'nosniff')
    const prevBuf = Buffer.from(await prevRes.arrayBuffer())
    assert.ok(prevBuf.length > 0 && prevBuf.length <= 64 * 1024)

    // Streamed /download/ matches exact 64 MiB SHA-256
    const dlRes = await fetch(`${localBase}/download/${encodeURIComponent(hugeItem.group)}/${encodeURIComponent(hugeItem.filename)}`)
    assert.equal(dlRes.status, 200)
    const dlHash = crypto.createHash('sha256')
    let dlBytes = 0
    for await (const chunk of dlRes.body as unknown as AsyncIterable<Uint8Array>) {
      dlHash.update(chunk)
      dlBytes += chunk.byteLength
    }
    assert.equal(dlBytes, expectedSize)
    assert.equal(dlHash.digest('hex'), expectedSha)

    // Oversized (> maxStorageMb=96) rejected cleanly without evicting existing shares!
    await mock.orcaApi.settings.set('maxStorageMb', 1)
    const overFile = path.join(docsDir, 'over-quota.txt')
    await fs.writeFile(overFile, 'Z'.repeat(1500 * 1024), 'utf8')
    const beforeArchive = ((await mock.call('share.list', { limit: 20 })) as PageResult<ShareRecord>).total
    const overOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-over-quota', filePath: overFile, hostId: 'local' })) as OperationSnapshot
    )
    assert.equal(overOp.phase, 'failed')
    assert.equal(((await mock.call('share.list', { limit: 20 })) as PageResult<ShareRecord>).total, beforeArchive)
  } finally {
    await deactivate()
    setWorkerRuntimeOverrides(null)
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('4-tier session sharing: GUI Antigravity, CLI Antigravity, official agent read, fallback, and zero-turn fallback valid turns.json', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-e2e-sessions-'))
  const shareDir = path.join(root, 'store')
  const appDataDir = path.join(root, 'orca-appdata')
  const cliBrainDir = path.join(root, 'agy-cli-brain')
  const guiPaneSuffix = 'aabbccddeeff00112233445566778899'
  const guiZeroSuffix = '11223344556677889900aabbccddeeff'
  const guiLogDir = path.join(appDataDir, 'agy-sessions', guiPaneSuffix, 'brain', 'conv-1', '.system_generated', 'logs')
  const guiZeroDir = path.join(appDataDir, 'agy-sessions', guiZeroSuffix, 'brain', 'conv-0', '.system_generated', 'logs')
  const cliLogDir = path.join(cliBrainDir, 'cli-conv-1', '.system_generated', 'logs')
  await fs.mkdir(guiLogDir, { recursive: true })
  await fs.mkdir(guiZeroDir, { recursive: true })
  await fs.mkdir(cliLogDir, { recursive: true })

  await fs.writeFile(
    path.join(guiLogDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Explain streaming SHA-256</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Use Hash.copy() for constant-space normalization.' })
    ].join('\n') + '\n',
    'utf8'
  )
  await fs.writeFile(
    path.join(guiZeroDir, 'transcript_full.jsonl'),
    JSON.stringify({ type: 'SYSTEM_NOTE', content: 'ignored non-turn event' }) + '\n',
    'utf8'
  )
  await fs.writeFile(
    path.join(cliLogDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>CLI question</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Unique terminal CLI anchor reply text for matching.' })
    ].join('\n') + '\n',
    'utf8'
  )

  const mock = createMockOrca()
  try {
    await startWorker(mock, {
      shareDirectory: shareDir,
      agyAppDataDirs: [appDataDir],
      agyCliBrainDirs: [cliBrainDir],
      runOrcaJson: async (args) => {
        if (args[0] === 'host' && args[1] === 'list') return { ok: true, result: { hosts: [] } }
        if (args[0] === 'environment' && args[1] === 'list') return { ok: true, result: { environments: [] } }
        if (args[0] === 'worktree' && args[1] === 'ps') return { ok: true, result: { worktrees: [] } }
        if (args[0] === 'agent' && args[1] === 'list') return { ok: true, result: { agents: [] } }
        if (args[0] === 'agent' && args[1] === 'show') {
          const sid = args[2]
          if (sid === 'sess-gui') {
            return { ok: true, result: { places: [{ agent: 'antigravity', title: 'GUI Chat', hostId: 'local', paneKey: `tab:${guiPaneSuffix}` }] } }
          }
          if (sid === 'sess-cli') {
            return { ok: true, result: { places: [{ agent: 'antigravity', title: 'CLI Chat', hostId: 'local', lastAssistantMessage: 'Unique terminal CLI anchor reply text for matching.' }] } }
          }
          if (sid === 'sess-codex') {
            return { ok: true, result: { places: [{ agent: 'codex', title: 'Codex Review', hostId: 'local' }] } }
          }
          if (sid === 'sess-fallback') {
            return { ok: true, result: { places: [{ agent: 'codex', title: 'Fallback Only', hostId: 'local', lastAssistantMessage: 'Final fallback assistant summary.' }] } }
          }
          if (sid === 'sess-zero-turn') {
            return { ok: true, result: { places: [{ agent: 'antigravity', title: 'Zero Turn Fallback', hostId: 'local', paneKey: `tab:${guiZeroSuffix}`, lastAssistantMessage: 'Recovered after zero turns.' }] } }
          }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          if (args[2] === 'sess-codex') {
            return {
              ok: true,
              result: {
                agent: 'codex',
                entries: [
                  { kind: 'message', role: 'user', text: 'Check this diff' },
                  { kind: 'message', role: 'assistant', text: 'Looks solid with one tip.' }
                ]
              }
            }
          }
          return { ok: false }
        }
        return null
      }
    })

    // Tier 1: GUI Antigravity
    const t1 = await waitForOp(mock.call, (await mock.call('share.start', { kind: 'chat', clientRequestId: 'cr-t1', sessionId: 'sess-gui' })) as OperationSnapshot)
    assert.equal(t1.phase, 'completed', t1.error)
    const t1Item = t1.result!.item!
    const localBase = `http://127.0.0.1:${new URL(t1Item.url).port}`
    assert.equal(t1Item.chatMeta?.messageCount, 2)
    assert.ok((await (await fetch(`${localBase}/raw/${t1Item.group}/${t1Item.filename}`)).text()).includes('Hash.copy()'))

    // Tier 2: CLI Antigravity matched via anchor
    const t2 = await waitForOp(mock.call, (await mock.call('share.start', { kind: 'chat', clientRequestId: 'cr-t2', sessionId: 'sess-cli' })) as OperationSnapshot)
    assert.equal(t2.phase, 'completed', t2.error)
    assert.ok((await (await fetch(`${localBase}/raw/${t2.result!.item!.group}/${t2.result!.item!.filename}`)).text()).includes('CLI question'))

    // Tier 3: Official `orca agent read`
    const t3 = await waitForOp(mock.call, (await mock.call('share.start', { kind: 'chat', clientRequestId: 'cr-t3', sessionId: 'sess-codex' })) as OperationSnapshot)
    assert.equal(t3.phase, 'completed', t3.error)
    assert.ok((await (await fetch(`${localBase}/s/${t3.result!.item!.group}/${t3.result!.item!.filename}`)).text()).includes('Looks solid with one tip.'))

    // Tier 4: Graceful fallback to lastAssistantMessage
    const t4 = await waitForOp(mock.call, (await mock.call('share.start', { kind: 'chat', clientRequestId: 'cr-t4', sessionId: 'sess-fallback' })) as OperationSnapshot)
    assert.equal(t4.phase, 'completed', t4.error)
    assert.ok((await (await fetch(`${localBase}/s/${t4.result!.item!.group}/${t4.result!.item!.filename}`)).text()).includes('Final fallback assistant summary.'))

    // P1-8 regression: Tier-1 zero-turn transcript falling back to Tier-4 renders valid chat HTML (NOT Large Document Shell!)
    const tZero = await waitForOp(mock.call, (await mock.call('share.start', { kind: 'chat', clientRequestId: 'cr-t0', sessionId: 'sess-zero-turn' })) as OperationSnapshot)
    assert.equal(tZero.phase, 'completed', tZero.error)
    const zeroHtml = await (await fetch(`${localBase}/s/${tZero.result!.item!.group}/${tZero.result!.item!.filename}`)).text()
    assert.ok(zeroHtml.includes('Recovered after zero turns.'))
  } finally {
    await deactivate()
    setWorkerRuntimeOverrides(null)
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('cross-host & bot sharing: paired remote isolation, SSH file share, Bot labels/tags propagation, Bots filter, and explicit local file routing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-e2e-xhost-bot-'))
  const shareDir = path.join(root, 'store')
  const localBotDir = path.join(root, 'local-bot-home')
  const localDecoyFile = path.join(root, 'local-override.md')
  const appDataDir = path.join(root, 'orca-appdata')
  const decoyPaneSuffix = 'fedcba9876543210fedcba9876543210'
  const decoyLogDir = path.join(appDataDir, 'agy-sessions', decoyPaneSuffix, 'brain', 'decoy', '.system_generated', 'logs')
  await fs.mkdir(localBotDir, { recursive: true })
  await fs.mkdir(decoyLogDir, { recursive: true })
  await fs.writeFile(path.join(localBotDir, 'bot-guide.md'), '# Bot Guide\nHello from Bot doc.\n', 'utf8')
  await fs.writeFile(localDecoyFile, '# Local Host File\nExplicitly chosen from this machine.\n', 'utf8')
  await fs.writeFile(
    path.join(decoyLogDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>DECOY LOCAL SECRET</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'SHOULD NEVER BE READ FOR REMOTE SESSION' })
    ].join('\n') + '\n',
    'utf8'
  )

  const seenOrcaCalls: Array<{ args: string[]; env?: string }> = []
  const seenSshCalls: Array<{ target: string; cmd: string }> = []
  const mock = createMockOrca()
  mock.setWorkspaceState(
    { workspaceId: 'ssh-ws-1', displayName: 'remote-ssh-app', terminals: [] },
    [
      { id: 'ssh-ws-1', name: 'remote-ssh-app', path: '/srv/app', hostId: 'ssh:devbox', isActive: true },
      { id: 'folder:local-bot-1', name: 'Ops Helper', path: localBotDir, hostId: 'local', isBot: true }
    ]
  )

  try {
    await startWorker(mock, {
      shareDirectory: shareDir,
      agyAppDataDirs: [appDataDir],
      runSshCommand: async (target, cmd) => {
        seenSshCalls.push({ target, cmd })
        if (cmd.includes('find ')) {
          return { ok: true, code: 0, stdout: '1700000000\t/srv/app/README.md\n', stderr: '' }
        }
        return { ok: true, code: 0, stdout: '# Remote SSH Doc\nStreamed from devbox.\n', stderr: '' }
      },
      runOrcaJson: async (args, opts) => {
        seenOrcaCalls.push({ args, env: opts?.environmentId })
        if (args[0] === 'host' && args[1] === 'list') {
          return { ok: true, result: { hosts: [{ id: 'ssh:devbox', kind: 'ssh', name: 'devbox', connected: true }] } }
        }
        if (args[0] === 'environment' && args[1] === 'list') {
          return { ok: true, result: { environments: [{ id: 'env-build', name: 'BuildBox', connected: true }] } }
        }
        if (args[0] === 'worktree' && args[1] === 'ps' && opts?.environmentId === 'local') {
          return {
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'folder:local-bot-1',
                  repo: 'Bots',
                  bot: 'Ops Helper',
                  botHome: true,
                  displayName: 'Ops Helper',
                  path: localBotDir,
                  hostId: 'local'
                }
              ]
            }
          }
        }
        if (args[0] === 'worktree' && args[1] === 'ps' && opts?.environmentId === 'env-build') {
          return {
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'folder:remote-bot-1',
                  repo: 'Bots',
                  bot: 'Build Assistant',
                  botHome: true,
                  displayName: 'Build Assistant',
                  path: '/srv/bots/build-assistant',
                  hostId: 'local'
                }
              ]
            }
          }
        }
        if (args[0] === 'agent' && args[1] === 'list' && opts?.environmentId === 'local') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'local-bot-sess',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'done',
                  worktreeId: 'folder:local-bot-1',
                  workspace: 'Ops Helper',
                  title: 'Weekly Triage',
                  hostId: 'local',
                  updatedAt: 2000
                }
              ]
            }
          }
        }
        if (args[0] === 'agent' && args[1] === 'list' && opts?.environmentId === 'env-build') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'remote-bot-sess',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'done',
                  worktreeId: 'folder:remote-bot-1',
                  workspace: 'Build Assistant',
                  paneKey: `tab:${decoyPaneSuffix}`,
                  title: 'Nightly Pipeline',
                  hostId: 'local',
                  updatedAt: 3000
                }
              ]
            }
          }
        }
        if (args[0] === 'terminal' && args[1] === 'list' && opts?.environmentId === 'env-build') {
          return { ok: true, result: { terminals: [{ handle: 'term-remote-1', title: 'remote-build', worktreePath: '/srv/build' }] } }
        }
        if (args[0] === 'agent' && args[1] === 'show' && args[2] === 'remote-bot-sess' && opts?.environmentId === 'env-build') {
          return { ok: true, result: { places: [{ agent: 'antigravity', title: 'Nightly Pipeline', hostId: 'local', paneKey: `tab:${decoyPaneSuffix}` }] } }
        }
        if (args[0] === 'agent' && args[1] === 'read' && args[2] === 'remote-bot-sess' && opts?.environmentId === 'env-build') {
          return {
            ok: true,
            result: {
              agent: 'antigravity',
              entries: [
                { kind: 'message', role: 'user', text: 'Check build status' },
                { kind: 'message', role: 'assistant', text: 'Remote BuildBox pipeline is green.' }
              ]
            }
          }
        }
        if (args[0] === 'agent' && args[1] === 'show' && args[2] === 'local-bot-sess' && opts?.environmentId === 'local') {
          return { ok: true, result: { places: [{ agent: 'antigravity', title: 'Weekly Triage', hostId: 'local' }] } }
        }
        if (args[0] === 'agent' && args[1] === 'read' && args[2] === 'local-bot-sess' && opts?.environmentId === 'local') {
          return {
            ok: true,
            result: {
              agent: 'antigravity',
              entries: [
                { kind: 'message', role: 'user', text: 'Summarize tasks' },
                { kind: 'message', role: 'assistant', text: 'Bot summary ready.' }
              ]
            }
          }
        }
        if (args[0] === 'terminal' && args[1] === 'read' && opts?.environmentId === 'env-build') {
          return { ok: false }
        }
        return null
      }
    })

    // 1. Summary counts BOTH local and paired remote Bot sessions
    const summary = (await mock.call('share.summary', { forceRefresh: true })) as ShareSummary
    assert.equal(summary.counts.bots, 2)
    assert.equal(summary.activeHost?.kind, 'ssh')
    assert.ok(summary.hosts.some((h) => h.hostId === 'runtime:env-build'))

    // 2. source.chats scope='bots' identifies Bots via worktree ps join (even though agent list has NO bot field!)
    const botChats = (await mock.call('source.chats', { scope: 'bots' })) as PageResult<ChatSessionItem>
    assert.equal(botChats.items.length, 2)
    const localBotChat = botChats.items.find((c) => c.sessionId === 'local-bot-sess')!
    const remoteBotChat = botChats.items.find((c) => c.sessionId === 'remote-bot-sess')!
    assert.equal(localBotChat.isBot, true)
    assert.equal(localBotChat.botName, 'Ops Helper')
    assert.equal(remoteBotChat.isBot, true)
    assert.equal(remoteBotChat.botName, 'Build Assistant')
    assert.equal(remoteBotChat.environmentId, 'env-build')

    // Search by "机器人" and "bot" matches Ops Helper even though its name has neither word
    const zhBotSearch = (await mock.call('source.chats', { query: '机器人' })) as PageResult<ChatSessionItem>
    assert.equal(zhBotSearch.items.length, 2)
    const botDocs = (await mock.call('source.files', { query: '机器人' })) as PageResult<RecentFileItem>
    assert.equal(botDocs.items.length, 1)
    assert.equal(botDocs.items[0].isBot, true)
    assert.equal(botDocs.items[0].botName, 'Ops Helper')

    // 3. Sharing paired remote antigravity chat NEVER reads decoy local transcript!
    const remOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', {
        kind: 'chat',
        clientRequestId: 'cr-rem-bot',
        sessionId: remoteBotChat.sessionId,
        environmentId: 'env-build',
        hostId: remoteBotChat.hostId,
        hostName: remoteBotChat.hostName,
        paneKey: remoteBotChat.paneKey,
        isBot: remoteBotChat.isBot,
        botName: remoteBotChat.botName
      })) as OperationSnapshot
    )
    assert.equal(remOp.phase, 'completed', remOp.error)
    const remItem = remOp.result!.item!
    const localBase = `http://127.0.0.1:${new URL(remItem.url).port}`
    assert.equal(remItem.chatMeta?.isBot, true)
    assert.equal(remItem.chatMeta?.botName, 'Build Assistant')
    assert.equal(remItem.chatMeta?.hostName, 'BuildBox')
    const remRaw = await (await fetch(`${localBase}/raw/${remItem.group}/${remItem.filename}`)).text()
    assert.ok(remRaw.includes('Remote BuildBox pipeline is green.'))
    assert.equal(remRaw.includes('DECOY LOCAL SECRET'), false)

    // 4. Sharing local Bot session & Bot doc both work and preserve Bot metadata
    const locBotOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'chat', clientRequestId: 'cr-loc-bot', sessionId: 'local-bot-sess' })) as OperationSnapshot
    )
    assert.equal(locBotOp.phase, 'completed', locBotOp.error)
    assert.equal(locBotOp.result!.item!.chatMeta?.isBot, true)
    assert.equal(locBotOp.result!.item!.chatMeta?.botName, 'Ops Helper')

    const botDocOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-bot-doc', filePath: botDocs.items[0].absPath, hostId: 'local' })) as OperationSnapshot
    )
    assert.equal(botDocOp.phase, 'completed', botDocOp.error)
    assert.ok((await (await fetch(`${localBase}/raw/${botDocOp.result!.item!.group}/${botDocOp.result!.item!.filename}`)).text()).includes('Hello from Bot doc.'))

    // 5. Paired remote terminal failure MUST NOT fall back to local terminal.read!
    const remTermOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'terminal', clientRequestId: 'cr-rem-term', terminalId: 'term-remote-1', environmentId: 'env-build' })) as OperationSnapshot
    )
    assert.equal(remTermOp.phase, 'failed')
    assert.equal(mock.terminalReadCalls.length, 0)

    // 6. Paired remote file path returns remoteDocUseEditor
    const remFileOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-rem-file', filePath: '/srv/build/doc.md', hostId: 'runtime:env-build' })) as OperationSnapshot
    )
    assert.equal(remFileOp.phase, 'failed')
    assert.ok(String(remFileOp.result?.error || '').includes('SharePod'))

    // 7. SSH host file share streams via SSH; explicit hostId:'local' stays local even when active workspace is SSH!
    const sshOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-ssh-file', filePath: '/srv/app/README.md', hostId: 'ssh:devbox' })) as OperationSnapshot
    )
    assert.equal(sshOp.phase, 'completed', sshOp.error)
    assert.ok(seenSshCalls.some((c) => c.target === 'devbox' && c.cmd.includes('/srv/app/README.md')))

    const localExplicitOp = await waitForOp(
      mock.call,
      (await mock.call('share.start', { kind: 'file', clientRequestId: 'cr-loc-explicit', filePath: localDecoyFile, hostId: 'local' })) as OperationSnapshot
    )
    assert.equal(localExplicitOp.phase, 'completed', localExplicitOp.error)
    assert.ok((await (await fetch(`${localBase}/raw/${localExplicitOp.result!.item!.group}/${localExplicitOp.result!.item!.filename}`)).text()).includes('Explicitly chosen from this machine.'))
    assert.ok(seenOrcaCalls.some((c) => c.args[0] === 'agent' && c.env === 'env-build'))
  } finally {
    await deactivate()
    setWorkerRuntimeOverrides(null)
    await fs.rm(root, { recursive: true, force: true })
  }
})
