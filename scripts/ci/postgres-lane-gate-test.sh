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
  got="$(printf '%s\n' "$@" | POSTGRES_LANE_GATE_PATHS=stdin bash "$gate" "$event" "$base")"
  [[ "$got" == "run=$want" ]] || fail "$event into $base with [$*]: got $got, want run=$want"
  cases=$((cases + 1))
}

expect true push integration
expect true schedule ''
expect true pull_request integration docs/unrelated.md
expect true pull_request design/set1-on-integration-7 docs/unrelated.md
# The People branches run the lane on every PR into them.
for base in feat/people feat/people-s3-admin-1201 people/session-isolation-group4-1203; do
  expect true pull_request "$base" docs/unrelated.md
done

# The Console build inputs select the lane on any base.
for base in main release/unrelated-branch; do
  expect true pull_request "$base" scripts/console-custom-distdir-proof.mjs
  expect true pull_request "$base" scripts/test-scratch/console-build-output.mjs
  expect true pull_request "$base" apps/console/next.config.mjs
  expect true pull_request "$base" docs/unrelated.md apps/console/next.config.mjs
  expect false pull_request "$base" docs/unrelated.md
  # Console styles and docs are not People inputs; its TypeScript sources are (next block).
  expect false pull_request "$base" apps/console/src/styles/ink-carbon.css
  expect false pull_request "$base" apps/console/README.md
done
# A Console-only change selects the lane on any base: the access replay reads the Console's pages,
# routes, actions and the modules they import, and no other lane runs for it.
for base in main people/session-isolation-group4-1203 some/unlisted-base; do
  expect true pull_request "$base" apps/console/src/app/page.tsx
  expect true pull_request "$base" "apps/console/src/app/(console)/lib/owner-token.ts"
  expect true pull_request "$base" "apps/console/src/app/(console)/apps/deny-pending-group-action.ts"
  expect true pull_request "$base" "apps/console/src/app/api/people/route.ts"
  expect true pull_request "$base" docs/unrelated.md apps/console/src/components/x.tsx
done
# The lane's own inputs select it on any base.
for path in .github/workflows/reference-implementation-postgres.yml scripts/reachability/disk-floor.mjs \
  e2e/harness.mjs e2e/harness-safety.mjs apps/console/package.json scripts/test-sandbox/README.md \
  reference-implementation/scripts/run-tests-shard.ts scripts/ci/postgres-lane-gate.sh \
  scripts/test-scratch/run-command.ts reference-implementation/scripts/provision-test-database.ts; do
  expect true pull_request main "$path"
done
expect true pull_request main scripts/ci/postgres-skip-gate-test.sh
expect false pull_request main packages/polyfill-connectors/package.json

# check-pr89-seam-receipt.test.ts checks every PR89 receipt input against this
# gate, using the receipt's own input list.

# Every file the PostgreSQL runner and database provisioner load, followed through
# relative imports, selects the lane.
closure() {
  local -a todo=("$@")
  local -A seen=()
  local rel dir ref target
  while ((${#todo[@]})); do
    rel="${todo[-1]}"
    unset 'todo[-1]'
    [[ -z "${seen[$rel]:-}" && -f "$root/$rel" ]] || continue
    seen[$rel]=1
    printf '%s\n' "$rel"
    dir="$(dirname "$rel")"
    while read -r ref; do
      target="$(realpath -m --relative-to="$root" "$root/$dir/$ref")"
      case "$target" in ../* | *node_modules*) continue ;; esac
      case "$target" in *.ts | *.mjs | *.js | *.cjs | *.sh | *.json) todo+=("$target") ;; esac
    done < <(grep -oE "(from[[:space:]]+|import\\([[:space:]]*|new URL\\([[:space:]]*)[\"'][.]{1,2}/[^\"']+[\"']" "$root/$rel" |
      grep -oE "[\"'][.]{1,2}/[^\"']+[\"']" | tr -d "\"'")
  done
}
mapfile -t runner < <(closure reference-implementation/scripts/run-tests.ts \
  reference-implementation/scripts/provision-test-database.ts)
(( ${#runner[@]} > 30 )) || fail "followed only ${#runner[@]} runner files"
for path in "${runner[@]}"; do
  expect true pull_request main "$path"
done
expect false pull_request main reference-implementation/scripts/shard-timings/memory-default.json
expect false pull_request main reference-implementation/test/helpers/console-build.ts

# People: every PR into feat/people or a feat/people-* branch runs the lane, and so does a change to People code on any base.
for base in feat/people feat/people-s3-admin-1201; do
  expect true pull_request "$base" docs/unrelated.md
done
for path in reference-implementation/lib/people.ts reference-implementation/server/people-upgrade.ts \
  reference-implementation/test/people-access-replay.test.ts reference-implementation/test/helpers/people/generic-replay.ts \
  reference-implementation/test/fixtures/people/access-manifest.json; do
  expect true pull_request main "$path"
done
expect false pull_request main reference-implementation/test/helpers/console-build.ts reference-implementation/test/other.test.ts
expect false pull_request main reference-implementation/test/helpers/not-people/x.ts

# The gate reads a pull request's real merge-commit diff: a rename lists the old
# path too, so moving a lane input away still selects the lane.
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
git_in() { git -C "$repo" -c user.name=gate -c user.email=gate@example.invalid "$@" >/dev/null; }
merge_commit() { # merge_commit WANT: commit the working tree and check the gate on it
  git_in add -A
  git_in commit -q -m change
  local got
  got="$(cd "$repo" && bash "$gate" pull_request main)"
  [[ "$got" == "run=$1" ]] || fail "merge-commit diff [$(git -C "$repo" diff --no-renames --name-only HEAD^1 HEAD | tr '\n' ' ')]: got $got, want run=$1"
  cases=$((cases + 1))
}
git_in init -q
mkdir -p "$repo/apps/console" "$repo/docs"
printf 'export default {}\n' >"$repo/apps/console/next.config.mjs"
printf 'notes\n' >"$repo/docs/unrelated.md"
git_in add -A
git_in commit -q -m base
printf 'more notes\n' >>"$repo/docs/unrelated.md"
merge_commit false
git_in mv apps/console/next.config.mjs docs/next.config.mjs
merge_commit true
printf 'export default {}\n' >"$repo/apps/console/next.config.mjs"
merge_commit true

echo "postgres-lane-gate-test: $cases cases passed"
