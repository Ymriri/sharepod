// SharePod v0.9 Trusted Worker:
// Thin orchestration layer wiring deep modules: share-store, publication, lan-server, sources, transcripts, hosts, network.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildCleanOrcaEnv,
  buildSshFindDocsCommand,
  findHostById,
  mergeDiscoveredHosts,
  parseSshFindDocsOutput,
  parseWorkspaceHostId,
  sanitizeSshTarget
} from './hosts'
import { resolveLocale, t, type LanguageSetting, type UiLocale } from './i18n'
import { createLanServer, type LanPublicConfig, type LanServerController } from './lan-server'
import {
  formatUrlHost,
  listLocalNetworkIps,
  resolveLanBindAddress,
  resolveLanHostSelection,
  sanitizeAdvertisedHost,
  type NetworkInterfacesMap
} from './network'
import type {
  ChatSessionItem,
  HostInfo,
  LiveTerminalItem,
  LocalIpOption,
  PageResult,
  RecentFileItem,
  ShareFormat,
  ShareMode,
  ShareRecord,
  ShareResult,
  ShareStartInput,
  ShareSummary,
  UnresolvedPublication,
  UpdatedChannel
} from './protocol'
import {
  createPublicationManager,
  formatTimeFolder,
  storeErrorToLocalized,
  type FrozenPublishConfig
} from './publication'
import {
  createShareStore,
  DEFAULT_MAX_STAGING_MB,
  resolveStorageDir,
  StoreError,
  type ShareStore,
  type StoragePolicy
} from './share-store'
import {
  acquireClipboardToStage,
  acquireLocalFileToStage,
  acquireSshFileToStage,
  buildCliSpawnSpec,
  detectFormatFromPath,
  findOrcaCli,
  isPathWithinRoot,
  pickInstalledPluginKey,
  readTerminalOutput,
  runOrcaJsonAsync,
  runSshCommandAsync,
  safeSegment,
  wrapInMarkdownFence,
  writeSystemClipboardAsync,
  type SourcesRuntime,
  type SshExecResult
} from './sources'
import {
  cleanUserRequestContent,
  extractConversationTurns,
  formatConversationMarkdown,
  formatConversationTurnsMarkdown,
  normalizeSessionId,
  parseAgyTranscriptJsonl,
  resolveAndStreamChatToStage,
  tryReadTerminalAgyCliTranscript
} from './transcripts'

// Re-export pure helpers for direct unit testing & backwards clarity
export {
  buildCliSpawnSpec,
  cleanUserRequestContent,
  extractConversationTurns,
  findOrcaCli,
  formatConversationMarkdown,
  formatConversationTurnsMarkdown,
  isPathWithinRoot,
  normalizeSessionId,
  parseAgyTranscriptJsonl,
  pickInstalledPluginKey,
  safeSegment,
  tryReadTerminalAgyCliTranscript
}
export type { SshExecResult }

interface WorkspaceItem {
  id: string
  name: string
  path: string
  hostId: string | null
  selector?: string
  isBot?: boolean
  botName?: string
  isActive?: boolean
}

interface WorkerConfig {
  mode: ShareMode
  language: LanguageSetting
  locale: UiLocale
  folderGranularity: 'day' | 'hour'
  allowDirectoryBrowse: boolean
  port: number
  advertisedHost: string
  bindSelectedIp: boolean
  storageDir: string
  maxStorageMb: number
  maxStagingMb: number
  expireHours: number
  putUrlTemplate: string
  viewUrlTemplate: string
  token: string
}

interface WorkspaceContextSnapshot {
  workspaceName: string
  workspacePath: string
  activeHost?: HostInfo
  hosts: HostInfo[]
  chats: ChatSessionItem[]
  recentFiles: RecentFileItem[]
  terminals: LiveTerminalItem[]
  discoveryCapped: boolean
}

export interface WorkerRuntimeOverrides extends SourcesRuntime {
  shareDirectory?: string
  networkInterfaces?: () => NetworkInterfacesMap
  now?: () => number
  shutdownTimeoutMs?: number
}

const PLUGIN_ID = 'sharepod'
const STORAGE_HOST_LOCALE = 'ui.locale'
const SECRET_TOKEN = 'authToken'
const DEFAULT_MAX_STORAGE_MB = 512
const TTL_CLEANUP_INTERVAL_MS = 5 * 60_000
const NEGATIVE_CACHE_MS = 30_000
const PAGE_MAX_BYTES = 24 * 1024
const ARCHIVE_MAX_PAGE = 20
const SOURCE_MAX_PAGE = 30
const SHUTDOWN_COOPERATIVE_MS = 1500
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.orca', '.next', '.venv', '__pycache__', 'target'])

let runtimeOverrides: WorkerRuntimeOverrides | null = null
let activeCleanup: (() => Promise<void>) | null = null
const sshNegativeCache = new Map<string, number>()
const pairedNegativeCache = new Map<string, number>()

export function setWorkerRuntimeOverrides(overrides: WorkerRuntimeOverrides | null): void {
  runtimeOverrides = overrides
  sshNegativeCache.clear()
  pairedNegativeCache.clear()
}

function isNegativeCached(cache: Map<string, number>, key: string, now = Date.now()): boolean {
  const failedAt = cache.get(key)
  return Boolean(failedAt && now - failedAt < NEGATIVE_CACHE_MS)
}

function isSshHostEligibleForDocScan(host: HostInfo, now = Date.now()): boolean {
  if (host.kind !== 'ssh' || host.connected === false) return false
  const sshTarget = sanitizeSshTarget(host.name)
  if (!sshTarget) return false
  return !isNegativeCached(sshNegativeCache, `host:${sshTarget}`, now)
}

function getNow(): number {
  return runtimeOverrides?.now ? runtimeOverrides.now() : Date.now()
}

function getLocalIps(): LocalIpOption[] {
  return listLocalNetworkIps(runtimeOverrides?.networkInterfaces ? runtimeOverrides.networkInterfaces() : undefined)
}

function projectLanUrl(record: ShareRecord, lanBaseUrl: string): ShareRecord {
  if (record.mode !== 'builtin-lan' || !lanBaseUrl) return record
  const qg = encodeURIComponent(record.group)
  const qf = encodeURIComponent(record.filename)
  return {
    ...record,
    url: `${lanBaseUrl}/s/${qg}/${qf}`,
    rawUrl: `${lanBaseUrl}/raw/${qg}/${qf}`,
    downloadUrl: `${lanBaseUrl}/download/${qg}/${qf}`
  }
}

interface CursorPayload {
  workerInstanceId: string
  revision: number
  queryHash: string
  scope: string
  hostId: string
  offset: number
}

function hashQuery(q?: string): string {
  const norm = String(q || '').trim().toLowerCase()
  if (!norm) return ''
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12)
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeCursor(raw?: string): CursorPayload | null {
  if (!raw || raw.length > 512) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<CursorPayload>
    if (
      parsed &&
      typeof parsed.workerInstanceId === 'string' &&
      typeof parsed.revision === 'number' &&
      typeof parsed.queryHash === 'string' &&
      typeof parsed.scope === 'string' &&
      typeof parsed.hostId === 'string' &&
      typeof parsed.offset === 'number' &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
    ) {
      return parsed as CursorPayload
    }
    return null
  } catch {
    return null
  }
}

const STORAGE_ITEMS_KEY = 'shares.v1'
const DISPLAY_ONLY_TRUNCATE_FIELDS = new Set(['title', 'description', 'relPath', 'workspace', 'hostName', 'agent', 'botName'])

function truncateStringFields<T extends object>(item: T, maxLen = 160): T {
  const clone = { ...item } as Record<string, unknown>
  for (const [k, v] of Object.entries(clone)) {
    if (DISPLAY_ONLY_TRUNCATE_FIELDS.has(k) && typeof v === 'string' && v.length > maxLen) {
      clone[k] = `${v.slice(0, maxLen - 1)}…`
    } else if (k === 'chatMeta' && v && typeof v === 'object' && !Array.isArray(v)) {
      clone[k] = truncateStringFields(v as Record<string, unknown>, maxLen)
    }
  }
  return clone as T
}

function paginateRevisionBound<T extends object>(opts: {
  allItems: readonly T[]
  workerInstanceId: string
  revision: number
  cursor?: string
  limit: number
  maxLimit: number
  query?: string
  scope?: string
  hostId?: string
  discoveryCapped?: boolean
}): PageResult<T> {
  const queryHash = hashQuery(opts.query)
  const scope = opts.scope || ''
  const hostId = opts.hostId || ''
  let offset = 0

  if (opts.cursor) {
    const parsed = decodeCursor(opts.cursor)
    if (
      !parsed ||
      parsed.workerInstanceId !== opts.workerInstanceId ||
      parsed.revision !== opts.revision ||
      parsed.queryHash !== queryHash ||
      parsed.scope !== scope ||
      parsed.hostId !== hostId
    ) {
      return {
        items: [],
        hasMore: false,
        stale: true,
        total: opts.allItems.length,
        revision: opts.revision,
        workerInstanceId: opts.workerInstanceId,
        ...(opts.discoveryCapped !== undefined ? { discoveryCapped: opts.discoveryCapped } : {})
      }
    }
    offset = parsed.offset
  }

  const limit = Math.max(1, Math.min(opts.maxLimit, Math.floor(opts.limit || opts.maxLimit)))
  const items: T[] = []
  let bytes = 0
  let idx = offset

  while (idx < opts.allItems.length && items.length < limit) {
    let candidate = opts.allItems[idx]
    let size = Buffer.byteLength(JSON.stringify(candidate), 'utf8')
    // Ensure an oversized single row is truncated rather than returning an empty page with hasMore forever
    if (items.length === 0 && size > PAGE_MAX_BYTES) {
      candidate = truncateStringFields(candidate, 120)
      size = Buffer.byteLength(JSON.stringify(candidate), 'utf8')
      if (size > PAGE_MAX_BYTES) {
        candidate = truncateStringFields(candidate, 48)
        size = Buffer.byteLength(JSON.stringify(candidate), 'utf8')
      }
    } else if (bytes + size > PAGE_MAX_BYTES) {
      break
    }
    items.push(candidate)
    bytes += size + 1
    idx += 1
  }

  const hasMore = idx < opts.allItems.length
  return {
    items,
    ...(hasMore
      ? {
          nextCursor: encodeCursor({
            workerInstanceId: opts.workerInstanceId,
            revision: opts.revision,
            queryHash,
            scope,
            hostId,
            offset: idx
          })
        }
      : {}),
    hasMore,
    total: opts.allItems.length,
    revision: opts.revision,
    workerInstanceId: opts.workerInstanceId,
    ...(opts.discoveryCapped !== undefined ? { discoveryCapped: opts.discoveryCapped } : {})
  }
}

async function loadConfig(orca: OrcaWorkerApi, hostLocale: string): Promise<WorkerConfig> {
  const raw = (await orca.settings.get()) || {}
  const mode: ShareMode = raw.mode === 'http-put' ? 'http-put' : 'builtin-lan'
  const language: LanguageSetting = raw.language === 'zh' || raw.language === 'en' ? raw.language : 'auto'
  const locale = resolveLocale(language, hostLocale)
  const folderGranularity: 'day' | 'hour' = raw.folderGranularity === 'hour' ? 'hour' : 'day'
  const allowDirectoryBrowse = raw.allowDirectoryBrowse === true
  const port =
    typeof raw.port === 'number' && Number.isFinite(raw.port)
      ? Math.max(0, Math.min(65535, Math.floor(raw.port)))
      : 17890
  const advertisedHost = typeof raw.advertisedHost === 'string' ? sanitizeAdvertisedHost(raw.advertisedHost) : ''
  const bindSelectedIp = raw.bindSelectedIp === true
  const storageDir = typeof raw.storageDir === 'string' ? raw.storageDir.trim() : ''
  const maxStorageMb =
    typeof raw.maxStorageMb === 'number' && Number.isFinite(raw.maxStorageMb)
      ? Math.max(0, Math.min(1048576, Math.floor(raw.maxStorageMb)))
      : DEFAULT_MAX_STORAGE_MB
  const maxStagingMb =
    typeof raw.maxStagingMb === 'number' && Number.isFinite(raw.maxStagingMb)
      ? Math.max(0, Math.min(1048576, Math.floor(raw.maxStagingMb)))
      : DEFAULT_MAX_STAGING_MB
  const expireHours =
    typeof raw.expireHours === 'number' && Number.isFinite(raw.expireHours)
      ? Math.max(0, Math.min(87600, Math.floor(raw.expireHours)))
      : 0
  const putUrlTemplate = typeof raw.putUrlTemplate === 'string' ? raw.putUrlTemplate.trim() : ''
  const viewUrlTemplate = typeof raw.viewUrlTemplate === 'string' ? raw.viewUrlTemplate.trim() : ''
  const token = (await orca.secrets.get(SECRET_TOKEN)) || ''
  return {
    mode,
    language,
    locale,
    folderGranularity,
    allowDirectoryBrowse,
    port,
    advertisedHost,
    bindSelectedIp,
    storageDir,
    maxStorageMb,
    maxStagingMb,
    expireHours,
    putUrlTemplate,
    viewUrlTemplate,
    token
  }
}

async function scanRecentFiles(
  rootDir: string,
  limit = 15,
  workspaceLabel?: string,
  botMeta?: { isBot?: boolean; botName?: string }
): Promise<{ files: RecentFileItem[]; capped: boolean }> {
  const found: RecentFileItem[] = []
  let capped = false
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 4) return
    if (found.length > 200) {
      capped = true
      return
    }
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        await walk(full, depth + 1)
      } else if (ent.isFile() && /\.(md|markdown|html|htm)$/i.test(ent.name)) {
        try {
          const st = await fs.stat(full)
          found.push({
            relPath: path.relative(rootDir, full).replace(/\\/g, '/'),
            absPath: full,
            name: ent.name,
            updatedAt: st.mtimeMs,
            hostId: 'local',
            ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
            ...(botMeta?.isBot ? { isBot: true } : {}),
            ...(botMeta?.botName ? { botName: botMeta.botName } : {})
          })
        } catch {
          // Ignore unreadable files
        }
      }
    }
  }
  await walk(rootDir, 0)
  found.sort((a, b) => b.updatedAt - a.updatedAt)
  if (found.length > limit) capped = true
  return { files: found.slice(0, limit), capped }
}

function extractOmittedHostIds(parsed: Record<string, unknown> | null): string[] {
  const hostScope = (parsed?.result as { hostScope?: { omittedHostIds?: unknown } } | undefined)?.hostScope
  if (!Array.isArray(hostScope?.omittedHostIds)) return []
  return hostScope.omittedHostIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
}

function parseWorktreePsWorkspaces(parsed: Record<string, unknown> | null, environmentId = 'local'): WorkspaceItem[] {
  const rows = (parsed?.result as { worktrees?: unknown } | undefined)?.worktrees
  if (!Array.isArray(rows)) return []
  const isPaired = environmentId !== 'local'
  const out: WorkspaceItem[] = []
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    if (row.isArchived === true) continue
    const wsPath = typeof row.path === 'string' ? row.path.trim() : ''
    const worktreeId =
      (typeof row.worktreeId === 'string' && row.worktreeId.trim()) ||
      (typeof row.id === 'string' && row.id.trim()) ||
      ''
    if (!wsPath || !worktreeId) continue
    const address = row.address && typeof row.address === 'object' ? (row.address as Record<string, unknown>) : null
    const selector =
      (typeof address?.worktree === 'string' && address.worktree.trim()) ||
      (worktreeId.startsWith('folder:') ? worktreeId : undefined)
    const addressEnv = typeof address?.environment === 'string' ? address.environment.trim() : ''
    const rawHostId = typeof row.hostId === 'string' ? row.hostId.trim() : 'local'
    const hostId = isPaired
      ? `runtime:${environmentId}`
      : addressEnv && addressEnv !== 'local'
        ? parseWorkspaceHostId(`runtime:${addressEnv}`).hostId
        : parseWorkspaceHostId(rawHostId).hostId
    const botObjName =
      typeof row.bot === 'string' && row.bot.trim()
        ? row.bot.trim()
        : row.bot && typeof row.bot === 'object' && typeof (row.bot as { name?: unknown }).name === 'string'
          ? (row.bot as { name: string }).name.trim()
          : ''
    const isBot = Boolean(
      botObjName ||
        row.bot === true ||
        row.botHome === true ||
        String(row.workspaceKind || '').toLowerCase() === 'bot' ||
        String(row.repo || '').toLowerCase() === 'bots'
    )
    const name =
      botObjName ||
      (typeof row.displayName === 'string' && row.displayName.trim()) ||
      path.posix.basename(wsPath.replace(/\\/g, '/')) ||
      worktreeId
    out.push({
      id: worktreeId,
      name,
      path: wsPath,
      hostId,
      ...(selector ? { selector } : {}),
      ...(isBot ? { isBot: true } : {}),
      ...(botObjName ? { botName: botObjName } : {}),
      ...(row.isActive === true ? { isActive: true } : {})
    })
  }
  return out
}

function mergeWorkspaceItems(primary: WorkspaceItem[], extra: WorkspaceItem[]): WorkspaceItem[] {
  const byKey = new Map<string, WorkspaceItem>()
  const byHostPath = new Map<string, string>()
  const norm = (w: WorkspaceItem) =>
    `${parseWorkspaceHostId(w.hostId).hostId}::${w.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}`
  for (const w of primary) {
    const hp = norm(w)
    const key = `${hp}::${w.id}`
    byKey.set(key, { ...w })
    byHostPath.set(hp, key)
  }
  for (const w of extra) {
    const hp = norm(w)
    const existing = byHostPath.get(hp)
    if (existing) {
      const prev = byKey.get(existing)!
      byKey.set(existing, {
        ...prev,
        ...(w.selector && !prev.selector ? { selector: w.selector } : {}),
        ...(w.isBot ? { isBot: true } : {}),
        ...(w.botName && !prev.botName ? { botName: w.botName } : {}),
        ...(w.isActive ? { isActive: true } : {}),
        ...(w.name && !prev.name ? { name: w.name } : {})
      })
    } else {
      const key = `${hp}::${w.id}`
      byKey.set(key, { ...w })
      byHostPath.set(hp, key)
    }
  }
  return Array.from(byKey.values())
}

function findActiveWorkspace(
  workspaces: WorkspaceItem[],
  ctx: { workspaceId?: string; displayName?: string } | null
): WorkspaceItem | undefined {
  if (!workspaces.length) return undefined
  const cid = (ctx?.workspaceId || '').trim()
  if (cid) {
    const exact = workspaces.find((w) => w.id === cid)
    if (exact) return exact
    const stripped = cid.replace(/^folder:/, '')
    const match = workspaces.find(
      (w) => w.id === `folder:${stripped}` || w.id.replace(/^folder:/, '') === stripped || w.selector === cid
    )
    if (match) return match
  } else {
    const active = workspaces.find((w) => w.isActive === true)
    if (active) return active
  }
  const cname = (ctx?.displayName || '').trim().toLowerCase()
  if (cname) {
    const byName = workspaces.filter((w) => w.name.trim().toLowerCase() === cname)
    if (byName.length === 1) return byName[0]
  }
  return undefined
}

function mapRawAgentsForEnvironment(opts: {
  rawAgents: Array<Record<string, unknown>>
  environmentId: string
  hosts: HostInfo[]
  workspaces?: WorkspaceItem[]
  pairedHost?: HostInfo
  activeHost: HostInfo
  activeWorkspaceId?: string
  activeWorkspaceSelector?: string
  workspacePath: string
  workspaceName: string
}): Array<ChatSessionItem & { _match: number }> {
  const normWs = (opts.workspacePath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const normWsName = (opts.workspaceName || '').trim().toLowerCase()
  const normActiveId = (opts.activeWorkspaceId || '').trim().toLowerCase()
  const normActiveStripped = normActiveId.replace(/^folder:/, '')
  const normActiveSelector = (opts.activeWorkspaceSelector || '').trim().toLowerCase()
  const normActiveSelectorStripped = normActiveSelector.replace(/^folder:/, '')
  const isPaired = opts.environmentId !== 'local'
  const wsList = opts.workspaces || []

  return opts.rawAgents
    .filter((a) => typeof a.orcaSessionId === 'string' && a.orcaSessionId.trim().length > 0)
    .map((a) => {
      const wt = String(a.worktreeId || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      const wtStripped = wt.replace(/^folder:/, '')
      const wsLabel = String(a.workspace || '')
      let itemHostId: string
      let itemHostName: string

      if (isPaired && opts.pairedHost) {
        itemHostId = opts.pairedHost.hostId
        const rawInnerHost = typeof a.hostId === 'string' ? a.hostId : 'local'
        const innerParsed = parseWorkspaceHostId(rawInnerHost)
        itemHostName =
          innerParsed.kind === 'ssh' && innerParsed.sshTargetId
            ? `${opts.pairedHost.name} / ${innerParsed.sshTargetId}`
            : opts.pairedHost.name
      } else {
        const agentHost = findHostById(opts.hosts, typeof a.hostId === 'string' ? a.hostId : 'local')
        itemHostId = agentHost.hostId
        itemHostName = agentHost.name
      }

      const matchedWs = wsList.find((w) => {
        if ((parseWorkspaceHostId(w.hostId).hostId || 'local') !== itemHostId) return false
        const wid = w.id.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        const widStripped = wid.replace(/^folder:/, '')
        const wsel = (w.selector || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        const wpath = w.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        return Boolean(
          (wt && (wt === wid || (widStripped && wtStripped === widStripped) || (wsel && wt === wsel))) ||
            (wt && wpath && (wt === wpath || wt.endsWith(`::${wpath}`) || wt.endsWith(`:${wpath}`)))
        )
      })
      const isBot = Boolean(matchedWs?.isBot || a.bot || a.botHome === true || String(a.repo || '').toLowerCase() === 'bots')
      const botName = matchedWs?.botName || (typeof a.bot === 'string' && a.bot.trim()) || (isBot ? wsLabel || matchedWs?.name : undefined)

      const sameHost = itemHostId === opts.activeHost.hostId
      const matchesActiveId = Boolean(
        (normActiveId && (wt === normActiveId || (normActiveStripped && wtStripped === normActiveStripped))) ||
          (normActiveSelector &&
            (wt === normActiveSelector || (normActiveSelectorStripped && wtStripped === normActiveSelectorStripped)))
      )
      const matchesWsPath = Boolean(normWs && (wt === normWs || wt.endsWith(`::${normWs}`) || wt.endsWith(`:${normWs}`)))
      const matchesWs =
        sameHost && Boolean(matchesActiveId || matchesWsPath || (normWsName && wsLabel.trim().toLowerCase() === normWsName))
      return {
        sessionId: String(a.orcaSessionId),
        ...(typeof a.paneKey === 'string' ? { paneKey: a.paneKey } : {}),
        workspace: wsLabel,
        title: String(a.title || a.agent || a.orcaSessionId).slice(0, 80),
        agent: String(a.agent || 'agent'),
        kind: String(a.kind || 'chat'),
        state: String(a.state || 'done'),
        updatedAt: typeof a.updatedAt === 'number' ? a.updatedAt : Date.now(),
        hostId: itemHostId,
        hostName: itemHostName,
        ...(isPaired ? { environmentId: opts.environmentId } : {}),
        ...(matchesWs ? { isActiveWorkspace: true } : {}),
        ...(isBot ? { isBot: true } : {}),
        ...(botName ? { botName } : {}),
        _match: matchesWs ? 2 : sameHost ? 1 : 0
      }
    })
}

async function discoverHostSnapshot(orca: OrcaWorkerApi, signal?: AbortSignal) {
  const ctx = await orca.host.call('workspace.readContext').catch(() => null)
  const listed = await orca.host.call('workspace.list').catch(() => ({ workspaces: [], truncated: false }))
  const listedWorkspaces: WorkspaceItem[] = Array.isArray(listed?.workspaces) ? listed.workspaces : []
  if (!ctx && listedWorkspaces.length === 0 && !runtimeOverrides) {
    return {
      ctx: null,
      workspaces: [] as WorkspaceItem[],
      hosts: [] as HostInfo[],
      activeHost: { hostId: 'local', kind: 'local' as const, name: 'local', connected: true },
      activeWorkspace: undefined as WorkspaceItem | undefined,
      workspacePath: '',
      localAgentsParsed: null as Record<string, unknown> | null
    }
  }
  const [hostListParsed, envListParsed, localAgentsParsed, localPsParsed] = await Promise.all([
    runOrcaJsonAsync(['host', 'list'], { timeout: 4000, signal, runtime: runtimeOverrides }),
    runOrcaJsonAsync(['environment', 'list'], { timeout: 4000, signal, runtime: runtimeOverrides }),
    runOrcaJsonAsync(['agent', 'list'], { environmentId: 'local', timeout: 5000, signal, runtime: runtimeOverrides }),
    runOrcaJsonAsync(['worktree', 'ps', '--limit', '100'], { environmentId: 'local', timeout: 4500, signal, runtime: runtimeOverrides })
  ])
  const workspaces = mergeWorkspaceItems(listedWorkspaces, parseWorktreePsWorkspaces(localPsParsed, 'local'))
  const hostListRows = Array.isArray((hostListParsed?.result as { hosts?: unknown } | undefined)?.hosts)
    ? (hostListParsed?.result as { hosts: Array<Record<string, unknown>> }).hosts
    : []
  const environmentRows = Array.isArray((envListParsed?.result as { environments?: unknown } | undefined)?.environments)
    ? (envListParsed?.result as { environments: Array<Record<string, unknown>> }).environments
    : []
  const hosts = mergeDiscoveredHosts({
    hostListRows,
    environmentRows,
    workspaceRows: workspaces,
    omittedHostIds: extractOmittedHostIds(localAgentsParsed)
  })
  const activeWorkspace = findActiveWorkspace(workspaces, ctx)
  const activeHost = findHostById(hosts, activeWorkspace?.hostId ?? 'local')
  return {
    ctx,
    workspaces,
    hosts,
    activeHost,
    activeWorkspace,
    workspacePath: activeWorkspace?.path || '',
    localAgentsParsed
  }
}

async function scanRemoteSshRecentFiles(
  host: HostInfo,
  rootDir: string,
  limit = 10,
  signal?: AbortSignal
): Promise<RecentFileItem[]> {
  if (!rootDir || host.connected === false) return []
  const sshTarget = sanitizeSshTarget(host.name)
  if (!sshTarget) return []
  const hostKey = `host:${sshTarget}`
  const cacheKey = `${sshTarget}::${rootDir}`
  const now = getNow()
  if (isNegativeCached(sshNegativeCache, hostKey, now) || isNegativeCached(sshNegativeCache, cacheKey, now)) {
    return []
  }
  let cmd: string
  try {
    cmd = buildSshFindDocsCommand(rootDir, limit)
  } catch {
    return []
  }
  const res = await runSshCommandAsync(sshTarget, cmd, { timeoutMs: 3000, signal, runtime: runtimeOverrides })
  if (!res.ok) {
    const tNow = getNow()
    sshNegativeCache.set(cacheKey, tNow)
    sshNegativeCache.set(hostKey, tNow)
    return []
  }
  sshNegativeCache.delete(cacheKey)
  sshNegativeCache.delete(hostKey)
  return parseSshFindDocsOutput(res.stdout, rootDir, host, sshTarget, limit)
}

async function getWorkspaceContextInfo(orca: OrcaWorkerApi, signal?: AbortSignal): Promise<WorkspaceContextSnapshot> {
  try {
    const { ctx, workspaces, hosts, activeHost, activeWorkspace, workspacePath, localAgentsParsed } =
      await discoverHostSnapshot(orca, signal)
    if (!ctx && workspaces.length === 0 && !runtimeOverrides) {
      return { workspaceName: '', workspacePath: '', hosts: [], chats: [], recentFiles: [], terminals: [], discoveryCapped: false }
    }
    const workspaceName = ctx?.displayName || activeWorkspace?.name || ''
    const activeWorkspaceId = activeWorkspace?.id || ctx?.workspaceId || ''
    const activeWorkspaceSelector = activeWorkspace?.selector || ''
    const now = getNow()
    let discoveryCapped = false

    const pairedHosts = hosts.filter((h) => {
      if (h.kind !== 'environment' || !h.environmentId || h.connected === false) return false
      if (h.connected === true) {
        pairedNegativeCache.delete(h.environmentId)
        return true
      }
      return !isNegativeCached(pairedNegativeCache, h.environmentId, now)
    })

    // Concurrency cap: max 3 paired-host discovery calls at once
    const pairedResultsPromise = (async () => {
      const results: Array<{
        pairedHost: HostInfo
        envId: string
        agentsRes: Record<string, unknown> | null
        termsRes: Record<string, unknown> | null
        psRes: Record<string, unknown> | null
      }> = []
      for (let i = 0; i < pairedHosts.length; i += 3) {
        const batch = await Promise.all(
          pairedHosts.slice(i, i + 3).map(async (pairedHost) => {
            const envId = pairedHost.environmentId!
            const [agentsRes, termsRes, psRes] = await Promise.all([
              runOrcaJsonAsync(['agent', 'list'], { environmentId: envId, timeout: 4500, signal, runtime: runtimeOverrides }),
              runOrcaJsonAsync(['terminal', 'list'], { environmentId: envId, timeout: 4000, signal, runtime: runtimeOverrides }),
              runOrcaJsonAsync(['worktree', 'ps', '--limit', '100'], { environmentId: envId, timeout: 4500, signal, runtime: runtimeOverrides })
            ])
            return { pairedHost, envId, agentsRes, termsRes, psRes }
          })
        )
        results.push(...batch)
      }
      return results
    })()

    const localBotWorkspaces = workspaces
      .filter((w) => w.isBot === true && parseWorkspaceHostId(w.hostId).kind === 'local' && Boolean(w.path) && w.path !== workspacePath)
      .slice(0, 4)

    const localFilesPromise = (async () => {
      const activeScan =
        workspacePath && activeHost.kind === 'local'
          ? await scanRecentFiles(
              workspacePath,
              15,
              activeWorkspace?.isBot ? activeWorkspace.name : undefined,
              activeWorkspace?.isBot ? { isBot: true, botName: activeWorkspace.botName || activeWorkspace.name } : undefined
            )
          : { files: [] as RecentFileItem[], capped: false }
      if (activeScan.capped) discoveryCapped = true
      const botDocs = await Promise.all(
        localBotWorkspaces.map((b) =>
          scanRecentFiles(b.path, 5, b.name, { isBot: true, botName: b.botName || b.name }).catch(() => ({ files: [], capped: false }))
        )
      )
      for (const b of botDocs) {
        if (b.capped) discoveryCapped = true
      }
      return [...activeScan.files, ...botDocs.flatMap((b) => b.files)]
    })()

    const sshWorkspacesAll = workspaces
      .filter((w) => Boolean(w.path) && isSshHostEligibleForDocScan(findHostById(hosts, w.hostId || 'local'), now))
      .sort((l, r) => {
        const activeDiff = Number(r.id === activeWorkspaceId) - Number(l.id === activeWorkspaceId)
        if (activeDiff !== 0) return activeDiff
        const lh = findHostById(hosts, l.hostId || 'local')
        const rh = findHostById(hosts, r.hostId || 'local')
        const connDiff = Number(rh.connected === true) - Number(lh.connected === true)
        if (connDiff !== 0) return connDiff
        return Number(rh.hostId === activeHost.hostId) - Number(lh.hostId === activeHost.hostId)
      })
    if (sshWorkspacesAll.length > 6) discoveryCapped = true
    const sshWorkspaces = sshWorkspacesAll.slice(0, 6)

    const sshFilesPromise = (async () => {
      const found: RecentFileItem[] = []
      for (let i = 0; i < sshWorkspaces.length; i += 3) {
        const batch = await Promise.all(
          sshWorkspaces.slice(i, i + 3).map(async (ws) => {
            const host = findHostById(hosts, ws.hostId!)
            if (!isSshHostEligibleForDocScan(host, getNow())) return []
            const docs = await scanRemoteSshRecentFiles(host, ws.path, 10, signal).catch(() => [])
            const labelWs = ws.isBot || ws.id !== activeWorkspaceId
            return labelWs && ws.name
              ? docs.map((d) => ({
                  ...d,
                  workspace: ws.name,
                  ...(ws.isBot ? { isBot: true, botName: ws.botName || ws.name } : {})
                }))
              : docs
          })
        )
        found.push(...batch.flat())
      }
      return found
    })()

    const [localFiles, sshFiles, pairedSettled] = await Promise.all([localFilesPromise, sshFilesPromise, pairedResultsPromise])

    const updatedHosts = hosts.map((h) => ({ ...h }))
    for (const { pairedHost, envId, agentsRes, termsRes } of pairedSettled) {
      const reachable = Boolean(agentsRes || termsRes)
      if (reachable) pairedNegativeCache.delete(envId)
      else pairedNegativeCache.set(envId, getNow())
      const idx = updatedHosts.findIndex((h) => h.hostId === pairedHost.hostId)
      if (idx >= 0 && updatedHosts[idx].connected === undefined) {
        updatedHosts[idx].connected = reachable
      }
    }

    const recentFiles = Array.from(
      new Map([...localFiles, ...sshFiles].map((f) => [`${f.hostId}:${f.absPath}`, f])).values()
    )

    const allChatCandidates: Array<ChatSessionItem & { _match: number }> = []
    const localRawAgents = (localAgentsParsed?.result as { agents?: Array<Record<string, unknown>> } | undefined)?.agents
    if (Array.isArray(localRawAgents)) {
      allChatCandidates.push(
        ...mapRawAgentsForEnvironment({
          rawAgents: localRawAgents,
          environmentId: 'local',
          hosts,
          workspaces,
          activeHost,
          activeWorkspaceId,
          activeWorkspaceSelector,
          workspacePath,
          workspaceName
        })
      )
    }

    const terminals: LiveTerminalItem[] = []
    const seenTerms = new Set<string>()
    for (const term of ctx?.terminals || []) {
      const envKey = activeHost.kind === 'environment' && activeHost.environmentId ? activeHost.environmentId : 'local'
      const dk = `${envKey}:${term.id}`
      if (seenTerms.has(dk)) continue
      seenTerms.add(dk)
      terminals.push({
        id: term.id,
        title: term.title || term.id,
        hostId: activeHost.hostId,
        ...(activeHost.kind !== 'local' ? { hostName: activeHost.name } : {}),
        ...(activeHost.kind === 'environment' && activeHost.environmentId ? { environmentId: activeHost.environmentId } : {}),
        ...(workspaceName ? { workspace: workspaceName } : {})
      })
    }

    const normActivePath = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    for (const { pairedHost, envId, agentsRes, termsRes, psRes } of pairedSettled) {
      const rawAgents = (agentsRes?.result as { agents?: Array<Record<string, unknown>> } | undefined)?.agents
      const pairedWorkspaces = parseWorktreePsWorkspaces(psRes, envId)
      if (Array.isArray(rawAgents)) {
        allChatCandidates.push(
          ...mapRawAgentsForEnvironment({
            rawAgents,
            environmentId: envId,
            hosts: updatedHosts,
            workspaces: pairedWorkspaces,
            pairedHost,
            activeHost,
            activeWorkspaceId,
            activeWorkspaceSelector,
            workspacePath,
            workspaceName
          })
        )
      }
      const rawTerms = (termsRes?.result as { terminals?: Array<Record<string, unknown>> } | undefined)?.terminals
      if (Array.isArray(rawTerms)) {
        const mapped = rawTerms
          .filter((rt) => typeof rt.handle === 'string' && rt.handle.trim().length > 0)
          .map((rt) => {
            const handle = String(rt.handle)
            const wtPath = typeof rt.worktreePath === 'string' ? rt.worktreePath : ''
            const wtNorm = wtPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
            const matchesActive = activeHost.hostId === pairedHost.hostId && Boolean(normActivePath && wtNorm === normActivePath)
            const wsLabel = wtPath ? path.posix.basename(wtPath.replace(/\\/g, '/')) : ''
            return {
              id: handle,
              title: String(rt.title || handle),
              hostId: pairedHost.hostId,
              hostName: pairedHost.name,
              environmentId: envId,
              ...(wsLabel ? { workspace: wsLabel } : {}),
              _score: matchesActive ? 1 : 0
            }
          })
          .sort((a, b) => b._score - a._score)
        for (const { _score: _s, ...item } of mapped) {
          const dk = `${envId}:${item.id}`
          if (seenTerms.has(dk)) continue
          seenTerms.add(dk)
          terminals.push(item)
          if (terminals.length >= 60) {
            discoveryCapped = true
            break
          }
        }
      }
    }

    allChatCandidates.sort((a, b) => b._match - a._match || b.updatedAt - a.updatedAt)
    const seenChats = new Set<string>()
    const countPerHost = new Map<string, number>()
    const chats: ChatSessionItem[] = []
    for (const { _match: _m, ...chat } of allChatCandidates) {
      const dk = `${chat.environmentId || 'local'}:${chat.sessionId}`
      if (seenChats.has(dk)) continue
      const hk = chat.hostId || 'local'
      const cnt = countPerHost.get(hk) || 0
      if (cnt >= 30) {
        discoveryCapped = true
        continue
      }
      seenChats.add(dk)
      countPerHost.set(hk, cnt + 1)
      chats.push(chat)
      if (chats.length >= 120) {
        discoveryCapped = true
        break
      }
    }

    return { workspaceName, workspacePath, activeHost, hosts: updatedHosts, chats, recentFiles, terminals, discoveryCapped }
  } catch {
    return { workspaceName: '', workspacePath: '', hosts: [], chats: [], recentFiles: [], terminals: [], discoveryCapped: false }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const workerInstanceId = crypto.randomBytes(16).toString('hex')
  const defaultShareDir = runtimeOverrides?.shareDirectory ?? path.join(os.homedir(), '.sharepod', 'shares')
  const workerAbort = new AbortController()
  let closing = false
  let hostLocale = ''
  let cachedPluginKey = ''

  // Monotonic cached public config snapshot (allowDirectoryBrowse fails closed to false until initialized!)
  let configSeq = 0
  let latestConfig: WorkerConfig | null = null
  let desiredStorageDir: string | null = null
  let activeMigrationTarget: string | null = null
  let activeMigrationOpId: string | null = null
  let configRev = 1
  let sourceRev = 1
  let opsRev = 1
  let eventSeq = 0
  let cachedPublicConfig: LanPublicConfig = { allowDirectoryBrowse: false, locale: 'en', expireHours: 0 }
  let cachedWs: WorkspaceContextSnapshot | null = null
  let pendingChannels = new Set<UpdatedChannel>()
  let eventTimer: ReturnType<typeof setTimeout> | null = null

  function emitUpdated(channel: UpdatedChannel): void {
    if (closing) return
    pendingChannels.add(channel)
    if (eventTimer) return
    eventTimer = setTimeout(() => {
      eventTimer = null
      if (closing || pendingChannels.size === 0) return
      const changed = Array.from(pendingChannels)
      pendingChannels.clear()
      eventSeq += 1
      try {
        orca.panels.post('share.updated', { eventSeq, changed })
      } catch (err) {
        orca.log(`share.updated post failed: ${String(err)}`)
      }
    }, 60)
    eventTimer.unref?.()
  }

  const store: ShareStore = createShareStore(orca, defaultShareDir, {
    workerInstanceId,
    now: getNow,
    onArchiveChanged: () => emitUpdated('archive')
  })

  const lanServer: LanServerController = createLanServer({
    store,
    getPublicConfig: () => cachedPublicConfig,
    onLog: (msg) => orca.log(msg),
    onExpiryObserved: () => emitUpdated('archive')
  })

  const publication = createPublicationManager({
    workerInstanceId,
    store,
    ensureLanServer: (port, bindHost) => lanServer.ensure(port, bindHost),
    getLanBaseUrl: (port, selectedHost) => `http://${formatUrlHost(selectedHost)}:${port}`,
    writeClipboard: (text, locale, signal) => writeSystemClipboardAsync(text, locale, { signal, runtime: runtimeOverrides }),
    notifyUser: (title, body) => {
      void orca.host.call('notifications.show', { title, body }).catch(() => {})
    },
    onArchiveChanged: () => emitUpdated('archive'),
    onOperationsChanged: () => {
      opsRev += 1
      emitUpdated('operations')
    },
    now: getNow
  })

  async function readConfigMonotonic(): Promise<WorkerConfig> {
    const seq = ++configSeq
    const cfg = await loadConfig(orca, hostLocale)
    if (seq >= configSeq) {
      latestConfig = cfg
      const changed =
        cachedPublicConfig.allowDirectoryBrowse !== cfg.allowDirectoryBrowse ||
        cachedPublicConfig.locale !== cfg.locale ||
        cachedPublicConfig.expireHours !== cfg.expireHours
      cachedPublicConfig = {
        allowDirectoryBrowse: cfg.allowDirectoryBrowse,
        locale: cfg.locale,
        expireHours: cfg.expireHours
      }
      store.setStagingMaxBytes(cfg.maxStagingMb > 0 ? cfg.maxStagingMb * 1024 * 1024 : 0)
      if (changed) {
        configRev += 1
        emitUpdated('config')
      }
      return cfg
    }
    return latestConfig ?? cfg
  }

  function buildStoragePolicy(cfg: WorkerConfig, opts?: { strict?: boolean }): StoragePolicy {
    let directory = path.resolve(defaultShareDir)
    let explicitDirectory = false
    if (cfg.storageDir) {
      try {
        directory = resolveStorageDir(cfg.storageDir, defaultShareDir)
        explicitDirectory = true
      } catch (err) {
        if (opts?.strict) throw err
      }
    }
    return {
      directory,
      explicitDirectory,
      maxStorageBytes: cfg.maxStorageMb > 0 ? cfg.maxStorageMb * 1024 * 1024 : 0,
      maxStagingBytes: cfg.maxStagingMb > 0 ? cfg.maxStagingMb * 1024 * 1024 : 0,
      expireHours: cfg.expireHours,
      now: getNow()
    }
  }

  function freezePublishConfig(cfg: WorkerConfig): FrozenPublishConfig {
    const localIps = getLocalIps()
    const { host: selectedLanHost } = resolveLanHostSelection({ advertisedHost: cfg.advertisedHost, localIps })
    const desiredBindHost = resolveLanBindAddress({
      bindSelectedIp: cfg.bindSelectedIp,
      advertisedHost: cfg.advertisedHost,
      localIps
    })
    return {
      mode: cfg.mode,
      locale: cfg.locale,
      folderGranularity: cfg.folderGranularity,
      port: cfg.port,
      selectedLanHost,
      desiredBindHost,
      putUrlTemplate: cfg.putUrlTemplate,
      viewUrlTemplate: cfg.viewUrlTemplate,
      token: cfg.token,
      policy: buildStoragePolicy(cfg, { strict: true })
    }
  }

  async function buildSummary(cfg: WorkerConfig, ws: WorkspaceContextSnapshot): Promise<ShareSummary> {
    const localIps = getLocalIps()
    const { host: activeLanHost, autoHost: autoLanHost } = resolveLanHostSelection({
      advertisedHost: cfg.advertisedHost,
      localIps
    })
    const bindHost = resolveLanBindAddress({
      bindSelectedIp: cfg.bindSelectedIp,
      advertisedHost: cfg.advertisedHost,
      localIps
    })
    const running = lanServer.isRunning()
    const effectivePort = running && lanServer.getPort() > 0 ? lanServer.getPort() : cfg.port
    const serverUrl = `http://${formatUrlHost(activeLanHost)}:${effectivePort}`
    const snap = store.getSnapshot()
    const unresolvedCount = publication.getUnresolvedCount()
    const activeWorkspaceChats = ws.chats.filter((c) => c.isActiveWorkspace === true).length
    const botChats = ws.chats.filter((c) => c.isBot === true).length
    const storageError = store.getStorageError()

    return {
      workerInstanceId,
      mode: cfg.mode,
      language: cfg.language,
      locale: cfg.locale,
      hasAuthToken: Boolean(cfg.token),
      serverRunning: running,
      serverUrl,
      advertisedHost: cfg.advertisedHost,
      activeLanHost,
      autoLanHost,
      bindSelectedIp: cfg.bindSelectedIp,
      bindHost: running ? lanServer.getBindHost() : bindHost,
      localIps: localIps.slice(0, 64),
      storage: {
        directory: snap.directory,
        usedBytes: snap.totalPayloadBytes,
        maxStorageMb: cfg.maxStorageMb,
        maxStagingMb: cfg.maxStagingMb,
        expireHours: cfg.expireHours,
        totalItems: snap.items.length
      },
      allowDirectoryBrowse: cfg.allowDirectoryBrowse,
      defaultFolder: formatTimeFolder(cfg.folderGranularity, new Date(getNow())),
      workspaceName: ws.workspaceName,
      ...(ws.activeHost ? { activeHost: ws.activeHost } : {}),
      hosts: ws.hosts.slice(0, 64),
      counts: {
        chats: ws.chats.length,
        activeWorkspaceChats,
        bots: botChats,
        files: ws.recentFiles.length,
        terminals: ws.terminals.length,
        archive: snap.items.length,
        unresolved: unresolvedCount
      },
      discoveryCapped: ws.discoveryCapped,
      ...(storageError ? { storageError } : {}),
      archiveRev: snap.archiveSeq,
      sourceRev,
      configRev,
      opsRev
    }
  }

  async function syncStatusBar(cfg?: WorkerConfig): Promise<void> {
    if (closing) return
    try {
      const c = cfg ?? (await readConfigMonotonic())
      const snap = store.getSnapshot()
      const count = snap.items.length
      const text = count > 0 ? t(c.locale, 'worker.statusBar.labelCount', { count }) : t(c.locale, 'worker.statusBar.label')
      const tone = lanServer.isRunning() || c.mode === 'http-put' ? 'success' : 'neutral'
      const localIps = getLocalIps()
      const { host } = resolveLanHostSelection({ advertisedHost: c.advertisedHost, localIps })
      const port = lanServer.isRunning() && lanServer.getPort() > 0 ? lanServer.getPort() : c.port
      const folder = formatTimeFolder(c.folderGranularity, new Date(getNow()))
      const tooltip =
        c.mode === 'builtin-lan'
          ? t(c.locale, 'worker.statusBar.tooltipLan', { folder, url: `http://${formatUrlHost(host)}:${port}` })
          : t(c.locale, 'worker.statusBar.tooltipPut', { folder })
      await orca.host.call('statusBar.update', { id: 'quick-share', text, icon: 'link', tone, tooltip })
    } catch {
      // Ignore in hosts without status bar support
    }
  }

  async function resolvePluginKey(): Promise<string> {
    if (cachedPluginKey) return cachedPluginKey
    const parsed = await runOrcaJsonAsync(['plugin', 'list'], { signal: workerAbort.signal, runtime: runtimeOverrides })
    const rawPlugins = (parsed?.result as { plugins?: Array<{ pluginKey?: unknown; isDev?: unknown; status?: unknown }> } | undefined)?.plugins
    if (Array.isArray(rawPlugins)) {
      const found = pickInstalledPluginKey(rawPlugins, PLUGIN_ID)
      if (found) {
        cachedPluginKey = found
        return found
      }
    }
    return `local.${PLUGIN_ID}`
  }

  async function ensureInit(): Promise<void> {
    if (initPromise) return initPromise
    initPromise = (async () => {
      try {
        const savedLocale = await Promise.resolve(orca.storage.get(STORAGE_HOST_LOCALE)).catch(() => null)
        if (!hostLocale && typeof savedLocale === 'string' && savedLocale.trim()) {
          hostLocale = savedLocale.trim()
        }
        const cfg = await readConfigMonotonic()
        const policy = buildStoragePolicy(cfg)
        const { intents } = await store.init(policy)
        await publication.reconcileStartupIntents(intents)
        await store.applyPolicy(policy).catch(() => {})
        const snap = store.getSnapshot()
        if (cfg.mode === 'builtin-lan' && snap.items.some((x) => x.mode === 'builtin-lan') && !lanServer.isRunning() && !closing) {
          const bindHost = resolveLanBindAddress({
            bindSelectedIp: cfg.bindSelectedIp,
            advertisedHost: cfg.advertisedHost,
            localIps: getLocalIps()
          })
          try {
            await lanServer.ensure(cfg.port, bindHost)
          } catch {
            // Reported on next share
          }
        }
        await syncStatusBar(cfg)
      } catch (err) {
        orca.log(`SharePod init error: ${String(err)}`)
      }
    })()
    return initPromise
  }

  let initPromise: Promise<void> | null = null
  // Only resume eagerly if a shares.v1 pointer already exists in Orca storage.
  // Prevents dry-run callers (e.g. `orca plugin check`) from creating ~/.sharepod/shares/index.json on disk!
  void Promise.resolve(orca.storage.get(STORAGE_ITEMS_KEY))
    .then((ptr) => {
      if (closing) return
      if (ptr !== undefined && ptr !== null && !(Array.isArray(ptr) && ptr.length === 0)) {
        void ensureInit()
      }
    })
    .catch(() => {})

  const cleanupTimer = setInterval(() => {
    if (closing) return
    void (async () => {
      try {
        await publication.sweepExpiredUploads()
        const cfg = await readConfigMonotonic()
        if (cfg.expireHours <= 0) return
        const policy = buildStoragePolicy(cfg)
        const res = await store.applyPolicy(policy)
        if (res.changed) await syncStatusBar(cfg)
      } catch {
        // Ignore periodic cleanup errors
      }
    })()
  }, TTL_CLEANUP_INTERVAL_MS)
  cleanupTimer.unref?.()

  async function runShareStart(input: ShareStartInput): Promise<import('./protocol').OperationSnapshot> {
    if (closing) {
      return {
        operationId: `err-${crypto.randomBytes(4).toString('hex')}`,
        workerInstanceId,
        phase: 'failed',
        error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown')
      }
    }
    await ensureInit()
    const cfgRaw = await readConfigMonotonic()
    let frozen: FrozenPublishConfig
    try {
      frozen = freezePublishConfig(cfgRaw)
    } catch (err) {
      return {
        operationId: `err-${crypto.randomBytes(4).toString('hex')}`,
        workerInstanceId,
        phase: 'failed',
        error: t(cfgRaw.locale, 'worker.error.storageFailed', { dir: cfgRaw.storageDir || defaultShareDir, error: String(err) })
      }
    }

    return publication.startDetached(input.clientRequestId, frozen.locale, async ({ operationId, signal }) => {
      if (input.kind === 'text') {
        const text = input.content || ''
        if (!text.trim()) return { ok: false, error: t(frozen.locale, 'worker.error.emptyContent') }
        const est = Buffer.byteLength(text, 'utf8')
        let writer
        try {
          writer = await store.beginStage({ policy: frozen.policy, estimatedBytes: est })
          await writer.write(text)
          const staged = await writer.finalize()
          return await publication.publishStaged({
            opId: operationId,
            clientRequestId: input.clientRequestId,
            staged,
            meta: {
              ...(input.group ? { group: input.group } : {}),
              ...(input.filename ? { filename: input.filename } : {}),
              format: input.format || 'md',
              copyUrl: input.copyUrl,
              sourceKind: input.sourceKind === 'file' ? 'file' : 'snippet'
            },
            cfg: frozen,
            signal
          })
        } catch (err) {
          await writer?.abort().catch(() => {})
          if (err instanceof StoreError) return { ok: false, error: storeErrorToLocalized(err, frozen.locale, frozen.policy.directory) }
          return { ok: false, error: String(err) }
        }
      }

      if (input.kind === 'clipboard') {
        let writer
        try {
          const maxBytes = frozen.mode === 'builtin-lan' && frozen.policy.maxStorageBytes > 0 ? frozen.policy.maxStorageBytes : 0
          writer = await store.beginStage({ policy: frozen.policy })
          const clip = await acquireClipboardToStage({
            writer,
            locale: frozen.locale,
            maxBytes,
            signal,
            runtime: runtimeOverrides
          })
          if (!clip.ok) {
            await writer.abort().catch(() => {})
            return { ok: false, error: clip.error }
          }
          const staged = await writer.finalize()
          return await publication.publishStaged({
            opId: operationId,
            clientRequestId: input.clientRequestId,
            staged,
            meta: {
              ...(input.group ? { group: input.group } : {}),
              format: input.format || 'md',
              copyUrl: input.copyUrl ?? true,
              sourceKind: 'snippet'
            },
            cfg: frozen,
            signal
          })
        } catch (err) {
          await writer?.abort().catch(() => {})
          if ((err as NodeJS.ErrnoException)?.code === 'EFBIG') {
            return { ok: false, error: t(frozen.locale, 'worker.error.fileTooLarge', { maxMb: cfgRaw.maxStorageMb }) }
          }
          if (err instanceof StoreError) return { ok: false, error: storeErrorToLocalized(err, frozen.locale, frozen.policy.directory) }
          return { ok: false, error: String(err) }
        }
      }

      if (input.kind === 'file') {
        const rawPath = String(input.filePath || '').trim()
        if (!rawPath) return { ok: false, error: t(frozen.locale, 'worker.error.emptyContent') }

        let effectiveHostId = input.hostId
        let effectiveSshHost = input.sshHost
        if (!effectiveHostId && !effectiveSshHost) {
          const ws = cachedWs || (await getWorkspaceContextInfo(orca, signal))
          cachedWs = ws
          const relOrInRemote = !path.isAbsolute(rawPath) || Boolean(ws.workspacePath && isPathWithinRoot(ws.workspacePath, rawPath))
          if (relOrInRemote && ws.activeHost?.kind === 'environment') effectiveHostId = ws.activeHost.hostId
          else if (relOrInRemote && ws.activeHost?.kind === 'ssh') {
            effectiveHostId = ws.activeHost.hostId
            effectiveSshHost = sanitizeSshTarget(ws.activeHost.name) || undefined
          }
        }
        const parsedHost = effectiveHostId ? parseWorkspaceHostId(effectiveHostId) : undefined
        if (parsedHost?.kind === 'environment') {
          return { ok: false, error: t(frozen.locale, 'worker.error.remoteDocUseEditor') }
        }

        const maxFileBytes = frozen.mode === 'builtin-lan' && frozen.policy.maxStorageBytes > 0 ? frozen.policy.maxStorageBytes : 0
        if (effectiveSshHost || parsedHost?.kind === 'ssh') {
          let sshTarget = sanitizeSshTarget(effectiveSshHost)
          if (!sshTarget && parsedHost?.sshTargetId) {
            const snap = cachedWs || (await getWorkspaceContextInfo(orca, signal))
            sshTarget = sanitizeSshTarget(findHostById(snap.hosts, parsedHost.hostId).name)
          }
          if (!sshTarget) {
            return { ok: false, error: t(frozen.locale, 'worker.error.sshReadFailed', { host: effectiveSshHost || effectiveHostId || 'ssh', error: 'Invalid or unknown SSH target' }) }
          }
          let remotePath = rawPath
          if (
            !remotePath.startsWith('/') &&
            cachedWs?.activeHost?.kind === 'ssh' &&
            cachedWs.workspacePath &&
            (effectiveHostId
              ? cachedWs.activeHost.hostId === effectiveHostId
              : sanitizeSshTarget(cachedWs.activeHost.name) === sshTarget)
          ) {
            remotePath = path.posix.join(cachedWs.workspacePath, remotePath)
          }
          let writer
          try {
            writer = await store.beginStage({ policy: frozen.policy })
            await acquireSshFileToStage({
              sshTarget,
              remotePath,
              writer,
              maxBytes: maxFileBytes,
              signal,
              runtime: runtimeOverrides
            })
            const staged = await writer.finalize()
            return await publication.publishStaged({
              opId: operationId,
              clientRequestId: input.clientRequestId,
              staged,
              meta: {
                ...(input.group ? { group: input.group } : {}),
                filename: path.posix.basename(remotePath),
                format: detectFormatFromPath(remotePath),
                copyUrl: input.copyUrl,
                sourceKind: 'file'
              },
              cfg: frozen,
              signal
            })
          } catch (err) {
            await writer?.abort().catch(() => {})
            if ((err as NodeJS.ErrnoException)?.code === 'EFBIG') {
              return { ok: false, error: t(frozen.locale, 'worker.error.fileTooLarge', { maxMb: cfgRaw.maxStorageMb }) }
            }
            if (err instanceof StoreError) return { ok: false, error: storeErrorToLocalized(err, frozen.locale, frozen.policy.directory) }
            return { ok: false, error: t(frozen.locale, 'worker.error.sshReadFailed', { host: sshTarget, error: String(err) }) }
          }
        }

        // Local file streaming
        let resolved = rawPath
        if (!path.isAbsolute(resolved)) {
          const ws = cachedWs || (await getWorkspaceContextInfo(orca, signal))
          resolved = ws.activeHost?.kind === 'local' && ws.workspacePath ? path.resolve(ws.workspacePath, resolved) : path.resolve(resolved)
        }
        let writer
        try {
          const st = await fs.stat(resolved)
          if (!st.isFile()) return { ok: false, error: t(frozen.locale, 'worker.error.readFileFailed', { error: 'Not a regular file' }) }
          if (maxFileBytes > 0 && st.size > maxFileBytes) {
            return {
              ok: false,
              error: t(frozen.locale, 'worker.error.exceedsStorageLimit', {
                sizeMb: (st.size / (1024 * 1024)).toFixed(1),
                maxMb: cfgRaw.maxStorageMb
              })
            }
          }
          writer = await store.beginStage({ policy: frozen.policy, estimatedBytes: st.size })
          await acquireLocalFileToStage({ filePath: resolved, writer, maxBytes: maxFileBytes, signal })
          const staged = await writer.finalize()
          return await publication.publishStaged({
            opId: operationId,
            clientRequestId: input.clientRequestId,
            staged,
            meta: {
              ...(input.group ? { group: input.group } : {}),
              filename: path.basename(resolved),
              format: detectFormatFromPath(resolved),
              copyUrl: input.copyUrl,
              sourceKind: 'file'
            },
            cfg: frozen,
            signal
          })
        } catch (err) {
          await writer?.abort().catch(() => {})
          if ((err as NodeJS.ErrnoException)?.code === 'EFBIG') {
            return { ok: false, error: t(frozen.locale, 'worker.error.fileTooLarge', { maxMb: cfgRaw.maxStorageMb }) }
          }
          if (err instanceof StoreError) return { ok: false, error: storeErrorToLocalized(err, frozen.locale, frozen.policy.directory) }
          return { ok: false, error: t(frozen.locale, 'worker.error.readFileFailed', { error: String(err) }) }
        }
      }

      if (input.kind === 'terminal') {
        let writer
        try {
          const term = await readTerminalOutput({
            orca,
            terminalId: input.terminalId,
            maxLines: input.maxLines,
            environmentId: input.environmentId,
            activeHostEnvironmentId: cachedWs?.activeHost?.kind === 'environment' ? cachedWs.activeHost.environmentId : undefined,
            signal,
            runtime: runtimeOverrides
          })
          if (!term.text) return { ok: false, error: t(frozen.locale, 'worker.error.emptyTerminal') }
          const title = safeSegment(input.title || 'terminal', 'terminal')
          const truncNote = term.truncated ? `\n\n${t(frozen.locale, 'worker.md.terminalTruncatedNote')}` : ''
          const md = `# ${t(frozen.locale, 'worker.md.terminalTitle', { title: input.title || input.terminalId })}\n\n${wrapInMarkdownFence(term.text, 'text')}${truncNote}\n`
          writer = await store.beginStage({ policy: frozen.policy, estimatedBytes: Buffer.byteLength(md, 'utf8') })
          await writer.write(md)
          const staged = await writer.finalize()
          return await publication.publishStaged({
            opId: operationId,
            clientRequestId: input.clientRequestId,
            staged,
            meta: {
              ...(input.group ? { group: input.group } : {}),
              filename: `${title}.md`,
              format: 'md',
              copyUrl: input.copyUrl,
              sourceKind: 'terminal',
              ...(term.truncated ? { truncated: true } : {})
            },
            cfg: frozen,
            signal
          })
        } catch (err) {
          await writer?.abort().catch(() => {})
          if (err instanceof StoreError) return { ok: false, error: storeErrorToLocalized(err, frozen.locale, frozen.policy.directory) }
          return { ok: false, error: t(frozen.locale, 'worker.error.readTerminalFailed', { error: String(err) }) }
        }
      }

      // input.kind === 'chat'
      let writer
      try {
        let hosts = cachedWs?.hosts || []
        let activeHost = cachedWs?.activeHost
        if (!input.environmentId) {
          const snap = await discoverHostSnapshot(orca, signal).catch(() => null)
          if (snap && snap.hosts.length > 0) {
            hosts = snap.hosts
            activeHost = snap.activeHost
          }
        }
        writer = await store.beginStage({ policy: frozen.policy })
        const exported = await resolveAndStreamChatToStage({
          sessionId: input.sessionId,
          title: input.title,
          agent: input.agent,
          limit: input.limit,
          environmentId: input.environmentId,
          hostId: input.hostId,
          hostName: input.hostName,
          paneKey: input.paneKey,
          hosts,
          activeHost,
          locale: frozen.locale,
          store,
          writer,
          signal,
          runtime: runtimeOverrides,
          pairedNegativeCache,
          pairedNegativeCacheMs: NEGATIVE_CACHE_MS
        })
        const staged = await writer.finalize()
        const matchedChat = cachedWs?.chats.find(
          (c) => c.sessionId === input.sessionId && (c.environmentId || 'local') === (input.environmentId || 'local')
        )
        const isBot = input.isBot ?? matchedChat?.isBot
        const botName = input.botName || matchedChat?.botName
        return await publication.publishStaged({
          opId: operationId,
          clientRequestId: input.clientRequestId,
          staged,
          meta: {
            ...(input.group ? { group: input.group } : {}),
            filename: exported.suggestedFilename,
            format: 'md',
            copyUrl: input.copyUrl,
            sourceKind: 'chat',
            chatMeta: {
              title: exported.title,
              agent: exported.agent,
              sessionId: exported.sessionId,
              messageCount: exported.messageCount,
              ...(exported.hostName ? { hostName: exported.hostName } : {}),
              ...(isBot ? { isBot: true } : {}),
              ...(botName ? { botName } : {})
            }
          },
          cfg: frozen,
          signal
        })
      } catch (err) {
        await writer?.abort().catch(() => {})
        if ((err as NodeJS.ErrnoException)?.code === 'TRANSCRIPT_LINE_TOO_LONG' || (err as Error)?.message === 'TRANSCRIPT_LINE_TOO_LONG') {
          return { ok: false, error: t(frozen.locale, 'worker.error.lineTooLong') }
        }
        if (err instanceof StoreError) return { ok: false, error: storeErrorToLocalized(err, frozen.locale, frozen.policy.directory) }
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    })
  }

  // ---------- Thin Control-Plane RPC Handlers ----------

  orca.panels.handle('share.summary', async (input) => {
    if (closing) throw new Error(t(cachedPublicConfig.locale, 'worker.error.shuttingDown'))
    await ensureInit()
    if (input?.forceRefresh) {
      sshNegativeCache.clear()
      pairedNegativeCache.clear()
    }
    const nextLocale = typeof input?.locale === 'string' ? input.locale.trim() : ''
    if (nextLocale && nextLocale !== hostLocale) {
      hostLocale = nextLocale
      void orca.storage.set(STORAGE_HOST_LOCALE, nextLocale).catch(() => {})
    }
    const cfg = await readConfigMonotonic()
    if (input?.forceRefresh || !cachedWs) {
      cachedWs = await getWorkspaceContextInfo(orca, workerAbort.signal)
      sourceRev += 1
    }
    const summary = await buildSummary(cfg, cachedWs)
    await syncStatusBar(cfg)
    return summary
  })

  orca.panels.handle('share.list', async (input) => {
    if (closing) throw new Error(t(cachedPublicConfig.locale, 'worker.error.shuttingDown'))
    await ensureInit()
    const cfg = await readConfigMonotonic()
    const snap = store.getSnapshot()
    const localIps = getLocalIps()
    const { host } = resolveLanHostSelection({ advertisedHost: cfg.advertisedHost, localIps })
    const port = lanServer.isRunning() && lanServer.getPort() > 0 ? lanServer.getPort() : cfg.port
    const base = port > 0 ? `http://${formatUrlHost(host)}:${port}` : ''
    const q = (input?.query || '').trim().toLowerCase()
    const filtered = q
      ? snap.items.filter(
          (it) =>
            it.filename.toLowerCase().includes(q) ||
            it.group.toLowerCase().includes(q) ||
            (it.chatMeta?.title || '').toLowerCase().includes(q) ||
            (it.chatMeta?.hostName || '').toLowerCase().includes(q)
        )
      : snap.items
    const projected = filtered.map((it) => projectLanUrl(it, base))
    return paginateRevisionBound({
      allItems: projected,
      workerInstanceId,
      revision: snap.archiveSeq,
      cursor: input?.cursor,
      limit: input?.limit ?? ARCHIVE_MAX_PAGE,
      maxLimit: ARCHIVE_MAX_PAGE,
      query: q
    })
  })

  orca.panels.handle('share.unresolved', async (input) => {
    if (closing) throw new Error(t(cachedPublicConfig.locale, 'worker.error.shuttingDown'))
    await ensureInit()
    const list: UnresolvedPublication[] = publication.listUnresolved()
    return paginateRevisionBound({
      allItems: list,
      workerInstanceId,
      revision: opsRev,
      cursor: input?.cursor,
      limit: input?.limit ?? ARCHIVE_MAX_PAGE,
      maxLimit: ARCHIVE_MAX_PAGE
    })
  })

  orca.panels.handle('source.chats', async (input) => {
    if (closing) throw new Error(t(cachedPublicConfig.locale, 'worker.error.shuttingDown'))
    await ensureInit()
    if (!cachedWs) {
      cachedWs = await getWorkspaceContextInfo(orca, workerAbort.signal)
      sourceRev += 1
    }
    const q = (input?.query || '').trim().toLowerCase()
    const scope = input?.scope || 'all'
    const hostId = input?.hostId || ''
    const filtered = cachedWs.chats.filter((c) => {
      if (!q && scope === 'workspace' && c.isActiveWorkspace !== true) return false
      if (!q && scope === 'bots' && c.isBot !== true) return false
      if (scope === 'host' && hostId && (c.hostId || 'local') !== hostId) return false
      if (!q) return true
      const botHint = c.isBot ? `bot 机器人 ${c.botName || ''}` : ''
      return (
        c.title.toLowerCase().includes(q) ||
        c.agent.toLowerCase().includes(q) ||
        (c.workspace || '').toLowerCase().includes(q) ||
        (c.hostName || '').toLowerCase().includes(q) ||
        botHint.toLowerCase().includes(q)
      )
    })
    return paginateRevisionBound({
      allItems: filtered,
      workerInstanceId,
      revision: sourceRev,
      cursor: input?.cursor,
      limit: input?.limit ?? SOURCE_MAX_PAGE,
      maxLimit: SOURCE_MAX_PAGE,
      query: q,
      scope,
      hostId,
      discoveryCapped: cachedWs.discoveryCapped
    })
  })

  orca.panels.handle('source.files', async (input) => {
    if (closing) throw new Error(t(cachedPublicConfig.locale, 'worker.error.shuttingDown'))
    await ensureInit()
    if (!cachedWs) {
      cachedWs = await getWorkspaceContextInfo(orca, workerAbort.signal)
      sourceRev += 1
    }
    const q = (input?.query || '').trim().toLowerCase()
    const hostId = input?.hostId || ''
    const filtered = cachedWs.recentFiles.filter((f) => {
      if (hostId && (f.hostId || 'local') !== hostId) return false
      if (!q) return true
      const botHint = f.isBot ? `bot 机器人 ${f.botName || ''}` : ''
      return (
        f.name.toLowerCase().includes(q) ||
        f.relPath.toLowerCase().includes(q) ||
        (f.workspace || '').toLowerCase().includes(q) ||
        (f.hostName || '').toLowerCase().includes(q) ||
        botHint.toLowerCase().includes(q)
      )
    })
    return paginateRevisionBound({
      allItems: filtered,
      workerInstanceId,
      revision: sourceRev,
      cursor: input?.cursor,
      limit: input?.limit ?? SOURCE_MAX_PAGE,
      maxLimit: SOURCE_MAX_PAGE,
      query: q,
      hostId,
      discoveryCapped: cachedWs.discoveryCapped
    })
  })

  orca.panels.handle('source.terminals', async (input) => {
    if (closing) throw new Error(t(cachedPublicConfig.locale, 'worker.error.shuttingDown'))
    await ensureInit()
    if (!cachedWs) {
      cachedWs = await getWorkspaceContextInfo(orca, workerAbort.signal)
      sourceRev += 1
    }
    const hostId = input?.hostId || ''
    const filtered = hostId ? cachedWs.terminals.filter((tm) => (tm.hostId || 'local') === hostId) : cachedWs.terminals
    return paginateRevisionBound({
      allItems: filtered,
      workerInstanceId,
      revision: sourceRev,
      cursor: input?.cursor,
      limit: input?.limit ?? SOURCE_MAX_PAGE,
      maxLimit: SOURCE_MAX_PAGE,
      hostId,
      discoveryCapped: cachedWs.discoveryCapped
    })
  })

  orca.panels.handle('share.start', async (input) => runShareStart(input))
  orca.panels.handle('share.status', async ({ operationId }) => publication.getStatus(operationId))
  orca.panels.handle('share.cancel', async ({ operationId }) => publication.cancel(operationId))

  orca.panels.handle('share.resolveIntent', async ({ opId }) => {
    if (closing) return { ok: false, error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown') }
    await ensureInit()
    const cfg = await readConfigMonotonic()
    return publication.resolveIntent(opId, cfg.locale)
  })

  orca.panels.handle('share.upload.begin', async (input, ctx) => {
    if (closing) return { ok: false, error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown') }
    await ensureInit()
    const cfg = await readConfigMonotonic()
    try {
      return await publication.beginUpload(input, ctx?.panel, freezePublishConfig(cfg))
    } catch (err) {
      return { ok: false, error: t(cfg.locale, 'worker.error.storageFailed', { dir: cfg.storageDir || defaultShareDir, error: String(err) }) }
    }
  })

  orca.panels.handle('share.upload.chunk', async (input, ctx) => {
    if (closing) return { ok: false, error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown') }
    const locale = cachedPublicConfig.locale
    const directory = store.getSnapshot().directory
    try {
      return await publication.appendChunk(input, ctx?.panel, { locale, policy: { directory } })
    } catch (err) {
      return { ok: false, error: t(locale, 'worker.error.storageFailed', { dir: directory, error: String(err) }) }
    }
  })

  orca.panels.handle('share.upload.commit', async (input, ctx) => {
    if (closing) {
      return {
        operationId: `err-${crypto.randomBytes(4).toString('hex')}`,
        workerInstanceId,
        phase: 'failed',
        error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown')
      }
    }
    await ensureInit()
    const cfg = await readConfigMonotonic()
    return publication.commitUpload(input, ctx?.panel, freezePublishConfig(cfg))
  })

  orca.panels.handle('share.upload.abort', async (input, ctx) => {
    return publication.abortUpload(input.uploadId, ctx?.panel)
  })

  orca.panels.handle('share.copy', async ({ text }) => {
    if (closing) return { ok: false, error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown') }
    const cfg = await readConfigMonotonic()
    const res = await writeSystemClipboardAsync(text, cfg.locale, { signal: workerAbort.signal, runtime: runtimeOverrides })
    if (res.ok) {
      void orca.host.call('notifications.show', { title: t(cfg.locale, 'worker.notify.copiedTitle'), body: text }).catch(() => {})
    }
    return res
  })

  orca.panels.handle('share.remove', async ({ id }) => {
    if (closing) return { ok: false, error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown') }
    await ensureInit()
    const cfg = await readConfigMonotonic()
    try {
      await store.remove(id, buildStoragePolicy(cfg))
      await syncStatusBar(cfg)
      return { ok: true }
    } catch (err) {
      if (err instanceof StoreError) return { ok: false, error: storeErrorToLocalized(err, cfg.locale, store.getSnapshot().directory) }
      return { ok: false, error: String(err) }
    }
  })

  orca.panels.handle('share.setToken', async ({ token }) => {
    if (closing) return { ok: false, error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown') }
    const clean = (token || '').trim()
    if (clean) await orca.secrets.set(SECRET_TOKEN, clean)
    else await orca.secrets.delete(SECRET_TOKEN)
    configRev += 1
    emitUpdated('config')
    return { ok: true }
  })

  orca.panels.handle('share.setHost', async ({ host }) => {
    if (closing) return { ok: false, error: t(cachedPublicConfig.locale, 'worker.error.shuttingDown') }
    const cfg = await readConfigMonotonic()
    const raw = String(host || '').trim()
    const cleanHost = raw ? sanitizeAdvertisedHost(raw) : ''
    if (raw && !cleanHost) return { ok: false, error: t(cfg.locale, 'worker.error.invalidHost') }
    try {
      await orca.settings.set('advertisedHost', cleanHost)
    } catch (err) {
      return { ok: false, error: String(err) }
    }
    const localIps = getLocalIps()
    const { host: selectedHost } = resolveLanHostSelection({ advertisedHost: cleanHost, localIps })
    const desiredBind = resolveLanBindAddress({ bindSelectedIp: cfg.bindSelectedIp, advertisedHost: cleanHost, localIps })
    if (cfg.mode === 'builtin-lan' && lanServer.isRunning() && desiredBind !== lanServer.getBindHost()) {
      try {
        await lanServer.ensure(cfg.port, desiredBind)
      } catch (err) {
        configRev += 1
        emitUpdated('config')
        return { ok: false, error: t(cfg.locale, 'worker.error.lanStartFailed', { port: cfg.port, error: String(err) }) }
      }
    }
    const port = lanServer.isRunning() && lanServer.getPort() > 0 ? lanServer.getPort() : cfg.port
    const serverUrl = `http://${formatUrlHost(selectedHost)}:${port}`
    configRev += 1
    emitUpdated('config')
    await syncStatusBar({ ...cfg, advertisedHost: cleanHost })
    return { ok: true, serverUrl }
  })

  orca.commands.register(`${PLUGIN_ID}.openPanel`, async () => {
    const cfg = await readConfigMonotonic()
    void (async () => {
      try {
        const pluginKey = await resolvePluginKey()
        const cleanEnv = buildCleanOrcaEnv()
        const spec = buildCliSpawnSpec(findOrcaCli(), ['plugin', 'open', pluginKey, '--panel', PLUGIN_ID, '--json'], process.platform, cleanEnv)
        const child = spawn(spec.command, spec.args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: os.tmpdir(),
          windowsHide: true,
          ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          env: cleanEnv
        })
        child.on('close', (code) => {
          if (code !== 0) cachedPluginKey = ''
          emitUpdated('sources')
        })
        child.on('error', () => {
          cachedPluginKey = ''
        })
      } catch {
        cachedPluginKey = ''
      }
    })()
    return t(cfg.locale, 'worker.cmd.openingPanel')
  })

  orca.commands.register(`${PLUGIN_ID}.shareClipboard`, async () => {
    await runShareStart({ kind: 'clipboard', clientRequestId: `cmd-clip-${crypto.randomUUID()}`, format: 'md', copyUrl: true })
  })

  orca.settings.onDidChange(() => {
    if (closing) return
    void (async () => {
      try {
        await ensureInit()
        const cfg = await readConfigMonotonic()
        let policy: StoragePolicy | null = null
        try {
          policy = buildStoragePolicy(cfg, { strict: true })
        } catch (dirErr) {
          const msg = t(cfg.locale, 'worker.error.storageFailed', { dir: cfg.storageDir || defaultShareDir, error: String(dirErr) })
          orca.log(`Invalid storageDir ignored: ${String(dirErr)}`)
          void orca.host.call('notifications.show', { title: t(cfg.locale, 'panel.storageErrorTitle'), body: msg }).catch(() => {})
        }

        if (policy) {
          const targetDir = path.resolve(policy.directory)
          const currentDir = path.resolve(store.getSnapshot().directory)
          desiredStorageDir = targetDir

          if (targetDir === currentDir) {
            if (activeMigrationOpId) {
              publication.cancel(activeMigrationOpId)
              activeMigrationOpId = null
              activeMigrationTarget = null
            }
            await store.applyPolicy(policy).catch(() => {})
          } else if (activeMigrationTarget !== targetDir) {
            if (activeMigrationOpId) {
              publication.cancel(activeMigrationOpId)
            }
            activeMigrationTarget = targetDir
            const migPolicy = policy
            const started = await publication.startDetached(
              `migrate:${crypto.randomUUID()}`,
              cfg.locale,
              async ({ operationId, signal, setPhase }): Promise<ShareResult> => {
                activeMigrationOpId = operationId
                try {
                  if (desiredStorageDir !== targetDir) {
                    return { ok: false, error: t(cfg.locale, 'worker.error.cancelled') }
                  }
                  await store.migrate(migPolicy, {
                    signal,
                    onPhase: (ph) => setPhase(ph)
                  })
                  await syncStatusBar(cfg)
                  return { ok: true }
                } catch (err) {
                  const errMsg =
                    err instanceof StoreError
                      ? storeErrorToLocalized(err, cfg.locale, migPolicy.directory)
                      : String(err)
                  if (!signal.aborted && desiredStorageDir === targetDir) {
                    orca.log(`Storage migration failed (${targetDir}): ${errMsg}`)
                    void orca.host.call('notifications.show', { title: t(cfg.locale, 'panel.storageErrorTitle'), body: errMsg }).catch(() => {})
                  }
                  return { ok: false, error: errMsg }
                } finally {
                  if (activeMigrationTarget === targetDir) activeMigrationTarget = null
                  if (activeMigrationOpId === operationId) activeMigrationOpId = null
                }
              },
              { initialPhase: 'draining', inlineWaitMs: 0 }
            )
            if (started.phase === 'failed' || started.phase === 'cancelled') {
              if (activeMigrationTarget === targetDir) activeMigrationTarget = null
            }
          }
        }

        if (cfg.mode !== 'builtin-lan') {
          await lanServer.stop()
        } else {
          const desiredBind = resolveLanBindAddress({
            bindSelectedIp: cfg.bindSelectedIp,
            advertisedHost: cfg.advertisedHost,
            localIps: getLocalIps()
          })
          const shouldRun = lanServer.isRunning() || store.getSnapshot().items.some((x) => x.mode === 'builtin-lan')
          if (shouldRun && (!lanServer.isRunning() || lanServer.getBindHost() !== desiredBind || (cfg.port !== 0 && cfg.port !== lanServer.getPort()))) {
            await lanServer.ensure(cfg.port, desiredBind).catch(() => {})
          }
        }
        await syncStatusBar(cfg)
      } catch (err) {
        orca.log(`Settings change sync failed: ${String(err)}`)
      }
    })()
  })

  // Register cooperative 2-second global shutdown handler
  activeCleanup = async () => {
    closing = true
    if (eventTimer) {
      clearTimeout(eventTimer)
      eventTimer = null
    }
    clearInterval(cleanupTimer)
    store.beginShutdown()
    publication.beginShutdown()
    lanServer.beginShutdown()
    workerAbort.abort()
    await Promise.allSettled([lanServer.stop(), publication.cleanupUploadsOnShutdown()])
    await store.waitForMutations(runtimeOverrides?.shutdownTimeoutMs ?? SHUTDOWN_COOPERATIVE_MS)
    await store.close()
    sshNegativeCache.clear()
    pairedNegativeCache.clear()
  }
}

export async function deactivate(): Promise<void> {
  const fn = activeCleanup
  activeCleanup = null
  if (fn) await fn()
}
