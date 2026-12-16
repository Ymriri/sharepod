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
  assert.equal(
    main.pickInstalledPluginKey([
      { pluginKey: '--evil.intranet-share', status: 'running', isDev: true },
      { pluginKey: 'bad&cmd.intranet-share', status: 'running', isDev: true },
      { pluginKey: 'safe-org.intranet-share', status: 'running' }
    ]),
    'safe-org.intranet-share'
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

test('multi-host paired server discovery lists remote chats & terminals, routes share.chat/share.terminal, and probes manual session IDs across hosts', async () => {
  const cliCalls: Array<{ args: string[]; environmentId?: string }> = []
  main.setWorkerRuntimeOverrides({
    async runOrcaJson(args, opts) {
      cliCalls.push({ args, environmentId: opts?.environmentId })
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'host list') {
        return {
          ok: true,
          result: {
            hosts: [
              { kind: 'local', id: 'local', name: 'this machine', machineName: 'LocalMac' },
              { kind: 'environment', id: 'env-gpu', name: 'GPU-Server', selector: '--environment env-gpu', connected: true },
              { kind: 'environment', id: 'env-offline', name: 'Offline-Box', selector: '--environment env-offline', connected: false }
            ]
          }
        }
      }
      if (cmd === 'environment list') {
        return { ok: true, result: { environments: [{ id: 'env-gpu', name: 'GPU-Server' }] } }
      }
      if (cmd === 'agent list' && opts?.environmentId === 'local') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'local-sess-1',
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: 'repo1::/tmp/local-ws',
                workspace: 'local-ws',
                hostId: 'local',
                title: 'Local Session',
                updatedAt: 2000
              }
            ],
            hostScope: { hostIds: ['local'], omittedHostIds: ['runtime:env-gpu'] }
          }
        }
      }
      if (cmd === 'agent list' && opts?.environmentId === 'env-gpu') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'remote-sess-99',
                kind: 'chat',
                agent: 'claude',
                state: 'done',
                worktreeId: 'repo2::/srv/ml-pipeline',
                workspace: 'ml-pipeline',
                hostId: 'local',
                title: 'Train Vision Model',
                updatedAt: 1500
              }
            ]
          }
        }
      }
      if (cmd === 'agent list' && opts?.environmentId === 'env-offline') {
        return null
      }
      if (cmd === 'terminal list' && opts?.environmentId === 'env-gpu') {
        return {
          ok: true,
          result: {
            terminals: [
              {
                handle: 'term_remote_1',
                title: 'gpu-train',
                worktreePath: '/srv/ml-pipeline',
                connected: true
              }
            ]
          }
        }
      }
      if (cmd === 'agent show' && args[2] === 'local-sess-1') {
        if (opts?.environmentId === 'local') {
          return {
            ok: true,
            result: {
              places: [
                {
                  orcaSessionId: 'local-sess-1',
                  agent: 'codex',
                  title: 'Local Session',
                  hostId: 'local',
                  lastAssistantMessage: 'Local build succeeded.'
                }
              ]
            }
          }
        }
        return null
      }
      if (cmd === 'agent read' && args[2] === 'local-sess-1' && opts?.environmentId === 'local') {
        return {
          ok: true,
          result: {
            agent: 'codex',
            entries: [
              { kind: 'message', role: 'user', text: 'Run local build' },
              { kind: 'message', role: 'assistant', text: 'Local build succeeded.' }
            ]
          }
        }
      }
      if (cmd === 'agent show' && args[2] === 'remote-sess-99') {
        if (opts?.environmentId === 'env-gpu') {
          return {
            ok: true,
            result: {
              places: [
                {
                  orcaSessionId: 'remote-sess-99',
                  agent: 'claude',
                  title: 'Train Vision Model',
                  hostId: 'local',
                  lastAssistantMessage: 'Epoch 10 completed with 98.2% accuracy.'
                }
              ]
            }
          }
        }
        return { ok: true, result: { places: [] } }
      }
      if (cmd === 'agent read' && args[2] === 'remote-sess-99' && opts?.environmentId === 'env-gpu') {
        return {
          ok: true,
          result: {
            agent: 'claude',
            entries: [
              { kind: 'message', role: 'user', text: 'Start training on GPU 0' },
              { kind: 'tool', name: 'bash', state: 'completed' },
              { kind: 'message', role: 'assistant', text: 'Epoch 10 completed with 98.2% accuracy.' }
            ]
          }
        }
      }
      if (cmd === 'terminal read' && opts?.environmentId === 'env-gpu') {
        return {
          ok: true,
          result: {
            terminal: {
              handle: 'term_remote_1',
              status: 'running',
              tail: ['epoch 1/10 loss=0.42', 'epoch 10/10 loss=0.05']
            }
          }
        }
      }
      return null
    }
  })

  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1', folderGranularity: 'day' },
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-remote-1',
        branch: 'main',
        displayName: 'ml-pipeline',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-remote-1',
            kind: 'worktree',
            name: 'ml-pipeline',
            path: '/srv/ml-pipeline',
            branch: 'main',
            hostId: 'runtime:env-gpu'
          },
          {
            id: 'ws-local-1',
            kind: 'worktree',
            name: 'local-ws',
            path: '/tmp/local-ws',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })

  try {
    const st = await worker.request('share.state')
    assert.equal(st.activeHost?.kind, 'environment')
    assert.equal(st.activeHost?.name, 'GPU-Server')
    assert.equal(st.activeHost?.environmentId, 'env-gpu')
    // Must NEVER scan local filesystem for a paired remote workspace path
    assert.equal(st.recentFiles.length, 0)

    // Chats include both paired server (prioritized first because it is active!) and local
    assert.equal(st.chats.length, 2)
    assert.equal(st.chats[0].sessionId, 'remote-sess-99')
    assert.equal(st.chats[0].environmentId, 'env-gpu')
    assert.equal(st.chats[0].hostName, 'GPU-Server')
    assert.equal(st.chats[1].sessionId, 'local-sess-1')

    // Paired server terminals are discovered
    assert.equal(st.terminals.length, 1)
    assert.equal(st.terminals[0].id, 'term_remote_1')
    assert.equal(st.terminals[0].environmentId, 'env-gpu')
    assert.equal(st.terminals[0].hostName, 'GPU-Server')

    // Offline paired server (connected: false) must NOT be polled during share.state
    assert.equal(
      cliCalls.some((c) => c.environmentId === 'env-offline'),
      false
    )

    // 1-click remote chat share routes via --environment env-gpu and renders Host metadata
    const chatRes = await worker.request('share.chat', {
      sessionId: 'remote-sess-99',
      title: 'Train Vision Model',
      agent: 'claude',
      environmentId: 'env-gpu',
      hostId: 'runtime:env-gpu',
      hostName: 'GPU-Server',
      copyUrl: false
    })
    assert.equal(chatRes.ok, true)
    assert.equal(chatRes.item?.chatMeta?.hostName, 'GPU-Server')
    assert.equal(chatRes.item?.chatMeta?.messageCount, 2)
    const chatHtml = await (await fetch(chatRes.item!.url)).text()
    assert.ok(chatHtml.includes('GPU-Server'))
    assert.ok(chatHtml.includes('Epoch 10 completed with 98.2% accuracy.'))
    assert.ok(!chatHtml.includes('href="/d/'))

    // Manual session ID paste (no environmentId) auto-probes across hosts & deduplicates identical conversation
    const manualRes = await worker.request('share.chat', {
      sessionId: 'remote-sess-99',
      copyUrl: false
    })
    assert.equal(manualRes.ok, true)
    assert.equal(manualRes.deduplicated, true)
    assert.equal(manualRes.item?.id, chatRes.item?.id)

    // Remote paired terminal share reads via `orca terminal read --environment env-gpu`
    const termRes = await worker.request('share.terminal', {
      terminalId: 'term_remote_1',
      title: 'gpu-train',
      environmentId: 'env-gpu',
      copyUrl: false
    })
    assert.equal(termRes.ok, true)
    const termRaw = await (await fetch(termRes.item!.rawUrl)).text()
    assert.ok(termRaw.includes('epoch 10/10 loss=0.05'))

    // Manual paste of a local session ID while remote host filter is selected must:
    // 1) skip redundant `agent read` on env-gpu after `agent show` returns null
    // 2) treat resolved local session as local (no bogus `@LocalMac` hostName) and dedup with direct local click
    const crossHintLocal = await worker.request('share.chat', {
      sessionId: 'local-sess-1',
      hostId: 'runtime:env-gpu',
      copyUrl: false
    })
    assert.equal(crossHintLocal.ok, true)
    assert.equal(crossHintLocal.item?.chatMeta?.hostName, undefined)
    assert.equal(
      cliCalls.some((c) => c.args[0] === 'agent' && c.args[1] === 'read' && c.args[2] === 'local-sess-1' && c.environmentId === 'env-gpu'),
      false
    )
    const directLocal = await worker.request('share.chat', {
      sessionId: 'local-sess-1',
      environmentId: 'local',
      hostId: 'local',
      copyUrl: false
    })
    assert.equal(directLocal.ok, true)
    assert.equal(directLocal.deduplicated, true)
    assert.equal(directLocal.item?.id, crossHintLocal.item?.id)

    // Invalid CLI flag-like terminalId is rejected cleanly
    const badTermRes = await worker.request('share.terminal', {
      terminalId: '--help',
      environmentId: 'env-gpu',
      copyUrl: false
    })
    assert.equal(badTermRes.ok, false)

    // Paired remote file path returns helpful custom-editor guidance instead of local ENOENT
    const fileRes = await worker.request('share.file', {
      filePath: '/srv/ml-pipeline/README.md',
      hostId: 'runtime:env-gpu',
      copyUrl: false
    })
    assert.equal(fileRes.ok, false)
    assert.ok((fileRes.error || '').includes('Intranet Share'))
    assert.ok(cliCalls.some((c) => c.args[0] === 'agent' && c.args[1] === 'read' && c.environmentId === 'env-gpu'))
  } finally {
    main.setWorkerRuntimeOverrides(null)
    await worker.deactivate()
  }
})

test('paired remote workspaces stay isolated from local disk and guide share.file to the Intranet Share custom editor', async () => {
  main.setWorkerRuntimeOverrides({
    async runOrcaJson(args) {
      const command = args.slice(0, 2).join(' ')
      if (command === 'host list') {
        return {
          ok: true,
          result: {
            hosts: [
              { kind: 'local', id: 'local', name: 'LocalMac' },
              { kind: 'environment', id: 'env-docs', name: 'Docs-Server', connected: true }
            ]
          }
        }
      }
      if (command === 'environment list') return { ok: true, result: { environments: [{ id: 'env-docs', name: 'Docs-Server' }] } }
      if (command === 'agent list' || command === 'terminal list' || command === 'worktree ps') {
        return { ok: true, result: { agents: [], terminals: [], worktrees: [] } }
      }
      return null
    }
  })
  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1' },
    results: {
      'workspace.readContext': { workspaceId: 'ws-docs', branch: 'main', displayName: 'remote-docs', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'ws-docs', kind: 'worktree', name: 'remote-docs', path: '/srv/remote-docs', branch: 'main', hostId: 'runtime:env-docs' }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const state = await worker.request('share.state')
    assert.equal(state.activeHost?.hostId, 'runtime:env-docs')
    assert.deepEqual(state.recentFiles, [])
    const result = await worker.request('share.file', {
      filePath: '/srv/remote-docs/README.md',
      hostId: 'runtime:env-docs',
      copyUrl: false
    })
    assert.equal(result.ok, false)
    assert.ok((result.error || '').includes('Intranet Share'))
  } finally {
    main.setWorkerRuntimeOverrides(null)
    await worker.deactivate()
  }
})

test('relative-path share.file on a paired remote host before share.state returns custom-editor guidance instead of touching local disk', async () => {
  main.setWorkerRuntimeOverrides({
    async runOrcaJson(args) {
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'host list') {
        return {
          ok: true,
          result: {
            hosts: [
              { kind: 'local', id: 'local', name: 'this machine', machineName: 'LocalMac' },
              { kind: 'environment', id: 'env-gpu', name: 'GPU-Server', connected: true }
            ]
          }
        }
      }
      if (cmd === 'environment list') return { ok: true, result: { environments: [] } }
      if (cmd === 'agent list') return { ok: true, result: { agents: [] } }
      if (cmd === 'terminal list') return { ok: true, result: { terminals: [] } }
      return null
    }
  })

  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1' },
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-remote-cold',
        branch: 'main',
        displayName: 'remote-repo',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-remote-cold',
            kind: 'worktree',
            name: 'remote-repo',
            path: '/srv/remote-repo',
            branch: 'main',
            hostId: 'runtime:env-gpu'
          }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    // Call share.file BEFORE share.state has populated cachedWs
    const res = await worker.request('share.file', {
      filePath: 'README.md',
      copyUrl: false
    })
    assert.equal(res.ok, false)
    assert.ok((res.error || '').includes('Intranet Share'))
  } finally {
    main.setWorkerRuntimeOverrides(null)
    await worker.deactivate()
  }
})

async function verifySshWorkspaceDocs(activeWorkspace: string): Promise<void> {
  const sshCalls: Array<{ target: string; cmd: string }> = []
  main.setWorkerRuntimeOverrides({
    async runOrcaJson(args) {
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'host list') {
        return {
          ok: true,
          result: {
            hosts: [
              { kind: 'local', id: 'local', name: 'this machine', machineName: 'LocalMac' },
              { kind: 'ssh', id: 'ssh-gpu', name: 'gpu-box', selector: '--host ssh:ssh-gpu', connected: true }
            ]
          }
        }
      }
      if (cmd === 'environment list') return { ok: true, result: { environments: [] } }
      if (cmd === 'agent list') return { ok: true, result: { agents: [] } }
      return null
    },
    async runSshCommand(target, cmd) {
      sshCalls.push({ target, cmd })
      if (cmd.startsWith('find ')) {
        return {
          ok: true,
          code: 0,
          stdout: '/home/dev/proj/docs/report.md\n/home/dev/proj/.git/ignore.md\n',
          stderr: ''
        }
      }
      if (cmd.includes('huge.md')) {
        return { ok: false, code: 3, stdout: '', stderr: '' }
      }
      return {
        ok: true,
        code: 0,
        stdout: '# Remote SSH Report\n\nAll GPU checks passed.\n',
        stderr: ''
      }
    }
  })

  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1', folderGranularity: 'day' },
    results: {
      'workspace.readContext': {
        workspaceId: activeWorkspace,
        branch: 'main',
        displayName: 'proj',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-ssh-1',
            kind: 'worktree',
            name: 'proj',
            path: '/home/dev/proj',
            branch: 'main',
            hostId: 'ssh:ssh-gpu'
          },
          {
            id: 'ws-local-ssh',
            kind: 'worktree',
            name: 'local-docs',
            path: '/tmp/intranet-share-missing-workspace',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })

  try {
    const st = await worker.request('share.state')
    assert.equal(st.activeHost?.kind, activeWorkspace === 'ws-ssh-1' ? 'ssh' : 'local')
    assert.equal(st.recentFiles.length, 1)
    assert.equal(st.recentFiles[0].relPath, 'docs/report.md')
    assert.equal(st.recentFiles[0].sshHost, 'gpu-box')

    const shareRes = await worker.request('share.file', {
      filePath: st.recentFiles[0].absPath,
      hostId: st.recentFiles[0].hostId,
      sshHost: st.recentFiles[0].sshHost,
      copyUrl: false
    })
    assert.equal(shareRes.ok, true)
    assert.equal(shareRes.item?.sourceKind, 'file')
    const raw = await (await fetch(shareRes.item!.rawUrl)).text()
    assert.ok(raw.includes('All GPU checks passed.'))

    // Oversized remote SSH file returns clean size limit error
    const bigRes = await worker.request('share.file', {
      filePath: '/home/dev/proj/huge.md',
      hostId: 'ssh:ssh-gpu',
      sshHost: 'gpu-box',
      copyUrl: false
    })
    assert.equal(bigRes.ok, false)
    assert.ok((bigRes.error || '').includes('10 MB'))
    assert.ok(sshCalls.every((c) => c.target === 'gpu-box'))
  } finally {
    main.setWorkerRuntimeOverrides(null)
    await worker.deactivate()
  }
}

for (const activeWorkspace of ['ws-ssh-1', 'ws-local-ssh']) {
  test(`SSH docs list and share with the 10 MB limit while ${activeWorkspace} is focused`, () => verifySshWorkspaceDocs(activeWorkspace))
}

test('offline SSH workspaces do not crowd out online SSH docs and failing SSH hosts are negative-cached until forceRefresh', async () => {
  const sshCalls: string[] = []
  let failFlakySsh = true

  main.setWorkerRuntimeOverrides({
    async runOrcaJson(args) {
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'host list') {
        return {
          ok: true,
          result: {
            hosts: [
              { kind: 'local', id: 'local', name: 'LocalMac' },
              ...Array.from({ length: 7 }, (_, i) => ({
                kind: 'ssh',
                id: `ssh-off-${i}`,
                name: `off-node-${i}`,
                connected: false
              })),
              { kind: 'ssh', id: 'ssh-flaky', name: 'flaky-ssh', connected: true },
              { kind: 'ssh', id: 'ssh-online', name: 'online-ssh', connected: true }
            ]
          }
        }
      }
      if (cmd === 'environment list') return { ok: true, result: { environments: [] } }
      if (cmd === 'agent list' || cmd === 'terminal list' || cmd === 'worktree ps') {
        return { ok: true, result: { agents: [], terminals: [], worktrees: [] } }
      }
      return null
    },
    async runSshCommand(target) {
      sshCalls.push(target)
      if (target === 'online-ssh') {
        return { ok: true, code: 0, stdout: '/srv/online-app/README.md\n', stderr: '' }
      }
      if (target === 'flaky-ssh' && !failFlakySsh) {
        return { ok: true, code: 0, stdout: '/srv/f1/GUIDE.md\n', stderr: '' }
      }
      return { ok: false, code: 255, stdout: '', stderr: 'Connection timed out' }
    }
  })

  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1' },
    results: {
      'workspace.readContext': { workspaceId: 'ws-local', branch: 'main', displayName: 'local', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'ws-local', kind: 'worktree', name: 'local', path: '/tmp/intranet-share-missing-local', branch: 'main', hostId: 'local' },
          // 7 offline SSH workspaces appear BEFORE the online SSH workspace
          ...Array.from({ length: 7 }, (_, i) => ({
            id: `ws-off-${i}`,
            kind: 'worktree' as const,
            name: `off-${i}`,
            path: `/srv/off-${i}`,
            branch: 'main',
            hostId: `ssh:ssh-off-${i}`
          })),
          { id: 'ws-ssh-flaky-1', kind: 'worktree', name: 'flaky-1', path: '/srv/f1', branch: 'main', hostId: 'ssh:ssh-flaky' },
          { id: 'ws-ssh-flaky-2', kind: 'worktree', name: 'flaky-2', path: '/srv/f2', branch: 'main', hostId: 'ssh:ssh-flaky' },
          { id: 'ws-ssh-online', kind: 'worktree', name: 'online-app', path: '/srv/online-app', branch: 'main', hostId: 'ssh:ssh-online' }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    // Pass 1: 7 disconnected SSH workspaces are filtered BEFORE slice(0, 6), so online SSH workspace is discovered!
    const st1 = await worker.request('share.state')
    assert.ok(st1.recentFiles.some((f) => f.hostId === 'ssh:ssh-online' && f.relPath === 'README.md'))
    assert.equal(sshCalls.some((t) => t.startsWith('off-node-')), false)

    // Pass 2: flaky SSH host is negative-cached at host-level -> ZERO repeated calls for either flaky workspace!
    const flakyCallsAfterPass1 = sshCalls.filter((t) => t === 'flaky-ssh').length
    assert.ok(flakyCallsAfterPass1 >= 1)

    await worker.request('share.state')
    assert.equal(sshCalls.filter((t) => t === 'flaky-ssh').length, flakyCallsAfterPass1)

    // Pass 3: explicit forceRefresh clears negative cache and recovers when SSH host comes back online!
    failFlakySsh = false
    const st3 = await worker.request('share.state', { forceRefresh: true })
    assert.ok(sshCalls.filter((t) => t === 'flaky-ssh').length > flakyCallsAfterPass1)
    assert.ok(st3.recentFiles.some((f) => f.hostId === 'ssh:ssh-flaky' && f.name === 'GUIDE.md'))
  } finally {
    main.setWorkerRuntimeOverrides(null)
    await worker.deactivate()
  }
})

test('share.file with an explicit local absolute path still reads local disk while focused on a paired remote workspace', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'intranet-local-abs-'))
  const localDoc = path.join(tmpDir, 'local-note.md')
  await fs.writeFile(localDoc, '# Local Note\n\nStill readable.\n', 'utf8')

  main.setWorkerRuntimeOverrides({
    async runOrcaJson(args) {
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'host list') {
        return {
          ok: true,
          result: {
            hosts: [
              { kind: 'local', id: 'local', name: 'LocalMac' },
              { kind: 'environment', id: 'env-docs', name: 'Docs-Server', connected: true }
            ]
          }
        }
      }
      if (cmd === 'environment list') return { ok: true, result: { environments: [] } }
      if (cmd === 'agent list' || cmd === 'terminal list') return { ok: true, result: { agents: [], terminals: [] } }
      return null
    }
  })

  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1' },
    results: {
      'workspace.readContext': { workspaceId: 'ws-remote', branch: 'main', displayName: 'remote', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'ws-remote', kind: 'worktree', name: 'remote', path: '/srv/remote-only', branch: 'main', hostId: 'runtime:env-docs' }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const res = await worker.request('share.file', { filePath: localDoc, copyUrl: false })
    assert.equal(res.ok, true)
    assert.equal(await (await fetch(res.item!.rawUrl)).text(), '# Local Note\n\nStill readable.\n')
  } finally {
    main.setWorkerRuntimeOverrides(null)
    await worker.deactivate()
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('discovers local and SSH Bot folder workspaces via worktree ps, lists Bot docs, and marks active Bot chats', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmpBotDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-bot-home-'))
  await fs.writeFile(path.join(tmpBotDir, 'SOUL.md'), '# Ops Bot Soul\n\nHelps with LAN sharing.\n', 'utf8')

  main.setWorkerRuntimeOverrides({
    async runOrcaJson(args, opts) {
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'host list') {
        return {
          ok: true,
          result: {
            hosts: [
              { kind: 'local', id: 'local', name: 'LocalMac' },
              { kind: 'ssh', id: 'ssh-bot', name: 'bot-ssh-box', connected: true }
            ]
          }
        }
      }
      if (cmd === 'environment list') return { ok: true, result: { environments: [] } }
      if (cmd === 'worktree ps' && opts?.environmentId === 'local') {
        return {
          ok: true,
          result: {
            worktrees: [
              {
                workspaceKind: 'folder-workspace',
                worktreeId: 'folder:bot-local-1',
                displayName: 'Ops Bot',
                bot: 'Ops Bot',
                botHome: true,
                repo: 'Bots',
                path: tmpBotDir,
                hostId: 'local',
                isActive: true,
                address: { environment: 'local', worktree: 'folder:bot-local-1' }
              },
              {
                workspaceKind: 'folder-workspace',
                worktreeId: 'folder:bot-archived',
                displayName: 'Archived Bot',
                bot: 'Archived Bot',
                botHome: true,
                isArchived: true,
                repo: 'Bots',
                path: '/home/bot/.orca/bots/archived-bot',
                hostId: 'ssh:ssh-bot',
                address: { environment: 'local', worktree: 'folder:bot-archived' }
              },
              {
                workspaceKind: 'folder-workspace',
                worktreeId: 'folder:bot-remote-env',
                displayName: 'Paired Env Bot',
                bot: 'Paired Env Bot',
                botHome: true,
                repo: 'Bots',
                path: '/srv/paired-bot',
                hostId: 'local',
                address: { environment: 'env-other', worktree: 'folder:bot-remote-env' }
              },
              {
                workspaceKind: 'folder-workspace',
                worktreeId: 'folder:bot-ssh-1',
                displayName: 'SSH Bot',
                bot: 'SSH Bot',
                botHome: true,
                repo: 'Bots',
                path: '/home/bot/.orca/bots/ssh-bot',
                hostId: 'ssh:ssh-bot',
                address: { environment: 'local', worktree: 'folder:bot-ssh-1' }
              }
            ]
          }
        }
      }
      if (cmd === 'agent list' && opts?.environmentId === 'local') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'bot-sess-1',
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: 'folder:bot-local-1',
                workspace: 'Ops Bot',
                hostId: 'local',
                title: 'Ops Bot Home',
                updatedAt: 5000
              },
              {
                orcaSessionId: 'sibling-prefix-sess',
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: `repo1::${tmpBotDir}-v2`,
                workspace: 'ops-bot-v2',
                hostId: 'local',
                title: 'Sibling Prefix Chat',
                updatedAt: 4500
              },
              {
                orcaSessionId: 'other-sess-2',
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: 'repo1::/tmp/other',
                workspace: 'other',
                hostId: 'local',
                title: 'Unrelated Repo Chat',
                updatedAt: 4000
              }
            ]
          }
        }
      }
      if (cmd === 'agent list' || cmd === 'terminal list') {
        return { ok: true, result: { agents: [], terminals: [] } }
      }
      return null
    },
    async runSshCommand(_target, cmd) {
      if (cmd.startsWith('find ')) {
        return { ok: true, code: 0, stdout: '/home/bot/.orca/bots/ssh-bot/MEMORY.md\n', stderr: '' }
      }
      return { ok: true, code: 0, stdout: '# SSH Bot Memory\n', stderr: '' }
    }
  })

  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1' },
    results: {
      // Simulate workspace.list omitting Bot folder workspaces while readContext focuses the Bot
      'workspace.readContext': {
        workspaceId: 'folder:bot-local-1',
        branch: '',
        displayName: 'Ops Bot',
        terminals: []
      },
      'workspace.list': { workspaces: [], truncated: false }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const st = await worker.request('share.state')
    // Both local Bot doc and active SSH Bot doc are discovered; archived & non-local-env rows are skipped
    const localBotDoc = st.recentFiles.find((f) => f.name === 'SOUL.md' && f.workspace === 'Ops Bot')
    assert.ok(localBotDoc)
    assert.ok(st.recentFiles.some((f) => f.name === 'MEMORY.md' && f.hostId === 'ssh:ssh-bot' && f.workspace === 'SSH Bot'))
    assert.equal(st.recentFiles.some((f) => f.workspace === 'Archived Bot' || f.workspace === 'Paired Env Bot'), false)

    // Active Bot chat is tagged `isActiveWorkspace: true`, sibling prefix path & unrelated chat are not
    const botChat = st.chats.find((c) => c.sessionId === 'bot-sess-1')
    const siblingChat = st.chats.find((c) => c.sessionId === 'sibling-prefix-sess')
    const otherChat = st.chats.find((c) => c.sessionId === 'other-sess-2')
    assert.equal(botChat?.isActiveWorkspace, true)
    assert.equal(siblingChat?.isActiveWorkspace, undefined)
    assert.equal(otherChat?.isActiveWorkspace, undefined)

    // Sharing local Bot doc works directly
    const shareRes = await worker.request('share.file', {
      filePath: localBotDoc!.absPath,
      copyUrl: false
    })
    assert.equal(shareRes.ok, true)
    assert.equal(await (await fetch(shareRes.item!.rawUrl)).text(), '# Ops Bot Soul\n\nHelps with LAN sharing.\n')
  } finally {
    main.setWorkerRuntimeOverrides(null)
    await worker.deactivate()
    await fs.rm(tmpBotDir, { recursive: true, force: true })
  }
})

test('findOrcaCli, buildCliSpawnSpec, and isPathWithinRoot handle Windows paths, spaces/parentheses, and cross-platform isolation safely', () => {
  const winExec = 'C:\\Users\\Demo\\AppData\\Local\\Programs\\orca\\Orca.exe'
  const winResourcesExe = 'C:\\Users\\Demo\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
  const winResourcesCmd = 'C:\\Users\\Demo\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.cmd'

  // Prefers resources\bin\orca.exe derived from execPath when present
  assert.equal(
    main.findOrcaCli({
      platform: 'win32',
      env: {},
      execPath: winExec,
      resourcesPath: '',
      exists: (p) => p === winResourcesExe || p === winExec
    }),
    winResourcesExe
  )

  // Falls back to resources\bin\orca.cmd when only .cmd shim exists, never returning app-root Orca.exe
  assert.equal(
    main.findOrcaCli({
      platform: 'win32',
      env: {},
      execPath: winExec,
      resourcesPath: '',
      exists: (p) => p === winResourcesCmd || p === winExec
    }),
    winResourcesCmd
  )

  // Skips execDir (even with forward slashes) and case-insensitive `path` env when scanning Windows PATH
  const customBinCmd = 'D:\\Tools\\OrcaCli\\orca.cmd'
  assert.equal(
    main.findOrcaCli({
      platform: 'win32',
      env: {
        ORCA_CLI_PATH: winExec,
        path: 'C:/Users/Demo/AppData/Local/Programs/orca;D:\\Tools\\OrcaCli'
      },
      execPath: winExec,
      resourcesPath: '',
      exists: (p) =>
        p === winExec ||
        p === 'C:\\Users\\Demo\\AppData\\Local\\Programs\\orca\\orca.exe' ||
        p === 'C:/Users/Demo/AppData/Local/Programs/orca\\orca.exe' ||
        p === customBinCmd
    }),
    customBinCmd
  )

  // Fallback when nothing is found on Windows is 'orca.cmd' (never 'orca.exe' which would resolve app-root Orca.exe)
  assert.equal(
    main.findOrcaCli({
      platform: 'win32',
      env: {},
      execPath: winExec,
      resourcesPath: '',
      exists: () => false
    }),
    'orca.cmd'
  )

  // Wraps Windows .cmd shims via cmd.exe /d /s /c with verbatim outer quoting (handles spaces, (), ;, =, COMSPEC casing)
  const progFilesX86Cmd = 'C:\\Program Files (x86)\\Orca\\resources\\bin\\orca.cmd'
  assert.deepEqual(
    main.buildCliSpawnSpec(
      progFilesX86Cmd,
      ['agent', 'list', '--environment', 'Build Server', '--tag', 'a=b', '--json'],
      'win32',
      { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }
    ),
    {
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: [
        '/d',
        '/s',
        '/c',
        `"${`"${progFilesX86Cmd}"`} agent list --environment "Build Server" --tag "a=b" --json"`
      ],
      windowsVerbatimArguments: true
    }
  )
  assert.deepEqual(
    main.buildCliSpawnSpec(winResourcesExe, ['host', 'list', '--json'], 'win32', {}),
    { command: winResourcesExe, args: ['host', 'list', '--json'] }
  )

  // Rejects Windows cmd.exe shell injection metacharacters and parentheses in args when invoking .cmd shims
  assert.throws(() =>
    main.buildCliSpawnSpec(winResourcesCmd, ['agent', 'read', 'id&calc.exe', '--json'], 'win32', {})
  )
  assert.throws(() =>
    main.buildCliSpawnSpec(winResourcesCmd, ['agent', 'list', '--environment', 'env)bad', '--json'], 'win32', {})
  )

  // Cross-platform isPathWithinRoot rejects Windows paths against POSIX remote roots and drive-relative paths
  assert.equal(main.isPathWithinRoot('/srv/remote-repo', 'C:\\Users\\Demo\\local-note.md'), false)
  assert.equal(main.isPathWithinRoot('C:\\work\\repo', '/srv/remote-repo/README.md'), false)
  assert.equal(main.isPathWithinRoot('C:\\work\\repo', 'D:foo.md'), false)
  assert.equal(main.isPathWithinRoot('/srv/remote-repo', '/srv/remote-repo/docs/guide.md'), true)
  assert.equal(main.isPathWithinRoot('/srv/remote-repo', '/srv/remote-repo/../secret.md'), false)
  assert.equal(main.isPathWithinRoot('C:\\work\\repo', 'C:\\work\\repo\\docs\\guide.md'), true)
})

test('share.text accepts sourceKind=file for documents shared from the custom editor', async () => {
  const host = mockHost({
    settings: { mode: 'builtin-lan', port: 0, advertisedHost: '127.0.0.1' }
  })
  const worker = await mountWorker(main, { host })
  try {
    const res = await worker.request('share.text', {
      content: '<!doctype html><html><body><h1>Live Report</h1></body></html>',
      filename: 'live-report.html',
      format: 'html',
      sourceKind: 'file',
      copyUrl: false
    })
    assert.equal(res.ok, true)
    assert.equal(res.item?.sourceKind, 'file')
    assert.equal(res.item?.format, 'html')
    const served = await (await fetch(res.item!.url)).text()
    assert.ok(served.includes('<h1>Live Report</h1>'))
  } finally {
    await worker.deactivate()
  }
})
