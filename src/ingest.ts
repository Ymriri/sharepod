// Constant-space streaming UTF-8 normalized SHA-256 hasher (Hash.copy()) and byte helpers.
// Matches `content.replace(/\r\n/g, '\n').trim()` identically with O(1) memory across arbitrary input sizes.
import crypto from 'node:crypto'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

const WS_RE = /\s/

export function isJsWhitespace(ch: string): boolean {
  return WS_RE.test(ch)
}

export function normalizedContentSha256(content: string): string {
  const hasher = createNormalizedHasher()
  hasher.updateText(content)
  return hasher.digest()
}

export class NormalizedStreamingHasher {
  private readonly decoder = new StringDecoder('utf8')
  private readonly runningHash = crypto.createHash('sha256')
  private lastNonWsSnapshot: crypto.Hash | null = null
  private pendingCr = false
  private started = false
  private finalized = false
  private bytes = 0

  get byteLength(): number {
    return this.bytes
  }

  get hasContent(): boolean {
    return this.lastNonWsSnapshot !== null
  }

  update(chunk: Buffer | string): void {
    if (this.finalized) throw new Error('Hasher already finalized')
    if (typeof chunk === 'string') {
      this.bytes += Buffer.byteLength(chunk, 'utf8')
      this.processDecoded(chunk)
      return
    }
    this.bytes += chunk.length
    const decoded = this.decoder.write(chunk)
    if (decoded) this.processDecoded(decoded)
  }

  updateText(text: string): void {
    if (this.finalized) throw new Error('Hasher already finalized')
    this.bytes += Buffer.byteLength(text, 'utf8')
    if (text) this.processDecoded(text)
  }

  digestOrNull(): string | null {
    if (!this.finalized) {
      this.finalized = true
      const tail = this.decoder.end()
      if (tail) this.processDecoded(tail)
      // Any remaining pendingCr at EOF is a lone '\r' (whitespace), so lastNonWsSnapshot stays unchanged.
      this.pendingCr = false
    }
    if (!this.lastNonWsSnapshot) return null
    return this.lastNonWsSnapshot.copy().digest('hex')
  }

  digest(): string {
    const res = this.digestOrNull()
    if (res === null) {
      return crypto.createHash('sha256').update('', 'utf8').digest('hex')
    }
    return res
  }

  private processDecoded(raw: string): void {
    let text = raw
    if (this.pendingCr) {
      this.pendingCr = false
      if (text.startsWith('\n')) {
        // '\r\n' collapses to '\n'
      } else {
        text = `\r${text}`
      }
    }
    if (!text) return

    if (text.endsWith('\r')) {
      this.pendingCr = true
      text = text.slice(0, -1)
    }
    if (!text) return

    const normalized = text.indexOf('\r') >= 0 ? text.replace(/\r\n/g, '\n') : text
    let start = 0
    if (!this.started) {
      while (start < normalized.length && isJsWhitespace(normalized[start])) {
        start += 1
      }
      if (start >= normalized.length) {
        return
      }
    }

    let end = normalized.length
    while (end > start && isJsWhitespace(normalized[end - 1])) {
      end -= 1
    }

    // Whitespace-only block after content has started: feed runningHash, NEVER overwrite lastNonWsSnapshot.
    if (end === start) {
      this.runningHash.update(normalized.slice(start), 'utf8')
      return
    }

    const meaningful = normalized.slice(start, end)
    this.runningHash.update(meaningful, 'utf8')
    this.started = true
    this.lastNonWsSnapshot = this.runningHash.copy()

    if (end < normalized.length) {
      this.runningHash.update(normalized.slice(end), 'utf8')
    }
  }
}

export function createNormalizedHasher(): NormalizedStreamingHasher {
  return new NormalizedStreamingHasher()
}

export interface StreamWriteTarget {
  write(chunk: Buffer | string): Promise<void>
}

export async function pipeReadableToTarget(
  stream: Readable,
  target: StreamWriteTarget,
  opts: {
    signal?: AbortSignal
    maxBytes?: number
    onBytes?: (total: number) => void
  } = {}
): Promise<number> {
  let total = 0
  const maxBytes = opts.maxBytes && opts.maxBytes > 0 ? opts.maxBytes : 0
  try {
    for await (const raw of stream) {
      if (opts.signal?.aborted) {
        const err = new Error('Operation cancelled')
        err.name = 'AbortError'
        throw err
      }
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as string, 'utf8')
      if (!chunk.length) continue
      total += chunk.length
      if (maxBytes > 0 && total > maxBytes) {
        const err = new Error('Stream exceeds configured limit') as NodeJS.ErrnoException
        err.code = 'EFBIG'
        throw err
      }
      await target.write(chunk)
      opts.onBytes?.(total)
    }
    return total
  } finally {
    if (!stream.destroyed) stream.destroy()
  }
}

/** Strips any incomplete trailing UTF-8 multi-byte sequence from a bounded byte slice. */
export function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf
  let check = buf.length - 1
  let continuations = 0
  while (check >= 0 && continuations < 3 && (buf[check] & 0xc0) === 0x80) {
    continuations += 1
    check -= 1
  }
  if (check < 0) return buf
  const lead = buf[check]
  let expected = 1
  if ((lead & 0x80) === 0) expected = 1
  else if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else return buf

  const actual = buf.length - check
  if (actual < expected) {
    return buf.subarray(0, check)
  }
  return buf
}
