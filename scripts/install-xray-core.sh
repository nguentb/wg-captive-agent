#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
[[ $EUID == 0 ]] || { echo 'Run as root' >&2; exit 1; }
[[ $(uname -s) == Linux ]] || { echo 'Xray relay installation requires Linux' >&2; exit 1; }
[[ ! -f ${CONFIG_FILE:-/etc/wg-captive-agent.env} ]] || source "${CONFIG_FILE:-/etc/wg-captive-agent.env}"
XRAY_BIN="${XRAY_BIN:-/usr/local/bin/xray}"
[[ $XRAY_BIN == /* && $XRAY_BIN != / ]] || { echo 'XRAY_BIN must be an absolute executable path' >&2; exit 1; }
# install.sh removes this obsolete private installation after the core preflight.
resolved_bin="$(node - "$XRAY_BIN" <<'JS'
const fs = require('node:fs'), path = require('node:path');
let current = path.resolve(process.argv[2]);
const missing = [];
while (!fs.existsSync(current) && current !== path.dirname(current)) {
  missing.unshift(path.basename(current)); current = path.dirname(current);
}
console.log(path.join(fs.realpathSync(current), ...missing));
JS
)"
[[ $resolved_bin != /usr/local/lib/wg-captive-agent/xray/* ]] || {
  echo '[Xray] XRAY_BIN points into a retired installation directory. Move the core and update XRAY_BIN before upgrading; nothing was changed.' >&2
  exit 1
}
pins="${XRAY_PIN_FILE:-$root/scripts/xray-core.env}"
preflight="${XRAY_PREFLIGHT_HELPER:-$root/web/xray-preflight.js}"
fetch="${XRAY_FETCH_HELPER:-$root/scripts/fetch-xray-core.sh}"
[[ -f $pins ]] || pins=/usr/local/lib/wg-captive-agent/xray-core.env
[[ -f $preflight ]] || preflight=/usr/local/lib/wg-captive-agent/xray-preflight.js
[[ -f $fetch ]] || fetch=/usr/local/lib/wg-captive-agent/fetch-xray-core.sh
source "$pins"
work="$(mktemp -d)"
staged=
cleanup() { [[ -z $staged ]] || rm -f "$staged"; rm -rf "$work"; }
trap cleanup EXIT
node "$preflight" > "$work/compat.json"
compatible() { timeout 10 "$1" version >/dev/null 2>&1 && timeout 10 "$1" run -test -config "$work/compat.json" > "$work/preflight.log" 2>&1; }
prepare_tun() {
  if [[ ! -c /dev/net/tun ]] && command -v modprobe >/dev/null; then modprobe tun >/dev/null 2>&1 || true; fi
  [[ -c /dev/net/tun ]] || echo '[Xray] WARNING: /dev/net/tun is unavailable; enable TUN in the VPS/provider before starting the tunnel.' >&2
}
if [[ -x $XRAY_BIN ]] && compatible "$XRAY_BIN"; then
  echo "[Xray] Compatible core preserved at $XRAY_BIN"
  prepare_tun
  exit 0
fi
assert_idle() {
  if systemctl is-active --quiet wg-captive-reality.service; then
    echo '[Xray] Stop the Xray tunnel before replacing an incompatible core; no running tunnel was changed.' >&2; return 1
  fi
  [[ ! -L $XRAY_BIN ]] || { echo '[Xray] Incompatible core is a symlink; update its target explicitly.' >&2; return 1; }
  if [[ -f $XRAY_BIN ]]; then
    for executable in /proc/[0-9]*/exe; do
      [[ ! $executable -ef $XRAY_BIN ]] || { echo '[Xray] Core is in use by another process; stop it explicitly first.' >&2; return 1; }
    done
  fi
}
assert_idle
case "$(uname -m)" in x86_64|amd64) arch=amd64; asset=$XRAY_AMD64_ASSET; expected=$XRAY_AMD64_SHA256 ;; aarch64|arm64) arch=arm64; asset=$XRAY_ARM64_ASSET; expected=$XRAY_ARM64_SHA256 ;; *) echo '[Xray] Supported architectures: amd64/arm64' >&2; exit 1 ;; esac
missing=()
command -v unzip >/dev/null || missing+=(unzip)
bundle="${XRAY_BUNDLE_DIR:-$root/.bundle/xray}"
[[ -f $bundle/$asset ]] || command -v curl >/dev/null || missing+=(curl ca-certificates)
if (( ${#missing[@]} )); then
  command -v apt-get >/dev/null || { echo "[Xray] Install required tools: ${missing[*]}" >&2; exit 1; }
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y "${missing[@]}"
fi
if [[ -f $bundle/$asset ]]; then archive="$bundle/$asset"
else
  XRAY_PIN_FILE="$pins" bash "$fetch" "$arch" "$work/download"
  archive="$work/download/$asset"
fi
printf '%s  %s\n' "$expected" "$archive" | sha256sum -c -
mkdir "$work/unpacked"
unzip -q "$archive" xray LICENSE -d "$work/unpacked"
chmod 0755 "$work/unpacked/xray"
if ! compatible "$work/unpacked/xray"; then
  cat "$work/preflight.log" >&2 || true
  echo '[Xray] Candidate cannot parse managed TUN configuration; existing core was not changed.' >&2
  exit 1
fi
install -d -m 0755 "$(dirname "$XRAY_BIN")"
staged="$(mktemp "${XRAY_BIN}.new.XXXXXX")"
install -m 0755 "$work/unpacked/xray" "$staged"
assert_idle
license_dir="${XRAY_LICENSE_DIR:-/usr/local/share/licenses/wg-captive-xray}"
install -d -m 0755 "$license_dir"
install -m 0644 "$work/unpacked/LICENSE" "$license_dir/LICENSE"
if [[ -f $XRAY_BIN ]]; then
  backup="$(mktemp "${XRAY_BIN}.backup.XXXXXX")"
  cp -p "$XRAY_BIN" "$backup"
  echo "[Xray] Previous core backed up at $backup"
fi
mv -f "$staged" "$XRAY_BIN"
staged=
prepare_tun
echo "[Xray] Core installed at $XRAY_BIN; managed TUN configuration preflight passed."
