#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")/.." && pwd)"
base="${WG_CAPTIVE_EXISTING_DIR:-/opt/wg-captive-existing}"
die() { echo "ERROR: $*" >&2; exit 1; }
[[ $EUID == 0 ]] || die 'Run as root'
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || die 'This installer requires Ubuntu 24.04'
command -v docker >/dev/null || die 'Install and start wg-easy first'
[[ ! -f /etc/wg-captive-ssl-cloudflare.env ]] || die 'Remove old SSL first; see docs/remove-legacy-ssl.md'
[[ $base == /* && $base != / && ! -L $base ]] || die 'Invalid web stack directory'
[[ -f $root/webfake/index.html ]] || die 'Bundled webfake is missing'
install -d -m 0700 "$base"
exec 9>"$base/install.lock"
flock -n 9 || die 'Another existing-WG installation is running'
if [[ -e $base/compose.yml ]]; then
  grep -qx 'name: wg-captive-existing' "$base/compose.yml" || die 'Unmanaged web stack; nothing replaced'
elif [[ -e $base/Caddyfile || -e $base/.env ]]; then die 'Unmanaged web stack files; nothing replaced'; fi
bash "$root/scripts/install-agent-deps.sh"
if ! docker compose version >/dev/null 2>&1; then
  apt-get update
  if dpkg-query -W -f='${Status}' docker-ce 2>/dev/null | grep -q 'install ok installed'; then package=docker-compose-plugin; else package=docker-compose-v2; fi
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y "$package"
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
container="${WG_EASY_CONTAINER:-wg-easy}"
if [[ -t 0 ]]; then read -r -p "Existing wg-easy container [$container]: " answer; container=${answer:-$container}; fi
[[ $container =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die 'Invalid container name'
docker inspect "$container" > "$work/inspect.json"
docker exec "$container" ip -j -4 addr show dev wg0 > "$work/addresses.json"
node "$root/scripts/existing-wg-config.js" "$work/inspect.json" "$work/addresses.json" > "$work/detected.env"
source "$work/detected.env"
docker exec "$container" cat /etc/wireguard/wg0.json | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const d=JSON.parse(s);if(!d.server||!d.clients)process.exit(1)})'
if [[ -f $base/.env ]]; then source "$base/.env"
else
  if [[ -t 0 ]]; then
    read -r -p 'Webfake/SSL domain: ' DOMAIN
    read -r -p 'SSL email: ' ACME_EMAIL
  fi
  : "${DOMAIN:?Set DOMAIN}" "${ACME_EMAIL:?Set ACME_EMAIL}"
fi
node "$root/web/caddy-config.js" site "$DOMAIN" "$ACME_EMAIL" 51822 51824 > /dev/null
if [[ -f /etc/wg-captive-caddy.json ]]; then
  node -e 'const fs=require("node:fs");if(JSON.parse(fs.readFileSync("/etc/wg-captive-caddy.json")).stack!==process.argv[1])throw Error("Caddy is managed in another stack; migrate it explicitly first")' "$base"
fi
export DOMAIN ACME_EMAIL CAPTIVE_WG_CONTAINER CAPTIVE_DOCKER_GATEWAY WG_DEFAULT_ADDRESS
compose() { docker compose --project-directory "$base" -f "$base/compose.yml" "$@"; }
owned=
[[ ! -f $base/compose.yml ]] || owned="$(compose ps -q caddy)"
if [[ -z $owned ]]; then
  for port in 80 443; do [[ -z $(ss -H -ltn "sport = :$port") ]] || die "TCP/$port is occupied; no services were stopped"; done
fi
source "$root/scripts/bundle.env"
bash "$root/scripts/prepare-relay-images.sh" --caddy-only
if [[ ! -f $base/.env ]]; then printf "DOMAIN='%s'\nACME_EMAIL='%s'\n" "$DOMAIN" "$ACME_EMAIL" > "$base/.env"; fi
[[ -d $base/site ]] || cp -R "$root/webfake" "$base/site"
install -m 0644 "$root/scripts/existing-web.compose.yml" "$base/compose.yml"
install -m 0644 "$root/scripts/existing-web.Caddyfile" "$base/Caddyfile"
install -d -m 0755 "$base/caddy-admin"
compose config --quiet
if [[ -t 0 ]]; then read -r -p 'Captive portal URL (Enter keeps existing): ' CAPTIVE_PORTAL_URL; fi
export CAPTIVE_PORTAL_URL="${CAPTIVE_PORTAL_URL:-}"
cd "$root"
WG_CAPTIVE_AWG_MODE=skip bash install.sh
timeout 15 node "$root/scripts/configure-relay-stack.js" agent
systemctl enable --now wg-captive-agent wg-captive-redirect
systemctl enable wg-captive-admin wg-captive-relay-restore
systemctl restart wg-captive-agent wg-captive-redirect
WG_CAPTIVE_CADDY_STACK="$base" bash "$root/scripts/wg-captive-ssl-caddy" --domain "$DOMAIN" --email "$ACME_EMAIL"
echo "Webfake: https://$DOMAIN/"
echo "Captive admin: https://$DOMAIN:51822"
echo "Existing wg-easy container, peers, password and panel/UDP ports were not changed. No AWG was installed."
