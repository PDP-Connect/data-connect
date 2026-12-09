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
  # Console cache, current lockfile: the most recently used (2) and the newest saved (4, which
  # a restore by prefix picks) stay; others go after an hour unused (3 was read at 18:30).
  entry 1 "$next-$new-$a" $int v1 2026-12-08T10:00:00Z 2026-12-08T10:00:00Z
  entry 2 "$next-$new-$d" $int v1 2026-12-08T17:00:00Z 2026-12-08T19:00:00.123Z
  entry 3 "$next-$new-$b" $int v1 2026-12-08T11:00:00Z 2026-12-08T18:30:00Z
  entry 4 "$next-$new-$c" $int v1 2026-12-08T18:00:00Z 2026-12-08T18:00:00Z
  # Console cache, older lockfile: its own family, a single entry, kept.
  entry 5 "$next-$old-$a" $int v1 2026-12-07T09:00:00Z 2026-12-07T09:00:00Z
  # npm downloads: the older lockfile, idle for 11 hours, stays until 24 hours unused.
  entry 6 "node-cache-Linux-x64-npm-$old" $int v1 2026-12-08T09:00:00Z 2026-12-08T09:00:00Z
  entry 7 "node-cache-Linux-x64-npm-$new" $int v1 2026-12-08T13:00:00Z 2026-12-08T13:00:00Z
  # Older lockfile saved late by a slow run (newer by save time): both stay. The current
  # lockfile's entry 8 was read an hour ago, so it is the most recently used.
  entry 8 "node-modules-v6-Linux-ubuntu24.04-node24.22.1-$new" $int v1 2026-12-08T12:00:00Z 2026-12-08T19:00:00Z
  entry 9 "node-modules-v6-Linux-ubuntu24.04-node24.22.1-$old" $int v1 2026-12-08T12:30:00Z 2026-12-08T12:30:00Z
  # pnpm store downloads follow the same rule as the npm downloads they replace.
  entry 18 "pnpm-store-v1-Linux-x64-$old" $int v1 2026-12-08T09:00:00Z 2026-12-08T09:00:00Z
  entry 19 "pnpm-store-v1-Linux-x64-$new" $int v1 2026-12-08T13:00:00Z 2026-12-08T13:00:00Z
  # Same key, two versions (different cached paths): separate groups, both kept.
  entry 10 "node-cache-Windows-x64-npm-$new" $int vDevDrive 2026-12-08T09:00:00Z 2026-12-08T09:00:00Z
  entry 11 "node-cache-Windows-x64-npm-$new" $int vDefault 2026-12-08T10:00:00Z 2026-12-08T10:00:00Z
  # Pull request entries integration does not hold: kept. Entry 14 is a copy of integration's
  # entry 1 (same key and version): printed, since a pull request restores integration's.
  # Entry 17 has entry 7's key but another version (other cached paths): kept.
  entry 12 "node-cache-macOS-arm64-npm-$old" refs/pull/1299/merge v1 2026-12-08T01:00:00Z 2026-12-08T01:00:00Z
  entry 13 "node-cache-macOS-arm64-npm-$new" refs/pull/1300/merge v1 2026-12-08T02:00:00Z 2026-12-08T02:00:00Z
  entry 14 "$next-$new-$a" refs/pull/1301/merge v1 2026-12-08T01:00:00Z 2026-12-08T01:00:00Z
  entry 17 "node-cache-Linux-x64-npm-$new" refs/pull/1302/merge v2 2026-12-08T19:00:00Z 2026-12-08T19:00:00Z
  # Rust cache: not a pruned family.
  entry 15 "v0-rust-x86_64-pc-windows-msvc-build-Windows_NT-x64-fc5be98c-dfe2f767" $int v1 2026-12-01T00:00:00Z 2026-12-01T00:00:00Z
  entry 16 "v0-rust-x86_64-pc-windows-msvc-build-Windows_NT-x64-fc5be98c-0123abcd" $int v1 2026-12-02T00:00:00Z 2026-12-02T00:00:00Z
  echo '{"id":0,"key":"end","ref":"none","version":"","created_at":"2026-12-08T00:00:00Z"}]}'
} >"$dir/caches.json"

ids() { bash "$prune" "$1" "$2" | cut -f1 | sort -n | tr '\n' ' '; }
[ "$(ids "$dir/caches.json" "$now")" = "1 3 14 " ] || fail "now: expected 1 3 14, got: $(ids "$dir/caches.json" "$now")"

# Output is ID<TAB>KEY so the workflow deletes one version, not every version of a key.
bash "$prune" "$dir/caches.json" "$now" | grep -qP "^1\t$next-$new-$a$" || fail 'id and key'

# A bare array (merged pages) is read the same way.
jq '.actions_caches' "$dir/caches.json" >"$dir/array.json"
[ "$(ids "$dir/array.json" "$now")" = "1 3 14 " ] || fail 'merged pages'

# A console entry used less than an hour ago stays: at 18:45, entry 3 (read 18:30) may still
# be in use by a build that restored it.
[ "$(ids "$dir/caches.json" 2026-12-08T18:45:00Z)" = "1 14 " ] || fail "hour window: $(ids "$dir/caches.json" 2026-12-08T18:45:00Z)"

# A day later the previous lockfile's package downloads (6, 18) go. Entry 9 is the newest saved and
# entry 8 the most recently used of their group, so both stay.
[ "$(ids "$dir/caches.json" 2026-12-09T23:00:00Z)" = "1 3 6 14 18 " ] || fail "a day later: $(ids "$dir/caches.json" 2026-12-09T23:00:00Z)"
echo 'prune-superseded-caches: ok'
