import { defineCheck } from 'orca/testing'

const emptyPage = (revision = 1, workerInstanceId = 'check-worker') => ({
  items: [],
  hasMore: false,
  total: 0,
  revision,
  workerInstanceId
})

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
    requests: {
      'share.summary': {
        workerInstanceId: 'check-worker',
        mode: 'http-put',
        language: 'en',
        locale: 'en',
        hasAuthToken: false,
        serverRunning: false,
        serverUrl: 'http://192.168.1.25:17890',
        localIps: [],
        storage: {
          directory: '/tmp/sharepod-demo',
          usedBytes: 0,
          maxStorageMb: 512,
          maxStagingMb: 1024,
          expireHours: 0,
          totalItems: 1
        },
        allowDirectoryBrowse: false,
        defaultFolder: '2026-12-12',
        workspaceName: 'demo-app',
        hosts: [{ hostId: 'local', kind: 'local', name: 'LocalMac', connected: true }],
        counts: { chats: 0, activeWorkspaceChats: 0, files: 0, terminals: 0, archive: 1, unresolved: 0 },
        discoveryCapped: false,
        archiveRev: 1,
        sourceRev: 1,
        configRev: 1,
        opsRev: 1
      },
      'share.list': {
        items: [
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
        ],
        hasMore: false,
        total: 1,
        revision: 1,
        workerInstanceId: 'check-worker'
      },
      'share.unresolved': emptyPage(),
      'source.chats': emptyPage(),
      'source.files': emptyPage(),
      'source.terminals': emptyPage()
    }
  },
  darkChinese: {
    theme: 'dark',
    settings: { mode: 'builtin-lan', port: 0, folderGranularity: 'day', language: 'zh' }
  },
  remotePairedHost: {
    settings: { mode: 'builtin-lan', port: 0, folderGranularity: 'day', language: 'en' },
    requests: {
      'share.summary': {
        workerInstanceId: 'check-worker',
        mode: 'builtin-lan',
        language: 'en',
        locale: 'en',
        hasAuthToken: false,
        serverRunning: true,
        serverUrl: 'http://192.168.1.25:17890',
        localIps: [],
        storage: {
          directory: '/tmp/sharepod-demo',
          usedBytes: 0,
          maxStorageMb: 512,
          maxStagingMb: 1024,
          expireHours: 0,
          totalItems: 0
        },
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
          { hostId: 'runtime:env-demo', kind: 'environment', name: 'Build-Box', environmentId: 'env-demo', connected: true }
        ],
        counts: { chats: 2, activeWorkspaceChats: 1, files: 0, terminals: 1, archive: 0, unresolved: 0 },
        discoveryCapped: false,
        archiveRev: 1,
        sourceRev: 1,
        configRev: 1,
        opsRev: 1
      },
      'share.list': emptyPage(),
      'share.unresolved': emptyPage(),
      'source.chats': {
        items: [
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
            environmentId: 'env-demo',
            isActiveWorkspace: true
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
        hasMore: false,
        total: 2,
        revision: 1,
        workerInstanceId: 'check-worker'
      },
      'source.files': emptyPage(),
      'source.terminals': {
        items: [
          {
            id: 'term_remote_demo',
            title: 'build-log',
            hostId: 'runtime:env-demo',
            hostName: 'Build-Box',
            environmentId: 'env-demo'
          }
        ],
        hasMore: false,
        total: 1,
        revision: 1,
        workerInstanceId: 'check-worker'
      }
    }
  },
  multiIpStorage: {
    settings: {
      mode: 'builtin-lan',
      port: 17890,
      advertisedHost: '10.8.0.12',
      bindSelectedIp: true,
      maxStorageMb: 512,
      maxStagingMb: 1024,
      expireHours: 168,
      language: 'en'
    },
    requests: {
      'share.summary': {
        workerInstanceId: 'check-worker',
        mode: 'builtin-lan',
        language: 'en',
        locale: 'en',
        hasAuthToken: false,
        serverRunning: true,
        serverUrl: 'http://10.8.0.12:17890',
        advertisedHost: '10.8.0.12',
        activeLanHost: '10.8.0.12',
        autoLanHost: '192.168.1.25',
        bindSelectedIp: true,
        bindHost: '10.8.0.12',
        localIps: [
          { address: '192.168.1.25', interfaceName: 'en0', kind: 'lan' },
          { address: '10.8.0.12', interfaceName: 'utun4', kind: 'vpn' },
          { address: '192.168.64.2', interfaceName: 'bridge100', kind: 'virtual' }
        ],
        storage: {
          directory: '/tmp/sharepod-demo',
          usedBytes: 2457600,
          maxStorageMb: 512,
          maxStagingMb: 1024,
          expireHours: 168,
          totalItems: 1
        },
        allowDirectoryBrowse: false,
        defaultFolder: '2026-12-19',
        workspaceName: 'demo-app',
        hosts: [{ hostId: 'local', kind: 'local', name: 'LocalMac', connected: true }],
        counts: { chats: 0, activeWorkspaceChats: 0, files: 0, terminals: 0, archive: 1, unresolved: 0 },
        discoveryCapped: false,
        archiveRev: 1,
        sourceRev: 1,
        configRev: 1,
        opsRev: 1
      },
      'share.list': {
        items: [
          {
            id: 'ipdemo01',
            group: '2026-12-19',
            filename: 'design-ipdemo.md',
            format: 'md',
            mode: 'builtin-lan',
            sourceKind: 'file',
            url: 'http://10.8.0.12:17890/s/2026-12-19/design-ipdemo.md',
            rawUrl: 'http://10.8.0.12:17890/raw/2026-12-19/design-ipdemo.md',
            downloadUrl: 'http://10.8.0.12:17890/download/2026-12-19/design-ipdemo.md',
            size: 2457600,
            createdAt: 1797660000000,
            expiresAt: 1798264800000
          }
        ],
        hasMore: false,
        total: 1,
        revision: 1,
        workerInstanceId: 'check-worker'
      },
      'share.unresolved': emptyPage(),
      'source.chats': emptyPage(),
      'source.files': emptyPage(),
      'source.terminals': emptyPage()
    }
  }
})
