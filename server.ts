import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  buildShellCommand,
  cancelVmInstall,
  deleteVmPath,
  DISTRO_OPTIONS,
  FREEROOT_DIR,
  FREEROOT_REPO_URL,
  getDiskUsageBytes,
  getFreerootScript,
  getHostInfo,
  getInstallSnapshot,
  isVmInstalled,
  listVmDir,
  mkdirVmDir,
  onVmEvent,
  readVmFile,
  readVmMetadata,
  resolveVmPath,
  startVmInstall,
  switchEngine,
  uploadVmFile,
  wipeVmSync,
  writeVmFile,
  type DistroId,
  type EnginePreference,
} from './server/freeroot.ts';
import {
  cancelOpencodeInstall,
  getOpencodeStatus,
  onOpencodeEvent,
  removeOpencode,
  startOpencodeInstall,
} from './server/opencode.ts';
import {
  getOpencodeServerState,
  onOpencodeServerEvent,
  OPENCODE_UI_MOUNT,
  proxyOpencodeHttp,
  proxyOpencodeUpgrade,
  restartOpencodeServer,
  startOpencodeServer,
  stopOpencodeServer,
} from './server/opencode-server.ts';
import {
  getOpencodeDbState,
  onOpencodeDbEvent,
  restoreOpencodeDb,
  startOpencodeDbBackup,
} from './server/opencode-db.ts';
import {
  buildInstallScript as buildKasmvncInstallScript,
  cancelKasmvncInstall,
  getKasmvncState,
  KASMVNC_UI_MOUNT,
  onKasmvncEvent,
  proxyKasmvncHttp,
  proxyKasmvncUpgrade,
  refreshKasmvncRuntimeStatus,
  removeKasmvnc,
  resetKasmvncPassword,
  restoreFirefoxProfile,
  setKasmvncProxyAuth,
  startFirefoxBackup,
  startKasmvncInstall,
  startKasmvncServer,
  startSyncRepo,
  stopKasmvncServer,
} from './server/kasmvnc.ts';
import {
  buildGitOnDemandScript,
  cancelGitOnDemandInstall,
  getGitOnDemandState,
  onGitOnDemandEvent,
  startGitOnDemandInstall,
} from './server/git-on-demand.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const isProduction = process.env.NODE_ENV === 'production' || process.argv.includes('--prod');
const PTY_BRIDGE_BIN = path.resolve(__dirname, 'server', 'pty_bridge');
const PTY_BRIDGE_PY = path.resolve(__dirname, 'server', 'pty_bridge.py');
const MAX_SESSIONS = 6;
const MAX_SCROLLBACK_BYTES = 64 * 1024;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,40}$/;

type PtyTransport = 'framed' | 'raw';

interface PtySession {
  id: string;
  title: string;
  createdAt: number;
  cols: number;
  rows: number;
  engine: string;
  transport: PtyTransport;
  proc: ChildProcessWithoutNullStreams;
  clients: Set<WebSocket>;
  scrollback: string;
  exited: boolean;
  exitCode: number | null;
}

function commandExists(bin: string): boolean {
  const pathEnv = process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

function resolvePtyLaunch(
  cols: number,
  rows: number,
  command: string[],
): { file: string; args: string[]; transport: PtyTransport } {
  // 1. Prefer statically-linked native C PTY bridge (zero Python/glibc dependency on Cloud Run x86_64)
  if (process.arch === 'x64' && fs.existsSync(PTY_BRIDGE_BIN)) {
    try {
      fs.chmodSync(PTY_BRIDGE_BIN, 0o755);
    } catch {
      // ignore read-only fs
    }
    try {
      fs.accessSync(PTY_BRIDGE_BIN, fs.constants.X_OK);
      return {
        file: PTY_BRIDGE_BIN,
        args: [String(cols), String(rows), ...command],
        transport: 'framed',
      };
    } catch {
      // fallback below
    }
  }

  // 2. Fallback to Python 3 PTY bridge (supports arm64 and any host with python3)
  if (fs.existsSync(PTY_BRIDGE_PY) && commandExists('python3')) {
    return {
      file: 'python3',
      args: [PTY_BRIDGE_PY, String(cols), String(rows), ...command],
      transport: 'framed',
    };
  }

  // 3. Fallback to util-linux `script` (preinstalled on Ubuntu Jammy / Debian)
  if (commandExists('script')) {
    const quotedCmd = command
      .map((arg) => `'${arg.replace(/'/g, `'\\''`)}'`)
      .join(' ');
    return {
      file: 'script',
      args: ['-q', '-e', '-f', '-c', quotedCmd, '/dev/null'],
      transport: 'raw',
    };
  }

  // 4. Last resort: direct shell pipe
  return {
    file: command[0],
    args: command.slice(1),
    transport: 'raw',
  };
}

const sessions = new Map<string, PtySession>();

function appendScrollback(session: PtySession, chunk: string): void {
  session.scrollback += chunk;
  if (session.scrollback.length > MAX_SCROLLBACK_BYTES) {
    session.scrollback = session.scrollback.slice(session.scrollback.length - MAX_SCROLLBACK_BYTES);
  }
}

function broadcastJson(wsSet: Iterable<WebSocket>, payload: unknown): void {
  const raw = JSON.stringify(payload);
  for (const ws of wsSet) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(raw);
    }
  }
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function createPtySession(sessionId: string, cols = 100, rows = 30, title?: string): PtySession {
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error('Invalid session ID.');
  }
  const existing = sessions.get(sessionId);
  if (existing && !existing.exited) {
    return existing;
  }
  if (sessions.size >= MAX_SESSIONS && !existing) {
    throw new Error(`Session limit reached (max ${MAX_SESSIONS} active shells).`);
  }

  const { command, env, engine } = buildShellCommand();
  const safeCols = Math.max(10, Math.min(400, Math.round(cols)));
  const safeRows = Math.max(4, Math.min(200, Math.round(rows)));

  const launch = resolvePtyLaunch(safeCols, safeRows, command);
  const proc = spawn(launch.file, launch.args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const session: PtySession = {
    id: sessionId,
    title: title || `Shell ${sessions.size + 1}`,
    createdAt: Date.now(),
    cols: safeCols,
    rows: safeRows,
    engine,
    transport: launch.transport,
    proc,
    clients: new Set<WebSocket>(),
    scrollback: '',
    exited: false,
    exitCode: null,
  };

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    appendScrollback(session, chunk);
    broadcastJson(session.clients, {
      type: 'term:data',
      sessionId: session.id,
      data: chunk,
    });
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk: string) => {
    appendScrollback(session, chunk);
    broadcastJson(session.clients, {
      type: 'term:data',
      sessionId: session.id,
      data: chunk,
    });
  });

  proc.on('close', (code) => {
    session.exited = true;
    session.exitCode = code ?? 0;
    broadcastJson(session.clients, {
      type: 'term:exit',
      sessionId: session.id,
      code: session.exitCode,
    });
  });

  proc.on('error', (err) => {
    const msg = `\r\n[freeroot] Failed to spawn PTY: ${err.message}\r\n`;
    appendScrollback(session, msg);
    broadcastJson(session.clients, {
      type: 'term:data',
      sessionId: session.id,
      data: msg,
    });
    session.exited = true;
    session.exitCode = 1;
  });

  sessions.set(session.id, session);
  return session;
}

function sendToPty(session: PtySession, message: Record<string, unknown>): void {
  if (session.exited || !session.proc.stdin.writable) return;
  try {
    const type = String(message.type || '');
    if (session.transport === 'framed') {
      if (type === 'data') {
        const b64 = typeof message.data === 'string' ? message.data : '';
        if (b64) session.proc.stdin.write(`D ${b64}\n`);
      } else if (type === 'resize') {
        const cols = Math.max(10, Math.min(400, Math.round(Number(message.cols) || 80)));
        const rows = Math.max(4, Math.min(200, Math.round(Number(message.rows) || 24)));
        session.proc.stdin.write(`R ${cols} ${rows}\n`);
      } else if (type === 'signal') {
        const sig = String(message.sig || 'SIGINT').toUpperCase();
        session.proc.stdin.write(`S ${sig}\n`);
      }
      return;
    }

    // Raw transport fallback (`script` or direct shell pipe)
    if (type === 'data') {
      const b64 = typeof message.data === 'string' ? message.data : '';
      if (b64) session.proc.stdin.write(Buffer.from(b64, 'base64'));
    } else if (type === 'signal') {
      const sig = String(message.sig || 'SIGINT').toUpperCase();
      if (sig === 'SIGINT') session.proc.stdin.write('\x03');
      else if (sig === 'SIGQUIT') session.proc.stdin.write('\x1c');
      else {
        try {
          session.proc.kill(sig as NodeJS.Signals);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore broken pipe
  }
}

function killSession(sessionId: string): boolean {
  const session = sessions.get(sessionId);
  if (!session) return false;
  if (!session.exited) {
    try {
      session.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    try {
      session.proc.stdin.end();
    } catch {
      // ignore
    }
  }
  sessions.delete(sessionId);
  return true;
}

function killAllSessions(): void {
  for (const id of [...sessions.keys()]) {
    killSession(id);
  }
}

function listActiveSessions() {
  return [...sessions.values()].map((s) => ({
    id: s.id,
    title: s.title,
    createdAt: s.createdAt,
    cols: s.cols,
    rows: s.rows,
    engine: s.engine,
    exited: s.exited,
    exitCode: s.exitCode,
    clients: s.clients.size,
  }));
}

// ---------------------------------------------------------------------------
// Login gate aplikasi (deployment PUBLIC). Bila secret APP_PASSWORD
// (alias lama KASMVNC_PASSWORD) di-set di Secrets panel prod seperti
// GH_TOKEN, seluruh API (/api/*), terminal WebSocket, dan proxy UI
// (OpenCode/KasmVNC) wajib login dulu dengan password itu. Sesi
// berupa cookie HttpOnly berumur 7 hari. Tanpa secret, gate mati
// (local dev tetap terbuka) — password KasmVNC terpisah tidak ada
// lagi; akses desktop dijaga gate ini dan password internal server.
// ---------------------------------------------------------------------------
const APP_SESSION_COOKIE = 'freeroot_session';
const APP_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const appSessions = new Map<string, number>();
// Throttle login per IP: 5 kegagalan -> kunci 60 detik.
const loginAttempts = new Map<string, { count: number; lockedUntil: number }>();

function appPassword(): string {
  const primary = (process.env.APP_PASSWORD || '').trim();
  if (primary) return primary;
  return (process.env.KASMVNC_PASSWORD || '').trim();
}

function appGateEnabled(): boolean {
  return appPassword().length > 0;
}

function parseCookies(req: { headers: http.IncomingMessage['headers'] }): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function hasValidAppSession(req: { headers: http.IncomingMessage['headers'] }): boolean {
  if (!appGateEnabled()) return true;
  const token = parseCookies(req)[APP_SESSION_COOKIE] || '';
  if (!token) return false;
  const expiry = appSessions.get(token) || 0;
  if (expiry <= Date.now()) {
    appSessions.delete(token);
    return false;
  }
  return true;
}

function isGatedPath(pathname: string): boolean {
  if (
    pathname === '/api/auth/status' ||
    pathname === '/api/auth/login' ||
    pathname === '/api/auth/logout' ||
    pathname === '/api/health' ||
    // VM install lifecycle boleh diakses sebelum login gate,
    // supaya auto-install VM jalan meski masih di halaman login.
    pathname === '/api/vm/status' ||
    pathname === '/api/vm/script' ||
    pathname === '/api/vm/install' ||
    pathname === '/api/vm/cancel' ||
    pathname === '/api/vm/engine'
  ) {
    return false;
  }
  if (pathname.startsWith('/api/')) return true;
  if (pathname === OPENCODE_UI_MOUNT || pathname.startsWith(`${OPENCODE_UI_MOUNT}/`)) return true;
  if (pathname === KASMVNC_UI_MOUNT || pathname.startsWith(`${KASMVNC_UI_MOUNT}/`)) return true;
  if (
    pathname === '/websockify' ||
    pathname.startsWith('/_assets') ||
    pathname.startsWith('/icons') ||
    pathname === '/site.webmanifest' ||
    pathname === '/social-share.png'
  ) {
    return true;
  }
  return false;
}

function requireAppAuth(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!appGateEnabled() || !isGatedPath(req.path) || hasValidAppSession(req)) {
    next();
    return;
  }
  res.status(401).json({ error: 'Login diperlukan.', authRequired: true });
}

let autoProvisionRunning = false;
let autoProvisionPending = false;

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return predicate();
}

// Pasca-publish otomatis, tanpa klik: setelah VM selesai dipasang
// (tarball ubuntu-base selesai di-extract, event 'vm:ready') atau
// saat server start dengan VM yang sudah ada, jalankan sekuensial:
//   1. apt-get update + apt-utils, git (on-demand di VM) + shim git host
//   2. restore DB OpenCode + profil Firefox dari arsip repo
//      (sesudah git/shim siap, supaya restore-db bisa fetch arsip
//      dari branch orphan db-backup)
// Desktop (KasmVNC + XFCE + Firefox) SENGAJA tidak auto: hanya
// dipasang dari klik manual di panel Desktop, seperti OpenCode.
// VM_AUTO_INSTALL=0 mematikan seluruhnya; tombol manual di UI tetap
// berfungsi sebagai retry.
function runHostShellScriptBestEffort(scriptName: string): Promise<number> {
  const scriptPath = path.join(__dirname, 'scripts', scriptName);
  // Pastikan node_modules/.bin ada di PATH supaya script host (sync-repo)
  // menemukan shim git VM walau server tidak diluncurkan lewat npm
  // (di luar npm, PATH tidak otomatis memuat node_modules/.bin).
  const binDir = path.join(__dirname, 'node_modules', '.bin');
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` };
  return new Promise((resolve) => {
    try {
      const proc = spawn('sh', [scriptPath], { cwd: __dirname, env, stdio: 'ignore' });
      proc.on('error', () => resolve(1));
      proc.on('close', (code) => resolve(code ?? 0));
    } catch {
      resolve(1);
    }
  });
}

async function autoProvisionVm(reason: string): Promise<void> {
  if (process.env.VM_AUTO_INSTALL === '0') return;
  if (!isVmInstalled()) return;
  if (autoProvisionRunning) {
    // Provision sebelumnya masih jalan (mis. reinstall VM saat boot
    // provision belum selesai): jangan adopsi diam-diam — jadwalkan
    // satu kali jalan ulang setelah yang sekarang selesai, supaya
    // restore untuk rootfs baru tidak pernah ter-skip.
    autoProvisionPending = true;
    return;
  }
  autoProvisionRunning = true;
  try {
    console.log(`[auto-provision] mulai (${reason}): apt update + apt-utils git, lalu restore DB/Firefox (desktop manual dari panel)`);
    if (getGitOnDemandState().busy) {
      await waitUntil(() => !getGitOnDemandState().busy, 20 * 60 * 1000);
    }
    const beforeGit = getGitOnDemandState();
    if (!(beforeGit.gitInstalled && beforeGit.aptUtilsInstalled)) {
      try {
        startGitOnDemandInstall();
        await waitUntil(() => !getGitOnDemandState().busy, 20 * 60 * 1000);
      } catch (err) {
        console.error('[auto-provision] tahap apt-utils/git gagal:', err instanceof Error ? err.message : String(err));
      }
    }
    const afterGit = getGitOnDemandState();
    console.log(`[auto-provision] tahap 1 selesai: git=${afterGit.gitInstalled} apt-utils=${afterGit.aptUtilsInstalled}${afterGit.error ? ` error=${afterGit.error}` : ''}`);
    // Segarkan shim git host sekarang setelah git VM terpasang:
    // prestart bikin shim hanya bila VM git sudah ada saat boot;
    // instalasi VM pertama di sesi ini baru saja memasangnya.
    await runHostShellScriptBestEffort('on-demand-git.sh');
    // Shim git host kini segar, tapi checkout bisa masih berupa hasil
    // fallback tarball prestart (commit crafted tanpa index/history
    // asli) dari boot yang shim-nya gagal. Jalankan sync-repo sekarang
    // juga supaya fetch + reset --hard ke upstream langsung terjadi
    // di sesi yang sama, sebelum restore DB/Firefox di bawah yang
    // bergantung pada git. Best-effort seperti prestart: sync-repo
    // sendiri tidak pernah gagal (exit 0 walau fetch gagal).
    await runHostShellScriptBestEffort('sync-repo.sh');
    // 2) Restore DB OpenCode dari arsip repo (branch orphan
    // db-backup via fetch, atau file lokal). Penting setelah hard
    // restart + VM baru di-extract: prestart saja tidak cukup karena
    // instalasi VM menghapus rootfs — restore di sini terjadi setelah
    // extract selesai. DB live yang valid selalu dipertahankan oleh
    // script, jadi ini aman di soft restart juga.
    try {
      await restoreOpencodeDb({ serveRunning: false });
    } catch (err) {
      console.error('[auto-provision] tahap restore DB gagal:', err instanceof Error ? err.message : String(err));
    }
    // 2.5) Restore profil Firefox dari arsip repo — alasan yang sama:
    // restore di prestart terjadi SEBELUM VM dipasang dan hasilnya
    // terhapus oleh instalasi VM (rm -rf rootfs). Di sini rootfs
    // sudah ter-extract dan desktop belum jalan, jadi profil lama
    // mendarat utuh sebelum Firefox pertama kali dibuka. Profil
    // live yang sudah valid selalu dipertahankan oleh script.
    try {
      await restoreFirefoxProfile({ force: false });
    } catch (err) {
      console.error('[auto-provision] tahap restore Firefox gagal:', err instanceof Error ? err.message : String(err));
    }
    console.log(`[auto-provision] selesai (${reason}) — desktop tidak auto, pasang manual dari panel Desktop bila perlu`);
  } finally {
    autoProvisionRunning = false;
    if (autoProvisionPending) {
      autoProvisionPending = false;
      void autoProvisionVm('pending-rerun').catch(() => { /* sudah dilog di dalam */ });
    }
  }
}

async function buildStatusPayload(forceDisk = false) {
  const host = await getHostInfo();
  const installed = isVmInstalled();
  const meta = readVmMetadata();
  const diskUsageBytes = installed ? await getDiskUsageBytes(forceDisk) : 0;
  return {
    installed,
    rootfsDir: FREEROOT_DIR,
    repoUrl: FREEROOT_REPO_URL,
    meta,
    install: getInstallSnapshot(),
    host,
    diskUsageBytes,
    distros: DISTRO_OPTIONS.map((d) => ({
      id: d.id,
      label: d.label,
      codename: d.codename,
      version: d.version,
      source: d.source,
      approxDownloadMb: d.approxDownloadMb,
      recommended: Boolean(d.recommended),
      bundled: Boolean(d.bundled),
    })),
    opencode: getOpencodeStatus(),
    opencodeServer: getOpencodeServerState(),
    kasmvnc: await refreshKasmvncRuntimeStatus(),
    gitOnDemand: getGitOnDemandState(),
    sessions: listActiveSessions(),
  };
}

function isSameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host;
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const requestHost = forwardedHost || String(req.headers.host || '');
    return originHost === requestHost;
  } catch {
    return false;
  }
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // Login gate aplikasi (public deployment): hanya path tergate yang
  // ditolak 401; SPA/login dan aset statis tetap bisa dimuat.
  app.use(requireAppAuth);

  // Mount OpenCode & KasmVNC reverse proxies BEFORE body parsers so POST/PUT/SSE stream untouched.
  app.use((req, res, next) => {
    const qIndex = req.url.indexOf('?');
    const pathname = qIndex >= 0 ? req.url.slice(0, qIndex) : req.url;
    const search = qIndex >= 0 ? req.url.slice(qIndex) : '';
    if (pathname === OPENCODE_UI_MOUNT) {
      res.redirect(302, `${OPENCODE_UI_MOUNT}/${search}`);
      return;
    }
    if (pathname === KASMVNC_UI_MOUNT) {
      res.redirect(302, `${KASMVNC_UI_MOUNT}/${search}`);
      return;
    }
    next();
  });
  app.use(OPENCODE_UI_MOUNT, (req, res) => {
    proxyOpencodeHttp(req, res, isSameOrigin, false);
  });
  app.use(['/_assets', '/icons', '/site.webmanifest', '/social-share.png'], (req, res) => {
    proxyOpencodeHttp(req, res, isSameOrigin, true);
  });
  app.use(KASMVNC_UI_MOUNT, (req, res) => {
    proxyKasmvncHttp(req, res, isSameOrigin);
  });

  app.use(express.json({ limit: '36mb' }));

  // Login gate sesi (public; dikecualikan dari requireAppAuth di atas)
  const isSecureRequest = (req: express.Request): boolean =>
    req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const sessionCookieAttrs = (req: express.Request, maxAgeSec: number): string => {
    const secure = isSecureRequest(req);
    const sameSite = secure ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax';
    return `HttpOnly; Path=/; Max-Age=${maxAgeSec}; ${sameSite}`;
  };

  app.get('/api/auth/status', (req, res) => {
    const enabled = appGateEnabled();
    res.json({ enabled, authenticated: !enabled || hasValidAppSession(req) });
  });
  app.post('/api/auth/login', (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: 'Origin tidak diizinkan.' });
      return;
    }
    if (!appGateEnabled()) {
      res.json({ ok: true, enabled: false, authenticated: true });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    const attemptKey = req.ip || req.socket?.remoteAddress || 'unknown';
    const now0 = Date.now();
    const attempt = loginAttempts.get(attemptKey);
    if (attempt && attempt.lockedUntil > now0) {
      const retryAfter = Math.ceil((attempt.lockedUntil - now0) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({ error: 'Terlalu banyak percobaan gagal. Coba lagi nanti.', retryAfter });
      return;
    }
    const expected = Buffer.from(appPassword(), 'utf8');
    const candidate = Buffer.from(password, 'utf8');
    const matches = candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
    if (!matches) {
      const next = { count: (attempt?.count || 0) + 1, lockedUntil: 0 };
      if (next.count >= 5) next.lockedUntil = now0 + 60 * 1000;
      loginAttempts.set(attemptKey, next);
      res.status(401).json({ error: 'Password salah.' });
      return;
    }
    loginAttempts.delete(attemptKey);
    const now = Date.now();
    for (const [token, expiry] of appSessions) {
      if (expiry <= now) appSessions.delete(token);
    }
    const token = crypto.randomBytes(32).toString('hex');
    appSessions.set(token, now + APP_SESSION_TTL_MS);
    res.setHeader(
      'Set-Cookie',
      `${APP_SESSION_COOKIE}=${token}; ${sessionCookieAttrs(req, Math.floor(APP_SESSION_TTL_MS / 1000))}`,
    );
    res.json({ ok: true, enabled: true, authenticated: true });
  });
  app.post('/api/auth/logout', (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: 'Origin tidak diizinkan.' });
      return;
    }
    const token = parseCookies(req)[APP_SESSION_COOKIE] || '';
    if (token) appSessions.delete(token);
    res.setHeader('Set-Cookie', `${APP_SESSION_COOKIE}=; ${sessionCookieAttrs(req, 0)}`);
    res.json({ ok: true });
  });

  // Health & VM status routes
  app.get('/api/health', (_req, res) => {
    // Bila gate aktif, health publik hanya {ok} — jangan bocorkan detail.
    if (appGateEnabled()) {
      res.json({ ok: true });
      return;
    }
    res.json({ ok: true, installed: isVmInstalled(), sessions: sessions.size });
  });

  app.get('/api/vm/status', async (req, res) => {
    try {
      const forceDisk = req.query.refresh === '1';
      res.json(await buildStatusPayload(forceDisk));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Status error' });
    }
  });

  app.get('/api/vm/script', async (_req, res) => {
    try {
      res.json(await getFreerootScript());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load script' });
    }
  });

  app.post('/api/vm/install', async (req, res) => {
    try {
      const distroRaw = String(req.body?.distro || 'ubuntu-22.04');
      const engineRaw = String(req.body?.enginePreference || 'auto');
      const allowedDistros: DistroId[] = ['ubuntu-22.04'];
      const allowedEngines: EnginePreference[] = ['auto', 'proot', 'proot-noseccomp', 'unshare-chroot'];
      if (!allowedDistros.includes(distroRaw as DistroId)) {
        res.status(400).json({ error: 'Unsupported distribution.' });
        return;
      }
      if (!allowedEngines.includes(engineRaw as EnginePreference)) {
        res.status(400).json({ error: 'Unsupported engine preference.' });
        return;
      }
      killAllSessions();
      void startVmInstall(distroRaw as DistroId, engineRaw as EnginePreference);
      res.status(202).json({ ok: true, install: getInstallSnapshot() });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Install failed to start' });
    }
  });

  app.post('/api/vm/cancel', (_req, res) => {
    res.json({ ok: cancelVmInstall() });
  });

  app.post('/api/vm/engine', async (req, res) => {
    try {
      const engineRaw = String(req.body?.enginePreference || 'auto');
      const allowedEngines: EnginePreference[] = ['auto', 'proot', 'proot-noseccomp', 'unshare-chroot'];
      if (!allowedEngines.includes(engineRaw as EnginePreference)) {
        res.status(400).json({ error: 'Unsupported engine preference.' });
        return;
      }
      const meta = await switchEngine(engineRaw as EnginePreference);
      res.json({ ok: true, meta });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Engine switch failed' });
    }
  });

  app.post('/api/vm/wipe', async (_req, res) => {
    try {
      await stopOpencodeServer();
      await stopKasmvncServer();
      killAllSessions();
      wipeVmSync();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Wipe failed' });
    }
  });

  // OpenCode CLI on-demand installer inside VM
  app.get('/api/vm/opencode/status', (_req, res) => {
    res.json(getOpencodeStatus());
  });

  app.post('/api/vm/opencode/install', (_req, res) => {
    try {
      void startOpencodeInstall().catch(() => {
        // errors are pushed via opencode:state
      });
      res.status(202).json({ ok: true, opencode: getOpencodeStatus() });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Failed to start OpenCode install' });
    }
  });

  app.post('/api/vm/opencode/cancel', (_req, res) => {
    res.json({ ok: cancelOpencodeInstall() });
  });

  app.delete('/api/vm/opencode', async (_req, res) => {
    try {
      await stopOpencodeServer();
      removeOpencode();
      res.json({ ok: true, opencode: getOpencodeStatus(), opencodeServer: getOpencodeServerState() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to remove OpenCode' });
    }
  });

  // OpenCode default WebUI server lifecycle (opencode serve proxied at /opencode-ui/)
  app.get('/api/vm/opencode/server/status', (_req, res) => {
    res.json(getOpencodeServerState());
  });

  app.post('/api/vm/opencode/server/start', async (req, res) => {
    try {
      const rawScope = req.body?.scope;
      const scope = rawScope === 'vm' || rawScope === 'host' ? rawScope : undefined;
      const serverState = await startOpencodeServer(scope);
      res.status(202).json({ ok: true, opencodeServer: serverState });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Failed to start OpenCode server' });
    }
  });

  app.post('/api/vm/opencode/server/stop', async (_req, res) => {
    try {
      const serverState = await stopOpencodeServer();
      res.json({ ok: true, opencodeServer: serverState });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to stop OpenCode server' });
    }
  });

  // OpenCode session DB backup / restore (scripts/backup-db.sh +
  // restore-db.sh; arsip opencode.db.bak di root repo)
  app.post('/api/vm/opencode/db-backup', async (req, res) => {
    try {
      const push = req.body?.push !== false;
      const dbState = startOpencodeDbBackup({ push });
      res.status(202).json({ ok: true, opencodeDb: dbState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to back up OpenCode DB' });
    }
  });

  app.post('/api/vm/opencode/db-restore', async (req, res) => {
    try {
      const serverNow = getOpencodeServerState();
      const force = Boolean(req.body?.force);
      const dbState = await restoreOpencodeDb({
        serveRunning: serverNow.status === 'running' || serverNow.status === 'starting',
        force,
      });
      res.json({ ok: true, opencodeDb: dbState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to restore OpenCode DB' });
    }
  });

  app.post('/api/vm/opencode/server/restart', async (req, res) => {
    try {
      const rawScope = req.body?.scope;
      const scope = rawScope === 'vm' || rawScope === 'host' ? rawScope : undefined;
      const serverState = await restartOpencodeServer(scope);
      res.status(202).json({ ok: true, opencodeServer: serverState });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to restart OpenCode server' });
    }
  });

  // KasmVNC + XFCE + Firefox + OpenTunnel on-demand desktop installer & server
  app.get('/api/vm/kasmvnc/status', async (_req, res) => {
    res.json(await refreshKasmvncRuntimeStatus());
  });

  app.get('/api/vm/kasmvnc/script', (_req, res) => {
    res.json({
      content: buildKasmvncInstallScript(),
      source: '/usr/local/bin/install-kasmvnc-firefox.sh',
      fromNetwork: false,
    });
  });

  app.post('/api/vm/kasmvnc/install', async (req, res) => {
    try {
      const kasmUser = typeof req.body?.kasmUser === 'string' ? req.body.kasmUser : undefined;
      const kasmPass = typeof req.body?.kasmPass === 'string' ? req.body.kasmPass : undefined;
      const routeName = typeof req.body?.routeName === 'string' ? req.body.routeName : undefined;
      const skipTunnel = Boolean(req.body?.skipTunnel);
      const kasmState = await startKasmvncInstall({ kasmUser, kasmPass, routeName, skipTunnel });
      res.status(202).json({ ok: true, kasmvnc: kasmState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start KasmVNC install' });
    }
  });

  app.post('/api/vm/kasmvnc/cancel', (_req, res) => {
    res.json({ ok: cancelKasmvncInstall() });
  });

  app.post('/api/vm/kasmvnc/start', async (req, res) => {
    try {
      const kasmUser = typeof req.body?.kasmUser === 'string' ? req.body.kasmUser : undefined;
      const kasmPass = typeof req.body?.kasmPass === 'string' ? req.body.kasmPass : undefined;
      const routeName = typeof req.body?.routeName === 'string' ? req.body.routeName : undefined;
      const skipTunnel = Boolean(req.body?.skipTunnel);
      const kasmState = await startKasmvncServer({ kasmUser, kasmPass, routeName, skipTunnel });
      res.json({ ok: true, kasmvnc: kasmState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start KasmVNC' });
    }
  });

  app.post('/api/vm/kasmvnc/stop', async (_req, res) => {
    try {
      const kasmState = await stopKasmvncServer();
      res.json({ ok: true, kasmvnc: kasmState });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to stop KasmVNC' });
    }
  });

  app.post('/api/vm/kasmvnc/auth', async (req, res) => {
    try {
      const kasmUser = typeof req.body?.kasmUser === 'string' ? req.body.kasmUser : 'kasm';
      const kasmPass = typeof req.body?.kasmPass === 'string' ? req.body.kasmPass : '';
      // Jalur legacy unlock panel: password manual diverifikasi
      // terhadap kasmpasswd VM, atau password internal server
      // dipakai bila field kosong.
      const kasmState = await setKasmvncProxyAuth(kasmUser, kasmPass);
      res.json({ ok: true, kasmvnc: kasmState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid KasmVNC credentials' });
    }
  });

  app.post('/api/vm/kasmvnc/password', async (req, res) => {
    try {
      const kasmUser = typeof req.body?.kasmUser === 'string' ? req.body.kasmUser : undefined;
      const kasmPass = typeof req.body?.kasmPass === 'string' ? req.body.kasmPass : undefined;
      const result = await resetKasmvncPassword(kasmUser, kasmPass);
      res.json({ ok: true, kasmvnc: result.kasmvnc, kasmPass: result.kasmPass });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update KasmVNC password' });
    }
  });

  // Firefox profile backup / restore / repo sync (scripts/*.sh on the host;
  // archive firefox-profile.tar.gz at the project root — repo must be private)
  app.post('/api/vm/kasmvnc/firefox-backup', async (req, res) => {
    try {
      const push = req.body?.push !== false;
      const kasmState = startFirefoxBackup({ push });
      res.status(202).json({ ok: true, kasmvnc: kasmState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to back up Firefox profile' });
    }
  });

  app.post('/api/vm/kasmvnc/firefox-restore', async (req, res) => {
    try {
      const force = Boolean(req.body?.force);
      const kasmState = await restoreFirefoxProfile({ force });
      res.json({ ok: true, kasmvnc: kasmState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to restore Firefox profile' });
    }
  });

  app.post('/api/vm/kasmvnc/sync-repo', async (_req, res) => {
    try {
      const kasmState = startSyncRepo();
      res.status(202).json({ ok: true, kasmvnc: kasmState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to sync repo' });
    }
  });

  // On-demand Git inside the VM (git-only subset of upstream on-demand.sh)
  app.get('/api/vm/git/status', (_req, res) => {
    res.json(getGitOnDemandState());
  });

  app.get('/api/vm/git/script', (_req, res) => {
    res.json({
      content: buildGitOnDemandScript(),
      source: '/usr/local/bin/on-demand-git.sh',
      fromNetwork: false,
    });
  });

  app.post('/api/vm/git/on-demand', async (_req, res) => {
    try {
      const gitState = startGitOnDemandInstall();
      res.status(202).json({ ok: true, gitOnDemand: gitState });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start Git on-demand setup' });
    }
  });

  app.post('/api/vm/git/on-demand/cancel', (_req, res) => {
    res.json({ ok: cancelGitOnDemandInstall() });
  });

  app.delete('/api/vm/kasmvnc', async (_req, res) => {
    try {
      const kasmState = await removeKasmvnc();
      res.json({ ok: true, kasmvnc: kasmState });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to remove KasmVNC' });
    }
  });

  // Session management
  app.get('/api/sessions', (_req, res) => {
    res.json({ sessions: listActiveSessions() });
  });

  app.delete('/api/sessions/:id', (req, res) => {
    const id = req.params.id;
    if (!SESSION_ID_RE.test(id)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    res.json({ ok: killSession(id) });
  });

  // File explorer (strictly jailed to VM rootfs)
  app.get('/api/files/list', (req, res) => {
    try {
      const target = String(req.query.path || '/root');
      res.json(listVmDir(target));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Cannot list directory' });
    }
  });

  app.get('/api/files/read', (req, res) => {
    try {
      const target = String(req.query.path || '');
      res.json(readVmFile(target));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Cannot read file' });
    }
  });

  app.get('/api/files/download', (req, res) => {
    try {
      const target = String(req.query.path || '');
      const { resolved, normalizedVirtual } = resolveVmPath(target);
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) {
        res.status(400).json({ error: 'Not a regular file.' });
        return;
      }
      const filename = path.posix.basename(normalizedVirtual).replace(/["\r\n]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Type', 'application/octet-stream');
      fs.createReadStream(resolved).pipe(res);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Download failed' });
    }
  });

  app.post('/api/files/write', (req, res) => {
    try {
      const target = String(req.body?.path || '');
      const content = String(req.body?.content ?? '');
      res.json(writeVmFile(target, content));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Write failed' });
    }
  });

  app.post('/api/files/upload', (req, res) => {
    try {
      const dir = String(req.body?.dir || '/root');
      const filename = String(req.body?.filename || '');
      const base64 = String(req.body?.base64 || '');
      res.json(uploadVmFile(dir, filename, base64));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed' });
    }
  });

  app.post('/api/files/mkdir', (req, res) => {
    try {
      const target = String(req.body?.path || '');
      res.json(mkdirVmDir(target));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'mkdir failed' });
    }
  });

  app.delete('/api/files', (req, res) => {
    try {
      const target = String(req.query.path || '');
      res.json(deleteVmPath(target));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Delete failed' });
    }
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const allClients = new Set<WebSocket>();

  server.on('upgrade', (req, socket, head) => {
    if (appGateEnabled() && !hasValidAppSession(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const rawUrl = req.url || '/';
    const pathname = rawUrl.split('?')[0];

    if (pathname === '/ws/terminal') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
      return;
    }

    if (pathname === OPENCODE_UI_MOUNT || pathname.startsWith(`${OPENCODE_UI_MOUNT}/`)) {
      proxyOpencodeUpgrade(req, socket, head, isSameOrigin);
      return;
    }

    if (pathname === KASMVNC_UI_MOUNT || pathname.startsWith(`${KASMVNC_UI_MOUNT}/`) || pathname === '/websockify') {
      proxyKasmvncUpgrade(req, socket, head, isSameOrigin);
      return;
    }

    socket.destroy();
  });

  onVmEvent((event, payload) => {
    broadcastJson(allClients, { type: event, payload });
    if (event === 'vm:ready') {
      // Publish selesai (tarball selesai di-extract): langsung
      // auto-provision restore DB/Firefox + apt-utils/git, tanpa klik.
      void autoProvisionVm('vm:ready').catch(() => { /* sudah dilog di dalam */ });
    }
  });

  onOpencodeEvent((event, payload) => {
    broadcastJson(allClients, { type: event, payload });
  });

  onOpencodeServerEvent((event, payload) => {
    broadcastJson(allClients, { type: event, payload });
  });

  onOpencodeDbEvent((event, payload) => {
    broadcastJson(allClients, { type: event, payload });
  });

  onKasmvncEvent((event, payload) => {
    broadcastJson(allClients, { type: event, payload });
  });

  onGitOnDemandEvent((event, payload) => {
    broadcastJson(allClients, { type: event, payload });
  });

  wss.on('connection', (ws, req) => {
    if (!isSameOrigin(req)) {
      ws.close(1008, 'Origin mismatch');
      return;
    }

    allClients.add(ws);
    const attachedSessions = new Set<string>();

    // Send initial status snapshot immediately
    void buildStatusPayload(false).then((status) => {
      sendJson(ws, { type: 'vm:status', payload: status });
    });

    ws.on('message', (rawData) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawData.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = String(msg.type || '');
      if (type === 'ping') {
        sendJson(ws, { type: 'pong', ts: Date.now() });
        return;
      }

      if (type === 'term:attach') {
        if (!isVmInstalled()) {
          sendJson(ws, { type: 'error', message: 'VM is not installed yet.' });
          return;
        }
        const rawId = typeof msg.sessionId === 'string' && SESSION_ID_RE.test(msg.sessionId)
          ? msg.sessionId
          : `sh-${crypto.randomBytes(4).toString('hex')}`;
        const cols = Number(msg.cols) || 100;
        const rows = Number(msg.rows) || 30;
        const title = typeof msg.title === 'string' ? msg.title.slice(0, 32) : undefined;
        const forceRestart = Boolean(msg.restart);

        try {
          if (forceRestart) {
            killSession(rawId);
          }
          const session = createPtySession(rawId, cols, rows, title);
          session.clients.add(ws);
          attachedSessions.add(session.id);

          sendJson(ws, {
            type: 'term:ready',
            sessionId: session.id,
            title: session.title,
            engine: session.engine,
            exited: session.exited,
            exitCode: session.exitCode,
            scrollback: session.scrollback,
          });
          sendToPty(session, { type: 'resize', cols, rows });
        } catch (err) {
          sendJson(ws, {
            type: 'error',
            sessionId: rawId,
            message: err instanceof Error ? err.message : 'Failed to start terminal session.',
          });
        }
        return;
      }

      if (type === 'term:input') {
        const sessionId = String(msg.sessionId || '');
        const data = typeof msg.data === 'string' ? msg.data : '';
        const session = sessions.get(sessionId);
        if (!session || !data) return;
        sendToPty(session, {
          type: 'data',
          data: Buffer.from(data, 'utf8').toString('base64'),
        });
        return;
      }

      if (type === 'term:resize') {
        const sessionId = String(msg.sessionId || '');
        const session = sessions.get(sessionId);
        if (!session) return;
        const cols = Math.max(10, Math.min(400, Math.round(Number(msg.cols) || 80)));
        const rows = Math.max(4, Math.min(200, Math.round(Number(msg.rows) || 24)));
        session.cols = cols;
        session.rows = rows;
        sendToPty(session, { type: 'resize', cols, rows });
        return;
      }

      if (type === 'term:signal') {
        const sessionId = String(msg.sessionId || '');
        const sig = String(msg.sig || 'SIGINT').toUpperCase();
        const session = sessions.get(sessionId);
        if (!session) return;
        sendToPty(session, { type: 'signal', sig });
        return;
      }

      if (type === 'term:close') {
        const sessionId = String(msg.sessionId || '');
        if (SESSION_ID_RE.test(sessionId)) {
          killSession(sessionId);
          attachedSessions.delete(sessionId);
          broadcastJson(allClients, { type: 'term:closed', sessionId });
        }
      }
    });

    ws.on('close', () => {
      allClients.delete(ws);
      for (const sid of attachedSessions) {
        const session = sessions.get(sid);
        if (session) session.clients.delete(ws);
      }
    });
  });

  // Mount Vite middleware in dev or serve built SPA in production
  const distDir = path.resolve(__dirname, 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const useStatic =
    isProduction ||
    process.env.SERVE_STATIC === '1' ||
    (process.env.npm_lifecycle_event === 'start' && fs.existsSync(distIndex));

  if (useStatic && fs.existsSync(distIndex)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(distIndex);
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const shutdown = () => {
    void (async () => {
      try {
        await stopOpencodeServer();
      } catch {
        // ignore — shutdown harus tetap lanjut
      }
      // stopOpencodeServer memicu backup DB (commit+push) dan
      // stopKasmvncServer memicu backup profil Firefox; beri
      // keduanya kesempatan selesai (best effort) sebelum keluar.
      try {
        await stopKasmvncServer();
      } catch {
        // ignore — shutdown harus tetap lanjut
      }
      try {
        await waitUntil(
          () => !getOpencodeDbState().busy && !getKasmvncState().firefoxBackup.busy,
          30 * 1000,
        );
      } catch {
        // ignore
      }
      killAllSessions();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    })();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Freeroot Terminal WebUI listening on http://0.0.0.0:${PORT}`);
    // Auto-install VM saat server start meski belum login (login gate
    // belum dilewati). Endpoint /api/vm/* install sudah dibuka kunci di
    // isGatedPath, jadi UI bisa memantau/memicu instalasi dari layar login.
    if (process.env.VM_AUTO_INSTALL !== '0' && !isVmInstalled()) {
      void startVmInstall('ubuntu-22.04', 'auto');
    }
    // VM yang sudah terpasang dari sesi sebelumnya: lengkapi yang
    // belum ada (apt-utils/git) otomatis. Desktop tetap manual.
    void autoProvisionVm('server-start').catch(() => { /* sudah dilog di dalam */ });

    // Backup DB OpenCode berkala selama serve aktif (online SQLite
    // backup + push bila berubah). OPENCODE_DB_BACKUP=0 mematikan,
    // OPENCODE_DB_BACKUP_INTERVAL=<detik> mengganti interval (900).
    const dbIntervalSecs = Number.parseInt(process.env.OPENCODE_DB_BACKUP_INTERVAL || '900', 10);
    if (process.env.OPENCODE_DB_BACKUP !== '0' && Number.isFinite(dbIntervalSecs) && dbIntervalSecs > 0) {
      const timer = setInterval(() => {
        if (getOpencodeServerState().status !== 'running' || getOpencodeDbState().busy) return;
        try {
          startOpencodeDbBackup({ push: true });
        } catch {
          // ignore — percobaan berikutnya akan mencoba lagi
        }
      }, dbIntervalSecs * 1000);
      timer.unref?.();
    }
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
