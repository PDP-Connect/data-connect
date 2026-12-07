#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
# Decides whether the PostgreSQL lane runs and prints run=true or run=false.
# Usage: postgres-lane-gate.sh EVENT BASE_REF
# Run from the checkout of the pull request's merge commit; the changed paths are
# its diff from the first parent. With POSTGRES_LANE_GATE_PATHS=stdin it reads
# the changed paths from standard input instead (for the test).
# Schedule, manual and push runs always run the lane. A pull request runs it when
<<<<<<< HEAD
# its base is integration, a design/set1-on-integration-* branch, feat/people or a
# feat/people-* branch, or when it changes one of the lane's or People's inputs
# below, whatever its base. Console source counts as a People input (see people_inputs): the
# access replay reads the Console's page, route and action tree and its import graph, and neither
# it nor the regular reference lane runs for a change that touches only apps/console.
=======
# its base is integration, feat/people, a feat/people-* or people/* branch or a
# design/set1-on-integration-* branch, or when it changes one of the lane's
# inputs below, whatever its base.
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
set -euo pipefail
event="$1"
base="$2"
if [[ "$event" != pull_request || "$base" == integration || "$base" == feat/people || "$base" == feat/people-* || "$base" == people/* || "$base" == design/set1-on-integration-* ]]; then
  echo run=true
  exit 0
fi
case "$base" in
  feat/people | feat/people-*)
    echo run=true
    exit 0
    ;;
esac
# People code: the access replay and the invite and People tests run against PostgreSQL for every PR that
# changes what they exercise. The server and lib trees, the people-*.test.ts files and their helpers and fixtures,
# and the Console's TypeScript sources: console-reach.ts walks every page, route and action under
# apps/console/src/app and the modules they import (the owner bearer in lib/owner-token.ts among them), so a
# Console-only change can add a route without an entry or put a page on a new server path. Styles, images and
# docs under apps/console are not inputs.
people_inputs='(reference-implementation/(lib/|server/|test/(people-[^/]*\.test\.ts$|helpers/people/|fixtures/people/))|apps/console/src/.*\.(ts|tsx|mts|js|jsx|mjs)$)'
# The lane's own workflow, runner, sandbox and Console build inputs. Every file
# directly in reference-implementation/scripts counts, so a new runner module is
# covered without editing this list; the test checks the runner's import closure.
lane_inputs='(\.github/(workflows/reference-implementation-postgres\.yml|actions/(reference-dependencies|pgvector-cache)/action\.yml)|reference-implementation/(scripts/([^/]+$|hermetic/|shard-timings/postgres\.json|test-accounting/)|test/helpers/dedicated-postgres-test-url\.ts$)|scripts/(test-sandbox/|console-custom-distdir-proof\.mjs|test-scratch/(console-build-output\.mjs|run-command\.ts)|reachability/disk-floor\.mjs)|e2e/harness(-safety)?\.mjs|apps/console/(next\.config\.mjs|package\.json)|scripts/ci/postgres-(skip|lane)-gate)'
# The checked-in inputs of the PR89 PostgreSQL receipt (pr89-seam-evidence-contract.ts).
seam_inputs='(package(-lock)?\.json$|reference-implementation/(package\.json$|scripts/(run-pr89-seam|check-pr89-seam-receipt(\.test)?|pr89-seam-evidence-contract)\.ts$|(server|operations)/|vendor/pdpp-reference-contract-[^/]+\.tgz$|test/(seam-spike/|(agent-cli|as-device-decision-outcome-pure|as-oauth-token-cache-headers|auth-consent-device-postgres-path|batch-consent-per-source-gate|grant-package-postgres-path|hosted-mcp-oauth|oauth-code-delivery-atomicity|owner-device-approval-atomicity|persisted-authorization-state-boundary|security-consent-token-handoff|token-refresh-postgres-path)\.test\.ts$)))'
if [[ "${POSTGRES_LANE_GATE_PATHS:-}" == stdin ]]; then
  changes="$(cat)"
else
  # --no-renames lists a moved file under both its old and its new path.
  changes="$(git diff --no-renames --name-only HEAD^1 HEAD)"
fi
if grep -qE "^(${lane_inputs}|${seam_inputs}|${people_inputs})" <<<"$changes"; then
  echo run=true
else
  echo run=false
fi
