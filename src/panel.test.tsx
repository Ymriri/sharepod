import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { ShareState } from './protocol'

function makeSampleState(overrides: Partial<ShareState> = {}): ShareState {
  return {
    mode: 'builtin-lan',
    language: 'auto',
    locale: 'en',
    hasAuthToken: false,
    serverRunning: true,
    serverUrl: 'http://192.168.1.25:17890',
    allowDirectoryBrowse: false,
    defaultFolder: '2026-12-12',
    workspaceName: 'sample-api',
    chats: [
      {
        sessionId: 'sess-1',
        title: 'Debug Redis Timeout',
        agent: 'antigravity',
        kind: 'chat',
        state: 'done',
        updatedAt: Date.now()
      }
    ],
    recentFiles: [
      { relPath: 'docs/report.md', absPath: '/tmp/docs/report.md', name: 'report.md', updatedAt: Date.now() }
    ],
    terminals: [{ id: 'term_1', title: 'dev-server' }],
    items: [],
    ...overrides
  }
}

test('renders English native workspace lists and triggers 1-click chat, terminal, and clipboard sharing', async () => {
  const current = makeSampleState()
  let receivedLocale: string | undefined
  const host = mockHost({
    requests: {
      'share.state': (input) => {
        receivedLocale = input?.locale
        return current
      },
      'share.chat': ({ sessionId }) => {
        const item = {
          id: 'chat1234',
          group: '2026-12-12',
          filename: `172200-${sessionId}.md`,
          format: 'md' as const,
          mode: 'builtin-lan' as const,
          sourceKind: 'chat' as const,
          url: `http://192.168.1.25:17890/s/2026-12-12/172200-${sessionId}.md`,
          rawUrl: `http://192.168.1.25:17890/raw/2026-12-12/172200-${sessionId}.md`,
          downloadUrl: `http://192.168.1.25:17890/download/2026-12-12/172200-${sessionId}.md`,
          size: 88,
          createdAt: Date.now()
        }
        current.items = [item, ...current.items]
        return { ok: true, item, copied: true }
      },
      'share.terminal': ({ terminalId }) => {
        const item = {
          id: 'term5678',
          group: '2026-12-12',
          filename: `${terminalId}-abc123.md`,
          format: 'md' as const,
          mode: 'builtin-lan' as const,
          sourceKind: 'terminal' as const,
          url: `http://192.168.1.25:17890/s/2026-12-12/${terminalId}-abc123.md`,
          rawUrl: `http://192.168.1.25:17890/raw/2026-12-12/${terminalId}-abc123.md`,
          downloadUrl: `http://192.168.1.25:17890/download/2026-12-12/${terminalId}-abc123.md`,
          size: 64,
          createdAt: Date.now()
        }
        current.items = [item, ...current.items]
        return { ok: true, item, copied: true }
      },
      'share.clipboard': () => {
        const item = {
          id: 'deadbeef',
          group: '2026-12-12',
          filename: '172200-dead.md',
          format: 'md' as const,
          mode: 'builtin-lan' as const,
          url: 'http://192.168.1.25:17890/s/2026-12-12/172200-dead.md',
          rawUrl: 'http://192.168.1.25:17890/raw/2026-12-12/172200-dead.md',
          downloadUrl: 'http://192.168.1.25:17890/download/2026-12-12/172200-dead.md',
          size: 42,
          createdAt: Date.now()
        }
        current.items = [item, ...current.items]
        return { ok: true, item, copied: true }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  assert.equal(receivedLocale, 'en-US')
  assert.ok(view.find({ text: '1-Click Share Clipboard → 2026-12-12/' }))
  assert.ok(view.find({ label: 'Debug Redis Timeout' }))
  assert.ok(view.find({ label: 'Recent Workspace Docs (1)' }))
  assert.ok(view.find({ label: 'Active Terminals (1)' }))

  // 1-click full conversation share
  await view.press({ label: 'Debug Redis Timeout' })
  await view.post('share.updated', current)
  assert.ok(view.find({ text: 'http://192.168.1.25:17890/s/2026-12-12/172200-sess-1.md' }))

  // 1-click active terminal share (expand collapsible first)
  await view.toggle({ label: 'Active Terminals (1)' })
  await view.press({ label: 'dev-server' })
  await view.post('share.updated', current)
  assert.ok(view.find({ text: 'http://192.168.1.25:17890/s/2026-12-12/term_1-abc123.md' }))

  // 1-click clipboard share
  await view.press({ text: '1-Click Share Clipboard → 2026-12-12/' })
  await view.post('share.updated', current)
  assert.ok(view.find({ text: 'http://192.168.1.25:17890/s/2026-12-12/172200-dead.md' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('remote SSH document click forwards its host, sshHost, and path while a local workspace is active', async () => {
  const captured: Array<Record<string, unknown>> = []
  const host = mockHost({
    requests: {
      'share.state': () => makeSampleState({
        activeHost: { hostId: 'local', kind: 'local', name: 'LocalMac' },
        recentFiles: [
          {
            relPath: 'docs/remote.md',
            absPath: '/srv/project/docs/remote.md',
            name: 'remote.md',
            updatedAt: 1000,
            hostId: 'ssh:ssh-gpu',
            hostName: 'GPU-Box',
            sshHost: 'gpu-box'
          }
        ]
      }),
      'share.file': (input) => {
        captured.push(input as unknown as Record<string, unknown>)
        return { ok: false, error: 'Test result' }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'en-US' })
  try {
    await view.toggle({ label: 'Recent Workspace Docs (1)' })
    await view.press({ label: 'remote.md' })
    assert.equal(captured[0].hostId, 'ssh:ssh-gpu')
    assert.equal(captured[0].sshHost, 'gpu-box')
    assert.equal(captured[0].filePath, '/srv/project/docs/remote.md')
    assert.ok(Object.values(captured[0]).every((value) => value !== undefined))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('automatically switches panel UI to Chinese when Orca env.locale is zh-CN', async () => {
  const current = makeSampleState({ locale: 'zh' })
  let receivedLocale: string | undefined
  const host = mockHost({
    requests: {
      'share.state': (input) => {
        receivedLocale = input?.locale
        return current
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })
  assert.equal(receivedLocale, 'zh-CN')
  assert.ok(view.find({ text: '内网共享' }))
  assert.ok(view.find({ text: '一键共享剪贴板 → 2026-12-12/' }))
  assert.ok(view.find({ label: '工作区最近文档 (1)' }))
  assert.ok(view.find({ label: '工作区终端 (1)' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('exposes Bearer token configuration in http-put mode', async () => {
  const current = makeSampleState({ mode: 'http-put', serverRunning: false })
  let savedToken = ''
  const host = mockHost({
    requests: {
      'share.state': () => current,
      'share.setToken': ({ token }) => {
        savedToken = token
        current.hasAuthToken = Boolean(token)
        return { ok: true }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  await view.toggle({ label: 'HTTP PUT Bearer Token (Optional)' })
  await view.type({ label: 'Bearer Token' }, 'secret-lan-token')
  await view.press({ text: 'Save Token' })
  assert.equal(savedToken, 'secret-lan-token')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('supports multi-host chat filtering, paired host chat/terminal forwarding, and remote host doc hint', async () => {
  const current = makeSampleState({
    activeHost: { hostId: 'runtime:env-gpu', kind: 'environment', name: 'GPU-Server', environmentId: 'env-gpu', connected: true },
    hosts: [
      { hostId: 'local', kind: 'local', name: 'LocalMac', connected: true },
      { hostId: 'runtime:env-gpu', kind: 'environment', name: 'GPU-Server', environmentId: 'env-gpu', connected: true }
    ],
    chats: [
      {
        sessionId: 'remote-sess-99',
        title: 'Train Vision Model',
        agent: 'claude',
        workspace: 'ml-pipeline',
        kind: 'chat',
        state: 'done',
        updatedAt: Date.now(),
        hostId: 'runtime:env-gpu',
        hostName: 'GPU-Server / ssh-node-1',
        environmentId: 'env-gpu'
      },
      {
        sessionId: 'local-sess-1',
        title: 'Local Refactor',
        agent: 'codex',
        workspace: 'web-app',
        kind: 'chat',
        state: 'done',
        updatedAt: Date.now() - 1000,
        hostId: 'local',
        hostName: 'LocalMac'
      }
    ],
    recentFiles: [],
    terminals: [
      {
        id: 'term_remote_1',
        title: 'gpu-train',
        hostId: 'runtime:env-gpu',
        hostName: 'GPU-Server / ssh-node-1',
        environmentId: 'env-gpu'
      }
    ]
  })

  let capturedChatInput: Record<string, unknown> | null = null
  let capturedTermInput: Record<string, unknown> | null = null

  const host = mockHost({
    requests: {
      'share.state': () => current,
      'share.chat': (input) => {
        capturedChatInput = input as unknown as Record<string, unknown>
        return {
          ok: true,
          copied: true,
          item: {
            id: 'rc1',
            group: '2026-12-16',
            filename: 'remote.md',
            format: 'md',
            mode: 'builtin-lan',
            sourceKind: 'chat',
            chatMeta: { title: 'Train Vision Model', agent: 'claude', sessionId: 'remote-sess-99', messageCount: 2, hostName: 'GPU-Server' },
            url: 'http://192.168.1.25:17890/s/2026-12-16/remote.md',
            rawUrl: 'http://192.168.1.25:17890/raw/2026-12-16/remote.md',
            downloadUrl: 'http://192.168.1.25:17890/download/2026-12-16/remote.md',
            size: 120,
            createdAt: Date.now()
          }
        }
      },
      'share.terminal': (input) => {
        capturedTermInput = input as unknown as Record<string, unknown>
        return {
          ok: true,
          copied: true,
          item: {
            id: 'rt1',
            group: '2026-12-16',
            filename: 'gpu-train.md',
            format: 'md',
            mode: 'builtin-lan',
            sourceKind: 'terminal',
            url: 'http://192.168.1.25:17890/s/2026-12-16/gpu-train.md',
            rawUrl: 'http://192.168.1.25:17890/raw/2026-12-16/gpu-train.md',
            downloadUrl: 'http://192.168.1.25:17890/download/2026-12-16/gpu-train.md',
            size: 80,
            createdAt: Date.now()
          }
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  assert.ok(view.find({ text: /Remote host: GPU-Server/ }))
  assert.ok(view.find({ text: /Remote Host Docs/ }))
  assert.ok(view.find({ text: /Intranet Share/ }))

  // Filter by paired host via Select (uses canonical host label from st.hosts, not inner SSH suffix)
  const hostSelect = view.find({ label: 'Host' })
  assert.ok(hostSelect)
  const opts = (hostSelect.props.options as Array<{ value: string; label: string }>) || []
  assert.ok(opts.some((o) => o.value === 'runtime:env-gpu' && o.label === 'GPU-Server (1)'))
  await view.select({ label: 'Host' }, 'runtime:env-gpu')
  assert.ok(view.find({ label: 'Train Vision Model' }))
  assert.equal(view.find({ label: 'Local Refactor' }), null)

  // Clicking remote chat forwards environmentId & hostId cleanly without undefined values
  await view.press({ label: 'Train Vision Model' })
  assert.equal(capturedChatInput?.environmentId, 'env-gpu')
  assert.equal(capturedChatInput?.hostId, 'runtime:env-gpu')
  assert.equal(capturedChatInput?.hostName, 'GPU-Server / ssh-node-1')

  // Clicking paired terminal forwards environmentId cleanly
  await view.toggle({ label: 'Active Terminals (1)' })
  await view.press({ label: 'gpu-train' })
  assert.equal(capturedTermInput?.environmentId, 'env-gpu')

  // When remote chats disappear, stale hostFilter must NOT leak into manual Session ID sharing
  const localOnlyState = makeSampleState({
    activeHost: { hostId: 'local', kind: 'local', name: 'LocalMac', connected: true },
    hosts: [{ hostId: 'local', kind: 'local', name: 'LocalMac', connected: true }],
    chats: [current.chats[1]]
  })
  await view.post('share.updated', localOnlyState)
  capturedChatInput = null
  await view.toggle({ label: 'Share by Session ID / Paste Text (Optional)' })
  await view.type({ label: 'orcaSessionId / orcaTabId' }, 'manual-local-123')
  await view.press({ text: 'Share Session' })
  assert.equal(capturedChatInput?.sessionId, 'manual-local-123')
  assert.equal(capturedChatInput?.hostId, undefined)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('defaults chat list to Current Workspace scope, supports cross-workspace search, and paginates large chat lists', async () => {
  const chats = [
    {
      sessionId: 'ws-chat-1',
      title: 'Active Task One',
      agent: 'codex',
      workspace: 'current-app',
      kind: 'chat',
      state: 'done',
      updatedAt: 20_000,
      hostId: 'local',
      hostName: 'LocalMac',
      isActiveWorkspace: true
    },
    {
      sessionId: 'ws-chat-2',
      title: 'Active Task Two',
      agent: 'claude',
      workspace: 'current-app',
      kind: 'chat',
      state: 'done',
      updatedAt: 19_000,
      hostId: 'local',
      hostName: 'LocalMac',
      isActiveWorkspace: true
    },
    ...Array.from({ length: 10 }, (_, idx) => ({
      sessionId: `other-chat-${idx + 1}`,
      title: `Other Workspace Chat ${idx + 1}`,
      agent: 'codex',
      workspace: `repo-${idx + 1}`,
      kind: 'chat',
      state: 'done',
      updatedAt: 10_000 - idx * 100,
      hostId: 'local',
      hostName: 'LocalMac'
    }))
  ]

  const host = mockHost({
    requests: {
      'share.state': () => makeSampleState({ chats })
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  try {
    // Defaults to Current Workspace (2 chats) instead of dumping all 12
    assert.ok(view.find({ label: 'Active Task One' }))
    assert.ok(view.find({ label: 'Active Task Two' }))
    assert.equal(view.find({ label: 'Other Workspace Chat 1' }), null)

    // Typing a query searches across all loaded workspaces immediately
    await view.type({ label: 'Search chats' }, 'Other Workspace Chat 9')
    assert.ok(view.find({ label: 'Other Workspace Chat 9' }))
    await view.type({ label: 'Search chats' }, '', { replace: true })

    // Single-host scope selector labels all chats as All Workspaces (12) instead of All Hosts
    const scopeSelect = view.find({ label: 'Host' })
    assert.ok(scopeSelect)
    const scopeOpts = (scopeSelect.props.options as Array<{ value: string; label: string }>) || []
    assert.ok(scopeOpts.some((o) => o.value === 'all' && o.label === 'All Workspaces (12)'))

    // Switching scope to All Workspaces shows top 8 first + Show all (12) button
    await view.select({ label: 'Host' }, 'all')
    assert.ok(view.find({ label: 'Other Workspace Chat 6' }))
    assert.equal(view.find({ label: 'Other Workspace Chat 10' }), null)
    assert.ok(view.find({ text: 'Show all (12)' }))

    await view.press({ text: 'Show all (12)' })
    assert.ok(view.find({ label: 'Other Workspace Chat 10' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})
