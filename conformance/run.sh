#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# One command: start a throwaway DataConnect server on fixtures, run the PDPP conformance suite for its
# authorization-server and resource-server roles, and write the assessment and the admissions result.
#
#   conformance/run.sh --out DIR --suite DIR [--shim DIR]
#
#   --out DIR    an empty directory for the run (assessment.json, assessment.md, evidence/, admissions.json, scoreboard.txt)
#   --suite DIR  a PDPP checkout's packages/conformance-suite at PDPP_SUITE_COMMIT (suite.env), dependencies installed
#   --shim DIR   the stand-in runner for a suite that cannot yet read a thin kit (README.md, "Gaps"); also
#                PDPP_CONFORMANCE_SHIM. Not needed once the suite has `run --launcher`.
#
# The product is this checkout. Its dependencies are installed here on first use (`pnpm install --frozen-lockfile`).
# Exit codes: the suite's (0 complete pass, 1 a failure, 2 incomplete evidence), 64 usage, 70 setup.
set -euo pipefail
kit=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$kit/.." && pwd)
. "$kit/suite.env"
out= suite= shim=${PDPP_CONFORMANCE_SHIM:-}
while (( $# )); do
  case "$1" in
    --out) out=${2:?}; shift 2 ;;
    --suite) suite=${2:?}; shift 2 ;;
    --shim) shim=${2:?}; shift 2 ;;
    *) printf 'Unsupported option: %s\n' "$1" >&2; exit 64 ;;
  esac
done
[[ -n "$out" && -n "$suite" ]] || { printf 'Usage: %s --out DIR --suite DIR [--shim DIR]\n' "$0" >&2; exit 64; }
[[ -f "$suite/src/cli.ts" ]] || { printf 'No suite at %s (want packages/conformance-suite).\n' "$suite" >&2; exit 64; }
mkdir -p "$out"; out=$(cd "$out" && pwd)
[[ -z "$(ls -A "$out")" ]] || { printf 'The out directory %s is not empty.\n' "$out" >&2; exit 64; }
head=$(git -C "$suite" rev-parse HEAD 2> /dev/null || echo unknown)
[[ "$head" == "$PDPP_SUITE_COMMIT" ]] ||
  { printf 'Suite HEAD %s differs from pin %s.\n' "$head" "$PDPP_SUITE_COMMIT" >&2; exit 64; }
git -C "$repo" diff --quiet "$PDPP_PRODUCT_COMMIT" -- . ':(exclude)conformance' ||
  { printf 'Product files differ from pin %s.\n' "$PDPP_PRODUCT_COMMIT" >&2; exit 64; }

if [[ ! -d "$repo/node_modules" ]]; then
  printf 'Installing DataConnect dependencies (pnpm install --frozen-lockfile)...\n' >&2
  (cd "$repo" && pnpm install --frozen-lockfile) > "$out/install.log" 2>&1 || { printf 'Install failed; see %s/install.log\n' "$out" >&2; exit 70; }
fi

if grep -q -- 'run --launcher' "$suite/src/cli.ts"; then
  # The contract's runner (ADAPTER-MIGRATION.md block B1), once the suite has it.
  exec node --import tsx "$suite/src/cli.ts" run --launcher "$kit/launch" --target "$kit/target.json" \
    --answers "$kit/answers.json" --script "$kit/owner-review.browser.json" --expected "$kit/expected.json" --out "$out"
fi
[[ -n "$shim" && -f "$shim/run-launcher.sh" ]] ||
  { printf 'This suite has no `run --launcher` yet; pass --shim DIR (README.md, gap G1).\n' >&2; exit 64; }
exec bash "$shim/run-launcher.sh" --kit "$kit" --suite "$suite" --out "$out"
