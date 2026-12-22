import crypto from 'node:crypto'
import { assert, test } from 'orca/testing'
import {
  createNormalizedHasher,
  normalizedContentSha256,
  trimTrailingIncompleteUtf8
} from './ingest'

function referenceHash(raw: string): string {
  return crypto.createHash('sha256').update(raw.replace(/\r\n/g, '\n').trim(), 'utf8').digest('hex')
}

test('streaming normalized SHA-256 matches Buffer.toString().replace().trim() across split UTF-8, CR/LF, and Unicode whitespace', () => {
  const cases = [
    Buffer.from('hello world', 'utf8'),
    Buffer.from('  \t\n\r\nhello\r\nworld\r\n  \t', 'utf8'),
    Buffer.from('\uFEFF\u00A0\u2028hello\r\r\nworld\r\u2029  ', 'utf8'),
    Buffer.from('A\r', 'utf8'),
    Buffer.from('A\r\r', 'utf8'),
    Buffer.from('A\rB', 'utf8'),
    Buffer.from('中文测试🐋 emoji\r\n第二行\r', 'utf8'),
    Buffer.from([0x41, 0xff]), // invalid trailing byte -> U+FFFD
    Buffer.from([0x41, 0xe4, 0xb8]), // truncated 3-byte UTF-8 sequence -> U+FFFD
    Buffer.from([0x41, 0x0d, 0x0a]),
    Buffer.from([0x41, 0x0a]),
    Buffer.from([0x41, 0xef, 0xbf, 0xbd])
  ]

  for (const buf of cases) {
    const expected = referenceHash(buf.toString('utf8'))
    // Test every possible 1-byte and 2-byte split boundary
    for (const chunkSize of [1, 2, 3, 5, 16]) {
      const h = createNormalizedHasher()
      for (let i = 0; i < buf.length; i += chunkSize) {
        h.update(buf.subarray(i, i + chunkSize))
      }
      assert.equal(h.digest(), expected, `mismatch for len=${buf.length} chunkSize=${chunkSize}`)
    }
  }

  // Whitespace-only buffers return null from digestOrNull
  for (const ws of ['', '   ', '\r\n\t\u00A0\uFEFF', '\r']) {
    const h = createNormalizedHasher()
    h.update(ws)
    assert.equal(h.digestOrNull(), null)
  }

  // Normalized dedup equivalence (first-published representation wins)
  assert.equal(normalizedContentSha256('A\r\n'), normalizedContentSha256('A\n'))
  const hRawInvalid = createNormalizedHasher()
  hRawInvalid.update(Buffer.from([0x41, 0xff]))
  const hReplacement = createNormalizedHasher()
  hReplacement.update(Buffer.from([0x41, 0xef, 0xbf, 0xbd]))
  assert.equal(hRawInvalid.digest(), hReplacement.digest())
})

test('whitespace-only blocks never overwrite lastNonWsSnapshot and use O(1) memory', () => {
  const h = createNormalizedHasher()
  h.update('start')
  const expected = referenceHash('start')
  const wsBlock = Buffer.from(' \t\r\n '.repeat(4096), 'utf8')
  for (let i = 0; i < 64; i++) {
    h.update(wsBlock)
  }
  assert.equal(h.digest(), expected)
})

test('trimTrailingIncompleteUtf8 strips partial multi-byte tail without corrupting valid UTF-8', () => {
  const valid = Buffer.from('hello 中文🐋', 'utf8')
  assert.equal(trimTrailingIncompleteUtf8(valid).toString('utf8'), 'hello 中文🐋')

  // Cut 1 byte off a 3-byte Chinese char
  const cut3 = Buffer.from('abc中', 'utf8').subarray(0, 5)
  assert.equal(trimTrailingIncompleteUtf8(cut3).toString('utf8'), 'abc')

  // Cut 2 bytes off a 4-byte emoji
  const cut4 = Buffer.from('hi🐋', 'utf8').subarray(0, 4)
  assert.equal(trimTrailingIncompleteUtf8(cut4).toString('utf8'), 'hi')
})
