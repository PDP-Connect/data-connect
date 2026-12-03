#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
# Report test skips and require PostgreSQL execution evidence and supervisor success.
set -euo pipefail

log="${1:?usage: postgres-skip-gate.sh LOG SUCCESS_FILE}"
success="${2:?usage: postgres-skip-gate.sh LOG SUCCESS_FILE}"
[[ -f "$log" ]] || { echo "postgres-skip-gate: missing log" >&2; exit 1; }

# The 2026-11-29 scheduled run reported 30 passed cases explicitly named as
# skipped when the PostgreSQL URL is unset. Leave room for suite changes. A sharded
# run sees only its slice of those cases, and the cases cluster in a few files (one
# slice can hold none), so the workflow sets the slice's floor to 0 through
# PDPP_POSTGRES_MINIMUM, has each slice write its count to PDPP_POSTGRES_COUNT_FILE,
# and holds the sum to the whole-lane floor of 20 in the job that joins the slices.
minimum_postgres="${PDPP_POSTGRES_MINIMUM:-20}"
[[ "$minimum_postgres" =~ ^[0-9]+$ ]] || { echo "postgres-skip-gate: PDPP_POSTGRES_MINIMUM must be a number" >&2; exit 1; }
if ! events="$(grep -a 'PDPP_TEST_ACCOUNTING_EVENT ' "$log" | sed 's/^.*PDPP_TEST_ACCOUNTING_EVENT //' | jq -Rsc '
  [split("\n")[] | select(length > 0) | fromjson |
   if (type == "object" and (.type == "test:pass" or .type == "test:fail") and
       (.details | type == "object") and (.details.type == "test" or .details.type == "suite") and
       (.details.name | type == "string") and
       ((.details.skip == null) or (.details.skip | type == "boolean" or type == "string")) and
       ((.details.todo == null) or (.details.todo | type == "boolean" or type == "string")))
   then . else error("invalid accounting event") end]')"; then
  echo "postgres-skip-gate: invalid accounting" >&2; exit 1
fi
total="$(jq '[.[] | select(.details.type == "test")] | length' <<<"$events")"
skipped="$(jq '[.[] | select(.details.type == "test" and (.details.skip != null and .details.skip != false))] | length' <<<"$events")"
postgres="$(jq '[.[] | select(.type == "test:pass" and .details.type == "test" and (.details.name | test("\\(skipped: (dedicated )?PDPP_TEST_POSTGRES_URL unset")) and (.details.skip == null or .details.skip == false) and (.details.todo == null or .details.todo == false))] | length' <<<"$events")"
[[ -z "${PDPP_POSTGRES_COUNT_FILE:-}" ]] || printf '%s\n' "$postgres" >"$PDPP_POSTGRES_COUNT_FILE"
echo "### PostgreSQL lane: ${total} tests, $((total - skipped)) ran, ${skipped} skipped; ${postgres} URL-dependent PostgreSQL cases passed"
echo
if [[ "$skipped" -gt 0 ]]; then
  echo '| count | skip reason |'
  echo '| ---: | --- |'
  jq -r '[.[] | select(.details.type == "test" and (.details.skip != null and .details.skip != false)) | (.details.skip | tostring)] | group_by(.) | map({n: length, r: .[0]}) | sort_by(-.n)[] | "| \(.n) | \(.r | gsub("\\|"; "/")) |"' <<<"$events"
fi
address="$(jq '[.[] | select(.details.type == "test" and (.details.skip != null and .details.skip != false)) | (.details.skip | tostring) | select(test("PDPP_TEST_POSTGRES_URL|PDPP_TEST_POSTGRES_RESTORE_URL|PDPP_TEST_PG"))] | length' <<<"$events")"
if [[ "$address" -gt 0 ]]; then
  echo "**${address} tests skipped because the PostgreSQL address was missing or rejected.**"
  exit 1
fi
if [[ ! -f "$success" ]] || [[ "$(cat "$success")" != 'success' ]]; then
  echo '**PostgreSQL accounting is incomplete: supervisor success evidence is missing.**'
  exit 1
fi
if [[ "$postgres" -lt "$minimum_postgres" ]]; then
  echo "**PostgreSQL execution evidence is insufficient: expected at least ${minimum_postgres} cases.**"
  exit 1
fi
