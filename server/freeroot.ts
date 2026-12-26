import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const COMPAT_SHIM_SRC = path.resolve(__dirname, 'freeroot_shim.c');
const COMPAT_SHIM_VIRTUAL = '/usr/local/lib/libfreeroot_compat.so';
const BUNDLED_DIR = path.resolve(__dirname, '..', 'assets', 'freeroot');
const BUNDLED_JAMMY_TARBALL = path.join(BUNDLED_DIR, 'ubuntu-base-22.04.5-base-amd64.tar.gz');
const BUNDLED_PROOT_X64 = path.join(BUNDLED_DIR, 'proot-x86_64');
const BUNDLED_COMPAT_SHIM = path.join(BUNDLED_DIR, 'libfreeroot_compat.so');

export type DistroId = 'ubuntu-22.04';
export type EngineMode = 'proot' | 'proot-noseccomp' | 'unshare-chroot';
export type EnginePreference = 'auto' | EngineMode;

export interface DistroOption {
  id: DistroId;
  label: string;
  codename: string;
  version: string;
  source: string;
  approxDownloadMb: number;
  recommended?: boolean;
  bundled?: boolean;
  urlTemplate: (archAlt: string) => string;
}

export const FREEROOT_REPO_URL = 'https://github.com/foxytouxxx/freeroot';
export const FREEROOT_RAW_BASE = 'https://raw.githubusercontent.com/foxytouxxx/freeroot/main';
export const FREEROOT_DIR = path.resolve(process.env.FREEROOT_DIR || '/tmp/freeroot-vm');
export const PROOT_TMP_DIR = path.resolve(process.env.PROOT_TMP_DIR || '/tmp/freeroot-proot-tmp');
export const INSTALL_TARBALL = path.resolve('/tmp/freeroot-rootfs.tar.gz');

export const DISTRO_OPTIONS: DistroOption[] = [
  {
    id: 'ubuntu-22.04',
    label: 'Ubuntu 22.04.5 LTS',
    codename: 'Jammy Jellyfish',
    version: '22.04.5',
    source: 'Bundled di repo · postinstall on demand',
    approxDownloadMb: 28.5,
    recommended: true,
    bundled: fs.existsSync(BUNDLED_JAMMY_TARBALL),
    urlTemplate: (archAlt: string) =>
      `https://cdimage.ubuntu.com/ubuntu-base/releases/22.04/release/ubuntu-base-22.04.5-base-${archAlt}.tar.gz`,
  },
];

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'cdimage.ubuntu.com',
  'raw.githubusercontent.com',
]);

export interface VmMetadata {
  distro: DistroId;
  distroLabel: string;
  arch: string;
  archAlt: string;
  engine: EngineMode;
  enginePreference: EnginePreference;
  installedAt: string;
  repoUrl: string;
  prootVersion: string;
}

export interface InstallLogEntry {
  ts: number;
  level: 'info' | 'ok' | 'warn' | 'error';
  message: string;
}

export interface InstallState {
  installing: boolean;
  phase: 'idle' | 'preparing' | 'downloading-rootfs' | 'extracting' | 'downloading-proot' | 'configuring' | 'probing' | 'done' | 'error';
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  error: string | null;
  logs: InstallLogEntry[];
}

export interface HostInfo {
  platform: string;
  kernel: string;
  arch: string;
  archAlt: string;
  osPrettyName: string;
  memoryTotalMb: number;
  memoryFreeMb: number;
  tmpFreeMb: number | null;
  hasUnshare: boolean;
}

const META_FILE = path.join(FREEROOT_DIR, '.freeroot-meta.json');
const INSTALLED_FLAG = path.join(FREEROOT_DIR, '.installed');
const PROOT_BIN = path.join(FREEROOT_DIR, 'usr', 'local', 'bin', 'proot');

export const installState: InstallState = {
  installing: false,
  phase: 'idle',
  progress: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  error: null,
  logs: [],
};

let currentAbort: AbortController | null = null;
let cachedHostInfo: HostInfo | null = null;
let cachedRootSh: { content: string; fetchedAt: number; fromNetwork: boolean } | null = null;
let diskCache: { bytes: number; checkedAt: number } = { bytes: 0, checkedAt: 0 };

const listeners = new Set<(event: string, payload: unknown) => void>();

export function onVmEvent(fn: (event: string, payload: unknown) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(event: string, payload: unknown): void {
  for (const fn of listeners) {
    try {
      fn(event, payload);
    } catch {
      // ignore listener errors
    }
  }
}

function pushLog(level: InstallLogEntry['level'], message: string): void {
  const entry: InstallLogEntry = { ts: Date.now(), level, message };
  installState.logs.push(entry);
  if (installState.logs.length > 200) {
    installState.logs.splice(0, installState.logs.length - 200);
  }
  emit('install:log', entry);
  emit('install:state', getInstallSnapshot());
}

export function getInstallSnapshot(): InstallState {
  return {
    installing: installState.installing,
    phase: installState.phase,
    progress: installState.progress,
    downloadedBytes: installState.downloadedBytes,
    totalBytes: installState.totalBytes,
    error: installState.error,
    logs: installState.logs.slice(-80),
  };
}

export function getArchPair(): { arch: string; archAlt: string } {
  const machine = os.arch();
  if (machine === 'x64') return { arch: 'x86_64', archAlt: 'amd64' };
  if (machine === 'arm64') return { arch: 'aarch64', archAlt: 'arm64' };
  throw new Error(`Unsupported CPU architecture: ${machine}. Supported: x86_64, aarch64.`);
}

export async function getHostInfo(): Promise<HostInfo> {
  if (cachedHostInfo) {
    // refresh dynamic memory values
    cachedHostInfo.memoryFreeMb = Math.round(os.freemem() / (1024 * 1024));
    return cachedHostInfo;
  }

  let osPrettyName = `${os.type()} ${os.release()}`;
  try {
    const releaseText = fs.readFileSync('/etc/os-release', 'utf8');
    const match = releaseText.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    if (match?.[1]) osPrettyName = match[1];
  } catch {
    // ignore
  }

  let hasUnshare = false;
  try {
    await execFileAsync('which', ['unshare']);
    hasUnshare = true;
  } catch {
    hasUnshare = false;
  }

  let tmpFreeMb: number | null = null;
  try {
    const stats = fs.statfsSync('/tmp');
    tmpFreeMb = Math.round((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024));
  } catch {
    tmpFreeMb = null;
  }

  const { arch, archAlt } = (() => {
    try {
      return getArchPair();
    } catch {
      return { arch: os.arch(), archAlt: os.arch() };
    }
  })();

  cachedHostInfo = {
    platform: os.platform(),
    kernel: os.release(),
    arch,
    archAlt,
    osPrettyName,
    memoryTotalMb: Math.round(os.totalmem() / (1024 * 1024)),
    memoryFreeMb: Math.round(os.freemem() / (1024 * 1024)),
    tmpFreeMb,
    hasUnshare,
  };
  return cachedHostInfo;
}

export function isVmInstalled(): boolean {
  return fs.existsSync(INSTALLED_FLAG) && fs.existsSync(path.join(FREEROOT_DIR, 'bin', 'sh'));
}

export function readVmMetadata(): VmMetadata | null {
  try {
    if (!fs.existsSync(META_FILE)) return null;
    const raw = fs.readFileSync(META_FILE, 'utf8');
    return JSON.parse(raw) as VmMetadata;
  } catch {
    return null;
  }
}

function writeVmMetadata(meta: VmMetadata): void {
  fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2), 'utf8');
}

export async function getDiskUsageBytes(force = false): Promise<number> {
  if (!isVmInstalled() && !fs.existsSync(FREEROOT_DIR)) {
    diskCache = { bytes: 0, checkedAt: Date.now() };
    return 0;
  }
  if (!force && Date.now() - diskCache.checkedAt < 10_000) {
    return diskCache.bytes;
  }
  try {
    const { stdout } = await execFileAsync('du', ['-sb', FREEROOT_DIR], { timeout: 5000 });
    const bytes = Number.parseInt(stdout.trim().split(/\s+/)[0] || '0', 10);
    if (Number.isFinite(bytes) && bytes >= 0) {
      diskCache = { bytes, checkedAt: Date.now() };
      return bytes;
    }
  } catch {
    // fallback below
  }
  try {
    const { stdout } = await execFileAsync('du', ['-sk', FREEROOT_DIR], { timeout: 5000 });
    const kb = Number.parseInt(stdout.trim().split(/\s+/)[0] || '0', 10);
    const bytes = Number.isFinite(kb) ? kb * 1024 : 0;
    diskCache = { bytes, checkedAt: Date.now() };
    return bytes;
  } catch {
    return diskCache.bytes;
  }
}

function validateAllowedUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS download URL: ${rawUrl}`);
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname)) {
    throw new Error(`Host not in allowlist: ${parsed.hostname}`);
  }
  return parsed;
}

async function downloadFileWithProgress(
  rawUrl: string,
  destPath: string,
  signal: AbortSignal,
  onProgress?: (downloaded: number, total: number) => void,
): Promise<number> {
  const url = validateAllowedUrl(rawUrl);
  const res = await fetch(url, { signal, redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Download failed (${res.status} ${res.statusText}) for ${url.href}`);
  }
  // Verify final redirected URL is still allowlisted
  if (res.url) {
    validateAllowedUrl(res.url);
  }
  const total = Number.parseInt(res.headers.get('content-length') || '0', 10) || 0;
  let downloaded = 0;
  let lastEmit = 0;

  const nodeReadable = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
  nodeReadable.on('data', (chunk: Buffer) => {
    downloaded += chunk.length;
    const now = Date.now();
    if (onProgress && now - lastEmit > 150) {
      lastEmit = now;
      onProgress(downloaded, total);
    }
  });

  await pipeline(nodeReadable, fs.createWriteStream(destPath), { signal });
  if (onProgress) onProgress(downloaded, total || downloaded);
  return downloaded;
}

function ensureRootfsShellProfile(): void {
  const bashrcPath = path.join(FREEROOT_DIR, 'root', '.bashrc');
  fs.mkdirSync(path.dirname(bashrcPath), { recursive: true });
  const content = `# Freeroot Ubuntu shell profile
export HOME=/root
export TERM=\${TERM:-xterm-256color}
export COLORTERM=truecolor
export PATH=/root/.opencode/bin:/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LANG=C.UTF-8
alias ll='ls -alF --color=auto'
alias la='ls -A --color=auto'
alias ls='ls --color=auto'
alias grep='grep --color=auto'
PS1='\\[\\033[01;32m\\]root@freeroot\\[\\033[00m\\]:\\[\\033[01;34m\\]\\w\\[\\033[00m\\]# '
`;
  fs.writeFileSync(bashrcPath, content, 'utf8');
}

function syncResolvConf(): void {
  const dest = path.join(FREEROOT_DIR, 'etc', 'resolv.conf');
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync('/etc/resolv.conf')) {
      const hostResolv = fs.readFileSync('/etc/resolv.conf', 'utf8');
      if (hostResolv.trim().length > 0) {
        fs.writeFileSync(dest, hostResolv, 'utf8');
        return;
      }
    }
  } catch {
    // fallback to Cloudflare DNS as in freeroot root.sh
  }
  fs.writeFileSync(dest, 'nameserver 1.1.1.1\nnameserver 1.0.0.1\n', 'utf8');
}

function ensureRootfsAptConfig(): void {
  // In single-UID user namespaces (unshare -Urm) and unprivileged PRoot,
  // apt's default privilege drop to user "_apt" (uid 100 / gid 65534) fails with
  // setgroups/setegid/seteuid errors. Keep apt running as uid 0 inside the sandbox.
  const aptConfDir = path.join(FREEROOT_DIR, 'etc', 'apt', 'apt.conf.d');
  const aptConfPath = path.join(aptConfDir, '99freeroot');
  const partialDir = path.join(FREEROOT_DIR, 'var', 'lib', 'apt', 'lists', 'partial');
  const auxDir = path.join(FREEROOT_DIR, 'var', 'lib', 'apt', 'lists', 'auxfiles');
  const cachePartialDir = path.join(FREEROOT_DIR, 'var', 'cache', 'apt', 'archives', 'partial');
  try {
    fs.mkdirSync(aptConfDir, { recursive: true });
    fs.mkdirSync(partialDir, { recursive: true });
    fs.mkdirSync(auxDir, { recursive: true });
    fs.mkdirSync(cachePartialDir, { recursive: true });
    fs.writeFileSync(
      aptConfPath,
      'APT::Sandbox::User "root";\nAPT::Sandbox::Seccomp "false";\n',
      'utf8',
    );
  } catch {
    // ignore if rootfs is read-only
  }
}

function ensureRootfsCompatShim(): boolean {
  const target = path.join(FREEROOT_DIR, 'usr', 'local', 'lib', 'libfreeroot_compat.so');
  try {
    if (fs.existsSync(target) && fs.statSync(target).size > 0) {
      return true;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Prefer precompiled bundled shim (zero gcc dependency on Cloud Run)
    if (process.arch === 'x64' && fs.existsSync(BUNDLED_COMPAT_SHIM)) {
      fs.copyFileSync(BUNDLED_COMPAT_SHIM, target);
      fs.chmodSync(target, 0o755);
      return true;
    }
    if (!fs.existsSync(COMPAT_SHIM_SRC)) {
      return false;
    }
    execFileSync('gcc', ['-shared', '-fPIC', '-O2', '-o', target, COMPAT_SHIM_SRC], {
      timeout: 15_000,
      stdio: 'ignore',
    });
    fs.chmodSync(target, 0o755);
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

export async function probeEngine(preference: EnginePreference = 'auto'): Promise<EngineMode> {
  const candidates: EngineMode[] =
    preference === 'auto'
      ? ['proot', 'proot-noseccomp', 'unshare-chroot']
      : [preference];

  const probeCmd =
    'cat /etc/os-release | grep -q "Ubuntu" && test "$(id -un)" = "root" && test -r /root/.bashrc && echo FREEROOT_OK';

  for (const mode of candidates) {
    try {
      if (mode === 'proot' || mode === 'proot-noseccomp') {
        if (!fs.existsSync(PROOT_BIN)) continue;
        fs.mkdirSync(PROOT_TMP_DIR, { recursive: true });
        const env: NodeJS.ProcessEnv = {
          TERM: 'xterm-256color',
          HOME: '/root',
          USER: 'root',
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
          PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          PROOT_TMP_DIR,
        };
        if (mode === 'proot-noseccomp') {
          env.PROOT_NO_SECCOMP = '1';
        }
        const args = [
          `--rootfs=${FREEROOT_DIR}`,
          '-0',
          '-w',
          '/root',
          '-b',
          '/dev',
          '-b',
          '/sys',
          '-b',
          '/proc',
          '-b',
          '/etc/resolv.conf',
          '--kill-on-exit',
          '/usr/bin/env',
          '-i',
          'HOME=/root',
          'USER=root',
          'TERM=xterm-256color',
          'LANG=C.UTF-8',
          'LC_ALL=C.UTF-8',
          'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          '/bin/sh',
          '-c',
          probeCmd,
        ];
        const { stdout, stderr } = await execFileAsync(PROOT_BIN, args, { env, timeout: 8000 });
        const combined = `${stdout}\n${stderr}`;
        if (stdout.includes('FREEROOT_OK') && !combined.includes('GLIBC_') && !combined.includes('Permission denied')) {
          return mode;
        }
      } else if (mode === 'unshare-chroot') {
        const { stdout, stderr } = await execFileAsync(
          'unshare',
          [
            '-Urm',
            '/bin/sh',
            '-c',
            `mount --rbind /proc "${FREEROOT_DIR}/proc" 2>/dev/null || true; exec env -i HOME=/root USER=root TERM=xterm-256color LANG=C.UTF-8 LC_ALL=C.UTF-8 PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin chroot "${FREEROOT_DIR}" /bin/sh -c '${probeCmd}'`,
          ],
          { timeout: 8000 },
        );
        const combined = `${stdout}\n${stderr}`;
        if (stdout.includes('FREEROOT_OK') && !combined.includes('GLIBC_')) {
          return 'unshare-chroot';
        }
      }
    } catch {
      // try next candidate
    }
  }

  throw new Error('No working container engine found (proot and unshare+chroot both failed probe).');
}

export async function startVmInstall(distroId: DistroId = 'ubuntu-22.04', enginePreference: EnginePreference = 'auto'): Promise<void> {
  if (installState.installing) {
    throw new Error('Installation is already in progress.');
  }

  const distro = DISTRO_OPTIONS.find((d) => d.id === distroId);
  if (!distro) {
    throw new Error(`Unsupported distribution: ${distroId}`);
  }

  const { arch, archAlt } = getArchPair();
  const rootfsUrl = distro.urlTemplate(archAlt);
  const prootUrl = `${FREEROOT_RAW_BASE}/proot-${arch}`;
  const useBundledRootfs = arch === 'x86_64' && fs.existsSync(BUNDLED_JAMMY_TARBALL);
  const useBundledProot = arch === 'x86_64' && fs.existsSync(BUNDLED_PROOT_X64);

  currentAbort = new AbortController();
  const { signal } = currentAbort;

  installState.installing = true;
  installState.phase = 'preparing';
  installState.progress = 2;
  installState.downloadedBytes = 0;
  installState.totalBytes = 0;
  installState.error = null;
  installState.logs = [];
  emit('install:state', getInstallSnapshot());

  try {
    pushLog('info', `Freeroot VM postinstall started (${distro.label} · ${arch})`);
    pushLog('info', `Target rootfs directory: ${FREEROOT_DIR}`);

    // Clean any partial previous install
    if (fs.existsSync(FREEROOT_DIR)) {
      fs.rmSync(FREEROOT_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(FREEROOT_DIR, { recursive: true });
    fs.mkdirSync(PROOT_TMP_DIR, { recursive: true });

    // Phase 1: Use bundled Ubuntu 22.04 Jammy tarball (or download fallback for non-x86_64)
    let tarballPath = INSTALL_TARBALL;
    let shouldDeleteTarball = true;
    if (useBundledRootfs) {
      tarballPath = BUNDLED_JAMMY_TARBALL;
      shouldDeleteTarball = false;
      const sizeBytes = fs.statSync(BUNDLED_JAMMY_TARBALL).size;
      installState.downloadedBytes = sizeBytes;
      installState.totalBytes = sizeBytes;
      installState.progress = 40;
      pushLog('ok', `Using bundled Ubuntu 22.04.5 Jammy archive (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB)`);
    } else {
      installState.phase = 'downloading-rootfs';
      installState.progress = 5;
      pushLog('info', `Downloading ${distro.label} base image from ${rootfsUrl}`);

      await downloadFileWithProgress(rootfsUrl, INSTALL_TARBALL, signal, (downloaded, total) => {
        installState.downloadedBytes = downloaded;
        installState.totalBytes = total;
        const pct = total > 0 ? Math.min(1, downloaded / total) : 0;
        installState.progress = Math.round(5 + pct * 45);
        emit('install:state', getInstallSnapshot());
      });

      const dlMb = (installState.downloadedBytes / (1024 * 1024)).toFixed(1);
      pushLog('ok', `Downloaded rootfs archive (${dlMb} MB)`);
    }

    if (signal.aborted) throw new Error('Installation cancelled.');

    // Phase 2: Extract rootfs on demand
    installState.phase = 'extracting';
    installState.progress = 55;
    pushLog('info', `Extracting rootfs into ${FREEROOT_DIR} (tar --no-same-owner)...`);

    try {
      await execFileAsync(
        'tar',
        ['-xf', tarballPath, '-C', FREEROOT_DIR, '--no-same-owner', '--no-overwrite-dir'],
        { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
      );
    } catch (err) {
      if (!fs.existsSync(path.join(FREEROOT_DIR, 'bin', 'sh'))) {
        throw err;
      }
      pushLog('warn', 'Minor archive warnings ignored (normal for unprivileged extraction).');
    }

    pushLog('ok', 'Extracted Ubuntu 22.04.5 Jammy base filesystem.');

    if (shouldDeleteTarball) {
      try {
        fs.rmSync(INSTALL_TARBALL, { force: true });
      } catch {
        // ignore
      }
    }

    if (signal.aborted) throw new Error('Installation cancelled.');

    // Phase 3: Install proot binary (bundled for x86_64, download fallback otherwise)
    const binDir = path.dirname(PROOT_BIN);
    fs.mkdirSync(binDir, { recursive: true });
    if (useBundledProot) {
      installState.phase = 'downloading-proot';
      installState.progress = 78;
      fs.copyFileSync(BUNDLED_PROOT_X64, PROOT_BIN);
      fs.chmodSync(PROOT_BIN, 0o755);
      pushLog('ok', 'Installed bundled PRoot binary from repo');
    } else {
      installState.phase = 'downloading-proot';
      installState.progress = 72;
      pushLog('info', `Downloading PRoot binary from ${prootUrl}`);

      await downloadFileWithProgress(prootUrl, PROOT_BIN, signal, (downloaded, total) => {
        installState.downloadedBytes = downloaded;
        installState.totalBytes = total;
        const pct = total > 0 ? Math.min(1, downloaded / total) : 0;
        installState.progress = Math.round(72 + pct * 12);
        emit('install:state', getInstallSnapshot());
      });
      fs.chmodSync(PROOT_BIN, 0o755);
    }

    let prootVersion = 'v5.3.0';
    try {
      const { stdout } = await execFileAsync(PROOT_BIN, ['--version'], { timeout: 5000 });
      const vMatch = stdout.match(/v\d+\.\d+\.\d+/);
      if (vMatch) prootVersion = vMatch[0];
    } catch {
      // ignore
    }
    pushLog('ok', `PRoot binary ready (${prootVersion})`);

    // Phase 4: Configure rootfs
    installState.phase = 'configuring';
    installState.progress = 88;
    for (const dir of ['root', 'tmp', 'dev', 'proc', 'sys', 'etc', 'var/tmp']) {
      fs.mkdirSync(path.join(FREEROOT_DIR, dir), { recursive: true });
    }
    syncResolvConf();
    ensureRootfsShellProfile();
    ensureRootfsAptConfig();
    const hasShim = ensureRootfsCompatShim();
    pushLog(
      'ok',
      hasShim
        ? 'Configured DNS, apt sandbox, /root/.bashrc, and userns compatibility shim'
        : 'Configured DNS resolver, apt sandbox config, and /root/.bashrc',
    );

    // Phase 5: Probe best working engine
    installState.phase = 'probing';
    installState.progress = 93;
    pushLog('info', `Probing runtime engine (preference: ${enginePreference})...`);
    const workingEngine = await probeEngine(enginePreference);
    pushLog('ok', `Runtime engine verified: ${workingEngine}`);

    const meta: VmMetadata = {
      distro: distro.id,
      distroLabel: distro.label,
      arch,
      archAlt,
      engine: workingEngine,
      enginePreference,
      installedAt: new Date().toISOString(),
      repoUrl: FREEROOT_REPO_URL,
      prootVersion,
    };
    writeVmMetadata(meta);
    fs.writeFileSync(INSTALLED_FLAG, `${new Date().toISOString()}\n`, 'utf8');

    // Refresh disk usage cache
    await getDiskUsageBytes(true);

    installState.phase = 'done';
    installState.progress = 100;
    installState.installing = false;
    pushLog('ok', 'Mission Completed — Ubuntu VM is ready to launch.');
    emit('vm:ready', meta);
  } catch (err) {
    const message = signal.aborted
      ? 'Installation cancelled by user.'
      : err instanceof Error
        ? err.message
        : String(err);
    installState.installing = false;
    installState.phase = 'error';
    installState.error = message;
    pushLog('error', message);
    try {
      fs.rmSync(INSTALL_TARBALL, { force: true });
    } catch {
      // ignore
    }
  } finally {
    currentAbort = null;
    emit('install:state', getInstallSnapshot());
  }
}

export function cancelVmInstall(): boolean {
  if (!installState.installing || !currentAbort) return false;
  currentAbort.abort();
  return true;
}

export async function switchEngine(preference: EnginePreference): Promise<VmMetadata> {
  if (!isVmInstalled()) {
    throw new Error('VM is not installed yet.');
  }
  const workingEngine = await probeEngine(preference);
  const existing = readVmMetadata();
  const { arch, archAlt } = getArchPair();
  const updated: VmMetadata = {
    distro: 'ubuntu-22.04',
    distroLabel: 'Ubuntu 22.04.5 LTS',
    arch: existing?.arch || arch,
    archAlt: existing?.archAlt || archAlt,
    engine: workingEngine,
    enginePreference: preference,
    installedAt: existing?.installedAt || new Date().toISOString(),
    repoUrl: FREEROOT_REPO_URL,
    prootVersion: existing?.prootVersion || 'v5.3.0',
  };
  writeVmMetadata(updated);
  emit('vm:ready', updated);
  return updated;
}

export function wipeVmSync(): void {
  if (fs.existsSync(FREEROOT_DIR)) {
    fs.rmSync(FREEROOT_DIR, { recursive: true, force: true });
  }
  if (fs.existsSync(INSTALL_TARBALL)) {
    fs.rmSync(INSTALL_TARBALL, { force: true });
  }
  installState.phase = 'idle';
  installState.progress = 0;
  installState.downloadedBytes = 0;
  installState.totalBytes = 0;
  installState.error = null;
  installState.logs = [];
  diskCache = { bytes: 0, checkedAt: Date.now() };
  emit('vm:wiped', { ok: true });
  emit('install:state', getInstallSnapshot());
}

export interface ShellCommandOptions {
  killOnExit?: boolean;
  extraEnv?: Record<string, string>;
}

export function buildShellCommand(options: ShellCommandOptions = {}): {
  command: string[];
  env: NodeJS.ProcessEnv;
  engine: EngineMode;
} {
  if (!isVmInstalled()) {
    throw new Error('VM is not installed yet.');
  }
  syncResolvConf();
  ensureRootfsAptConfig();
  const meta = readVmMetadata();
  const engine: EngineMode = meta?.engine || 'proot-noseccomp';
  const shellBin = fs.existsSync(path.join(FREEROOT_DIR, 'bin', 'bash')) ? '/bin/bash' : '/bin/sh';
  const shellArgs =
    shellBin === '/bin/bash'
      ? fs.existsSync(path.join(FREEROOT_DIR, 'root', '.bashrc'))
        ? ['--rcfile', '/root/.bashrc', '-i']
        : ['-i']
      : [];

  const pathValue = '/root/.opencode/bin:/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const env: NodeJS.ProcessEnv = {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    HOME: '/root',
    USER: 'root',
    LOGNAME: 'root',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    PATH: pathValue,
    PROOT_TMP_DIR,
  };

  const extraPairs: string[] = [];
  if (options.extraEnv) {
    for (const [key, val] of Object.entries(options.extraEnv)) {
      if (!/^[A-Z0-9_]+$/.test(key)) continue;
      if (/[\r\n\0]/.test(val)) continue;
      extraPairs.push(`${key}=${val}`);
      env[key] = val;
    }
  }

  const hostMountCandidates = ['/app', '/home', '/tmp', '/mnt', '/opt', '/srv'].filter((dir) => fs.existsSync(dir));

  if (engine === 'proot' || engine === 'proot-noseccomp') {
    fs.mkdirSync(PROOT_TMP_DIR, { recursive: true });
    if (engine === 'proot-noseccomp') {
      env.PROOT_NO_SECCOMP = '1';
    }
    const hostBindArgs: string[] = [];
    for (const dir of hostMountCandidates) {
      hostBindArgs.push('-b', `${dir}:/host${dir}`);
    }
    const command = [
      PROOT_BIN,
      `--rootfs=${FREEROOT_DIR}`,
      '-0',
      '-w',
      '/root',
      '-b',
      '/dev',
      '-b',
      '/sys',
      '-b',
      '/proc',
      '-b',
      '/etc/resolv.conf',
      ...hostBindArgs,
      ...(options.killOnExit === false ? [] : ['--kill-on-exit']),
      '/usr/bin/env',
      '-i',
      'HOME=/root',
      'USER=root',
      'LOGNAME=root',
      'TERM=xterm-256color',
      'COLORTERM=truecolor',
      'LANG=C.UTF-8',
      'LC_ALL=C.UTF-8',
      `PATH=${pathValue}`,
      ...extraPairs,
      shellBin,
      ...shellArgs,
    ];
    return { command, env, engine };
  }

  // unshare-chroot fallback (works without ptrace on Linux user namespaces)
  const hasShim = ensureRootfsCompatShim();
  const innerPreload = hasShim ? `env LD_PRELOAD=${COMPAT_SHIM_VIRTUAL} ` : '';
  const chrootCmd = shellArgs.length > 0 ? `${shellBin} ${shellArgs.join(' ')}` : shellBin;
  const hostMountCmds = hostMountCandidates.map(
    (dir) => `mkdir -p "${FREEROOT_DIR}/host${dir}" 2>/dev/null || true; mount --rbind "${dir}" "${FREEROOT_DIR}/host${dir}" 2>/dev/null || true`,
  );
  const setupScript = [
    `mount --rbind /proc "${FREEROOT_DIR}/proc" 2>/dev/null || true`,
    `mount --rbind /sys "${FREEROOT_DIR}/sys" 2>/dev/null || true`,
    `mount --rbind /dev "${FREEROOT_DIR}/dev" 2>/dev/null || true`,
    ...hostMountCmds,
    `exec env -i HOME=/root USER=root LOGNAME=root TERM=xterm-256color COLORTERM=truecolor LANG=C.UTF-8 LC_ALL=C.UTF-8 PATH=${pathValue} chroot "${FREEROOT_DIR}" /bin/sh -c 'cd /root && exec ${innerPreload}${chrootCmd}'`,
  ].join('; ');

  return {
    command: ['unshare', '-Urm', '/bin/sh', '-c', setupScript],
    env,
    engine: 'unshare-chroot',
  };
}

export async function getFreerootScript(): Promise<{ content: string; source: string; fromNetwork: boolean }> {
  const url = `${FREEROOT_RAW_BASE}/root.sh`;
  if (cachedRootSh && Date.now() - cachedRootSh.fetchedAt < 30 * 60_000) {
    return { content: cachedRootSh.content, source: url, fromNetwork: cachedRootSh.fromNetwork };
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const content = await res.text();
      cachedRootSh = { content, fetchedAt: Date.now(), fromNetwork: true };
      return { content, source: url, fromNetwork: true };
    }
  } catch {
    // fallback message below
  }
  return {
    content: '# Could not fetch root.sh from GitHub right now.\n# Source: https://github.com/foxytouxxx/freeroot/blob/main/root.sh\n',
    source: url,
    fromNetwork: false,
  };
}

// =========================================================================
// Strictly Jailed File Explorer Helpers (Confinement + Symlink Protection)
// =========================================================================

export interface VmFileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file' | 'symlink' | 'other';
  size: number;
  mtime: number;
  mode: string;
}

const PROTECTED_VM_PATHS = new Set([
  '/',
  '/root',
  '/bin',
  '/sbin',
  '/etc',
  '/usr',
  '/lib',
  '/lib64',
  '/var',
  '/proc',
  '/sys',
  '/dev',
]);

export function resolveVmPath(virtualPath: string): { resolved: string; normalizedVirtual: string } {
  if (!isVmInstalled()) {
    throw new Error('VM is not installed.');
  }
  const realRoot = fs.realpathSync(FREEROOT_DIR);
  const cleaned = String(virtualPath || '/root').replaceAll('\0', '');
  const posixNorm = path.posix.normalize(cleaned.startsWith('/') ? cleaned : `/${cleaned}`);
  const candidate = path.resolve(realRoot, `.${posixNorm}`);

  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw new Error('Access denied: path escapes VM root filesystem.');
  }

  // Verify existing target (including dangling symlinks) does not escape rootfs
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(candidate);
      const resolvedLink = path.resolve(path.dirname(candidate), linkTarget);
      if (resolvedLink !== realRoot && !resolvedLink.startsWith(realRoot + path.sep)) {
        throw new Error('Access denied: symlink escapes VM root filesystem.');
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Access denied:')) {
      throw err;
    }
  }

  let checkPath = candidate;
  while (!fs.existsSync(checkPath) && checkPath !== realRoot) {
    checkPath = path.dirname(checkPath);
  }
  const realCheck = fs.realpathSync(checkPath);
  if (realCheck !== realRoot && !realCheck.startsWith(realRoot + path.sep)) {
    throw new Error('Access denied: symlink escapes VM root filesystem.');
  }

  const normalizedVirtual = posixNorm === '' ? '/' : posixNorm;
  return { resolved: candidate, normalizedVirtual };
}

export function listVmDir(virtualPath: string): { path: string; entries: VmFileEntry[] } {
  const { resolved, normalizedVirtual } = resolveVmPath(virtualPath);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error('Target path is not a directory.');
  }
  const names = fs.readdirSync(resolved);
  const entries: VmFileEntry[] = [];
  for (const name of names) {
    if (normalizedVirtual === '/' && (name === '.installed' || name === '.freeroot-meta.json')) {
      continue;
    }
    const full = path.join(resolved, name);
    try {
      const lstat = fs.lstatSync(full);
      const entryType: VmFileEntry['type'] = lstat.isDirectory()
        ? 'dir'
        : lstat.isFile()
          ? 'file'
          : lstat.isSymbolicLink()
            ? 'symlink'
            : 'other';
      entries.push({
        name,
        path: path.posix.join(normalizedVirtual, name),
        type: entryType,
        size: lstat.isDirectory() ? 0 : lstat.size,
        mtime: lstat.mtimeMs,
        mode: (lstat.mode & 0o777).toString(8).padStart(3, '0'),
      });
    } catch {
      // skip unreadable entries
    }
  }
  entries.sort((a, b) => {
    if (a.type === 'dir' && b.type !== 'dir') return -1;
    if (a.type !== 'dir' && b.type === 'dir') return 1;
    return a.name.localeCompare(b.name);
  });
  return { path: normalizedVirtual, entries };
}

export function readVmFile(virtualPath: string): { path: string; content: string; size: number; binary: boolean } {
  const { resolved, normalizedVirtual } = resolveVmPath(virtualPath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error('Target path is not a regular file.');
  }
  if (stat.size > 2 * 1024 * 1024) {
    throw new Error('File exceeds 2 MB preview limit. Use Download instead.');
  }
  const buffer = fs.readFileSync(resolved);
  const sampleLen = Math.min(buffer.length, 4096);
  let binary = false;
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) {
      binary = true;
      break;
    }
  }
  return {
    path: normalizedVirtual,
    content: binary ? '' : buffer.toString('utf8'),
    size: stat.size,
    binary,
  };
}

export function writeVmFile(virtualPath: string, content: string): { path: string; size: number } {
  const { resolved, normalizedVirtual } = resolveVmPath(virtualPath);
  if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
    throw new Error('File exceeds 2 MB text write limit.');
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf8');
  return { path: normalizedVirtual, size: Buffer.byteLength(content, 'utf8') };
}

export function uploadVmFile(dirVirtualPath: string, filename: string, base64Data: string): { path: string; size: number } {
  const safeName = path.basename(String(filename || '').replaceAll('\0', ''));
  if (!safeName || safeName === '.' || safeName === '..') {
    throw new Error('Invalid filename.');
  }
  const targetVirtual = path.posix.join(dirVirtualPath || '/root', safeName);
  const { resolved, normalizedVirtual } = resolveVmPath(targetVirtual);
  const buffer = Buffer.from(base64Data, 'base64');
  if (buffer.length > 25 * 1024 * 1024) {
    throw new Error('Upload exceeds 25 MB limit.');
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, buffer);
  return { path: normalizedVirtual, size: buffer.length };
}

export function mkdirVmDir(virtualPath: string): { path: string } {
  const { resolved, normalizedVirtual } = resolveVmPath(virtualPath);
  fs.mkdirSync(resolved, { recursive: true });
  return { path: normalizedVirtual };
}

export function deleteVmPath(virtualPath: string): { path: string } {
  const { resolved, normalizedVirtual } = resolveVmPath(virtualPath);
  if (PROTECTED_VM_PATHS.has(normalizedVirtual)) {
    throw new Error(`Protected system path cannot be deleted: ${normalizedVirtual}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  return { path: normalizedVirtual };
}
