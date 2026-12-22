import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Stack,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import { isTerminalPhase, operationSnapshotToResult, utf8ByteLength, waitForOperation } from './chunk-upload'
import { resolveLocale, t, type MessageKey, type UiLocale } from './i18n'
import type {
  ChatSessionItem,
  LiveTerminalItem,
  LocalIpOption,
  OperationSnapshot,
  RecentFileItem,
  ShareFormat,
  ShareRecord,
  ShareResult,
  ShareStartInput,
  ShareSummary,
  UnresolvedPublication,
  UpdatedChannel
} from './protocol'

const summary = atom<ShareSummary | null>(null)
const archiveItems = atom<ShareRecord[]>([])
const archiveCursor = atom<string | undefined>(undefined)
const archiveHasMore = atom(false)
const archiveTotal = atom(0)
const archiveQuery = atom('')

const unresolvedItems = atom<UnresolvedPublication[]>([])
const unresolvedCursor = atom<string | undefined>(undefined)
const unresolvedHasMore = atom(false)

const chats = atom<ChatSessionItem[]>([])
const chatsCursor = atom<string | undefined>(undefined)
const chatsHasMore = atom(false)
const chatsTotal = atom(0)
const chatQuery = atom('')
const hostFilter = atom('auto')

const files = atom<RecentFileItem[]>([])
const filesCursor = atom<string | undefined>(undefined)
const filesHasMore = atom(false)
const docQuery = atom('')

const terminals = atom<LiveTerminalItem[]>([])
const filePathInput = atom('')
const filePathHost = atom('local')
const customGroup = atom('')
const sessionIdInput = atom('')
const tokenInput = atom('')
const format = atom<ShareFormat>('format', 'md', { persist: 'plugin' })
const draft = atom('')
const busy = atom(false)
const activeOp = atom<OperationSnapshot | null>(null)
const lastItem = atom<ShareRecord | null>(null)
const notice = atom<{ tone: 'success' | 'danger' | 'neutral'; text: string } | null>(null)

const LAN_IP_AUTO_VALUE = '__auto__'
const MAX_DRAFT_CHARS = 16000
const MAX_DRAFT_UTF8_BYTES = 48 * 1024
const ARCHIVE_PAGE_SIZE = 15
const SOURCE_PAGE_SIZE = 20

let panelSignal: AbortSignal | undefined
let activeAbort: AbortController | null = null
let summaryReqSeq = 0
let pendingRefreshChannels: Set<UpdatedChannel> | 'all' | null = null
let archiveReqSeq = 0
let chatsReqSeq = 0
let filesReqSeq = 0
let termsReqSeq = 0
let unresolvedReqSeq = 0

function makeClientRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}

function activeLocale(st: ShareSummary | null): UiLocale {
  return resolveLocale(st?.language ?? 'auto', env.locale)
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.floor(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatCapacityLabel(maxStorageMb: number, loc: UiLocale): string {
  if (maxStorageMb <= 0) return t(loc, 'panel.storageUnlimited')
  if (maxStorageMb >= 1024 && maxStorageMb % 1024 === 0) return `${maxStorageMb / 1024} GB`
  return `${maxStorageMb} MB`
}

function formatExpirePolicyLabel(expireHours: number, loc: UiLocale): string {
  if (expireHours <= 0) return t(loc, 'panel.storageNeverExpires')
  if (expireHours % 24 === 0) return t(loc, 'panel.storageExpiresDays', { days: expireHours / 24 })
  return t(loc, 'panel.storageExpiresHours', { hours: expireHours })
}

function formatRemainingTime(expiresAt: number, loc: UiLocale, now = Date.now()): string {
  const diffMs = Math.max(0, expiresAt - now)
  const totalHours = Math.floor(diffMs / 3_600_000)
  if (totalHours < 1) return t(loc, 'panel.remainingLessThanHour')
  if (totalHours < 24) return t(loc, 'panel.remainingHours', { hours: totalHours })
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  if (hours === 0) return t(loc, 'panel.remainingDays', { days })
  return t(loc, 'panel.remainingDaysHours', { days, hours })
}

function buildLanIpOptions(st: ShareSummary, loc: UiLocale): Array<{ value: string; label: string }> {
  const localIps: LocalIpOption[] = st.localIps || []
  const autoIp = st.autoLanHost || localIps[0]?.address || '127.0.0.1'
  const autoEntry = localIps.find((ip) => ip.address === autoIp)
  const options: Array<{ value: string; label: string }> = [
    {
      value: LAN_IP_AUTO_VALUE,
      label: autoEntry
        ? t(loc, 'panel.lanIpAuto', { ip: autoEntry.address, iface: autoEntry.interfaceName })
        : t(loc, 'panel.lanIpAutoFallback', { ip: autoIp })
    },
    ...localIps.slice(0, 64).map((ip) => ({
      value: ip.address,
      label: `${ip.address} · ${ip.interfaceName} (${t(loc, `panel.lanIpKind.${ip.kind}` as MessageKey)})`
    }))
  ]
  const custom = (st.advertisedHost || '').trim()
  if (custom && !localIps.some((ip) => ip.address === custom)) {
    options.push({ value: custom, label: t(loc, 'panel.lanIpCustom', { host: custom }) })
  }
  return options
}

function resolveChatScopeAndHost(st: ShareSummary | null, rawFilter: string): { scope: 'workspace' | 'all' | 'host' | 'bots'; hostId?: string } {
  const hasActiveWs = (st?.counts.activeWorkspaceChats ?? 0) > 0
  if (!rawFilter || rawFilter === 'auto') {
    return hasActiveWs ? { scope: 'workspace' } : { scope: 'all' }
  }
  if (rawFilter === 'workspace') {
    return hasActiveWs ? { scope: 'workspace' } : { scope: 'all' }
  }
  if (rawFilter === 'bots') return { scope: 'bots' }
  if (rawFilter === 'all') return { scope: 'all' }
  return { scope: 'host', hostId: rawFilter }
}

async function fetchArchive(append = false): Promise<void> {
  const seq = ++archiveReqSeq
  const q = read(archiveQuery).trim()
  const cursor = append ? read(archiveCursor) : undefined
  try {
    const res = await plugin.request('share.list', {
      limit: ARCHIVE_PAGE_SIZE,
      ...(q ? { query: q } : {}),
      ...(cursor ? { cursor } : {})
    })
    if (seq !== archiveReqSeq || panelSignal?.aborted) return
    if (res.stale) {
      await fetchArchive(false)
      return
    }
    set(archiveItems, append ? [...read(archiveItems), ...res.items] : res.items)
    set(archiveCursor, res.nextCursor)
    set(archiveHasMore, res.hasMore)
    set(archiveTotal, res.total)
  } catch {
    // Keep last visible page
  }
}

async function fetchUnresolved(append = false): Promise<void> {
  const seq = ++unresolvedReqSeq
  const cursor = append ? read(unresolvedCursor) : undefined
  try {
    const res = await plugin.request('share.unresolved', {
      limit: ARCHIVE_PAGE_SIZE,
      ...(cursor ? { cursor } : {})
    })
    if (seq !== unresolvedReqSeq || panelSignal?.aborted) return
    if (res.stale) {
      await fetchUnresolved(false)
      return
    }
    set(unresolvedItems, append ? [...read(unresolvedItems), ...res.items] : res.items)
    set(unresolvedCursor, res.nextCursor)
    set(unresolvedHasMore, res.hasMore)
  } catch {
    // Ignore transient failure
  }
}

async function fetchChats(append = false): Promise<void> {
  const seq = ++chatsReqSeq
  const q = read(chatQuery).trim()
  const { scope, hostId } = resolveChatScopeAndHost(read(summary), read(hostFilter))
  const cursor = append ? read(chatsCursor) : undefined
  try {
    const res = await plugin.request('source.chats', {
      limit: SOURCE_PAGE_SIZE,
      scope: q ? 'all' : scope,
      ...(hostId && !q ? { hostId } : {}),
      ...(q ? { query: q } : {}),
      ...(cursor ? { cursor } : {})
    })
    if (seq !== chatsReqSeq || panelSignal?.aborted) return
    if (res.stale) {
      await fetchChats(false)
      return
    }
    set(chats, append ? [...read(chats), ...res.items] : res.items)
    set(chatsCursor, res.nextCursor)
    set(chatsHasMore, res.hasMore)
    set(chatsTotal, res.total)
  } catch {
    // Keep last visible page
  }
}

async function fetchFiles(append = false): Promise<void> {
  const seq = ++filesReqSeq
  const q = read(docQuery).trim()
  const cursor = append ? read(filesCursor) : undefined
  try {
    const res = await plugin.request('source.files', {
      limit: SOURCE_PAGE_SIZE,
      ...(q ? { query: q } : {}),
      ...(cursor ? { cursor } : {})
    })
    if (seq !== filesReqSeq || panelSignal?.aborted) return
    if (res.stale) {
      await fetchFiles(false)
      return
    }
    set(files, append ? [...read(files), ...res.items] : res.items)
    set(filesCursor, res.nextCursor)
    set(filesHasMore, res.hasMore)
  } catch {
    // Keep last visible page
  }
}

async function fetchTerminals(): Promise<void> {
  const seq = ++termsReqSeq
  try {
    const res = await plugin.request('source.terminals', { limit: SOURCE_PAGE_SIZE })
    if (seq !== termsReqSeq || panelSignal?.aborted) return
    set(terminals, res.items)
  } catch {
    // Keep last visible page
  }
}

async function refreshSummaryAndPages(opts: { forceRefresh?: boolean; channels?: UpdatedChannel[] } = {}): Promise<void> {
  if (!opts.channels || opts.forceRefresh) {
    pendingRefreshChannels = 'all'
  } else if (pendingRefreshChannels !== 'all') {
    if (!pendingRefreshChannels) pendingRefreshChannels = new Set()
    for (const c of opts.channels) pendingRefreshChannels.add(c)
  }
  const seq = ++summaryReqSeq
  const loc = activeLocale(read(summary))
  const signal = panelSignal
  try {
    const next = await plugin.request(
      'share.summary',
      env.locale || opts.forceRefresh
        ? {
            ...(env.locale ? { locale: env.locale } : {}),
            ...(opts.forceRefresh ? { forceRefresh: true } : {})
          }
        : undefined,
      signal ? { signal } : undefined
    )
    if (seq !== summaryReqSeq || signal?.aborted) return
    set(summary, next)
    const merged = pendingRefreshChannels
    pendingRefreshChannels = null
    const needAll = !merged || merged === 'all' || opts.forceRefresh
    const ch = merged && merged !== 'all' ? merged : null
    const jobs: Array<Promise<void>> = []
    if (needAll || ch?.has('archive')) jobs.push(fetchArchive(false))
    if (needAll || ch?.has('sources')) {
      jobs.push(fetchChats(false), fetchFiles(false), fetchTerminals())
    }
    if (needAll || ch?.has('operations') || next.counts.unresolved > 0) {
      jobs.push(fetchUnresolved(false))
    }
    await Promise.all(jobs)
  } catch (err) {
    if (!signal?.aborted) {
      set(notice, { tone: 'danger', text: t(loc, 'panel.notice.stateFailed', { error: String(err) }) })
    }
  }
}

function showResult(res: ShareResult, okKey: MessageKey): void {
  const loc = activeLocale(read(summary))
  if (res.ok && res.item) {
    set(lastItem, res.item)
    const baseLabel = res.deduplicated ? t(loc, 'panel.notice.deduplicated') : t(loc, okKey)
    const copiedSuffix = res.copied ? t(loc, 'panel.notice.copiedSuffix') : ''
    set(notice, { tone: 'success', text: `${baseLabel}${copiedSuffix}` })
  } else {
    set(notice, { tone: 'danger', text: res.error || t(loc, 'panel.notice.shareFailed') })
  }
}

async function runStartOperation(input: ShareStartInput, okKey: MessageKey): Promise<boolean> {
  if (read(busy)) return false
  const loc = activeLocale(read(summary))
  set(busy, true)
  set(notice, null)
  const controller = new AbortController()
  activeAbort = controller
  try {
    const initial = await plugin.request('share.start', input)
    set(activeOp, isTerminalPhase(initial.phase) ? null : initial)
    const finalSnap = await waitForOperation(
      initial,
      {
        getStatus: (req) => plugin.request('share.status', req),
        cancelOperation: (req) => plugin.request('share.cancel', req)
      },
      {
        signal: controller.signal,
        onSnapshot: (snap) => {
          set(activeOp, isTerminalPhase(snap.phase) ? null : snap)
        }
      }
    )
    const res = operationSnapshotToResult(finalSnap)
    showResult(res, okKey)
    return res.ok
  } catch (err) {
    set(notice, { tone: 'danger', text: `${t(loc, 'panel.notice.shareFailed')}: ${String(err)}` })
    return false
  } finally {
    activeAbort = null
    set(activeOp, null)
    set(busy, false)
  }
}

async function handleCancelActive(): Promise<void> {
  const cur = read(activeOp)
  activeAbort?.abort()
  if (cur && !isTerminalPhase(cur.phase)) {
    await plugin.request('share.cancel', { operationId: cur.operationId }).catch(() => {})
  }
}

async function handleShareClipboard(): Promise<void> {
  const grp = read(customGroup).trim()
  await runStartOperation(
    {
      kind: 'clipboard',
      clientRequestId: makeClientRequestId(),
      format: read(format),
      copyUrl: true,
      ...(grp ? { group: grp } : {})
    },
    'panel.notice.sharedClipboard'
  )
}

async function handleShareFile(file: RecentFileItem): Promise<void> {
  const grp = read(customGroup).trim()
  await runStartOperation(
    {
      kind: 'file',
      clientRequestId: makeClientRequestId(),
      filePath: file.absPath,
      copyUrl: true,
      ...(file.hostId ? { hostId: file.hostId } : {}),
      ...(file.sshHost ? { sshHost: file.sshHost } : {}),
      ...(grp ? { group: grp } : {})
    },
    'panel.notice.sharedFile'
  )
}

async function handleShareFilePath(): Promise<void> {
  const raw = read(filePathInput).trim()
  if (!raw) return
  const grp = read(customGroup).trim()
  const hostSel = read(filePathHost)
  const st = read(summary)
  const matched = st?.hosts.find((h) => h.hostId === hostSel)
  const ok = await runStartOperation(
    {
      kind: 'file',
      clientRequestId: makeClientRequestId(),
      filePath: raw,
      copyUrl: true,
      hostId: hostSel || 'local',
      ...(matched?.kind === 'ssh' ? { sshHost: matched.name } : {}),
      ...(grp ? { group: grp } : {})
    },
    'panel.notice.sharedFile'
  )
  if (ok) set(filePathInput, '')
}

async function handleShareTerminal(term: LiveTerminalItem): Promise<void> {
  const grp = read(customGroup).trim()
  await runStartOperation(
    {
      kind: 'terminal',
      clientRequestId: makeClientRequestId(),
      terminalId: term.id,
      title: term.title,
      maxLines: 300,
      copyUrl: true,
      ...(term.environmentId ? { environmentId: term.environmentId } : {}),
      ...(grp ? { group: grp } : {})
    },
    'panel.notice.sharedTerminal'
  )
}

async function handleShareChat(chat: ChatSessionItem): Promise<void> {
  const grp = read(customGroup).trim()
  await runStartOperation(
    {
      kind: 'chat',
      clientRequestId: makeClientRequestId(),
      sessionId: chat.sessionId,
      title: chat.title,
      agent: chat.agent,
      limit: 100,
      copyUrl: true,
      environmentId: chat.environmentId || 'local',
      ...(chat.hostId ? { hostId: chat.hostId } : {}),
      ...(chat.hostName && chat.hostId && chat.hostId !== 'local' ? { hostName: chat.hostName } : {}),
      ...(chat.paneKey ? { paneKey: chat.paneKey } : {}),
      ...(chat.isBot ? { isBot: true } : {}),
      ...(chat.botName ? { botName: chat.botName } : {}),
      ...(grp ? { group: grp } : {})
    },
    'panel.notice.sharedChat'
  )
}

async function handleShareDraft(): Promise<void> {
  const text = read(draft)
  const loc = activeLocale(read(summary))
  if (!text.trim()) return
  if (text.length > MAX_DRAFT_CHARS || utf8ByteLength(text) > MAX_DRAFT_UTF8_BYTES) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.pasteTooLargeHint') })
    return
  }
  const grp = read(customGroup).trim()
  const ok = await runStartOperation(
    {
      kind: 'text',
      clientRequestId: makeClientRequestId(),
      content: text,
      format: read(format),
      copyUrl: true,
      ...(grp ? { group: grp } : {})
    },
    'panel.notice.sharedText'
  )
  if (ok) set(draft, '')
}

async function handleShareSessionId(): Promise<void> {
  const sid = read(sessionIdInput).trim()
  if (!sid) return
  const grp = read(customGroup).trim()
  const { scope, hostId } = resolveChatScopeAndHost(read(summary), read(hostFilter))
  const ok = await runStartOperation(
    {
      kind: 'chat',
      clientRequestId: makeClientRequestId(),
      sessionId: sid,
      copyUrl: true,
      ...(scope === 'host' && hostId ? { hostId } : {}),
      ...(grp ? { group: grp } : {})
    },
    'panel.notice.sharedChat'
  )
  if (ok) set(sessionIdInput, '')
}

async function handleCopy(url: string): Promise<void> {
  const loc = activeLocale(read(summary))
  try {
    const res = await plugin.request('share.copy', { text: url })
    set(notice, res.ok ? { tone: 'success', text: t(loc, 'panel.notice.copied') } : { tone: 'danger', text: res.error || t(loc, 'panel.notice.copyFailed') })
  } catch (err) {
    set(notice, { tone: 'danger', text: `${t(loc, 'panel.notice.copyFailed')}: ${String(err)}` })
  }
}

async function handleRemove(id: string): Promise<void> {
  const loc = activeLocale(read(summary))
  try {
    const res = await plugin.request('share.remove', { id })
    if (!res.ok) {
      set(notice, { tone: 'danger', text: res.error || t(loc, 'panel.notice.removeFailed', { error: '' }) })
      return
    }
    if (read(lastItem)?.id === id) {
      set(lastItem, null)
      set(notice, null)
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.notice.removeFailed', { error: String(err) }) })
  }
}

async function handleDismissUnresolved(opId: string): Promise<void> {
  const loc = activeLocale(read(summary))
  try {
    const res = await plugin.request('share.resolveIntent', { opId, action: 'dismiss' })
    if (!res.ok) {
      set(notice, { tone: 'danger', text: res.error || t(loc, 'panel.notice.dismissFailed', { error: '' }) })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.notice.dismissFailed', { error: String(err) }) })
  }
}

async function handleSaveToken(): Promise<void> {
  const tok = read(tokenInput).trim()
  if (!tok || read(busy)) return
  const loc = activeLocale(read(summary))
  set(busy, true)
  try {
    await plugin.request('share.setToken', { token: tok })
    set(tokenInput, '')
    set(lastItem, null)
    set(notice, { tone: 'success', text: t(loc, 'panel.notice.tokenSaved') })
  } catch (err) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.notice.tokenFailed', { error: String(err) }) })
  } finally {
    set(busy, false)
  }
}

async function handleClearToken(): Promise<void> {
  if (read(busy)) return
  const loc = activeLocale(read(summary))
  set(busy, true)
  try {
    await plugin.request('share.setToken', { token: '' })
    set(tokenInput, '')
    set(lastItem, null)
    set(notice, { tone: 'neutral', text: t(loc, 'panel.notice.tokenCleared') })
  } catch (err) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.notice.tokenFailed', { error: String(err) }) })
  } finally {
    set(busy, false)
  }
}

async function handleSelectLanIp(nextValue: string): Promise<void> {
  if (read(busy)) return
  const loc = activeLocale(read(summary))
  const nextHost = nextValue === LAN_IP_AUTO_VALUE ? '' : nextValue
  set(busy, true)
  try {
    const res = await plugin.request('share.setHost', { host: nextHost })
    if (res.ok && res.serverUrl) {
      set(notice, { tone: 'success', text: t(loc, 'panel.notice.hostUpdated', { url: res.serverUrl }) })
    } else if (!res.ok) {
      set(notice, { tone: 'danger', text: res.error || t(loc, 'panel.notice.hostUpdateFailed', { error: '' }) })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.notice.hostUpdateFailed', { error: String(err) }) })
  } finally {
    set(busy, false)
  }
}

function formatOpLabel(op: OperationSnapshot, loc: UiLocale): string {
  if (op.phase === 'draining') return t(loc, 'panel.op.draining')
  if (op.phase === 'migrating') return t(loc, 'panel.op.migrating')
  if (op.phase === 'queued') return t(loc, 'panel.op.queued')
  if (op.progress !== undefined) return t(loc, 'panel.op.runningProgress', { percent: op.progress })
  return t(loc, 'panel.op.running')
}

export function setup(ctx: PanelContext): void {
  panelSignal = ctx.signal
  ctx.subscriptions.push({
    dispose() {
      if (panelSignal === ctx.signal) panelSignal = undefined
      activeAbort?.abort()
    }
  })
  // Tiny coalesced invalidation hint ONLY — fetch only the changed channel(s)
  ctx.subscriptions.push(
    plugin.on('share.updated', (ev) => {
      void refreshSummaryAndPages({ channels: ev?.changed })
    })
  )
  ctx.subscriptions.push(on('workspace.changed', () => void refreshSummaryAndPages({ forceRefresh: true })))
  void refreshSummaryAndPages()
}

export default function Panel() {
  const st = read(summary)
  const loc = activeLocale(st)
  const isBusy = read(busy)
  const op = read(activeOp)
  const msg = read(notice)
  const recent = read(lastItem)
  const items = read(archiveItems)
  const unresolved = read(unresolvedItems)
  const chatList = read(chats)
  const fileList = read(files)
  const termList = read(terminals)
  const activeHost = st?.activeHost
  const isRemoteActive = Boolean(activeHost && activeHost.kind !== 'local')
  const folderLabel = st?.defaultFolder || t(loc, 'panel.defaultFolderFallback')
  const modeLabel = !st
    ? '...'
    : st.mode === 'http-put'
      ? t(loc, 'panel.mode.httpPut')
      : st.serverRunning
        ? t(loc, 'panel.mode.lanOnline')
        : t(loc, 'panel.mode.lanReady')

  const { scope: effectiveScope, hostId: effectiveHostId } = resolveChatScopeAndHost(st, read(hostFilter))
  const hostFilterOptions = [
    ...((st?.counts.activeWorkspaceChats ?? 0) > 0
      ? [{ value: 'workspace', label: t(loc, 'panel.chatScopeWorkspace', { count: st!.counts.activeWorkspaceChats }) }]
      : []),
    ...((st?.counts.bots ?? 0) > 0
      ? [{ value: 'bots', label: t(loc, 'panel.chatScopeBots', { count: st!.counts.bots! }) }]
      : []),
    { value: 'all', label: t(loc, (st?.hosts.length ?? 0) > 1 ? 'panel.hostFilterAll' : 'panel.chatScopeAllWorkspaces', { count: st?.counts.chats ?? chatList.length }) },
    ...(st?.hosts || [])
      .filter((h) => h.kind !== 'ssh')
      .slice(0, 64)
      .map((h) => ({ value: h.hostId, label: h.hostId === 'local' ? t(loc, 'panel.host.local') : h.name }))
  ]

  const fileHostOptions = [
    { value: 'local', label: t(loc, 'panel.host.local') },
    ...(st?.hosts || [])
      .filter((h) => h.kind === 'ssh')
      .slice(0, 64)
      .map((h) => ({ value: h.hostId, label: `${h.name} (SSH)` }))
  ]

  const grouped = new Map<string, ShareRecord[]>()
  for (const it of items) {
    const list = grouped.get(it.group) || []
    list.push(it)
    grouped.set(it.group, list)
  }

  const localIps = st?.localIps || []
  const showLanIpPicker = st?.mode === 'builtin-lan' && (localIps.length > 0 || Boolean(st.advertisedHost))
  const lanIpOptions = st && showLanIpPicker ? buildLanIpOptions(st, loc) : []
  const totalArchiveItems = st?.storage.totalItems ?? read(archiveTotal)
  const draftOverLimit = read(draft).length > MAX_DRAFT_CHARS || utf8ByteLength(read(draft)) > MAX_DRAFT_UTF8_BYTES

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{t(loc, 'panel.title')}</Heading>
        <Row gap="xs" align="center">
          <Badge tone={st?.serverRunning || st?.mode === 'http-put' ? 'success' : 'neutral'}>{modeLabel}</Badge>
          <IconButton icon="refresh" label={t(loc, 'panel.refresh')} variant="ghost" size="sm" onPress={() => void refreshSummaryAndPages({ forceRefresh: true })} />
        </Row>
      </Row>

      {st?.storageError && (
        <Callout tone="danger" title={t(loc, 'panel.storageErrorTitle')}>
          <Text size="xs">{st.storageError}</Text>
        </Callout>
      )}

      {isRemoteActive && activeHost && (
        <Row justify="between" align="center" gap="xs">
          <Text muted size="xs" truncate>
            {t(loc, 'panel.host.activeRemote', {
              host: activeHost.name,
              kind: activeHost.kind === 'environment' ? t(loc, 'panel.host.pairedBadge') : t(loc, 'panel.host.sshBadge')
            })}
          </Text>
          <Badge tone="accent">{activeHost.kind === 'environment' ? t(loc, 'panel.host.pairedBadge') : t(loc, 'panel.host.sshBadge')}</Badge>
        </Row>
      )}

      {st && showLanIpPicker && (
        <Stack gap="xs">
          <Select
            label={t(loc, 'panel.lanIpLabel')}
            value={st.advertisedHost || LAN_IP_AUTO_VALUE}
            options={lanIpOptions}
            disabled={isBusy}
            onChange={(v) => void handleSelectLanIp(v)}
          />
          {st.bindSelectedIp && st.bindHost && (
            <Text muted size="xs" truncate>
              {t(loc, 'panel.lanIpBoundHint', { bind: st.bindHost, url: st.serverUrl })}
            </Text>
          )}
        </Stack>
      )}

      <Stack gap="xs">
        <Button icon="copy" disabled={isBusy} onPress={handleShareClipboard}>
          {t(loc, 'panel.shareClipboardBtn', { folder: folderLabel })}
        </Button>
        <Text muted size="xs">{t(loc, 'panel.shareClipboardHint')}</Text>
      </Stack>

      {op && (
        <Callout tone="neutral" title={formatOpLabel(op, loc)}>
          <Button size="xs" variant="outline" tone="danger" onPress={() => void handleCancelActive()}>
            {t(loc, 'panel.cancelOp')}
          </Button>
        </Callout>
      )}

      {msg && (
        <Callout tone={msg.tone} title={msg.text}>
          {recent && msg.tone === 'success' ? (
            <Stack gap="xs">
              <Code>{recent.url}</Code>
              <Row gap="xs">
                <Button size="xs" variant="outline" icon="copy" onPress={() => handleCopy(recent.url)}>
                  {t(loc, 'panel.copyLink')}
                </Button>
                <Button size="xs" variant="ghost" icon="open-external" onPress={() => shell.openExternal(recent.url)}>
                  {t(loc, 'panel.openBrowser')}
                </Button>
              </Row>
            </Stack>
          ) : null}
        </Callout>
      )}

      {(st?.counts.unresolved ?? 0) > 0 && (
        <Collapsible title={t(loc, 'panel.unresolvedTitle', { count: st?.counts.unresolved ?? unresolved.length })} defaultOpen>
          <Stack gap="xs">
            <Text muted size="xs">{t(loc, 'panel.unresolvedHint')}</Text>
            <Box maxHeight={180} scroll="y" border radius="sm" padding="xs">
              <Stack gap="xs">
                {unresolved.map((u) => (
                  <Card key={u.opId} title={u.filename}>
                    <Stack gap="xs">
                      <Code>{u.putUrl}</Code>
                      <Row justify="between" align="center">
                        <Badge tone="danger">{u.phase}</Badge>
                        <Button size="xs" variant="outline" onPress={() => void handleDismissUnresolved(u.opId)}>
                          {t(loc, 'panel.unresolvedDismiss')}
                        </Button>
                      </Row>
                    </Stack>
                  </Card>
                ))}
              </Stack>
            </Box>
            {read(unresolvedHasMore) && (
              <Button size="xs" variant="ghost" onPress={() => void fetchUnresolved(true)}>
                {t(loc, 'panel.unresolvedLoadMore')}
              </Button>
            )}
          </Stack>
        </Collapsible>
      )}

      {(st?.counts.chats ?? 0) > 0 && (
        <Collapsible title={t(loc, 'panel.chatsTitle', { count: read(chatsTotal) || st!.counts.chats })} defaultOpen>
          <Stack gap="xs">
            {hostFilterOptions.length > 1 && (
              <Select
                label={t(loc, 'panel.hostFilterLabel')}
                labelHidden
                value={effectiveScope === 'host' && effectiveHostId ? effectiveHostId : effectiveScope}
                options={hostFilterOptions}
                onChange={(v) => {
                  set(hostFilter, v)
                  void fetchChats(false)
                }}
              />
            )}
            <Input
              label={t(loc, 'panel.searchChatsLabel')}
              labelHidden
              type="search"
              placeholder={t(loc, 'panel.searchChatsPlaceholder')}
              value={read(chatQuery)}
              onChange={(v) => {
                set(chatQuery, v)
                void fetchChats(false)
              }}
            />
            {st?.discoveryCapped && (
              <Text muted size="xs">{t(loc, 'panel.discoveryCappedHint')}</Text>
            )}
            <Box maxHeight={240} scroll="y" border radius="sm" padding="xs">
              {chatList.length > 0 ? (
                <List label={t(loc, 'panel.chatsListLabel')}>
                  {chatList.map((c) => {
                    const botPrefix = c.isBot ? `[${t(loc, 'panel.badge.bot')}] ` : ''
                    const remoteSuffix = c.hostId && c.hostId !== 'local' && c.hostName ? ` · @${c.hostName}` : ''
                    return (
                      <ListItem
                        key={`${c.environmentId || 'local'}:${c.sessionId}:${c.paneKey || ''}`}
                        icon="agent"
                        title={c.title}
                        description={`${botPrefix}${c.agent}${c.workspace ? ` · ${c.workspace}` : ''}${remoteSuffix}`}
                        disabled={isBusy}
                        onPress={() => handleShareChat(c)}
                      />
                    )
                  })}
                </List>
              ) : (
                <Text muted size="xs">{t(loc, 'panel.noMatchingChats')}</Text>
              )}
            </Box>
            {read(chatsHasMore) && (
              <Button size="xs" variant="ghost" onPress={() => void fetchChats(true)}>
                {t(loc, 'panel.loadMore', { shown: chatList.length, total: read(chatsTotal) })}
              </Button>
            )}
          </Stack>
        </Collapsible>
      )}

      {(st?.counts.files ?? 0) > 0 && (
        <Collapsible title={t(loc, 'panel.recentFilesTitle', { count: st!.counts.files })}>
          <Stack gap="xs">
            <Input
              label={t(loc, 'panel.searchDocsLabel')}
              labelHidden
              type="search"
              placeholder={t(loc, 'panel.searchDocsPlaceholder')}
              value={read(docQuery)}
              onChange={(v) => {
                set(docQuery, v)
                void fetchFiles(false)
              }}
            />
            <Box maxHeight={200} scroll="y" border radius="sm" padding="xs">
              {fileList.length > 0 ? (
                <List label={t(loc, 'panel.recentFilesListLabel')}>
                  {fileList.map((f) => {
                    const botPrefix = f.isBot ? `[${t(loc, 'panel.badge.bot')}] ` : ''
                    const wsSuffix = f.workspace ? ` · ${f.workspace}` : ''
                    const remoteSuffix = f.hostId && f.hostId !== 'local' && f.hostName ? ` · @${f.hostName}` : ''
                    return (
                      <ListItem
                        key={`${f.hostId || 'local'}:${f.absPath}`}
                        icon="file-text"
                        title={f.name}
                        description={`${botPrefix}${f.relPath}${wsSuffix}${remoteSuffix}`}
                        disabled={isBusy}
                        onPress={() => handleShareFile(f)}
                      />
                    )
                  })}
                </List>
              ) : (
                <Text muted size="xs">{t(loc, 'panel.noMatchingDocs')}</Text>
              )}
            </Box>
            {read(filesHasMore) && (
              <Button size="xs" variant="ghost" onPress={() => void fetchFiles(true)}>
                {t(loc, 'panel.loadMore', { shown: fileList.length, total: st?.counts.files ?? fileList.length })}
              </Button>
            )}
          </Stack>
        </Collapsible>
      )}

      {isRemoteActive && activeHost && activeHost.kind === 'environment' && (
        <Callout tone="neutral" icon="file-text" title={t(loc, 'panel.remoteDocsTitle')}>
          <Text muted size="xs">{t(loc, 'panel.remoteDocsHint', { host: activeHost.name })}</Text>
        </Callout>
      )}

      {termList.length > 0 && (
        <Collapsible title={t(loc, 'panel.terminalsTitle', { count: termList.length })}>
          <Box maxHeight={180} scroll="y" border radius="sm" padding="xs">
            <List label={t(loc, 'panel.terminalsListLabel')}>
              {termList.map((term) => {
                const remoteSuffix = term.hostId && term.hostId !== 'local' && term.hostName ? ` · @${term.hostName}` : ''
                return (
                  <ListItem
                    key={`${term.environmentId || 'local'}:${term.id}`}
                    icon="terminal"
                    title={term.title}
                    description={`${t(loc, 'panel.terminalShareHint')}${remoteSuffix}`}
                    disabled={isBusy}
                    onPress={() => handleShareTerminal(term)}
                  />
                )
              })}
            </List>
          </Box>
        </Collapsible>
      )}

      {st?.mode === 'http-put' && (
        <Collapsible title={t(loc, 'panel.authTitle')}>
          <Stack gap="xs">
            <Input
              label={t(loc, 'panel.authLabel')}
              type="password"
              placeholder={st.hasAuthToken ? t(loc, 'panel.authPlaceholderSaved') : t(loc, 'panel.authPlaceholderEmpty')}
              value={read(tokenInput)}
              onChange={(v) => set(tokenInput, v)}
            />
            <Row gap="xs">
              <Button size="sm" variant="outline" disabled={isBusy || !read(tokenInput).trim()} onPress={handleSaveToken}>
                {t(loc, 'panel.authSave')}
              </Button>
              {st.hasAuthToken && (
                <Button size="sm" variant="ghost" tone="danger" disabled={isBusy} onPress={handleClearToken}>
                  {t(loc, 'panel.authClear')}
                </Button>
              )}
            </Row>
          </Stack>
        </Collapsible>
      )}

      <Collapsible title={t(loc, 'panel.manualTitle')}>
        <Stack gap="sm">
          {fileHostOptions.length > 1 && (
            <Select
              label={t(loc, 'panel.filePathHostLabel')}
              value={read(filePathHost)}
              options={fileHostOptions}
              onChange={(v) => set(filePathHost, v)}
            />
          )}
          <Row gap="xs" align="end">
            <Input
              label={t(loc, 'panel.filePathLabel')}
              placeholder={t(loc, 'panel.filePathPlaceholder')}
              value={read(filePathInput)}
              onChange={(v) => set(filePathInput, v)}
            />
            <Button size="sm" variant="outline" disabled={isBusy || !read(filePathInput).trim()} onPress={handleShareFilePath}>
              {t(loc, 'panel.shareFilePathBtn')}
            </Button>
          </Row>
          <Row gap="xs" align="end">
            <Input
              label={t(loc, 'panel.sessionIdLabel')}
              placeholder={t(loc, 'panel.sessionIdPlaceholder')}
              value={read(sessionIdInput)}
              onChange={(v) => set(sessionIdInput, v)}
            />
            <Button size="sm" variant="outline" disabled={isBusy || !read(sessionIdInput).trim()} onPress={handleShareSessionId}>
              {t(loc, 'panel.shareSessionBtn')}
            </Button>
          </Row>
          <Row gap="xs">
            <Input
              label={t(loc, 'panel.customFolderLabel')}
              placeholder={t(loc, 'panel.customFolderPlaceholder', { folder: folderLabel })}
              value={read(customGroup)}
              onChange={(v) => set(customGroup, v)}
            />
            <Select
              label={t(loc, 'panel.formatLabel')}
              value={read(format)}
              options={[
                { value: 'md', label: t(loc, 'panel.format.md') },
                { value: 'txt', label: t(loc, 'panel.format.txt') },
                { value: 'html', label: t(loc, 'panel.format.html') }
              ]}
              onChange={(v) => set(format, v as ShareFormat)}
            />
          </Row>
          <Textarea
            label={t(loc, 'panel.pasteLabel')}
            placeholder={t(loc, 'panel.pastePlaceholder')}
            rows={4}
            maxLength={MAX_DRAFT_CHARS}
            value={read(draft)}
            onChange={(v) => set(draft, v)}
          />
          {draftOverLimit && <Text size="xs" muted>{t(loc, 'panel.pasteTooLargeHint')}</Text>}
          <Button size="sm" icon="link" disabled={isBusy || !read(draft).trim() || draftOverLimit} onPress={handleShareDraft}>
            {t(loc, 'panel.shareDraftBtn')}
          </Button>
        </Stack>
      </Collapsible>

      <Separator />

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>{t(loc, 'panel.archiveTitle', { count: totalArchiveItems })}</Heading>
          {st?.mode === 'builtin-lan' && st.allowDirectoryBrowse && st.serverRunning && (
            <Button size="xs" variant="ghost" icon="open-external" onPress={() => shell.openExternal(`${st.serverUrl}/`)}>
              {t(loc, 'panel.openRootIndex')}
            </Button>
          )}
        </Row>

        {st?.storage && (
          <Stack gap="none">
            <Text muted size="xs">
              {st.storage.maxStorageMb > 0
                ? t(loc, 'panel.storageSummary', {
                    used: formatBytes(st.storage.usedBytes),
                    cap: formatCapacityLabel(st.storage.maxStorageMb, loc),
                    ttl: formatExpirePolicyLabel(st.storage.expireHours, loc)
                  })
                : t(loc, 'panel.storageSummaryUnlimited', {
                    used: formatBytes(st.storage.usedBytes),
                    cap: formatCapacityLabel(st.storage.maxStorageMb, loc),
                    ttl: formatExpirePolicyLabel(st.storage.expireHours, loc)
                  })}
            </Text>
            <Text muted size="xs" truncate>{st.storage.directory}</Text>
            {totalArchiveItems > items.length && (
              <Text muted size="xs">{t(loc, 'panel.storageTruncatedHint', { shown: items.length, total: totalArchiveItems })}</Text>
            )}
          </Stack>
        )}

        {totalArchiveItems > 5 && (
          <Input
            label={t(loc, 'panel.searchArchiveLabel')}
            labelHidden
            type="search"
            placeholder={t(loc, 'panel.searchArchivePlaceholder')}
            value={read(archiveQuery)}
            onChange={(v) => {
              set(archiveQuery, v)
              void fetchArchive(false)
            }}
          />
        )}

        {!items.length ? (
          <EmptyState icon="folder" title={t(loc, 'panel.emptyTitle')} description={t(loc, 'panel.emptyDescription')} />
        ) : (
          <Stack gap="xs">
            {Array.from(grouped.entries()).map(([grp, list], idx) => (
              <Collapsible key={grp} title={`📁 ${grp}/ (${list.length})`} defaultOpen={idx === 0}>
                <Box maxHeight={260} scroll="y" padding="xs">
                  <Stack gap="sm">
                    {list.map((item) => (
                      <Card key={item.id} title={item.chatMeta?.title || item.filename}>
                        <Stack gap="xs">
                          <Row justify="between" align="center">
                            <Row gap="xs" align="center">
                              <Badge tone="neutral">
                                {item.sourceKind === 'chat'
                                  ? t(loc, 'panel.badge.chat')
                                  : item.sourceKind === 'terminal'
                                    ? t(loc, 'panel.badge.terminal')
                                    : item.format.toUpperCase()}
                              </Badge>
                              {item.truncated ? <Badge tone="neutral">{t(loc, 'panel.badge.truncated')}</Badge> : null}
                              {item.chatMeta?.isBot ? <Badge tone="accent">{t(loc, 'panel.badge.bot')}</Badge> : null}
                              <Text muted size="xs">{formatBytes(item.size)}</Text>
                              {item.chatMeta?.hostName ? <Badge tone="accent">{`@${item.chatMeta.hostName}`}</Badge> : null}
                            </Row>
                            <RelativeTime at={item.createdAt} muted />
                          </Row>
                          {item.expiresAt ? (
                            <Text muted size="xs">{t(loc, 'panel.itemExpiresIn', { remaining: formatRemainingTime(item.expiresAt, loc) })}</Text>
                          ) : null}
                          <Code>{item.url}</Code>
                          <Row gap="xs">
                            <Button size="xs" variant="outline" icon="copy" onPress={() => handleCopy(item.url)}>
                              {t(loc, 'panel.copy')}
                            </Button>
                            <Button size="xs" variant="ghost" icon="open-external" onPress={() => shell.openExternal(item.url)}>
                              {t(loc, 'panel.open')}
                            </Button>
                            <Button size="xs" variant="ghost" tone="danger" icon="delete" onPress={() => handleRemove(item.id)}>
                              {t(loc, 'panel.unshare')}
                            </Button>
                          </Row>
                        </Stack>
                      </Card>
                    ))}
                  </Stack>
                </Box>
              </Collapsible>
            ))}
            {read(archiveHasMore) && (
              <Button size="xs" variant="ghost" onPress={() => void fetchArchive(true)}>
                {t(loc, 'panel.loadMore', { shown: items.length, total: read(archiveTotal) })}
              </Button>
            )}
          </Stack>
        )}
      </Stack>
    </Stack>
  )
}
