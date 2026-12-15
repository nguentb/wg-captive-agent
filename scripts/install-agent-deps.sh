#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root' >&2; exit 1; }
command -v apt-get >/dev/null || { echo 'Ubuntu/Debian apt-get is required' >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
missing=()
for package in ca-certificates curl gnupg tar unzip iptables ipset util-linux wireguard-tools; do
  [[ $(dpkg-query -W -f='${Status}' "$package" 2>/dev/null || true) == 'install ok installed' ]] || missing+=("$package")
done
if (( ${#missing[@]} )); then
  apt-get update
  apt-get -o DPkg::Lock::Timeout=300 install -y "${missing[@]}"
fi
major="$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
if [[ ! $major =~ ^[0-9]+$ ]] || (( major < 24 )); then
  install -d -m 0755 /etc/apt/keyrings
  key="$(mktemp)"
  trap 'rm -f "$key"' EXIT
  curl -fsSL --retry 2 https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o "$key"
  gpg --batch --yes --dearmor -o /etc/apt/keyrings/nodesource.gpg "$key"
  chmod 0644 /etc/apt/keyrings/nodesource.gpg
  printf '%s\n' 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main' > /etc/apt/sources.list.d/nodesource.list
  apt-get update
  apt-get -o DPkg::Lock::Timeout=300 install -y nodejs
fi
node -e 'if(Number(process.versions.node.split(".")[0])<24 || !require("node:net").getDefaultAutoSelectFamily())process.exit(1)'
