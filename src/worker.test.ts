import http from 'node:http'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { renderChatPage, renderMarkdownHtml } from './renderer'

test('builtin-lan organizes shares by default date folder, deduplicates per format, enforces privacy & HTTP codes, and unshares cleanly', async () => {
  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1', folderGranularity: 'day' }
  })
  const worker = await mountWorker(main, { host })

  try {
    const content = '# Summary\n\n| Item | Status |\n| --- | --- |\n| Health | OK |\n'
    const res = await worker.request('share.text', {
      content,
      filename: 'summary.md',
      format: 'md',
      copyUrl: false
    })
    assert.equal(res.ok, true)
    assert.equal(res.deduplicated, false)
    assert.ok(res.item)
    assert.match(res.item.group, /^\d{4}-\d{2}-\d{2}$/)
    assert.match(res.item.url, /\/s\/\d{4}-\d{2}-\d{2}\/summary-[a-f0-9]{6}\.md$/)

    // Sharing identical content in the same format (even with CRLF / trailing spaces) deduplicates & reuses same URL
    const dupRes = await worker.request('share.text', {
      content: content.replace(/\n/g, '\r\n') + '\n  ',
      format: 'md',
      copyUrl: false
    })
    assert.equal(dupRes.ok, true)
    assert.equal(dupRes.deduplicated, true)
    assert.equal(dupRes.item?.id, res.item.id)
    assert.equal(dupRes.item?.url, res.item.url)

    // Sharing identical text in a different format creates a separate share
    const txtRes = await worker.request('share.text', {
      content,
      filename: 'summary.txt',
      format: 'txt',
      copyUrl: false
    })
    assert.equal(txtRes.ok, true)
    assert.equal(txtRes.deduplicated, false)
    assert.notEqual(txtRes.item?.id, res.item.id)

    const stAfterDup = await worker.request('share.state')
    assert.equal(stAfterDup.items.length, 2)
    assert.equal(stAfterDup.locale, 'en')

    // Directory browsing (root / and /d/<date>/) must be 403; /s/<date>/ -> 404; malformed %ZZ -> 400; POST -> 405
    const base = res.item.url.split('/s/')[0]
    assert.equal((await fetch(`${base}/`)).status, 403)
    assert.equal((await fetch(`${base}/d/${res.item.group}/`)).status, 403)
    assert.equal((await fetch(`${base}/s/${res.item.group}/`)).status, 404)
    assert.equal((await fetch(`${base}/s/%ZZ/bad.md`)).status, 400)
    assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 405)

    // Verify rendered Markdown uses native English chrome, HTTP copy fallback, and no directory links
    const pageRes = await fetch(res.item.url)
    assert.equal(pageRes.status, 200)
    const pageHtml = await pageRes.text()
    assert.ok(pageHtml.includes('<html lang="en">'))
    assert.ok(pageHtml.includes('<h1>Summary</h1>'))
    assert.ok(pageHtml.includes('<table>'))
    assert.ok(pageHtml.includes('Light / Dark'))
    assert.ok(pageHtml.includes('toggleTheme()'))
    assert.ok(pageHtml.includes('fallbackCopyText'))
    assert.ok(!pageHtml.includes('href="/d/'))
    assert.ok(!pageHtml.includes('href="/"'))

    // Syncing Orca's zh-CN locale switches rendered page chrome automatically
    const zhState = await worker.request('share.state', { locale: 'zh-CN' })
    assert.equal(zhState.locale, 'zh')
    const zhPageHtml = await (await fetch(res.item.url)).text()
    assert.ok(zhPageHtml.includes('<html lang="zh-CN">'))
    assert.ok(zhPageHtml.includes('深/浅色'))

    const rawRes = await fetch(res.item.rawUrl)
    assert.equal(rawRes.status, 200)
    assert.ok((await rawRes.text()).includes('# Summary'))

    const dlRes = await fetch(res.item.downloadUrl)
    assert.equal(dlRes.status, 200)
    assert.ok((dlRes.headers.get('content-disposition') || '').includes('attachment'))

    // Unshare -> 404
    await worker.request('share.remove', { id: res.item.id })
    assert.equal((await fetch(res.item.url)).status, 404)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('renderMarkdownHtml blocks unsafe link schemes, preserves inline code, renders checklists, and handles variable fences', () => {
  const md = [
    '- [x] Completed task',
    '- [ ] Pending task',
    '',
    'Inline `a * b * c` and `[literal](https://example.com)` stays verbatim.',
    'Links: [ok](https://example.com/a*b) [xss1](data:text/html,<script>1</script>) [xss2](\u0001javascript:alert(1)) [xss3](vbscript:msgbox(1))',
    '',
    '````c++',
    '```nested```',
    'int x = 1;',
    '````'
  ].join('\n')

  const html = renderMarkdownHtml(md, 'en')
  assert.ok(html.includes('<span class="chk done">✓</span> Completed task'))
  assert.ok(html.includes('<span class="chk">○</span> Pending task'))
  assert.ok(html.includes('<code class="inline-code">a * b * c</code>'))
  assert.ok(html.includes('<code class="inline-code">[literal](https://example.com)</code>'))
  assert.ok(html.includes('<a href="https://example.com/a*b" target="_blank" rel="noopener noreferrer">ok</a>'))
  assert.ok(!html.includes('href="data:'))
  assert.ok(!html.includes('javascript:'))
  assert.ok(!html.includes('vbscript:'))
  assert.ok(html.includes('<span class="code-lang">c++</span>'))
  assert.ok(html.includes('```nested```'))
})

test('renderChatPage outputs styled conversation bubbles in English by default and supports Chinese locale', () => {
  const baseOpts = {
    id: 'c1',
    group: '2026-12-12',
    filename: '173500-chat.md',
    title: 'Debug Redis Timeout',
    agent: 'antigravity',
    sessionId: 'sess-1',
    turns: [
      { role: 'user' as const, text: 'Why is the login endpoint timing out?' },
      { role: 'assistant' as const, text: 'Root cause:\n\n```bash\nredis-cli info clients\n```\n' }
    ],
    createdAt: Date.now()
  }
  const enHtml = renderChatPage(baseOpts)
  assert.ok(enHtml.includes('<html lang="en">'))
  assert.ok(enHtml.includes('turn-user') && enHtml.includes('turn-ai'))
  assert.ok(enHtml.includes('Questions (1)'))
  assert.ok(enHtml.includes('Copy code'))
  assert.ok(enHtml.includes('toggleTheme()'))
  assert.ok(enHtml.includes('fallbackCopyText'))
  assert.ok(!enHtml.includes('href="/d/'))
  assert.ok(!enHtml.includes('href="/"'))

  const zhHtml = renderChatPage({ ...baseOpts, locale: 'zh' })
  assert.ok(zhHtml.includes('<html lang="zh-CN">'))
  assert.ok(zhHtml.includes('对话目录（1 问）'))
  assert.ok(zhHtml.includes('复制代码'))
})

test('http-put mode uses date folder, sends Bearer token saved via share.setToken, and sets text/plain for txt', async () => {
  let receivedUrl = ''
  let receivedAuth = ''
  let receivedContentType = ''

  const stub = http.createServer((req, res) => {
    receivedUrl = req.url || ''
    receivedAuth = req.headers.authorization || ''
    receivedContentType = req.headers['content-type'] || ''
    req.resume()
    req.on('end', () => {
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ view_url: 'http://intranet.local/view/2026-12-12/note.txt' }))
    })
  })
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()))
  const port = (stub.address() as { port: number }).port

  const host = mockHost({
    settings: {
      mode: 'http-put',
      putUrlTemplate: `http://127.0.0.1:${port}/upload/{group}/{filename}`
    }
  })
  const worker = await mountWorker(main, { host })

  try {
    await worker.request('share.setToken', { token: 'lan-token-123' })
    const stWithToken = await worker.request('share.state')
    assert.equal(stWithToken.hasAuthToken, true)

    const res = await worker.request('share.text', {
      content: 'Hello external intranet server',
      filename: 'note.txt',
      format: 'txt',
      copyUrl: false
    })
    assert.equal(res.ok, true)
    assert.match(receivedUrl, /^\/upload\/\d{4}-\d{2}-\d{2}\/note-[a-f0-9]{6}\.txt$/)
    assert.equal(receivedAuth, 'Bearer lan-token-123')
    assert.equal(receivedContentType, 'text/plain; charset=utf-8')
    assert.equal(res.item?.url, 'http://intranet.local/view/2026-12-12/note.txt')

    await worker.request('share.setToken', { token: '' })
    assert.equal((await worker.request('share.state')).hasAuthToken, false)
  } finally {
    await worker.deactivate()
    await new Promise<void>((resolve) => stub.close(() => resolve()))
  }
})

test('explicit language setting overrides host locale including openPanel command', async () => {
  const host = mockHost({ settings: { language: 'en' } })
  const worker = await mountWorker(main, { host })
  try {
    const st = await worker.request('share.state', { locale: 'zh-CN' })
    assert.equal(st.locale, 'en')
    const msg = await worker.command('intranet-share.openPanel')
    assert.equal(msg, 'Opening Intranet Share panel')
  } finally {
    await worker.deactivate()
  }
})

test('safeSegment blocks path traversal and normalizeSessionId blocks CLI flag injection', () => {
  assert.equal(main.safeSegment('..', '2026-12-12'), '2026-12-12')
  assert.equal(main.safeSegment('.', '2026-12-12'), '2026-12-12')
  assert.equal(main.safeSegment('../../etc', 'fallback'), 'etc')
  assert.equal(main.normalizeSessionId('--help'), '')
  assert.equal(main.normalizeSessionId('structured-agent-session-abc_123:pane'), 'abc_123')
})

test('formatConversationMarkdown keeps clean user/assistant turns and skips tool noise', () => {
  const md = main.formatConversationMarkdown({
    title: 'Timeout Investigation',
    agent: 'antigravity',
    sessionId: 'sess-123',
    entries: [
      { kind: 'message', role: 'user', text: 'Why is the API timing out?' },
      { kind: 'tool', name: 'run_command', state: 'completed' },
      { kind: 'message', role: 'assistant', text: 'The Redis connection pool is saturated.' }
    ]
  })
  assert.ok(md.includes('# Conversation: Timeout Investigation'))
  assert.ok(md.includes('### 👤 User'))
  assert.ok(md.includes('Why is the API timing out?'))
  assert.ok(md.includes('### 🤖 Assistant'))
  assert.ok(md.includes('The Redis connection pool is saturated.'))
  assert.ok(!md.includes('run_command'))

  const zhMd = main.formatConversationMarkdown({
    title: '排查超时',
    agent: 'antigravity',
    sessionId: 'sess-123',
    locale: 'zh',
    entries: [{ kind: 'message', role: 'user', text: '为什么接口超时？' }]
  })
  assert.ok(zhMd.includes('# 对话共享：排查超时'))
})

test('pickInstalledPluginKey prefers enabled dev copy and matches any publisher namespace', () => {
  assert.equal(
    main.pickInstalledPluginKey([
      { pluginKey: 'acme.intranet-share', status: 'running' },
      { pluginKey: 'local.intranet-share', isDev: true, status: 'running' },
      { pluginKey: 'other.plugin' }
    ]),
    'local.intranet-share'
  )
  assert.equal(
    main.pickInstalledPluginKey([
      { pluginKey: 'disabled.intranet-share', status: 'disabled' },
      { pluginKey: 'acme.intranet-share', status: 'running' }
    ]),
    'acme.intranet-share'
  )
})

test('parseAgyTranscriptJsonl extracts full multi-turn conversation and strips wrapper tags', () => {
  const sample = [
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nFirst question\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>'
    }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }] }),
    JSON.stringify({ type: 'GENERIC', content: 'tool stdout' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'First complete answer' }),
    JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nSecond follow-up\n</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Second complete answer' })
  ].join('\n')
  const turns = main.parseAgyTranscriptJsonl(sample)
  assert.deepEqual(turns, [
    { role: 'user', text: 'First question' },
    { role: 'assistant', text: 'First complete answer' },
    { role: 'user', text: 'Second follow-up' },
    { role: 'assistant', text: 'Second complete answer' }
  ])
})

test('tryReadTerminalAgyCliTranscript matches terminal antigravity transcript by lastAssistantMessage anchor', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cli-test-'))
  try {
    const logsDir = path.join(tmpRoot, 'conv-999', '.system_generated', 'logs')
    await fs.mkdir(logsDir, { recursive: true })
    const sample = [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nRun full test suite\n</USER_REQUEST>' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        content: 'Build job #42 finished cleanly and all 5 verification checks passed.'
      })
    ].join('\n')
    await fs.writeFile(path.join(logsDir, 'transcript_full.jsonl'), sample, 'utf8')
    const matched = await main.tryReadTerminalAgyCliTranscript({
      lastAssistantMessage: 'Build job #42 finished cleanly and all 5 verification checks',
      extraBrainDirs: [tmpRoot]
    })
    assert.equal(matched?.length, 2)
    assert.equal(matched?.[0].text, 'Run full test suite')
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})
