#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

run_action() {
  case "$1" in
    1|install) WG_CAPTIVE_AWG_MODE=skip bash "$root/scripts/install-relay-stack.sh" ;;
    2|existing) WG_CAPTIVE_AWG_MODE=skip bash "$root/scripts/install-existing-wg.sh" ;;
    3|awg)
      [[ -x ${AGENT_BIN:-/usr/local/sbin/wg-captive-agent} ]] || { echo 'Install captive agent on this relay first (option 1 or 2).' >&2; return 1; }
      case "${WG_CAPTIVE_AWG_MODE:-kernel}" in
        kernel|go) bash "$root/scripts/install-amneziawg.sh" "--${WG_CAPTIVE_AWG_MODE:-kernel}" || return $? ;;
        *) echo 'AWG mode must be kernel or go' >&2; return 1 ;;
      esac
      node "$root/scripts/enable-relay-awg.js"
      ;;
    4|update)
      [[ -f ${CONFIG_FILE:-/etc/wg-captive-agent.env} ]] || { echo 'Captive agent is not installed; choose option 1 or 2.' >&2; return 1; }
      WG_CAPTIVE_AWG_MODE=skip WG_CAPTIVE_SOURCE_DIR="$root" bash "$root/scripts/wg-captive-update"
      ;;
    5|update-script)
      # Download/verify the latest installer and open its menu, without installing services.
      WG_CAPTIVE_RELEASE="${WG_CAPTIVE_RELEASE:-latest}" bash "$root/scripts/install-remote.sh"
      ;;
    0|exit) return 0 ;;
    *) echo 'Choose 1, 2, 3, 4, 5 or 0.' >&2; return 2 ;;
  esac
}

main() {
  [[ $EUID == 0 ]] || { echo 'Run with sudo' >&2; return 1; }
  local cached
  cached="$(bash "$root/scripts/cache-installer.sh")" || return 1
  if [[ $cached != "$root" ]]; then exec bash "$cached/scripts/install-menu.sh" "$@"; fi
  if [[ ${1:-} == --action && $# == 2 ]]; then run_action "$2"; return; fi
  if [[ ${1:-} == --help && $# == 1 ]]; then
    echo 'Usage: install-menu.sh [--action install|existing|awg|update|update-script|exit]'; return
  fi
  [[ $# == 0 ]] || { echo 'Usage: install-menu.sh [--action install|existing|awg|update|update-script|exit]' >&2; return 1; }
  # curl | sudo bash consumes stdin: read answers from the terminal instead.
  if [[ -t 0 ]]; then exec 3<&0
  elif { exec 3<>/dev/tty; } 2>/dev/null; then :
  else echo 'No terminal available. Use --action install|existing|awg|update|update-script|exit.' >&2; return 1; fi
  local choice result
  while true; do
    printf '\n===== WG CAPTIVE INSTALLER =====\n1. Cai dat WG + webfake + captive agent (khong AWG)\n2. Cai agent + web tren server da co wg-easy\n3. Cai dat relay AWG\n4. Update captive agent\n5. Update script\n0. Thoat\n'
    printf 'Lua chon [0]: '
    IFS= read -r choice <&3 || return 0
    case "${choice:-0}" in
      0) return 0 ;;
      1|2|3|4|5)
        # A child keeps errexit enabled in installers while the menu survives errors.
        set +e
        bash "$root/scripts/install-menu.sh" --action "$choice" <&3
        result=$?
        set -e
        # Exiting the updated menu must not reveal the obsolete menu again.
        if [[ $choice == 5 && $result == 0 ]]; then return 0; fi
        if (( result == 0 )); then echo 'Hoan tat.'; else printf 'That bai (exit %s). Xem loi o tren.\n' "$result" >&2; fi
        ;;
      *) echo 'Chon 1, 2, 3, 4, 5 hoac 0.' ;;
    esac
  done
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
