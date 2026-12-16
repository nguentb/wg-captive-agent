#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/scripts" "$work/.bundle"
cp "$repo/scripts/bundle.env" "$repo/scripts/prepare-relay-images.sh" "$work/scripts/"
printf 'amd64\n' > "$work/.bundle/architecture"
echo archive > "$work/.bundle/images.tar.gz"
(cd "$work/.bundle" && sha256sum images.tar.gz > images.tar.gz.sha256)
export RELAY_IMAGES_TEST_LOG="$work/actions"
docker() {
  if [[ $1 == info ]]; then echo amd64
  elif [[ $1 == load ]]; then echo load >> "$RELAY_IMAGES_TEST_LOG"; touch "$RELAY_IMAGES_TEST_LOG.loaded"
  elif [[ $1 == image && $2 == inspect ]]; then
    [[ -f $RELAY_IMAGES_TEST_LOG.loaded ]] || return 1
    if [[ $4 == *Architecture* ]]; then echo amd64; else echo "$WG_SOURCE_COMMIT"; fi
  else echo "Unexpected network/build operation: $*" >&2; return 99; fi
}
export -f docker
bash "$work/scripts/prepare-relay-images.sh"
[[ $(cat "$RELAY_IMAGES_TEST_LOG") == load ]]
bash "$work/scripts/prepare-relay-images.sh"
[[ $(cat "$RELAY_IMAGES_TEST_LOG") == load ]]
echo arm64 > "$work/.bundle/architecture"
if bash "$work/scripts/prepare-relay-images.sh"; then echo 'Wrong architecture accepted' >&2; exit 1; fi
echo amd64 > "$work/.bundle/architecture"
rm "$RELAY_IMAGES_TEST_LOG.loaded"
echo tampered >> "$work/.bundle/images.tar.gz"
if bash "$work/scripts/prepare-relay-images.sh"; then echo 'Bad checksum accepted' >&2; exit 1; fi
[[ $(cat "$RELAY_IMAGES_TEST_LOG") == load ]]
docker() {
  if [[ $1 == info ]]; then echo amd64
  elif [[ $1 == image && $2 == inspect && $5 == caddy:* ]]; then echo amd64
  else echo "Caddy-only mode accessed WG: $*" >&2; return 99; fi
}
export -f docker
bash "$work/scripts/prepare-relay-images.sh" --caddy-only
[[ $(cat "$RELAY_IMAGES_TEST_LOG") == load ]]

echo 'Relay images: offline load, reuse, architecture and integrity passed'
