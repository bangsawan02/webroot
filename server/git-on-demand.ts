import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildShellCommand, FREEROOT_DIR, installState, isVmInstalled } from './freeroot.ts';

// ---------------------------------------------------------------------------
// On-demand Git + Python3 setup INSIDE the FreeRoot VM (terminal env).
// Adapted (subset) from bangsawan02/kasmvnc scripts/on-demand.sh:
// ensure the `git` and `python3` binaries exist in the environment the
// user/agent actually works in, create the git workspace dir
// (/root/git in-VM, ON_DEMAND_GIT_DIR to override), mark it
// safe.directory, and verify — installing missing tools via apt only.
// gh/ss/firefox + desktop parts of upstream on-demand.sh are NOT
// included here.
//
// Auto-install: autoProvisionVm() in server.ts runs this automatically
// (no button click) when the VM install finishes ('vm:ready') and
// when the applet server starts with an already installed VM, then
// continues to the KasmVNC+XFCE+Firefox install. Set
// VM_AUTO_INSTALL=0 to opt out entirely; the manual
// POST /api/vm/git/on-demand button stays as a retry path. apt calls
// retry while the dpkg lock is held (e.g. a concurrent KasmVNC apt
// install) instead of failing on the first attempt.
// ---------------------------------------------------------------------------

const MAX_LOGS = 120;

export interface GitOnDemandState {
  vmInstalled: boolean;
  gitInstalled: boolean;
  gitVersion: string | null;
  pythonInstalled: boolean;
  pythonVersion: string | null;
  aptUtilsInstalled: boolean;
  /** In-VM git workspace dir (default /root/git). */
  gitDir: string;
  gitDirReady: boolean;
  busy: boolean;
  error: string | null;
  lastResult: string | null;
  logs: GitOnDemandLog[];
}

export interface GitOnDemandLog {
  ts: number;
  line: string;
}

interface RuntimeState {
  busy: boolean;
  error: string | null;
  lastResult: string | null;
  gitVersion: string | null;
  pythonVersion: string | null;
  logs: GitOnDemandLog[];
  proc: ChildProcessWithoutNullStreams | null;
  aborted: boolean;
  opToken: number;
}

const runtime: RuntimeState = {
  busy: false,
  error: null,
  lastResult: null,
  gitVersion: null,
  pythonVersion: null,
  logs: [],
  proc: null,
  aborted: false,
  opToken: 0,
};

const listeners = new Set<(event: string, payload: unknown) => void>();

export function onGitOnDemandEvent(fn: (event: string, payload: unknown) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function gitDirVm(): string {
  const raw = (process.env.ON_DEMAND_GIT_DIR || '').trim();
  return raw.startsWith('/') && !raw.includes('\n') ? raw : '/root/git';
}

function gitBinHostPath(): string {
  return path.join(FREEROOT_DIR, 'usr', 'bin', 'git');
}

function gitDirHostPath(): string {
  return path.join(FREEROOT_DIR, gitDirVm());
}

function pythonBinHostPath(): string {
  return path.join(FREEROOT_DIR, 'usr', 'bin', 'python3');
}

function aptUtilsBinHostPath(): string {
  // apt-utils ships apt-ftparchive (absent from the plain apt package).
  return path.join(FREEROOT_DIR, 'usr', 'bin', 'apt-ftparchive');
}

export function getGitOnDemandState(): GitOnDemandState {
  const vmInstalled = isVmInstalled();
  let gitDirReady = false;
  try {
    gitDirReady = vmInstalled && fs.statSync(gitDirHostPath()).isDirectory();
  } catch {
    // not created yet
  }
  return {
    vmInstalled,
    gitInstalled: vmInstalled && fs.existsSync(gitBinHostPath()),
    gitVersion: runtime.gitVersion,
    pythonInstalled: vmInstalled && fs.existsSync(pythonBinHostPath()),
    pythonVersion: runtime.pythonVersion,
    aptUtilsInstalled: vmInstalled && fs.existsSync(aptUtilsBinHostPath()),
    gitDir: gitDirVm(),
    gitDirReady,
    busy: runtime.busy,
    error: runtime.error,
    lastResult: runtime.lastResult,
    logs: runtime.logs.slice(-40),
  };
}

function emitState(): void {
  const snapshot = getGitOnDemandState();
  for (const fn of listeners) {
    try {
      fn('git-on-demand:state', snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

function pushLog(raw: string): void {
  const cleaned = raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\r/g, '\n');
  for (const piece of cleaned.split('\n')) {
    const line = piece.trim();
    if (!line) continue;
    runtime.logs.push({ ts: Date.now(), line: line.length > 420 ? `${line.slice(0, 420)}...` : line });
    const versionMatch = line.match(/git version [^\s,]+/i);
    if (versionMatch) runtime.gitVersion = versionMatch[0];
    const pythonMatch = line.match(/Python [^\s,]+/i);
    if (pythonMatch) runtime.pythonVersion = pythonMatch[0];
  }
  if (runtime.logs.length > MAX_LOGS) {
    runtime.logs.splice(0, runtime.logs.length - MAX_LOGS);
  }
}

export function buildGitOnDemandScript(): string {
  return `#!/usr/bin/env bash
# ============================================================================
# on-demand-git.sh (di dalam VM FreeRoot, HOME=/root)
# Subset dari bangsawan02/kasmvnc scripts/on-demand.sh: pastikan
# apt-utils, git, dan python3 terpasang (apt-get update dulu, dengan
# retry saat dpkg lock dipegang proses apt lain), siapkan direktori
# kerja git, tandai safe.directory, lalu verifikasi ketiganya.
# Idempotent — aman dijalankan ulang; tanpa paket yang kurang, apt
# tidak dijalankan sama sekali.
# ============================================================================
set -u
export DEBIAN_FRONTEND=noninteractive

GIT_DIR="\${ON_DEMAND_GIT_DIR:-${gitDirVm()}}"

echo "[on-demand] menyiapkan direktori git: $GIT_DIR"
mkdir -p "$GIT_DIR" || { echo "[on-demand] ERROR: gagal membuat $GIT_DIR" >&2; exit 1; }
chmod 755 "$GIT_DIR" 2>/dev/null || true

apt_install_retry() {
  attempt=0
  while [ "$attempt" -lt 30 ]; do
    if apt-get update -qq && apt-get install -y --no-install-recommends "$@"; then
      return 0
    fi
    attempt=$((attempt + 1))
    echo "[on-demand] apt gagal (mungkin dpkg lock), percobaan $attempt/30, tunggu 10 detik..." >&2
    sleep 10
  done
  # Fallback terakhir tanpa update/recommends (perilaku lama).
  apt-get install -y "$@"
}

need=""
command -v git >/dev/null 2>&1 || need="\${need} git"
command -v python3 >/dev/null 2>&1 || need="\${need} python3"
dpkg -s apt-utils >/dev/null 2>&1 || need="\${need} apt-utils"

if [ -n "$need" ]; then
  echo "[on-demand] memasang via apt-get:$need"
  apt_install_retry $need
fi

missing=0
if command -v git >/dev/null 2>&1; then
  if ! git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$GIT_DIR"; then
    git config --global --add safe.directory "$GIT_DIR" 2>/dev/null || true
  fi
else
  echo "[on-demand] ERROR: git masih tidak ditemukan setelah instalasi" >&2
  missing=1
fi
command -v python3 >/dev/null 2>&1 || { echo "[on-demand] ERROR: python3 masih tidak ditemukan setelah instalasi" >&2; missing=1; }
dpkg -s apt-utils >/dev/null 2>&1 || { echo "[on-demand] ERROR: apt-utils masih tidak terpasang setelah instalasi" >&2; missing=1; }

if [ "$missing" -ne 0 ]; then
  exit 1
fi

echo "[on-demand] ok: git ($(command -v git)) — $(git --version)"
echo "[on-demand] ok: python3 ($(command -v python3)) — $(python3 --version)"
echo "[on-demand] ok: apt-utils terpasang, git dir siap: $GIT_DIR"
`;
}

export function writeGitOnDemandScriptToVm(): string {
  if (!isVmInstalled()) {
    throw new Error('VM Ubuntu 22.04 belum terpasang.');
  }
  const scriptHostPath = path.join(FREEROOT_DIR, 'usr', 'local', 'bin', 'on-demand-git.sh');
  fs.mkdirSync(path.dirname(scriptHostPath), { recursive: true });
  fs.writeFileSync(scriptHostPath, buildGitOnDemandScript(), 'utf8');
  fs.chmodSync(scriptHostPath, 0o755);
  return '/usr/local/bin/on-demand-git.sh';
}

function runVmCommand(
  cmdString: string,
  onChunk?: (text: string) => void,
): { proc: ChildProcessWithoutNullStreams; promise: Promise<number> } {
  const { command } = buildShellCommand({ killOnExit: false });
  const proc = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
  const promise = new Promise<number>((resolve, reject) => {
    proc.stdout.on('data', (d: Buffer) => onChunk?.(d.toString('utf8')));
    proc.stderr.on('data', (d: Buffer) => onChunk?.(d.toString('utf8')));
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => resolve(code ?? 0));
  });
  proc.stdin.write(`${cmdString}\nexit\n`);
  return { proc, promise };
}

export function startGitOnDemandInstall(): GitOnDemandState {
  if (!isVmInstalled()) {
    throw new Error('VM Ubuntu 22.04 belum terpasang. Pasang VM terlebih dahulu.');
  }
  if (installState.installing) {
    throw new Error('Instalasi VM sedang berjalan; tunggu selesai terlebih dahulu.');
  }
  if (runtime.busy) {
    throw new Error('On-demand apt-utils/git/python3 sedang berjalan.');
  }

  writeGitOnDemandScriptToVm();

  const token = ++runtime.opToken;
  runtime.busy = true;
  runtime.aborted = false;
  runtime.error = null;
  runtime.lastResult = null;
  runtime.logs = [];
  pushLog(`Memulai setup on-demand di VM: apt update + apt-utils, git, python3 (git dir=${gitDirVm()})...`);
  emitState();

  void (async () => {
    try {
      const { proc, promise } = runVmCommand('bash /usr/local/bin/on-demand-git.sh', (text) => {
        if (runtime.opToken !== token) return;
        pushLog(text);
        emitState();
      });
      runtime.proc = proc;
      const exitCode = await promise;
      if (runtime.opToken !== token) return;
      runtime.proc = null;
      runtime.busy = false;

      if (runtime.aborted) {
        runtime.error = 'Setup on-demand dibatalkan.';
        emitState();
        return;
      }
      if (
        exitCode !== 0 ||
        !fs.existsSync(gitBinHostPath()) ||
        !fs.existsSync(pythonBinHostPath()) ||
        !fs.existsSync(aptUtilsBinHostPath())
      ) {
        runtime.error = `Setup on-demand gagal (kode keluar ${exitCode}).`;
        pushLog(runtime.error);
        emitState();
        return;
      }
      runtime.lastResult = `Git + Python3 siap di VM (${runtime.gitVersion || 'git terpasang'}, ${runtime.pythonVersion || 'python3 terpasang'}, apt-utils terpasang, direktori ${gitDirVm()} + safe.directory disiapkan).`;
      pushLog(runtime.lastResult);
      emitState();
    } catch (err) {
      if (runtime.opToken !== token) return;
      runtime.proc = null;
      runtime.busy = false;
      runtime.error = err instanceof Error ? err.message : String(err);
      pushLog(runtime.error);
      emitState();
    }
  })();

  return getGitOnDemandState();
}

export function cancelGitOnDemandInstall(): boolean {
  if (!runtime.busy || !runtime.proc) return false;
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
