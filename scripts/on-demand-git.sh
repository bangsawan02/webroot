#!/bin/sh
# On-demand Git for the HOST container environment (git-only subset of
# bangsawan02/kasmvnc scripts/on-demand.sh).
#
# Why it exists: scripts/sync-repo.sh (and the Firefox backup push) need a
# `git` binary on the host. Upstream runs as root in its container, so
# prestart starts with sync-repo directly and on-demand.sh is a manual
# `npm run on-demand` prerequisite step; without git, sync-repo falls
# back to its tarball + bootstrap-git.mjs path. This applet's host may
# run as a non-root user (appuser, no sudo), so here the on-demand step
# is wired into prestart/predev BEFORE sync-repo, best-effort:
#   - git present  -> just ensure the git workspace dir + safe.directory
#   - git missing  -> first try a shim in node_modules/.bin pointing
#                     at the FreeRoot VM rootfs git (same Ubuntu 22.04
#                     base; recreated every prestart because redeploys
#                     wipe node_modules/.bin extras — this is what
#                     makes host sync/backup work in the prod
#                     container where we run non-root without sudo)
#   - still missing -> try to install it, but only as root / with sudo;
#                     otherwise warn and exit 0 so sync-repo's tarball
#                     fallback (needs SYNC_REPO_URL) takes over
# Never fails the boot (exit 0 always), like sync-repo/restore-firefox.
#
# This is the HOST side. The in-VM terminal has its own Git on-demand
# (server/git-on-demand.ts, /usr/local/bin/on-demand-git.sh in the VM)
# for git work inside the FreeRoot VM — sync-repo does not run there.
#
# Env:
#   ON_DEMAND_GIT_DIR  git workspace dir (default: /root/git as root,
#                      else $HOME/git)
set -u
export GIT_TERMINAL_PROMPT=0
unset LD_LIBRARY_PATH 2>/dev/null || true

if [ "$(id -u)" = "0" ]; then
  git_dir="${ON_DEMAND_GIT_DIR:-/root/git}"
else
  git_dir="${ON_DEMAND_GIT_DIR:-${HOME:-/root}/git}"
fi

# Workspace dir + safe.directory (best-effort; ownership mismatches in
# these containers otherwise make every git call fail with
# "dubious ownership").
mkdir -p "$git_dir" 2>/dev/null || true
chmod 755 "$git_dir" 2>/dev/null || true

if command -v git >/dev/null 2>&1; then
  if [ -n "${HOME:-}" ] && [ -w "${HOME:-}" ]; then
    if ! git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$git_dir"; then
      git config --global --add safe.directory "$git_dir" 2>/dev/null || true
    fi
  fi
  echo "[on-demand-git] ok: git ($(command -v git)) — $(git --version), dir $git_dir"
  exit 0
fi

# VM shim fallback: the VM rootfs carries a git binary once the
# in-VM git on-demand has run. Point a shim in node_modules/.bin
# (already on PATH for npm scripts and the applet server) at it,
# with GIT_EXEC_PATH/LD_LIBRARY_PATH into the VM rootfs (the Debian
# git binary has a hardcoded /usr prefix). Best-effort: any failure
# falls through to the apt path below.
repo_root="$(CDPATH= cd -- "$(dirname "$0")/.." 2>/dev/null && pwd)"
try_vm_git_shim() {
  vm_root="${FREEROOT_DIR:-/tmp/freeroot-vm}"
  vm_git="$vm_root/usr/bin/git"
  [ -x "$vm_git" ] || return 1
  shim_dir="$repo_root/node_modules/.bin"
  mkdir -p "$shim_dir" 2>/dev/null || return 1
  [ -w "$shim_dir" ] || return 1
  {
    printf '%s\n' '#!/bin/sh'
    printf '%s\n' '# Auto-created by scripts/on-demand-git.sh (prestart) — do not edit by hand.'
    printf '%s\n' 'vm_root="${FREEROOT_DIR:-/tmp/freeroot-vm}"'
    printf '%s\n' 'exec env GIT_EXEC_PATH="$vm_root/usr/lib/git-core" GIT_TEMPLATE_DIR="$vm_root/usr/share/git-core/templates" LD_LIBRARY_PATH="$vm_root/usr/lib/x86_64-linux-gnu:$vm_root/lib/x86_64-linux-gnu" "$vm_root/usr/bin/git" "$@"'
  } > "$shim_dir/git" 2>/dev/null || return 1
  chmod +x "$shim_dir/git" 2>/dev/null || return 1
  "$shim_dir/git" --version >/dev/null 2>&1 || return 1
  return 0
}
if try_vm_git_shim; then
  echo "[on-demand-git] ok: git via VM shim ($("$repo_root/node_modules/.bin/git" --version 2>/dev/null)), dir $git_dir"
  exit 0
fi

echo "[on-demand-git] git not found on host, trying to install it..." >&2
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    SUDO="sudo"
  else
    echo "[on-demand-git] warning: cannot install git without root/sudo; sync-repo will use its tarball fallback (set SYNC_REPO_URL)" >&2
    exit 0
  fi
fi

if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  $SUDO apt-get update -qq || true
  $SUDO apt-get install -y --no-install-recommends git || $SUDO apt-get install -y git || true
  $SUDO apt-get clean >/dev/null 2>&1 || true
elif command -v apk >/dev/null 2>&1; then
  $SUDO apk add --no-cache git || true
elif command -v dnf >/dev/null 2>&1; then
  $SUDO dnf install -y git || true
elif command -v yum >/dev/null 2>&1; then
  $SUDO yum install -y git || true
else
  echo "[on-demand-git] warning: no supported package manager found; sync-repo will use its tarball fallback" >&2
  exit 0
fi

if command -v git >/dev/null 2>&1; then
  if [ -n "${HOME:-}" ] && [ -w "${HOME:-}" ]; then
    if ! git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$git_dir"; then
      git config --global --add safe.directory "$git_dir" 2>/dev/null || true
    fi
  fi
  echo "[on-demand-git] ok: git installed ($(command -v git)) — $(git --version)"
else
  echo "[on-demand-git] warning: git install failed; sync-repo will use its tarball fallback" >&2
fi
exit 0
