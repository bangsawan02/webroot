import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FREEROOT_DIR, isVmInstalled } from './freeroot.ts';

// ---------------------------------------------------------------------------
// OpenCode session DB backup / restore (scripts/backup-db.sh +
// scripts/restore-db.sh, adapted from bangsawan02/kasmvnc). The live
// DB lives inside the FreeRoot VM rootfs
// ($FREEROOT_DIR/root/.local/share/opencode/opencode.db, HOME=/root
// in-VM) while `opencode serve` runs in WAL mode; the scripts do
// SQLite online backups (never raw copies) into opencode.db.bak at
// the project root and commit+push it (repo must stay private — it
// contains every chat session). The applet server runs the backup
// automatically on an interval and when the serve stops (see
// server.ts / opencode-server.ts); restore is manual via API after
// stopping the serve, and automatic at prestart + vm:ready.
// ---------------------------------------------------------------------------

const HOST_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveArchivePath(): string {
  const envPath = (process.env.OPENCODE_LOKAL_DB_BAK || process.env.OPENCODE_DB_BACKUP_FILE || '').trim();
  if (envPath) {
    return path.isAbsolute(envPath) ? envPath : path.join(HOST_ROOT_DIR, envPath);
  }
  return path.join(HOST_ROOT_DIR, 'opencode.db.bak');
}

export const OPENCODE_DB_BACKUP_FILE = resolveArchivePath();

export type OpencodeDbAction = 'backup' | 'restore';

export interface OpencodeDbBackupState {
  archiveExists: boolean;
  archiveBytes: number;
  archiveUpdatedAt: string | null;
  liveDbPath: string;
  busy: boolean;
  action: OpencodeDbAction | null;
  lastResult: string | null;
  lastBackupAt: string | null;
  error: string | null;
  output: string[];
}

interface RuntimeState {
  busy: boolean;
  action: OpencodeDbAction | null;
  lastResult: string | null;
  lastBackupAt: string | null;
  error: string | null;
  output: string[];
}

const runtime: RuntimeState = {
  busy: false,
  action: null,
  lastResult: null,
  lastBackupAt: null,
  error: null,
  output: [],
};

const listeners = new Set<(event: string, payload: unknown) => void>();

export function onOpencodeDbEvent(fn: (event: string, payload: unknown) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emitState(): void {
  const snapshot = getOpencodeDbState();
  for (const fn of listeners) {
    try {
      fn('opencode-db:state', snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

function liveDbHostPath(): string {
  const envDir = (process.env.OPENCODE_LOKAL_DB || '').trim();
  if (envDir) return envDir;
  return path.join(FREEROOT_DIR, 'root', '.local', 'share', 'opencode', 'opencode.db');
}

function liveDbDisplayPath(): string {
  const hostPath = liveDbHostPath();
  if (hostPath === FREEROOT_DIR || hostPath.startsWith(`${FREEROOT_DIR}${path.sep}`)) {
    return `/${path.relative(FREEROOT_DIR, hostPath).split(path.sep).join('/')}`;
  }
  return hostPath;
}

export function getOpencodeDbState(): OpencodeDbBackupState {
  let archiveExists = false;
  let archiveBytes = 0;
  let archiveUpdatedAt: string | null = null;
  try {
    const stat = fs.statSync(OPENCODE_DB_BACKUP_FILE);
    archiveExists = stat.size > 0;
    archiveBytes = stat.size;
    archiveUpdatedAt = stat.mtime.toISOString();
  } catch {
    // no archive yet
  }
  return {
    archiveExists,
    archiveBytes,
    archiveUpdatedAt,
    liveDbPath: liveDbDisplayPath(),
    busy: runtime.busy,
    action: runtime.action,
    lastResult: runtime.lastResult,
    lastBackupAt: runtime.lastBackupAt,
    error: runtime.error,
    output: runtime.output.slice(-8),
  };
}

function assertIdle(): void {
  if (runtime.busy) {
    throw new Error('Backup/restore DB OpenCode sebelumnya masih berjalan.');
  }
}

function runHostScript(scriptName: string, args: string[], label: string, timeoutMs: number): Promise<number> {
  const scriptPath = path.join(HOST_ROOT_DIR, 'scripts', scriptName);
  runtime.output = [];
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
        env: { ...process.env, FREEROOT_DIR },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      console.error(`[opencode-db] gagal menjalankan ${scriptName}:`, err);
      finish(1);
      return;
    }
    const timer = setTimeout(() => {
      console.error(`[opencode-db] ${label} timeout setelah ${Math.round(timeoutMs / 1000)} detik, proses dihentikan.`);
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
        runtime.output.push(trimmed);
        if (runtime.output.length > 40) {
          runtime.output.splice(0, runtime.output.length - 40);
        }
        console.log(`[opencode-db] ${trimmed}`);
      }
      emitState();
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('error', (err) => {
      clearTimeout(timer);
      console.error(`[opencode-db] ${err.message}`);
      finish(1);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      finish(code ?? 0);
    });
  });
}

function beginAction(action: OpencodeDbAction): void {
  runtime.busy = true;
  runtime.action = action;
  runtime.error = null;
  runtime.lastResult = null;
  runtime.output = [];
  emitState();
}

function endAction(ok: boolean, result: string): void {
  runtime.busy = false;
  runtime.action = null;
  if (ok) {
    runtime.lastResult = result;
    runtime.error = null;
  } else {
    runtime.error = result;
    runtime.lastResult = null;
  }
  emitState();
}

export function startOpencodeDbBackup(opts?: { push?: boolean }): OpencodeDbBackupState {
  assertIdle();
  if (!isVmInstalled()) {
    throw new Error('VM Ubuntu 22.04 belum terpasang. Jalankan OpenCode di VM sekali, lalu coba lagi.');
  }
  const push = opts?.push !== false;
  beginAction('backup');
  console.log(`[opencode-db] Backup DB OpenCode dimulai (${push ? 'backup + commit + push' : 'backup lokal saja'})...`);
  void (async () => {
    const code = await runHostScript('backup-db.sh', push ? [] : ['--backup-only'], 'backup-db', 600_000);
    if (code === 0) {
      runtime.lastBackupAt = new Date().toISOString();
      endAction(
        true,
        push
          ? 'Backup DB OpenCode selesai (arsip diperbarui, di-commit & dipush; bila repo bukan git checkout, arsip hanya tersimpan lokal).'
          : 'Backup DB OpenCode lokal selesai (tanpa commit/push).',
      );
    } else {
      endAction(false, `Backup DB OpenCode gagal (kode keluar ${code}). Lihat output terakhir di panel OpenCode.`);
    }
  })();
  return getOpencodeDbState();
}

export async function restoreOpencodeDb(opts?: { serveRunning?: boolean }): Promise<OpencodeDbBackupState> {
  assertIdle();
  if (opts?.serveRunning) {
    throw new Error('Hentikan opencode serve terlebih dahulu sebelum memulihkan DB.');
  }
  if (!fs.existsSync(OPENCODE_DB_BACKUP_FILE)) {
    throw new Error('Belum ada arsip backup (opencode.db.bak). Buat backup terlebih dahulu.');
  }
  beginAction('restore');
  console.log('[opencode-db] Restore DB OpenCode dimulai...');
  const code = await runHostScript('restore-db.sh', [], 'restore-db', 180_000);
  if (code === 0) {
    endAction(true, 'Restore selesai. DB live yang sudah valid selalu dipertahankan; yang hilang/rusak diganti dari arsip.');
  } else {
    endAction(false, `Restore DB OpenCode gagal (kode keluar ${code}).`);
  }
  return getOpencodeDbState();
}
