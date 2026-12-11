#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail
gate="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/postgres-skip-gate.sh"
dir="$(mktemp -d)"
trap 'find "$dir" -type f -delete; rmdir "$dir"' EXIT
ev() { printf 'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:pass","details":{"type":"test","name":"Postgres case %s (skipped: PDPP_TEST_POSTGRES_URL unset)"%s}}\n' "$1" "$2"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

for ((i=0; i<20; i++)); do ev "$i" ''; done >"$dir/ok.log"
ev unrelated ',"skip":"requires the owner module"' >>"$dir/ok.log"
printf 'success\n' >"$dir/success"
out="$(bash "$gate" "$dir/ok.log" "$dir/success")" || fail 'clean run'
grep -q '21 tests, 20 ran, 1 skipped; 20 URL-dependent PostgreSQL cases passed' <<<"$out" || fail 'counts'
grep -q 'requires the owner module' <<<"$out" || fail 'skip reason'

ev 1 ',"skip":"PDPP_TEST_POSTGRES_URL unset"' >"$dir/address.log"
if out="$(bash "$gate" "$dir/address.log" "$dir/success")"; then fail 'address skip'; fi
grep -q 'address was missing' <<<"$out" || fail 'address verdict'
{ printf '2026-11-30T00:00:00Z '; ev 1 ',"skip":"PDPP_TEST_POSTGRES_URL unset"'; } >"$dir/prefix.log"
if bash "$gate" "$dir/prefix.log" "$dir/success" >/dev/null; then fail 'prefixed address skip'; fi
ev 1 ',"skip":true' >"$dir/skipped.log"
if bash "$gate" "$dir/skipped.log" "$dir/success" >/dev/null; then fail 'all skipped'; fi
{ cat "$dir/ok.log"; echo PDPP_TEST_ACCOUNTING_COMPLETE; } >"$dir/output-only.log"
if bash "$gate" "$dir/output-only.log" "$dir/missing" >/dev/null; then fail 'output-only completion'; fi
{ cat "$dir/ok.log"; printf 'PDPP_TEST_ACCOUNTING_EVENT {"type":\n'; } >"$dir/truncated.log"
if bash "$gate" "$dir/truncated.log" "$dir/success" >/dev/null 2>&1; then fail 'truncated accounting'; fi
echo 'PDPP_TEST_ACCOUNTING_EVENT {}' >"$dir/invalid.log"
if bash "$gate" "$dir/invalid.log" "$dir/success" >/dev/null 2>&1; then fail 'invalid accounting'; fi
echo noise >"$dir/empty.log"
if bash "$gate" "$dir/empty.log" "$dir/success" >/dev/null 2>&1; then fail 'missing accounting'; fi
if bash "$gate" "$dir/missing" "$dir/success" >/dev/null 2>&1; then fail 'missing log'; fi
# The workflow's pipefail and errexit prevent a failing command from writing success,
# even if its output claims completion.
if bash -c 'set -euo pipefail; { cat "$3"; printf "%s\n" PDPP_TEST_ACCOUNTING_COMPLETE; false; } | tee "$1"; printf "%s\n" success > "$2"' _ "$dir/failed.log" "$dir/failed.success" "$dir/ok.log" >/dev/null; then fail 'failed pipeline'; fi
if bash "$gate" "$dir/failed.log" "$dir/failed.success" >/dev/null 2>&1; then fail 'failed command'; fi
# A sharded run lowers the floor for its slice (even to none) and reports its count.
head -n 5 "$dir/ok.log" >"$dir/slice.log"
PDPP_POSTGRES_MINIMUM=5 bash "$gate" "$dir/slice.log" "$dir/success" >/dev/null || fail 'slice at its floor'
if PDPP_POSTGRES_MINIMUM=6 bash "$gate" "$dir/slice.log" "$dir/success" >/dev/null; then fail 'slice under its floor'; fi
if PDPP_POSTGRES_MINIMUM=few bash "$gate" "$dir/slice.log" "$dir/success" >/dev/null 2>&1; then fail 'floor not a number'; fi
ev 1 ',"skip":"requires the owner module"' >"$dir/none.log"
PDPP_POSTGRES_MINIMUM=0 PDPP_POSTGRES_COUNT_FILE="$dir/count" bash "$gate" "$dir/none.log" "$dir/success" >/dev/null || fail 'slice with none'
[[ "$(cat "$dir/count")" == 0 ]] || fail 'count of none'
PDPP_POSTGRES_MINIMUM=0 PDPP_POSTGRES_COUNT_FILE="$dir/count" bash "$gate" "$dir/slice.log" "$dir/success" >/dev/null || fail 'slice count run'
[[ "$(cat "$dir/count")" == 5 ]] || fail 'count of five'
echo 'postgres-skip-gate-test: 16 scenarios passed'
