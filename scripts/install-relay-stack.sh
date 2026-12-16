#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")/.." && pwd)"
base="${WG_CAPTIVE_STACK_DIR:-/opt/wg-captive-relay}"
die() { echo "ERROR: $*" >&2; exit 1; }
[[ $EUID == 0 ]] || die 'Run as root'
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || die 'Full installation requires Ubuntu 24.04'
[[ $base == /* && $base != / && ! -L $base ]] || die 'Invalid stack directory'
install -d -m 0700 "$base"
exec 9>"$base/install.lock"
flock -n 9 || die 'Another full installation is running'
[[ -f "$root/webfake/index.html" ]] || die 'Bundled webfake is missing'
bash "$root/scripts/install-agent-deps.sh"
export DEBIAN_FRONTEND=noninteractive
if ! command -v docker >/dev/null; then
  apt-get update
  apt-get -o DPkg::Lock::Timeout=300 install -y docker.io docker-compose-v2
fi
if ! docker compose version >/dev/null 2>&1; then
  apt-get update
  # Match the plugin package to the Docker distribution already installed.
  if dpkg-query -W -f='${Status}' docker-ce 2>/dev/null | grep -q 'install ok installed'; then
    apt-get -o DPkg::Lock::Timeout=300 install -y docker-compose-plugin
  else
    apt-get -o DPkg::Lock::Timeout=300 install -y docker-compose-v2
  fi
fi
docker compose version >/dev/null || die 'Docker Compose v2 is required'
systemctl enable --now docker

owned=0
if docker container inspect wg-easy >/dev/null 2>&1; then
  project="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' wg-easy)"
  [[ $project == wg-captive-relay && -f "$base/.env" && -f "$base/compose.yml" ]] || die 'Existing wg-easy is not owned by this installer; nothing will be replaced'
  owned=1
fi
if [[ $owned == 0 ]]; then
  for port in 80 443 51821 51825; do
    [[ -z $(ss -H -ltn "sport = :$port") ]] || die "TCP/$port is occupied; keep the existing service or choose a fresh server"
  done
fi
modprobe wireguard
source "$root/scripts/bundle.env"
bash "$root/scripts/prepare-relay-images.sh"
image="$WG_LOCAL_IMAGE"

if [[ -f "$base/.env" ]]; then
  source "$base/.env"
  WG_DEFAULT_DNS=${WG_DEFAULT_DNS:-9.9.9.9}
  PORT=${PORT:-51821}
  LANG=${LANG:-en}
  echo 'Using existing stack configuration and keeping all peers/keys.'
else
  [[ -t 0 ]] || die 'A terminal is required for first installation'
  source "$root/scripts/configure-relay-wg.sh"
fi
export DOMAIN ACME_EMAIL WG_HOST WG_PORT WG_DEFAULT_ADDRESS WG_DEFAULT_DNS PORT LANG PASSWORD_HASH
node "$root/scripts/configure-relay-stack.js" validate
if [[ $owned == 0 ]]; then
  [[ -z $(ss -H -lun "sport = :$WG_PORT") ]] || die "UDP/$WG_PORT is occupied"
  ip -j -4 route show table all | node "$root/scripts/configure-relay-stack.js" routes
fi
if [[ ! -f "$base/.env" ]]; then
  for key in DOMAIN ACME_EMAIL WG_HOST WG_PORT WG_DEFAULT_ADDRESS WG_DEFAULT_DNS PORT LANG PASSWORD_HASH; do printf "%s='%s'\n" "$key" "${!key}"; done > "$base/.env"
fi
[[ -d "$base/site" ]] || cp -R "$root/webfake" "$base/site"
install -m 0644 "$root/scripts/relay-stack.compose.yml" "$base/compose.yml"
install -m 0644 "$root/scripts/relay-stack.Caddyfile" "$base/Caddyfile"
install -d -m 0755 "$base/caddy-admin"
compose() { docker compose --project-directory "$base" --env-file "$base/.env" -f "$base/compose.yml" "$@"; }
compose config --quiet
docker run --rm --network none -e DOMAIN -e ACME_EMAIL -v "$base/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11.9-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
compose up -d --no-deps --no-recreate --wait wg-easy
docker inspect -f '{{json .HostConfig.PortBindings}}' wg-easy | node "$root/scripts/configure-relay-stack.js" panel-bindings

# Captive stays in the WireGuard netns. The fake site never handles captive redirects.
cd "$root"
WG_CAPTIVE_AWG_MODE=skip bash install.sh
gateway="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' wg-easy)"
export CAPTIVE_DOCKER_GATEWAY="$gateway"
if [[ -t 0 ]]; then
  read -r -p 'Captive portal URL (Enter keeps existing): ' CAPTIVE_PORTAL_URL
else CAPTIVE_PORTAL_URL=; fi
export CAPTIVE_PORTAL_URL
export CAPTIVE_WG_CONTAINER=wg-easy
timeout 15 node "$root/scripts/configure-relay-stack.js" agent
systemctl enable --now wg-captive-agent wg-captive-redirect
systemctl enable wg-captive-admin
systemctl enable wg-captive-relay-restore
systemctl restart wg-captive-agent wg-captive-redirect
WG_CAPTIVE_CADDY_STACK="$base" bash "$root/scripts/wg-captive-ssl-caddy" --domain "$DOMAIN" --email "$ACME_EMAIL"
echo "Webfake: https://$DOMAIN/"
echo "WireGuard panel: https://$DOMAIN:51821"
echo "Captive admin: https://$DOMAIN:51822 (create the admin password on first login)."
echo "Open UDP/$WG_PORT, TCP/80 and TCP/443; allow panels TCP/51821 and TCP/51822 only from trusted management IPs. No AWG was installed."
