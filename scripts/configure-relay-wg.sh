#!/usr/bin/env bash
# Sourced by the full installer, after loading images and before starting services.
source "$root/examples/relay-stack.env"
ask_wg() {
  local key=$1 label=$2 value display
  while true; do
    display=${!key}
    if [[ $key == PASSWORD_HASH ]]; then
      IFS= read -r -s -p "$label [giu hash hien tai]: " value || return 1
      printf '\n'
    else
      IFS= read -r -p "$label [$display]: " value || return 1
    fi
    value=${value:-${!key}}
    if [[ $key == DOMAIN && $value == *example.com ]]; then
      echo 'Nhap domain that da tro DNS ve VPS.'; continue
    fi
    if env "$key=$value" node "$root/scripts/configure-relay-stack.js" validate; then
      printf -v "$key" '%s' "$value"
      export "$key"
      return 0
    fi
    echo 'Gia tri chua hop le. Vui long nhap lai.'
  done
}
export DOMAIN ACME_EMAIL WG_HOST WG_PORT WG_DEFAULT_ADDRESS WG_DEFAULT_DNS PORT LANG PASSWORD_HASH
echo 'Enter de giu gia tri trong ngoac. Kiem tra WG_HOST la IP/domain cua VPS nay.'
ask_wg DOMAIN 'Domain website/SSL'
ask_wg ACME_EMAIL 'Email cap/gia han SSL'
ask_wg WG_HOST 'IP/domain VPN cho client'
ask_wg WG_PORT 'Cong UDP VPN (cung cong trong config client)'
ask_wg WG_DEFAULT_ADDRESS 'Dia chi VPN (dang 10.8.0.x)'
ask_wg WG_DEFAULT_DNS 'DNS cho client (nhieu IP cach bang dau phay)'
ask_wg PORT 'Cong noi bo panel wg-easy'
ask_wg LANG 'Ngon ngu panel'
ask_wg PASSWORD_HASH 'Hash bcrypt cua mat khau panel'
