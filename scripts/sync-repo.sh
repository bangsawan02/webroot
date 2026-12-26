#!/bin/sh
# Sync local code to the upstream branch before start (see package.json
# prestart/predev, where this runs first). Containers can drift or revert
# code between restarts; this makes every restart start from the repo state:
#   fetch upstream -> git reset --hard <upstream> -> git clean -fd
# Tracked modifications, local-only commits, and untracked non-ignored
# files are discarded. Ignored files (node_modules/, .env) are preserved.
# Set SYNC_REPO=0 (or OPENCODE_SYNC_REPO=0) to disable.
# Private repos: existing git auth is used as-is; if the remote is a plain
# https://github.com/... URL and GH_TOKEN/GITHUB_TOKEN is in the env, that
# token is supplied on the fly via a credential helper (never persisted).
# Never fails the boot: no upstream, or a failed/timed out fetch just
# leaves the local code as-is and the start continues. A missing/broken
# checkout is bootstrapped by cloning the canonical repo first (below).
#
# Adapted from bangsawan02/kasmvnc (scripts/sync-repo.sh) for this
# Freeroot applet, with ONE deliberate safety change: there is NO
# hardcoded bootstrap URL. This applet is a different codebase from
# bangsawan02/kasmvnc, so bootstrapping from that repo would overwrite
# this project. Bootstrap only happens when SYNC_REPO_URL is set
# explicitly (this applet's own repo). With an existing .git checkout
# the normal @upstream fetch/reset path above is used unchanged, and
# with neither, sync is a no-op that leaves local code as-is.
set -u

# Re-exec from a temp copy: fetching/resetting upstream may replace this
# very file mid-run when a newer version was pushed. Running the copy keeps
# this process on the version it started with until it finishes.
if [ -z "${SYNC_REPO_REEXEC:-}" ]; then
  self_dir="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd || true)"
  self_root=""
  if [ -n "$self_dir" ]; then
    self_root="$(CDPATH= cd -- "$self_dir/.." 2>/dev/null && pwd || true)"
  fi
  tmp_self="$(mktemp 2>/dev/null || true)"
  if [ -n "$tmp_self" ] && cp "$0" "$tmp_self" 2>/dev/null; then
    SYNC_REPO_REEXEC=1 SYNC_REPO_ROOT="$self_root" exec sh "$tmp_self" "$@"
  fi
fi
if [ -n "${SYNC_REPO_REEXEC:-}" ]; then
  trap 'rm -f "$0"' EXIT
fi
if [ -n "${SYNC_REPO_ROOT:-}" ]; then
  cd "$SYNC_REPO_ROOT" 2>/dev/null || true
elif git rev-parse --show-toplevel >/dev/null 2>&1; then
  cd "$(git rev-parse --show-toplevel)" 2>/dev/null || true
else
  cd "$(dirname "$0")/.." 2>/dev/null || true
fi

# Local adaptation (kasmvnc): this publish container mounts the
# worktree owned by appuser while processes run as root (HOME=/root has no
# safe.directory entry), so plain git calls fail with "dubious ownership"
# and the sync would silently skip. Appending safe.directory=<worktree>
# via GIT_CONFIG_* env — read by every git child process, including the
# timeout-wrapped fetch (an external `timeout` binary bypasses shell
# functions) — keeps every git call below working regardless of HOME.
# Restored from c1bcf96 in this repo (the placeholder that replaced it in
# 42dfe5a made the sync a no-op) plus the bootstrap block below.
_gc_n="${GIT_CONFIG_COUNT:-0}"
export GIT_CONFIG_COUNT=$((_gc_n + 1))
export "GIT_CONFIG_KEY_$_gc_n=safe.directory"
export "GIT_CONFIG_VALUE_$_gc_n=$PWD"
unset _gc_n

if [ "${SYNC_REPO:-}" = "0" ] || [ "${OPENCODE_SYNC_REPO:-}" = "0" ]; then
  echo "[sync-repo] disabled, skipping"
  exit 0
fi

if ! command -v git >/dev/null 2>&1; then
  # No git binary (e.g. the preview image): a missing .git must still
  # heal. Download the canonical tarball, overlay it on the worktree
  # (ignored paths such as node_modules/, .env, .opencode-bin/ are not in the archive and survive), then craft a real
  # .git object store for the overlaid tree with
  # scripts/bootstrap-git.mjs (node stdlib only; only when .git is
  # missing). Every failure leaves local code as-is and exits 0, so
  # prestart/predev never fail because of this. With git present the
  # clone bootstrap + fetch/reset path below remains the primary route.
  boot_url="${SYNC_REPO_URL:-${OPENCODE_SYNC_REPO_URL:-}}"
  if [ -z "$boot_url" ]; then
    echo "[sync-repo] git not found and SYNC_REPO_URL is not set, skipping" >&2
    exit 0
  fi
  tarball_ok=0
  boot_tmp="$(mktemp -d 2>/dev/null || true)"
  if [ -n "$boot_tmp" ] && [ "$boot_tmp" != "/" ] && [ "$PWD" != "/" ]; then
    case "$boot_url" in
      https://github.com/*)
        owner_repo="$(printf '%s' "$boot_url" | sed -e 's|^https://github.com/||' -e 's|/$||' -e 's|\.git$||' -e 's|/$||')"
        case "$owner_repo" in
          */*)
            tarball_url="https://api.github.com/repos/$owner_repo/tarball/${SYNC_REPO_BOOT_BRANCH:-main}"
            boot_timeout=""
            if command -v timeout >/dev/null 2>&1; then
              boot_timeout="timeout 120"
            fi
            mkdir -p "$boot_tmp/extract" 2>/dev/null || true
            if command -v curl >/dev/null 2>&1; then
              # Word-splitting of $boot_timeout is intentional.
              if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
                $boot_timeout curl -fsSL --connect-timeout 10 --max-time 120 -H "Authorization: Bearer ${GH_TOKEN:-$GITHUB_TOKEN}" -o "$boot_tmp/repo.tar.gz" "$tarball_url" 2>/dev/null && tarball_ok=1
              else
                $boot_timeout curl -fsSL --connect-timeout 10 --max-time 120 -o "$boot_tmp/repo.tar.gz" "$tarball_url" 2>/dev/null && tarball_ok=1
              fi
            elif command -v wget >/dev/null 2>&1; then
              if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
                $boot_timeout wget -q -O "$boot_tmp/repo.tar.gz" --header="Authorization: Bearer ${GH_TOKEN:-$GITHUB_TOKEN}" "$tarball_url" 2>/dev/null && tarball_ok=1
              else
                $boot_timeout wget -q -O "$boot_tmp/repo.tar.gz" "$tarball_url" 2>/dev/null && tarball_ok=1
              fi
            fi
            if [ "$tarball_ok" = "1" ] && tar -xzf "$boot_tmp/repo.tar.gz" -C "$boot_tmp/extract" 2>/dev/null; then
              src_dir="$(find "$boot_tmp/extract" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -n 1)"
              if [ -n "$src_dir" ] && [ -f "$src_dir/package.json" ]; then
                # Additive overlay only: ignored local paths survive, and
                # files deleted upstream are not pruned on this fallback
                # path (the git fetch/reset path below handles that exactly).
                if cp -a "$src_dir/." ./ 2>/dev/null; then
                  echo "[sync-repo] refreshed worktree from tarball of $boot_url (no git binary)"
                  if [ ! -d .git ]; then
                    if command -v node >/dev/null 2>&1 && [ -f scripts/bootstrap-git.mjs ]; then
                      if node scripts/bootstrap-git.mjs "$PWD" "$src_dir" "$boot_url" >/dev/null 2>/dev/null && [ -d .git ]; then
                        echo "[sync-repo] bootstrapped .git checkout from tarball of $boot_url"
                      else
                        echo "[sync-repo] bootstrap-git failed; removing partial .git, continuing with local code" >&2
                        rm -rf .git 2>/dev/null || true
                      fi
                    else
                      echo "[sync-repo] node/bootstrap-git.mjs unavailable; .git not created this boot" >&2
                    fi
                  fi
                else
                  echo "[sync-repo] tarball overlay failed, continuing with local code" >&2
                fi
              else
                echo "[sync-repo] tarball bootstrap: unexpected archive layout, continuing with local code" >&2
              fi
            else
              echo "[sync-repo] tarball bootstrap failed, continuing with local code" >&2
            fi
            ;;
          *)
            echo "[sync-repo] git not found and cannot derive owner/repo from $boot_url, skipping" >&2
            ;;
        esac
        ;;
      *)
        echo "[sync-repo] git not found and tarball bootstrap only supports github.com URLs ($boot_url), skipping" >&2
        ;;
    esac
    rm -rf "$boot_tmp" 2>/dev/null || true
  else
    echo "[sync-repo] git not found, skipping" >&2
  fi
  exit 0
fi

# Bootstrap: a hard restart may restore this worktree from a platform
# snapshot that does not carry .git (observed 2026-12-16: files back,
# checkout gone), which made the sync skip forever. When there is no
# usable checkout, clone the canonical repo to a temp dir and adopt its
# .git, then fall through to the normal fetch + reset + clean path.
# Any failure (no network/token) leaves local code as-is.
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  boot_url="${SYNC_REPO_URL:-${OPENCODE_SYNC_REPO_URL:-}}"
  if [ -z "$boot_url" ]; then
    echo "[sync-repo] not a git checkout and SYNC_REPO_URL is not set, skipping bootstrap" >&2
    exit 0
  fi
  boot_tmp="$(mktemp -d 2>/dev/null || true)"
  boot_ok=0
  if [ -n "$boot_tmp" ] && [ "$boot_tmp" != "/" ] && [ "$PWD" != "/" ]; then
    export GIT_TERMINAL_PROMPT=0
    boot_timeout=""
    if command -v timeout >/dev/null 2>&1; then
      boot_timeout="timeout 120"
    fi
    case "$boot_url" in
      https://github.com/*)
        if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
          # Word-splitting of $boot_timeout is intentional (see do_fetch).
          if $boot_timeout git -c credential.helper='!f() { echo username=x-access-token; echo password=${GH_TOKEN:-$GITHUB_TOKEN}; }; f' clone -q "$boot_url" "$boot_tmp/repo" 2>/dev/null; then
            boot_ok=1
          fi
        elif $boot_timeout git clone -q "$boot_url" "$boot_tmp/repo" 2>/dev/null; then
          boot_ok=1
        fi
        ;;
      *)
        if $boot_timeout git clone -q "$boot_url" "$boot_tmp/repo" 2>/dev/null; then
          boot_ok=1
        fi
        ;;
    esac
    if [ "$boot_ok" = "1" ] && [ -d "$boot_tmp/repo/.git" ]; then
      rm -rf .git 2>/dev/null || true
      if cp -a "$boot_tmp/repo/.git" .git 2>/dev/null; then
        echo "[sync-repo] bootstrapped git checkout from $boot_url"
      else
        echo "[sync-repo] bootstrap: could not install .git, continuing with local code" >&2
      fi
    else
      echo "[sync-repo] not a git checkout and bootstrap clone failed, continuing with local code" >&2
    fi
    rm -rf "$boot_tmp" 2>/dev/null || true
  fi
  if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    exit 0
  fi
fi

upstream="$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)"
if [ -z "$upstream" ]; then
  upstream="origin/main"
fi
remote="${upstream%%/*}"
branch="${upstream#*/}"

# A prompt would hang the boot; credentials must already be non-interactive.
export GIT_TERMINAL_PROMPT=0
timeout_s="${SYNC_REPO_TIMEOUT:-30}"
refspec="+refs/heads/$branch:refs/remotes/$remote/$branch"
remote_url="$(git remote get-url "$remote" 2>/dev/null || true)"
use_token_helper=0
case "$remote_url" in
  https://github.com/*)
    if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
      use_token_helper=1
    fi
    ;;
esac
timeout_cmd=""
if command -v timeout >/dev/null 2>&1; then
  timeout_cmd="timeout $timeout_s"
fi
do_fetch() {
  # $timeout_cmd word-splitting is intentional (empty when no timeout bin).
  if [ "$use_token_helper" = "1" ]; then
    $timeout_cmd git -c credential.helper='!f() { echo username=x-access-token; echo password=${GH_TOKEN:-$GITHUB_TOKEN}; }; f' fetch --prune "$remote" "$refspec"
  else
    $timeout_cmd git fetch --prune "$remote" "$refspec"
  fi
}
if ! do_fetch >/dev/null 2>&1; then
  echo "[sync-repo] fetch of $upstream failed/timed out, continuing with local code" >&2
  exit 0
fi

target="$(git rev-parse --verify "refs/remotes/$remote/$branch" 2>/dev/null || true)"
if [ -z "$target" ]; then
  echo "[sync-repo] no $upstream ref after fetch, continuing with local code" >&2
  exit 0
fi

if ! git reset --hard "$target" >/dev/null 2>&1; then
  echo "[sync-repo] reset to $upstream failed, continuing with local code" >&2
  exit 0
fi

# Untracked but not ignored (e.g. stray bun.lock). Without -x, ignored
# paths such as node_modules/ and .env are left alone.
git clean -fd >/dev/null 2>&1 || echo "[sync-repo] clean untracked failed, continuing" >&2

echo "[sync-repo] local code matches $upstream ($(git rev-parse --short HEAD))"
exit 0
