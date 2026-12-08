#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Print the Actions cache keys on refs/heads/integration that a newer entry of the same family
# has replaced. A family is a key with its trailing content hashes removed: each integration
# merge saves the Console build cache under a new source hash, and a lockfile change saves npm
# caches under a new lockfile hash. Builds restore only the newest entry of a family (exact key
# or restore-keys prefix, newest first), so the older entries are never read. They only push
# out caches that are read, such as the Rust compile caches, once the repository passes its
# 10 GB limit.
#
# Only the families below are pruned. Rust caches manage their own keys.
#
# Usage: prune-superseded-caches.sh CACHES_JSON
#   CACHES_JSON is the body of GET /repos/{repo}/actions/caches (one page or a merged array).
set -euo pipefail
caches_json=${1:?usage: prune-superseded-caches.sh CACHES_JSON}

jq -r '
  def family: [splits("-")] | until(length == 0 or (.[-1] | test("^[0-9a-f]{16,}$") | not); .[:-1]) | join("-");
  (if type == "array" then . else .actions_caches end)
  | map(select(.ref == "refs/heads/integration"))
  | map(select(.key | test("^(next-build-cache-v[0-9]+|node-cache|node-modules-v[0-9]+|scene-node-modules-v[0-9]+)-")))
  | map(. + {family: (.key | family)})
  | group_by(.family)[]
  | sort_by(.created_at)
  | .[:-1][]
  | .key
' "$caches_json"
