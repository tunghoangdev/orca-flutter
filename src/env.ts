// Resolves the user's login-shell environment (PATH, ANDROID_HOME, ANDROID_SDK_ROOT, JAVA_HOME,
// FLUTTER_ROOT, FVM_CACHE_PATH, PUB_CACHE...) so GUI-launched Orca workers on macOS/Linux
// inherit the exact same toolchain environment as an interactive terminal.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MARKER = '__ORCA_FLUTTER_ENV_BOUNDARY__'

let cachedShellEnv: Record<string, string> | null = null
let loadingShellEnv: Promise<Record<string, string>> | null = null

/** Parses null-separated `env -0` output framed by MARKER, ignoring any shell startup banners. */
export function parseMarkedNullEnv(stdout: string): Record<string, string> {
  const start = stdout.indexOf(MARKER)
  const end = start >= 0 ? stdout.indexOf(MARKER, start + MARKER.length) : -1
  const payload = start >= 0 && end > start ? stdout.slice(start + MARKER.length, end) : stdout
  const env: Record<string, string> = {}
  for (const entry of payload.split('\0')) {
    const eq = entry.indexOf('=')
    if (eq <= 0) continue
    const key = entry.slice(0, eq)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    env[key] = entry.slice(eq + 1)
  }
  return env
}

/** Reads `~/.config/flutter/settings` or `~/.flutter_settings` for configured `android-sdk` / `jdk-dir`. */
export function readFlutterConfigPaths(home = homedir()): { androidSdk?: string; jdkDir?: string } {
  for (const file of [path.join(home, '.config', 'flutter', 'settings'), path.join(home, '.flutter_settings')]) {
    if (!existsSync(file)) continue
    try {
      const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      return {
        androidSdk: typeof json['android-sdk'] === 'string' && json['android-sdk'].trim() ? json['android-sdk'].trim() : undefined,
        jdkDir: typeof json['jdk-dir'] === 'string' && json['jdk-dir'].trim() ? json['jdk-dir'].trim() : undefined
      }
    } catch {
      // malformed settings file
    }
  }
  return {}
}

/** Loads the login shell's environment once per worker lifetime on POSIX systems. */
export async function loadLoginShellEnv(): Promise<Record<string, string>> {
  if (cachedShellEnv) return cachedShellEnv
  if (process.platform === 'win32') {
    cachedShellEnv = {}
    return cachedShellEnv
  }
  loadingShellEnv ??= (async () => {
    const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
    const cmd = `printf '%s' '${MARKER}'; env -0; printf '%s' '${MARKER}'`
    for (const flags of [['-ilc', cmd], ['-lc', cmd]]) {
      try {
        const { stdout } = await execFileAsync(shell, flags, {
          timeout: 4500,
          maxBuffer: 2 * 1024 * 1024,
          env: { ...process.env, TERM: 'dumb' }
        })
        const parsed = parseMarkedNullEnv(stdout)
        if (Object.keys(parsed).length > 0) {
          cachedShellEnv = parsed
          return parsed
        }
      } catch {
        // try fallback flags or return empty
      }
    }
    cachedShellEnv = {}
    return cachedShellEnv
  })().finally(() => { loadingShellEnv = null })
  return loadingShellEnv
}

/** Merges PATH entries without duplicates, keeping priority entries first. */
export function mergePaths(primary: string | undefined, secondary: string | undefined, sep = path.delimiter): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of [primary, secondary]) {
    if (!raw) continue
    for (const segment of raw.split(sep)) {
      const trimmed = segment.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out.join(sep)
}

/** Resolves a bare command name against PATH so Windows `.bat`/`.cmd` tools run with an absolute path (`%~dp0` safe). */
export function resolveExecutableOnPath(
  executable: string,
  envPath: string | undefined = process.env.PATH,
  platform: string = process.platform
): string {
  if (!executable || path.isAbsolute(executable) || executable.includes('/') || executable.includes('\\')) {
    return executable
  }
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const hasExt = /\.[A-Za-z0-9]+$/.test(executable)
  const names = platform === 'win32' && !hasExt ? [executable, `${executable}.exe`, `${executable}.bat`, `${executable}.cmd`] : [executable]
  for (const rawDir of (envPath ?? '').split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const name of names) {
      const candidate = pathApi.join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return executable
}

/** Checks whether a directory looks like a real Android SDK root (not just standalone platform-tools). */
export function isAndroidSdkRoot(dir: string | undefined): dir is string {
  if (!dir || !dir.trim()) return false
  const root = dir.trim()
  return (
    existsSync(path.join(root, 'build-tools')) ||
    existsSync(path.join(root, 'platforms')) ||
    existsSync(path.join(root, 'system-images')) ||
    (existsSync(path.join(root, 'platform-tools')) && existsSync(path.join(root, 'cmdline-tools')))
  )
}

/**
 * Builds the process environment used for every Flutter, Dart, Gradle, ADB and tooling command.
 * Priority: explicit plugin settings > login shell env > flutter settings > current process.env.
 */
export function buildToolEnv(opts: {
  baseEnv?: NodeJS.ProcessEnv
  shellEnv?: Record<string, string>
  androidSdkSetting?: string
  flutterConfig?: { androidSdk?: string; jdkDir?: string }
} = {}): NodeJS.ProcessEnv {
  const base = opts.baseEnv ?? process.env
  const shell = opts.shellEnv ?? cachedShellEnv ?? {}
  const flutterCfg = opts.flutterConfig ?? readFlutterConfigPaths()

  const env: NodeJS.ProcessEnv = { ...base }
  for (const [k, v] of Object.entries(shell)) {
    if (v !== undefined && v !== '') env[k] = v
  }
  env.PATH = mergePaths(shell.PATH, base.PATH)

  const sdkCandidates = [
    opts.androidSdkSetting,
    shell.ANDROID_HOME,
    shell.ANDROID_SDK_ROOT,
    base.ANDROID_HOME,
    base.ANDROID_SDK_ROOT,
    flutterCfg.androidSdk
  ]
  const resolvedSdk = sdkCandidates.find(c => typeof c === 'string' && c.trim() !== '')?.trim()
  if (resolvedSdk) {
    env.ANDROID_HOME = resolvedSdk
    env.ANDROID_SDK_ROOT = resolvedSdk
    // Put SDK platform-tools & cmdline-tools ahead of Homebrew standalone android-platform-tools
    // so Flutter never mistakes /usr/local/Caskroom/android-platform-tools for the SDK root.
    const sdkBins = [
      path.join(resolvedSdk, 'platform-tools'),
      path.join(resolvedSdk, 'cmdline-tools', 'latest', 'bin'),
      path.join(resolvedSdk, 'emulator')
    ].filter(p => existsSync(p))
    if (sdkBins.length) env.PATH = mergePaths(sdkBins.join(path.delimiter), env.PATH)
  }

  if (!env.JAVA_HOME && flutterCfg.jdkDir) {
    env.JAVA_HOME = flutterCfg.jdkDir
  }

  return env
}
