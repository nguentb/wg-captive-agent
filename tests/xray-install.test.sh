#!/usr/bin/env bash
set -euo pipefail
[[ -f /.dockerenv && $EUID == 0 ]] || { echo 'Run in a disposable root container with Node/Bash' >&2; exit 1; }
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export CONFIG_FILE="$work/absent.env" XRAY_BIN="$work/core path/xray" XRAY_BUNDLE_DIR="$work/bundle"
export XRAY_PIN_FILE="$work/pins.env" XRAY_PREFLIGHT_HELPER="$repo/web/xray-preflight.js" XRAY_LICENSE_DIR="$work/license"
export XRAY_TEST_SOURCE="$work/candidate" XRAY_TEST_LOG="$work/actions"
mkdir -p "$XRAY_BUNDLE_DIR"
echo zip-fixture > "$XRAY_BUNDLE_DIR/test-amd64.zip"
hash=$(sha256sum "$XRAY_BUNDLE_DIR/test-amd64.zip");hash=${hash%% *}
printf 'XRAY_CORE_VERSION=v26.11.9\nXRAY_AMD64_ASSET=test-amd64.zip\nXRAY_AMD64_SHA256=%s\nXRAY_ARM64_ASSET=test-arm64.zip\nXRAY_ARM64_SHA256=%s\n' "$hash" "$hash" > "$XRAY_PIN_FILE"
cat > "$XRAY_TEST_SOURCE" <<'SH'
#!/usr/bin/env bash
if [[ $1 == version ]]; then echo 'Xray test candidate'; exit 0; fi
[[ ${XRAY_TEST_BAD_CANDIDATE:-0} == 0 ]] || { echo 'unsupported tun'; exit 1; }
exit 0
SH
cat > "$work/incompatible" <<'SH'
#!/usr/bin/env bash
if [[ $1 == version ]]; then echo 'Old incompatible core'; exit 0; fi
exit 1
SH
chmod +x "$work/incompatible" "$XRAY_TEST_SOURCE"
unzip() {
  local destination=
  while (( $# )); do if [[ $1 == -d ]]; then destination=$2; shift 2; else shift; fi; done
  cp "$XRAY_TEST_SOURCE" "$destination/xray"
  echo test-license > "$destination/LICENSE"
  echo unzip >> "$XRAY_TEST_LOG"
}
systemctl() { [[ $1 == is-active && ${XRAY_TEST_ACTIVE:-0} == 1 ]]; }
modprobe() { return 0; }
curl() { echo 'Unexpected real download in mocked installer test' >&2; return 99; }
uname() { if [[ $1 == -s ]]; then echo Linux; else echo "${XRAY_TEST_ARCH:-x86_64}"; fi; }
export -f unzip systemctl modprobe uname curl
if XRAY_BIN=/usr/local/lib/wg-captive-agent/xray/xray bash "$repo/scripts/install-xray-core.sh"; then echo 'Retired core path accepted' >&2; exit 1; fi
[[ ! -e $XRAY_TEST_LOG ]]
bash "$repo/scripts/install-xray-core.sh"
[[ -x $XRAY_BIN && -f $XRAY_LICENSE_DIR/LICENSE ]]
[[ $(cat "$XRAY_TEST_LOG") == unzip ]]
cp "$XRAY_BIN" "$work/installed"
XRAY_TEST_ACTIVE=1 bash "$repo/scripts/install-xray-core.sh"
cmp "$XRAY_BIN" "$work/installed"
[[ $(cat "$XRAY_TEST_LOG") == unzip ]]

cp "$work/incompatible" "$XRAY_BIN"
if XRAY_TEST_ACTIVE=1 bash "$repo/scripts/install-xray-core.sh"; then echo 'Running incompatible core replaced' >&2; exit 1; fi
cmp "$XRAY_BIN" "$work/incompatible"
[[ $(cat "$XRAY_TEST_LOG") == unzip ]]
echo tampered >> "$XRAY_BUNDLE_DIR/test-amd64.zip"
if bash "$repo/scripts/install-xray-core.sh"; then echo 'Corrupt Xray ZIP accepted' >&2; exit 1; fi
cmp "$XRAY_BIN" "$work/incompatible"
[[ $(cat "$XRAY_TEST_LOG") == unzip ]]
echo zip-fixture > "$XRAY_BUNDLE_DIR/test-amd64.zip"
if XRAY_TEST_BAD_CANDIDATE=1 bash "$repo/scripts/install-xray-core.sh"; then echo 'Bad TUN candidate installed' >&2; exit 1; fi
cmp "$XRAY_BIN" "$work/incompatible"

export XRAY_FETCH_HELPER="$work/fetch.sh"
cat > "$XRAY_FETCH_HELPER" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ ${XRAY_TEST_DOWNLOAD_FAIL:-0} == 0 ]] || exit 22
source "$XRAY_PIN_FILE"
mkdir -p "$2"
echo zip-fixture > "$2/$XRAY_AMD64_ASSET"
SH
if XRAY_BUNDLE_DIR="$work/missing" XRAY_TEST_DOWNLOAD_FAIL=1 bash "$repo/scripts/install-xray-core.sh"; then echo 'Failed download ignored' >&2; exit 1; fi
cmp "$XRAY_BIN" "$work/incompatible"
XRAY_BUNDLE_DIR="$work/missing" bash "$repo/scripts/install-xray-core.sh"
[[ -n $(find "$(dirname "$XRAY_BIN")" -name 'xray.backup.*' -print) ]]
cmp "$XRAY_BIN" "$XRAY_TEST_SOURCE"
if XRAY_BIN="$work/unsupported/xray" XRAY_TEST_ARCH=armv7l bash "$repo/scripts/install-xray-core.sh"; then echo 'Unsupported architecture accepted' >&2; exit 1; fi
[[ ! -e $work/unsupported/xray ]]
echo 'Xray install: missing core, preserve compatible/active, SHA, TUN preflight, failed download, backup and atomic replacement passed'
