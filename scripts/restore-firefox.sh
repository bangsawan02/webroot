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
strict=0
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    --strict) strict=1 ;;
  esac
done
[ "${FIREFOX_RESTORE_FORCE:-}" = "1" ] && force=1

script_dir="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd)"

# Native backup-tool (assets/native/) for decrypting encrypted
# archives; BACKUP_NATIVE_BIN overrides the bundled choice.
native_tool=""
native_tool_tmp=""
trap '[ -n "$native_tool_tmp" ] && rm -f "$native_tool_tmp" 2>/dev/null || true' EXIT INT TERM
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

profile_valid() {
  # True only for a real profile root: profiles.ini plus at least one
  # *.default* profile dir containing prefs.js.
  [ -s "$1/profiles.ini" ] || return 1
  [ -n "$(find "$1" -mindepth 2 -maxdepth 2 -name prefs.js -print -quit 2>/dev/null)" ]
}

failed=0

restore_one() {
  label="$1"; bak="$2"; live="$3"
  if profile_valid "$live" && [ "$force" != "1" ]; then
    echo "[restore-firefox] $label: live profile exists, keeping it ($live)"
    return 0
  fi
  if [ ! -s "$bak" ]; then
    echo "[restore-firefox] $label: no backup at $bak, skipping"
    [ "$strict" = "1" ] && failed=1
    return 0
  fi
  parent="$(dirname "$live")"
  mkdir -p "$parent" 2>/dev/null || true
  if [ ! -w "$parent" ]; then
    echo "[restore-firefox] $label: profile parent dir not writable, skipping ($parent)" >&2
    [ "$strict" = "1" ] && failed=1
    return 0
  fi
  # Encrypted archive (FNBK1 header)? Decrypt to a plain temp file
  # first (native tool + BACKUP_PASSPHRASE); never feed ciphertext
  # to tar. Without tool/passphrase, skip — boot must not fail.
  effective_bak="$bak"
  plain_bak=""
  encrypted=0
  if [ -n "$native_tool" ]; then
    "$native_tool" is-encrypted "$bak" >/dev/null 2>&1 && encrypted=1
  elif [ "$(head -c 5 "$bak" 2>/dev/null || true)" = "FNBK1" ]; then
    encrypted=1
  fi
  if [ "$encrypted" = "1" ]; then
    if [ -z "$native_tool" ] || [ -z "${BACKUP_PASSPHRASE:-}" ]; then
      echo "[restore-firefox] $label: backup terenkripsi tapi native backup-tool/BACKUP_PASSPHRASE tidak tersedia, melewati" >&2
      failed=1
      return 0
    fi
    plain_bak="$(mktemp "$parent/.firefox-restore-plain.XXXXXX" 2>/dev/null || true)"
    if [ -z "$plain_bak" ] || ! "$native_tool" decrypt "$bak" "$plain_bak"; then
      echo "[restore-firefox] $label: decrypt backup gagal, melewati" >&2
      [ -n "$plain_bak" ] && rm -f "$plain_bak"
      failed=1
      return 0
    fi
    chmod 600 "$plain_bak" 2>/dev/null || true
    effective_bak="$plain_bak"
  fi
  # Validate archive is readable and refuse absolute/parent-escaping entries.
  listing="$(tar -tzf "$effective_bak" 2>/dev/null)"
  if [ $? -ne 0 ] || [ -z "$listing" ]; then
    echo "[restore-firefox] $label: invalid or unreadable tar archive ($bak)" >&2
    [ -n "$plain_bak" ] && rm -f "$plain_bak"
    failed=1
    return 0
  fi
  if printf '%s\n' "$listing" | grep -Eq '(^|/)\.\.(/|$)|^/'; then
    echo "[restore-firefox] $label: unsafe entries in $bak, refusing to extract" >&2
    [ -n "$plain_bak" ] && rm -f "$plain_bak"
    failed=1
    return 0
  fi
  tmpdir="$(mktemp -d "$parent/.firefox-restore.XXXXXX" 2>/dev/null || true)"
  if [ -z "$tmpdir" ]; then
    echo "[restore-firefox] $label: mktemp failed in $parent" >&2
    [ -n "$plain_bak" ] && rm -f "$plain_bak"
    failed=1
    return 0
  fi
  if ! tar -xzf "$effective_bak" -C "$tmpdir" 2>/dev/null; then
    echo "[restore-firefox] $label: extract failed, existing profile left untouched" >&2
    rm -rf "$tmpdir"
    [ -n "$plain_bak" ] && rm -f "$plain_bak"
    failed=1
    return 0
  fi
  extracted_dir=""
  if [ -s "$tmpdir/firefox/profiles.ini" ]; then
    extracted_dir="$tmpdir/firefox"
  else
    found_ini="$(find "$tmpdir" -mindepth 2 -maxdepth 2 -name profiles.ini -size +0c -print -quit 2>/dev/null || true)"
    [ -n "$found_ini" ] && extracted_dir="$(dirname "$found_ini")"
  fi
  if [ -z "$extracted_dir" ]; then
    echo "[restore-firefox] $label: extracted archive missing profiles.ini, existing profile left untouched" >&2
    rm -rf "$tmpdir"
    [ -n "$plain_bak" ] && rm -f "$plain_bak"
    failed=1
    return 0
  fi
  if [ -e "$live" ]; then
    # Force mode: never destroy the previous profile, move it aside.
    # Stub mode (invalid profile): plain replace, as upstream.
    if profile_valid "$live"; then
      aside="$live.pre-restore-$(date +%Y%m%d%H%M%S)"
      [ -e "$aside" ] && aside="${aside}-$$"
      mv "$live" "$aside"
      echo "[restore-firefox] $label: previous profile moved aside to $aside"
    else
      rm -rf "$live"
    fi
  fi
  mv "$extracted_dir" "$live"
  rm -rf "$tmpdir"
  [ -n "$plain_bak" ] && rm -f "$plain_bak"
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

if [ "$strict" = "1" ] && [ "$failed" != "0" ]; then
  exit 1
fi
exit 0
