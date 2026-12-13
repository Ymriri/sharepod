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
  }
})
