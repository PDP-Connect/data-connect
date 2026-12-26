#!/usr/bin/env bash
# Starts the app on a Mac that has no Chrome, adds a data source that signs in through a browser,
# and records which browser program the app opens.
set -uo pipefail
out="$PWD/evidence"; here="$PWD/.github/mac-check"; mkdir -p "$out"; n=0; last=
step() { echo "=== $(date +%T) $*"; }
shot() { n=$((n + 1)); last="$out/$(printf %02d $n)-$1"; screencapture -x "$last.png"; /tmp/see "$last.png" > "$last.txt" 2>/dev/null; step "$1"; cut -f1,2 "$last.txt" | head -${2:-45}; }
click() { local at; at="$(grep -iF -- "$1" "$last.txt" | cut -f1 | { [ "${2:-first}" = last ] && tail -1 || head -1; })"; echo ">>> click '$1' at '$at'"; [ -n "$at" ] && cliclick "m:$at" w:200 "c:$at"; }
browsers() { ps -axo pid,ppid,command | grep -E "remote-debugging|Chrome for Testing|Chromium" | grep -v grep | grep -v -- "--type=" | cut -c1-420; }
source_name="${SOURCE_NAME:-ChatGPT}"
for b in "Google Chrome" "Google Chrome for Testing" Chromium "Microsoft Edge" "Brave Browser"; do [ -e "/Applications/$b.app" ] && sudo rm -rf "/Applications/$b.app" && echo "removed $b"; done
ls /Applications | tee "$out/applications.txt"; ls -d "$HOME/.dataconnect" 2>&1
swiftc -O "$here/see.swift" -o /tmp/see &
brew install cliclick 2>&1 | tail -1 &
if [ -f DataConnect.app.zip ]; then ditto -x -k DataConnect.app.zip /Applications; echo "app: built from the pull request"
else gh release download v0.15.0 --repo "$GITHUB_REPOSITORY" --pattern "DataConnect_0.15.0_aarch64_signed.dmg" --dir /tmp/dc
  hdiutil attach /tmp/dc/*.dmg -nobrowse -readonly -mountpoint /tmp/dcmnt >/dev/null; ditto /tmp/dcmnt/DataConnect.app /Applications/DataConnect.app; hdiutil detach /tmp/dcmnt >/dev/null; echo "app: public 0.15.0"; fi
wait
codesign --verify --deep /Applications/DataConnect.app 2>&1 | tail -2
find /Applications/DataConnect.app -maxdepth 7 -name "chromium-*" | tee "$out/bundled.txt"
(open -a /Applications/DataConnect.app &)
port_file="$HOME/Library/Application Support/dev.dataconnect/unified/console-port.json"
for _ in $(seq 60); do [ -f "$port_file" ] && break; sleep 2; done; sleep 12
shot dataconnect
click "Data sources" || click Sources; sleep 6; shot sources
click "Add a data source" || click "Add data source" || click Add; sleep 8; shot add-list
click "$source_name"; sleep 8; shot source
click "Add $source_name" last; sleep 45; shot source-ready
click "Connect $source_name" last || click Connect last; sleep 20; shot opening; browsers
sleep 40; shot opened; step "browser programs"; browsers | tee "$out/browser-process.txt"
click "Open" last; sleep 15; shot browser-in-front; browsers | tee -a "$out/browser-process.txt"
ls -laR "$HOME/.dataconnect" 2>/dev/null | head -20
cp -R "$HOME/Library/Logs/dev.dataconnect" "$out/logs" 2>/dev/null; true
