#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
source "$repo/scripts/install-menu.sh"
root="$work/source"
mkdir -p "$root/scripts"
node() { [[ $1 == */enable-relay-awg.js ]] || return 99; touch "$MENU_TEST_LOG.enabled"; }
export MENU_TEST_LOG="$work/actions" CONFIG_FILE="$work/agent.env" AGENT_BIN="$work/agent"
printf '#!/usr/bin/env bash\nexit 0\n' > "$AGENT_BIN"
chmod +x "$AGENT_BIN"
touch "$CONFIG_FILE"
cat > "$root/scripts/install-relay-stack.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ $WG_CAPTIVE_AWG_MODE == skip ]]
printf 'full\n' >> "$MENU_TEST_LOG"
SH
cat > "$root/scripts/install-amneziawg.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ ${MENU_TEST_AWG_FAIL:-0} == 0 ]] || exit 7
printf 'awg %s\n' "$*" >> "$MENU_TEST_LOG"
SH
cat > "$root/scripts/install-existing-wg.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ $WG_CAPTIVE_AWG_MODE == skip ]]
printf 'existing\n' >> "$MENU_TEST_LOG"
SH
cat > "$root/scripts/wg-captive-update" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ $WG_CAPTIVE_AWG_MODE == skip && -d $WG_CAPTIVE_SOURCE_DIR ]]
printf 'update\n' >> "$MENU_TEST_LOG"
SH
cat > "$root/scripts/install-remote.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ ${MENU_TEST_SCRIPT_FAIL:-0} == 0 ]] || exit 23
printf 'script %s\n' "$WG_CAPTIVE_RELEASE" >> "$MENU_TEST_LOG"
SH
run_action 0
[[ ! -e $MENU_TEST_LOG ]]
WG_CAPTIVE_AWG_MODE=kernel run_action 1
[[ $(cat "$MENU_TEST_LOG") == full ]]
run_action 2
[[ $(tail -n1 "$MENU_TEST_LOG") == existing ]]
run_action 3
[[ $(tail -n1 "$MENU_TEST_LOG") == 'awg --kernel' ]]
WG_CAPTIVE_AWG_MODE=go run_action 3
[[ $(tail -n1 "$MENU_TEST_LOG") == 'awg --go' ]]
[[ -f $MENU_TEST_LOG.enabled ]]
rm "$MENU_TEST_LOG.enabled"
if MENU_TEST_AWG_FAIL=1 run_action 3; then echo 'AWG install failure ignored' >&2; exit 1; fi
[[ ! -e $MENU_TEST_LOG.enabled ]]
run_action 4
[[ $(tail -n1 "$MENU_TEST_LOG") == update ]]
run_action 5
[[ $(tail -n1 "$MENU_TEST_LOG") == 'script latest' ]]
WG_CAPTIVE_RELEASE=test-release run_action update-script
[[ $(tail -n1 "$MENU_TEST_LOG") == 'script test-release' ]]
if MENU_TEST_SCRIPT_FAIL=1 run_action 5; then echo 'Script download failure ignored' >&2; exit 1; fi
before=$(wc -l < "$MENU_TEST_LOG")
if run_action 99; then echo 'Invalid choice accepted' >&2; exit 1; fi
if WG_CAPTIVE_AWG_MODE=skip run_action 3; then echo 'Invalid AWG mode accepted' >&2; exit 1; fi
rm "$AGENT_BIN"
if run_action 3; then echo 'AWG accepted without relay agent' >&2; exit 1; fi
rm "$CONFIG_FILE"
if run_action 4; then echo 'Update accepted on a fresh server' >&2; exit 1; fi
[[ $(wc -l < "$MENU_TEST_LOG") == "$before" ]]
run_action 5
[[ $(tail -n1 "$MENU_TEST_LOG") == 'script latest' ]]
grep -q '/dev/tty' "$repo/scripts/install-menu.sh"
! grep -q 'node\|systemctl\|install-amneziawg' "$repo/scripts/install-remote.sh"
echo 'Installer menu: isolated actions, no AWG in full/update, exit and prerequisites passed'
