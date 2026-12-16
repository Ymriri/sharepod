import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: {
    settings: { mode: 'builtin-lan', port: 0, folderGranularity: 'day', language: 'en' }
  },
  withShares: {
    settings: {
      mode: 'http-put',
      language: 'en',
      putUrlTemplate: 'http://192.168.1.10/share/{group}/{filename}'
    },
    storage: {
      'shares.v1': [
        {
          id: 'a1b2c3d4',
          group: '2026-12-12',
          filename: '172200-context.md',
          format: 'md',
          mode: 'http-put',
          url: 'http://192.168.1.10/share/2026-12-12/172200-context.md',
          rawUrl: 'http://192.168.1.10/share/2026-12-12/172200-context.md',
          downloadUrl: 'http://192.168.1.10/share/2026-12-12/172200-context.md',
          size: 420,
          createdAt: 1797060000000
        }
      ]
    }
  },
  darkChinese: {
    theme: 'dark',
    settings: { mode: 'builtin-lan', port: 0, folderGranularity: 'day', language: 'zh' }
  },
  remotePairedHost: {
    settings: { mode: 'builtin-lan', port: 0, folderGranularity: 'day', language: 'en' },
    requests: {
      'share.state': {
        mode: 'builtin-lan',
        language: 'en',
        locale: 'en',
        hasAuthToken: false,
        serverRunning: true,
        serverUrl: 'http://192.168.1.25:17890',
        allowDirectoryBrowse: false,
        defaultFolder: '2026-12-16',
        workspaceName: 'remote-service',
        activeHost: {
          hostId: 'runtime:env-demo',
          kind: 'environment',
          name: 'Build-Box',
          environmentId: 'env-demo',
          connected: true
        },
        hosts: [
          { hostId: 'local', kind: 'local', name: 'LocalMac', connected: true },
          {
            hostId: 'runtime:env-demo',
            kind: 'environment',
            name: 'Build-Box',
            environmentId: 'env-demo',
            connected: true
          }
        ],
        chats: [
          {
            sessionId: 'remote-demo-1',
            title: 'Remote Build Debug',
            agent: 'claude',
            workspace: 'remote-service',
            kind: 'chat',
            state: 'done',
            updatedAt: 1797060000000,
            hostId: 'runtime:env-demo',
            hostName: 'Build-Box',
            environmentId: 'env-demo'
          },
          {
            sessionId: 'local-demo-1',
            title: 'Local Docs Review',
            agent: 'codex',
            workspace: 'docs',
            kind: 'chat',
            state: 'done',
            updatedAt: 1797059000000,
            hostId: 'local',
            hostName: 'LocalMac'
          }
        ],
        recentFiles: [],
        terminals: [
          {
            id: 'term_remote_demo',
            title: 'build-log',
            hostId: 'runtime:env-demo',
            hostName: 'Build-Box',
            environmentId: 'env-demo'
          }
        ],
        items: []
      }
    }
  }
})
