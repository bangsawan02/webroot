import type { ITheme } from '@xterm/xterm';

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
  recommended: boolean;
  bundled?: boolean;
}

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
  phase:
    | 'idle'
    | 'preparing'
    | 'downloading-rootfs'
    | 'extracting'
    | 'downloading-proot'
    | 'configuring'
    | 'probing'
    | 'done'
    | 'error';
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

export interface SessionInfo {
  id: string;
  title: string;
  createdAt: number;
  cols: number;
  rows: number;
  engine: string;
  exited: boolean;
  exitCode: number | null;
  clients: number;
}

export interface OpencodeDbBackupState {
  archiveExists: boolean;
  archiveBytes: number;
  archiveUpdatedAt: string | null;
  liveDbPath: string;
  busy: boolean;
  action: 'backup' | 'restore' | null;
  lastResult: string | null;
  lastBackupAt: string | null;
  error: string | null;
  output: string[];
}

export interface OpencodeState {
  installed: boolean;
  installing: boolean;
  phase: 'idle' | 'fetching-release' | 'downloading' | 'extracting' | 'configuring' | 'done' | 'error';
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  version: string | null;
  targetVersion?: string;
  binarySizeBytes: number;
  assetName: string | null;
  error: string | null;
  repoUrl: string;
  dbBackup?: OpencodeDbBackupState;
}

export interface OpencodeServerLog {
  ts: number;
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
}

export interface OpencodeServerState {
  status: 'stopped' | 'starting' | 'running' | 'error';
  scope?: 'host' | 'vm';
  port: number;
  mountPath: string;
  version: string | null;
  startedAt: number | null;
  error: string | null;
  logs: OpencodeServerLog[];
}

export type KasmvncPhase =
  | 'idle'
  | 'preparing'
  | 'installing-kasmvnc'
  | 'installing-xfce'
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
  liveProfileDir: string;
  repoIsGit: boolean;
  hasGhToken: boolean;
  busy: boolean;
  action: FirefoxBackupAction | null;
  lastResult: string | null;
  lastBackupAt: string | null;
  error: string | null;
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
  firefoxBackup?: FirefoxBackupState;
}

export interface GitOnDemandLog {
  ts: number;
  line: string;
}

export interface GitOnDemandState {
  vmInstalled: boolean;
  gitInstalled: boolean;
  gitVersion: string | null;
  pythonInstalled?: boolean;
  pythonVersion?: string | null;
  aptUtilsInstalled?: boolean;
  gitDir: string;
  gitDirReady: boolean;
  busy: boolean;
  error: string | null;
  lastResult: string | null;
  logs: GitOnDemandLog[];
}

export interface AppAuthState {
  enabled: boolean;
  authenticated: boolean;
}

export interface VmStatus {
  installed: boolean;
  rootfsDir: string;
  repoUrl: string;
  meta: VmMetadata | null;
  install: InstallState;
  host: HostInfo;
  diskUsageBytes: number;
  distros: DistroOption[];
  opencode?: OpencodeState;
  opencodeServer?: OpencodeServerState;
  kasmvnc?: KasmvncState;
  gitOnDemand?: GitOnDemandState;
  sessions: SessionInfo[];
}

export interface VmFileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file' | 'symlink' | 'other';
  size: number;
  mtime: number;
  mode: string;
}

export interface ClientTab {
  id: string;
  title: string;
  exited: boolean;
  exitCode: number | null;
}

export type TermThemeId = 'obsidian' | 'slate' | 'solarized' | 'phosphor';

export interface TermThemePreset {
  id: TermThemeId;
  label: string;
  bg: string;
  theme: ITheme;
}

export const TERMINAL_THEMES: Record<TermThemeId, TermThemePreset> = {
  obsidian: {
    id: 'obsidian',
    label: 'Obsidian',
    bg: '#090C10',
    theme: {
      background: '#090C10',
      foreground: '#E2E8F0',
      cursor: '#10B981',
      cursorAccent: '#090C10',
      selectionBackground: 'rgba(16, 185, 129, 0.28)',
      black: '#1E293B',
      red: '#F87171',
      green: '#34D399',
      yellow: '#FBBF24',
      blue: '#60A5FA',
      magenta: '#C084FC',
      cyan: '#38BDF8',
      white: '#E2E8F0',
      brightBlack: '#64748B',
      brightRed: '#FCA5A5',
      brightGreen: '#6EE7B7',
      brightYellow: '#FDE68A',
      brightBlue: '#93C5FD',
      brightMagenta: '#D8B4FE',
      brightCyan: '#7DD3FC',
      brightWhite: '#F8FAFC',
    },
  },
  slate: {
    id: 'slate',
    label: 'Midnight Slate',
    bg: '#0F172A',
    theme: {
      background: '#0F172A',
      foreground: '#E5E7EB',
      cursor: '#38BDF8',
      cursorAccent: '#0F172A',
      selectionBackground: 'rgba(56, 189, 248, 0.28)',
      black: '#1E293B',
      red: '#FB7185',
      green: '#4ADE80',
      yellow: '#FACC15',
      blue: '#60A5FA',
      magenta: '#C084FC',
      cyan: '#22D3EE',
      white: '#E5E7EB',
      brightBlack: '#64748B',
      brightRed: '#FDA4AF',
      brightGreen: '#86EFAC',
      brightYellow: '#FEF08A',
      brightBlue: '#93C5FD',
      brightMagenta: '#E9D5FF',
      brightCyan: '#67E8F9',
      brightWhite: '#FFFFFF',
    },
  },
  solarized: {
    id: 'solarized',
    label: 'Solarized Dark',
    bg: '#002B36',
    theme: {
      background: '#002B36',
      foreground: '#93A1A1',
      cursor: '#2AA198',
      cursorAccent: '#002B36',
      selectionBackground: 'rgba(42, 161, 152, 0.30)',
      black: '#073642',
      red: '#DC322F',
      green: '#859900',
      yellow: '#B58900',
      blue: '#268BD2',
      magenta: '#D33682',
      cyan: '#2AA198',
      white: '#EEE8D5',
      brightBlack: '#586E75',
      brightRed: '#CB4B16',
      brightGreen: '#586E75',
      brightYellow: '#657B83',
      brightBlue: '#839496',
      brightMagenta: '#6C71C4',
      brightCyan: '#93A1A1',
      brightWhite: '#FDF6E3',
    },
  },
  phosphor: {
    id: 'phosphor',
    label: 'Classic Mono',
    bg: '#0A0D0A',
    theme: {
      background: '#0A0D0A',
      foreground: '#B7F0B1',
      cursor: '#4ADE80',
      cursorAccent: '#0A0D0A',
      selectionBackground: 'rgba(74, 222, 128, 0.25)',
      black: '#111A11',
      red: '#EF4444',
      green: '#4ADE80',
      yellow: '#A3E635',
      blue: '#34D399',
      magenta: '#6EE7B7',
      cyan: '#2DD4BF',
      white: '#D1FAE5',
      brightBlack: '#4B6B4B',
      brightGreen: '#86EFAC',
      brightWhite: '#ECFDF5',
    },
  },
};

export interface QuickCommand {
  id: string;
  label: string;
  description: string;
  command: string;
}

export const QUICK_COMMANDS: QuickCommand[] = [
  {
    id: 'sysinfo',
    label: 'Info Sistem',
    description: 'Cek versi Ubuntu, kernel, user, dan arsitektur',
    command: 'cat /etc/os-release && echo "---" && id && uname -a\n',
  },
  {
    id: 'apt-update',
    label: 'Update apt',
    description: 'Sinkronisasi indeks paket Ubuntu',
    command: 'apt-get update\n',
  },
  {
    id: 'install-basics',
    label: 'Install Tools Dasar',
    description: 'Pasang curl, wget, nano, git, dan ca-certificates',
    command: 'apt-get update && apt-get install -y curl wget nano git ca-certificates\n',
  },
  {
    id: 'git-on-demand',
    label: 'Git + Python On-Demand (VM)',
    description: 'Siapkan apt-utils, git, python3 + direktori /root/git + safe.directory di VM (otomatis jalan habis VM terpasang; script /usr/local/bin/on-demand-git.sh)',
    command:
      'test -x /usr/local/bin/on-demand-git.sh && sh /usr/local/bin/on-demand-git.sh || (mkdir -p /root/git && chmod 755 /root/git && (command -v git >/dev/null 2>&1 || (apt-get update && apt-get install -y git)) && (command -v python3 >/dev/null 2>&1 || apt-get install -y python3) && (git config --global --get-all safe.directory 2>/dev/null | grep -qxF /root/git || git config --global --add safe.directory /root/git) && git --version && python3 --version)\n',
  },
  {
    id: 'disk-usage',
    label: 'Cek Ruang Disk',
    description: 'Ukuran folder di root filesystem VM',
    command: 'df -h / && du -sh /* 2>/dev/null | sort -h | tail -n 12\n',
  },
  {
    id: 'mem-proc',
    label: 'RAM & Proses',
    description: 'Penggunaan memori dan daftar proses aktif',
    command: 'free -h && echo "---" && ps aux\n',
  },
  {
    id: 'net-check',
    label: 'Tes Koneksi',
    description: 'Uji DNS dan konektivitas keluar dari VM',
    command: 'cat /etc/resolv.conf && (command -v curl >/dev/null && curl -Is --max-time 5 https://github.com | head -n 3 || echo "curl belum terpasang")\n',
  },
  {
    id: 'opencode-run',
    label: 'Jalankan OpenCode',
    description: 'Buka coding agent OpenCode di terminal aktif',
    command: 'opencode\n',
  },
  {
    id: 'opencode-install-cli',
    label: 'Install OpenCode v2.5.1 (curl)',
    description: 'Jalankan installer resmi opencode.ai/install versi 2.5.1 di shell',
    command: 'apt-get update && apt-get install -y curl ca-certificates && VERSION=2.5.1 curl -fsSL https://opencode.ai/install | VERSION=2.5.1 bash\n',
  },
  {
    id: 'kasmvnc-status',
    label: 'Cek KasmVNC & OpenTunnel',
    description: 'Lihat sesi vncserver dan status tunnel OpenTunnel aktif',
    command: 'vncserver -list 2>/dev/null || echo "KasmVNC belum berjalan"; command -v opentunnel >/dev/null && opentunnel status || true\n',
  },
  {
    id: 'kasmvnc-logs',
    label: 'Log KasmVNC',
    description: 'Lihat 40 baris terakhir log sesi KasmVNC (~/.vnc/*.log)',
    command: 'tail -n 40 ~/.vnc/*.log 2>/dev/null || echo "Belum ada log KasmVNC"\n',
  },
  {
    id: 'clear',
    label: 'Bersihkan Layar',
    description: 'Kirim perintah clear ke terminal aktif',
    command: 'clear\n',
  },
];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val < 10 && idx > 0 ? val.toFixed(1) : Math.round(val)} ${units[idx]}`;
}

export function formatEngineLabel(engine?: string | null): string {
  if (engine === 'proot') return 'PRoot';
  if (engine === 'proot-noseccomp') return 'PRoot (no-seccomp)';
  if (engine === 'unshare-chroot') return 'unshare + chroot';
  return 'Auto';
}

export function formatInstallPhase(phase: InstallState['phase']): string {
  switch (phase) {
    case 'preparing':
      return 'Menyiapkan direktori...';
    case 'downloading-rootfs':
      return 'Mengunduh Ubuntu Base image...';
    case 'extracting':
      return 'Mengekstrak root filesystem...';
    case 'downloading-proot':
      return 'Memasang binary PRoot...';
    case 'configuring':
      return 'Mengonfigurasi DNS & shell...';
    case 'probing':
      return 'Menguji kompatibilitas runtime...';
    case 'done':
      return 'Instalasi selesai';
    case 'error':
      return 'Instalasi gagal';
    default:
      return 'Siap dipasang';
  }
}
