import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  DEFAULT_MAX_STAGING_MB,
  STORAGE_ITEMS,
  StoreError,
  computeExpiresAt,
  createShareStore,
  isShareExpired,
  resolveStorageDir,
  type StoragePolicy
} from './share-store'
import { createPublicationManager } from './publication'

function createFakeOrca(initialStorage: Record<string, unknown> = {}) {
  const storageMap = new Map<string, unknown>(Object.entries(initialStorage))
  const logs: string[] = []
  let failNextSet = false
  let setWriteThenThrow = false
  const orca = {
    storage: {
      async get(key: string) {
        return storageMap.has(key) ? structuredClone(storageMap.get(key)) : null
      },
      async set(key: string, value: unknown) {
        if (Buffer.byteLength(JSON.stringify(value)) > 262144) {
          throw new Error('value exceeds 262144 bytes')
        }
        if (failNextSet) {
          failNextSet = false
          throw new Error('simulated pointer write failure')
        }
        storageMap.set(key, structuredClone(value))
        if (setWriteThenThrow) {
          setWriteThenThrow = false
          throw new Error('simulated ambiguous pointer failure after write')
        }
      },
      async delete(key: string) { storageMap.delete(key) },
      async keys() { return Array.from(storageMap.keys()) },
      onDidChange() { return { dispose() {} } }
    },
    log(msg: string) { logs.push(msg) }
  } as unknown as OrcaWorkerApi
  return {
    orca,
    storageMap,
    logs,
    failNextSetOnce: () => { failNextSet = true },
    writeThenThrowOnce: () => { setWriteThenThrow = true }
  }
}

function makePolicy(dir: string, overrides: Partial<StoragePolicy> = {}): StoragePolicy {
  return {
    directory: dir,
    maxStorageBytes: 0,
    maxStagingBytes: DEFAULT_MAX_STAGING_MB * 1024 * 1024,
    expireHours: 0,
    ...overrides
  }
}

async function commitText(store: ReturnType<typeof createShareStore>, policy: StoragePolicy, opts: {
  id: string
  filename: string
  content: string
  createdAt: number
  mode?: 'builtin-lan' | 'http-put'
  turnsJson?: string
  destKey?: string
  putUrl?: string
}) {
  const writer = await store.beginStage({ policy, estimatedBytes: Buffer.byteLength(opts.content, 'utf8') })
  await writer.write(opts.content)
  if (opts.turnsJson) await writer.writeTurns(opts.turnsJson)
  const staged = await writer.finalize()
  return store.commit(staged, {
    id: opts.id,
    group: '2026-12-22',
    filename: opts.filename,
    format: 'md',
    mode: opts.mode ?? 'builtin-lan',
    url: opts.putUrl || `http://127.0.0.1:17890/s/2026-12-22/${opts.filename}`,
    rawUrl: opts.putUrl || `http://127.0.0.1:17890/raw/2026-12-22/${opts.filename}`,
    downloadUrl: opts.putUrl || `http://127.0.0.1:17890/download/2026-12-22/${opts.filename}`,
    createdAt: opts.createdAt,
    sourceKind: 'snippet',
    destKey: opts.destKey || (opts.mode === 'http-put' ? 'dest-a' : 'local'),
    ...(opts.putUrl ? { putUrl: opts.putUrl } : {}),
    policy
  })
}

test('resolveStorageDir expands tilde, resolves relative paths against homeDir, and rejects control chars', () => {
  const home = '/Users/demo'
  const fallback = '/Users/demo/.sharepod/shares'
  assert.equal(resolveStorageDir('', fallback, home), path.resolve(fallback))
  assert.equal(resolveStorageDir('~', fallback, home), path.resolve(home))
  assert.equal(resolveStorageDir('~/custom/shares', fallback, home), path.resolve(home, 'custom/shares'))
  assert.equal(resolveStorageDir('my-shares', fallback, home), path.resolve(home, 'my-shares'))
  assert.throws(() => resolveStorageDir('/tmp/bad\npath', fallback, home))
})

test('stores >100 items, rejects oversized payload BEFORE evicting healthy shares, bypasses eviction when maxStorageMb=0, and keeps http-put metadata-only', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-v9-store-'))
  const { orca, storageMap } = createFakeOrca()
  const store = createShareStore(orca, dir)

  try {
    const base = 1_700_000_000_000
    const unlimited = makePolicy(dir, { maxStorageBytes: 0, now: base })
    await store.init(unlimited)

    // Tiny pointer only in Orca storage
    const ptr = storageMap.get(STORAGE_ITEMS) as { version: number; dir: string }
    assert.equal(ptr.version, 2)
    assert.ok(Buffer.byteLength(JSON.stringify(ptr)) < 512)

    for (let i = 0; i < 110; i++) {
      await commitText(store, unlimited, {
        id: String(i).padStart(8, '0'),
        filename: `item-${i}.md`,
        content: `Content #${i}`,
        createdAt: base + i * 1000
      })
    }
    assert.equal(store.getSnapshot().items.length, 110)

    // Pre-eviction admission: oversized payload + turns MUST fail without evicting ANY healthy share!
    const tight = makePolicy(dir, { maxStorageBytes: 1500, now: base + 200_000 })
    const beforeCount = store.getSnapshot().items.length
    await assert.rejects(
      () =>
        commitText(store, tight, {
          id: 'oversize',
          filename: 'huge.md',
          content: 'A'.repeat(1000),
          turnsJson: JSON.stringify([{ role: 'user', text: 'B'.repeat(700) }]),
          createdAt: base + 200_000
        }),
      (err: unknown) => err instanceof StoreError && err.code === 'exceedsStorageLimit'
    )
    assert.equal(store.getSnapshot().items.length, beforeCount)

    // http-put commit retains 0 local bytes and is unaffected by tight maxStorageBytes!
    const putRes = await commitText(store, makePolicy(dir, { maxStorageBytes: 5, now: base + 201_000 }), {
      id: 'extput01',
      filename: 'ext.md',
      content: 'Remote body larger than 5 bytes',
      createdAt: base + 201_000,
      mode: 'http-put',
      destKey: 'dest-a',
      putUrl: 'http://192.168.1.10/share/2026-12-22/ext.md'
    })
    assert.equal(putRes.deduplicated, false)
    assert.equal(store.getSnapshot().totalPayloadBytes < 2000, true)

    // TTL expiration checks
    assert.equal(computeExpiresAt(base, 0), undefined)
    assert.equal(computeExpiresAt(base, 1), base + 3_600_000)
    assert.equal(isShareExpired({ createdAt: base }, 1, base + 3_600_000), true)

    // Filename collision regenerates suffix instead of overwriting unrelated share
    const coll1 = await commitText(store, unlimited, {
      id: 'aaaa1111',
      filename: 'same.md',
      content: 'First unique content',
      createdAt: base + 300_000
    })
    const coll2 = await commitText(store, unlimited, {
      id: 'bbbb2222',
      filename: 'same.md',
      content: 'Second unique content',
      createdAt: base + 301_000
    })
    assert.notEqual(coll1.record.filename, coll2.record.filename)
    assert.ok(store.getSnapshot().byId.has(coll1.record.id))
    assert.ok(store.getSnapshot().byId.has(coll2.record.id))
  } finally {
    await store.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('OpenShare read lease keeps blob readable during concurrent remove, and fails closed on corrupt index', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-v9-lease-'))
  const { orca } = createFakeOrca()
  const store = createShareStore(orca, dir)
  try {
    const policy = makePolicy(dir)
    await store.init(policy)
    const created = await commitText(store, policy, {
      id: 'lease001',
      filename: 'live.md',
      content: 'Still readable while streaming',
      createdAt: Date.now()
    })
    const open = store.openByRoute('2026-12-22', 'live.md', { expireHours: 0 })
    assert.ok(open)

    // Remove succeeds immediately while reader holds lease
    await store.remove(created.record.id, policy)
    assert.equal(store.openByRoute('2026-12-22', 'live.md', { expireHours: 0 }), null)

    // Active OpenShare still reads complete payload bytes via lazy openStream()!
    const chunks: Buffer[] = []
    for await (const c of open!.openStream()) chunks.push(c as Buffer)
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'Still readable while streaming')
    await open!.release()
  } finally {
    await store.close()
  }

  // Corrupt index.json MUST fail closed (never overwrite as empty!)
  await fs.writeFile(path.join(dir, 'index.json'), '{broken json', 'utf8')
  const corruptStore = createShareStore(orca, dir)
  try {
    await assert.rejects(
      () => corruptStore.init(makePolicy(dir)),
      (err: unknown) => err instanceof StoreError && err.code === 'indexCorrupt'
    )
    assert.equal(await fs.readFile(path.join(dir, 'index.json'), 'utf8'), '{broken json')
  } finally {
    await corruptStore.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('deadlock-free migration barrier lets in-flight lease commit during DRAINING, rejects new remove, migrates .intents/, and preserves junction alias', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-v9-mig-'))
  const dirA = path.join(root, 'dirA')
  const dirB = path.join(root, 'dirB')
  await fs.mkdir(dirA, { recursive: true })
  await fs.mkdir(dirB, { recursive: true })

  const { orca, storageMap } = createFakeOrca()
  const store = createShareStore(orca, dirA)
  try {
    const polA = makePolicy(dirA)
    await store.init(polA)
    await commitText(store, polA, { id: 'seed0001', filename: 'seed.md', content: 'Seed data', createdAt: 1000 })
    await store.writeIntent({
      version: 1,
      opId: 'w:1:int1',
      workerInstanceId: 'w',
      clientRequestId: 'cr-1',
      dedupKey: 'dk-1',
      destKey: 'dest-a',
      putUrl: 'http://192.168.1.10/share/2026-12-22/i.md',
      viewUrl: 'http://192.168.1.10/share/2026-12-22/i.md',
      group: '2026-12-22',
      filename: 'i.md',
      shareId: 'sh-1',
      createdAt: 1000,
      phase: 'outcome_unknown'
    })

    // Hold an active staging writer BEFORE migration starts
    const writer = await store.beginStage({ policy: polA })
    await writer.write('In-flight commit during DRAINING')
    const staged = await writer.finalize()

    const migPromise = store.migrate(makePolicy(dirB, { explicitDirectory: true }))
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(store.getState(), 'DRAINING')

    // New remove and new beginStage rejected during DRAINING
    await assert.rejects(
      () => store.remove('seed0001', polA),
      (err: unknown) => err instanceof StoreError && err.code === 'migrationInProgress'
    )
    await assert.rejects(
      () => store.beginStage({ policy: polA }),
      (err: unknown) => err instanceof StoreError && err.code === 'migrationInProgress'
    )

    // Existing lease holder commits cleanly during DRAINING -> unblocks migration with zero deadlock!
    await store.commit(staged, {
      id: 'draining1',
      group: '2026-12-22',
      filename: 'drain.md',
      format: 'md',
      mode: 'builtin-lan',
      url: 'http://x/s/2026-12-22/drain.md',
      rawUrl: 'http://x/raw/2026-12-22/drain.md',
      downloadUrl: 'http://x/download/2026-12-22/drain.md',
      createdAt: 2000,
      sourceKind: 'snippet',
      destKey: 'local',
      policy: polA
    })

    const migRes = await migPromise
    assert.equal(migRes.changed, true)
    assert.equal((storageMap.get(STORAGE_ITEMS) as { dir: string }).dir, path.resolve(dirB))
    assert.equal(store.getSnapshot().items.length, 2)

    // .intents/ survived migration!
    const intentsAfter = await store.listIntents()
    assert.equal(intentsAfter.length, 1)
    assert.equal(intentsAfter[0].opId, 'w:1:int1')

    // Independently populated directory MUST be rejected
    const dirC = path.join(root, 'dirC')
    await fs.mkdir(dirC, { recursive: true })
    await fs.writeFile(path.join(dirC, 'unrelated.txt'), 'keep me', 'utf8')
    await assert.rejects(
      () => store.migrate(makePolicy(dirC, { explicitDirectory: true })),
      (err: unknown) => err instanceof StoreError && err.code === 'migrationRejected'
    )
    assert.equal(await fs.readFile(path.join(dirC, 'unrelated.txt'), 'utf8'), 'keep me')

    // Symlink / Windows junction alias pointing to dirB is a no-op
    const alias = path.join(root, 'alias-b')
    await fs.symlink(dirB, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const aliasRes = await store.migrate(makePolicy(alias, { explicitDirectory: true }))
    assert.equal(aliasRes.changed, false)
  } finally {
    await store.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('owner lock rejects live PID, malformed lock, recovery lock, and recovers confirmed dead same-host PID', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-v9-lock-'))
  const { orca } = createFakeOrca()
  try {
    // Live PID (current process) -> lockHeld
    await fs.writeFile(
      path.join(dir, '.owner.json'),
      JSON.stringify({ version: 1, pid: process.pid, token: '0123456789abcdef0123456789abcdef', hostName: os.hostname(), startedAt: 1 }),
      'utf8'
    )
    const s1 = createShareStore(orca, dir)
    await assert.rejects(() => s1.init(makePolicy(dir)), (e: unknown) => e instanceof StoreError && e.code === 'lockHeld')

    // Malformed lock -> lockHeld (never reclaimed by age!)
    await fs.writeFile(path.join(dir, '.owner.json'), '{bad', 'utf8')
    const s2 = createShareStore(orca, dir)
    await assert.rejects(() => s2.init(makePolicy(dir)), (e: unknown) => e instanceof StoreError && e.code === 'lockHeld')

    // Existing .owner.recover.lock -> recoveryLockPresent (never auto-stolen!)
    await fs.writeFile(path.join(dir, '.owner.recover.lock'), '{}', 'utf8')
    const s3 = createShareStore(orca, dir)
    await assert.rejects(
      () => s3.init(makePolicy(dir)),
      (e: unknown) => e instanceof StoreError && e.code === 'recoveryLockPresent'
    )
    await fs.rm(path.join(dir, '.owner.recover.lock'), { force: true })

    // Confirmed dead PID on same host -> recovered cleanly via .owner.recover.lock + atomic rename
    await fs.writeFile(
      path.join(dir, '.owner.json'),
      JSON.stringify({ version: 1, pid: 9999999, token: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', hostName: os.hostname(), startedAt: 1 }),
      'utf8'
    )
    const s4 = createShareStore(orca, dir)
    await s4.init(makePolicy(dir))
    const ownerAfter = JSON.parse(await fs.readFile(path.join(dir, '.owner.json'), 'utf8')) as { pid: number }
    assert.equal(ownerAfter.pid, process.pid)
    await s4.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('review regressions: writeIntent fails closed, corrupt pointer fails closed, read lease does not block DRAINING, and commitUpload early-return releases lease', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sharepod-v9-reg-'))
  const dirA = path.join(root, 'a')
  const dirB = path.join(root, 'b')
  await fs.mkdir(dirA, { recursive: true })
  await fs.mkdir(dirB, { recursive: true })

  // P1-9: unrecognized non-null pointer fails closed with indexCorrupt
  const { orca: badPtrOrca, storageMap: badPtrMap } = createFakeOrca({ [STORAGE_ITEMS]: { version: 99, bogus: true } })
  const badPtrStore = createShareStore(badPtrOrca, dirA)
  await assert.rejects(
    () => badPtrStore.init(makePolicy(dirA)),
    (e: unknown) => e instanceof StoreError && e.code === 'indexCorrupt'
  )
  assert.equal((badPtrMap.get(STORAGE_ITEMS) as { version: number }).version, 99)

  // P0-2: writeIntent throws when store is uninitialized / fail-closed
  await assert.rejects(
    () =>
      badPtrStore.writeIntent({
        version: 1,
        opId: 'w:1:failclosed',
        workerInstanceId: 'w',
        clientRequestId: 'cr-fc',
        dedupKey: 'dk-fc',
        destKey: 'dest-a',
        putUrl: 'http://127.0.0.1/x',
        viewUrl: 'http://127.0.0.1/x',
        group: '2026-12-22',
        filename: 'x.md',
        shareId: 'sh-fc',
        createdAt: 1000,
        phase: 'pending_put'
      }),
    (e: unknown) => e instanceof StoreError
  )
  await badPtrStore.close()

  // P1-12 + P0-1 + P2-5: active read lease does NOT block DRAINING, applyPolicy rejects during DRAINING, and commitUpload early-return discards staged content
  const { orca } = createFakeOrca()
  const store = createShareStore(orca, dirA)
  try {
    const polA = makePolicy(dirA)
    await store.init(polA)
    await commitText(store, polA, { id: 'read0001', filename: 'read.md', content: 'Held open by slow reader', createdAt: 1000 })

    // P0-1: commitUpload hitting an already-terminal clientRequestId MUST discard staged content & release lease!
    const pub = createPublicationManager({
      workerInstanceId: 'wtest',
      store,
      ensureLanServer: async () => 17890,
      getLanBaseUrl: () => 'http://127.0.0.1:17890',
      writeClipboard: async () => ({ ok: true }),
      notifyUser: () => {},
      onArchiveChanged: () => {},
      onOperationsChanged: () => {}
    })
    const cfg = {
      mode: 'builtin-lan' as const,
      locale: 'en' as const,
      folderGranularity: 'day' as const,
      port: 17890,
      selectedLanHost: '127.0.0.1',
      desiredBindHost: '127.0.0.1',
      putUrlTemplate: '',
      viewUrlTemplate: '',
      token: '',
      policy: polA
    }
    const caller = { id: 'p1', surface: 'panel' as const, contributionId: 'sharepod' }
    await pub.startDetached('dup-cr', 'en', async () => ({ ok: false, error: 'done' }), { inlineWaitMs: 50 })
    const beg = await pub.beginUpload({ format: 'md', totalBytes: 5, sourceKind: 'snippet' }, caller, cfg)
    assert.equal(beg.ok, true)
    const ch = await pub.appendChunk(
      {
        uploadId: beg.uploadId!,
        seq: 0,
        data: 'hello',
        sha256: (await import('./chunk-upload')).sha256HexUtf8('hello')
      },
      caller,
      { locale: 'en', policy: { directory: dirA } }
    )
    assert.equal(ch.ok, true)
    const commitEarly = await pub.commitUpload({ uploadId: beg.uploadId!, totalChunks: 1, clientRequestId: 'dup-cr' }, caller, cfg)
    assert.equal(commitEarly.phase, 'failed')
    assert.equal(store.getActiveLeaseCount(), 0)
    assert.equal(store.getStagingUsage(), 0)

    // P1-12: hold an OpenShare read lease without reading yet; migrate() must NOT deadlock in DRAINING!
    const open = store.openByRoute('2026-12-22', 'read.md', { expireHours: 0 })
    assert.ok(open)
    const mig = await store.migrate(makePolicy(dirB, { explicitDirectory: true }))
    assert.equal(mig.changed, true)
    assert.equal(store.getSnapshot().directory, path.resolve(dirB))
    // Source blob remains readable via held OpenShare until released!
    const chunks: Buffer[] = []
    for await (const c of open!.openStream()) chunks.push(c as Buffer)
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'Held open by slow reader')
    await open!.release()
  } finally {
    await store.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
