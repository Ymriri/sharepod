// Panel <-> Worker typed contract for Intranet Share v0.5.0.
import type { LanguageSetting, UiLocale } from './i18n'

export type { LanguageSetting, UiLocale }
export type ShareFormat = 'md' | 'html' | 'txt'
export type ShareMode = 'builtin-lan' | 'http-put'

export interface ChatTurn {
  role: 'user' | 'assistant'
  text: string
}

export interface ShareRecord {
  id: string
  group: string
  filename: string
  format: ShareFormat
  mode: ShareMode
  url: string
  rawUrl: string
  downloadUrl: string
  size: number
  createdAt: number
  contentHash?: string
  sourceKind?: 'snippet' | 'file' | 'terminal' | 'chat'
  chatMeta?: { title: string; agent: string; sessionId: string; messageCount: number }
}

export interface RecentFileItem {
  relPath: string
  absPath: string
  name: string
  updatedAt: number
}

export interface LiveTerminalItem {
  id: string
  title: string
}

export interface ChatSessionItem {
  sessionId: string
  paneKey?: string
  workspace?: string
  title: string
  agent: string
  kind: string
  state: string
  updatedAt: number
}

export interface ShareState {
  mode: ShareMode
  language: LanguageSetting
  locale: UiLocale
  hasAuthToken: boolean
  serverRunning: boolean
  serverUrl: string
  allowDirectoryBrowse: boolean
  defaultFolder: string
  workspaceName: string
  chats: ChatSessionItem[]
  recentFiles: RecentFileItem[]
  terminals: LiveTerminalItem[]
  items: ShareRecord[]
}

export interface ShareStateInput {
  locale?: string
}

export interface ShareTextInput {
  content: string
  group?: string
  filename?: string
  format?: ShareFormat
  copyUrl?: boolean
}

export interface ShareFileInput {
  filePath: string
  group?: string
  copyUrl?: boolean
}

export interface ShareTerminalInput {
  terminalId: string
  title?: string
  maxLines?: number
  group?: string
  copyUrl?: boolean
}

export interface ShareChatInput {
  sessionId: string
  title?: string
  agent?: string
  limit?: number
  group?: string
  copyUrl?: boolean
}

export interface ShareResult {
  ok: boolean
  item?: ShareRecord
  copied?: boolean
  deduplicated?: boolean
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'share.state': { input: ShareStateInput | undefined; output: ShareState }
    'share.text': { input: ShareTextInput; output: ShareResult }
    'share.file': { input: ShareFileInput; output: ShareResult }
    'share.terminal': { input: ShareTerminalInput; output: ShareResult }
    'share.chat': { input: ShareChatInput; output: ShareResult }
    'share.clipboard': { input: { group?: string; format?: ShareFormat }; output: ShareResult }
    'share.copy': { input: { text: string }; output: { ok: boolean; error?: string } }
    'share.remove': { input: { id: string }; output: { ok: boolean } }
    'share.setToken': { input: { token: string }; output: { ok: boolean } }
  }
  interface PluginPanelEvents {
    'share.updated': ShareState
  }
}
