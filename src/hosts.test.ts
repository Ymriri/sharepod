import { assert, test } from 'orca/testing'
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
  sanitizeTerminalId,
  shellSingleQuote
} from './hosts'

test('parseWorkspaceHostId classifies local, paired runtime, and SSH hosts and fails closed on bad prefixes', () => {
  assert.deepEqual(parseWorkspaceHostId(null), { hostId: 'local', kind: 'local' })
  assert.deepEqual(parseWorkspaceHostId('local'), { hostId: 'local', kind: 'local' })
  assert.deepEqual(parseWorkspaceHostId('runtime:env-gpu'), {
    hostId: 'runtime:env-gpu',
    kind: 'environment',
    environmentId: 'env-gpu'
  })
  assert.deepEqual(parseWorkspaceHostId('runtime:--bad'), {
    hostId: 'runtime:invalid',
    kind: 'environment'
  })
  assert.deepEqual(parseWorkspaceHostId('ssh:ssh-123-abc'), {
    hostId: 'ssh:ssh-123-abc',
    kind: 'ssh',
    sshTargetId: 'ssh-123-abc'
  })
  assert.deepEqual(parseWorkspaceHostId('ssh:--bad'), {
    hostId: 'ssh:invalid',
    kind: 'ssh'
  })
  assert.deepEqual(parseWorkspaceHostId('ssh-123-abc'), {
    hostId: 'ssh:ssh-123-abc',
    kind: 'ssh',
    sshTargetId: 'ssh-123-abc'
  })
  assert.deepEqual(parseWorkspaceHostId('ssh-bad\nid'), {
    hostId: 'ssh:invalid',
    kind: 'ssh'
  })
  assert.deepEqual(parseWorkspaceHostId('--bad-flag'), { hostId: 'local', kind: 'local' })
})

test('sanitizeEnvironmentSelector, sanitizeSshTarget, sanitizeTerminalId, and shellSingleQuote block injection', () => {
  assert.equal(sanitizeEnvironmentSelector('env-gpu-1'), 'env-gpu-1')
  assert.equal(sanitizeEnvironmentSelector('Build Server'), 'Build Server')
  assert.equal(sanitizeEnvironmentSelector('--help'), '')
  assert.equal(sanitizeEnvironmentSelector('bad\nenv'), '')
  assert.equal(sanitizeEnvironmentSelector('env&calc'), '')
  assert.equal(sanitizeEnvironmentSelector('env(1)'), '')

  assert.equal(sanitizeSshTarget('gpu-box'), 'gpu-box')
  assert.equal(sanitizeSshTarget('dev@10.0.0.5'), 'dev@10.0.0.5')
  assert.equal(sanitizeSshTarget('-oProxyCommand=id'), '')
  assert.equal(sanitizeSshTarget('box; rm -rf /'), '')
  assert.equal(sanitizeSshTarget('box$(whoami)'), '')

  assert.equal(sanitizeTerminalId('term_abc-123'), 'term_abc-123')
  assert.equal(sanitizeTerminalId('--help'), '')
  assert.equal(sanitizeTerminalId('term bad'), '')
  assert.equal(sanitizeTerminalId('term\nid'), '')
  assert.equal(sanitizeTerminalId('term|id'), '')
  assert.equal(sanitizeTerminalId('term)id'), '')

  assert.equal(shellSingleQuote("/home/dev/it's a $doc.md"), "'/home/dev/it'\\''s a $doc.md'")
  assert.throws(() => shellSingleQuote('/tmp/bad\npath.md'))
  assert.throws(() => shellSingleQuote('/tmp/bad\0path.md'))
})

test('buildCleanOrcaEnv strips remote pairing overrides and ELECTRON_RUN_AS_NODE case-insensitively without touching unrelated vars', () => {
  const cleaned = buildCleanOrcaEnv({
    PATH: '/usr/bin',
    Orca_Environment: 'remote-box',
    ORCA_PAIRING_CODE: 'orca://pair?code=abc',
    ORCA_REMOTE_PAIRING: '1',
    electron_run_as_node: '1',
    CUSTOM_FLAG: 'keep'
  })
  assert.equal(cleaned.PATH, '/usr/bin')
  assert.equal(cleaned.CUSTOM_FLAG, 'keep')
  assert.equal(cleaned.Orca_Environment, undefined)
  assert.equal(cleaned.ORCA_ENVIRONMENT, undefined)
  assert.equal(cleaned.ORCA_PAIRING_CODE, undefined)
  assert.equal(cleaned.ORCA_REMOTE_PAIRING, undefined)
  assert.equal(cleaned.electron_run_as_node, undefined)
  assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined)
})

test('mergeDiscoveredHosts deduplicates across all four sources and keeps human names', () => {
  const hosts = mergeDiscoveredHosts({
    hostListRows: [
      { kind: 'local', id: 'local', name: 'this machine', machineName: 'DevLaptop' },
      { kind: 'environment', id: 'runtime:env-1', name: 'GPU Server', selector: '--environment env-1', connected: true },
      { kind: 'ssh', id: 'ssh-42', name: 'lab-node', selector: '--host ssh:ssh-42', connected: true }
    ],
    environmentRows: [
      { id: 'env-1', name: 'GPU Server' },
      { id: 'env-2', displayName: 'Backup Box', online: false }
    ],
    workspaceRows: [
      { hostId: 'local' },
      { hostId: 'runtime:env-1' },
      { hostId: 'ssh:ssh-42' },
      { hostId: 'runtime:env-3' }
    ],
    omittedHostIds: ['runtime:env-1', 'runtime:env-4']
  })

  assert.equal(hosts[0].hostId, 'local')
  assert.equal(hosts[0].name, 'DevLaptop')
  const env1 = findHostById(hosts, 'runtime:env-1')
  assert.equal(env1.name, 'GPU Server')
  assert.equal(env1.environmentId, 'env-1')
  assert.equal(env1.connected, true)

  const env2 = findHostById(hosts, 'runtime:env-2')
  assert.equal(env2.name, 'Backup Box')
  assert.equal(env2.connected, false)

  assert.ok(hosts.some((h) => h.hostId === 'runtime:env-3' && h.environmentId === 'env-3'))
  assert.ok(hosts.some((h) => h.hostId === 'runtime:env-4' && h.environmentId === 'env-4'))
  const ssh42 = findHostById(hosts, 'ssh:ssh-42')
  assert.equal(ssh42.kind, 'ssh')
  assert.equal(ssh42.name, 'lab-node')
})

test('buildSessionProbeOrder and isLocalSessionExecution enforce strict remote routing', () => {
  const hosts = mergeDiscoveredHosts({
    environmentRows: [
      { id: 'env-offline', name: 'A-Offline', online: false },
      { id: 'env-a', name: 'Alpha', online: true },
      { id: 'env-b', name: 'Beta', online: true }
    ]
  })
  const activeRemote = findHostById(hosts, 'runtime:env-b')

  // Explicit environment locks probing to that exact paired host
  assert.deepEqual(
    buildSessionProbeOrder({ explicitEnvironmentId: 'env-a', activeHost: activeRemote, hosts }),
    ['env-a']
  )

  // Manual ID probes active remote -> local -> online paired hosts -> offline paired hosts last
  assert.deepEqual(
    buildSessionProbeOrder({ activeHost: activeRemote, hosts }),
    ['env-b', 'local', 'env-a', 'env-offline']
  )

  // Explicit hostId preference puts that host first while keeping fallback order
  assert.deepEqual(
    buildSessionProbeOrder({ explicitHostId: 'runtime:env-a', activeHost: activeRemote, hosts }),
    ['env-a', 'env-b', 'local', 'env-offline']
  )

  assert.equal(isLocalSessionExecution({ environmentId: 'local' }), true)
  assert.equal(isLocalSessionExecution({ environmentId: 'local', placeHostId: 'local' }), true)
  // Authoritative placeHostId='local' supersedes stale/mismatched inputHostId hint
  assert.equal(
    isLocalSessionExecution({ environmentId: 'local', placeHostId: 'local', inputHostId: 'runtime:env-a' }),
    true
  )
  assert.equal(isLocalSessionExecution({ environmentId: 'env-a' }), false)
  assert.equal(isLocalSessionExecution({ environmentId: 'local', placeHostId: 'ssh:ssh-1' }), false)
  assert.equal(isLocalSessionExecution({ environmentId: 'local', inputHostId: 'runtime:env-a' }), false)
})

test('SSH doc finder command/parser and read command enforce bounds and skip hidden paths', () => {
  const findCmd = buildSshFindDocsCommand('/srv/app/my repo', 5)
  assert.ok(findCmd.includes("'/srv/app/my repo'"))
  assert.ok(findCmd.includes('head -n 20'))

  const parsed = parseSshFindDocsOutput(
    [
      '/srv/app/my repo/README.md',
      '/srv/app/my repo/docs/design.html',
      '/srv/app/my repo/.hidden/secret.md',
      '/srv/app/my repo/src/index.ts'
    ].join('\n'),
    '/srv/app/my repo',
    { hostId: 'ssh:ssh-1', kind: 'ssh', name: 'gpu-box', sshTargetId: 'ssh-1' },
    'gpu-box',
    10
  )
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].relPath, 'README.md')
  assert.equal(parsed[0].sshHost, 'gpu-box')
  assert.equal(parsed[1].relPath, 'docs/design.html')

  const readCmd = buildSshReadFileCommand('/srv/app/README.md', 1024)
  assert.ok(readCmd.includes("p='/srv/app/README.md'"))
  assert.ok(readCmd.includes('exit 2'))
  assert.ok(readCmd.includes('exit 3'))
  assert.ok(readCmd.includes('-gt 1024'))

  const unlimitedReadCmd = buildSshReadFileCommand('/srv/app/README.md', 0)
  assert.ok(unlimitedReadCmd.includes("p='/srv/app/README.md'"))
  assert.ok(unlimitedReadCmd.includes('exit 2'))
  assert.ok(!unlimitedReadCmd.includes('exit 3'))
})
