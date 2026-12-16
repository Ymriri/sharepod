import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn, spawnSync } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildCleanOrcaEnv,
  buildSessionProbeOrder,
  buildSshFindDocsCommand,
  buildSshReadFileCommand,
  findHostById,
  isLocalSessionExecution,
  mergeDiscoveredHosts,
  parseSshFindDocsOutput,
  parseWorkspaceHostId,
  sanitizeEnvironmentSelector,
  sanitizeSshTarget,
  sanitizeTerminalId
} from './hosts'
import { resolveLocale, t, type LanguageSetting, type UiLocale } from './i18n'
import type {
  ChatSessionItem,
  ChatTurn,
  HostInfo,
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

interface WorkspaceItem {
  id: string
  name: string
  path: string
  hostId: string | null
  selector?: string
  isBot?: boolean
  isActive?: boolean
}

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

interface WorkspaceContextSnapshot {
  workspaceName: string
  workspacePath: string
  activeHost?: HostInfo
  hosts: HostInfo[]
  chats: ChatSessionItem[]
  recentFiles: RecentFileItem[]
  terminals: LiveTerminalItem[]
}

export interface SshExecResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
}

export interface WorkerRuntimeOverrides {
  runOrcaJson?: (
    args: string[],
    opts?: { environmentId?: string; timeout?: number }
  ) => Promise<Record<string, unknown> | null>
  runSshCommand?: (sshTarget: string, remoteCommand: string, timeoutMs?: number) => Promise<SshExecResult>
}

const PLUGIN_ID = 'intranet-share'
const STORAGE_ITEMS = 'shares.v1'
const STORAGE_HOST_LOCALE = 'ui.locale'
const SECRET_TOKEN = 'authToken'
const MAX_ITEMS = 100
const MAX_FILE_MB = 10
const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024
const SSH_NEGATIVE_CACHE_MS = 30_000
const PAIRED_NEGATIVE_CACHE_MS = 30_000
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.orca', '.next', '.venv', '__pycache__', 'target'])

let activeServer: http.Server | null = null
let activePort = 0
let runtimeOverrides: WorkerRuntimeOverrides | null = null
const sshNegativeCache = new Map<string, number>()
const pairedNegativeCache = new Map<string, number>()

export function setWorkerRuntimeOverrides(overrides: WorkerRuntimeOverrides | null): void {
  runtimeOverrides = overrides
  sshNegativeCache.clear()
  pairedNegativeCache.clear()
}

function isNegativeCached(cache: Map<string, number>, key: string, ttlMs: number, now = Date.now()): boolean {
  const failedAt = cache.get(key)
  return Boolean(failedAt && now - failedAt < ttlMs)
}

export function isPathWithinRoot(root: string, filePath: string): boolean {
  if (!root || !filePath || /[\0\r\n]/.test(filePath)) return false
  const rootIsWin = /^[a-z]:[\\/]|^\\\\/i.test(root)
  const fileIsWin = /^[a-z]:[\\/]|^\\\\/i.test(filePath)
  if (rootIsWin !== fileIsWin) return false
  const paths = rootIsWin ? path.win32 : path.posix
  if (!paths.isAbsolute(filePath)) return false
  const rel = paths.relative(root, filePath)
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel))
}

function isSshHostEligibleForDocScan(host: HostInfo, now = Date.now()): boolean {
  if (host.kind !== 'ssh' || host.connected === false) return false
  const sshTarget = sanitizeSshTarget(host.name)
  if (!sshTarget) return false
  return !isNegativeCached(sshNegativeCache, `host:${sshTarget}`, SSH_NEGATIVE_CACHE_MS, now)
}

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
        ? [['powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw']]]
        : [
            ['wl-paste', ['-n', '--primary']],
            ['xclip', ['-selection', 'primary', '-o']],
            ['wl-paste', ['-n']],
            ['xclip', ['-selection', 'clipboard', '-o']],
            ['xsel', ['--clipboard', '--output']]
          ]
  let sawEmptySuccess = false
  for (const [cmd, args] of cmds) {
    const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000, windowsHide: true })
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
    const res = spawnSync(cmd, args, { input: text, encoding: 'utf8', timeout: 3000, windowsHide: true })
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

async function scanRecentFiles(rootDir: string, limit = 10, workspaceLabel?: string): Promise<RecentFileItem[]> {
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
            updatedAt: st.mtimeMs,
            hostId: 'local',
            ...(workspaceLabel ? { workspace: workspaceLabel } : {})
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

function getEnvIgnoreCase(env: NodeJS.ProcessEnv, name: string): string {
  const direct = env[name]
  if (typeof direct === 'string' && direct) return direct
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v) return v
  }
  return ''
}

function normalizeWinComparePath(p: string): string {
  return path.win32.normalize(p).replace(/\\+$/, '').toLowerCase()
}

export function findOrcaCli(opts?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  execPath?: string
  resourcesPath?: string
  exists?: (filePath: string) => boolean
}): string {
  const platform = opts?.platform ?? process.platform
  const env = opts?.env ?? process.env
  const execPath = opts?.execPath ?? process.execPath
  const resources = opts?.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const exists = opts?.exists ?? existsSync
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const binNames = platform === 'win32' ? ['orca.exe', 'orca.cmd', 'orca.bat'] : ['orca']
  const candidates: string[] = []

  const cliCommand = getEnvIgnoreCase(env, 'ORCA_CLI_COMMAND')
  const cliPath = getEnvIgnoreCase(env, 'ORCA_CLI_PATH')
  const cliBinDir = getEnvIgnoreCase(env, 'ORCA_CLI_BIN_DIR')
  if (cliCommand) candidates.push(cliCommand)
  if (cliPath) candidates.push(cliPath)
  if (cliBinDir) {
    for (const binName of binNames) candidates.push(pathApi.join(cliBinDir, binName))
  }
  if (resources) {
    for (const binName of binNames) candidates.push(pathApi.join(resources, 'bin', binName))
  }
  // Derive <installDir>/resources/bin/orca(.exe|.cmd) from Electron execPath (Windows/Linux workers where resourcesPath may be unset)
  const execDir = execPath ? pathApi.dirname(execPath) : ''
  const normWinExecPath = platform === 'win32' && execPath ? normalizeWinComparePath(execPath) : ''
  const normWinExecDir = platform === 'win32' && execDir ? normalizeWinComparePath(execDir) : ''
  if (execDir) {
    for (const binName of binNames) {
      candidates.push(pathApi.join(execDir, 'resources', 'bin', binName))
      candidates.push(pathApi.join(execDir, 'bin', binName))
    }
    const appMatch = /^(.*?\.app)\//.exec(execPath)
    if (appMatch) candidates.push(path.posix.join(appMatch[1], 'Contents', 'Resources', 'bin', 'orca'))
  }
  if (platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  } else if (platform === 'win32') {
    const localAppData = getEnvIgnoreCase(env, 'LOCALAPPDATA')
    if (localAppData) {
      for (const binName of binNames) {
        candidates.push(pathApi.join(localAppData, 'Programs', 'orca', 'resources', 'bin', binName))
        candidates.push(pathApi.join(localAppData, 'orca', 'bin', binName))
      }
    }
    const programFiles = getEnvIgnoreCase(env, 'ProgramFiles')
    if (programFiles) {
      for (const binName of binNames) {
        candidates.push(pathApi.join(programFiles, 'orca', 'resources', 'bin', binName))
        candidates.push(pathApi.join(programFiles, 'Orca', 'resources', 'bin', binName))
      }
    }
    // Search PATH entries on Windows while skipping execDir so we never accidentally invoke the Electron GUI binary Orca.exe
    const rawPath = getEnvIgnoreCase(env, 'PATH')
    for (const entry of rawPath.split(';')) {
      const dir = entry.trim().replace(/^"|"$/g, '')
      if (!dir) continue
      if (normWinExecDir && normalizeWinComparePath(dir) === normWinExecDir) continue
      for (const binName of binNames) {
        candidates.push(pathApi.join(dir, binName))
      }
    }
  } else {
    candidates.push('/usr/local/bin/orca-ide', '/usr/local/bin/orca')
  }
  for (const c of candidates) {
    if (!c) continue
    if (normWinExecPath && normalizeWinComparePath(c) === normWinExecPath) continue
    if (exists(c)) return c
  }
  // Never fall back to bare 'orca.exe' on Windows because CreateProcess searches execDir first and would hit Orca.exe
  return platform === 'win32' ? 'orca.cmd' : 'orca'
}

export function buildCliSpawnSpec(
  cli: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(cli)) {
    const unsafeCli = /[\u0000\r\n&|<>^%!"]/
    const unsafeArg = /[\u0000\r\n&|<>^%!"()]/
    if (unsafeCli.test(cli) || args.some((a) => unsafeArg.test(a))) {
      throw new Error('Unsafe argument for Windows batch CLI invocation')
    }
    const quoteWinArg = (s: string) => (/[\s;,=()]/.test(s) ? `"${s.replace(/(\\+)$/, '$1$1')}"` : s)
    const cmdLine = [quoteWinArg(cli), ...args.map(quoteWinArg)].join(' ')
    return {
      command: getEnvIgnoreCase(env, 'ComSpec') || 'cmd.exe',
      // /s strips exactly the outer quote pair so inner quotes around paths/args with spaces or () stay intact
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      windowsVerbatimArguments: true
    }
  }
  return { command: cli, args }
}

function runOrcaJsonAsync(
  args: string[],
  opts: { environmentId?: string; timeout?: number } = {}
): Promise<Record<string, unknown> | null> {
  if (runtimeOverrides?.runOrcaJson) {
    return runtimeOverrides.runOrcaJson(args, opts)
  }
  const timeout = opts.timeout ?? 5000
  const finalArgs = [...args]
  if (opts.environmentId) {
    const cleanEnv = sanitizeEnvironmentSelector(opts.environmentId)
    if (!cleanEnv) return Promise.resolve(null)
    finalArgs.push('--environment', cleanEnv)
  }
  finalArgs.push('--json')
  const cleanEnv = buildCleanOrcaEnv()
  let spec: { command: string; args: string[]; windowsVerbatimArguments?: boolean }
  try {
    spec = buildCliSpawnSpec(findOrcaCli(), finalArgs, process.platform, cleanEnv)
  } catch {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    execFile(
      spec.command,
      spec.args,
      {
        encoding: 'utf8',
        timeout,
        maxBuffer: 20 * 1024 * 1024,
        cwd: os.tmpdir(),
        windowsHide: true,
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        env: cleanEnv
      },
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

function runSshCommandAsync(
  sshTarget: string,
  remoteCommand: string,
  timeoutMs = 5000
): Promise<SshExecResult> {
  if (runtimeOverrides?.runSshCommand) {
    return runtimeOverrides.runSshCommand(sshTarget, remoteCommand, timeoutMs)
  }
  const cleanTarget = sanitizeSshTarget(sshTarget)
  if (!cleanTarget) {
    return Promise.resolve({ ok: false, code: -1, stdout: '', stderr: 'Invalid SSH host target' })
  }
  return new Promise((resolve) => {
    execFile(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-T', '--', cleanTarget, remoteCommand],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_FILE_BYTES + 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const errCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code)
            : err
              ? 1
              : 0
        resolve({
          ok: !err,
          code: errCode,
          stdout: stdout || '',
          stderr: stderr || (err ? err.message : '')
        })
      }
    )
  })
}

async function scanRemoteSshRecentFiles(
  host: HostInfo,
  rootDir: string,
  limit = 10
): Promise<RecentFileItem[]> {
  if (!rootDir || host.connected === false) return []
  const sshTarget = sanitizeSshTarget(host.name)
  if (!sshTarget) return []
  const hostCacheKey = `host:${sshTarget}`
  const cacheKey = `${sshTarget}::${rootDir}`
  const now = Date.now()
  if (
    isNegativeCached(sshNegativeCache, hostCacheKey, SSH_NEGATIVE_CACHE_MS, now) ||
    isNegativeCached(sshNegativeCache, cacheKey, SSH_NEGATIVE_CACHE_MS, now)
  ) {
    return []
  }
  let cmd: string
  try {
    cmd = buildSshFindDocsCommand(rootDir, limit)
  } catch {
    return []
  }
  const res = await runSshCommandAsync(sshTarget, cmd, 3000)
  if (!res.ok) {
    const failedAt = Date.now()
    sshNegativeCache.set(cacheKey, failedAt)
    sshNegativeCache.set(hostCacheKey, failedAt)
    return []
  }
  sshNegativeCache.delete(cacheKey)
  sshNegativeCache.delete(hostCacheKey)
  return parseSshFindDocsOutput(res.stdout, rootDir, host, sshTarget, limit)
}

export function pickInstalledPluginKey(
  plugins: Array<{ pluginKey?: unknown; isDev?: unknown; status?: unknown }>,
  pluginId = PLUGIN_ID
): string | undefined {
  const mine = plugins.filter(
    (p): p is { pluginKey: string; isDev?: boolean; status?: string } =>
      typeof p?.pluginKey === 'string' &&
      !p.pluginKey.startsWith('-') &&
      /^[A-Za-z0-9._-]+$/.test(p.pluginKey) &&
      p.pluginKey.endsWith(`.${pluginId}`)
  )
  return (
    mine.find((p) => p.isDev === true && p.status !== 'disabled') ??
    mine.find((p) => p.isDev === true) ??
    mine.find((p) => p.status !== 'disabled') ??
    mine[0]
  )?.pluginKey
}

function extractOmittedHostIds(parsed: Record<string, unknown> | null): string[] {
  const hostScope = (parsed?.result as { hostScope?: { omittedHostIds?: unknown } } | undefined)?.hostScope
  if (!Array.isArray(hostScope?.omittedHostIds)) return []
  return hostScope.omittedHostIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
}

function parseWorktreePsWorkspaces(
  parsed: Record<string, unknown> | null,
  environmentId = 'local'
): WorkspaceItem[] {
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
    const isBot = Boolean(row.bot || row.botHome === true || String(row.repo || '').toLowerCase() === 'bots')
    const name =
      (typeof row.bot === 'string' && row.bot.trim()) ||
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
      ...(row.isActive === true ? { isActive: true } : {})
    })
  }
  return out
}

function mergeWorkspaceItems(primary: WorkspaceItem[], extra: WorkspaceItem[]): WorkspaceItem[] {
  const byKey = new Map<string, WorkspaceItem>()
  const makeKey = (w: WorkspaceItem) =>
    `${parseWorkspaceHostId(w.hostId).hostId}::${w.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}::${w.id}`
  const byHostPath = new Map<string, string>()
  const makeHostPathKey = (w: WorkspaceItem) =>
    `${parseWorkspaceHostId(w.hostId).hostId}::${w.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}`

  for (const w of primary) {
    const key = makeKey(w)
    byKey.set(key, { ...w })
    byHostPath.set(makeHostPathKey(w), key)
  }
  for (const w of extra) {
    const hpKey = makeHostPathKey(w)
    const existingKey = byHostPath.get(hpKey)
    if (existingKey) {
      const prev = byKey.get(existingKey)!
      byKey.set(existingKey, {
        ...prev,
        ...(w.selector && !prev.selector ? { selector: w.selector } : {}),
        ...(w.isBot ? { isBot: true } : {}),
        ...(w.isActive ? { isActive: true } : {}),
        ...(w.name && !prev.name ? { name: w.name } : {})
      })
    } else {
      const key = makeKey(w)
      byKey.set(key, { ...w })
      byHostPath.set(hpKey, key)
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
    const folderMatch = workspaces.find(
      (w) => w.id === `folder:${stripped}` || w.id.replace(/^folder:/, '') === stripped || w.selector === cid
    )
    if (folderMatch) return folderMatch
  } else {
    const activeMarked = workspaces.find((w) => w.isActive === true)
    if (activeMarked) return activeMarked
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

      const sameHost = itemHostId === opts.activeHost.hostId
      const matchesActiveId = Boolean(
        (normActiveId && (wt === normActiveId || (normActiveStripped && wtStripped === normActiveStripped))) ||
          (normActiveSelector &&
            (wt === normActiveSelector || (normActiveSelectorStripped && wtStripped === normActiveSelectorStripped)))
      )
      const matchesWsPath = Boolean(
        normWs && (wt === normWs || wt.endsWith(`::${normWs}`) || wt.endsWith(`:${normWs}`))
      )
      const matchesWs =
        sameHost &&
        Boolean(matchesActiveId || matchesWsPath || (normWsName && wsLabel.trim().toLowerCase() === normWsName))
      const matchScore = matchesWs ? 2 : sameHost ? 1 : 0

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
        _match: matchScore
      }
    })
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
  hostName?: string
}): string {
  const locale: UiLocale = opts.locale ?? 'en'
  const metaBase = t(locale, 'worker.md.chatMeta', {
    agent: opts.agent,
    sessionId: opts.sessionId,
    count: opts.turns.length
  })
  const metaLine = opts.hostName
    ? `${metaBase} · ${t(locale, 'worker.md.chatHostMeta', { host: opts.hostName })}`
    : metaBase
  const header = [
    `# ${t(locale, 'worker.md.chatTitle', { title: opts.title })}`,
    '',
    `> ${metaLine}`,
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
  hostName?: string
}): string {
  return formatConversationTurnsMarkdown({
    title: opts.title,
    agent: opts.agent,
    sessionId: opts.sessionId,
    turns: extractConversationTurns(opts.entries),
    locale: opts.locale,
    hostName: opts.hostName
  })
}

async function discoverHostSnapshot(orca: OrcaWorkerApi): Promise<{
  ctx: { workspaceId?: string; branch: string; displayName: string; terminals: Array<{ id: string; title?: string }> } | null
  workspaces: WorkspaceItem[]
  hosts: HostInfo[]
  activeHost: HostInfo
  activeWorkspace?: WorkspaceItem
  workspacePath: string
  localAgentsParsed: Record<string, unknown> | null
}> {
  const ctx = await orca.host.call('workspace.readContext').catch(() => null)
  const listed = await orca.host.call('workspace.list').catch(() => ({ workspaces: [], truncated: false }))
  const listedWorkspaces: WorkspaceItem[] = Array.isArray(listed?.workspaces) ? listed.workspaces : []

  // Avoid hitting the real machine CLI during isolated mock-host tests/checks when no workspace exists
  if (!ctx && listedWorkspaces.length === 0 && !runtimeOverrides) {
    return {
      ctx: null,
      workspaces: [],
      hosts: [],
      activeHost: { hostId: 'local', kind: 'local', name: 'local', connected: true },
      workspacePath: '',
      localAgentsParsed: null
    }
  }

  const [hostListParsed, envListParsed, localAgentsParsed, localPsParsed] = await Promise.all([
    runOrcaJsonAsync(['host', 'list'], { timeout: 4000 }),
    runOrcaJsonAsync(['environment', 'list'], { timeout: 4000 }),
    runOrcaJsonAsync(['agent', 'list'], { environmentId: 'local', timeout: 5000 }),
    runOrcaJsonAsync(['worktree', 'ps', '--limit', '100'], { environmentId: 'local', timeout: 4500 })
  ])

  // Merge folder & Bot workspaces from `orca worktree ps` (not always included in workspace.list)
  const workspaces = mergeWorkspaceItems(listedWorkspaces, parseWorktreePsWorkspaces(localPsParsed, 'local'))

  const hostListRows = Array.isArray((hostListParsed?.result as { hosts?: unknown } | undefined)?.hosts)
    ? ((hostListParsed?.result as { hosts: Array<Record<string, unknown>> }).hosts)
    : []
  const environmentRows = Array.isArray((envListParsed?.result as { environments?: unknown } | undefined)?.environments)
    ? ((envListParsed?.result as { environments: Array<Record<string, unknown>> }).environments)
    : []
  const omittedHostIds = extractOmittedHostIds(localAgentsParsed)

  const hosts = mergeDiscoveredHosts({
    hostListRows,
    environmentRows,
    workspaceRows: workspaces,
    omittedHostIds
  })

  const activeWorkspace = findActiveWorkspace(workspaces, ctx)
  const activeHost = findHostById(hosts, activeWorkspace?.hostId ?? 'local')
  const workspacePath = activeWorkspace?.path || ''

  return { ctx, workspaces, hosts, activeHost, activeWorkspace, workspacePath, localAgentsParsed }
}

async function getWorkspaceContextInfo(orca: OrcaWorkerApi): Promise<WorkspaceContextSnapshot> {
  try {
    const { ctx, workspaces: initialWorkspaces, hosts, activeHost, activeWorkspace, workspacePath, localAgentsParsed } =
      await discoverHostSnapshot(orca)
    if (!ctx && initialWorkspaces.length === 0 && !runtimeOverrides) {
      return { workspaceName: '', workspacePath: '', hosts: [], chats: [], recentFiles: [], terminals: [] }
    }

    const workspaceName = ctx?.displayName || activeWorkspace?.name || ''
    const activeWorkspaceId = activeWorkspace?.id || ctx?.workspaceId || ''
    const activeWorkspaceSelector = activeWorkspace?.selector || ''
    const now = Date.now()
    const pairedHosts = hosts.filter((h) => {
      if (h.kind !== 'environment' || !h.environmentId) return false
      if (h.connected === false) return false
      if (h.connected === true) {
        pairedNegativeCache.delete(h.environmentId)
        return true
      }
      const failedAt = pairedNegativeCache.get(h.environmentId)
      return !(failedAt && now - failedAt < PAIRED_NEGATIVE_CACHE_MS)
    })

    // Query agents & live terminals from every eligible paired server in parallel (bounded timeout, non-blocking)
    const pairedResultsPromise = Promise.allSettled(
      pairedHosts.map(async (pairedHost) => {
        const envId = pairedHost.environmentId!
        const [agentsRes, termsRes] = await Promise.all([
          runOrcaJsonAsync(['agent', 'list'], { environmentId: envId, timeout: 4500 }),
          runOrcaJsonAsync(['terminal', 'list'], { environmentId: envId, timeout: 4000 })
        ])
        return { pairedHost, envId, agentsRes, termsRes }
      })
    )

    // Query recent docs for active local workspace + local Bot workspaces
    const localBotWorkspaces = initialWorkspaces
      .filter(
        (w) =>
          w.isBot === true &&
          parseWorkspaceHostId(w.hostId).kind === 'local' &&
          Boolean(w.path) &&
          w.path !== workspacePath
      )
      .slice(0, 4)

    const localFilesPromise: Promise<RecentFileItem[]> = (async () => {
      const activeDocs =
        workspacePath && activeHost.kind === 'local'
          ? await scanRecentFiles(workspacePath, 10, activeWorkspace?.isBot ? activeWorkspace.name : undefined)
          : []
      const botDocLists = await Promise.all(
        localBotWorkspaces.map((botWs) => scanRecentFiles(botWs.path, 5, botWs.name).catch(() => []))
      )
      return [...activeDocs, ...botDocLists.flat()]
    })()

    // Filter out offline & negative-cached SSH hosts BEFORE applying the 6-workspace cap
    // so disconnected SSH targets never crowd out connected SSH workspaces (even when focused locally).
    // Paired remote server docs are shared cleanly via the official in-document "Intranet Share" view.
    const sshWorkspaces = initialWorkspaces
      .filter((workspace) => {
        if (!workspace.path) return false
        const host = findHostById(hosts, workspace.hostId || 'local')
        return isSshHostEligibleForDocScan(host, now)
      })
      .sort((left, right) => {
        const leftActive = Number(left.id === activeWorkspaceId)
        const rightActive = Number(right.id === activeWorkspaceId)
        if (rightActive !== leftActive) return rightActive - leftActive
        const leftHost = findHostById(hosts, left.hostId || 'local')
        const rightHost = findHostById(hosts, right.hostId || 'local')
        const leftConnected = Number(leftHost.connected === true)
        const rightConnected = Number(rightHost.connected === true)
        if (rightConnected !== leftConnected) return rightConnected - leftConnected
        return Number(rightHost.hostId === activeHost.hostId) - Number(leftHost.hostId === activeHost.hostId)
      })
      .slice(0, 6)

    const sshFilesPromise: Promise<RecentFileItem[]> = (async () => {
      const found: RecentFileItem[] = []
      for (let index = 0; index < sshWorkspaces.length; index += 3) {
        const batch = await Promise.all(
          sshWorkspaces.slice(index, index + 3).map(async (workspace) => {
            const host = findHostById(hosts, workspace.hostId!)
            if (!isSshHostEligibleForDocScan(host)) return []
            const sshDocs = await scanRemoteSshRecentFiles(host, workspace.path, 10).catch(() => [])
            const labelWorkspace = workspace.isBot || workspace.id !== activeWorkspaceId
            return labelWorkspace && workspace.name ? sshDocs.map((d) => ({ ...d, workspace: workspace.name })) : sshDocs
          })
        )
        found.push(...batch.flat())
      }
      return found
    })()

    const [localFiles, sshFiles, pairedSettled] = await Promise.all([
      localFilesPromise,
      sshFilesPromise,
      pairedResultsPromise
    ])

    const updatedHosts = hosts.map((h) => ({ ...h }))
    for (const entry of pairedSettled) {
      if (entry.status !== 'fulfilled') continue
      const { pairedHost, envId, agentsRes, termsRes } = entry.value
      const reachable = Boolean(agentsRes || termsRes)
      if (reachable) {
        pairedNegativeCache.delete(envId)
      } else {
        pairedNegativeCache.set(envId, Date.now())
      }
      const hostIdx = updatedHosts.findIndex((h) => h.hostId === pairedHost.hostId)
      if (hostIdx >= 0 && updatedHosts[hostIdx].connected === undefined) {
        updatedHosts[hostIdx].connected = reachable
      }
    }
    const recentFiles = Array.from(
      new Map([...localFiles, ...sshFiles].map((file) => [`${file.hostId}:${file.absPath}`, file])).values()
    )

    // Collect chats from local runtime (+ local SSH targets) and every paired server
    const allChatCandidates: Array<ChatSessionItem & { _match: number }> = []
    const localRawAgents = (localAgentsParsed?.result as { agents?: Array<Record<string, unknown>> } | undefined)?.agents
    if (Array.isArray(localRawAgents)) {
      allChatCandidates.push(
        ...mapRawAgentsForEnvironment({
          rawAgents: localRawAgents,
          environmentId: 'local',
          hosts,
          activeHost,
          activeWorkspaceId,
          activeWorkspaceSelector,
          workspacePath,
          workspaceName
        })
      )
    }

    // Collect terminals: start with focused workspace terminals (tagged with activeHost)
    const terminals: LiveTerminalItem[] = []
    const seenTermKeys = new Set<string>()
    for (const term of ctx?.terminals || []) {
      const envKey = activeHost.kind === 'environment' && activeHost.environmentId ? activeHost.environmentId : 'local'
      const dedupeKey = `${envKey}:${term.id}`
      if (seenTermKeys.has(dedupeKey)) continue
      seenTermKeys.add(dedupeKey)
      terminals.push({
        id: term.id,
        title: term.title || term.id,
        hostId: activeHost.hostId,
        ...(activeHost.kind !== 'local' ? { hostName: activeHost.name } : {}),
        ...(activeHost.kind === 'environment' && activeHost.environmentId
          ? { environmentId: activeHost.environmentId }
          : {}),
        ...(workspaceName ? { workspace: workspaceName } : {})
      })
    }

    const normActivePath = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

    for (const entry of pairedSettled) {
      if (entry.status !== 'fulfilled') continue
      const { pairedHost, envId, agentsRes, termsRes } = entry.value

      const rawAgents = (agentsRes?.result as { agents?: Array<Record<string, unknown>> } | undefined)?.agents
      if (Array.isArray(rawAgents)) {
        allChatCandidates.push(
          ...mapRawAgentsForEnvironment({
            rawAgents,
            environmentId: envId,
            hosts: updatedHosts,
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
        const mappedTerms = rawTerms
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

        for (const { _score: _s, ...termItem } of mappedTerms) {
          const dedupeKey = `${envId}:${termItem.id}`
          if (seenTermKeys.has(dedupeKey)) continue
          seenTermKeys.add(dedupeKey)
          terminals.push(termItem)
          if (terminals.length >= 30) break
        }
      }
    }

    // Sort chats: active workspace first -> active host -> other hosts, then newest first
    allChatCandidates.sort((a, b) => b._match - a._match || b.updatedAt - a.updatedAt)

    // Fair per-host cap (20 per host, 60 total) so remote hosts are never crowded out by local chats
    const seenChatKeys = new Set<string>()
    const countPerHost = new Map<string, number>()
    const chats: ChatSessionItem[] = []
    for (const { _match: _m, ...chat } of allChatCandidates) {
      const dedupeKey = `${chat.environmentId || 'local'}:${chat.sessionId}`
      if (seenChatKeys.has(dedupeKey)) continue
      const hostKey = chat.hostId || 'local'
      const hostCount = countPerHost.get(hostKey) || 0
      if (hostCount >= 20) continue
      seenChatKeys.add(dedupeKey)
      countPerHost.set(hostKey, hostCount + 1)
      chats.push(chat)
      if (chats.length >= 60) break
    }

    return {
      workspaceName,
      workspacePath,
      activeHost,
      hosts: updatedHosts,
      chats,
      recentFiles,
      terminals
    }
  } catch {
    return { workspaceName: '', workspacePath: '', hosts: [], chats: [], recentFiles: [], terminals: [] }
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
  let cachedWs: WorkspaceContextSnapshot | null = null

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
                  locale: cfg.locale,
                  ...(item.chatMeta?.hostName ? { hostName: item.chatMeta.hostName } : {})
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

  async function buildState(opts: { refreshWorkspace?: boolean } = {}): Promise<ShareState> {
    const cfg = await readConfig()
    const items = await loadStoredItems(orca)
    const ws = opts.refreshWorkspace !== false || !cachedWs ? await getWorkspaceContextInfo(orca) : cachedWs
    cachedWs = ws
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
      ...(ws.activeHost ? { activeHost: ws.activeHost } : {}),
      hosts: ws.hosts,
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

  async function notifyUpdated(opts: { refreshWorkspace?: boolean } = { refreshWorkspace: false }): Promise<ShareState> {
    const st = await buildState(opts)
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
    chatMeta?: { title: string; agent: string; sessionId: string; messageCount: number; hostName?: string }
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

  async function resolveLocalFilePath(inputPath: string): Promise<string> {
    const trimmed = inputPath.trim()
    if (path.isAbsolute(trimmed)) return trimmed
    const ws = cachedWs || (await getWorkspaceContextInfo(orca))
    if (ws.activeHost?.kind === 'local' && ws.workspacePath) {
      return path.resolve(ws.workspacePath, trimmed)
    }
    return path.resolve(trimmed)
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
      await syncStatusBar(await buildState({ refreshWorkspace: false }))
    } catch {
      // Ignore startup errors in mock hosts
    }
  })()

  orca.panels.handle('share.state', async (input?: ShareStateInput) => {
    if (input?.forceRefresh) {
      sshNegativeCache.clear()
      pairedNegativeCache.clear()
    }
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
    const st = await buildState({ refreshWorkspace: true })
    if (localeChanged || serverStarted) await syncStatusBar(st)
    return st
  })

  orca.panels.handle('share.text', async (input) =>
    publishContent({
      content: input.content,
      group: input.group,
      filename: input.filename,
      format: input.format,
      copyUrl: input.copyUrl,
      sourceKind: input.sourceKind === 'file' ? 'file' : 'snippet'
    })
  )

  orca.panels.handle('share.file', async (input) => {
    const cfg = await readConfig()
    const rawPath = String(input.filePath || '').trim()
    if (!rawPath) {
      return { ok: false, error: t(cfg.locale, 'worker.error.emptyContent') }
    }

    let effectiveHostId = input.hostId
    let effectiveSshHost = input.sshHost

    // Resolve active workspace host BEFORE touching local disk when a relative path (or path inside the active
    // remote workspace) is given without an explicit host; keep explicit local absolute paths working locally.
    if (!effectiveHostId && !effectiveSshHost) {
      const ws = cachedWs || (await getWorkspaceContextInfo(orca))
      cachedWs = ws
      const isRelativeOrInActiveRemote =
        !path.isAbsolute(rawPath) ||
        Boolean(ws.workspacePath && isPathWithinRoot(ws.workspacePath, rawPath))
      if (isRelativeOrInActiveRemote && ws.activeHost?.kind === 'environment') {
        effectiveHostId = ws.activeHost.hostId
      } else if (isRelativeOrInActiveRemote && ws.activeHost?.kind === 'ssh') {
        effectiveHostId = ws.activeHost.hostId
        effectiveSshHost = sanitizeSshTarget(ws.activeHost.name) || undefined
      }
    }

    const parsedInputHost = effectiveHostId ? parseWorkspaceHostId(effectiveHostId) : undefined

    // Paired remote Orca server files cannot be read from local disk; guide user to the official in-document Intranet Share view
    if (parsedInputHost?.kind === 'environment') {
      return { ok: false, error: t(cfg.locale, 'worker.error.remoteDocUseEditor') }
    }

    // Remote SSH host file read
    if (effectiveSshHost || parsedInputHost?.kind === 'ssh') {
      let sshTarget = sanitizeSshTarget(effectiveSshHost)
      if (!sshTarget && parsedInputHost?.sshTargetId) {
        const snap = cachedWs || (await getWorkspaceContextInfo(orca))
        const matchHost = findHostById(snap.hosts, parsedInputHost.hostId)
        sshTarget = sanitizeSshTarget(matchHost.name)
      }
      if (!sshTarget) {
        return {
          ok: false,
          error: t(cfg.locale, 'worker.error.sshReadFailed', {
            host: effectiveSshHost || effectiveHostId || 'ssh',
            error: 'Invalid or unknown SSH target'
          })
        }
      }
      let remotePath = rawPath
      if (!remotePath.startsWith('/') && cachedWs?.activeHost?.kind === 'ssh' && cachedWs.workspacePath) {
        remotePath = path.posix.join(cachedWs.workspacePath, remotePath)
      }
      let cmd: string
      try {
        cmd = buildSshReadFileCommand(remotePath, MAX_FILE_BYTES)
      } catch (err) {
        return {
          ok: false,
          error: t(cfg.locale, 'worker.error.sshReadFailed', { host: sshTarget, error: String(err) })
        }
      }
      const sshRes = await runSshCommandAsync(sshTarget, cmd, 10_000)
      if (sshRes.code === 3) {
        return { ok: false, error: t(cfg.locale, 'worker.error.fileTooLarge', { maxMb: MAX_FILE_MB }) }
      }
      if (!sshRes.ok) {
        return {
          ok: false,
          error: t(cfg.locale, 'worker.error.sshReadFailed', {
            host: sshTarget,
            error: sshRes.stderr.trim() || `exit ${sshRes.code ?? 'unknown'}`
          })
        }
      }
      return publishContent({
        content: sshRes.stdout,
        group: input.group,
        filename: path.posix.basename(remotePath),
        format: detectFormatFromPath(remotePath),
        copyUrl: input.copyUrl,
        sourceKind: 'file'
      })
    }

    try {
      const resolved = await resolveLocalFilePath(rawPath)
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
      const cleanTerminalId = sanitizeTerminalId(input.terminalId)
      if (!cleanTerminalId) {
        return { ok: false, error: t(cfg.locale, 'worker.error.readTerminalFailed', { error: 'Invalid terminal id' }) }
      }
      const explicitEnv = sanitizeEnvironmentSelector(input.environmentId)
      let lines: string[] | null = null

      const readViaCli = async (envId: string): Promise<string[] | null> => {
        const parsed = await runOrcaJsonAsync(
          ['terminal', 'read', '--terminal', cleanTerminalId, '--limit', String(maxLines)],
          { environmentId: envId, timeout: 8000 }
        )
        const tail = (parsed?.result as { terminal?: { tail?: unknown } } | undefined)?.terminal?.tail
        return Array.isArray(tail) ? tail.map((l) => String(l)) : null
      }

      if (explicitEnv && explicitEnv !== 'local') {
        lines = await readViaCli(explicitEnv)
        if (!lines) {
          try {
            const res = await orca.host.call('terminal.read', { terminalId: cleanTerminalId, maxLines })
            lines = res.lines || []
          } catch {
            // Fall through
          }
        }
      } else {
        try {
          const res = await orca.host.call('terminal.read', { terminalId: cleanTerminalId, maxLines })
          lines = res.lines || []
        } catch (hostErr) {
          let activeEnv =
            cachedWs?.activeHost?.kind === 'environment' ? cachedWs.activeHost.environmentId : undefined
          if (!activeEnv) {
            const snap = await discoverHostSnapshot(orca).catch(() => null)
            if (snap?.activeHost.kind === 'environment') {
              activeEnv = snap.activeHost.environmentId
            }
          }
          if (activeEnv) {
            lines = await readViaCli(activeEnv)
          }
          if (!lines) throw hostErr
        }
      }

      const text = (lines || []).join('\n').trim()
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

    const explicitEnv = sanitizeEnvironmentSelector(input.environmentId)
    let hosts: HostInfo[] = cachedWs?.hosts || []
    let activeHost: HostInfo | undefined = cachedWs?.activeHost

    // When no explicit environment is provided, ensure we know all paired hosts so manual session IDs resolve across hosts
    if (!explicitEnv) {
      try {
        const snap = await discoverHostSnapshot(orca)
        if (snap.hosts.length > 0) {
          hosts = snap.hosts
          activeHost = snap.activeHost
        }
      } catch {
        // Use cached hosts if available
      }
    }

    const probeOrder = buildSessionProbeOrder({
      explicitEnvironmentId: explicitEnv || undefined,
      explicitHostId: input.hostId,
      activeHost,
      hosts
    })

    const limit = Math.min(100, Math.max(1, input.limit || 100))
    let resolvedEnvId = probeOrder[0] || 'local'
    let resolvedTitle = input.title || cleanId.slice(0, 8)
    let resolvedAgent = input.agent || 'agent'
    let resolvedHostName = input.hostName || ''
    let turns: ChatTurn[] | null = null
    let fallbackCandidate: {
      envId: string
      title: string
      agent: string
      hostName: string
      lastAssistantMessage: string
      isLocal: boolean
    } | null = null

    for (const envId of probeOrder) {
      // Skip paired hosts recently confirmed unreachable during multi-host probing (explicit targeting still retries)
      if (!explicitEnv && envId !== 'local') {
        const failedAt = pairedNegativeCache.get(envId)
        if (failedAt && Date.now() - failedAt < PAIRED_NEGATIVE_CACHE_MS) {
          continue
        }
      }

      // 1. Inspect session metadata via `orca agent show` on this host
      const shown = await runOrcaJsonAsync(['agent', 'show', cleanId], { environmentId: envId, timeout: 6000 })
      // On paired remote servers, `null` indicates `agent_unknown` or unreachable/timed-out host — skip redundant 8s `agent read`
      if (!shown && envId !== 'local') {
        continue
      }
      if (shown && envId !== 'local') {
        pairedNegativeCache.delete(envId)
      }
      const places = (shown?.result as { places?: Array<Record<string, unknown>> } | undefined)?.places
      const place = Array.isArray(places) && places.length > 0 ? places[0] : undefined
      const paneKey = (typeof place?.paneKey === 'string' && place.paneKey) || (envId === resolvedEnvId ? input.paneKey : undefined)
      const lastAssistantMessage = typeof place?.lastAssistantMessage === 'string' ? place.lastAssistantMessage : ''
      const placeHostId = typeof place?.hostId === 'string' ? place.hostId : undefined
      const title = input.title || (typeof place?.title === 'string' && place.title) || cleanId.slice(0, 8)
      let agent = input.agent || (typeof place?.agent === 'string' && place.agent) || 'agent'

      const isLocal = isLocalSessionExecution({
        environmentId: envId,
        placeHostId,
        inputHostId: input.hostId
      })

      let candidateHostName = input.hostName || ''
      if (!candidateHostName && !isLocal) {
        if (envId !== 'local') {
          candidateHostName = findHostById(hosts, `runtime:${envId}`).name
        } else if (placeHostId) {
          candidateHostName = findHostById(hosts, placeHostId).name
        }
      }

      let candidateTurns: ChatTurn[] | null = null

      // 2. Prefer FULL local Antigravity transcript ONLY when session actually executes on this local machine
      if (isLocal && agent === 'antigravity') {
        if (paneKey) candidateTurns = await tryReadFullAgyTranscript(paneKey)
        if (!candidateTurns || !candidateTurns.length) {
          candidateTurns = await tryReadTerminalAgyCliTranscript({ lastAssistantMessage, title })
        }
      }

      // 3. Official `orca agent read --limit 100` routed to the owning host (--environment <envId>)
      if (!candidateTurns || !candidateTurns.length) {
        const parsed = await runOrcaJsonAsync(['agent', 'read', cleanId, '--limit', String(limit)], {
          environmentId: envId,
          timeout: 8000
        })
        const result = parsed?.result as { agent?: unknown; entries?: Array<Record<string, unknown>> } | undefined
        if (result && typeof result.agent === 'string' && result.agent.trim() && agent === 'agent') {
          agent = result.agent.trim()
        }
        if (result && Array.isArray(result.entries)) {
          candidateTurns = extractConversationTurns(result.entries)
        }
      }

      if (candidateTurns && candidateTurns.length > 0) {
        resolvedEnvId = envId
        resolvedTitle = title
        resolvedAgent = agent
        resolvedHostName = isLocal ? '' : candidateHostName
        turns = candidateTurns
        break
      }

      if (lastAssistantMessage.trim() && !fallbackCandidate) {
        fallbackCandidate = {
          envId,
          title,
          agent,
          hostName: isLocal ? '' : candidateHostName,
          lastAssistantMessage,
          isLocal
        }
      }

      // If `agent show` confirmed this environment owns the session, don't search unrelated hosts
      if (place) break
    }

    // 4. Final graceful fallback if Orca reports `agent_no_transcript` but has `lastAssistantMessage`
    if ((!turns || !turns.length) && fallbackCandidate) {
      resolvedEnvId = fallbackCandidate.envId
      resolvedTitle = fallbackCandidate.title
      resolvedAgent = fallbackCandidate.agent
      resolvedHostName = fallbackCandidate.hostName
      const noteKey = fallbackCandidate.isLocal ? 'worker.md.fallbackNote' : 'worker.md.fallbackNoteRemote'
      turns = [
        {
          role: 'assistant',
          text: `${fallbackCandidate.lastAssistantMessage.trim()}\n\n${t(cfg.locale, noteKey)}`
        }
      ]
    }

    if (!turns || !turns.length) {
      return { ok: false, error: t(cfg.locale, 'worker.error.readChatFailed', { id: cleanId }) }
    }

    const md = formatConversationTurnsMarkdown({
      title: resolvedTitle,
      agent: resolvedAgent,
      sessionId: cleanId,
      turns,
      locale: cfg.locale,
      ...(resolvedHostName ? { hostName: resolvedHostName } : {})
    })
    const d = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    const hms = `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    const fname = `${hms}-${safeSegment(resolvedTitle, 'chat').slice(0, 36)}.md`
    return publishContent({
      content: md,
      group: input.group,
      filename: fname,
      format: 'md',
      copyUrl: input.copyUrl,
      sourceKind: 'chat',
      turns,
      chatMeta: {
        title: resolvedTitle,
        agent: resolvedAgent,
        sessionId: cleanId,
        messageCount: turns.length,
        ...(resolvedHostName ? { hostName: resolvedHostName } : {})
      }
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
        const cleanEnv = buildCleanOrcaEnv()
        const spec = buildCliSpawnSpec(
          findOrcaCli(),
          ['plugin', 'open', pluginKey, '--panel', PLUGIN_ID, '--json'],
          process.platform,
          cleanEnv
        )
        const child = spawn(spec.command, spec.args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: os.tmpdir(),
          windowsHide: true,
          ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          env: cleanEnv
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
          void notifyUpdated({ refreshWorkspace: true })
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
  sshNegativeCache.clear()
  pairedNegativeCache.clear()
  await stopLanServer()
}
