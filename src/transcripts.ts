// Local-only best-effort transcript compatibility adapters (NOT documented Orca APIs)
// + 2-phase streaming Markdown & turns.json exporter with 4 MiB per-line safety cap.
import crypto from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { buildSessionProbeOrder, findHostById, isLocalSessionExecution, sanitizeEnvironmentSelector } from './hosts'
import { t, type UiLocale } from './i18n'
import type { ChatTurn, HostInfo } from './protocol'
import type { ShareStore, StagedWriter } from './share-store'
import { runOrcaJsonAsync, safeSegment, type SourcesRuntime } from './sources'

export const MAX_TRANSCRIPT_LINE_BYTES = 4 * 1024 * 1024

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
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_TRANSCRIPT_LINE_BYTES) {
      throw new Error('TRANSCRIPT_LINE_TOO_LONG')
    }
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
  const header = formatChatHeader(opts.title, opts.agent, opts.sessionId, opts.turns.length, locale, opts.hostName)
  if (!opts.turns.length) {
    return `${header}${t(locale, 'worker.md.noMessages')}\n`
  }
  const blocks = opts.turns.map((m) => {
    const label = m.role === 'user' ? '### 👤 User' : '### 🤖 Assistant'
    return `${label}\n\n${m.text}\n`
  })
  return header + blocks.join('\n---\n\n')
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

function formatChatHeader(
  title: string,
  agent: string,
  sessionId: string,
  count: number,
  locale: UiLocale,
  hostName?: string
): string {
  const metaBase = t(locale, 'worker.md.chatMeta', { agent, sessionId, count })
  const metaLine = hostName ? `${metaBase} · ${t(locale, 'worker.md.chatHostMeta', { host: hostName })}` : metaBase
  return [`# ${t(locale, 'worker.md.chatTitle', { title })}`, '', `> ${metaLine}`, '', '---', ''].join('\n')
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

async function writeFullBuffer(handle: fs.FileHandle, buf: Buffer): Promise<void> {
  let offset = 0
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset)
    if (bytesWritten <= 0) throw new Error('Short write returned 0 bytes')
    offset += bytesWritten
  }
}

function collapseWs(s: string): string {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

/** Yields decoded UTF-8 lines enforcing a strict 4 MiB byte cap per line (O(lineSize) memory). */
async function* iterateBoundedLines(filePath: string, maxLineBytes = MAX_TRANSCRIPT_LINE_BYTES, signal?: AbortSignal): AsyncGenerator<string> {
  const stream = createReadStream(filePath)
  let carry: Buffer = Buffer.alloc(0)
  try {
    for await (const raw of stream) {
      if (signal?.aborted) {
        const err = new Error('Operation cancelled')
        err.name = 'AbortError'
        throw err
      }
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as string, 'utf8')
      let start = 0
      while (true) {
        const nl = chunk.indexOf(0x0a, start)
        if (nl < 0) break
        const part = chunk.subarray(start, nl)
        if (carry.length + part.length > maxLineBytes) {
          const err = new Error('TRANSCRIPT_LINE_TOO_LONG') as NodeJS.ErrnoException
          err.code = 'TRANSCRIPT_LINE_TOO_LONG'
          throw err
        }
        const lineBuf = carry.length > 0 ? Buffer.concat([carry, part]) : part
        carry = Buffer.alloc(0)
        yield lineBuf.toString('utf8')
        start = nl + 1
      }
      const tail = chunk.subarray(start)
      if (tail.length > 0) {
        if (carry.length + tail.length > maxLineBytes) {
          const err = new Error('TRANSCRIPT_LINE_TOO_LONG') as NodeJS.ErrnoException
          err.code = 'TRANSCRIPT_LINE_TOO_LONG'
          throw err
        }
        carry = carry.length > 0 ? Buffer.concat([carry, tail]) : Buffer.from(tail)
      }
    }
    if (carry.length > 0) {
      yield carry.toString('utf8')
    }
  } finally {
    if (!stream.destroyed) stream.destroy()
  }
}

function parseAgyLine(line: string): ChatTurn | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return null
  }
  if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
    const cleaned = cleanUserRequestContent(obj.content)
    if (cleaned) return { role: 'user', text: cleaned }
  } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
    return { role: 'assistant', text: obj.content.trim() }
  }
  return null
}

async function findAgyGuiTranscriptPath(paneKey?: string, extraAppDataDirs?: string[]): Promise<string | null> {
  if (!paneKey || !paneKey.includes(':')) return null
  const suffix = paneKey.split(':').pop()?.replace(/-/g, '').trim()
  if (!suffix || !/^[a-f0-9]{16,64}$/i.test(suffix)) return null

  for (const base of extraAppDataDirs ?? getOrcaAppDataDirs()) {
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
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.mtime - a.mtime)
      return candidates[0].file
    }
  }
  return null
}

async function findTerminalAgyCliTranscriptPath(opts: {
  lastAssistantMessage?: string
  title?: string
  extraBrainDirs?: string[]
  signal?: AbortSignal
}): Promise<string | null> {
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
      for await (const line of iterateBoundedLines(cand.file, MAX_TRANSCRIPT_LINE_BYTES, opts.signal)) {
        const turn = parseAgyLine(line)
        if (!turn) continue
        if (anchor.length >= 12) {
          if (turn.role === 'assistant' && collapseWs(turn.text).includes(anchor)) return cand.file
        } else if (titleAnchor.length >= 4) {
          if (collapseWs(turn.text).includes(titleAnchor)) return cand.file
        }
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err
      // Skip unreadable or oversized unrelated transcript files while scanning
    }
  }
  return null
}

export async function tryReadTerminalAgyCliTranscript(opts: {
  lastAssistantMessage?: string
  title?: string
  extraBrainDirs?: string[]
}): Promise<ChatTurn[] | null> {
  const filePath = await findTerminalAgyCliTranscriptPath(opts)
  if (!filePath) return null
  const turns: ChatTurn[] = []
  for await (const line of iterateBoundedLines(filePath)) {
    const turn = parseAgyLine(line)
    if (turn) turns.push(turn)
  }
  return turns.length > 0 ? turns : null
}

export interface ExportedChatResult {
  title: string
  agent: string
  sessionId: string
  messageCount: number
  hostName?: string
  suggestedFilename: string
  markdownSize: number
}

/**
 * 4-tier conversation lookup + 2-phase streaming exporter:
 * Phase 1: streams turns to temp NDJSON (tracked inside store staging budget) + streams turns.json sidecar.
 * Phase 2: streams deterministic Markdown header (exact count) + turns into StagedWriter.
 */
export async function resolveAndStreamChatToStage(opts: {
  sessionId: string
  title?: string
  agent?: string
  limit?: number
  environmentId?: string
  hostId?: string
  hostName?: string
  paneKey?: string
  hosts: HostInfo[]
  activeHost?: HostInfo
  locale: UiLocale
  store: ShareStore
  writer: StagedWriter
  signal?: AbortSignal
  runtime?: SourcesRuntime | null
  pairedNegativeCache?: Map<string, number>
  pairedNegativeCacheMs?: number
}): Promise<ExportedChatResult> {
  const cleanId = normalizeSessionId(opts.sessionId)
  if (!cleanId) {
    throw new Error(t(opts.locale, 'worker.error.invalidSessionId'))
  }

  const explicitEnv = sanitizeEnvironmentSelector(opts.environmentId)
  const probeOrder = buildSessionProbeOrder({
    explicitEnvironmentId: explicitEnv || undefined,
    explicitHostId: opts.hostId,
    activeHost: opts.activeHost,
    hosts: opts.hosts
  })

  const limit = Math.min(100, Math.max(1, opts.limit || 100))
  const negCacheMs = opts.pairedNegativeCacheMs ?? 30_000
  let resolvedTitle = opts.title || cleanId.slice(0, 8)
  let resolvedAgent = opts.agent || 'agent'
  let resolvedHostName = opts.hostName || ''
  let transcriptFilePath: string | null = null
  let memoryTurns: ChatTurn[] | null = null
  let fallbackCandidate: {
    title: string
    agent: string
    hostName: string
    lastAssistantMessage: string
    isLocal: boolean
  } | null = null

  for (const envId of probeOrder) {
    if (opts.signal?.aborted) {
      const err = new Error('Operation cancelled')
      err.name = 'AbortError'
      throw err
    }
    if (!explicitEnv && envId !== 'local' && opts.pairedNegativeCache) {
      const failedAt = opts.pairedNegativeCache.get(envId)
      if (failedAt && Date.now() - failedAt < negCacheMs) continue
    }

    const shown = await runOrcaJsonAsync(['agent', 'show', cleanId], {
      environmentId: envId,
      timeout: 6000,
      signal: opts.signal,
      runtime: opts.runtime
    })
    if (!shown && envId !== 'local') continue
    if (shown && envId !== 'local') opts.pairedNegativeCache?.delete(envId)

    const places = (shown?.result as { places?: Array<Record<string, unknown>> } | undefined)?.places
    const place = Array.isArray(places) && places.length > 0 ? places[0] : undefined
    const paneKey = (typeof place?.paneKey === 'string' && place.paneKey) || (envId === probeOrder[0] ? opts.paneKey : undefined)
    const lastAssistantMessage = typeof place?.lastAssistantMessage === 'string' ? place.lastAssistantMessage : ''
    const placeHostId = typeof place?.hostId === 'string' ? place.hostId : undefined
    const title = opts.title || (typeof place?.title === 'string' && place.title) || cleanId.slice(0, 8)
    let agent = opts.agent || (typeof place?.agent === 'string' && place.agent) || 'agent'

    const isLocal = isLocalSessionExecution({
      environmentId: envId,
      placeHostId,
      inputHostId: opts.hostId
    })

    let candidateHostName = opts.hostName || ''
    if (!candidateHostName && !isLocal) {
      if (envId !== 'local') {
        candidateHostName = findHostById(opts.hosts, `runtime:${envId}`).name
      } else if (placeHostId) {
        candidateHostName = findHostById(opts.hosts, placeHostId).name
      }
    }

    if (lastAssistantMessage.trim() && !fallbackCandidate) {
      fallbackCandidate = {
        title,
        agent,
        hostName: isLocal ? '' : candidateHostName,
        lastAssistantMessage,
        isLocal
      }
    }

    // Tier 1 & 2: local-only best-effort Antigravity transcript adapters
    if (isLocal && agent === 'antigravity') {
      if (paneKey) transcriptFilePath = await findAgyGuiTranscriptPath(paneKey, opts.runtime?.agyAppDataDirs)
      if (!transcriptFilePath) {
        transcriptFilePath = await findTerminalAgyCliTranscriptPath({
          lastAssistantMessage,
          title,
          extraBrainDirs: opts.runtime?.agyCliBrainDirs,
          signal: opts.signal
        })
      }
      if (transcriptFilePath) {
        resolvedTitle = title
        resolvedAgent = agent
        resolvedHostName = ''
        break
      }
    }

    // Tier 3: official `orca agent read <id> --limit 100`
    const parsed = await runOrcaJsonAsync(['agent', 'read', cleanId, '--limit', String(limit)], {
      environmentId: envId,
      timeout: 8000,
      signal: opts.signal,
      runtime: opts.runtime
    })
    const result = parsed?.result as { agent?: unknown; entries?: Array<Record<string, unknown>> } | undefined
    if (result && typeof result.agent === 'string' && result.agent.trim() && agent === 'agent') {
      agent = result.agent.trim()
    }
    if (result && Array.isArray(result.entries)) {
      const extracted = extractConversationTurns(result.entries)
      if (extracted.length > 0) {
        resolvedTitle = title
        resolvedAgent = agent
        resolvedHostName = isLocal ? '' : candidateHostName
        memoryTurns = extracted
        break
      }
    }

    if (place) break
  }

  // Tier 4: graceful fallback to lastAssistantMessage
  if (!transcriptFilePath && (!memoryTurns || memoryTurns.length === 0) && fallbackCandidate) {
    resolvedTitle = fallbackCandidate.title
    resolvedAgent = fallbackCandidate.agent
    resolvedHostName = fallbackCandidate.hostName
    const noteKey = fallbackCandidate.isLocal ? 'worker.md.fallbackNote' : 'worker.md.fallbackNoteRemote'
    memoryTurns = [
      {
        role: 'assistant',
        text: `${fallbackCandidate.lastAssistantMessage.trim()}\n\n${t(opts.locale, noteKey)}`
      }
    ]
  }

  if (!transcriptFilePath && (!memoryTurns || memoryTurns.length === 0)) {
    throw new Error(t(opts.locale, 'worker.error.readChatFailed', { id: cleanId }))
  }

  // 2-phase streaming export into StagedWriter (temp NDJSON accounted in staging budget!)
  let messageCount = 0
  let markdownSize = 0
  const hostOpt = resolvedHostName ? resolvedHostName : undefined

  if (transcriptFilePath) {
    const stagingDir = path.join(opts.store.getSnapshot().directory, '.staging')
    await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 }).catch(() => {})
    const tmpNdjsonPath = path.join(stagingDir, `turns-${crypto.randomBytes(12).toString('hex')}.ndjson`)
    const stagingRes = await opts.store.reserveExternalStaging(0, opts.store.getSnapshot().directory)
    let tmpBytes = 0
    let tmpHandle: fs.FileHandle | null = null
    try {
      tmpHandle = await fs.open(tmpNdjsonPath, 'wx', 0o600)
      // Phase 1: stream parsed turns to temp NDJSON + turns.json sidecar (defer '[' until first valid turn so tier-4 fallback stays valid JSON!)
      let first = true
      for await (const rawLine of iterateBoundedLines(transcriptFilePath, MAX_TRANSCRIPT_LINE_BYTES, opts.signal)) {
        const turn = parseAgyLine(rawLine)
        if (!turn) continue
        const ndLine = `${JSON.stringify(turn)}\n`
        const ndBuf = Buffer.from(ndLine, 'utf8')
        tmpBytes += ndBuf.length
        stagingRes.update(tmpBytes)
        await writeFullBuffer(tmpHandle, ndBuf)
        if (first) {
          await opts.writer.writeTurns(`[${JSON.stringify(turn)}`)
          first = false
        } else {
          await opts.writer.writeTurns(`,${JSON.stringify(turn)}`)
        }
        messageCount += 1
      }
      if (!first) {
        await opts.writer.writeTurns(']')
      }
      await tmpHandle.close()
      tmpHandle = null

      if (messageCount === 0) {
        if (fallbackCandidate) {
          const noteKey = fallbackCandidate.isLocal ? 'worker.md.fallbackNote' : 'worker.md.fallbackNoteRemote'
          memoryTurns = [
            { role: 'assistant', text: `${fallbackCandidate.lastAssistantMessage.trim()}\n\n${t(opts.locale, noteKey)}` }
          ]
        } else {
          throw new Error(t(opts.locale, 'worker.error.readChatFailed', { id: cleanId }))
        }
      } else {
        // Phase 2: stream deterministic header (with exact messageCount) + Markdown turns
        const header = formatChatHeader(resolvedTitle, resolvedAgent, cleanId, messageCount, opts.locale, hostOpt)
        const headerBuf = Buffer.from(header, 'utf8')
        await opts.writer.write(headerBuf)
        markdownSize += headerBuf.length

        const rl = readline.createInterface({
          input: createReadStream(tmpNdjsonPath, { encoding: 'utf8' }),
          crlfDelay: Infinity
        })
        let turnIdx = 0
        try {
          for await (const line of rl) {
            if (!line) continue
            if (opts.signal?.aborted) {
              const err = new Error('Operation cancelled')
              err.name = 'AbortError'
              throw err
            }
            const turn = JSON.parse(line) as ChatTurn
            const prefix = turnIdx > 0 ? '\n---\n\n' : ''
            const label = turn.role === 'user' ? '### 👤 User' : '### 🤖 Assistant'
            const block = `${prefix}${label}\n\n${turn.text}\n`
            const blockBuf = Buffer.from(block, 'utf8')
            await opts.writer.write(blockBuf)
            markdownSize += blockBuf.length
            turnIdx += 1
          }
        } finally {
          rl.close()
        }
      }
    } finally {
      await tmpHandle?.close().catch(() => {})
      await fs.rm(tmpNdjsonPath, { force: true }).catch(() => {})
      stagingRes.release()
    }
  }

  if (memoryTurns && memoryTurns.length > 0 && messageCount === 0) {
    messageCount = memoryTurns.length
    await opts.writer.writeTurns(JSON.stringify(memoryTurns))
    const header = formatChatHeader(resolvedTitle, resolvedAgent, cleanId, messageCount, opts.locale, hostOpt)
    const headerBuf = Buffer.from(header, 'utf8')
    await opts.writer.write(headerBuf)
    markdownSize += headerBuf.length
    for (let i = 0; i < memoryTurns.length; i++) {
      const m = memoryTurns[i]
      const prefix = i > 0 ? '\n---\n\n' : ''
      const label = m.role === 'user' ? '### 👤 User' : '### 🤖 Assistant'
      const buf = Buffer.from(`${prefix}${label}\n\n${m.text}\n`, 'utf8')
      await opts.writer.write(buf)
      markdownSize += buf.length
    }
  }

  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const hms = `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  const suggestedFilename = `${hms}-${safeSegment(resolvedTitle, 'chat').slice(0, 36)}.md`

  return {
    title: resolvedTitle,
    agent: resolvedAgent,
    sessionId: cleanId,
    messageCount,
    ...(hostOpt ? { hostName: hostOpt } : {}),
    suggestedFilename,
    markdownSize
  }
}
