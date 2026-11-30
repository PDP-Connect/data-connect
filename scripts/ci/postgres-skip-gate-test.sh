#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Scenario test for postgres-skip-gate.sh. Run: bash scripts/ci/postgres-skip-gate-test.sh
set -euo pipefail
gate="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/postgres-skip-gate.sh"
dir="$(mktemp -d)"
trap 'rmdir_all() { for f in "$dir"/*; do unlink "$f"; done; rmdir "$dir"; }; rmdir_all' EXIT

ev() { printf 'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:pass","details":{"type":"test","name":"t"%s}}\n' "$1"; }
complete() { printf '%s\n' PDPP_TEST_ACCOUNTING_COMPLETE; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# 1. Clean run with an unrelated skip: exit 0, reason and counts reported.
{ ev ''; ev ''; ev ',"skip":"requires the owner module"'; ev ',"skip":true'; echo 'noise line'; complete; } >"$dir/ok.log"
out="$("$gate" "$dir/ok.log")" || fail "clean run exited non-zero"
grep -q '4 tests, 2 ran, 2 skipped' <<<"$out" || fail "totals missing: $out"
grep -q '| 1 | requires the owner module |' <<<"$out" || fail "reason missing: $out"

# 2. A skip naming the PostgreSQL address: exit 1, still reports the table.
{ ev ''; ev ',"skip":"PDPP_TEST_POSTGRES_URL unset"'; complete; } >"$dir/unset.log"
if out="$("$gate" "$dir/unset.log")"; then fail "address skip exited 0"; fi
grep -q 'PostgreSQL address was missing or rejected' <<<"$out" || fail "no verdict: $out"

# 3. A prefixed line (runner timestamp) is still read.
{ printf '2026-11-30T00:00:00Z '; ev ',"skip":"PDPP_TEST_POSTGRES_URL is not set"'; complete; } >"$dir/prefix.log"
if "$gate" "$dir/prefix.log" >/dev/null; then fail "prefixed address skip exited 0"; fi

# 4. No events at all, or no log: exit 1 (a run that reported nothing proved nothing).
echo 'nothing here' >"$dir/empty.log"
if "$gate" "$dir/empty.log" 2>/dev/null; then fail "empty log exited 0"; fi
if "$gate" "$dir/missing.log" 2>/dev/null; then fail "missing log exited 0"; fi

# 5. A prefix with a completed individual test is not a completed run.
{ ev ''; } >"$dir/truncated.log"
if out="$("$gate" "$dir/truncated.log")"; then fail "truncated prefix exited 0"; fi
grep -q 'run-complete marker is missing' <<<"$out" || fail "no incomplete-log verdict: $out"

echo "postgres-skip-gate-test: ok"
