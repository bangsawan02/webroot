import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildShellCommand, FREEROOT_DIR, installState, isVmInstalled } from './freeroot.ts';

// ---------------------------------------------------------------------------
// On-demand Git setup INSIDE the FreeRoot VM (terminal environment).
// Adapted (git-only subset) from bangsawan02/kasmvnc
// scripts/on-demand.sh: ensure the `git` binary exists in the environment
// the user/agent actually works in, create the git workspace dir
// (/root/git in-VM, ON_DEMAND_GIT_DIR to override), mark it
// safe.directory, and verify — installing git via apt only when missing.
// The gh/python3/ss/firefox + desktop parts of upstream on-demand.sh are
// intentionally NOT included here (git saja).
// ---------------------------------------------------------------------------

const MAX_LOGS = 120;

export interface GitOnDemandState {
  vmInstalled: boolean;
  gitInstalled: boolean;
  gitVersion: string | null;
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
    const versionMatch = line.match(/git version [^\s]+/i);
    if (versionMatch) runtime.gitVersion = versionMatch[0];
  }
  if (runtime.logs.length > MAX_LOGS) {
    runtime.logs.splice(0, runtime.logs.length - MAX_LOGS);
  }
}

export function buildGitOnDemandScript(): string {
  return `#!/usr/bin/env bash
# ============================================================================
# on-demand-git.sh (di dalam VM FreeRoot, HOME=/root)
# Varian git-only dari bangsawan02/kasmvnc scripts/on-demand.sh:
# pastikan git terpasang, siapkan direktori kerja git, tandai
# safe.directory, lalu verifikasi. Idempotent — aman dijalankan ulang.
# ============================================================================
set -u
export DEBIAN_FRONTEND=noninteractive

GIT_DIR="\${ON_DEMAND_GIT_DIR:-${gitDirVm()}}"

echo "[on-demand-git] menyiapkan direktori git: $GIT_DIR"
mkdir -p "$GIT_DIR" || { echo "[on-demand-git] ERROR: gagal membuat $GIT_DIR" >&2; exit 1; }
chmod 755 "$GIT_DIR" 2>/dev/null || true

if ! command -v git >/dev/null 2>&1; then
  echo "[on-demand-git] git belum terpasang, memasang via apt-get..."
  apt-get update -qq || true
  apt-get install -y --no-install-recommends git || apt-get install -y git
fi

if command -v git >/dev/null 2>&1; then
  if ! git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$GIT_DIR"; then
    git config --global --add safe.directory "$GIT_DIR" 2>/dev/null || true
  fi
  echo "[on-demand-git] ok: git ($(command -v git)) — $(git --version)"
else
  echo "[on-demand-git] ERROR: git masih tidak ditemukan setelah instalasi" >&2
  exit 1
fi

echo "[on-demand-git] ok: git dir siap: $GIT_DIR"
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
    throw new Error('Instalasi git on-demand sedang berjalan.');
  }

  writeGitOnDemandScriptToVm();

  const token = ++runtime.opToken;
  runtime.busy = true;
  runtime.aborted = false;
  runtime.error = null;
  runtime.lastResult = null;
  runtime.logs = [];
  pushLog(`Memulai setup git on-demand di VM (git dir=${gitDirVm()})...`);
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
        runtime.error = 'Setup git on-demand dibatalkan.';
        emitState();
        return;
      }
      if (exitCode !== 0 || !fs.existsSync(gitBinHostPath())) {
        runtime.error = `Setup git on-demand gagal (kode keluar ${exitCode}).`;
        pushLog(runtime.error);
        emitState();
        return;
      }
      runtime.lastResult = `Git siap di VM (${runtime.gitVersion || 'terpasang'}, direktori ${gitDirVm()} + safe.directory disiapkan).`;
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
