#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
test_dir="$(mktemp -d)"
trap 'rm -rf "$test_dir"' EXIT
export CONFIG_FILE="$test_dir/absent.env" STATE_DB="$test_dir/absent.db"
export AGENT_BIN="$repo/bin/wg-captive-agent" WATCHDOG_LIBRARY=1
export RELAY_WATCHDOG_DIR="$test_dir" RELAY_TUNNEL_FLAG="$test_dir/intent" RELAY_HEALTH_FILE="$test_dir/health"
source "$repo/bin/wg-captive-watchdog"
RELAY_PROTOCOL=wireguard
WG_EASY_CONTAINER=wg-easy
NETNS_PID=1234
intent=enabled:wireguard:1:2
identity="$intent:1234"
now=1000; rx=100; failures=0; recovering=0; next_restart=0; last_restart=0
log="$test_dir/log"
clock_file="$test_dir/clock"
history_log="$test_dir/history"
watchdog_history() { echo "$1" >> "$history_log"; }
date() { cat "$clock_file"; }
watchdog_rx() { echo "$rx_value"; }
timeout() {
  if [[ "$1" == 4 && "$2" == docker ]]; then echo "$container_pid";
  elif [[ "$1" == 20 && "$3" == relay-recover ]]; then
    echo "recover $(date)" >> "$log"
    if [[ "$cancel_recover" == 1 ]]; then echo disabled:wireguard:2:3 > "$RELAY_TUNNEL_FLAG"; fi
    [[ "$recover_error" == 0 ]]
  else return 1; fi
}
sleep() {
  [[ "$1" == 1 ]]
  echo $(( $(date) + 1 )) > "$clock_file"
  if [[ "$cancel_sleep" == 1 ]]; then echo disabled:wireguard:2:3 > "$RELAY_TUNNEL_FLAG"; fi
}
watchdog_probe() {
  probe_count=$((probe_count + 1))
  echo "probe $probe_count $(date)" >> "$log"
  if [[ "$cancel_probe" == 1 || "$probe_count" == "$cancel_at" ]]; then
    echo disabled:wireguard:2:3 > "$RELAY_TUNNEL_FLAG"
  fi
  if [[ "$replace_probe" == 1 ]]; then container_pid=5678; fi
  rx_value=$((rx_value + rx_step))
  if [[ "$setup_error" == 1 ]]; then return 2; fi
  [[ "$probe_count" == "$success_at" ]]
}
reset_case() {
  echo "$intent" > "$RELAY_TUNNEL_FLAG"
  echo 1000 > "$clock_file"
  : > "$log"
  : > "$history_log"
  probe_count=0; success_at=99; cancel_at=99; rx_value=100; rx_step=0
  container_pid=1234; cancel_sleep=0; cancel_probe=0; replace_probe=0; setup_error=0
  cancel_recover=0; recover_error=0
  failures=0; recovering=0; next_restart=0; last_restart=0
}
expect_result() {
  local wanted="$1" actual=0
  watchdog_wireguard_monitor || actual=$?
  [[ "$actual" == "$wanted" ]]
}

# Healthy first check, including a zero RX counter, never reconnects.
reset_case
success_at=1; rx_value=0
expect_result 0
[[ "$probe_count" == 1 && "$(date)" == 1000 ]]
! grep -q '^recover ' "$log"
grep -q 'watchdog_state: healthy_probe' "$RELAY_HEALTH_FILE"

# Two failures then success: checks at 0/5/10s, no reconnect.
reset_case
success_at=3
expect_result 0
grep -q '^probe 1 1000$' "$log"
grep -q '^probe 2 1005$' "$log"
grep -q '^probe 3 1010$' "$log"
! grep -q '^recover ' "$log"

# Third failure reconnects immediately, followed immediately by a probe.
reset_case
success_at=4
expect_result 0
[[ "$(grep -c '^recover ' "$log")" == 1 ]]
grep -q '^recover 1010$' "$log"
grep -q '^probe 4 1010$' "$log"
grep -q 'watchdog_state: healthy_retry' "$RELAY_HEALTH_FILE"
grep -q 'watchdog_failures: 0' "$RELAY_HEALTH_FILE"

# Failed reconnects repeat every five seconds, without the old six-try cap.
reset_case
success_at=11
expect_result 0
[[ "$(grep -c '^recover ' "$log")" == 8 ]]
grep -q '^watchdog_reconnects: 8$' "$RELAY_HEALTH_FILE"
grep -q '^watchdog_protocol: wireguard$' "$RELAY_HEALTH_FILE"
grep -q "^watchdog_generation: $intent$" "$RELAY_HEALTH_FILE"
grep -q '^recover 1015$' "$log"
grep -q '^probe 5 1015$' "$log"
grep -q '^probe 11 1045$' "$log"
[[ "$(grep -c '^open$' "$history_log")" == 1 ]]
[[ "$(grep -c '^attempt$' "$history_log")" == 8 ]]
[[ "$(grep -c '^attempt_ok$' "$history_log")" == 8 ]]
[[ "$(grep -c '^healthy$' "$history_log")" == 1 ]]

# Keepalive/data counters cannot override failed end-to-end probes.
reset_case
success_at=4; rx_step=2048
expect_result 0
[[ "$(grep -c '^recover ' "$log")" == 1 ]]

reset_case
cancel_sleep=1
expect_result 3
[[ "$probe_count" == 1 ]]
! grep -q '^recover ' "$log"

reset_case
success_at=1; cancel_probe=1
expect_result 3

reset_case
replace_probe=1
expect_result 3
[[ "$probe_count" == 1 ]]

reset_case
echo enabled:wireguard:3:4 > "$RELAY_TUNNEL_FLAG"
expect_result 3
[[ "$probe_count" == 0 ]]

reset_case
container_pid=5678
expect_result 3
[[ "$probe_count" == 0 ]]

reset_case
setup_error=1
expect_result 2
[[ "$probe_count" == 1 ]]
! grep -q '^recover ' "$log"

reset_case
cancel_recover=1
expect_result 3
[[ "$probe_count" == 3 && "$(grep -c '^recover ' "$log")" == 1 ]]

# A failed restart is still followed by a probe, not a tight error loop.
reset_case
recover_error=1; success_at=5
expect_result 0
[[ "$(grep -c '^recover ' "$log")" == 2 ]]
grep -q '^recover 1015$' "$log"

# Tick ignores historical failure/RX shortcuts for WG and cancels safely.
reset_case
resolve_netns() { NETNS_PID=1234; }
printf '%s 0 9 1 9999 900\n' "$identity" > "$WATCHDOG_STATE"
success_at=1; rx_value=99999
watchdog_tick
[[ "$probe_count" == 1 ]]
! grep -q '^recover ' "$log"

reset_case
cancel_at=5
watchdog_tick
grep -q 'watchdog_state: retry_cancelled' "$RELAY_HEALTH_FILE"
grep -q '^interrupt$' "$history_log"
[[ "$(grep -c '^recover ' "$log")" == 2 ]]

reset_case
setup_error=1
watchdog_tick
grep -q 'watchdog_state: probe_setup_error' "$RELAY_HEALTH_FILE"

grep -q '^OnUnitInactiveSec=60$' "$repo/systemd/wg-captive-watchdog.timer"
grep -q '^TimeoutStartSec=infinity$' "$repo/systemd/wg-captive-watchdog.service"
echo 'WG watchdog: 60s scheduling, 5s checks, three failures, immediate post-reconnect probe, continuous retries and stop/PID safety passed'
