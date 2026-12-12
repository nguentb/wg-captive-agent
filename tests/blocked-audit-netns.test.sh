#!/usr/bin/env bash
set -euo pipefail
[[ "${BLOCKED_AUDIT_LINUX_TEST:-0}" == 1 && -f /.dockerenv && "$EUID" == 0 ]] || {
  echo 'Run only in a disposable NET_ADMIN Docker container with BLOCKED_AUDIT_LINUX_TEST=1' >&2; exit 1;
}
work="$(mktemp -d)"
helper="${AUDIT_TEST_HELPER:-/src/blocked-audit.js}"
collector=""
log_rule=(-s 10.8.0.2 -m set --match-set codex_blockaudit dst -m hashlimit --hashlimit-upto 1/minute --hashlimit-burst 1 --hashlimit-mode srcip,dstip --hashlimit-name codex_audit --hashlimit-htable-max 8192 --hashlimit-htable-expire 60000 -m limit --limit 20/second --limit-burst 40 -j NFLOG --nflog-group 51822 --nflog-prefix WG_BLOCKED_DST --nflog-size 64)
reject_rule=(-s 10.8.0.2 -m set --match-set codex_blockaudit dst -j REJECT)
cleanup_test() {
  if [[ -n "$collector" ]]; then kill "$collector" 2>/dev/null || true; wait "$collector" 2>/dev/null || true; fi
  iptables -D OUTPUT "${log_rule[@]}" 2>/dev/null || true
  iptables -D OUTPUT "${reject_rule[@]}" 2>/dev/null || true
  ipset destroy codex_blockaudit 2>/dev/null || true
  ip addr del 10.8.0.2/32 dev lo 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup_test EXIT
sqlite3 "$work/state.db" "CREATE TABLE client_state(ip TEXT PRIMARY KEY,name TEXT,public_key TEXT,source_present INTEGER DEFAULT 1); INSERT INTO client_state(ip,name,public_key) VALUES('10.8.0.2','Alice','test-key');"
ip addr add 10.8.0.2/32 dev lo
ipset create codex_blockaudit hash:net
ipset add codex_blockaudit 198.18.0.0/24
iptables -A OUTPUT "${log_rule[@]}"
iptables -A OUTPUT "${reject_rule[@]}"
touch "$work/enabled"
# Node's piped stderr is a Unix socket on Linux, like the journal stream.
# Reopening /dev/stderr fails here; ulogd must use its native stdout keyword.
node -e '
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, process.argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGINT", () => child.kill("SIGINT"));
child.on("error", error => { console.error(error); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code === 0 ? 0 : 1; });
' "$helper" "$work/state.db" host host 51822 "$work/runtime" "$work/enabled" > "$work/collector.log" 2>&1 &
collector=$!
for n in {1..60}; do
  grep -q '"phase":"active"' "$work/runtime/status.json" 2>/dev/null && break
  if ! kill -0 "$collector" 2>/dev/null; then cat "$work/collector.log"; exit 1; fi
  sleep 0.2
done
grep -q '"phase":"active"' "$work/runtime/status.json"
# All test packets are locally REJECTed before they could leave the container.
ping -n -I 10.8.0.2 -c 3 -i 0.2 -W 1 198.18.0.1 >/dev/null 2>&1 || true
node -e 'const s=require("net").connect({host:"198.18.0.2",port:443,localAddress:"10.8.0.2"});s.on("error",()=>{});s.setTimeout(1000,()=>s.destroy())'
for n in {1..40}; do
  count="$(sqlite3 "$work/state.db" 'SELECT COUNT(*) FROM blocked_access' 2>/dev/null || true)"
  [[ "$count" == 2 ]] && break
  sleep 0.2
done
if [[ "$count" != 2 ]]; then cat "$work/collector.log"; cat "$work/runtime/status.json"; exit 1; fi
[[ "$(sqlite3 "$work/state.db" "SELECT COUNT(*) FROM blocked_access WHERE client_name='Alice' AND source_ip='10.8.0.2'")" == 2 ]]
[[ "$(sqlite3 "$work/state.db" 'SELECT COUNT(*) FROM blocked_access WHERE protocol=6 AND destination_port=443')" == 1 ]]
echo 'Live NFLOG/ulogd: REJECTed ICMP/TCP, user identity and repeated-packet rate limit passed'
