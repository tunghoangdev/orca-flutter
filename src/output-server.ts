// Lightweight loopback-only HTTP + SSE Debug Console server for streaming live Flutter app output
// into a reusable split-down Orca browser tab — with search, error filter, clickable stack traces,
// and direct Hot Reload / Hot Restart / Stop / Clear controls.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export interface OutputConsoleCallbacks {
  getSession: (sessionKey: string) => {
    title: string
    status: string
    mode: string
    deviceId: string
    message: string
    logs: string
  } | null
  onControl: (sessionKey: string, action: 'reload' | 'restart' | 'stop') => Promise<void>
  onClearLogs: (sessionKey: string) => void
  onOpenLocation: (sessionKey: string, file: string, line: number, column: number) => Promise<void>
}

interface SseClient {
  sessionKey: string
  res: ServerResponse
}

export class OutputConsoleServer {
  private server: Server | null = null
  private port: number | null = null
  private readonly token = randomBytes(24).toString('hex')
  private clients = new Set<SseClient>()

  constructor(private readonly callbacks: OutputConsoleCallbacks) {}

  private validToken(candidate: string | null): boolean {
    if (!candidate || candidate.length !== this.token.length) return false
    try {
      return timingSafeEqual(Buffer.from(candidate), Buffer.from(this.token))
    } catch {
      return false
    }
  }

  async ensureStarted(): Promise<number> {
    if (this.port !== null && this.server?.listening) return this.port
    const server = createServer((req, res) => void this.handleRequest(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      server.close()
      throw new Error('Could not bind local output console server.')
    }
    this.server = server
    this.port = addr.port
    return this.port
  }

  async urlFor(sessionKey: string): Promise<string> {
    const port = await this.ensureStarted()
    const params = new URLSearchParams({ token: this.token, key: sessionKey })
    return `http://127.0.0.1:${port}/console?${params.toString()}`
  }

  pushLog(sessionKey: string, chunk: string): void {
    if (!this.clients.size || !chunk) return
    const payload = `event: log\ndata: ${JSON.stringify({ chunk })}\n\n`
    for (const client of this.clients) {
      if (client.sessionKey === sessionKey) {
        try { client.res.write(payload) } catch { this.clients.delete(client) }
      }
    }
  }

  pushState(sessionKey: string): void {
    if (!this.clients.size) return
    const info = this.callbacks.getSession(sessionKey)
    if (!info) return
    const payload = `event: state\ndata: ${JSON.stringify({
      title: info.title,
      status: info.status,
      mode: info.mode,
      deviceId: info.deviceId,
      message: info.message
    })}\n\n`
    for (const client of this.clients) {
      if (client.sessionKey === sessionKey) {
        try { client.res.write(payload) } catch { this.clients.delete(client) }
      }
    }
  }

  pushReset(sessionKey: string, logs: string): void {
    if (!this.clients.size) return
    const payload = `event: reset\ndata: ${JSON.stringify({ logs })}\n\n`
    for (const client of this.clients) {
      if (client.sessionKey === sessionKey) {
        try { client.res.write(payload) } catch { this.clients.delete(client) }
      }
    }
    this.pushState(sessionKey)
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > 32_768) throw new Error('Body too large')
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    } catch {
      return {}
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const token = url.searchParams.get('token')
    if (!this.validToken(token)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }
    const sessionKey = url.searchParams.get('key') ?? ''

    if (req.method === 'GET' && url.pathname === '/console') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(renderConsoleHtml(sessionKey, this.token))
      return
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive'
      })
      const client: SseClient = { sessionKey, res }
      this.clients.add(client)
      req.on('close', () => this.clients.delete(client))
      const info = this.callbacks.getSession(sessionKey)
      if (info) {
        res.write(`event: reset\ndata: ${JSON.stringify({ logs: info.logs })}\n\n`)
        res.write(`event: state\ndata: ${JSON.stringify({
          title: info.title,
          status: info.status,
          mode: info.mode,
          deviceId: info.deviceId,
          message: info.message
        })}\n\n`)
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/action') {
      try {
        const body = await this.readBody(req)
        const action = body.action
        if (action === 'clear') {
          this.callbacks.onClearLogs(sessionKey)
          this.pushReset(sessionKey, '')
        } else if (action === 'reload' || action === 'restart' || action === 'stop') {
          await this.callbacks.onControl(sessionKey, action)
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Unknown action' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/open-file') {
      try {
        const body = await this.readBody(req)
        const file = typeof body.file === 'string' ? body.file : ''
        const line = typeof body.line === 'number' ? body.line : 1
        const column = typeof body.column === 'number' ? body.column : 1
        await this.callbacks.onOpenLocation(sessionKey, file, line, column)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  }

  close(): void {
    for (const client of this.clients) {
      try { client.res.end() } catch { /* ignore */ }
    }
    this.clients.clear()
    this.server?.close()
    this.server = null
    this.port = null
  }
}

export function renderConsoleHtml(sessionKey: string, token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Flutter Output</title>
<style>
  :root {
    color-scheme: dark light;
    --bg: #111214;
    --bar: #181a1f;
    --border: #2a2d35;
    --fg: #d9dde6;
    --muted: #8a91a0;
    --accent: #3b82f6;
    --ok: #22c55e;
    --warn: #f59e0b;
    --err: #ef4444;
    --btn: #22262f;
    --btn-hover: #2d323e;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #ffffff;
      --bar: #f5f6f8;
      --border: #e2e5ec;
      --fg: #1e222a;
      --muted: #646c7a;
      --btn: #eceef2;
      --btn-hover: #dfe3eb;
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { display: flex; flex-direction: column; overflow: hidden; }
  header {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    padding: 6px 10px; background: var(--bar); border-bottom: 1px solid var(--border);
    font-size: 12px;
  }
  .badge {
    padding: 2px 7px; border-radius: 999px; font-weight: 600; font-size: 11px;
    background: var(--btn); color: var(--muted);
  }
  .badge.running { background: rgba(34,197,94,.16); color: var(--ok); }
  .badge.starting { background: rgba(59,130,246,.16); color: var(--accent); }
  .badge.failed { background: rgba(239,68,68,.18); color: var(--err); }
  .title { font-weight: 600; margin-right: 4px; }
  .msg { color: var(--muted); flex: 1; min-width: 120px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .controls { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
  button, input {
    font: inherit; font-size: 12px; color: var(--fg);
    background: var(--btn); border: 1px solid var(--border); border-radius: 5px;
    padding: 3px 8px;
  }
  button { cursor: pointer; }
  button:hover:not(:disabled) { background: var(--btn-hover); }
  button:disabled { opacity: 0.45; cursor: default; }
  button.active { border-color: var(--accent); color: var(--accent); }
  button.danger { color: var(--err); }
  input { width: 150px; background: var(--bg); }
  main {
    flex: 1; overflow-y: auto; padding: 8px 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-word;
  }
  .line { padding: 0 2px; }
  .line.err { color: var(--err); }
  .line.warn { color: var(--warn); }
  .line.ok { color: var(--ok); }
  .line.dim { color: var(--muted); }
  a.loc { color: var(--accent); text-decoration: underline; cursor: pointer; }
  .toast { color: var(--err); font-size: 11px; padding: 4px 10px; background: rgba(239,68,68,.12); border-bottom: 1px solid var(--border); display: none; }
</style>
</head>
<body>
<header>
  <span id="status" class="badge">idle</span>
  <span id="title" class="title">Flutter Output</span>
  <span id="msg" class="msg">Connecting…</span>
  <div class="controls">
    <input id="filter" type="search" placeholder="Filter logs…" />
    <button id="btnErr" title="Show only errors & exceptions">Errors</button>
    <button id="btnFollow" class="active" title="Auto-scroll to bottom">Follow</button>
    <button id="btnReload" title="Hot reload">Reload</button>
    <button id="btnRestart" title="Hot restart">Restart</button>
    <button id="btnStop" class="danger" title="Stop app">Stop</button>
    <button id="btnClear" title="Clear output">Clear</button>
    <button id="btnCopy" title="Copy all logs">Copy</button>
  </div>
</header>
<div id="toast" class="toast"></div>
<main id="log"></main>
<script>
(() => {
  const SESSION_KEY = ${JSON.stringify(sessionKey)};
  const TOKEN = ${JSON.stringify(token)};
  const qs = 'token=' + encodeURIComponent(TOKEN) + '&key=' + encodeURIComponent(SESSION_KEY);
  const logEl = document.getElementById('log');
  const statusEl = document.getElementById('status');
  const titleEl = document.getElementById('title');
  const msgEl = document.getElementById('msg');
  const toastEl = document.getElementById('toast');
  const filterEl = document.getElementById('filter');
  const btnErr = document.getElementById('btnErr');
  const btnFollow = document.getElementById('btnFollow');
  const btnReload = document.getElementById('btnReload');
  const btnRestart = document.getElementById('btnRestart');
  const btnStop = document.getElementById('btnStop');
  const btnClear = document.getElementById('btnClear');
  const btnCopy = document.getElementById('btnCopy');

  let rawBuffer = '';
  let errorsOnly = false;
  let follow = true;

  const ERR_RE = /(?:^|\\b)(?:error|exception|failed|fatal|assertionerror|null check operator|unhandled|═+ exception)/i;
  const WARN_RE = /(?:^|\\b)(?:warning|deprecated|warn\\b)/i;
  const OK_RE = /(?:reloaded \\d+ of \\d+|restarted application|hot reload|✓ built|flutter run key commands)/i;
  const LOC_RE = /((?:package:[a-zA-Z0-9_]+\\/|lib\\/|test\\/|integration_test\\/)[^\\s:()]+\\.dart):(\\d+)(?::(\\d+))?/g;

  function showToast(text) {
    toastEl.textContent = text;
    toastEl.style.display = text ? 'block' : 'none';
    if (text) setTimeout(() => { if (toastEl.textContent === text) toastEl.style.display = 'none'; }, 4000);
  }

  function classify(text) {
    if (ERR_RE.test(text)) return 'err';
    if (WARN_RE.test(text)) return 'warn';
    if (OK_RE.test(text)) return 'ok';
    if (text.startsWith('$ ')) return 'dim';
    return '';
  }

  function buildLineNode(text) {
    const div = document.createElement('div');
    const cls = classify(text);
    div.className = cls ? 'line ' + cls : 'line';
    LOC_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = LOC_RE.exec(text)) !== null) {
      if (m.index > last) div.appendChild(document.createTextNode(text.slice(last, m.index)));
      const link = document.createElement('a');
      link.className = 'loc';
      link.textContent = m[0];
      const file = m[1];
      const line = Number(m[2]) || 1;
      const column = Number(m[3]) || 1;
      link.onclick = (e) => {
        e.preventDefault();
        fetch('/open-file?' + qs, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file, line, column })
        }).then(r => r.json()).then(d => { if (!d.ok) showToast(d.error || 'Could not open file'); }).catch(() => {});
      };
      div.appendChild(link);
      last = m.index + m[0].length;
    }
    if (last < text.length) div.appendChild(document.createTextNode(text.slice(last)));
    if (!text) div.appendChild(document.createTextNode(' '));
    return div;
  }

  function renderAll() {
    const query = filterEl.value.trim().toLowerCase();
    const lines = rawBuffer.split(/\\r?\\n/);
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      if (errorsOnly && !ERR_RE.test(line)) continue;
      if (query && !line.toLowerCase().includes(query)) continue;
      frag.appendChild(buildLineNode(line));
    }
    logEl.replaceChildren(frag);
    if (follow) logEl.scrollTop = logEl.scrollHeight;
  }

  function appendChunk(chunk) {
    rawBuffer += chunk;
    if (rawBuffer.length > 260000) rawBuffer = rawBuffer.slice(-240000);
    renderAll();
  }

  function applyState(s) {
    statusEl.textContent = s.status + (s.mode ? ' · ' + s.mode : '');
    statusEl.className = 'badge ' + (s.status || '');
    titleEl.textContent = s.title || 'Flutter Output';
    msgEl.textContent = s.message || '';
    document.title = 'Flutter Output · ' + (s.title || 'App');
    const isRunning = s.status === 'running';
    const isActive = ['starting', 'running', 'stopping'].includes(s.status);
    btnReload.disabled = !(isRunning && s.mode === 'debug');
    btnRestart.disabled = !(isRunning && s.mode === 'debug');
    btnStop.disabled = !isActive;
  }

  async function postAction(action) {
    try {
      const res = await fetch('/action?' + qs, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action })
      });
      const data = await res.json();
      if (!data.ok) showToast(data.error || 'Action failed');
    } catch (e) {
      showToast(String(e));
    }
  }

  btnReload.onclick = () => postAction('reload');
  btnRestart.onclick = () => postAction('restart');
  btnStop.onclick = () => postAction('stop');
  btnClear.onclick = () => postAction('clear');
  btnCopy.onclick = () => navigator.clipboard?.writeText(rawBuffer).catch(() => {});
  btnErr.onclick = () => { errorsOnly = !errorsOnly; btnErr.classList.toggle('active', errorsOnly); renderAll(); };
  btnFollow.onclick = () => { follow = !follow; btnFollow.classList.toggle('active', follow); if (follow) logEl.scrollTop = logEl.scrollHeight; };
  filterEl.oninput = () => renderAll();
  logEl.onscroll = () => {
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 24;
    if (atBottom !== follow) { follow = atBottom; btnFollow.classList.toggle('active', follow); }
  };

  const es = new EventSource('/events?' + qs);
  es.addEventListener('reset', (ev) => {
    const data = JSON.parse(ev.data);
    rawBuffer = data.logs || '';
    renderAll();
  });
  es.addEventListener('log', (ev) => {
    const data = JSON.parse(ev.data);
    appendChunk(data.chunk || '');
  });
  es.addEventListener('state', (ev) => applyState(JSON.parse(ev.data)));
  es.onerror = () => { msgEl.textContent = 'Reconnecting to Flutter output…'; };
})();
</script>
</body>
</html>`
}
