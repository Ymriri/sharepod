// Acquisition adapters for SharePod v0.9:
// - Local file & SSH file streaming directly into StagedWriter (O(1) memory, 30s idle timeout)
// - Fully async clipboard read/write (zero blocking spawnSync)
// - Bounded terminal.read with explicit truncated flag
// - Orca CLI discovery & Windows batch argument hardening
import { spawn } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildCleanOrcaEnv,
  buildSshReadFileCommand,
  sanitizeEnvironmentSelector,
  sanitizeSshTarget,
  sanitizeTerminalId
} from './hosts'
import { t, type UiLocale } from './i18n'
import { pipeReadableToTarget } from './ingest'
import type { ShareFormat } from './protocol'
import type { StagedWriter } from './share-store'

export interface SshExecResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
}

export interface SourcesRuntime {
  runOrcaJson?: (
    args: string[],
    opts?: { environmentId?: string; timeout?: number; signal?: AbortSignal }
  ) => Promise<Record<string, unknown> | null>
  runSshCommand?: (
    sshTarget: string,
    remoteCommand: string,
    timeoutMs?: number
  ) => Promise<SshExecResult>
  readClipboard?: (locale: UiLocale, signal?: AbortSignal) => Promise<{ ok: boolean; text?: string; error?: string }>
  writeClipboard?: (text: string, locale: UiLocale, signal?: AbortSignal) => Promise<{ ok: boolean; error?: string }>
  agyAppDataDirs?: string[]
  agyCliBrainDirs?: string[]
}

const DEFAULT_IDLE_TIMEOUT_MS = 30_000
const CLIPBOARD_READ_IDLE_MS = 5_000
const CLIPBOARD_WRITE_IDLE_MS = 4_000

export function isPathWithinRoot(root: string, filePath: string): boolean {
  if (!root || !filePath || /[\0\r\n]/.test(filePath)) return false
  const rootIsWin = /^[a-z]:[\\/]|^\\\\/i.test(root)
  const fileIsWin = /^[a-z]:[\\/]|^\\\\/i.test(filePath)
  if (rootIsWin !== fileIsWin) return false
  const paths = rootIsWin ? path.win32 : path.posix
  if (!paths.isAbsolute(filePath)) return false
  const rel = paths.relative(root, filePath)
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${paths.sep}`) && !path.isAbsolute(rel))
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

export function detectFormatFromPath(filePath: string): ShareFormat {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html'
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md'
  return 'txt'
}

export function buildFilename(filename: string | undefined, format: ShareFormat, id: string, now = new Date()): string {
  const ext = format === 'html' ? '.html' : format === 'txt' ? '.txt' : '.md'
  const p = (n: number) => String(n).padStart(2, '0')
  const hms = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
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

export function wrapInMarkdownFence(text: string, lang: string): string {
  const runs = text.match(/`+/g)
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0
  const fence = '`'.repeat(Math.max(3, maxRun + 1))
  return `${fence}${lang}\n${text}\n${fence}`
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
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      windowsVerbatimArguments: true
    }
  }
  return { command: cli, args }
}

export function pickInstalledPluginKey(
  plugins: Array<{ pluginKey?: unknown; isDev?: unknown; status?: unknown }>,
  pluginId = 'sharepod'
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

export function runOrcaJsonAsync(
  args: string[],
  opts: { environmentId?: string; timeout?: number; signal?: AbortSignal; runtime?: SourcesRuntime | null } = {}
): Promise<Record<string, unknown> | null> {
  if (opts.runtime?.runOrcaJson) {
    return opts.runtime.runOrcaJson(args, opts)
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
    if (opts.signal?.aborted) {
      resolve(null)
      return
    }
    const child = spawn(spec.command, spec.args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd: os.tmpdir(),
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: cleanEnv
    })
    const chunks: Buffer[] = []
    let bytes = 0
    const MAX_JSON_BYTES = 16 * 1024 * 1024
    let settled = false
    const finish = (val: Record<string, unknown> | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve(val)
    }
    const onAbort = () => {
      child.kill()
      finish(null)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, timeout)
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_JSON_BYTES) {
        child.kill()
        finish(null)
        return
      }
      chunks.push(chunk)
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null)
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        finish(parsed?.ok ? parsed : null)
      } catch {
        finish(null)
      }
    })
  })
}

export function runSshCommandAsync(
  sshTarget: string,
  remoteCommand: string,
  opts: { timeoutMs?: number; signal?: AbortSignal; runtime?: SourcesRuntime | null } = {}
): Promise<SshExecResult> {
  const timeoutMs = opts.timeoutMs ?? 5000
  if (opts.runtime?.runSshCommand) {
    return opts.runtime.runSshCommand(sshTarget, remoteCommand, timeoutMs)
  }
  const cleanTarget = sanitizeSshTarget(sshTarget)
  if (!cleanTarget) {
    return Promise.resolve({ ok: false, code: -1, stdout: '', stderr: 'Invalid SSH host target' })
  }
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ ok: false, code: -1, stdout: '', stderr: 'Cancelled' })
      return
    }
    const child = spawn(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-T', '--', cleanTarget, remoteCommand],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    )
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let settled = false
    const finish = (result: SshExecResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = () => {
      child.kill()
      finish({ ok: false, code: 130, stdout: '', stderr: 'Cancelled' })
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, code: 124, stdout: '', stderr: 'SSH command timed out' })
    }, timeoutMs)
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > 2 * 1024 * 1024) {
        child.kill()
        finish({ ok: false, code: 3, stdout: '', stderr: 'Output exceeds discovery limit' })
        return
      }
      stdoutChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk)
    })
    child.on('error', (err) => finish({ ok: false, code: 1, stdout: '', stderr: err.message }))
    child.on('close', (code) => {
      finish({
        ok: code === 0,
        code: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      })
    })
  })
}

export async function acquireLocalFileToStage(opts: {
  filePath: string
  writer: StagedWriter
  maxBytes: number
  signal?: AbortSignal
}): Promise<{ size: number }> {
  const st = await fs.stat(opts.filePath)
  if (!st.isFile()) {
    throw new Error('Path is not a regular file')
  }
  if (opts.maxBytes > 0 && st.size > opts.maxBytes) {
    const err = new Error('File exceeds configured storage capacity') as NodeJS.ErrnoException
    err.code = 'EFBIG'
    throw err
  }
  const stream = createReadStream(opts.filePath)
  const size = await pipeReadableToTarget(stream, opts.writer, {
    signal: opts.signal,
    maxBytes: opts.maxBytes
  })
  return { size }
}

export async function acquireSshFileToStage(opts: {
  sshTarget: string
  remotePath: string
  writer: StagedWriter
  maxBytes: number
  idleTimeoutMs?: number
  signal?: AbortSignal
  runtime?: SourcesRuntime | null
}): Promise<{ size: number }> {
  const cleanTarget = sanitizeSshTarget(opts.sshTarget)
  if (!cleanTarget) {
    throw new Error('Invalid or unknown SSH target')
  }
  const cmd = buildSshReadFileCommand(opts.remotePath, opts.maxBytes)

  // Support mock SSH runners cleanly in tests
  if (opts.runtime?.runSshCommand) {
    const res = await opts.runtime.runSshCommand(cleanTarget, cmd, opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)
    if (res.code === 3) {
      const err = new Error('File exceeds configured storage capacity') as NodeJS.ErrnoException
      err.code = 'EFBIG'
      throw err
    }
    if (!res.ok) {
      throw new Error(res.stderr.trim() || `exit ${res.code ?? 'unknown'}`)
    }
    const buf = Buffer.from(res.stdout, 'utf8')
    if (opts.maxBytes > 0 && buf.length > opts.maxBytes) {
      const err = new Error('File exceeds configured storage capacity') as NodeJS.ErrnoException
      err.code = 'EFBIG'
      throw err
    }
    await opts.writer.write(buf)
    return { size: buf.length }
  }

  const idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      const err = new Error('Cancelled')
      err.name = 'AbortError'
      reject(err)
      return
    }
    const child = spawn(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-T', '--', cleanTarget, cmd],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    )
    const stderrChunks: Buffer[] = []
    let bytes = 0
    let failed: Error | null = null
    let settled = false
    let writeChain = Promise.resolve()

    let idleTimer: ReturnType<typeof setTimeout>
    const resetIdle = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        failed = new Error('SSH stream idle timeout')
        child.kill()
      }, idleMs)
    }
    const onAbort = () => {
      const err = new Error('Operation cancelled')
      err.name = 'AbortError'
      failed = err
      child.kill()
    }
    const finish = (err: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(idleTimer)
      opts.signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve({ size: bytes })
    }

    idleTimer = setTimeout(() => {
      failed = new Error('SSH stream idle timeout')
      child.kill()
    }, idleMs)
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      if (failed) return
      resetIdle()
      bytes += chunk.length
      if (opts.maxBytes > 0 && bytes > opts.maxBytes) {
        const err = new Error('File exceeds configured storage capacity') as NodeJS.ErrnoException
        err.code = 'EFBIG'
        failed = err
        child.kill()
        return
      }
      child.stdout?.pause()
      writeChain = writeChain
        .then(() => opts.writer.write(chunk))
        .then(() => {
          if (!failed) child.stdout?.resume()
        })
        .catch((writeErr) => {
          failed = writeErr instanceof Error ? writeErr : new Error(String(writeErr))
          child.kill()
        })
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk)
    })
    child.on('error', (err) => {
      failed = err
      finish(err)
    })
    child.on('close', (code) => {
      void writeChain.then(() => {
        if (failed) {
          finish(failed)
          return
        }
        if (code === 3) {
          const err = new Error('File exceeds configured storage capacity') as NodeJS.ErrnoException
          err.code = 'EFBIG'
          finish(err)
          return
        }
        if (code !== 0) {
          const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
          finish(new Error(stderr || `exit ${code ?? 'unknown'}`))
          return
        }
        finish(null)
      })
    })
  })
}

function clipboardReadCommands(): Array<[string, string[]]> {
  if (process.platform === 'darwin') return [['pbpaste', []]]
  if (process.platform === 'win32') {
    return [['powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw']]]
  }
  return [
    ['wl-paste', ['-n', '--primary']],
    ['xclip', ['-selection', 'primary', '-o']],
    ['wl-paste', ['-n']],
    ['xclip', ['-selection', 'clipboard', '-o']],
    ['xsel', ['--clipboard', '--output']]
  ]
}

function clipboardWriteCommands(): Array<[string, string[]]> {
  if (process.platform === 'darwin') return [['pbcopy', []]]
  if (process.platform === 'win32') return [['clip', []]]
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard', '-i']],
    ['xsel', ['--clipboard', '--input']]
  ]
}

/** Streams system clipboard directly into StagedWriter using async spawn (zero blocking spawnSync). */
export async function acquireClipboardToStage(opts: {
  writer: StagedWriter
  locale: UiLocale
  maxBytes: number
  signal?: AbortSignal
  runtime?: SourcesRuntime | null
}): Promise<{ ok: boolean; size?: number; error?: string }> {
  if (opts.runtime?.readClipboard) {
    const res = await opts.runtime.readClipboard(opts.locale, opts.signal)
    if (!res.ok) return { ok: false, error: res.error || t(opts.locale, 'worker.error.clipboardRead') }
    const text = res.text || ''
    if (!text.trim()) return { ok: false, error: t(opts.locale, 'worker.error.clipboardEmpty') }
    const buf = Buffer.from(text, 'utf8')
    if (opts.maxBytes > 0 && buf.length > opts.maxBytes) {
      const err = new Error('Clipboard exceeds storage capacity') as NodeJS.ErrnoException
      err.code = 'EFBIG'
      throw err
    }
    await opts.writer.write(buf)
    return { ok: true, size: buf.length }
  }

  const cmds = clipboardReadCommands()
  const useTempCapture = cmds.length > 1
  let sawEmptySuccess = false
  for (const [cmd, args] of cmds) {
    if (opts.signal?.aborted) return { ok: false, error: t(opts.locale, 'worker.error.cancelled') }
    const tmpPath = useTempCapture
      ? path.join(os.tmpdir(), `sharepod-clip-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}.tmp`)
      : ''
    let tmpHandle: fs.FileHandle | null = null
    if (tmpPath) {
      try {
        tmpHandle = await fs.open(tmpPath, 'wx', 0o600)
      } catch {
        continue
      }
    }
    const writeChunk = async (chunk: Buffer) => {
      if (tmpHandle) {
        let offset = 0
        while (offset < chunk.length) {
          const { bytesWritten } = await tmpHandle.write(chunk, offset, chunk.length - offset)
          if (bytesWritten <= 0) throw new Error('Short write returned 0 bytes')
          offset += bytesWritten
        }
      } else {
        await opts.writer.write(chunk)
      }
    }
    try {
      const outcome = await new Promise<{ status: 'data'; bytes: number } | { status: 'empty' } | { status: 'failed' } | { status: 'tooLarge' }>(
        (resolve) => {
          let bytes = 0
          let nonWs = false
          let failed = false
          let tooLarge = false
          let settled = false
          let writeChain = Promise.resolve()
          const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
          let timer = setTimeout(() => {
            failed = true
            child.kill()
          }, CLIPBOARD_READ_IDLE_MS)
          const resetIdle = () => {
            clearTimeout(timer)
            timer = setTimeout(() => {
              failed = true
              child.kill()
            }, CLIPBOARD_READ_IDLE_MS)
          }
          const onAbort = () => {
            failed = true
            child.kill()
          }
          const finish = (res: { status: 'data'; bytes: number } | { status: 'empty' } | { status: 'failed' } | { status: 'tooLarge' }) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            opts.signal?.removeEventListener('abort', onAbort)
            resolve(res)
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true })

          child.stdout?.on('data', (chunk: Buffer) => {
            if (failed || tooLarge) return
            resetIdle()
            bytes += chunk.length
            if (!nonWs && /\S/.test(chunk.toString('utf8'))) nonWs = true
            if (opts.maxBytes > 0 && bytes > opts.maxBytes) {
              tooLarge = true
              child.kill()
              return
            }
            child.stdout?.pause()
            writeChain = writeChain
              .then(() => writeChunk(chunk))
              .then(() => {
                if (!failed && !tooLarge) child.stdout?.resume()
              })
              .catch(() => {
                failed = true
                child.kill()
              })
          })
          child.on('error', () => finish({ status: 'failed' }))
          child.on('close', (code) => {
            void writeChain.then(() => {
              if (tooLarge) finish({ status: 'tooLarge' })
              else if (failed || code !== 0) finish({ status: 'failed' })
              else if (nonWs && bytes > 0) finish({ status: 'data', bytes })
              else finish({ status: 'empty' })
            })
          })
        }
      )
      if (tmpHandle) {
        await tmpHandle.close().catch(() => {})
        tmpHandle = null
      }
      if (outcome.status === 'tooLarge') {
        const err = new Error('Clipboard exceeds storage capacity') as NodeJS.ErrnoException
        err.code = 'EFBIG'
        throw err
      }
      if (outcome.status === 'data') {
        if (tmpPath) {
          const rs = createReadStream(tmpPath)
          await pipeReadableToTarget(rs, opts.writer, { signal: opts.signal, maxBytes: opts.maxBytes })
        }
        return { ok: true, size: outcome.bytes }
      }
      if (outcome.status === 'empty') sawEmptySuccess = true
    } finally {
      await tmpHandle?.close().catch(() => {})
      if (tmpPath) await fs.rm(tmpPath, { force: true }).catch(() => {})
    }
  }
  if (sawEmptySuccess) return { ok: false, error: t(opts.locale, 'worker.error.clipboardEmpty') }
  return { ok: false, error: t(opts.locale, 'worker.error.clipboardRead') }
}

/** Writes text to system clipboard using async spawn (zero blocking spawnSync). */
export async function writeSystemClipboardAsync(
  text: string,
  locale: UiLocale,
  opts: { signal?: AbortSignal; runtime?: SourcesRuntime | null } = {}
): Promise<{ ok: boolean; error?: string }> {
  if (opts.runtime?.writeClipboard) {
    return opts.runtime.writeClipboard(text, locale, opts.signal)
  }
  for (const [cmd, args] of clipboardWriteCommands()) {
    if (opts.signal?.aborted) return { ok: false, error: t(locale, 'worker.error.cancelled') }
    const ok = await new Promise<boolean>((resolve) => {
      let settled = false
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      const timer = setTimeout(() => {
        child.kill()
        finish(false)
      }, CLIPBOARD_WRITE_IDLE_MS)
      const onAbort = () => {
        child.kill()
        finish(false)
      }
      const finish = (val: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        resolve(val)
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      child.on('error', () => finish(false))
      child.stdin?.on('error', () => {})
      child.on('close', (code) => finish(code === 0))
      try {
        child.stdin?.end(text, 'utf8')
      } catch {
        finish(false)
      }
    })
    if (ok) return { ok: true }
  }
  return { ok: false, error: t(locale, 'worker.error.clipboardWrite') }
}

export async function readTerminalOutput(opts: {
  orca: OrcaWorkerApi
  terminalId: string
  maxLines?: number
  environmentId?: string
  activeHostEnvironmentId?: string
  signal?: AbortSignal
  runtime?: SourcesRuntime | null
}): Promise<{ text: string; truncated: boolean }> {
  const cleanTerminalId = sanitizeTerminalId(opts.terminalId)
  if (!cleanTerminalId) throw new Error('Invalid terminal id')
  const maxLines = Math.min(2000, Math.max(20, opts.maxLines || 300))
  const explicitEnv = sanitizeEnvironmentSelector(opts.environmentId)

  const readViaCli = async (envId: string): Promise<{ lines: string[]; truncated: boolean } | null> => {
    const parsed = await runOrcaJsonAsync(
      ['terminal', 'read', '--terminal', cleanTerminalId, '--limit', String(maxLines)],
      { environmentId: envId, timeout: 8000, signal: opts.signal, runtime: opts.runtime }
    )
    const term = (parsed?.result as { terminal?: { tail?: unknown; truncated?: unknown } } | undefined)?.terminal
    if (!term || !Array.isArray(term.tail)) return null
    return {
      lines: term.tail.map((l) => String(l)),
      truncated: Boolean(term.truncated)
    }
  }

  let result: { lines: string[]; truncated: boolean } | null = null
  if (explicitEnv && explicitEnv !== 'local') {
    result = await readViaCli(explicitEnv)
    if (!result) {
      throw new Error(`Failed to read remote terminal on environment ${explicitEnv}`)
    }
  } else {
    try {
      const res = await opts.orca.host.call('terminal.read', { terminalId: cleanTerminalId, maxLines })
      result = { lines: res.lines || [], truncated: Boolean((res as { truncated?: boolean }).truncated) }
    } catch (hostErr) {
      if (opts.activeHostEnvironmentId) {
        result = await readViaCli(opts.activeHostEnvironmentId)
      }
      if (!result) throw hostErr
    }
  }

  return {
    text: (result?.lines || []).join('\n').trim(),
    truncated: Boolean(result?.truncated)
  }
}
