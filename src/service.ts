import type { OrcaWorkerApi } from 'orca/worker'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { FlutterSession } from './flutter-session.ts'
import { capture, ManagedProcess, parseEmulators, parseToolJson, spawnSpec, tail, type Command } from './process.ts'
import { buildToolEnv, loadLoginShellEnv } from './env.ts'
import { discoverProjects, inside, installedImages, isFvmSdk, projectAt, resolveTools, sessionKey, validateRunOptions, type Toolchain, type ToolSettings } from './projects.ts'
import { discoverDevToolsExtensions, enablablePlatforms, formatDartSource, parseAnalyzeMachine, platformTypeOf, SUPPORTED_PLATFORMS } from './analyze.ts'
import { buildDevToolsPageUrl, killStalePids, killTree, startTooling, type ToolingHandle } from './dtd.ts'
import { OutputConsoleServer } from './output-server.ts'
import {
  attachOrcaEmulator as cliAttachOrcaEmulator,
  closeBrowserTab,
  copyToClipboard,
  createAnchorTab,
  detachOrcaEmulator as cliDetachOrcaEmulator,
  focusBrowserTab,
  focusFirstPane,
  formatStatusBarDeviceLabel,
  listOrcaAttachedEmulators,
  listOrcaEmulatorDevices,
  listPhysicalIosDevices,
  openEditorAt,
  openIphoneMirroring,
  openPluginPanel,
  OrcaBrowserTabs,
  parseDevicectlDevices,
  parseSimctlDevices,
  pickNextFlutterDevice,
  pickPreferredFlutterDevice,
  pickPreferredOrcaDevice,
  resolveSimctlTarget,
  type SimctlDevice
} from './orca-cli.ts'
import { releaseChecks } from './release.ts'
import { findTestFiles, lcovPercent, TestTree } from './tests.ts'
import { parseOutdated, pubArgs, type PubAction } from './pub.ts'
import { attachArgs, buildArgs, checkOptions, coerceBuild, coerceOptions, display, runArgs, splitArgs } from './args.ts'
import {
  branchName,
  brightnessOverrides,
  defaultToggles,
  devToolsPages,
  dumpKinds,
  emptyProblems,
  emptySnapshot,
  isLocal,
  platformOverrides,
  taskActions,
  type AndroidImage,
  type BrightnessOverride,
  type BuildOptions,
  type DebugToggle,
  type Device,
  type DevToolsTabMode,
  type DumpKind,
  type Emulator,
  type Job,
  type OrcaEmulatorDevice,
  type OrcaEmulatorSession,
  type PackageInfo,
  type PhysicalIosDevice,
  type PlatformOverride,
  type ProblemsState,
  type Project,
  type ReleaseCheck,
  type RunOptions,
  type SdkMode,
  type Selection,
  type Session,
  type Snapshot,
  type TaskAction,
  type WidgetNode,
  type Workspace
} from './types.ts'

const execFileAsync = promisify(execFile)

interface DeviceCache {
  devices: Device[]
  emulators: Emulator[]
  images: AndroidImage[]
  sdkVersion: string
  notice: string
  updatedAt: number
}

interface WorkspaceTooling extends ToolingHandle {
  workspacePath: string
  announced: string
  registeredVm: string | null
}

interface PreviewProcess {
  child: ChildProcess
  url: string
  workspacePath: string
}

const active = (session: Session) => ['starting', 'running', 'stopping'].includes(session.status)
const STATIC_DEVTOOLS_PAGES = new Set(['deep-links', 'app-size', 'dtd'])

function flutterCmd(tools: Toolchain, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Command {
  return { executable: tools.flutter, args: [...tools.flutterPrefix, ...args], cwd, env }
}

function dartCmd(tools: Toolchain, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Command {
  return { executable: tools.dart, args: [...tools.dartPrefix, ...args], cwd, env }
}

function pageTitle(page: string): string {
  const known = devToolsPages.find(p => p.id === page)
  return `Flutter DevTools · ${known ? known.title : page.replace(/_ext$/, '')}`
}

export class FlutterTools {
  private sessions = new Map<string, FlutterSession>()
  private jobs: Job[] = []
  private processes = new Map<string, ManagedProcess>()
  private options = new Map<string, RunOptions>()
  private projectCache = new Map<string, { at: number; projects: Project[] }>()
  private releaseCache = new Map<string, { at: number; checks: ReleaseCheck[] }>()
  private testRuns = new Map<string, { tree: TestTree; listedAt: number; process: ManagedProcess | null; coverage: number | null; startedAt: number | null; finishedAt: number | null }>()
  private packageCache = new Map<string, { packages: PackageInfo[] | null; status: 'idle' | 'checking' | 'failed'; message: string }>()
  private problemCache = new Map<string, ProblemsState>()
  private analyzeSeq = new Map<string, number>()
  private devices = new Map<string, DeviceCache>()
  private orcaEmulatorCache = new Map<string, { devices: OrcaEmulatorDevice[]; attached: OrcaEmulatorSession[]; loaded: boolean }>()
  private physicalIosCache: PhysicalIosDevice[] = []
  private scrcpyProcesses = new Map<string, ManagedProcess>()
  private browserTabs = new OrcaBrowserTabs()
  private outputServer: OutputConsoleServer
  private tooling: Promise<WorkspaceTooling> | null = null
  private preview: PreviewProcess | null = null
  private pending = new Set<string>()
  private timer?: ReturnType<typeof setTimeout>
  private saveReloadTimer?: ReturnType<typeof setTimeout>
  private saveAnalyzeTimer?: ReturnType<typeof setTimeout>
  private spinAction: 'reload' | 'restart' | null = null
  private spinFrame = 0
  private spinTimer?: ReturnType<typeof setInterval>
  private disposed = false
  private starting = new Set<string>()
  private autoRefreshing = new Set<string>()
  private refreshInFlight = new Map<string, Promise<Snapshot | null>>()
  private reservedDevices = new Set<string>()
  private lastSelection: Selection | null = null
  private focusedIsFlutter = false
  /** Tracks which DevTools page was last opened per workspace so auto-connect preserves the active page. */
  private lastDevToolsPage = new Map<string, string>()
  private lastConnectedVmForTab = new Map<string, string>()
  private lastLaunch = new Map<string, 'run' | 'attach'>()
  /** Most recently opened/saved workspace-relative file per workspace, used to anchor splits to the primary editor pane. */
  private lastWorkspaceFile = new Map<string, string>()

  constructor(private orca: OrcaWorkerApi) {
    this.outputServer = new OutputConsoleServer({
      getSession: key => {
        const s = this.sessions.get(key)?.state
        if (!s) return null
        return {
          title: s.projectName,
          status: s.status,
          mode: s.mode,
          deviceId: s.deviceId,
          message: s.message,
          logs: s.logs
        }
      },
      onControl: async (key, action) => {
        const s = this.sessions.get(key)
        if (!s || !active(s.state)) throw new Error('No running app for this output tab.')
        if (action !== 'stop' && s.state.mode !== 'debug') throw new Error('Hot reload and restart require debug mode.')
        await s.control(action)
      },
      onClearLogs: key => {
        const s = this.sessions.get(key)
        if (!s) return
        s.state.logs = ''
        this.changed(s.state.workspaceId)
      },
      onOpenLocation: async (key, file, line, column) => {
        const s = this.sessions.get(key)?.state
        if (!s) throw new Error('Session not found.')
        const selection: Selection = { workspaceId: s.workspaceId, projectPath: s.projectPath }
        let target = file.trim()
        const pkgMatch = /^package:([a-zA-Z0-9_]+)\/(.+)$/.exec(target)
        if (pkgMatch) {
          if (pkgMatch[1] !== s.projectName) throw new Error(`Cannot open external package file: ${target}`)
          target = `lib/${pkgMatch[2]}`
        }
        const fullRel = s.projectPath === '.' ? target : `${s.projectPath}/${target}`
        await this.openFile(selection, fullRel, line, column)
      }
    })
  }

  async init(): Promise<void> {
    await loadLoginShellEnv().catch(() => {})
    try {
      const stale = await this.orca.storage.get('toolingPids')
      killStalePids(stale)
      await this.orca.storage.set('toolingPids', [])
    } catch {
      // ignore storage errors at startup
    }
    this.updateStatusBar()
    // Detect whether the currently focused workspace is a Flutter/Dart project and show/hide Status Bar accordingly.
    await this.onWorkspaceFocusChanged().catch(() => {})
  }

  /** Called on startup and every `workspace.changed` event: shows Status Bar only inside Flutter/Dart workspaces. */
  async onWorkspaceFocusChanged(): Promise<void> {
    if (this.disposed) return
    const all = await this.workspaces().catch(() => [])
    const workspace = await this.focused(all)
    if (!workspace || !isLocal(workspace)) {
      this.focusedIsFlutter = false
      this.updateStatusBar()
      return
    }
    const cached = this.projectCache.get(workspace.id)
    const projects = cached && Date.now() - cached.at < 60_000 ? cached.projects : await discoverProjects(workspace)
    this.projectCache.set(workspace.id, { at: Date.now(), projects })
    if (!projects.length) {
      this.focusedIsFlutter = false
      this.updateStatusBar()
      return
    }
    this.focusedIsFlutter = true
    const savedPath = await this.orca.storage.get(`project:${workspace.id}`).catch(() => null)
    const project = projects.find(p => p.relativePath === savedPath) ?? projects[0]
    const selection: Selection = { workspaceId: workspace.id, projectPath: project.relativePath }
    this.lastSelection = selection
    await this.savedOptions(selection).catch(() => {})
    this.updateStatusBar()

    // Warm up devices in background if not yet cached or stale (>30s) for this SDK.
    const toolSettings = await this.settings().catch(() => ({} as ToolSettings))
    const env = await this.toolEnv(toolSettings).catch(() => process.env)
    const tools = resolveTools(project, workspace, toolSettings, env)
    const cacheKey = this.deviceCacheKey(tools)
    const cachedDevices = this.devices.get(cacheKey)
    if (!cachedDevices || Date.now() - cachedDevices.updatedAt > 30_000) {
      void this.backgroundRefresh(selection, cacheKey)
    }
  }

  private backgroundRefresh(selection: Selection, cacheKey: string): Promise<Snapshot | null> {
    const existing = this.refreshInFlight.get(cacheKey)
    if (existing) return existing
    this.autoRefreshing.add(cacheKey)
    const promise = this.refresh(selection)
      .catch(err => {
        this.orca.log(`Device scan warning: ${String(err)}`)
        return null
      })
      .finally(() => {
        this.autoRefreshing.delete(cacheKey)
        if (this.refreshInFlight.get(cacheKey) === promise) this.refreshInFlight.delete(cacheKey)
      })
    this.refreshInFlight.set(cacheKey, promise)
    return promise
  }

  private async toolEnv(settings?: ToolSettings): Promise<NodeJS.ProcessEnv> {
    const shellEnv = await loadLoginShellEnv()
    return buildToolEnv({ shellEnv, androidSdkSetting: settings?.androidSdkPath })
  }

  private async rememberPid(pids: number[]): Promise<void> {
    try {
      const prev = await this.orca.storage.get('toolingPids')
      const merged = [...new Set([...(Array.isArray(prev) ? prev.filter((p): p is number => typeof p === 'number') : []), ...pids])]
      await this.orca.storage.set('toolingPids', merged)
    } catch {
      // non-fatal
    }
  }

  private changed(workspaceId: string): void {
    if (this.disposed) return
    this.pending.add(workspaceId)
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      for (const id of this.pending) this.orca.panels.post('tools.changed', { workspaceId: id })
      this.pending.clear()
      this.updateStatusBar()
    }, 250)
  }

  private updateStatusBar(): void {
    if (this.disposed) return
    const setBar = (params: Parameters<OrcaWorkerApi['host']['call']>[1]) =>
      void this.orca.host.call('statusBar.update', params as never).catch(() => {})

    // Hide every Flutter Status Bar item when the focused workspace is not a Flutter/Dart project.
    if (!this.focusedIsFlutter) {
      for (const id of ['device', 'run', 'reload', 'restart', 'stop', 'devtools', 'emulator', 'flutter']) {
        setBar({ id, visible: false })
      }
      return
    }

    const activeSessions = [...this.sessions.values()].filter(session => active(session.state))
    const primary = activeSessions[0]?.state
    const hasActive = activeSessions.length > 0
    const canHotReload = activeSessions.some(s => s.state.status === 'running' && s.state.mode === 'debug')
    const inspectable = activeSessions.some(s => s.state.status === 'running' && s.state.inspectable)

    const sel = this.lastSelection
    const currentDeviceId = primary?.deviceId || (sel ? this.options.get(sessionKey(sel.workspaceId, sel.projectPath))?.deviceId : '') || ''
    const hasDevice = currentDeviceId !== ''
    let deviceLabel = 'No device'
    let deviceIsMobile = false
    let deviceIsPhysicalIos = false
    let connectedDevices: Device[] = []
    if (currentDeviceId) {
      for (const cache of this.devices.values()) {
        const hit = cache.devices.find(d => d.id === currentDeviceId)
        if (hit) {
          connectedDevices = cache.devices
          deviceLabel = formatStatusBarDeviceLabel(hit, cache.devices)
          deviceIsMobile = hit.platformType === 'android' || hit.platformType === 'ios'
          deviceIsPhysicalIos = hit.platformType === 'ios' && !hit.emulator
          break
        }
      }
      if (!deviceIsPhysicalIos && this.physicalIosCache.some(p => p.udid === currentDeviceId || p.identifier === currentDeviceId)) {
        deviceIsPhysicalIos = true
        deviceIsMobile = true
      }
      if (deviceLabel === 'No device') deviceLabel = currentDeviceId
    }
    const workspaceOrcaCache = sel ? this.orcaEmulatorCache.get(sel.workspaceId) : undefined
    const hasMobileVirtual =
      (workspaceOrcaCache?.devices.some(d => d.backend === 'android' || d.backend === 'ios') ?? false) ||
      [...this.devices.values()].some(c => c.emulators.some(e => e.platform === 'ios' || e.platform.toLowerCase().includes('android'))) ||
      this.physicalIosCache.some(p => p.tunnelState.toLowerCase() === 'connected')

    let errors = 0
    let warnings = 0
    for (const p of this.problemCache.values()) {
      errors += p.counts.error
      warnings += p.counts.warning
    }
    const diagSuffix = errors || warnings ? ` · ${errors}E ${warnings}W` : ''
    const runText = hasActive
      ? `Flutter · ${activeSessions.length === 1 ? primary!.status : `${activeSessions.length} running`}${diagSuffix}`
      : `Flutter: Idle${diagSuffix}`
    const tone = errors > 0 ? 'danger' : hasActive ? 'success' : warnings > 0 ? 'warning' : 'neutral'

    const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
    const spinGlyph = SPINNER[this.spinFrame % SPINNER.length]

    const deviceTooltip =
      connectedDevices.length > 1
        ? `${deviceLabel} (${currentDeviceId}) · Click to switch to next device (${connectedDevices.length} connected)`
        : `${deviceLabel}${currentDeviceId ? ` (${currentDeviceId})` : ''} · Click to scan for devices`
    setBar({ id: 'device', text: deviceLabel, tooltip: deviceTooltip, visible: true })
    setBar({ id: 'run', text: 'Run', tone: 'accent', visible: !hasActive && hasDevice })
    setBar({
      id: 'reload',
      icon: this.spinAction === 'reload' ? 'refresh' : 'zap',
      text: this.spinAction === 'reload' ? `${spinGlyph} Reloading` : 'Reload',
      tone: this.spinAction === 'reload' ? 'warning' : 'accent',
      visible: canHotReload || this.spinAction === 'reload'
    })
    setBar({
      id: 'restart',
      icon: 'refresh',
      text: this.spinAction === 'restart' ? `${spinGlyph} Restarting` : 'Restart',
      tone: 'warning',
      visible: canHotReload || this.spinAction === 'restart'
    })
    setBar({ id: 'stop', text: 'Stop', tone: 'danger', visible: hasActive })
    setBar({ id: 'devtools', text: 'DevTools', visible: inspectable })
    setBar({ id: 'emulator', text: deviceIsPhysicalIos ? 'iPhone Mirroring' : 'Start Device', visible: (hasDevice && deviceIsMobile) || (!hasActive && hasMobileVirtual) })
    setBar({ id: 'flutter', text: runText, tone, visible: true })
  }

  private startSpin(action: 'reload' | 'restart'): void {
    this.stopSpin()
    this.spinAction = action
    this.spinFrame = 0
    this.updateStatusBar()
    this.spinTimer = setInterval(() => {
      this.spinFrame = (this.spinFrame + 1) % 10
      this.updateStatusBar()
    }, 120)
  }

  private stopSpin(): void {
    if (this.spinTimer) {
      clearInterval(this.spinTimer)
      this.spinTimer = undefined
    }
    if (this.spinAction !== null) {
      this.spinAction = null
      this.updateStatusBar()
    }
  }

  private async workspaces(): Promise<Workspace[]> {
    const result = await this.orca.host.call('workspace.list', { includeStatus: true }).catch(() => this.orca.host.call('workspace.list'))
    return result.workspaces.map(({ id, name, path: wsPath, branch, hostId, project, status }) => ({
      id,
      name,
      path: wsPath,
      branch: branchName(branch) || null,
      hostId,
      project: project ?? null,
      lastActivityAt: status?.lastActivityAt ?? null
    }))
  }

  private async focused(workspaces: Workspace[]): Promise<Workspace | undefined> {
    const local = workspaces.filter(isLocal)
    const context = await this.orca.host.call('workspace.readContext').catch(() => null)
    if (context?.workspaceId) {
      const byId = local.find(workspace => workspace.id === context.workspaceId || workspace.id.endsWith(`::${context.workspaceId}`))
      if (byId) return byId
    }
    if (context) {
      const byName = local.filter(workspace => workspace.name === context.displayName && (workspace.branch ?? '') === branchName(context.branch))
      if (byName.length === 1) return byName[0]
      const byBranch = context.branch ? local.filter(workspace => workspace.branch === branchName(context.branch)) : []
      if (byBranch.length === 1) return byBranch[0]
    }
    return local.length === 1 ? local[0] : undefined
  }

  private async selected(input: Selection): Promise<{ workspace: Workspace; project: Project }> {
    if (!input || typeof input.workspaceId !== 'string' || typeof input.projectPath !== 'string') {
      throw new Error('Select a workspace and a Dart or Flutter project first.')
    }
    const workspace = (await this.workspaces()).find(workspace => workspace.id === input.workspaceId)
    if (!workspace) throw new Error('This workspace is no longer available. Refresh the project list.')
    return { workspace, project: await projectAt(workspace, input.projectPath) }
  }

  async settings(): Promise<ToolSettings> {
    const settings = (await this.orca.host.call('settings.get')).settings
    const tabMode = settings.devToolsTabMode
    const sdkMode = settings.sdkMode
    return {
      flutterExecutable: typeof settings.flutterExecutable === 'string' ? settings.flutterExecutable : '',
      dartExecutable: typeof settings.dartExecutable === 'string' ? settings.dartExecutable : '',
      androidSdkPath: typeof settings.androidSdkPath === 'string' ? settings.androidSdkPath : '',
      sdkMode: (sdkMode === 'fvm' || sdkMode === 'flutter' ? sdkMode : 'auto') as SdkMode,
      hotReloadOnSave: settings.hotReloadOnSave !== false,
      formatOnSave: settings.formatOnSave === true,
      analyzeOnSave: settings.analyzeOnSave !== false,
      autoOpenOutput: settings.autoOpenOutput !== false,
      splitRightOrcaEmulator: settings.splitRightOrcaEmulator !== false,
      autoAttachEmulatorOnRun: settings.autoAttachEmulatorOnRun !== false,
      autoOpenDevToolsOnRun: settings.autoOpenDevToolsOnRun === true,
      headlessScrcpyOnAttach: settings.headlessScrcpyOnAttach !== false,
      headlessScrcpyArgs: typeof settings.headlessScrcpyArgs === 'string' ? settings.headlessScrcpyArgs : '--keep-active -S',
      devToolsTabMode: (tabMode === 'reuse' || tabMode === 'new-tab' ? tabMode : 'split-reuse') as DevToolsTabMode
    }
  }

  async setSetting(key: 'autoAttachEmulatorOnRun' | 'autoOpenDevToolsOnRun' | 'headlessScrcpyOnAttach', value: boolean): Promise<void> {
    if (!['autoAttachEmulatorOnRun', 'autoOpenDevToolsOnRun', 'headlessScrcpyOnAttach'].includes(key) || typeof value !== 'boolean') {
      throw new Error('Unknown setting.')
    }
    await this.orca.host.call('settings.set', { key, value })
    if (this.lastSelection) this.changed(this.lastSelection.workspaceId)
  }

  private async savedOptions(selection: Selection): Promise<RunOptions> {
    const key = sessionKey(selection.workspaceId, selection.projectPath)
    const cached = this.options.get(key)
    if (cached) return { ...cached }
    const options = coerceOptions(await this.orca.storage.get(`run:${key}`))
    this.options.set(key, options)
    return { ...options }
  }

  private async savedConfigs(selection: Selection): Promise<Record<string, RunOptions>> {
    const stored = await this.orca.storage.get(`configs:${sessionKey(selection.workspaceId, selection.projectPath)}`)
    const configs: Record<string, RunOptions> = {}
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [name, value] of Object.entries(stored)) configs[name] = coerceOptions(value)
    }
    return configs
  }

  private async savedBuild(selection: Selection): Promise<BuildOptions> {
    return coerceBuild(await this.orca.storage.get(`build:${sessionKey(selection.workspaceId, selection.projectPath)}`))
  }

  private deviceCacheKey(tools: Toolchain): string {
    return `${tools.flutter}|${tools.flutterPrefix.join(' ')}`
  }

  async snapshot(input: { workspaceId?: string; projectPath?: string } = {}): Promise<Snapshot> {
    const snapshot = emptySnapshot()
    snapshot.workspaces = await this.workspaces()
    const workspace = input.workspaceId
      ? snapshot.workspaces.find(workspace => workspace.id === input.workspaceId)
      : await this.focused(snapshot.workspaces)
    if (!workspace) {
      snapshot.notice = 'Choose the workspace containing your Dart or Flutter project.'
      return snapshot
    }
    if (!isLocal(workspace)) {
      snapshot.notice = 'This version supports local workspaces. Open a local checkout for Flutter tools.'
      return snapshot
    }
    const cached = this.projectCache.get(workspace.id)
    if (cached && Date.now() - cached.at < 60_000) snapshot.projects = cached.projects
    else {
      snapshot.projects = await discoverProjects(workspace)
      this.projectCache.set(workspace.id, { at: Date.now(), projects: snapshot.projects })
    }
    const savedPath = await this.orca.storage.get(`project:${workspace.id}`)
    const project = snapshot.projects.find(project => project.relativePath === (input.projectPath ?? savedPath)) ?? snapshot.projects[0]
    if (!project) {
      if (!input.workspaceId) this.focusedIsFlutter = false
      snapshot.notice = 'No Dart or Flutter project in this workspace yet (searched six levels deep, skipping hidden and build folders).'
      snapshot.creatable = { workspaceId: workspace.id, empty: !existsSync(path.join(workspace.path, 'pubspec.yaml')) }
      snapshot.jobs = this.jobs.filter(job => job.workspaceId === workspace.id).map(job => ({ ...job }))
      this.updateStatusBar()
      return snapshot
    }
    this.focusedIsFlutter = true
    snapshot.selection = { workspaceId: workspace.id, projectPath: project.relativePath }
    this.lastSelection = snapshot.selection
    if (savedPath !== project.relativePath) await this.orca.storage.set(`project:${workspace.id}`, project.relativePath)
    snapshot.options = await this.savedOptions(snapshot.selection)
    snapshot.configs = await this.savedConfigs(snapshot.selection)
    snapshot.build = await this.savedBuild(snapshot.selection)
    const toolSettings = await this.settings()
    const env = await this.toolEnv(toolSettings)
    const tools = resolveTools(project, workspace, toolSettings, env)
    if (project.kind === 'flutter') {
      const cachedRelease = this.releaseCache.get(project.path)
      if (cachedRelease && Date.now() - cachedRelease.at < 15_000) snapshot.release = cachedRelease.checks
      else {
        snapshot.release = await releaseChecks(project.path)
        this.releaseCache.set(project.path, { at: Date.now(), checks: snapshot.release })
      }
    }
    snapshot.tests = await this.testSnapshot(project)
    snapshot.problems = this.problemCache.get(project.path) ?? emptyProblems()
    const pub = this.packageCache.get(project.path)
    if (pub) {
      snapshot.packages = pub.packages
      snapshot.packagesStatus = pub.status
      snapshot.packagesMessage = pub.message
    }
    snapshot.sdkFvm = tools.fvm || isFvmSdk(tools.flutter)
    const cacheKey = this.deviceCacheKey(tools)
    const deviceCache = this.devices.get(cacheKey)
    if (deviceCache) {
      snapshot.devices = deviceCache.devices
      snapshot.emulators = deviceCache.emulators
      snapshot.images = deviceCache.images
      snapshot.sdkVersion = deviceCache.sdkVersion
      snapshot.notice = deviceCache.notice
    } else {
      snapshot.notice = 'Detecting Flutter SDK and connected devices…'
      void this.backgroundRefresh(snapshot.selection, cacheKey)
    }
    if (project.kind === 'flutter') {
      const types = [
        ...snapshot.devices.map(d => d.platformType),
        ...snapshot.emulators.map(e => platformTypeOf(e.platform))
      ]
      snapshot.enablablePlatforms = enablablePlatforms(project.path, types)
    }
    snapshot.devToolsExtensions = discoverDevToolsExtensions(project.path)
    snapshot.autoAttachEmulatorOnRun = toolSettings.autoAttachEmulatorOnRun !== false
    snapshot.autoOpenDevToolsOnRun = toolSettings.autoOpenDevToolsOnRun === true
    snapshot.headlessScrcpyOnAttach = toolSettings.headlessScrcpyOnAttach !== false
    const orcaEmu = this.orcaEmulatorCache.get(workspace.id)
    if (orcaEmu) {
      snapshot.orcaEmulators = orcaEmu.devices
      snapshot.orcaAttachedEmulators = orcaEmu.attached
    }
    snapshot.physicalIosDevices = this.physicalIosCache
    snapshot.sessions = [...this.sessions.values()]
      .filter(session => session.state.workspaceId === workspace.id)
      .map(session => ({ ...session.state }))
    snapshot.jobs = this.jobs
      .filter(job => job.workspaceId === workspace.id && job.projectPath === project.relativePath)
      .map(job => ({ ...job }))
    this.updateStatusBar()
    return snapshot
  }

  async saveOptions(selection: Selection, options: RunOptions, source: 'user' | 'auto' = 'user'): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    const value = coerceOptions(options)
    checkOptions(value)
    const key = sessionKey(selection.workspaceId, selection.projectPath)
    await this.orca.storage.set(`run:${key}`, value)
    this.options.set(key, value)
    if (source === 'user' && value.deviceId) {
      const toolSettings = await this.settings().catch(() => ({} as ToolSettings))
      const env = await this.toolEnv(toolSettings).catch(() => process.env)
      const tools = resolveTools(project, workspace, toolSettings, env)
      const dev = this.devices.get(this.deviceCacheKey(tools))?.devices.find(d => d.id === value.deviceId)
      const isNonMobile = !!dev?.platformType && dev.platformType !== 'ios' && dev.platformType !== 'android'
      await this.orca.storage.set(`devicePinned:${key}`, isNonMobile ? value.deviceId : null).catch(() => {})
    }
    this.updateStatusBar()
    void this.syncTooling()
  }

  async saveConfig(selection: Selection, name: string, options: RunOptions | null): Promise<void> {
    await this.selected(selection)
    if (typeof name !== 'string' || !/^[\w .()-]{1,60}$/.test(name.trim())) {
      throw new Error('Name configurations with up to 60 letters, numbers, spaces, dots, dashes or brackets.')
    }
    const configs = await this.savedConfigs(selection)
    if (options === null) delete configs[name.trim()]
    else {
      const value = coerceOptions(options)
      checkOptions(value)
      if (!(name.trim() in configs) && Object.keys(configs).length >= 30) throw new Error('Delete a configuration first (30 maximum).')
      configs[name.trim()] = value
      await this.saveOptions(selection, value)
    }
    await this.orca.storage.set(`configs:${sessionKey(selection.workspaceId, selection.projectPath)}`, configs)
  }

  async refresh(selection: Selection, signal?: AbortSignal): Promise<Snapshot> {
    const { workspace, project } = await this.selected(selection)
    this.projectCache.delete(workspace.id)
    const toolSettings = await this.settings()
    const env = await this.toolEnv(toolSettings)
    const tools = resolveTools(project, workspace, toolSettings, env)
    const cache: DeviceCache = { devices: [], emulators: [], images: await installedImages(tools.androidSdk), sdkVersion: '', notice: '', updatedAt: 0 }
    const notices: string[] = []
    for (const command of ['devices', 'emulators', '--version'] as const) {
      try {
        const result = await capture(
          flutterCmd(tools, command === 'emulators' ? ['emulators'] : [command, '--machine'], project.path, env),
          { signal, timeoutMs: 35_000 }
        )
        if (result.code !== 0) throw new Error(tail('', result.stderr || result.stdout, 1500).trim() || `Flutter ${command} failed.`)
        if (command === 'emulators') { cache.emulators = parseEmulators(result.stdout); continue }
        const parsed = parseToolJson(result.stdout)
        if (command === 'devices' && Array.isArray(parsed)) {
          cache.devices = parsed.flatMap(value => {
            if (!value || typeof value !== 'object' || typeof value.id !== 'string' || typeof value.name !== 'string' || value.isSupported === false) {
              return []
            }
            const platform = String(value.targetPlatform ?? '')
            return [{
              id: value.id,
              name: value.name,
              platform,
              platformType: platformTypeOf(platform),
              emulator: value.emulator === true,
              emulatorId: typeof value.emulatorId === 'string' ? value.emulatorId : null
            }]
          })
        }
        if (command === '--version' && parsed && typeof parsed === 'object' && 'frameworkVersion' in parsed) {
          cache.sdkVersion = `Flutter ${parsed.frameworkVersion}`
        }
      } catch (error) {
        if (signal?.aborted) throw error
        notices.push((error as Error).message)
        if ((error as Error).message.includes('Executable not found')) break
      }
    }
    cache.notice = [...new Set(notices)].join('\n')
    cache.updatedAt = Date.now()
    this.devices.set(this.deviceCacheKey(tools), cache)
    // Auto-select a connected mobile device (upgrading from an unpinned desktop/web fallback when a phone connects)
    const key = sessionKey(selection.workspaceId, selection.projectPath)
    const opts = await this.savedOptions(selection)
    const pinnedRaw = await this.orca.storage.get(`devicePinned:${key}`).catch(() => null)
    const pinnedDeviceId = typeof pinnedRaw === 'string' && pinnedRaw ? pinnedRaw : null
    const preferred = pickPreferredFlutterDevice(cache.devices, opts.deviceId, pinnedDeviceId)
    if (preferred && preferred.id !== opts.deviceId) {
      await this.saveOptions(selection, { ...opts, deviceId: preferred.id }, 'auto')
    }
    await this.loadOrcaEmulators(workspace)
    this.changed(workspace.id)
    return this.snapshot(selection)
  }

  private async loadOrcaEmulators(workspace: Workspace): Promise<void> {
    const env = await this.toolEnv().catch(() => process.env)
    const [devices, attached, physical] = await Promise.all([
      listOrcaEmulatorDevices(workspace.path).catch(() => null),
      listOrcaAttachedEmulators(workspace.path).catch(() => null),
      listPhysicalIosDevices(env).catch(() => null)
    ])
    const prev = this.orcaEmulatorCache.get(workspace.id)
    this.orcaEmulatorCache.set(workspace.id, {
      devices: devices ?? prev?.devices ?? [],
      attached: attached ?? prev?.attached ?? [],
      loaded: true
    })
    if (physical) this.physicalIosCache = physical
  }

  async refreshOrcaEmulators(selection: Selection): Promise<void> {
    const { workspace } = await this.selected(selection)
    await this.loadOrcaEmulators(workspace)
    this.changed(workspace.id)
  }

  /** Attaches (and boots if needed) an iOS simulator, Android emulator or Android device into Orca's Emulator view. */
  async attachOrcaEmulator(selection: Selection, deviceId?: string, beforeSplit?: () => Promise<void>): Promise<string> {
    const { workspace, project } = await this.selected(selection)
    const toolSettings = await this.settings()
    const env = await this.toolEnv(toolSettings)
    const tools = resolveTools(project, workspace, toolSettings, env)

    let targetId = typeof deviceId === 'string' && deviceId.trim() ? deviceId.trim() : ''
    if (!targetId) {
      const opts = await this.savedOptions(selection)
      const knownSaved = this.devices.get(this.deviceCacheKey(tools))?.devices.find(d => d.id === opts.deviceId)
      if (opts.deviceId && (!knownSaved?.platformType || ['android', 'ios'].includes(knownSaved.platformType))) {
        targetId = opts.deviceId
      }
    }
    const hasIosFolder = existsSync(path.join(project.path, 'ios'))
    const hasAndroidFolder = existsSync(path.join(project.path, 'android'))
    if (!targetId) {
      await this.loadOrcaEmulators(workspace)
      const discovered = this.orcaEmulatorCache.get(workspace.id)?.devices ?? []
      const runningDiscovered = discovered.find(d => d.state === 'booted' || d.state === 'booting')
      const connectedPhysicalIos = this.physicalIosCache.find(p => p.tunnelState.toLowerCase() === 'connected')
      if (runningDiscovered) {
        targetId = runningDiscovered.id
      } else if (connectedPhysicalIos && (!hasAndroidFolder || hasIosFolder)) {
        targetId = connectedPhysicalIos.udid
      } else {
        const picked = pickPreferredOrcaDevice(discovered, { hasIos: hasIosFolder, hasAndroid: hasAndroidFolder })
        if (picked) targetId = picked.id
      }
    }
    if (!targetId) {
      const emus = this.devices.get(this.deviceCacheKey(tools))?.emulators ?? []
      if (process.platform === 'darwin' && (!hasAndroidFolder || hasIosFolder)) {
        targetId = emus.find(e => e.id === 'apple_ios_simulator' || e.platform.toLowerCase() === 'ios')?.id ?? 'apple_ios_simulator'
      } else if (emus.length > 0) {
        targetId = emus[0].id
      }
    }
    if (!targetId) {
      throw new Error('No iOS simulator or Android device found. Connect a phone or create a simulator first.')
    }

    const cache = this.devices.get(this.deviceCacheKey(tools))
    const knownDevice = cache?.devices.find(d => d.id === targetId)
    if (knownDevice && knownDevice.platformType && !['android', 'ios'].includes(knownDevice.platformType)) {
      throw new Error(`Orca Emulator supports iOS and Android devices (${knownDevice.name} is ${knownDevice.platformType}).`)
    }
    const physicalIos =
      (knownDevice?.platformType === 'ios' && !knownDevice.emulator
        ? this.physicalIosCache.find(p => p.udid === targetId || p.identifier === targetId) ?? {
            identifier: targetId,
            udid: targetId,
            name: knownDevice.name,
            model: null,
            osVersion: null,
            tunnelState: 'connected',
            transportType: null,
            pairingState: 'paired',
            developerMode: null
          }
        : this.physicalIosCache.find(p => p.udid === targetId || p.identifier === targetId)) ?? null
    if (physicalIos) {
      const msg = await openIphoneMirroring()
      await this.refresh(selection).catch(() => {})
      const refreshedDevices = this.devices.get(this.deviceCacheKey(tools))?.devices ?? []
      const matched = refreshedDevices.find(d => d.id === physicalIos.udid || d.id === physicalIos.identifier)
      if (matched) {
        const opts = await this.savedOptions(selection)
        if (opts.deviceId !== matched.id) await this.saveOptions(selection, { ...opts, deviceId: matched.id })
      }
      this.lastSelection = selection
      this.updateStatusBar()
      this.changed(workspace.id)
      return `${msg} (${physicalIos.name})`
    }
    const orcaDev = this.orcaEmulatorCache.get(workspace.id)?.devices.find(d => d.id === targetId)
    const flutterEmu = cache?.emulators.find(e => e.id === targetId)
    const isAndroidAvd =
      !knownDevice &&
      ((orcaDev?.backend === 'android' && orcaDev.detail === 'avd') ||
        (!!flutterEmu && flutterEmu.platform.toLowerCase().includes('android')))

    if (isAndroidAvd) {
      const alreadyRunning = cache?.devices.find(d => d.emulatorId === targetId)
      targetId = alreadyRunning
        ? alreadyRunning.id
        : await this.ensureAndroidAvdHeadlessBoot(targetId, tools.androidSdk, workspace.path, env)
    }

    const isPhysicalIosDevice = knownDevice?.platformType === 'ios' && !knownDevice.emulator
    const isIosSimulator =
      !isAndroidAvd &&
      !isPhysicalIosDevice &&
      (targetId === 'apple_ios_simulator' ||
        orcaDev?.backend === 'ios' ||
        (knownDevice?.platformType === 'ios' && knownDevice.emulator) ||
        (!!flutterEmu && flutterEmu.platform.toLowerCase() === 'ios') ||
        (process.platform === 'darwin' && /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(targetId)))

    if (isIosSimulator && !(knownDevice?.platformType === 'ios' && knownDevice.emulator)) {
      const alreadyRunningIos =
        targetId === 'apple_ios_simulator'
          ? cache?.devices.find(d => d.platformType === 'ios' && d.emulator)
          : undefined
      targetId = alreadyRunningIos
        ? alreadyRunningIos.id
        : await this.ensureIosSimulatorHeadlessBoot(targetId, env)
    }

    const isAndroid =
      knownDevice?.platformType === 'android' ||
      orcaDev?.backend === 'android' ||
      isAndroidAvd ||
      /^(?:emulator-\d+|adb-|\d{1,3}(?:\.\d{1,3}){3}:\d+)$/.test(targetId)

    // Start headless scrcpy BEFORE attaching physical Android devices so --keep-active and -S take effect immediately.
    // Virtual emulators (emulator-*) already boot headless via `-no-window` and do not need physical screen-off scrcpy.
    if (isAndroid && !targetId.startsWith('emulator-') && toolSettings.headlessScrcpyOnAttach !== false) {
      await this.ensureHeadlessScrcpy(targetId, workspace.path, toolSettings.headlessScrcpyArgs ?? '--keep-active -S', env)
    }

    const existingAttached = await listOrcaAttachedEmulators(workspace.path).catch(() => [])
    const alreadyAttached = existingAttached.some(s => s.deviceUdid === targetId)
    const shouldSplitRight = toolSettings.splitRightOrcaEmulator !== false && !alreadyAttached
    // When triggered standalone (outside setupRunLayout), anchor the primary pane [1] so focus returns to [1]
    // after Emulator opens on the right, keeping subsequent Run / DevTools splits anchored to [1].
    const standaloneAnchorId = shouldSplitRight && !beforeSplit ? await createAnchorTab(workspace.path) : null
    try {
      await cliAttachOrcaEmulator(targetId, workspace.path, {
        splitRight: shouldSplitRight,
        beforeSplit: beforeSplit ?? (standaloneAnchorId ? async () => { await focusBrowserTab(standaloneAnchorId, workspace.path).catch(() => {}) } : undefined)
      })
    } finally {
      if (standaloneAnchorId) {
        await focusBrowserTab(standaloneAnchorId, workspace.path).catch(() => {})
        await closeBrowserTab(standaloneAnchorId, workspace.path)
      }
    }
    await this.loadOrcaEmulators(workspace)
    // Refresh Flutter devices & SDK immediately so the attached device is ready to Run without clicking Refresh.
    await this.refresh(selection).catch(() => {})
    const refreshedDevices = this.devices.get(this.deviceCacheKey(tools))?.devices ?? []
    const matched = refreshedDevices.find(d => d.id === targetId || d.emulatorId === targetId)
    if (matched) {
      const opts = await this.savedOptions(selection)
      if (opts.deviceId !== matched.id) await this.saveOptions(selection, { ...opts, deviceId: matched.id })
    }
    this.lastSelection = selection
    this.updateStatusBar()
    const label =
      this.orcaEmulatorCache.get(workspace.id)?.devices.find(d => d.id === targetId)?.name ??
      matched?.name ??
      knownDevice?.name ??
      targetId
    this.changed(workspace.id)
    return `Attached ${label} in Orca Emulator`
  }

  /**
   * Boots an Android AVD in headless mode (`-no-window`) if it is not already running,
   * waits for ADB boot completion, and returns its `emulator-XXXX` serial.
   */
  private async ensureAndroidAvdHeadlessBoot(
    avdName: string,
    androidSdk: string | null,
    cwd: string,
    env: NodeJS.ProcessEnv
  ): Promise<string> {
    const exe = (bin: string) => (process.platform === 'win32' ? `${bin}.exe` : bin)
    const adbBin = androidSdk ? path.join(androidSdk, 'platform-tools', exe('adb')) : 'adb'
    const emulatorBin = androidSdk ? path.join(androidSdk, 'emulator', exe('emulator')) : 'emulator'
    if (androidSdk && !existsSync(emulatorBin)) {
      throw new Error(`Android emulator binary not found at ${emulatorBin}.`)
    }

    const listOnlineEmulatorSerials = async (): Promise<string[]> => {
      try {
        const { stdout } = await execFileAsync(adbBin, ['devices'], { env, windowsHide: true, timeout: 6_000 })
        return stdout
          .split(/\r?\n/)
          .map(line => /^(emulator-\d+)\s+device\b/.exec(line.trim())?.[1] ?? null)
          .filter((id): id is string => Boolean(id))
      } catch {
        return []
      }
    }

    const avdNameForSerial = async (serial: string): Promise<string | null> => {
      try {
        const { stdout } = await execFileAsync(adbBin, ['-s', serial, 'emu', 'avd', 'name'], { env, windowsHide: true, timeout: 4_000 })
        const first = stdout
          .split(/\r?\n/)
          .map(l => l.trim())
          .find(l => l.length > 0 && l !== 'OK')
        return first ?? null
      } catch {
        return null
      }
    }

    const isBootCompleted = async (serial: string): Promise<boolean> => {
      try {
        const { stdout } = await execFileAsync(adbBin, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], {
          env,
          windowsHide: true,
          timeout: 4_000
        })
        return stdout.trim() === '1'
      } catch {
        return false
      }
    }

    const existingSerials = await listOnlineEmulatorSerials()
    for (const serial of existingSerials) {
      if ((await avdNameForSerial(serial)) === avdName) {
        if (await isBootCompleted(serial)) return serial
        break
      }
    }

    const beforeSet = new Set(existingSerials)
    let earlyExitError: string | null = null
    let stderrTail = ''
    const child = spawn(emulatorBin, ['-avd', avdName, '-no-window', '-no-boot-anim'], {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    })
    child.stderr?.on('data', chunk => {
      stderrTail = `${stderrTail}${String(chunk)}`.slice(-1500)
    })
    child.once('error', err => {
      earlyExitError = err.message
    })
    child.once('exit', code => {
      if (code !== null && code !== 0) {
        earlyExitError = stderrTail.trim() || `Android emulator exited with code ${code}`
      }
    })
    child.unref()

    const deadline = Date.now() + 90_000
    try {
      while (Date.now() < deadline && !this.disposed) {
        if (earlyExitError) {
          throw new Error(`Failed to start headless AVD ${avdName}: ${earlyExitError}`)
        }
        const online = await listOnlineEmulatorSerials()
        let matchedSerial: string | null = null
        for (const serial of online) {
          if ((await avdNameForSerial(serial)) === avdName) {
            matchedSerial = serial
            break
          }
        }
        if (!matchedSerial) {
          matchedSerial = online.find(serial => !beforeSet.has(serial)) ?? null
        }
        if (matchedSerial && (await isBootCompleted(matchedSerial))) {
          return matchedSerial
        }
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
      throw new Error(`Timed out waiting for headless Android emulator ${avdName} to boot.`)
    } finally {
      child.stderr?.removeAllListeners()
      child.stderr?.destroy()
    }
  }

  /**
   * Resolves an iOS Simulator target (`apple_ios_simulator`, name, or UDID) on macOS,
   * boots it headless via `xcrun simctl boot` (without launching Simulator.app),
   * waits for boot completion, and returns its UDID.
   */
  private async ensureIosSimulatorHeadlessBoot(targetId: string, env: NodeJS.ProcessEnv): Promise<string> {
    if (process.platform !== 'darwin') {
      throw new Error('iOS Simulator is only available on macOS with Xcode installed.')
    }
    const listSimulators = async (): Promise<SimctlDevice[]> => {
      try {
        const { stdout } = await execFileAsync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], {
          env,
          timeout: 10_000
        })
        return parseSimctlDevices(stdout)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        throw new Error(`Failed to list iOS Simulators via xcrun simctl: ${msg}`)
      }
    }

    const devices = await listSimulators()
    const target = resolveSimctlTarget(devices, targetId)
    if (!target) {
      throw new Error('No available iOS Simulator found. Install an iOS Simulator runtime in Xcode first.')
    }
    if (target.state.toLowerCase() === 'booted') {
      return target.udid
    }

    if (target.state.toLowerCase() !== 'booting') {
      try {
        await execFileAsync('xcrun', ['simctl', 'boot', target.udid], { env, timeout: 30_000 })
      } catch (error) {
        const details = `${error instanceof Error ? error.message : String(error)} ${String((error as { stderr?: unknown })?.stderr ?? '')}`.toLowerCase()
        if (!details.includes('current state: booted') && !details.includes('current state: booting')) {
          throw new Error(`Failed to boot headless iOS Simulator ${target.name}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    const deadline = Date.now() + 90_000
    try {
      await execFileAsync('xcrun', ['simctl', 'bootstatus', target.udid, '-b'], { env, timeout: 90_000 })
      return target.udid
    } catch {
      while (Date.now() < deadline && !this.disposed) {
        const refreshed = await listSimulators().catch(() => [])
        const current = refreshed.find(d => d.udid === target.udid)
        if (current?.state.toLowerCase() === 'booted') return target.udid
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
      throw new Error(`Timed out waiting for headless iOS Simulator ${target.name} to boot.`)
    }
  }

  private async ensureHeadlessScrcpy(deviceId: string, cwd: string, extraRaw: string, env: NodeJS.ProcessEnv): Promise<void> {
    if (this.scrcpyProcesses.has(deviceId)) return
    let extra: string[] = []
    try {
      extra = splitArgs(extraRaw).filter(arg => !['--no-window', '--no-video', '--no-audio', '-N', '--no-playback'].includes(arg))
    } catch {
      extra = ['--keep-active', '-S']
    }
    const args = ['-s', deviceId, '--no-window', '--no-video', '--no-audio', ...extra]
    try {
      const child = new ManagedProcess({ executable: 'scrcpy', args, cwd, env }, undefined, env, 8_000)
      this.scrcpyProcesses.set(deviceId, child)
      void child.done
        .catch(err => this.orca.log(`Headless scrcpy failed for ${deviceId}: ${String(err)}`))
        .finally(() => {
          if (this.scrcpyProcesses.get(deviceId) === child) this.scrcpyProcesses.delete(deviceId)
        })
      // Give scrcpy a brief moment to push its server & apply --keep-active/-S before Orca attaches,
      // or resolve early if scrcpy is unavailable/exits immediately.
      await Promise.race([
        new Promise<void>(resolve => setTimeout(resolve, 650)),
        child.done.then(() => undefined, () => undefined)
      ])
    } catch (error) {
      this.orca.log(`Could not start headless scrcpy: ${String(error)}`)
    }
  }

  private stopHeadlessScrcpy(deviceId: string): void {
    const existing = this.scrcpyProcesses.get(deviceId)
    if (existing) {
      this.scrcpyProcesses.delete(deviceId)
      existing.stop()
    }
  }

  async detachOrcaEmulator(selection: Selection, deviceId: string, shutdown = false): Promise<string> {
    const { workspace } = await this.selected(selection)
    if (typeof deviceId !== 'string' || !deviceId.trim()) throw new Error('Missing emulator device id.')
    const id = deviceId.trim()
    this.stopHeadlessScrcpy(id)
    await cliDetachOrcaEmulator(id, workspace.path, shutdown)
    await this.loadOrcaEmulators(workspace)
    this.changed(workspace.id)
    return shutdown ? `Shut down ${id}` : `Detached ${id} from Orca Emulator`
  }

  /** Runs `dart analyze --format=machine` in the background and populates the Problems tab (clickable to file:line:col). */
  async analyze(selection: Selection): Promise<ProblemsState> {
    const { workspace, project } = await this.selected(selection)
    const tools = resolveTools(project, workspace, await this.settings())
    const seq = (this.analyzeSeq.get(project.path) ?? 0) + 1
    this.analyzeSeq.set(project.path, seq)
    const prev = this.problemCache.get(project.path) ?? emptyProblems()
    this.problemCache.set(project.path, { ...prev, status: 'analyzing', error: '' })
    this.changed(workspace.id)
    try {
      const result = await capture(dartCmd(tools, ['analyze', '--format=machine'], project.path), { timeoutMs: 120_000 })
      if (this.analyzeSeq.get(project.path) !== seq) return this.problemCache.get(project.path) ?? prev
      // `dart analyze` exits non-zero when issues exist; stdout still contains the full machine report.
      if (result.code !== 0 && !result.stdout.trim() && result.stderr.trim()) {
        throw new Error(tail('', result.stderr, 1500).trim())
      }
      const parsed = parseAnalyzeMachine(result.stdout, workspace.path, project.path)
      const next: ProblemsState = {
        status: 'ready',
        items: parsed.items,
        counts: parsed.counts,
        updatedAt: Date.now(),
        error: ''
      }
      this.problemCache.set(project.path, next)
      this.changed(workspace.id)
      return next
    } catch (error) {
      if (this.analyzeSeq.get(project.path) !== seq) return this.problemCache.get(project.path) ?? prev
      const failed: ProblemsState = {
        ...prev,
        status: 'failed',
        updatedAt: Date.now(),
        error: error instanceof Error ? error.message : String(error)
      }
      this.problemCache.set(project.path, failed)
      this.changed(workspace.id)
      return failed
    }
  }

  async run(selection: Selection, options: RunOptions, launch: 'run' | 'attach' = 'run'): Promise<void> {
    const key = sessionKey(selection.workspaceId, selection.projectPath)
    if (this.starting.has(key) || (this.sessions.has(key) && active(this.sessions.get(key)!.state))) {
      throw new Error('This project already has a running app. Stop it before starting another.')
    }
    if ([...this.sessions.values()].filter(session => active(session.state)).length >= 6) {
      throw new Error('Stop an app before starting another session (six sessions maximum).')
    }
    this.starting.add(key)
    let reservedDevice: string | undefined
    try {
      const { workspace, project } = await this.selected(selection)
      if (project.kind !== 'flutter') {
        throw new Error('Run controls require a Flutter project. Problems, format and tests also work with Dart packages.')
      }
      const valid = await validateRunOptions(project, coerceOptions(options))
      const toolSettings = await this.settings()
      const env = await this.toolEnv(toolSettings)
      const tools = resolveTools(project, workspace, toolSettings, env)
      const cacheKey = this.deviceCacheKey(tools)
      if (!this.devices.has(cacheKey)) {
        await this.refresh(selection).catch(() => {})
      }
      const known = this.devices.get(cacheKey)?.devices ?? []
      if (!known.some(device => device.id === valid.deviceId)) {
        throw new Error('Refresh devices and select a connected device before running.')
      }
      if (
        this.reservedDevices.has(valid.deviceId) ||
        [...this.sessions.values()].some(session => active(session.state) && session.state.deviceId === valid.deviceId)
      ) {
        throw new Error('This device is already in use by another plugin session. Stop that app or select another device.')
      }
      reservedDevice = valid.deviceId
      this.reservedDevices.add(reservedDevice)
      await this.saveOptions(selection, valid)
      this.lastLaunch.set(key, launch)
      const args = launch === 'attach' ? attachArgs(valid) : runArgs(valid)
      const mode = launch === 'attach' ? 'debug' : valid.mode
      const state: Session = {
        key,
        ...selection,
        projectName: project.name,
        deviceId: valid.deviceId,
        mode,
        launch,
        status: 'starting',
        appId: null,
        devToolsUrl: null,
        vmServiceUri: null,
        inspectable: false,
        toggles: { ...defaultToggles },
        platform: 'default',
        brightness: 'default',
        message: launch === 'attach' ? 'Waiting for the app on the device…' : 'Starting Flutter…',
        logs: `$ ${display(args)}\nWorking directory: ${project.path}\n`
      }
      this.sessions.set(
        key,
        new FlutterSession(
          flutterCmd(tools, args, project.path, env),
          state,
          () => {
            this.changed(workspace.id)
            this.outputServer.pushState(key)
          },
          () => {
            void this.syncTooling()
            void this.syncOpenDevToolsToVm(selection).catch(() => {})
          },
          chunk => this.outputServer.pushLog(key, chunk)
        )
      )
      this.outputServer.pushReset(key, state.logs)
      this.changed(workspace.id)
      void this.setupRunLayout(selection, workspace, valid.deviceId, known, toolSettings).catch(err =>
        this.orca.log(`Run layout setup skipped: ${String(err)}`)
      )
    } finally {
      this.starting.delete(key)
      if (reservedDevice) this.reservedDevices.delete(reservedDevice)
    }
  }

  async rerun(selection: Selection): Promise<void> {
    const key = sessionKey(selection.workspaceId, selection.projectPath)
    const existing = this.sessions.get(key)
    if (existing && active(existing.state)) {
      await existing.control('stop')
      await existing.process.done.catch(() => {})
    }
    const launch = this.lastLaunch.get(key) ?? 'run'
    await this.run(selection, await this.savedOptions(selection), launch)
  }

  async control(selection: Selection, action: 'reload' | 'restart' | 'stop', reason: 'manual' | 'save' = 'manual'): Promise<void> {
    if (!['reload', 'restart', 'stop'].includes(action)) throw new Error('Unknown app control.')
    const session = this.runningSession(selection)
    if (action !== 'stop' && session.state.mode !== 'debug') throw new Error('Hot reload and hot restart need debug mode.')
    if (action === 'reload' || action === 'restart') {
      this.startSpin(action)
      try {
        await session.control(action, reason)
      } finally {
        this.stopSpin()
      }
      return
    }
    await session.control(action, reason)
  }

  private startJob(selection: Selection, title: string, command: Command, stdin?: string, onDone?: (passed: boolean) => void): void {
    if (this.processes.size >= 6) throw new Error('Wait for a running task to finish (six tasks maximum).')
    if (this.jobs.some(job => job.workspaceId === selection.workspaceId && job.projectPath === selection.projectPath && job.status === 'running')) {
      throw new Error('A task is already running for this project. Wait for it or cancel it first.')
    }
    const job: Job = {
      id: randomUUID(),
      ...selection,
      title,
      status: 'running',
      output: `${title}\n`,
      code: null,
      startedAt: Date.now(),
      finishedAt: null
    }
    this.jobs = [...this.jobs.filter(item => item.status === 'running'), ...this.jobs.filter(item => item.status !== 'running').slice(-10), job]
    let child: ManagedProcess
    try {
      child = new ManagedProcess(command, chunk => { job.output = tail(job.output, chunk); this.changed(selection.workspaceId) })
    } catch (error) {
      job.status = 'failed'
      job.finishedAt = Date.now()
      job.output += (error as Error).message
      this.changed(selection.workspaceId)
      throw error
    }
    this.processes.set(job.id, child)
    child.child.stdin.on('error', () => child.stop())
    if (stdin) child.write(stdin)
    else child.child.stdin.end()
    const timeout = setTimeout(() => {
      job.output = tail(job.output, '\nTask exceeded 15 minutes and was stopped.\n')
      child.stop()
    }, 15 * 60_000)
    void child.done
      .then(
        result => {
          job.code = result.code
          if (job.status !== 'cancelled') job.status = result.code === 0 ? 'passed' : 'failed'
          onDone?.(job.status === 'passed')
        },
        error => {
          job.status = 'failed'
          job.output = tail(job.output, `\n${error.message}\nCheck executable paths in the plugin settings.\n`)
        }
      )
      .finally(() => {
        job.finishedAt = Date.now()
        clearTimeout(timeout)
        this.processes.delete(job.id)
        this.changed(selection.workspaceId)
      })
    this.changed(selection.workspaceId)
  }

  async task(selection: Selection, action: TaskAction): Promise<void> {
    if (action === 'analyze') {
      await this.analyze(selection)
      return
    }
    const { workspace, project } = await this.selected(selection)
    const tools = resolveTools(project, workspace, await this.settings())
    const flutter = project.kind === 'flutter'
    const sdkCmd = (args: string[]) => (flutter ? flutterCmd(tools, args, project.path) : dartCmd(tools, args, project.path))
    const actions: Record<Exclude<TaskAction, 'analyze'>, { cmd: Command; title: string; flutterOnly?: true }> = {
      test: { cmd: sdkCmd(['test']), title: 'Run tests' },
      'test-coverage': { cmd: sdkCmd(flutter ? ['test', '--coverage'] : ['test', '--coverage=coverage']), title: 'Tests with coverage' },
      format: { cmd: dartCmd(tools, ['format', '.'], project.path), title: 'Format Dart files' },
      fix: { cmd: dartCmd(tools, ['fix', '--apply'], project.path), title: 'Apply Dart fixes' },
      'pub-get': { cmd: sdkCmd(['pub', 'get']), title: 'Get dependencies' },
      'pub-upgrade': { cmd: sdkCmd(['pub', 'upgrade']), title: 'Upgrade dependencies' },
      'pub-outdated': { cmd: sdkCmd(['pub', 'outdated']), title: 'Outdated dependencies' },
      codegen: { cmd: dartCmd(tools, ['run', 'build_runner', 'build', '--delete-conflicting-outputs'], project.path), title: 'Generate code' },
      'gen-l10n': { cmd: flutterCmd(tools, ['gen-l10n'], project.path), title: 'Generate localizations', flutterOnly: true },
      clean: { cmd: flutterCmd(tools, ['clean'], project.path), title: 'Clean build outputs', flutterOnly: true },
      doctor: { cmd: flutterCmd(tools, ['doctor', '-v'], project.path), title: 'Flutter Doctor' },
      'sdk-check': { cmd: flutterCmd(tools, ['upgrade', '--verify-only'], project.path), title: 'Check Flutter version' },
      'sdk-upgrade': { cmd: flutterCmd(tools, ['upgrade'], project.path), title: 'Upgrade Flutter' }
    }
    if (!taskActions.includes(action)) throw new Error('Unknown project task.')
    const entry = actions[action]
    if (entry.flutterOnly && !flutter) throw new Error(`${entry.title} needs a Flutter project.`)
    if (action === 'sdk-upgrade' || action === 'sdk-check') {
      if (tools.fvm || isFvmSdk(tools.flutter)) {
        throw new Error('This project’s Flutter SDK is managed by FVM. Change its version with `fvm use <version>` (or `fvm use stable`), then refresh.')
      }
    }
    if (action === 'sdk-upgrade' && [...this.sessions.values()].some(session => active(session.state))) {
      throw new Error('Stop running apps before upgrading Flutter; the upgrade replaces the SDK they run on.')
    }
    const onDone = (passed: boolean) => {
      if (action === 'sdk-upgrade' && passed) {
        this.devices.delete(this.deviceCacheKey(tools))
        this.changed(workspace.id)
      }
      if ((action === 'fix' || action === 'pub-get' || action === 'codegen' || action === 'gen-l10n') && passed) {
        void this.analyze(selection).catch(() => {})
      }
    }
    this.startJob(
      selection,
      `${entry.title}  ·  ${[path.basename(entry.cmd.executable), ...entry.cmd.args].join(' ')}`,
      entry.cmd,
      undefined,
      onDone
    )
  }

  async enablePlatform(selection: Selection, platform: string): Promise<void> {
    if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(platform)) throw new Error(`Unknown platform: ${platform}`)
    const { workspace, project } = await this.selected(selection)
    if (project.kind !== 'flutter') throw new Error('Enabling platforms requires a Flutter project.')
    const tools = resolveTools(project, workspace, await this.settings())
    try {
      const cfg = await capture(flutterCmd(tools, ['config', '--machine'], project.path), { timeoutMs: 20_000 })
      const parsed = parseToolJson(cfg.stdout) as Record<string, unknown>
      if (parsed?.[`enable-${platform}`] === false) {
        await capture(flutterCmd(tools, ['config', `--enable-${platform}`], project.path), { timeoutMs: 20_000 })
      }
    } catch {
      // continue to flutter create which reports any issue clearly
    }
    this.startJob(
      selection,
      `Enable ${platform}  ·  flutter create --platforms ${platform} --empty .`,
      flutterCmd(tools, ['create', '--platforms', platform, '--empty', '.'], project.path),
      undefined,
      passed => {
        if (passed) {
          this.releaseCache.delete(project.path)
          this.changed(workspace.id)
        }
      }
    )
  }

  async build(selection: Selection, build: BuildOptions, options: RunOptions): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    if (project.kind !== 'flutter') throw new Error('Builds need a Flutter project.')
    const buildSettings = coerceBuild(build)
    if (buildSettings.extraArgs.length > 4000) throw new Error('Extra build arguments are limited to 4000 characters.')
    const valid = await validateRunOptions(project, coerceOptions(options), false)
    const args = buildArgs(buildSettings, valid)
    await this.orca.storage.set(`build:${sessionKey(selection.workspaceId, selection.projectPath)}`, buildSettings)
    const toolSettings = await this.settings()
    const env = await this.toolEnv(toolSettings)
    const tools = resolveTools(project, workspace, toolSettings, env)
    this.startJob(selection, `Build ${buildSettings.platform} (${buildSettings.mode})  ·  ${display(args)}`, flutterCmd(tools, args, project.path, env))
  }

  async runBuild(selection: Selection): Promise<void> {
    await this.build(selection, await this.savedBuild(selection), await this.savedOptions(selection))
  }

  private runningSession(selection: Selection): FlutterSession {
    const session = this.sessions.get(sessionKey(selection.workspaceId, selection.projectPath))
    if (!session || !active(session.state)) throw new Error('No app is running for this project.')
    return session
  }

  async widgetTree(selection: Selection): Promise<WidgetNode | null> {
    const { workspace } = await this.selected(selection)
    return this.runningSession(selection).widgetTree(workspace.path)
  }

  async override(selection: Selection, kind: 'platform' | 'brightness', value: string): Promise<void> {
    const session = this.runningSession(selection)
    if (kind === 'platform' && platformOverrides.includes(value as PlatformOverride)) return session.platform(value as PlatformOverride)
    if (kind === 'brightness' && brightnessOverrides.includes(value as BrightnessOverride)) return session.brightness(value as BrightnessOverride)
    throw new Error('Unknown override.')
  }

  async dump(selection: Selection, kind: DumpKind): Promise<string> {
    if (!dumpKinds.includes(kind)) throw new Error('Unknown dump.')
    return this.runningSession(selection).dump(kind)
  }

  async screenshot(selection: Selection): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    const session = this.runningSession(selection)
    const tools = resolveTools(project, workspace, await this.settings())
    const device = this.devices.get(this.deviceCacheKey(tools))?.devices.find(item => item.id === session.state.deviceId)
    if (device && /^(web|linux|windows|darwin|macos)/.test(device.platform)) {
      throw new Error('Screenshots work on phones, emulators and simulators. For desktop or web, use your system screenshot tool.')
    }
    const name = `screenshot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`
    const rel = path.join('build', 'screenshots', name)
    await mkdir(path.join(project.path, 'build', 'screenshots'), { recursive: true })
    const toWorkspace = path.relative(workspace.path, path.join(project.path, rel)).split(path.sep).join('/')
    this.startJob(
      selection,
      `Screenshot  ·  flutter screenshot -d ${session.state.deviceId} -o ${rel}`,
      flutterCmd(tools, ['screenshot', '-d', session.state.deviceId, '-o', rel], project.path),
      undefined,
      passed => {
        if (passed) void this.orca.host.call('editor.open', { workspaceId: workspace.id, path: toWorkspace }).catch(() => {})
      }
    )
  }

  async setLocation(selection: Selection, deviceId: string, latitude: number, longitude: number): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      throw new Error('Latitude must be between -90 and 90, longitude between -180 and 180.')
    }
    const tools = resolveTools(project, workspace, await this.settings())
    const device = this.devices.get(this.deviceCacheKey(tools))?.devices.find(item => item.id === deviceId)
    if (!device) throw new Error('Refresh devices and choose a connected emulator or simulator.')
    let command: Command
    if (device.platform.startsWith('android') && /^emulator-\d+$/.test(device.id)) {
      const adb = tools.androidSdk ? path.join(tools.androidSdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : 'adb'
      command = { executable: existsSync(adb) ? adb : 'adb', args: ['-s', device.id, 'emu', 'geo', 'fix', String(longitude), String(latitude)], cwd: project.path }
    } else if (device.platform === 'ios' && device.emulator && process.platform === 'darwin') {
      command = { executable: 'xcrun', args: ['simctl', 'location', device.id, 'set', `${latitude},${longitude}`], cwd: project.path }
    } else {
      throw new Error('Location can be set on Android emulators and, on a Mac, iOS simulators. Physical devices use their real GPS.')
    }
    const result = await capture(command, { timeoutMs: 15_000 })
    if (result.code !== 0 || /KO|error/i.test(result.stdout)) {
      throw new Error(tail('', result.stderr || result.stdout, 600).trim() || 'Setting the location failed.')
    }
  }

  async createProject(workspaceId: string, input: { name: string; org: string; template: string; platforms: string[]; here: boolean }): Promise<void> {
    const workspace = (await this.workspaces()).find(item => item.id === workspaceId)
    if (!workspace || !isLocal(workspace)) throw new Error('Choose a local workspace to create the project in.')
    const { name, org, template, platforms, here } = input ?? ({} as never)
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
      throw new Error('Project names use lowercase letters, digits and underscores, starting with a letter (e.g. my_app).')
    }
    if (typeof org !== 'string' || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(org)) {
      throw new Error('Organization is a reverse domain such as com.example.')
    }
    if (!['app', 'package', 'plugin', 'module', 'skeleton'].includes(template)) throw new Error('Unknown project template.')
    const allowed = ['android', 'ios', 'web', 'linux', 'macos', 'windows']
    if (!Array.isArray(platforms) || !platforms.every(item => allowed.includes(item))) throw new Error('Unknown platform.')
    const target = here ? '.' : name
    if (!here && existsSync(path.join(workspace.path, name))) throw new Error(`A folder named ${name} already exists in this workspace.`)
    if (here && existsSync(path.join(workspace.path, 'pubspec.yaml'))) throw new Error('This workspace already has a pubspec.yaml at its root.')
    const placeholder: Project = { path: workspace.path, relativePath: target, name, kind: 'flutter', app: false }
    const tools = resolveTools(placeholder, workspace, await this.settings())
    const args = [
      'create',
      '--project-name', name,
      '--org', org,
      '--template', template,
      ...(platforms.length && ['app', 'plugin'].includes(template) ? ['--platforms', platforms.join(',')] : []),
      target
    ]
    const selection = { workspaceId, projectPath: target }
    this.startJob(selection, `Create project  ·  flutter ${args.join(' ')}`, flutterCmd(tools, args, workspace.path), undefined, passed => {
      if (!passed) return
      this.projectCache.delete(workspaceId)
      void this.orca.storage.set(`project:${workspaceId}`, target).catch(() => {}).finally(() => this.changed(workspaceId))
    })
  }

  async toggle(selection: Selection, toggle: DebugToggle, enabled: boolean): Promise<void> {
    if (!Object.hasOwn(defaultToggles, toggle) || typeof enabled !== 'boolean') throw new Error('Unknown debug option.')
    await this.runningSession(selection).toggle(toggle, enabled)
  }

  /** Opens any workspace file in Orca's editor, jumping directly to 1-based line & column when available. */
  async openFile(selection: Selection, file: string, line?: number | null, column?: number | null): Promise<void> {
    const { workspace } = await this.selected(selection)
    if (typeof file !== 'string' || !file.trim() || file.includes('\0')) throw new Error('Invalid file path.')
    const resolved = path.isAbsolute(file) ? path.resolve(file) : path.resolve(workspace.path, file)
    if (!inside(workspace.path, resolved)) throw new Error('Only files inside this workspace can be opened.')
    const relativePath = path.relative(workspace.path, resolved).split(path.sep).join('/')
    this.lastWorkspaceFile.set(workspace.id, relativePath)
    await openEditorAt({
      workspacePath: workspace.path,
      relativePath,
      line,
      column,
      fallback: () => this.orca.host.call('editor.open', { workspaceId: workspace.id, path: relativePath })
    })
  }

  // ---- DTD & In-Orca DevTools (reusing a single Orca browser tab) ----

  private debugSessionsForDtd(workspaceId: string) {
    return [...this.sessions.values()]
      .filter(s => s.state.workspaceId === workspaceId && active(s.state))
      .map(s => ({
        id: s.state.key,
        name: `${s.state.projectName} (${s.state.mode})`,
        vmServiceUri: s.vmServiceWsUri() ?? undefined,
        flutterMode: s.state.mode,
        flutterDeviceId: s.state.deviceId,
        debuggerType: 'Flutter',
        projectRootPath: s.state.projectPath
      }))
  }

  private async ensureTooling(selection: Selection): Promise<WorkspaceTooling> {
    const { workspace, project } = await this.selected(selection)
    if (this.tooling) {
      const current = await this.tooling.catch(() => null)
      if (current && current.workspacePath === workspace.path && current.client.open) return current
      current?.stop()
      this.tooling = null
    }
    const tools = resolveTools(project, workspace, await this.settings())
    this.tooling = (async () => {
      const handle = await startTooling(tools.dart, workspace.path, tools.dartPrefix)
      await this.rememberPid(handle.pids)
      const wt: WorkspaceTooling = { ...handle, workspacePath: workspace.path, announced: '', registeredVm: null }
      try {
        await this.registerEditorServices(wt, selection, workspace)
      } catch (error) {
        wt.stop()
        throw error
      }
      return wt
    })().catch(error => {
      this.tooling = null
      throw error
    })
    const ready = await this.tooling
    void this.syncTooling()
    return ready
  }

  private async registerEditorServices(wt: WorkspaceTooling, selection: Selection, workspace: Workspace): Promise<void> {
    const { client } = wt
    const ok = { type: 'Success' }
    await Promise.all([
      client.registerService('Editor', 'getDevices', async () => {
        const opts = await this.savedOptions(selection)
        const allDevices = [...this.devices.values()].flatMap(c => c.devices)
        return {
          type: 'GetDevicesResult',
          devices: allDevices.map(d => ({
            id: d.id,
            name: d.name,
            platform: d.platform,
            platformType: d.platformType ?? undefined,
            category: d.platformType === 'android' || d.platformType === 'ios' ? 'mobile' : d.platformType === 'web' ? 'web' : 'desktop',
            emulator: d.emulator,
            ephemeral: false,
            supported: true
          })),
          selectedDeviceId: opts.deviceId || undefined
        }
      }),
      client.registerService('Editor', 'getDebugSessions', () => ({
        type: 'GetDebugSessionsResult',
        debugSessions: this.debugSessionsForDtd(workspace.id)
      })),
      client.registerService('Editor', 'getActiveLocation', () => ({ type: 'ActiveLocation', selections: [] })),
      client.registerService('Editor', 'selectDevice', async ({ deviceId }) => {
        if (typeof deviceId === 'string') {
          const opts = await this.savedOptions(selection)
          await this.saveOptions(selection, { ...opts, deviceId })
          this.changed(workspace.id)
        }
        return ok
      }),
      client.registerService('Editor', 'enablePlatformType', async ({ platformType }) => {
        if (typeof platformType === 'string') await this.enablePlatform(selection, platformType)
        return ok
      }),
      client.registerService('Editor', 'hotReload', async () => {
        await this.control(selection, 'reload')
        return ok
      }),
      client.registerService('Editor', 'hotRestart', async () => {
        await this.control(selection, 'restart')
        return ok
      }),
      client.registerService('Editor', 'navigateToCode', async ({ uri, line, column }) => {
        if (typeof uri !== 'string' || !uri.startsWith('file:')) throw new Error('Unsupported URI scheme')
        const filePath = fileURLToPath(uri)
        await this.openFile(
          selection,
          filePath,
          typeof line === 'number' ? line : null,
          typeof column === 'number' ? column : null
        )
        return ok
      }),
      client.registerService(
        'Editor',
        'openDevToolsPage',
        async ({ page }) => {
          await this.openDevTools(selection, typeof page === 'string' ? page : 'inspector')
          return ok
        },
        { supportsForceExternal: true }
      )
    ])
    await client.setWorkspaceRoots([pathToFileURL(workspace.path).toString()])
  }

  private async syncTooling(): Promise<void> {
    if (!this.tooling || !this.lastSelection) return
    let wt: WorkspaceTooling
    try {
      wt = await this.tooling
    } catch {
      return
    }
    if (!wt.client.open) return
    const sel = this.lastSelection
    const opts = this.options.get(sessionKey(sel.workspaceId, sel.projectPath))
    const sessions = this.debugSessionsForDtd(sel.workspaceId)
    const nextState = JSON.stringify({ d: opts?.deviceId ?? null, s: sessions })
    if (nextState === wt.announced) return
    const before = wt.announced ? (JSON.parse(wt.announced) as { s: typeof sessions }) : { s: [] }
    wt.announced = nextState
    wt.client.postEvent('deviceSelected', { deviceId: opts?.deviceId })
    const [now] = sessions
    const [was] = before.s
    if (now && !was) wt.client.postEvent('debugSessionStarted', { debugSession: now })
    else if (now) wt.client.postEvent('debugSessionChanged', { debugSession: now })
    else if (was) wt.client.postEvent('debugSessionStopped', { debugSessionId: was.id })
    const vm = now?.vmServiceUri ?? null
    if (vm !== wt.registeredVm) {
      const old = wt.registeredVm
      wt.registeredVm = vm
      if (old) await wt.client.unregisterVmService(old).catch(() => {})
      if (vm && now) await wt.client.registerVmService(vm, now.name).catch(e => this.orca.log(String(e?.message ?? e)))
    }
  }

  /**
   * Builds the Flutter workspace layout anchored on the user's primary pane [1]:
   *   Row( Col( [1] Chat/Code, [3] Flutter Output ), [4] Mobile Emulator full height )
   * Order:
   *   1. Anchor in [1]
   *   2. Split Right from [1] -> [4] Mobile Emulator (full height on the far right)
   *   3. Return to [1], Split Down -> [3] Flutter Output (under [1], left of [4])
   *   4. Return focus to [1] and close the temporary anchor tab so [1] stays focused
   *      (so clicking DevTools later splits right directly from [1] into [2], above [3] and left of [4]!).
   * DevTools is intentionally NOT opened here before the app VM service connects.
   */
  private async setupRunLayout(
    selection: Selection,
    workspace: Workspace,
    deviceId: string,
    knownDevices: Device[],
    toolSettings: ToolSettings
  ): Promise<void> {
    const targetDev = knownDevices.find(d => d.id === deviceId)
    const isPhysicalIos = targetDev?.platformType === 'ios' && !targetDev.emulator
    const isMobile = !isPhysicalIos && (!targetDev?.platformType || targetDev.platformType === 'android' || targetDev.platformType === 'ios')

    const existingAttached =
      toolSettings.autoAttachEmulatorOnRun !== false && isMobile
        ? await listOrcaAttachedEmulators(workspace.path).catch(() => [])
        : []
    const needEmulator =
      toolSettings.autoAttachEmulatorOnRun !== false &&
      isMobile &&
      !existingAttached.some(s => s.deviceUdid === deviceId)

    const outputOpen = await this.browserTabs.isSlotOpen(`output:${workspace.id}`, workspace.path)
    const needOutput = toolSettings.autoOpenOutput !== false && !outputOpen

    if (!needEmulator && !needOutput) return

    const anchorId = await createAnchorTab(workspace.path)
    const backToPrimary = async () => {
      if (anchorId) await focusBrowserTab(anchorId, workspace.path).catch(() => {})
    }

    try {
      if (needEmulator) {
        await this.attachOrcaEmulator(selection, deviceId, backToPrimary).catch(err =>
          this.orca.log(`Auto-attach Orca Emulator skipped: ${String(err)}`)
        )
      }
      if (needOutput) {
        await this.openOutputTab(selection, backToPrimary).catch(err =>
          this.orca.log(`Auto-open output tab skipped: ${String(err)}`)
        )
      }
    } finally {
      if (anchorId) {
        await focusBrowserTab(anchorId, workspace.path).catch(() => {})
        await closeBrowserTab(anchorId, workspace.path)
      }
    }
  }

  /**
   * When a running session reports its VM Service URI:
   * - Reconnects an already-open DevTools tab to the live VM service.
   * - If `autoOpenDevToolsOnRun` is explicitly enabled, opens DevTools now (once connected) instead of prematurely on Run.
   */
  private async syncOpenDevToolsToVm(selection: Selection): Promise<void> {
    const session = this.sessions.get(sessionKey(selection.workspaceId, selection.projectPath))
    const vmUri = session && active(session.state) ? session.vmServiceWsUri() : null
    if (!vmUri) return
    if (this.lastConnectedVmForTab.get(selection.workspaceId) === vmUri) return
    const { workspace } = await this.selected(selection)
    const slot = `devtools:${workspace.id}`
    const isOpen = await this.browserTabs.isSlotOpen(slot, workspace.path)
    if (!isOpen) {
      const toolSettings = await this.settings()
      if (toolSettings.autoOpenDevToolsOnRun === true) {
        await this.openDevTools(selection, this.lastDevToolsPage.get(workspace.id) ?? 'network').catch(() => {})
      }
      return
    }
    const page = this.lastDevToolsPage.get(workspace.id) ?? 'network'
    let targetUrl: string | null = null
    try {
      const wt = await this.ensureTooling(selection)
      targetUrl = buildDevToolsPageUrl(wt.baseUrl, page, { vmServiceUri: vmUri, dtdUri: wt.dtd.uri, ide: true })
    } catch {
      if (session?.state.devToolsUrl) {
        const base = session.state.devToolsUrl
        targetUrl = `${base}${base.includes('?') ? '&' : '?'}page=${page}`
      }
    }
    if (!targetUrl) return
    const ok = await this.browserTabs.navigateIfOpen(slot, targetUrl, workspace.path, pageTitle(page))
    if (ok) this.lastConnectedVmForTab.set(selection.workspaceId, vmUri)
  }

  /**
   * Opens a DevTools page INSIDE Orca (never external browser), reusing a single DevTools tab by default
   * so switching between Inspector / Performance / Network / Memory / Logging never clutters the tab bar.
   * Splits right beside the first pane ([1] Chat/Code) so it lands in [2] (above Output, left of Emulator).
   */
  async openDevTools(
    selection: Selection,
    page = 'network',
    forceNewTab = false,
    beforeCreate?: () => Promise<void>
  ): Promise<string> {
    if (typeof page !== 'string' || !/^[A-Za-z0-9_-]+$/.test(page)) {
      throw new Error(`Invalid DevTools page: ${String(page)}`)
    }
    const { workspace } = await this.selected(selection)
    const settings = await this.settings()
    const mode: DevToolsTabMode = forceNewTab ? 'new-tab' : (settings.devToolsTabMode ?? 'split-reuse')
    const session = this.sessions.get(sessionKey(selection.workspaceId, selection.projectPath))
    const runningSession = session && active(session.state) ? session : null
    const vmUri = STATIC_DEVTOOLS_PAGES.has(page) ? undefined : (runningSession?.vmServiceWsUri() ?? undefined)

    if (runningSession && !vmUri && !STATIC_DEVTOOLS_PAGES.has(page)) {
      throw new Error('App is still starting — wait until it connects before opening DevTools.')
    }

    let targetUrl: string | null = null
    try {
      const wt = await this.ensureTooling(selection)
      targetUrl = buildDevToolsPageUrl(wt.baseUrl, page, { vmServiceUri: vmUri, dtdUri: wt.dtd.uri, ide: true })
    } catch (toolingError) {
      // Fallback: if `flutter run` already started a DevTools URL, open it inside Orca too.
      if (runningSession?.state.devToolsUrl) {
        const base = runningSession.state.devToolsUrl
        targetUrl = `${base}${base.includes('?') ? '&' : '?'}page=${page}`
      } else {
        throw toolingError
      }
    }
    if (!targetUrl) throw new Error('Could not build DevTools URL.')

    const devToolsSlot = `devtools:${workspace.id}`
    const existingDevToolsId =
      mode === 'new-tab'
        ? null
        : await this.browserTabs.findSlotPageId(
            devToolsSlot,
            workspace.path,
            tab => Boolean(tab.title?.startsWith('Flutter DevTools') || tab.url?.includes('dashTool=orca'))
          )

    // When creating a brand-new split-right DevTools tab outside setupRunLayout, Orca's `tab create`
    // attaches new tabs into the existing bottom Flutter Output browser pane unless Output is
    // temporarily closed so focus collapses back onto the top-left primary pane [1].
    // Closing Output -> anchoring [1] -> restoring Output (split down) -> opening DevTools (split right
    // from [1]) guarantees the exact 4-pane layout while SSE restores all Output logs immediately.
    if (!existingDevToolsId && !beforeCreate && mode !== 'reuse') {
      const outputSlot = `output:${workspace.id}`
      const outputPageId = await this.browserTabs.findSlotPageId(
        outputSlot,
        workspace.path,
        tab => Boolean(tab.title?.startsWith('Flutter Output') || tab.url?.includes('/console?'))
      )
      if (outputPageId) {
        await focusBrowserTab(outputPageId, workspace.path).catch(() => {})
        await closeBrowserTab(outputPageId, workspace.path)
        this.browserTabs.forgetSlot(outputSlot)
        await new Promise(resolve => setTimeout(resolve, 180))
      } else {
        await focusFirstPane({
          worktree: workspace.path,
          knownFile: this.lastWorkspaceFile.get(workspace.id) ?? null
        })
      }

      const anchorId = await createAnchorTab(workspace.path)
      const backToPrimary = async () => {
        if (anchorId) await focusBrowserTab(anchorId, workspace.path).catch(() => {})
      }
      try {
        if (outputPageId) {
          await this.openOutputTab(selection, backToPrimary).catch(err =>
            this.orca.log(`Restore output tab skipped: ${String(err)}`)
          )
        }
        this.lastDevToolsPage.set(workspace.id, page)
        if (vmUri) this.lastConnectedVmForTab.set(workspace.id, vmUri)
        const res = await this.browserTabs.open({
          slot: devToolsSlot,
          url: targetUrl,
          worktree: workspace.path,
          title: pageTitle(page),
          mode,
          beforeCreate: backToPrimary
        })
        return res.reused ? `Switched DevTools tab to ${page}` : `Opened DevTools (${page}) inside Orca`
      } finally {
        if (anchorId) await closeBrowserTab(anchorId, workspace.path)
      }
    }

    this.lastDevToolsPage.set(workspace.id, page)
    if (vmUri) this.lastConnectedVmForTab.set(workspace.id, vmUri)
    const res = await this.browserTabs.open({
      slot: devToolsSlot,
      url: targetUrl,
      worktree: workspace.path,
      title: pageTitle(page),
      mode,
      beforeCreate
    })
    return res.reused ? `Switched DevTools tab to ${page}` : `Opened DevTools (${page}) inside Orca`
  }

  /** Opens (or reuses) a split-down live Flutter Output console tab for the selected project's session. */
  async openOutputTab(selection: Selection, beforeCreate?: () => Promise<void>): Promise<string> {
    const { workspace, project } = await this.selected(selection)
    const key = sessionKey(selection.workspaceId, selection.projectPath)
    const url = await this.outputServer.urlFor(key)
    const res = await this.browserTabs.open({
      slot: `output:${workspace.id}`,
      url,
      worktree: workspace.path,
      title: `Flutter Output · ${project.name}`,
      mode: 'split-reuse',
      split: 'down',
      beforeCreate
    })
    return res.reused ? 'Focused Flutter Output tab' : 'Opened Flutter Output (split down)'
  }

  async widgetPreview(selection: Selection): Promise<string> {
    const { workspace, project } = await this.selected(selection)
    if (project.kind !== 'flutter') throw new Error('Widget Preview requires a Flutter project.')
    const settings = await this.settings()
    const mode: DevToolsTabMode = settings.devToolsTabMode ?? 'split-reuse'

    if (this.preview && this.preview.child.exitCode === null && this.preview.workspacePath === workspace.path) {
      await this.browserTabs.open({
        slot: `preview:${workspace.id}`,
        url: this.preview.url,
        worktree: workspace.path,
        title: 'Flutter Widget Preview',
        mode
      })
      return 'Focused Widget Preview tab'
    }
    if (this.preview) {
      killTree(this.preview.child.pid)
      this.preview = null
    }
    const wt = await this.ensureTooling(selection)
    const tools = resolveTools(project, workspace, settings)
    const cmd = flutterCmd(
      tools,
      ['widget-preview', 'start', '--machine', '--web-server', '--dtd-url', wt.dtd.uri, '--devtools-server-address', wt.baseUrl],
      project.path
    )
    const spec = spawnSpec(cmd)
    const child = spawn(spec.executable, spec.args, {
      cwd: cmd.cwd,
      env: await this.toolEnv(settings),
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    if (child.pid) await this.rememberPid([child.pid])
    const url = await new Promise<string>((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error('Widget Preview did not start in 3 minutes.')), 180_000)
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        buffer += chunk
        let at: number
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at).trim()
          buffer = buffer.slice(at + 1)
          try {
            const events = JSON.parse(line)
            if (Array.isArray(events)) {
              for (const ev of events) {
                if (ev?.event === 'widget_preview.started' && typeof ev?.params?.url === 'string') {
                  clearTimeout(timer)
                  resolve(ev.params.url)
                  return
                }
              }
            }
          } catch {
            // build output
          }
        }
      })
      child.on('exit', code => {
        clearTimeout(timer)
        reject(new Error(`flutter widget-preview exited with code ${code}`))
      })
      child.on('error', err => {
        clearTimeout(timer)
        reject(err)
      })
    }).catch(error => {
      killTree(child.pid)
      throw error
    })
    this.preview = { child, url, workspacePath: workspace.path }
    await this.browserTabs.open({
      slot: `preview:${workspace.id}`,
      url,
      worktree: workspace.path,
      title: 'Flutter Widget Preview',
      mode
    })
    return 'Opened Widget Preview inside Orca'
  }

  async copyUri(selection: Selection, kind: 'vm' | 'dtd'): Promise<string> {
    let value: string | null = null
    if (kind === 'dtd') {
      value = (await this.ensureTooling(selection)).dtd.uri
    } else {
      const session = this.sessions.get(sessionKey(selection.workspaceId, selection.projectPath))
      value = session && active(session.state) ? session.vmServiceWsUri() : null
    }
    if (!value) throw new Error(kind === 'dtd' ? 'DTD is not running.' : 'No VM Service URI. Run the app in debug or profile mode first.')
    await copyToClipboard(value)
    return `Copied ${kind === 'dtd' ? 'DTD' : 'VM Service'} URI`
  }

  async openExternalIde(selection: Selection, ide: 'xcode' | 'android-studio'): Promise<string> {
    const { workspace, project } = await this.selected(selection)
    if (ide === 'xcode') {
      if (process.platform !== 'darwin') throw new Error('Xcode is only available on macOS.')
      const target = ['ios', 'macos']
        .map(p => path.join(project.path, p, 'Runner.xcworkspace'))
        .find(p => existsSync(p))
      if (!target) throw new Error('No ios/Runner.xcworkspace or macos/Runner.xcworkspace found in this project.')
      await execFileAsync('open', [target])
      return `Opened ${path.relative(project.path, target)} in Xcode`
    }
    const androidDir = path.join(project.path, 'android')
    if (!existsSync(androidDir)) throw new Error('No android/ folder found in this project.')
    const tools = resolveTools(project, workspace, await this.settings())
    const cfg = await capture(flutterCmd(tools, ['config', '--machine'], project.path), { timeoutMs: 20_000 })
    const parsed = parseToolJson(cfg.stdout) as Record<string, unknown>
    const studioDir = parsed?.['android-studio-dir']
    if (typeof studioDir !== 'string' || !studioDir) {
      throw new Error('Android Studio path not configured. Run: flutter config --android-studio-dir <path>')
    }
    if (process.platform === 'darwin') {
      await execFileAsync('open', ['-a', path.dirname(studioDir), androidDir])
    } else {
      const bin = path.join(studioDir, 'bin', process.platform === 'win32' ? 'studio64.exe' : 'studio.sh')
      if (!existsSync(bin)) throw new Error(`Android Studio not found at ${bin}`)
      const child = spawn(bin, [androidDir], { detached: true, stdio: 'ignore' })
      child.on('error', () => {})
      child.unref()
    }
    return 'Opened android/ in Android Studio'
  }

  // ---- Save Hook: Format on Save, Hot Reload on Save, Auto-Analyze Problems on Save ----

  async handleBeforeSave(event: { workspaceId: string | null; path: string; text: string }): Promise<{ formatted?: string }> {
    if (!event.path.endsWith('.dart')) return {}
    const settings = await this.settings()
    const workspaces = await this.workspaces().catch(() => [])
    const workspace =
      (event.workspaceId ? workspaces.find(w => w.id === event.workspaceId || w.id.endsWith(`::${event.workspaceId}`)) : undefined) ??
      workspaces.find(w => isLocal(w) && inside(w.path, event.path))

    let formatted: string | undefined
    if (settings.formatOnSave && workspace && isLocal(workspace)) {
      const dir = path.dirname(event.path)
      const placeholder: Project = { path: dir, relativePath: '.', name: 'dart', kind: 'dart', app: false }
      const tools = resolveTools(placeholder, workspace, settings)
      if (!tools.dartPrefix.length) {
        const result = await formatDartSource(tools.dart, event.text, dir)
        if (result !== null && result !== event.text) formatted = result
      }
    }

    // Schedule debounced hot reload & analyze right after the save lands on disk.
    if (workspace && isLocal(workspace)) {
      if (inside(workspace.path, event.path)) {
        this.lastWorkspaceFile.set(workspace.id, path.relative(workspace.path, event.path).split(path.sep).join('/'))
      }
      const selection = this.selectionForSavedFile(workspace, event.path)
      if (settings.hotReloadOnSave) {
        clearTimeout(this.saveReloadTimer)
        this.saveReloadTimer = setTimeout(() => {
          for (const session of this.sessions.values()) {
            if (session.state.workspaceId === workspace.id && session.state.status === 'running' && session.state.mode === 'debug') {
              void session.control('reload', 'save').catch(err => this.orca.log(`Hot reload on save failed: ${String(err)}`))
            }
          }
        }, 450)
      }
      if (settings.analyzeOnSave && selection) {
        clearTimeout(this.saveAnalyzeTimer)
        this.saveAnalyzeTimer = setTimeout(() => {
          void this.analyze(selection).catch(() => {})
        }, 900)
      }
    }
    return formatted !== undefined ? { formatted } : {}
  }

  private selectionForSavedFile(workspace: Workspace, filePath: string): Selection | null {
    const cached = this.projectCache.get(workspace.id)?.projects ?? []
    // Pick the deepest project containing the saved file
    const match = cached
      .filter(p => inside(p.path, filePath))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (match) return { workspaceId: workspace.id, projectPath: match.relativePath }
    if (this.lastSelection?.workspaceId === workspace.id) return this.lastSelection
    return null
  }

  // ---- Packages ----

  async checkPackages(selection: Selection): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    if (this.packageCache.get(project.path)?.status === 'checking') return
    const tools = resolveTools(project, workspace, await this.settings())
    const entry = { packages: this.packageCache.get(project.path)?.packages ?? null, status: 'checking' as const, message: '' }
    this.packageCache.set(project.path, entry)
    this.changed(workspace.id)
    const cmd = project.kind === 'flutter'
      ? flutterCmd(tools, ['pub', 'outdated', '--json', '--show-all'], project.path)
      : dartCmd(tools, ['pub', 'outdated', '--json', '--show-all'], project.path)
    void capture(cmd, { timeoutMs: 180_000 })
      .then(result => {
        if (result.code !== 0) throw new Error(tail('', result.stderr || result.stdout, 1500).trim() || 'pub outdated failed. Run pub get first.')
        this.packageCache.set(project.path, { packages: parseOutdated(parseToolJson(result.stdout)), status: 'idle', message: '' })
      })
      .catch(error => this.packageCache.set(project.path, { packages: entry.packages, status: 'failed', message: (error as Error).message }))
      .finally(() => this.changed(workspace.id))
  }

  async pub(selection: Selection, action: PubAction, name: string, dev: boolean): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    if (!['add', 'remove', 'upgrade', 'upgrade-major', 'latest'].includes(action) || typeof name !== 'string') {
      throw new Error('Unknown package action.')
    }
    const latest = this.packageCache.get(project.path)?.packages?.find(pkg => pkg.name === name.trim().toLowerCase())?.latest ?? null
    const args = ['pub', ...pubArgs(action, name.trim().toLowerCase(), { dev, version: latest })]
    const tools = resolveTools(project, workspace, await this.settings())
    const cmd = project.kind === 'flutter' ? flutterCmd(tools, args, project.path) : dartCmd(tools, args, project.path)
    this.startJob(
      selection,
      `Packages  ·  ${[path.basename(cmd.executable), ...cmd.args].join(' ')}`,
      cmd,
      undefined,
      passed => {
        if (passed) {
          void this.checkPackages(selection).catch(() => {})
          void this.analyze(selection).catch(() => {})
        }
      }
    )
  }

  async openPubspec(selection: Selection): Promise<void> {
    const { project } = await this.selected(selection)
    const file = project.relativePath === '.' ? 'pubspec.yaml' : `${project.relativePath}/pubspec.yaml`
    await this.openFile(selection, file)
  }

  // ---- Tests ----

  private async testRun(project: Project) {
    let run = this.testRuns.get(project.path)
    if (!run) {
      run = { tree: new TestTree(project.path), listedAt: 0, process: null, coverage: null, startedAt: null, finishedAt: null }
      this.testRuns.set(project.path, run)
    }
    if (!run.process && Date.now() - run.listedAt > 10_000) {
      run.tree.setFiles(await findTestFiles(project.path))
      run.listedAt = Date.now()
    }
    return run
  }

  private async testSnapshot(project: Project): Promise<Snapshot['tests']> {
    const run = await this.testRun(project)
    return {
      tree: run.tree.snapshot(),
      counts: run.tree.counts(),
      running: !!run.process,
      log: run.tree.log,
      coverage: run.coverage,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt
    }
  }

  async runTests(selection: Selection, scope: { keys: string[]; failed?: boolean; coverage?: boolean }): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    const run = await this.testRun(project)
    if (run.process) throw new Error('Tests are already running for this package.')
    const keys = Array.isArray(scope?.keys) ? scope.keys.filter(key => typeof key === 'string') : []
    const nodes = scope.failed ? run.tree.failed() : keys.map(key => run.tree.nodes.get(key))
    if (nodes.some(node => !node)) throw new Error('That test is no longer listed. Refresh the test list.')
    if (scope.failed && !nodes.length) throw new Error('No failed tests to run again.')
    const files = [...new Set(nodes.map(node => node!.file))]
    const names = nodes.filter(node => node!.kind !== 'file').map(node => node!.fullName)
    if (names.length && nodes.some(node => node!.kind === 'file')) throw new Error('Run either whole files or named tests, not both.')
    const tools = resolveTools(project, workspace, await this.settings())
    const flutter = project.kind === 'flutter'
    const args = [...(flutter ? ['test', '--machine'] : ['test', '--reporter', 'json'])]
    if (scope.coverage) args.push(flutter ? '--coverage' : '--coverage=coverage')
    if (files.some(file => file.startsWith('integration_test/'))) {
      const { deviceId } = await this.savedOptions(selection)
      if (!deviceId) throw new Error('Integration tests run on a device. Choose one in the Run tab first.')
      args.push('-d', deviceId)
    }
    for (const name of names) args.push('--plain-name', name)
    args.push(...files)
    run.tree.start(nodes.length ? nodes.map(node => node!.key) : [])
    const cmd = flutter ? flutterCmd(tools, args, project.path) : dartCmd(tools, args, project.path)
    run.tree.addLog(`$ ${[path.basename(cmd.executable), ...cmd.args].join(' ')}\n`)
    run.startedAt = Date.now()
    run.finishedAt = null
    let buffer = ''
    const child = new ManagedProcess(cmd, (chunk, stderr) => {
      if (stderr) { run.tree.addLog(chunk); this.changed(workspace.id); return }
      buffer += chunk
      let newline: number
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line.startsWith('{')) { try { run.tree.apply(JSON.parse(line)) } catch { run.tree.addLog(`${line}\n`) } }
        else if (line && !line.startsWith('[{')) run.tree.addLog(`${line}\n`)
      }
      this.changed(workspace.id)
    })
    run.process = child
    child.child.stdin.end()
    void child.done
      .catch(error => { run.tree.addLog(`${(error as Error).message}\nCheck the SDK paths in the plugin settings.\n`) })
      .finally(async () => {
        run.tree.finish()
        run.process = null
        run.finishedAt = Date.now()
        if (scope.coverage) run.coverage = lcovPercent(await readFile(path.join(project.path, 'coverage', 'lcov.info'), 'utf8').catch(() => ''))
        this.changed(workspace.id)
      })
    this.changed(workspace.id)
  }

  async cancelTests(selection: Selection): Promise<void> {
    const { project } = await this.selected(selection)
    this.testRuns.get(project.path)?.process?.stop()
  }

  async openTest(selection: Selection, file: string, line?: number | null): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    if (typeof file !== 'string' || !file.endsWith('_test.dart') || path.isAbsolute(file) || file.split('/').includes('..')) {
      throw new Error('Only test files in this package can be opened.')
    }
    const wsRel = path.relative(workspace.path, path.join(project.path, file)).split(path.sep).join('/')
    await this.openFile(selection, wsRel, line)
  }

  async cancel(selection: Selection, jobId: string): Promise<void> {
    const job = this.jobs.find(job => job.id === jobId && job.workspaceId === selection.workspaceId && job.projectPath === selection.projectPath)
    if (!job || job.status !== 'running') throw new Error('This task is no longer running.')
    job.status = 'cancelled'
    this.processes.get(job.id)?.stop()
    this.changed(selection.workspaceId)
  }

  async launchEmulator(selection: Selection, emulatorId: string): Promise<void> {
    const { workspace, project } = await this.selected(selection)
    const tools = resolveTools(project, workspace, await this.settings())
    if (!this.devices.get(this.deviceCacheKey(tools))?.emulators.some(emulator => emulator.id === emulatorId)) {
      throw new Error('Refresh devices and select an available emulator.')
    }
    this.startJob(selection, 'Launch emulator', flutterCmd(tools, ['emulators', '--launch', emulatorId], project.path))
  }

  async createEmulator(selection: Selection, name: string, imageId: string): Promise<void> {
    if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,49}$/.test(name)) {
      throw new Error('Emulator names must start with a letter and contain up to 50 letters, numbers, underscores or dashes.')
    }
    const { workspace, project } = await this.selected(selection)
    const tools = resolveTools(project, workspace, await this.settings())
    const images = await installedImages(tools.androidSdk)
    if (!tools.androidSdk || !images.some(image => image.id === imageId)) {
      throw new Error('Choose an installed Android system image. Install images and review SDK licenses in Android Studio first.')
    }
    const suffix = process.platform === 'win32' ? '.bat' : ''
    const avdmanager = path.join(tools.androidSdk, 'cmdline-tools', 'latest', 'bin', `avdmanager${suffix}`)
    if (!existsSync(avdmanager)) throw new Error('Android command-line tools (latest) are missing. Install them with Android Studio SDK Manager.')
    this.startJob(selection, `Create emulator ${name}`, { executable: avdmanager, args: ['create', 'avd', '--name', name, '--package', imageId], cwd: project.path }, 'no\n')
  }

  async paletteSelection(preferActiveSession = false): Promise<Selection> {
    if (preferActiveSession) {
      const running = [...this.sessions.values()].find(session => active(session.state))
      if (running) return { workspaceId: running.state.workspaceId, projectPath: running.state.projectPath }
    }
    const allWorkspaces = await this.workspaces()
    const workspace = await this.focused(allWorkspaces)
    if (workspace) {
      const selected =
        this.lastSelection?.workspaceId === workspace.id
          ? this.lastSelection
          : (await this.snapshot({ workspaceId: workspace.id })).selection
      if (selected) return selected
    }
    if (this.lastSelection && allWorkspaces.some(w => w.id === this.lastSelection!.workspaceId)) {
      return this.lastSelection
    }
    // Last fallback: pick the most recently active local workspace that contains a Flutter/Dart project.
    const recentLocal = [...allWorkspaces]
      .filter(isLocal)
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
    for (const candidate of recentLocal) {
      const snap = await this.snapshot({ workspaceId: candidate.id })
      if (snap.selection) return snap.selection
    }
    throw new Error('No Dart or Flutter project was found. Open a Flutter workspace first.')
  }

  async runSaved(selection: Selection, mode?: RunOptions['mode']): Promise<void> {
    let options = await this.savedOptions(selection)
    if (!options.deviceId) {
      await this.refresh(selection).catch(() => {})
      options = await this.savedOptions(selection)
    }
    await this.run(selection, mode ? { ...options, mode } : options)
  }

  async attachSaved(selection: Selection): Promise<void> {
    let options = await this.savedOptions(selection)
    if (!options.deviceId) {
      await this.refresh(selection).catch(() => {})
      options = await this.savedOptions(selection)
    }
    await this.run(selection, options, 'attach')
  }

  async nextDevice(selection: Selection): Promise<string> {
    const { workspace, project } = await this.selected(selection)
    const key = sessionKey(selection.workspaceId, selection.projectPath)
    const activeSession = this.sessions.get(key)
    const initialOpts = await this.savedOptions(selection)

    const toolSettings = await this.settings()
    const env = await this.toolEnv(toolSettings)
    const tools = resolveTools(project, workspace, toolSettings, env)
    const cacheKey = this.deviceCacheKey(tools)

    let cache = this.devices.get(cacheKey)
    const needsBlockingScan =
      !cache ||
      cache.devices.length === 0 ||
      (cache.devices.length === 1 && cache.devices[0].id === initialOpts.deviceId)

    if (needsBlockingScan) {
      const refreshPromise = this.backgroundRefresh(selection, cacheKey)
      await Promise.race([refreshPromise, new Promise<void>(resolve => setTimeout(resolve, 10_000))])
      cache = this.devices.get(cacheKey)
    } else if (cache && Date.now() - cache.updatedAt > 15_000) {
      // Switch immediately using cached devices, then refresh in the background so newly plugged devices appear next.
      void this.backgroundRefresh(selection, cacheKey)
    }

    const devices = cache?.devices ?? []
    if (!devices.length) {
      this.orca.panels.post('tools.openTab', { tab: 'devices' })
      void openPluginPanel()
        .then(() => {
          this.orca.panels.post('tools.openTab', { tab: 'devices' })
          setTimeout(() => { if (!this.disposed) this.orca.panels.post('tools.openTab', { tab: 'devices' }) }, 350)
        })
        .catch(error => {
          this.orca.log(`Could not open plugin panel via CLI: ${error instanceof Error ? error.message : String(error)}`)
        })
      const orcaCount = this.orcaEmulatorCache.get(workspace.id)?.devices.length ?? 0
      const sdkCount = Math.max(cache?.emulators.length ?? 0, orcaCount)
      return `No connected devices — opened Devices tab (${sdkCount} SDK emulators)`
    }

    if (activeSession && active(activeSession.state)) {
      const runningDev = devices.find(d => d.id === activeSession.state.deviceId)
      const runningLabel = runningDev ? formatStatusBarDeviceLabel(runningDev, devices) : activeSession.state.deviceId
      return `Stop running app on ${runningLabel} before switching devices`
    }

    const latestOpts = await this.savedOptions(selection)
    const scanAlreadyPicked =
      needsBlockingScan &&
      !!latestOpts.deviceId &&
      latestOpts.deviceId !== initialOpts.deviceId &&
      devices.some(d => d.id === latestOpts.deviceId)

    const next = scanAlreadyPicked
      ? devices.find(d => d.id === latestOpts.deviceId)!
      : pickNextFlutterDevice(devices, latestOpts.deviceId)
    if (!next) return 'No connected devices'

    const changed = next.id !== latestOpts.deviceId
    if (changed) {
      await this.saveOptions(selection, { ...latestOpts, deviceId: next.id }, 'user')
    } else {
      this.lastSelection = selection
      this.updateStatusBar()
    }
    this.changed(workspace.id)

    const label = formatStatusBarDeviceLabel(next, devices)
    if (!changed && devices.length === 1) {
      return `${label} (only connected device)`
    }
    return `${label} (${next.platform})`
  }

  removeWorkspace(workspaceId: string): void {
    for (const [key, session] of this.sessions) {
      if (session.state.workspaceId === workspaceId) { session.dispose(); this.sessions.delete(key) }
    }
    for (const job of this.jobs) {
      if (job.workspaceId === workspaceId && job.status === 'running') { job.status = 'cancelled'; this.processes.get(job.id)?.stop() }
    }
    this.projectCache.delete(workspaceId)
    this.orcaEmulatorCache.delete(workspaceId)
    this.lastWorkspaceFile.delete(workspaceId)
    this.browserTabs.forgetSlot(`devtools:${workspaceId}`)
    this.browserTabs.forgetSlot(`preview:${workspaceId}`)
    this.browserTabs.forgetSlot(`output:${workspaceId}`)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    clearTimeout(this.timer)
    clearTimeout(this.saveReloadTimer)
    clearTimeout(this.saveAnalyzeTimer)
    this.stopSpin()
    this.outputServer.close()
    for (const run of this.testRuns.values()) run.process?.stop()
    for (const session of this.sessions.values()) session.dispose()
    for (const child of this.processes.values()) child.stop()
    for (const scrcpy of this.scrcpyProcesses.values()) scrcpy.stop()
    this.scrcpyProcesses.clear()
    if (this.preview) {
      killTree(this.preview.child.pid)
      this.preview = null
    }
    if (this.tooling) {
      await this.tooling.then(t => t.stop()).catch(() => {})
      this.tooling = null
    }
    await Promise.allSettled([
      ...[...this.sessions.values()].map(session => session.process.done),
      ...[...this.processes.values()].map(child => child.done)
    ])
  }
}
