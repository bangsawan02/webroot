#!/bin/sh
# Restore live OpenCode session DBs from the repo backups before any serve
# starts (wired into npm prestart/predev, right after scripts/sync-repo.sh
# so the .bak files it restores are the latest pushed ones; also re-run
# by the applet server right after the VM tarball is extracted —
# a prestart restore into a not-yet-installed rootfs would be wiped by
# the VM install).
#
# Why: a hard restart discards the container filesystem, including the serve
# HOME of the :4096 serve process and its SQLite DB with all chat sessions.
# scripts/backup-db.sh pushes that DB into this repo (opencode.db.bak);
# this script materializes it back into place.
#
# Adapted from bangsawan02/kasmvnc (scripts/restore-db.sh) for this
# Freeroot applet: the primary restore target is the DB inside the
# FreeRoot VM rootfs ($FREEROOT_DIR/root/.local/share/opencode/
# opencode.db, HOME=/root in-VM). It is only touched when the VM
# rootfs is actually installed (bin/sh present); host serve HOMEs
# remain as fallbacks for standalone use.
#
# Safety: an existing live DB is kept only when it is non-empty AND passes
# a read-only SQLite integrity_check (soft restart with adopted,
# still-running serves, or a newer local DB). Missing, empty, or corrupt
# live DBs are (re)filled from the backup; without python3 the check is
# skipped and any non-empty live DB is kept as before. Restore uses the SQLite online
# backup API (python3 stdlib, integrity-checked) with a plain copy as
# fallback; stale -wal/-shm sidecars are removed. Never fails the boot:
# worst case a serve starts with a fresh empty DB and the panels keep working.
#
# Env (same names/defaults as scripts/backup-db.sh):
#   FREEROOT_DIR             FreeRoot VM rootfs (default /tmp/freeroot-vm)
#   OPENCODE_LOKAL_DB        live DB path   (default: VM rootfs DB; unset = also try $HOME, /root and /www-data-home)
#   OPENCODE_LOKAL_DB_BAK    backup in repo (default <repo>/opencode.db.bak)
set -u
# See backup-db.sh: keep musl LD_LIBRARY_PATH pollution away from glibc tools.
unset LD_LIBRARY_PATH 2>/dev/null || true

script_dir="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd)"

live_db_valid() {
  # True only if python3 can open $1 read-only and integrity_check is ok
  # (schema must also be readable). A non-SQLite/garbage file fails here
  # instead of being silently kept forever by the old non-empty test.
  python3 - "$1" <<'PY'
import sqlite3
import sys

try:
    con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
    try:
        row = con.execute("PRAGMA integrity_check").fetchone()
        ok = bool(row and row[0] == "ok")
        if ok:
            con.execute("SELECT count(*) FROM sqlite_master").fetchone()
    finally:
        con.close()
except Exception:
    ok = False
sys.exit(0 if ok else 1)
PY
}

restore_one() {
  label="$1"; bak="$2"; live="$3"
  if [ -s "$live" ]; then
    if ! command -v python3 >/dev/null 2>&1 || live_db_valid "$live"; then
      echo "[restore-db] $label: live DB exists, keeping it ($live)"
      return 0
    fi
    echo "[restore-db] $label: live DB failed integrity check, restoring from backup ($live)" >&2
  fi
  if [ ! -s "$bak" ]; then
    echo "[restore-db] $label: no backup at $bak, skipping"
    return 0
  fi
  mkdir -p "$(dirname "$live")" 2>/dev/null || true
  if [ ! -w "$(dirname "$live")" ]; then
    echo "[restore-db] $label: live DB dir not writable, skipping ($live)" >&2
    return 0
  fi
  tmp="$live.restore.$$"
  ok=0
  if command -v python3 >/dev/null 2>&1; then
    if python3 - "$bak" "$tmp" <<'PY'
import sqlite3
import sys

src, dst = sys.argv[1], sys.argv[2]
source = sqlite3.connect(f"file:{src}?mode=ro", uri=True)
dest = sqlite3.connect(dst)
try:
    source.backup(dest)
    row = dest.execute("PRAGMA integrity_check").fetchone()
    if not row or row[0] != "ok":
        raise SystemExit(f"integrity_check failed: {row}")
finally:
    dest.close()
    source.close()
PY
    then
      ok=1
    fi
  fi
  if [ "$ok" != "1" ]; then
    cp "$bak" "$tmp" 2>/dev/null && ok=1
  fi
  if [ "$ok" != "1" ]; then
    echo "[restore-db] $label: restore failed, serve will start fresh" >&2
    rm -f "$tmp"
    return 0
  fi
  rm -f "$live" "$live-wal" "$live-shm"
  mv "$tmp" "$live"
  chmod 600 "$live" 2>/dev/null || true
  echo "[restore-db] $label: restored $bak -> $live ($(du -h "$live" 2>/dev/null | cut -f1))"
}

lokal_bak="${OPENCODE_LOKAL_DB_BAK:-$repo_root/opencode.db.bak}"
freeroot_dir="${FREEROOT_DIR:-/tmp/freeroot-vm}"
if [ -n "${OPENCODE_LOKAL_DB:-}" ]; then
  restore_one "lokal" "$lokal_bak" "$OPENCODE_LOKAL_DB"
else
  # Primary target: the DB inside the FreeRoot VM rootfs — but only
  # when the rootfs is actually installed. Restoring into a bare
  # /tmp/freeroot-vm before the first VM install would be wiped by
  # that install; the applet server re-runs this script on vm:ready.
  seen=""
  vm_live="$freeroot_dir/root/.local/share/opencode/opencode.db"
  if [ -s "$freeroot_dir/bin/sh" ]; then
    restore_one "vm" "$lokal_bak" "$vm_live"
  else
    echo "[restore-db] vm: rootfs VM belum terpasang di $freeroot_dir, restore VM dilewati (dijalankan lagi setelah instalasi VM)"
  fi
  seen="$seen $vm_live"
  # Fallbacks for standalone host serve setups (preview www-data-home
  # and publish /root are different containers). Restore into every
  # well-known serve HOME (deduplicated); unwritable locations are
  # skipped inside restore_one, and an existing live DB is always kept.
  for live in \
    "${HOME:-/root}/.local/share/opencode/opencode.db" \
    "/root/.local/share/opencode/opencode.db" \
    "/www-data-home/.local/share/opencode/opencode.db"; do
    case " $seen " in *" $live "*) continue ;; esac
    seen="$seen $live"
    restore_one "lokal" "$lokal_bak" "$live"
  done
fi

exit 0
