#!/usr/bin/env bash
set -euo pipefail

[[ ${EUID} == 0 ]] || { echo 'Run as root: curl -fsSL ... | sudo bash' >&2; exit 1; }
REPO="${WG_CAPTIVE_REPO:-nguentb/wg-captive-agent}"
case "$(uname -m)" in x86_64|amd64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) echo 'Supported architectures: amd64, arm64' >&2; exit 1 ;; esac
asset="relay-bundle-linux-$arch.tar.gz"
release="${WG_CAPTIVE_RELEASE:-relay-bundle-v1}"
TARBALL_URL="${WG_CAPTIVE_TARBALL_URL:-https://github.com/${REPO}/releases/download/${release}/${asset}}"
if [[ $release == latest && -z ${WG_CAPTIVE_TARBALL_URL:-} ]]; then
  TARBALL_URL="https://github.com/${REPO}/releases/latest/download/${asset}"
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Only bootstrap dependencies precede the menu, never VPN/agent dependencies.
if ! command -v curl >/dev/null || ! command -v tar >/dev/null; then
  command -v apt-get >/dev/null || { echo 'curl and tar are required' >&2; exit 1; }
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl tar
fi
printf '[wg-captive] Downloading %s\n' "$TARBALL_URL"
curl -fSL --retry 2 "$TARBALL_URL" -o "$work/source.tar.gz"
if [[ -z ${WG_CAPTIVE_TARBALL_URL:-} ]]; then
  curl -fsSL --retry 2 "$TARBALL_URL.sha256" -o "$work/checksum"
  read -r expected filename < "$work/checksum"
  [[ $expected =~ ^[a-fA-F0-9]{64}$ && $filename == "$asset" ]] || { echo 'Invalid release checksum' >&2; exit 1; }
  printf '%s  %s\n' "$expected" "$work/source.tar.gz" | sha256sum -c -
fi
mkdir "$work/source"
tar -xzf "$work/source.tar.gz" --strip-components=1 -C "$work/source"
[[ -f "$work/source/scripts/install-menu.sh" ]] || { echo 'Archive does not contain the installer menu' >&2; exit 1; }
bash "$work/source/scripts/install-menu.sh" "$@"
