#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
source "$root/scripts/bundle.env"
case "$(docker info -f '{{.Architecture}}')" in
  x86_64|amd64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) echo 'Unsupported architecture' >&2; exit 1 ;;
esac
if [[ -f "$root/.bundle/architecture" ]]; then
  [[ $(cat "$root/.bundle/architecture") == "$arch" ]] || { echo 'Bundle architecture does not match this server' >&2; exit 1; }
fi
ready=1
[[ $(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$WG_LOCAL_IMAGE" 2>/dev/null || true) == "$WG_SOURCE_COMMIT" ]] || ready=0
for image in "$WG_LOCAL_IMAGE" "$CADDY_IMAGE"; do
  [[ $(docker image inspect -f '{{.Architecture}}' "$image" 2>/dev/null || true) == "$arch" ]] || ready=0
done
if [[ $ready == 1 ]]; then echo 'Bundled WG/Caddy images already loaded'; exit 0; fi
if [[ -f "$root/.bundle/images.tar.gz" ]]; then
  [[ $(cat "$root/.bundle/architecture") == "$arch" ]] || { echo 'Bundle architecture does not match this server' >&2; exit 1; }
  (cd "$root/.bundle" && sha256sum -c images.tar.gz.sha256)
  docker load -i "$root/.bundle/images.tar.gz"
else
  # Source checkouts are a development path; official releases already contain images.
  printf '%s  %s\n' "$WG_SOURCE_ARCHIVE_SHA256" "$root/vendor/wg-easy-v14-source.tar.gz" | sha256sum -c -
  build="$(mktemp -d)"
  trap 'rm -rf "$build"' EXIT
  tar -xzf "$root/vendor/wg-easy-v14-source.tar.gz" -C "$build"
  docker build --label "org.opencontainers.image.revision=$WG_SOURCE_COMMIT" --label 'org.opencontainers.image.licenses=CC-BY-NC-SA-4.0' -t "$WG_LOCAL_IMAGE" "$build"
  docker pull "$CADDY_IMAGE"
fi
[[ $(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$WG_LOCAL_IMAGE") == "$WG_SOURCE_COMMIT" ]] || { echo 'Wrong bundled WG revision' >&2; exit 1; }
for image in "$WG_LOCAL_IMAGE" "$CADDY_IMAGE"; do
  [[ $(docker image inspect -f '{{.Architecture}}' "$image") == "$arch" ]] || { echo 'Image architecture mismatch' >&2; exit 1; }
done
