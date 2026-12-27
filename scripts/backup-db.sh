#!/bin/sh
# Online-backup the live OpenCode session DB into this repo (tracked +
# pushed), so chat sessions survive a hard container restart: after the
# filesystem is discarded, prestart runs sync-repo.sh (latest repo state)
# then restore-db.sh, which materializes this .bak file back into the
# serve HOME:
#
#   vm     (opencode serve in FreeRoot VM, HOME=/root)    -> opencode.db.bak
#
# Adapted from bangsawan02/kasmvnc (scripts/backup-db.sh) for this
# Freeroot applet: the serve runs INSIDE the FreeRoot VM, so the live
# DB is read host-side from $FREEROOT_DIR/root/.local/share/opencode/
# opencode.db (first candidate below; host serve HOMEs remain as
# fallbacks for standalone use). The archive is opencode.db.bak at the
# repo root — it contains all chat sessions, keep the repo private.
#
# The live DBs are in WAL mode while `opencode serve` runs, so never copy
# the raw files: this uses the SQLite online backup API (python3 stdlib),
# falling back to scripts/backup-db.mjs (node:sqlite VACUUM INTO) when
# python3 is absent, which yields a single consistent file either way.
# Only the .bak files are committed (--only); other working-tree changes
# are left alone. Push reuses the existing remote auth, or
# GH_TOKEN/GITHUB_TOKEN via a credential helper when the remote is a plain
# https://github.com/... URL (same pattern as scripts/sync-repo.sh; the
# token is expanded by the helper shell from the env, never stored).
# With no git binary/checkout the .bak files are still updated in place
# and only the commit/push step is skipped with a warning.
#
# Usage:
#   sh scripts/backup-db.sh                backup + commit + push (no-op if unchanged)
#   sh scripts/backup-db.sh --backup-only  backup only, no commit/push
#   npm run backup-db                      same as the first form
#
# IMPORTANT: the applet server (server.ts / server/opencode-db.ts)
# runs this automatically every OPENCODE_DB_BACKUP_INTERVAL seconds
# (default 900) while a serve is active and once when the serve stops
# (including server SIGTERM shutdown, best effort); OPENCODE_DB_BACKUP=0
# or VM_AUTO_INSTALL-style opt-outs aside, SIGKILL/hard power loss
# cannot be caught, so sessions newer than the last periodic run can
# still be lost on a hard restart — run this manually before
# publishing or before an expected hard restart when that window matters.
#
# Env:
#   FREEROOT_DIR              FreeRoot VM rootfs (default /tmp/freeroot-vm)
#   OPENCODE_LOKAL_DB         live DB path (default: newest existing of the VM rootfs DB first, then $HOME/, /root/ and /www-data-home/ .local/share/opencode/opencode.db)
#   OPENCODE_LOKAL_DB_BAK     backup dest  (default <repo>/opencode.db.bak)
#   OPENCODE_DB_CANDIDATES    colon-separated live DB paths to consider when
#                             OPENCODE_LOKAL_DB is unset (default: the
#                             well-known serve HOMEs below; first entry
#                             wins mtime ties)
#   OPENCODE_DB / OPENCODE_DB_BACKUP_FILE
#                             upstream-compatible single-DB override: if set,
#                             back up only this pair instead of the defaults.
#   OPENCODE_DB_BACKUP_BRANCH push branch (default: current branch, else main)
#   BACKUP_NATIVE_BIN       override path to native backup-tool binary
#   BACKUP_ENCRYPTION=1     encrypt the .bak archive (native tool only,
#                           refuses plaintext when tool/passphrase missing)
#   BACKUP_PASSPHRASE       encryption passphrase (env only, never argv;
#                           set like a secret, e.g. alongside GH_TOKEN)
set -u
export GIT_TERMINAL_PROMPT=0
# Shells that inherited a musl rootfs LD_LIBRARY_PATH (musl libs) can
# segfault glibc helpers such as git-remote-https; all tools used here are
# system (glibc) binaries, so drop it for this process.
unset LD_LIBRARY_PATH 2>/dev/null || true

backup_only=0
[ "${1:-}" = "--backup-only" ] && backup_only=1

script_dir="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd)"

# The publish container mounts this worktree owned by appuser while
# processes run as root, so plain git calls fail with "dubious ownership"
# whenever the process HOME has no safe.directory entry (e.g. /root, the
# bridge's HOME). Appending safe.directory=<repo> via GIT_CONFIG_* env —
# read by every git child process, including the timeout-wrapped
# push/pull below (an external `timeout` binary bypasses shell
# functions) — keeps the backup commit/push working regardless of HOME.
if [ -n "$repo_root" ]; then
  _gc_n="${GIT_CONFIG_COUNT:-0}"
  export GIT_CONFIG_COUNT=$((_gc_n + 1))
  export "GIT_CONFIG_KEY_$_gc_n=safe.directory"
  export "GIT_CONFIG_VALUE_$_gc_n=$repo_root"
  unset _gc_n
fi

is_git=0
if [ -n "$repo_root" ] && command -v git >/dev/null 2>&1 && git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  is_git=1
fi

# Single instance: a second run (manual + timer) just skips. The lock lives
# in the state dir, not .git, so it works in checkout-less workspace copies.
lock_dir="${XDG_STATE_HOME:-${HOME:-/root}/.local/state}"
mkdir -p "$lock_dir" 2>/dev/null || true
if [ -w "$lock_dir" ]; then
  exec 9>"$lock_dir/opencode-backup.lock"
  if command -v flock >/dev/null 2>&1; then
    flock -n 9 || { echo "[backup-db] another backup is running, skipping"; exit 0; }
  fi
else
  echo "[backup-db] warning: lock dir not writable ($lock_dir), continuing without lock" >&2
fi

failed=0
changed_dests=""

note_changed() {
  case " $changed_dests " in
    *" $1 "*) ;;
    *) changed_dests="$changed_dests $1" ;;
  esac
}

# Native backup-tool (assets/native/, C + static SQLite) preferred
# over python3/node fallbacks when it runs on this architecture.
# BACKUP_NATIVE_BIN overrides the bundled choice (testing/custom).
native_tool=""
resolve_native_tool() {
  cand=""
  if [ -n "${BACKUP_NATIVE_BIN:-}" ] && [ -x "$BACKUP_NATIVE_BIN" ]; then
    cand="$BACKUP_NATIVE_BIN"
  else
    case "$(uname -m 2>/dev/null || echo unknown)" in
      x86_64|amd64) cand="$repo_root/assets/native/backup-tool-amd64" ;;
      aarch64|arm64) cand="$repo_root/assets/native/backup-tool-arm64" ;;
    esac
  fi
  if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" version >/dev/null 2>&1; then
    native_tool="$cand"
    return 0
  fi
  return 1
}
resolve_native_tool || true

# backup_one <label> <src_db> <dest>
backup_one() {
  label="$1"; src_db="$2"; dest="$3"
  case "$dest" in
    /*) ;;
    *) dest="$repo_root/$dest" ;;
  esac

  if [ ! -f "$src_db" ]; then
    echo "[backup-db] $label: live DB not found: $src_db" >&2
    failed=1
    return 0
  fi
  if [ "${BACKUP_ENCRYPTION:-0}" = "1" ]; then
    if [ -z "$native_tool" ] || [ -z "${BACKUP_PASSPHRASE:-}" ]; then
      echo "[backup-db] $label: BACKUP_ENCRYPTION=1 but native backup-tool or BACKUP_PASSPHRASE unavailable, refusing plaintext backup" >&2
      failed=1
      return 0
    fi
  fi

  if [ -n "$native_tool" ]; then
    tmp="$dest.tmp.$$"
    trap 'rm -f "$tmp"' EXIT INT TERM
    if ! "$native_tool" sqlite-backup "$src_db" "$tmp"; then
      echo "[backup-db] $label: native SQLite backup failed" >&2
      failed=1
      trap - EXIT INT TERM
      rm -f "$tmp"
      return 0
    fi
    chmod 600 "$tmp" 2>/dev/null || true
    if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
      echo "[backup-db] $label: unchanged, nothing to do"
      note_changed "$dest"
    else
      mv "$tmp" "$dest"
      echo "[backup-db] $label: backed up $src_db -> $dest ($(du -h "$dest" | cut -f1)) (native backup-tool)"
      note_changed "$dest"
    fi
    trap - EXIT INT TERM
    rm -f "$tmp"
  elif command -v python3 >/dev/null 2>&1; then
    tmp="$dest.tmp.$$"
    trap 'rm -f "$tmp"' EXIT INT TERM
    if ! python3 - "$src_db" "$tmp" <<'PY'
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
      echo "[backup-db] $label: SQLite backup failed" >&2
      failed=1
      trap - EXIT INT TERM
      rm -f "$tmp"
      return 0
    fi
    chmod 600 "$tmp" 2>/dev/null || true
    if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
      echo "[backup-db] $label: unchanged, nothing to do"
      # Still record it: the file may exist on disk yet be untracked in git
      # (e.g. created by an earlier --backup-only run). The commit step's
      # diff --cached check below suppresses the commit when truly unchanged
      # and already tracked.
      note_changed "$dest"
    else
      mv "$tmp" "$dest"
      echo "[backup-db] $label: backed up $src_db -> $dest ($(du -h "$dest" | cut -f1))"
      note_changed "$dest"
    fi
    trap - EXIT INT TERM
    rm -f "$tmp"
  elif command -v node >/dev/null 2>&1 && [ -f "$script_dir/backup-db.mjs" ]; then
    if ! OPENCODE_DB="$src_db" OPENCODE_DB_BACKUP_FILE="$dest" node "$script_dir/backup-db.mjs"; then
      echo "[backup-db] $label: node sqlite backup failed" >&2
      failed=1
      return 0
    fi
    note_changed "$dest"
  else
    echo "[backup-db] $label: neither native backup-tool, python3 nor node available, cannot do online SQLite backup" >&2
    failed=1
  fi

  # Optional encryption of the finished archive (native tool only).
  # Runs after every successful branch above; dest content becomes
  # ciphertext (FNBK1 header), restore-db.sh decrypts transparently.
  # Random salt/nonce per run means cmp-based "unchanged" no longer
  # applies downstream (by design — every encrypted run is a new file).
  if [ "${BACKUP_ENCRYPTION:-0}" = "1" ] && [ "$failed" = "0" ] && [ -f "$dest" ]; then
    enc_tmp="$dest.enc.tmp.$$"
    if "$native_tool" encrypt "$dest" "$enc_tmp"; then
      mv "$enc_tmp" "$dest"
      chmod 600 "$dest" 2>/dev/null || true
      echo "[backup-db] $label: encrypted $dest (native backup-tool)"
    else
      rm -f "$enc_tmp"
      echo "[backup-db] $label: encryption failed, refusing to commit plaintext" >&2
      failed=1
      new_changed=""
      for d in $changed_dests; do [ "$d" = "$dest" ] || new_changed="$new_changed $d"; done
      changed_dests=$new_changed
    fi
  fi
}

if [ -n "${OPENCODE_DB:-}" ] || [ -n "${OPENCODE_DB_BACKUP_FILE:-}" ]; then
  backup_one "db" \
    "${OPENCODE_DB:-${HOME:-/root}/.local/share/opencode/opencode.db}" \
    "${OPENCODE_DB_BACKUP_FILE:-$repo_root/opencode.db.bak}"
else
  lokal_live="${OPENCODE_LOKAL_DB:-}"
  if [ -z "$lokal_live" ]; then
    # Preview (www-data, HOME=/www-data-home) and publish (root, HOME=/root)
    # are different containers: back up the newest existing live DB among
    # the well-known serve HOMEs (restore-db seeds all of them, but only
    # the serve that actually ran has a current DB).
    # Score by the effective mtime max(db, db-wal): under WAL the main
    # file's mtime stays at seed time while every new write lands in the
    # -wal file, so scoring on the .db alone can let a just-seeded stale
    # copy in an unused HOME win. Ties keep the first candidate (the
    # strict > below), which by default is the process $HOME — the serve
    # this process's container actually runs.
    if [ -n "${OPENCODE_DB_CANDIDATES:-}" ]; then
      # Word-splitting of $cand_list is intentional (paths must not
      # contain spaces or colons).
      cand_list="$(printf '%s' "$OPENCODE_DB_CANDIDATES" | tr ':' ' ')"
    else
      cand_list="${FREEROOT_DIR:-/tmp/freeroot-vm}/root/.local/share/opencode/opencode.db ${HOME:-/root}/.local/share/opencode/opencode.db /root/.local/share/opencode/opencode.db /www-data-home/.local/share/opencode/opencode.db"
    fi
    newest=""
    for cand in $cand_list; do
      [ -s "$cand" ] || continue
      m="$(stat -c %Y "$cand" 2>/dev/null || echo 0)"
      w="$(stat -c %Y "$cand-wal" 2>/dev/null || echo 0)"
      [ "$w" -gt "$m" ] && m="$w"
      if [ -z "$newest" ] || [ "$m" -gt "$newest" ]; then
        newest="$m"
        lokal_live="$cand"
      fi
    done
    [ -n "$lokal_live" ] || lokal_live="${FREEROOT_DIR:-/tmp/freeroot-vm}/root/.local/share/opencode/opencode.db"
  fi
  backup_one "lokal" \
    "$lokal_live" \
    "${OPENCODE_LOKAL_DB_BAK:-$repo_root/opencode.db.bak}"
fi

[ "$backup_only" = "1" ] && exit "$failed"

if [ "$is_git" = "0" ]; then
  echo "[backup-db] warning: no git checkout/binary here; .bak files updated locally but NOT committed/pushed (restore uses them while this workspace persists)" >&2
  exit "$failed"
fi

# Collect repo-relative paths for the changed backups (all must be in-repo
# to be commit-able; out-of-repo dests stay as local-only updates).
dest_rels=""
for dest in $changed_dests; do
  case "$dest" in
    "$repo_root"/*) dest_rels="$dest_rels ${dest#"$repo_root"/}" ;;
    *) echo "[backup-db] warning: backup file is outside the repo: $dest; updated locally, skipping its commit" >&2 ;;
  esac
done

if [ -z "$dest_rels" ]; then
  echo "[backup-db] no changed backups inside the repo, nothing to commit"
  exit "$failed"
fi

if ! git -C "$repo_root" config user.email >/dev/null 2>&1; then
  export GIT_AUTHOR_NAME="opencode-backup" GIT_AUTHOR_EMAIL="opencode-backup@localhost"
  export GIT_COMMITTER_NAME="opencode-backup" GIT_COMMITTER_EMAIL="opencode-backup@localhost"
fi

# shellcheck disable=SC2086 -- word splitting of the path list is intentional
git -C "$repo_root" add -- $dest_rels
if git -C "$repo_root" diff --cached --quiet; then
  echo "[backup-db] no staged changes after add, skipping commit"
  exit "$failed"
fi
msg="chore(db): backup opencode session DBs $(date -u +%FT%TZ)"
# shellcheck disable=SC2086 -- word splitting of the path list is intentional
if ! git -C "$repo_root" commit -m "$msg" --only -- $dest_rels >/dev/null; then
  echo "[backup-db] commit failed" >&2
  exit 1
fi
echo "[backup-db] committed: $msg"

branch="${OPENCODE_DB_BACKUP_BRANCH:-}"
if [ -z "$branch" ]; then
  branch="$(git -C "$repo_root" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
  [ "$branch" = "HEAD" ] && branch="main"
fi
remote_url="$(git -C "$repo_root" remote get-url origin 2>/dev/null || true)"
timeout_cmd=""
command -v timeout >/dev/null 2>&1 && timeout_cmd="timeout 120"

# Word-splitting of $timeout_cmd below is intentional (empty when the
# timeout binary is unavailable). The credential helper reads the token
# from the environment at push time — it is never embedded in argv/config.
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
        $timeout_cmd git -C "$repo_root" -c credential.helper='!f() { echo username=x-access-token; echo password=${GH_TOKEN:-$GITHUB_TOKEN}; }; f' pull --rebase origin "$branch"
        return $?
      fi
      ;;
  esac
  $timeout_cmd git -C "$repo_root" pull --rebase origin "$branch"
}

if do_push; then
  echo "[backup-db] pushed to origin/$branch"
  exit "$failed"
fi
echo "[backup-db] push failed; trying one fetch + rebase + push" >&2
if do_pull_rebase >/dev/null 2>&1 && do_push; then
  echo "[backup-db] pushed to origin/$branch after rebase"
  exit "$failed"
fi
git -C "$repo_root" rebase --abort >/dev/null 2>&1 || true
echo "[backup-db] push still failing; backup commit stays local (next run retries)" >&2
exit 1
