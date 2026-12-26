#!/bin/sh
set -u

if command -v python3 >/dev/null 2>&1; then
  echo "[prestart] python3 sudah tersedia: $(python3 --version 2>&1)"
  exit 0
fi

echo "[prestart] python3 tidak ditemukan, mencoba memasang python3..."

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "[prestart] Peringatan: bukan root dan sudo tidak tersedia; instalasi python3 dilewati." >&2
    exit 0
  fi
fi

if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  $SUDO apt-get update && $SUDO apt-get install -y --no-install-recommends python3 || {
    echo "[prestart] Peringatan: apt-get gagal memasang python3." >&2
    exit 0
  }
elif command -v apk >/dev/null 2>&1; then
  $SUDO apk add --no-cache python3 || {
    echo "[prestart] Peringatan: apk gagal memasang python3." >&2
    exit 0
  }
elif command -v dnf >/dev/null 2>&1; then
  $SUDO dnf install -y python3 || {
    echo "[prestart] Peringatan: dnf gagal memasang python3." >&2
    exit 0
  }
elif command -v yum >/dev/null 2>&1; then
  $SUDO yum install -y python3 || {
    echo "[prestart] Peringatan: yum gagal memasang python3." >&2
    exit 0
  }
else
  echo "[prestart] Peringatan: package manager tidak dikenali; tidak bisa memasang python3 otomatis." >&2
  exit 0
fi

if command -v python3 >/dev/null 2>&1; then
  echo "[prestart] python3 berhasil dipasang: $(python3 --version 2>&1)"
else
  echo "[prestart] Peringatan: python3 tetap tidak ditemukan setelah instalasi." >&2
fi

exit 0
