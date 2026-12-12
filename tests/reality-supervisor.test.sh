#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
test_dir="$(mktemp -d)"
supervisor=""
cleanup() {
  if [[ -n "$supervisor" ]]; then kill "$supervisor" 2>/dev/null || true; wait "$supervisor" 2>/dev/null || true; fi
  rm -rf "$test_dir"
}
trap cleanup EXIT
export XRAY_TEST_DIR="$test_dir" CONFIG_FILE="$test_dir/agent.env"
export XRAY_RUNTIME_DIR="$test_dir/runtime" XRAY_CONFIG_HELPER="$test_dir/helper.js"
export XRAY_BIN="$test_dir/xray" AGENT_BIN="$test_dir/agent"
export RELAY_ROUTE_FLAG="$test_dir/route" XRAY_TEST_MODE=normal
printf 'WG_EASY_CONTAINER=wg-easy\n' > "$CONFIG_FILE"
printf '{}\n' > "$test_dir/profile.json"
echo 1234 > "$test_dir/container-pid"
mkdir "$test_dir/rpf"
for dev in all default xray-exit; do echo 2 > "$test_dir/rpf/$dev"; done
for dev in eth0 wg0 lo; do echo 0 > "$test_dir/rpf/$dev"; done
touch "$RELAY_ROUTE_FLAG"
cat > "$XRAY_BIN" <<'SH'
#!/usr/bin/env bash
case "$*" in
  version) echo 'Xray test core'; exit 0 ;;
  *-test*)
    echo checked >> "$XRAY_TEST_DIR/preflight"
    [[ "$XRAY_TEST_MODE" != invalid ]] || { echo 'unknown config id: tun' >&2; exit 1; }
    exit 0 ;;
esac
echo started >> "$XRAY_TEST_DIR/starts"
trap 'rm -f "$XRAY_TEST_DIR/link"; exit 0' TERM INT
[[ "$XRAY_TEST_MODE" == no-tun ]] || touch "$XRAY_TEST_DIR/link"
while :; do sleep 0.1; done
SH
cat > "$AGENT_BIN" <<'SH'
#!/usr/bin/env bash
for dev in all xray-exit; do
  [[ "$(cat "$XRAY_TEST_DIR/rpf/$dev")" == 0 ]] || exit 99
done
[[ "$(cat "$XRAY_TEST_DIR/rpf/eth0")" == 2 ]] || exit 99
echo attempted >> "$XRAY_TEST_DIR/restore"
count="$(wc -l < "$XRAY_TEST_DIR/restore")"
if [[ "$count" == 1 ]]; then exit 75; fi
if [[ "$count" == 2 ]]; then exit 1; fi
echo restored >> "$XRAY_TEST_DIR/restore"
SH
chmod +x "$XRAY_BIN" "$AGENT_BIN"
sqlite3() { if [[ "$*" == *'SELECT protocol'* ]]; then echo reality; else echo "$XRAY_TEST_DIR/profile.json"; fi; }
docker() { cat "$XRAY_TEST_DIR/container-pid"; }
node() { if [[ "$*" == *endpoint* ]]; then echo exit.example.com; else echo '{"inbounds":[]}'; fi; }
getent() { echo '203.0.113.9 STREAM'; }
nsenter() {
  printf '%s\n' "$*" >> "$XRAY_TEST_DIR/netns"; shift 3
  # Match real nsenter's exec behavior for the background core so TERM reaches it.
  if [[ "$1" == "$XRAY_BIN" && "$2" == run && "$3" == -config ]]; then exec "$@"; else "$@"; fi
}
ip() { [[ -f "$XRAY_TEST_DIR/link" ]] || return 1; echo '3: xray-exit: <UP>'; }
install() { mkdir -p "${@: -1}"; }
sh() {
  if [[ "$*" == *xray-rpf-snapshot* ]]; then
    local path
    for path in "$XRAY_TEST_DIR"/rpf/*; do printf '%s %s\n' "${path##*/}" "$(cat "$path")"; done
  else command sh "$@"; fi
}
sysctl() {
  local key="${@: -1}" dev
  dev="${key#net/ipv4/conf/}"; dev="${dev%%/*}"
  if [[ "$dev" == xray-exit && ! -f "$XRAY_TEST_DIR/link" ]]; then return 1; fi
  if [[ "$1" == -n ]]; then cat "$XRAY_TEST_DIR/rpf/$dev";
  else
    [[ "$XRAY_TEST_MODE" != rpf-denied || "$dev" != xray-exit ]] || return 1
    echo "${key##*=}" > "$XRAY_TEST_DIR/rpf/$dev"
  fi
}
export -f sqlite3 docker node getent nsenter ip install sh sysctl
start() { bash "$repo/bin/wg-captive-reality" > "$test_dir/log" 2>&1 & supervisor="$!"; }
stop() { kill -TERM "$supervisor"; wait "$supervisor"; supervisor=""; }
start
for attempt in {1..120}; do
  if [[ -f "$test_dir/restore" ]] && grep -q restored "$test_dir/restore"; then break; fi
  kill -0 "$supervisor" 2>/dev/null || break
  sleep 0.1
done
if [[ ! -f "$test_dir/restore" ]] || ! grep -q restored "$test_dir/restore"; then cat "$test_dir/log" >&2; exit 1; fi
grep -qF 'Xray relay route applied' "$test_dir/log"
grep -qF -- '-t 1234 -n' "$test_dir/netns"
[[ "$(wc -l < "$test_dir/starts")" == 1 ]]
[[ "$(wc -l < "$test_dir/preflight")" == 1 ]]
started_at=$SECONDS
stop
(( SECONDS - started_at <= 2 ))
[[ ! -f "$test_dir/link" ]]
[[ "$(cat "$test_dir/rpf/all")" == 2 ]]
[[ "$(cat "$test_dir/rpf/default")" == 2 ]]
for dev in eth0 wg0 lo; do [[ "$(cat "$test_dir/rpf/$dev")" == 0 ]]; done
export XRAY_TEST_MODE=invalid
start
if wait "$supervisor"; then echo 'invalid TUN config accepted' >&2; exit 1; fi
supervisor=""
grep -qF 'Xray rejected the generated config' "$test_dir/log"
[[ "$(wc -l < "$test_dir/starts")" == 1 ]]
export XRAY_TEST_MODE=no-tun XRAY_STARTUP_TIMEOUT=1
start
for attempt in {1..60}; do
  kill -0 "$supervisor" 2>/dev/null || break
  sleep 0.1
done
if kill -0 "$supervisor" 2>/dev/null; then echo 'supervisor waited forever for missing TUN' >&2; exit 1; fi
if wait "$supervisor"; then echo 'missing TUN did not fail startup' >&2; exit 1; fi
supervisor=""
grep -qF 'xray-exit did not become UP' "$test_dir/log"

# Every new TUN receives the fix; an administrator's later changes are preserved.
export XRAY_TEST_MODE=normal
echo 2 > "$test_dir/rpf/xray-exit"
start
for attempt in {1..60}; do
  grep -q 'Xray namespace rp_filter prepared' "$test_dir/log" && break
  sleep 0.1
done
grep -q 'Xray namespace rp_filter prepared' "$test_dir/log"
[[ "$(cat "$test_dir/rpf/all")" == 0 && "$(cat "$test_dir/rpf/xray-exit")" == 0 ]]
echo 1 > "$test_dir/rpf/eth0"
stop
[[ "$(cat "$test_dir/rpf/all")" == 2 && "$(cat "$test_dir/rpf/eth0")" == 1 ]]

# A failed write rolls back partial settings and never applies the route.
export XRAY_TEST_MODE=rpf-denied
echo 2 > "$test_dir/rpf/xray-exit"
before="$(wc -l < "$test_dir/restore")"
start
if wait "$supervisor"; then echo 'failed rp_filter preparation accepted' >&2; exit 1; fi
supervisor=""
grep -q 'cannot prepare namespace rp_filter' "$test_dir/log"
[[ "$(cat "$test_dir/rpf/all")" == 2 && "$(cat "$test_dir/rpf/eth0")" == 1 ]]
[[ "$(wc -l < "$test_dir/restore")" == "$before" ]]

# Never restore settings into a replacement container's namespace.
export XRAY_TEST_MODE=normal
start
for attempt in {1..60}; do
  grep -q 'Xray namespace rp_filter prepared' "$test_dir/log" && break
  sleep 0.1
done
grep -q 'Xray namespace rp_filter prepared' "$test_dir/log"
echo 5678 > "$test_dir/container-pid"
stop
grep -q 'restore skipped: container namespace changed' "$test_dir/log"
[[ "$(cat "$test_dir/rpf/all")" == 0 ]]
echo 'Xray supervisor: preflight, netns, route retries, rp_filter lifecycle/rollback/isolation and missing-TUN timeout passed'
