#!/bin/sh
# Back up the live Firefox profile into this repo (tracked + pushed) as a
# single archive, firefox-profile.tar.gz, so browser data (bookmarks,
# history, logins, cookies, prefs, extensions, site storage) survives a
# hard container restart: prestart (scripts/restore-firefox.sh)
# materializes the archive back into the profile dir before anything
# starts Firefox.
#
# Adapted from bangsawan02/kasmvnc (scripts/backup-firefox.sh) for this
# Freeroot applet: Firefox runs INSIDE the FreeRoot VM (HOME=/root in
# proot, binary /opt/firefox), so the live profile is read from the host
# side of the rootfs -- $FREEROOT_DIR/root/.config/mozilla/firefox or
# $FREEROOT_DIR/root/.mozilla/firefox -- instead of the serve HOME.
# Host-side candidates are still tried afterwards for standalone use.
#
# Consistency: Firefox keeps running while this executes, so the profile
# is staged first. Firefox holds most profile DBs EXCLUSIVE-locked,
# where the SQLite online backup API blocks indefinitely (verified
# against the running ESR), so each SQLite file (*.sqlite/*.db) is
# copied as a main+(-wal)/(-journal) set and the staged copy is then
# verified (integrity_check; opening it replays/rolls back to a
# consistent state and checkpoints the WAL away), with one retry if
# the writer was mid-checkpoint. -shm sidecars and .parentlock/lock
# are never copied; all other files are plain copies, and regenerable
# downloads (security_state CRLite filters, gmp-* codec modules,
# cache2/startup caches, crash dumps) are skipped. `Locked=1` lines
# are stripped from installs.ini/profiles.ini in the staging copy.
# Without python3 a direct tar fallback (same exclusions, main DB files
# only — WAL excluded, so DBs restore to their last checkpoint) is used.
# The archive is deterministic (sorted names, fixed owner/mtime) so an
# unchanged profile compares identical and the run no-ops like
# scripts/backup-db.sh (flock + cmp); only the archive file is
# committed (--only) and pushed. NOTE: the archive contains saved
# passwords/cookies — the repo must stay private.
#
# Usage:
#   sh scripts/backup-firefox.sh                backup + commit + push
#   sh scripts/backup-firefox.sh --backup-only  archive only, no commit/push
#   npm run backup-firefox
#
# The applet server also runs this (local-only, no push) automatically
# when the KasmVNC desktop is stopped, and manually via
# POST /api/vm/kasmvnc/firefox-backup; FIREFOX_BACKUP=0 disables that
# automatic part.
#
# Env:
#   FREEROOT_DIR           FreeRoot VM rootfs (default /tmp/freeroot-vm)
#   FIREFOX_PROFILE_DIR    live profile root (default: first existing,
#                          non-empty of $FREEROOT_DIR/root/.config/mozilla/firefox,
#                          $FREEROOT_DIR/root/.mozilla/firefox,
#                          $HOME/.config/mozilla/firefox, $HOME/.mozilla/firefox,
#                          /root/.config/mozilla/firefox, /root/.mozilla/firefox)
#   FIREFOX_BACKUP_FILE    archive dest (default <repo>/firefox-profile.tar.gz)
#   FIREFOX_BACKUP_BRANCH  push branch (default: OPENCODE_DB_BACKUP_BRANCH,
#                          else current branch, else main)
set -u
export GIT_TERMINAL_PROMPT=0
unset LD_LIBRARY_PATH 2>/dev/null || true

backup_only=0
strict=0
for arg in "$@"; do
  case "$arg" in
    --backup-only) backup_only=1 ;;
    --strict) strict=1 ;;
  esac
done

script_dir="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd)"

# Same safe.directory handling as backup-db.sh (worktree owned by
# appuser, processes run as root).
if [ -n "$repo_root" ]; then
  _gc_n="${GIT_CONFIG_COUNT:-0}"
  export GIT_CONFIG_COUNT=$((_gc_n + 1))
  export "GIT_CONFIG_KEY_$_gc_n=safe.directory"
  export "GIT_CONFIG_VALUE_$_gc_n=$repo_root"
  unset _gc_n
fi

# Single instance: a second run (manual + timer) just skips.
# Native backup-tool (assets/native/) for optional archive
# encryption; BACKUP_NATIVE_BIN overrides the bundled choice.
native_tool=""
native_tool_tmp=""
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

lock_dir="${XDG_STATE_HOME:-${HOME:-/root}/.local/state}"
mkdir -p "$lock_dir" 2>/dev/null || true
if [ -w "$lock_dir" ]; then
  exec 9>"$lock_dir/firefox-backup.lock"
  if command -v flock >/dev/null 2>&1; then
    flock -n 9 || { echo "[backup-firefox] another backup is running, skipping"; exit 0; }
  fi
else
  echo "[backup-firefox] warning: lock dir not writable ($lock_dir), continuing without lock" >&2
fi

dest="${FIREFOX_BACKUP_FILE:-$repo_root/firefox-profile.tar.gz}"
case "$dest" in
  /*) ;;
  *) dest="$repo_root/$dest" ;;
esac

# Pick the live profile root: first candidate that actually has a
# profiles.ini (preview www-data-home vs publish /root are different
# containers; the Firefox that ran has the real profile).
src_db=""
if [ -n "${FIREFOX_PROFILE_DIR:-}" ]; then
  [ -s "${FIREFOX_PROFILE_DIR}/profiles.ini" ] && src_db="$FIREFOX_PROFILE_DIR"
else
  freeroot_dir="${FREEROOT_DIR:-/tmp/freeroot-vm}"
  seen=""
  for cand in \
    "$freeroot_dir/root/.config/mozilla/firefox" \
    "$freeroot_dir/root/.mozilla/firefox" \
    "${HOME:-/root}/.config/mozilla/firefox" \
    "${HOME:-/root}/.mozilla/firefox" \
    "/root/.config/mozilla/firefox" \
    "/root/.mozilla/firefox"; do
    case " $seen " in *" $cand "*) continue ;; esac
    seen="$seen $cand"
    if [ -s "$cand/profiles.ini" ]; then src_db="$cand"; break; fi
  done
fi
if [ -z "$src_db" ]; then
  echo "[backup-firefox] no Firefox profile found (no profiles.ini), skipping"
  [ "$strict" = "1" ] && exit 1
  exit 0
fi

mkdir -p "$(dirname "$dest")" 2>/dev/null || true
tmp_archive="$dest.tmp.$$"
stage_dir=""
cleanup() {
  rm -f "$tmp_archive"
  [ -n "$stage_dir" ] && rm -rf "$stage_dir"
  [ -n "$native_tool_tmp" ] && rm -f "$native_tool_tmp" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

failed=0
if command -v python3 >/dev/null 2>&1; then
  stage_dir="$(mktemp -d 2>/dev/null || true)"
  if [ -z "$stage_dir" ] || ! python3 - "$src_db" "$stage_dir/firefox" <<'PY'
import os
import shutil
import sqlite3
import sys

src, dst = sys.argv[1], sys.argv[2]
EXCLUDE_DIRS = {"security_state", "gmp-gmpopenh264", "gmp-widevinecdm",
                "cache2", "startupCache", "shader-cache",
                "minidumps", "crashes"}
EXCLUDE_FILES = {".parentlock", "lock"}
SKIP_SUFFIXES = ("-wal", "-shm", "-journal")
SQLITE_SUFFIXES = (".sqlite", ".sqlite3", ".db")

copied = 0
bad_copies = []

def strip_locked(path):
    try:
        with open(path, encoding="utf-8", errors="ignore") as fh:
            lines = fh.readlines()
    except OSError:
        return
    kept = [ln for ln in lines if not ln.strip().startswith("Locked=")]
    if len(kept) != len(lines):
        with open(path, "w", encoding="utf-8") as fh:
            fh.writelines(kept)

def copy_db_set(s_path, d_path):
    shutil.copy2(s_path, d_path)
    for suffix in ("-wal", "-journal"):
        side = s_path + suffix
        if os.path.exists(side):
            try:
                shutil.copy2(side, d_path + suffix)
            except OSError:
                pass

def staged_db_ok(d_path):
    try:
        con = sqlite3.connect(d_path, timeout=1)
        try:
            row = con.execute("PRAGMA integrity_check").fetchone()
            return bool(row and row[0] == "ok")
        finally:
            con.close()
    except sqlite3.Error:
        return False

def copy_sqlite_file(s_path, d_path):
    copy_db_set(s_path, d_path)
    if staged_db_ok(d_path):
        return True
    for suffix in ("-wal", "-shm", "-journal"):
        try:
            os.remove(d_path + suffix)
        except OSError:
            pass
    copy_db_set(s_path, d_path)
    if staged_db_ok(d_path):
        return True
    bad_copies.append(s_path)
    return False

for root, dirs, files in os.walk(src):
    rel_root = os.path.relpath(root, src)
    dirs.sort()
    pruned = []
    for d in dirs:
        rel = d if rel_root == "." else os.path.join(rel_root, d)
        parts = rel.split(os.sep)
        if d in EXCLUDE_DIRS:
            continue
        if len(parts) >= 2 and parts[-2:] == ["storage", "temporary"]:
            continue
        pruned.append(d)
    dirs[:] = pruned
    out_root = dst if rel_root == "." else os.path.join(dst, rel_root)
    os.makedirs(out_root, exist_ok=True)
    try:
        os.chmod(out_root, 0o700)
    except OSError:
        pass
    for name in sorted(files):
        if name in EXCLUDE_FILES or name.endswith(SKIP_SUFFIXES):
            continue
        s_path = os.path.join(root, name)
        d_path = os.path.join(out_root, name)
        try:
            if name.lower().endswith(SQLITE_SUFFIXES):
                copy_sqlite_file(s_path, d_path)
            else:
                shutil.copy2(s_path, d_path)
        except (OSError, sqlite3.Error) as exc:
            print(f"[backup-firefox] warning: skipping {s_path}: {exc}", file=sys.stderr)
            continue
        copied += 1
        if name in ("installs.ini", "profiles.ini"):
            strip_locked(d_path)

# Staged verification may have left -shm indexes behind; never archive them.
for root, _dirs, files in os.walk(dst):
    for name in files:
        if name.endswith("-shm"):
            try:
                os.remove(os.path.join(root, name))
            except OSError:
                pass

if bad_copies:
    print(f"[backup-firefox] warning: {len(bad_copies)} staged DBs "
          "failed integrity_check after one retry (kept as copied): "
          + ", ".join(bad_copies[:5]), file=sys.stderr)

if copied == 0:
    print("[backup-firefox] staged copy is empty, aborting", file=sys.stderr)
    sys.exit(1)
PY
  then
    echo "[backup-firefox] staging copy failed" >&2
    failed=1
  elif ! tar --sort=name --owner=0 --group=0 --numeric-owner \
      --mtime='UTC 2000-01-01' -czf "$tmp_archive" -C "$stage_dir" firefox; then
    echo "[backup-firefox] tar failed" >&2
    failed=1
  fi
else
  # No python3: direct tar with the same exclusions (SQLite WAL files
  # are skipped, so DBs restore to their last checkpointed state).
  src_base="$(basename "$src_db")"
  src_parent="$(dirname "$src_db")"
  if [ "$src_base" = "firefox" ]; then
    tar_transform_arg=""
  else
    tar_transform_arg="--transform=s|^${src_base}|firefox|"
  fi
  if [ -n "$tar_transform_arg" ]; then
    tar --sort=name --owner=0 --group=0 --numeric-owner \
      --mtime='UTC 2000-01-01' --warning=no-file-changed \
      "$tar_transform_arg" \
      --exclude='.parentlock' --exclude='lock' \
      --exclude='*-wal' --exclude='*-shm' --exclude='*-journal' \
      --exclude='security_state' --exclude='gmp-gmpopenh264' \
      --exclude='gmp-widevinecdm' --exclude='cache2' \
      --exclude='startupCache' --exclude='shader-cache' \
      --exclude='minidumps' --exclude='crashes' \
      --exclude='storage/temporary' \
      -czf "$tmp_archive" -C "$src_parent" "$src_base" || {
        echo "[backup-firefox] tar fallback failed" >&2
        failed=1
      }
  else
    tar --sort=name --owner=0 --group=0 --numeric-owner \
      --mtime='UTC 2000-01-01' --warning=no-file-changed \
      --exclude='.parentlock' --exclude='lock' \
      --exclude='*-wal' --exclude='*-shm' --exclude='*-journal' \
      --exclude='security_state' --exclude='gmp-gmpopenh264' \
      --exclude='gmp-widevinecdm' --exclude='cache2' \
      --exclude='startupCache' --exclude='shader-cache' \
      --exclude='minidumps' --exclude='crashes' \
      --exclude='storage/temporary' \
      -czf "$tmp_archive" -C "$src_parent" "$src_base" || {
        echo "[backup-firefox] tar fallback failed" >&2
        failed=1
      }
  fi
fi
[ "$failed" != "0" ] && exit 1

# Optional encryption of the finished archive (native tool only,
# FNBK1 header; restore-firefox.sh decrypts transparently). Refuses
# to store plaintext when encryption was requested but unavailable.
# Random salt/nonce means the cmp "unchanged" shortcut below will
# (correctly) never match while encryption is on.
if [ "${BACKUP_ENCRYPTION:-0}" = "1" ]; then
  if [ -z "$native_tool" ] || [ -z "${BACKUP_PASSPHRASE:-}" ]; then
    echo "[backup-firefox] BACKUP_ENCRYPTION=1 but native backup-tool or BACKUP_PASSPHRASE unavailable, refusing plaintext archive" >&2
    exit 1
  fi
  enc_tmp="$tmp_archive.enc.$$"
  if ! "$native_tool" encrypt "$tmp_archive" "$enc_tmp"; then
    rm -f "$enc_tmp"
    echo "[backup-firefox] encryption failed, refusing plaintext archive" >&2
    exit 1
  fi
  mv "$enc_tmp" "$tmp_archive"
  echo "[backup-firefox] archive encrypted (native backup-tool)"
fi

chmod 600 "$tmp_archive" 2>/dev/null || true
if [ -f "$dest" ] && cmp -s "$tmp_archive" "$dest"; then
  echo "[backup-firefox] unchanged, nothing to do"
else
  mv "$tmp_archive" "$dest"
  echo "[backup-firefox] backed up $src_db -> $dest ($(du -h "$dest" | cut -f1))"
fi

[ "$backup_only" = "1" ] && exit 0

is_git=0
if [ -n "$repo_root" ] && command -v git >/dev/null 2>&1 && git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  is_git=1
fi
if [ "$is_git" = "0" ]; then
  echo "[backup-firefox] warning: no git checkout/binary here; archive updated locally but NOT committed/pushed" >&2
  exit 0
fi

case "$dest" in
  "$repo_root"/*) dest_rel="${dest#"$repo_root"/}" ;;
  *) echo "[backup-firefox] warning: archive is outside the repo: $dest; updated locally, skipping its commit" >&2; exit 0 ;;
esac

if ! git -C "$repo_root" config user.email >/dev/null 2>&1; then
  export GIT_AUTHOR_NAME="firefox-backup" GIT_AUTHOR_EMAIL="firefox-backup@localhost"
  export GIT_COMMITTER_NAME="firefox-backup" GIT_COMMITTER_EMAIL="firefox-backup@localhost"
fi

git -C "$repo_root" add -- "$dest_rel"
if git -C "$repo_root" diff --cached --quiet -- "$dest_rel"; then
  echo "[backup-firefox] no staged changes after add, skipping commit"
  exit 0
fi
msg="chore(firefox): backup firefox profile $(date -u +%FT%TZ)"
if ! git -C "$repo_root" commit -m "$msg" --only -- "$dest_rel" >/dev/null; then
  echo "[backup-firefox] commit failed" >&2
  exit 1
fi
echo "[backup-firefox] committed: $msg"

current_branch="$(git -C "$repo_root" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
[ "$current_branch" = "HEAD" ] && current_branch="main"
branch="${FIREFOX_BACKUP_BRANCH:-$current_branch}"
orphan_db_branch="${OPENCODE_DB_BACKUP_BRANCH:-db-backup}"
if [ "$branch" = "$orphan_db_branch" ] && [ "$branch" != "$current_branch" ]; then
  echo "[backup-firefox] refusing to push Firefox archive to orphan DB backup branch '$orphan_db_branch'; set FIREFOX_BACKUP_BRANCH" >&2
  exit 1
fi
remote_url="$(git -C "$repo_root" remote get-url origin 2>/dev/null || true)"
timeout_cmd=""
command -v timeout >/dev/null 2>&1 && timeout_cmd="timeout 120"

do_push() {
  case "$remote_url" in
    https://github.com/*)
      if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
        $timeout_cmd git -C "$repo_root" -c credential.helper='!f() { echo username=x-access-token; echo password=${GH_TOKEN:-$GITHUB_TOKEN}; }; f' push origin "HEAD:$branch"
        return $?
      fi
      ;;
  esac
  $timeout_cmd git -C "$repo_root" push origin "HEAD:$branch"
}
do_pull_rebase() {
  case "$remote_url" in
    https://github.com/*)
      if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
        $timeout_cmd git -C "$repo_root" -c credential.helper='!f() { echo username=x-access-token; echo password=${GH_TOKEN:-$GITHUB_TOKEN}; }; f' pull --rebase --autostash origin "$branch"
        return $?
      fi
      ;;
  esac
  $timeout_cmd git -C "$repo_root" pull --rebase --autostash origin "$branch"
}

if do_push; then
  echo "[backup-firefox] pushed to origin/$branch"
  exit 0
fi
echo "[backup-firefox] push failed; trying one fetch + rebase + push" >&2
if do_pull_rebase >/dev/null 2>&1 && do_push; then
  echo "[backup-firefox] pushed to origin/$branch after rebase"
  exit 0
fi
git -C "$repo_root" rebase --abort >/dev/null 2>&1 || true
echo "[backup-firefox] push still failing; backup commit stays local (next run retries)" >&2
exit 1
