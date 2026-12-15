#!/usr/bin/env bash
set -euo pipefail
[[ -f /.dockerenv && $EUID == 0 ]] || { echo 'Run in a disposable root container' >&2; exit 1; }
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export WG_CAPTIVE_INSTALLER_DIR="$work/cache with spaces" WG_CAPTIVE_LAUNCHER="$work/bin/wgcaptive"
source_dir="$work/source"
mkdir -p "$source_dir/scripts" "$source_dir/.bundle" "$source_dir/dist" "$source_dir/.git"
cp "$repo/scripts/cache-installer.sh" "$repo/scripts/install-menu.sh" "$repo/scripts/install-remote.sh" "$source_dir/scripts/"
echo first > "$source_dir/README.md"
echo fixture-image > "$source_dir/.bundle/images.tar.gz"
echo private > "$source_dir/.env"
echo private > "$source_dir/dist/private"
bash "$source_dir/scripts/install-menu.sh" --action exit
[[ -x $WG_CAPTIVE_LAUNCHER ]]
first="$(readlink "$WG_CAPTIVE_INSTALLER_DIR/current")"
[[ -f $first/scripts/install-menu.sh && -f $first/.bundle/images.tar.gz ]]
[[ ! -e $first/.env && ! -e $first/.git && ! -e $first/dist ]]
mv "$source_dir" "$work/moved-source"
curl() { echo 'Unexpected download while opening cached menu' >&2; return 99; }
systemctl() { echo 'Unexpected service action' >&2; return 99; }
export -f curl systemctl
bash "$WG_CAPTIVE_LAUNCHER" --action exit
[[ $(find "$WG_CAPTIVE_INSTALLER_DIR/versions" -name .wgcaptive-version | wc -l) == 1 ]]

mv "$work/moved-source" "$source_dir"
echo second > "$source_dir/README.md"
tar -czf "$work/new.tar.gz" -C "$work" source
export CACHE_TEST_ARCHIVE="$work/new.tar.gz"
case "$(uname -m)" in x86_64|amd64) export CACHE_TEST_ASSET=relay-bundle-linux-amd64.tar.gz ;; *) export CACHE_TEST_ASSET=relay-bundle-linux-arm64.tar.gz ;; esac
curl() {
  local destination=
  while (( $# )); do if [[ $1 == -o ]]; then destination=$2; shift 2; else shift; fi; done
  [[ ${CACHE_TEST_DOWNLOAD_FAIL:-0} == 0 ]] || return 22
  if [[ $destination == */checksum ]]; then
    local hash
    hash=$(sha256sum "$CACHE_TEST_ARCHIVE"); hash=${hash%% *}
    [[ ${CACHE_TEST_BAD_HASH:-0} == 0 ]] || hash=$(printf '%064d' 0)
    printf '%s  %s\n' "$hash" "$CACHE_TEST_ASSET" > "$destination"
  else cp "$CACHE_TEST_ARCHIVE" "$destination"; fi
}
export -f curl
unset WG_CAPTIVE_TARBALL_URL
for failure in CACHE_TEST_DOWNLOAD_FAIL CACHE_TEST_BAD_HASH; do
  if env "$failure=1" bash "$repo/scripts/install-remote.sh" --action exit; then echo 'Failed update accepted' >&2; exit 1; fi
  [[ $(readlink "$WG_CAPTIVE_INSTALLER_DIR/current") == "$first" ]]
done
bash "$repo/scripts/install-remote.sh" --action exit
second="$(readlink "$WG_CAPTIVE_INSTALLER_DIR/current")"
[[ $second != "$first" && -f $first/scripts/install-menu.sh ]]
[[ $(cat "$second/README.md") == second ]]
bash "$WG_CAPTIVE_LAUNCHER" --action exit

echo unrelated > "$work/unmanaged-launcher"
if WG_CAPTIVE_LAUNCHER="$work/unmanaged-launcher" bash "$source_dir/scripts/cache-installer.sh"; then echo 'Unmanaged command overwritten' >&2; exit 1; fi
[[ $(cat "$work/unmanaged-launcher") == unrelated ]]
echo 'Installer cache: offline launcher, source cleanup, isolated files, atomic updates, failed downloads and command ownership passed'
