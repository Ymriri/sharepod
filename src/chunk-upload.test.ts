import crypto from 'node:crypto'
import { assert, test } from 'orca/testing'
import {
  isMessageTooLargeError,
  sha256HexUtf8,
  shareTextWithChunking,
  sliceJsonBoundedChunk,
  utf8ByteLength,
  type ShareTextTransport
} from './chunk-upload'
import type { OperationSnapshot } from './protocol'

test('sha256HexUtf8 matches node:crypto across ASCII, CJK, and emoji', () => {
  for (const s of ['', 'hello', '报告🐋"line\\1"\n\u0001'.repeat(50)]) {
    assert.equal(sha256HexUtf8(s), crypto.createHash('sha256').update(s, 'utf8').digest('hex'))
  }
})

test('sliceJsonBoundedChunk enforces JSON UTF-8 byte budget without splitting UTF-16 surrogate pairs', () => {
  const sample = '报告🐋"line\\1"\n\u0001'.repeat(800)
  const maxJsonBytes = 4096
  const parts: string[] = []
  let offset = 0
  while (offset < sample.length) {
    const { chunk, nextOffset } = sliceJsonBoundedChunk(sample, offset, maxJsonBytes)
    assert.ok(chunk.length > 0)
    assert.ok(nextOffset > offset)
    assert.ok(utf8ByteLength(JSON.stringify(chunk)) <= maxJsonBytes)
    const first = chunk.charCodeAt(0)
    const last = chunk.charCodeAt(chunk.length - 1)
    assert.equal(first >= 0xdc00 && first <= 0xdfff, false)
    assert.equal(last >= 0xd800 && last <= 0xdbff, false)
    parts.push(chunk)
    offset = nextOffset
  }
  assert.equal(parts.join(''), sample)
})

test('shareTextWithChunking uses detached start/commit + status polling, honors envelope headroom, and caps progress at 99% until completed', async () => {
  assert.equal(isMessageTooLargeError(new Error('message too large')), true)
  assert.equal(isMessageTooLargeError({ code: 'too_large', message: 'limit' }), true)
  assert.equal(isMessageTooLargeError(new Error('network timeout')), false)

  // Small payload -> direct share.start
  let startCalls = 0
  let beginCalls = 0
  const smallTransport: ShareTextTransport = {
    async startShare(input) {
      startCalls += 1
      assert.equal(input.kind, 'text')
      return {
        operationId: 'w:1:aaaa',
        workerInstanceId: 'w',
        phase: 'completed',
        result: { ok: true, copied: true, deduplicated: false }
      }
    },
    async beginUpload() {
      beginCalls += 1
      return { ok: true, uploadId: 'u1' }
    },
    async sendChunk() { return { ok: true } },
    async commitUpload() { return { operationId: 'w:1:aaaa', workerInstanceId: 'w', phase: 'completed' } },
    async abortUpload() { return { ok: true } },
    async getStatus() { return { operationId: 'w:1:aaaa', workerInstanceId: 'w', phase: 'completed' } },
    async cancelOperation() { return { ok: true } }
  }
  const smallRes = await shareTextWithChunking({ content: 'hello world', format: 'md' }, smallTransport)
  assert.equal(smallRes.ok, true)
  assert.equal(startCalls, 1)
  assert.equal(beginCalls, 0)

  // Large payload with strict 24 KiB IPC envelope cap + detached commit polling
  const HOST_IPC_LIMIT = 24 * 1024
  const largeText = '# 大文档🐋\n' + '内容片段"escaped"\\n'.repeat(10_000) + '\nEND_OF_DOC'
  const assembled: string[] = []
  let polls = 0
  let sawChunkRetry = false
  const progressEvents: number[] = []
  let aborted = false

  const strictTransport: ShareTextTransport = {
    async startShare(input) {
      if (utf8ByteLength(JSON.stringify(input)) > HOST_IPC_LIMIT) throw new Error('message too large')
      return { operationId: 'w:2:bbbb', workerInstanceId: 'w', phase: 'completed', result: { ok: true } }
    },
    async beginUpload() {
      return { ok: true, uploadId: '0123456789abcdef0123456789abcdef', maxChunkBytes: 48 * 1024 }
    },
    async sendChunk(input) {
      if (utf8ByteLength(JSON.stringify(input)) > HOST_IPC_LIMIT) throw new Error('message too large')
      assert.equal(input.sha256, sha256HexUtf8(input.data))
      if (input.seq === 0 && !sawChunkRetry) {
        sawChunkRetry = true
        throw new Error('transient glitch')
      }
      assert.equal(input.seq, assembled.length)
      assembled.push(input.data)
      return { ok: true }
    },
    async commitUpload(input): Promise<OperationSnapshot> {
      assert.equal(input.totalChunks, assembled.length)
      // Returns detached running op; client must keep progress <= 99 until status reports completed!
      assert.ok(progressEvents.every((p) => p <= 99))
      return { operationId: 'w:3:cccc', workerInstanceId: 'w', phase: 'running' }
    },
    async getStatus(input): Promise<OperationSnapshot> {
      polls += 1
      assert.equal(input.operationId, 'w:3:cccc')
      if (polls < 2) return { operationId: 'w:3:cccc', workerInstanceId: 'w', phase: 'running' }
      return {
        operationId: 'w:3:cccc',
        workerInstanceId: 'w',
        phase: 'completed',
        result: { ok: true, copied: true, deduplicated: false }
      }
    },
    async abortUpload() {
      aborted = true
      return { ok: true }
    },
    async cancelOperation() {
      return { ok: true }
    }
  }

  const bigRes = await shareTextWithChunking({ content: largeText, format: 'md' }, strictTransport, {
    pollIntervalMs: 10,
    onProgress: (p) => progressEvents.push(p)
  })
  assert.equal(bigRes.ok, true)
  assert.equal(aborted, false)
  assert.equal(sawChunkRetry, true)
  assert.equal(polls, 2)
  assert.equal(assembled.join(''), largeText)
  assert.equal(progressEvents[progressEvents.length - 1], 100)
})
