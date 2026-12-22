// Universal detached publication orchestrator, pre-PUT reservation & durable intent manager,
// and serialized, caller-bound, replay-safe upload sessions for SharePod v0.9.
import crypto from 'node:crypto'
import type { PanelCaller } from 'orca/worker'
import { fillTemplate, sanitizeUrlNoUserinfo, streamingHttpPut, templateHasUniquePlaceholder } from './http-put'
import { t, type UiLocale } from './i18n'
import type {
  OperationPhase,
  OperationSnapshot,
  ShareFormat,
  ShareMode,
  ShareRecord,
  ShareResult,
  ShareUploadBeginInput,
  ShareUploadBeginOutput,
  ShareUploadChunkInput,
  ShareUploadChunkOutput,
  ShareUploadCommitInput,
  UnresolvedPublication
} from './protocol'
import {
  dedupKeyFor,
  isShareExpired,
  LEGACY_UNKNOWN_DEST_KEY,
  StoreError,
  type DurableIntentRecord,
  type ShareStore,
  type StagedContent,
  type StagedWriter,
  type StoragePolicy
} from './share-store'
import { buildFilename, safeSegment } from './sources'

export const MAX_ACTIVE_OPS = 32
export const MAX_TERMINAL_RECEIPTS = 64
export const TERMINAL_RECEIPT_TTL_MS = 5 * 60_000
export const MAX_CONCURRENT_UPLOADS = 2
export const UPLOAD_SESSION_TTL_MS = 5 * 60_000
export const FAST_INLINE_WAIT_MS = 100

const UPLOAD_ID_RE = /^[0-9a-f]{32}$/

export interface FrozenPublishConfig {
  mode: ShareMode
  locale: UiLocale
  folderGranularity: 'day' | 'hour'
  port: number
  selectedLanHost: string
  desiredBindHost: string
  putUrlTemplate: string
  viewUrlTemplate: string
  token: string
  policy: StoragePolicy
}

export interface PublishMeta {
  group?: string
  filename?: string
  format: ShareFormat
  copyUrl?: boolean
  sourceKind: 'snippet' | 'file' | 'terminal' | 'chat'
  truncated?: boolean
  chatMeta?: ShareRecord['chatMeta']
}

interface ActiveOperation {
  operationId: string
  clientRequestId: string
  phase: OperationPhase
  progress?: number
  controller: AbortController
  done: Promise<OperationSnapshot>
  createdAt: number
}

interface TerminalReceipt {
  snapshot: OperationSnapshot
  clientRequestId: string
  finishedAt: number
}

interface InFlightDedupEntry {
  promise: Promise<ShareResult>
  controller: AbortController
  waiters: Set<string>
}

interface UploadSession {
  uploadId: string
  callerKey: string
  state: 'OPEN' | 'SEALED' | 'ABORTING' | 'ABORTED' | 'FAILED'
  writer: StagedWriter | null
  staged: StagedContent | null
  totalBytesDeclared: number
  bytesWritten: number
  nextSeq: number
  lastSeq: number
  lastChunkSha256: string
  lastChunkBytes: number
  createdAt: number
  updatedAt: number
  chain: Promise<void>
  inFlightOpCount: number
  operationId?: string
  meta: {
    group?: string
    filename?: string
    format: ShareFormat
    copyUrl?: boolean
    sourceKind: 'snippet' | 'file'
  }
}

export function formatTimeFolder(granularity: 'day' | 'hour', now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
  return granularity === 'hour' ? `${day}-${p(now.getHours())}` : day
}

export function computeDestKey(putUrlTemplate: string, viewUrlTemplate: string): string {
  const cleanPut = sanitizeUrlNoUserinfo(putUrlTemplate) || putUrlTemplate.trim()
  const cleanView = viewUrlTemplate ? sanitizeUrlNoUserinfo(viewUrlTemplate) || viewUrlTemplate.trim() : ''
  return crypto.createHash('sha256').update(`${cleanPut}\0${cleanView}`).digest('hex').slice(0, 24)
}

function projectLanUrls(record: ShareRecord, baseUrl: string): ShareRecord {
  if (record.mode !== 'builtin-lan' || !baseUrl) return record
  const qg = encodeURIComponent(record.group)
  const qf = encodeURIComponent(record.filename)
  return {
    ...record,
    url: `${baseUrl}/s/${qg}/${qf}`,
    rawUrl: `${baseUrl}/raw/${qg}/${qf}`,
    downloadUrl: `${baseUrl}/download/${qg}/${qf}`
  }
}

function intentToPublic(intent: DurableIntentRecord): UnresolvedPublication {
  return {
    opId: intent.opId,
    clientRequestId: intent.clientRequestId,
    group: intent.group,
    filename: intent.filename,
    putUrl: intent.putUrl,
    viewUrl: intent.viewUrl,
    createdAt: intent.createdAt,
    phase: intent.phase
  }
}

function storeErrorToLocalized(err: StoreError, locale: UiLocale, fallbackDir: string): string {
  switch (err.code) {
    case 'migrationInProgress':
      return t(locale, 'worker.error.migrationInProgress')
    case 'exceedsStorageLimit':
      return t(locale, 'worker.error.exceedsStorageLimit', {
        sizeMb: err.details?.sizeMb ?? '?',
        maxMb: err.details?.maxMb ?? '?'
      })
    case 'stagingLimitExceeded':
      return t(locale, 'worker.error.stagingLimitExceeded', { maxMb: err.details?.maxMb ?? '?' })
    case 'diskSpaceLow':
      return t(locale, 'worker.error.diskSpaceLow', { dir: err.details?.dir ?? fallbackDir })
    case 'lockHeld':
      return t(locale, 'worker.error.lockHeld', { dir: err.details?.dir ?? fallbackDir, pid: err.details?.pid ?? '?' })
    case 'recoveryLockPresent':
      return t(locale, 'worker.error.recoveryLockPresent', { dir: err.details?.dir ?? fallbackDir })
    case 'indexCorrupt':
      return t(locale, 'worker.error.indexCorrupt', { dir: err.details?.dir ?? fallbackDir, error: err.message })
    case 'migrationRejected':
      return t(locale, 'worker.error.migrationRejected', { dir: err.details?.dir ?? fallbackDir, reason: err.message })
    case 'destinationConflict':
      return t(locale, 'worker.error.destinationConflict')
    case 'emptyContent':
      return t(locale, 'worker.error.emptyContent')
    case 'shuttingDown':
      return t(locale, 'worker.error.shuttingDown')
    default:
      return t(locale, 'worker.error.storageFailed', { dir: err.details?.dir ?? fallbackDir, error: err.message })
  }
}

export { storeErrorToLocalized }

export function createPublicationManager(opts: {
  workerInstanceId: string
  store: ShareStore
  ensureLanServer: (port: number, bindHost: string) => Promise<number>
  getLanBaseUrl: (port: number, selectedLanHost: string) => string
  writeClipboard: (text: string, locale: UiLocale, signal?: AbortSignal) => Promise<{ ok: boolean; error?: string }>
  notifyUser: (title: string, body: string) => void
  onArchiveChanged: () => void
  onOperationsChanged: () => void
  now?: () => number
}) {
  const nowFn = opts.now ?? (() => Date.now())
  const rootAbort = new AbortController()
  let opSeq = 0
  let closing = false

  // Active ops: NEVER evicted while non-terminal!
  const activeOps = new Map<string, ActiveOperation>()
  const activeByClientReq = new Map<string, string>()

  // Terminal receipts: bounded cache (5 min TTL, max 64 entries)
  const terminalReceipts = new Map<string, TerminalReceipt>()
  const terminalByClientReq = new Map<string, string>()

  // Durable unresolved external PUT intents (reconciled on startup + updated immediately on runtime ambiguity!)
  const unresolvedById = new Map<string, DurableIntentRecord>()
  const unresolvedByClientReq = new Map<string, DurableIntentRecord>()
  const unresolvedByDedupKey = new Map<string, DurableIntentRecord>()
  const unresolvedByPutUrl = new Map<string, DurableIntentRecord>()

  // In-flight deduplication & PUT destination reservations
  const inFlightByDedupKey = new Map<string, InFlightDedupEntry>()
  const inFlightByDestUrl = new Set<string>()

  // Upload sessions
  const uploadSessions = new Map<string, UploadSession>()
  let openingUploadCount = 0

  function nextOperationId(): string {
    opSeq += 1
    return `${opts.workerInstanceId}:${opSeq}:${crypto.randomBytes(4).toString('hex')}`
  }

  function indexUnresolved(intent: DurableIntentRecord): void {
    unresolvedById.set(intent.opId, intent)
    if (intent.clientRequestId) unresolvedByClientReq.set(intent.clientRequestId, intent)
    if (intent.dedupKey) unresolvedByDedupKey.set(intent.dedupKey, intent)
    if (intent.putUrl) unresolvedByPutUrl.set(intent.putUrl, intent)
  }

  function unindexUnresolved(opId: string): DurableIntentRecord | undefined {
    const existing = unresolvedById.get(opId)
    if (!existing) return undefined
    unresolvedById.delete(opId)
    if (unresolvedByClientReq.get(existing.clientRequestId)?.opId === opId) {
      unresolvedByClientReq.delete(existing.clientRequestId)
    }
    if (unresolvedByDedupKey.get(existing.dedupKey)?.opId === opId) {
      unresolvedByDedupKey.delete(existing.dedupKey)
    }
    if (unresolvedByPutUrl.get(existing.putUrl)?.opId === opId) {
      unresolvedByPutUrl.delete(existing.putUrl)
    }
    return existing
  }

  function pruneTerminalReceipts(): void {
    const cutoff = nowFn() - TERMINAL_RECEIPT_TTL_MS
    for (const [opId, rec] of Array.from(terminalReceipts.entries())) {
      if (rec.finishedAt < cutoff) {
        terminalReceipts.delete(opId)
        if (terminalByClientReq.get(rec.clientRequestId) === opId) {
          terminalByClientReq.delete(rec.clientRequestId)
        }
      }
    }
    while (terminalReceipts.size > MAX_TERMINAL_RECEIPTS) {
      const oldestKey = terminalReceipts.keys().next().value
      if (!oldestKey) break
      const old = terminalReceipts.get(oldestKey)
      terminalReceipts.delete(oldestKey)
      if (old && terminalByClientReq.get(old.clientRequestId) === oldestKey) {
        terminalByClientReq.delete(old.clientRequestId)
      }
    }
  }

  function recordTerminalReceipt(op: ActiveOperation, snapshot: OperationSnapshot): void {
    activeOps.delete(op.operationId)
    if (activeByClientReq.get(op.clientRequestId) === op.operationId) {
      activeByClientReq.delete(op.clientRequestId)
    }
    terminalReceipts.set(op.operationId, {
      snapshot,
      clientRequestId: op.clientRequestId,
      finishedAt: nowFn()
    })
    if (op.clientRequestId) {
      terminalByClientReq.set(op.clientRequestId, op.operationId)
    }
    pruneTerminalReceipts()
    opts.onOperationsChanged()
  }

  async function reconcileStartupIntents(intents: DurableIntentRecord[]): Promise<void> {
    const snap = opts.store.getSnapshot()
    let added = false
    for (const intent of intents) {
      const idRec = snap.byId.get(intent.shareId)
      const dedupRec = intent.dedupKey ? snap.byDedupKey.get(intent.dedupKey) : undefined
      const putRec = intent.putUrl ? snap.byPutUrl.get(intent.putUrl) : undefined
      const committedMatch =
        Boolean(idRec && idRec.mode === 'http-put') ||
        Boolean(dedupRec && putRec && dedupRec.id === putRec.id && dedupRec.mode === 'http-put')
      if (committedMatch) {
        // Crash happened between index.json rename and intent unlink
        await opts.store.deleteIntent(intent.opId)
        continue
      }
      indexUnresolved(intent)
      added = true
    }
    if (added) opts.onOperationsChanged()
  }

  function listUnresolved(): UnresolvedPublication[] {
    return Array.from(unresolvedById.values())
      .sort((a, b) => b.createdAt - a.createdAt || b.opId.localeCompare(a.opId))
      .map(intentToPublic)
  }

  async function resolveIntent(opId: string, locale: UiLocale): Promise<{ ok: boolean; error?: string }> {
    try {
      await opts.store.resolveIntent(opId)
    } catch (err) {
      if (err instanceof StoreError) {
        return { ok: false, error: storeErrorToLocalized(err, locale, opts.store.getSnapshot().directory) }
      }
      return { ok: false, error: String(err) }
    }
    const removed = unindexUnresolved(opId)
    if (removed) {
      // Clear cached outcome_unknown receipt so retrying with the same clientRequestId after dismiss works immediately
      const recId = removed.clientRequestId ? terminalByClientReq.get(removed.clientRequestId) : undefined
      if (recId && (recId === opId || terminalReceipts.get(recId)?.snapshot.phase === 'outcome_unknown')) {
        terminalReceipts.delete(recId)
        terminalByClientReq.delete(removed.clientRequestId)
      }
      const directRec = terminalReceipts.get(opId)
      if (directRec) {
        terminalReceipts.delete(opId)
        if (terminalByClientReq.get(directRec.clientRequestId) === opId) {
          terminalByClientReq.delete(directRec.clientRequestId)
        }
      }
      opts.onOperationsChanged()
    }
    return { ok: true }
  }

  function makeUnresolvedResult(intent: DurableIntentRecord, locale: UiLocale): ShareResult {
    return {
      ok: false,
      outcome: intent.phase === 'remote_committed_local_failed' ? 'remote_committed_local_failed' : 'outcome_unknown',
      remoteUrl: intent.viewUrl || intent.putUrl,
      error: t(locale, 'worker.error.unresolvedExists')
    }
  }

  async function finishSuccessNotification(
    record: ShareRecord,
    deduplicated: boolean,
    copyUrl: boolean | undefined,
    locale: UiLocale,
    signal: AbortSignal
  ): Promise<{ copied: boolean }> {
    let copied = false
    if (copyUrl !== false && !signal.aborted) {
      copied = (await opts.writeClipboard(record.url, locale, signal)).ok
    }
    const key = deduplicated
      ? copied
        ? 'worker.notify.dupCopied'
        : 'worker.notify.dup'
      : copied
        ? 'worker.notify.sharedCopied'
        : 'worker.notify.shared'
    opts.notifyUser(t(locale, key, { group: record.group }), record.url)
    return { copied }
  }

  async function publishStaged(optsPub: {
    opId: string
    clientRequestId: string
    staged: StagedContent
    meta: PublishMeta
    cfg: FrozenPublishConfig
    signal: AbortSignal
    onProgress?: (percent: number) => void
  }): Promise<ShareResult> {
    const { staged, meta, cfg, signal, opId, clientRequestId } = optsPub
    const snap = opts.store.getSnapshot()

    const destKey = cfg.mode === 'http-put' ? computeDestKey(cfg.putUrlTemplate, cfg.viewUrlTemplate) : 'local'
    const fullDedupKey = dedupKeyFor(cfg.mode, meta.format, destKey, staged.contentHash)

    // 1. Check unresolved intents BEFORE doing anything else
    if (cfg.mode === 'http-put') {
      const hitIntent =
        unresolvedByClientReq.get(clientRequestId) || unresolvedByDedupKey.get(fullDedupKey)
      if (hitIntent) {
        await staged.discard()
        return makeUnresolvedResult(hitIntent, cfg.locale)
      }
    }

    // 2. Check committed StoreSnapshot.byDedupKey BEFORE transmitting or writing (ignoring expired shares)!
    if (cfg.mode === 'builtin-lan' || destKey !== LEGACY_UNKNOWN_DEST_KEY) {
      const existing = snap.byDedupKey.get(fullDedupKey)
      if (existing && !isShareExpired(existing, cfg.policy.expireHours, nowFn())) {
        await staged.discard()
        let currentBase = ''
        if (cfg.mode === 'builtin-lan') {
          try {
            const port = await opts.ensureLanServer(cfg.port, cfg.desiredBindHost)
            currentBase = opts.getLanBaseUrl(port, cfg.selectedLanHost)
          } catch (err) {
            return { ok: false, error: t(cfg.locale, 'worker.error.lanStartFailed', { port: cfg.port, error: String(err) }) }
          }
        }
        const pubDup = projectLanUrls(existing, currentBase)
        const { copied } = await finishSuccessNotification(pubDup, true, meta.copyUrl, cfg.locale, signal)
        return { ok: true, item: pubDup, copied, deduplicated: true }
      }
    }

    // 3. Join existing in-flight identical dedup key with independent per-waiter cancellation
    const activeDedup = inFlightByDedupKey.get(fullDedupKey)
    if (activeDedup && !activeDedup.controller.signal.aborted) {
      // Register waiter & abort listener synchronously BEFORE awaiting staged.discard()
      activeDedup.waiters.add(opId)
      const onWaiterAbort = () => {
        activeDedup.waiters.delete(opId)
        if (activeDedup.waiters.size === 0) {
          activeDedup.controller.abort()
        }
      }
      signal.addEventListener('abort', onWaiterAbort, { once: true })
      if (signal.aborted) {
        onWaiterAbort()
        signal.removeEventListener('abort', onWaiterAbort)
        await staged.discard()
        return { ok: false, error: t(cfg.locale, 'worker.error.cancelled') }
      }
      try {
        await staged.discard()
        const res = await activeDedup.promise
        if (signal.aborted) return { ok: false, error: t(cfg.locale, 'worker.error.cancelled') }
        if (res.ok && res.item) {
          const { copied } = await finishSuccessNotification(res.item, true, meta.copyUrl, cfg.locale, signal)
          return { ...res, copied, deduplicated: true }
        }
        return res
      } finally {
        signal.removeEventListener('abort', onWaiterAbort)
        activeDedup.waiters.delete(opId)
      }
    }

    // Branch A: builtin-lan
    if (cfg.mode === 'builtin-lan') {
      const incomingBytes = staged.size + staged.turnsSize
      if (cfg.policy.maxStorageBytes > 0 && incomingBytes > cfg.policy.maxStorageBytes) {
        await staged.discard()
        return {
          ok: false,
          error: t(cfg.locale, 'worker.error.exceedsStorageLimit', {
            sizeMb: (incomingBytes / (1024 * 1024)).toFixed(1),
            maxMb: Math.floor(cfg.policy.maxStorageBytes / (1024 * 1024))
          })
        }
      }

      const workController = new AbortController()
      const entry: InFlightDedupEntry = {
        promise: Promise.resolve({ ok: false }),
        controller: workController,
        waiters: new Set([opId])
      }
      const onLeadAbort = () => {
        entry.waiters.delete(opId)
        if (entry.waiters.size === 0) workController.abort()
      }
      signal.addEventListener('abort', onLeadAbort, { once: true })

      entry.promise = (async (): Promise<ShareResult> => {
        let port: number
        try {
          port = await opts.ensureLanServer(cfg.port, cfg.desiredBindHost)
        } catch (err) {
          await staged.discard()
          return { ok: false, error: t(cfg.locale, 'worker.error.lanStartFailed', { port: cfg.port, error: String(err) }) }
        }
        if (workController.signal.aborted) {
          await staged.discard()
          return { ok: false, error: t(cfg.locale, 'worker.error.cancelled') }
        }
        const defaultFolder = formatTimeFolder(cfg.folderGranularity, new Date(nowFn()))
        const group = safeSegment(meta.group || defaultFolder, defaultFolder)
        const id = crypto.randomBytes(4).toString('hex')
        const filename = buildFilename(meta.filename, meta.format, id, new Date(nowFn()))
        const base = opts.getLanBaseUrl(port, cfg.selectedLanHost)
        const makeUrls = (g: string, f: string) => {
          const qg = encodeURIComponent(g)
          const qf = encodeURIComponent(f)
          return { url: `${base}/s/${qg}/${qf}`, rawUrl: `${base}/raw/${qg}/${qf}`, downloadUrl: `${base}/download/${qg}/${qf}` }
        }
        const urls = makeUrls(group, filename)
        try {
          const committed = await opts.store.commit(staged, {
            id,
            group,
            filename,
            format: meta.format,
            mode: 'builtin-lan',
            url: urls.url,
            rawUrl: urls.rawUrl,
            downloadUrl: urls.downloadUrl,
            createdAt: nowFn(),
            sourceKind: meta.sourceKind,
            destKey: 'local',
            ...(meta.truncated ? { truncated: true } : {}),
            ...(meta.chatMeta ? { chatMeta: meta.chatMeta } : {}),
            buildFilename: (nextId) => buildFilename(meta.filename, meta.format, nextId, new Date(nowFn())),
            buildUrls: makeUrls,
            policy: cfg.policy
          })
          opts.onArchiveChanged()
          const pubItem = projectLanUrls(committed.record, base)
          const { copied } = await finishSuccessNotification(pubItem, committed.deduplicated, meta.copyUrl, cfg.locale, signal)
          return { ok: true, item: pubItem, copied, deduplicated: committed.deduplicated }
        } catch (err) {
          await staged.discard()
          if (err instanceof StoreError) {
            return { ok: false, error: storeErrorToLocalized(err, cfg.locale, cfg.policy.directory) }
          }
          return { ok: false, error: String(err) }
        }
      })()

      inFlightByDedupKey.set(fullDedupKey, entry)
      try {
        const res = await entry.promise
        // Point-of-no-return: once store.commit succeeded, always return ok: true!
        if (signal.aborted && !res.ok) return { ok: false, error: t(cfg.locale, 'worker.error.cancelled') }
        return res
      } finally {
        signal.removeEventListener('abort', onLeadAbort)
        if (inFlightByDedupKey.get(fullDedupKey) === entry) {
          inFlightByDedupKey.delete(fullDedupKey)
        }
      }
    }

    // Branch B: http-put — freeze destination identity, reserve committed + in-flight + unresolved BEFORE sending bytes!
    if (!cfg.putUrlTemplate) {
      await staged.discard()
      return { ok: false, error: t(cfg.locale, 'worker.error.missingPutUrl') }
    }
    const defaultFolder = formatTimeFolder(cfg.folderGranularity, new Date(nowFn()))
    const group = safeSegment(meta.group || defaultFolder, defaultFolder)
    const hasUnique = templateHasUniquePlaceholder(cfg.putUrlTemplate)

    let shareId = ''
    let filename = ''
    let putUrl = ''
    let viewUrl = ''
    let lastCandidatePutUrl = ''
    let allocated = false

    for (let attempt = 0; attempt < 16; attempt++) {
      shareId = crypto.randomBytes(4).toString('hex')
      filename = buildFilename(meta.filename, meta.format, shareId, new Date(nowFn()))
      const vars = { group, filename, id: shareId, hash: staged.contentHash.slice(0, 12) }
      const rawPut = fillTemplate(cfg.putUrlTemplate, vars)
      const sanitizedPut = sanitizeUrlNoUserinfo(rawPut)
      if (!sanitizedPut) {
        await staged.discard()
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadFailed', { error: 'Invalid PUT URL template' }) }
      }
      lastCandidatePutUrl = sanitizedPut
      const rawView = cfg.viewUrlTemplate ? fillTemplate(cfg.viewUrlTemplate, vars) : sanitizedPut
      const sanitizedView = sanitizeUrlNoUserinfo(rawView) || sanitizedPut

      const urlBusy =
        snap.byPutUrl.has(sanitizedPut) ||
        inFlightByDestUrl.has(sanitizedPut) ||
        unresolvedByPutUrl.has(sanitizedPut)
      if (!urlBusy) {
        putUrl = sanitizedPut
        viewUrl = sanitizedView
        allocated = true
        break
      }
      if (!hasUnique) break
    }

    if (!allocated) {
      await staged.discard()
      const existingUnresolved = lastCandidatePutUrl ? unresolvedByPutUrl.get(lastCandidatePutUrl) : undefined
      if (existingUnresolved) return makeUnresolvedResult(existingUnresolved, cfg.locale)
      return { ok: false, error: t(cfg.locale, 'worker.error.destinationConflict') }
    }

    const intent: DurableIntentRecord = {
      version: 1,
      opId,
      workerInstanceId: opts.workerInstanceId,
      clientRequestId,
      dedupKey: fullDedupKey,
      destKey,
      putUrl,
      viewUrl,
      group,
      filename,
      shareId,
      createdAt: nowFn(),
      phase: 'pending_put'
    }

    // Reserve BOTH inFlightByDedupKey and inFlightByDestUrl BEFORE writing intent / opening socket
    const workController = new AbortController()
    const dedupEntry: InFlightDedupEntry = {
      promise: Promise.resolve({ ok: false }),
      controller: workController,
      waiters: new Set([opId])
    }
    const onLeadAbort = () => {
      dedupEntry.waiters.delete(opId)
      if (dedupEntry.waiters.size === 0) workController.abort()
    }
    signal.addEventListener('abort', onLeadAbort, { once: true })

    inFlightByDedupKey.set(fullDedupKey, dedupEntry)
    inFlightByDestUrl.add(putUrl)

    const markUnresolvedBeforeRelease = async (phase: 'outcome_unknown' | 'remote_committed_local_failed', finalViewUrl?: string) => {
      const updated: DurableIntentRecord = {
        ...intent,
        phase,
        ...(finalViewUrl ? { viewUrl: finalViewUrl } : {})
      }
      // Best-effort durable update on disk, AND synchronous insertion into unresolvedIntents BEFORE releasing reservations!
      await opts.store.writeIntent(updated).catch(() => {})
      indexUnresolved(updated)
      opts.onOperationsChanged()
    }

    dedupEntry.promise = (async (): Promise<ShareResult> => {
      try {
        await opts.store.writeIntent(intent)
      } catch (err) {
        await staged.discard()
        return { ok: false, error: t(cfg.locale, 'worker.error.storageFailed', { dir: cfg.policy.directory, error: String(err) }) }
      }

      const putRes = await streamingHttpPut({
        putUrl,
        viewUrlFallback: viewUrl,
        hasExplicitViewTemplate: Boolean(cfg.viewUrlTemplate),
        format: meta.format,
        contentLength: staged.size,
        token: cfg.token || undefined,
        openBody: () => staged.openRead(),
        signal: workController.signal
      })

      if (putRes.kind === 'non_write') {
        await opts.store.deleteIntent(opId)
        await staged.discard()
        if (putRes.redirectLocation) {
          return {
            ok: false,
            error: t(cfg.locale, 'worker.error.redirectRejected', {
              status: putRes.status ?? 307,
              location: putRes.redirectLocation
            })
          }
        }
        if (putRes.status !== undefined) {
          return {
            ok: false,
            error: t(cfg.locale, 'worker.error.serverStatus', { status: putRes.status, body: putRes.body || '' })
          }
        }
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadFailed', { error: putRes.error }) }
      }

      if (putRes.kind === 'outcome_unknown') {
        // Exhaustive default-closed fallback: register unresolvedIntents FIRST, release reservations in finally!
        await markUnresolvedBeforeRelease('outcome_unknown')
        await staged.discard()
        return {
          ok: false,
          outcome: 'outcome_unknown',
          remoteUrl: viewUrl,
          error: t(cfg.locale, 'worker.error.outcomeUnknown', { status: putRes.status ?? 'network' })
        }
      }

      // Confirmed 2xx — metadata-only commit (deletes .intents/<opId>.json right after index.json rename)
      try {
        const committed = await opts.store.commit(staged, {
          id: shareId,
          group,
          filename,
          format: meta.format,
          mode: 'http-put',
          url: putRes.viewUrl,
          rawUrl: putUrl,
          downloadUrl: putRes.downloadUrl,
          createdAt: nowFn(),
          sourceKind: meta.sourceKind,
          destKey,
          putUrl,
          ...(meta.truncated ? { truncated: true } : {}),
          ...(meta.chatMeta ? { chatMeta: meta.chatMeta } : {}),
          intentOpId: opId,
          policy: cfg.policy
        })
        opts.onArchiveChanged()
        const { copied } = await finishSuccessNotification(committed.record, committed.deduplicated, meta.copyUrl, cfg.locale, signal)
        return { ok: true, item: committed.record, copied, deduplicated: committed.deduplicated }
      } catch (err) {
        await markUnresolvedBeforeRelease('remote_committed_local_failed', putRes.viewUrl)
        await staged.discard()
        return {
          ok: false,
          outcome: 'remote_committed_local_failed',
          remoteUrl: putRes.viewUrl,
          error: t(cfg.locale, 'worker.error.remoteCommittedLocalFailed', {
            url: putRes.viewUrl,
            error: err instanceof StoreError ? storeErrorToLocalized(err, cfg.locale, cfg.policy.directory) : String(err)
          })
        }
      }
    })()

    try {
      const res = await dedupEntry.promise
      // Point-of-no-return: once 2xx + store.commit succeeded, always return ok: true!
      return res
    } finally {
      signal.removeEventListener('abort', onLeadAbort)
      // Released ONLY after currentSnapshot was updated (on 2xx commit) OR unresolvedIntents was populated (on ambiguous/commit-fail)
      inFlightByDestUrl.delete(putUrl)
      if (inFlightByDedupKey.get(fullDedupKey) === dedupEntry) {
        inFlightByDedupKey.delete(fullDedupKey)
      }
    }
  }

  function snapshotForActive(op: ActiveOperation): OperationSnapshot {
    return {
      operationId: op.operationId,
      workerInstanceId: opts.workerInstanceId,
      phase: op.phase,
      ...(op.progress !== undefined ? { progress: op.progress } : {})
    }
  }

  async function startDetached(
    clientRequestIdRaw: string,
    locale: UiLocale,
    runner: (ctx: {
      operationId: string
      signal: AbortSignal
      setPhase: (phase: OperationPhase) => void
      setProgress: (percent: number) => void
    }) => Promise<ShareResult>,
    startOpts: { initialPhase?: OperationPhase; inlineWaitMs?: number } = {}
  ): Promise<OperationSnapshot> {
    if (closing) {
      return {
        operationId: nextOperationId(),
        workerInstanceId: opts.workerInstanceId,
        phase: 'failed',
        error: t(locale, 'worker.error.shuttingDown')
      }
    }
    const clientRequestId = (clientRequestIdRaw || '').trim() || crypto.randomUUID()

    // Idempotent duplicate check: active map (un-evicted!) -> terminal receipts -> unresolved intents
    const activeId = activeByClientReq.get(clientRequestId)
    if (activeId && activeOps.has(activeId)) {
      return snapshotForActive(activeOps.get(activeId)!)
    }
    pruneTerminalReceipts()
    const receiptId = terminalByClientReq.get(clientRequestId)
    if (receiptId && terminalReceipts.has(receiptId)) {
      return terminalReceipts.get(receiptId)!.snapshot
    }
    const unresolvedHit = unresolvedByClientReq.get(clientRequestId)
    if (unresolvedHit) {
      return {
        operationId: unresolvedHit.opId,
        workerInstanceId: opts.workerInstanceId,
        phase: 'outcome_unknown',
        outcome: unresolvedHit.phase === 'remote_committed_local_failed' ? 'remote_committed_local_failed' : 'outcome_unknown',
        unresolved: intentToPublic(unresolvedHit),
        result: makeUnresolvedResult(unresolvedHit, locale)
      }
    }

    if (activeOps.size >= MAX_ACTIVE_OPS) {
      return {
        operationId: nextOperationId(),
        workerInstanceId: opts.workerInstanceId,
        phase: 'failed',
        error: t(locale, 'worker.error.tooManyActiveOps')
      }
    }

    const operationId = nextOperationId()
    const controller = new AbortController()
    const onRootAbort = () => controller.abort()
    rootAbort.signal.addEventListener('abort', onRootAbort, { once: true })

    const op: ActiveOperation = {
      operationId,
      clientRequestId,
      phase: startOpts.initialPhase ?? 'running',
      controller,
      done: Promise.resolve({ operationId, workerInstanceId: opts.workerInstanceId, phase: 'running' }),
      createdAt: nowFn()
    }
    activeOps.set(operationId, op)
    activeByClientReq.set(clientRequestId, operationId)
    opts.onOperationsChanged()

    op.done = (async (): Promise<OperationSnapshot> => {
      try {
        const res = await runner({
          operationId,
          signal: controller.signal,
          setPhase: (phase) => {
            op.phase = phase
          },
          setProgress: (percent) => {
            op.progress = Math.max(0, Math.min(99, Math.round(percent)))
          }
        })
        let finalPhase: OperationPhase = 'completed'
        if (controller.signal.aborted && !res.ok && res.outcome !== 'outcome_unknown' && res.outcome !== 'remote_committed_local_failed') {
          finalPhase = 'cancelled'
        } else if (res.outcome === 'outcome_unknown' || res.outcome === 'remote_committed_local_failed') {
          finalPhase = 'outcome_unknown'
        } else if (!res.ok) {
          finalPhase = 'failed'
        }
        const snap: OperationSnapshot = {
          operationId,
          workerInstanceId: opts.workerInstanceId,
          phase: finalPhase,
          result: res,
          ...(res.error ? { error: res.error } : {}),
          ...(res.outcome === 'outcome_unknown' || res.outcome === 'remote_committed_local_failed'
            ? { outcome: res.outcome }
            : {}),
          ...(unresolvedById.has(operationId) ? { unresolved: intentToPublic(unresolvedById.get(operationId)!) } : {})
        }
        recordTerminalReceipt(op, snap)
        return snap
      } catch (err) {
        const isAbort = controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')
        const snap: OperationSnapshot = {
          operationId,
          workerInstanceId: opts.workerInstanceId,
          phase: isAbort ? 'cancelled' : 'failed',
          error: isAbort ? t(locale, 'worker.error.cancelled') : String(err),
          result: { ok: false, error: isAbort ? t(locale, 'worker.error.cancelled') : String(err) }
        }
        recordTerminalReceipt(op, snap)
        return snap
      } finally {
        rootAbort.signal.removeEventListener('abort', onRootAbort)
      }
    })()

    const waitMs = startOpts.inlineWaitMs ?? FAST_INLINE_WAIT_MS
    if (waitMs <= 0) return snapshotForActive(op)

    return new Promise<OperationSnapshot>((resolve) => {
      const timer = setTimeout(() => resolve(snapshotForActive(op)), waitMs)
      void op.done.then((finalSnap) => {
        clearTimeout(timer)
        resolve(finalSnap)
      })
    })
  }

  function getStatus(operationId: string): OperationSnapshot {
    const active = activeOps.get(operationId)
    if (active) return snapshotForActive(active)
    pruneTerminalReceipts()
    const receipt = terminalReceipts.get(operationId)
    if (receipt) return receipt.snapshot
    const intent = unresolvedById.get(operationId)
    if (intent) {
      return {
        operationId,
        workerInstanceId: opts.workerInstanceId,
        phase: 'outcome_unknown',
        outcome: intent.phase === 'remote_committed_local_failed' ? 'remote_committed_local_failed' : 'outcome_unknown',
        unresolved: intentToPublic(intent)
      }
    }
    const prefix = operationId.split(':')[0] || ''
    if (prefix && prefix !== opts.workerInstanceId) {
      return { operationId, workerInstanceId: opts.workerInstanceId, phase: 'interrupted' }
    }
    return { operationId, workerInstanceId: opts.workerInstanceId, phase: 'expired_receipt' }
  }

  function cancel(operationId: string): { ok: boolean; phase?: OperationPhase } {
    const active = activeOps.get(operationId)
    if (!active) {
      const st = getStatus(operationId)
      return { ok: false, phase: st.phase }
    }
    // Signal detached AbortController directly — never queued behind a promise chain!
    active.controller.abort()
    return { ok: true, phase: active.phase }
  }

  function callerKeyFor(caller?: PanelCaller): string {
    return caller ? `${caller.surface}:${caller.id}` : 'unknown'
  }

  async function sweepExpiredUploads(): Promise<void> {
    const cutoff = nowFn() - UPLOAD_SESSION_TTL_MS
    for (const [id, session] of Array.from(uploadSessions.entries())) {
      if (session.state !== 'OPEN' || session.updatedAt >= cutoff || session.inFlightOpCount > 0) continue
      const p = session.chain.then(async () => {
        if (session.state !== 'OPEN' || session.updatedAt >= cutoff || session.inFlightOpCount > 0) return
        if (uploadSessions.get(id) !== session) return
        session.state = 'ABORTING'
        uploadSessions.delete(id)
        await session.writer?.abort().catch(() => {})
        await session.staged?.discard().catch(() => {})
        session.state = 'ABORTED'
      })
      session.chain = p.then(() => {}, () => {})
      await p
    }
  }

  async function beginUpload(
    input: ShareUploadBeginInput,
    caller: PanelCaller | undefined,
    cfg: FrozenPublishConfig
  ): Promise<ShareUploadBeginOutput> {
    await sweepExpiredUploads()
    if (closing) return { ok: false, error: t(cfg.locale, 'worker.error.shuttingDown') }
    const totalBytes = Number(input.totalBytes)
    if (!Number.isFinite(totalBytes) || totalBytes < 0) {
      return { ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') }
    }
    if (cfg.mode === 'builtin-lan' && cfg.policy.maxStorageBytes > 0 && totalBytes > cfg.policy.maxStorageBytes) {
      return {
        ok: false,
        error: t(cfg.locale, 'worker.error.exceedsStorageLimit', {
          sizeMb: (totalBytes / (1024 * 1024)).toFixed(1),
          maxMb: Math.floor(cfg.policy.maxStorageBytes / (1024 * 1024))
        })
      }
    }
    const openCount = Array.from(uploadSessions.values()).filter((s) => s.state === 'OPEN').length
    if (openCount + openingUploadCount >= MAX_CONCURRENT_UPLOADS) {
      return { ok: false, error: t(cfg.locale, 'worker.error.tooManyActiveOps') }
    }
    openingUploadCount += 1
    try {
      let writer: StagedWriter
      try {
        writer = await opts.store.beginStage({ policy: cfg.policy, estimatedBytes: totalBytes })
      } catch (err) {
        if (err instanceof StoreError) {
          return { ok: false, error: storeErrorToLocalized(err, cfg.locale, cfg.policy.directory) }
        }
        return { ok: false, error: String(err) }
      }

      const uploadId = crypto.randomBytes(16).toString('hex')
      const now = nowFn()
      uploadSessions.set(uploadId, {
        uploadId,
        callerKey: callerKeyFor(caller),
        state: 'OPEN',
        writer,
        staged: null,
        totalBytesDeclared: Math.floor(totalBytes),
        bytesWritten: 0,
        nextSeq: 0,
        lastSeq: -1,
        lastChunkSha256: '',
        lastChunkBytes: 0,
        createdAt: now,
        updatedAt: now,
        chain: Promise.resolve(),
        inFlightOpCount: 0,
        meta: {
          ...(input.group ? { group: input.group } : {}),
          ...(input.filename ? { filename: input.filename } : {}),
          format: input.format || 'md',
          ...(input.copyUrl !== undefined ? { copyUrl: input.copyUrl } : {}),
          sourceKind: input.sourceKind === 'file' ? 'file' : 'snippet'
        }
      })
      return { ok: true, uploadId, maxChunkBytes: 96 * 1024 }
    } finally {
      openingUploadCount = Math.max(0, openingUploadCount - 1)
    }
  }

  function appendChunk(
    input: ShareUploadChunkInput,
    caller: PanelCaller | undefined,
    cfg: { locale: UiLocale; policy: { directory: string } }
  ): Promise<ShareUploadChunkOutput> {
    if (closing) return Promise.resolve({ ok: false, error: t(cfg.locale, 'worker.error.shuttingDown') })
    const id = String(input.uploadId || '')
    if (!UPLOAD_ID_RE.test(id)) return Promise.resolve({ ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') })
    const session = uploadSessions.get(id)
    if (!session || session.callerKey !== callerKeyFor(caller)) {
      return Promise.resolve({ ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') })
    }

    session.inFlightOpCount += 1
    const run = session.chain.then(async (): Promise<ShareUploadChunkOutput> => {
      if (closing) return { ok: false, error: t(cfg.locale, 'worker.error.shuttingDown') }
      if (session.state !== 'OPEN' || !session.writer) {
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') }
      }
      if (typeof input.data !== 'string' || typeof input.sha256 !== 'string') {
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') }
      }
      const buf = Buffer.from(input.data, 'utf8')
      const actualHash = crypto.createHash('sha256').update(buf).digest('hex')
      if (actualHash !== input.sha256) {
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') }
      }

      // Replay-safe idempotency for the most recent chunk
      if (input.seq === session.lastSeq) {
        if (actualHash === session.lastChunkSha256 && buf.length === session.lastChunkBytes) {
          session.updatedAt = nowFn()
          return { ok: true }
        }
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') }
      }
      if (input.seq !== session.nextSeq) {
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') }
      }
      if (session.bytesWritten + buf.length > session.totalBytesDeclared) {
        session.state = 'FAILED'
        await session.writer.abort().catch(() => {})
        session.writer = null
        uploadSessions.delete(id)
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadSessionInvalid') }
      }

      try {
        await session.writer.write(buf)
      } catch (err) {
        session.state = 'FAILED'
        await session.writer.abort().catch(() => {})
        session.writer = null
        uploadSessions.delete(id)
        if (err instanceof StoreError) {
          return { ok: false, error: storeErrorToLocalized(err, cfg.locale, cfg.policy.directory) }
        }
        return { ok: false, error: String(err) }
      }

      session.bytesWritten += buf.length
      session.lastSeq = input.seq
      session.lastChunkSha256 = actualHash
      session.lastChunkBytes = buf.length
      session.nextSeq += 1
      session.updatedAt = nowFn()
      return { ok: true }
    }).finally(() => {
      session.inFlightOpCount = Math.max(0, session.inFlightOpCount - 1)
    })
    session.chain = run.then(() => {}, () => {})
    return run
  }

  function commitUpload(
    input: ShareUploadCommitInput,
    caller: PanelCaller | undefined,
    cfg: FrozenPublishConfig
  ): Promise<OperationSnapshot> {
    if (closing) {
      return Promise.resolve({
        operationId: nextOperationId(),
        workerInstanceId: opts.workerInstanceId,
        phase: 'failed',
        error: t(cfg.locale, 'worker.error.shuttingDown')
      })
    }
    const id = String(input.uploadId || '')
    const clientRequestId = (input.clientRequestId || '').trim() || `upload:${id}`
    if (!UPLOAD_ID_RE.test(id)) {
      return Promise.resolve({
        operationId: nextOperationId(),
        workerInstanceId: opts.workerInstanceId,
        phase: 'failed',
        error: t(cfg.locale, 'worker.error.uploadSessionInvalid')
      })
    }
    const session = uploadSessions.get(id)
    if (!session) {
      // Check idempotent retry via clientRequestId
      const existing = activeByClientReq.get(clientRequestId)
      if (existing) return Promise.resolve(getStatus(existing))
      const recId = terminalByClientReq.get(clientRequestId)
      if (recId && terminalReceipts.has(recId)) return Promise.resolve(terminalReceipts.get(recId)!.snapshot)
      const unresolved = unresolvedByClientReq.get(clientRequestId)
      if (unresolved) {
        return Promise.resolve({
          operationId: unresolved.opId,
          workerInstanceId: opts.workerInstanceId,
          phase: 'outcome_unknown',
          unresolved: intentToPublic(unresolved)
        })
      }
      return Promise.resolve({
        operationId: nextOperationId(),
        workerInstanceId: opts.workerInstanceId,
        phase: 'failed',
        error: t(cfg.locale, 'worker.error.uploadSessionInvalid')
      })
    }
    if (session.callerKey !== callerKeyFor(caller)) {
      return Promise.resolve({
        operationId: nextOperationId(),
        workerInstanceId: opts.workerInstanceId,
        phase: 'failed',
        error: t(cfg.locale, 'worker.error.uploadSessionInvalid')
      })
    }

    session.inFlightOpCount += 1
    const run = session.chain.then(async (): Promise<OperationSnapshot> => {
      if (closing) {
        return {
          operationId: nextOperationId(),
          workerInstanceId: opts.workerInstanceId,
          phase: 'failed',
          error: t(cfg.locale, 'worker.error.shuttingDown')
        }
      }
      // Repeated commit returns the exact same operationId immediately!
      if (session.state === 'SEALED' && session.operationId) {
        return getStatus(session.operationId)
      }
      if (session.state !== 'OPEN' || !session.writer) {
        return {
          operationId: nextOperationId(),
          workerInstanceId: opts.workerInstanceId,
          phase: 'failed',
          error: t(cfg.locale, 'worker.error.uploadSessionInvalid')
        }
      }
      if (input.totalChunks !== session.nextSeq || session.bytesWritten !== session.totalBytesDeclared) {
        session.state = 'FAILED'
        await session.writer.abort().catch(() => {})
        session.writer = null
        uploadSessions.delete(id)
        return {
          operationId: nextOperationId(),
          workerInstanceId: opts.workerInstanceId,
          phase: 'failed',
          error: t(cfg.locale, 'worker.error.uploadSessionInvalid')
        }
      }

      let staged: StagedContent
      try {
        staged = await session.writer.finalize()
      } catch (err) {
        session.state = 'FAILED'
        await session.writer.abort().catch(() => {})
        session.writer = null
        uploadSessions.delete(id)
        const msg = err instanceof StoreError ? storeErrorToLocalized(err, cfg.locale, cfg.policy.directory) : String(err)
        return { operationId: nextOperationId(), workerInstanceId: opts.workerInstanceId, phase: 'failed', error: msg }
      }

      session.writer = null
      if ((session.state as UploadSession['state']) === 'ABORTING') {
        await staged.discard().catch(() => {})
        uploadSessions.delete(id)
        return {
          operationId: nextOperationId(),
          workerInstanceId: opts.workerInstanceId,
          phase: 'cancelled',
          error: t(cfg.locale, 'worker.error.cancelled')
        }
      }
      session.staged = staged
      session.state = 'SEALED'
      let handedOff = false

      // Atomically hand off to a detached operation — returns operationId immediately (never blocks 120s RPC ceiling!)
      const opSnap = await startDetached(
        clientRequestId,
        cfg.locale,
        async ({ operationId, signal, setProgress }) => {
          handedOff = true
          session.operationId = operationId
          session.staged = null
          if ((session.state as UploadSession['state']) === 'ABORTING' || signal.aborted) {
            await staged.discard().catch(() => {})
            uploadSessions.delete(id)
            return { ok: false, error: t(cfg.locale, 'worker.error.cancelled') }
          }
          try {
            return await publishStaged({
              opId: operationId,
              clientRequestId,
              staged,
              meta: session.meta,
              cfg,
              signal,
              onProgress: setProgress
            })
          } finally {
            uploadSessions.delete(id)
          }
        },
        { inlineWaitMs: FAST_INLINE_WAIT_MS }
      )
      // If startDetached returned early without invoking runner, discard staged immediately so lease never leaks!
      if (!handedOff) {
        session.staged = null
        session.state = 'FAILED'
        uploadSessions.delete(id)
        await staged.discard().catch(() => {})
        return opSnap
      }
      session.operationId = opSnap.operationId
      return opSnap
    }).finally(() => {
      session.inFlightOpCount = Math.max(0, session.inFlightOpCount - 1)
    })
    session.chain = run.then(() => {}, () => {})
    return run
  }

  async function abortUpload(uploadIdRaw: string, caller?: PanelCaller): Promise<{ ok: boolean }> {
    const id = String(uploadIdRaw || '')
    if (!UPLOAD_ID_RE.test(id)) return { ok: true }
    const session = uploadSessions.get(id)
    if (!session || session.callerKey !== callerKeyFor(caller)) return { ok: true }
    if (session.state === 'SEALED' && session.operationId) {
      // Once sealed, abort signals detached controller directly instead of waiting behind session chain!
      cancel(session.operationId)
      return { ok: true }
    }
    session.state = 'ABORTING'
    await session.chain.catch(() => {})
    // If commitUpload sealed this session while abortUpload awaited session.chain, cancel the detached op NOW!
    if (session.operationId) {
      cancel(session.operationId)
      uploadSessions.delete(id)
      await session.staged?.discard().catch(() => {})
      session.staged = null
      return { ok: true }
    }
    uploadSessions.delete(id)
    await session.writer?.abort().catch(() => {})
    await session.staged?.discard().catch(() => {})
    session.state = 'ABORTED'
    return { ok: true }
  }

  function beginShutdown(): void {
    closing = true
    rootAbort.abort()
  }

  async function cleanupUploadsOnShutdown(): Promise<void> {
    const entries = Array.from(uploadSessions.values())
    uploadSessions.clear()
    await Promise.all(
      entries.map(async (s) => {
        await s.writer?.abort().catch(() => {})
        await s.staged?.discard().catch(() => {})
      })
    )
  }

  return {
    workerInstanceId: opts.workerInstanceId,
    reconcileStartupIntents,
    listUnresolved,
    getUnresolvedCount: () => unresolvedById.size,
    resolveIntent,
    publishStaged,
    startDetached,
    getStatus,
    cancel,
    beginUpload,
    appendChunk,
    commitUpload,
    abortUpload,
    sweepExpiredUploads,
    beginShutdown,
    cleanupUploadsOnShutdown
  }
}
