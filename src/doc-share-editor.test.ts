import { assert, mockEditorHost, test } from 'orca/testing'
import { sha256HexUtf8 } from './chunk-upload'
import {
  computeDocStats,
  connectDocumentBridge,
  detectDocumentFormat,
  formatDocSize,
  inferDocumentFilename,
  stripInlineEventHandlers
} from './doc-share-editor'

test('detectDocumentFormat, inferDocumentFilename, and computeDocStats handle Markdown, HTML, and large prefixes in O(1)', () => {
  assert.equal(detectDocumentFormat('# Deployment Plan\n\nSteps...'), 'md')
  assert.equal(detectDocumentFormat('# HTML Guide\n\n```html\n<html><body>Hi</body></html>\n```\n'), 'md')
  assert.equal(detectDocumentFormat('<!-- note -->\n# Markdown Title\n'), 'md')
  assert.equal(detectDocumentFormat('<!--x-->  '.repeat(80) + '<!doctype html><html></html>'), 'html')
  assert.equal(detectDocumentFormat('\uFEFF<!-- gen -->\n<!doctype html><html><head><title>Perf Report</title></head></html>'), 'html')
  assert.equal(detectDocumentFormat('plain content', 'txt'), 'txt')

  assert.equal(inferDocumentFilename('# Release Notes v2\nBody', 'md'), 'Release-Notes-v2.md')
  assert.equal(inferDocumentFilename('<html><title>Latency Report</title></html>', 'html'), 'Latency-Report.html')
  assert.equal(inferDocumentFilename('No heading here', 'md'), 'document.md')

  const stats = computeDocStats('a\nb\n中')
  assert.equal(stats.lines, 3)
  assert.equal(stats.bytes, 7)
  assert.equal(formatDocSize(2048), '2.0 KB')
  assert.equal(stripInlineEventHandlers('<button onclick="x()">Copy</button>'), '<button>Copy</button>')
})

test('connectDocumentBridge captures submittedVersion BEFORE async share (eliminating post-share version race)', async () => {
  const editorHost = mockEditorHost({ text: '# Version 1\n' }, { locale: 'en-US', readOnly: false })
  let finishShare!: () => void
  const bridge = connectDocumentBridge(() => {}, {
    requestShare() {
      return new Promise((resolve) => {
        finishShare = () =>
          resolve({
            ok: true,
            copied: true,
            item: {
              id: 'doc1',
              group: '2026-12-22',
              filename: 'Version-1-doc1.md',
              format: 'md',
              mode: 'builtin-lan',
              url: 'http://127.0.0.1:17890/s/2026-12-22/Version-1-doc1.md',
              rawUrl: 'http://127.0.0.1:17890/raw/2026-12-22/Version-1-doc1.md',
              downloadUrl: 'http://127.0.0.1:17890/download/2026-12-22/Version-1-doc1.md',
              size: 12,
              createdAt: Date.now()
            }
          })
      })
    }
  })

  try {
    await new Promise((r) => setTimeout(r, 15))
    const v1 = bridge.getSnapshot().version
    const sharePromise = bridge.shareNow({ group: 'ops' })
    // User edits document WHILE upload is in flight!
    editorHost.replace('# Version 2\n')
    await new Promise((r) => setTimeout(r, 15))
    assert.ok(bridge.getSnapshot().version > v1)
    finishShare()
    const { result, submittedVersion } = await sharePromise
    assert.equal(result.ok, true)
    assert.equal(submittedVersion, v1)
    assert.equal(editorHost.edits.length, 0)
  } finally {
    bridge.dispose()
    editorHost.dispose()
  }
})

test('connectDocumentBridge chunks large open docs with detached commit polling', async () => {
  const bigHtml = '<!doctype html><html><head><title>Large Report</title></head><body>' +
    '<p>中文段落🐋</p>'.repeat(12_000) +
    '</body></html>'
  const editorHost = mockEditorHost({ text: bigHtml }, { locale: 'zh-CN', readOnly: false, fileType: 'html' })
  const IPC_MAX = 96 * 1024
  const chunks: string[] = []
  const progress: number[] = []
  let receivedSourceKind = ''

  const bridge = connectDocumentBridge(() => {}, {
    transport: {
      async startShare(input) {
        if (Buffer.byteLength(JSON.stringify(input), 'utf8') > IPC_MAX) throw new Error('message too large')
        return { operationId: 'w:1:x', workerInstanceId: 'w', phase: 'completed', result: { ok: true } }
      },
      async beginUpload(input) {
        receivedSourceKind = input.sourceKind || ''
        return { ok: true, uploadId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', maxChunkBytes: 64 * 1024 }
      },
      async sendChunk(input) {
        assert.ok(Buffer.byteLength(JSON.stringify(input), 'utf8') <= IPC_MAX)
        assert.equal(input.sha256, sha256HexUtf8(input.data))
        assert.equal(input.seq, chunks.length)
        chunks.push(input.data)
        return { ok: true }
      },
      async commitUpload(input) {
        assert.equal(input.totalChunks, chunks.length)
        return {
          operationId: 'w:2:y',
          workerInstanceId: 'w',
          phase: 'completed',
          result: { ok: true, copied: true, deduplicated: false }
        }
      },
      async getStatus() {
        return { operationId: 'w:2:y', workerInstanceId: 'w', phase: 'completed', result: { ok: true } }
      },
      async abortUpload() { return { ok: true } },
      async cancelOperation() { return { ok: true } }
    }
  })

  try {
    await new Promise((r) => setTimeout(r, 15))
    const { result } = await bridge.shareNow({ onProgress: (p) => progress.push(p) })
    assert.equal(result.ok, true)
    assert.equal(receivedSourceKind, 'file')
    assert.ok(chunks.length >= 4)
    assert.equal(chunks.join(''), bigHtml)
    assert.equal(progress[progress.length - 1], 100)
  } finally {
    bridge.dispose()
    editorHost.dispose()
  }
})
