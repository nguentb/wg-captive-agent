#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
source "$root/scripts/bundle.env"
arch="${1:?Usage: package-relay.sh amd64|arm64 [--working-tree]}"
[[ $arch == amd64 || $arch == arm64 ]] || exit 1
[[ $# == 1 || ( $# == 2 && $2 == --working-tree ) ]] || exit 1
for image in "$WG_LOCAL_IMAGE" "$CADDY_IMAGE"; do
  [[ $(docker image inspect -f '{{.Architecture}}' "$image") == "$arch" ]] || { echo 'Build/load the target images first' >&2; exit 1; }
done
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/relay/.bundle" "$root/dist"
source "$root/scripts/xray-core.env"
bash "$root/scripts/fetch-xray-core.sh" "$arch" "$root/.bundle/xray"
revision="$(git -C "$root" rev-parse HEAD)"
if [[ ${2:-} == --working-tree ]]; then
  # Explicit local preview only; ignored secrets/build output are never included.
  git -C "$root" ls-files -co --exclude-standard -z > "$work/files"
  tar -C "$root" --null -T "$work/files" -cf - | tar -x -C "$work/relay"
  revision="$revision-working-tree"
else
  git -C "$root" diff --quiet && git -C "$root" diff --cached --quiet || { echo 'Commit changes or use --working-tree for a local preview package' >&2; exit 1; }
  git -C "$root" archive HEAD | tar -x -C "$work/relay"
fi
[[ -f "$work/relay/scripts/install-menu.sh" && -f "$work/relay/vendor/wg-easy-v14-source.tar.gz" ]] || { echo 'Commit the installer/vendor files before packaging' >&2; exit 1; }
mkdir -p "$work/relay/.bundle/xray"
case "$arch" in amd64) xray_asset=$XRAY_AMD64_ASSET ;; arm64) xray_asset=$XRAY_ARM64_ASSET ;; esac
cp "$root/.bundle/xray/$xray_asset" "$work/relay/.bundle/xray/"
docker save "$WG_LOCAL_IMAGE" "$CADDY_IMAGE" | gzip -1 > "$work/relay/.bundle/images.tar.gz"
(cd "$work/relay/.bundle" && sha256sum images.tar.gz > images.tar.gz.sha256)
printf '%s\n' "$arch" > "$work/relay/.bundle/architecture"
printf '%s\n' "$revision" > "$work/relay/.bundle/revision"
asset="relay-bundle-linux-$arch.tar.gz"
tar -czf "$root/dist/$asset" -C "$work" relay
(cd "$root/dist" && sha256sum "$asset" > "$asset.sha256")
echo "Created dist/$asset (source, webfake, WG/Caddy images and Xray Core)."
