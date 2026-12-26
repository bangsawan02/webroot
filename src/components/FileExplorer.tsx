import {
  ArrowUp,
  Download,
  FilePlus,
  FileText,
  Folder,
  FolderPlus,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { formatBytes, type VmFileEntry } from '../types';

interface FileExplorerProps {
  installed: boolean;
  onOpenFile: (path: string) => void;
  refreshToken: number;
}

export function FileExplorer({ installed, onOpenFile, refreshToken }: FileExplorerProps) {
  const [cwd, setCwd] = useState('/root');
  const [entries, setEntries] = useState<VmFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingMode, setCreatingMode] = useState<'file' | 'dir' | null>(null);
  const [newName, setNewName] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadDir = useCallback(
    async (targetPath: string) => {
      if (!installed) {
        setEntries([]);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/files/list?path=${encodeURIComponent(targetPath)}`);
        const data = (await res.json()) as { path?: string; entries?: VmFileEntry[]; error?: string };
        if (!res.ok) {
          throw new Error(data.error || 'Gagal membaca folder.');
        }
        setCwd(data.path || targetPath);
        setEntries(data.entries || []);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Gagal membaca folder.');
      } finally {
        setLoading(false);
      }
    },
    [installed],
  );

  useEffect(() => {
    void loadDir(cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installed, refreshToken]);

  const goParent = () => {
    if (cwd === '/') return;
    const parts = cwd.split('/').filter(Boolean);
    parts.pop();
    const next = parts.length === 0 ? '/' : `/${parts.join('/')}`;
    void loadDir(next);
  };

  const handleCreate = async () => {
    const trimmed = newName.trim();
    if (!trimmed || !creatingMode) return;
    const target = cwd === '/' ? `/${trimmed}` : `${cwd}/${trimmed}`;
    setError(null);
    try {
      const endpoint = creatingMode === 'dir' ? '/api/files/mkdir' : '/api/files/write';
      const body = creatingMode === 'dir' ? { path: target } : { path: target, content: '' };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Operasi gagal.');
      setNewName('');
      setCreatingMode(null);
      await loadDir(cwd);
      if (creatingMode === 'file') {
        onOpenFile(target);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Operasi gagal.');
    }
  };

  const handleDelete = async (targetPath: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/files?path=${encodeURIComponent(targetPath)}`, {
        method: 'DELETE',
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menghapus.');
      setConfirmDelete(null);
      await loadDir(cwd);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus.');
    }
  };

  const handleUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      setError('Ukuran file maksimal 25 MB.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          const comma = result.indexOf(',');
          resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(new Error('Gagal membaca file lokal.'));
        reader.readAsDataURL(file);
      });
      const res = await fetch('/api/files/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dir: cwd, filename: file.name, base64 }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Upload gagal.');
      await loadDir(cwd);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload gagal.');
    } finally {
      setLoading(false);
    }
  };

  if (!installed) {
    return (
      <div className="p-4 text-xs text-slate-400 leading-relaxed">
        Pasang VM Ubuntu terlebih dahulu untuk menjelajahi, mengedit, dan mengunggah file langsung ke dalam root filesystem.
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Toolbar */}
      <div className="px-3 py-2.5 border-b border-slate-800/80 space-y-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={goParent}
            disabled={cwd === '/'}
            title="Folder sebelumnya"
            className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 disabled:opacity-35 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            <ArrowUp className="w-3.5 h-3.5" />
          </button>
          <div
            className="flex-1 min-w-0 px-2 py-1 rounded bg-[#090C10] border border-slate-800 font-mono text-[11px] text-slate-200 truncate"
            title={cwd}
          >
            {cwd}
          </div>
          <button
            type="button"
            onClick={() => void loadDir(cwd)}
            title="Segarkan"
            className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setCreatingMode('file');
              setNewName('');
            }}
            className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded bg-slate-800/70 hover:bg-slate-800 text-[11px] font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
          >
            <FilePlus className="w-3 h-3" />
            File
          </button>
          <button
            type="button"
            onClick={() => {
              setCreatingMode('dir');
              setNewName('');
            }}
            className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded bg-slate-800/70 hover:bg-slate-800 text-[11px] font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
          >
            <FolderPlus className="w-3 h-3" />
            Folder
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded bg-slate-800/70 hover:bg-slate-800 text-[11px] font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Upload className="w-3 h-3" />
            Upload
          </button>
          <input ref={fileInputRef} type="file" onChange={(e) => void handleUpload(e)} className="hidden" />
        </div>

        {creatingMode && (
          <div className="flex items-center gap-1.5 pt-0.5">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleCreate();
                if (e.key === 'Escape') setCreatingMode(null);
              }}
              placeholder={creatingMode === 'dir' ? 'Nama folder baru' : 'Nama file baru'}
              autoFocus
              className="flex-1 min-w-0 px-2 py-1 rounded bg-[#090C10] border border-emerald-500/50 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void handleCreate()}
              className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-[11px] font-medium text-white cursor-pointer"
            >
              Buat
            </button>
            <button
              type="button"
              onClick={() => setCreatingMode(null)}
              className="px-1.5 py-1 rounded text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              Batal
            </button>
          </div>
        )}

        {error && <p className="text-[11px] text-red-400 leading-snug">{error}</p>}
      </div>

      {/* Directory entries */}
      <div className="flex-1 min-h-0 overflow-y-auto console-scroll">
        {entries.length === 0 && !loading ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">Folder kosong.</div>
        ) : (
          <ul className="divide-y divide-slate-800/40">
            {entries.map((entry) => {
              const isDir = entry.type === 'dir';
              const isConfirming = confirmDelete === entry.path;
              return (
                <li
                  key={entry.path}
                  className="group flex items-center gap-2 px-3 py-2 hover:bg-slate-800/45 transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (isDir) {
                        void loadDir(entry.path);
                      } else {
                        onOpenFile(entry.path);
                      }
                    }}
                    className="flex-1 flex items-center gap-2 min-w-0 text-left cursor-pointer"
                  >
                    {isDir ? (
                      <Folder className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    ) : (
                      <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    )}
                    <span className="truncate text-xs text-slate-200 font-mono">{entry.name}</span>
                  </button>

                  {isConfirming ? (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleDelete(entry.path)}
                        className="px-1.5 py-0.5 rounded bg-red-600 text-[10px] font-medium text-white cursor-pointer"
                      >
                        Hapus
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(null)}
                        className="px-1.5 py-0.5 rounded text-[10px] text-slate-400 hover:text-slate-200 cursor-pointer"
                      >
                        Batal
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1 shrink-0">
                      {!isDir && (
                        <span className="text-[10px] text-slate-500 font-mono tabular-nums group-hover:hidden">
                          {formatBytes(entry.size)}
                        </span>
                      )}
                      {!isDir && (
                        <a
                          href={`/api/files/download?path=${encodeURIComponent(entry.path)}`}
                          title="Download file"
                          className="hidden group-hover:inline-flex p-1 rounded hover:bg-slate-700 text-slate-400 hover:text-slate-100"
                        >
                          <Download className="w-3 h-3" />
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(entry.path)}
                        title="Hapus"
                        className="hidden group-hover:inline-flex p-1 rounded hover:bg-red-950/70 text-slate-400 hover:text-red-300 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="shrink-0 px-3 py-2 border-t border-slate-800/80 flex items-center justify-between text-[11px] text-slate-500">
        <button
          type="button"
          onClick={() => void loadDir('/root')}
          className="hover:text-emerald-400 transition-colors cursor-pointer"
        >
          /root
        </button>
        <button
          type="button"
          onClick={() => void loadDir('/')}
          className="hover:text-emerald-400 transition-colors cursor-pointer"
        >
          /
        </button>
        <span className="font-mono tabular-nums">{entries.length} item</span>
      </div>
    </div>
  );
}
