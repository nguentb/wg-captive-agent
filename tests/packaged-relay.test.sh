#!/usr/bin/env bash
set -euo pipefail
[[ -f /.dockerenv && $EUID == 0 ]] || { echo 'Run only in a disposable root container with Node/Bash' >&2; exit 1; }
asset="${1:?Pass the architecture-specific bundle archive}"
asset="$(cd "$(dirname "$asset")" && pwd)/$(basename "$asset")"
(cd "$(dirname "$asset")" && sha256sum -c "$(basename "$asset").sha256")
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tar -xzf "$asset" -C "$work"
cd "$work/relay/.bundle"
sha256sum -c images.tar.gz.sha256
tar -xOzf images.tar.gz manifest.json > "$work/manifest.json"
node - "$work/manifest.json" <<'JS'
const fs=require('node:fs');
const tags=JSON.parse(fs.readFileSync(process.argv[2])).flatMap(x=>x.RepoTags||[]).map(x=>x.replace(/^docker.io\//,'').replace(/^library\//,''));
if(!tags.includes('local/wg-captive-easy:14-bundle1')||!tags.includes('caddy:2.11.9-alpine'))throw Error('WG/Caddy image missing');
console.log('Bundled images:',tags.join(', '));
JS
cd ..
test -f vendor/wg-easy-v14-source.tar.gz
test -f webfake/index.html
test -f web/caddy-config.js
test ! -f .env
test ! -d .git
bash scripts/install-menu.sh --action exit
bash tests/caddy-ssl.test.sh
source scripts/xray-core.env
case "$(cat .bundle/architecture)" in amd64) xray_asset=$XRAY_AMD64_ASSET; xray_sha=$XRAY_AMD64_SHA256 ;; arm64) xray_asset=$XRAY_ARM64_ASSET; xray_sha=$XRAY_ARM64_SHA256 ;; *) exit 1 ;; esac
printf '%s  %s\n' "$xray_sha" ".bundle/xray/$xray_asset" | sha256sum -c -
mkdir "$work/xray-check"
unzip -q ".bundle/xray/$xray_asset" xray -d "$work/xray-check"
chmod 0755 "$work/xray-check/xray"
node web/xray-preflight.js > "$work/xray-check/compat.json"
"$work/xray-check/xray" run -test -config "$work/xray-check/compat.json"
echo 'Bundled Xray: checksum and managed TUN preflight passed'
echo 'Packaged installer: integrity, both images, source, webfake and exit passed'
