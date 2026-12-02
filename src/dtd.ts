// Dart Tooling Daemon (DTD) and embedded DevTools server management.
// Runs `dart tooling-daemon --machine` and `dart devtools --machine --allow-embedding` without a shell,
// registers the IDE `Editor` service so DevTools pages can navigate to code, hot reload, and discover extensions.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { buildToolEnv } from './env.ts'
import { spawnSpec } from './process.ts'

const EVENT_KINDS = new Set([
  'activeLocationChanged',
  'deviceAdded',
  'deviceRemoved',
  'deviceChanged',
  'deviceSelected',
  'debugSessionStarted',
  'debugSessionChanged',
  'debugSessionStopped'
])

export const EDITOR_STREAM = 'Editor'

export interface DtdInfo {
  uri: string
  secret: string
}

export interface DevToolsServerInfo {
  host: string
  port: number
}

export interface ToolingHandle {
  client: DtdClient
  dtd: DtdInfo
  baseUrl: string
  pids: number[]
  stop: () => void
}

export function parseDtdLine(line: string): DtdInfo | null {
  try {
    const details = JSON.parse(line)?.tooling_daemon_details
    if (typeof details?.uri === 'string' && typeof details?.trusted_client_secret === 'string') {
      return { uri: details.uri, secret: details.trusted_client_secret }
    }
  } catch {
    // not JSON
  }
  return null
}

export function parseDevToolsLine(line: string): DevToolsServerInfo | null {
  try {
    const message = JSON.parse(line)
    if (
      message?.event === 'server.started' &&
      Number.isInteger(message.params?.port) &&
      /^[A-Za-z0-9.:[\]-]+$/.test(String(message.params.host))
    ) {
      return { host: String(message.params.host), port: Number(message.params.port) }
    }
  } catch {
    // not JSON
  }
  return null
}

export function killTree(pid: number | undefined): void {
  if (!Number.isInteger(pid) || !pid || pid <= 1) return
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      process.kill(-pid, 'SIGTERM')
    }
  } catch {
    // already gone
  }
}

function windowsImageName(pid: number): string {
  const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  })
  return /^"([^"]+)"/.exec(out.trim())?.[1] ?? ''
}

export function killStalePids(pids: unknown): void {
  if (!Array.isArray(pids)) return
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 1) continue
    try {
      const ours =
        process.platform === 'win32'
          ? /^(cmd|dart|dartvm|dartaotruntime|fvm|flutter)\.(exe|bat)$/i.test(windowsImageName(pid))
          : /tooling-daemon|devtools|widget-preview/.test(
              execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
            )
      if (ours) killTree(pid)
    } catch {
      // not running
    }
  }
}

function spawnUntil<T>(
  executable: string,
  args: string[],
  cwd: string,
  pick: (line: string) => T | null,
  timeoutMs = 35_000
): { child: ChildProcess; found: Promise<T> } {
  const spec = spawnSpec({ executable, args, cwd })
  const child = spawn(spec.executable, spec.args, {
    cwd,
    env: buildToolEnv(),
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const found = new Promise<T>((resolve, reject) => {
    let buffer = ''
    let stderrTail = ''
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new Error(`Timed out starting ${executable} ${args[0] ?? ''}`))), timeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      let at: number
      while ((at = buffer.indexOf('\n')) >= 0) {
        const value = pick(buffer.slice(0, at).trim())
        buffer = buffer.slice(at + 1)
        if (value) {
          finish(() => resolve(value))
          return
        }
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-1200)
    })
    child.on('exit', code => {
      finish(() => reject(new Error(`${executable} ${args[0] ?? ''} exited with code ${code}${stderrTail ? `: ${stderrTail.trim()}` : ''}`)))
    })
    child.on('error', err => finish(() => reject(err)))
  })
  return { child, found }
}

type RpcHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>

export class DtdClient {
  private socket: WebSocket | null = null
  private nextId = 1
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private handlers = new Map<string, RpcHandler>()

  constructor(readonly uri: string, readonly secret: string) {}

  connect(): Promise<this> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.uri)
      this.socket = socket
      socket.addEventListener('open', () => resolve(this))
      socket.addEventListener('error', () => reject(new Error(`Could not connect to DTD at ${this.uri}`)))
      socket.addEventListener('message', event => void this.onMessage(String(event.data)))
      socket.addEventListener('close', () => {
        for (const entry of this.pending.values()) entry.reject(new Error('DTD connection closed'))
        this.pending.clear()
      })
    })
  }

  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN
  }

  private send(message: Record<string, unknown>): void {
    if (!this.open || !this.socket) throw new Error('DTD connection is not open')
    this.socket.send(JSON.stringify({ jsonrpc: '2.0', ...message }))
  }

  private async onMessage(data: string): Promise<void> {
    let json: Record<string, unknown>
    try {
      json = JSON.parse(data)
    } catch {
      return
    }
    if (json.id !== undefined && typeof json.method === 'string') {
      const handler = this.handlers.get(json.method)
      if (!handler) return
      try {
        const result = await handler((json.params as Record<string, unknown>) ?? {})
        this.send({ id: json.id, result })
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : -32000
        try {
          this.send({ id: json.id, error: { code, message: error instanceof Error ? error.message : String(error) } })
        } catch {
          // dropped
        }
      }
    } else if (json.id !== undefined) {
      const entry = this.pending.get(String(json.id))
      if (!entry) return
      this.pending.delete(String(json.id))
      if (json.error && typeof json.error === 'object') {
        entry.reject(new Error(String((json.error as { message?: unknown }).message ?? 'DTD error')))
      } else {
        entry.resolve(json.result)
      }
    }
  }

  call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = String(this.nextId++)
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.send({ id, method, params })
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async registerService(
    service: string,
    method: string,
    handler: RpcHandler,
    capabilities?: Record<string, unknown>
  ): Promise<void> {
    const result = (await this.call('registerService', { service, method, ...(capabilities ? { capabilities } : {}) })) as {
      type?: string
    }
    if (result?.type !== 'Success') throw new Error(`Could not register ${service}.${method}`)
    this.handlers.set(`${service}.${method}`, handler)
  }

  postEvent(kind: string, data: Record<string, unknown> = {}): void {
    if (!EVENT_KINDS.has(kind) || !this.open) return
    this.send({ method: 'postEvent', params: { streamId: EDITOR_STREAM, eventKind: kind, eventData: data } })
  }

  registerVmService(uri: string, name: string): Promise<unknown> {
    return this.call('ConnectedApp.registerVmService', { secret: this.secret, uri, name })
  }

  unregisterVmService(uri: string): Promise<unknown> {
    return this.call('ConnectedApp.unregisterVmService', { secret: this.secret, uri })
  }

  setWorkspaceRoots(roots: string[]): Promise<unknown> {
    return this.call('FileSystem.setIDEWorkspaceRoots', { secret: this.secret, roots })
  }

  close(): void {
    try {
      this.socket?.close()
    } catch {
      // already closed
    }
  }
}

export async function startTooling(dartExecutable: string, cwd: string, dartPrefix: string[] = []): Promise<ToolingHandle> {
  const dtdProc = spawnUntil(dartExecutable, [...dartPrefix, 'tooling-daemon', '--machine'], cwd, parseDtdLine)
  let devToolsProc: { child: ChildProcess; found: Promise<DevToolsServerInfo> } | undefined
  try {
    const dtd = await dtdProc.found
    if (!/^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/[A-Za-z0-9_=+/-]*$/.test(dtd.uri)) {
      throw new Error(`Unexpected DTD uri: ${dtd.uri}`)
    }
    const client = await new DtdClient(dtd.uri, dtd.secret).connect()
    devToolsProc = spawnUntil(
      dartExecutable,
      [...dartPrefix, 'devtools', '--machine', '--allow-embedding', '--dtd-uri', dtd.uri],
      cwd,
      parseDevToolsLine
    )
    const server = await devToolsProc.found
    const pids = [dtdProc.child.pid, devToolsProc.child.pid].filter((p): p is number => typeof p === 'number')
    const stop = () => {
      client.close()
      pids.forEach(killTree)
    }
    return {
      client,
      dtd,
      baseUrl: `http://${server.host}:${server.port}/`,
      pids,
      stop
    }
  } catch (error) {
    killTree(dtdProc.child.pid)
    killTree(devToolsProc?.child.pid)
    throw error
  }
}

/** Builds a DevTools page URL pointing at our local DevTools server (or session DevTools fallback). */
export function buildDevToolsPageUrl(
  base: string,
  page: string,
  opts: { vmServiceUri?: string; dtdUri?: string; embed?: boolean; ide?: boolean } = {}
): string | null {
  if (typeof base !== 'string' || !/^[A-Za-z0-9_-]+$/.test(page)) return null
  let url: URL
  try {
    url = new URL(base)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  url.pathname += page
  if (opts.vmServiceUri) url.searchParams.set('uri', opts.vmServiceUri)
  if (opts.dtdUri) url.searchParams.set('dtdUri', opts.dtdUri)
  if (opts.ide) {
    url.searchParams.set('ide', 'VSCode')
    url.searchParams.set('dashTool', 'orca')
    url.searchParams.set('dashIdeName', 'Orca')
  }
  if (opts.embed) {
    url.searchParams.set('embed', 'true')
    url.searchParams.set('embedMode', 'one')
  }
  return url.toString()
}
