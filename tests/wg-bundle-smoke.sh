#!/usr/bin/env bash
set -euo pipefail
[[ ${CI:-} == true && ${RUNNER_OS:-} == Linux ]] || { echo 'Run only on a disposable GitHub Linux CI runner' >&2; exit 1; }
root="$(cd "$(dirname "$0")/.." && pwd)"
source "$root/scripts/bundle.env"
! docker inspect wg-easy >/dev/null 2>&1 || { echo 'Existing wg-easy must not be replaced' >&2; exit 1; }
work="$(mktemp -d)"
proxy=wg-captive-ci-proxy
compose() { docker compose -p wg-captive-ci --project-directory "$work" -f "$root/scripts/relay-stack.compose.yml" "$@"; }
cleanup() {
  docker logs "$proxy" 2>&1 | tail -n 30 || true
  docker rm -f "$proxy" >/dev/null 2>&1 || true
  compose down -v >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
export DOMAIN=vpn.example.org ACME_EMAIL=admin@example.org WG_HOST=127.0.0.1 WG_PORT=51820 WG_DEFAULT_ADDRESS=10.8.0.x
export WG_TEST_PASSWORD=ci-disposable-password-only
PASSWORD_HASH="$(docker run --rm --network none --entrypoint node "$WG_LOCAL_IMAGE" -e 'console.log(require("bcryptjs").hashSync("ci-disposable-password-only",12))')"
export PASSWORD_HASH
compose up -d --no-deps --wait wg-easy
cat > "$work/Caddyfile" <<'CADDY'
:18080 {
 reverse_proxy 127.0.0.1:51825
}
CADDY
docker run -d --name "$proxy" --network host --mount "type=bind,source=$work/Caddyfile,target=/etc/caddy/Caddyfile,readonly" "$CADDY_IMAGE"
for attempt in {1..20}; do
  if curl -fsS http://127.0.0.1:18080/api/session >/dev/null; then break; fi
  sleep 1
done
node "$root/tests/wg-bundle-api.mjs"
