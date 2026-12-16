#!/usr/bin/env bash
set -euo pipefail
[[ -f /.dockerenv && $EUID == 0 ]] || { echo 'Run in a disposable root container' >&2; exit 1; }
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
root="$work/source"
mkdir -p "$root/scripts" "$root/web" "$root/webfake"
export EXISTING_TEST_OS="$work/os-release" EXISTING_TEST_LOG="$work/actions"
printf 'ID=ubuntu\nVERSION_ID=24.04\n' > "$EXISTING_TEST_OS"
sed 's|source /etc/os-release|source "$EXISTING_TEST_OS"|' "$repo/scripts/install-existing-wg.sh" > "$root/scripts/install-existing-wg.sh"
cp "$repo/scripts/existing-wg-config.js" "$repo/scripts/configure-relay-stack.js" "$repo/scripts/bundle.env" "$repo/scripts/existing-web.compose.yml" "$repo/scripts/existing-web.Caddyfile" "$root/scripts/"
cp "$repo/web/caddy-config.js" "$root/web/"
echo original > "$root/webfake/index.html"
cat > "$root/install.sh" <<'SH'
#!/usr/bin/env bash
[[ $WG_CAPTIVE_AWG_MODE == skip ]]
echo agent >> "$EXISTING_TEST_LOG"
SH
echo 'exit 0' > "$root/scripts/install-agent-deps.sh"
cat > "$root/scripts/prepare-relay-images.sh" <<'SH'
[[ $1 == --caddy-only ]] || exit 1
echo caddy-image >> "$EXISTING_TEST_LOG"
SH
cat > "$root/scripts/wg-captive-ssl-caddy" <<'SH'
[[ $WG_CAPTIVE_CADDY_STACK == "$WG_CAPTIVE_EXISTING_DIR" ]] || exit 1
echo ssl >> "$EXISTING_TEST_LOG"
SH
docker() {
  if [[ $1 == inspect ]]; then
    printf '%s\n' '{"Name":"/my-wg","State":{"Running":true},"Config":{"Labels":{}},"HostConfig":{"NetworkMode":"bridge"},"NetworkSettings":{"Networks":{"bridge":{"Gateway":"172.17.0.1"}}}}' | command node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>console.log("["+s+"]"))'
  elif [[ $1 == exec && $3 == ip ]]; then
    printf '[{"addr_info":[{"family":"inet","local":"10.6.0.1","prefixlen":%s}]}]\n' "${EXISTING_TEST_PREFIX:-24}"
  elif [[ $1 == exec && $3 == cat ]]; then echo '{"server":{},"clients":{}}'
  elif [[ $1 == compose ]]; then
    if [[ $* == *' ps -q caddy' && ${EXISTING_TEST_OWNED:-0} == 1 ]]; then echo owned; fi
  else echo "Unexpected Docker mutation: $*" >&2; return 99; fi
}
node() {
  if [[ ${1:-} == */configure-relay-stack.js && ${2:-} == agent ]]; then
    [[ $CAPTIVE_WG_CONTAINER == my-wg && $WG_DEFAULT_ADDRESS == 10.6.0.x && $CAPTIVE_DOCKER_GATEWAY == 172.17.0.1 ]] || return 1
    echo config >> "$EXISTING_TEST_LOG"
  else command node "$@"; fi
}
ss() { [[ ${EXISTING_TEST_OCCUPIED:-0} == 0 ]] || echo LISTEN; }
systemctl() { echo "service $*" >> "$EXISTING_TEST_LOG"; }
timeout() { [[ $1 == 15 ]] || return 99; shift; "$@"; }
export -f docker node ss systemctl timeout
export WG_EASY_CONTAINER=my-wg WG_CAPTIVE_EXISTING_DIR="$work/web stack" DOMAIN=vpn.example.org ACME_EMAIL=admin@example.org CAPTIVE_PORTAL_URL=https://1.1.1.1
bash "$root/scripts/install-existing-wg.sh"
grep -q '^agent$' "$EXISTING_TEST_LOG"
grep -q '^ssl$' "$EXISTING_TEST_LOG"
! grep -q 'service .*docker\|awg' "$EXISTING_TEST_LOG"
echo custom > "$WG_CAPTIVE_EXISTING_DIR/site/index.html"
EXISTING_TEST_OWNED=1 bash "$root/scripts/install-existing-wg.sh"
[[ $(cat "$WG_CAPTIVE_EXISTING_DIR/site/index.html") == custom ]]
before=$(grep -c '^agent$' "$EXISTING_TEST_LOG")
if EXISTING_TEST_PREFIX=16 bash "$root/scripts/install-existing-wg.sh"; then echo 'Invalid WG subnet accepted' >&2; exit 1; fi
if EXISTING_TEST_OCCUPIED=1 bash "$root/scripts/install-existing-wg.sh"; then echo 'Occupied ports ignored' >&2; exit 1; fi
[[ $(grep -c '^agent$' "$EXISTING_TEST_LOG") == "$before" ]]
echo 'Existing WG install: detected config, agent/web only, preserved website, subnet and port guards passed'
