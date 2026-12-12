#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# One command: start a throwaway DataConnect server on fixtures, run the PDPP conformance suite for its
# authorization-server and resource-server roles, and write the assessment and the admissions result.
#
#   conformance/run.sh --out DIR --suite DIR
#
#   --out DIR    an empty directory for the run (assessment.json, assessment.md, evidence/, admissions.json, scoreboard.txt)
#   --suite DIR  a PDPP checkout's packages/conformance-suite at PDPP_SUITE_COMMIT (suite.env), dependencies installed
#
# The product is this checkout. Its dependencies are installed here on first use (`pnpm install --frozen-lockfile`).
# Exit codes: the suite's (0 complete pass, 1 a failure, 2 incomplete evidence), 64 usage or identity, 70 setup.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd -P)
kit=$repo/conformance
inputs=$kit/legacy-runner/run-inputs.py
[[ "$(realpath -e "$0")" == "$kit/run.sh" && "$(realpath -e "$inputs")" == "$inputs" &&
   "$(realpath -e "$kit/suite.env")" == "$kit/suite.env" ]] ||
  { echo "kit entry points must not resolve through symlinks" >&2; exit 64; }
kit_commit=$(git -C "$repo" rev-parse HEAD)
kit_status=$(git -C "$repo" status --porcelain --untracked-files=all --ignored=matching -- conformance/)
[[ -z "$kit_status" ]] || { echo "conformance/ must be clean at $kit_commit" >&2; exit 64; }
. "$kit/suite.env"
out= suite=
while (( $# )); do
  case "$1" in
    --out) out=${2:?}; shift 2 ;;
    --suite) suite=${2:?}; shift 2 ;;
    *) printf 'Unsupported option: %s\n' "$1" >&2; exit 64 ;;
  esac
done
[[ -n "$out" && -n "$suite" ]] || { printf 'Usage: %s --out DIR --suite DIR\n' "$0" >&2; exit 64; }
[[ -f "$suite/src/cli.ts" ]] || { printf 'No suite at %s (want packages/conformance-suite).\n' "$suite" >&2; exit 64; }
out=$(realpath -m "$out")
[[ "$out" != "$kit" && "$out" != "$kit/"* ]] ||
  { echo "output directory must be outside conformance/" >&2; exit 64; }
mkdir -p "$out"
[[ -z "$(ls -A "$out")" ]] || { printf 'The out directory %s is not empty.\n' "$out" >&2; exit 64; }
suite=$(realpath -ms "$suite")
suite_repo=$(git -C "$suite" rev-parse --show-toplevel)
[[ "$suite" == "$suite_repo/packages/conformance-suite" && "$(realpath -e "$suite")" == "$suite" ]] ||
  { echo "suite directory must be inside its checkout and must not resolve through symlinks" >&2; exit 64; }
suite_commit=$(git -C "$suite" rev-parse HEAD)
suite_status=$(git -C "$suite" status --porcelain --untracked-files=all)
[[ "$suite_commit" == "$PDPP_SUITE_COMMIT" && -z "$suite_status" ]] ||
  { echo "suite must be a clean checkout of $PDPP_SUITE_COMMIT" >&2; exit 64; }
git -C "$repo" diff --quiet "$PDPP_PRODUCT_COMMIT" -- . ':(exclude)conformance' ||
  { printf 'Product files differ from pin %s.\n' "$PDPP_PRODUCT_COMMIT" >&2; exit 64; }

# Keep inherited Node settings from injecting code or adding external module directories.
unset NODE_OPTIONS NODE_PATH
if [[ ! -d "$repo/node_modules" ]]; then
  python3 -I "$inputs" "$repo" "$suite_repo" || exit 64
  printf 'Installing DataConnect dependencies (pnpm install --frozen-lockfile)...\n' >&2
  (cd "$repo" && nice -n 19 ionice -c3 pnpm install --frozen-lockfile) > "$out/install.log" 2>&1 || { printf 'Install failed; see %s/install.log\n' "$out" >&2; exit 70; }
fi

python3 -I "$inputs" "$repo" "$suite_repo" "$out" "$kit_commit" "$PDPP_PRODUCT_COMMIT" "$suite_commit" || exit 64

exec bash "$kit/legacy-runner/run-launcher.sh" "$suite" "$out" "$kit_commit"
