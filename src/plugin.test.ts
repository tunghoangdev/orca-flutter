import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseAnalyzeMachine, parseExtensionName, platformTypeOf, splitMachineLine } from './analyze.ts'
import { buildDevToolsPageUrl, parseDevToolsLine, parseDtdLine } from './dtd.ts'
import {
  OrcaBrowserTabs,
  formatStatusBarDeviceLabel,
  parseDevicectlDevices,
  parseOrcaAttachedSessions,
  parseOrcaEmulatorDevices,
  parseSimctlDevices,
  pickNextFlutterDevice,
  pickPreferredFlutterDevice,
  pickPreferredOrcaDevice,
  resolveSimctlTarget
} from './orca-cli.ts'
import { OutputConsoleServer } from './output-server.ts'
import { buildToolEnv, mergePaths, parseMarkedNullEnv, resolveExecutableOnPath } from './env.ts'
import { spawnSpec } from './process.ts'
import { runArgs, buildArgs, splitArgs } from './args.ts'
import { defaultBuild, defaultOptions } from './types.ts'
import { sessionKey } from './projects.ts'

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

test('parseMarkedNullEnv and buildToolEnv propagate ANDROID_HOME, JAVA_HOME and PATH cleanly', () => {
  const raw = 'oh-my-zsh banner\n__ORCA_FLUTTER_ENV_BOUNDARY__ANDROID_HOME=/Volumes/DATA/ENV/Android/sdk\0JAVA_HOME=/Library/Java/17\0PATH=/custom/bin:/usr/bin\0__ORCA_FLUTTER_ENV_BOUNDARY__trailing'
  const parsed = parseMarkedNullEnv(raw)
  assert.equal(parsed.ANDROID_HOME, '/Volumes/DATA/ENV/Android/sdk')
  assert.equal(parsed.JAVA_HOME, '/Library/Java/17')
  const env = buildToolEnv({
    baseEnv: { PATH: '/usr/local/bin:/usr/bin' },
    shellEnv: parsed,
    flutterConfig: {}
  })
  assert.equal(env.ANDROID_HOME, '/Volumes/DATA/ENV/Android/sdk')
  assert.equal(env.ANDROID_SDK_ROOT, '/Volumes/DATA/ENV/Android/sdk')
  assert.equal(env.JAVA_HOME, '/Library/Java/17')
  assert.ok(env.PATH?.includes('/custom/bin'))
  assert.equal(mergePaths('/a:/b', '/b:/c', ':'), '/a:/b:/c')
})

test('OutputConsoleServer serves authenticated console HTML and handles actions', async () => {
  let cleared = false
  let lastAction = ''
  const server = new OutputConsoleServer({
    getSession: () => ({ title: 'my_app', status: 'running', mode: 'debug', deviceId: 'chrome', message: 'Ready', logs: 'hello\n' }),
    onControl: async (_k, action) => { lastAction = action },
    onClearLogs: () => { cleared = true },
    onOpenLocation: async () => {}
  })
  try {
    const url = await server.urlFor('k1')
    const parsed = new URL(url)
    // Wrong token must be rejected
    const forbidden = await fetch(`http://127.0.0.1:${parsed.port}/console?token=wrong&key=k1`)
    assert.equal(forbidden.status, 403)
    // Valid token renders console HTML
    const okRes = await fetch(url)
    assert.equal(okRes.status, 200)
    const html = await okRes.text()
    assert.ok(html.includes('Flutter Output'))
    assert.ok(html.indexOf('id="btnCopy"') < html.indexOf('id="btnClear"'), 'Copy button must appear before Clear button')
    assert.ok(html.includes('id="btnClear" class="danger"'), 'Clear button must use danger (red) styling')
    // Action endpoint dispatches clear & reload
    const token = parsed.searchParams.get('token')!
    const clearRes = await fetch(`http://127.0.0.1:${parsed.port}/action?token=${token}&key=k1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'clear' })
    })
    assert.equal(clearRes.status, 200)
    assert.equal(cleared, true)
    const reloadRes = await fetch(`http://127.0.0.1:${parsed.port}/action?token=${token}&key=k1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reload' })
    })
    assert.equal(reloadRes.status, 200)
    assert.equal(lastAction, 'reload')
  } finally {
    server.close()
  }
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

test('flutter.nextDevice opens Devices tab and scans without throwing when no devices are connected', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'orca-flutter-test-'))
  writeFileSync(path.join(tmpDir, 'pubspec.yaml'), 'name: sample_app\ndependencies:\n  flutter:\n    sdk: flutter\n', 'utf8')
  mkdirSync(path.join(tmpDir, 'lib'), { recursive: true })
  const prevOrcaCli = process.env.ORCA_CLI
  process.env.ORCA_CLI = path.join(tmpDir, 'nonexistent-orca-cli')

  const commandHandlers = new Map<string, () => Promise<unknown>>()
  const posted: { event: string; payload: unknown }[] = []
  const store = new Map<string, unknown>()
  const noopDispose = () => ({ dispose() {} })
  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    commands: {
      register: (id: string, fn: () => Promise<unknown>) => {
        commandHandlers.set(id, fn)
        return noopDispose()
      }
    },
    events: { on: () => noopDispose() },
    hooks: { on: () => noopDispose() },
    panels: {
      handle: () => noopDispose(),
      post: (event: string, payload: unknown) => { posted.push({ event, payload }) }
    },
    host: {
      call: async (method: string) => {
        if (method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-test', kind: 'folder', name: 'sample_app', path: tmpDir, branch: null, hostId: 'local' }] }
        }
        if (method === 'workspace.readContext') {
          return { workspaceId: 'ws-test', branch: 'main', displayName: 'sample_app', terminals: [] }
        }
        if (method === 'settings.get') {
          return { settings: { flutterExecutable: path.join(tmpDir, 'missing-flutter') } }
        }
        return { ok: true }
      },
      has: () => true
    },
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
    const handler = commandHandlers.get('flutter.nextDevice')
    assert.ok(handler, 'flutter.nextDevice handler should be registered')
    const result = await handler()
    assert.equal(typeof result, 'string')
    assert.ok(String(result).includes('Devices'), `Expected Devices message, got: ${String(result)}`)
    assert.ok(
      posted.some(p => p.event === 'tools.openTab' && (p.payload as { tab?: string })?.tab === 'devices'),
      'Expected tools.openTab with tab=devices to be posted'
    )
  } finally {
    if (prevOrcaCli === undefined) delete process.env.ORCA_CLI
    else process.env.ORCA_CLI = prevOrcaCli
    await deactivate()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('resolveExecutableOnPath and spawnSpec resolve bare Windows .bat tools to full path', () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'orca-flutter-path-'))
  const binDir = path.join(tmpDir, 'flutter', 'bin')
  mkdirSync(binDir, { recursive: true })
  const batPath = path.join(binDir, 'flutter.bat')
  writeFileSync(batPath, '@echo off\r\n', 'utf8')
  try {
    const resolved = resolveExecutableOnPath('flutter.bat', `${binDir};C:\\Windows\\System32`, 'win32')
    assert.equal(resolved, batPath)
    const spec = spawnSpec({ executable: 'flutter.bat', args: ['devices', '--machine'], cwd: tmpDir }, 'win32', binDir)
    assert.equal(spec.executable, 'cmd.exe')
    assert.equal(spec.verbatim, true)
    assert.ok(spec.args[3].includes(`"${batPath}"`), `Expected full bat path in cmd args, got: ${spec.args[3]}`)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('parseSimctlDevices, resolveSimctlTarget and pickPreferredOrcaDevice prefer booted and iPhone simulators on macOS', () => {
  const simctlJson = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.watchOS-11-0': [
        { udid: 'WATCH-1', name: 'Apple Watch Series 10', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.Apple-Watch-Series-10' }
      ],
      'com.apple.CoreSimulator.SimRuntime.iOS-17-0': [
        { udid: 'UNAVAIL-1', name: 'iPhone 15', state: 'Shutdown', isAvailable: false, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15' }
      ],
      'com.apple.CoreSimulator.SimRuntime.iOS-26-4': [
        { udid: 'IPAD-1', name: 'iPad Air (5th generation)', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Air-5th-generation', lastBootedAt: '2026-12-03T10:00:00Z' },
        { udid: 'IPHONE-OLD', name: 'iPhone 15 Pro', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15-Pro', lastBootedAt: '2026-12-01T10:00:00Z' },
        { udid: 'IPHONE-NEW', name: 'iPhone 16', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', lastBootedAt: '2026-12-04T04:09:43Z' }
      ]
    }
  })
  const parsed = parseSimctlDevices(simctlJson)
  assert.deepEqual(parsed.map(d => d.udid), ['IPHONE-NEW', 'IPHONE-OLD', 'IPAD-1'])
  assert.equal(resolveSimctlTarget(parsed, 'apple_ios_simulator')?.udid, 'IPHONE-NEW')
  assert.equal(resolveSimctlTarget(parsed, 'iphone-old')?.udid, 'IPHONE-OLD')
  assert.equal(resolveSimctlTarget(parsed, 'iPad Air (5th generation)')?.udid, 'IPAD-1')
  assert.equal(resolveSimctlTarget(parsed, 'missing-sim'), null)

  const orcaDevices = parseOrcaEmulatorDevices(JSON.stringify({
    ok: true,
    result: [
      { backend: 'android', id: 'myPhone', name: 'myPhone', state: 'shutdown', detail: 'avd', isAvailable: true },
      { backend: 'ios', id: 'IPAD-1', name: 'iPad (10th generation)', state: 'shutdown', detail: 'com.apple.CoreSimulator.SimRuntime.iOS-26-4', isAvailable: true },
      { backend: 'ios', id: 'IPHONE-NEW', name: 'iPhone 16', state: 'shutdown', detail: 'com.apple.CoreSimulator.SimRuntime.iOS-26-4', isAvailable: true }
    ]
  }))
  assert.equal(orcaDevices.find(d => d.backend === 'ios')?.id, 'IPHONE-NEW')
  assert.equal(pickPreferredOrcaDevice(orcaDevices, { platform: 'darwin', hasIos: true, hasAndroid: true })?.id, 'IPHONE-NEW')
  assert.equal(pickPreferredOrcaDevice(orcaDevices, { platform: 'darwin', hasIos: false, hasAndroid: true })?.id, 'myPhone')
  assert.equal(pickPreferredOrcaDevice(orcaDevices, { platform: 'win32', hasIos: true, hasAndroid: true })?.id, 'myPhone')
})

test('parseDevicectlDevices extracts paired physical iPhones and sorts connected first', () => {
  const sample = JSON.stringify({
    result: {
      devices: [
        {
          identifier: 'SIM-1',
          hardwareProperties: { platform: 'iOS', reality: 'virtual', udid: 'SIM-1' },
          deviceProperties: { name: 'Simulator' },
          connectionProperties: { tunnelState: 'connected', pairingState: 'paired' }
        },
        {
          identifier: '4CE65DA7-BC2A-5849-8236-59E5C01DA0BB',
          hardwareProperties: { platform: 'iOS', reality: 'physical', marketingName: 'iPhone SE', udid: '00008030-001D28D63CEB802E' },
          deviceProperties: { name: 'iPhone', osVersionNumber: '27.2.1', developerModeStatus: 'enabled' },
          connectionProperties: { tunnelState: 'unavailable', pairingState: 'paired' }
        },
        {
          identifier: 'CORE-2',
          hardwareProperties: { platform: 'iOS', reality: 'physical', marketingName: 'iPhone 16 Pro', udid: '00008140-0001' },
          deviceProperties: { name: 'Tung iPhone', osVersionNumber: '26.4', developerModeStatus: 'enabled' },
          connectionProperties: { tunnelState: 'connected', transportType: 'localNetwork', pairingState: 'paired' }
        }
      ]
    }
  })
  const parsed = parseDevicectlDevices(sample)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].udid, '00008140-0001')
  assert.equal(parsed[0].tunnelState, 'connected')
  assert.equal(parsed[0].transportType, 'localNetwork')
  assert.equal(parsed[1].udid, '00008030-001D28D63CEB802E')
  assert.equal(parsed[1].model, 'iPhone SE')
  assert.equal(parsed[1].osVersion, '27.2.1')
})

test('pickPreferredFlutterDevice auto-upgrades unpinned desktop fallback to connected mobile device', () => {
  const desktopOnly = [{ id: 'macos', name: 'macOS', platform: 'darwin', platformType: 'macos', emulator: false, emulatorId: null }]
  assert.equal(pickPreferredFlutterDevice(desktopOnly, '', null)?.id, 'macos')

  const withPhone = [
    { id: 'macos', name: 'macOS', platform: 'darwin', platformType: 'macos', emulator: false, emulatorId: null },
    { id: '0EAF8CF4-1234', name: 'iPhone 16', platform: 'ios', platformType: 'ios', emulator: true, emulatorId: null },
    { id: '00008030-1234', name: 'iPhone', platform: 'ios', platformType: 'ios', emulator: false, emulatorId: null }
  ]
  // Unpinned macOS fallback upgrades to physical iPhone first
  assert.equal(pickPreferredFlutterDevice(withPhone, 'macos', null)?.id, '00008030-1234')
  // Explicitly pinned macOS stays on macOS
  assert.equal(pickPreferredFlutterDevice(withPhone, 'macos', 'macos'), null)
  // Already on mobile simulator stays on that simulator
  assert.equal(pickPreferredFlutterDevice(withPhone, '0EAF8CF4-1234', null), null)

  // Cycling through connected devices and disambiguating duplicate names
  const multi = [
    { id: '192.168.1.68:5555', name: 'SM G986N', platform: 'android-arm64', platformType: 'android' as const, emulator: false, emulatorId: null },
    { id: 'adb-R3CN-tls._adb-tls-connect._tcp', name: 'SM G986N', platform: 'android-arm64', platformType: 'android' as const, emulator: false, emulatorId: null },
    { id: '00008030-1234', name: 'iPhone', platform: 'ios', platformType: 'ios' as const, emulator: false, emulatorId: null },
    { id: 'macos', name: 'macOS', platform: 'darwin', platformType: 'macos' as const, emulator: false, emulatorId: null }
  ]
  assert.equal(pickNextFlutterDevice(multi, '')?.id, '192.168.1.68:5555')
  assert.equal(pickNextFlutterDevice(multi, '192.168.1.68:5555')?.id, 'adb-R3CN-tls._adb-tls-connect._tcp')
  assert.equal(pickNextFlutterDevice(multi, 'adb-R3CN-tls._adb-tls-connect._tcp')?.id, '00008030-1234')
  assert.equal(pickNextFlutterDevice(multi, '00008030-1234')?.id, 'macos')
  assert.equal(pickNextFlutterDevice(multi, 'macos')?.id, '192.168.1.68:5555')
  assert.equal(formatStatusBarDeviceLabel(multi[0], multi), 'SM G986N (wifi)')
  assert.equal(formatStatusBarDeviceLabel(multi[1], multi), 'SM G986N (tls)')
  assert.equal(formatStatusBarDeviceLabel(multi[2], multi), 'iPhone')
})

test('flutter.nextDevice cycles and selects the next connected device directly without opening panel', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'orca-flutter-next-'))
  writeFileSync(path.join(tmpDir, 'pubspec.yaml'), 'name: sample_app\ndependencies:\n  flutter:\n    sdk: flutter\n', 'utf8')
  mkdirSync(path.join(tmpDir, 'lib'), { recursive: true })
  const fakeFlutter = path.join(tmpDir, process.platform === 'win32' ? 'flutter.cmd' : 'flutter')
  const devicesJson = JSON.stringify([
    { id: '00008030-1234', name: 'iPhone', isSupported: true, targetPlatform: 'ios', emulator: false },
    { id: 'macos', name: 'macOS', isSupported: true, targetPlatform: 'darwin', emulator: false }
  ])
  if (process.platform === 'win32') {
    writeFileSync(
      fakeFlutter,
      `@echo off\r\nif "%1"=="devices" echo ${devicesJson}\r\nif "%1"=="emulators" echo 0 emulators.\r\nif "%1"=="--version" echo {"frameworkVersion":"3.29.0"}\r\n`,
      'utf8'
    )
  } else {
    writeFileSync(
      fakeFlutter,
      `#!/bin/sh\ncase "$1" in\n  devices) printf '%s\\n' '${devicesJson}' ;;\n  emulators) printf '0 emulators.\\n' ;;\n  --version) printf '{"frameworkVersion":"3.29.0"}\\n' ;;\nesac\n`,
      { mode: 0o755 }
    )
  }
  const prevOrcaCli = process.env.ORCA_CLI
  process.env.ORCA_CLI = path.join(tmpDir, 'nonexistent-orca-cli')

  const commandHandlers = new Map<string, () => Promise<unknown>>()
  const posted: { event: string; payload: unknown }[] = []
  const statusUpdates: { id?: string; text?: string }[] = []
  const store = new Map<string, unknown>()
  const noopDispose = () => ({ dispose() {} })
  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    commands: {
      register: (id: string, fn: () => Promise<unknown>) => {
        commandHandlers.set(id, fn)
        return noopDispose()
      }
    },
    events: { on: () => noopDispose() },
    hooks: { on: () => noopDispose() },
    panels: {
      handle: () => noopDispose(),
      post: (event: string, payload: unknown) => { posted.push({ event, payload }) }
    },
    host: {
      call: async (method: string, params?: unknown) => {
        if (method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-test', kind: 'folder', name: 'sample_app', path: tmpDir, branch: null, hostId: 'local' }] }
        }
        if (method === 'workspace.readContext') {
          return { workspaceId: 'ws-test', branch: 'main', displayName: 'sample_app', terminals: [] }
        }
        if (method === 'settings.get') {
          return { settings: { flutterExecutable: fakeFlutter } }
        }
        if (method === 'statusBar.update' && params && typeof params === 'object') {
          statusUpdates.push(params as { id?: string; text?: string })
        }
        return { ok: true }
      },
      has: () => true
    },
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
    const handler = commandHandlers.get('flutter.nextDevice')
    assert.ok(handler, 'flutter.nextDevice handler should be registered')

    const runStorageKey = `run:${sessionKey('ws-test', '.')}`
    const pinStorageKey = `devicePinned:${sessionKey('ws-test', '.')}`

    // First click scans & auto-selects iPhone without opening Devices tab
    const first = await handler()
    assert.ok(String(first).includes('iPhone'), `Expected iPhone selection, got: ${String(first)}`)
    assert.equal((store.get(runStorageKey) as { deviceId?: string })?.deviceId, '00008030-1234')
    assert.equal(posted.some(p => p.event === 'tools.openTab'), false)

    // Second click switches immediately to macOS and pins it
    const second = await handler()
    assert.ok(String(second).includes('macOS'), `Expected macOS selection, got: ${String(second)}`)
    assert.equal((store.get(runStorageKey) as { deviceId?: string })?.deviceId, 'macos')
    assert.equal(store.get(pinStorageKey), 'macos')
    assert.equal(statusUpdates.filter(u => u.id === 'device').pop()?.text, 'macOS')

    // Third click cycles back to iPhone and updates emulator label to iPhone Mirroring
    const third = await handler()
    assert.ok(String(third).includes('iPhone'), `Expected cycle back to iPhone, got: ${String(third)}`)
    assert.equal((store.get(runStorageKey) as { deviceId?: string })?.deviceId, '00008030-1234')
    assert.equal(statusUpdates.filter(u => u.id === 'device').pop()?.text, 'iPhone')
    assert.equal(statusUpdates.filter(u => u.id === 'emulator').pop()?.text, 'iPhone Mirroring')
    assert.equal(posted.some(p => p.event === 'tools.openTab'), false)
  } finally {
    if (prevOrcaCli === undefined) delete process.env.ORCA_CLI
    else process.env.ORCA_CLI = prevOrcaCli
    await deactivate()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('OrcaBrowserTabs.open creates one split-right tab beside primary pane without closing Output or creating blank tabs', async () => {
  if (process.platform === 'win32') return
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'orca-flutter-tabs-'))
  const logFile = path.join(tmpDir, 'cli.log')
  const stateFile = path.join(tmpDir, 'tabs.json')
  const fakeOrca = path.join(tmpDir, 'orca')
  writeFileSync(
    stateFile,
    JSON.stringify([
      { browserPageId: 'out-1', title: 'Flutter Output · app', url: 'http://127.0.0.1:5000/console?token=abc', loaded: true }
    ]),
    'utf8'
  )
  writeFileSync(
    fakeOrca,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const stateFile = ${JSON.stringify(stateFile)};
const tabs = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
if (args[0] === 'tab' && args[1] === 'list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { tabs } }));
} else if (args[0] === 'tab' && args[1] === 'create') {
  const url = args[args.indexOf('--url') + 1];
  const created = { browserPageId: 'dev-1', title: 'Flutter DevTools', url, loaded: true };
  tabs.push(created);
  fs.writeFileSync(stateFile, JSON.stringify(tabs));
  process.stdout.write(JSON.stringify({ ok: true, result: { browserPageId: 'dev-1' } }));
} else {
  process.stdout.write(JSON.stringify({ ok: true }));
}
`,
    { mode: 0o755 }
  )

  const prevOrcaCli = process.env.ORCA_CLI
  process.env.ORCA_CLI = fakeOrca
  try {
    const tabs = new OrcaBrowserTabs()
    let anchored = 0
    const created = await tabs.open({
      slot: 'devtools:ws1',
      url: 'http://127.0.0.1:9100/network?dashTool=orca',
      worktree: tmpDir,
      mode: 'split-reuse',
      matcher: tab => Boolean(tab.title?.startsWith('Flutter DevTools') || tab.url?.includes('dashTool=orca')),
      beforeCreate: async () => { anchored++ }
    })
    assert.deepEqual(created, { reused: false, pageId: 'dev-1' })
    assert.equal(anchored, 1)

    // Subsequent open (even from a fresh OrcaBrowserTabs instance) reuses dev-1 in-place
    const restarted = new OrcaBrowserTabs()
    const reused = await restarted.open({
      slot: 'devtools:ws1',
      url: 'http://127.0.0.1:9100/performance?dashTool=orca',
      worktree: tmpDir,
      mode: 'split-reuse',
      matcher: tab => Boolean(tab.title?.startsWith('Flutter DevTools') || tab.url?.includes('dashTool=orca')),
      beforeCreate: async () => { anchored++ }
    })
    assert.deepEqual(reused, { reused: true, pageId: 'dev-1' })
    assert.equal(anchored, 1)

    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    assert.equal(calls.some(c => c[0] === 'tab' && c[1] === 'close'), false)
    assert.equal(calls.some(c => c.includes('about:blank')), false)
    const createCalls = calls.filter(c => c[0] === 'tab' && c[1] === 'create')
    assert.equal(createCalls.length, 1)
    assert.ok(createCalls[0].includes('--split') && createCalls[0].includes('right'))
  } finally {
    if (prevOrcaCli === undefined) delete process.env.ORCA_CLI
    else process.env.ORCA_CLI = prevOrcaCli
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
