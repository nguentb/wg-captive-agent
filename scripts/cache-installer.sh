#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run with sudo' >&2; exit 1; }
root="$(cd "$(dirname "$0")/.." && pwd -P)"
cache="${WG_CAPTIVE_INSTALLER_DIR:-/opt/wg-captive-installer}"
cache="${cache%/}"
launcher="${WG_CAPTIVE_LAUNCHER:-/usr/local/bin/wgcaptive}"
die() { echo "[wgcaptive] $*" >&2; exit 1; }
[[ $cache == /* && $cache != / && ! -L $cache ]] || die 'Invalid installer cache directory'
[[ $launcher == /* && ! -L $launcher ]] || die 'Invalid launcher path'
if [[ -d $cache ]]; then cache="$(cd "$cache" && pwd -P)"; fi
if [[ -e $launcher ]] && ! grep -qx '# Managed wg-captive installer launcher' "$launcher"; then
  die 'wgcaptive already exists and is not managed by this installer'
fi
if [[ $root == "$cache/versions/"* && -f $root/.wgcaptive-version ]]; then
  printf '%s\n' "$root"
  exit 0
fi
if [[ -d $cache && ! -f $cache/.managed ]]; then
  [[ -z $(find "$cache" -mindepth 1 -maxdepth 1 -print -quit) ]] || die 'Installer cache directory contains unmanaged files'
fi
install -d -m 0700 "$cache" "$cache/versions"
cache="$(cd "$cache" && pwd -P)"
exec 8>"$cache/update.lock"
flock -n 8 || die 'Another installer update is running; retry later'
touch "$cache/.managed"
version="$(mktemp -d "$cache/versions/install.XXXXXX")"
link="$version.link"
staged_launcher=
published=0
cleanup() {
  rm -f "$link"
  [[ -z $staged_launcher ]] || rm -f "$staged_launcher"
  if [[ $published == 0 ]]; then rm -rf "$version"; fi
}
trap cleanup EXIT
# Copy only installer sources/assets, never checkout secrets, .git or dist.
for item in install.sh uninstall.sh bin web scripts systemd examples vendor webfake docs README.md .bundle; do
  [[ ! -e $root/$item ]] || cp -a "$root/$item" "$version/"
done
[[ -f $version/scripts/install-menu.sh ]] || die 'Installer menu is missing'
bash -n "$version/scripts/install-menu.sh"
touch "$version/.wgcaptive-version"
install -d -m 0755 "$(dirname "$launcher")"
staged_launcher="$(mktemp "${launcher}.new.XXXXXX")"
{
  printf '#!/usr/bin/env bash\n# Managed wg-captive installer launcher\nset -euo pipefail\n'
  printf '[[ $EUID == 0 ]] || { echo "Use sudo wgcaptive" >&2; exit 1; }\n'
  printf 'exec bash %q "$@"\n' "$cache/current/scripts/install-menu.sh"
} > "$staged_launcher"
chmod 0755 "$staged_launcher"
ln -s "$version" "$link"
mv -Tf "$link" "$cache/current"
published=1
mv -f "$staged_launcher" "$launcher"
staged_launcher=
echo '[wgcaptive] Menu saved. Reopen with: sudo wgcaptive' >&2
printf '%s\n' "$version"
