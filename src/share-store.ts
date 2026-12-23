// Disk-first share storage v2 for SharePod v0.9:
// - Store-owned staging with monotonic byte reservations & fs.statfs disk-space reserve
// - Continuous generation leases & deadlock-free migration barrier (ACTIVE -> DRAINING -> MIGRATING -> ACTIVE)
// - Atomic StoreSnapshot lookup + OpenShare read leases (zero unlink race on live downloads)
// - Two-branch store.commit (builtin-lan local retention vs http-put metadata-only)
// - 4-class transaction authority & ordered .migration-pending.json crash recovery
// - Local-filesystem .owner.json lock with race-free .owner.recover.lock stale recovery
import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import type { OrcaWorkerApi } from 'orca/worker'
import { createNormalizedHasher, NormalizedStreamingHasher } from './ingest'
import type { ShareFormat, ShareMode, ShareRecord, UnresolvedPhase } from './protocol'

export const STORAGE_ITEMS = 'shares.v1'
export const LEGACY_UNKNOWN_DEST_KEY = 'legacy-unknown'
export const DEFAULT_MAX_STAGING_MB = 1024
export const DISK_SPACE_RESERVE_BYTES = 64 * 1024 * 1024

const INDEX_FILENAME = 'index.json'
const BLOBS_DIRNAME = 'blobs'
const STAGING_DIRNAME = '.staging'
const INTENTS_DIRNAME = '.intents'
const OWNER_FILENAME = '.owner.json'
const RECOVER_LOCK_FILENAME = '.owner.recover.lock'
const INIT_PENDING_FILENAME = '.init-pending'
const MIGRATION_PENDING_FILENAME = '.migration-pending.json'
const STAGING_SWEEP_MAX_AGE_MS = 60 * 60_000
const KEY_RE = /^[0-9a-f]{32}$/
const OP_ID_RE = /^[A-Za-z0-9._:-]{6,128}$/

export type StoreLifecycleState = 'ACTIVE' | 'DRAINING' | 'MIGRATING' | 'CLOSING'

export type StoreErrorCode =
  | 'migrationInProgress'
  | 'exceedsStorageLimit'
  | 'stagingLimitExceeded'
  | 'diskSpaceLow'
  | 'lockHeld'
  | 'recoveryLockPresent'
  | 'indexCorrupt'
  | 'migrationRejected'
  | 'destinationConflict'
  | 'emptyContent'
  | 'shuttingDown'
  | 'storageFailed'

export class StoreError extends Error {
  readonly code: StoreErrorCode
  readonly details?: Record<string, string | number>

  constructor(code: StoreErrorCode, message: string, details?: Record<string, string | number>) {
    super(message)
    this.name = 'StoreError'
    this.code = code
    this.details = details
  }
}

export interface StoredShare extends ShareRecord {
  content?: string
  turns?: Array<{ role: 'user' | 'assistant'; text: string }>
  payloadKey?: string
  payloadFormat?: 'blob' | 'legacy-json'
  hasTurns?: boolean
  payloadBytes?: number
  turnsBytes?: number
}

export interface StoragePolicy {
  directory: string
  explicitDirectory?: boolean
  maxStorageBytes: number // 0 = unlimited
  maxStagingBytes: number // 0 = disk-space reserve only
  expireHours: number // 0 = never expire
  now?: number
}

export interface StoragePointer {
  version: 2
  dir: string
  index: 'index.json'
}

export interface DurableIntentRecord {
  version: 1
  opId: string
  workerInstanceId: string
  clientRequestId: string
  dedupKey: string
  destKey: string
  putUrl: string
  viewUrl: string
  group: string
  filename: string
  shareId: string
  createdAt: number
  phase: UnresolvedPhase
}

interface MigrationMarker {
  version: 1
  migrationId: string
  sourceDir: string
  targetDir: string
  sourcePointerFingerprint: string
  startedAt: number
}

interface OwnerLockRecord {
  version: 1
  pid: number
  token: string
  hostName: string
  startedAt: number
}

interface DiskIndexV2 {
  version: 2
  items: StoredShare[]
}

export interface StagedContent {
  readonly id: string
  readonly generation: number
  readonly size: number
  readonly turnsSize: number
  readonly contentHash: string
  readonly hasTurns: boolean
  openRead(): Promise<Readable>
  openTurnsRead?(): Promise<Readable>
  discard(): Promise<void>
}

export interface StagedWriter {
  readonly id: string
  readonly generation: number
  write(chunk: Buffer | string): Promise<void>
  writeTurns(chunk: Buffer | string): Promise<void>
  finalize(opts?: { contentHash?: string; allowEmpty?: boolean }): Promise<StagedContent>
  abort(): Promise<void>
  getWrittenBytes(): number
}

export interface OpenShare {
  readonly record: ShareRecord
  readonly size: number
  openStream(): Readable
  readonly hasTurns: boolean
  openTurnsStream?(): Promise<Readable>
  release(): Promise<void>
}

export interface StoreSnapshot {
  readonly workerInstanceId: string
  readonly generation: number
  readonly archiveSeq: number
  readonly directory: string
  readonly items: readonly ShareRecord[]
  readonly byId: ReadonlyMap<string, StoredShare>
  readonly byRoute: ReadonlyMap<string, StoredShare>
  readonly byDedupKey: ReadonlyMap<string, StoredShare>
  readonly byPutUrl: ReadonlyMap<string, StoredShare>
  readonly totalPayloadBytes: number
  readonly nextExpiration: number | undefined
}

export interface CommitSpec {
  id: string
  group: string
  filename: string
  format: ShareFormat
  mode: ShareMode
  url: string
  rawUrl: string
  downloadUrl: string
  createdAt: number
  sourceKind: 'snippet' | 'file' | 'terminal' | 'chat'
  destKey: string
  putUrl?: string
  truncated?: boolean
  chatMeta?: ShareRecord['chatMeta']
  intentOpId?: string
  buildFilename?: (id: string) => string
  buildUrls?: (group: string, filename: string) => { url: string; rawUrl: string; downloadUrl: string }
  policy: StoragePolicy
}

export interface CommitResult {
  deduplicated: boolean
  record: ShareRecord
  stored: StoredShare
  evictedCount: number
}

export interface StagingReservation {
  update(bytes: number): void
  release(): void
}

function isValidKey(raw: unknown): raw is string {
  return typeof raw === 'string' && KEY_RE.test(raw)
}

function isValidOpId(raw: unknown): raw is string {
  return typeof raw === 'string' && OP_ID_RE.test(raw)
}

function isStoragePointer(raw: unknown): raw is StoragePointer {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  return obj.version === 2 && typeof obj.dir === 'string' && obj.dir.trim().length > 0 && obj.index === INDEX_FILENAME
}

export function normalizeDedupDestKey(mode: ShareMode, rawDestKey?: string): string {
  if (mode !== 'http-put') return 'local'
  const clean = (rawDestKey || '').trim()
  return clean || LEGACY_UNKNOWN_DEST_KEY
}

export function dedupKeyFor(mode: ShareMode, format: ShareFormat, destKey: string, contentHash: string): string {
  return `${mode}\0${format}\0${normalizeDedupDestKey(mode, destKey)}\0${contentHash}`
}

export function routeKeyFor(group: string, filename: string): string {
  return `${group}\0${filename}`
}

export function resolveStorageDir(
  configuredDir: string | undefined | null,
  fallbackDir: string,
  homeDir = os.homedir()
): string {
  const raw = String(configuredDir || '').trim()
  if (!raw) return path.resolve(fallbackDir)
  if (/[\0\r\n]/.test(raw)) {
    throw new Error('Storage directory path contains invalid control characters')
  }
  if (raw === '~') return path.resolve(homeDir)
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.resolve(homeDir, raw.slice(2))
  }
  if (path.isAbsolute(raw)) return path.resolve(raw)
  return path.resolve(homeDir, raw)
}

export function computeExpiresAt(createdAt: number, expireHours: number): number | undefined {
  if (!Number.isFinite(expireHours) || expireHours <= 0) return undefined
  return createdAt + Math.floor(expireHours * 3_600_000)
}

export function isShareExpired(
  item: Pick<StoredShare, 'createdAt'>,
  expireHours: number,
  now = Date.now()
): boolean {
  const expiresAt = computeExpiresAt(item.createdAt, expireHours)
  if (expiresAt === undefined) return false
  return now >= expiresAt
}

export function itemLocalBytes(item: Pick<StoredShare, 'mode' | 'payloadBytes' | 'turnsBytes' | 'size'>): number {
  if (item.mode !== 'builtin-lan') return 0
  if (typeof item.payloadBytes === 'number' && Number.isFinite(item.payloadBytes) && item.payloadBytes >= 0) {
    return Math.floor(item.payloadBytes)
  }
  const base = typeof item.size === 'number' && Number.isFinite(item.size) && item.size > 0 ? Math.floor(item.size) : 0
  const turns =
    typeof item.turnsBytes === 'number' && Number.isFinite(item.turnsBytes) && item.turnsBytes > 0
      ? Math.floor(item.turnsBytes)
      : 0
  return base + turns
}

export function publicRecord(item: StoredShare, opts?: { expireHours?: number }): ShareRecord {
  const {
    content: _content,
    turns: _turns,
    payloadKey: _payloadKey,
    payloadFormat: _payloadFormat,
    hasTurns: _hasTurns,
    payloadBytes: _payloadBytes,
    turnsBytes: _turnsBytes,
    expiresAt: _storedExpiresAt,
    ...record
  } = item
  const expiresAt = opts?.expireHours ? computeExpiresAt(record.createdAt, opts.expireHours) : undefined
  return expiresAt !== undefined ? { ...record, expiresAt } : record
}

function blobContentPath(dir: string, key: string): string {
  if (!isValidKey(key)) throw new Error('Invalid SharePod storage key')
  return path.join(dir, BLOBS_DIRNAME, `${key}.dat`)
}

function blobTurnsPath(dir: string, key: string): string {
  if (!isValidKey(key)) throw new Error('Invalid SharePod storage key')
  return path.join(dir, BLOBS_DIRNAME, `${key}.turns.json`)
}

function legacyPayloadPath(dir: string, key: string): string {
  if (!isValidKey(key)) throw new Error('Invalid SharePod storage key')
  return path.join(dir, `${key}.json`)
}

function indexFilePath(dir: string): string {
  return path.join(dir, INDEX_FILENAME)
}

function stagingDirPath(dir: string): string {
  return path.join(dir, STAGING_DIRNAME)
}

function intentsDirPath(dir: string): string {
  return path.join(dir, INTENTS_DIRNAME)
}

function intentFilePath(dir: string, opId: string): string {
  if (!isValidOpId(opId)) throw new Error('Invalid operation intent ID')
  const safeName = `${crypto.createHash('sha256').update(opId).digest('hex').slice(0, 32)}.json`
  return path.join(intentsDirPath(dir), safeName)
}

function ownerPath(dir: string): string {
  return path.join(dir, OWNER_FILENAME)
}

function recoverLockPath(dir: string): string {
  return path.join(dir, RECOVER_LOCK_FILENAME)
}

function initPendingPath(dir: string): string {
  return path.join(dir, INIT_PENDING_FILENAME)
}

function migrationPendingPath(dir: string): string {
  return path.join(dir, MIGRATION_PENDING_FILENAME)
}

async function canonicalPath(p: string): Promise<string> {
  const abs = path.resolve(p)
  try {
    return await fs.realpath(abs)
  } catch {
    // Walk up until an existing parent resolves so symlinks in parent dirs are normalized
    const parts: string[] = []
    let cur = abs
    while (true) {
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      parts.unshift(path.basename(cur))
      cur = parent
      try {
        const realParent = await fs.realpath(cur)
        return path.join(realParent, ...parts)
      } catch {
        // Keep climbing
      }
    }
  }
}

async function isSamePhysicalDir(dirA: string, dirB: string): Promise<boolean> {
  if (path.resolve(dirA) === path.resolve(dirB)) return true
  const [a, b] = await Promise.all([canonicalPath(dirA), canonicalPath(dirB)])
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isNestedPath(dirA: string, dirB: string): boolean {
  const a = process.platform === 'win32' ? dirA.toLowerCase() : dirA
  const b = process.platform === 'win32' ? dirB.toLowerCase() : dirB
  const relAB = path.relative(a, b)
  const relBA = path.relative(b, a)
  const inside = (rel: string) => Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  return inside(relAB) || inside(relBA)
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

async function fsyncDirBestEffort(dir: string): Promise<void> {
  if (process.platform === 'win32') return
  let handle: fs.FileHandle | null = null
  try {
    handle = await fs.open(dir, 'r')
    await handle.sync()
  } catch {
    // Some filesystems disallow directory fsync
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function writeFullBuffer(handle: fs.FileHandle, buf: Buffer): Promise<void> {
  let offset = 0
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset)
    if (bytesWritten <= 0) throw new Error('Short write returned 0 bytes')
    offset += bytesWritten
  }
}

async function writeFileAtomic(filePath: string, data: string): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`
  let handle: fs.FileHandle | null = null
  try {
    handle = await fs.open(tmpPath, 'wx', 0o600)
    await writeFullBuffer(handle, Buffer.from(data, 'utf8'))
    await handle.sync().catch(() => {})
    await handle.close()
    handle = null
    await renameWithRetry(tmpPath, filePath)
    await fsyncDirBestEffort(dir)
  } catch (err) {
    await handle?.close().catch(() => {})
    await fs.rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
}

async function renameWithRetry(src: string, dest: string, signal?: AbortSignal): Promise<void> {
  const maxAttempts = process.platform === 'win32' ? 6 : 2
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(src, dest)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EXDEV') {
        const tmpDest = `${dest}.${crypto.randomBytes(6).toString('hex')}.copy.tmp`
        try {
          await fs.copyFile(src, tmpDest)
          await fs.rename(tmpDest, dest)
          await fs.rm(src, { force: true }).catch(() => {})
          return
        } catch (copyErr) {
          await fs.rm(tmpDest, { force: true }).catch(() => {})
          throw copyErr
        }
      }
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < maxAttempts && !signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 25 * attempt))
        continue
      }
      throw err
    }
  }
}

async function checkDiskSpace(dir: string, neededBytes: number): Promise<void> {
  if (typeof fs.statfs !== 'function') return
  try {
    let target = path.resolve(dir)
    while (!(await exists(target))) {
      const parent = path.dirname(target)
      if (parent === target) break
      target = parent
    }
    const stat = await fs.statfs(target)
    const freeBytes = Number(stat.bavail) * Number(stat.bsize)
    if (Number.isFinite(freeBytes) && freeBytes - neededBytes < DISK_SPACE_RESERVE_BYTES) {
      throw new StoreError('diskSpaceLow', `Insufficient disk space in ${dir}`, { dir, freeBytes })
    }
  } catch (err) {
    if (err instanceof StoreError) throw err
    // Ignore statfs unsupported on exotic FS
  }
}

function isPidDeadConservative(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // ONLY ESRCH confirms dead; EPERM or indeterminate errors MUST be treated as alive/unknown
    return code === 'ESRCH'
  }
}

async function readOwnerFile(filePath: string): Promise<OwnerLockRecord | 'missing' | 'malformed'> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    return 'malformed'
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length >= 16 &&
      typeof parsed.hostName === 'string' &&
      parsed.hostName.length > 0 &&
      typeof parsed.startedAt === 'number'
    ) {
      return parsed as unknown as OwnerLockRecord
    }
    return 'malformed'
  } catch {
    return 'malformed'
  }
}

interface HeldOwnerLock {
  dir: string
  token: string
}

async function acquireOwnerLock(dir: string): Promise<HeldOwnerLock> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const lockFile = ownerPath(dir)
  const recFile = recoverLockPath(dir)

  // Always check .owner.recover.lock BEFORE creating or opening .owner.json; never auto-steal recovery lock.
  try {
    await fs.stat(recFile)
    throw new StoreError('recoveryLockPresent', `Recovery lock present in ${dir}`, { dir })
  } catch (err) {
    if (err instanceof StoreError) throw err
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new StoreError('storageFailed', `Cannot inspect recovery lock in ${dir}: ${String(err)}`, { dir })
    }
  }

  const myToken = crypto.randomBytes(16).toString('hex')
  const myRecord: OwnerLockRecord = {
    version: 1,
    pid: process.pid,
    token: myToken,
    hostName: os.hostname(),
    startedAt: Date.now()
  }

  try {
    const handle = await fs.open(lockFile, 'wx', 0o600)
    try {
      await writeFullBuffer(handle, Buffer.from(JSON.stringify(myRecord), 'utf8'))
      await handle.sync().catch(() => {})
    } finally {
      await handle.close()
    }
    // Re-check recovery lock did not appear concurrently (fail closed on non-ENOENT!)
    try {
      await fs.stat(recFile)
      await releaseOwnerLock({ dir, token: myToken }).catch(() => {})
      throw new StoreError('recoveryLockPresent', `Recovery lock appeared concurrently in ${dir}`, { dir })
    } catch (statErr) {
      if (statErr instanceof StoreError) throw statErr
      if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') {
        await releaseOwnerLock({ dir, token: myToken }).catch(() => {})
        throw new StoreError('storageFailed', `Cannot inspect recovery lock in ${dir}: ${String(statErr)}`, { dir })
      }
    }
    return { dir, token: myToken }
  } catch (err) {
    if (err instanceof StoreError) throw err
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new StoreError('storageFailed', `Cannot acquire lock in ${dir}: ${String(err)}`, { dir })
    }
  }

  const observed = await readOwnerFile(lockFile)
  if (observed === 'missing') {
    // Disappeared right before read; fail safely and let caller retry rather than racing recovery
    throw new StoreError('lockHeld', `Concurrent lock transition in ${dir}`, { dir, pid: 0 })
  }
  if (observed === 'malformed') {
    throw new StoreError('lockHeld', `Malformed lock file in ${dir}`, { dir, pid: 0 })
  }
  if (observed.hostName !== os.hostname() || !isPidDeadConservative(observed.pid)) {
    throw new StoreError('lockHeld', `Directory ${dir} locked by PID ${observed.pid}`, { dir, pid: observed.pid })
  }

  // Confirmed same-host dead PID: acquire exclusive .owner.recover.lock
  const recoveryToken = crypto.randomBytes(16).toString('hex')
  const recRecord: OwnerLockRecord = {
    version: 1,
    pid: process.pid,
    token: recoveryToken,
    hostName: os.hostname(),
    startedAt: Date.now()
  }
  try {
    const handle = await fs.open(recFile, 'wx', 0o600)
    try {
      await writeFullBuffer(handle, Buffer.from(JSON.stringify(recRecord), 'utf8'))
      await handle.sync().catch(() => {})
    } finally {
      await handle.close()
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new StoreError('recoveryLockPresent', `Recovery lock already held in ${dir}`, { dir })
    }
    throw new StoreError('storageFailed', `Cannot acquire recovery lock in ${dir}: ${String(err)}`, { dir })
  }

  const releaseRecover = async () => {
    const cur = await readOwnerFile(recFile)
    if (cur !== 'missing' && cur !== 'malformed' && cur.token === recoveryToken) {
      await fs.rm(recFile, { force: true }).catch(() => {})
    }
  }

  // Re-read and re-validate .owner.json AFTER acquiring .owner.recover.lock (prevents stale-observation hijack)
  try {
    const reread = await readOwnerFile(lockFile)
    if (reread === 'missing') {
      const handle = await fs.open(lockFile, 'wx', 0o600)
      try {
        await writeFullBuffer(handle, Buffer.from(JSON.stringify(myRecord), 'utf8'))
        await handle.sync().catch(() => {})
      } finally {
        await handle.close()
      }
      await releaseRecover()
      return { dir, token: myToken }
    }
    if (
      reread === 'malformed' ||
      reread.token !== observed.token ||
      reread.hostName !== os.hostname() ||
      !isPidDeadConservative(reread.pid)
    ) {
      throw new StoreError('lockHeld', `Owner lock changed during recovery in ${dir}`, {
        dir,
        pid: reread === 'malformed' ? 0 : reread.pid
      })
    }

    // Atomic rename onto .owner.json (never unlinking .owner.json first so ordinary 'wx' callers cannot bypass recovery)
    const tmpOwner = path.join(dir, `.owner.${crypto.randomBytes(6).toString('hex')}.tmp`)
    let tmpHandle: fs.FileHandle | null = null
    try {
      tmpHandle = await fs.open(tmpOwner, 'wx', 0o600)
      await writeFullBuffer(tmpHandle, Buffer.from(JSON.stringify(myRecord), 'utf8'))
      await tmpHandle.sync().catch(() => {})
      await tmpHandle.close()
      tmpHandle = null
      await renameWithRetry(tmpOwner, lockFile)
      await fsyncDirBestEffort(dir)
    } catch (renameErr) {
      await tmpHandle?.close().catch(() => {})
      await fs.rm(tmpOwner, { force: true }).catch(() => {})
      throw renameErr
    }

    const verify = await readOwnerFile(lockFile)
    if (verify === 'missing' || verify === 'malformed' || verify.token !== myToken) {
      throw new StoreError('lockHeld', `Failed to verify recovered lock in ${dir}`, { dir, pid: 0 })
    }
    return { dir, token: myToken }
  } finally {
    await releaseRecover()
  }
}

async function releaseOwnerLock(lock: HeldOwnerLock): Promise<void> {
  const lockFile = ownerPath(lock.dir)
  const cur = await readOwnerFile(lockFile)
  if (cur !== 'missing' && cur !== 'malformed' && cur.token === lock.token) {
    await fs.rm(lockFile, { force: true }).catch(() => {})
  }
}

async function readDiskIndexStrict(dir: string): Promise<StoredShare[] | 'missing'> {
  let raw: string
  try {
    raw = await fs.readFile(indexFilePath(dir), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw new StoreError('indexCorrupt', String(err), { dir })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new StoreError('indexCorrupt', `Invalid JSON: ${String(err)}`, { dir })
  }
  if (Array.isArray(parsed)) {
    return parsed as StoredShare[]
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    (parsed as DiskIndexV2).version === 2 &&
    Array.isArray((parsed as DiskIndexV2).items)
  ) {
    return (parsed as DiskIndexV2).items
  }
  throw new StoreError('indexCorrupt', 'Unsupported index schema', { dir })
}

async function writeIndexAtomic(dir: string, items: StoredShare[]): Promise<void> {
  const payload: DiskIndexV2 = { version: 2, items }
  await writeFileAtomic(indexFilePath(dir), JSON.stringify(payload))
}

async function readMigrationMarker(dir: string): Promise<MigrationMarker | null> {
  try {
    const raw = await fs.readFile(migrationPendingPath(dir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<MigrationMarker>
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.migrationId === 'string' &&
      typeof parsed.sourceDir === 'string' &&
      typeof parsed.targetDir === 'string'
    ) {
      return parsed as MigrationMarker
    }
    return null
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
}

function normalizeLegacyItem(raw: StoredShare): StoredShare {
  const mode: ShareMode = raw.mode === 'http-put' ? 'http-put' : 'builtin-lan'
  const destKey =
    mode === 'http-put'
      ? raw.destKey && raw.destKey.trim()
        ? raw.destKey.trim()
        : LEGACY_UNKNOWN_DEST_KEY
      : undefined
  return {
    ...raw,
    mode,
    ...(destKey ? { destKey } : {})
  }
}

function sortStoredItems(items: StoredShare[]): StoredShare[] {
  return [...items].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
    return b.id.localeCompare(a.id)
  })
}

function pointerFingerprint(ptr: StoragePointer | null): string {
  return ptr ? crypto.createHash('sha256').update(JSON.stringify(ptr)).digest('hex').slice(0, 16) : 'none'
}

export interface ShareStore {
  init(policy: StoragePolicy): Promise<{ intents: DurableIntentRecord[] }>
  getSnapshot(): StoreSnapshot
  getState(): StoreLifecycleState
  getStorageError(): string | undefined
  getStagingUsage(): number
  getStagingMaxBytes(): number
  setStagingMaxBytes(bytes: number): void
  getActiveLeaseCount(): number
  reserveExternalStaging(initialBytes: number, dir?: string): Promise<StagingReservation>
  beginStage(opts: {
    policy: StoragePolicy
    estimatedBytes?: number
    allowEmpty?: boolean
  }): Promise<StagedWriter>
  commit(staged: StagedContent, spec: CommitSpec): Promise<CommitResult>
  remove(id: string, policy: StoragePolicy): Promise<{ ok: boolean; removed: boolean }>
  applyPolicy(policy: StoragePolicy): Promise<{ changed: boolean; expiredCount: number; evictedCount: number }>
  openByRoute(group: string, filename: string, opts: { expireHours: number; now?: number }): OpenShare | null
  openById(id: string, opts: { expireHours: number; now?: number }): OpenShare | null
  migrate(
    newPolicy: StoragePolicy,
    opts?: { signal?: AbortSignal; onPhase?: (phase: 'draining' | 'migrating') => void }
  ): Promise<{ changed: boolean; directory: string }>
  writeIntent(intent: DurableIntentRecord): Promise<void>
  deleteIntent(opId: string): Promise<void>
  resolveIntent(opId: string): Promise<void>
  listIntents(): Promise<DurableIntentRecord[]>
  hasActiveMutations(): boolean
  waitForMutations(timeoutMs: number): Promise<boolean>
  beginShutdown(): void
  close(): Promise<void>
}

export function createShareStore(
  orca: OrcaWorkerApi,
  defaultDirectory: string,
  opts: { workerInstanceId?: string; now?: () => number; onArchiveChanged?: () => void } = {}
): ShareStore {
  const workerInstanceId = opts.workerInstanceId ?? crypto.randomBytes(16).toString('hex')
  const nowFn = opts.now ?? (() => Date.now())

  let state: StoreLifecycleState = 'ACTIVE'
  let closing = false
  let storageError: string | undefined
  let storageErrorCode: StoreErrorCode | undefined
  let activeGeneration = 1
  let archiveSeq = 1
  let activeDir = path.resolve(defaultDirectory)
  let maxStagingBytes = DEFAULT_MAX_STAGING_MB * 1024 * 1024
  let stagingReservedBytes = 0

  let heldOwner: HeldOwnerLock | null = null
  const retiredOwners = new Map<string, { lock: HeldOwnerLock; generation: number; markerId?: string; targetDir?: string; retiring?: boolean }>()
  let mutationPending = Promise.resolve()
  let activeMutationCount = 0
  let mutationIdleWaiters: Array<() => void> = []

  const writeGenerationLeases = new Map<number, number>()
  const readGenerationLeases = new Map<number, number>()
  const writeLeaseZeroWaiters = new Map<number, Array<() => void>>()
  const readRefCounts = new Map<string, number>()
  const retiredBlobPaths = new Map<string, { refKey: string; paths: string[] }>()
  let migrationQueue = Promise.resolve()

  let currentItems: StoredShare[] = []
  let currentSnapshot: StoreSnapshot = buildSnapshot(activeDir, [], 0)

  function buildSnapshot(dir: string, rawItems: StoredShare[], expireHours: number): StoreSnapshot {
    const sorted = sortStoredItems(rawItems)
    const byId = new Map<string, StoredShare>()
    const byRoute = new Map<string, StoredShare>()
    const byDedupKey = new Map<string, StoredShare>()
    const byPutUrl = new Map<string, StoredShare>()
    const publicItems: ShareRecord[] = []
    let totalPayloadBytes = 0
    let nextExpiration: number | undefined

    for (const item of sorted) {
      byId.set(item.id, item)
      byRoute.set(routeKeyFor(item.group, item.filename), item)
      if (item.contentHash) {
        const dKey = normalizeDedupDestKey(item.mode, item.destKey)
        if (item.mode === 'builtin-lan' || dKey !== LEGACY_UNKNOWN_DEST_KEY) {
          const fullKey = dedupKeyFor(item.mode, item.format, dKey, item.contentHash)
          if (!byDedupKey.has(fullKey)) {
            byDedupKey.set(fullKey, item)
          }
        }
      }
      if (item.mode === 'http-put' && item.putUrl) {
        byPutUrl.set(item.putUrl, item)
      }
      if (item.mode === 'builtin-lan') {
        totalPayloadBytes += itemLocalBytes(item)
      }
      const pub = publicRecord(item, { expireHours })
      if (pub.expiresAt !== undefined) {
        nextExpiration = nextExpiration === undefined ? pub.expiresAt : Math.min(nextExpiration, pub.expiresAt)
      }
      publicItems.push(pub)
    }

    return {
      workerInstanceId,
      generation: activeGeneration,
      archiveSeq,
      directory: dir,
      items: publicItems,
      byId,
      byRoute,
      byDedupKey,
      byPutUrl,
      totalPayloadBytes,
      nextExpiration
    }
  }

  function replaceSnapshot(dir: string, rawItems: StoredShare[], expireHours: number): void {
    const sorted = sortStoredItems(rawItems)
    currentItems = sorted
    archiveSeq += 1
    currentSnapshot = buildSnapshot(dir, sorted, expireHours)
    opts.onArchiveChanged?.()
  }

  function trackMutation<T>(fn: () => Promise<T>): Promise<T> {
    activeMutationCount += 1
    const p = fn().finally(() => {
      activeMutationCount -= 1
      if (activeMutationCount === 0) {
        const waiters = mutationIdleWaiters
        mutationIdleWaiters = []
        for (const w of waiters) w()
      }
    })
    return p
  }

  function withMutationMutex<T>(fn: () => Promise<T>): Promise<T> {
    const result = mutationPending.then(() => trackMutation(fn))
    mutationPending = result.then(
      () => {},
      () => {}
    )
    return result
  }

  function acquireWriteGenLease(gen: number): () => void {
    writeGenerationLeases.set(gen, (writeGenerationLeases.get(gen) || 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (writeGenerationLeases.get(gen) || 1) - 1
      if (next <= 0) {
        writeGenerationLeases.delete(gen)
        const waiters = writeLeaseZeroWaiters.get(gen)
        if (waiters) {
          writeLeaseZeroWaiters.delete(gen)
          for (const w of waiters) w()
        }
        void tryRetireOldOwners(gen)
      } else {
        writeGenerationLeases.set(gen, next)
      }
    }
  }

  function acquireReadGenLease(gen: number): () => void {
    readGenerationLeases.set(gen, (readGenerationLeases.get(gen) || 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (readGenerationLeases.get(gen) || 1) - 1
      if (next <= 0) {
        readGenerationLeases.delete(gen)
        void tryRetireOldOwners(gen)
      } else {
        readGenerationLeases.set(gen, next)
      }
    }
  }

  function waitForWriteGenLeasesZero(gen: number, signal?: AbortSignal): Promise<void> {
    if ((writeGenerationLeases.get(gen) || 0) === 0) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const onZero = () => {
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => {
        const list = writeLeaseZeroWaiters.get(gen)
        if (list) {
          const idx = list.indexOf(onZero)
          if (idx >= 0) list.splice(idx, 1)
        }
        const err = new Error('Operation cancelled')
        err.name = 'AbortError'
        reject(err)
      }
      const list = writeLeaseZeroWaiters.get(gen) || []
      list.push(onZero)
      writeLeaseZeroWaiters.set(gen, list)
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  function reserveStagingBytes(delta: number): void {
    if (delta <= 0) return
    if (maxStagingBytes > 0 && stagingReservedBytes + delta > maxStagingBytes) {
      throw new StoreError('stagingLimitExceeded', `Staging limit exceeded (${maxStagingBytes} bytes)`, {
        maxMb: Math.ceil(maxStagingBytes / (1024 * 1024))
      })
    }
    stagingReservedBytes += delta
  }

  function releaseStagingBytes(amount: number): void {
    stagingReservedBytes = Math.max(0, stagingReservedBytes - Math.max(0, amount))
  }

  function blobRefKey(dir: string, key: string): string {
    return `${path.resolve(dir)}\0${key}`
  }

  function scheduleBlobRetirement(dir: string, item: StoredShare): void {
    if (!item.payloadKey || !isValidKey(item.payloadKey)) return
    const refKey = blobRefKey(dir, item.payloadKey)
    const paths: string[] = []
    if (item.payloadFormat === 'blob') {
      paths.push(blobContentPath(dir, item.payloadKey))
      if (item.hasTurns) paths.push(blobTurnsPath(dir, item.payloadKey))
    } else {
      paths.push(legacyPayloadPath(dir, item.payloadKey))
    }
    if ((readRefCounts.get(refKey) || 0) > 0) {
      retiredBlobPaths.set(refKey, { refKey, paths })
      return
    }
    for (const p of paths) {
      void fs.rm(p, { force: true }).catch(() => {})
    }
  }

  function releaseBlobReadRef(refKey: string): void {
    const next = (readRefCounts.get(refKey) || 1) - 1
    if (next <= 0) {
      readRefCounts.delete(refKey)
      const retired = retiredBlobPaths.get(refKey)
      if (retired) {
        retiredBlobPaths.delete(refKey)
        for (const p of retired.paths) {
          void fs.rm(p, { force: true }).catch(() => {})
        }
      }
    } else {
      readRefCounts.set(refKey, next)
    }
  }

  async function tryRetireOldOwners(gen: number): Promise<void> {
    if (closing) return
    for (const [dir, entry] of Array.from(retiredOwners.entries())) {
      if (entry.generation !== gen || entry.retiring) continue
      if ((writeGenerationLeases.get(gen) || 0) > 0 || (readGenerationLeases.get(gen) || 0) > 0) continue
      const hasReadRef = Array.from(readRefCounts.keys()).some((k) => k.startsWith(`${path.resolve(dir)}\0`))
      if (hasReadRef) continue
      entry.retiring = true
      // Track retirement inside activeMutationCount and keep entry until finished so close() never unlinks B/.owner.json early!
      await trackMutation(async () => {
        try {
          await retireSourceDirectory(dir, entry.markerId, entry.lock, entry.targetDir)
        } catch {
          // Best-effort cleanup; lock released in retireSourceDirectory finally
        } finally {
          retiredOwners.delete(dir)
        }
      })
    }
  }

  async function retireSourceDirectory(
    dir: string,
    markerId: string | undefined,
    lock: HeldOwnerLock,
    targetDir?: string
  ): Promise<void> {
    try {
      const marker = await readMigrationMarker(dir)
      if (markerId && (!marker || marker.migrationId !== markerId)) {
        // Do NOT delete an unrelated directory whose marker does not match
        return
      }
      await fs.rm(path.join(dir, BLOBS_DIRNAME), { recursive: true, force: true }).catch(() => {})
      await fs.rm(path.join(dir, INTENTS_DIRNAME), { recursive: true, force: true }).catch(() => {})
      await fs.rm(path.join(dir, STAGING_DIRNAME), { recursive: true, force: true }).catch(() => {})
      await fs.rm(indexFilePath(dir), { force: true }).catch(() => {})
      await fs.rm(migrationPendingPath(dir), { force: true }).catch(() => {})
      // Step 7: remove B/.migration-pending.json LAST from THAT migration's targetDir, only after A is retired
      if (markerId && targetDir) {
        const targetMarker = await readMigrationMarker(targetDir)
        if (targetMarker && targetMarker.migrationId === markerId) {
          await fs.rm(migrationPendingPath(targetDir), { force: true }).catch(() => {})
        }
      }
    } finally {
      await releaseOwnerLock(lock)
    }
  }

  async function sweepDirectoryArtifacts(dir: string, items: StoredShare[]): Promise<void> {
    const referenced = new Set<string>()
    for (const item of items) {
      if (item.payloadKey && isValidKey(item.payloadKey)) {
        referenced.add(item.payloadKey)
      }
    }

    // 1. Sweep .staging/* older than 1 hour
    const stDir = stagingDirPath(dir)
    try {
      const entries = await fs.readdir(stDir)
      const cutoff = nowFn() - STAGING_SWEEP_MAX_AGE_MS
      for (const name of entries) {
        const full = path.join(stDir, name)
        try {
          const st = await fs.stat(full)
          if (st.mtimeMs < cutoff) {
            await fs.rm(full, { force: true }).catch(() => {})
          }
        } catch {
          // Ignore vanished entry
        }
      }
    } catch {
      // No staging dir yet
    }

    // 2. Sweep leftover index.*.tmp and .owner.*.tmp
    try {
      const entries = await fs.readdir(dir)
      for (const name of entries) {
        if (/^(index\.json\..*\.tmp|\.owner\..*\.tmp|\.intents.*\.tmp)$/.test(name)) {
          await fs.rm(path.join(dir, name), { force: true }).catch(() => {})
        }
      }
    } catch {
      // Ignore
    }

    // 3. Sweep orphaned final blobs in blobs/ not referenced by authoritative index.json
    const blobsDir = path.join(dir, BLOBS_DIRNAME)
    try {
      const entries = await fs.readdir(blobsDir)
      for (const name of entries) {
        const m = name.match(/^([0-9a-f]{32})\.(dat|turns\.json)$/)
        if (!m) {
          if (/\.tmp$/.test(name)) {
            await fs.rm(path.join(blobsDir, name), { force: true }).catch(() => {})
          }
          continue
        }
        const key = m[1]
        if (!referenced.has(key) && !readRefCounts.has(blobRefKey(dir, key))) {
          await fs.rm(path.join(blobsDir, name), { force: true }).catch(() => {})
        }
      }
    } catch {
      // No blobs dir yet
    }
  }

  async function readIntentsFromDir(dir: string): Promise<DurableIntentRecord[]> {
    const iDir = intentsDirPath(dir)
    const out: DurableIntentRecord[] = []
    let entries: string[]
    try {
      entries = await fs.readdir(iDir)
    } catch {
      return out
    }
    for (const name of entries) {
      if (!name.endsWith('.json')) continue
      try {
        const raw = await fs.readFile(path.join(iDir, name), 'utf8')
        const parsed = JSON.parse(raw) as Partial<DurableIntentRecord>
        if (
          parsed &&
          parsed.version === 1 &&
          typeof parsed.opId === 'string' &&
          typeof parsed.clientRequestId === 'string' &&
          typeof parsed.dedupKey === 'string' &&
          typeof parsed.putUrl === 'string'
        ) {
          out.push(parsed as DurableIntentRecord)
        }
      } catch {
        orca.log(`Skipping unreadable intent record: ${name}`)
      }
    }
    return out
  }

  async function copyIntentsDir(srcDir: string, dstDir: string): Promise<void> {
    const srcIntents = intentsDirPath(srcDir)
    let entries: string[]
    try {
      entries = await fs.readdir(srcIntents)
    } catch {
      return
    }
    const jsonFiles = entries.filter((name) => name.endsWith('.json'))
    if (jsonFiles.length === 0) return
    const dstIntents = intentsDirPath(dstDir)
    await fs.mkdir(dstIntents, { recursive: true, mode: 0o700 })
    for (const name of jsonFiles) {
      const content = await fs.readFile(path.join(srcIntents, name), 'utf8')
      await writeFileAtomic(path.join(dstIntents, name), content)
    }
  }

  async function copyBlobsRaw(srcDir: string, dstDir: string, items: StoredShare[]): Promise<StoredShare[]> {
    const dstBlobs = path.join(dstDir, BLOBS_DIRNAME)
    await fs.mkdir(dstBlobs, { recursive: true, mode: 0o700 })
    const out: StoredShare[] = []
    for (const item of items) {
      const normalized = normalizeLegacyItem(item)
      if (normalized.mode === 'http-put' || !normalized.payloadKey) {
        out.push({ ...normalized, payloadBytes: 0 })
        continue
      }
      if (normalized.payloadFormat === 'blob') {
        const srcDat = blobContentPath(srcDir, normalized.payloadKey)
        const dstDat = blobContentPath(dstDir, normalized.payloadKey)
        if (!(await exists(srcDat))) {
          throw new StoreError('storageFailed', `Missing source blob during migration: ${normalized.payloadKey}`)
        }
        await fs.copyFile(srcDat, dstDat)
        const st = await fs.stat(dstDat)
        let turnsBytes = 0
        if (normalized.hasTurns) {
          const srcTurns = blobTurnsPath(srcDir, normalized.payloadKey)
          const dstTurns = blobTurnsPath(dstDir, normalized.payloadKey)
          if (await exists(srcTurns)) {
            await fs.copyFile(srcTurns, dstTurns)
            turnsBytes = (await fs.stat(dstTurns)).size
          }
        }
        out.push({
          ...normalized,
          size: st.size,
          turnsBytes,
          payloadBytes: st.size + turnsBytes
        })
      } else {
        // Legacy v0.7.1 JSON blob decoded one record at a time into raw v2 blob files
        const rawJson = await fs.readFile(legacyPayloadPath(srcDir, normalized.payloadKey), 'utf8')
        const parsed = JSON.parse(rawJson) as { content?: string; turns?: unknown[] }
        const contentText = typeof parsed.content === 'string' ? parsed.content : ''
        const newKey = crypto.randomBytes(16).toString('hex')
        await writeFileAtomic(blobContentPath(dstDir, newKey), contentText)
        const size = Buffer.byteLength(contentText, 'utf8')
        let turnsBytes = 0
        let hasTurns = false
        if (Array.isArray(parsed.turns) && parsed.turns.length > 0) {
          const turnsText = JSON.stringify(parsed.turns)
          await writeFileAtomic(blobTurnsPath(dstDir, newKey), turnsText)
          turnsBytes = Buffer.byteLength(turnsText, 'utf8')
          hasTurns = true
        }
        out.push({
          ...publicRecord(normalized),
          payloadKey: newKey,
          payloadFormat: 'blob',
          ...(hasTurns ? { hasTurns: true } : {}),
          size,
          turnsBytes,
          payloadBytes: size + turnsBytes
        })
      }
    }
    return out
  }

  async function isDirEmptyIgnoringOwner(dir: string): Promise<boolean> {
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw err
    }
    return entries.every((name) => name === OWNER_FILENAME)
  }

  async function upgradeLegacyRecordsToV2(
    targetDir: string,
    legacyItems: StoredShare[],
    legacyDir: string,
    legacyIndexKey: string | null
  ): Promise<StoredShare[]> {
    const blobsDir = path.join(targetDir, BLOBS_DIRNAME)
    await fs.mkdir(blobsDir, { recursive: true, mode: 0o700 })
    const migrated: StoredShare[] = []

    for (const rawItem of legacyItems) {
      const item = normalizeLegacyItem(rawItem)
      if (item.mode === 'http-put') {
        migrated.push({ ...publicRecord(item), payloadBytes: 0 })
        continue
      }
      let contentText = typeof item.content === 'string' ? item.content : undefined
      let turns = item.turns
      if (contentText === undefined && item.payloadKey && isValidKey(item.payloadKey)) {
        const src = item.payloadFormat === 'blob'
          ? blobContentPath(legacyDir, item.payloadKey)
          : legacyPayloadPath(legacyDir, item.payloadKey)
        if (await exists(src)) {
          if (item.payloadFormat === 'blob') {
            contentText = await fs.readFile(src, 'utf8')
            if (item.hasTurns && (await exists(blobTurnsPath(legacyDir, item.payloadKey)))) {
              const rawT = await fs.readFile(blobTurnsPath(legacyDir, item.payloadKey), 'utf8')
              turns = JSON.parse(rawT) as StoredShare['turns']
            }
          } else {
            const parsed = JSON.parse(await fs.readFile(src, 'utf8')) as { content?: string; turns?: StoredShare['turns'] }
            contentText = parsed.content
            turns = parsed.turns
          }
        }
      }
      if (typeof contentText !== 'string') continue
      const key = crypto.randomBytes(16).toString('hex')
      await writeFileAtomic(blobContentPath(targetDir, key), contentText)
      const size = Buffer.byteLength(contentText, 'utf8')
      let turnsBytes = 0
      let hasTurns = false
      if (Array.isArray(turns) && turns.length > 0) {
        const turnsJson = JSON.stringify(turns)
        await writeFileAtomic(blobTurnsPath(targetDir, key), turnsJson)
        turnsBytes = Buffer.byteLength(turnsJson, 'utf8')
        hasTurns = true
      }
      const contentHash = item.contentHash || createNormalizedHasher().digest()
      migrated.push({
        ...publicRecord(item),
        contentHash: item.contentHash || (() => {
          const h = createNormalizedHasher()
          h.updateText(contentText)
          return h.digest()
        })(),
        payloadKey: key,
        payloadFormat: 'blob',
        ...(hasTurns ? { hasTurns: true } : {}),
        size,
        turnsBytes,
        payloadBytes: size + turnsBytes
      })
      void contentHash
    }

    await writeIndexAtomic(targetDir, migrated)
    const nextPointer: StoragePointer = { version: 2, dir: targetDir, index: INDEX_FILENAME }
    await orca.storage.set(STORAGE_ITEMS, nextPointer as unknown as Parameters<typeof orca.storage.set>[1])

    // Read back pointer to confirm V2 switch BEFORE deleting any legacy keys/files
    const readBack = await orca.storage.get(STORAGE_ITEMS)
    if (!isStoragePointer(readBack) || !(await isSamePhysicalDir(readBack.dir, targetDir))) {
      throw new StoreError('storageFailed', 'Failed to verify Orca storage pointer after legacy upgrade')
    }

    // Confirmed switch: clean legacy index/json files
    if (legacyIndexKey && isValidKey(legacyIndexKey)) {
      await fs.rm(legacyPayloadPath(legacyDir, legacyIndexKey), { force: true }).catch(() => {})
    }
    for (const rawItem of legacyItems) {
      if (rawItem.payloadKey && isValidKey(rawItem.payloadKey) && rawItem.payloadFormat !== 'blob') {
        await fs.rm(legacyPayloadPath(legacyDir, rawItem.payloadKey), { force: true }).catch(() => {})
      }
    }
    return migrated
  }

  function failClosedError(): StoreError {
    return new StoreError(storageErrorCode ?? 'indexCorrupt', storageError ?? 'Share storage is not initialized', { dir: activeDir })
  }

  async function init(policy: StoragePolicy): Promise<{ intents: DurableIntentRecord[] }> {
    return withMutationMutex(async () => {
      maxStagingBytes = policy.maxStagingBytes
      storageError = undefined
      storageErrorCode = undefined
      const targetDir = path.resolve(policy.directory)
      const fallbackDir = path.resolve(defaultDirectory)

      try {
        const pointerValue = await orca.storage.get(STORAGE_ITEMS)

        // Class 1 & Class 4 post-switch cleanup: authoritative V2 pointer exists
        if (isStoragePointer(pointerValue)) {
          const ptrDir = path.resolve(pointerValue.dir)
          activeDir = ptrDir
          heldOwner = await acquireOwnerLock(ptrDir)
          const loaded = await readDiskIndexStrict(ptrDir)
          if (loaded === 'missing') {
            throw new StoreError('indexCorrupt', `Missing index.json in ${ptrDir}`, { dir: ptrDir })
          }

          // Check if a previous migration already switched pointer to B (ptrDir) and left B/.migration-pending.json
          const marker = await readMigrationMarker(ptrDir)
          if (marker && (await isSamePhysicalDir(marker.targetDir, ptrDir))) {
            const srcDir = path.resolve(marker.sourceDir)
            if (!(await isSamePhysicalDir(srcDir, ptrDir)) && (await exists(srcDir))) {
              const srcMarker = await readMigrationMarker(srcDir)
              if (srcMarker && srcMarker.migrationId === marker.migrationId) {
                try {
                  const srcLock = await acquireOwnerLock(srcDir)
                  await retireSourceDirectory(srcDir, marker.migrationId, srcLock, ptrDir)
                } catch {
                  // Leave marker for manual review / next startup if old dir is locked
                }
              } else {
                // Never touch an unrelated A; just clear B's stale marker with a log warning
                orca.log(`Migration cleanup skipped: source ${srcDir} lacks matching marker ${marker.migrationId}`)
                await fs.rm(migrationPendingPath(ptrDir), { force: true }).catch(() => {})
              }
            } else {
              await fs.rm(migrationPendingPath(ptrDir), { force: true }).catch(() => {})
            }
          }

          const normalized = loaded.map(normalizeLegacyItem)
          replaceSnapshot(ptrDir, normalized, policy.expireHours)
          const intents = await readIntentsFromDir(ptrDir)
          if (!(await exists(initPendingPath(ptrDir))) && !(await readMigrationMarker(ptrDir))) {
            await sweepDirectoryArtifacts(ptrDir, normalized)
          }
          return { intents }
        }

        // Class 3: Legacy v0.7.1 staged JSON index key
        if (isValidKey(pointerValue)) {
          activeDir = targetDir
          heldOwner = await acquireOwnerLock(targetDir)
          const legacyPath = legacyPayloadPath(fallbackDir, pointerValue)
          if (!(await exists(legacyPath))) {
            throw new StoreError('indexCorrupt', `Missing legacy index file ${legacyPath}`, { dir: fallbackDir })
          }
          let raw: unknown
          try {
            raw = JSON.parse(await fs.readFile(legacyPath, 'utf8'))
          } catch (parseErr) {
            throw new StoreError('indexCorrupt', `Malformed legacy index JSON: ${String(parseErr)}`, { dir: fallbackDir })
          }
          if (!Array.isArray(raw)) {
            throw new StoreError('indexCorrupt', `Malformed legacy index file ${legacyPath}`, { dir: fallbackDir })
          }
          const migrated = await upgradeLegacyRecordsToV2(targetDir, raw as StoredShare[], fallbackDir, pointerValue)
          replaceSnapshot(targetDir, migrated, policy.expireHours)
          const intents = await readIntentsFromDir(targetDir)
          await sweepDirectoryArtifacts(targetDir, migrated)
          return { intents }
        }

        // Class 3: Legacy v0.7.0 inline array
        if (Array.isArray(pointerValue) && pointerValue.length > 0) {
          activeDir = targetDir
          heldOwner = await acquireOwnerLock(targetDir)
          const migrated = await upgradeLegacyRecordsToV2(targetDir, pointerValue as unknown as StoredShare[], fallbackDir, null)
          replaceSnapshot(targetDir, migrated, policy.expireHours)
          const intents = await readIntentsFromDir(targetDir)
          await sweepDirectoryArtifacts(targetDir, migrated)
          return { intents }
        }

        // Fail closed on any unrecognized/corrupt non-empty Orca storage pointer instead of overwriting it!
        if (
          pointerValue !== undefined &&
          pointerValue !== null &&
          !(Array.isArray(pointerValue) && pointerValue.length === 0)
        ) {
          throw new StoreError('indexCorrupt', 'Unrecognized Orca storage pointer schema', { dir: targetDir })
        }

        // Class 2: First initialization (no pointer) — finish interrupted .init-pending if valid index exists
        activeDir = targetDir
        heldOwner = await acquireOwnerLock(targetDir)
        const hasInitPending = await exists(initPendingPath(targetDir))
        const existingIndex = await readDiskIndexStrict(targetDir)

        if (existingIndex !== 'missing') {
          if (hasInitPending) {
            const ptr: StoragePointer = { version: 2, dir: targetDir, index: INDEX_FILENAME }
            await orca.storage.set(STORAGE_ITEMS, ptr as unknown as Parameters<typeof orca.storage.set>[1])
            await fs.rm(initPendingPath(targetDir), { force: true }).catch(() => {})
            const normalized = existingIndex.map(normalizeLegacyItem)
            replaceSnapshot(targetDir, normalized, policy.expireHours)
            return { intents: await readIntentsFromDir(targetDir) }
          }
          if (policy.explicitDirectory) {
            const ptr: StoragePointer = { version: 2, dir: targetDir, index: INDEX_FILENAME }
            await orca.storage.set(STORAGE_ITEMS, ptr as unknown as Parameters<typeof orca.storage.set>[1])
            const normalized = existingIndex.map(normalizeLegacyItem)
            replaceSnapshot(targetDir, normalized, policy.expireHours)
            const intents = await readIntentsFromDir(targetDir)
            await sweepDirectoryArtifacts(targetDir, normalized)
            return { intents }
          }
          // Safe recovery when an uninstall/reinstall cleared Orca's storage.json pointer while leaving a valid V2 archive
          // in the default directory. Never overwrites data, refuses interrupted migrations and invalid schemas, and skips
          // orphan artifact sweeping on this first re-link startup.
          const isValidStoredItem = (item: unknown): item is StoredShare => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return false
            const rec = item as Record<string, unknown>
            return (
              typeof rec.id === 'string' &&
              rec.id.length > 0 &&
              typeof rec.group === 'string' &&
              typeof rec.filename === 'string' &&
              typeof rec.createdAt === 'number' &&
              Number.isFinite(rec.createdAt)
            )
          }
          let hasMigrationMarker = false
          try {
            await fs.stat(migrationPendingPath(targetDir))
            hasMigrationMarker = true
          } catch (statErr) {
            if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') hasMigrationMarker = true
          }
          if (!hasMigrationMarker && existingIndex.every(isValidStoredItem)) {
            const ptr: StoragePointer = { version: 2, dir: targetDir, index: INDEX_FILENAME }
            await orca.storage.set(STORAGE_ITEMS, ptr as unknown as Parameters<typeof orca.storage.set>[1])
            const normalized = existingIndex.map(normalizeLegacyItem)
            replaceSnapshot(targetDir, normalized, policy.expireHours)
            orca.log(`Re-linked existing SharePod archive in ${targetDir} (${normalized.length} items)`)
            return { intents: await readIntentsFromDir(targetDir) }
          }
          throw new StoreError('indexCorrupt', `Existing index.json found in ${targetDir} without Orca pointer`, { dir: targetDir })
        }

        await writeFileAtomic(initPendingPath(targetDir), JSON.stringify({ version: 1, createdAt: nowFn() }))
        await fs.mkdir(path.join(targetDir, BLOBS_DIRNAME), { recursive: true, mode: 0o700 })
        await writeIndexAtomic(targetDir, [])
        const ptr: StoragePointer = { version: 2, dir: targetDir, index: INDEX_FILENAME }
        await orca.storage.set(STORAGE_ITEMS, ptr as unknown as Parameters<typeof orca.storage.set>[1])
        await fs.rm(initPendingPath(targetDir), { force: true }).catch(() => {})
        replaceSnapshot(targetDir, [], policy.expireHours)
        return { intents: [] }
      } catch (err) {
        if (err instanceof StoreError) {
          storageError = err.message
          storageErrorCode = err.code
          throw err
        }
        storageError = String(err)
        storageErrorCode = 'storageFailed'
        throw new StoreError('storageFailed', storageError, { dir: activeDir })
      }
    })
  }

  async function reserveExternalStaging(initialBytes: number, dir = activeDir): Promise<StagingReservation> {
    const needed = Math.max(0, Math.floor(initialBytes))
    await checkDiskSpace(dir, needed)
    reserveStagingBytes(needed)
    let reserved = needed
    let released = false
    return {
      update(nextBytes: number) {
        if (released) return
        const target = Math.max(0, Math.floor(nextBytes))
        if (target > reserved) {
          reserveStagingBytes(target - reserved)
          reserved = target
        } else if (target < reserved) {
          releaseStagingBytes(reserved - target)
          reserved = target
        }
      },
      release() {
        if (released) return
        released = true
        releaseStagingBytes(reserved)
        reserved = 0
      }
    }
  }

  async function beginStage(stageOpts: {
    policy: StoragePolicy
    estimatedBytes?: number
    allowEmpty?: boolean
  }): Promise<StagedWriter> {
    if (closing) throw new StoreError('shuttingDown', 'Worker is shutting down')
    if (state !== 'ACTIVE') {
      throw new StoreError('migrationInProgress', 'Storage migration is in progress')
    }
    if (storageError || !heldOwner) {
      throw failClosedError()
    }
    const gen = activeGeneration
    const dir = activeDir
    const est = Math.max(0, Math.floor(stageOpts.estimatedBytes || 0))
    await checkDiskSpace(dir, est)
    reserveStagingBytes(est)
    let reserved = est

    const releaseLease = acquireWriteGenLease(gen)
    const stageId = crypto.randomBytes(16).toString('hex')
    const sDir = stagingDirPath(dir)
    const dataPath = path.join(sDir, `${stageId}.dat`)
    const turnsPath = path.join(sDir, `${stageId}.turns.json`)

    let dataHandle: fs.FileHandle | null = null
    let turnsHandle: fs.FileHandle | null = null
    try {
      await fs.mkdir(sDir, { recursive: true, mode: 0o700 })
      dataHandle = await fs.open(dataPath, 'wx', 0o600)
    } catch (err) {
      releaseStagingBytes(reserved)
      releaseLease()
      throw new StoreError('storageFailed', String(err), { dir })
    }

    const hasher = createNormalizedHasher()
    let dataBytes = 0
    let turnsBytes = 0
    let closed = false
    let leaseTransferred = false
    let writeChain = Promise.resolve()

    const accountWrite = (extra: number) => {
      const totalWritten = dataBytes + turnsBytes + extra
      if (totalWritten > reserved) {
        reserveStagingBytes(totalWritten - reserved)
        reserved = totalWritten
      }
    }

    const cleanupFiles = async () => {
      if (dataHandle) {
        await dataHandle.close().catch(() => {})
        dataHandle = null
      }
      if (turnsHandle) {
        await turnsHandle.close().catch(() => {})
        turnsHandle = null
      }
      await fs.rm(dataPath, { force: true }).catch(() => {})
      await fs.rm(turnsPath, { force: true }).catch(() => {})
    }

    const abort = async () => {
      if (closed) return
      closed = true
      await writeChain.catch(() => {})
      await cleanupFiles()
      releaseStagingBytes(reserved)
      reserved = 0
      if (!leaseTransferred) {
        releaseLease()
      }
    }

    const writer: StagedWriter = {
      id: stageId,
      generation: gen,
      getWrittenBytes: () => dataBytes + turnsBytes,
      write(chunk) {
        const next = writeChain.then(async () => {
          if (closed || !dataHandle) throw new StoreError('storageFailed', 'Stage writer closed')
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          if (!buf.length) return
          accountWrite(buf.length)
          await writeFullBuffer(dataHandle, buf)
          hasher.update(chunk)
          dataBytes += buf.length
        })
        writeChain = next.then(() => {}, () => {})
        return next
      },
      writeTurns(chunk) {
        const next = writeChain.then(async () => {
          if (closed) throw new StoreError('storageFailed', 'Stage writer closed')
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          if (!buf.length) return
          accountWrite(buf.length)
          if (!turnsHandle) {
            turnsHandle = await fs.open(turnsPath, 'wx', 0o600)
          }
          await writeFullBuffer(turnsHandle, buf)
          turnsBytes += buf.length
        })
        writeChain = next.then(() => {}, () => {})
        return next
      },
      async finalize(finOpts = {}) {
        await writeChain
        if (closed) throw new StoreError('storageFailed', 'Stage writer already finalized or aborted')
        closed = true
        if (dataHandle) {
          await dataHandle.sync().catch(() => {})
          await dataHandle.close()
          dataHandle = null
        }
        if (turnsHandle) {
          await turnsHandle.sync().catch(() => {})
          await turnsHandle.close()
          turnsHandle = null
        }

        const allowEmpty = finOpts.allowEmpty ?? stageOpts.allowEmpty ?? false
        let finalHash: string
        if (finOpts.contentHash) {
          finalHash = finOpts.contentHash
        } else {
          const digest = hasher.digestOrNull()
          if (digest === null) {
            if (!allowEmpty) {
              await cleanupFiles()
              releaseStagingBytes(reserved)
              reserved = 0
              releaseLease()
              throw new StoreError('emptyContent', 'Content is empty')
            }
            finalHash = crypto.createHash('sha256').update('', 'utf8').digest('hex')
          } else {
            finalHash = digest
          }
        }

        // Shrink reservation down to exact written bytes (zero double-counting!)
        const actualBytes = dataBytes + turnsBytes
        if (actualBytes < reserved) {
          releaseStagingBytes(reserved - actualBytes)
          reserved = actualBytes
        }

        leaseTransferred = true
        let discarded = false
        const staged: StagedContent & { _dataPath: string; _turnsPath: string; _dir: string; _releaseOwnership: () => void } = {
          id: stageId,
          generation: gen,
          size: dataBytes,
          turnsSize: turnsBytes,
          contentHash: finalHash,
          hasTurns: turnsBytes > 0,
          _dataPath: dataPath,
          _turnsPath: turnsPath,
          _dir: dir,
          _releaseOwnership() {
            if (discarded) return
            discarded = true
            releaseStagingBytes(reserved)
            reserved = 0
            releaseLease()
          },
          openRead: async () => createReadStream(dataPath),
          ...(turnsBytes > 0 ? { openTurnsRead: async () => createReadStream(turnsPath) } : {}),
          async discard() {
            if (discarded) return
            discarded = true
            await fs.rm(dataPath, { force: true }).catch(() => {})
            if (turnsBytes > 0) await fs.rm(turnsPath, { force: true }).catch(() => {})
            releaseStagingBytes(reserved)
            reserved = 0
            releaseLease()
          }
        }
        return staged
      },
      abort
    }
    return writer
  }

  function applyRetention(
    items: StoredShare[],
    maxStorageBytes: number,
    expireHours: number,
    now: number,
    protectedId?: string
  ): { kept: StoredShare[]; removed: StoredShare[]; expiredCount: number; evictedCount: number } {
    const active: StoredShare[] = []
    const removed: StoredShare[] = []
    let expiredCount = 0

    for (const item of items) {
      if (item.id !== protectedId && isShareExpired(item, expireHours, now)) {
        expiredCount += 1
        removed.push(item)
        continue
      }
      active.push(item)
    }

    let evictedCount = 0
    if (maxStorageBytes > 0) {
      let totalLocal = active.reduce((sum, item) => sum + itemLocalBytes(item), 0)
      // Evict oldest builtin-lan records first, never evicting the protected incoming record
      for (let i = active.length - 1; i >= 0 && totalLocal > maxStorageBytes; i--) {
        const cand = active[i]
        if (cand.id === protectedId || cand.mode !== 'builtin-lan') continue
        totalLocal -= itemLocalBytes(cand)
        active.splice(i, 1)
        removed.push(cand)
        evictedCount += 1
      }
    }

    return { kept: active, removed, expiredCount, evictedCount }
  }

  async function commit(staged: StagedContent, spec: CommitSpec): Promise<CommitResult> {
    const internal = staged as StagedContent & {
      _dataPath?: string
      _turnsPath?: string
      _dir?: string
      _releaseOwnership?: () => void
    }
    return withMutationMutex(async () => {
      if (closing) throw new StoreError('shuttingDown', 'Worker is shutting down')
      if (storageError || !heldOwner) throw failClosedError()
      if (state !== 'ACTIVE' && state !== 'DRAINING') {
        throw new StoreError('migrationInProgress', 'Storage migration is in progress')
      }
      if (staged.generation !== activeGeneration) {
        throw new StoreError('migrationInProgress', 'Staged content belongs to a previous storage generation')
      }

      const now = spec.policy.now ?? nowFn()
      const dir = activeDir
      const activeOnly = currentItems.filter((item) => !isShareExpired(item, spec.policy.expireHours, now))
      const expiredOnCommit = currentItems.filter((item) => isShareExpired(item, spec.policy.expireHours, now))

      // Re-check deduplication under mutation mutex (excluding legacy-unknown external records)
      const normDestKey = normalizeDedupDestKey(spec.mode, spec.destKey)
      if (spec.mode === 'builtin-lan' || normDestKey !== LEGACY_UNKNOWN_DEST_KEY) {
        const dup = activeOnly.find(
          (item) =>
            item.mode === spec.mode &&
            item.format === spec.format &&
            normalizeDedupDestKey(item.mode, item.destKey) === normDestKey &&
            item.contentHash === staged.contentHash
        )
        if (dup) {
          if (spec.mode === 'http-put' && spec.intentOpId) {
            await fs.rm(intentFilePath(dir, spec.intentOpId), { force: true }).catch(() => {})
          }
          await staged.discard()
          return {
            deduplicated: true,
            record: publicRecord(dup, { expireHours: spec.policy.expireHours }),
            stored: dup,
            evictedCount: 0
          }
        }
      }

      if (spec.mode === 'http-put') {
        // Branch B — Metadata-only commit (ZERO local payload retention, bypasses maxStorageMb & eviction)
        if (
          activeOnly.some(
            (x) =>
              (x.group === spec.group && x.filename === spec.filename) ||
              (Boolean(spec.putUrl) && x.mode === 'http-put' && x.putUrl === spec.putUrl)
          )
        ) {
          throw new StoreError('destinationConflict', `Destination collision for ${spec.group}/${spec.filename}`)
        }
        const stored: StoredShare = {
          id: spec.id,
          group: spec.group,
          filename: spec.filename,
          format: spec.format,
          mode: 'http-put',
          url: spec.url,
          rawUrl: spec.rawUrl,
          downloadUrl: spec.downloadUrl,
          size: staged.size,
          createdAt: spec.createdAt,
          contentHash: staged.contentHash,
          destKey: normDestKey,
          ...(spec.putUrl ? { putUrl: spec.putUrl } : {}),
          ...(spec.truncated ? { truncated: true } : {}),
          sourceKind: spec.sourceKind,
          ...(spec.chatMeta ? { chatMeta: spec.chatMeta } : {}),
          payloadBytes: 0
        }
        const nextItems = sortStoredItems([stored, ...activeOnly])
        await writeIndexAtomic(dir, nextItems)
        if (spec.intentOpId) {
          await fs.rm(intentFilePath(dir, spec.intentOpId), { force: true }).catch(() => {})
        }
        replaceSnapshot(dir, nextItems, spec.policy.expireHours)
        for (const old of expiredOnCommit) scheduleBlobRetirement(dir, old)
        await staged.discard()
        return {
          deduplicated: false,
          record: publicRecord(stored, { expireHours: spec.policy.expireHours }),
          stored,
          evictedCount: 0
        }
      }

      // Branch A — builtin-lan (pre-eviction individual admission check FIRST!)
      const incomingBytes = staged.size + staged.turnsSize
      if (spec.policy.maxStorageBytes > 0 && incomingBytes > spec.policy.maxStorageBytes) {
        throw new StoreError('exceedsStorageLimit', `Content exceeds quota (${incomingBytes} > ${spec.policy.maxStorageBytes})`, {
          sizeMb: (incomingBytes / (1024 * 1024)).toFixed(1),
          maxMb: Math.floor(spec.policy.maxStorageBytes / (1024 * 1024))
        })
      }

      // Collision check: regenerate random ID/filename suffix rather than overwriting an unrelated share
      let finalId = spec.id
      let finalFilename = spec.filename
      let attempts = 0
      while (activeOnly.some((x) => x.group === spec.group && x.filename === finalFilename)) {
        attempts += 1
        if (attempts > 16) {
          throw new StoreError('storageFailed', 'Could not allocate unique filename')
        }
        finalId = crypto.randomBytes(4).toString('hex')
        finalFilename = spec.buildFilename
          ? spec.buildFilename(finalId)
          : `${finalFilename.replace(/\.[^.]+$/, '')}-${finalId.slice(0, 6)}${path.extname(finalFilename)}`
      }
      const urls = spec.buildUrls
        ? spec.buildUrls(spec.group, finalFilename)
        : { url: spec.url, rawUrl: spec.rawUrl, downloadUrl: spec.downloadUrl }

      const blobsDir = path.join(dir, BLOBS_DIRNAME)
      await fs.mkdir(blobsDir, { recursive: true, mode: 0o700 })
      const blobKey = crypto.randomBytes(16).toString('hex')
      const dstDat = blobContentPath(dir, blobKey)
      const dstTurns = blobTurnsPath(dir, blobKey)
      const movedPaths: string[] = []

      try {
        await renameWithRetry(internal._dataPath!, dstDat)
        movedPaths.push(dstDat)
        if (staged.hasTurns && internal._turnsPath) {
          await renameWithRetry(internal._turnsPath, dstTurns)
          movedPaths.push(dstTurns)
        }
      } catch (err) {
        for (const p of movedPaths) {
          await fs.rm(p, { force: true }).catch(() => {})
        }
        throw err
      }

      const stored: StoredShare = {
        id: finalId,
        group: spec.group,
        filename: finalFilename,
        format: spec.format,
        mode: 'builtin-lan',
        url: urls.url,
        rawUrl: urls.rawUrl,
        downloadUrl: urls.downloadUrl,
        size: staged.size,
        createdAt: spec.createdAt,
        contentHash: staged.contentHash,
        ...(spec.truncated ? { truncated: true } : {}),
        sourceKind: spec.sourceKind,
        ...(spec.chatMeta ? { chatMeta: spec.chatMeta } : {}),
        payloadKey: blobKey,
        payloadFormat: 'blob',
        ...(staged.hasTurns ? { hasTurns: true } : {}),
        turnsBytes: staged.turnsSize,
        payloadBytes: incomingBytes
      }

      const retention = applyRetention(
        [stored, ...activeOnly],
        spec.policy.maxStorageBytes,
        spec.policy.expireHours,
        now,
        finalId
      )
      const nextItems = sortStoredItems(retention.kept)
      try {
        await writeIndexAtomic(dir, nextItems)
      } catch (err) {
        // Rename did NOT happen; remove only the unpublished new blobs
        for (const p of movedPaths) {
          await fs.rm(p, { force: true }).catch(() => {})
        }
        throw err
      }

      replaceSnapshot(dir, nextItems, spec.policy.expireHours)
      for (const old of [...expiredOnCommit, ...retention.removed]) {
        scheduleBlobRetirement(dir, old)
      }
      internal._releaseOwnership?.()
      return {
        deduplicated: false,
        record: publicRecord(stored, { expireHours: spec.policy.expireHours }),
        stored,
        evictedCount: retention.evictedCount
      }
    })
  }

  async function remove(id: string, policy: StoragePolicy): Promise<{ ok: boolean; removed: boolean }> {
    return withMutationMutex(async () => {
      if (closing) throw new StoreError('shuttingDown', 'Worker is shutting down')
      if (storageError || !heldOwner) throw failClosedError()
      if (state !== 'ACTIVE') {
        throw new StoreError('migrationInProgress', 'Storage migration is in progress')
      }
      const target = currentItems.find((x) => x.id === id)
      if (!target) return { ok: true, removed: false }
      const nextItems = currentItems.filter((x) => x.id !== id)
      await writeIndexAtomic(activeDir, nextItems)
      replaceSnapshot(activeDir, nextItems, policy.expireHours)
      scheduleBlobRetirement(activeDir, target)
      return { ok: true, removed: true }
    })
  }

  async function applyPolicy(policy: StoragePolicy): Promise<{ changed: boolean; expiredCount: number; evictedCount: number }> {
    return withMutationMutex(async () => {
      if (closing) throw new StoreError('shuttingDown', 'Worker is shutting down')
      if (storageError || !heldOwner) throw failClosedError()
      if (state !== 'ACTIVE') {
        throw new StoreError('migrationInProgress', 'Storage migration is in progress')
      }
      const now = policy.now ?? nowFn()
      const res = applyRetention(currentItems, policy.maxStorageBytes, policy.expireHours, now)
      if (res.removed.length === 0) {
        return { changed: false, expiredCount: 0, evictedCount: 0 }
      }
      const nextItems = sortStoredItems(res.kept)
      await writeIndexAtomic(activeDir, nextItems)
      replaceSnapshot(activeDir, nextItems, policy.expireHours)
      for (const old of res.removed) scheduleBlobRetirement(activeDir, old)
      return { changed: true, expiredCount: res.expiredCount, evictedCount: res.evictedCount }
    })
  }

  function makeOpenShare(stored: StoredShare, dir: string, gen: number, expireHours: number): OpenShare | null {
    if (!stored.payloadKey || !isValidKey(stored.payloadKey)) return null
    const refKey = blobRefKey(dir, stored.payloadKey)
    readRefCounts.set(refKey, (readRefCounts.get(refKey) || 0) + 1)
    const releaseGen = acquireReadGenLease(gen)
    const datPath =
      stored.payloadFormat === 'blob'
        ? blobContentPath(dir, stored.payloadKey)
        : legacyPayloadPath(dir, stored.payloadKey)
    const openedStreams = new Set<Readable>()
    let released = false
    const release = async () => {
      if (released) return
      released = true
      for (const s of Array.from(openedStreams)) {
        if (!s.destroyed) s.destroy()
      }
      openedStreams.clear()
      releaseBlobReadRef(refKey)
      releaseGen()
    }
    const openStream = (): Readable => {
      if (released) {
        throw new StoreError('storageFailed', 'Share lease already released')
      }
      const stream = createReadStream(datPath)
      openedStreams.add(stream)
      stream.once('close', () => {
        openedStreams.delete(stream)
        if (openedStreams.size === 0) void release()
      })
      return stream
    }
    return {
      record: publicRecord(stored, { expireHours }),
      size: stored.size,
      openStream,
      hasTurns: Boolean(stored.hasTurns && stored.payloadFormat === 'blob'),
      ...(stored.hasTurns && stored.payloadFormat === 'blob'
        ? {
            openTurnsStream: async () => createReadStream(blobTurnsPath(dir, stored.payloadKey!))
          }
        : {}),
      release
    }
  }

  function openLookup(stored: StoredShare | undefined, optsRead: { expireHours: number; now?: number }): OpenShare | null {
    if (!stored) return null
    const now = optsRead.now ?? nowFn()
    if (isShareExpired(stored, optsRead.expireHours, now)) {
      // Expiration changes effective membership: advance archiveSeq so cursors invalidate cleanly
      archiveSeq += 1
      currentSnapshot = buildSnapshot(
        currentSnapshot.directory,
        currentItems.filter((x) => !isShareExpired(x, optsRead.expireHours, now)),
        optsRead.expireHours
      )
      opts.onArchiveChanged?.()
      return null
    }
    // Synchronously acquire refCount + generation lease BEFORE any await
    return makeOpenShare(stored, currentSnapshot.directory, currentSnapshot.generation, optsRead.expireHours)
  }

  function openByRoute(group: string, filename: string, optsRead: { expireHours: number; now?: number }): OpenShare | null {
    return openLookup(currentSnapshot.byRoute.get(routeKeyFor(group, filename)), optsRead)
  }

  function openById(id: string, optsRead: { expireHours: number; now?: number }): OpenShare | null {
    return openLookup(currentSnapshot.byId.get(id), optsRead)
  }

  async function migrate(
    newPolicy: StoragePolicy,
    migOpts: { signal?: AbortSignal; onPhase?: (phase: 'draining' | 'migrating') => void } = {}
  ): Promise<{ changed: boolean; directory: string }> {
    const run = migrationQueue.then(async () => {
      if (closing) throw new StoreError('shuttingDown', 'Worker is shutting down')
      if (storageError || !heldOwner) throw failClosedError()
      const sourceDir = path.resolve(activeDir)
      const targetDir = path.resolve(newPolicy.directory)
      if (await isSamePhysicalDir(sourceDir, targetDir)) {
        maxStagingBytes = newPolicy.maxStagingBytes
        return { changed: false, directory: sourceDir }
      }

      const [canonSrc, canonDst] = await Promise.all([canonicalPath(sourceDir), canonicalPath(targetDir)])
      if (isNestedPath(canonSrc, canonDst)) {
        throw new StoreError('migrationRejected', `Nested source/target directories are not allowed: ${targetDir}`, {
          dir: targetDir
        })
      }

      // Phase 1: DRAINING — WITHOUT holding mutationMutex! Existing write leases finish committing;
      // stalled read downloads do NOT block DRAINING (directory retirement waits for read leases separately).
      state = 'DRAINING'
      migOpts.onPhase?.('draining')
      const drainingGen = activeGeneration
      try {
        await waitForWriteGenLeasesZero(drainingGen, migOpts.signal)
      } catch (err) {
        if (!closing && state === 'DRAINING') state = 'ACTIVE'
        throw err
      }

      // Phase 2: MIGRATING — NOW acquire mutationMutex (zero deadlock!)
      return withMutationMutex(async () => {
        if (closing) {
          state = 'CLOSING'
          throw new StoreError('shuttingDown', 'Worker is shutting down')
        }
        if (state !== 'DRAINING') {
          throw new StoreError('migrationRejected', 'Migration state changed before lock acquisition', { dir: targetDir })
        }
        state = 'MIGRATING'
        migOpts.onPhase?.('migrating')

        let targetLock: HeldOwnerLock | null = null
        try {
          targetLock = await acquireOwnerLock(targetDir)
          const srcMarkerExisting = await readMigrationMarker(sourceDir)
          const dstMarkerExisting = await readMigrationMarker(targetDir)
          const dstEmpty = await isDirEmptyIgnoringOwner(targetDir)

          // Ordered 7-step marker sequence (handles lone A, matching A+B, and fails closed on lone/mismatched B!)
          let migrationId: string
          if (dstEmpty) {
            migrationId = crypto.randomBytes(12).toString('hex')
          } else if (
            srcMarkerExisting &&
            dstMarkerExisting &&
            srcMarkerExisting.migrationId === dstMarkerExisting.migrationId &&
            (await isSamePhysicalDir(dstMarkerExisting.sourceDir, sourceDir)) &&
            (await isSamePhysicalDir(dstMarkerExisting.targetDir, targetDir))
          ) {
            // Safe resume/clean of interrupted migration copy into B
            migrationId = srcMarkerExisting.migrationId
            await fs.rm(path.join(targetDir, BLOBS_DIRNAME), { recursive: true, force: true }).catch(() => {})
            await fs.rm(path.join(targetDir, INTENTS_DIRNAME), { recursive: true, force: true }).catch(() => {})
            await fs.rm(indexFilePath(targetDir), { force: true }).catch(() => {})
          } else {
            throw new StoreError('migrationRejected', `Destination directory is already populated: ${targetDir}`, {
              dir: targetDir
            })
          }

          const ptrNow = await orca.storage.get(STORAGE_ITEMS)
          const marker: MigrationMarker = {
            version: 1,
            migrationId,
            sourceDir: canonSrc,
            targetDir: canonDst,
            sourcePointerFingerprint: pointerFingerprint(isStoragePointer(ptrNow) ? ptrNow : null),
            startedAt: nowFn()
          }
          // Step 1: Write A/.migration-pending.json
          await writeFileAtomic(migrationPendingPath(sourceDir), JSON.stringify(marker))
          // Step 2: Write B/.migration-pending.json
          await writeFileAtomic(migrationPendingPath(targetDir), JSON.stringify(marker))

          // Step 3: Reserve disk space + copy raw V2 blobs + .intents/*.json + B/index.json
          const copyEstimate = currentItems.reduce((sum, it) => sum + itemLocalBytes(it), 0)
          await checkDiskSpace(targetDir, copyEstimate)
          const migReservation = await reserveExternalStaging(copyEstimate, targetDir)
          let copiedItems: StoredShare[]
          try {
            copiedItems = await copyBlobsRaw(sourceDir, targetDir, currentItems)
            await copyIntentsDir(sourceDir, targetDir)
            await writeIndexAtomic(targetDir, copiedItems)
          } finally {
            migReservation.release()
          }

          // Step 4: Switch Orca pointer and READ BACK to confirm authority
          const nextPtr: StoragePointer = { version: 2, dir: targetDir, index: INDEX_FILENAME }
          let pointerWriteError: unknown = null
          try {
            await orca.storage.set(STORAGE_ITEMS, nextPtr as unknown as Parameters<typeof orca.storage.set>[1])
          } catch (err) {
            pointerWriteError = err
          }

          let verified: unknown
          try {
            verified = await orca.storage.get(STORAGE_ITEMS)
          } catch {
            // Ambiguous & unreadable -> preserve BOTH A and B!
            storageError = `Indeterminate storage pointer after migration from ${sourceDir} to ${targetDir}; both directories preserved`
            throw new StoreError('migrationRejected', storageError, { dir: targetDir })
          }

          if (!isStoragePointer(verified)) {
            storageError = `Indeterminate storage pointer after migration; both directories preserved`
            throw new StoreError('migrationRejected', storageError, { dir: targetDir })
          }
          if (await isSamePhysicalDir(verified.dir, sourceDir)) {
            // Pointer remained on A -> A stays authoritative
            throw new StoreError(
              'migrationRejected',
              `Pointer remained on source directory: ${String(pointerWriteError || 'not updated')}`,
              { dir: targetDir }
            )
          }
          if (!(await isSamePhysicalDir(verified.dir, targetDir))) {
            storageError = `Unexpected storage pointer ${verified.dir}; both ${sourceDir} and ${targetDir} preserved`
            throw new StoreError('migrationRejected', storageError, { dir: targetDir })
          }

          // Step 5: Confirmed B! Keep B/.migration-pending.json until A is retired (Step 6 -> 7)
          const oldOwner = heldOwner
          activeDir = targetDir
          heldOwner = targetLock
          targetLock = null
          maxStagingBytes = newPolicy.maxStagingBytes
          activeGeneration += 1
          replaceSnapshot(targetDir, copiedItems, newPolicy.expireHours)
          state = 'ACTIVE'

          if (oldOwner) {
            retiredOwners.set(sourceDir, { lock: oldOwner, generation: drainingGen, markerId: migrationId, targetDir })
            void tryRetireOldOwners(drainingGen)
          }
          return { changed: true, directory: targetDir }
        } catch (err) {
          if (targetLock) {
            await releaseOwnerLock(targetLock).catch(() => {})
          }
          if (!closing && !storageError) state = 'ACTIVE'
          throw err
        }
      })
    })
    migrationQueue = run.then(() => {}, () => {})
    return run
  }

  async function writeIntent(intent: DurableIntentRecord): Promise<void> {
    if (closing) throw new StoreError('shuttingDown', 'Worker is shutting down')
    if (storageError || !heldOwner) throw failClosedError()
    await writeFileAtomic(intentFilePath(activeDir, intent.opId), JSON.stringify(intent))
  }

  async function deleteIntent(opId: string): Promise<void> {
    if (!isValidOpId(opId)) return
    await fs.rm(intentFilePath(activeDir, opId), { force: true }).catch(() => {})
  }

  async function resolveIntent(opId: string): Promise<void> {
    return withMutationMutex(async () => {
      if (closing) throw new StoreError('shuttingDown', 'Worker is shutting down')
      if (storageError || !heldOwner) throw failClosedError()
      if (state !== 'ACTIVE') {
        throw new StoreError('migrationInProgress', 'Storage migration is in progress')
      }
      try {
        await fs.rm(intentFilePath(activeDir, opId), { force: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    })
  }

  async function listIntents(): Promise<DurableIntentRecord[]> {
    return readIntentsFromDir(activeDir)
  }

  function hasActiveMutations(): boolean {
    return activeMutationCount > 0
  }

  function waitForMutations(timeoutMs: number): Promise<boolean> {
    if (activeMutationCount === 0) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = mutationIdleWaiters.indexOf(onIdle)
        if (idx >= 0) mutationIdleWaiters.splice(idx, 1)
        resolve(activeMutationCount === 0)
      }, Math.max(0, timeoutMs))
      const onIdle = () => {
        clearTimeout(timer)
        resolve(true)
      }
      mutationIdleWaiters.push(onIdle)
    })
  }

  function beginShutdown(): void {
    closing = true
    state = 'CLOSING'
  }

  async function close(): Promise<void> {
    beginShutdown()
    // NEVER unlink .owner.json while any uncancelled mutation promise is still completing!
    if (activeMutationCount > 0) return
    for (const entry of retiredOwners.values()) {
      await releaseOwnerLock(entry.lock).catch(() => {})
    }
    retiredOwners.clear()
    if (heldOwner) {
      await releaseOwnerLock(heldOwner).catch(() => {})
      heldOwner = null
    }
  }

  return {
    init,
    getSnapshot: () => currentSnapshot,
    getState: () => state,
    getStorageError: () => storageError,
    getStagingUsage: () => stagingReservedBytes,
    getStagingMaxBytes: () => maxStagingBytes,
    setStagingMaxBytes: (bytes: number) => {
      maxStagingBytes = Math.max(0, Math.floor(bytes))
    },
    getActiveLeaseCount: () => (writeGenerationLeases.get(activeGeneration) || 0) + (readGenerationLeases.get(activeGeneration) || 0),
    reserveExternalStaging,
    beginStage,
    commit,
    remove,
    applyPolicy,
    openByRoute,
    openById,
    migrate,
    writeIntent,
    deleteIntent,
    resolveIntent,
    listIntents,
    hasActiveMutations,
    waitForMutations,
    beginShutdown,
    close
  }
}
