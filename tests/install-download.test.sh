#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run this mocked bootstrap/update test in a disposable root container' >&2; exit 1; }
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export INSTALL_TEST_LOG="$work/actions"
mkdir -p "$work/bundle/scripts" "$work/source with spaces/bin" "$work/source with spaces/scripts"
cat > "$work/bundle/scripts/install-menu.sh" <<'SH'
#!/usr/bin/env bash
printf 'menu %s\n' "$*" >> "$INSTALL_TEST_LOG"
SH
tar -czf "$work/archive.tar.gz" -C "$work" bundle
export INSTALL_TEST_ARCHIVE="$work/archive.tar.gz"
export WG_CAPTIVE_TARBALL_URL=https://fixture.invalid/source.tar.gz
case "$(uname -m)" in x86_64|amd64) export INSTALL_TEST_ASSET=relay-bundle-linux-amd64.tar.gz ;; aarch64|arm64) export INSTALL_TEST_ASSET=relay-bundle-linux-arm64.tar.gz ;; *) exit 1 ;; esac
curl() {
  local destination=
  while (( $# )); do
    [[ $1 != https://* ]] || printf '%s\n' "$1" >> "$INSTALL_TEST_LOG.urls"
    if [[ $1 == -o ]]; then destination=$2; shift 2; else shift; fi
  done
  [[ -n $destination ]]
  if [[ $destination == */checksum ]]; then
    local expected
    expected=$(sha256sum "$INSTALL_TEST_ARCHIVE");expected=${expected%% *}
    [[ ${INSTALL_TEST_BAD_HASH:-0} == 0 ]] || expected=$(printf '%064d' 0)
    printf '%s  %s\n' "$expected" "$INSTALL_TEST_ASSET" > "$destination"
    echo checksum >> "$INSTALL_TEST_LOG"
  else cp "$INSTALL_TEST_ARCHIVE" "$destination"; echo download >> "$INSTALL_TEST_LOG"; fi
}
apt-get() { echo 'Unexpected apt-get' >&2; return 99; }
systemctl() {
  printf 'service %s\n' "$*" >> "$INSTALL_TEST_LOG"
  [[ $1 != is-active ]]
}
export -f curl apt-get systemctl
bash "$repo/scripts/install-remote.sh" --action exit
[[ $(cat "$INSTALL_TEST_LOG") == $'download\nmenu --action exit' ]]
unset WG_CAPTIVE_TARBALL_URL
: > "$INSTALL_TEST_LOG"
bash "$repo/scripts/install-remote.sh" --action exit
[[ $(cat "$INSTALL_TEST_LOG") == $'download\nchecksum\nmenu --action exit' ]]
: > "$INSTALL_TEST_LOG"
WG_CAPTIVE_RELEASE=latest bash "$repo/scripts/install-remote.sh" --action exit
[[ $(cat "$INSTALL_TEST_LOG") == $'download\nchecksum\nmenu --action exit' ]]
grep -q "/releases/latest/download/$INSTALL_TEST_ASSET" "$INSTALL_TEST_LOG.urls"
: > "$INSTALL_TEST_LOG"
if INSTALL_TEST_BAD_HASH=1 bash "$repo/scripts/install-remote.sh" --action exit; then echo 'Bad release checksum accepted' >&2; exit 1; fi
[[ $(cat "$INSTALL_TEST_LOG") == $'download\nchecksum' ]]

export WG_CAPTIVE_SOURCE_DIR="$work/source with spaces"
for file in bin/wg-captive-agent bin/wg-captive-redirect uninstall.sh scripts/wg-captive-update scripts/wg-captive-ssl-remove; do touch "$WG_CAPTIVE_SOURCE_DIR/$file"; done
cat > "$WG_CAPTIVE_SOURCE_DIR/install.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf 'install %s\n' "$WG_CAPTIVE_AWG_MODE" >> "$INSTALL_TEST_LOG"
exit "${INSTALL_TEST_FAIL:-0}"
SH
: > "$INSTALL_TEST_LOG"
bash "$repo/scripts/wg-captive-update"
grep -qx 'install skip' "$INSTALL_TEST_LOG"
! grep -q download "$INSTALL_TEST_LOG"
grep -q '^service restart wg-captive-admin' "$INSTALL_TEST_LOG"

: > "$INSTALL_TEST_LOG"
if INSTALL_TEST_FAIL=7 bash "$repo/scripts/wg-captive-update"; then echo 'Install failure ignored' >&2; exit 1; fi
[[ $(cat "$INSTALL_TEST_LOG") == 'install skip' ]]
echo 'Bootstrap/update: download before menu, exit without services, one archive reused, AWG skipped and fail-fast passed'
