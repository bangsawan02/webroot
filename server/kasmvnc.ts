import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { Request, Response } from 'express';
import { buildShellCommand, FREEROOT_DIR, getArchPair, isVmInstalled } from './freeroot.ts';

const execFileAsync = promisify(execFile);

export const KASMVNC_UI_MOUNT = '/kasmvnc-ui';
export const KASMVNC_HOST = '127.0.0.1';
export const KASMVNC_PORT = Number.parseInt(process.env.KASMVNC_PORT || '8444', 10);
export const KASMVNC_DISPLAY = 1;
const MAX_LOGS = 180;

// Host-side project root (this file lives in server/) and the Firefox
// profile archive tracked at its root, mirroring bangsawan02/kasmvnc
// (scripts/backup-firefox.sh + firefox-profile.tar.gz at repo root).
const HOST_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function resolveFirefoxBackupPath(): string {
  const envPath = (process.env.FIREFOX_BACKUP_FILE || '').trim();
  if (envPath) {
    return path.isAbsolute(envPath) ? envPath : path.join(HOST_ROOT_DIR, envPath);
  }
  return path.join(HOST_ROOT_DIR, 'firefox-profile.tar.gz');
}
export const FIREFOX_BACKUP_FILE = resolveFirefoxBackupPath();

export type KasmvncPhase =
  | 'idle'
  | 'preparing'
  | 'installing-kasmvnc'
  | 'configuring'
  | 'installing-firefox'
  | 'starting-vnc'
  | 'starting-tunnel'
  | 'done'
  | 'error';

export type KasmvncServerStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface KasmvncLog {
  ts: number;
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
}

export type FirefoxBackupAction = 'backup' | 'restore' | 'sync';

export interface FirefoxBackupState {
  archiveExists: boolean;
  archiveBytes: number;
  archiveUpdatedAt: string | null;
  liveProfileExists: boolean;
  /** Display path: /root/.mozilla/firefox (in-VM) or the host path. */
  liveProfileDir: string;
  repoIsGit: boolean;
  hasGhToken: boolean;
  busy: boolean;
  action: FirefoxBackupAction | null;
  lastResult: string | null;
  lastBackupAt: string | null;
  error: string | null;
  /** Last lines of the most recent backup/restore/sync script run. */
  output: string[];
}

export interface KasmvncState {
  installed: boolean;
  installing: boolean;
  phase: KasmvncPhase;
  step: number;
  totalSteps: number;
  progress: number;
  serverStatus: KasmvncServerStatus;
  port: number;
  display: number;
  mountPath: string;
  kasmUser: string;
  hasProxyAuth: boolean;
  publicUrl: string | null;
  firefoxVersion: string | null;
  error: string | null;
  logs: KasmvncLog[];
  firefoxBackup: FirefoxBackupState;
}

export interface KasmvncInstallOptions {
  kasmUser?: string;
  kasmPass?: string;
  routeName?: string;
  skipTunnel?: boolean;
}

interface RuntimeState {
  installing: boolean;
  phase: KasmvncPhase;
  step: number;
  progress: number;
  serverStatus: KasmvncServerStatus;
  kasmUser: string;
  kasmPass: string | null;
  publicUrl: string | null;
  firefoxVersion: string | null;
  error: string | null;
  logs: KasmvncLog[];
  proc: ChildProcessWithoutNullStreams | null;
  aborted: boolean;
  opToken: number;
  firefoxBackupBusy: boolean;
  firefoxBackupAction: FirefoxBackupAction | null;
  firefoxBackupLastResult: string | null;
  firefoxBackupLastAt: string | null;
  firefoxBackupError: string | null;
  firefoxBackupOutput: string[];
}

const runtime: RuntimeState = {
  installing: false,
  phase: 'idle',
  step: 0,
  progress: 0,
  serverStatus: 'stopped',
  kasmUser: 'kasm',
  kasmPass: null,
  publicUrl: null,
  firefoxVersion: null,
  error: null,
  logs: [],
  proc: null,
  aborted: false,
  opToken: 0,
  firefoxBackupBusy: false,
  firefoxBackupAction: null,
  firefoxBackupLastResult: null,
  firefoxBackupLastAt: null,
  firefoxBackupError: null,
  firefoxBackupOutput: [],
};

const listeners = new Set<(event: string, payload: unknown) => void>();

export function onKasmvncEvent(fn: (event: string, payload: unknown) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getPaths() {
  const vncserverBin = path.join(FREEROOT_DIR, 'usr', 'bin', 'kasmvncserver');
  const firefoxBin = path.join(FREEROOT_DIR, 'opt', 'firefox', 'firefox-bin');
  const kasmYaml = path.join(FREEROOT_DIR, 'root', '.vnc', 'kasmvnc.yaml');
  const metaFile = path.join(FREEROOT_DIR, 'root', '.vnc', '.freeroot-kasm.json');
  const scriptBin = path.join(FREEROOT_DIR, 'usr', 'local', 'bin', 'install-kasmvnc-firefox.sh');
  const scriptRoot = path.join(FREEROOT_DIR, 'root', 'install-kasmvnc-firefox.sh');
  const opentunnelBin = path.join(FREEROOT_DIR, 'root', '.local', 'bin', 'opentunnel');
  return { vncserverBin, firefoxBin, kasmYaml, metaFile, scriptBin, scriptRoot, opentunnelBin };
}

function readMeta(): {
  kasmUser?: string;
  publicUrl?: string | null;
  firefoxVersion?: string | null;
  routeName?: string;
} | null {
  try {
    const { metaFile } = getPaths();
    if (!fs.existsSync(metaFile)) return null;
    return JSON.parse(fs.readFileSync(metaFile, 'utf8')) as {
      kasmUser?: string;
      publicUrl?: string | null;
      firefoxVersion?: string | null;
      routeName?: string;
    };
  } catch {
    return null;
  }
}

function writeMeta(data: {
  kasmUser: string;
  publicUrl: string | null;
  firefoxVersion: string | null;
  routeName: string;
}): void {
  try {
    const { metaFile } = getPaths();
    fs.mkdirSync(path.dirname(metaFile), { recursive: true });
    fs.writeFileSync(metaFile, JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

export function isKasmvncInstalled(): boolean {
  if (!isVmInstalled()) return false;
  const { vncserverBin, firefoxBin } = getPaths();
  return fs.existsSync(vncserverBin) && fs.existsSync(firefoxBin);
}

export function getKasmvncState(): KasmvncState {
  const installed = isKasmvncInstalled();
  const meta = installed ? readMeta() : null;
  const effectiveUser = meta?.kasmUser || runtime.kasmUser || 'kasm';
  const effectivePublicUrl = runtime.publicUrl ?? meta?.publicUrl ?? null;
  const effectiveFirefox = runtime.firefoxVersion ?? meta?.firefoxVersion ?? null;

  return {
    installed,
    installing: runtime.installing,
    phase: installed && runtime.phase === 'idle' ? 'done' : runtime.phase,
    step: installed && !runtime.installing ? 8 : runtime.step,
    totalSteps: 8,
    progress: installed && !runtime.installing ? 100 : runtime.progress,
    serverStatus: runtime.serverStatus,
    port: KASMVNC_PORT,
    display: KASMVNC_DISPLAY,
    mountPath: `${KASMVNC_UI_MOUNT}/`,
    kasmUser: effectiveUser,
    hasProxyAuth: Boolean(runtime.kasmPass),
    publicUrl: effectivePublicUrl,
    firefoxVersion: effectiveFirefox,
    error: runtime.error,
    logs: runtime.logs.slice(-80),
    firefoxBackup: getFirefoxBackupState(),
  };
}

// ---------------------------------------------------------------------------
// Firefox profile backup / restore / repo sync (adapted from
// bangsawan02/kasmvnc: scripts/backup-firefox.sh, restore-firefox.sh,
// sync-repo.sh). The shell scripts are the source of truth and run on the
// HOST: the live profile is read from the FreeRoot rootfs
// ($FREEROOT_DIR/root/.mozilla/firefox or .config/mozilla/firefox, matching
// the in-VM HOME=/root), the archive is firefox-profile.tar.gz at the
// project root, and push/fetch use GH_TOKEN from the server environment
// (never persisted). The archive contains saved passwords/cookies, so the
// GitHub repo it is pushed to must stay private.
// ---------------------------------------------------------------------------

function firefoxProfileCandidates(): string[] {
  const envDir = (process.env.FIREFOX_PROFILE_DIR || '').trim();
  const home = process.env.HOME || '/root';
  const candidates = [
    ...(envDir ? [envDir] : []),
    path.join(FREEROOT_DIR, 'root', '.config', 'mozilla', 'firefox'),
    path.join(FREEROOT_DIR, 'root', '.mozilla', 'firefox'),
    path.join(home, '.config', 'mozilla', 'firefox'),
    path.join(home, '.mozilla', 'firefox'),
    '/root/.config/mozilla/firefox',
    '/root/.mozilla/firefox',
  ];
  return [...new Set(candidates)];
}

function detectLiveFirefoxProfileDir(): string {
  for (const candidate of firefoxProfileCandidates()) {
    try {
      if (fs.statSync(path.join(candidate, 'profiles.ini')).size > 0) return candidate;
    } catch {
      // try next candidate
    }
  }
  const envDir = (process.env.FIREFOX_PROFILE_DIR || '').trim();
  // Fallback target sama dengan lokasi profil yang benar-benar
  // dipakai Firefox resmi di VM ini (.config/mozilla/firefox —
  // terverifikasi dari profil live yang dibuat Firefox 162 di VM),
  // supaya restore ke rootfs kosong mendarat di tempat yang dibaca.
  return envDir || path.join(FREEROOT_DIR, 'root', '.config', 'mozilla', 'firefox');
}

function liveProfileDisplayPath(hostPath: string): string {
  if (hostPath === FREEROOT_DIR || hostPath.startsWith(`${FREEROOT_DIR}${path.sep}`)) {
    return `/${path.relative(FREEROOT_DIR, hostPath).split(path.sep).join('/')}`;
  }
  return hostPath;
}

export function getFirefoxBackupState(): FirefoxBackupState {
  let archiveExists = false;
  let archiveBytes = 0;
  let archiveUpdatedAt: string | null = null;
  try {
    const stat = fs.statSync(FIREFOX_BACKUP_FILE);
    archiveExists = stat.size > 0;
    archiveBytes = stat.size;
    archiveUpdatedAt = stat.mtime.toISOString();
  } catch {
    // no archive yet
  }
  const liveDir = detectLiveFirefoxProfileDir();
  let liveProfileExists = false;
  try {
    liveProfileExists = fs.statSync(path.join(liveDir, 'profiles.ini')).size > 0;
  } catch {
    // no live profile yet
  }
  return {
    archiveExists,
    archiveBytes,
    archiveUpdatedAt,
    liveProfileExists,
    liveProfileDir: liveProfileDisplayPath(liveDir),
    repoIsGit: fs.existsSync(path.join(HOST_ROOT_DIR, '.git')),
    hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN),
    busy: runtime.firefoxBackupBusy,
    action: runtime.firefoxBackupAction,
    lastResult: runtime.firefoxBackupLastResult,
    lastBackupAt: runtime.firefoxBackupLastAt,
    error: runtime.firefoxBackupError,
    output: runtime.firefoxBackupOutput.slice(-8),
  };
}

function assertFirefoxBackupIdle(): void {
  if (runtime.installing) {
    throw new Error('Tunggu instalasi KasmVNC selesai terlebih dahulu.');
  }
  if (runtime.firefoxBackupBusy) {
    throw new Error('Backup/restore/sync Firefox sebelumnya masih berjalan.');
  }
}

function runHostScript(
  scriptName: string,
  args: string[],
  extraEnv: Record<string, string>,
  label: string,
  timeoutMs: number,
): Promise<number> {
  const scriptPath = path.join(HOST_ROOT_DIR, 'scripts', scriptName);
  runtime.firefoxBackupOutput = [];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn('sh', [scriptPath, ...args], {
        cwd: HOST_ROOT_DIR,
        env: { ...process.env, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      pushLog('system', `[${label}] gagal menjalankan ${scriptName}: ${err instanceof Error ? err.message : String(err)}`);
      finish(1);
      return;
    }
    const timer = setTimeout(() => {
      pushLog('system', `[${label}] timeout setelah ${Math.round(timeoutMs / 1000)} detik, proses dihentikan.`);
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(124);
    }, timeoutMs);
    timer.unref?.();
    const onData = (d: Buffer) => {
      for (const line of d.toString('utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        runtime.firefoxBackupOutput.push(trimmed);
        if (runtime.firefoxBackupOutput.length > 40) {
          runtime.firefoxBackupOutput.splice(0, runtime.firefoxBackupOutput.length - 40);
        }
        pushLog('system', `[${label}] ${trimmed}`);
      }
      emitState();
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('error', (err) => {
      clearTimeout(timer);
      pushLog('system', `[${label}] ${err.message}`);
      finish(1);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      finish(code ?? 0);
    });
  });
}

function beginFirefoxBackupAction(action: FirefoxBackupAction): void {
  runtime.firefoxBackupBusy = true;
  runtime.firefoxBackupAction = action;
  runtime.firefoxBackupError = null;
  runtime.firefoxBackupLastResult = null;
  runtime.firefoxBackupOutput = [];
  emitState();
}

function endFirefoxBackupAction(ok: boolean, result: string): void {
  runtime.firefoxBackupBusy = false;
  runtime.firefoxBackupAction = null;
  if (ok) {
    runtime.firefoxBackupLastResult = result;
    runtime.firefoxBackupError = null;
  } else {
    runtime.firefoxBackupError = result;
    runtime.firefoxBackupLastResult = null;
  }
  emitState();
}

export function startFirefoxBackup(opts?: { push?: boolean }): KasmvncState {
  assertFirefoxBackupIdle();
  const liveDir = detectLiveFirefoxProfileDir();
  let liveProfileExists = false;
  try {
    liveProfileExists = fs.statSync(path.join(liveDir, 'profiles.ini')).size > 0;
  } catch {
    // handled below
  }
  if (!liveProfileExists) {
    throw new Error('Profil Firefox belum ada. Jalankan Firefox di desktop sekali, lalu coba lagi.');
  }
  const push = opts?.push !== false;
  beginFirefoxBackupAction('backup');
  pushLog('system', `Backup profil Firefox dimulai (${push ? 'backup + commit + push' : 'backup lokal saja'})...`);
  emitState();
  void (async () => {
    const code = await runHostScript(
      'backup-firefox.sh',
      push ? ['--strict'] : ['--backup-only', '--strict'],
      { FREEROOT_DIR, FIREFOX_PROFILE_DIR: liveDir },
      'backup-firefox',
      600_000,
    );
    if (code === 0) {
      runtime.firefoxBackupLastAt = new Date().toISOString();
      const joined = runtime.firefoxBackupOutput.join('\n');
      let message: string;
      if (!push) {
        message = joined.includes('unchanged, nothing to do')
          ? 'Backup Firefox lokal selesai (tidak ada perubahan dibanding arsip sebelumnya).'
          : 'Backup Firefox lokal selesai (tanpa commit/push).';
      } else if (joined.includes('pushed to origin/')) {
        message = 'Backup Firefox selesai dan berhasil dipush ke remote.';
      } else if (joined.includes('no staged changes')) {
        message = 'Backup Firefox lokal sudah sama dengan arsip yang di-commit (tidak perlu push).';
      } else if (joined.includes('no git checkout/binary')) {
        message = 'Backup Firefox tersimpan LOKAL saja (workspace bukan git checkout — belum dipush ke remote).';
      } else {
        message = 'Backup Firefox selesai.';
      }
      endFirefoxBackupAction(true, message);
    } else {
      const lastLine = runtime.firefoxBackupOutput[runtime.firefoxBackupOutput.length - 1];
      endFirefoxBackupAction(
        false,
        `Backup Firefox gagal (kode keluar ${code})${lastLine ? `: ${lastLine}` : '.'}`,
      );
    }
  })();
  return getKasmvncState();
}

export async function restoreFirefoxProfile(opts?: { force?: boolean }): Promise<KasmvncState> {
  assertFirefoxBackupIdle();
  if (runtime.serverStatus === 'running' || runtime.serverStatus === 'starting') {
    throw new Error('Hentikan Desktop (KasmVNC) terlebih dahulu sebelum memulihkan profil Firefox.');
  }
  if (!fs.existsSync(FIREFOX_BACKUP_FILE)) {
    throw new Error('Belum ada arsip backup (firefox-profile.tar.gz). Buat backup terlebih dahulu.');
  }
  const force = Boolean(opts?.force);
  const liveDir = detectLiveFirefoxProfileDir();
  beginFirefoxBackupAction('restore');
  pushLog('system', `Restore profil Firefox${force ? ' (PAKSA, profil lama dipindah ke *.pre-restore-*)' : ''}...`);
  emitState();
  const code = await runHostScript(
    'restore-firefox.sh',
    force ? ['--force', '--strict'] : ['--strict'],
    {
      FREEROOT_DIR,
      FIREFOX_PROFILE_DIR: liveDir,
      ...(force ? { FIREFOX_RESTORE_FORCE: '1' } : {}),
    },
    'restore-firefox',
    180_000,
  );
  if (code === 0) {
    const joined = runtime.firefoxBackupOutput.join('\n');
    const wasRestored = joined.includes(': restored ');
    const keptExisting = joined.includes('live profile exists, keeping it');
    let message: string;
    if (wasRestored && force) {
      message = 'Profil Firefox dipaksa pulih dari arsip; profil sebelumnya dipindah ke *.pre-restore-<timestamp>.';
    } else if (wasRestored) {
      message = 'Profil Firefox berhasil dipulihkan dari arsip.';
    } else if (keptExisting) {
      message = 'Profil aktif yang ada sudah valid dan dipertahankan. Gunakan "Paksa Pulihkan" untuk menimpa dari arsip.';
    } else {
      message = 'Restore selesai.';
    }
    endFirefoxBackupAction(true, message);
  } else {
    const lastLine = runtime.firefoxBackupOutput[runtime.firefoxBackupOutput.length - 1];
    endFirefoxBackupAction(
      false,
      `Restore Firefox gagal (kode keluar ${code})${lastLine ? `: ${lastLine}` : '.'}`,
    );
  }
  return getKasmvncState();
}

export function startSyncRepo(): KasmvncState {
  assertFirefoxBackupIdle();
  beginFirefoxBackupAction('sync');
  pushLog('system', 'Sync repo dimulai (fetch upstream -> reset --hard -> clean -fd; butuh git checkout + upstream)...');
  emitState();
  void (async () => {
    const code = await runHostScript('sync-repo.sh', [], { FREEROOT_DIR }, 'sync-repo', 300_000);
    if (code === 0) {
      endFirefoxBackupAction(true, 'Sync repo selesai (bila bukan git checkout / tanpa upstream, script melewati dengan aman).');
    } else {
      endFirefoxBackupAction(false, `Sync repo gagal (kode keluar ${code}).`);
    }
  })();
  return getKasmvncState();
}

function emitState(): void {
  const snapshot = getKasmvncState();
  for (const fn of listeners) {
    try {
      fn('kasmvnc:state', snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

function pushLog(stream: KasmvncLog['stream'], raw: string): void {
  const cleaned = stripAnsi(raw).replace(/\r/g, '\n');
  for (const piece of cleaned.split('\n')) {
    let line = piece.trim();
    if (!line) continue;
    if (runtime.kasmPass && line.includes(runtime.kasmPass)) {
      line = line.split(runtime.kasmPass).join('***');
    }
    if (line.length > 420) line = `${line.slice(0, 420)}...`;
    runtime.logs.push({ ts: Date.now(), stream, line });

    // Track 1/8 .. 8/8 phases from script log headers
    const stepMatch = line.match(/===\s*(\d)\/8\b/);
    if (stepMatch) {
      const s = Number.parseInt(stepMatch[1], 10);
      runtime.step = s;
      switch (s) {
        case 1:
          runtime.phase = 'preparing';
          runtime.progress = 8;
          break;
        case 2:
          runtime.phase = 'installing-kasmvnc';
          runtime.progress = 20;
          break;
        case 3:
          runtime.phase = 'configuring';
          runtime.progress = 36;
          break;
        case 4:
          runtime.phase = 'configuring';
          runtime.progress = 48;
          break;
        case 5:
          runtime.phase = 'configuring';
          runtime.progress = 58;
          break;
        case 6:
          runtime.phase = 'installing-firefox';
          runtime.progress = 72;
          break;
        case 7:
          runtime.phase = 'starting-vnc';
          runtime.progress = 86;
          break;
        case 8:
          runtime.phase = 'starting-tunnel';
          runtime.progress = 94;
          break;
        default:
          break;
      }
    }

    const urlMatch = line.match(/https:\/\/[a-zA-Z0-9._-]+opentunnel\.xyz[^\s]*/);
    if (urlMatch) {
      runtime.publicUrl = urlMatch[0];
    }

    const ffMatch = line.match(/Firefox:\s*(Mozilla Firefox[^\r\n]+)/i);
    if (ffMatch) {
      runtime.firefoxVersion = ffMatch[1].trim();
    }
  }
  if (runtime.logs.length > MAX_LOGS) {
    runtime.logs.splice(0, runtime.logs.length - MAX_LOGS);
  }
}

export function buildInstallScript(): string {
  return `#!/usr/bin/env bash
# ============================================================================
# install-kasmvnc-firefox.sh
#
# Instalasi dari nol (Ubuntu 22.04/Jammy, amd64/arm64):
#   1. KasmVNC (vncserver web-based, port 8444)
#   2. Firefox ESR langsung di atas Xvnc (build resmi Mozilla di
#      /opt, BUKAN Snap; hemat RAM) — TANPA XFCE/desktop environment:
#      xstartup langsung menjalankan Firefox via dbus-run-session.
#   3. OpenTunnel (URL publik HTTPS -> 127.0.0.1:8444)
# ============================================================================

set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

KASM_USER="\${KASM_USER:-kasm}"
KASM_PASS="\${KASM_PASS:-}"
OT_ROUTE="\${OPENTUNNEL_ROUTE_NAME:-kasmvnc}"
DISPLAY_NUM=1
KASM_PORT=${KASMVNC_PORT}
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

if [ -z "$KASM_PASS" ]; then
  if command -v openssl >/dev/null 2>&1; then
    KASM_PASS="$(openssl rand -base64 12 | tr -dc 'A-Za-z0-9' | head -c 14)"
  else
    KASM_PASS="$(tr -dc 'A-Za-z0-9' </dev/urandom | head -c 14 || true)"
  fi
  GENERATED_PASS=1
else
  GENERATED_PASS=0
fi

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then SUDO="sudo"; else
    echo "ERROR: script ini butuh root atau sudo." >&2; exit 1
  fi
fi
RUN_USER="\${SUDO_USER:-$USER}"

log(){ echo; echo "=== $* ==="; }

# ---------------------------------------------------------------------------
log "1/8 Persiapan sistem"
grep -qE '^[0-9.]+[[:space:]]+localhost' /etc/hosts || \\
  echo "127.0.0.1 localhost" | $SUDO tee -a /etc/hosts >/dev/null

$SUDO apt-get update -qq
$SUDO apt-get install -y -qq \\
  curl wget ca-certificates ssl-cert bzip2 xz-utils libasound2 procps \\
  dbus libgtk-3-0 libdbus-glib-1-2 libxt6 libxkbcommon0 libdrm2 libgbm1 >/dev/null
echo "Prasyarat terpasang (termasuk deps GTK/dbus Firefox, tanpa XFCE)."

# ---------------------------------------------------------------------------
log "2/8 Download & instal KasmVNC (release terbaru dari GitHub)"

CODENAME="$(. /etc/os-release; echo "\${VERSION_CODENAME:-jammy}")"
case "$(uname -m)" in
  x86_64|amd64)  ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "ERROR: arsitektur tidak didukung: $(uname -m)" >&2; exit 1 ;;
esac

if [ -n "\${KASM_DEB_URL:-}" ]; then
  DEB_URL="$KASM_DEB_URL"
else
  TAG="$(curl -fsSL https://api.github.com/repos/kasmtech/KasmVNC/releases/latest 2>/dev/null \\
        | grep -o '"tag_name": *"[^"]*"' | head -n1 | cut -d'"' -f4 || true)"
  VER="\${TAG#v}"; [ -n "$VER" ] || VER="1.5.2"
  DEB_URL="https://github.com/kasmtech/KasmVNC/releases/download/v\${VER}/kasmvncserver_ubuntu_\${CODENAME}_\${VER}_\${ARCH}.deb"
fi
echo "Mengunduh: $DEB_URL"
wget -q -O "$WORKDIR/kasmvncserver.deb" "$DEB_URL"
$SUDO apt-get install -y -qq "$WORKDIR/kasmvncserver.deb" >/dev/null
dpkg -l kasmvncserver | tail -n1

$SUDO usermod -a -G ssl-cert "$RUN_USER" 2>/dev/null || true

# ---------------------------------------------------------------------------
log "3/8 Siapkan sesi Firefox langsung (tanpa XFCE)"
mkdir -p "$HOME/.vnc"
# xstartup: langsung Firefox di atas Xvnc KasmVNC — tidak ada
# window manager/desktop environment sama sekali. Selalu ditulis
# ulang agar instalasi lama bertema XFCE ikut terganti ke mode ini
# saat installer dijalankan lagi.
printf '#!/bin/sh\\nset -x\\nexec dbus-run-session firefox\\n' > "$HOME/.vnc/xstartup"
chmod +x "$HOME/.vnc/xstartup"
touch "$HOME/.vnc/.de-was-selected"
echo "xstartup:"; cat "$HOME/.vnc/xstartup"

# ---------------------------------------------------------------------------
log "4/8 Buat user KasmVNC: $KASM_USER"
touch "$HOME/.kasmpasswd"; chmod 600 "$HOME/.kasmpasswd"
if grep -q "^\${KASM_USER}:" "$HOME/.kasmpasswd"; then
  kasmvncpasswd -d -u "$KASM_USER" -o "$HOME/.kasmpasswd" >/dev/null 2>&1 || true
fi
printf '%s\\n%s\\n' "$KASM_PASS" "$KASM_PASS" | kasmvncpasswd -u "$KASM_USER" -w -o "$HOME/.kasmpasswd"
echo "User '$KASM_USER' dikonfigurasi (write+owner)."

# ---------------------------------------------------------------------------
log "5/8 Konfigurasi KasmVNC (~/.vnc/kasmvnc.yaml)"
PUBIP="\${PUBLIC_IP:-}"
if [ -z "$PUBIP" ]; then
  PUBIP="$(curl -fsSL --max-time 6 https://api.ipify.org 2>/dev/null \\
        || curl -fsSL --max-time 6 https://ifconfig.me 2>/dev/null || echo 127.0.0.1)"
fi
[[ "$PUBIP" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || PUBIP="127.0.0.1"
echo "public_ip (UDP): $PUBIP"

cat > "$HOME/.vnc/kasmvnc.yaml" <<YAML
logging:
  log_writer_name: all
  log_dest: logfile
  level: 30

network:
  protocol: http
  interface: 0.0.0.0
  websocket_port: \${KASM_PORT}
  ssl:
    require_ssl: false
  udp:
    public_ip: \${PUBIP}
YAML

# ---------------------------------------------------------------------------
log "6/8 Instal Firefox ESR (build resmi Mozilla, bukan Snap; hemat RAM)"
FF_EXISTING="$(/opt/firefox/firefox-bin --version 2>/dev/null | head -n1 || true)"
if [ -x /opt/firefox/firefox-bin ] && echo "$FF_EXISTING" | grep -qi esr; then
  echo "Firefox ESR sudah ada di /opt/firefox: $FF_EXISTING"
else
  if [ -x /opt/firefox/firefox-bin ]; then
    echo "Firefox non-ESR terpasang ($FF_EXISTING), diganti ke ESR..."
    $SUDO rm -rf /opt/firefox
  fi
  case "$(uname -m)" in
    x86_64|amd64) FF_OS="linux64" ;;
    aarch64|arm64) FF_OS="linux64-aarch64" ;;
    *) FF_OS="linux64" ;;
  esac
  wget -q "https://download.mozilla.org/?product=firefox-esr-latest-ssl&os=\${FF_OS}&lang=en-US" \\
    -O "$WORKDIR/firefox.tar"
  MAGIC="$(head -c 6 "$WORKDIR/firefox.tar" | od -An -tx1 | tr -d ' \\n')"
  case "$MAGIC" in
    fd377a585a00) $SUDO tar -xJf "$WORKDIR/firefox.tar" -C /opt ;;
    425a68*)      $SUDO tar -xjf "$WORKDIR/firefox.tar" -C /opt ;;
    *)            $SUDO tar -xf  "$WORKDIR/firefox.tar" -C /opt ;;
  esac
fi

# Wrapper: jalankan Firefox tanpa Snap, matikan user-ns sandbox di container.
$SUDO rm -f /usr/local/bin/firefox
printf '#!/bin/sh\\nexport MOZ_DISABLE_USERNS_SANDBOX=1\\nexec /opt/firefox/firefox "$@"\\n' \\
  | $SUDO tee /usr/local/bin/firefox >/dev/null
$SUDO chmod +x /usr/local/bin/firefox

# Enterprise policy: matikan telemetry, pengiriman data, dan cek default browser
# agar tak berbicara ke luar dan tak memicu profil default (hemat RAM/jaringan).
$SUDO mkdir -p /opt/firefox/distribution
cat > "$WORKDIR/policies.json" <<'POLICIES'
{
  "policies": {
    "DisableTelemetry": true,
    "DisableFirefoxStudies": true,
    "DisableFirefoxAccounts": false,
    "DisablePocket": true,
    "DisableAppUpdate": true,
    "DisableDeveloperCommands": true,
    "NoDefaultBookmarks": true,
    "NoDefaultBrowserAgent": true,
    "NoDefaultBrowserSearchEngines": true,
    "DisplayBookmarksBar": false,
    "Homepage": { "URL": "about:blank" },
    "SearchEngines": { "Remove": ["Google", "Bing", "DuckDuckGo", "Amazon.com", "eBay", "Twitter", "Wikipedia (en)"] },
    "ExtensionSettings": {},
    "ExtensionUpdate": false
  }
}
POLICIES
$SUDO install -m 644 "$WORKDIR/policies.json" /opt/firefox/distribution/policies.json

# Default preferences global (dibaca semua profil): batasi proses konten,
# kurangi cache memori, matikan pemutaran otomatis, unload tab saat RAM rendah,
# dan matikan crash reporter / health report.
$SUDO mkdir -p /opt/firefox/defaults/pref
cat > "$WORKDIR/firefox-light.js" <<'PREFS'
// --- Firefox hemat RAM (applied to every profile) ---
pref("dom.ipc.processCount", 1);
pref("dom.ipc.processCount.bluetooth", 0);
pref("browser.cache.memory.capacity", 32768);
pref("browser.cache.memory.enable", true);
pref("browser.sessionstore.interval", 600000);
pref("browser.sessionstore.max_tabs_undo", 0);
pref("browser.tabs.unloadOnLowMemory", true);
pref("browser.tabs.unloadOnLowMemoryThreshold", 128);
pref("browser.sessionstore.resume_from_crash", false);
pref("datareporting.healthreport.uploadEnabled", false);
pref("datareporting.policy.dataSubmissionEnabled", false);
pref("toolkit.telemetry.enabled", false);
pref("toolkit.telemetry.unified", false);
pref("toolkit.telemetry.server", "");
pref("browser.pingcentre.telemetry", false);
pref("browser.newtabpage.activity-stream.telemetry", false);
pref("browser.newtabpage.activity-stream.telemetry.endpoint", "");
pref("browser.newtabpage.activity-stream.telemetry.url", "");
pref("browser.send_pings.require_same_host", true);
pref("media.autoplay.default", 0x5);
pref("media.autoplay.block-event.enabled", true);
pref("media.autoplay.block-webaudio", true);
pref("media.autoplay.allow-ui-activation", false);
PREFS
$SUDO install -m 644 "$WORKDIR/firefox-light.js" /opt/firefox/defaults/pref/firefox-light.js

cat > "$WORKDIR/firefox.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Version=1.0
Name=Firefox Web Browser (ESR)
GenericName=Web Browser
Comment=Browse the web
Exec=firefox %u
Icon=/opt/firefox/browser/chrome/icons/default/default128.png
Terminal=false
Categories=Network;WebBrowser;
MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;
StartupNotify=true
DESKTOP
$SUDO install -m 644 "$WORKDIR/firefox.desktop" /usr/share/applications/firefox.desktop
echo "Firefox: $(timeout 10 firefox --version 2>/dev/null || /opt/firefox/firefox-bin --version 2>/dev/null || echo terpasang)"

# ---------------------------------------------------------------------------
log "7/8 Jalankan KasmVNC di display :\${DISPLAY_NUM}"
vncserver -kill ":\${DISPLAY_NUM}" >/dev/null 2>&1 || true
for _ in $(seq 1 10); do
  pgrep -f "[X]vnc :\${DISPLAY_NUM}" >/dev/null || break
  sleep 1
done
if pgrep -f "[X]vnc :\${DISPLAY_NUM}" >/dev/null; then
  for pid in $(pgrep -f "[X]vnc :\${DISPLAY_NUM}"); do kill "$pid" 2>/dev/null || true; done
  sleep 2
fi
rm -f "/tmp/.X\${DISPLAY_NUM}-lock" "/tmp/.X11-unix/X\${DISPLAY_NUM}"
vncserver ":\${DISPLAY_NUM}" -geometry 768x1024
sleep 2
vncserver -list || true

HTTP_CODE="000"
for _ in $(seq 1 12); do
  HTTP_CODE="$(curl -s -u "\${KASM_USER}:\${KASM_PASS}" -o /dev/null -w '%{http_code}' \\
    --max-time 5 "http://127.0.0.1:\${KASM_PORT}/" 2>/dev/null || true)"
  [ -n "$HTTP_CODE" ] || HTTP_CODE="000"
  [ "$HTTP_CODE" = "200" ] && break
  sleep 1
done
echo "Cek lokal http://127.0.0.1:\${KASM_PORT}/ -> HTTP $HTTP_CODE"

# ---------------------------------------------------------------------------
log "8/8 Tunnel publik OpenTunnel -> 127.0.0.1:\${KASM_PORT}"
PUBLIC_URL=""
if [ "\${SKIP_TUNNEL:-}" = "1" ]; then
  echo "SKIP_TUNNEL=1, tunnel dilewati."
else
  if ! command -v opentunnel >/dev/null 2>&1; then
    curl -fsSL https://opentunnel.xyz/install | sh
  fi
  export PATH="$HOME/.local/bin:$PATH"
  OT_OUTPUT="$(opentunnel route add "$KASM_PORT" --name "$OT_ROUTE" 2>&1 || true)"
  echo "$OT_OUTPUT"
  PUBLIC_URL="$(printf '%s' "$OT_OUTPUT" | grep -oE 'https://[^[:space:]]+opentunnel\\.xyz' | head -n1 || true)"
  opentunnel status || true
fi

# Bersihkan cache .deb apt agar rootfs tidak tumbuh permanen.
$SUDO apt-get clean >/dev/null 2>&1 || true

# ---------------------------------------------------------------------------
log "SELESAI"
echo "URL publik      : \${PUBLIC_URL:-((tunnel dilewati, akses lokal: http://127.0.0.1:\${KASM_PORT}))}"
echo "URL lokal       : http://127.0.0.1:\${KASM_PORT} (display :\${DISPLAY_NUM})"
echo "Login KasmVNC   : user=$KASM_USER"
if [ "$GENERATED_PASS" = "1" ]; then
  echo "Password acak   : $KASM_PASS"
fi
echo "Desktop         : Firefox langsung di atas KasmVNC (tanpa XFCE)"
`;
}

export function writeInstallScriptToVm(): string {
  if (!isVmInstalled()) {
    throw new Error('VM Ubuntu 22.04 belum terpasang.');
  }
  const { scriptBin, scriptRoot } = getPaths();
  const content = buildInstallScript();
  fs.mkdirSync(path.dirname(scriptBin), { recursive: true });
  fs.mkdirSync(path.dirname(scriptRoot), { recursive: true });
  fs.writeFileSync(scriptBin, content, 'utf8');
  fs.chmodSync(scriptBin, 0o755);
  fs.writeFileSync(scriptRoot, content, 'utf8');
  fs.chmodSync(scriptRoot, 0o755);
  return '/usr/local/bin/install-kasmvnc-firefox.sh';
}

function getAuthHeader(): string | null {
  if (!runtime.kasmPass) return null;
  const user = runtime.kasmUser || 'kasm';
  return `Basic ${Buffer.from(`${user}:${runtime.kasmPass}`, 'utf8').toString('base64')}`;
}

export function probeKasmvncPort(): Promise<{ reachable: boolean; statusCode: number }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {};
    const auth = getAuthHeader();
    if (auth) headers.Authorization = auth;

    const req = http.request(
      {
        hostname: KASMVNC_HOST,
        port: KASMVNC_PORT,
        path: '/',
        method: 'GET',
        headers,
        timeout: 1200,
      },
      (res) => {
        res.resume();
        const code = res.statusCode || 0;
        resolve({ reachable: code === 200 || code === 401 || code === 302, statusCode: code });
      },
    );
    req.on('error', () => resolve({ reachable: false, statusCode: 0 }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false, statusCode: 0 });
    });
    req.end();
  });
}

export async function refreshKasmvncRuntimeStatus(): Promise<KasmvncState> {
  if (runtime.installing) {
    return getKasmvncState();
  }
  if (!isKasmvncInstalled()) {
    runtime.serverStatus = 'stopped';
    return getKasmvncState();
  }
  const probe = await probeKasmvncPort();
  if (probe.reachable) {
    runtime.serverStatus = 'running';
  } else if (runtime.serverStatus === 'running') {
    runtime.serverStatus = 'stopped';
  }
  return getKasmvncState();
}

function sanitizeSafeIdentifier(raw: string | undefined, fallback: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return fallback;
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(trimmed)) {
    throw new Error('Username dan nama route hanya boleh huruf, angka, "_" atau "-" (1-32 karakter).');
  }
  return trimmed;
}

function sanitizePassword(raw: string | undefined): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return crypto.randomBytes(12).toString('base64url');
  }
  if (trimmed.length < 6 || trimmed.length > 64) {
    throw new Error('Password KasmVNC harus 6 sampai 64 karakter.');
  }
  if (!/^[A-Za-z0-9_.,!@#$%^&*+=:-]+$/.test(trimmed)) {
    throw new Error('Password mengandung karakter yang tidak didukung.');
  }
  return trimmed;
}

// Password KasmVNC sekarang INTERNAL server, bukan gerbang user:
// deployment ini public dijaga login gate aplikasi (APP_PASSWORD
// di server.ts). Password desktop digenerate sekali oleh server,
// disimpan 0600 di /root/.kasm-internal-password di dalam rootfs
// VM (hanya terbaca dari dalam VM/server), dan dimuat otomatis
// ke sesi proxy. User yang sudah login aplikasi tidak pernah
// diminta password KasmVNC terpisah. Jalur legacy (unlock/reset
// manual dari panel) tetap ada untuk VM lama yang kasmpasswd-nya
// dibuat sebelum password internal ini ada; password yang terbukti
// benar lewat probe langsung dipersist sebagai password internal.
function internalKasmPasswordPath(): string {
  return path.join(FREEROOT_DIR, 'root', '.kasm-internal-password');
}

function readInternalKasmPassword(): string | null {
  try {
    const value = fs.readFileSync(internalKasmPasswordPath(), 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

function persistInternalKasmPassword(pass: string): void {
  try {
    const file = internalKasmPasswordPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${pass}\n`, { mode: 0o600 });
  } catch {
    // ignore — password tetap berlaku untuk sesi ini
  }
}

function resolveInternalKasmPassword(explicit?: string | null, opts?: { persist?: boolean }): string {
  const persist = opts?.persist !== false;
  const manual = (explicit || '').trim();
  if (manual) {
    const clean = sanitizePassword(manual);
    if (persist) persistInternalKasmPassword(clean);
    return clean;
  }
  const existing = readInternalKasmPassword();
  if (existing) {
    try {
      return sanitizePassword(existing);
    } catch {
      // file internal korup — generate ulang di bawah
    }
  }
  const generated = crypto.randomBytes(16).toString('hex');
  if (persist) persistInternalKasmPassword(generated);
  return generated;
}

function runVmCommand(
  cmdString: string,
  extraEnv?: Record<string, string>,
  killOnExit = true,
  onChunk?: (stream: 'stdout' | 'stderr', text: string) => void,
): { proc: ChildProcessWithoutNullStreams; promise: Promise<number> } {
  const { command, env } = buildShellCommand({ killOnExit, extraEnv });
  const proc = spawn(command[0], command.slice(1), {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const promise = new Promise<number>((resolve, reject) => {
    proc.stdout.on('data', (d: Buffer) => {
      onChunk?.('stdout', d.toString('utf8'));
    });
    proc.stderr.on('data', (d: Buffer) => {
      onChunk?.('stderr', d.toString('utf8'));
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => resolve(code ?? 0));
  });

  proc.stdin.write(`${cmdString}\nexit\n`);
  return { proc, promise };
}

export async function startKasmvncInstall(opts: KasmvncInstallOptions = {}): Promise<KasmvncState> {
  if (!isVmInstalled()) {
    throw new Error('VM Ubuntu 22.04 belum terpasang. Pasang VM terlebih dahulu.');
  }
  if (runtime.installing) {
    throw new Error('Instalasi KasmVNC Desktop sedang berjalan.');
  }
  getArchPair();

  const kasmUser = sanitizeSafeIdentifier(opts.kasmUser, 'kasm');
  const routeName = sanitizeSafeIdentifier(opts.routeName, 'kasmvnc');
  // Jangan persist dulu: password baru ditulis terbukti di VM oleh
  // installer (langkah kasmvncpasswd). Persist dilakukan di jalur
  // sukses instalasi di bawah, supaya kegagalan di tengah tidak
  // membuat file internal berbeda dari kasmpasswd VM.
  const kasmPass = resolveInternalKasmPassword(opts.kasmPass, { persist: false });
  const skipTunnel = Boolean(opts.skipTunnel);

  const token = ++runtime.opToken;
  runtime.installing = true;
  runtime.aborted = false;
  runtime.phase = 'preparing';
  runtime.step = 1;
  runtime.progress = 4;
  runtime.serverStatus = 'starting';
  runtime.kasmUser = kasmUser;
  runtime.kasmPass = kasmPass;
  runtime.publicUrl = null;
  runtime.error = null;
  runtime.logs = [];
  pushLog('system', `Memulai instalasi KasmVNC + Firefox (user=${kasmUser}, port=${KASMVNC_PORT})...`);
  emitState();

  writeInstallScriptToVm();

  // Pass password cleanly via a 0600 temp file inside VM rootfs that is immediately sourced and deleted.
  const envVirtualPath = '/tmp/.freeroot-kasm-env';
  const envHostPath = path.join(FREEROOT_DIR, 'tmp', '.freeroot-kasm-env');
  fs.mkdirSync(path.dirname(envHostPath), { recursive: true });
  fs.writeFileSync(
    envHostPath,
    [
      `export KASM_USER='${kasmUser}'`,
      `export KASM_PASS='${kasmPass}'`,
      `export OPENTUNNEL_ROUTE_NAME='${routeName}'`,
      `export SKIP_TUNNEL='${skipTunnel ? '1' : '0'}'`,
    ].join('\n') + '\n',
    { mode: 0o600, encoding: 'utf8' },
  );

  void (async () => {
    try {
      const cmd = `. ${envVirtualPath} && rm -f ${envVirtualPath} && bash /usr/local/bin/install-kasmvnc-firefox.sh`;
      const { proc, promise } = runVmCommand(cmd, undefined, false, (stream, text) => {
        if (runtime.opToken !== token) return;
        pushLog(stream, text);
        emitState();
      });
      runtime.proc = proc;
      const exitCode = await promise;
      if (runtime.opToken !== token) return;

      runtime.proc = null;
      if (runtime.aborted) {
        runtime.installing = false;
        runtime.phase = 'error';
        runtime.serverStatus = 'stopped';
        runtime.error = 'Instalasi KasmVNC dibatalkan.';
        emitState();
        return;
      }

      if (exitCode !== 0 || !isKasmvncInstalled()) {
        runtime.installing = false;
        runtime.phase = 'error';
        runtime.serverStatus = 'error';
        runtime.error = `Instalasi selesai dengan kode keluar ${exitCode}.`;
        emitState();
        return;
      }

      const probe = await probeKasmvncPort();
      runtime.installing = false;
      runtime.phase = 'done';
      runtime.step = 8;
      runtime.progress = 100;
      runtime.serverStatus = probe.reachable ? 'running' : 'stopped';
      runtime.error = null;
      // Instalasi terbukti memasang password ini di VM — baru sekarang
      // aman menyimpannya sebagai password internal server.
      persistInternalKasmPassword(kasmPass);
      writeMeta({
        kasmUser,
        publicUrl: runtime.publicUrl,
        firefoxVersion: runtime.firefoxVersion,
        routeName,
      });
      pushLog('system', `KasmVNC Desktop siap (${probe.reachable ? `HTTP ${probe.statusCode}` : 'terpasang'}).`);
      emitState();
    } catch (err) {
      if (runtime.opToken !== token) return;
      runtime.proc = null;
      runtime.installing = false;
      runtime.phase = 'error';
      runtime.serverStatus = 'error';
      runtime.error = err instanceof Error ? err.message : String(err);
      pushLog('system', runtime.error);
      emitState();
    } finally {
      try {
        fs.rmSync(envHostPath, { force: true });
      } catch {
        // ignore
      }
    }
  })();

  return getKasmvncState();
}

export function cancelKasmvncInstall(): boolean {
  if (!runtime.installing || !runtime.proc) return false;
  runtime.aborted = true;
  try {
    runtime.proc.stdin.write('\x03\nexit\n');
  } catch {
    // ignore
  }
  try {
    runtime.proc.kill('SIGTERM');
  } catch {
    // ignore
  }
  return true;
}

export async function startKasmvncServer(opts: KasmvncInstallOptions = {}): Promise<KasmvncState> {
  if (!isKasmvncInstalled()) {
    throw new Error('KasmVNC + Firefox belum terpasang.');
  }
  if (runtime.installing) {
    throw new Error('Tunggu instalasi KasmVNC selesai terlebih dahulu.');
  }

  const meta = readMeta();
  const kasmUser = opts.kasmUser ? sanitizeSafeIdentifier(opts.kasmUser, 'kasm') : meta?.kasmUser || runtime.kasmUser || 'kasm';
  const routeName = opts.routeName ? sanitizeSafeIdentifier(opts.routeName, 'kasmvnc') : meta?.routeName || 'kasmvnc';
  if (opts.kasmPass && opts.kasmPass.trim()) {
    runtime.kasmPass = sanitizePassword(opts.kasmPass);
  } else if (!runtime.kasmPass) {
    // Tanpa ketikan manual: muat password internal yang disimpan
    // server. Aksesnya sudah dijaga login gate aplikasi.
    const internal = readInternalKasmPassword();
    if (internal) {
      try {
        runtime.kasmPass = sanitizePassword(internal);
      } catch {
        // file internal tidak valid — sesi dibuka tanpa proxy auth
      }
    }
  }
  runtime.kasmUser = kasmUser;

  const already = await probeKasmvncPort();
  if (already.reachable) {
    runtime.serverStatus = 'running';
    emitState();
    return getKasmvncState();
  }

  runtime.serverStatus = 'starting';
  runtime.error = null;
  pushLog('system', `Menjalankan vncserver :${KASMVNC_DISPLAY} (port ${KASMVNC_PORT})...`);
  emitState();

  const { opentunnelBin } = getPaths();
  const hasTunnel = !opts.skipTunnel && fs.existsSync(opentunnelBin);
  const startParts = [
    `vncserver -kill :${KASMVNC_DISPLAY} >/dev/null 2>&1 || true`,
    `rm -f /tmp/.X${KASMVNC_DISPLAY}-lock /tmp/.X11-unix/X${KASMVNC_DISPLAY}`,
    `vncserver :${KASMVNC_DISPLAY} -geometry 768x1024`,
    hasTunnel
      ? `export PATH="/root/.local/bin:$PATH" && (pgrep -f "[o]pentunnel.*serve" >/dev/null 2>&1 || /root/.local/bin/opentunnel route add ${KASMVNC_PORT} --name ${routeName} || /root/.local/bin/opentunnel up || true)`
      : 'true',
  ];

  const { promise } = runVmCommand(startParts.join(' && '), undefined, false, (stream, text) => {
    pushLog(stream, text);
    emitState();
  });
  await promise;

  for (let i = 0; i < 16; i++) {
    const probe = await probeKasmvncPort();
    if (probe.reachable) {
      runtime.serverStatus = 'running';
      runtime.error = null;
      writeMeta({
        kasmUser,
        publicUrl: runtime.publicUrl ?? meta?.publicUrl ?? null,
        firefoxVersion: runtime.firefoxVersion ?? meta?.firefoxVersion ?? null,
        routeName,
      });
      pushLog('system', `KasmVNC aktif di 127.0.0.1:${KASMVNC_PORT}.`);
      emitState();
      return getKasmvncState();
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  runtime.serverStatus = 'error';
  runtime.error = 'KasmVNC tidak merespons di port 8444. Cek ~/.vnc/*.log di shell.';
  pushLog('system', runtime.error);
  emitState();
  return getKasmvncState();
}

export async function stopKasmvncServer(): Promise<KasmvncState> {
  if (!isVmInstalled()) {
    runtime.serverStatus = 'stopped';
    emitState();
    return getKasmvncState();
  }

  try {
    const { promise } = runVmCommand(
      `vncserver -kill :${KASMVNC_DISPLAY} >/dev/null 2>&1 || true; opentunnel down >/dev/null 2>&1 || true`,
      undefined,
      true,
    );
    await promise;
  } catch {
    // ignore
  }

  try {
    await execFileAsync('pkill', ['-f', `[X]vnc :${KASMVNC_DISPLAY}`], { timeout: 2000 });
  } catch {
    // ignore
  }

  runtime.serverStatus = 'stopped';
  runtime.error = null;
  // Kosongkan password sesi di memory; start berikutnya memuatnya
  // lagi dari file internal server.
  runtime.kasmPass = null;
  pushLog('system', 'KasmVNC dihentikan.');
  emitState();

  // Automatic local Firefox profile backup after the desktop stops
  // (adapted from the kasmvnc bridge's shutdown backup; push is left to
  // the manual Backup button so Stop stays fast). Disable with
  // FIREFOX_BACKUP=0.
  if (process.env.FIREFOX_BACKUP !== '0' && !runtime.firefoxBackupBusy && isKasmvncInstalled()) {
    try {
      startFirefoxBackup({ push: false });
    } catch {
      // no live profile yet etc. — stopping must not fail because of this
    }
  }
  return getKasmvncState();
}

export async function setKasmvncProxyAuth(user: string, pass: string): Promise<KasmvncState> {
  const cleanUser = sanitizeSafeIdentifier(user, 'kasm');
  const manualPass = (pass || '').trim();
  const internalPass = manualPass ? null : readInternalKasmPassword();
  if (!manualPass && !internalPass) {
    throw new Error('Password KasmVNC belum tersimpan di server. Masukkan password lama, atau buat password baru dari panel.');
  }
  const cleanPass = sanitizePassword(manualPass || internalPass || '');
  const prevUser = runtime.kasmUser;
  const prevPass = runtime.kasmPass;
  runtime.kasmUser = cleanUser;
  runtime.kasmPass = cleanPass;

  const probe = await probeKasmvncPort();
  if (probe.reachable && probe.statusCode === 401) {
    runtime.kasmUser = prevUser;
    runtime.kasmPass = prevPass;
    throw new Error('Username atau password KasmVNC salah.');
  }
  if (probe.reachable) {
    // Terbukti benar melawan kasmpasswd VM: simpan sebagai password
    // internal agar sesi berikut tidak perlu prompt legacy lagi.
    persistInternalKasmPassword(cleanPass);
  }

  emitState();
  return getKasmvncState();
}

export async function resetKasmvncPassword(
  user?: string,
  pass?: string,
): Promise<{ kasmvnc: KasmvncState; kasmPass: string }> {
  if (!isKasmvncInstalled()) {
    throw new Error('KasmVNC + Firefox belum terpasang.');
  }
  if (runtime.installing) {
    throw new Error('Tunggu instalasi KasmVNC selesai terlebih dahulu.');
  }

  const meta = readMeta();
  const cleanUser = user
    ? sanitizeSafeIdentifier(user, 'kasm')
    : meta?.kasmUser || runtime.kasmUser || 'kasm';
  const cleanPass = sanitizePassword(pass);

  const pwVirtualPath = '/tmp/.freeroot-kasm-pw';
  const pwHostPath = path.join(FREEROOT_DIR, 'tmp', '.freeroot-kasm-pw');
  fs.mkdirSync(path.dirname(pwHostPath), { recursive: true });
  fs.writeFileSync(pwHostPath, `${cleanPass}\n${cleanPass}\n`, { mode: 0o600, encoding: 'utf8' });

  try {
    const cmd = [
      'touch /root/.kasmpasswd && chmod 600 /root/.kasmpasswd',
      `kasmvncpasswd -d -u '${cleanUser}' -o /root/.kasmpasswd >/dev/null 2>&1 || true`,
      `kasmvncpasswd -u '${cleanUser}' -w -o /root/.kasmpasswd < ${pwVirtualPath}`,
      `rm -f ${pwVirtualPath}`,
    ].join(' && ');
    const { promise } = runVmCommand(cmd, undefined, true);
    const code = await promise;
    if (code !== 0) {
      throw new Error(`Gagal memperbarui password KasmVNC (kode ${code}).`);
    }
  } finally {
    try {
      fs.rmSync(pwHostPath, { force: true });
    } catch {
      // ignore
    }
  }

  runtime.kasmUser = cleanUser;
  runtime.kasmPass = cleanPass;
  persistInternalKasmPassword(cleanPass);
  writeMeta({
    kasmUser: cleanUser,
    publicUrl: runtime.publicUrl ?? meta?.publicUrl ?? null,
    firefoxVersion: runtime.firefoxVersion ?? meta?.firefoxVersion ?? null,
    routeName: meta?.routeName || 'kasmvnc',
  });
  pushLog('system', `Password KasmVNC untuk user '${cleanUser}' diperbarui.`);
  const kasmvnc = await refreshKasmvncRuntimeStatus();
  emitState();
  return { kasmvnc, kasmPass: cleanPass };
}

export async function removeKasmvnc(): Promise<KasmvncState> {
  await stopKasmvncServer();
  const { scriptBin, scriptRoot } = getPaths();
  try {
    if (isVmInstalled()) {
      const { promise } = runVmCommand(
        'apt-get purge -y -qq kasmvncserver >/dev/null 2>&1 || true; rm -rf /opt/firefox /usr/local/bin/firefox /usr/share/applications/firefox.desktop /root/.vnc /root/.kasmpasswd /root/.local/bin/opentunnel',
        undefined,
        true,
      );
      await promise;
    }
  } catch {
    // ignore
  }
  try {
    fs.rmSync(scriptBin, { force: true });
    fs.rmSync(scriptRoot, { force: true });
  } catch {
    // ignore
  }
  runtime.phase = 'idle';
  runtime.step = 0;
  runtime.progress = 0;
  runtime.serverStatus = 'stopped';
  runtime.kasmPass = null;
  runtime.publicUrl = null;
  runtime.firefoxVersion = null;
  runtime.error = null;
  emitState();
  return getKasmvncState();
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
  'x-frame-options',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
]);

function normalizeUpstreamPath(rawUrl: string): string {
  if (!rawUrl || !rawUrl.startsWith('/')) return '/';
  return rawUrl;
}

export function proxyKasmvncHttp(req: Request, res: Response, isSameOriginFn: (req: http.IncomingMessage) => boolean): void {
  const method = (req.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !isSameOriginFn(req)) {
    res.status(403).json({ error: 'Origin mismatch.' });
    return;
  }

  if (runtime.serverStatus !== 'running') {
    if (req.headers.accept?.includes('text/html')) {
      res.status(503).type('html').send(
        '<!doctype html><html lang="id"><meta charset="utf-8"><body style="background:#090C10;color:#cbd5e1;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;max-width:420px;padding:24px"><h2 style="margin:0 0 8px;font-size:16px;color:#f8fafc">KasmVNC Desktop belum berjalan</h2><p style="margin:0;font-size:13px;color:#94a3b8">Klik Jalankan Desktop di toolbar tab Desktop atau sidebar VM.</p></div></body></html>',
      );
    } else {
      res.status(503).json({ error: 'KasmVNC server is not running.' });
    }
    return;
  }

  const upstreamPath = normalizeUpstreamPath(req.url);
  const isUiBundle = /^\/assets\/ui-[^?]+\.js(?:\?|$)/.test(upstreamPath);
  const headers: Record<string, string | string[]> = {};
  for (const [key, val] of Object.entries(req.headers)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST.has(lower)) continue;
    if (lower === 'authorization' && runtime.kasmPass) continue;
    if (isUiBundle && (lower === 'accept-encoding' || lower === 'if-none-match' || lower === 'if-modified-since')) continue;
    headers[lower] = val;
  }
  headers.host = `${KASMVNC_HOST}:${KASMVNC_PORT}`;
  const serverAuth = getAuthHeader();
  if (serverAuth) {
    headers.authorization = serverAuth;
  }

  const proxyReq = http.request(
    {
      hostname: KASMVNC_HOST,
      port: KASMVNC_PORT,
      path: upstreamPath,
      method,
      headers,
    },
    (proxyRes) => {
      const statusCode = proxyRes.statusCode || 502;
      for (const [key, val] of Object.entries(proxyRes.headers)) {
        if (val === undefined) continue;
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_RESPONSE.has(lower)) continue;
        if (lower === 'www-authenticate' && serverAuth) continue;
        if (isUiBundle && (lower === 'content-length' || lower === 'etag')) continue;
        if (lower === 'location' && typeof val === 'string' && val.startsWith('/')) {
          res.setHeader(key, `${KASMVNC_UI_MOUNT}${val}`);
          continue;
        }
        res.setHeader(key, val);
      }
      if (isUiBundle && statusCode === 200) {
        const chunks: Buffer[] = [];
        proxyRes.on('data', (c: Buffer) => chunks.push(c));
        proxyRes.on('end', () => {
          const mountNoSlash = KASMVNC_UI_MOUNT.replace(/^\/+/, '');
          const rewritten = Buffer.concat(chunks)
            .toString('utf8')
            .replace(/initSetting\("path","websockify"\)/g, `initSetting("path","${mountNoSlash}/websockify")`);
          const buf = Buffer.from(rewritten, 'utf8');
          res.setHeader('Content-Length', String(buf.length));
          res.status(statusCode).send(buf);
        });
        return;
      }
      res.status(statusCode);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({ error: `KasmVNC proxy error: ${err.message}` });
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

export function proxyKasmvncUpgrade(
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

  if (runtime.serverStatus !== 'running') {
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const rawUrl = req.url || `${KASMVNC_UI_MOUNT}/`;
  const upstreamPath = rawUrl.startsWith(KASMVNC_UI_MOUNT)
    ? rawUrl.slice(KASMVNC_UI_MOUNT.length) || '/'
    : rawUrl;
  const safeUpstreamPath = upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`;
  const serverAuth = getAuthHeader();

  const upstreamSocket = net.connect(KASMVNC_PORT, KASMVNC_HOST, () => {
    const lines: string[] = [`${req.method || 'GET'} ${safeUpstreamPath} HTTP/1.1`];
    const skip = new Set(['host', 'origin', 'sec-websocket-origin', 'cookie', 'referer']);
    if (serverAuth) skip.add('authorization');

    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      if (skip.has(key.toLowerCase())) continue;
      if (Array.isArray(val)) {
        for (const v of val) lines.push(`${key}: ${v}`);
      } else {
        lines.push(`${key}: ${val}`);
      }
    }
    lines.push(`Host: ${KASMVNC_HOST}:${KASMVNC_PORT}`);
    lines.push(`Origin: http://${KASMVNC_HOST}:${KASMVNC_PORT}`);
    if (serverAuth) {
      lines.push(`Authorization: ${serverAuth}`);
    }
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
