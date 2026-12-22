// Browser- & panel-safe envelope-aware, replay-safe, rate-limit-compliant adaptive chunked uploader (SharePod v0.9).
import type {
  OperationSnapshot,
  ShareFormat,
  ShareResult,
  ShareStartInput,
  ShareStatusInput,
  ShareUploadAbortInput,
  ShareUploadBeginInput,
  ShareUploadBeginOutput,
  ShareUploadChunkInput,
  ShareUploadChunkOutput,
  ShareUploadCommitInput
} from './protocol'

export const DIRECT_SHARE_MAX_JSON_BYTES = 96 * 1024
export const DEFAULT_CHUNK_MAX_JSON_BYTES = 96 * 1024
export const MIN_CHUNK_MAX_JSON_BYTES = 4 * 1024
const ENVELOPE_HEADROOM_BYTES = 1024
const DEFAULT_POLL_INTERVAL_MS = 250
const MAX_POLL_INTERVAL_MS = 1000

export interface ShareTextTransport {
  startShare(input: ShareStartInput): Promise<OperationSnapshot>
  beginUpload(input: ShareUploadBeginInput): Promise<ShareUploadBeginOutput>
  sendChunk(input: ShareUploadChunkInput): Promise<ShareUploadChunkOutput>
  commitUpload(input: ShareUploadCommitInput): Promise<OperationSnapshot>
  abortUpload(input: ShareUploadAbortInput): Promise<{ ok: boolean }>
  getStatus(input: ShareStatusInput): Promise<OperationSnapshot>
  cancelOperation(input: { operationId: string }): Promise<{ ok: boolean }>
}

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

export function utf8Encode(text: string): Uint8Array {
  if (utf8Encoder) return utf8Encoder.encode(text)
  const bytes: number[] = []
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes.push(code)
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
        i += 1
        bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
      } else {
        bytes.push(0xef, 0xbf, 0xbd)
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd)
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
  }
  return Uint8Array.from(bytes)
}

export function utf8ByteLength(text: string): number {
  return utf8Encode(text).length
}

// Compact pure-JS SHA-256 (FIPS 180-4) so chunk checksums work identically in Node, browsers, and sandboxed iframes without crypto.subtle.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
])

export function sha256HexUtf8(text: string): string {
  const bytes = utf8Encode(text)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let i = 0; i < paddedLen; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getUint32(i + j * 4, false)
    for (let j = 16; j < 64; j++) {
      const s0 = rotr(w[j - 15], 7) ^ rotr(w[j - 15], 18) ^ (w[j - 15] >>> 3)
      const s1 = rotr(w[j - 2], 17) ^ rotr(w[j - 2], 19) ^ (w[j - 2] >>> 10)
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let j = 0; j < 64; j++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[j] + w[j]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + temp1) >>> 0
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('')
}

function makeUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16)
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff
}

export function isMessageTooLargeError(err: unknown): boolean {
  if (!err) return false
  if (typeof err === 'object' && 'code' in err) {
    const code = String((err as { code?: unknown }).code || '').toLowerCase()
    if (code === 'too_large' || code === 'message_too_large') return true
  }
  const msg = String(err instanceof Error ? err.message : err).toLowerCase()
  return (
    msg.includes('message too large') ||
    msg.includes('too_large') ||
    msg.includes('payload too large') ||
    (msg.includes('too large') && (msg.includes('message') || msg.includes('payload') || msg.includes('ipc') || msg.includes('frame')))
  )
}

function getRateLimitDelayMs(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null
  const obj = err as { code?: unknown; retryAfterMs?: unknown }
  if (String(obj.code || '').toLowerCase() !== 'rate_limited') return null
  const ms = typeof obj.retryAfterMs === 'number' && Number.isFinite(obj.retryAfterMs) ? obj.retryAfterMs : 1000
  // Honor host retryAfterMs WITHOUT clamping to 10s!
  return Math.max(200, Math.floor(ms))
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' }))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Slices the longest prefix of `text.slice(offset)` whose `JSON.stringify(chunk)` UTF-8 byte length
 * does not exceed `maxJsonBytes`, without ever splitting a UTF-16 surrogate pair.
 */
export function sliceJsonBoundedChunk(
  text: string,
  offset: number,
  maxJsonBytes: number
): { chunk: string; nextOffset: number } {
  const remaining = text.length - offset
  if (remaining <= 0) return { chunk: '', nextOffset: offset }
  const budget = Math.max(64, Math.floor(maxJsonBytes))

  const adjustSurrogate = (len: number): number => {
    if (len > 1 && offset + len < text.length && isHighSurrogate(text.charCodeAt(offset + len - 1))) {
      return len - 1
    }
    return len
  }

  let len = adjustSurrogate(Math.min(remaining, budget))
  let chunk = text.slice(offset, offset + len)
  let jsonBytes = utf8ByteLength(JSON.stringify(chunk))

  if (jsonBytes > budget) {
    let low = 1
    let high = len
    let est = Math.max(1, Math.min(len - 1, Math.floor(len * (budget / jsonBytes) * 0.92)))
    est = adjustSurrogate(est)
    const estChunk = text.slice(offset, offset + est)
    const estBytes = utf8ByteLength(JSON.stringify(estChunk))
    if (estBytes <= budget) {
      low = est
      chunk = estChunk
    } else {
      high = est
    }
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      const safeMid = adjustSurrogate(mid)
      if (safeMid <= low) break
      const candidate = text.slice(offset, offset + safeMid)
      if (utf8ByteLength(JSON.stringify(candidate)) <= budget) {
        low = safeMid
        chunk = candidate
      } else {
        high = safeMid - 1
      }
    }
    len = low
    if (len === 1 && offset + 1 < text.length && isHighSurrogate(text.charCodeAt(offset))) {
      len = 2
    }
    chunk = text.slice(offset, offset + len)
  }

  return { chunk, nextOffset: offset + chunk.length }
}

export function isTerminalPhase(phase: OperationSnapshot['phase']): boolean {
  return (
    phase === 'completed' ||
    phase === 'failed' ||
    phase === 'cancelled' ||
    phase === 'interrupted' ||
    phase === 'outcome_unknown' ||
    phase === 'expired_receipt'
  )
}

export async function waitForOperation(
  initial: OperationSnapshot,
  transport: Pick<ShareTextTransport, 'getStatus' | 'cancelOperation'>,
  opts: { signal?: AbortSignal; pollIntervalMs?: number; onSnapshot?: (snap: OperationSnapshot) => void } = {}
): Promise<OperationSnapshot> {
  let snap = initial
  opts.onSnapshot?.(snap)
  let delay = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  let cancelSent = false
  let postAbortPolls = 0

  while (!isTerminalPhase(snap.phase)) {
    if (opts.signal?.aborted) {
      if (!cancelSent) {
        cancelSent = true
        await transport.cancelOperation({ operationId: snap.operationId }).catch(() => {})
      }
      postAbortPolls += 1
      if (postAbortPolls > 5) {
        return { ...snap, phase: 'cancelled' }
      }
      await new Promise((resolve) => setTimeout(resolve, delay))
    } else {
      await sleepAbortable(delay, opts.signal).catch(() => {})
      if (opts.signal?.aborted && !cancelSent) {
        cancelSent = true
        await transport.cancelOperation({ operationId: snap.operationId }).catch(() => {})
      }
    }
    snap = await transport.getStatus({ operationId: snap.operationId })
    opts.onSnapshot?.(snap)
    delay = Math.min(MAX_POLL_INTERVAL_MS, Math.round(delay * 1.25))
  }
  return snap
}

export function operationSnapshotToResult(snap: OperationSnapshot): ShareResult {
  if (snap.result) return snap.result
  if (snap.phase === 'completed') return { ok: true }
  if (snap.phase === 'outcome_unknown') {
    return {
      ok: false,
      outcome: 'outcome_unknown',
      error: snap.error || 'External upload outcome is unknown. Check your server before retrying.'
    }
  }
  if (snap.phase === 'interrupted') {
    return { ok: false, error: 'Operation interrupted by worker restart.' }
  }
  if (snap.phase === 'cancelled') {
    return { ok: false, error: 'Share cancelled.' }
  }
  return { ok: false, error: snap.error || `Operation ended with phase: ${snap.phase}` }
}

export async function shareTextWithChunking(
  input: {
    content: string
    group?: string
    filename?: string
    format?: ShareFormat
    copyUrl?: boolean
    sourceKind?: 'snippet' | 'file'
    clientRequestId?: string
  },
  transport: ShareTextTransport,
  opts: {
    directMaxJsonBytes?: number
    chunkMaxJsonBytes?: number
    signal?: AbortSignal
    onProgress?: (percent: number) => void
    onOperation?: (snap: OperationSnapshot) => void
    pollIntervalMs?: number
  } = {}
): Promise<ShareResult> {
  const content = input.content || ''
  const clientRequestId = input.clientRequestId || makeUuid()
  const directLimit = opts.directMaxJsonBytes ?? DIRECT_SHARE_MAX_JSON_BYTES
  let chunkBudget = opts.chunkMaxJsonBytes ?? DEFAULT_CHUNK_MAX_JSON_BYTES

  // Cheap length check BEFORE running JSON.stringify on potentially huge multi-MB documents!
  const mayTryDirect = content.length <= directLimit
  if (mayTryDirect) {
    const req: ShareStartInput = {
      kind: 'text',
      clientRequestId,
      content,
      ...(input.group ? { group: input.group } : {}),
      ...(input.filename ? { filename: input.filename } : {}),
      ...(input.format ? { format: input.format } : {}),
      ...(input.copyUrl !== undefined ? { copyUrl: input.copyUrl } : {}),
      ...(input.sourceKind ? { sourceKind: input.sourceKind } : {})
    }
    const directBytes = utf8ByteLength(JSON.stringify(req))
    if (directBytes <= directLimit) {
      try {
        const snap = await transport.startShare(req)
        const finalSnap = await waitForOperation(snap, transport, {
          signal: opts.signal,
          pollIntervalMs: opts.pollIntervalMs,
          onSnapshot: opts.onOperation
        })
        return operationSnapshotToResult(finalSnap)
      } catch (err) {
        if (!isMessageTooLargeError(err)) throw err
        chunkBudget = Math.max(MIN_CHUNK_MAX_JSON_BYTES, Math.min(chunkBudget, Math.floor(directBytes / 2)))
      }
    }
  }

  const totalBytes = utf8ByteLength(content)
  const begin = await transport.beginUpload({
    ...(input.group ? { group: input.group } : {}),
    ...(input.filename ? { filename: input.filename } : {}),
    ...(input.format ? { format: input.format } : {}),
    ...(input.copyUrl !== undefined ? { copyUrl: input.copyUrl } : {}),
    ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
    totalBytes,
    clientRequestId
  })
  if (!begin.ok || !begin.uploadId) {
    return { ok: false, error: begin.error || 'Failed to start chunked upload' }
  }
  if (begin.maxChunkBytes && begin.maxChunkBytes > 0) {
    chunkBudget = Math.min(chunkBudget, begin.maxChunkBytes)
  }

  const uploadId = begin.uploadId
  let offset = 0
  let seq = 0
  let rateRetries = 0
  let transientRetries = 0

  try {
    while (offset < content.length) {
      if (opts.signal?.aborted) {
        await transport.abortUpload({ uploadId }).catch(() => {})
        return { ok: false, error: 'Share cancelled.' }
      }
      // Envelope-aware budget leaves headroom for { uploadId, seq, data, sha256 } JSON wrapper
      const payloadBudget = Math.max(256, chunkBudget - ENVELOPE_HEADROOM_BYTES)
      const { chunk, nextOffset } = sliceJsonBoundedChunk(content, offset, payloadBudget)
      if (!chunk) break
      const sha256 = sha256HexUtf8(chunk)
      try {
        const res = await transport.sendChunk({ uploadId, seq, data: chunk, sha256 })
        if (!res.ok) {
          await transport.abortUpload({ uploadId }).catch(() => {})
          return { ok: false, error: res.error || 'Failed to upload content chunk' }
        }
        offset = nextOffset
        seq += 1
        rateRetries = 0
        transientRetries = 0
        if (content.length > 0) {
          // Cap at 99% until detached share.status reports completed!
          opts.onProgress?.(Math.min(99, Math.round((offset / content.length) * 99)))
        }
      } catch (err) {
        if (isMessageTooLargeError(err) && chunkBudget > MIN_CHUNK_MAX_JSON_BYTES) {
          chunkBudget = Math.max(MIN_CHUNK_MAX_JSON_BYTES, Math.floor(chunkBudget / 2))
          continue
        }
        const retryMs = getRateLimitDelayMs(err)
        if (retryMs !== null && rateRetries < 5) {
          rateRetries += 1
          await sleepAbortable(retryMs, opts.signal)
          continue
        }
        if (transientRetries < 1 && !opts.signal?.aborted) {
          // Replay-safe single retry with exact same (seq, sha256)
          transientRetries += 1
          await sleepAbortable(300, opts.signal)
          continue
        }
        throw err
      }
    }

    opts.onProgress?.(99)
  } catch (err) {
    await transport.abortUpload({ uploadId }).catch(() => {})
    throw err
  }

  if (opts.signal?.aborted) {
    await transport.abortUpload({ uploadId }).catch(() => {})
    return { ok: false, error: 'Share cancelled.' }
  }

  // Commit & poll OUTSIDE pre-commit abortUpload catch so a transient poll error never aborts a sealed detached op!
  const commitSnap = await transport.commitUpload({
    uploadId,
    totalChunks: seq,
    clientRequestId
  })
  const finalSnap = await waitForOperation(commitSnap, transport, {
    signal: opts.signal,
    pollIntervalMs: opts.pollIntervalMs,
    onSnapshot: opts.onOperation
  })
  if (finalSnap.phase === 'completed') {
    opts.onProgress?.(100)
  }
  return operationSnapshotToResult(finalSnap)
}
