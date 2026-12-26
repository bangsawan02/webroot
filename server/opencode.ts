import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { FREEROOT_DIR, getArchPair, isVmInstalled } from './freeroot.ts';
import { getOpencodeDbState, type OpencodeDbBackupState } from './opencode-db.ts';

const execFileAsync = promisify(execFile);

export const OPENCODE_REPO_URL = 'https://github.com/anomalyco/opencode';
export const OPENCODE_VERSION = 'v2.5.1';
const OPENCODE_RELEASE_API = `https://api.github.com/repos/anomalyco/opencode/releases/tags/${OPENCODE_VERSION}`;
const OPENCODE_TARBALL = path.resolve('/tmp/freeroot-opencode.tar.gz');
const OPENCODE_STAGE = path.resolve('/tmp/freeroot-opencode-stage');

const ALLOWED_OPENCODE_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export type OpencodePhase = 'idle' | 'fetching-release' | 'downloading' | 'extracting' | 'configuring' | 'done' | 'error';

export interface OpencodeState {
  installed: boolean;
  installing: boolean;
  phase: OpencodePhase;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  version: string | null;
  targetVersion: string;
  binarySizeBytes: number;
  assetName: string | null;
  error: string | null;
  repoUrl: string;
  dbBackup: OpencodeDbBackupState;
}

const state = {
  installing: false,
  phase: 'idle' as OpencodePhase,
  progress: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  error: null as string | null,
};

let abortController: AbortController | null = null;
const listeners = new Set<(event: string, payload: unknown) => void>();

export function onOpencodeEvent(fn: (event: string, payload: unknown) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emitState(): void {
  const snapshot = getOpencodeStatus();
  for (const fn of listeners) {
    try {
      fn('opencode:state', snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

function getPaths() {
  const binDir = path.join(FREEROOT_DIR, 'root', '.opencode', 'bin');
  const primaryBin = path.join(binDir, 'opencode');
  const globalLink = path.join(FREEROOT_DIR, 'usr', 'local', 'bin', 'opencode');
  const metaFile = path.join(FREEROOT_DIR, 'root', '.opencode', 'meta.json');
  return { binDir, primaryBin, globalLink, metaFile };
}

function validateUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS URL: ${rawUrl}`);
  }
  if (!ALLOWED_OPENCODE_HOSTS.has(parsed.hostname)) {
    throw new Error(`Host not allowed for OpenCode download: ${parsed.hostname}`);
  }
  return parsed;
}

function readMeta(): { version?: string; assetName?: string } | null {
  try {
    const { metaFile } = getPaths();
    if (!fs.existsSync(metaFile)) return null;
    return JSON.parse(fs.readFileSync(metaFile, 'utf8')) as { version?: string; assetName?: string };
  } catch {
    return null;
  }
}

export function getOpencodeStatus(): OpencodeState {
  const vmReady = isVmInstalled();
  const { primaryBin, globalLink } = getPaths();
  let installed = false;
  let binarySizeBytes = 0;

  if (vmReady) {
    if (fs.existsSync(primaryBin)) {
      installed = true;
      try {
        binarySizeBytes = fs.statSync(primaryBin).size;
      } catch {
        binarySizeBytes = 0;
      }
    } else if (fs.existsSync(globalLink)) {
      installed = true;
      try {
        binarySizeBytes = fs.statSync(globalLink).size;
      } catch {
        binarySizeBytes = 0;
      }
    }
  }

  const meta = installed ? readMeta() : null;
  return {
    installed,
    installing: state.installing,
    phase: installed && state.phase === 'idle' ? 'done' : state.phase,
    progress: installed && !state.installing ? 100 : state.progress,
    downloadedBytes: state.downloadedBytes,
    totalBytes: state.totalBytes,
    version: meta?.version || null,
    targetVersion: OPENCODE_VERSION,
    binarySizeBytes,
    assetName: meta?.assetName || null,
    error: state.error,
    repoUrl: OPENCODE_REPO_URL,
    dbBackup: getOpencodeDbState(),
  };
}

function syncHostCaCerts(): void {
  const hostCert = '/etc/ssl/certs/ca-certificates.crt';
  const vmCertDir = path.join(FREEROOT_DIR, 'etc', 'ssl', 'certs');
  const vmCert = path.join(vmCertDir, 'ca-certificates.crt');
  try {
    if (!fs.existsSync(vmCert) && fs.existsSync(hostCert)) {
      fs.mkdirSync(vmCertDir, { recursive: true });
      fs.copyFileSync(hostCert, vmCert);
    }
  } catch {
    // ignore if unavailable
  }
}

function ensureBashrcPath(): void {
  const bashrcPath = path.join(FREEROOT_DIR, 'root', '.bashrc');
  try {
    fs.mkdirSync(path.dirname(bashrcPath), { recursive: true });
    const existing = fs.existsSync(bashrcPath) ? fs.readFileSync(bashrcPath, 'utf8') : '';
    if (!existing.includes('.opencode/bin')) {
      const line = '\n# OpenCode CLI\nexport PATH="/root/.opencode/bin:$PATH"\n';
      fs.writeFileSync(bashrcPath, existing + line, 'utf8');
    }
  } catch {
    // ignore
  }
}

function findBinaryRecursive(dir: string, targetName: string): string | null {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === targetName) {
      return full;
    }
    if (entry.isDirectory()) {
      const found = findBinaryRecursive(full, targetName);
      if (found) return found;
    }
  }
  return null;
}

interface ReleaseAsset {
  name: string;
  size: number;
  browser_download_url: string;
}

interface ReleaseResponse {
  tag_name?: string;
  assets?: ReleaseAsset[];
}

function pickAsset(assets: ReleaseAsset[], arch: string): ReleaseAsset | null {
  const isArm = arch === 'aarch64';
  const preferredNames = isArm
    ? ['opencode-linux-arm64.tar.gz', 'opencode-linux-arm64-musl.tar.gz']
    : [
        'opencode-linux-x64-baseline.tar.gz',
        'opencode-linux-x64.tar.gz',
        'opencode-linux-x64-baseline-musl.tar.gz',
        'opencode-linux-x64-musl.tar.gz',
      ];

  for (const name of preferredNames) {
    const match = assets.find((a) => a.name === name);
    if (match) return match;
  }
  return null;
}

export async function startOpencodeInstall(): Promise<void> {
  if (!isVmInstalled()) {
    throw new Error('VM Ubuntu 22.04 belum terpasang. Pasang VM terlebih dahulu.');
  }
  if (state.installing) {
    throw new Error('Instalasi OpenCode sedang berjalan.');
  }

  abortController = new AbortController();
  const { signal } = abortController;

  state.installing = true;
  state.phase = 'fetching-release';
  state.progress = 5;
  state.downloadedBytes = 0;
  state.totalBytes = 0;
  state.error = null;
  emitState();

  try {
    const { arch } = getArchPair();
    const res = await fetch(validateUrl(OPENCODE_RELEASE_API), {
      signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'freeroot-terminal-webui',
      },
    });
    if (!res.ok) {
      throw new Error(`Gagal membaca rilis OpenCode (${res.status} ${res.statusText}).`);
    }
    const release = (await res.json()) as ReleaseResponse;
    const assets = release.assets || [];
    const asset = pickAsset(assets, arch);
    if (!asset) {
      throw new Error(`Tidak ditemukan archive Linux untuk arsitektur ${arch}.`);
    }

    const version = release.tag_name || 'latest';
    state.phase = 'downloading';
    state.progress = 10;
    state.totalBytes = asset.size || 0;
    emitState();

    const dlUrl = validateUrl(asset.browser_download_url);
    const dlRes = await fetch(dlUrl, { signal, redirect: 'follow' });
    if (!dlRes.ok || !dlRes.body) {
      throw new Error(`Unduhan OpenCode gagal (${dlRes.status} ${dlRes.statusText}).`);
    }
    if (dlRes.url) {
      validateUrl(dlRes.url);
    }

    const headerLen = Number.parseInt(dlRes.headers.get('content-length') || '0', 10) || asset.size || 0;
    state.totalBytes = headerLen;
    let downloaded = 0;
    let lastEmit = 0;

    const readable = Readable.fromWeb(dlRes.body as import('node:stream/web').ReadableStream);
    readable.on('data', (chunk: Buffer) => {
      downloaded += chunk.length;
      state.downloadedBytes = downloaded;
      const now = Date.now();
      if (now - lastEmit > 180) {
        lastEmit = now;
        const pct = headerLen > 0 ? Math.min(1, downloaded / headerLen) : 0;
        state.progress = Math.round(10 + pct * 68);
        emitState();
      }
    });

    await pipeline(readable, fs.createWriteStream(OPENCODE_TARBALL), { signal });
    state.downloadedBytes = downloaded;

    if (signal.aborted) throw new Error('Instalasi dibatalkan.');

    // Extract tarball to staging directory
    state.phase = 'extracting';
    state.progress = 84;
    emitState();

    if (fs.existsSync(OPENCODE_STAGE)) {
      fs.rmSync(OPENCODE_STAGE, { recursive: true, force: true });
    }
    fs.mkdirSync(OPENCODE_STAGE, { recursive: true });

    await execFileAsync('tar', ['-xf', OPENCODE_TARBALL, '-C', OPENCODE_STAGE], {
      timeout: 120_000,
    });

    const extractedBin = findBinaryRecursive(OPENCODE_STAGE, 'opencode');
    if (!extractedBin) {
      throw new Error('Binary opencode tidak ditemukan di dalam archive rilis.');
    }

    state.phase = 'configuring';
    state.progress = 93;
    emitState();

    const { binDir, primaryBin, globalLink, metaFile } = getPaths();
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.dirname(globalLink), { recursive: true });

    fs.copyFileSync(extractedBin, primaryBin);
    fs.chmodSync(primaryBin, 0o755);

    try {
      fs.rmSync(globalLink, { force: true });
      fs.symlinkSync('/root/.opencode/bin/opencode', globalLink);
    } catch {
      fs.copyFileSync(primaryBin, globalLink);
      fs.chmodSync(globalLink, 0o755);
    }

    syncHostCaCerts();
    ensureBashrcPath();

    fs.writeFileSync(
      metaFile,
      JSON.stringify(
        {
          version,
          assetName: asset.name,
          installedAt: new Date().toISOString(),
          repoUrl: OPENCODE_REPO_URL,
        },
        null,
        2,
      ),
      'utf8',
    );

    state.phase = 'done';
    state.progress = 100;
    state.installing = false;
    state.error = null;
    emitState();
  } catch (err) {
    state.installing = false;
    state.phase = 'error';
    state.error = signal.aborted
      ? 'Instalasi OpenCode dibatalkan.'
      : err instanceof Error
        ? err.message
        : String(err);
    emitState();
  } finally {
    abortController = null;
    try {
      fs.rmSync(OPENCODE_TARBALL, { force: true });
    } catch {
      // ignore
    }
    try {
      fs.rmSync(OPENCODE_STAGE, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function cancelOpencodeInstall(): boolean {
  if (!state.installing || !abortController) return false;
  abortController.abort();
  return true;
}

export function removeOpencode(): void {
  const { primaryBin, globalLink, metaFile } = getPaths();
  try {
    fs.rmSync(primaryBin, { force: true });
  } catch {
    // ignore
  }
  try {
    fs.rmSync(globalLink, { force: true });
  } catch {
    // ignore
  }
  try {
    fs.rmSync(metaFile, { force: true });
  } catch {
    // ignore
  }
  state.phase = 'idle';
  state.progress = 0;
  state.downloadedBytes = 0;
  state.totalBytes = 0;
  state.error = null;
  emitState();
}
