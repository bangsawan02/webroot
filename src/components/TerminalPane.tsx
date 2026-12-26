import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import { RotateCcw, Terminal as TerminalIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { TERMINAL_THEMES, type TermThemeId } from '../types';

interface TerminalPaneProps {
  sessionId: string;
  title: string;
  active: boolean;
  fontSize: number;
  themeId: TermThemeId;
  wsConnected: boolean;
  sendMessage: (payload: Record<string, unknown>) => boolean;
  subscribe: (handler: (msg: Record<string, unknown>) => void) => () => void;
  onExitChange: (sessionId: string, exited: boolean, code: number | null) => void;
  registerApi: (
    sessionId: string,
    api: {
      sendText: (text: string) => void;
      clear: () => void;
      getBufferText: () => string;
      focus: () => void;
      restart: () => void;
    } | null,
  ) => void;
}

export function TerminalPane({
  sessionId,
  title,
  active,
  fontSize,
  themeId,
  wsConnected,
  sendMessage,
  subscribe,
  onExitChange,
  registerApi,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [exited, setExited] = useState(false);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const ctrlArmedRef = useRef(false);
  const attachedRef = useRef(false);

  useEffect(() => {
    ctrlArmedRef.current = ctrlArmed;
  }, [ctrlArmed]);

  // Mount xterm.js instance once per session tab
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize,
      lineHeight: 1.32,
      scrollback: 5000,
      convertEol: false,
      allowProposedApi: false,
      theme: TERMINAL_THEMES[themeId].theme,
    });

    const fit = new FitAddon();
    const links = new WebLinksAddon((_event, uri) => {
      // Safe external link handler without window.open popup blocking inside iframe
      const a = document.createElement('a');
      a.href = uri;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.click();
    });

    term.loadAddon(fit);
    term.loadAddon(links);
    term.open(el);

    try {
      fit.fit();
    } catch {
      // ignore if hidden
    }

    termRef.current = term;
    fitRef.current = fit;

    const inputDisposable = term.onData((data) => {
      let out = data;
      if (ctrlArmedRef.current && data.length === 1) {
        const code = data.toUpperCase().charCodeAt(0);
        if (code >= 64 && code <= 95) {
          out = String.fromCharCode(code - 64);
        }
        setCtrlArmed(false);
      }
      sendMessage({ type: 'term:input', sessionId, data: out });
    });

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      sendMessage({ type: 'term:resize', sessionId, cols, rows });
    });

    const observer = new ResizeObserver(() => {
      if (!containerRef.current || containerRef.current.offsetWidth === 0) return;
      try {
        fit.fit();
      } catch {
        // ignore transient layout
      }
    });
    observer.observe(el);

    // Subscribe to server PTY stream events
    const unsub = subscribe((msg) => {
      const msgType = String(msg.type || '');
      if (msg.sessionId !== sessionId) return;

      if (msgType === 'term:ready') {
        const isExited = Boolean(msg.exited);
        const code = typeof msg.exitCode === 'number' ? msg.exitCode : null;
        setExited(isExited);
        setExitCode(code);
        onExitChange(sessionId, isExited, code);

        term.reset();
        const scrollback = typeof msg.scrollback === 'string' ? msg.scrollback : '';
        if (scrollback) {
          term.write(scrollback);
        }
        try {
          fit.fit();
        } catch {
          // ignore
        }
        sendMessage({
          type: 'term:resize',
          sessionId,
          cols: term.cols,
          rows: term.rows,
        });
      } else if (msgType === 'term:data') {
        const data = typeof msg.data === 'string' ? msg.data : '';
        if (data) term.write(data);
      } else if (msgType === 'term:exit') {
        const code = typeof msg.code === 'number' ? msg.code : 0;
        setExited(true);
        setExitCode(code);
        onExitChange(sessionId, true, code);
        term.write(`\r\n\x1b[90m[Sesi berakhir dengan kode ${code}]\x1b[0m\r\n`);
      } else if (msgType === 'error') {
        const message = typeof msg.message === 'string' ? msg.message : 'Terminal error';
        term.write(`\r\n\x1b[31m[Error] ${message}\x1b[0m\r\n`);
      }
    });

    const getBufferText = () => {
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join('\n').trimEnd();
    };

    const restart = () => {
      setExited(false);
      setExitCode(null);
      onExitChange(sessionId, false, null);
      sendMessage({
        type: 'term:attach',
        sessionId,
        title,
        cols: term.cols || 100,
        rows: term.rows || 30,
        restart: true,
      });
      term.focus();
    };

    registerApi(sessionId, {
      sendText: (text: string) => {
        sendMessage({ type: 'term:input', sessionId, data: text });
        term.focus();
      },
      clear: () => {
        term.clear();
        term.focus();
      },
      getBufferText,
      focus: () => term.focus(),
      restart,
    });

    return () => {
      attachedRef.current = false;
      registerApi(sessionId, null);
      unsub();
      observer.disconnect();
      inputDisposable.dispose();
      resizeDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Attach whenever WebSocket connects
  useEffect(() => {
    if (!wsConnected) {
      attachedRef.current = false;
      return;
    }
    const term = termRef.current;
    if (!term || attachedRef.current) return;
    attachedRef.current = true;
    sendMessage({
      type: 'term:attach',
      sessionId,
      title,
      cols: term.cols || 100,
      rows: term.rows || 30,
    });
  }, [wsConnected, sessionId, title, sendMessage]);

  // Update theme live
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = TERMINAL_THEMES[themeId].theme;
  }, [themeId]);

  // Update font size live
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    term.options.fontSize = fontSize;
    if (active) {
      requestAnimationFrame(() => {
        try {
          fit.fit();
          sendMessage({ type: 'term:resize', sessionId, cols: term.cols, rows: term.rows });
        } catch {
          // ignore
        }
      });
    }
  }, [fontSize, active, sessionId, sendMessage]);

  // Fit and focus when tab becomes active
  useEffect(() => {
    if (!active) return;
    const raf = requestAnimationFrame(() => {
      const term = termRef.current;
      const fit = fitRef.current;
      if (!term || !fit) return;
      try {
        fit.fit();
        if (wsConnected) {
          sendMessage({ type: 'term:resize', sessionId, cols: term.cols, rows: term.rows });
        }
      } catch {
        // ignore
      }
      term.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [active, wsConnected, sessionId, sendMessage]);

  const sendSpecial = (seq: string) => {
    sendMessage({ type: 'term:input', sessionId, data: seq });
    termRef.current?.focus();
  };

  const handleRestart = () => {
    const term = termRef.current;
    if (!term) return;
    setExited(false);
    setExitCode(null);
    onExitChange(sessionId, false, null);
    sendMessage({
      type: 'term:attach',
      sessionId,
      title,
      cols: term.cols || 100,
      rows: term.rows || 30,
      restart: true,
    });
    term.focus();
  };

  const bg = TERMINAL_THEMES[themeId].bg;

  return (
    <div
      className={`absolute inset-0 flex flex-col ${active ? 'opacity-100 pointer-events-auto z-10' : 'opacity-0 pointer-events-none z-0'}`}
      style={{ backgroundColor: bg }}
      aria-hidden={!active}
    >
      <div ref={containerRef} className="flex-1 min-h-0 w-full overflow-hidden" />

      {exited && (
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2.5 border-t border-slate-800 bg-[#0E131A] text-xs text-slate-300">
          <div className="flex items-center gap-2 min-w-0">
            <TerminalIcon className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="truncate">
              Sesi shell telah berhenti{exitCode !== null ? ` (exit code ${exitCode})` : ''}.
            </span>
          </div>
          <button
            type="button"
            onClick={handleRestart}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Mulai Ulang
          </button>
        </div>
      )}

      {/* Mobile touch shortcut bar */}
      <div className="md:hidden shrink-0 flex items-center gap-1 px-2 py-1.5 border-t border-slate-800/90 bg-[#0E131A] overflow-x-auto">
        <button
          type="button"
          onClick={() => sendSpecial('\x1b')}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          ESC
        </button>
        <button
          type="button"
          onClick={() => sendSpecial('\t')}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          TAB
        </button>
        <button
          type="button"
          onClick={() => setCtrlArmed((v) => !v)}
          className={`px-2.5 py-1.5 rounded font-mono text-[11px] shrink-0 ${
            ctrlArmed ? 'bg-emerald-600 text-white' : 'bg-slate-800/80 text-slate-200 active:bg-slate-700'
          }`}
        >
          CTRL
        </button>
        <button
          type="button"
          onClick={() => sendMessage({ type: 'term:signal', sessionId, sig: 'SIGINT' })}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          ^C
        </button>
        <button
          type="button"
          onClick={() => sendSpecial('\x1b[A')}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          ↑
        </button>
        <button
          type="button"
          onClick={() => sendSpecial('\x1b[B')}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          ↓
        </button>
        <button
          type="button"
          onClick={() => sendSpecial('\x1b[D')}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          ←
        </button>
        <button
          type="button"
          onClick={() => sendSpecial('\x1b[C')}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          →
        </button>
        <button
          type="button"
          onClick={() => sendSpecial('|')}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          |
        </button>
        <button
          type="button"
          onClick={() => sendSpecial('/')}
          className="px-2.5 py-1.5 rounded bg-slate-800/80 text-slate-200 font-mono text-[11px] shrink-0 active:bg-slate-700"
        >
          /
        </button>
      </div>
    </div>
  );
}
