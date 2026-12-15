#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export CONFIG_FILE="$work/absent.env" STATE_DB="$work/absent.db" WG_CAPTIVE_LIBRARY=1
source "$repo/bin/wg-captive-agent"
CAPTIVE_LOCK_FILE="$work/captive.lock"
# The disposable Alpine image has BusyBox flock; Ubuntu uses util-linux -w.
if ! flock --help 2>&1 | grep -q -- '-w'; then
  flock() { local seconds=$2; shift 2; timeout "$seconds" flock "$@"; }
fi
log="$work/actions"
ips() { printf '%s\n' "$*" >> "$log"; [[ ${FAIL_ADD:-0} == 0 || $1 != add ]]; }
fetch_expired_ips() { printf '10.8.0.2\n'; return "${FETCH_RESULT:-0}"; }
FETCH_RESULT=1
if sync_ipset; then echo 'Read failure accepted' >&2; exit 1; fi
[[ ! -e $log ]]
FETCH_RESULT=0 FAIL_ADD=1
if sync_ipset; then echo 'Failed ipset add accepted' >&2; exit 1; fi
! grep -q '^swap ' "$log"
FAIL_ADD=0
sync_ipset
grep -q '^swap wg_expired_next wg_expired$' "$log"
fetch_expired_ips() { :; }
sync_ipset
[[ $(grep -c '^swap ' "$log") == 2 ]]
[[ -z $(printf '' | extract_ips) ]]
[[ $(printf 'bad 999.1.1.1 and 10.8.0.2\n' | extract_ips) == 10.8.0.2 ]]

# Exercise the real API read path: a failed curl with a partial body is not success.
unset -f fetch_expired_ips
source "$repo/bin/wg-captive-agent"
EXPIRED_URL=https://fixture.invalid/expired
curl() { printf '10.8.0.3\n'; return 22; }
if fetch_expired_ips; then echo 'Partial failed HTTP response accepted' >&2; exit 1; fi
curl() { :; }
[[ -z $(fetch_expired_ips) ]]
EXPIRED_URL=
EXPIRED_FILE="$work/expired.txt"
printf '10.8.0.4\n' > "$EXPIRED_FILE"
[[ $(fetch_expired_ips) == 10.8.0.4 ]]
rm "$EXPIRED_FILE"
if fetch_expired_ips; then echo 'Missing source treated as empty list' >&2; exit 1; fi

# Concurrent syncs must not rebuild the same chains and temporary ipset together.
db_load_runtime_config() { :; }; require_root() { :; }; require_config() { :; }; ensure_tools() { :; }
ensure_firewall() { echo "start-$TEST_ID" >> "$log"; sleep 1; }
sync_ipset() { echo "end-$TEST_ID" >> "$log"; }
relay_acquire_lock() { :; }; sync_blocked_dest_ipset() { :; }
: > "$log"
TEST_ID=1 sync_once & one=$!
TEST_ID=2 sync_once & two=$!
wait "$one"; wait "$two"
[[ $(tr '\n' ' ' < "$log") == 'start-1 end-1 start-2 end-2 ' || $(tr '\n' ' ' < "$log") == 'start-2 end-2 start-1 end-1 ' ]]
ensure_firewall() { echo firewall >> "$log"; false; echo unsafe >> "$log"; }
: > "$log"
set +e
(set -e; sync_once)
result=$?
set -e
[[ $result != 0 && $(cat "$log") == firewall ]]

# A failed daemon tick stays alive for the next tick instead of invoking cleanup.
sync_once() { echo tick >> "$log"; false; echo unsafe >> "$log"; }
sleep() { exit 0; }
: > "$log"
(run_loop)
[[ $(cat "$log") == tick ]]
echo 'Captive sync: failed/partial reads, empty success, failed add, serialization and daemon error isolation passed'
