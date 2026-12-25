#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
# Decides whether the PostgreSQL lane runs and prints run=true or run=false.
# Usage: postgres-lane-gate.sh EVENT BASE_REF [HEAD_REF]
# Run from the checkout of the pull request's merge commit; the changed paths are
# its diff from the first parent. With POSTGRES_LANE_GATE_PATHS=stdin it reads
# the changed paths from standard input instead (for the test).
# Schedule, manual and push runs always run the lane. A pull request runs it when
# its base is integration, feat/people, a feat/people-* or people/* branch or a
# design/set1-on-integration-* branch, when it is the batch PR from integration
# into main, or when it changes one of the lane's
# inputs below, whatever its base.
set -euo pipefail
event="$1"
base="$2"
head="${3:-}"
# The batch PR from integration into main is the last full PostgreSQL run
# before main, because PRs into integration may run only affected files.
if [[ "$event" != pull_request || "$base" == integration || "$base" == feat/people || "$base" == feat/people-* ||
  "$base" == people/* || "$base" == design/set1-on-integration-* || ("$base" == main && "$head" == integration) ]]; then
  # Read any piped path list before exiting, so a caller still writing it
  # never gets EPIPE.
  [[ "${POSTGRES_LANE_GATE_PATHS:-}" == stdin ]] && cat >/dev/null
  echo run=true
  exit 0
fi
# The lane's own workflow, runner, sandbox and Console build inputs. Every file
# directly in reference-implementation/scripts counts, so a new runner module is
# covered without editing this list; the test checks the runner's import closure.
lane_inputs='(\.github/(workflows/reference-implementation-postgres\.yml|actions/(reference-dependencies|pgvector-cache)/action\.yml)|reference-implementation/(lib/(access-token-id|grant-digest|whole-number-digits)\.ts$|scripts/([^/]+$|hermetic/|shard-timings/postgres\.json|test-accounting/)|test/helpers/dedicated-postgres-test-url\.ts$)|scripts/(test-sandbox/|console-custom-distdir-proof\.mjs|test-scratch/(console-build-output\.mjs|run-command\.ts)|reachability/disk-floor\.mjs)|e2e/harness(-safety)?\.mjs|apps/console/(next\.config\.mjs|package\.json)|scripts/ci/postgres-(skip|lane)-gate)'
# The checked-in inputs of the PR89 PostgreSQL receipt (pr89-seam-evidence-contract.ts).
seam_inputs='((package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$|reference-implementation/(package\.json$|scripts/(run-pr89-seam|check-pr89-seam-receipt(\.test)?|pr89-seam-evidence-contract)\.ts$|(server|operations)/|vendor/pdpp-reference-contract-[^/]+\.tgz$|test/(seam-spike/|(agent-cli|as-device-decision-outcome-pure|as-oauth-token-cache-headers|auth-consent-device-postgres-path|batch-consent-per-source-gate|grant-package-postgres-path|hosted-mcp-oauth|oauth-code-delivery-atomicity|owner-device-approval-atomicity|persisted-authorization-state-boundary|security-consent-token-handoff|token-refresh-postgres-path)\.test\.ts$)))'
if [[ "${POSTGRES_LANE_GATE_PATHS:-}" == stdin ]]; then
  changes="$(cat)"
else
  # --no-renames lists a moved file under both its old and its new path.
  changes="$(git diff --no-renames --name-only HEAD^1 HEAD)"
fi
if grep -qE "^(${lane_inputs}|${seam_inputs})" <<<"$changes"; then
  echo run=true
else
  echo run=false
fi
