import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type {
  ChatSessionItem,
  LiveTerminalItem,
  PageResult,
  RecentFileItem,
  ShareRecord,
  ShareSummary,
  UnresolvedPublication
} from './protocol'

function makeSummary(overrides: Partial<ShareSummary> = {}): ShareSummary {
  return {
    workerInstanceId: 'w-test-1',
    mode: 'builtin-lan',
    language: 'auto',
    locale: 'en',
    hasAuthToken: false,
    serverRunning: true,
    serverUrl: 'http://192.168.1.25:17890',
    localIps: [],
    storage: {
      directory: '/tmp/sharepod-test',
      usedBytes: 0,
      maxStorageMb: 512,
      maxStagingMb: 1024,
      expireHours: 0,
      totalItems: 0
    },
    allowDirectoryBrowse: false,
    defaultFolder: '2026-12-22',
    workspaceName: 'sample-api',
    hosts: [{ hostId: 'local', kind: 'local', name: 'LocalMac', connected: true }],
    counts: { chats: 1, activeWorkspaceChats: 1, files: 1, terminals: 1, archive: 0, unresolved: 0 },
    discoveryCapped: false,
    archiveRev: 1,
    sourceRev: 1,
    configRev: 1,
    opsRev: 1,
    ...overrides
  }
}

function pageOf<T>(items: T[], revision = 1, workerInstanceId = 'w-test-1'): PageResult<T> {
  return { items, hasMore: false, total: items.length, revision, workerInstanceId }
}

test('renders thin paginated v0.9 panel, triggers detached chat/terminal/clipboard/file-path sharing, and reacts to coalesced share.updated hints', async () => {
  const archive: ShareRecord[] = []
  const chats: ChatSessionItem[] = [
    { sessionId: 'sess-1', title: 'Debug Redis Timeout', agent: 'antigravity', kind: 'chat', state: 'done', updatedAt: Date.now(), hostId: 'local', isActiveWorkspace: true }
  ]
  const files: RecentFileItem[] = [
    { relPath: 'docs/report.md', absPath: '/tmp/docs/report.md', name: 'report.md', updatedAt: Date.now(), hostId: 'local' }
  ]
  const terminals: LiveTerminalItem[] = [{ id: 'term_1', title: 'dev-server', hostId: 'local' }]
  const startedPayloads: Array<Record<string, unknown>> = []
  let receivedLocale: string | undefined

  const host = mockHost({
    requests: {
      'share.summary': (input) => {
        receivedLocale = input?.locale
        return makeSummary({
          storage: { directory: '/tmp/sharepod-test', usedBytes: 88, maxStorageMb: 512, maxStagingMb: 1024, expireHours: 0, totalItems: archive.length },
          counts: { chats: chats.length, activeWorkspaceChats: 1, files: files.length, terminals: terminals.length, archive: archive.length, unresolved: 0 }
        })
      },
      'share.list': () => pageOf(archive),
      'share.unresolved': () => pageOf<UnresolvedPublication>([]),
      'source.chats': () => pageOf(chats),
      'source.files': () => pageOf(files),
      'source.terminals': () => pageOf(terminals),
      'share.start': (input) => {
        startedPayloads.push(input as unknown as Record<string, unknown>)
        const rec: ShareRecord = {
          id: `id${startedPayloads.length}`,
          group: '2026-12-22',
          filename: `share-${startedPayloads.length}.md`,
          format: 'md',
          mode: 'builtin-lan',
          url: `http://192.168.1.25:17890/s/2026-12-22/share-${startedPayloads.length}.md`,
          rawUrl: `http://192.168.1.25:17890/raw/2026-12-22/share-${startedPayloads.length}.md`,
          downloadUrl: `http://192.168.1.25:17890/download/2026-12-22/share-${startedPayloads.length}.md`,
          size: 88,
          createdAt: Date.now()
        }
        archive.unshift(rec)
        return { operationId: `w-test-1:${startedPayloads.length}:ok`, workerInstanceId: 'w-test-1', phase: 'completed', result: { ok: true, item: rec, copied: true } }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  try {
    assert.equal(receivedLocale, 'en-US')
    assert.ok(view.find({ text: '1-Click Share Clipboard → 2026-12-22/' }))
    assert.ok(view.find({ label: 'Debug Redis Timeout' }))

    await view.press({ label: 'Debug Redis Timeout' })
    await view.post('share.updated', { eventSeq: 1, changed: ['archive'] })
    assert.ok(view.find({ text: 'http://192.168.1.25:17890/s/2026-12-22/share-1.md' }))
    assert.equal(startedPayloads[0].kind, 'chat')
    assert.ok(typeof startedPayloads[0].clientRequestId === 'string')

    await view.toggle({ label: 'Active Terminals (1)' })
    await view.press({ label: 'dev-server' })
    assert.equal(startedPayloads[1].kind, 'terminal')

    await view.press({ text: '1-Click Share Clipboard → 2026-12-22/' })
    assert.equal(startedPayloads[2].kind, 'clipboard')

    // New Share by File Path input bypasses editor chunking completely
    await view.toggle({ label: 'Share by Path / Session ID / Paste (Optional)' })
    await view.type({ label: 'File Path (Local or SSH)' }, '/tmp/huge-log.md', { replace: true })
    await view.press({ text: 'Share File' })
    assert.equal(startedPayloads[3].kind, 'file')
    assert.equal(startedPayloads[3].filePath, '/tmp/huge-log.md')
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('renders Chinese auto locale, LAN IP picker, unresolved upload dismissal, and storageError fail-closed callout', async () => {
  const unresolved: UnresolvedPublication[] = [
    {
      opId: 'w-old:9:ambig',
      clientRequestId: 'cr-9',
      group: '2026-12-22',
      filename: 'put-file.md',
      putUrl: 'http://192.168.1.10/share/2026-12-22/put-file.md',
      viewUrl: 'http://192.168.1.10/share/2026-12-22/put-file.md',
      createdAt: Date.now(),
      phase: 'outcome_unknown'
    }
  ]
  let dismissedId = ''
  let selectedHost = ''

  const host = mockHost({
    requests: {
      'share.summary': () =>
        makeSummary({
          locale: 'zh',
          localIps: [
            { address: '192.168.1.25', interfaceName: 'en0', kind: 'lan' },
            { address: '10.9.0.1', interfaceName: 'utun4', kind: 'vpn' }
          ],
          autoLanHost: '192.168.1.25',
          activeLanHost: '192.168.1.25',
          counts: { chats: 0, activeWorkspaceChats: 0, files: 0, terminals: 0, archive: 0, unresolved: unresolved.length },
          storageError: 'Corrupt index.json'
        }),
      'share.list': () => pageOf<ShareRecord>([]),
      'share.unresolved': () => pageOf(unresolved),
      'source.chats': () => pageOf<ChatSessionItem>([]),
      'source.files': () => pageOf<RecentFileItem>([]),
      'source.terminals': () => pageOf<LiveTerminalItem>([]),
      'share.resolveIntent': ({ opId }) => {
        dismissedId = opId
        unresolved.length = 0
        return { ok: true }
      },
      'share.setHost': ({ host: next }) => {
        selectedHost = next
        return { ok: true, serverUrl: `http://${next || '192.168.1.25'}:17890` }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })
  try {
    assert.ok(view.find({ label: '存储目录异常' }))
    assert.ok(view.find({ text: 'Corrupt index.json' }))
    assert.ok(view.find({ label: '待确认上传 (1)' }))
    await view.press({ text: '已核实并忽略' })
    assert.equal(dismissedId, 'w-old:9:ambig')

    await view.select({ label: '共享 IP' }, '10.9.0.1')
    assert.equal(selectedHost, '10.9.0.1')
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('renders Bot badges and Bots filter, and sends explicit hostId=local when active workspace is remote', async () => {
  const chats: ChatSessionItem[] = [
    {
      sessionId: 'bot-1',
      title: 'Daily Triage',
      agent: 'antigravity',
      workspace: 'Ops Helper',
      kind: 'chat',
      state: 'done',
      updatedAt: Date.now(),
      hostId: 'local',
      isBot: true,
      botName: 'Ops Helper'
    }
  ]
  const files: RecentFileItem[] = [
    {
      relPath: 'guide.md',
      absPath: '/tmp/bot/guide.md',
      name: 'guide.md',
      updatedAt: Date.now(),
      hostId: 'local',
      workspace: 'Ops Helper',
      isBot: true,
      botName: 'Ops Helper'
    }
  ]
  const archive: ShareRecord[] = [
    {
      id: 'botarch1',
      group: '2026-12-22',
      filename: 'triage.md',
      format: 'md',
      mode: 'builtin-lan',
      url: 'http://192.168.1.25:17890/s/2026-12-22/triage.md',
      rawUrl: 'http://192.168.1.25:17890/raw/2026-12-22/triage.md',
      downloadUrl: 'http://192.168.1.25:17890/download/2026-12-22/triage.md',
      size: 128,
      createdAt: Date.now(),
      sourceKind: 'chat',
      chatMeta: { title: 'Daily Triage', agent: 'antigravity', sessionId: 'bot-1', messageCount: 2, isBot: true, botName: 'Ops Helper' }
    }
  ]
  const seenChatScopes: string[] = []
  const startedPayloads: Array<Record<string, unknown>> = []

  const host = mockHost({
    requests: {
      'share.summary': () =>
        makeSummary({
          locale: 'zh',
          activeHost: { hostId: 'ssh:devbox', kind: 'ssh', name: 'devbox', connected: true },
          hosts: [
            { hostId: 'local', kind: 'local', name: 'LocalMac', connected: true },
            { hostId: 'ssh:devbox', kind: 'ssh', name: 'devbox', connected: true }
          ],
          counts: { chats: 1, activeWorkspaceChats: 0, bots: 1, files: 1, terminals: 0, archive: 1, unresolved: 0 }
        }),
      'share.list': () => pageOf(archive),
      'share.unresolved': () => pageOf<UnresolvedPublication>([]),
      'source.chats': (input) => {
        seenChatScopes.push(input?.scope || '')
        return pageOf(chats)
      },
      'source.files': () => pageOf(files),
      'source.terminals': () => pageOf<LiveTerminalItem>([]),
      'share.start': (input) => {
        startedPayloads.push(input as unknown as Record<string, unknown>)
        return { operationId: 'w-test-1:bot:ok', workerInstanceId: 'w-test-1', phase: 'completed', result: { ok: true, item: archive[0] } }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })
  try {
    // Bot label visible on chat list item and Bot badge visible on archive card
    const botChatNode = view.find({ label: 'Daily Triage' })
    assert.ok(botChatNode)
    assert.ok(JSON.stringify(view.tree()).includes('[机器人] antigravity · Ops Helper'))
    assert.ok(view.find({ text: '机器人' }))

    // Bots scope filter requests scope='bots'
    await view.select({ label: '主机' }, 'bots')
    assert.ok(seenChatScopes.includes('bots'))

    // Bot doc shows [机器人] label
    await view.toggle({ label: '工作区最近文档 (1)' })
    assert.ok(JSON.stringify(view.tree()).includes('[机器人] guide.md · Ops Helper'))

    // Sharing local path while active host is SSH MUST explicitly send hostId: 'local'
    await view.toggle({ label: '按路径 / Session ID 共享 / 手动粘贴（可选）' })
    await view.type({ label: '文件路径（本机或 SSH）' }, '/tmp/local-file.md', { replace: true })
    await view.press({ text: '按路径共享' })
    assert.equal(startedPayloads[0].kind, 'file')
    assert.equal(startedPayloads[0].hostId, 'local')

    // Sharing Bot chat passes isBot and botName through to worker
    await view.press({ label: 'Daily Triage' })
    assert.equal(startedPayloads[1].kind, 'chat')
    assert.equal(startedPayloads[1].isBot, true)
    assert.equal(startedPayloads[1].botName, 'Ops Helper')

    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})
