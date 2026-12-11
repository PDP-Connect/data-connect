#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Print the reference-implementation test files that failed, so a PR body can
# say which failures are the branch's own and which were already there.
#
# Usage:
#   scripts/ci/failing-test-files.sh --log FILE...   files that failed in local shard logs
#   scripts/ci/failing-test-files.sh PR_NUMBER       head and base of a PR, from CI, and the difference
#   scripts/ci/failing-test-files.sh COMMIT_SHA      one commit, from CI
# Set REPO to read another repository (default PDP-Connect/data-connect).
#
# A file fails when the runner printed a `test:fail` event under its `==> FILE`
# header (reference-implementation/scripts/run-tests.ts prints that header).
# From CI the script reads the failed `test reference implementation shard N`
# jobs of the latest finished `reference-implementation` run on the commit.
# It says so when a commit has no such run (CI runs on pull requests, so a
# base branch commit has one only if some PR was opened at that commit).
set -euo pipefail

repo="${REPO:-PDP-Connect/data-connect}"
die() { echo "failing-test-files: ERROR: $*" >&2; exit 1; }

# stdin: runner output, possibly with a CI timestamp before each line.
files_from_log() {
  sed -E 's/^[0-9T:.Z-]+ //' | awk '/^==> /{f=$2} /"type":"test:fail"/{print f}' | sort -u
}

files_for_commit() {
  local sha="$1" run jobs
  run="$(gh run list -R "${repo}" --commit "${sha}" --workflow reference-implementation.yml \
    --status completed --limit 1 --json databaseId --jq '.[0].databaseId // empty')"
  if [[ -z "${run}" ]]; then
    echo "(no finished reference-implementation CI run on ${sha})"
    return 0
  fi
  jobs="$(gh run view "${run}" -R "${repo}" --json jobs \
    --jq '.jobs[] | select((.name | startswith("test reference implementation shard")) and .conclusion == "failure") | .databaseId')"
  if [[ -z "${jobs}" ]]; then
    echo "(none: no failed shard in run ${run})"
    return 0
  fi
  local job
  for job in ${jobs}; do
    gh run view -R "${repo}" --job "${job}" --log | files_from_log
  done | sort -u
}

[[ $# -ge 1 ]] || die "usage: see the header of $0"
case "$1" in
  --log)
    shift
    [[ $# -ge 1 ]] || die "--log needs at least one file"
    cat "$@" | files_from_log
    ;;
  *[!0-9]*)
    files_for_commit "$1"
    ;;
  *)
    read -r head base < <(gh pr view "$1" -R "${repo}" --json headRefOid,baseRefOid --jq '"\(.headRefOid) \(.baseRefOid)"')
    head_files="$(files_for_commit "${head}")"
    base_files="$(files_for_commit "${base}")"
    echo "head ${head}:"; echo "${head_files}"
    echo "base ${base}:"; echo "${base_files}"
    echo "failing on head, not on base:"
    comm -23 <(grep -v '^(' <<<"${head_files}" || true) <(grep -v '^(' <<<"${base_files}" || true)
    ;;
esac
