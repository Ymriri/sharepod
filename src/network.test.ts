import { assert, test } from 'orca/testing'
import {
  formatUrlHost,
  isCgnatIpv4,
  isIpv4Address,
  isPrivateIpv4,
  listLocalNetworkIps,
  resolveLanBindAddress,
  resolveLanHostSelection,
  sanitizeAdvertisedHost,
  type NetworkInterfacesMap
} from './network'

function iface(address: string, opts: { family?: 'IPv4' | 'IPv6'; internal?: boolean } = {}) {
  return {
    address,
    netmask: opts.family === 'IPv6' ? 'ffff:ffff:ffff:ffff::' : '255.255.255.0',
    family: opts.family ?? 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: opts.internal ?? false,
    cidr: `${address}/24`
  }
}

test('listLocalNetworkIps classifies, deduplicates, and prioritizes LAN > Other > VPN > Virtual interfaces', () => {
  const nets: NetworkInterfacesMap = {
    lo0: [iface('127.0.0.1', { internal: true }), iface('::1', { family: 'IPv6', internal: true })],
    bridge101: [iface('192.168.65.0')],
    bridge100: [iface('192.168.64.2')],
    utun9: [iface('10.9.0.1')],
    utun4: [iface('100.64.12.5')],
    en7: [iface('203.0.113.10'), iface('169.254.1.2')],
    en0: [iface('192.168.1.25'), iface('fe80::1', { family: 'IPv6' })],
    en1: [iface('192.168.1.25'), iface('10.20.0.4')]
  }

  const ips = listLocalNetworkIps(nets)
  assert.deepEqual(ips, [
    { address: '192.168.1.25', interfaceName: 'en0', kind: 'lan' },
    { address: '10.20.0.4', interfaceName: 'en1', kind: 'lan' },
    { address: '203.0.113.10', interfaceName: 'en7', kind: 'other' },
    { address: '100.64.12.5', interfaceName: 'utun4', kind: 'vpn' },
    { address: '10.9.0.1', interfaceName: 'utun9', kind: 'vpn' },
    { address: '192.168.64.2', interfaceName: 'bridge100', kind: 'virtual' },
    { address: '192.168.65.0', interfaceName: 'bridge101', kind: 'virtual' }
  ])
})

test('sanitizeAdvertisedHost, formatUrlHost, and IPv4 helpers validate safely', () => {
  assert.equal(isIpv4Address('192.168.1.25'), true)
  assert.equal(isIpv4Address('256.0.0.1'), false)
  assert.equal(isPrivateIpv4('172.20.1.5'), true)
  assert.equal(isPrivateIpv4('172.32.1.5'), false)
  assert.equal(isCgnatIpv4('100.100.1.1'), true)
  assert.equal(isCgnatIpv4('100.63.1.1'), false)

  assert.equal(sanitizeAdvertisedHost('192.168.1.25'), '192.168.1.25')
  assert.equal(sanitizeAdvertisedHost('devbox.corp.local'), 'devbox.corp.local')
  assert.equal(sanitizeAdvertisedHost('[::1]'), '[::1]')
  assert.equal(sanitizeAdvertisedHost('::1'), '::1')
  assert.equal(sanitizeAdvertisedHost(''), '')
  assert.equal(sanitizeAdvertisedHost('http://192.168.1.25'), '')
  assert.equal(sanitizeAdvertisedHost('192.168.1.25/path'), '')
  assert.equal(sanitizeAdvertisedHost('bad host'), '')
  assert.equal(sanitizeAdvertisedHost('-bad.host'), '')

  assert.equal(formatUrlHost('192.168.1.25'), '192.168.1.25')
  assert.equal(formatUrlHost('::1'), '[::1]')
  assert.equal(formatUrlHost('[::1]'), '[::1]')
})

test('resolveLanHostSelection and resolveLanBindAddress support Auto, explicit IP, DNS hostname, and strict binding', () => {
  const localIps = [
    { address: '192.168.1.25', interfaceName: 'en0', kind: 'lan' as const },
    { address: '10.8.0.12', interfaceName: 'utun4', kind: 'vpn' as const }
  ]

  assert.deepEqual(resolveLanHostSelection({ advertisedHost: '', localIps }), {
    host: '192.168.1.25',
    autoHost: '192.168.1.25'
  })
  assert.deepEqual(resolveLanHostSelection({ advertisedHost: '10.8.0.12', localIps }), {
    host: '10.8.0.12',
    autoHost: '192.168.1.25'
  })
  assert.deepEqual(resolveLanHostSelection({ advertisedHost: '', localIps: [] }), {
    host: '127.0.0.1',
    autoHost: '127.0.0.1'
  })

  assert.equal(resolveLanBindAddress({ bindSelectedIp: false, advertisedHost: '10.8.0.12', localIps }), '0.0.0.0')
  assert.equal(resolveLanBindAddress({ bindSelectedIp: true, advertisedHost: '', localIps }), '192.168.1.25')
  assert.equal(resolveLanBindAddress({ bindSelectedIp: true, advertisedHost: '10.8.0.12', localIps }), '10.8.0.12')
  assert.equal(resolveLanBindAddress({ bindSelectedIp: true, advertisedHost: 'dev.internal', localIps }), '0.0.0.0')
})
