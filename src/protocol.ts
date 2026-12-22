// Thin control-plane Panel/Editor <-> Worker typed contract for SharePod v0.9.
import type { LanguageSetting, UiLocale } from './i18n'

export type { LanguageSetting, UiLocale }
export type ShareFormat = 'md' | 'html' | 'txt'
export type ShareMode = 'builtin-lan' | 'http-put'
export type HostKind = 'local' | 'environment' | 'ssh'
export type SourceKind = 'snippet' | 'file' | 'terminal' | 'chat' | 'clipboard'

export interface HostInfo {
  hostId: string
  kind: HostKind
  name: string
  environmentId?: string
  sshTargetId?: string
  connected?: boolean
}

export interface ChatTurn {
  role: 'user' | 'assistant'
  text: string
}

export interface LocalIpOption {
  address: string
  interfaceName: string
  kind: 'lan' | 'vpn' | 'virtual' | 'other'
}

export interface StorageSummary {
  directory: string
  usedBytes: number
  maxStorageMb: number
  maxStagingMb: number
  expireHours: number
  totalItems: number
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
  expiresAt?: number
  contentHash?: string
  destKey?: string
  putUrl?: string
  truncated?: boolean
  sourceKind?: 'snippet' | 'file' | 'terminal' | 'chat'
  chatMeta?: { title: string; agent: string; sessionId: string; messageCount: number; hostName?: string; isBot?: boolean; botName?: string }
}

export interface RecentFileItem {
  relPath: string
  absPath: string
  name: string
  updatedAt: number
  hostId?: string
  hostName?: string
  sshHost?: string
  workspace?: string
  isBot?: boolean
  botName?: string
}

export interface LiveTerminalItem {
  id: string
  title: string
  hostId?: string
  hostName?: string
  environmentId?: string
  workspace?: string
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
  hostId?: string
  hostName?: string
  environmentId?: string
  isActiveWorkspace?: boolean
  isBot?: boolean
  botName?: string
}

export type UnresolvedPhase = 'pending_put' | 'outcome_unknown' | 'remote_committed_local_failed'

export interface UnresolvedPublication {
  opId: string
  clientRequestId: string
  group: string
  filename: string
  putUrl: string
  viewUrl: string
  createdAt: number
  phase: UnresolvedPhase
}

export interface ShareSummary {
  workerInstanceId: string
  mode: ShareMode
  language: LanguageSetting
  locale: UiLocale
  hasAuthToken: boolean
  serverRunning: boolean
  serverUrl: string
  advertisedHost?: string
  activeLanHost?: string
  autoLanHost?: string
  bindSelectedIp?: boolean
  bindHost?: string
  localIps: LocalIpOption[]
  storage: StorageSummary
  allowDirectoryBrowse: boolean
  defaultFolder: string
  workspaceName: string
  activeHost?: HostInfo
  hosts: HostInfo[]
  counts: {
    chats: number
    activeWorkspaceChats: number
    bots?: number
    files: number
    terminals: number
    archive: number
    unresolved: number
  }
  discoveryCapped: boolean
  storageError?: string
  archiveRev: number
  sourceRev: number
  configRev: number
  opsRev: number
}

export type UpdatedChannel = 'archive' | 'config' | 'sources' | 'operations'

export interface ShareUpdatedEvent {
  eventSeq: number
  changed: UpdatedChannel[]
}

export interface PageResult<T> {
  items: T[]
  nextCursor?: string
  hasMore: boolean
  stale?: boolean
  total: number
  revision: number
  workerInstanceId: string
  discoveryCapped?: boolean
}

export interface ShareSummaryInput {
  locale?: string
  forceRefresh?: boolean
}

export interface ShareListInput {
  cursor?: string
  limit?: number
  query?: string
}

export interface SourceChatsInput {
  cursor?: string
  limit?: number
  query?: string
  scope?: 'workspace' | 'all' | 'host' | 'bots'
  hostId?: string
}

export interface SourceFilesInput {
  cursor?: string
  limit?: number
  query?: string
  hostId?: string
}

export interface SourceTerminalsInput {
  cursor?: string
  limit?: number
  hostId?: string
}

export interface ShareUnresolvedInput {
  cursor?: string
  limit?: number
}

export interface ShareResult {
  ok: boolean
  item?: ShareRecord
  copied?: boolean
  deduplicated?: boolean
  outcome?: 'completed' | 'outcome_unknown' | 'remote_committed_local_failed'
  remoteUrl?: string
  error?: string
}

export type OperationPhase =
  | 'queued'
  | 'running'
  | 'draining'
  | 'migrating'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'outcome_unknown'
  | 'expired_receipt'

export interface OperationSnapshot {
  operationId: string
  workerInstanceId: string
  phase: OperationPhase
  progress?: number
  result?: ShareResult
  error?: string
  outcome?: 'outcome_unknown' | 'remote_committed_local_failed'
  unresolved?: UnresolvedPublication
}

export interface ShareStartBase {
  clientRequestId: string
  group?: string
  copyUrl?: boolean
}

export type ShareStartInput =
  | (ShareStartBase & {
      kind: 'text'
      content: string
      filename?: string
      format?: ShareFormat
      sourceKind?: 'snippet' | 'file'
    })
  | (ShareStartBase & {
      kind: 'clipboard'
      format?: ShareFormat
    })
  | (ShareStartBase & {
      kind: 'file'
      filePath: string
      hostId?: string
      sshHost?: string
    })
  | (ShareStartBase & {
      kind: 'terminal'
      terminalId: string
      title?: string
      maxLines?: number
      environmentId?: string
    })
  | (ShareStartBase & {
      kind: 'chat'
      sessionId: string
      title?: string
      agent?: string
      limit?: number
      environmentId?: string
      hostId?: string
      hostName?: string
      paneKey?: string
      isBot?: boolean
      botName?: string
    })

export interface ShareUploadBeginInput {
  group?: string
  filename?: string
  format?: ShareFormat
  copyUrl?: boolean
  sourceKind?: 'snippet' | 'file'
  totalBytes: number
  clientRequestId?: string
}

export interface ShareUploadBeginOutput {
  ok: boolean
  uploadId?: string
  maxChunkBytes?: number
  error?: string
}

export interface ShareUploadChunkInput {
  uploadId: string
  seq: number
  data: string
  sha256: string
}

export interface ShareUploadChunkOutput {
  ok: boolean
  error?: string
}

export interface ShareUploadCommitInput {
  uploadId: string
  totalChunks: number
  clientRequestId: string
}

export interface ShareUploadAbortInput {
  uploadId: string
}

export interface ShareCopyInput {
  text: string
}

export interface ShareRemoveInput {
  id: string
}

export interface ShareResolveIntentInput {
  opId: string
  action: 'dismiss'
}

export interface ShareSetTokenInput {
  token: string
}

export interface ShareSetHostInput {
  host: string
}

export interface ShareStatusInput {
  operationId: string
}

export interface ShareCancelInput {
  operationId: string
}

declare module 'orca' {
  interface PluginRequests {
    'share.summary': { input: ShareSummaryInput | undefined; output: ShareSummary }
    'share.list': { input: ShareListInput | undefined; output: PageResult<ShareRecord> }
    'share.unresolved': { input: ShareUnresolvedInput | undefined; output: PageResult<UnresolvedPublication> }
    'source.chats': { input: SourceChatsInput | undefined; output: PageResult<ChatSessionItem> }
    'source.files': { input: SourceFilesInput | undefined; output: PageResult<RecentFileItem> }
    'source.terminals': { input: SourceTerminalsInput | undefined; output: PageResult<LiveTerminalItem> }
    'share.start': { input: ShareStartInput; output: OperationSnapshot }
    'share.status': { input: ShareStatusInput; output: OperationSnapshot }
    'share.cancel': { input: ShareCancelInput; output: { ok: boolean; phase?: OperationPhase } }
    'share.resolveIntent': { input: ShareResolveIntentInput; output: { ok: boolean; error?: string } }
    'share.upload.begin': { input: ShareUploadBeginInput; output: ShareUploadBeginOutput }
    'share.upload.chunk': { input: ShareUploadChunkInput; output: ShareUploadChunkOutput }
    'share.upload.commit': { input: ShareUploadCommitInput; output: OperationSnapshot }
    'share.upload.abort': { input: ShareUploadAbortInput; output: { ok: boolean } }
    'share.copy': { input: ShareCopyInput; output: { ok: boolean; error?: string } }
    'share.remove': { input: ShareRemoveInput; output: { ok: boolean; error?: string } }
    'share.setToken': { input: ShareSetTokenInput; output: { ok: boolean } }
    'share.setHost': { input: ShareSetHostInput; output: { ok: boolean; serverUrl?: string; error?: string } }
  }
  interface PluginPanelEvents {
    'share.updated': ShareUpdatedEvent
  }
}
