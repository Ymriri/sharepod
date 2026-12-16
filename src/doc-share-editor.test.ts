import { assert, mockEditorHost, test } from 'orca/testing'
import {
  connectDocumentBridge,
  detectDocumentFormat,
  formatDocSize,
  inferDocumentFilename,
  stripInlineEventHandlers
} from './doc-share-editor'

test('detectDocumentFormat and inferDocumentFilename handle Markdown, HTML, and plain text', () => {
  assert.equal(detectDocumentFormat('# Deployment Plan\n\nSteps...'), 'md')
  assert.equal(
    detectDocumentFormat('# HTML Guide\n\n```html\n<html><body>Hi</body></html>\n```\n'),
    'md'
  )
  assert.equal(detectDocumentFormat('<!-- note -->\n# Markdown Title\n'), 'md')
  // Regression test: many leading HTML comments must finish in linear O(n) time with no ReDoS backtracking
  const t0 = Date.now()
  assert.equal(detectDocumentFormat('<!--x-->  '.repeat(80) + '# Markdown Title\n'), 'md')
  assert.equal(detectDocumentFormat('<!--x-->  '.repeat(80) + '<!doctype html><html></html>'), 'html')
  assert.ok(Date.now() - t0 < 200)
  assert.equal(detectDocumentFormat('\uFEFF<!-- generated -->\n<!doctype html><html><head><title>Perf Report</title></head></html>'), 'html')
  assert.equal(detectDocumentFormat('<!doctype html><html><head><title>Perf Report</title></head></html>'), 'html')
  assert.equal(detectDocumentFormat('<html lang="en"><body><h1>Dash</h1></body></html>'), 'html')
  assert.equal(detectDocumentFormat('plain content', 'html'), 'html')
  assert.equal(detectDocumentFormat('plain content', '.markdown'), 'md')
  assert.equal(detectDocumentFormat('plain content', 'txt'), 'txt')

  assert.equal(inferDocumentFilename('# Release Notes v2\nBody', 'md'), 'Release-Notes-v2.md')
  assert.equal(inferDocumentFilename('<html><title>Latency Report</title></html>', 'html'), 'Latency-Report.html')
  assert.equal(inferDocumentFilename('<html><body><h1>Cluster Health</h1></body></html>', 'html'), 'Cluster-Health.html')
  assert.equal(inferDocumentFilename('No heading here', 'md'), 'document.md')

  assert.equal(formatDocSize('hello'), '5 B')
  assert.equal(formatDocSize('a'.repeat(2048)), '2.0 KB')
  assert.equal(
    stripInlineEventHandlers('<button class="copy-code-btn" onclick="copyCode(this)">Copy</button>'),
    '<button class="copy-code-btn">Copy</button>'
  )
})

test('connectDocumentBridge syncs live open documents read-only and shares via worker RPC', async () => {
  const editorHost = mockEditorHost(
    { text: '# Remote Host Runbook\n\n1. Check cluster status\n' },
    { locale: 'en-US', readOnly: false }
  )

  const receivedRequests: Array<Record<string, unknown>> = []
  const updates: number[] = []
  const bridge = connectDocumentBridge(
    (snap) => {
      updates.push(snap.version)
    },
    {
      async requestShare(input) {
        receivedRequests.push(input as unknown as Record<string, unknown>)
        return {
          ok: true,
          copied: true,
          deduplicated: false,
          item: {
            id: 'doc12345',
            group: '2026-12-16',
            filename: 'Remote-Host-Runbook-doc123.md',
            format: 'md',
            mode: 'builtin-lan',
            sourceKind: 'file',
            url: 'http://192.168.1.25:17890/s/2026-12-16/Remote-Host-Runbook-doc123.md',
            rawUrl: 'http://192.168.1.25:17890/raw/2026-12-16/Remote-Host-Runbook-doc123.md',
            downloadUrl: 'http://192.168.1.25:17890/download/2026-12-16/Remote-Host-Runbook-doc123.md',
            size: 46,
            createdAt: Date.now()
          }
        }
      }
    }
  )

  try {
    // Wait a tick for initial document delivery: must deduplicate onDidChange + get() at same version
    await new Promise((r) => setTimeout(r, 15))
    const initial = bridge.getSnapshot()
    assert.equal(initial.loaded, true)
    assert.equal(initial.format, 'md')
    assert.equal(initial.filename, 'Remote-Host-Runbook.md')
    assert.equal(updates.length, 1)

    // Sharing with per-call filename/format must NOT freeze subsequent external heading-driven updates
    const firstShare = await bridge.shareNow({ filename: 'custom-one-off.md', format: 'md', group: 'ops-notes' })
    assert.equal(firstShare.ok, true)

    // Document updates externally (e.g. edited on remote host)
    editorHost.replace('# Updated Remote Runbook\n\n2. Verify nodes\n')
    await new Promise((r) => setTimeout(r, 15))
    const updated = bridge.getSnapshot()
    assert.equal(updated.filename, 'Updated-Remote-Runbook.md')
    assert.ok(updated.text.includes('Verify nodes'))
    assert.equal(updates.length, 2)

    // Read-only viewer must never write edits back to user's document
    assert.equal(editorHost.edits.length, 0)

    // Share passes clean payload with sourceKind: 'file' and no undefined keys
    const res = await bridge.shareNow({ group: 'ops-notes' })
    assert.equal(res.ok, true)
    assert.equal(receivedRequests.length, 2)
    const payload = receivedRequests[1]
    assert.equal(payload.sourceKind, 'file')
    assert.equal(payload.format, 'md')
    assert.equal(payload.filename, 'Updated-Remote-Runbook.md')
    assert.equal(payload.group, 'ops-notes')
    assert.equal(payload.copyUrl, true)
    for (const v of Object.values(payload)) {
      assert.notEqual(v, undefined)
    }

    // Disposing suppresses any subsequent updates
    const countBeforeDispose = updates.length
    bridge.dispose()
    editorHost.replace('# After Dispose\n')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(updates.length, countBeforeDispose)
  } finally {
    bridge.dispose()
    editorHost.dispose()
  }
})
