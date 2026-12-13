import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn, spawnSync } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import { resolveLocale, t, type LanguageSetting, type UiLocale } from './i18n'
import type {
  ChatSessionItem,
  ChatTurn,
  LiveTerminalItem,
  RecentFileItem,
  ShareFormat,
  ShareMode,
  ShareRecord,
  ShareResult,
  ShareState,
  ShareStateInput
} from './protocol'
import { renderChatPage, renderIndexPage, renderSharePage } from './renderer'

interface StoredShare extends ShareRecord {
  content?: string
  turns?: ChatTurn[]
}

interface WorkerConfig {
  mode: ShareMode
  language: LanguageSetting
  locale: UiLocale
  folderGranularity: 'day' | 'hour'
  allowDirectoryBrowse: boolean
  port: number
  advertisedHost: string
  putUrlTemplate: string
  viewUrlTemplate: string
  token: string
}

const PLUGIN_ID = 'intranet-share'
const STORAGE_ITEMS = 'shares.v1'
const STORAGE_HOST_LOCALE = 'ui.locale'
const SECRET_TOKEN = 'authToken'
const MAX_ITEMS = 100
const MAX_FILE_MB = 10
const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.orca', '.next', '.venv', '__pycache__', 'target'])

let activeServer: http.Server | null = null
let activePort = 0

function contentSha256(content: string): string {
  const normalized = String(content || '').replace(/\r\n/g, '\n').trim()
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex')
}

function formatTimeFolder(granularity: 'day' | 'hour'): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  return granularity === 'hour' ? `${day}-${p(d.getHours())}` : day
}

function detectLanIp(): string {
  const nets = os.networkInterfaces()
  const candidates: string[] = []
  for (const [name, list] of Object.entries(nets)) {
    if (!list) continue
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue
      if (info.address.startsWith('169.254.')) continue
      const isPrivate =
        info.address.startsWith('192.168.') ||
        info.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(info.address)
      if (isPrivate && !/^(docker|br-|veth|utun|tun|zt|tailscale)/i.test(name)) {
        return info.address
      }
      candidates.push(info.address)
    }
  }
  return candidates[0] || '127.0.0.1'
}

function readSystemClipboard(locale: UiLocale): { ok: boolean; text: string; error?: string } {
  // On Linux, try primary selection first (mouse-highlighted text) then clipboard
  const cmds: Array<[string, string[]]> =
    process.platform === 'darwin'
      ? [['pbpaste', []]]
      : process.platform === 'win32'
        ? [['powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw']]]
        : [
            ['wl-paste', ['-n', '--primary']],
            ['xclip', ['-selection', 'primary', '-o']],
            ['wl-paste', ['-n']],
            ['xclip', ['-selection', 'clipboard', '-o']],
            ['xsel', ['--clipboard', '--output']]
          ]
  let sawEmptySuccess = false
  for (const [cmd, args] of cmds) {
    const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000 })
    if (!res.error && res.status === 0) {
      const stdout = res.stdout || ''
      if (stdout.trim()) return { ok: true, text: stdout }
      sawEmptySuccess = true
    }
  }
  if (sawEmptySuccess) return { ok: true, text: '' }
  return { ok: false, text: '', error: t(locale, 'worker.error.clipboardRead') }
}

function writeSystemClipboard(text: string, locale: UiLocale): { ok: boolean; error?: string } {
  const cmds: Array<[string, string[]]> =
    process.platform === 'darwin'
      ? [['pbcopy', []]]
      : process.platform === 'win32'
        ? [['clip', []]]
        : [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard', '-i']],
            ['xsel', ['--clipboard', '--input']]
          ]
  for (const [cmd, args] of cmds) {
    const res = spawnSync(cmd, args, { input: text, encoding: 'utf8', timeout: 3000 })
    if (!res.error && res.status === 0) {
      return { ok: true }
    }
  }
  return { ok: false, error: t(locale, 'worker.error.clipboardWrite') }
}

export function safeSegment(raw: string, fallback: string): string {
  const cleaned = (raw || '')
    .trim()
    .replace(/[^A-Za-z0-9\u4e00-\u9fff._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  return cleaned.slice(0, 80) || fallback
}

function buildFilename(filename: string | undefined, format: ShareFormat, id: string): string {
  const ext = format === 'html' ? '.html' : format === 'txt' ? '.txt' : '.md'
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const hms = `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  const suffix = id.slice(0, 6)
  if (filename && filename.trim()) {
    const clean = safeSegment(filename, `share-${hms}`)
    const m = clean.match(/^(.*?)(\.(?:md|markdown|html|htm|txt))$/i)
    const stem = m ? m[1].replace(/[.-]+$/, '') : clean
    const finalExt = m ? m[2] : ext
    return `${stem || `share-${hms}`}-${suffix}${finalExt}`
  }
  return `${hms}-${suffix}${ext}`
}

function detectFormatFromPath(filePath: string): ShareFormat {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html'
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md'
  return 'txt'
}

function fillTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl
    .replace(/\{group\}/g, encodeURIComponent(vars.group))
    .replace(/\{filename\}/g, encodeURIComponent(vars.filename))
    .replace(/\{id\}/g, encodeURIComponent(vars.id))
}

function contentTypeForFormat(format: ShareFormat): string {
  if (format === 'html') return 'text/html; charset=utf-8'
  if (format === 'md') return 'text/markdown; charset=utf-8'
  return 'text/plain; charset=utf-8'
}

function decodeUriSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function wrapInMarkdownFence(text: string, lang: string): string {
  const runs = text.match(/`+/g)
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0
  const fence = '`'.repeat(Math.max(3, maxRun + 1))
  return `${fence}${lang}\n${text}\n${fence}`
}

async function loadConfig(orca: OrcaWorkerApi, hostLocale: string): Promise<WorkerConfig> {
  const raw = (await orca.settings.get()) || {}
  const mode: ShareMode = raw.mode === 'http-put' ? 'http-put' : 'builtin-lan'
  const language: LanguageSetting = raw.language === 'zh' || raw.language === 'en' ? raw.language : 'auto'
  const locale = resolveLocale(language, hostLocale)
  const folderGranularity: 'day' | 'hour' = raw.folderGranularity === 'hour' ? 'hour' : 'day'
  const allowDirectoryBrowse = raw.allowDirectoryBrowse === true
  const portNum =
    typeof raw.port === 'number' && Number.isFinite(raw.port)
      ? Math.max(0, Math.min(65535, Math.floor(raw.port)))
      : 17890
  const advertisedHost = typeof raw.advertisedHost === 'string' ? raw.advertisedHost.trim() : ''
  const putUrlTemplate = typeof raw.putUrlTemplate === 'string' ? raw.putUrlTemplate.trim() : ''
  const viewUrlTemplate = typeof raw.viewUrlTemplate === 'string' ? raw.viewUrlTemplate.trim() : ''
  const token = (await orca.secrets.get(SECRET_TOKEN)) || ''
  return {
    mode,
    language,
    locale,
    folderGranularity,
    allowDirectoryBrowse,
    port: portNum,
    advertisedHost,
    putUrlTemplate,
    viewUrlTemplate,
    token
  }
}

async function loadStoredItems(orca: OrcaWorkerApi): Promise<StoredShare[]> {
  const val = await orca.storage.get(STORAGE_ITEMS)
  return Array.isArray(val) ? (val as unknown as StoredShare[]) : []
}

async function saveStoredItems(orca: OrcaWorkerApi, items: StoredShare[]): Promise<void> {
  await orca.storage.set(
    STORAGE_ITEMS,
    items.slice(0, MAX_ITEMS) as unknown as Parameters<OrcaWorkerApi['storage']['set']>[1]
  )
}

function stripContent(items: StoredShare[]): ShareRecord[] {
  return items.map(({ content: _c, turns: _t, ...rest }) => rest)
}

async function scanRecentFiles(rootDir: string, limit = 10): Promise<RecentFileItem[]> {
  const found: RecentFileItem[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 4 || found.length > 200) return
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
            updatedAt: st.mtimeMs
          })
        } catch {
          // Ignore unreadable files
        }
      }
    }
  }
  await walk(rootDir, 0)
  found.sort((a, b) => b.updatedAt - a.updatedAt)
  return found.slice(0, limit)
}

export function findOrcaCli(): string {
  const binName = process.platform === 'win32' ? 'orca.exe' : 'orca'
  const candidates: string[] = []
  if (process.env.ORCA_CLI_COMMAND) candidates.push(process.env.ORCA_CLI_COMMAND)
  if (process.env.ORCA_CLI_PATH) candidates.push(process.env.ORCA_CLI_PATH)
  if (process.env.ORCA_CLI_BIN_DIR) candidates.push(path.join(process.env.ORCA_CLI_BIN_DIR, binName))
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resources) candidates.push(path.join(resources, 'bin', binName))
  const appMatch = /^(.*?\.app)\//.exec(process.execPath)
  if (appMatch) candidates.push(path.join(appMatch[1], 'Contents', 'Resources', 'bin', 'orca'))
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  }
  if (process.platform !== 'win32') {
    candidates.push('/usr/local/bin/orca')
  }
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return 'orca'
}

function runOrcaJsonAsync(args: string[], timeout = 5000): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    execFile(
      findOrcaCli(),
      [...args, '--json'],
      { encoding: 'utf8', timeout, maxBuffer: 20 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null)
          return
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>
          resolve(parsed?.ok ? parsed : null)
        } catch {
          resolve(null)
        }
      }
    )
  })
}

export function pickInstalledPluginKey(
  plugins: Array<{ pluginKey?: unknown; isDev?: unknown; status?: unknown }>,
  pluginId = PLUGIN_ID
): string | undefined {
  const mine = plugins.filter(
    (p): p is { pluginKey: string; isDev?: boolean; status?: string } =>
      typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(`.${pluginId}`)
  )
  return (
    mine.find((p) => p.isDev === true && p.status !== 'disabled') ??
    mine.find((p) => p.isDev === true) ??
    mine.find((p) => p.status !== 'disabled') ??
    mine[0]
  )?.pluginKey
}

async function listWorkspaceChats(workspacePath?: string): Promise<ChatSessionItem[]> {
  // Always call `orca agent list` WITHOUT `--worktree active` because the plugin worker's cwd is not the user's workspace
  const parsed = await runOrcaJsonAsync(['agent', 'list'])
  const rawAgents = (parsed?.result as { agents?: Array<Record<string, unknown>> } | undefined)?.agents
  if (!Array.isArray(rawAgents)) return []
  const normWs = (workspacePath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const sorted = rawAgents
    .filter((a) => typeof a.orcaSessionId === 'string' && a.orcaSessionId.trim().length > 0)
    .map((a) => {
      const wt = String(a.worktreeId || '').replace(/\\/g, '/').toLowerCase()
      const matchesWs = Boolean(normWs && wt.includes(normWs))
      return {
        sessionId: String(a.orcaSessionId),
        ...(typeof a.paneKey === 'string' ? { paneKey: a.paneKey } : {}),
        workspace: String(a.workspace || ''),
        title: String(a.title || a.agent || a.orcaSessionId).slice(0, 80),
        agent: String(a.agent || 'agent'),
        kind: String(a.kind || 'chat'),
        state: String(a.state || 'done'),
        updatedAt: typeof a.updatedAt === 'number' ? a.updatedAt : Date.now(),
        _match: matchesWs ? 1 : 0
      }
    })
    .sort((a, b) => b._match - a._match || b.updatedAt - a.updatedAt)

  const seen = new Set<string>()
  const deduped: ChatSessionItem[] = []
  for (const { _match: _m, ...rest } of sorted) {
    if (seen.has(rest.sessionId)) continue
    seen.add(rest.sessionId)
    deduped.push(rest)
    if (deduped.length >= 20) break
  }
  return deduped
}

function getOrcaAppDataDirs(): string[] {
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'orca')]
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    return [path.join(appData, 'orca')]
  }
  return [path.join(home, '.config', 'orca'), path.join(home, '.local', 'share', 'orca')]
}

export function cleanUserRequestContent(raw: string): string {
  const text = String(raw || '')
  const matches = Array.from(text.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g))
    .map((m) => m[1].trim())
    .filter(Boolean)
  if (matches.length > 0) return matches.join('\n\n')
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim()
}

export function parseAgyTranscriptJsonl(jsonlText: string): ChatTurn[] {
  const turns: ChatTurn[] = []
  for (const line of String(jsonlText || '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    const type = obj.type
    if (type === 'USER_INPUT' && typeof obj.content === 'string') {
      const cleaned = cleanUserRequestContent(obj.content)
      if (cleaned) turns.push({ role: 'user', text: cleaned })
    } else if (type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
      turns.push({ role: 'assistant', text: obj.content.trim() })
    }
  }
  return turns
}

async function tryReadFullAgyTranscript(paneKey?: string): Promise<ChatTurn[] | null> {
  if (!paneKey || !paneKey.includes(':')) return null
  const suffix = paneKey.split(':').pop()?.replace(/-/g, '').trim()
  if (!suffix || !/^[a-f0-9]{16,64}$/i.test(suffix)) return null

  for (const base of getOrcaAppDataDirs()) {
    const brainDir = path.join(base, 'agy-sessions', suffix, 'brain')
    if (!existsSync(brainDir)) continue
    let subdirs: string[]
    try {
      subdirs = await fs.readdir(brainDir)
    } catch {
      continue
    }
    const candidates: Array<{ file: string; mtime: number }> = []
    for (const sub of subdirs) {
      if (sub.startsWith('.')) continue
      const logsDir = path.join(brainDir, sub, '.system_generated', 'logs')
      for (const fname of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const fpath = path.join(logsDir, fname)
        if (existsSync(fpath)) {
          try {
            const st = await fs.stat(fpath)
            candidates.push({ file: fpath, mtime: st.mtimeMs + (fname === 'transcript_full.jsonl' ? 1000 : 0) })
          } catch {
            // Ignore
          }
          break
        }
      }
    }
    if (!candidates.length) continue
    candidates.sort((a, b) => b.mtime - a.mtime)
    try {
      const raw = await fs.readFile(candidates[0].file, 'utf8')
      const turns = parseAgyTranscriptJsonl(raw)
      if (turns.length > 0) return turns
    } catch {
      // Fall through to orca agent read
    }
  }
  return null
}

function collapseWs(s: string): string {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

export async function tryReadTerminalAgyCliTranscript(opts: {
  lastAssistantMessage?: string
  title?: string
  extraBrainDirs?: string[]
}): Promise<ChatTurn[] | null> {
  const anchor = collapseWs(opts.lastAssistantMessage || '').slice(0, 60)
  const titleAnchor = collapseWs(opts.title || '').slice(0, 40)
  if (!anchor && !titleAnchor) return null

  const home = os.homedir()
  const brainDirs = opts.extraBrainDirs || [
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.gemini', 'antigravity', 'brain')
  ]

  const candidates: Array<{ file: string; mtime: number }> = []
  for (const brainDir of brainDirs) {
    if (!existsSync(brainDir)) continue
    let subdirs: string[]
    try {
      subdirs = await fs.readdir(brainDir)
    } catch {
      continue
    }
    for (const sub of subdirs) {
      if (sub.startsWith('.')) continue
      const logsDir = path.join(brainDir, sub, '.system_generated', 'logs')
      for (const fname of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const fpath = path.join(logsDir, fname)
        if (existsSync(fpath)) {
          try {
            const st = await fs.stat(fpath)
            candidates.push({ file: fpath, mtime: st.mtimeMs })
          } catch {
            // Ignore
          }
          break
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime)

  for (const cand of candidates.slice(0, 30)) {
    try {
      const raw = await fs.readFile(cand.file, 'utf8')
      const turns = parseAgyTranscriptJsonl(raw)
      if (!turns.length) continue
      if (anchor.length >= 12) {
        if (turns.some((turn) => turn.role === 'assistant' && collapseWs(turn.text).includes(anchor))) {
          return turns
        }
      } else if (titleAnchor.length >= 4) {
        if (turns.some((turn) => collapseWs(turn.text).includes(titleAnchor))) {
          return turns
        }
      }
    } catch {
      // Try next candidate
    }
  }
  return null
}

export function normalizeSessionId(raw: string): string {
  const cleaned = (raw || '')
    .trim()
    .replace(/^orca_session_id:/i, '')
    .replace(/^structured-agent-session-/i, '')
    .split(':')[0]
    .trim()
  if (!cleaned || cleaned.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(cleaned)) {
    return ''
  }
  return cleaned
}

export function extractConversationTurns(entries: Array<Record<string, unknown>>): ChatTurn[] {
  return entries
    .filter((e) => e.kind === 'message' && typeof e.text === 'string' && String(e.text).trim())
    .map((m) => ({
      role: String(m.role || '').toLowerCase() === 'user' ? 'user' : 'assistant',
      text: String(m.text).trim()
    }))
}

export function formatConversationTurnsMarkdown(opts: {
  title: string
  agent: string
  sessionId: string
  turns: ChatTurn[]
  locale?: UiLocale
}): string {
  const locale: UiLocale = opts.locale ?? 'en'
  const header = [
    `# ${t(locale, 'worker.md.chatTitle', { title: opts.title })}`,
    '',
    `> ${t(locale, 'worker.md.chatMeta', { agent: opts.agent, sessionId: opts.sessionId, count: opts.turns.length })}`,
    '',
    '---',
    ''
  ]
  if (!opts.turns.length) {
    header.push(t(locale, 'worker.md.noMessages'), '')
    return header.join('\n')
  }
  const blocks = opts.turns.map((m) => {
    const label = m.role === 'user' ? '### 👤 User' : '### 🤖 Assistant'
    return `${label}\n\n${m.text}\n`
  })
  return header.join('\n') + blocks.join('\n---\n\n')
}

export function formatConversationMarkdown(opts: {
  title: string
  agent: string
  sessionId: string
  entries: Array<Record<string, unknown>>
  locale?: UiLocale
}): string {
  return formatConversationTurnsMarkdown({
    title: opts.title,
    agent: opts.agent,
    sessionId: opts.sessionId,
    turns: extractConversationTurns(opts.entries),
    locale: opts.locale
  })
}

async function getWorkspaceContextInfo(orca: OrcaWorkerApi): Promise<{
  workspaceName: string
  workspacePath: string
  chats: ChatSessionItem[]
  recentFiles: RecentFileItem[]
  terminals: LiveTerminalItem[]
}> {
  try {
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx) return { workspaceName: '', workspacePath: '', chats: [], recentFiles: [], terminals: [] }
    const terminals: LiveTerminalItem[] = (ctx.terminals || []).map((term) => ({
      id: term.id,
      title: term.title || term.id
    }))
    let workspacePath = ''
    if (ctx.workspaceId) {
      try {
        const listed = await orca.host.call('workspace.list')
        const found = listed.workspaces.find((w) => w.id === ctx.workspaceId)
        if (found?.path) workspacePath = found.path
      } catch {
        // Ignore if workspace.list unavailable
      }
    }
    const [recentFiles, chats] = await Promise.all([
      workspacePath ? scanRecentFiles(workspacePath, 10) : Promise.resolve([]),
      ctx.workspaceId || workspacePath ? listWorkspaceChats(workspacePath) : Promise.resolve([])
    ])
    return { workspaceName: ctx.displayName || '', workspacePath, chats, recentFiles, terminals }
  } catch {
    return { workspaceName: '', workspacePath: '', chats: [], recentFiles: [], terminals: [] }
  }
}

async function stopLanServer(): Promise<void> {
  if (!activeServer) return
  const srv = activeServer
  activeServer = null
  activePort = 0
  // Close keep-alive browser sockets immediately so worker shutdown finishes well under 2s
  if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections()
  await new Promise<void>((resolve) => srv.close(() => resolve()))
}

export default function activate(orca: OrcaWorkerApi): void {
  let hostLocale = ''
  let cachedPluginKey = ''

  async function readConfig(): Promise<WorkerConfig> {
    return loadConfig(orca, hostLocale)
  }

  async function resolvePluginKey(): Promise<string> {
    if (cachedPluginKey) return cachedPluginKey
    const parsed = await runOrcaJsonAsync(['plugin', 'list'])
    const rawPlugins = (
      parsed?.result as { plugins?: Array<{ pluginKey?: unknown; isDev?: unknown; status?: unknown }> } | undefined
    )?.plugins
    if (Array.isArray(rawPlugins)) {
      const found = pickInstalledPluginKey(rawPlugins, PLUGIN_ID)
      if (found) {
        cachedPluginKey = found
        return found
      }
    }
    return `local.${PLUGIN_ID}`
  }

  async function ensureLanServer(desiredPort: number): Promise<number> {
    if (activeServer && (desiredPort === 0 || activePort === desiredPort)) {
      return activePort
    }
    await stopLanServer()

    const srv = http.createServer((req, res) => {
      void (async () => {
        try {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' })
            res.end('Method Not Allowed')
            return
          }

          let pathname: string
          try {
            pathname = new URL(req.url || '/', 'http://localhost').pathname
          } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end('Bad Request')
            return
          }

          const cfg = await readConfig()
          const items = await loadStoredItems(orca)
          const sendBody = (body: string) => {
            if (req.method === 'HEAD') res.end()
            else res.end(body)
          }

          if (pathname === '/' || pathname === '') {
            if (!cfg.allowDirectoryBrowse) {
              res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
              sendBody('403 Forbidden: Directory browsing is disabled. Please use an exact shared link.')
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
            sendBody(renderIndexPage(items, undefined, cfg.locale))
            return
          }

          // Date directory page: /d/<group>/ (disabled by default for privacy)
          const dirMatch = pathname.match(/^\/d\/([^/]+)\/?$/)
          if (dirMatch) {
            if (!cfg.allowDirectoryBrowse) {
              res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
              sendBody('403 Forbidden: Directory browsing is disabled. Please use an exact shared link.')
              return
            }
            const grp = decodeUriSegment(dirMatch[1])
            if (grp === null) {
              res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
              sendBody('Bad Request')
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
            sendBody(renderIndexPage(items, grp, cfg.locale))
            return
          }

          // Match both /s/<group>/<filename> and legacy /s/<id>
          let kind = ''
          let item: StoredShare | undefined
          const pathMatch = pathname.match(/^\/(s|raw|download)\/([^/]+)\/([^/]+)$/)
          const idMatch = pathname.match(/^\/(s|raw|download)\/([^/]+)$/)
          if (pathMatch) {
            kind = pathMatch[1]
            const grp = decodeUriSegment(pathMatch[2])
            const fn = decodeUriSegment(pathMatch[3])
            if (grp === null || fn === null) {
              res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
              sendBody('Bad Request')
              return
            }
            item = items.find((x) => x.group === grp && x.filename === fn)
          } else if (idMatch) {
            kind = idMatch[1]
            const id = decodeUriSegment(idMatch[2])
            if (id === null) {
              res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
              sendBody('Bad Request')
              return
            }
            item = items.find((x) => x.id === id)
          }

          if (!kind || !item || typeof item.content !== 'string') {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
            sendBody('Share not found or expired')
            return
          }

          if (kind === 's') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
            if (item.sourceKind === 'chat' && Array.isArray(item.turns)) {
              sendBody(
                renderChatPage({
                  id: item.id,
                  group: item.group,
                  filename: item.filename,
                  title: item.chatMeta?.title || item.filename,
                  agent: item.chatMeta?.agent || 'Assistant',
                  sessionId: item.chatMeta?.sessionId || item.id,
                  turns: item.turns,
                  createdAt: item.createdAt,
                  locale: cfg.locale
                })
              )
            } else if (item.format === 'html') {
              sendBody(item.content)
            } else {
              sendBody(
                renderSharePage({
                  id: item.id,
                  group: item.group,
                  filename: item.filename,
                  format: item.format,
                  content: item.content,
                  createdAt: item.createdAt,
                  locale: cfg.locale
                })
              )
            }
            return
          }

          const headers: Record<string, string> = {
            'Content-Type': contentTypeForFormat(item.format),
            'Cache-Control': 'no-cache'
          }
          if (kind === 'download') {
            headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(item.filename)}`
          }
          res.writeHead(200, headers)
          sendBody(item.content)
        } catch (err) {
          orca.log(`LAN server error: ${String(err)}`)
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          }
          res.end('Internal Server Error')
        }
      })()
    })

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(desiredPort, '0.0.0.0', () => {
        srv.removeListener('error', reject)
        resolve()
      })
    })
    const addr = srv.address()
    activeServer = srv
    activePort = typeof addr === 'object' && addr ? addr.port : desiredPort
    return activePort
  }

  async function buildState(): Promise<ShareState> {
    const cfg = await readConfig()
    const items = await loadStoredItems(orca)
    const ws = await getWorkspaceContextInfo(orca)
    const host = cfg.advertisedHost || detectLanIp()
    const serverUrl = activeServer ? `http://${host}:${activePort}` : `http://${host}:${cfg.port}`
    return {
      mode: cfg.mode,
      language: cfg.language,
      locale: cfg.locale,
      hasAuthToken: Boolean(cfg.token),
      serverRunning: Boolean(activeServer),
      serverUrl,
      allowDirectoryBrowse: cfg.allowDirectoryBrowse,
      defaultFolder: formatTimeFolder(cfg.folderGranularity),
      workspaceName: ws.workspaceName,
      chats: ws.chats,
      recentFiles: ws.recentFiles,
      terminals: ws.terminals,
      items: stripContent(items)
    }
  }

  async function syncStatusBar(st: ShareState): Promise<void> {
    const count = st.items.length
    const text =
      count > 0
        ? t(st.locale, 'worker.statusBar.labelCount', { count })
        : t(st.locale, 'worker.statusBar.label')
    const tone = st.serverRunning || st.mode === 'http-put' ? 'success' : 'neutral'
    const tooltip =
      st.mode === 'builtin-lan'
        ? t(st.locale, 'worker.statusBar.tooltipLan', { folder: st.defaultFolder, url: st.serverUrl })
        : t(st.locale, 'worker.statusBar.tooltipPut', { folder: st.defaultFolder })
    try {
      await orca.host.call('statusBar.update', { id: 'quick-share', text, icon: 'link', tone, tooltip })
    } catch {
      // Ignore in environments without status bar support
    }
  }

  async function notifyUpdated(): Promise<ShareState> {
    const st = await buildState()
    orca.panels.post('share.updated', st)
    await syncStatusBar(st)
    return st
  }

  async function publishContent(opts: {
    content: string
    group?: string
    filename?: string
    format?: ShareFormat
    copyUrl?: boolean
    sourceKind?: 'snippet' | 'file' | 'terminal' | 'chat'
    turns?: ChatTurn[]
    chatMeta?: { title: string; agent: string; sessionId: string; messageCount: number }
  }): Promise<ShareResult> {
    const cfg = await readConfig()
    const content = opts.content || ''
    if (!content.trim()) {
      return { ok: false, error: t(cfg.locale, 'worker.error.emptyContent') }
    }

    const format: ShareFormat = opts.format || 'md'
    const hash = contentSha256(content)

    // Deduplicate: if identical content in the same mode & format already exists, reuse its existing URL
    const existingItems = await loadStoredItems(orca)
    const dupIndex = existingItems.findIndex((x) => {
      if (x.mode !== cfg.mode || x.format !== format) return false
      const xHash = x.contentHash || (typeof x.content === 'string' ? contentSha256(x.content) : '')
      return xHash === hash
    })
    if (dupIndex >= 0) {
      let dup = existingItems[dupIndex]
      let stateChanged = false
      if (cfg.mode === 'builtin-lan') {
        const wasRunning = Boolean(activeServer)
        let port: number
        try {
          port = await ensureLanServer(cfg.port)
        } catch (err) {
          return {
            ok: false,
            error: t(cfg.locale, 'worker.error.lanStartFailed', { port: cfg.port, error: String(err) })
          }
        }
        if (!wasRunning) stateChanged = true
        const host = cfg.advertisedHost || detectLanIp()
        const base = `http://${host}:${port}`
        const qg = encodeURIComponent(dup.group)
        const qf = encodeURIComponent(dup.filename)
        const expectedUrl = `${base}/s/${qg}/${qf}`
        if (dup.url !== expectedUrl) {
          dup = {
            ...dup,
            url: expectedUrl,
            rawUrl: `${base}/raw/${qg}/${qf}`,
            downloadUrl: `${base}/download/${qg}/${qf}`
          }
          existingItems[dupIndex] = dup
          await saveStoredItems(orca, existingItems)
          stateChanged = true
        }
        if (stateChanged) await notifyUpdated()
      }
      let copied = false
      if (opts.copyUrl !== false) {
        copied = writeSystemClipboard(dup.url, cfg.locale).ok
      }
      void orca.host
        .call('notifications.show', {
          title: t(cfg.locale, copied ? 'worker.notify.dupCopied' : 'worker.notify.dup'),
          body: dup.url
        })
        .catch(() => {})
      const { content: _c, turns: _t, ...publicDup } = dup
      return { ok: true, item: publicDup, copied, deduplicated: true }
    }

    const defaultFolder = formatTimeFolder(cfg.folderGranularity)
    const group = safeSegment(opts.group || defaultFolder, defaultFolder)
    const id = crypto.randomBytes(4).toString('hex')
    const filename = buildFilename(opts.filename, format, id)
    const createdAt = Date.now()
    const size = Buffer.byteLength(content, 'utf8')

    let record: StoredShare

    if (cfg.mode === 'http-put') {
      if (!cfg.putUrlTemplate) {
        return { ok: false, error: t(cfg.locale, 'worker.error.missingPutUrl') }
      }
      const vars = { group, filename, id }
      const putUrl = fillTemplate(cfg.putUrlTemplate, vars)
      const headers: Record<string, string> = {
        'Content-Type': contentTypeForFormat(format)
      }
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`

      let resp: Response
      try {
        resp = await fetch(putUrl, {
          method: 'PUT',
          headers,
          body: content,
          signal: AbortSignal.timeout(15_000)
        })
      } catch (err) {
        return { ok: false, error: t(cfg.locale, 'worker.error.uploadFailed', { error: String(err) }) }
      }
      if (!resp.ok) {
        const msg = await resp.text().catch(() => resp.statusText)
        return {
          ok: false,
          error: t(cfg.locale, 'worker.error.serverStatus', { status: resp.status, body: msg.slice(0, 160) })
        }
      }

      let url = cfg.viewUrlTemplate ? fillTemplate(cfg.viewUrlTemplate, vars) : putUrl
      let downloadUrl = putUrl
      try {
        const json = (await resp.json()) as Record<string, unknown>
        if (!cfg.viewUrlTemplate && typeof json.view_url === 'string') url = json.view_url
        else if (!cfg.viewUrlTemplate && typeof json.url === 'string') url = json.url
        if (typeof json.download_url === 'string') downloadUrl = json.download_url
      } catch {
        // Non-JSON responses are valid
      }

      record = {
        id,
        group,
        filename,
        format,
        mode: 'http-put',
        url,
        rawUrl: putUrl,
        downloadUrl,
        size,
        createdAt,
        contentHash: hash,
        sourceKind: opts.sourceKind || 'snippet',
        ...(opts.chatMeta ? { chatMeta: opts.chatMeta } : {})
      }
    } else {
      let port: number
      try {
        port = await ensureLanServer(cfg.port)
      } catch (err) {
        return {
          ok: false,
          error: t(cfg.locale, 'worker.error.lanStartFailed', { port: cfg.port, error: String(err) })
        }
      }
      const host = cfg.advertisedHost || detectLanIp()
      const base = `http://${host}:${port}`
      const qg = encodeURIComponent(group)
      const qf = encodeURIComponent(filename)
      record = {
        id,
        group,
        filename,
        format,
        mode: 'builtin-lan',
        url: `${base}/s/${qg}/${qf}`,
        rawUrl: `${base}/raw/${qg}/${qf}`,
        downloadUrl: `${base}/download/${qg}/${qf}`,
        size,
        createdAt,
        contentHash: hash,
        sourceKind: opts.sourceKind || 'snippet',
        ...(opts.chatMeta ? { chatMeta: opts.chatMeta } : {}),
        content,
        ...(opts.turns ? { turns: opts.turns } : {})
      }
    }

    const items = existingItems.filter((x) => !(x.group === record.group && x.filename === record.filename))
    items.unshift(record)
    await saveStoredItems(orca, items)
    await notifyUpdated()

    let copied = false
    if (opts.copyUrl !== false) {
      copied = writeSystemClipboard(record.url, cfg.locale).ok
    }
    void orca.host
      .call('notifications.show', {
        title: t(cfg.locale, copied ? 'worker.notify.sharedCopied' : 'worker.notify.shared', { group }),
        body: record.url
      })
      .catch(() => {})

    const { content: _c, turns: _t, ...publicItem } = record
    return { ok: true, item: publicItem, copied, deduplicated: false }
  }

  async function resolveFilePath(inputPath: string): Promise<string> {
    const trimmed = inputPath.trim()
    if (path.isAbsolute(trimmed)) return trimmed
    const ws = await getWorkspaceContextInfo(orca)
    return ws.workspacePath ? path.resolve(ws.workspacePath, trimmed) : path.resolve(trimmed)
  }

  void (async () => {
    try {
      const savedLocale = await orca.storage.get(STORAGE_HOST_LOCALE)
      if (!hostLocale && typeof savedLocale === 'string' && savedLocale.trim()) {
        hostLocale = savedLocale.trim()
      }
      const cfg = await readConfig()
      const items = await loadStoredItems(orca)
      if (cfg.mode === 'builtin-lan' && items.some((x) => x.mode === 'builtin-lan') && !activeServer) {
        try {
          await ensureLanServer(cfg.port)
        } catch {
          // Ignore if port busy during startup
        }
      }
      await syncStatusBar(await buildState())
    } catch {
      // Ignore startup errors in mock hosts
    }
  })()

  orca.panels.handle('share.state', async (input?: ShareStateInput) => {
    const nextLocale = typeof input?.locale === 'string' ? input.locale.trim() : ''
    const localeChanged = Boolean(nextLocale && nextLocale !== hostLocale)
    if (nextLocale) {
      hostLocale = nextLocale
      if (localeChanged) {
        void orca.storage.set(STORAGE_HOST_LOCALE, nextLocale).catch(() => {})
      }
    }

    const cfg = await readConfig()
    const items = await loadStoredItems(orca)
    let serverStarted = false
    if (cfg.mode === 'builtin-lan' && items.some((x) => x.mode === 'builtin-lan') && !activeServer) {
      try {
        await ensureLanServer(cfg.port)
        serverStarted = true
      } catch {
        // Handled cleanly
      }
    }
    const st = await buildState()
    if (localeChanged || serverStarted) await syncStatusBar(st)
    return st
  })

  orca.panels.handle('share.text', async (input) => publishContent(input))

  orca.panels.handle('share.file', async (input) => {
    const cfg = await readConfig()
    try {
      const resolved = await resolveFilePath(input.filePath)
      const st = await fs.stat(resolved)
      if (st.size > MAX_FILE_BYTES) {
        return { ok: false, error: t(cfg.locale, 'worker.error.fileTooLarge', { maxMb: MAX_FILE_MB }) }
      }
      const content = await fs.readFile(resolved, 'utf8')
      return publishContent({
        content,
        group: input.group,
        filename: path.basename(resolved),
        format: detectFormatFromPath(resolved),
        copyUrl: input.copyUrl,
        sourceKind: 'file'
      })
    } catch (err) {
      return { ok: false, error: t(cfg.locale, 'worker.error.readFileFailed', { error: String(err) }) }
    }
  })

  orca.panels.handle('share.terminal', async (input) => {
    const cfg = await readConfig()
    try {
      const maxLines = Math.min(2000, Math.max(20, input.maxLines || 300))
      const res = await orca.host.call('terminal.read', { terminalId: input.terminalId, maxLines })
      const text = (res.lines || []).join('\n').trim()
      if (!text) return { ok: false, error: t(cfg.locale, 'worker.error.emptyTerminal') }
      const title = safeSegment(input.title || 'terminal', 'terminal')
      const md = `# ${t(cfg.locale, 'worker.md.terminalTitle', { title: input.title || input.terminalId })}\n\n${wrapInMarkdownFence(text, 'text')}\n`
      return publishContent({
        content: md,
        group: input.group,
        filename: `${title}.md`,
        format: 'md',
        copyUrl: input.copyUrl,
        sourceKind: 'terminal'
      })
    } catch (err) {
      return { ok: false, error: t(cfg.locale, 'worker.error.readTerminalFailed', { error: String(err) }) }
    }
  })

  orca.panels.handle('share.chat', async (input) => {
    const cfg = await readConfig()
    const cleanId = normalizeSessionId(input.sessionId)
    if (!cleanId) return { ok: false, error: t(cfg.locale, 'worker.error.invalidSessionId') }

    // 1. Inspect session metadata via `orca agent show` to get full title, agent & paneKey
    const shown = await runOrcaJsonAsync(['agent', 'show', cleanId])
    const places = (shown?.result as { places?: Array<Record<string, unknown>> } | undefined)?.places
    const place = Array.isArray(places) && places.length > 0 ? places[0] : undefined
    const paneKey = typeof place?.paneKey === 'string' ? place.paneKey : undefined
    const lastAssistantMessage = typeof place?.lastAssistantMessage === 'string' ? place.lastAssistantMessage : ''
    const title = input.title || (typeof place?.title === 'string' && place.title) || cleanId.slice(0, 8)
    const agent = input.agent || (typeof place?.agent === 'string' && place.agent) || 'agent'

    // 2. Prefer FULL local Antigravity transcript (both Orca GUI chat `agy-sessions` and terminal `antigravity-cli/brain`)
    let turns: ChatTurn[] | null = null
    if (agent === 'antigravity') {
      if (paneKey) turns = await tryReadFullAgyTranscript(paneKey)
      if (!turns || !turns.length) {
        turns = await tryReadTerminalAgyCliTranscript({ lastAssistantMessage, title })
      }
    }

    // 3. Fallback to official `orca agent read --limit 100` for other agents (Claude/Codex/Gemini/etc.)
    if (!turns || !turns.length) {
      const limit = Math.min(100, Math.max(1, input.limit || 100))
      const parsed = await runOrcaJsonAsync(['agent', 'read', cleanId, '--limit', String(limit)])
      const result = parsed?.result as { entries?: Array<Record<string, unknown>> } | undefined
      if (result && Array.isArray(result.entries)) {
        turns = extractConversationTurns(result.entries)
      }
    }

    // 4. Final graceful fallback if Orca reports `agent_no_transcript` but has `lastAssistantMessage`
    if ((!turns || !turns.length) && lastAssistantMessage.trim()) {
      turns = [
        {
          role: 'assistant',
          text: `${lastAssistantMessage.trim()}\n\n${t(cfg.locale, 'worker.md.fallbackNote')}`
        }
      ]
    }

    if (!turns || !turns.length) {
      return { ok: false, error: t(cfg.locale, 'worker.error.readChatFailed', { id: cleanId }) }
    }

    const md = formatConversationTurnsMarkdown({
      title,
      agent,
      sessionId: cleanId,
      turns,
      locale: cfg.locale
    })
    const d = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    const hms = `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    const fname = `${hms}-${safeSegment(title, 'chat').slice(0, 36)}.md`
    return publishContent({
      content: md,
      group: input.group,
      filename: fname,
      format: 'md',
      copyUrl: input.copyUrl,
      sourceKind: 'chat',
      turns,
      chatMeta: { title, agent, sessionId: cleanId, messageCount: turns.length }
    })
  })

  orca.panels.handle('share.clipboard', async (input) => {
    const cfg = await readConfig()
    const clip = readSystemClipboard(cfg.locale)
    if (!clip.ok) return { ok: false, error: clip.error }
    return publishContent({
      content: clip.text,
      group: input?.group,
      format: input?.format || 'md',
      copyUrl: true
    })
  })

  orca.panels.handle('share.copy', async ({ text }) => {
    const cfg = await readConfig()
    const res = writeSystemClipboard(text, cfg.locale)
    if (res.ok) {
      void orca.host
        .call('notifications.show', { title: t(cfg.locale, 'worker.notify.copiedTitle'), body: text })
        .catch(() => {})
    }
    return res
  })

  orca.panels.handle('share.remove', async ({ id }) => {
    const items = await loadStoredItems(orca)
    await saveStoredItems(
      orca,
      items.filter((x) => x.id !== id)
    )
    await notifyUpdated()
    return { ok: true }
  })

  orca.panels.handle('share.setToken', async ({ token }) => {
    const clean = (token || '').trim()
    if (clean) {
      await orca.secrets.set(SECRET_TOKEN, clean)
    } else {
      await orca.secrets.delete(SECRET_TOKEN)
    }
    await notifyUpdated()
    return { ok: true }
  })

  orca.commands.register('intranet-share.openPanel', async () => {
    const cfg = await readConfig()
    // Resolve plugin key & launch `orca plugin open` asynchronously so the worker never deadlocks Orca's command IPC
    void (async () => {
      try {
        const pluginKey = await resolvePluginKey()
        const cli = findOrcaCli()
        const child = spawn(cli, ['plugin', 'open', pluginKey, '--panel', PLUGIN_ID, '--json'], {
          stdio: ['ignore', 'pipe', 'pipe']
        })
        let out = ''
        let err = ''
        child.stdout?.on('data', (c) => (out += String(c)))
        child.stderr?.on('data', (c) => (err += String(c)))
        child.on('close', (code) => {
          if (code !== 0) {
            cachedPluginKey = ''
            orca.log(`openPanel exited ${code}: ${(err || out).slice(0, 200)}`)
          }
          void notifyUpdated()
        })
        child.on('error', (e) => {
          cachedPluginKey = ''
          orca.log(`openPanel spawn error: ${String(e)}`)
        })
      } catch (err) {
        cachedPluginKey = ''
        orca.log(`openPanel error: ${String(err)}`)
      }
    })()
    return t(cfg.locale, 'worker.cmd.openingPanel')
  })

  orca.commands.register('intranet-share.shareClipboard', async () => {
    const cfg = await readConfig()
    const clip = readSystemClipboard(cfg.locale)
    if (!clip.ok || !clip.text.trim()) {
      void orca.host
        .call('notifications.show', {
          title: t(cfg.locale, 'panel.title'),
          body: clip.error || t(cfg.locale, 'worker.error.clipboardEmpty')
        })
        .catch(() => {})
      return
    }
    await publishContent({ content: clip.text, format: 'md', copyUrl: true })
  })

  orca.settings.onDidChange(() => {
    void (async () => {
      const cfg = await readConfig()
      if (cfg.mode !== 'builtin-lan') {
        await stopLanServer()
      } else {
        const items = await loadStoredItems(orca)
        const shouldRun = Boolean(activeServer) || items.some((x) => x.mode === 'builtin-lan')
        if (shouldRun && (!activeServer || (cfg.port !== 0 && cfg.port !== activePort))) {
          try {
            await ensureLanServer(cfg.port)
          } catch {
            // Reported on next share
          }
        }
      }
      await notifyUpdated()
    })()
  })
}

export async function deactivate(): Promise<void> {
  await stopLanServer()
}
