#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Read the output of `npm run test:postgres` and say what the run skipped.
#
# A run that skipped its PostgreSQL tests proved less than it says, and still
# exits 0. The runner prints one `PDPP_TEST_ACCOUNTING_EVENT <json>` line per
# finished test (reference-implementation/scripts/run-tests.ts); a skipped test
# carries `details.skip`, a reason string or `true`. CI appends a completion
# marker only after the test command and log writer have both succeeded.
#
# This script writes a markdown summary (totals, then each skip reason with its
# count) to stdout, and exits 1 when any skip reason names the PostgreSQL address
# variables: the tests skip with "PDPP_TEST_POSTGRES_URL unset" (or similar) when
# the address is missing, and fail when it is set but not the dedicated listener.
# Other skip reasons are reported, not failed, until the shared skip helper
# gives each one a name to check against.
#
# Usage: scripts/ci/postgres-skip-gate.sh LOG   (in CI: >> "$GITHUB_STEP_SUMMARY")
set -euo pipefail

log="${1:?usage: postgres-skip-gate.sh LOG}"
[[ -f "${log}" ]] || { echo "postgres-skip-gate: no log at ${log}; the test step wrote nothing" >&2; exit 1; }

# One JSON object per test: {"skip": <reason|true|null>}. A line that is not JSON is ignored.
events="$(grep -a 'PDPP_TEST_ACCOUNTING_EVENT ' "${log}" \
  | sed 's/^.*PDPP_TEST_ACCOUNTING_EVENT //' \
  | jq -Rc 'fromjson? | select(.details.type == "test") | {skip: (.details.skip // null)}')"

if [[ -z "${events}" ]]; then
  echo "postgres-skip-gate: ${log} has no test events; the run did not report" >&2
  exit 1
fi

total="$(jq -s 'length' <<<"${events}")"
skipped="$(jq -s '[.[] | select(.skip != null and .skip != false)] | length' <<<"${events}")"

echo "### PostgreSQL lane: ${total} tests, $((total - skipped)) ran, ${skipped} skipped"
echo
if [[ "${skipped}" -gt 0 ]]; then
  echo "| count | skip reason |"
  echo "| ---: | --- |"
  jq -rs '[.[] | select(.skip != null and .skip != false) | (.skip | tostring)]
          | group_by(.) | map({n: length, r: .[0]}) | sort_by(-.n)[]
          | "| \(.n) | \(.r | gsub("\\|"; "/")) |"' <<<"${events}"
  echo
fi

address="$(jq -rs '[.[] | select(.skip != null and .skip != false) | (.skip | tostring)
                    | select(test("PDPP_TEST_POSTGRES_URL|PDPP_TEST_POSTGRES_RESTORE_URL|PDPP_TEST_PG"))]
                    | length' <<<"${events}")"
if [[ "$(awk 'NF {last=$0} END {print last}' "${log}")" != "PDPP_TEST_ACCOUNTING_COMPLETE" ]]; then
  echo "**PostgreSQL accounting is incomplete: the run-complete marker is missing.**"
  exit 1
fi

if [[ "${address}" -gt 0 ]]; then
  echo "**${address} tests skipped because the PostgreSQL address was missing or rejected, so this was not a PostgreSQL run.**"
  exit 1
fi
