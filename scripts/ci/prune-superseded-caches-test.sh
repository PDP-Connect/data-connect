#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail
prune="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/prune-superseded-caches.sh"
dir="$(mktemp -d)"
trap 'find "$dir" -type f -delete; rmdir "$dir"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

lock_old=1111111111111111111111111111111111111111111111111111111111111111
lock_new=2222222222222222222222222222222222222222222222222222222222222222
src_a=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
src_b=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
src_c=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
next=next-build-cache-v1-Linux-node24.22.1-workers1-ask-e2e-empty
cat >"$dir/caches.json" <<JSON
{"total_count": 11, "actions_caches": [
  {"key": "$next-$lock_new-$src_a", "ref": "refs/heads/integration", "created_at": "2026-12-08T10:00:00Z"},
  {"key": "$next-$lock_new-$src_c", "ref": "refs/heads/integration", "created_at": "2026-12-08T12:00:00Z"},
  {"key": "$next-$lock_new-$src_b", "ref": "refs/heads/integration", "created_at": "2026-12-08T11:00:00Z"},
  {"key": "$next-$lock_old-$src_a", "ref": "refs/heads/integration", "created_at": "2026-12-07T09:00:00Z"},
  {"key": "node-cache-Linux-x64-npm-$lock_old", "ref": "refs/heads/integration", "created_at": "2026-12-08T09:00:00Z"},
  {"key": "node-cache-Linux-x64-npm-$lock_new", "ref": "refs/heads/integration", "created_at": "2026-12-08T13:00:00Z"},
  {"key": "node-cache-Windows-x64-npm-$lock_old", "ref": "refs/heads/integration", "created_at": "2026-12-08T09:00:00Z"},
  {"key": "node-modules-v6-Linux-ubuntu24.04-node24.22.1-$lock_new", "ref": "refs/heads/integration", "created_at": "2026-12-08T13:00:00Z"},
  {"key": "node-cache-Linux-x64-npm-$lock_new", "ref": "refs/pull/1300/merge", "created_at": "2026-12-08T14:00:00Z"},
  {"key": "node-cache-Linux-x64-npm-$lock_old", "ref": "refs/pull/1299/merge", "created_at": "2026-12-08T08:00:00Z"},
  {"key": "v0-rust-x86_64-pc-windows-msvc-build-Windows_NT-x64-fc5be98c-dfe2f767", "ref": "refs/heads/integration", "created_at": "2026-12-01T00:00:00Z"}
]}
JSON

bash "$prune" "$dir/caches.json" | sort >"$dir/out"
cat >"$dir/want" <<EOF
$next-$lock_new-$src_a
$next-$lock_new-$src_b
$next-$lock_old-$src_a
node-cache-Linux-x64-npm-$lock_old
EOF
sort -o "$dir/want" "$dir/want"
diff -u "$dir/want" "$dir/out" || fail 'keeps only the newest entry of each family on integration'

# A bare array (merged pages) is read the same way.
jq '.actions_caches' "$dir/caches.json" >"$dir/array.json"
bash "$prune" "$dir/array.json" | sort | diff -u "$dir/want" - || fail 'merged pages'

# A family with one entry, other refs and Rust caches are never printed.
grep -q 'Windows-x64-npm' "$dir/out" && fail 'single-entry family'
grep -q 'v0-rust' "$dir/out" && fail 'rust cache'
echo 'prune-superseded-caches: ok'
