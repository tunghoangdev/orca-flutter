// Safe wrapper around the local `orca` CLI for:
// 1. Opening files in Orca's editor at an exact 1-based line and column (`orca file open --line --column --focus`).
// 2. Opening DevTools & Widget Preview INSIDE Orca browser tabs, REUSING a single tab instead of spamming new tabs.
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildToolEnv } from './env.ts'
import type { Device, DevToolsTabMode, OrcaEmulatorDevice, OrcaEmulatorSession, PhysicalIosDevice } from './types.ts'

const execFileAsync = promisify(execFile)

function orcaCliCandidates(): string[] {
  const winBins =
    process.platform === 'win32'
      ? [
          process.env.LOCALAPPDATA
            ? path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
            : '',
          process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'orca', 'resources', 'bin', 'orca.exe') : '',
          'orca.exe'
        ]
      : []
  const raw = [
    process.env.ORCA_CLI,
    ...winBins,
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    'orca'
  ].filter((v): v is string => Boolean(v))
  const seen = new Set<string>()
  return raw.filter(candidate => {
    if (seen.has(candidate)) return false
    seen.add(candidate)
    return !path.isAbsolute(candidate) || existsSync(candidate)
  })
}

/** Runs the `orca` CLI and returns stdout. Tries env, Windows/macOS install paths, then PATH. */
export async function runOrcaCli(args: string[], timeout = 20_000): Promise<string> {
  let last: unknown
  const env = buildToolEnv()
  for (const cli of orcaCliCandidates()) {
    try {
      const { stdout } = await execFileAsync(cli, args, { timeout, windowsHide: true, env })
      return stdout
    } catch (error) {
      last = error
    }
  }
  throw last instanceof Error ? last : new Error('orca CLI not found')
}

export interface OrcaTabEntry {
  browserPageId?: string
  url?: string
  title?: string
  loaded?: boolean
  active?: boolean
}

function parseTabList(stdout: string): OrcaTabEntry[] {
  try {
    const parsed = JSON.parse(stdout)
    const tabs = parsed?.result?.tabs ?? parsed?.tabs
    return Array.isArray(tabs) ? tabs : []
  } catch {
    return []
  }
}

/** Waits for a browser tab to load, then sets a clean tab title so DevTools doesn't show a raw localhost URL. */
async function setTabTitle(pageId: string, worktree: string | undefined, title: string): Promise<void> {
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  for (let i = 0; i < 30; i++) {
    await new Promise(resolve => setTimeout(resolve, 600))
    let tabs: OrcaTabEntry[]
    try {
      tabs = parseTabList(await runOrcaCli(['tab', 'list', ...where, '--json'], 8000))
    } catch {
      return
    }
    const tab = tabs.find(t => t.browserPageId === pageId)
    if (!tab) return
    if (!tab.loaded) continue
    const expression = `(() => { const t = ${JSON.stringify(title)}; const apply = () => { if (document.title !== t) document.title = t }; apply(); if (!window.__orcaTitleObserver) { window.__orcaTitleObserver = new MutationObserver(() => { if (window.__orcaDesiredTitle && document.title !== window.__orcaDesiredTitle) document.title = window.__orcaDesiredTitle }); window.__orcaTitleObserver.observe(document.head, { childList: true, subtree: true, characterData: true }); } window.__orcaDesiredTitle = t; })()`
    try {
      await runOrcaCli(['eval', '--page', pageId, '--expression', expression, ...where], 8000)
    } catch {
      // Older CLI without --page on eval: try without --page only if active
      if (tab.active) await runOrcaCli(['eval', '--expression', expression, ...where], 8000).catch(() => {})
    }
    return
  }
}

/** Extracts the first (leftmost/topmost) terminal handle from `orca terminal list --include-visual-layouts --json`. */
function findFirstTerminalHandle(stdout: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return null
  }
  const result = (parsed as { result?: { visualLayouts?: unknown[]; terminals?: { handle?: string }[] } })?.result
  const walk = (node: unknown): string | null => {
    if (!node || typeof node !== 'object') return null
    const n = node as Record<string, unknown>
    if (n.type === 'terminal' && typeof n.handle === 'string') return n.handle
    if (n.type === 'group' && Array.isArray(n.tabs)) {
      for (const t of n.tabs) {
        const hit = walk((t as Record<string, unknown>)?.panes)
        if (hit) return hit
      }
    }
    if (n.first) {
      const hit = walk(n.first)
      if (hit) return hit
    }
    if (Array.isArray(n.children)) {
      for (const child of n.children) {
        const hit = walk(child)
        if (hit) return hit
      }
    }
    if (n.panes) return walk(n.panes)
    return null
  }
  const layouts = result?.visualLayouts
  if (Array.isArray(layouts) && layouts.length > 0) {
    const hit = walk((layouts[0] as Record<string, unknown>)?.root)
    if (hit) return hit
  }
  const firstTerm = result?.terminals?.[0]?.handle
  return typeof firstTerm === 'string' && firstTerm ? firstTerm : null
}

/**
 * Moves Orca's active focus back to the primary (first/leftmost) pane before splitting,
 * so `--split right` (DevTools / Start Device) and `--split down` (Output) always split
 * against the first pane instead of splitting whichever rightmost pane happened to be focused.
 */
export async function focusFirstPane(opts: {
  worktree?: string
  knownFile?: string | null
  fallbackFile?: string | null
}): Promise<boolean> {
  if (!opts.worktree) return false
  const where = ['--worktree', `path:${opts.worktree}`]

  // 1. If we know the exact file the user was editing/opening in the primary editor pane, focus it directly.
  if (opts.knownFile) {
    try {
      await runOrcaCli(['file', 'open', opts.knownFile, ...where, '--focus', '--json'], 8_000)
      await new Promise(resolve => setTimeout(resolve, 120))
      return true
    } catch {
      // fall through
    }
  }

  // 2. Otherwise check if the first pane is a terminal (e.g. main agent/shell tab) and focus it without opening extra files.
  try {
    const out = await runOrcaCli(['terminal', 'list', ...where, '--include-visual-layouts', '--json'], 8_000)
    const handle = findFirstTerminalHandle(out)
    if (handle) {
      await runOrcaCli(['terminal', 'switch', '--terminal', handle, '--json'], 8_000)
      await new Promise(resolve => setTimeout(resolve, 120))
      return true
    }
  } catch {
    // fall through
  }

  // 3. Fallback: focus the project's entrypoint file (e.g. lib/main.dart) in the editor pane.
  if (opts.fallbackFile) {
    try {
      await runOrcaCli(['file', 'open', opts.fallbackFile, ...where, '--focus', '--json'], 8_000)
      await new Promise(resolve => setTimeout(resolve, 120))
      return true
    } catch {
      // ignore
    }
  }
  return false
}

export async function createAnchorTab(worktree?: string): Promise<string | null> {
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  try {
    const out = await runOrcaCli(['tab', 'create', '--url', 'about:blank', '--focus', ...where, '--json'], 12_000)
    const parsed = JSON.parse(out)
    return typeof parsed?.result?.browserPageId === 'string' ? parsed.result.browserPageId : null
  } catch {
    return null
  }
}

export async function focusBrowserTab(pageId: string, worktree?: string): Promise<void> {
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  await runOrcaCli(['tab', 'switch', '--page', pageId, ...where, '--focus', '--json'], 10_000)
  await new Promise(resolve => setTimeout(resolve, 100))
}

export async function closeBrowserTab(pageId: string, worktree?: string): Promise<void> {
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  await runOrcaCli(['tab', 'close', '--page', pageId, ...where, '--json'], 10_000).catch(() => {})
}

/**
 * Manages reusable Orca browser tabs keyed by logical slot (e.g. `devtools:<ws>`, `output:<ws>`, `preview:<ws>`).
 * Switching DevTools pages navigates the existing tab in-place instead of opening tab after tab.
 */
export class OrcaBrowserTabs {
  private pages = new Map<string, string>()

  async findSlotPageId(
    slot: string,
    worktree?: string,
    matcher?: (tab: OrcaTabEntry) => boolean
  ): Promise<string | null> {
    const where = worktree ? ['--worktree', `path:${worktree}`] : []
    let tabs: OrcaTabEntry[]
    try {
      tabs = parseTabList(await runOrcaCli(['tab', 'list', ...where, '--json'], 8_000))
    } catch {
      return null
    }
    const existingId = this.pages.get(slot)
    if (existingId) {
      if (tabs.some(t => t.browserPageId === existingId)) return existingId
      this.pages.delete(slot)
    }
    if (matcher) {
      const found = tabs.find(t => typeof t.browserPageId === 'string' && t.browserPageId && matcher(t))
      if (found?.browserPageId) {
        this.pages.set(slot, found.browserPageId)
        return found.browserPageId
      }
    }
    return null
  }

  async isSlotOpen(slot: string, worktree?: string): Promise<boolean> {
    return (await this.findSlotPageId(slot, worktree)) !== null
  }

  /** Navigates an already-open slot tab in the background without stealing focus or creating a new tab. */
  async navigateIfOpen(slot: string, url: string, worktree?: string, title?: string): Promise<boolean> {
    const existingId = this.pages.get(slot)
    if (!existingId) return false
    const where = worktree ? ['--worktree', `path:${worktree}`] : []
    try {
      const tabs = parseTabList(await runOrcaCli(['tab', 'list', ...where, '--json'], 8_000))
      if (!tabs.some(t => t.browserPageId === existingId)) {
        this.pages.delete(slot)
        return false
      }
      await runOrcaCli(['goto', '--url', url, '--page', existingId, ...where, '--json'], 15_000)
      if (title) void setTabTitle(existingId, worktree, title).catch(() => {})
      return true
    } catch {
      return false
    }
  }

  async open(opts: {
    slot: string
    url: string
    worktree?: string
    title?: string
    mode: DevToolsTabMode
    split?: 'right' | 'down' | 'left' | 'up'
    beforeCreate?: () => Promise<void>
  }): Promise<{ reused: boolean; pageId: string | null }> {
    const where = opts.worktree ? ['--worktree', `path:${opts.worktree}`] : []
    const existingId = opts.mode === 'new-tab' ? undefined : this.pages.get(opts.slot)

    if (existingId) {
      try {
        const tabs = parseTabList(await runOrcaCli(['tab', 'list', ...where, '--json'], 10_000))
        if (tabs.some(t => t.browserPageId === existingId)) {
          await runOrcaCli(['goto', '--url', opts.url, '--page', existingId, ...where, '--json'], 15_000)
          await runOrcaCli(['tab', 'switch', '--page', existingId, ...where, '--focus', '--json'], 10_000)
          if (opts.title) void setTabTitle(existingId, opts.worktree, opts.title).catch(() => {})
          return { reused: true, pageId: existingId }
        }
      } catch {
        // Tab was closed or unreachable; fall through to create a fresh one.
      }
      this.pages.delete(opts.slot)
    }

    const splitDir = opts.split ?? (opts.mode === 'split-reuse' || opts.mode === 'new-tab' ? 'right' : undefined)
    if (opts.beforeCreate) await opts.beforeCreate()
    const createArgs = [
      'tab',
      'create',
      '--url',
      opts.url,
      '--focus',
      '--json',
      ...(splitDir ? ['--split', splitDir] : []),
      ...where
    ]
    let stdout: string
    try {
      stdout = await runOrcaCli(createArgs, 20_000)
    } catch (error) {
      throw new Error(
        `Could not open a browser tab in Orca (${error instanceof Error ? error.message : 'orca CLI unavailable'}). URL: ${opts.url}`
      )
    }
    let pageId: string | null = null
    try {
      const parsed = JSON.parse(stdout)
      pageId = typeof parsed?.result?.browserPageId === 'string' ? parsed.result.browserPageId : null
    } catch {
      pageId = null
    }
    if (pageId && opts.mode !== 'new-tab') this.pages.set(opts.slot, pageId)
    if (opts.title && pageId) void setTabTitle(pageId, opts.worktree, opts.title).catch(() => {})
    return { reused: false, pageId }
  }

  forgetSlot(prefix: string): void {
    for (const key of this.pages.keys()) {
      if (key.startsWith(prefix)) this.pages.delete(key)
    }
  }
}

/**
 * Opens a workspace-relative file in Orca's editor, jumping to exact 1-based line and column when provided.
 * Falls back cleanly to the host `editor.open` API if `orca` CLI is unavailable.
 */
export async function openEditorAt(opts: {
  workspacePath: string
  relativePath: string
  line?: number | null
  column?: number | null
  fallback: () => Promise<unknown>
}): Promise<void> {
  const args = ['file', 'open', opts.relativePath, '--worktree', `path:${opts.workspacePath}`, '--focus', '--json']
  if (typeof opts.line === 'number' && Number.isFinite(opts.line) && opts.line >= 1) {
    args.push('--line', String(Math.floor(opts.line)))
    if (typeof opts.column === 'number' && Number.isFinite(opts.column) && opts.column >= 1) {
      args.push('--column', String(Math.floor(opts.column)))
    }
  }
  try {
    await runOrcaCli(args, 10_000)
  } catch {
    await opts.fallback()
  }
}

/** Opens this plugin's panel in Orca's right sidebar (used to pick from 3+ devices). */
export async function openPluginPanel(pluginKey = 'tunghoangdev.flutter-studio', panelId = 'flutter-studio'): Promise<void> {
  await runOrcaCli(['plugin', 'open', pluginKey, '--panel', panelId, '--json'], 10_000)
}

/** Copies text to the OS clipboard (macOS pbcopy, Windows clip, Linux xclip). */
export async function copyToClipboard(text: string): Promise<void> {
  const { spawn } = await import('node:child_process')
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['pbcopy', []]
      : process.platform === 'win32'
        ? ['clip', []]
        : ['xclip', ['-selection', 'clipboard']]
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    child.on('error', reject)
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}`))))
    child.stdin.end(text)
  })
}

// ---- Orca built-in Emulator (iOS Simulator / Android AVD & devices) ----

/** Formats a readable runtime string (e.g. `com.apple.CoreSimulator.SimRuntime.iOS-26-4` -> `iOS 26.4`). */
function formatRuntimeDetail(detail: string): string {
  const ios = /SimRuntime\.([A-Za-z]+)-(\d+)-(\d+)/.exec(detail)
  if (ios) return `${ios[1]} ${ios[2]}.${ios[3]}`
  return detail
}

export interface SimctlDevice {
  udid: string
  name: string
  state: string
  runtime: string
  deviceTypeIdentifier: string
  lastBootedAt: string | null
}

/** Parses `xcrun simctl list devices available -j` into available iOS simulators sorted with booted iPhones first. */
export function parseSimctlDevices(stdout: string): SimctlDevice[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return []
  }
  const byRuntime = (parsed as { devices?: unknown })?.devices
  if (!byRuntime || typeof byRuntime !== 'object') return []
  const devices: SimctlDevice[] = []
  for (const [runtime, list] of Object.entries(byRuntime as Record<string, unknown>)) {
    if (!/SimRuntime\.iOS\b|\.iOS[-.]/i.test(runtime) || /watchOS|tvOS|xrOS|visionOS/i.test(runtime)) continue
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      if (row.isAvailable === false) continue
      const udid = typeof row.udid === 'string' ? row.udid.trim() : ''
      if (!udid) continue
      const name = typeof row.name === 'string' && row.name ? row.name : udid
      const deviceTypeIdentifier = typeof row.deviceTypeIdentifier === 'string' ? row.deviceTypeIdentifier : ''
      if (/watch|appletv|vision/i.test(`${deviceTypeIdentifier} ${name}`)) continue
      devices.push({
        udid,
        name,
        state: typeof row.state === 'string' ? row.state : 'Shutdown',
        runtime,
        deviceTypeIdentifier,
        lastBootedAt: typeof row.lastBootedAt === 'string' && row.lastBootedAt ? row.lastBootedAt : null
      })
    }
  }
  const stateRank = (state: string) => {
    const s = state.toLowerCase()
    return s === 'booted' ? 0 : s === 'booting' ? 1 : 2
  }
  const modelRank = (dev: SimctlDevice) => {
    const label = `${dev.deviceTypeIdentifier} ${dev.name}`
    return /iphone/i.test(label) ? 0 : /ipad/i.test(label) ? 1 : 2
  }
  return devices.sort(
    (a, b) =>
      stateRank(a.state) - stateRank(b.state) ||
      modelRank(a) - modelRank(b) ||
      (b.lastBootedAt ?? '').localeCompare(a.lastBootedAt ?? '') ||
      a.name.localeCompare(b.name)
  )
}

/** Resolves `apple_ios_simulator`, a UDID, or a simulator name to a concrete available iOS Simulator. */
export function resolveSimctlTarget(devices: SimctlDevice[], targetId?: string): SimctlDevice | null {
  if (!devices.length) return null
  const needle = targetId?.trim() ?? ''
  if (!needle || needle === 'apple_ios_simulator') return devices[0]
  const lower = needle.toLowerCase()
  return (
    devices.find(d => d.udid.toLowerCase() === lower) ??
    devices.find(d => d.name.toLowerCase() === lower) ??
    devices.find(d => d.name.toLowerCase().includes(lower)) ??
    null
  )
}

/** Picks the best Orca emulator device when none is selected, preferring iPhone on macOS when all are offline. */
export function pickPreferredOrcaDevice(
  devices: OrcaEmulatorDevice[],
  opts: { platform?: string; hasIos?: boolean; hasAndroid?: boolean } = {}
): OrcaEmulatorDevice | null {
  if (!devices.length) return null
  const platform = opts.platform ?? process.platform
  const running = devices.filter(d => d.state === 'booted' || d.state === 'booting')
  if (running.length > 0) {
    if (platform === 'darwin' && opts.hasIos && !opts.hasAndroid) {
      return running.find(d => d.backend === 'ios') ?? running[0]
    }
    if (opts.hasAndroid && !opts.hasIos) {
      return running.find(d => d.backend === 'android') ?? running[0]
    }
    return running[0]
  }
  if (platform === 'darwin') {
    if (!opts.hasAndroid || opts.hasIos) {
      return devices.find(d => d.backend === 'ios') ?? devices[0]
    }
    return devices.find(d => d.backend === 'android') ?? devices[0]
  }
  return devices.find(d => d.backend === 'android') ?? devices[0]
}

export function parseOrcaEmulatorDevices(stdout: string): OrcaEmulatorDevice[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return []
  }
  const raw = (parsed as { result?: unknown })?.result
  if (!Array.isArray(raw)) return []
  const devices: OrcaEmulatorDevice[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    if (row.isAvailable === false) continue
    const backend = row.backend === 'ios' || row.backend === 'android' ? row.backend : null
    if (!backend || typeof row.id !== 'string' || !row.id) continue
    devices.push({
      backend,
      id: row.id,
      name: typeof row.name === 'string' && row.name ? row.name : row.id,
      state: typeof row.state === 'string' ? row.state : 'unknown',
      detail: formatRuntimeDetail(typeof row.detail === 'string' ? row.detail : ''),
      osVersion: typeof row.osVersion === 'string' ? row.osVersion : null,
      apiLevel: typeof row.apiLevel === 'string' ? row.apiLevel : null
    })
  }
  const rank = (state: string) => (state === 'booted' ? 0 : state === 'booting' ? 1 : 2)
  const modelRank = (dev: OrcaEmulatorDevice) =>
    dev.backend === 'ios' ? (/iphone/i.test(dev.name) ? 0 : /ipad/i.test(dev.name) ? 1 : 2) : 0
  return devices.sort(
    (a, b) =>
      rank(a.state) - rank(b.state) ||
      a.backend.localeCompare(b.backend) ||
      modelRank(a) - modelRank(b) ||
      a.name.localeCompare(b.name)
  )
}

export function parseOrcaAttachedSessions(stdout: string): OrcaEmulatorSession[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return []
  }
  const sessions = (parsed as { result?: { sessions?: unknown } })?.result?.sessions
  if (!Array.isArray(sessions)) return []
  const result: OrcaEmulatorSession[] = []
  for (const item of sessions) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const backend = row.backend === 'ios' || row.backend === 'android' ? row.backend : null
    if (!backend || typeof row.deviceUdid !== 'string' || !row.deviceUdid) continue
    result.push({
      backend,
      deviceUdid: row.deviceUdid,
      streamUrl: typeof row.streamUrl === 'string' && row.streamUrl ? row.streamUrl : null
    })
  }
  return result
}

/** Picks the best connected Flutter device on refresh, preferring physical/virtual mobile over unpinned desktop fallback. */
export function pickPreferredFlutterDevice(
  devices: Device[],
  currentDeviceId: string,
  pinnedDeviceId: string | null
): Device | null {
  if (!devices.length) return null
  const current = devices.find(d => d.id === currentDeviceId)
  const currentIsMobile = current?.platformType === 'ios' || current?.platformType === 'android'
  if (currentIsMobile) return null
  const mobile =
    devices.find(d => !d.emulator && (d.platformType === 'ios' || d.platformType === 'android')) ??
    devices.find(d => d.platformType === 'ios' || d.platformType === 'android') ??
    null
  if (!current) return mobile ?? devices[0]
  if (mobile && pinnedDeviceId !== current.id) return mobile
  return null
}

/** Picks the next connected Flutter device to switch to when cycling from the Status Bar. */
export function pickNextFlutterDevice(devices: Device[], currentDeviceId: string): Device | null {
  if (!devices.length) return null
  const idx = devices.findIndex(d => d.id === currentDeviceId)
  if (idx >= 0) return devices[(idx + 1) % devices.length]
  return pickPreferredFlutterDevice(devices, '', null) ?? devices[0]
}

/** Formats a concise Status Bar label for the selected device, disambiguating duplicate device names. */
export function formatStatusBarDeviceLabel(device: Device, allDevices: Device[]): string {
  const duplicates = allDevices.filter(d => d.name === device.name).length
  if (duplicates <= 1) return device.name
  if (device.id.includes('_adb-tls-connect')) return `${device.name} (tls)`
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(device.id)) return `${device.name} (wifi)`
  if (device.id.startsWith('emulator-')) return `${device.name} (${device.id})`
  return `${device.name} (${device.id.slice(0, 8)})`
}

/** Parses `xcrun devicectl list devices --json-output` into paired physical iOS devices sorted connected-first. */
export function parseDevicectlDevices(stdout: string): PhysicalIosDevice[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return []
  }
  const raw = (parsed as { result?: { devices?: unknown } })?.result?.devices
  if (!Array.isArray(raw)) return []
  const devices: PhysicalIosDevice[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const hw = (row.hardwareProperties && typeof row.hardwareProperties === 'object' ? row.hardwareProperties : {}) as Record<string, unknown>
    const dev = (row.deviceProperties && typeof row.deviceProperties === 'object' ? row.deviceProperties : {}) as Record<string, unknown>
    const conn = (row.connectionProperties && typeof row.connectionProperties === 'object' ? row.connectionProperties : {}) as Record<string, unknown>
    const platform = typeof hw.platform === 'string' ? hw.platform : ''
    const reality = typeof hw.reality === 'string' ? hw.reality : ''
    if (!/^(ios|ipados)$/i.test(platform) || (reality && reality !== 'physical')) continue
    const identifier = typeof row.identifier === 'string' ? row.identifier : ''
    const udid = typeof hw.udid === 'string' && hw.udid ? hw.udid : identifier
    if (!udid) continue
    devices.push({
      identifier: identifier || udid,
      udid,
      name: typeof dev.name === 'string' && dev.name ? dev.name : udid,
      model: typeof hw.marketingName === 'string' && hw.marketingName ? hw.marketingName : null,
      osVersion: typeof dev.osVersionNumber === 'string' && dev.osVersionNumber ? dev.osVersionNumber : null,
      tunnelState: typeof conn.tunnelState === 'string' && conn.tunnelState ? conn.tunnelState : 'unknown',
      transportType: typeof conn.transportType === 'string' && conn.transportType ? conn.transportType : null,
      pairingState: typeof conn.pairingState === 'string' && conn.pairingState ? conn.pairingState : 'unknown',
      developerMode: typeof dev.developerModeStatus === 'string' && dev.developerModeStatus ? dev.developerModeStatus : null
    })
  }
  const rank = (state: string) => (state.toLowerCase() === 'connected' ? 0 : 1)
  return devices.sort((a, b) => rank(a.tunnelState) - rank(b.tunnelState) || a.name.localeCompare(b.name))
}

export async function listPhysicalIosDevices(env: NodeJS.ProcessEnv = buildToolEnv()): Promise<PhysicalIosDevice[]> {
  if (process.platform !== 'darwin') return []
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-devicectl-'))
  const outFile = path.join(dir, 'devices.json')
  try {
    await execFileAsync(
      'xcrun',
      ['devicectl', 'list', 'devices', '--quiet', '--timeout', '5', '--json-output', outFile],
      { env, timeout: 10_000 }
    )
    if (!existsSync(outFile)) return []
    return parseDevicectlDevices(readFileSync(outFile, 'utf8'))
  } catch {
    return []
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Opens macOS iPhone Mirroring (or QuickTime Player fallback on older macOS) for a paired physical iPhone. */
export async function openIphoneMirroring(): Promise<string> {
  if (process.platform !== 'darwin') {
    throw new Error('iPhone Mirroring is only available on macOS.')
  }
  const mirroringApp = '/System/Applications/iPhone Mirroring.app'
  if (existsSync(mirroringApp)) {
    await execFileAsync('open', ['-a', mirroringApp], { timeout: 10_000 })
    return 'Opened iPhone Mirroring'
  }
  const quickTimeApp = '/System/Applications/QuickTime Player.app'
  if (existsSync(quickTimeApp)) {
    await execFileAsync('open', ['-a', quickTimeApp], { timeout: 10_000 })
    return 'Opened QuickTime Player (use File -> New Movie Recording -> select iPhone)'
  }
  throw new Error('iPhone Mirroring.app was not found (requires macOS 15 Sequoia or later).')
}

export async function listOrcaEmulatorDevices(worktree?: string): Promise<OrcaEmulatorDevice[]> {
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  const stdout = await runOrcaCli(['emulator', 'devices', ...where, '--json'], 20_000)
  return parseOrcaEmulatorDevices(stdout)
}

export async function listOrcaAttachedEmulators(worktree?: string): Promise<OrcaEmulatorSession[]> {
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  const stdout = await runOrcaCli(['emulator', 'list', ...where, '--json'], 15_000)
  return parseOrcaAttachedSessions(stdout)
}

export async function attachOrcaEmulator(
  deviceId: string,
  worktree?: string,
  opts: { splitRight?: boolean; beforeSplit?: () => Promise<void> } = {}
): Promise<void> {
  if (!deviceId || /[\0\r\n]/.test(deviceId)) throw new Error('Invalid emulator device id.')
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  let placeholderPageId: string | null = null

  if (opts.splitRight) {
    if (opts.beforeSplit) await opts.beforeSplit()
    try {
      const out = await runOrcaCli(
        ['tab', 'create', '--url', 'about:blank', '--split', 'right', '--focus', ...where, '--json'],
        15_000
      )
      const parsed = JSON.parse(out)
      placeholderPageId = typeof parsed?.result?.browserPageId === 'string' ? parsed.result.browserPageId : null
    } catch {
      placeholderPageId = null
    }
  }

  try {
    await runOrcaCli(['emulator', 'attach', deviceId, ...where, '--focus', '--json'], 90_000)
  } finally {
    if (placeholderPageId) {
      await runOrcaCli(['tab', 'close', '--page', placeholderPageId, ...where, '--json'], 10_000).catch(() => {})
    }
  }
}

export async function detachOrcaEmulator(deviceId: string, worktree?: string, shutdown = false): Promise<void> {
  if (!deviceId || /[\0\r\n]/.test(deviceId)) throw new Error('Invalid emulator device id.')
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  const sub = shutdown ? 'shutdown' : 'kill'
  await runOrcaCli(['emulator', sub, '--device', deviceId, ...where, '--json'], 30_000)
}
