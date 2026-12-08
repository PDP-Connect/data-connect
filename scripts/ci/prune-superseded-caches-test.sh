#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail
prune="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/prune-superseded-caches.sh"
dir="$(mktemp -d)"
trap 'find "$dir" -type f -delete; rmdir "$dir"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

old=1111111111111111111111111111111111111111111111111111111111111111
new=2222222222222222222222222222222222222222222222222222222222222222
a=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
b=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
c=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
d=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
next=next-build-cache-v1-Linux-node24.22.1-workers1-ask-e2e-empty
int=refs/heads/integration
now=2026-12-08T20:00:00Z
entry() { printf '{"id":%s,"key":"%s","ref":"%s","version":"%s","created_at":"%s","last_accessed_at":"%s"},\n' "$@"; }
{
  echo '{"total_count": 0, "actions_caches": ['
  # Console cache, current lockfile: four sources; the two most recently used stay.
  entry 1 "$next-$new-$a" $int v1 2026-12-08T10:00:00Z 2026-12-08T10:00:00Z
  entry 2 "$next-$new-$d" $int v1 2026-12-08T19:00:00Z 2026-12-08T19:00:00.123Z
  entry 3 "$next-$new-$b" $int v1 2026-12-08T11:00:00Z 2026-12-08T11:00:00Z
  entry 4 "$next-$new-$c" $int v1 2026-12-08T18:00:00Z 2026-12-08T18:00:00Z
  # Console cache, older lockfile: its own family, a single entry, kept.
  entry 5 "$next-$old-$a" $int v1 2026-12-07T09:00:00Z 2026-12-07T09:00:00Z
  # npm downloads: the older lockfile, idle for 11 hours, goes; newest stays.
  entry 6 "node-cache-Linux-x64-npm-$old" $int v1 2026-12-08T09:00:00Z 2026-12-08T09:00:00Z
  entry 7 "node-cache-Linux-x64-npm-$new" $int v1 2026-12-08T13:00:00Z 2026-12-08T13:00:00Z
  # Older lockfile saved late by a slow run (newer by save time): the current
  # lockfile's entry was read an hour ago, so it ranks first and stays; the late
  # older entry has been idle for 7.5 hours and goes.
  entry 8 "node-modules-v6-Linux-ubuntu24.04-node24.22.1-$new" $int v1 2026-12-08T12:00:00Z 2026-12-08T19:00:00Z
  entry 9 "node-modules-v6-Linux-ubuntu24.04-node24.22.1-$old" $int v1 2026-12-08T12:30:00Z 2026-12-08T12:30:00Z
  # Same key, two versions (different cached paths): separate groups, both kept.
  entry 10 "node-cache-Windows-x64-npm-$new" $int vDevDrive 2026-12-08T09:00:00Z 2026-12-08T09:00:00Z
  entry 11 "node-cache-Windows-x64-npm-$new" $int vDefault 2026-12-08T10:00:00Z 2026-12-08T10:00:00Z
  # Pull request refs with older entries than integration's: never printed.
  entry 12 "node-cache-macOS-arm64-npm-$old" refs/pull/1299/merge v1 2026-12-08T01:00:00Z 2026-12-08T01:00:00Z
  entry 13 "node-cache-macOS-arm64-npm-$new" refs/pull/1300/merge v1 2026-12-08T02:00:00Z 2026-12-08T02:00:00Z
  entry 14 "$next-$new-$a" refs/pull/1301/merge v1 2026-12-08T01:00:00Z 2026-12-08T01:00:00Z
  # Rust cache: not a pruned family.
  entry 15 "v0-rust-x86_64-pc-windows-msvc-build-Windows_NT-x64-fc5be98c-dfe2f767" $int v1 2026-12-01T00:00:00Z 2026-12-01T00:00:00Z
  entry 16 "v0-rust-x86_64-pc-windows-msvc-build-Windows_NT-x64-fc5be98c-0123abcd" $int v1 2026-12-02T00:00:00Z 2026-12-02T00:00:00Z
  echo '{"id":0,"key":"end","ref":"none","version":"","created_at":"2026-12-08T00:00:00Z"}]}'
} >"$dir/caches.json"

bash "$prune" "$dir/caches.json" "$now" | cut -f1 | sort -n | tr '\n' ' ' >"$dir/out"
[ "$(cat "$dir/out")" = "1 3 6 9 " ] || fail "expected ids 1 3 6 9, got: $(cat "$dir/out")"

# Output is ID<TAB>KEY so the workflow deletes one version, not every version of a key.
bash "$prune" "$dir/caches.json" "$now" | grep -qP "^6\tnode-cache-Linux-x64-npm-$old$" || fail 'id and key'

# A bare array (merged pages) is read the same way.
jq '.actions_caches' "$dir/caches.json" >"$dir/array.json"
[ "$(bash "$prune" "$dir/array.json" "$now" | cut -f1 | sort -n | tr '\n' ' ')" = "1 3 6 9 " ] || fail 'merged pages'

# An hour after the late save, the older entry 9 is still inside the 3-hour window and stays.
soon=2026-12-08T13:30:00Z
[ "$(bash "$prune" "$dir/caches.json" "$soon" | cut -f1 | sort -n | tr '\n' ' ')" = "1 3 6 " ] || fail 'idle window'
# A day later, ranking by save time instead of use would delete the current lockfile's entry 8.
if bash "$prune" "$dir/caches.json" 2026-12-09T23:00:00Z | cut -f1 | grep -qx 8; then fail 'deleted the entry builds read'; fi
echo 'prune-superseded-caches: ok'
