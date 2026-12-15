#!/usr/bin/env bash
set -euo pipefail
[[ -f /.dockerenv && $EUID == 0 ]] || { echo 'Run only in a disposable root container with Node/Bash' >&2; exit 1; }
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export AGENT_ENV_FILE="$work/agent.env" CADDY_STATE_FILE="$work/ssl.json"
export CADDY_CONFIG_HELPER="$repo/web/caddy-config.js" WG_CAPTIVE_CADDY_STACK="$work/stack"
export SSL_TEST_LOG="$work/actions"
printf "ADMIN_HOST=0.0.0.0\nADMIN_PORT=51822\nADMIN_PASSWORD_HASH='keep-secret'\nPORTAL_URL=https://portal.example.org\n" > "$AGENT_ENV_FILE"
docker() {
  printf 'docker %s\n' "$*" >> "$SSL_TEST_LOG"
  if [[ "$*" == *' ps -q caddy' ]]; then [[ ${SSL_TEST_RUNNING:-0} != 1 ]] || echo test-caddy
  elif [[ "$*" == *' run '* && ${SSL_TEST_VALIDATE_FAIL:-0} == 1 ]]; then return 17
  elif [[ "$*" == *'exec -T caddy caddy reload'* && ${SSL_TEST_RELOAD_FAIL:-0} == 1 ]]; then return 18
  elif [[ "$*" == *' down'* || "$*" == *'volume rm'* ]]; then echo 'Unsafe service/volume deletion' >&2; return 99; fi
}
systemctl() { printf 'service %s\n' "$*" >> "$SSL_TEST_LOG"; [[ $1 != is-active ]]; }
ss() { [[ ${SSL_TEST_OCCUPIED:-0} != 1 ]] || echo 'LISTEN occupied'; }
curl() { printf 200; }
export -f docker systemctl ss curl
bash "$repo/scripts/wg-captive-ssl-caddy" --domain vpn.example.org --email admin@example.org
[[ $(node "$CADDY_CONFIG_HELPER" env ADMIN_PORT) == 51824 ]]
[[ $(node "$CADDY_CONFIG_HELPER" env ADMIN_HOST) == 127.0.0.1 ]]
[[ $(node "$CADDY_CONFIG_HELPER" state originalPort) == 51822 ]]
grep -q 'exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile' "$SSL_TEST_LOG"
# Compose up alone does not reload an existing container's bind-mounted config.
SSL_TEST_RUNNING=1 bash "$repo/scripts/wg-captive-ssl-caddy" --domain admin.example.org --email admin@example.org
[[ $(node "$CADDY_CONFIG_HELPER" state domain) == admin.example.org ]]
[[ $(node "$CADDY_CONFIG_HELPER" state originalPort) == 51822 ]]
cp "$AGENT_ENV_FILE" "$work/before.env"
cp "$CADDY_STATE_FILE" "$work/before.json"
if SSL_TEST_VALIDATE_FAIL=1 bash "$repo/scripts/wg-captive-ssl-caddy" --domain vpn.example.org --email admin@example.org; then echo 'Invalid Caddy config accepted' >&2; exit 1; fi
cmp "$AGENT_ENV_FILE" "$work/before.env"
cmp "$CADDY_STATE_FILE" "$work/before.json"
if SSL_TEST_RUNNING=1 SSL_TEST_RELOAD_FAIL=1 bash "$repo/scripts/wg-captive-ssl-caddy" --domain failed.example.org --email admin@example.org; then echo 'Reload failure ignored' >&2; exit 1; fi
cmp "$AGENT_ENV_FILE" "$work/before.env"
cmp "$CADDY_STATE_FILE" "$work/before.json"
echo 'website unchanged' > "$WG_CAPTIVE_CADDY_STACK/site-sentinel"
SSL_TEST_RUNNING=1 bash "$repo/scripts/wg-captive-ssl-remove"
[[ $(node "$CADDY_CONFIG_HELPER" env ADMIN_PORT) == 51822 ]]
[[ $(node "$CADDY_CONFIG_HELPER" env ADMIN_HOST) == 0.0.0.0 ]]
[[ -f $WG_CAPTIVE_CADDY_STACK/site-sentinel && ! -f $CADDY_STATE_FILE ]]
cp "$AGENT_ENV_FILE" "$work/before.env"
if SSL_TEST_OCCUPIED=1 bash "$repo/scripts/wg-captive-ssl-caddy" --domain vpn.example.org --email admin@example.org; then echo 'Occupied ports ignored' >&2; exit 1; fi
cmp "$AGENT_ENV_FILE" "$work/before.env"
! grep -q 'service .*\(nginx\|wireguard\|wg-easy\)' "$SSL_TEST_LOG"
grep -q 'ADMIN_PASSWORD_HASH=' "$AGENT_ENV_FILE"
echo 'Caddy SSL: setup, private listener, rollback, scoped removal, secrets and port guards passed'
