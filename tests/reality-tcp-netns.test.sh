#!/bin/sh
set -eu
# Requires root, Linux network namespaces, iproute2, BusyBox and an Xray binary.
# Only the uniquely named test namespaces are modified; host routes stay intact.
repo="$(cd "$(dirname "$0")/.." && pwd)"
: "${XRAY_BIN:?Set XRAY_BIN to a Linux Xray core with TUN support}"
ip_bin="${TEST_IP_BIN:-$(command -v ip)}"
loader="${TEST_IP_LOADER:-}"
libs="${TEST_IP_LIBS:-}"
ip() {
  if [ -n "$loader" ]; then "$loader" --library-path "$libs" "$ip_bin" "$@"
  else "$ip_bin" "$@"; fi
}
netexec() { ns="$1"; shift; ip netns exec "$ns" "$@"; }
netip() {
  target="$1"; shift
  if [ -n "$loader" ]; then netexec "$target" "$loader" --library-path "$libs" "$ip_bin" "$@"
  else netexec "$target" "$ip_bin" "$@"; fi
}
work="$(mktemp -d)"
prefix="xrt-$$"
client="$prefix-c"
relay="$prefix-r"
origin="$prefix-o"
cleanup() {
  for ns in "$client" "$relay" "$origin"; do
    for pid in $(ip netns pids "$ns" 2>/dev/null || true); do kill "$pid" 2>/dev/null || true; done
  done
  wait 2>/dev/null || true
  for ns in "$client" "$relay" "$origin"; do ip netns del "$ns" 2>/dev/null || true; done
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
for ns in "$client" "$relay" "$origin"; do ip netns add "$ns"; netip "$ns" link set lo up; done
ip link add "xc$$" type veth peer name "xr$$"
ip link set "xc$$" netns "$client"
ip link set "xr$$" netns "$relay"
ip link add "xu$$" type veth peer name "xo$$"
ip link set "xu$$" netns "$relay"
ip link set "xo$$" netns "$origin"
netip "$client" addr add 10.203.1.2/24 dev "xc$$"
netip "$relay" addr add 10.203.1.1/24 dev "xr$$"
netip "$relay" addr add 192.0.2.2/24 dev "xu$$"
netip "$origin" addr add 192.0.2.1/24 dev "xo$$"
netip "$client" link set "xc$$" up
netip "$relay" link set "xr$$" up
netip "$relay" link set "xu$$" up
netip "$origin" link set "xo$$" up
netip "$client" route add default via 10.203.1.1
netip "$relay" route add default via 192.0.2.1
netip "$origin" route add 10.203.1.0/24 via 192.0.2.2
netexec "$relay" sysctl -w net.ipv4.ip_forward=1 >/dev/null
mkdir "$work/www"
dd if=/dev/zero of="$work/www/payload" bs=1024 count=1024 2>/dev/null
serve() {
  if [ -n "${TEST_BUSYBOX_EXTRAS:-}" ] && [ -n "$loader" ]; then
    netexec "$origin" "$loader" --library-path "$libs" "$TEST_BUSYBOX_EXTRAS" httpd -f -p 18080 -h "$work/www"
  else netexec "$origin" busybox httpd -f -p 18080 -h "$work/www"; fi
}
serve &
fetch() { netexec "$client" timeout 8 wget -q -O "$work/received" http://192.0.2.1:18080/payload; }
ready=0
for attempt in 1 2 3 4 5; do if fetch; then ready=1; break; fi; sleep 0.1; done
[ "$ready" = 1 ] || { echo 'Baseline client -> origin failed' >&2; exit 1; }
cmp "$work/www/payload" "$work/received"
if [ -n "${XRAY_TEST_CONFIG:-}" ]; then
  cp "$XRAY_TEST_CONFIG" "$work/client.json"
  if [ "${XRAY_TEST_MODE:-direct}" = reality ]; then cp "$XRAY_TEST_CONFIG.exit.json" "$work/client.json.exit.json"; fi
else node "$repo/tests/reality-netns-config.js" "$work/client.json" "${XRAY_TEST_MODE:-direct}"; fi
if [ "${XRAY_TEST_MODE:-direct}" = reality ]; then
  openssl_bin="${TEST_OPENSSL_BIN:-$(command -v openssl || true)}"
  [ -n "$openssl_bin" ] || { echo 'OpenSSL required for the test TLS target' >&2; exit 1; }
  tls_command() {
    if [ -n "$loader" ]; then netexec "$origin" "$loader" --library-path "$libs" "$openssl_bin" "$@"
    else netexec "$origin" "$openssl_bin" "$@"; fi
  }
  cp "$work/client.json.exit.json" "$work/exit.json"
  if ! tls_command req -x509 -newkey rsa:2048 -nodes -config /dev/null \
    -keyout "$work/key.pem" -out "$work/cert.pem" -days 1 -subj /CN=www.example.com > "$work/keygen.log" 2>&1; then
    cat "$work/keygen.log" >&2; exit 1
  fi
  tls_command s_server -quiet \
    -accept 127.0.0.1:19443 -tls1_3 -groups X25519 -alpn h2 -cert "$work/cert.pem" -key "$work/key.pem" -www > "$work/tls.log" 2>&1 &
  netexec "$origin" "$XRAY_BIN" run -config "$work/exit.json" > "$work/exit.log" 2>&1 &
  sleep 0.3
fi
netexec "$relay" "$XRAY_BIN" run -config "$work/client.json" > "$work/xray.log" 2>&1 &
ready=0
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if netip "$relay" link show dev xray-exit up >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.1
done
[ "$ready" = 1 ] || { cat "$work/xray.log" >&2; exit 1; }
if [ "${XRAY_TEST_AGENT_RULES:-0}" = 1 ]; then
  netexec "$relay" env TEST_NAMESPACE="$relay" "${TEST_BASH_BIN:-bash}" "$repo/tests/reality-netns-route.sh" "$work" "xr$$"
else
  netip "$relay" route add default dev xray-exit table 200
  netip "$relay" rule add priority 2000 from 10.203.1.2/32 table 200
fi
if ! fetch; then
  echo 'TCP through the managed Xray TUN failed after a successful baseline' >&2
  cat "$work/xray.log" >&2
  [ ! -f "$work/exit.log" ] || cat "$work/exit.log" >&2
  netip "$relay" -s link show dev xray-exit >&2
  exit 1
fi
cmp "$work/www/payload" "$work/received"
echo 'Native Linux Xray TUN: forwarded TCP handshake and 1 MiB HTTP response passed'
if [ "${XRAY_TEST_AGENT_RULES:-0}" = 1 ]; then
  netexec "$relay" ipset add wg_expired 10.203.1.2
  if fetch; then echo 'Expired client bypassed captive through Xray' >&2; exit 1; fi
  netexec "$relay" ipset del wg_expired 10.203.1.2
  fetch
  cmp "$work/www/payload" "$work/received"
  echo 'Native Xray routing: expired client blocked; reactivated client TCP restored'
fi
