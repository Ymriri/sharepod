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
