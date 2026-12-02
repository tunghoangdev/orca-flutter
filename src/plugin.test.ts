import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { parseAnalyzeMachine, parseExtensionName, platformTypeOf, splitMachineLine } from './analyze.ts'
import { buildDevToolsPageUrl, parseDevToolsLine, parseDtdLine } from './dtd.ts'
import { parseOrcaAttachedSessions, parseOrcaEmulatorDevices } from './orca-cli.ts'
import { runArgs, buildArgs, splitArgs } from './args.ts'
import { defaultBuild, defaultOptions } from './types.ts'

test('splitMachineLine handles escaped pipes and backslashes', () => {
  const cols = splitMachineLine('ERROR|COMPILE_TIME_ERROR|undefined_identifier|/ws/lib/a.dart|12|5|3|Expected \\| or \\\\ here')
  assert.equal(cols.length, 8)
  assert.equal(cols[0], 'ERROR')
  assert.equal(cols[7], 'Expected | or \\ here')
})

test('parseAnalyzeMachine parses, sorts by severity/file/line and filters outside workspace', () => {
  const ws = '/workspace/app'
  const proj = '/workspace/app'
  const stdout = [
    'INFO|LINT|prefer_const|/workspace/app/lib/b.dart|20|4|5|Use const',
    'ERROR|COMPILE_TIME_ERROR|undefined|/workspace/app/lib/a.dart|10|2|4|Undefined name',
    'WARNING|STATIC_WARNING|unused_import|/workspace/app/lib/a.dart|1|8|10|Unused import',
    'ERROR|COMPILE_TIME_ERROR|outside|/etc/passwd|1|1|1|Should be ignored'
  ].join('\n')
  const res = parseAnalyzeMachine(stdout, ws, proj)
  assert.deepEqual(res.counts, { error: 1, warning: 1, info: 1 })
  assert.equal(res.items.length, 3)
  assert.equal(res.items[0].severity, 'error')
  assert.equal(res.items[0].file, 'lib/a.dart')
  assert.equal(res.items[0].line, 10)
  assert.equal(res.items[0].column, 2)
  assert.equal(res.items[1].severity, 'warning')
  assert.equal(res.items[2].severity, 'info')
})

test('parseDtdLine and parseDevToolsLine parse machine output', () => {
  assert.deepEqual(
    parseDtdLine('{"tooling_daemon_details":{"uri":"ws://127.0.0.1:54321/abc","trusted_client_secret":"s3cr3t"}}'),
    { uri: 'ws://127.0.0.1:54321/abc', secret: 's3cr3t' }
  )
  assert.deepEqual(
    parseDevToolsLine('{"event":"server.started","params":{"host":"127.0.0.1","port":9101}}'),
    { host: '127.0.0.1', port: 9101 }
  )
  assert.equal(parseDevToolsLine('not json'), null)
})

test('buildDevToolsPageUrl constructs valid DevTools URLs', () => {
  const url = buildDevToolsPageUrl('http://127.0.0.1:9101/', 'network', {
    vmServiceUri: 'ws://127.0.0.1:55555/ws',
    dtdUri: 'ws://127.0.0.1:54321/abc',
    ide: true
  })
  assert.ok(url)
  const parsed = new URL(url)
  assert.equal(parsed.pathname, '/network')
  assert.equal(parsed.searchParams.get('uri'), 'ws://127.0.0.1:55555/ws')
  assert.equal(parsed.searchParams.get('dtdUri'), 'ws://127.0.0.1:54321/abc')
  assert.equal(parsed.searchParams.get('dashIdeName'), 'Orca')
  assert.equal(buildDevToolsPageUrl('http://127.0.0.1:9101/', '../bad'), null)
})

test('platformTypeOf and parseExtensionName', () => {
  assert.equal(platformTypeOf('android-arm64'), 'android')
  assert.equal(platformTypeOf('darwin'), 'macos')
  assert.equal(platformTypeOf('web-javascript'), 'web')
  assert.equal(parseExtensionName('name: provider\nissueTracker: https://example.com\n'), 'provider')
})

test('parseOrcaEmulatorDevices filters unavailable runtimes and sorts booted first', () => {
  const sample = JSON.stringify({
    ok: true,
    result: [
      { backend: 'ios', id: 'OLD', name: 'iPhone 15', state: 'shutdown', detail: 'com.apple.CoreSimulator.SimRuntime.iOS-17-0', isAvailable: false },
      { backend: 'ios', id: 'IOS-1', name: 'iPhone 16', state: 'shutdown', detail: 'com.apple.CoreSimulator.SimRuntime.iOS-26-4', isAvailable: true },
      { backend: 'android', id: '192.168.1.68:5555', name: 'SM_G986N', state: 'booted', detail: 'device', isAvailable: true, osVersion: '13', apiLevel: '33' }
    ]
  })
  const parsed = parseOrcaEmulatorDevices(sample)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].id, '192.168.1.68:5555')
  assert.equal(parsed[0].osVersion, '13')
  assert.equal(parsed[1].id, 'IOS-1')
  assert.equal(parsed[1].detail, 'iOS 26.4')

  const attached = parseOrcaAttachedSessions(
    JSON.stringify({
      ok: true,
      result: { sessions: [{ worktreeId: 'ws', backend: 'android', deviceUdid: '192.168.1.68:5555', streamUrl: 'scrcpy://192.168.1.68:5555' }] }
    })
  )
  assert.deepEqual(attached, [{ backend: 'android', deviceUdid: '192.168.1.68:5555', streamUrl: 'scrcpy://192.168.1.68:5555' }])
})

test('runArgs, buildArgs and splitArgs behave safely', () => {
  const args = runArgs({ ...defaultOptions, deviceId: 'chrome', flavor: 'dev', dartDefines: 'A=1\n# comment\nB=2' })
  assert.deepEqual(args, ['run', '--machine', '-d', 'chrome', '--debug', '-t', 'lib/main.dart', '--flavor', 'dev', '--dart-define=A=1', '--dart-define=B=2'])
  const bArgs = buildArgs({ ...defaultBuild, platform: 'apk', mode: 'release' }, { ...defaultOptions, flavor: 'prod' })
  assert.deepEqual(bArgs, ['build', 'apk', '--release', '-t', 'lib/main.dart', '--flavor', 'prod'])
  assert.deepEqual(splitArgs('--web-port "8080" --no-pub'), ['--web-port', '8080', '--no-pub'])
})

test('worker activates and registers every manifest command, hook and panel handler', async () => {
  const manifest = JSON.parse(readFileSync(path.join(process.cwd(), 'orca-plugin.json'), 'utf8'))
  const registeredCommands = new Set<string>()
  const registeredHandlers = new Set<string>()
  const registeredHooks = new Set<string>()
  const noopDispose = () => ({ dispose() {} })
  const store = new Map<string, unknown>()
  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    commands: { register: (id: string) => { registeredCommands.add(id); return noopDispose() } },
    events: { on: () => noopDispose() },
    hooks: { on: (hook: string) => { registeredHooks.add(hook); return noopDispose() } },
    panels: { handle: (name: string) => { registeredHandlers.add(name); return noopDispose() }, post: () => {} },
    host: { call: async () => ({ ok: true, settings: {}, workspaces: [] }), has: () => true },
    storage: {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: unknown) => { store.set(k, v) },
      delete: async (k: string) => { store.delete(k) },
      keys: async () => [...store.keys()]
    },
    settings: { get: async () => undefined, set: async () => {} },
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    grantedCapabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own'],
    log: () => {}
  }
  const { default: activate, deactivate } = await import('./worker.ts')
  await activate(mockOrca)
  try {
    for (const cmd of manifest.contributes.commands) {
      assert.ok(registeredCommands.has(cmd.id), `Command ${cmd.id} was not registered by worker`)
    }
    assert.ok(registeredHooks.has('editor.save.before'))
    assert.ok(registeredHandlers.has('tools.analyze'))
    assert.ok(registeredHandlers.has('tools.openDevTools'))
    assert.ok(registeredHandlers.has('tools.openFile'))
  } finally {
    await deactivate()
  }
})
