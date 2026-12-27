import {
  Database,
  Download,
  ExternalLink,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal as TerminalIcon,
} from 'lucide-react';
import { useState } from 'react';
import { formatBytes, type OpencodeServerState, type OpencodeState } from '../types';

interface OpencodeWebPaneProps {
  active: boolean;
  opencode?: OpencodeState;
  serverState?: OpencodeServerState;
  busy: boolean;
  onInstallOpencode: () => void;
  onCancelInstall: () => void;
  onStartServer: (scope?: 'host' | 'vm') => void;
  onStopServer: () => void;
  onRestartServer: (scope?: 'host' | 'vm') => void;
  onDbBackup: () => void;
  onDbRestore: (force: boolean) => void;
  onSwitchToTerminal: () => void;
}

export function OpencodeWebPane({
  active,
  opencode,
  serverState,
  busy,
  onInstallOpencode,
  onCancelInstall,
  onStartServer,
  onStopServer,
  onRestartServer,
  onDbBackup,
  onDbRestore,
  onSwitchToTerminal,
}: OpencodeWebPaneProps) {
  const [frameKey, setFrameKey] = useState(0);
  const installed = Boolean(opencode?.installed);
  const serverStatus = serverState?.status || 'stopped';
  const currentScope: 'host' | 'vm' = serverState?.scope || 'host';
  const mountPath = serverState?.mountPath || '/opencode-ui/';
  const logs = serverState?.logs || [];
  const dbBackup = opencode?.dbBackup;
  const dbBusy = Boolean(dbBackup?.busy);

  return (
    <div
      className={`absolute inset-0 flex flex-col bg-[#090C10] ${
        active ? 'visible z-10' : 'invisible pointer-events-none z-0'
      }`}
    >
      {/* Compact utility bar */}
      <div className="shrink-0 h-9 px-3 border-b border-slate-800/70 bg-[#0B0F15] flex items-center justify-between gap-3 text-[11px] text-slate-400">
        <div className="flex items-center gap-2 min-w-0 truncate">
          <span className="font-medium text-slate-200 whitespace-nowrap">OpenCode WebUI</span>
          <span aria-hidden="true">·</span>
          <span
            className={`font-mono whitespace-nowrap ${
              serverStatus === 'running'
                ? 'text-emerald-400'
                : serverStatus === 'starting'
                  ? 'text-amber-400'
                  : serverStatus === 'error'
                    ? 'text-red-400'
                    : 'text-slate-500'
            }`}
          >
            {serverStatus === 'running'
              ? `Aktif${serverState?.version ? ` ${serverState.version}` : ''}`
              : serverStatus === 'starting'
                ? 'Memulai...'
                : serverStatus === 'error'
                  ? 'Gagal'
                  : 'Berhenti'}
          </span>
          {serverStatus === 'running' && (
            <>
              <span aria-hidden="true" className="hidden sm:inline">
                ·
              </span>
              <span className="hidden sm:inline font-mono text-slate-400 truncate">
                {currentScope === 'host' ? 'Host (luar PRoot)' : 'VM (dalam PRoot)'}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {installed && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const nextScope = currentScope === 'host' ? 'vm' : 'host';
                if (serverStatus === 'running' || serverStatus === 'starting') {
                  onRestartServer(nextScope);
                } else {
                  onStartServer(nextScope);
                }
              }}
              title="Ganti cakupan akses OpenCode antara Host (di luar PRoot) dan VM (di dalam PRoot)"
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-800 hover:bg-slate-800 disabled:opacity-50 text-slate-300 transition-colors cursor-pointer whitespace-nowrap font-mono"
            >
              <span>{currentScope === 'host' ? 'Mode: Host' : 'Mode: VM'}</span>
            </button>
          )}
          {serverStatus === 'running' && (
            <>
              <button
                type="button"
                onClick={() => setFrameKey((k) => k + 1)}
                title="Muat ulang WebUI"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="w-3 h-3" />
                <span className="hidden sm:inline">Muat ulang</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => onRestartServer()}
                title="Restart opencode serve"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 disabled:opacity-50 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="w-3 h-3" />
                <span className="hidden sm:inline">Restart</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={onStopServer}
                title="Hentikan opencode serve"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-red-950/60 disabled:opacity-50 text-red-300 hover:text-red-200 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Square className="w-3 h-3" />
                <span className="hidden sm:inline">Stop</span>
              </button>
              <a
                href={mountPath}
                target="_blank"
                rel="noopener noreferrer"
                title="Buka OpenCode WebUI di tab penuh"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors whitespace-nowrap"
              >
                <ExternalLink className="w-3 h-3" />
                <span className="hidden sm:inline">Tab Penuh</span>
              </a>
            </>
          )}
          {installed && serverStatus !== 'running' && serverStatus !== 'starting' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onStartServer()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-medium transition-colors cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3 h-3" />
              Jalankan
            </button>
          )}
        </div>
      </div>

      {/* DB session backup / restore bar */}
      {installed && (
        <div className="shrink-0 px-3 py-2 border-b border-slate-800/80 bg-[#0D1219] text-xs space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="inline-flex items-center gap-1.5 text-slate-300 min-w-0">
              <Database className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span className="truncate">
                DB: {dbBackup?.archiveExists ? `${formatBytes(dbBackup.archiveBytes || 0)}${dbBackup.archiveUpdatedAt ? ` · ${new Date(dbBackup.archiveUpdatedAt).toLocaleString()}` : ''}` : 'belum ada arsip'}
                {dbBackup?.liveDbPath ? ` · live ${dbBackup.liveDbExists ? 'ada' : 'belum ada'} (${dbBackup.liveDbPath})` : ''}
                {dbBackup?.repoIsGit === false ? ' · lokal saja (non-git)' : ''}
              </span>
            </span>
            <span className="flex items-center gap-1.5 ml-auto shrink-0">
              <button
                type="button"
                disabled={busy || dbBusy || dbBackup?.liveDbExists === false}
                onClick={onDbBackup}
                title={
                  dbBackup?.liveDbExists === false
                    ? 'Belum ada opencode.db live. Jalankan OpenCode sekali terlebih dahulu.'
                    : 'Backup online DB sesi OpenCode ke opencode.db.bak (commit + push bila repo git tersedia)'
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-medium transition-colors cursor-pointer whitespace-nowrap"
              >
                <Database className="w-3 h-3" />
                Backup DB
              </button>
              <button
                type="button"
                disabled={busy || dbBusy || !dbBackup?.archiveExists || serverStatus === 'running' || serverStatus === 'starting'}
                onClick={() => onDbRestore(false)}
                title={
                  !dbBackup?.archiveExists
                    ? 'Belum ada arsip opencode.db.bak'
                    : serverStatus === 'running' || serverStatus === 'starting'
                      ? 'Hentikan serve terlebih dahulu'
                      : 'Pulihkan DB dari arsip opencode.db.bak (DB live yang valid tetap dipertahankan)'
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 hover:bg-slate-800 disabled:opacity-50 text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
              >
                Restore DB
              </button>
              <button
                type="button"
                disabled={busy || dbBusy || !dbBackup?.archiveExists || serverStatus === 'running' || serverStatus === 'starting'}
                onClick={() => onDbRestore(true)}
                title={
                  !dbBackup?.archiveExists
                    ? 'Belum ada arsip opencode.db.bak'
                    : serverStatus === 'running' || serverStatus === 'starting'
                      ? 'Hentikan serve terlebih dahulu'
                      : 'Paksa timpa DB live dari arsip (DB lama dipindah ke *.pre-restore-*)'
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-amber-900/70 hover:bg-amber-950/60 disabled:opacity-50 text-amber-300 transition-colors cursor-pointer whitespace-nowrap"
              >
                Paksa Restore
              </button>
            </span>
          </div>
          {dbBusy && <div className="text-amber-400">Backup/restore berjalan...</div>}
          {!dbBusy && dbBackup?.error && <div className="text-red-400 break-words">{dbBackup.error}</div>}
          {!dbBusy && dbBackup?.lastResult && <div className="text-emerald-400 break-words">{dbBackup.lastResult}</div>}
          {dbBackup && dbBackup.output.length > 0 && (dbBusy || dbBackup.error || dbBackup.lastResult) && (
            <div className="rounded border border-slate-800 bg-[#090C10] px-2 py-1 font-mono text-[10px] leading-relaxed text-slate-400 max-h-20 overflow-y-auto console-scroll">
              {dbBackup.output.slice(-6).map((line, idx) => (
                <div key={`${idx}-${line}`} className="break-words">
                  {line}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-h-0 relative overflow-hidden">
        {!installed ? (
          <div className="h-full w-full flex items-center justify-center p-6">
            <div className="w-full max-w-md space-y-5 text-center">
              <div className="space-y-2">
                <h2
                  className="text-xl font-semibold tracking-tight text-slate-50"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  OpenCode WebUI
                </h2>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Pasang OpenCode CLI secara on-demand di dalam VM Ubuntu 22.04 untuk menjalankan antarmuka web bawaan{' '}
                  <code className="font-mono text-slate-200 text-xs">opencode serve</code>.
                </p>
              </div>

              {opencode?.installing ? (
                <div className="space-y-2.5 text-left">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-amber-400 font-medium">
                      {opencode.phase === 'fetching-release'
                        ? 'Mengecek rilis terbaru...'
                        : opencode.phase === 'downloading'
                          ? `Mengunduh OpenCode (${opencode.progress}%)`
                          : opencode.phase === 'extracting'
                            ? 'Mengekstrak binary...'
                            : 'Mengonfigurasi...'}
                    </span>
                    <span className="font-mono text-slate-400 tabular-nums">
                      {opencode.totalBytes > 0
                        ? `${formatBytes(opencode.downloadedBytes)} / ${formatBytes(opencode.totalBytes)}`
                        : `${opencode.progress}%`}
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden">
                    <div
                      className="h-full bg-emerald-500 transition-all duration-200"
                      style={{ width: `${Math.max(4, Math.min(100, opencode.progress))}%` }}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={onCancelInstall}
                    className="w-full py-2 rounded-md border border-red-900/70 hover:bg-red-950/60 text-xs font-medium text-red-300 transition-colors cursor-pointer"
                  >
                    Batalkan
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  {opencode?.error && <p className="text-xs text-red-400 leading-snug">{opencode.error}</p>}
                  <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5">
                    <button
                      type="button"
                      onClick={onInstallOpencode}
                      className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white transition-colors cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Pasang OpenCode {opencode?.targetVersion || 'v2.5.1'} (~128 MB)
                    </button>
                    <button
                      type="button"
                      onClick={onSwitchToTerminal}
                      className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                    >
                      <TerminalIcon className="w-3.5 h-3.5" />
                      Kembali ke Shell
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : serverStatus === 'running' ? (
          <iframe
            key={frameKey}
            src={mountPath}
            title="OpenCode Default WebUI"
            className="w-full h-full border-0 bg-[#0d0d0d]"
            allow="clipboard-read; clipboard-write"
          />
        ) : serverStatus === 'starting' ? (
          <div className="h-full w-full flex items-center justify-center p-6">
            <div className="w-full max-w-lg space-y-4">
              <div className="flex items-center justify-center gap-2.5 text-sm text-slate-200">
                <Loader2 className="w-4 h-4 text-emerald-400 animate-spin" />
                <span>Menjalankan server bawaan OpenCode...</span>
              </div>
              {logs.length > 0 && (
                <div className="rounded-md border border-slate-800 bg-[#0B0F15] p-3 max-h-48 overflow-y-auto console-scroll font-mono text-[11px] leading-relaxed text-slate-400 space-y-0.5">
                  {logs.slice(-12).map((entry, idx) => (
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
              <div className="space-y-2">
                <h2
                  className="text-xl font-semibold tracking-tight text-slate-50"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  OpenCode WebUI Default
                </h2>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Jalankan antarmuka web resmi bawaan <code className="font-mono text-slate-200 text-xs">opencode serve</code>{' '}
                  langsung di host (mengakses direktori di luar PRoot dan rootfs VM) atau di dalam VM PRoot.
                </p>
              </div>

              {serverState?.error && (
                <div className="rounded-md border border-red-900/70 bg-red-950/40 px-3 py-2 text-xs text-red-300 text-left">
                  {serverState.error}
                </div>
              )}

              <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onStartServer('host')}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white transition-colors cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  Jalankan OpenCode WebUI
                </button>
                <button
                  type="button"
                  onClick={onSwitchToTerminal}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                >
                  <TerminalIcon className="w-3.5 h-3.5" />
                  Kembali ke Shell
                </button>
              </div>

              {logs.length > 0 && (
                <div className="rounded-md border border-slate-800 bg-[#0B0F15] p-3 max-h-40 overflow-y-auto console-scroll text-left font-mono text-[11px] leading-relaxed text-slate-400 space-y-0.5">
                  {logs.slice(-10).map((entry, idx) => (
                    <div key={`${entry.ts}-${idx}`} className="break-words">
                      {entry.line}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
