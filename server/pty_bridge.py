#!/usr/bin/env python3
"""
Lightweight, zero-dependency interactive PTY bridge for Freeroot WebUI.
Reads JSON-line commands from stdin:
  {"type": "data", "data": "<base64>"}
  {"type": "resize", "cols": 80, "rows": 24}
  {"type": "signal", "sig": "SIGINT"}
Writes raw PTY output bytes to stdout.
Works on both Debian 12 (gVisor) and Ubuntu 22.04 (Jammy / Cloud Run).
"""
import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import tty


def set_winsize(fd: int, rows: int, cols: int) -> None:
    rows = max(4, min(500, int(rows)))
    cols = max(10, min(500, int(cols)))
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


def main() -> int:
    if len(sys.argv) < 4:
        sys.stderr.write("Usage: pty_bridge.py <cols> <rows> <cmd> [args...]\n")
        return 2

    cols = int(sys.argv[1])
    rows = int(sys.argv[2])
    cmd = sys.argv[3:]

    pid, master_fd = pty.fork()
    if pid == 0:
        try:
            os.environ.setdefault("TERM", "xterm-256color")
            os.environ.setdefault("COLORTERM", "truecolor")
            os.execvp(cmd[0], cmd)
        except Exception as exc:
            sys.stderr.write(f"Failed to exec {cmd[0]}: {exc}\n")
            os._exit(127)

    try:
        set_winsize(master_fd, rows, cols)
    except OSError:
        pass

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()

    os.set_blocking(stdin_fd, False)
    os.set_blocking(master_fd, False)

    stopping = False

    def cleanup_handler(_signum, _frame):
        nonlocal stopping
        stopping = True
        try:
            os.killpg(pid, signal.SIGHUP)
        except OSError:
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass

    signal.signal(signal.SIGTERM, cleanup_handler)
    signal.signal(signal.SIGINT, cleanup_handler)
    signal.signal(signal.SIGHUP, cleanup_handler)

    stdin_buf = b""
    stdin_closed = False
    child_exit_code = None
    sig_map = {
        "SIGINT": signal.SIGINT,
        "SIGTERM": signal.SIGTERM,
        "SIGHUP": signal.SIGHUP,
        "SIGQUIT": signal.SIGQUIT,
        "SIGKILL": signal.SIGKILL,
    }

    try:
        while not stopping:
            rlist = [master_fd] if stdin_closed else [master_fd, stdin_fd]
            try:
                readable, _, _ = select.select(rlist, [], [], 0.2)
            except InterruptedError:
                continue
            except OSError:
                break

            if master_fd in readable:
                try:
                    data = os.read(master_fd, 65536)
                    if not data:
                        break
                    # Write all bytes safely to stdout
                    view = memoryview(data)
                    written = 0
                    while written < len(view):
                        try:
                            n = os.write(stdout_fd, view[written:])
                            if n <= 0:
                                break
                            written += n
                        except BlockingIOError:
                            select.select([], [stdout_fd], [], 0.5)
                        except OSError:
                            stopping = True
                            break
                except OSError as exc:
                    if exc.errno in (errno.EIO, errno.EBADF):
                        break
                    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                        pass
                    else:
                        break

            if not stdin_closed and stdin_fd in readable:
                try:
                    chunk = os.read(stdin_fd, 65536)
                    if not chunk:
                        stdin_closed = True
                    else:
                        stdin_buf += chunk
                    while b"\n" in stdin_buf:
                        line, stdin_buf = stdin_buf.split(b"\n", 1)
                        if not line.strip():
                            continue
                        text_line = line.decode("utf-8", errors="ignore").strip()
                        msg_type = None
                        raw_b64 = ""
                        r_cols = 80
                        r_rows = 24
                        sig_name = ""
                        if text_line.startswith("D "):
                            msg_type = "data"
                            raw_b64 = text_line[2:]
                        elif text_line.startswith("R "):
                            parts = text_line[2:].split()
                            if len(parts) == 2:
                                msg_type = "resize"
                                try:
                                    r_cols = int(parts[0])
                                    r_rows = int(parts[1])
                                except ValueError:
                                    msg_type = None
                        elif text_line.startswith("S "):
                            msg_type = "signal"
                            sig_name = text_line[2:].strip().upper()
                        else:
                            try:
                                msg = json.loads(text_line)
                            except ValueError:
                                continue
                            msg_type = msg.get("type")
                            raw_b64 = msg.get("data", "")
                            r_cols = msg.get("cols", 80)
                            r_rows = msg.get("rows", 24)
                            sig_name = str(msg.get("sig", "")).upper()

                        if msg_type == "data":
                            if isinstance(raw_b64, str) and raw_b64:
                                payload = base64.b64decode(raw_b64)
                                view = memoryview(payload)
                                sent = 0
                                while sent < len(view):
                                    try:
                                        n = os.write(master_fd, view[sent:])
                                        if n <= 0:
                                            break
                                        sent += n
                                    except BlockingIOError:
                                        select.select([], [master_fd], [], 0.2)
                                    except OSError:
                                        stopping = True
                                        break
                        elif msg_type == "resize":
                            try:
                                set_winsize(master_fd, r_rows, r_cols)
                            except OSError:
                                pass
                        elif msg_type == "signal":
                            sig = sig_map.get(sig_name)
                            if sig is not None:
                                try:
                                    os.killpg(pid, sig)
                                except OSError:
                                    try:
                                        os.kill(pid, sig)
                                    except OSError:
                                        pass
                except OSError as exc:
                    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                        pass
                    else:
                        stdin_closed = True

            # Non-blocking check if child has exited
            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    child_exit_code = os.waitstatus_to_exitcode(status)
                    # Drain any remaining PTY bytes briefly
                    for _ in range(15):
                        try:
                            r, _, _ = select.select([master_fd], [], [], 0.02)
                            if not r:
                                break
                            tail = os.read(master_fd, 65536)
                            if not tail:
                                break
                            os.write(stdout_fd, tail)
                        except OSError:
                            break
                    return child_exit_code
            except ChildProcessError:
                break
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        if child_exit_code is None:
            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    child_exit_code = os.waitstatus_to_exitcode(status)
            except ChildProcessError:
                child_exit_code = 0
        if child_exit_code is None:
            try:
                os.killpg(pid, signal.SIGTERM)
            except OSError:
                pass
            try:
                wpid, status = os.waitpid(pid, 0)
                if wpid == pid:
                    child_exit_code = os.waitstatus_to_exitcode(status)
            except ChildProcessError:
                child_exit_code = 0

    return child_exit_code if child_exit_code is not None else 0


if __name__ == "__main__":
    raise SystemExit(main())
