#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
test_dir="$(mktemp -d)"
trap 'rm -rf "$test_dir"' EXIT
export CONFIG_FILE="$test_dir/absent.env" STATE_DB="$test_dir/absent.db"
source <(sed '$d' "$repo/bin/wg-captive-agent")
RELAY_ROUTE_FLAG="$test_dir/enabled"
RELAY_EXIT_CONF="$test_dir/exit.conf"
RELAY_PROTOCOL=wireguard
RELAY_EXIT_IF=wg-exit
RELAY_WG_EXIT_IF=wg-exit
printf 'test\n' > "$RELAY_EXIT_CONF"
log="$test_dir/commands"
touch "$log"
link_exists=1
awg_ready=1
service_active=0
fail_mark=0
fail_apply=0
relay_exec() {
  printf '%s\n' "$1" >> "$log"
  if [[ "$fail_mark" == 1 && "$1" == *'ipset create'* ]]; then return 127; fi
  if [[ "$fail_apply" == 1 && "$1" == *'ip route add default'* ]]; then return 1; fi
  if [[ "$1" == *'ip link show'* ]]; then [[ "$link_exists" == 1 ]]; return; fi
  if [[ "$1" == *'ip -4 addr show'* ]]; then [[ "$awg_ready" == 1 && "$link_exists" == 1 ]]; return; fi
  if [[ "$1" == *'ip rule show'* ]]; then return 1; fi
  return 0
}
systemctl() {
  printf 'systemctl %s\n' "$*" >> "$log"
  if [[ "$1" == is-active ]]; then [[ "$service_active" == 1 ]]; return; fi
  if [[ "$1" == start ]]; then service_active=1; fi
  if [[ "$1" == stop ]]; then service_active=0; fi
  return 0
}
sleep() { :; }
relay_ensure_forward() { :; }
resolve_netns() { :; }
sync_blocked_dest_ipset() { BLOCKED_DEST_ACTIVE=1; }
db_write_relay_conf() { :; }
db_exec() { :; }

relay_route_on >/dev/null
grep -qF "ip route add default dev 'wg-exit'" "$log"
grep -qF -- "--match-set 'wg_expired' src -j RETURN" "$log"
grep -qF -- "--match-set 'wg_blocked_dst' dst -j RETURN" "$log"
grep -qF -- "-p udp --dport 53 -j RETURN" "$log" || exit 1
relay_route_off >/dev/null
[[ ! -f "$RELAY_ROUTE_FLAG" ]]
RELAY_PROTOCOL=amneziawg
RELAY_EXIT_IF=awg-exit
awg() { :; }
awg-quick() { :; }
amneziawg-go() { :; }
relay_tunnel_up >/dev/null
grep -qF 'systemctl start wg-captive-amneziawg.service' "$log"
starts="$(grep -cF 'systemctl start wg-captive-amneziawg.service' "$log")"
relay_route_on >/dev/null
[[ "$(grep -cF 'systemctl start wg-captive-amneziawg.service' "$log")" == "$starts" ]]
grep -qF "ip route add default dev 'awg-exit'" "$log"
if (relay_select wireguard) 2>/dev/null; then echo 'selection allowed with active route' >&2; exit 1; fi
relay_route_off >/dev/null
if (relay_select wireguard) 2>/dev/null; then echo 'selection allowed with active tunnel' >&2; exit 1; fi
fail_mark=1
if relay_route_on > "$test_dir/failed-mark.log" 2>&1; then echo 'missing ipset was reported as enabled' >&2; exit 1; fi
[[ ! -f "$RELAY_ROUTE_FLAG" ]]
fail_mark=0
fail_apply=1
if relay_route_on > "$test_dir/failed-route.log" 2>&1; then echo 'failed route was reported as enabled' >&2; exit 1; fi
[[ ! -f "$RELAY_ROUTE_FLAG" ]]
fail_apply=0
relay_tunnel_down >/dev/null
service_active=0
relay_route_on > "$test_dir/awg-pending.log"
grep -qF 'pending AmneziaWG tunnel' "$test_dir/awg-pending.log"
grep -qF 'systemctl start wg-captive-amneziawg.service' "$log"
[[ -f "$RELAY_ROUTE_FLAG" ]]
relay_reapply >/dev/null
grep -qF "ip route add default dev 'awg-exit'" "$log"
grep -qF -- "-o 'awg-exit' -j MASQUERADE" "$log"
link_exists=0
starts="$(grep -cF 'systemctl start wg-captive-amneziawg.service' "$log")"
if relay_reapply; then echo 'route reapply accepted a missing interface' >&2; exit 1; fi
[[ "$(grep -cF 'systemctl start wg-captive-amneziawg.service' "$log")" == "$starts" ]]
link_exists=1
grep -qF -- '-p tcp --dport 53 -j RETURN' "$log"
grep -qF -- '-p tcp --dport 853 -j RETURN' "$log"
relay_route_off >/dev/null
relay_tunnel_down >/dev/null
grep -qF 'systemctl stop wg-captive-amneziawg.service' "$log"
rm -f "$RELAY_ROUTE_FLAG"
relay_reapply
[[ ! -f "$RELAY_ROUTE_FLAG" ]]
RELAY_PROTOCOL=reality
RELAY_EXIT_IF=xray-exit
service_active=1
relay_route_on >/dev/null
grep -qF "ip route add default dev 'xray-exit'" "$log"
grep -qF "ip route add prohibit default metric 32760" "$log"
grep -qF -- "-i 'xray-exit' -o '$WG_INTERFACE' -d '$RELAY_CLIENT_SUBNET' -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT" "$log"
if grep -qF -- "-A POSTROUTING -s '$RELAY_CLIENT_SUBNET' -o 'xray-exit' -j MASQUERADE" "$log"; then echo "Xray TUN must not be masqueraded" >&2; exit 1; fi
fail_apply=1
if relay_reapply > "$test_dir/xray-failed-route.log" 2>&1; then echo 'Xray accepted a failed route apply' >&2; exit 1; fi
[[ -f "$RELAY_ROUTE_FLAG" ]] || { echo 'Xray lost requested route after a transient apply failure' >&2; exit 1; }
fail_apply=0
relay_reapply >/dev/null
relay_route_off >/dev/null
relay_tunnel_down >/dev/null
grep -qF "systemctl stop wg-captive-reality.service" "$log"
service_active=1
relay_route_on() { printf 'route reapplied\n' >> "$log"; }
rm -f "$RELAY_ROUTE_FLAG"
relay_reapply
if grep -qF 'route reapplied' "$log"; then echo 'reconnect undid manual stop' >&2; exit 1; fi
touch "$RELAY_ROUTE_FLAG"
relay_reapply
grep -qF 'route reapplied' "$log"

RELAY_LOCK_FILE="$test_dir/relay.lock"
flock() { printf 'flock %s\n' "$*" >> "$log"; return 1; }
if relay_acquire_lock relay-reapply; then echo 'busy background lock was accepted' >&2; exit 1; else [[ "$?" == 75 ]]; fi
grep -qF 'flock -n 9' "$log"
if (relay_acquire_lock relay-enable) 2>/dev/null; then echo 'busy foreground lock was accepted' >&2; exit 1; fi
grep -qF 'flock -w 2 9' "$log"
echo 'Relay shell: shared policy, WG/AWG/Xray route, switch guards and pending-route cancellation passed'
