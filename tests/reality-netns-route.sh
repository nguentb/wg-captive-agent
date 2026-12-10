#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$1"
client_if="$2"
[[ "${TEST_NAMESPACE:-}" == xrt-*-r && "$(ip netns identify)" == "$TEST_NAMESPACE" ]] || {
  echo 'Refusing to change routing outside the isolated test namespace' >&2; exit 1;
}
export CONFIG_FILE="$work/absent.env" STATE_DB="$work/absent.db"
source <(sed '$d' "$repo/bin/wg-captive-agent")
WG_EASY_CONTAINER=host
WG_INTERFACE="$client_if"
RELAY_PROTOCOL=reality
RELAY_EXIT_IF=xray-exit
RELAY_CLIENT_SUBNET=10.203.1.0/24
RELAY_EXIT_CONF="$work/client.json"
RELAY_ROUTE_FLAG="$work/route-requested"
PORTAL_IP=192.0.2.1
BLOCKED_DEST_ENABLED=0
db_write_relay_conf() { :; }
systemctl() { return 0; }
relay_ensure_forward() { sysctl -w net.ipv4.ip_forward=1 >/dev/null; }
ensure_firewall
if [[ "${TEST_FORWARD_DROP:-0}" == 1 ]]; then iptables -P FORWARD DROP; fi
relay_route_on
