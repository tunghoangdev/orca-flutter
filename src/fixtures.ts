import { defaultBuild, defaultOptions, defaultToggles, emptyProblems, type Session, type Snapshot } from './types.ts'

export function previewSnapshot(): Snapshot {
  return {
    workspaces: [{ id: 'preview', name: 'my_flutter_app', path: '/workspace/my_flutter_app', branch: 'main', hostId: 'local', project: 'my_flutter_app', lastActivityAt: Date.now() }],
    projects: [{ path: '/workspace/my_flutter_app', relativePath: '.', name: 'my_flutter_app', kind: 'flutter', app: true }],
    selection: { workspaceId: 'preview', projectPath: '.' },
    options: { ...defaultOptions, deviceId: 'emulator-5554', flavor: 'dev' },
    configs: { Dev: { ...defaultOptions, deviceId: 'emulator-5554', flavor: 'dev' } },
    build: { ...defaultBuild },
    devices: [
      { id: 'emulator-5554', name: 'Pixel 9 Pro API 35', platform: 'android-arm64', platformType: 'android', emulator: true, emulatorId: 'Pixel_9_Pro' },
      { id: 'chrome', name: 'Chrome', platform: 'web-javascript', platformType: 'web', emulator: false, emulatorId: null }
    ],
    emulators: [{ id: 'Pixel_9_Pro', name: 'Pixel 9 Pro', platform: 'android' }],
    images: [{ id: 'system-images;android-35;google_apis;arm64-v8a', label: 'android-35 · google_apis · arm64-v8a' }],
    sessions: [],
    jobs: [],
    sdkVersion: 'Flutter 3.29.0',
    sdkFvm: false,
    notice: '',
    release: [{ platform: 'android', level: 'ok', messages: [] }],
    packages: null,
    packagesStatus: 'idle',
    packagesMessage: '',
    creatable: null,
    tests: { tree: [], counts: { idle: 0, running: 0, passed: 0, failed: 0, skipped: 0 }, running: false, log: '', coverage: null, startedAt: null, finishedAt: null },
    problems: emptyProblems(),
    enablablePlatforms: ['macos'],
    devToolsExtensions: ['provider'],
    orcaEmulators: [
      { backend: 'android', id: 'emulator-5554', name: 'Pixel 9 Pro API 35', state: 'booted', detail: 'device', osVersion: '15', apiLevel: '35' },
      { backend: 'ios', id: '0EAF8CF4-D249-4246-BBAF-CEA3A254E393', name: 'iPhone 16', state: 'shutdown', detail: 'iOS 26.4', osVersion: null, apiLevel: null }
    ],
    orcaAttachedEmulators: [
      { backend: 'android', deviceUdid: 'emulator-5554', streamUrl: 'scrcpy://emulator-5554' }
    ],
    physicalIosDevices: [],
    autoAttachEmulatorOnRun: true,
    autoOpenDevToolsOnRun: false,
    headlessScrcpyOnAttach: true
  }
}

export function runningSession(): Session {
  return {
    key: '["preview","."]',
    workspaceId: 'preview',
    projectPath: '.',
    projectName: 'my_flutter_app',
    deviceId: 'emulator-5554',
    mode: 'debug',
    status: 'running',
    appId: 'app-1',
    devToolsUrl: 'http://127.0.0.1:9100/?uri=http://127.0.0.1:50000/',
    vmServiceUri: 'ws://127.0.0.1:50000/ws',
    inspectable: true,
    toggles: { ...defaultToggles },
    platform: 'default',
    brightness: 'default',
    launch: 'run',
    message: 'App running. Hot reload is ready.',
    logs: '$ flutter run --machine -d emulator-5554 --flavor dev\nSyncing files to device Pixel 9 Pro…\nHot reload ready.\n'
  }
}
