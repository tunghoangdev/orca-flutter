// Pure helpers for parsing `dart analyze --format=machine`, formatting Dart files,
// discovering project platforms and package-provided DevTools extensions.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { inside } from './projects.ts'
import { buildToolEnv } from './env.ts'
import { spawnSpec } from './process.ts'
import type { Problem, ProblemSeverity } from './types.ts'

export const SUPPORTED_PLATFORMS = ['android', 'ios', 'web', 'macos', 'linux', 'windows', 'fuchsia'] as const

/** `flutter devices --machine` reports targetPlatform (android-arm64, darwin, web-javascript...); map to platform folder name. */
export function platformTypeOf(targetPlatform: string | null | undefined): string | null {
  const t = String(targetPlatform ?? '').toLowerCase()
  if (t.startsWith('android')) return 'android'
  if (t.startsWith('ios')) return 'ios'
  if (t === 'darwin' || t.startsWith('macos')) return 'macos'
  if (t.startsWith('web')) return 'web'
  if (t.startsWith('linux')) return 'linux'
  if (t.startsWith('windows')) return 'windows'
  if (t.startsWith('fuchsia')) return 'fuchsia'
  return null
}

/** Platforms present on connected devices/emulators that the Flutter project does not yet have folders for. */
export function enablablePlatforms(projectPath: string, platformTypes: (string | null | undefined)[]): string[] {
  if (!existsSync(path.join(projectPath, 'pubspec.yaml'))) return []
  let present: Set<string>
  try {
    present = new Set(readdirSync(projectPath, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name))
  } catch {
    return []
  }
  const unique = [...new Set(platformTypes.filter((p): p is string => typeof p === 'string'))]
  return unique.filter(p => (SUPPORTED_PLATFORMS as readonly string[]).includes(p) && !present.has(p))
}

/** Parses `extension/devtools/config.yaml` to extract the DevTools extension name. */
export function parseExtensionName(yaml: string): string | null {
  const match = /^name:\s*["']?([A-Za-z0-9_-]+)["']?\s*$/m.exec(yaml)
  return match ? match[1] : null
}

/** Discovers DevTools extensions shipped by packages in `.dart_tool/package_config.json`. */
export function discoverDevToolsExtensions(projectPath: string): string[] {
  const extensions: string[] = []
  try {
    const dartToolDir = path.join(projectPath, '.dart_tool')
    const configPath = path.join(dartToolDir, 'package_config.json')
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    for (const pkg of parsed?.packages ?? []) {
      if (typeof pkg?.rootUri !== 'string') continue
      let root: string
      try {
        root = pkg.rootUri.startsWith('file:') ? fileURLToPath(pkg.rootUri) : path.resolve(dartToolDir, decodeURI(pkg.rootUri))
      } catch {
        continue
      }
      const configYaml = path.join(root, 'extension', 'devtools', 'config.yaml')
      if (!existsSync(configYaml)) continue
      try {
        const name = parseExtensionName(readFileSync(configYaml, 'utf8'))
        if (name && !extensions.includes(name)) extensions.push(name)
      } catch {
        // unreadable extension config
      }
    }
  } catch {
    // no package_config.json yet
  }
  return extensions.sort()
}

/** `dart analyze --format=machine`: SEVERITY|TYPE|CODE|FILE|LINE|COL|LENGTH|MESSAGE, with \\ and \| escaped. */
export function splitMachineLine(line: string): string[] {
  const cells = ['']
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) cells[cells.length - 1] += line[++i]
    else if (line[i] === '|') cells.push('')
    else cells[cells.length - 1] += line[i]
  }
  return cells
}

const SEVERITY_RANK: Record<ProblemSeverity, number> = { error: 0, warning: 1, info: 2 }

/** Parses `dart analyze --format=machine` output into structured Problems inside the workspace. */
export function parseAnalyzeMachine(
  stdout: string,
  workspaceRoot: string,
  projectRoot: string,
  limit = 500
): { items: Problem[]; counts: { error: number; warning: number; info: number } } {
  const items: Problem[] = []
  const counts = { error: 0, warning: 0, info: 0 }
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const c = splitMachineLine(line)
    if (c.length < 8 || !/^(ERROR|WARNING|INFO)$/.test(c[0])) continue
    const severity = c[0].toLowerCase() as ProblemSeverity
    const absFile = path.isAbsolute(c[3]) ? c[3] : path.resolve(projectRoot, c[3])
    if (!inside(workspaceRoot, absFile)) continue
    counts[severity]++
    if (items.length >= limit) continue
    const wsRel = path.relative(workspaceRoot, absFile).split(path.sep).join('/')
    const projRel = inside(projectRoot, absFile) ? path.relative(projectRoot, absFile).split(path.sep).join('/') : wsRel
    items.push({
      severity,
      type: c[1],
      code: c[2],
      file: wsRel,
      display: projRel,
      line: Math.max(1, Number(c[4]) || 1),
      column: Math.max(1, Number(c[5]) || 1),
      message: c.slice(7).join('|')
    })
  }
  items.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.display.localeCompare(b.display) || a.line - b.line || a.column - b.column)
  return { items, counts }
}

/** Formats Dart source via `dart format --output=show` over stdin/stdout (used by editor.save.before). */
export function formatDartSource(dartExecutable: string, source: string, cwd: string, timeoutMs = 1500): Promise<string | null> {
  return new Promise(resolve => {
    let spec: ReturnType<typeof spawnSpec>
    try {
      spec = spawnSpec({ executable: dartExecutable, args: ['format', '--output=show', '--summary=none'], cwd })
    } catch {
      resolve(null)
      return
    }
    const child = spawn(spec.executable, spec.args, {
      cwd,
      env: buildToolEnv(),
      shell: false,
      stdio: 'pipe',
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim
    })
    let out = ''
    let settled = false
    const finish = (value: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(null)
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { out += chunk })
    child.on('error', () => finish(null))
    child.on('close', code => finish(code === 0 ? out : null))
    child.stdin.on('error', () => {})
    child.stdin.end(source)
  })
}
