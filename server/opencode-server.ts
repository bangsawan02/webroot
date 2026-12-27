import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { Request, Response } from 'express';
import { buildShellCommand, FREEROOT_DIR, isVmInstalled } from './freeroot.ts';
import { getOpencodeStatus } from './opencode.ts';
import { getOpencodeDbState, startOpencodeDbBackup } from './opencode-db.ts';

export const OPENCODE_UI_MOUNT = '/opencode-ui';
export const OPENCODE_SERVE_HOST = '127.0.0.1';
export const OPENCODE_SERVE_PORT = Number.parseInt(process.env.OPENCODE_SERVE_PORT || '4096', 10);
const MAX_LOGS = 150;
const HEALTH_POLL_INTERVAL_MS = 350;
const STARTUP_TIMEOUT_MS = 25_000;

export type OpencodeServerStatus = 'stopped' | 'starting' | 'running' | 'error';
export type OpencodeServeScope = 'host' | 'vm';

export interface OpencodeServerLog {
  ts: number;
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
}

export interface OpencodeServerState {
  status: OpencodeServerStatus;
  scope: OpencodeServeScope;
  port: number;
  mountPath: string;
  version: string | null;
  startedAt: number | null;
  error: string | null;
  logs: OpencodeServerLog[];
}

interface RuntimeState {
  status: OpencodeServerStatus;
  scope: OpencodeServeScope;
  proc: ChildProcessWithoutNullStreams | null;
  password: string | null;
  version: string | null;
  startedAt: number | null;
  error: string | null;
  logs: OpencodeServerLog[];
  stopping: boolean;
  startToken: number;
}

const runtime: RuntimeState = {
  status: 'stopped',
  scope: 'host',
  proc: null,
  password: null,
  version: null,
  startedAt: null,
  error: null,
  logs: [],
  stopping: false,
  startToken: 0,
};

const listeners = new Set<(event: string, payload: unknown) => void>();

export function onOpencodeServerEvent(fn: (event: string, payload: unknown) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getOpencodeServerState(): OpencodeServerState {
  return {
    status: runtime.status,
    scope: runtime.scope,
    port: OPENCODE_SERVE_PORT,
    mountPath: `${OPENCODE_UI_MOUNT}/`,
    version: runtime.version,
    startedAt: runtime.startedAt,
    error: runtime.error,
    logs: runtime.logs.slice(-60),
  };
}

function emitState(): void {
  const snapshot = getOpencodeServerState();
  for (const fn of listeners) {
    try {
      fn('opencode-server:state', snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

function pushLog(stream: OpencodeServerLog['stream'], raw: string): void {
  const cleaned = stripAnsi(raw).replace(/\r/g, '\n');
  for (const piece of cleaned.split('\n')) {
    const line = piece.trim();
    if (!line) continue;
    // Never log the ephemeral password if printed by opencode serve
    if (/server password\s+/i.test(line)) {
      runtime.logs.push({ ts: Date.now(), stream: 'system', line: 'Autentikasi server internal aktif.' });
    } else {
      runtime.logs.push({ ts: Date.now(), stream, line: line.slice(0, 400) });
    }
  }
  if (runtime.logs.length > MAX_LOGS) {
    runtime.logs.splice(0, runtime.logs.length - MAX_LOGS);
  }
}

function getAuthHeader(): string | null {
  if (!runtime.password) return null;
  return `Basic ${Buffer.from(`opencode:${runtime.password}`, 'utf8').toString('base64')}`;
}

function probeServerInfo(authHeader: string | null): Promise<{ ok: boolean; version?: string }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {};
    if (authHeader) headers.Authorization = authHeader;

    const req = http.request(
      {
        hostname: OPENCODE_SERVE_HOST,
        port: OPENCODE_SERVE_PORT,
        path: '/api/info',
        method: 'GET',
        headers,
        timeout: 1500,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 16_384) body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const json = JSON.parse(body) as { version?: string };
              resolve({ ok: true, version: typeof json.version === 'string' ? json.version : undefined });
              return;
            } catch {
              resolve({ ok: true });
              return;
            }
          }
          resolve({ ok: false });
        });
      },
    );

    req.on('error', () => resolve({ ok: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false });
    });
    req.end();
  });
}

function waitForExit(proc: ChildProcessWithoutNullStreams, timeoutMs = 2500): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.killed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, timeoutMs);
    proc.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function stopOpencodeServer(): Promise<OpencodeServerState> {
  runtime.startToken++;
  const proc = runtime.proc;
  runtime.proc = null;
  runtime.stopping = true;

  if (proc) {
    try {
      // Stop cleanly inside bash shell then SIGTERM process
      if (proc.stdin.writable) {
        proc.stdin.write('\x03\nexit\n');
      }
    } catch {
      // ignore
    }
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    await waitForExit(proc, 2000);
  }

  runtime.password = null;
  runtime.status = 'stopped';
  runtime.startedAt = null;
  runtime.error = null;
  runtime.stopping = false;
  pushLog('system', 'Server opencode serve dihentikan.');
  emitState();

  // Backup DB otomatis saat serve berhenti (online SQLite backup ke
  // opencode.db.bak + commit/push bila berubah). Interval berkala
  // ditangani server.ts. Kegagalan di sini tidak boleh menggagalkan
  // stop — backup berikutnya (manual/interval) akan mencoba lagi.
  try {
    startOpencodeDbBackup({ push: true });
  } catch {
    // busy / VM belum siap — diam saja, stop tetap berhasil
  }
  return getOpencodeServerState();
}

function resolveHostOpencodeBin(): string {
  const candidates = [
    path.join(FREEROOT_DIR, 'root', '.opencode', 'bin', 'opencode'),
    path.join(FREEROOT_DIR, 'usr', 'local', 'bin', 'opencode'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        fs.chmodSync(candidate, 0o755);
      } catch {
        // ignore
      }
      return candidate;
    }
  }
  throw new Error('Binary OpenCode tidak ditemukan.');
}

export async function startOpencodeServer(requestedScope?: OpencodeServeScope): Promise<OpencodeServerState> {
  if (!isVmInstalled()) {
    throw new Error('VM Ubuntu 22.04 belum terpasang.');
  }
  const ocStatus = getOpencodeStatus();
  if (!ocStatus.installed) {
    throw new Error('OpenCode CLI belum terpasang di VM. Pasang terlebih dahulu.');
  }
  // Restore DB sedang berjalan: mulai serve sekarang bisa membuka DB
  // yang sedang diganti di tengah jalan (TOCTOU antara cek endpoint
  // restore dan start ini). Tolak sampai restore selesai.
  const dbStateNow = getOpencodeDbState();
  if (dbStateNow.busy && dbStateNow.action === 'restore') {
    throw new Error('Restore DB OpenCode sedang berjalan. Tunggu selesai terlebih dahulu.');
  }
  const scope: OpencodeServeScope = requestedScope === 'vm' || requestedScope === 'host' ? requestedScope : runtime.scope;
  if ((runtime.status === 'running' || runtime.status === 'starting') && runtime.proc) {
    if (runtime.scope === scope) {
      return getOpencodeServerState();
    }
    await stopOpencodeServer();
  }

  const token = ++runtime.startToken;
  const password = crypto.randomBytes(24).toString('base64url');
  runtime.scope = scope;
  runtime.password = password;
  runtime.status = 'starting';
  runtime.version = ocStatus.version;
  runtime.startedAt = null;
  runtime.error = null;
  runtime.logs = [];
  runtime.stopping = false;
  pushLog(
    'system',
    `Menjalankan opencode serve (${scope === 'host' ? 'Host / luar PRoot' : 'VM / PRoot'}) di ${OPENCODE_SERVE_HOST}:${OPENCODE_SERVE_PORT}...`,
  );
  emitState();

  let proc: ChildProcessWithoutNullStreams;
  if (scope === 'host') {
    const hostBin = resolveHostOpencodeBin();
    const vmRootHome = path.join(FREEROOT_DIR, 'root');
    const xdgData = path.join(vmRootHome, '.local', 'share');
    const xdgConfig = path.join(vmRootHome, '.config');
    const xdgState = path.join(vmRootHome, '.local', 'state');
    const xdgCache = path.join(vmRootHome, '.cache');
    for (const dir of [xdgData, xdgConfig, xdgState, xdgCache]) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        // ignore
      }
    }
    const hostEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${path.dirname(hostBin)}:${process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'}`,
      OPENCODE_SERVER_PASSWORD: password,
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_STATE_HOME: xdgState,
      XDG_CACHE_HOME: xdgCache,
    };
    proc = spawn(
      hostBin,
      ['serve', '--hostname', OPENCODE_SERVE_HOST, '--port', String(OPENCODE_SERVE_PORT), '--print-logs'],
      {
        cwd: process.cwd(),
        env: hostEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
  } else {
    const { command, env } = buildShellCommand();
    proc = spawn(command[0], command.slice(1), {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  runtime.proc = proc;

  let lastEmit = 0;
  const handleChunk = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
    pushLog(stream, chunk.toString('utf8'));
    const now = Date.now();
    if (now - lastEmit > 250) {
      lastEmit = now;
      emitState();
    }
  };

  proc.stdout.on('data', (d: Buffer) => handleChunk('stdout', d));
  proc.stderr.on('data', (d: Buffer) => handleChunk('stderr', d));

  proc.on('error', (err) => {
    if (runtime.startToken !== token) return;
    runtime.proc = null;
    runtime.password = null;
    runtime.status = 'error';
    runtime.error = `Gagal menjalankan opencode serve: ${err.message}`;
    pushLog('system', runtime.error);
    emitState();
  });

  proc.on('close', (code) => {
    if (runtime.startToken !== token) return;
    runtime.proc = null;
    runtime.password = null;
    runtime.startedAt = null;
    if (runtime.stopping) {
      runtime.status = 'stopped';
    } else {
      runtime.status = 'error';
      runtime.error = `opencode serve berhenti (kode ${code ?? 0}).`;
      pushLog('system', runtime.error);
    }
    emitState();
  });

  if (scope === 'vm') {
    // Launch opencode serve with ephemeral password passed via environment inside VM.
    // Password contains only [A-Za-z0-9_-] from base64url, safe against shell interpretation.
    const launchCmd = [
      `export OPENCODE_SERVER_PASSWORD=${password}`,
      `exec opencode serve --hostname ${OPENCODE_SERVE_HOST} --port ${OPENCODE_SERVE_PORT} --print-logs 2>&1`,
    ].join(' && ');

    try {
      proc.stdin.write(`${launchCmd}\n`);
    } catch (err) {
      runtime.status = 'error';
      runtime.error = err instanceof Error ? err.message : 'Gagal mengirim perintah ke VM.';
      emitState();
      throw new Error(runtime.error);
    }
  } else {
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
  }

  // Wait in the background until /api/info returns 200
  void (async () => {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    const authHeader = getAuthHeader();

    while (Date.now() < deadline) {
      if (runtime.startToken !== token || !runtime.proc) return;
      const probe = await probeServerInfo(authHeader);
      if (probe.ok) {
        if (runtime.startToken !== token) return;
        runtime.status = 'running';
        runtime.startedAt = Date.now();
        if (probe.version) runtime.version = `v${probe.version.replace(/^v/, '')}`;
        runtime.error = null;
        pushLog('system', `OpenCode WebUI siap (${runtime.version || 'aktif'} · ${scope === 'host' ? 'Host / luar PRoot' : 'VM / PRoot'}).`);
        emitState();
        return;
      }
      await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
    }

    if (runtime.startToken !== token) return;
    runtime.status = 'error';
    runtime.error = 'opencode serve melewati batas waktu startup (25 detik).';
    pushLog('system', runtime.error);
    emitState();
  })();

  return getOpencodeServerState();
}

export async function restartOpencodeServer(requestedScope?: OpencodeServeScope): Promise<OpencodeServerState> {
  const nextScope = requestedScope === 'vm' || requestedScope === 'host' ? requestedScope : runtime.scope;
  await stopOpencodeServer();
  return startOpencodeServer(nextScope);
}

const HOP_BY_HOP_REQUEST = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'origin',
  'referer',
  'authorization',
  'cookie',
]);

const HOP_BY_HOP_RESPONSE = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'www-authenticate',
  'x-frame-options',
]);

function normalizeUpstreamPath(rawUrl: string): string {
  // Express strips the mount path from req.url, leaving e.g. "/" or "/api/session?x=1"
  if (!rawUrl || !rawUrl.startsWith('/')) return '/';
  return rawUrl;
}

function needsRewrite(upstreamPath: string, method: string): 'html' | 'index-js' | 'preload-js' | null {
  if (method !== 'GET') return null;
  const pathname = upstreamPath.split('?')[0];
  if (pathname === '/' || pathname === '/index.html') return 'html';
  if (/^\/_assets\/index-[^/]+\.js$/.test(pathname)) return 'index-js';
  if (/^\/_assets\/preload-helper-[^/]+\.js$/.test(pathname)) return 'preload-js';
  return null;
}

function rewriteProxiedBody(kind: 'html' | 'index-js' | 'preload-js', body: string): string {
  if (kind === 'html') {
    return body
      .replace(/(href|src)=(["'])\/(?!\/|opencode-ui\/)/g, `$1=$2${OPENCODE_UI_MOUNT}/`)
      .replace(/(content)=(["'])\/(social-share\.png)\2/g, `$1=$2${OPENCODE_UI_MOUNT}/$3$2`);
  }
  if (kind === 'index-js') {
    return body
      .replace(/Mq\(`\/`\)/g, `Mq(\`${OPENCODE_UI_MOUNT}\`)`)
      .replace(/Mq\("\/"\)/g, `Mq("${OPENCODE_UI_MOUNT}")`)
      .replace(/Mq\('\/'\)/g, `Mq('${OPENCODE_UI_MOUNT}')`);
  }
  // preload-helper: rewrite `return`/`+e` or `return "/"+e` base prefix to `/opencode-ui/`
  return body
    .replace(/return`\/`\+([a-zA-Z_$][\w$]*)/g, `return\`${OPENCODE_UI_MOUNT}/\`+$1`)
    .replace(/return"\/"\+([a-zA-Z_$][\w$]*)/g, `return"${OPENCODE_UI_MOUNT}/"+$1`)
    .replace(/return'\/'\+([a-zA-Z_$][\w$]*)/g, `return'${OPENCODE_UI_MOUNT}/'+$1`);
}

export function proxyOpencodeHttp(
  req: Request,
  res: Response,
  isSameOriginFn: (req: http.IncomingMessage) => boolean,
  preserveMountPrefix = false,
): void {
  const method = (req.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !isSameOriginFn(req)) {
    res.status(403).json({ error: 'Origin mismatch.' });
    return;
  }

  if (runtime.status !== 'running' || !runtime.password) {
    if (req.headers.accept?.includes('text/html')) {
      res.status(503).type('html').send(
        '<!doctype html><html lang="id"><meta charset="utf-8"><body style="background:#090C10;color:#cbd5e1;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;max-width:420px;padding:24px"><h2 style="margin:0 0 8px;font-size:16px;color:#f8fafc">OpenCode Serve belum berjalan</h2><p style="margin:0;font-size:13px;color:#94a3b8">Klik tombol Jalankan di toolbar tab OpenCode untuk mengaktifkan server lokal.</p></div></body></html>',
      );
    } else {
      res.status(503).json({ error: 'OpenCode serve is not running.' });
    }
    return;
  }

  const upstreamPath = preserveMountPrefix ? normalizeUpstreamPath(req.originalUrl || req.url) : normalizeUpstreamPath(req.url);
  const rewriteKind = needsRewrite(upstreamPath, method);

  const headers: Record<string, string | string[]> = {};
  for (const [key, val] of Object.entries(req.headers)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST.has(lower)) continue;
    headers[lower] = val;
  }
  headers.host = `${OPENCODE_SERVE_HOST}:${OPENCODE_SERVE_PORT}`;
  headers.authorization = getAuthHeader() || '';
  if (rewriteKind) {
    headers['accept-encoding'] = 'identity';
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
  }

  const proxyReq = http.request(
    {
      hostname: OPENCODE_SERVE_HOST,
      port: OPENCODE_SERVE_PORT,
      path: upstreamPath,
      method,
      headers,
    },
    (proxyRes) => {
      const statusCode = proxyRes.statusCode || 502;
      const contentType = String(proxyRes.headers['content-type'] || '');
      const shouldBufferRewrite =
        Boolean(rewriteKind) &&
        statusCode === 200 &&
        ((rewriteKind === 'html' && contentType.includes('text/html')) ||
          ((rewriteKind === 'index-js' || rewriteKind === 'preload-js') && contentType.includes('javascript')));

      for (const [key, val] of Object.entries(proxyRes.headers)) {
        if (val === undefined) continue;
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_RESPONSE.has(lower)) continue;
        if (shouldBufferRewrite && (lower === 'content-length' || lower === 'content-encoding' || lower === 'etag')) {
          continue;
        }
        if (lower === 'location' && typeof val === 'string' && val.startsWith('/')) {
          res.setHeader(key, `${OPENCODE_UI_MOUNT}${val}`);
          continue;
        }
        res.setHeader(key, val);
      }

      if (contentType.includes('text/event-stream')) {
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
      }

      if (shouldBufferRewrite && rewriteKind) {
        const chunks: Buffer[] = [];
        proxyRes.on('data', (c: Buffer) => chunks.push(c));
        proxyRes.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const rewritten = rewriteProxiedBody(rewriteKind, text);
          const buf = Buffer.from(rewritten, 'utf8');
          res.setHeader('Content-Length', String(buf.length));
          res.status(statusCode).send(buf);
        });
        proxyRes.on('error', () => {
          if (!res.headersSent) res.status(502).end();
        });
        return;
      }

      res.status(statusCode);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({ error: `OpenCode proxy error: ${err.message}` });
    } else {
      res.end();
    }
  });

  req.on('close', () => {
    if (!req.complete) {
      proxyReq.destroy();
    }
  });

  if (['GET', 'HEAD'].includes(method)) {
    proxyReq.end();
  } else {
    req.pipe(proxyReq);
  }
}

export function proxyOpencodeUpgrade(
  req: http.IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  isSameOriginFn: (req: http.IncomingMessage) => boolean,
): void {
  if (!isSameOriginFn(req)) {
    clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (runtime.status !== 'running' || !runtime.password) {
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const rawUrl = req.url || `${OPENCODE_UI_MOUNT}/`;
  const upstreamPath = rawUrl.startsWith(OPENCODE_UI_MOUNT)
    ? rawUrl.slice(OPENCODE_UI_MOUNT.length) || '/'
    : rawUrl;
  const safeUpstreamPath = upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`;

  const upstreamSocket = net.connect(OPENCODE_SERVE_PORT, OPENCODE_SERVE_HOST, () => {
    const lines: string[] = [`${req.method || 'GET'} ${safeUpstreamPath} HTTP/1.1`];
    const skip = new Set(['host', 'origin', 'authorization', 'cookie', 'referer']);
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      if (skip.has(key.toLowerCase())) continue;
      if (Array.isArray(val)) {
        for (const v of val) lines.push(`${key}: ${v}`);
      } else {
        lines.push(`${key}: ${val}`);
      }
    }
    lines.push(`Host: ${OPENCODE_SERVE_HOST}:${OPENCODE_SERVE_PORT}`);
    lines.push(`Authorization: ${getAuthHeader() || ''}`);
    lines.push('', '');

    upstreamSocket.write(lines.join('\r\n'));
    if (head && head.length > 0) upstreamSocket.write(head);
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  });

  upstreamSocket.on('error', () => {
    try {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
    } catch {
      // ignore
    }
  });

  clientSocket.on('error', () => {
    upstreamSocket.destroy();
  });
}
