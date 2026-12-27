import {
  Check,
  Code2,
  Copy,
  Download,
  Eraser,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  GitBranch,
  Globe,
  Loader2,
  Lock,
  LogOut,
  Menu,
  Minus,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Terminal as TerminalIcon,
  Trash2,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { FileExplorer } from './components/FileExplorer';
import { KasmVncPane } from './components/KasmVncPane';
import { OpencodeWebPane } from './components/OpencodeWebPane';
import { SetupScreen } from './components/SetupScreen';
import { TerminalPane } from './components/TerminalPane';
import {
  formatBytes,
  formatEngineLabel,
  QUICK_COMMANDS,
  TERMINAL_THEMES,
  type AppAuthState,
  type ClientTab,
  type DistroId,
  type EnginePreference,
  type KasmvncState,
  type OpencodeDbBackupState,
  type OpencodeServerState,
  type OpencodeState,
  type TermThemeId,
  type VmStatus,
} from './types';

type SidebarSection = 'vm' | 'files' | 'commands';

interface TerminalApi {
  sendText: (text: string) => void;
  clear: () => void;
  getBufferText: () => string;
  focus: () => void;
  restart: () => void;
}

export default function App() {
  const [status, setStatus] = useState<VmStatus | null>(null);
  const [authState, setAuthState] = useState<AppAuthState | null>(null);
  const [loginPass, setLoginPass] = useState('');
  const [loginShowPass, setLoginShowPass] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );
  const [sidebarSection, setSidebarSection] = useState<SidebarSection>('vm');
  const [selectedDistro, setSelectedDistro] = useState<DistroId>('ubuntu-22.04');
  const [enginePreference, setEnginePreference] = useState<EnginePreference>('auto');
  const [tabs, setTabs] = useState<ClientTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [themeId, setThemeId] = useState<TermThemeId>(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem('freeroot-theme') : null;
    if (saved && saved in TERMINAL_THEMES) return saved as TermThemeId;
    return 'obsidian';
  });
  const [fontSize, setFontSize] = useState<number>(() => {
    const saved = Number(typeof window !== 'undefined' ? localStorage.getItem('freeroot-fontsize') : 13);
    return Number.isFinite(saved) && saved >= 10 && saved <= 22 ? saved : 13;
  });
  const [filesRefreshToken, setFilesRefreshToken] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [viewMode, setViewMode] = useState<'terminal' | 'opencode' | 'desktop'>('terminal');
  const [opencodeServerBusy, setOpencodeServerBusy] = useState(false);
  const [kasmBusy, setKasmBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Modals
  const [editorFile, setEditorFile] = useState<{
    path: string;
    content: string;
    size: number;
    binary: boolean;
    saving: boolean;
    dirty: boolean;
  } | null>(null);
  const [scriptModal, setScriptModal] = useState<{
    loading: boolean;
    content: string;
    source: string;
    fromNetwork: boolean;
  } | null>(null);
  const [confirmWipe, setConfirmWipe] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const listenersRef = useRef(new Set<(msg: Record<string, unknown>) => void>());
  const termApisRef = useRef(new Map<string, TerminalApi>());
  const tabSeqRef = useRef(1);

  const subscribe = useCallback((handler: (msg: Record<string, unknown>) => void) => {
    listenersRef.current.add(handler);
    return () => {
      listenersRef.current.delete(handler);
    };
  }, []);

  const sendMessage = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  const registerApi = useCallback((sessionId: string, api: TerminalApi | null) => {
    if (api) {
      termApisRef.current.set(sessionId, api);
    } else {
      termApisRef.current.delete(sessionId);
    }
  }, []);

  const fetchStatus = useCallback(async (forceRefresh = false) => {
    try {
      const res = await fetch(`/api/vm/status${forceRefresh ? '?refresh=1' : ''}`);
      if (res.status === 401) {
        setAuthState({ enabled: true, authenticated: false });
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as VmStatus;
      setStatus(data);
      if (data.meta?.distro) {
        setSelectedDistro(data.meta.distro);
      }
      if (data.meta?.enginePreference) {
        setEnginePreference(data.meta.enginePreference);
      }
    } catch {
      // ignore transient error
    }
  }, []);

  // Login gate aplikasi (public deployment): secret APP_PASSWORD
  // di server. Status diambil sekali saat mount; bila gate aktif
  // dan belum login, seluruh UI diganti layar login di bawah.
  useEffect(() => {
    let disposed = false;
    fetch('/api/auth/status', { credentials: 'same-origin' })
      .then(async (res) => (res.ok ? ((await res.json()) as AppAuthState) : null))
      .then((data) => {
        if (!disposed) setAuthState(data || { enabled: false, authenticated: true });
      })
      .catch(() => {
        if (!disposed) setAuthState({ enabled: false, authenticated: true });
      });
    return () => {
      disposed = true;
    };
  }, []);

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setLoginBusy(true);
    setLoginError(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: loginPass.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal masuk.');
      const verifyRes = await fetch('/api/auth/status', { credentials: 'same-origin', cache: 'no-store' });
      const verifyData = verifyRes.ok ? ((await verifyRes.json().catch(() => null)) as AppAuthState | null) : null;
      if (verifyData && verifyData.enabled && !verifyData.authenticated) {
        throw new Error('Password benar, tetapi browser memblokir cookie sesi di dalam iframe. Buka aplikasi di tab baru.');
      }
      window.location.reload();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Gagal masuk.');
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // abaikan — reload tetap membersihkan sesi UI
    }
    window.location.reload();
  };

  // Persist UI preferences locally
  useEffect(() => {
    try {
      localStorage.setItem('freeroot-theme', themeId);
    } catch {
      // ignore
    }
  }, [themeId]);

  useEffect(() => {
    try {
      localStorage.setItem('freeroot-fontsize', String(fontSize));
    } catch {
      // ignore
    }
  }, [fontSize]);

  // WebSocket lifecycle with automatic reconnection
  useEffect(() => {
    let disposed = false;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/terminal`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) return;
        setWsConnected(true);
      };

      ws.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(msg.type || '');
        if (type === 'vm:status' && msg.payload) {
          const s = msg.payload as VmStatus;
          setStatus(s);
          if (s.meta?.distro) setSelectedDistro(s.meta.distro);
          if (s.meta?.enginePreference) setEnginePreference(s.meta.enginePreference);
        } else if (type === 'install:state' && msg.payload) {
          setStatus((prev) => (prev ? { ...prev, install: msg.payload as VmStatus['install'] } : prev));
        } else if (type === 'opencode:state' && msg.payload) {
          setStatus((prev) => (prev ? { ...prev, opencode: msg.payload as OpencodeState } : prev));
        } else if (type === 'opencode-server:state' && msg.payload) {
          setStatus((prev) => (prev ? { ...prev, opencodeServer: msg.payload as OpencodeServerState } : prev));
        } else if (type === 'kasmvnc:state' && msg.payload) {
          setStatus((prev) => (prev ? { ...prev, kasmvnc: msg.payload as KasmvncState } : prev));
        } else if (type === 'opencode-db:state' && msg.payload) {
          const db = msg.payload as OpencodeDbBackupState;
          setStatus((prev) => (prev?.opencode ? { ...prev, opencode: { ...prev.opencode, dbBackup: db } } : prev));
        } else if (type === 'git-on-demand:state' && msg.payload) {
          setStatus((prev) => (prev ? { ...prev, gitOnDemand: msg.payload as VmStatus['gitOnDemand'] } : prev));
        } else if (type === 'vm:ready') {
          void fetchStatus(true);
          setFilesRefreshToken((n) => n + 1);
        } else if (type === 'vm:wiped') {
          setTabs([]);
          setActiveTabId('');
          void fetchStatus(true);
        }

        for (const fn of listenersRef.current) {
          try {
            fn(msg);
          } catch {
            // ignore listener error
          }
        }
      };

      ws.onclose = () => {
        if (disposed) return;
        setWsConnected(false);
        wsRef.current = null;
        reconnectTimer = window.setTimeout(connect, 1500);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();
    void fetchStatus(false);

    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [fetchStatus]);

  // Create initial shell tab automatically once VM is installed
  useEffect(() => {
    if (!status?.installed) return;
    if (tabs.length > 0) return;

    if (status.sessions && status.sessions.length > 0) {
      const restored = status.sessions.map((s, idx) => ({
        id: s.id,
        title: s.title || `Shell ${idx + 1}`,
        exited: s.exited,
        exitCode: s.exitCode,
      }));
      tabSeqRef.current = restored.length + 1;
      setTabs(restored);
      setActiveTabId(restored[0].id);
    } else {
      const id = `shell-${Date.now().toString(36)}-1`;
      tabSeqRef.current = 2;
      setTabs([{ id, title: 'Shell 1', exited: false, exitCode: null }]);
      setActiveTabId(id);
    }
  }, [status?.installed, status?.sessions, tabs.length]);

  const handleNewTab = () => {
    if (!status?.installed || tabs.length >= 6) return;
    const num = tabSeqRef.current++;
    const id = `shell-${Date.now().toString(36)}-${num}`;
    setTabs((prev) => [...prev, { id, title: `Shell ${num}`, exited: false, exitCode: null }]);
    setActiveTabId(id);
    setViewMode('terminal');
  };

  const handleCloseTab = (tabId: string) => {
    sendMessage({ type: 'term:close', sessionId: tabId });
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== tabId);
      if (activeTabId === tabId) {
        setActiveTabId(next[next.length - 1]?.id || '');
      }
      return next;
    });
  };

  const handleExitChange = useCallback((sessionId: string, exited: boolean, code: number | null) => {
    setTabs((prev) => prev.map((t) => (t.id === sessionId ? { ...t, exited, exitCode: code } : t)));
  }, []);

  const handleStartInstall = async () => {
    setActionError(null);
    setBusyAction(true);
    try {
      const res = await fetch('/api/vm/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ distro: selectedDistro, enginePreference }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulai instalasi.');
      setTabs([]);
      setActiveTabId('');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulai instalasi.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleCancelInstall = async () => {
    await fetch('/api/vm/cancel', { method: 'POST' });
  };

  const handleEngineSwitch = async (pref: EnginePreference) => {
    setEnginePreference(pref);
    if (!status?.installed) return;
    setActionError(null);
    setBusyAction(true);
    try {
      const res = await fetch('/api/vm/engine', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enginePreference: pref }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal mengganti runtime engine.');
      await fetchStatus(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal mengganti runtime engine.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleWipeVm = async () => {
    setActionError(null);
    setBusyAction(true);
    try {
      const res = await fetch('/api/vm/wipe', { method: 'POST' });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menghapus VM.');
      setConfirmWipe(false);
      setTabs([]);
      setActiveTabId('');
      await fetchStatus(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menghapus VM.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleInstallOpencode = async () => {
    setActionError(null);
    try {
      const res = await fetch('/api/vm/opencode/install', { method: 'POST' });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulai instalasi OpenCode.');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulai instalasi OpenCode.');
    }
  };

  const handleCancelOpencode = async () => {
    await fetch('/api/vm/opencode/cancel', { method: 'POST' });
  };

  const handleBackupOpencodeDb = async () => {
    setActionError(null);
    try {
      const res = await fetch('/api/vm/opencode/db-backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ push: true }),
      });
      const data = (await res.json()) as { opencodeDb?: OpencodeDbBackupState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulai backup DB OpenCode.');
      if (data.opencodeDb) {
        setStatus((prev) => (prev?.opencode ? { ...prev, opencode: { ...prev.opencode, dbBackup: data.opencodeDb } } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulai backup DB OpenCode.');
    }
  };

  const handleRestoreOpencodeDb = async (force = false) => {
    const message = force
      ? 'Paksa pulihkan DB OpenCode dari arsip opencode.db.bak? DB aktif saat ini TIDAK dihapus — dipindah ke *.pre-restore-<timestamp>. Serve harus berhenti.'
      : 'Pulihkan DB OpenCode dari arsip opencode.db.bak? Serve harus berhenti; DB live yang sudah valid dipertahankan.';
    if (!window.confirm(message)) {
      return;
    }
    setActionError(null);
    setOpencodeServerBusy(true);
    try {
      const res = await fetch('/api/vm/opencode/db-restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      const data = (await res.json()) as { opencodeDb?: OpencodeDbBackupState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulihkan DB OpenCode.');
      if (data.opencodeDb) {
        setStatus((prev) => (prev?.opencode ? { ...prev, opencode: { ...prev.opencode, dbBackup: data.opencodeDb } } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulihkan DB OpenCode.');
    } finally {
      setOpencodeServerBusy(false);
    }
  };

  const handleRemoveOpencode = async () => {
    setActionError(null);
    try {
      const res = await fetch('/api/vm/opencode', { method: 'DELETE' });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menghapus OpenCode.');
      setViewMode('terminal');
      await fetchStatus(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menghapus OpenCode.');
    }
  };

  const handleStartOpencodeServer = async (scope?: 'host' | 'vm') => {
    setActionError(null);
    setOpencodeServerBusy(true);
    try {
      const res = await fetch('/api/vm/opencode/server/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scope ? { scope } : {}),
      });
      const data = (await res.json()) as { opencodeServer?: OpencodeServerState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menjalankan OpenCode WebUI.');
      if (data.opencodeServer) {
        setStatus((prev) => (prev ? { ...prev, opencodeServer: data.opencodeServer } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menjalankan OpenCode WebUI.');
    } finally {
      setOpencodeServerBusy(false);
    }
  };

  const handleStopOpencodeServer = async () => {
    setActionError(null);
    setOpencodeServerBusy(true);
    try {
      const res = await fetch('/api/vm/opencode/server/stop', { method: 'POST' });
      const data = (await res.json()) as { opencodeServer?: OpencodeServerState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menghentikan OpenCode WebUI.');
      if (data.opencodeServer) {
        setStatus((prev) => (prev ? { ...prev, opencodeServer: data.opencodeServer } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menghentikan OpenCode WebUI.');
    } finally {
      setOpencodeServerBusy(false);
    }
  };

  const handleRestartOpencodeServer = async (scope?: 'host' | 'vm') => {
    setActionError(null);
    setOpencodeServerBusy(true);
    try {
      const res = await fetch('/api/vm/opencode/server/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scope ? { scope } : {}),
      });
      const data = (await res.json()) as { opencodeServer?: OpencodeServerState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulai ulang OpenCode WebUI.');
      if (data.opencodeServer) {
        setStatus((prev) => (prev ? { ...prev, opencodeServer: data.opencodeServer } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulai ulang OpenCode WebUI.');
    } finally {
      setOpencodeServerBusy(false);
    }
  };

  const handleOpenOpencodeWebui = () => {
    setViewMode('opencode');
    if (window.innerWidth < 1024) setSidebarOpen(false);
    if (status?.opencode?.installed && (!status.opencodeServer || status.opencodeServer.status === 'stopped' || status.opencodeServer.status === 'error')) {
      void handleStartOpencodeServer();
    }
  };

  const handleInstallKasmvnc = async (opts: {
    kasmUser: string;
    kasmPass?: string;
    routeName: string;
    skipTunnel: boolean;
  }) => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
      });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulai instalasi KasmVNC.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
      setViewMode('desktop');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulai instalasi KasmVNC.');
    } finally {
      setKasmBusy(false);
    }
  };

  const handleCancelKasmvnc = async () => {
    await fetch('/api/vm/kasmvnc/cancel', { method: 'POST' });
  };

  const handleStartKasmvnc = async (opts?: { kasmUser?: string; kasmPass?: string; skipTunnel?: boolean }) => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts || {}),
      });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menjalankan KasmVNC.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menjalankan KasmVNC.');
    } finally {
      setKasmBusy(false);
    }
  };

  const handleStopKasmvnc = async () => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc/stop', { method: 'POST' });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menghentikan KasmVNC.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menghentikan KasmVNC.');
    } finally {
      setKasmBusy(false);
    }
  };

  const handleUnlockKasmvnc = async (kasmUser: string, kasmPass: string) => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kasmUser, kasmPass }),
      });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menyambung proxy KasmVNC.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menyambung proxy KasmVNC.');
    } finally {
      setKasmBusy(false);
    }
  };

  const handleResetKasmvncPassword = async (kasmUser?: string, kasmPass?: string): Promise<string | null> => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kasmUser, kasmPass }),
      });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; kasmPass?: string; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memperbarui password KasmVNC.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
      return data.kasmPass || null;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memperbarui password KasmVNC.');
      return null;
    } finally {
      setKasmBusy(false);
    }
  };

  const handleBackupFirefox = async (push: boolean) => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc/firefox-backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ push }),
      });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulai backup Firefox.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulai backup Firefox.');
    } finally {
      setKasmBusy(false);
    }
  };

  const handleRestoreFirefox = async (force: boolean) => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc/firefox-restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulihkan profil Firefox.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulihkan profil Firefox.');
    } finally {
      setKasmBusy(false);
    }
  };

  const handleSyncRepo = async () => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc/sync-repo', { method: 'POST' });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulai sync repo.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulai sync repo.');
    } finally {
      setKasmBusy(false);
    }
  };

  const handleRemoveKasmvnc = async () => {
    setActionError(null);
    setKasmBusy(true);
    try {
      const res = await fetch('/api/vm/kasmvnc', { method: 'DELETE' });
      const data = (await res.json()) as { kasmvnc?: KasmvncState; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menghapus KasmVNC.');
      if (data.kasmvnc) {
        setStatus((prev) => (prev ? { ...prev, kasmvnc: data.kasmvnc } : prev));
      }
      if (viewMode === 'desktop') setViewMode('terminal');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menghapus KasmVNC.');
    } finally {
      setKasmBusy(false);
    }
  };

  const handleViewKasmvncScript = async () => {
    setScriptModal({ loading: true, content: '', source: '', fromNetwork: false });
    try {
      const res = await fetch('/api/vm/kasmvnc/script');
      const data = (await res.json()) as { content?: string; source?: string; fromNetwork?: boolean };
      setScriptModal({
        loading: false,
        content: data.content || '',
        source: data.source || '/usr/local/bin/install-kasmvnc-firefox.sh',
        fromNetwork: Boolean(data.fromNetwork),
      });
    } catch {
      setScriptModal({
        loading: false,
        content: '# Gagal memuat skrip KasmVNC',
        source: '/usr/local/bin/install-kasmvnc-firefox.sh',
        fromNetwork: false,
      });
    }
  };

  const handleOpenFile = async (filePath: string) => {
    setActionError(null);
    try {
      const res = await fetch(`/api/files/read?path=${encodeURIComponent(filePath)}`);
      const data = (await res.json()) as {
        path?: string;
        content?: string;
        size?: number;
        binary?: boolean;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Gagal membaca file.');
      setEditorFile({
        path: data.path || filePath,
        content: data.content || '',
        size: data.size || 0,
        binary: Boolean(data.binary),
        saving: false,
        dirty: false,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal membaca file.');
    }
  };

  const handleSaveFile = async () => {
    if (!editorFile) return;
    setEditorFile((prev) => (prev ? { ...prev, saving: true } : prev));
    try {
      const res = await fetch('/api/files/write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: editorFile.path, content: editorFile.content }),
      });
      const data = (await res.json()) as { size?: number; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal menyimpan file.');
      setEditorFile((prev) => (prev ? { ...prev, size: data.size ?? prev.size, dirty: false, saving: false } : prev));
      setFilesRefreshToken((n) => n + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal menyimpan file.');
      setEditorFile((prev) => (prev ? { ...prev, saving: false } : prev));
    }
  };

  const handleInstallGitOnDemand = async () => {
    setActionError(null);
    try {
      const res = await fetch('/api/vm/git/on-demand', { method: 'POST' });
      const data = (await res.json()) as { gitOnDemand?: VmStatus['gitOnDemand']; error?: string };
      if (!res.ok) throw new Error(data.error || 'Gagal memulai setup Git on-demand.');
      if (data.gitOnDemand) {
        setStatus((prev) => (prev ? { ...prev, gitOnDemand: data.gitOnDemand } : prev));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memulai setup Git on-demand.');
    }
  };

  const handleCancelGitOnDemand = async () => {
    await fetch('/api/vm/git/on-demand/cancel', { method: 'POST' });
  };

  const handleViewScript = async () => {
    setScriptModal({ loading: true, content: '', source: '', fromNetwork: false });
    try {
      const res = await fetch('/api/vm/script');
      const data = (await res.json()) as { content?: string; source?: string; fromNetwork?: boolean };
      setScriptModal({
        loading: false,
        content: data.content || '',
        source: data.source || '',
        fromNetwork: Boolean(data.fromNetwork),
      });
    } catch {
      setScriptModal({
        loading: false,
        content: '# Gagal memuat root.sh',
        source: 'https://github.com/foxytouxxx/freeroot',
        fromNetwork: false,
      });
    }
  };

  const handleRunQuickCommand = (cmd: string) => {
    if (!status?.installed) return;
    setViewMode('terminal');
    const api = termApisRef.current.get(activeTabId);
    if (api) {
      api.sendText(cmd);
      if (window.innerWidth < 1024) setSidebarOpen(false);
    }
  };

  const handleCopyBuffer = async () => {
    const api = termApisRef.current.get(activeTabId);
    if (!api) return;
    const text = api.getBufferText();
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId('buffer');
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore clipboard errors inside restricted iframe
    }
  };

  const handleDownloadLog = () => {
    const api = termApisRef.current.get(activeTabId);
    if (!api) return;
    const text = api.getBufferText();
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `freeroot-${activeTabId || 'session'}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const isInstalled = Boolean(status?.installed);

  if (authState === null) {
    return (
      <div className="h-[100dvh] w-full flex items-center justify-center bg-[#090C10] text-slate-300">
        <div className="flex items-center gap-2 text-sm">
          <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
          Memuat...
        </div>
      </div>
    );
  }

  if (authState.enabled && !authState.authenticated) {
    return (
      <div className="h-[100dvh] w-full flex items-center justify-center bg-[#090C10] text-slate-100 p-4">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-sm rounded-lg border border-slate-800 bg-[#0E131A] p-6 space-y-4"
        >
          <div className="space-y-1.5 text-center">
            <div className="flex items-center justify-center gap-2 text-lg font-semibold text-slate-50" style={{ fontFamily: 'var(--font-display)' }}>
              <Lock className="w-5 h-5 text-emerald-400" />
              Freeroot
            </div>
            <p className="text-sm text-slate-400 leading-relaxed">
              Aplikasi ini public. Masukkan password untuk membuka terminal, desktop, dan file VM.
            </p>
          </div>
          <div className="relative">
            <input
              type={loginShowPass ? 'text' : 'password'}
              value={loginPass}
              onChange={(e) => setLoginPass(e.target.value)}
              placeholder="Password"
              autoComplete="current-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              className="w-full pl-3 pr-10 py-2 rounded-md bg-[#090C10] border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-emerald-500/70"
            />
            <button
              type="button"
              onClick={() => setLoginShowPass((v) => !v)}
              aria-label={loginShowPass ? 'Sembunyikan password' : 'Tampilkan password'}
              className="absolute inset-y-0 right-0 px-3 flex items-center text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              {loginShowPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
          {loginError && (
            <div className="rounded-md border border-red-900/70 bg-red-950/40 px-3 py-2 text-xs text-red-300">{loginError}</div>
          )}
          <button
            type="submit"
            disabled={loginBusy || !loginPass.trim()}
            className="w-full py-2 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-sm font-medium text-white transition-colors cursor-pointer"
          >
            {loginBusy ? 'Memeriksa...' : 'Masuk'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="h-[100dvh] w-full flex flex-col bg-[#090C10] text-slate-100 overflow-hidden">
      {/* Top Bar — clean single-row, 3-zone workstation header */}
      <header className="shrink-0 h-12 px-3 md:px-4 border-b border-slate-800/90 bg-[#0E131A] flex items-center justify-between gap-4 z-30">
        {/* Zone 1: Brand wordmark + sidebar toggle */}
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setSidebarOpen((v) => !v)}
            aria-label="Toggle panel samping"
            className="p-1.5 rounded-md hover:bg-slate-800 text-slate-300 hover:text-white transition-colors cursor-pointer"
          >
            <Menu className="w-4 h-4" />
          </button>
          <span
            className="text-base font-semibold tracking-tight text-slate-50 whitespace-nowrap shrink-0"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            Freeroot
          </span>
        </div>

        {/* Zone 2: Live session tab strip */}
        <div className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto no-scrollbar">
          {isInstalled ? (
            <>
              <button
                type="button"
                onClick={() => setViewMode('opencode')}
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium transition-colors shrink-0 whitespace-nowrap cursor-pointer ${
                  viewMode === 'opencode'
                    ? 'bg-[#17202C] text-slate-50 border border-slate-700/80'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 border border-transparent'
                }`}
              >
                <Globe
                  className={`w-3.5 h-3.5 ${
                    status?.opencodeServer?.status === 'running'
                      ? 'text-emerald-400'
                      : status?.opencodeServer?.status === 'starting'
                        ? 'text-amber-400'
                        : 'text-slate-400'
                  }`}
                />
                OpenCode
              </button>
              <button
                type="button"
                onClick={() => setViewMode('desktop')}
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium transition-colors shrink-0 whitespace-nowrap cursor-pointer ${
                  viewMode === 'desktop'
                    ? 'bg-[#17202C] text-slate-50 border border-slate-700/80'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 border border-transparent'
                }`}
              >
                <Monitor
                  className={`w-3.5 h-3.5 ${
                    status?.kasmvnc?.serverStatus === 'running'
                      ? 'text-emerald-400'
                      : status?.kasmvnc?.installing || status?.kasmvnc?.serverStatus === 'starting'
                        ? 'text-amber-400'
                        : 'text-slate-400'
                  }`}
                />
                Desktop
              </button>
              {tabs.map((tab) => {
                const isActive = viewMode === 'terminal' && tab.id === activeTabId;
                return (
                  <div
                    key={tab.id}
                    className={`group flex items-center gap-1.5 pl-3 pr-1.5 py-1 rounded-md text-xs font-medium transition-colors shrink-0 ${
                      isActive
                        ? 'bg-[#17202C] text-slate-50 border border-slate-700/80'
                        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 border border-transparent'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTabId(tab.id);
                        setViewMode('terminal');
                      }}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <TerminalIcon className={`w-3.5 h-3.5 ${tab.exited ? 'text-amber-400' : 'text-emerald-400'}`} />
                      {tab.title}
                    </button>
                    {tabs.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleCloseTab(tab.id)}
                        aria-label={`Tutup ${tab.title}`}
                        className="p-0.5 rounded hover:bg-slate-700/70 text-slate-500 hover:text-slate-200 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                );
              })}
              {tabs.length < 6 && (
                <button
                  type="button"
                  onClick={handleNewTab}
                  title="Tab shell baru"
                  className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800/60 transition-colors shrink-0 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                </button>
              )}
            </>
          ) : (
            <span className="text-xs text-slate-400 truncate">
              {status?.install.installing ? 'Menyiapkan VM Ubuntu...' : 'Ubuntu PRoot Console'}
            </span>
          )}
        </div>

        {/* Zone 3: Connection indicator + primary action */}
        <div className="flex items-center gap-2 shrink-0">
          {authState.enabled && (
            <button
              type="button"
              onClick={() => void handleLogout()}
              title="Keluar"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs text-slate-300 transition-colors whitespace-nowrap cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Keluar</span>
            </button>
          )}
          <div className="hidden sm:flex items-center gap-1.5 text-xs text-slate-400 whitespace-nowrap">
            {wsConnected ? (
              <>
                <Wifi className="w-3.5 h-3.5 text-emerald-400" />
                <span>Terhubung</span>
              </>
            ) : (
              <>
                <WifiOff className="w-3.5 h-3.5 text-amber-400" />
                <span>Menyambung</span>
              </>
            )}
          </div>

          {isInstalled ? (
            <button
              type="button"
              onClick={handleNewTab}
              disabled={tabs.length >= 6}
              className="hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Shell Baru
            </button>
          ) : (
            <button
              type="button"
              disabled={status?.install.installing || busyAction}
              onClick={() => void handleStartInstall()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" />
              Pasang VM
            </button>
          )}
        </div>
      </header>

      {/* Main Workspace */}
      <div className="flex-1 min-h-0 flex relative overflow-hidden">
        {/* Mobile backdrop */}
        {sidebarOpen && (
          <div
            onClick={() => setSidebarOpen(false)}
            className="lg:hidden fixed inset-0 top-12 bg-black/60 z-20"
            aria-hidden="true"
          />
        )}

        {/* Collapsible Sidebar */}
        <aside
          className={`${
            sidebarOpen ? 'translate-x-0 lg:w-[276px]' : '-translate-x-full lg:w-0 lg:border-r-0'
          } fixed lg:static inset-y-0 top-12 lg:top-0 left-0 w-[276px] shrink-0 bg-[#0E131A] border-r border-slate-800/90 flex flex-col overflow-hidden transition-transform duration-200 z-30 lg:z-auto`}
        >
          {/* Segmented sidebar navigation */}
          <div className="shrink-0 p-2 border-b border-slate-800/80 grid grid-cols-3 gap-1">
            <button
              type="button"
              onClick={() => setSidebarSection('vm')}
              className={`inline-flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                sidebarSection === 'vm'
                  ? 'bg-[#17202C] text-slate-100'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
            >
              <Server className="w-3.5 h-3.5" />
              VM
            </button>
            <button
              type="button"
              onClick={() => setSidebarSection('files')}
              className={`inline-flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                sidebarSection === 'files'
                  ? 'bg-[#17202C] text-slate-100'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
            >
              <FolderOpen className="w-3.5 h-3.5" />
              File
            </button>
            <button
              type="button"
              onClick={() => setSidebarSection('commands')}
              className={`inline-flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                sidebarSection === 'commands'
                  ? 'bg-[#17202C] text-slate-100'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
            >
              <Zap className="w-3.5 h-3.5" />
              Pintasan
            </button>
          </div>

          {actionError && (
            <div className="shrink-0 mx-3 mt-2.5 px-2.5 py-2 rounded-md bg-red-950/60 border border-red-900/80 text-[11px] text-red-200 flex items-start justify-between gap-2">
              <span className="leading-snug">{actionError}</span>
              <button
                type="button"
                onClick={() => setActionError(null)}
                className="text-red-300 hover:text-white cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* Sidebar Body */}
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {sidebarSection === 'vm' && (
              <div className="flex-1 min-h-0 overflow-y-auto console-scroll p-3.5 space-y-5">
                {/* Status summary rows */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold text-slate-300">Status VM</h2>
                    <button
                      type="button"
                      onClick={() => void fetchStatus(true)}
                      title="Segarkan metrik"
                      className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                    </button>
                  </div>

                  <dl className="divide-y divide-slate-800/60 text-xs">
                    <div className="flex items-center justify-between py-2 gap-2">
                      <dt className="text-slate-500">Keadaan</dt>
                      <dd className={isInstalled ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
                        {status?.install.installing ? 'Memasang' : isInstalled ? 'Siap' : 'Belum terpasang'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between py-2 gap-2">
                      <dt className="text-slate-500">Sistem</dt>
                      <dd className="text-slate-200 truncate text-right">
                        {status?.meta?.distroLabel || 'Ubuntu 22.04.5 LTS'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between py-2 gap-2">
                      <dt className="text-slate-500">Engine</dt>
                      <dd className="text-slate-200 font-mono text-[11px]">
                        {formatEngineLabel(status?.meta?.engine)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between py-2 gap-2">
                      <dt className="text-slate-500">Arsitektur</dt>
                      <dd className="text-slate-200 font-mono text-[11px] tabular-nums">
                        {status?.host.arch || '-'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between py-2 gap-2">
                      <dt className="text-slate-500">Ukuran VM</dt>
                      <dd className="text-slate-200 font-mono text-[11px] tabular-nums">
                        {isInstalled ? formatBytes(status?.diskUsageBytes || 0) : '0 B'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between py-2 gap-2">
                      <dt className="text-slate-500">RAM Bebas</dt>
                      <dd className="text-slate-200 font-mono text-[11px] tabular-nums">
                        {status ? `${status.host.memoryFreeMb} MB` : '-'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between py-2 gap-2">
                      <dt className="text-slate-500">Shell Aktif</dt>
                      <dd className="text-slate-200 font-mono text-[11px] tabular-nums">{tabs.length}</dd>
                    </div>
                  </dl>
                </div>

                {/* Controls */}
                <div className="space-y-3 pt-3 border-t border-slate-800/70">
                  <div className="space-y-1.5">
                    <label htmlFor="sidebar-engine" className="block text-xs text-slate-400">
                      Mode Runtime
                    </label>
                    <select
                      id="sidebar-engine"
                      value={enginePreference}
                      disabled={busyAction || status?.install.installing}
                      onChange={(e) => void handleEngineSwitch(e.target.value as EnginePreference)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-[#090C10] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500/70"
                    >
                      <option value="auto">Otomatis</option>
                      <option value="proot-noseccomp">PRoot (no-seccomp)</option>
                      <option value="proot">PRoot standar</option>
                      <option value="unshare-chroot">unshare + chroot</option>
                    </select>
                  </div>

                  {/* Theme & font */}
                  <div className="space-y-1.5">
                    <label htmlFor="sidebar-theme" className="block text-xs text-slate-400">
                      Tema Terminal
                    </label>
                    <select
                      id="sidebar-theme"
                      value={themeId}
                      onChange={(e) => setThemeId(e.target.value as TermThemeId)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-[#090C10] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500/70"
                    >
                      {Object.values(TERMINAL_THEMES).map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-slate-400">Ukuran Font</span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setFontSize((s) => Math.max(10, s - 1))}
                        aria-label="Perkecil font"
                        className="p-1.5 rounded bg-[#090C10] border border-slate-800 hover:bg-slate-800 text-slate-300 cursor-pointer"
                      >
                        <Minus className="w-3 h-3" />
                      </button>
                      <span className="w-8 text-center font-mono text-xs tabular-nums text-slate-200">{fontSize}</span>
                      <button
                        type="button"
                        onClick={() => setFontSize((s) => Math.min(22, s + 1))}
                        aria-label="Perbesar font"
                        className="p-1.5 rounded bg-[#090C10] border border-slate-800 hover:bg-slate-800 text-slate-300 cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* OpenCode On-Demand Installer */}
                {isInstalled && (
                  <div className="space-y-2.5 pt-3 border-t border-slate-800/70">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-xs font-semibold text-slate-300">OpenCode CLI</h2>
                      <a
                        href={status?.opencode?.repoUrl || 'https://github.com/anomalyco/opencode'}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-emerald-400 transition-colors"
                      >
                        GitHub
                        <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    </div>

                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-500">Status</span>
                      <span
                        className={
                          status?.opencode?.installed
                            ? 'text-emerald-400 font-medium'
                            : status?.opencode?.installing
                              ? 'text-amber-400 font-medium'
                              : 'text-slate-400'
                        }
                      >
                        {status?.opencode?.installing
                          ? status.opencode.phase === 'fetching-release'
                            ? 'Cek rilis...'
                            : status.opencode.phase === 'downloading'
                              ? `Mengunduh ${status.opencode.progress}%`
                              : status.opencode.phase === 'extracting'
                                ? 'Mengekstrak...'
                                : 'Konfigurasi...'
                          : status?.opencode?.installed
                            ? `Terpasang${status.opencode.version ? ` · ${status.opencode.version}` : ''}`
                            : 'Belum terpasang'}
                      </span>
                    </div>

                    {status?.opencode?.installing && (
                      <div className="space-y-1">
                        <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden">
                          <div
                            className="h-full bg-emerald-500 transition-all duration-200"
                            style={{ width: `${Math.max(4, Math.min(100, status.opencode.progress))}%` }}
                          />
                        </div>
                        {status.opencode.totalBytes > 0 && (
                          <div className="text-[10px] font-mono tabular-nums text-slate-500 text-right">
                            {formatBytes(status.opencode.downloadedBytes)} / {formatBytes(status.opencode.totalBytes)}
                          </div>
                        )}
                      </div>
                    )}

                    {status?.opencode?.error && !status.opencode.installing && (
                      <p className="text-[11px] text-red-400 leading-snug">{status.opencode.error}</p>
                    )}

                    {status?.opencode?.installing ? (
                      <button
                        type="button"
                        onClick={() => void handleCancelOpencode()}
                        className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md border border-red-900/70 hover:bg-red-950/60 text-xs font-medium text-red-300 transition-colors cursor-pointer"
                      >
                        Batalkan
                      </button>
                    ) : status?.opencode?.installed ? (
                      <div className="space-y-1.5">
                        <button
                          type="button"
                          onClick={handleOpenOpencodeWebui}
                          className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white transition-colors cursor-pointer"
                        >
                          <Globe className="w-3.5 h-3.5" />
                          {status?.opencodeServer?.status === 'running' ? 'Buka WebUI' : 'Jalankan WebUI'}
                        </button>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleRunQuickCommand('opencode\n')}
                            className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md bg-slate-800/80 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                          >
                            <TerminalIcon className="w-3 h-3" />
                            CLI
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleRemoveOpencode()}
                            title="Hapus OpenCode"
                            className="inline-flex items-center justify-center px-2.5 py-1.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs text-slate-300 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleInstallOpencode()}
                        className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-800/80 hover:bg-emerald-600 text-xs font-medium text-slate-100 transition-colors cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Pasang OpenCode {status?.opencode?.targetVersion || 'v2.5.1'} (~128 MB)
                      </button>
                    )}
                  </div>
                )}

                {/* Desktop Firefox + KasmVNC + OpenTunnel On-Demand */}
                {isInstalled && (
                  <div className="space-y-2.5 pt-3 border-t border-slate-800/70">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-xs font-semibold text-slate-300">Desktop (Firefox)</h2>
                      <button
                        type="button"
                        onClick={() => void handleViewKasmvncScript()}
                        className="text-[11px] text-slate-500 hover:text-emerald-400 transition-colors cursor-pointer"
                      >
                        Skrip
                      </button>
                    </div>

                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-500">Status</span>
                      <span
                        className={
                          status?.kasmvnc?.serverStatus === 'running'
                            ? 'text-emerald-400 font-medium'
                            : status?.kasmvnc?.installing || status?.kasmvnc?.serverStatus === 'starting'
                              ? 'text-amber-400 font-medium'
                              : status?.kasmvnc?.installed
                                ? 'text-slate-200 font-medium'
                                : 'text-slate-400'
                        }
                      >
                        {status?.kasmvnc?.installing
                          ? `Memasang ${status.kasmvnc.step}/8 (${status.kasmvnc.progress}%)`
                          : status?.kasmvnc?.serverStatus === 'running'
                            ? `Aktif · :${status.kasmvnc.display}`
                            : status?.kasmvnc?.installed
                              ? 'Terpasang · Berhenti'
                              : 'Belum terpasang'}
                      </span>
                    </div>

                    {status?.kasmvnc?.installing && (
                      <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden">
                        <div
                          className="h-full bg-emerald-500 transition-all duration-200"
                          style={{ width: `${Math.max(4, Math.min(100, status.kasmvnc.progress))}%` }}
                        />
                      </div>
                    )}

                    {status?.kasmvnc?.publicUrl && (
                      <a
                        href={status.kasmvnc.publicUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center justify-between gap-1.5 px-2 py-1 rounded bg-[#090C10] border border-slate-800 text-[11px] font-mono text-emerald-400 hover:border-emerald-500/60 truncate"
                      >
                        <span className="truncate">{status.kasmvnc.publicUrl}</span>
                        <ExternalLink className="w-3 h-3 shrink-0" />
                      </a>
                    )}

                    {status?.kasmvnc?.error && !status.kasmvnc.installing && (
                      <p className="text-[11px] text-red-400 leading-snug">{status.kasmvnc.error}</p>
                    )}

                    {status?.kasmvnc?.installing ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setViewMode('desktop');
                            if (window.innerWidth < 1024) setSidebarOpen(false);
                          }}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                        >
                          Lihat Log
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCancelKasmvnc()}
                          className="px-2.5 py-1.5 rounded-md border border-red-900/70 hover:bg-red-950/60 text-xs font-medium text-red-300 transition-colors cursor-pointer"
                        >
                          Batal
                        </button>
                      </div>
                    ) : status?.kasmvnc?.installed ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setViewMode('desktop');
                            if (window.innerWidth < 1024) setSidebarOpen(false);
                            if (status.kasmvnc?.serverStatus !== 'running') {
                              void handleStartKasmvnc();
                            }
                          }}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white transition-colors cursor-pointer"
                        >
                          <Monitor className="w-3.5 h-3.5" />
                          {status?.kasmvnc?.serverStatus === 'running' ? 'Buka Desktop' : 'Jalankan Desktop'}
                        </button>
                        <button
                          type="button"
                          disabled={kasmBusy}
                          onClick={() => void handleRemoveKasmvnc()}
                          title="Hapus KasmVNC + Firefox"
                          className="inline-flex items-center justify-center px-2.5 py-1.5 rounded-md border border-slate-700 hover:bg-slate-800 disabled:opacity-50 text-xs text-slate-300 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setViewMode('desktop');
                          if (window.innerWidth < 1024) setSidebarOpen(false);
                        }}
                        className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-800/80 hover:bg-emerald-600 text-xs font-medium text-slate-100 transition-colors cursor-pointer"
                      >
                        <Monitor className="w-3.5 h-3.5" />
                        Pasang KasmVNC + Firefox
                      </button>
                    )}
                  </div>
                )}

                {/* VM Maintenance Actions */}
                <div className="space-y-2 pt-3 border-t border-slate-800/70">
                  {isInstalled && (
                    <div className="rounded-md border border-slate-800/80 bg-[#0B0F15] p-2.5 space-y-2">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 text-slate-300">
                          <GitBranch className="w-3.5 h-3.5 text-emerald-400" />
                          Git (VM)
                        </span>
                        <span
                          className={
                            status?.gitOnDemand?.busy
                              ? 'text-amber-400 font-medium'
                              : status?.gitOnDemand?.gitInstalled
                                ? 'text-emerald-400 font-medium'
                                : 'text-slate-400'
                          }
                        >
                          {status?.gitOnDemand?.busy
                            ? 'Memasang...'
                            : status?.gitOnDemand?.gitInstalled
                              ? `Terpasang${status.gitOnDemand.gitVersion ? ` · ${status.gitOnDemand.gitVersion}` : ''}`
                              : 'Belum terpasang'}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 leading-snug">
                        Direktori <code className="font-mono text-slate-300">{status?.gitOnDemand?.gitDir || '/root/git'}</code>
                        : {status?.gitOnDemand?.gitDirReady ? 'siap' : 'belum dibuat'} · safe.directory otomatis.
                      </p>
                      {status?.gitOnDemand?.error && !status.gitOnDemand.busy && (
                        <p className="text-[11px] text-red-400 leading-snug">{status.gitOnDemand.error}</p>
                      )}
                      {status?.gitOnDemand?.lastResult && !status.gitOnDemand.busy && (
                        <p className="text-[11px] text-emerald-400 leading-snug">{status.gitOnDemand.lastResult}</p>
                      )}
                      {status?.gitOnDemand?.busy ? (
                        <div className="flex items-center gap-1.5">
                          <span className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md bg-slate-800 text-xs text-slate-200">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            Memasang apt-utils, git di VM...
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCancelGitOnDemand()}
                            className="px-2.5 py-1.5 rounded-md border border-red-900/70 hover:bg-red-950/60 text-xs font-medium text-red-300 transition-colors cursor-pointer"
                          >
                            Batal
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleInstallGitOnDemand()}
                          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-800/80 hover:bg-emerald-600 text-xs font-medium text-slate-100 transition-colors cursor-pointer"
                        >
                          <GitBranch className="w-3.5 h-3.5" />
                          {status?.gitOnDemand?.gitInstalled ? 'Siapkan Ulang Git' : 'Pasang Git On-Demand'}
                        </button>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleViewScript()}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md bg-slate-800/60 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                  >
                    <Code2 className="w-3.5 h-3.5 text-slate-400" />
                    Lihat root.sh
                  </button>

                  {isInstalled && (
                    <button
                      type="button"
                      onClick={() => setConfirmWipe(true)}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md border border-red-900/60 hover:bg-red-950/60 text-xs font-medium text-red-300 transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Reset / Hapus VM
                    </button>
                  )}

                  <a
                    href={status?.repoUrl || 'https://github.com/foxytouxxx/freeroot'}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="w-full inline-flex items-center justify-center gap-1.5 pt-1 text-[11px] text-slate-500 hover:text-emerald-400 transition-colors"
                  >
                    foxytouxxx/freeroot
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              </div>
            )}

            {sidebarSection === 'files' && (
              <FileExplorer
                installed={isInstalled}
                onOpenFile={(p) => void handleOpenFile(p)}
                refreshToken={filesRefreshToken}
              />
            )}

            {sidebarSection === 'commands' && (
              <div className="flex-1 min-h-0 overflow-y-auto console-scroll p-3 space-y-2">
                {!isInstalled && (
                  <p className="text-xs text-slate-400 px-1 pb-1">
                    Pasang VM terlebih dahulu untuk menjalankan perintah pintasan.
                  </p>
                )}
                {QUICK_COMMANDS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    disabled={!isInstalled}
                    onClick={() => handleRunQuickCommand(item.command)}
                    className="w-full text-left p-2.5 rounded-md bg-[#090C10] border border-slate-800/80 hover:border-emerald-500/60 disabled:opacity-45 disabled:pointer-events-none transition-colors cursor-pointer"
                  >
                    <div className="text-xs font-medium text-slate-100">{item.label}</div>
                    <div className="text-[11px] text-slate-400 mt-0.5 leading-snug">{item.description}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </aside>

        {/* Main Terminal Stage */}
        <main className="flex-1 min-w-0 min-h-0 flex flex-col relative overflow-hidden">
          {isInstalled ? (
            <div className="flex-1 min-h-0 relative overflow-hidden">
              {/* Terminal Workspace */}
              <div
                className={`absolute inset-0 flex flex-col ${
                  viewMode === 'terminal' ? 'visible z-10' : 'invisible pointer-events-none z-0'
                }`}
              >
                {/* Compact terminal utility toolbar */}
                <div className="shrink-0 h-9 px-3 border-b border-slate-800/70 bg-[#0B0F15] flex items-center justify-between gap-3 text-[11px] text-slate-400">
                  <div className="flex items-center gap-2 min-w-0 truncate">
                    <span className="font-mono text-slate-300 truncate">
                      {status?.meta?.distroLabel || 'Ubuntu'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono truncate">{formatEngineLabel(status?.meta?.engine)}</span>
                    <span aria-hidden="true" className="hidden sm:inline">
                      ·
                    </span>
                    <span className="hidden sm:inline font-mono text-slate-500 truncate">{status?.rootfsDir}</span>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleCopyBuffer()}
                      title="Salin output layar"
                      className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {copiedId === 'buffer' ? (
                        <Check className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      <span className="hidden sm:inline">{copiedId === 'buffer' ? 'Tersalin' : 'Salin'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDownloadLog}
                      title="Unduh log sesi"
                      className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Download className="w-3 h-3" />
                      <span className="hidden sm:inline">Log</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => termApisRef.current.get(activeTabId)?.clear()}
                      title="Bersihkan layar"
                      className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Eraser className="w-3 h-3" />
                      <span className="hidden sm:inline">Bersihkan</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => termApisRef.current.get(activeTabId)?.restart()}
                      title="Mulai ulang shell ini"
                      className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span className="hidden sm:inline">Restart</span>
                    </button>
                  </div>
                </div>

                {/* Active mounted xterm.js panes */}
                <div className="flex-1 min-h-0 relative overflow-hidden">
                  {tabs.map((tab) => (
                    <TerminalPane
                      key={tab.id}
                      sessionId={tab.id}
                      title={tab.title}
                      active={viewMode === 'terminal' && tab.id === activeTabId}
                      fontSize={fontSize}
                      themeId={themeId}
                      wsConnected={wsConnected}
                      sendMessage={sendMessage}
                      subscribe={subscribe}
                      onExitChange={handleExitChange}
                      registerApi={registerApi}
                    />
                  ))}
                </div>
              </div>

              {/* Official Default OpenCode WebUI */}
              <OpencodeWebPane
                active={viewMode === 'opencode'}
                opencode={status?.opencode}
                serverState={status?.opencodeServer}
                busy={opencodeServerBusy}
                onInstallOpencode={() => void handleInstallOpencode()}
                onCancelInstall={() => void handleCancelOpencode()}
                onStartServer={(scope) => void handleStartOpencodeServer(scope)}
                onStopServer={() => void handleStopOpencodeServer()}
                onRestartServer={(scope) => void handleRestartOpencodeServer(scope)}
                onDbBackup={() => void handleBackupOpencodeDb()}
                onDbRestore={(force) => void handleRestoreOpencodeDb(force)}
                onSwitchToTerminal={() => setViewMode('terminal')}
              />

              {/* On-Demand KasmVNC + Firefox Desktop */}
              <KasmVncPane
                active={viewMode === 'desktop'}
                kasmvnc={status?.kasmvnc}
                busy={kasmBusy}
                onInstall={(opts) => void handleInstallKasmvnc(opts)}
                onCancelInstall={() => void handleCancelKasmvnc()}
                onStartServer={(opts) => void handleStartKasmvnc(opts)}
                onStopServer={() => void handleStopKasmvnc()}
                onUnlockProxy={(u, p) => void handleUnlockKasmvnc(u, p)}
                onResetPassword={(u, p) => handleResetKasmvncPassword(u, p)}
                onBackupFirefox={(push) => void handleBackupFirefox(push)}
                onRestoreFirefox={(force) => void handleRestoreFirefox(force)}
                onSyncRepo={() => void handleSyncRepo()}
                onViewScript={() => void handleViewKasmvncScript()}
                onSwitchToTerminal={() => setViewMode('terminal')}
              />
            </div>
          ) : (
            <SetupScreen
              distros={
                status?.distros || [
                  {
                    id: 'ubuntu-22.04',
                    label: 'Ubuntu 22.04.5 LTS',
                    codename: 'Jammy Jellyfish',
                    version: '22.04.5',
                    source: 'Bundled di repo · postinstall on demand',
                    approxDownloadMb: 28.5,
                    recommended: true,
                    bundled: true,
                  },
                ]
              }
              selectedDistro={selectedDistro}
              onSelectDistro={setSelectedDistro}
              enginePreference={enginePreference}
              onSelectEngine={setEnginePreference}
              install={
                status?.install || {
                  installing: false,
                  phase: 'idle',
                  progress: 0,
                  downloadedBytes: 0,
                  totalBytes: 0,
                  error: null,
                  logs: [],
                }
              }
              host={status?.host || null}
              rootfsDir={status?.rootfsDir || '/tmp/freeroot-vm'}
              repoUrl={status?.repoUrl || 'https://github.com/foxytouxxx/freeroot'}
              onStartInstall={() => void handleStartInstall()}
              onCancelInstall={() => void handleCancelInstall()}
              onViewScript={() => void handleViewScript()}
            />
          )}
        </main>
      </div>

      {/* File Editor Modal */}
      {editorFile && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-3xl h-[80vh] rounded-lg border border-slate-700 bg-[#0E131A] flex flex-col overflow-hidden">
            <div className="shrink-0 px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-mono text-xs text-slate-100 truncate">{editorFile.path}</div>
                <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                  {formatBytes(editorFile.size)}
                  {editorFile.dirty ? ' · belum disimpan' : ''}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <a
                  href={`/api/files/download?path=${encodeURIComponent(editorFile.path)}`}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-700 text-xs text-slate-200 hover:bg-slate-800"
                >
                  <Download className="w-3.5 h-3.5" />
                  Unduh
                </a>
                {!editorFile.binary && (
                  <button
                    type="button"
                    disabled={editorFile.saving}
                    onClick={() => void handleSaveFile()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" />
                    {editorFile.saving ? 'Menyimpan...' : 'Simpan'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setEditorFile(null)}
                  className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            {editorFile.binary ? (
              <div className="flex-1 flex items-center justify-center p-6 text-sm text-slate-400">
                File biner tidak dapat diedit sebagai teks. Silakan gunakan tombol Unduh.
              </div>
            ) : (
              <textarea
                value={editorFile.content}
                onChange={(e) => setEditorFile((prev) => (prev ? { ...prev, content: e.target.value, dirty: true } : prev))}
                spellCheck={false}
                className="flex-1 w-full p-4 bg-[#090C10] text-slate-100 font-mono text-xs leading-relaxed resize-none focus:outline-none console-scroll"
              />
            )}
          </div>
        </div>
      )}

      {/* root.sh Viewer Modal */}
      {scriptModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-3xl max-h-[82vh] rounded-lg border border-slate-700 bg-[#0E131A] flex flex-col overflow-hidden">
            <div className="shrink-0 px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-100">foxytouxxx/freeroot — root.sh</div>
                <div className="text-[11px] text-slate-400 truncate font-mono">{scriptModal.source}</div>
              </div>
              <button
                type="button"
                onClick={() => setScriptModal(null)}
                className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="flex-1 min-h-0 overflow-auto console-scroll p-4 bg-[#090C10] font-mono text-[11px] leading-relaxed text-slate-200 whitespace-pre-wrap break-words">
              {scriptModal.loading ? 'Memuat skrip dari GitHub...' : scriptModal.content}
            </pre>
          </div>
        </div>
      )}

      {/* Reset / Wipe Confirmation Modal */}
      {confirmWipe && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-lg border border-slate-700 bg-[#0E131A] p-5 space-y-4">
            <div className="space-y-1.5">
              <h2 className="text-base font-semibold text-slate-100">Reset VM Freeroot?</h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                Semua sesi shell aktif akan ditutup dan seluruh isi folder{' '}
                <code className="font-mono text-slate-200">{status?.rootfsDir}</code> akan dihapus. Anda dapat memasang
                ulang Ubuntu 22.04.5 Jammy kapan saja dari archive lokal repo.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmWipe(false)}
                className="px-3.5 py-2 rounded-md border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handleWipeVm()}
                className="px-3.5 py-2 rounded-md bg-red-600 hover:bg-red-500 disabled:opacity-50 text-xs font-medium text-white cursor-pointer"
              >
                {busyAction ? 'Menghapus...' : 'Hapus & Reset'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
