#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# One command: assess Data Connect's authorization server and resource server with the pinned PDPP
# conformance suite.
#
#   conformance/run.sh --out DIR [--check]
#
# Options:
#   --out DIR            write the reports here (an absolute directory outside the checkout is best)
#   --check              compare the run with reports/data-connect.expected.json; exit 3 on any difference
#   --suite DIR          use an existing PDPP checkout (dependencies installed) instead of fetching one
#   --allow-unpinned     accept that --suite checkout at a commit other than suite.env's
#   --data-connect DIR   use an existing Data Connect checkout at DATA_CONNECT_COMMIT instead of fetching one
#
# suite.env pins both commits. Without --suite, the suite is fetched once at PDPP_SUITE_COMMIT into
# ${PDPP_SUITE_CACHE:-~/.cache/pdpp-conformance}/<commit> and its dependencies are installed there. Without
# --data-connect, Data Connect is fetched once at DATA_CONNECT_COMMIT into the same cache (from this clone when
# it holds the commit, else from DATA_CONNECT_REPO), unless DATA_CONNECT_COMMIT is `self`: then this checkout
# is the one assessed. Fetching and installing are the only steps that need a network; the assessment itself
# runs with the network off where the suite's test-sandbox is available.
#
# Exit codes: the suite's (0 complete pass, 1 a failure, 2 incomplete evidence), 3 a --check difference,
# 64 a usage error, 70 a setup failure.
set -euo pipefail

conformance=$(cd "$(dirname "$0")" && pwd)
repo_root=$(cd "$conformance/.." && pwd)
# shellcheck source=suite.env
. "$conformance/suite.env"
: "${PDPP_SUITE_REPO:?}" "${PDPP_SUITE_COMMIT:?}" "${DATA_CONNECT_REPO:?}" "${DATA_CONNECT_COMMIT:?}"

out=
check=false
suite_root=
allow_unpinned=false
data_connect=
while (( $# )); do
  case "$1" in
    --out) out=${2:?}; shift 2 ;;
    --check) check=true; shift ;;
    --suite) suite_root=${2:?}; shift 2 ;;
    --allow-unpinned) allow_unpinned=true; shift ;;
    --data-connect) data_connect=${2:?}; shift 2 ;;
    *) printf 'Unsupported option: %s\n' "$1" >&2; exit 64 ;;
  esac
done
[[ -n "$out" ]] || { printf 'Usage: %s --out DIR [--check] [--suite DIR [--allow-unpinned]] [--data-connect DIR]\n' "$0" >&2; exit 64; }

# shellcheck source=scripts/suite.sh
. "$conformance/scripts/suite.sh"
resolve_suite "$suite_root" yes
suite_head=$(git -C "$suite_root" rev-parse HEAD)
if [[ "$suite_head" != "$PDPP_SUITE_COMMIT" && "$allow_unpinned" != true ]]; then
  printf 'The suite at %s is at %s, not the pinned %s. Pass --allow-unpinned to run it anyway.\n' \
    "$suite_root" "$suite_head" "$PDPP_SUITE_COMMIT" >&2
  exit 64
fi
# The suite vendors the sandbox the run uses on Linux.
command -v test-sandbox > /dev/null || export PATH="$suite_root/scripts/test-sandbox:$PATH"

if [[ -n "$data_connect" ]]; then
  [[ -d "$data_connect" ]] || { printf 'No Data Connect checkout at %s.\n' "$data_connect" >&2; exit 64; }
  data_connect=$(cd "$data_connect" && pwd)
elif [[ "$DATA_CONNECT_COMMIT" == self ]]; then
  data_connect=$repo_root
  DATA_CONNECT_COMMIT=$(git -C "$repo_root" rev-parse HEAD)
else
  cache_root=${PDPP_SUITE_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/pdpp-conformance}
  data_connect=$cache_root/data-connect-$DATA_CONNECT_COMMIT
  if [[ ! -e "$data_connect.ready" ]]; then
    mkdir -p "$cache_root"
    rm -rf "$data_connect"
    printf 'Fetching Data Connect at %s...\n' "$DATA_CONNECT_COMMIT" >&2
    git init -q "$data_connect"
    git -C "$data_connect" fetch -q --depth 1 "file://$repo_root" "$DATA_CONNECT_COMMIT" 2> /dev/null ||
      git -C "$data_connect" fetch -q --depth 1 "$DATA_CONNECT_REPO" "$DATA_CONNECT_COMMIT"
    git -C "$data_connect" -c advice.detachedHead=false checkout -q FETCH_HEAD
    [[ "$(git -C "$data_connect" rev-parse HEAD)" == "$DATA_CONNECT_COMMIT" ]] || { printf 'Fetched the wrong commit.\n' >&2; exit 70; }
    : > "$data_connect.ready"
  fi
fi

rc=0
DATA_CONNECT_COMMIT=$DATA_CONNECT_COMMIT PDPP_SUITE_DIR=$suite DATA_CONNECT_DIR=$data_connect \
  bash "$conformance/scripts/data-connect-target.sh" run --out "$out" || rc=$?
out=$(cd "$out" && pwd)
printf 'Suite %s; Data Connect %s; reports in %s\n' "$suite_head" "$DATA_CONNECT_COMMIT" "$out" >&2

if [[ "$check" == true ]]; then
  case "$rc" in 0|1|2) ;; *) exit "$rc" ;; esac
  (cd "$suite" && node --import tsx scripts/check-expectations.ts "$out" "$conformance/reports/data-connect.expected.json") || exit 3
fi
exit "$rc"
