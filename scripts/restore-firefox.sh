#!/bin/sh
# Restore the Firefox profile from the repo archive before anything
# starts Firefox (wired into npm prestart/predev, right after
# scripts/sync-repo.sh, so the archive it restores is the latest
# pushed one). Counterpart of scripts/backup-firefox.sh: an existing,
# non-trivial live profile (profiles.ini + a *.default* profile with
# prefs.js) is always kept; only a missing/empty stub profile is
# replaced by extracting firefox-profile.tar.gz. Archive entries are
# validated (no absolute paths, no `..`) and extraction goes to a temp
# dir first. Never fails the boot (exit 0 always).
#
# Adapted from bangsawan02/kasmvnc (scripts/restore-firefox.sh) for
# this Freeroot applet: Firefox runs inside the FreeRoot VM, so the
# restore target is the VM's $FREEROOT_DIR/root/.config/mozilla/firefox
# (the location the official Mozilla build in this VM actually uses —
# verified from its live profile; a valid live profile under
# .mozilla/firefox is still detected and kept, and an explicit
# FIREFOX_PROFILE_DIR wins). The applet server sets
# FIREFOX_PROFILE_DIR explicitly and re-runs this script right after
# the VM tarball is extracted (autoProvisionVm step 0.5 in server.ts):
# a prestart-only restore would be wiped by the VM install, which
# deletes the whole rootfs. When no VM rootfs is installed yet, the
# VM target is skipped here instead of creating a stray skeleton.
#
# Usage:
#   sh scripts/restore-firefox.sh            keep a valid live profile
#   sh scripts/restore-firefox.sh --force    replace it anyway; the old
#                                            profile is moved aside to
#                                            <live>.pre-restore-<timestamp>
#                                            (also FIREFOX_RESTORE_FORCE=1)
#
# Env:
#   FREEROOT_DIR           FreeRoot VM rootfs (default /tmp/freeroot-vm)
#   FIREFOX_PROFILE_DIR    live profile root (default: detected, see above)
#   FIREFOX_BACKUP_FILE    archive in repo (default <repo>/firefox-profile.tar.gz)
set -u
unset LD_LIBRARY_PATH 2>/dev/null || true

force=0
[ "${1:-}" = "--force" ] && force=1
[ "${FIREFOX_RESTORE_FORCE:-}" = "1" ] && force=1

script_dir="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd)"

profile_valid() {
  # True only for a real profile root: profiles.ini plus at least one
  # *.default* profile dir containing prefs.js.
  [ -s "$1/profiles.ini" ] || return 1
  [ -n "$(find "$1" -mindepth 2 -maxdepth 2 -name prefs.js -print -quit 2>/dev/null)" ]
}

restore_one() {
  label="$1"; bak="$2"; live="$3"
  if profile_valid "$live" && [ "$force" != "1" ]; then
    echo "[restore-firefox] $label: live profile exists, keeping it ($live)"
    return 0
  fi
  if [ ! -s "$bak" ]; then
    echo "[restore-firefox] $label: no backup at $bak, skipping"
    return 0
  fi
  parent="$(dirname "$live")"
  mkdir -p "$parent" 2>/dev/null || true
  if [ ! -w "$parent" ]; then
    echo "[restore-firefox] $label: profile parent dir not writable, skipping ($parent)" >&2
    return 0
  fi
  # Refuse archives with absolute or parent-escaping entries.
  if tar -tzf "$bak" 2>/dev/null | grep -Eq '(^|/)\.\.(/|$)|^/'; then
    echo "[restore-firefox] $label: unsafe entries in $bak, refusing to extract" >&2
    return 0
  fi
  tmpdir="$(mktemp -d "$parent/.firefox-restore.XXXXXX" 2>/dev/null || true)"
  if [ -z "$tmpdir" ]; then
    echo "[restore-firefox] $label: mktemp failed in $parent" >&2
    return 0
  fi
  if ! tar -xzf "$bak" -C "$tmpdir" 2>/dev/null || [ ! -s "$tmpdir/firefox/profiles.ini" ]; then
    echo "[restore-firefox] $label: extract failed, serve will start with a fresh profile" >&2
    rm -rf "$tmpdir"
    return 0
  fi
  if [ -e "$live" ]; then
    # Force mode: never destroy the previous profile, move it aside.
    # Stub mode (invalid profile): plain replace, as upstream.
    if profile_valid "$live"; then
      aside="$live.pre-restore-$(date +%Y%m%d%H%M%S)"
      mv "$live" "$aside"
      echo "[restore-firefox] $label: previous profile moved aside to $aside"
    else
      rm -rf "$live"
    fi
  fi
  mv "$tmpdir/firefox" "$live"
  rmdir "$tmpdir" 2>/dev/null || rm -rf "$tmpdir"
  echo "[restore-firefox] $label: restored $bak -> $live ($(du -sh "$live" 2>/dev/null | cut -f1))"
}

bak="${FIREFOX_BACKUP_FILE:-$repo_root/firefox-profile.tar.gz}"
case "$bak" in
  /*) ;;
  *) bak="$repo_root/$bak" ;;
esac

if [ -n "${FIREFOX_PROFILE_DIR:-}" ]; then
  restore_one "firefox" "$bak" "$FIREFOX_PROFILE_DIR"
else
  # Single target: an already-valid live profile wins wherever it is;
  # otherwise the location Firefox actually uses inside the FreeRoot
  # VM ($FREEROOT_DIR/root/.config/mozilla/firefox). Host HOMEs are
  # fallbacks for standalone use outside the applet.
  freeroot_dir="${FREEROOT_DIR:-/tmp/freeroot-vm}"
  target=""
  seen=""
  for live in \
    "$freeroot_dir/root/.config/mozilla/firefox" \
    "$freeroot_dir/root/.mozilla/firefox" \
    "${HOME:-/root}/.config/mozilla/firefox" \
    "${HOME:-/root}/.mozilla/firefox" \
    "/root/.config/mozilla/firefox" \
    "/root/.mozilla/firefox"; do
    case " $seen " in *" $live "*) continue ;; esac
    seen="$seen $live"
    if profile_valid "$live"; then target="$live"; break; fi
  done
  [ -z "$target" ] && target="$freeroot_dir/root/.config/mozilla/firefox"
  case "$target" in
    "$freeroot_dir"/*)
      if [ ! -s "$freeroot_dir/bin/sh" ]; then
        echo "[restore-firefox] vm: rootfs VM belum terpasang di $freeroot_dir, restore dilewati (server menjalankan lagi setelah instalasi VM)"
        exit 0
      fi
      ;;
  esac
  restore_one "firefox" "$bak" "$target"
fi

exit 0
