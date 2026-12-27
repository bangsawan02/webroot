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
#   OPENCODE_LOKAL_DB_BAK    backup in repo (default <repo>/opencode.db.bak;
#                            unset = prefer origin/db-backup orphan branch)
#   OPENCODE_DB_BACKUP_BRANCH orphan backup branch name (default db-backup)
set -u
# See backup-db.sh: keep musl LD_LIBRARY_PATH pollution away from glibc tools.
unset LD_LIBRARY_PATH 2>/dev/null || true

force=0
strict=0
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    --strict) strict=1 ;;
  esac
done
[ "${OPENCODE_DB_RESTORE_FORCE:-}" = "1" ] && force=1

script_dir="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd)"

# safe.directory via env (same handling as backup-db.sh) so the
# origin fetch below works regardless of repo ownership vs $HOME.
if [ -n "$repo_root" ]; then
  _gc_n="${GIT_CONFIG_COUNT:-0}"
  export GIT_CONFIG_COUNT=$((_gc_n + 1))
  export "GIT_CONFIG_KEY_$_gc_n=safe.directory"
  export "GIT_CONFIG_VALUE_$_gc_n=$repo_root"
  unset _gc_n
fi

# Native backup-tool (assets/native/) preferred over python3 when it
# runs on this architecture. BACKUP_NATIVE_BIN overrides the choice.
native_tool=""
native_tool_tmp=""
remote_bak_tmp=""
cleanup_all() {
  [ -n "$remote_bak_tmp" ] && rm -f "$remote_bak_tmp" 2>/dev/null || true
  [ -n "$native_tool_tmp" ] && rm -f "$native_tool_tmp" 2>/dev/null || true
}
trap cleanup_all EXIT INT TERM

resolve_native_tool() {
  cand=""
  if [ -n "${BACKUP_NATIVE_BIN:-}" ] && [ -f "$BACKUP_NATIVE_BIN" ]; then
    cand="$BACKUP_NATIVE_BIN"
  else
    case "$(uname -m 2>/dev/null || echo unknown)" in
      x86_64|amd64) cand="$repo_root/assets/native/backup-tool-amd64" ;;
      aarch64|arm64) cand="$repo_root/assets/native/backup-tool-arm64" ;;
    esac
  fi
  [ -n "$cand" ] && [ -f "$cand" ] || return 1
  if [ ! -x "$cand" ]; then
    chmod +x "$cand" 2>/dev/null || true
  fi
  if [ ! -x "$cand" ] && [ -r "$cand" ]; then
    native_tool_tmp="$(mktemp "${TMPDIR:-/tmp}/backup-tool.XXXXXX" 2>/dev/null || true)"
    if [ -n "$native_tool_tmp" ] && cp "$cand" "$native_tool_tmp" 2>/dev/null && chmod +x "$native_tool_tmp" 2>/dev/null; then
      cand="$native_tool_tmp"
    fi
  fi
  if [ -x "$cand" ] && "$cand" version >/dev/null 2>&1; then
    native_tool="$cand"
    return 0
  fi
  if [ -n "$native_tool_tmp" ]; then
    rm -f "$native_tool_tmp" 2>/dev/null || true
    native_tool_tmp=""
  fi
  return 1
}
resolve_native_tool || true

# Returns: 0 = valid, 1 = invalid/corrupt, 2 = no validator available
live_db_valid() {
  if [ -n "$native_tool" ]; then
    "$native_tool" integrity "$1" >/dev/null 2>&1
    rc=$?
    [ "$rc" = "0" ] && return 0
    [ "$rc" = "1" ] && return 1
    # rc >= 2: binary cannot inspect SQLite — fall through to python3/node.
  fi
  if command -v python3 >/dev/null 2>&1; then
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
    return $?
  fi
  if command -v node >/dev/null 2>&1; then
    node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
let ok = false;
try {
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  try {
    const row = db.prepare("PRAGMA integrity_check").get();
    ok = Boolean(row && row.integrity_check === "ok");
    if (ok) db.prepare("SELECT count(*) AS c FROM sqlite_master").get();
  } finally {
    db.close();
  }
} catch {
  ok = false;
}
process.exit(ok ? 0 : 1);
' "$1" >/dev/null 2>&1
    return $?
  fi
  return 2
}

failed=0
restored_count=0

restore_one() {
  label="$1"; bak="$2"; live="$3"
  live_valid_rc=1
  if [ -s "$live" ]; then
    live_db_valid "$live"
    live_valid_rc=$?
    if [ "$force" != "1" ] && { [ "$live_valid_rc" = "0" ] || [ "$live_valid_rc" = "2" ]; }; then
      echo "[restore-db] $label: live DB exists, keeping it ($live)"
      return 0
    fi
    if [ "$force" = "1" ]; then
      echo "[restore-db] $label: force restore requested, replacing live DB ($live)"
    else
      echo "[restore-db] $label: live DB failed integrity check, restoring from backup ($live)" >&2
    fi
  fi
  if [ ! -s "$bak" ]; then
    echo "[restore-db] $label: no backup at $bak, skipping"
    [ "$strict" = "1" ] && failed=1
    return 0
  fi
  mkdir -p "$(dirname "$live")" 2>/dev/null || true
  if [ ! -w "$(dirname "$live")" ]; then
    echo "[restore-db] $label: live DB dir not writable, skipping ($live)" >&2
    [ "$strict" = "1" ] && failed=1
    return 0
  fi
  # Encrypted archive? Decrypt to a plain temp first (native tool +
  # BACKUP_PASSPHRASE). Ciphertext must never fall through to the
  # sqlite-backup/cp paths below as if it were a DB.
  src_bak="$bak"
  plain_tmp=""
  encrypted=0
  if [ -n "$native_tool" ]; then
    "$native_tool" is-encrypted "$bak" >/dev/null 2>&1 && encrypted=1
  elif [ "$(head -c 5 "$bak" 2>/dev/null || true)" = "FNBK1" ]; then
    encrypted=1
  fi
  if [ "$encrypted" = "1" ]; then
    if [ -z "$native_tool" ] || [ -z "${BACKUP_PASSPHRASE:-}" ]; then
      echo "[restore-db] $label: backup terenkripsi tapi native backup-tool/BACKUP_PASSPHRASE tidak tersedia, melewati" >&2
      failed=1
      return 0
    fi
    plain_tmp="$live.restore-plain.$$"
    if ! "$native_tool" decrypt "$bak" "$plain_tmp"; then
      echo "[restore-db] $label: decrypt backup gagal, melewati" >&2
      rm -f "$plain_tmp"
      failed=1
      return 0
    fi
    chmod 600 "$plain_tmp" 2>/dev/null || true
    src_bak="$plain_tmp"
  fi
  tmp="$live.restore.$$"
  ok=0
  if [ -n "$native_tool" ]; then
    "$native_tool" sqlite-backup "$src_bak" "$tmp" && ok=1
  fi
  if [ "$ok" != "1" ] && command -v python3 >/dev/null 2>&1; then
    if python3 - "$src_bak" "$tmp" <<'PY'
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
  if [ "$ok" != "1" ] && command -v node >/dev/null 2>&1 && [ -f "$script_dir/backup-db.mjs" ]; then
    OPENCODE_DB="$src_bak" OPENCODE_DB_BACKUP_FILE="$tmp" node "$script_dir/backup-db.mjs" >/dev/null 2>&1 && ok=1
  fi
  if [ "$ok" != "1" ]; then
    if cp "$src_bak" "$tmp" 2>/dev/null; then
      live_db_valid "$tmp"
      cp_rc=$?
      if [ "$cp_rc" = "0" ] || [ "$cp_rc" = "2" ]; then
        ok=1
      else
        rm -f "$tmp"
      fi
    fi
  fi
  if [ "$ok" != "1" ]; then
    echo "[restore-db] $label: restore failed, existing DB left untouched" >&2
    rm -f "$tmp"
    [ -n "$plain_tmp" ] && rm -f "$plain_tmp" "$plain_tmp-wal" "$plain_tmp-shm"
    failed=1
    return 0
  fi
  if [ "$force" = "1" ] && [ -s "$live" ] && [ "$live_valid_rc" = "0" ]; then
    aside="$live.pre-restore-$(date +%Y%m%d%H%M%S)"
    [ -e "$aside" ] && aside="${aside}-$$"
    mv "$live" "$aside" 2>/dev/null || true
    echo "[restore-db] $label: previous live DB moved aside to $aside"
  else
    rm -f "$live"
  fi
  rm -f "$live-wal" "$live-shm"
  mv "$tmp" "$live"
  [ -n "$plain_tmp" ] && rm -f "$plain_tmp" "$plain_tmp-wal" "$plain_tmp-shm"
  chmod 600 "$live" 2>/dev/null || true
  restored_count=$((restored_count + 1))
  echo "[restore-db] $label: restored $bak -> $live ($(du -h "$live" 2>/dev/null | cut -f1))"
}

lokal_bak="${OPENCODE_LOKAL_DB_BAK:-${OPENCODE_DB_BACKUP_FILE:-$repo_root/opencode.db.bak}}"
freeroot_dir="${FREEROOT_DIR:-/tmp/freeroot-vm}"

# Preferred archive source: the orphan db-backup branch (latest
# pushed .bak, single-commit history — see backup-db.sh). Fetch it
# and materialize opencode.db.bak to a temp file; fall back to the
# worktree copy when git/fetch is unavailable or the branch does not
# exist yet. An explicit OPENCODE_LOKAL_DB_BAK / OPENCODE_DB_BACKUP_FILE always wins.
remote_bak_tmp=""
if [ -z "${OPENCODE_LOKAL_DB_BAK:-}" ] && [ -z "${OPENCODE_DB_BACKUP_FILE:-}" ] && [ "${OPENCODE_DB_PREFER_LOCAL:-0}" != "1" ] && command -v git >/dev/null 2>&1 && git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  backup_branch="${OPENCODE_DB_BACKUP_BRANCH:-db-backup}"
  remote_url="$(git -C "$repo_root" remote get-url origin 2>/dev/null || true)"
  fetch_ok=0
  case "$remote_url" in
    https://github.com/*)
      if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
        git -C "$repo_root" -c credential.helper='!f() { echo username=x-access-token; echo password=${GH_TOKEN:-$GITHUB_TOKEN}; }; f' fetch origin "$backup_branch" >/dev/null 2>&1 && fetch_ok=1
      else
        git -C "$repo_root" fetch origin "$backup_branch" >/dev/null 2>&1 && fetch_ok=1
      fi
      ;;
    *)
      git -C "$repo_root" fetch origin "$backup_branch" >/dev/null 2>&1 && fetch_ok=1
      ;;
  esac
  if [ "$fetch_ok" = "1" ]; then
    use_remote=1
    if [ -s "$lokal_bak" ]; then
      local_ts="$(stat -c %Y "$lokal_bak" 2>/dev/null || echo 0)"
      remote_ts="$(git -C "$repo_root" show -s --format=%ct "origin/$backup_branch" 2>/dev/null || echo 0)"
      case "$local_ts:$remote_ts" in
        [0-9]*:[0-9]*)
          if [ "$local_ts" -gt "$remote_ts" ]; then
            use_remote=0
            echo "[restore-db] memakai arsip lokal yang lebih baru daripada origin/$backup_branch"
          fi
          ;;
      esac
    fi
    if [ "$use_remote" = "1" ]; then
      remote_sha="$(git -C "$repo_root" ls-tree "origin/$backup_branch" -- opencode.db.bak 2>/dev/null | awk '{print $3}')"
      if [ -n "$remote_sha" ]; then
        remote_bak_tmp="$(mktemp "${TMPDIR:-/tmp}/opencode-restore-bak.XXXXXX" 2>/dev/null || true)"
        if [ -n "$remote_bak_tmp" ] && git -C "$repo_root" cat-file -p "$remote_sha" > "$remote_bak_tmp" 2>/dev/null && [ -s "$remote_bak_tmp" ]; then
          lokal_bak="$remote_bak_tmp"
          echo "[restore-db] memakai arsip dari origin/$backup_branch"
        else
          [ -n "$remote_bak_tmp" ] && rm -f "$remote_bak_tmp"
          remote_bak_tmp=""
        fi
      fi
    fi
  fi
fi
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

if [ "$strict" = "1" ] && [ "$failed" != "0" ]; then
  exit 1
fi
exit 0
