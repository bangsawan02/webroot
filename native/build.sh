#!/bin/sh
# Build backup-tool for amd64 (native) and arm64 (cross) into
# assets/native/. Intended to run on a Debian/Ubuntu host with apt
# (in this project: inside the FreeRoot VM as root, then the two
# binaries are copied back to the host worktree). Set SKIP_APT=1 to
# skip package installation when the toolchain is already present.
set -eu

script_dir="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd)"
out_dir="${OUT_DIR:-$script_dir/../assets/native}"
mkdir -p "$out_dir"

if [ "${SKIP_APT:-0}" != "1" ] && command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq gcc gcc-aarch64-linux-gnu libsqlite3-dev
  if command -v dpkg >/dev/null 2>&1; then
    dpkg --add-architecture arm64 || true
    apt-get update -qq || true
    apt-get install -y -qq libsqlite3-dev:arm64 libsqlite3-0:arm64 || true
  fi
fi

CC="${CC:-gcc}"
CROSS_CC="${CROSS_CC:-aarch64-linux-gnu-gcc}"
CFLAGS="-O2 -std=c11 -Wall -Wextra -D_FILE_OFFSET_BITS=64 -DHAVE_SQLITE3"

echo "[native-build] amd64 -> $out_dir/backup-tool-amd64"
# shellcheck disable=SC2086
$CC $CFLAGS -static -o "$out_dir/backup-tool-amd64" "$script_dir/backup-tool.c" -lsqlite3 -lpthread -ldl -lm

echo "[native-build] arm64 -> $out_dir/backup-tool-arm64"
# shellcheck disable=SC2086
$CROSS_CC $CFLAGS -static -o "$out_dir/backup-tool-arm64" "$script_dir/backup-tool.c" -L/usr/lib/aarch64-linux-gnu -lsqlite3 -lpthread -ldl -lm

strip "$out_dir/backup-tool-amd64" 2>/dev/null || true
aarch64-linux-gnu-strip "$out_dir/backup-tool-arm64" 2>/dev/null || true
chmod +x "$out_dir/backup-tool-amd64" "$out_dir/backup-tool-arm64"
ls -l "$out_dir"
echo "[native-build] done"
