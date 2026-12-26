import {
  Archive,
  Check,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal as TerminalIcon,
} from 'lucide-react';
import { useState } from 'react';
import { formatBytes, type KasmvncState } from '../types';

interface KasmVncPaneProps {
  active: boolean;
  kasmvnc?: KasmvncState;
  busy: boolean;
  onInstall: (opts: { kasmUser: string; kasmPass: string; routeName: string; skipTunnel: boolean }) => void;
  onCancelInstall: () => void;
  onStartServer: (opts?: { kasmUser?: string; kasmPass?: string; skipTunnel?: boolean }) => void;
  onStopServer: () => void;
  onUnlockProxy: (kasmUser: string, kasmPass: string) => void;
  onResetPassword: (kasmUser?: string, kasmPass?: string) => Promise<string | null>;
  onBackupFirefox: (push: boolean) => void;
  onRestoreFirefox: (force: boolean) => void;
  onSyncRepo: () => void;
  onViewScript: () => void;
  onSwitchToTerminal: () => void;
}

function generateClientPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

function formatKasmPhase(phase?: KasmvncState['phase'], step = 0): string {
  switch (phase) {
    case 'preparing':
      return `Langkah ${step || 1}/8 · Persiapan sistem & prasyarat...`;
    case 'installing-kasmvnc':
      return `Langkah ${step || 2}/8 · Mengunduh & memasang KasmVNC...`;
    case 'installing-xfce':
      return `Langkah ${step || 3}/8 · Memasang desktop XFCE ringan...`;
    case 'configuring':
      return `Langkah ${step || 4}/8 · Konfigurasi user & kasmvnc.yaml...`;
    case 'installing-firefox':
      return `Langkah ${step || 6}/8 · Mengunduh Firefox resmi Mozilla...`;
    case 'starting-vnc':
      return `Langkah ${step || 7}/8 · Menjalankan display :1 (port 8444)...`;
    case 'starting-tunnel':
      return `Langkah ${step || 8}/8 · Membuat URL publik OpenTunnel...`;
    case 'done':
      return 'KasmVNC + XFCE + Firefox terpasang';
    case 'error':
      return 'Instalasi gagal';
    default:
      return 'Siap dipasang';
  }
}

export function KasmVncPane({
  active,
  kasmvnc,
  busy,
  onInstall,
  onCancelInstall,
  onStartServer,
  onStopServer,
  onUnlockProxy,
  onResetPassword,
  onBackupFirefox,
  onRestoreFirefox,
  onSyncRepo,
  onViewScript,
  onSwitchToTerminal,
}: KasmVncPaneProps) {
  const [frameKey, setFrameKey] = useState(0);
  const [kasmUser, setKasmUser] = useState('kasm');
  // Mulai kosong: password wajib diketik manual (gerbang untuk
  // deployment public) dan diverifikasi ke secret server
  // KASMVNC_PASSWORD bila di-set. Tombol "Acak Baru" tetap tersedia
  // untuk generate yang terlihat di form.
  const [kasmPass, setKasmPass] = useState('');
  const [routeName, setRouteName] = useState('kasmvnc');
  const [enableTunnel, setEnableTunnel] = useState(true);
  const [unlockPass, setUnlockPass] = useState('');
  const [sessionPass, setSessionPass] = useState<string | null>(null);
  const [showPassPanel, setShowPassPanel] = useState(false);
  const [showFirefoxPanel, setShowFirefoxPanel] = useState(false);
  const [newPassInput, setNewPassInput] = useState('');
  const [copiedKey, setCopiedKey] = useState<'url' | 'pass' | null>(null);

  const installed = Boolean(kasmvnc?.installed);
  const installing = Boolean(kasmvnc?.installing);
  const serverStatus = kasmvnc?.serverStatus || 'stopped';
  const mountPath = kasmvnc?.mountPath || '/kasmvnc-ui/';
  const logs = kasmvnc?.logs || [];
  const publicUrl = kasmvnc?.publicUrl || null;
  const effectiveUser = kasmvnc?.kasmUser || kasmUser || 'kasm';

  const copyValue = async (key: 'url' | 'pass', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // ignore clipboard errors inside iframe
    }
  };

  const firefoxBackup = kasmvnc?.firefoxBackup;
  const firefoxBusy = Boolean(firefoxBackup?.busy);

  const handleRestoreClick = (force: boolean) => {
    const message = force
      ? 'Paksa pulihkan profil Firefox dari arsip backup? Profil aktif saat ini TIDAK dihapus — dipindah ke folder *.pre-restore-<timestamp>. Desktop harus berhenti.'
      : 'Pulihkan profil Firefox dari arsip backup? Bila profil aktif sudah valid, profil itu tetap dipertahankan (hanya profil kosong/hilang yang diganti). Desktop harus berhenti.';
    if (window.confirm(message)) {
      onRestoreFirefox(force);
    }
  };

  const handleSyncRepoClick = () => {
    if (
      window.confirm(
        'Sync repo sekarang? Script akan fetch upstream lalu git reset --hard + clean -fd (perubahan lokal yang belum di-commit dibuang). Bila bukan git checkout, sync dilewati dengan aman.',
      )
    ) {
      onSyncRepo();
    }
  };

  const handleApplyNewPassword = async (customPass?: string) => {
    const updated = await onResetPassword(effectiveUser, customPass);
    if (updated) {
      setSessionPass(updated);
      setNewPassInput('');
      setFrameKey((k) => k + 1);
    }
  };

  return (
    <div
      className={`absolute inset-0 flex flex-col bg-[#090C10] ${
        active ? 'visible z-10' : 'invisible pointer-events-none z-0'
      }`}
    >
      {/* Compact utility bar */}
      <div className="shrink-0 h-9 px-3 border-b border-slate-800/70 bg-[#0B0F15] flex items-center justify-between gap-3 text-[11px] text-slate-400">
        <div className="flex items-center gap-2 min-w-0 truncate">
          <span className="font-medium text-slate-200 whitespace-nowrap">Desktop XFCE</span>
          <span aria-hidden="true">·</span>
          <span
            className={`font-mono whitespace-nowrap ${
              serverStatus === 'running'
                ? 'text-emerald-400'
                : serverStatus === 'starting' || installing
                  ? 'text-amber-400'
                  : serverStatus === 'error'
                    ? 'text-red-400'
                    : 'text-slate-500'
            }`}
          >
            {installing
              ? `Memasang ${kasmvnc?.step || 1}/8`
              : serverStatus === 'running'
                ? `KasmVNC :${kasmvnc?.display || 1}`
                : serverStatus === 'starting'
                  ? 'Memulai...'
                  : serverStatus === 'error'
                    ? 'Gagal'
                    : 'Berhenti'}
          </span>
          {publicUrl && (
            <>
              <span aria-hidden="true" className="hidden md:inline">
                ·
              </span>
              <a
                href={publicUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="hidden md:inline-flex items-center gap-1 font-mono text-emerald-400 hover:underline truncate"
              >
                {publicUrl}
                <ExternalLink className="w-2.5 h-2.5 shrink-0" />
              </a>
            </>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {publicUrl && (
            <button
              type="button"
              onClick={() => void copyValue('url', publicUrl)}
              title="Salin URL OpenTunnel"
              className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
            >
              {copiedKey === 'url' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              <span className="hidden sm:inline">{copiedKey === 'url' ? 'Tersalin' : 'URL'}</span>
            </button>
          )}
          {installed && !installing && (
            <button
              type="button"
              onClick={() => setShowPassPanel((v) => !v)}
              title="Lihat atau atur ulang password KasmVNC"
              className={`inline-flex items-center gap-1 px-2 py-1 rounded transition-colors cursor-pointer whitespace-nowrap ${
                showPassPanel
                  ? 'bg-slate-800 text-emerald-300'
                  : 'hover:bg-slate-800 text-slate-400 hover:text-slate-100'
              }`}
            >
              <KeyRound className="w-3 h-3" />
              <span className="hidden sm:inline">Password</span>
            </button>
          )}
          {installed && !installing && (
            <button
              type="button"
              onClick={() => setShowFirefoxPanel((v) => !v)}
              title="Backup, restore profil Firefox & sync repo"
              className={`inline-flex items-center gap-1 px-2 py-1 rounded transition-colors cursor-pointer whitespace-nowrap ${
                showFirefoxPanel
                  ? 'bg-slate-800 text-emerald-300'
                  : 'hover:bg-slate-800 text-slate-400 hover:text-slate-100'
              }`}
            >
              {firefoxBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Archive className="w-3 h-3" />}
              <span className="hidden sm:inline">Firefox</span>
            </button>
          )}
          {installed && serverStatus === 'running' && (
            <>
              <button
                type="button"
                onClick={() => setFrameKey((k) => k + 1)}
                title="Muat ulang tampilan KasmVNC"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="w-3 h-3" />
                <span className="hidden sm:inline">Muat ulang</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={onStopServer}
                title="Hentikan vncserver :1"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-red-950/60 disabled:opacity-50 text-red-300 hover:text-red-200 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Square className="w-3 h-3" />
                <span className="hidden sm:inline">Stop</span>
              </button>
              <a
                href={mountPath}
                target="_blank"
                rel="noopener noreferrer"
                title="Buka KasmVNC di tab penuh"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors whitespace-nowrap"
              >
                <ExternalLink className="w-3 h-3" />
                <span className="hidden sm:inline">Tab Penuh</span>
              </a>
            </>
          )}
          {installed && !installing && serverStatus !== 'running' && serverStatus !== 'starting' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onStartServer({ skipTunnel: !enableTunnel })}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-medium transition-colors cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3 h-3" />
              Jalankan
            </button>
          )}
        </div>
      </div>

      {/* Password quick bar */}
      {installed && !installing && showPassPanel && (
        <div className="shrink-0 px-3 py-2 border-b border-slate-800/80 bg-[#0D1219] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-slate-400">
              User: <code className="font-mono text-slate-100">{effectiveUser}</code>
            </span>
            {sessionPass ? (
              <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#090C10] border border-slate-800">
                <span className="text-slate-400">Pass:</span>
                <code className="font-mono text-emerald-300 select-all">{sessionPass}</code>
                <button
                  type="button"
                  onClick={() => void copyValue('pass', sessionPass)}
                  className="text-slate-400 hover:text-slate-100 cursor-pointer"
                  title="Salin password"
                >
                  {copiedKey === 'pass' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                </button>
              </div>
            ) : (
              <span className="text-slate-500">Password tidak tersimpan di sesi ini — buat baru di samping.</span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={newPassInput}
              onChange={(e) => setNewPassInput(e.target.value)}
              placeholder="Password baru (opsional)"
              className="w-40 px-2 py-1 rounded bg-[#090C10] border border-slate-800 text-[11px] font-mono text-slate-100 focus:outline-none focus:border-emerald-500/70"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleApplyNewPassword(newPassInput.trim() || undefined)}
              className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-[11px] font-medium text-white cursor-pointer whitespace-nowrap"
            >
              {newPassInput.trim() ? 'Terapkan' : 'Buat Acak Baru'}
            </button>
          </div>
        </div>
      )}

      {/* Firefox backup / restore / sync panel */}
      {installed && !installing && showFirefoxPanel && (
        <div className="shrink-0 px-3 py-2 border-b border-slate-800/80 bg-[#0D1219] text-xs space-y-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-400">
            <span>
              Arsip:{' '}
              <code className="font-mono text-slate-100">
                {firefoxBackup?.archiveExists
                  ? `${formatBytes(firefoxBackup.archiveBytes || 0)}${
                      firefoxBackup.archiveUpdatedAt
                        ? ` · ${new Date(firefoxBackup.archiveUpdatedAt).toLocaleString()}`
                        : ''
                    }`
                  : 'belum ada (firefox-profile.tar.gz)'}
              </code>
            </span>
            <span>
              Profil live:{' '}
              <code className="font-mono text-slate-100">
                {firefoxBackup?.liveProfileExists
                  ? `ada (${firefoxBackup.liveProfileDir})`
                  : `belum ada (${firefoxBackup?.liveProfileDir || '-'})`}
              </code>
            </span>
            <span>
              Repo git: <code className="font-mono text-slate-100">{firefoxBackup?.repoIsGit ? 'ya' : 'tidak'}</code>
            </span>
            <span>
              GH_TOKEN:{' '}
              <code className="font-mono text-slate-100">{firefoxBackup?.hasGhToken ? 'ada' : 'tidak ada'}</code>
            </span>
            {firefoxBackup?.lastBackupAt && (
              <span>
                Backup terakhir sesi ini:{' '}
                <code className="font-mono text-slate-100">
                  {new Date(firefoxBackup.lastBackupAt).toLocaleString()}
                </code>
              </span>
            )}
          </div>

          {firefoxBusy && (
            <div className="flex items-center gap-2 text-amber-300">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>
                {firefoxBackup?.action === 'backup'
                  ? 'Membackup profil Firefox...'
                  : firefoxBackup?.action === 'restore'
                    ? 'Memulihkan profil Firefox...'
                    : 'Sync repo berjalan...'}
              </span>
            </div>
          )}
          {firefoxBackup?.lastResult && !firefoxBusy && (
            <p className="text-emerald-300 break-words">{firefoxBackup.lastResult}</p>
          )}
          {firefoxBackup?.error && !firefoxBusy && <p className="text-red-300 break-words">{firefoxBackup.error}</p>}
          {firefoxBackup && firefoxBackup.output.length > 0 && (
            <div className="rounded border border-slate-800 bg-[#090C10] px-2 py-1.5 font-mono text-[10px] leading-relaxed text-slate-400 max-h-28 overflow-y-auto console-scroll">
              {firefoxBackup.output.map((line, idx) => (
                <div key={`${idx}-${line}`} className="break-words">
                  {line}
                </div>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy || firefoxBusy || !firefoxBackup?.liveProfileExists}
              onClick={() => onBackupFirefox(true)}
              title="Backup profil Firefox, commit arsipnya & push ke GitHub (butuh git checkout + GH_TOKEN)"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-[11px] font-medium text-white cursor-pointer whitespace-nowrap"
            >
              <Archive className="w-3 h-3" />
              Backup + Push
            </button>
            <button
              type="button"
              disabled={busy || firefoxBusy || !firefoxBackup?.liveProfileExists}
              onClick={() => onBackupFirefox(false)}
              title="Backup profil Firefox ke firefox-profile.tar.gz lokal saja, tanpa commit/push"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-slate-700 hover:bg-slate-800 disabled:opacity-50 text-[11px] font-medium text-slate-200 cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3 h-3" />
              Backup Lokal
            </button>
            <button
              type="button"
              disabled={busy || firefoxBusy || !firefoxBackup?.archiveExists || serverStatus === 'running' || serverStatus === 'starting'}
              onClick={() => handleRestoreClick(false)}
              title="Pulihkan dari arsip; profil aktif yang valid tetap dipertahankan"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-slate-700 hover:bg-slate-800 disabled:opacity-50 text-[11px] font-medium text-slate-200 cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3 h-3" />
              Pulihkan
            </button>
            <button
              type="button"
              disabled={busy || firefoxBusy || !firefoxBackup?.archiveExists || serverStatus === 'running' || serverStatus === 'starting'}
              onClick={() => handleRestoreClick(true)}
              title="Paksa timpa profil aktif dari arsip (profil lama dipindah ke *.pre-restore-*)"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-amber-900/70 hover:bg-amber-950/60 disabled:opacity-50 text-[11px] font-medium text-amber-300 cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3 h-3" />
              Paksa Pulihkan
            </button>
            <button
              type="button"
              disabled={busy || firefoxBusy}
              onClick={handleSyncRepoClick}
              title="Fetch upstream lalu reset --hard + clean -fd (scripts/sync-repo.sh)"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-slate-700 hover:bg-slate-800 disabled:opacity-50 text-[11px] font-medium text-slate-200 cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className="w-3 h-3" />
              Sync Repo
            </button>
          </div>
          <p className="text-[11px] text-slate-500 leading-relaxed">
            Arsip berisi password &amp; cookie Firefox — repo GitHub tujuan backup <strong>harus private</strong>. Restore
            tanpa paksa tidak menimpa profil yang sudah valid; backup otomatis lokal dibuat saat desktop dihentikan (
            <code className="font-mono">FIREFOX_BACKUP=0</code> untuk mematikan).
          </p>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-h-0 relative overflow-hidden">
        {installing ? (
          <div className="h-full w-full flex items-center justify-center p-6 overflow-y-auto">
            <div className="w-full max-w-xl space-y-4">
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-slate-100">
                    {formatKasmPhase(kasmvnc?.phase, kasmvnc?.step)}
                  </span>
                  <span className="font-mono text-xs tabular-nums text-emerald-400">{kasmvnc?.progress || 0}%</span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden">
                  <div
                    className="h-full bg-emerald-500 transition-all duration-300"
                    style={{ width: `${Math.max(4, Math.min(100, kasmvnc?.progress || 4))}%` }}
                  />
                </div>
              </div>

              {logs.length > 0 && (
                <div className="rounded-md border border-slate-800 bg-[#0B0F15] p-3 h-64 overflow-y-auto console-scroll font-mono text-[11px] leading-relaxed text-slate-300 space-y-0.5">
                  {logs.map((entry, idx) => (
                    <div key={`${entry.ts}-${idx}`} className="break-words">
                      {entry.line}
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => void copyValue('pass', kasmPass)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs text-slate-300 cursor-pointer"
                >
                  {copiedKey === 'pass' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey === 'pass' ? 'Password Tersalin' : `Salin Password (${kasmUser})`}
                </button>
                <button
                  type="button"
                  onClick={onCancelInstall}
                  className="px-4 py-1.5 rounded-md border border-red-900/70 hover:bg-red-950/60 text-xs font-medium text-red-300 transition-colors cursor-pointer"
                >
                  Batalkan
                </button>
              </div>
            </div>
          </div>
        ) : !installed ? (
          <div className="h-full w-full flex items-center justify-center p-6 overflow-y-auto">
            <div className="w-full max-w-lg space-y-5">
              <div className="space-y-1.5 text-center">
                <h2
                  className="text-xl font-semibold tracking-tight text-slate-50"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Desktop XFCE + Firefox (KasmVNC)
                </h2>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Pasang desktop Linux grafis secara on-demand di dalam VM Ubuntu 22.04: KasmVNC (port 8444), XFCE ringan,
                  Firefox resmi Mozilla, dan tunnel publik OpenTunnel opsional.
                </p>
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#0E131A] p-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label htmlFor="kasm-user" className="block text-xs text-slate-400">
                      Username KasmVNC
                    </label>
                    <input
                      id="kasm-user"
                      type="text"
                      value={kasmUser}
                      onChange={(e) => setKasmUser(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-[#090C10] border border-slate-800 text-xs font-mono text-slate-100 focus:outline-none focus:border-emerald-500/70"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="kasm-route" className="block text-xs text-slate-400">
                      Nama Route OpenTunnel
                    </label>
                    <input
                      id="kasm-route"
                      type="text"
                      value={routeName}
                      onChange={(e) => setRouteName(e.target.value)}
                      disabled={!enableTunnel}
                      className="w-full px-2.5 py-1.5 rounded-md bg-[#090C10] border border-slate-800 text-xs font-mono text-slate-100 disabled:opacity-45 focus:outline-none focus:border-emerald-500/70"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label htmlFor="kasm-pass" className="block text-xs text-slate-400">
                      Password KasmVNC
                    </label>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void copyValue('pass', kasmPass)}
                        className="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                      >
                        {copiedKey === 'pass' ? 'Tersalin' : 'Salin'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setKasmPass(generateClientPassword())}
                        className="text-[11px] text-emerald-400 hover:text-emerald-300 cursor-pointer"
                      >
                        Acak Baru
                      </button>
                    </div>
                  </div>
                  <input
                    id="kasm-pass"
                    type="text"
                    value={kasmPass}
                    onChange={(e) => setKasmPass(e.target.value)}
                    placeholder="Masukkan password manual untuk desktop"
                    className="w-full px-2.5 py-1.5 rounded-md bg-[#090C10] border border-slate-800 text-xs font-mono text-slate-100 focus:outline-none focus:border-emerald-500/70"
                  />
                  <p className="text-[11px] text-slate-500 leading-snug">
                    Aplikasi ini public — password ini gerbangnya agar desktop tidak dipakai sembarang orang. Password yang
                    sama wajib dimasukkan lagi tiap membuka sesi. Bila secret server{' '}
                    <code className="font-mono text-slate-300">KASMVNC_PASSWORD</code> sudah di-set (seperti GH_TOKEN), isinya harus sama dengan secret itu.
                    {kasmvnc?.hasSecretPassword ? ' Secret server saat ini terdeteksi aktif.' : ''}
                  </p>
                </div>

                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={enableTunnel}
                    onChange={(e) => setEnableTunnel(e.target.checked)}
                    className="rounded border-slate-700 bg-[#090C10] text-emerald-500"
                  />
                  <span>Buat URL publik HTTPS lewat OpenTunnel (port 8444)</span>
                </label>
              </div>

              {kasmvnc?.error && (
                <div className="rounded-md border border-red-900/70 bg-red-950/40 px-3 py-2 text-xs text-red-300">
                  {kasmvnc.error}
                </div>
              )}

              {logs.length > 0 && kasmvnc?.phase === 'error' && (
                <div className="rounded-md border border-slate-800 bg-[#0B0F15] p-3 max-h-40 overflow-y-auto console-scroll font-mono text-[11px] leading-relaxed text-slate-400 space-y-0.5">
                  {logs.slice(-15).map((entry, idx) => (
                    <div key={`${entry.ts}-${idx}`} className="break-words">
                      {entry.line}
                    </div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={busy || !kasmPass.trim()}
                  onClick={() => {
                    setSessionPass(kasmPass);
                    onInstall({
                      kasmUser,
                      kasmPass,
                      routeName,
                      skipTunnel: !enableTunnel,
                    });
                  }}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white transition-colors cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Pasang KasmVNC + XFCE + Firefox
                </button>
                <button
                  type="button"
                  onClick={onViewScript}
                  className="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                >
                  Lihat Skrip
                </button>
                <button
                  type="button"
                  onClick={onSwitchToTerminal}
                  className="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                >
                  <TerminalIcon className="w-3.5 h-3.5" />
                  Shell
                </button>
              </div>
            </div>
          </div>
        ) : serverStatus === 'running' ? (
          kasmvnc?.hasProxyAuth ? (
            <iframe
              key={frameKey}
              src={mountPath}
              title="KasmVNC XFCE Desktop"
              className="w-full h-full border-0 bg-[#090C10]"
              allow="clipboard-read; clipboard-write"
            />
          ) : (
            <div className="h-full w-full flex items-center justify-center p-6">
              <div className="w-full max-w-sm rounded-lg border border-slate-800 bg-[#0E131A] p-5 space-y-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                    <KeyRound className="w-4 h-4 text-emerald-400" />
                    Buka Kunci Sesi KasmVNC
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    KasmVNC aktif di port {kasmvnc?.port || 8444}. Masukkan password user{' '}
                    <code className="font-mono text-slate-200">{kasmvnc?.kasmUser || 'kasm'}</code> untuk menyambung.
                  </p>
                </div>
                <input
                  type="password"
                  value={unlockPass}
                  onChange={(e) => setUnlockPass(e.target.value)}
                  placeholder="Password KasmVNC"
                  className="w-full px-3 py-2 rounded-md bg-[#090C10] border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-emerald-500/70"
                />
                <p className="text-[11px] text-slate-500 leading-snug">
                  {kasmvnc?.hasSecretPassword ? (
                    <>Password harus sama dengan secret server <code className="font-mono text-slate-300">KASMVNC_PASSWORD</code>.</>
                  ) : (
                    'Masukkan password yang diset saat install desktop.'
                  )}
                </p>
                <button
                  type="button"
                  disabled={busy || !unlockPass.trim()}
                  onClick={() => {
                    setSessionPass(unlockPass);
                    onUnlockProxy(effectiveUser, unlockPass);
                  }}
                  className="w-full py-2 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white cursor-pointer"
                >
                  Sambungkan Desktop
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setShowPassPanel(true);
                    void handleApplyNewPassword();
                  }}
                  className="w-full py-2 rounded-md border border-slate-700 hover:bg-slate-800 disabled:opacity-50 text-xs font-medium text-slate-200 cursor-pointer"
                >
                  Lupa? Buat Password Baru & Masuk
                </button>
              </div>
            </div>
          )
        ) : serverStatus === 'starting' ? (
          <div className="h-full w-full flex items-center justify-center p-6">
            <div className="w-full max-w-md space-y-4 text-center">
              <div className="flex items-center justify-center gap-2 text-sm text-slate-200">
                <Loader2 className="w-4 h-4 text-emerald-400 animate-spin" />
                <span>Menjalankan vncserver :1 & XFCE...</span>
              </div>
              {logs.length > 0 && (
                <div className="rounded-md border border-slate-800 bg-[#0B0F15] p-3 max-h-40 overflow-y-auto console-scroll text-left font-mono text-[11px] text-slate-400 space-y-0.5">
                  {logs.slice(-10).map((entry, idx) => (
                    <div key={`${entry.ts}-${idx}`} className="break-words">
                      {entry.line}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="h-full w-full flex items-center justify-center p-6">
            <div className="w-full max-w-md space-y-4 text-center">
              <div className="space-y-1.5">
                <h2
                  className="text-xl font-semibold tracking-tight text-slate-50"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Desktop XFCE + Firefox Siap
                </h2>
                <p className="text-sm text-slate-400 leading-relaxed">
                  {kasmvnc?.firefoxVersion ? `${kasmvnc.firefoxVersion} · ` : ''}
                  Jalankan <code className="font-mono text-slate-200 text-xs">vncserver :1</code> untuk membuka sesi
                  desktop grafis di WebUI atau OpenTunnel.
                </p>
              </div>

              {kasmvnc?.error && (
                <div className="rounded-md border border-red-900/70 bg-red-950/40 px-3 py-2 text-xs text-red-300 text-left">
                  {kasmvnc.error}
                </div>
              )}

              <div className="w-full max-w-sm text-left space-y-1">
                <label htmlFor="kasm-start-pass" className="block text-xs text-slate-400">
                  Password KasmVNC (wajib untuk memulai desktop)
                </label>
                <input
                  id="kasm-start-pass"
                  type="password"
                  value={unlockPass}
                  onChange={(e) => setUnlockPass(e.target.value)}
                  placeholder="Masukkan password untuk memulai desktop"
                  className="w-full px-3 py-2 rounded-md bg-[#090C10] border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-emerald-500/70"
                />
                <p className="text-[11px] text-slate-500 leading-snug">
                  {kasmvnc?.hasSecretPassword ? (
                    <>Aplikasi ini public: password yang diketik di sini diverifikasi ke secret server <code className="font-mono text-slate-300">KASMVNC_PASSWORD</code> sebelum desktop dibuka.</>
                  ) : (
                    <>Aplikasi ini public. Set <code className="font-mono text-slate-300">KASMVNC_PASSWORD</code> seperti GH_TOKEN sebagai password acuan, lalu masukkan password yang sama di sini tiap memulai desktop.</>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={busy || !unlockPass.trim()}
                  onClick={() => {
                    setSessionPass(unlockPass.trim() || null);
                    onStartServer({ kasmPass: unlockPass.trim() || undefined, skipTunnel: !enableTunnel });
                  }}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white transition-colors cursor-pointer"
                >
                  <Monitor className="w-3.5 h-3.5" />
                  Jalankan Desktop
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setShowPassPanel(true);
                    void handleApplyNewPassword().then(() => onStartServer({ skipTunnel: !enableTunnel }));
                  }}
                  className="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-md border border-slate-700 hover:bg-slate-800 disabled:opacity-50 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  Buat Password Baru & Jalankan
                </button>
                <button
                  type="button"
                  onClick={onSwitchToTerminal}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                >
                  <TerminalIcon className="w-3.5 h-3.5" />
                  Kembali ke Shell
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
