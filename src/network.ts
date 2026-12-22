// Pure local IPv4 discovery, classification, sanitization, and LAN bind resolution helpers.
import os from 'node:os'
import type { LocalIpOption } from './protocol'

const VIRTUAL_IFACE_RE =
  /^(docker\d*|br-|bridge\d+|veth|virbr|vmnet|vboxnet|vethernet|wsl|podman|cni|flannel|kube|cali|lo\d*|awdl\d*|llw\d*|anpi\d*)/i
const VPN_IFACE_RE =
  /^(utun\d*|tun\d*|tap\d*|wg\d*|zt|tailscale\d*|ts\d*|cscotun|ppp\d*|nordlynx|proton|mullvad|wireguard|zerotier)/i

export type NetworkInterfacesMap = ReturnType<typeof os.networkInterfaces>

export function isPrivateIpv4(addr: string): boolean {
  return (
    addr.startsWith('192.168.') ||
    addr.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)
  )
}

export function isCgnatIpv4(addr: string): boolean {
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr)
}

export function isIpv4Address(raw: string): boolean {
  const parts = raw.trim().split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
}

export function sanitizeAdvertisedHost(raw?: string | null): string {
  const cleaned = String(raw || '').trim()
  if (!cleaned) return ''
  if (/[\s\u0000-\u001f\u007f/@?#\\]/.test(cleaned)) return ''
  if (cleaned.length > 253) return ''
  if (isIpv4Address(cleaned)) return cleaned
  if (/^\[[0-9a-fA-F:]+\]$/.test(cleaned)) return cleaned
  if (/^[0-9a-fA-F:]+$/.test(cleaned) && cleaned.includes(':')) return cleaned
  if (/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(cleaned)) {
    return cleaned
  }
  return ''
}

export function formatUrlHost(host: string): string {
  const clean = host.trim()
  if (clean.includes(':') && !clean.startsWith('[')) return `[${clean}]`
  return clean
}

function classifyNetworkInterface(interfaceName: string, address: string): { kind: LocalIpOption['kind']; rank: number } {
  if (VPN_IFACE_RE.test(interfaceName) || isCgnatIpv4(address)) {
    return { kind: 'vpn', rank: 2 }
  }
  if (VIRTUAL_IFACE_RE.test(interfaceName) || /\.(?:0|255)$/.test(address)) {
    return { kind: 'virtual', rank: 3 }
  }
  if (isPrivateIpv4(address)) {
    return { kind: 'lan', rank: 0 }
  }
  return { kind: 'other', rank: 1 }
}

export function listLocalNetworkIps(nets: NetworkInterfacesMap = os.networkInterfaces()): LocalIpOption[] {
  const seen = new Set<string>()
  const entries: Array<LocalIpOption & { rank: number }> = []

  for (const [interfaceName, list] of Object.entries(nets)) {
    if (!list) continue
    for (const info of list) {
      const family = String(info.family)
      if ((family !== 'IPv4' && family !== '4') || info.internal) continue
      const address = info.address.trim()
      if (!address || address.startsWith('169.254.') || seen.has(address)) continue
      seen.add(address)
      const { kind, rank } = classifyNetworkInterface(interfaceName, address)
      entries.push({ address, interfaceName, kind, rank })
    }
  }

  entries.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.interfaceName.localeCompare(b.interfaceName, undefined, { numeric: true }) ||
      a.address.localeCompare(b.address)
  )

  return entries.map(({ rank: _rank, ...item }) => item)
}

export function resolveLanHostSelection(opts: {
  advertisedHost: string
  localIps: LocalIpOption[]
}): { host: string; autoHost: string } {
  const autoHost = opts.localIps[0]?.address || '127.0.0.1'
  const clean = opts.advertisedHost.trim()
  return {
    host: clean || autoHost,
    autoHost
  }
}

export function resolveLanBindAddress(opts: {
  bindSelectedIp: boolean
  advertisedHost: string
  localIps: LocalIpOption[]
}): string {
  if (!opts.bindSelectedIp) return '0.0.0.0'
  const { host } = resolveLanHostSelection(opts)
  if (host === '127.0.0.1' || opts.localIps.some((item) => item.address === host) || isIpv4Address(host)) {
    return host
  }
  return '0.0.0.0'
}
