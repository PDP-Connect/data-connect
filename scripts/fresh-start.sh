#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
# fresh-start.sh — Reset DataConnect to a clean first-run state.
# Usage: ./scripts/fresh-start.sh          (reset data only)
#        ./scripts/fresh-start.sh --uninstall  (remove app + all data)
#
# Clears all user data, credentials, browser sessions, and personal server
# state so you can test the app as a brand-new user.

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

UNINSTALL=false
if [[ "${1:-}" == "--uninstall" ]]; then
  UNINSTALL=true
  shift
fi

echo ""
if $UNINSTALL; then
  echo -e "${YELLOW}DataConnect Uninstall${NC}"
  echo "This will remove the app and all local data."
else
  echo -e "${YELLOW}DataConnect Fresh Start${NC}"
  echo "This will delete all local user data, credentials, and browser sessions."
fi
echo ""

# Data paths to clear
DIRS=(
  # Personal server (DB, keys, config, data, tunnel, frpc binary)
  "$HOME/data-connect/personal-server"
  # Exported connector data + Tauri app support
  "$HOME/Library/Application Support/dev.dataconnect"
  # App logs
  "$HOME/Library/Logs/dev.dataconnect"
  # WebKit webview storage (localStorage, IndexedDB, cookies)
  "$HOME/Library/WebKit/dev.dataconnect"
  # Tauri cache
  "$HOME/Library/Caches/dev.dataconnect"
)

# Remote access keeps its files in a short folder of its own, outside the data folder (or in a folder
# the owner chose with PDPP_REACHABILITY_HOME), and a start may be moving them at this moment. So the
# shell decides nothing about them: `fresh-start-wipe.mjs` takes the move lock of every home this
# install may use before it looks at or removes anything, and does the whole wipe while holding
# them (reference-implementation/server/reachability/socket-home.ts). The lock files are tiny and
# are never removed: a process that still has one open would keep its lock on a deleted file while a
# new start locked a new one. The preview below only reads.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WIPE="$SCRIPT_DIR/fresh-start-wipe.mjs"
DATA_DIR="$HOME/Library/Application Support/dev.dataconnect/unified"
REMOTE_DIRS=()
REMOTE_NOTES=()
if ! command -v node > /dev/null 2>&1; then
  echo -e "  ${RED}node is needed to reset safely; nothing was stopped or removed.${NC}"
  exit 1
fi
# App paths (only for --uninstall)
APP_PATHS=(
  "/Applications/DataConnect.app"
)
WIPE_PATHS=("${DIRS[@]}")
if $UNINSTALL; then
  WIPE_PATHS+=("${APP_PATHS[@]}")
fi
KEPT_DIRS=()

# The check comes first: if it is blocked (the folder set with PDPP_REACHABILITY_HOME cannot be used), the
# script stops here, before it stops the app or lists any deletion.
check_status=0
plan_output="$(node "$WIPE" list "$DATA_DIR" "${WIPE_PATHS[@]}")" || check_status=$?
while IFS=$'\t' read -r kind value; do
  case "$kind" in
    remove) REMOTE_DIRS+=("$value") ;;
    note) REMOTE_NOTES+=("$value") ;;
    keep) KEPT_DIRS+=("$value") ;;
  esac
done <<< "$plan_output"
if [ "$check_status" -ne 0 ]; then
  for note in ${REMOTE_NOTES[@]+"${REMOTE_NOTES[@]}"}; do
    echo -e "  ${RED}$note${NC}"
  done
  echo -e "  ${RED}Nothing was stopped or removed.${NC}"
  exit 1
fi

# Kill running app (FRESH_START_NO_KILL=1 skips this; the test of this script sets it)
if [ -z "${FRESH_START_NO_KILL:-}" ] && pgrep -x "DataConnect" > /dev/null 2>&1; then
  echo -e "  ${YELLOW}Stopping DataConnect...${NC}"
  killall "DataConnect" 2>/dev/null || true
  sleep 1
fi

# Show what will be deleted
echo "The following paths will be removed:"
echo ""
found_any=false
# A path the folder you chose covers is kept, not removed: it is listed below, not here.
is_kept() {
  local candidate="$1" kept
  for kept in ${KEPT_DIRS[@]+"${KEPT_DIRS[@]}"}; do
    [ "$kept" = "$candidate" ] && return 0
  done
  return 1
}
for path in "${DIRS[@]}" ${REMOTE_DIRS[@]+"${REMOTE_DIRS[@]}"}; do
  if [ -e "$path" ] && ! is_kept "$path"; then
    size=$(du -sh "$path" 2>/dev/null | cut -f1 || echo "?")
    echo -e "  ${RED}✕${NC} $path (${size})"
    found_any=true
  fi
done

if $UNINSTALL; then
  for path in "${APP_PATHS[@]}"; do
    if [ -e "$path" ] && ! is_kept "$path"; then
      size=$(du -sh "$path" 2>/dev/null | cut -f1 || echo "?")
      echo -e "  ${RED}✕${NC} $path (${size})"
      found_any=true
    fi
  done
fi
if [ "${#KEPT_DIRS[@]}" -gt 0 ]; then
  echo ""
  echo "The following paths will be kept, because they are the folder you set with PDPP_REACHABILITY_HOME or lie inside it:"
  for path in "${KEPT_DIRS[@]}"; do
    echo -e "  ${YELLOW}!${NC} $path"
    found_any=true
  done
fi
for note in ${REMOTE_NOTES[@]+"${REMOTE_NOTES[@]}"}; do
  echo -e "  ${YELLOW}!${NC} $note"
done
echo ""

if [ "$found_any" = false ]; then
  echo -e "${GREEN}Already clean — nothing to remove.${NC}"
  exit 0
fi

# Confirm unless --yes flag is passed
if [[ "${1:-}" != "--yes" && "${1:-}" != "-y" ]]; then
  echo -n "Proceed? [y/N] "
  read -r answer
  if [[ ! "$answer" =~ ^[Yy]$ ]]; then
    echo "Aborted."
    exit 0
  fi
fi

echo ""

# The app was stopped before the prompt, which can wait for any length of time. Look again, and do not
# stop it a second time without asking: something started it again, or the stop did not take.
if [ -z "${FRESH_START_NO_KILL:-}" ] && pgrep -x "DataConnect" > /dev/null 2>&1; then
  echo -e "  ${RED}DataConnect is running again. Nothing was removed. Close it, then run the reset again.${NC}"
  exit 1
fi

# One wipe under the move locks, taken first. If another DataConnect process holds one, nothing is
# removed.
status=0
node "$WIPE" wipe "$DATA_DIR" "${WIPE_PATHS[@]}" || status=$?
if [ "$status" -ne 0 ]; then
  if [ "$status" -eq 4 ]; then
    # Folders that could not be checked were left in place and are listed above.
    echo -e "  ${RED}Some folders were left in place (listed above): the folder you chose with PDPP_REACHABILITY_HOME covers them or could not be checked. What was removed is listed above too. The reset is not finished; fix the problem and run it again.${NC}"
  elif [ "$status" -eq 1 ]; then
    # A file-system error after earlier removals: what was removed is listed above.
    echo -e "  ${RED}The reset stopped part-way. What was removed is listed above; fix the problem and run it again.${NC}"
  else
    echo -e "  ${RED}Nothing was removed.${NC}"
  fi
  exit 1
fi

echo ""
if $UNINSTALL; then
  echo -e "${GREEN}Done! DataConnect has been uninstalled.${NC}"
else
  echo -e "${GREEN}Done! DataConnect will start fresh on next launch.${NC}"
fi
