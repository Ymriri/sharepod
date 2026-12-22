// Pure multi-host parsing, discovery merging, routing, and safe SSH command helpers.
import path from 'node:path'
import type { HostInfo, HostKind, RecentFileItem } from './protocol'

export interface ParsedHostId {
  hostId: string
  kind: HostKind
  environmentId?: string
  sshTargetId?: string
}

export function sanitizeEnvironmentSelector(raw?: string | null): string {
  const cleaned = String(raw || '').trim()
  if (!cleaned || cleaned.startsWith('-') || /[\u0000-\u001f\u007f&|<>^%!"()]/.test(cleaned)) {
    return ''
  }
  if (cleaned.length > 160) return ''
  return cleaned
}

export function sanitizeSshTarget(raw?: string | null): string {
  const cleaned = String(raw || '').trim()
  if (!cleaned || cleaned.startsWith('-')) return ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(cleaned)) return ''
  return cleaned
}

export function sanitizeTerminalId(raw?: string | null): string {
  const cleaned = String(raw || '').trim()
  if (!cleaned || cleaned.startsWith('-') || /[\s\u0000-\u001f\u007f&|<>^%!"()]/.test(cleaned)) {
    return ''
  }
  if (cleaned.length > 200) return ''
  return cleaned
}

export function shellSingleQuote(raw: string): string {
  if (/[\u0000\r\n]/.test(raw)) {
    throw new Error('Unsafe control characters in remote path')
  }
  return `'${raw.replace(/'/g, "'\\''")}'`
}

export function buildCleanOrcaEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const blocked = new Set(['orca_environment', 'orca_pairing_code', 'orca_remote_pairing', 'electron_run_as_node'])
  const next: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (blocked.has(key.toLowerCase())) continue
    next[key] = value
  }
  return next
}

export function parseWorkspaceHostId(rawHostId?: string | null): ParsedHostId {
  const raw = String(rawHostId || '').trim()
  if (!raw || raw === 'local') {
    return { hostId: 'local', kind: 'local' }
  }
  if (raw.startsWith('runtime:')) {
    const envId = sanitizeEnvironmentSelector(raw.slice('runtime:'.length))
    if (envId) {
      return { hostId: `runtime:${envId}`, kind: 'environment', environmentId: envId }
    }
    // Fail closed: keep non-local classification without exposing an unsafe CLI selector
    return { hostId: 'runtime:invalid', kind: 'environment' }
  }
  if (raw.startsWith('ssh:')) {
    const targetId = raw.slice('ssh:'.length).trim()
    if (targetId && !targetId.startsWith('-') && !/[\u0000-\u001f\u007f]/.test(targetId)) {
      return { hostId: `ssh:${targetId}`, kind: 'ssh', sshTargetId: targetId }
    }
    return { hostId: 'ssh:invalid', kind: 'ssh' }
  }
  if (raw.startsWith('ssh-')) {
    if (!/[\u0000-\u001f\u007f]/.test(raw)) {
      return { hostId: `ssh:${raw}`, kind: 'ssh', sshTargetId: raw }
    }
    return { hostId: 'ssh:invalid', kind: 'ssh' }
  }
  // Treat unrecognized non-local host identifiers conservatively as paired runtime ids if safe
  const fallbackEnv = sanitizeEnvironmentSelector(raw)
  if (fallbackEnv) {
    return { hostId: `runtime:${fallbackEnv}`, kind: 'environment', environmentId: fallbackEnv }
  }
  return { hostId: 'local', kind: 'local' }
}

function parseSelectorEnvironmentValue(selector: unknown): string {
  if (typeof selector !== 'string') return ''
  const m = selector.match(/--environment\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
  return sanitizeEnvironmentSelector(m?.[1] || m?.[2] || m?.[3] || '')
}

function parseSelectorSshId(selector: unknown): string {
  if (typeof selector !== 'string') return ''
  const m = selector.match(/--host\s+ssh:([^\s"']+)/)
  return (m?.[1] || '').trim()
}

export function mergeDiscoveredHosts(input: {
  hostListRows?: Array<Record<string, unknown>>
  environmentRows?: Array<Record<string, unknown>>
  workspaceRows?: Array<{ hostId?: string | null }>
  omittedHostIds?: string[]
}): HostInfo[] {
  const byId = new Map<string, HostInfo>()

  const upsert = (entry: HostInfo) => {
    const prev = byId.get(entry.hostId)
    if (!prev) {
      byId.set(entry.hostId, entry)
      return
    }
    const betterName =
      entry.name && entry.name !== entry.hostId && entry.name !== entry.environmentId && entry.name !== entry.sshTargetId
        ? entry.name
        : prev.name
    byId.set(entry.hostId, {
      ...prev,
      ...entry,
      name: betterName || prev.name || entry.name,
      ...(entry.connected !== undefined ? { connected: entry.connected } : prev.connected !== undefined ? { connected: prev.connected } : {}),
      ...(entry.environmentId ? { environmentId: entry.environmentId } : prev.environmentId ? { environmentId: prev.environmentId } : {}),
      ...(entry.sshTargetId ? { sshTargetId: entry.sshTargetId } : prev.sshTargetId ? { sshTargetId: prev.sshTargetId } : {})
    })
  }

  // Always include local host baseline
  upsert({ hostId: 'local', kind: 'local', name: 'local', connected: true })

  for (const row of input.hostListRows || []) {
    const kind = String(row.kind || '').toLowerCase()
    const rawId = typeof row.id === 'string' ? row.id.trim() : ''
    const rawName = typeof row.name === 'string' ? row.name.trim() : ''
    const machineName = typeof row.machineName === 'string' ? row.machineName.trim() : ''
    const connected = typeof row.connected === 'boolean' ? row.connected : undefined

    if (kind === 'local') {
      upsert({
        hostId: 'local',
        kind: 'local',
        name: machineName || rawName || 'local',
        connected: true
      })
    } else if (
      kind === 'environment' ||
      kind === 'paired' ||
      kind === 'remote' ||
      Boolean(parseSelectorEnvironmentValue(row.selector))
    ) {
      const envId =
        sanitizeEnvironmentSelector(rawId.replace(/^runtime:/, '')) ||
        parseSelectorEnvironmentValue(row.selector)
      if (!envId || envId === 'local') continue
      upsert({
        hostId: `runtime:${envId}`,
        kind: 'environment',
        name: rawName || envId,
        environmentId: envId,
        ...(connected !== undefined ? { connected } : {})
      })
    } else if (kind === 'ssh') {
      const targetId = rawId.replace(/^ssh:/, '') || parseSelectorSshId(row.selector)
      if (!targetId) continue
      upsert({
        hostId: `ssh:${targetId}`,
        kind: 'ssh',
        name: rawName || targetId,
        sshTargetId: targetId,
        ...(connected !== undefined ? { connected } : {})
      })
    }
  }

  for (const row of input.environmentRows || []) {
    const rawEnvId =
      typeof row.id === 'string'
        ? row.id
        : typeof row.environmentId === 'string'
          ? row.environmentId
          : typeof row.name === 'string'
            ? row.name
            : ''
    const envId = sanitizeEnvironmentSelector(rawEnvId.replace(/^runtime:/, ''))
    if (!envId || envId === 'local') continue
    const displayName =
      (typeof row.name === 'string' && row.name.trim()) ||
      (typeof row.displayName === 'string' && row.displayName.trim()) ||
      (typeof row.label === 'string' && row.label.trim()) ||
      envId
    const connected =
      typeof row.connected === 'boolean'
        ? row.connected
        : typeof row.online === 'boolean'
          ? row.online
          : undefined
    upsert({
      hostId: `runtime:${envId}`,
      kind: 'environment',
      name: displayName,
      environmentId: envId,
      ...(connected !== undefined ? { connected } : {})
    })
  }

  for (const ws of input.workspaceRows || []) {
    if (!ws?.hostId) continue
    const parsed = parseWorkspaceHostId(ws.hostId)
    if (parsed.kind === 'local') continue
    upsert({
      hostId: parsed.hostId,
      kind: parsed.kind,
      name: parsed.environmentId || parsed.sshTargetId || parsed.hostId,
      ...(parsed.environmentId ? { environmentId: parsed.environmentId } : {}),
      ...(parsed.sshTargetId ? { sshTargetId: parsed.sshTargetId } : {})
    })
  }

  for (const rawOmitted of input.omittedHostIds || []) {
    const parsed = parseWorkspaceHostId(rawOmitted)
    if (parsed.kind !== 'environment' || !parsed.environmentId) continue
    upsert({
      hostId: parsed.hostId,
      kind: 'environment',
      name: parsed.environmentId,
      environmentId: parsed.environmentId
    })
  }

  const order: Record<HostKind, number> = { local: 0, environment: 1, ssh: 2 }
  return Array.from(byId.values()).sort(
    (a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name)
  )
}

export function findHostById(hosts: HostInfo[], rawHostId?: string | null): HostInfo {
  const parsed = parseWorkspaceHostId(rawHostId)
  const match = hosts.find(
    (h) =>
      h.hostId === parsed.hostId ||
      (parsed.environmentId && h.environmentId === parsed.environmentId) ||
      (parsed.sshTargetId && h.sshTargetId === parsed.sshTargetId)
  )
  if (match) return match
  return {
    hostId: parsed.hostId,
    kind: parsed.kind,
    name: parsed.environmentId || parsed.sshTargetId || 'local',
    ...(parsed.environmentId ? { environmentId: parsed.environmentId } : {}),
    ...(parsed.sshTargetId ? { sshTargetId: parsed.sshTargetId } : {})
  }
}

export function buildSessionProbeOrder(opts: {
  explicitEnvironmentId?: string
  explicitHostId?: string
  activeHost?: HostInfo
  hosts?: HostInfo[]
}): string[] {
  const explicitEnv = sanitizeEnvironmentSelector(opts.explicitEnvironmentId)
  if (explicitEnv) {
    return [explicitEnv]
  }

  const ordered: string[] = []
  const push = (envId?: string) => {
    const clean = sanitizeEnvironmentSelector(envId)
    if (clean && !ordered.includes(clean)) ordered.push(clean)
  }

  if (opts.explicitHostId) {
    const parsed = parseWorkspaceHostId(opts.explicitHostId)
    if (parsed.kind === 'environment' && parsed.environmentId) {
      push(parsed.environmentId)
    } else {
      push('local')
    }
  }

  if (opts.activeHost?.kind === 'environment' && opts.activeHost.environmentId) {
    push(opts.activeHost.environmentId)
  }

  push('local')

  // Probe connected / unknown-state paired hosts before hosts explicitly known to be offline
  const pairedHosts = (opts.hosts || []).filter((h) => h.kind === 'environment' && Boolean(h.environmentId))
  for (const h of pairedHosts) {
    if (h.connected !== false) push(h.environmentId)
  }
  for (const h of pairedHosts) {
    if (h.connected === false) push(h.environmentId)
  }

  return ordered
}

export function isLocalSessionExecution(opts: {
  environmentId: string
  placeHostId?: string | null
  inputHostId?: string | null
}): boolean {
  if (opts.environmentId !== 'local') return false
  // Authoritative hostId from `orca agent show` supersedes caller hint (e.g. manual ID probed across hosts)
  if (opts.placeHostId) {
    return parseWorkspaceHostId(opts.placeHostId).kind === 'local'
  }
  if (opts.inputHostId && parseWorkspaceHostId(opts.inputHostId).kind !== 'local') return false
  return true
}

export function buildSshFindDocsCommand(rootDir: string, limit = 10): string {
  const maxItems = Math.max(1, Math.min(50, Math.floor(limit) * 4))
  const qRoot = shellSingleQuote(rootDir)
  return [
    `find ${qRoot} -maxdepth 4`,
    `\\( -name '.git' -o -name 'node_modules' -o -name 'dist' -o -name 'build' -o -name '.orca' -o -name '.next' -o -name '.venv' -o -name '__pycache__' -o -name 'target' \\) -prune`,
    `-o -type f \\( -iname '*.md' -o -iname '*.markdown' -o -iname '*.html' -o -iname '*.htm' \\) -print 2>/dev/null`,
    `| head -n ${maxItems}`
  ].join(' ')
}

export function parseSshFindDocsOutput(
  stdout: string,
  rootDir: string,
  host: HostInfo,
  sshHost: string,
  limit = 10
): RecentFileItem[] {
  const normRoot = rootDir.replace(/\/+$/, '')
  const lines = String(stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const items: RecentFileItem[] = []
  const now = Date.now()
  for (const absPath of lines) {
    if (!/\.(md|markdown|html|htm)$/i.test(absPath)) continue
    const relPath =
      normRoot && absPath.startsWith(`${normRoot}/`)
        ? absPath.slice(normRoot.length + 1)
        : path.posix.basename(absPath)
    if (relPath.split('/').some((seg) => seg.startsWith('.'))) continue
    items.push({
      relPath,
      absPath,
      name: path.posix.basename(absPath),
      updatedAt: now - items.length,
      hostId: host.hostId,
      hostName: host.name,
      sshHost
    })
    if (items.length >= limit) break
  }
  return items
}

export function buildSshReadFileCommand(remotePath: string, maxBytes: number): string {
  const qPath = shellSingleQuote(remotePath)
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return `p=${qPath}; if [ ! -f "$p" ]; then exit 2; fi; cat -- "$p"`
  }
  const limit = Math.max(1, Math.floor(maxBytes))
  return `p=${qPath}; if [ ! -f "$p" ]; then exit 2; fi; sz=$(wc -c < "$p" 2>/dev/null | tr -d ' \\t\\r\\n'); case "$sz" in ''|*[!0-9]*) ;; *) if [ "$sz" -gt ${limit} ]; then exit 3; fi;; esac; cat -- "$p"`
}
