#!/usr/bin/env bash
set -euo pipefail

CONFIG_FILE="${CONFIG_FILE:-/etc/wg-captive-agent.env}"
AGENT_BIN="${AGENT_BIN:-/usr/local/sbin/wg-captive-agent}"
APP_LIB_DIR="${APP_LIB_DIR:-/usr/local/lib/wg-captive-agent}"

WG_INTERFACE="wg0"
IPSET_NAME="wg_expired"
BLOCKED_DEST_IPSET_NAME="wg_blocked_dst"
EXPIRED_FILE="/etc/wg-captive-expired.txt"
STATE_DB="/etc/wg-captive-agent.db"
BACKUP_DIR="/var/backups/wg-captive"
WG_EASY_CONTAINER="wg-easy"
RELAY_EXIT_IF="wg-exit"
RELAY_CLIENT_SUBNET="10.8.0.0/24"
RELAY_ROUTE_TABLE="200"
RELAY_EXIT_CONF="/etc/wg-captive-relay-exit.conf"
RELAY_ROUTE_FLAG="/etc/wg-captive-relay.enabled"
CAPTIVE_MARK="0x19"
CAPTIVE_MARK_PRIORITY="1000"
RELAY_MARK="0x20"
RELAY_RULE_PRIORITY="2000"
SSL_CONFIG_FILE="/etc/wg-captive-ssl-cloudflare.env"
SSL_NGINX_SITE="wg-captive-admin"
SSL_CF_CREDENTIALS_FILE="/etc/letsencrypt/cloudflare-${SSL_NGINX_SITE}.ini"
SSL_RENEW_HOOK="/etc/letsencrypt/renewal-hooks/deploy/wg-captive-nginx-reload"

log() { printf '[wg-captive uninstall] %s\n' "$*"; }
run() { "$@" >/dev/null 2>&1 || true; }

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "Run as root: sudo $0" >&2
    exit 1
  fi
}

load_config() {
  if [[ -f "$CONFIG_FILE" ]]; then
    # shellcheck disable=SC1090
    set -a
    source "$CONFIG_FILE"
    set +a
  fi
}

container_pid() {
  [[ -n "${WG_EASY_CONTAINER:-}" ]] || return 1
  command -v docker >/dev/null 2>&1 || return 1
  docker inspect -f '{{.State.Pid}}' "$WG_EASY_CONTAINER" 2>/dev/null | awk '$1 != "" && $1 != "0" {print $1}'
}

netns_run() {
  local pid
  pid="$(container_pid || true)"
  if [[ -n "$pid" ]] && command -v nsenter >/dev/null 2>&1; then
    nsenter -t "$pid" -n "$@" >/dev/null 2>&1 || true
  else
    "$@" >/dev/null 2>&1 || true
  fi
}

relay_shell() {
  if [[ -n "${WG_EASY_CONTAINER:-}" ]] && command -v docker >/dev/null 2>&1 && docker inspect "$WG_EASY_CONTAINER" >/dev/null 2>&1; then
    docker exec "$WG_EASY_CONTAINER" sh -c "$1" >/dev/null 2>&1 || true
  else
    sh -c "$1" >/dev/null 2>&1 || true
  fi
}

remove_captive_rules() {
  log "Removing captive firewall rules"
  netns_run iptables -t nat -D PREROUTING -i "$WG_INTERFACE" -m set --match-set "$IPSET_NAME" src -j WG_CAPTIVE_NAT
  netns_run iptables -t nat -D PREROUTING -m set --match-set "$IPSET_NAME" src -j WG_CAPTIVE_NAT
  netns_run iptables -t mangle -D PREROUTING -m set --match-set "$IPSET_NAME" src -j WG_CAPTIVE_MARK
  netns_run iptables -D FORWARD -i "$WG_INTERFACE" -m set --match-set "$BLOCKED_DEST_IPSET_NAME" dst -j REJECT
  netns_run iptables -D FORWARD -m set --match-set "$BLOCKED_DEST_IPSET_NAME" dst -j REJECT
  netns_run iptables -D FORWARD -i "$WG_INTERFACE" -m set --match-set "$BLOCKED_DEST_IPSET_NAME" dst -m hashlimit --hashlimit-upto 1/minute --hashlimit-burst 1 --hashlimit-mode srcip,dstip --hashlimit-name wg_block_log --hashlimit-htable-max 8192 --hashlimit-htable-expire 60000 -m limit --limit 20/second --limit-burst 40 -j NFLOG --nflog-group 51822 --nflog-prefix WG_BLOCKED_DST --nflog-size 64
  netns_run iptables -D FORWARD -i "$WG_INTERFACE" -m set --match-set "$IPSET_NAME" src -j WG_CAPTIVE_FILTER
  netns_run iptables -D FORWARD -m set --match-set "$IPSET_NAME" src -j WG_CAPTIVE_FILTER
  netns_run iptables -t nat -F WG_CAPTIVE_NAT
  netns_run iptables -t nat -X WG_CAPTIVE_NAT
  netns_run iptables -t mangle -F WG_CAPTIVE_MARK
  netns_run iptables -t mangle -X WG_CAPTIVE_MARK
  netns_run iptables -F WG_CAPTIVE_FILTER
  netns_run iptables -X WG_CAPTIVE_FILTER
  netns_run ipset destroy "$IPSET_NAME"
  netns_run ipset destroy "$BLOCKED_DEST_IPSET_NAME"
}

remove_relay_rules() {
  log "Removing relay tunnel and route"
  if [[ -x "$AGENT_BIN" ]]; then
    run "$AGENT_BIN" relay-off
    run "$AGENT_BIN" relay-tunnel-down
  fi

  relay_shell "wg-quick down '$RELAY_EXIT_IF' 2>/dev/null || true"
  run systemctl stop wg-captive-openvpn.service
  run systemctl stop wg-captive-amneziawg.service
  run systemctl stop wg-captive-xray.service
  run systemctl stop wg-captive-reality.service
  relay_shell "while ip rule del priority '$CAPTIVE_MARK_PRIORITY' fwmark '$CAPTIVE_MARK' table main 2>/dev/null; do :; done"
  relay_shell "while ip rule del priority '$RELAY_RULE_PRIORITY' fwmark '$RELAY_MARK' table '$RELAY_ROUTE_TABLE' 2>/dev/null; do :; done"
  relay_shell "while ip rule del priority '$RELAY_RULE_PRIORITY' from '$RELAY_CLIENT_SUBNET' table '$RELAY_ROUTE_TABLE' 2>/dev/null; do :; done"
  relay_shell "while ip rule del from '$RELAY_CLIENT_SUBNET' table '$RELAY_ROUTE_TABLE' 2>/dev/null; do :; done"
  relay_shell "ip route flush table '$RELAY_ROUTE_TABLE' 2>/dev/null || true"
  relay_shell "while iptables -t nat -D POSTROUTING -s '$RELAY_CLIENT_SUBNET' -o '$RELAY_EXIT_IF' -j MASQUERADE 2>/dev/null; do :; done"
  relay_shell "while iptables -t nat -D POSTROUTING -s '$RELAY_CLIENT_SUBNET' -o tun-exit -j MASQUERADE 2>/dev/null; do :; done"
  relay_shell "while iptables -t nat -D POSTROUTING -s '$RELAY_CLIENT_SUBNET' -o awg-exit -j MASQUERADE 2>/dev/null; do :; done"
  relay_shell "while iptables -t mangle -D PREROUTING -s '$RELAY_CLIENT_SUBNET' -j WG_RELAY_MARK 2>/dev/null; do :; done"
  relay_shell "iptables -t mangle -F WG_RELAY_MARK 2>/dev/null || true"
  relay_shell "iptables -t mangle -X WG_RELAY_MARK 2>/dev/null || true"
  relay_shell "while iptables -D FORWARD -j WG_RELAY 2>/dev/null; do :; done"
  relay_shell "iptables -F WG_RELAY 2>/dev/null || true"
  relay_shell "iptables -X WG_RELAY 2>/dev/null || true"
  relay_shell "rm -f '/etc/wireguard/${RELAY_EXIT_IF}.conf'"
}

stop_services() {
  if command -v systemctl >/dev/null 2>&1; then
    log "Stopping systemd services"
    run systemctl disable --now wg-captive-watchdog.timer
    run systemctl stop wg-captive-watchdog.service
    run systemctl stop wg-captive-blocklog.service
    run systemctl disable --now wg-captive-agent.service
    run systemctl disable --now wg-captive-admin.service
    run systemctl disable --now wg-captive-redirect.service
    run systemctl disable --now wg-captive-relay-restore.service
    run systemctl stop wg-captive-openvpn.service
    run systemctl stop wg-captive-amneziawg.service
    run systemctl stop wg-captive-xray.service
    run systemctl stop wg-captive-reality.service
  fi
}

remove_files() {
  log "Removing installed files and config"
  rm -f /etc/systemd/system/wg-captive-agent.service
  rm -f /etc/systemd/system/wg-captive-admin.service
  rm -f /etc/systemd/system/wg-captive-redirect.service
  rm -f /etc/systemd/system/wg-captive-relay-restore.service
  rm -f /etc/systemd/system/wg-captive-openvpn.service
  rm -f /etc/systemd/system/wg-captive-amneziawg.service
  rm -f /etc/systemd/system/wg-captive-watchdog.service
  rm -f /etc/systemd/system/wg-captive-watchdog.timer
  rm -f /etc/systemd/system/wg-captive-xray.service
  rm -f /etc/systemd/system/wg-captive-reality.service
  rm -f /usr/local/sbin/wg-captive-reality
  rm -f /etc/wg-captive-relay-reality.json
  rm -f "$AGENT_BIN"
  rm -f /usr/local/sbin/wg-captive-redirect
  rm -f /usr/local/sbin/wg-captive-openvpn
  rm -f /usr/local/sbin/wg-captive-amneziawg
  rm -f /usr/local/sbin/wg-captive-watchdog
  rm -f /usr/local/sbin/wg-captive-blocklog
  rm -f /etc/systemd/system/wg-captive-blocklog.service
  rm -f /run/wg-captive-agent/blocked-log.enabled
  rm -f /usr/local/bin/wg-captive-install-amneziawg
  rm -f /usr/local/bin/wg-captive-install-xray
  rm -f /usr/local/sbin/wg-captive-xray
  rm -f /usr/local/bin/wg-captive-xray-install
  rm -f /usr/local/bin/wg-captive-agent
  rm -f /usr/local/bin/wg-captive-admin
  rm -f /usr/local/bin/wg-captive-update
  rm -f /usr/local/bin/captive_update
  rm -f /usr/local/bin/wg-captive-ssl-cloudflare
  rm -f /usr/local/bin/captive_ssl_cloudflare
  rm -f /usr/local/bin/wg-captive-ssl-caddy
  rm -f /usr/local/bin/captive_ssl_caddy
  rm -f /usr/local/bin/wg-captive-ssl-remove
  rm -f /usr/local/bin/captive_ssl_remove
  rm -rf "$APP_LIB_DIR"
  rm -rf /opt/wg-captive-agent

  rm -f "$CONFIG_FILE"
  rm -f "$EXPIRED_FILE"
  rm -f "$STATE_DB"
  rm -rf /var/lib/wg-captive-agent
  rm -f "$RELAY_EXIT_CONF"
  rm -f "${RELAY_OPENVPN_CONF:-/etc/wg-captive-relay-exit.ovpn}"
  rm -f "${RELAY_AMNEZIAWG_CONF:-/etc/wg-captive-relay-awg.conf}"
  rm -f "${RELAY_XRAY_CONF:-/etc/wg-captive-relay-exit.json}"
  rm -f "$RELAY_ROUTE_FLAG"
  rm -f "${RELAY_TUNNEL_FLAG:-/etc/wg-captive-relay-tunnel.state}"
  rm -f /etc/sysctl.d/99-wg-captive-relay.conf
  rm -f "$SSL_CONFIG_FILE"
  rm -f "$SSL_CF_CREDENTIALS_FILE"
  rm -f "$SSL_RENEW_HOOK"
  rm -f "/etc/nginx/sites-enabled/${SSL_NGINX_SITE}"
  rm -f "/etc/nginx/sites-available/${SSL_NGINX_SITE}"

  if [[ "${KEEP_BACKUPS:-0}" != "1" ]]; then
    rm -rf "$BACKUP_DIR"
  else
    log "Keeping backup directory because KEEP_BACKUPS=1: $BACKUP_DIR"
  fi
}

reload_systemd() {
  if command -v systemctl >/dev/null 2>&1; then
    run systemctl daemon-reload
    run systemctl reset-failed
  fi
}

verify_cleanup() {
  log "Verification"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl list-unit-files 'wg-captive-*' --no-legend 2>/dev/null || true
  fi
  printf 'agent binary: '; [[ -e "$AGENT_BIN" ]] && echo "still exists: $AGENT_BIN" || echo "removed"
  printf 'config file: '; [[ -e "$CONFIG_FILE" ]] && echo "still exists: $CONFIG_FILE" || echo "removed"
}

main() {
  require_root
  load_config
  if [[ -f /etc/wg-captive-caddy.json && -x /usr/local/bin/wg-captive-ssl-remove ]]; then
    /usr/local/bin/wg-captive-ssl-remove
  fi
  stop_services

  if [[ -x "$AGENT_BIN" ]]; then
    log "Running built-in cleanup"
    run "$AGENT_BIN" cleanup
  fi

  remove_relay_rules
  remove_captive_rules
  remove_files
  reload_systemd
  verify_cleanup
  log "Uninstall complete. System packages such as nodejs, iptables, ipset, curl and docker were not removed."
}

main "$@"
