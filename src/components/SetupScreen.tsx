import { AlertCircle, CheckCircle2, Code2, ExternalLink, Loader2, Play, Square } from 'lucide-react';
import { useEffect, useRef } from 'react';
import {
  formatBytes,
  formatInstallPhase,
  type DistroId,
  type DistroOption,
  type EnginePreference,
  type HostInfo,
  type InstallState,
} from '../types';

interface SetupScreenProps {
  distros: DistroOption[];
  selectedDistro: DistroId;
  onSelectDistro: (id: DistroId) => void;
  enginePreference: EnginePreference;
  onSelectEngine: (pref: EnginePreference) => void;
  install: InstallState;
  host: HostInfo | null;
  rootfsDir: string;
  repoUrl: string;
  onStartInstall: () => void;
  onCancelInstall: () => void;
  onViewScript: () => void;
}

export function SetupScreen({
  distros,
  selectedDistro,
  onSelectDistro,
  enginePreference,
  onSelectEngine,
  install,
  host,
  rootfsDir,
  repoUrl,
  onStartInstall,
  onCancelInstall,
  onViewScript,
}: SetupScreenProps) {
  const logsEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [install.logs.length]);

  const showLogPane = install.installing || install.logs.length > 0;

  return (
    <div className="h-full w-full overflow-y-auto console-scroll bg-[#090C10]">
      <div className="min-h-full w-full max-w-4xl mx-auto px-5 py-8 md:px-10 md:py-12 flex flex-col justify-center">
        {/* Heading */}
        <div className="space-y-3 mb-8">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <a
              href={repoUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 hover:text-emerald-400 transition-colors"
            >
              foxytouxxx/freeroot
              <ExternalLink className="w-3 h-3" />
            </a>
            <span aria-hidden="true">·</span>
            <span>PRoot Userspace VM</span>
            {host && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {host.arch} ({host.archAlt})
                </span>
              </>
            )}
          </div>

          <h1
            className="text-3xl md:text-4xl font-semibold tracking-tight text-slate-50 leading-tight"
            style={{ fontFamily: 'var(--font-display)', textWrap: 'balance' }}
          >
            Jalankan VM Ubuntu 22.04 Jammy langsung di browser
          </h1>

          <p className="text-sm md:text-[15px] text-slate-400 max-w-2xl leading-relaxed">
            Archive Ubuntu 22.04.5 LTS Jammy, binary PRoot, dan shim kompatibilitas sudah dibundel di dalam repo dan
            diekstrak secara on-demand ke{' '}
            <code className="font-mono text-slate-200 text-xs">{rootfsDir}</code> saat Anda menekan Pasang &amp;
            Jalankan VM.
          </p>
        </div>

        {/* Bundled Jammy image info */}
        <div className="mb-6">
          {distros.map((d) => (
            <button
              key={d.id}
              type="button"
              disabled={install.installing}
              onClick={() => onSelectDistro(d.id)}
              className="w-full text-left p-4 rounded-lg border bg-[#101A17] border-emerald-500/70 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="text-sm font-semibold text-slate-100">
                  {d.label} ({d.codename})
                </span>
                <span className="text-xs font-mono tabular-nums text-emerald-300">
                  {d.bundled ? `Bundled · ~${d.approxDownloadMb} MB` : `~${d.approxDownloadMb} MB`}
                </span>
              </div>
              <div className="text-xs text-slate-400">{d.source}</div>
            </button>
          ))}
        </div>

        {/* Engine selector & actions */}
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-6 border-b border-slate-800/80">
          <div className="space-y-1.5">
            <label htmlFor="engine-select" className="block text-xs font-medium text-slate-400">
              Mode runtime
            </label>
            <select
              id="engine-select"
              value={enginePreference}
              disabled={install.installing}
              onChange={(e) => onSelectEngine(e.target.value as EnginePreference)}
              className="px-3 py-2 rounded-md bg-[#0E131A] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500/70"
            >
              <option value="auto">Otomatis (rekomendasi gVisor & Jammy)</option>
              <option value="proot-noseccomp">PRoot (no-seccomp)</option>
              <option value="proot">PRoot standar</option>
              <option value="unshare-chroot">unshare + chroot</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onViewScript}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-md border border-slate-800 bg-[#0E131A] hover:bg-slate-800/80 text-xs font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Code2 className="w-3.5 h-3.5 text-slate-400" />
              Lihat root.sh
            </button>

            {install.installing ? (
              <button
                type="button"
                onClick={onCancelInstall}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-md bg-red-600/90 hover:bg-red-500 text-xs font-semibold text-white transition-colors cursor-pointer whitespace-nowrap"
              >
                <Square className="w-3.5 h-3.5" />
                Batalkan
              </button>
            ) : (
              <button
                type="button"
                onClick={onStartInstall}
                className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition-colors cursor-pointer whitespace-nowrap"
              >
                <Play className="w-3.5 h-3.5" />
                Pasang & Jalankan VM
              </button>
            )}
          </div>
        </div>

        {/* Live installation progress and log output */}
        {showLogPane ? (
          <div className="mt-6 rounded-lg border border-slate-800 bg-[#0E131A] overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 min-w-0 text-xs">
                {install.installing && <Loader2 className="w-3.5 h-3.5 text-emerald-400 animate-spin shrink-0" />}
                {!install.installing && install.phase === 'error' && (
                  <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                )}
                {!install.installing && install.phase === 'done' && (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                )}
                <span className="font-medium text-slate-200 truncate">{formatInstallPhase(install.phase)}</span>
              </div>
              <div className="text-xs font-mono tabular-nums text-slate-400 shrink-0">
                {install.totalBytes > 0 && install.installing
                  ? `${formatBytes(install.downloadedBytes)} / ${formatBytes(install.totalBytes)} · `
                  : ''}
                {install.progress}%
              </div>
            </div>

            <div className="h-1.5 w-full bg-slate-900 overflow-hidden">
              <div
                className={`h-full transition-all duration-200 ${install.phase === 'error' ? 'bg-red-500' : 'bg-emerald-500'}`}
                style={{ width: `${Math.max(0, Math.min(100, install.progress))}%` }}
              />
            </div>

            <div className="max-h-60 overflow-y-auto console-scroll px-4 py-3 font-mono text-[11px] leading-relaxed space-y-1 bg-[#090C10]">
              {install.logs.map((entry, idx) => (
                <div
                  key={`${entry.ts}-${idx}`}
                  className={
                    entry.level === 'error'
                      ? 'text-red-400'
                      : entry.level === 'warn'
                        ? 'text-amber-400'
                        : entry.level === 'ok'
                          ? 'text-emerald-400'
                          : 'text-slate-300'
                  }
                >
                  <span className="text-slate-600 select-none mr-2">
                    {new Date(entry.ts).toLocaleTimeString('id-ID', { hour12: false })}
                  </span>
                  {entry.message}
                </div>
              ))}
              <div ref={logsEndRef} />
            </div>
          </div>
        ) : (
          host && (
            <div className="mt-6 grid grid-cols-2 sm:grid-cols-4 gap-y-3 gap-x-6 text-xs">
              <div>
                <div className="text-slate-500 mb-0.5">Host OS</div>
                <div className="text-slate-200 truncate">{host.osPrettyName}</div>
              </div>
              <div>
                <div className="text-slate-500 mb-0.5">Kernel</div>
                <div className="text-slate-200 font-mono truncate">{host.kernel}</div>
              </div>
              <div>
                <div className="text-slate-500 mb-0.5">RAM Tersedia</div>
                <div className="text-slate-200 font-mono tabular-nums">
                  {host.memoryFreeMb} / {host.memoryTotalMb} MB
                </div>
              </div>
              <div>
                <div className="text-slate-500 mb-0.5">Ruang /tmp</div>
                <div className="text-slate-200 font-mono tabular-nums">
                  {host.tmpFreeMb !== null ? `${(host.tmpFreeMb / 1024).toFixed(1)} GB` : '-'}
                </div>
              </div>
            </div>
          )
        )}
      </div>
    </div>
  );
}
