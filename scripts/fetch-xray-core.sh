#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
pins="${XRAY_PIN_FILE:-$root/scripts/xray-core.env}"
[[ -f $pins ]] || pins=/usr/local/lib/wg-captive-agent/xray-core.env
source "$pins"
case "${1:-}" in amd64) asset=$XRAY_AMD64_ASSET; expected=$XRAY_AMD64_SHA256 ;; arm64) asset=$XRAY_ARM64_ASSET; expected=$XRAY_ARM64_SHA256 ;; *) echo 'Usage: fetch-xray-core.sh amd64|arm64 DIRECTORY' >&2; exit 1 ;; esac
destination="${2:?Destination required}"
mkdir -p "$destination"
if [[ -f $destination/$asset ]] && printf '%s  %s\n' "$expected" "$destination/$asset" | sha256sum -c - >/dev/null 2>&1; then exit 0; fi
temporary="$(mktemp "$destination/.xray-download.XXXXXX")"
trap 'rm -f "$temporary"' EXIT
curl --fail --location --silent --show-error --retry 2 "https://github.com/XTLS/Xray-core/releases/download/$XRAY_CORE_VERSION/$asset" -o "$temporary"
printf '%s  %s\n' "$expected" "$temporary" | sha256sum -c -
mv -f "$temporary" "$destination/$asset"
