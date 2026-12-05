#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
# Each case fails if a lane input stops selecting the PostgreSQL lane, or if an
# unrelated change starts selecting it.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
gate="$root/scripts/ci/postgres-lane-gate.sh"
cases=0
fail() { echo "FAIL: $*" >&2; exit 1; }
expect() { # expect WANT EVENT BASE PATH...
  local want="$1" event="$2" base="$3"
  shift 3
  local got
  got="$(printf '%s\n' "$@" | bash "$gate" "$event" "$base")"
  [[ "$got" == "run=$want" ]] || fail "$event into $base with [$*]: got $got, want run=$want"
  cases=$((cases + 1))
}

expect true push integration
expect true schedule ''
expect true pull_request integration docs/unrelated.md
expect true pull_request design/set1-on-integration-7 docs/unrelated.md

# The Console build inputs select the lane on any base.
for base in main people/session-isolation-group4-1203; do
  expect true pull_request "$base" scripts/console-custom-distdir-proof.mjs
  expect true pull_request "$base" scripts/test-scratch/console-build-output.mjs
  expect true pull_request "$base" apps/console/next.config.mjs
  expect true pull_request "$base" docs/unrelated.md apps/console/next.config.mjs
  expect false pull_request "$base" docs/unrelated.md
  expect false pull_request "$base" apps/console/src/app/page.tsx
done
# The lane's own inputs select it on any base.
for path in .github/workflows/reference-implementation-postgres.yml scripts/reachability/disk-floor.mjs \
  e2e/harness.mjs e2e/harness-safety.mjs apps/console/package.json scripts/test-sandbox/README.md \
  reference-implementation/scripts/run-tests-shard.ts scripts/ci/postgres-lane-gate.sh; do
  expect true pull_request main "$path"
done
expect true pull_request main scripts/ci/postgres-skip-gate-test.sh
expect false pull_request main packages/polyfill-connectors/package.json

# Every checked-in input of the PR89 receipt selects the lane.
contract="$root/reference-implementation/scripts/pr89-seam-evidence-contract.ts"
mapfile -t receipt < <(grep -oE '"reference-implementation/[^"]+"' "$contract" | tr -d '"' | grep -v '/$' | sort -u)
(( ${#receipt[@]} > 50 )) || fail "read only ${#receipt[@]} receipt inputs from $contract"
tgz="$(grep -oE 'file:\./vendor/pdpp-reference-contract-[^"]+\.tgz' "$root/reference-implementation/package.json")"
receipt+=("reference-implementation/${tgz#file:./}" package.json package-lock.json reference-implementation/package.json)
for path in "${receipt[@]}"; do
  [[ -e "$root/$path" ]] || fail "receipt input $path is not in the tree"
  expect true pull_request main "$path"
done

echo "postgres-lane-gate-test: $cases cases passed"
