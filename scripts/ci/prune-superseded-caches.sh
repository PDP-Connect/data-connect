#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Print the Actions cache entries on refs/heads/integration that newer entries replaced, as
# "ID<TAB>KEY" lines. Delete by ID: one key can hold several versions (a version is the key
# plus the cached paths, and the Windows release job caches package downloads from a Dev Drive
# path under the same key as other jobs), and deleting by key would remove all of them.
#
# Entries are grouped by family and version. Each group keeps two entries: the newest saved,
# which a restore by prefix picks, and the most recently used, which current builds read by
# exact key. A family is a key without the hash that changes from one save to the next:
#   - Console build cache (next-build-cache-vN-...-LOCKHASH-SOURCEHASH): each integration merge
#     saves a new source hash. Builds restore the exact key or the newest entry under the
#     lockfile's prefix, and Next's compiler cache stays valid when it is older. Any other
#     entry is deleted once no build has used it for an hour, so a build that restored it
#     moments before the list keeps it. Entries for other lockfiles are their own family, so a pull request based on
#     an older lockfile keeps its cache.
#   - package download and installed-package caches (pnpm-store-vN-..., node-cache-... from
#     before the move to pnpm, node-modules-vN-..., scene-node-modules-vN-...): the lockfile hash changes. Any other entry is deleted only
#     after 24 hours unused. Pull requests read the
#     current lockfile's entries all day, so a late save of an older lockfile cannot outlast
#     them, and a pull request still on the previous lockfile keeps its cache meanwhile.
# "Used" is the later of the save and the last read. Keeping only the newest saved would let
# an older run that saves late displace the entry current builds read.
# A delete that races a restore costs that build a cache miss, not a failure: actions/cache
# treats a failed restore as a miss.
# Other caches (the Rust caches manage their own keys) on integration are never printed.
#
# A pull request's copy of an entry integration also holds (same key and version) is printed
# too, whatever the family. A pull request's restore finds integration's entry by the same
# exact key, so the copy only takes space, and while the repository is over its limit
# GitHub evicts integration's caches to make room for such copies. A pull request based on
# another branch (main) loses that copy and misses once.
#
# Usage: prune-superseded-caches.sh CACHES_JSON [NOW]
#   CACHES_JSON: the body of GET /repos/{repo}/actions/caches, or an array of its entries.
#   NOW: an ISO 8601 time, for tests. Defaults to the current time.
set -euo pipefail
caches_json=${1:?usage: prune-superseded-caches.sh CACHES_JSON [NOW]}
now=${2:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}

jq -r --arg now "$now" '
  def ishash: test("^[0-9a-f]{16,}$");
  def strip_hashes: until(length == 0 or (.[-1] | ishash | not); .[:-1]);
  def epoch: sub("\\.[0-9]+"; "") | fromdateiso8601;
  def family:
    [splits("-")] as $parts
    | if (.|startswith("next-build-cache-v")) and ($parts[-1] | ishash)
      then $parts[:-1] | join("-")
      else $parts | strip_hashes | join("-") end;
  ($now | epoch) as $now_s
  | (if type == "array" then . else .actions_caches end)
  | . as $all
  | ([$all[] | select(.ref == "refs/heads/integration") | "\(.key) \(.version // "")"]
     | map({key: ., value: true}) | from_entries) as $on_integration
  | ($all[]
     | select(.ref | startswith("refs/pull/"))
     | select($on_integration["\(.key) \(.version // "")"])
     | "\(.id)\t\(.key)"),
    ($all
  | map(select(.ref == "refs/heads/integration"))
  | map(select(.key | test("^(next-build-cache-v[0-9]+|pnpm-store-v[0-9]+|node-cache|node-modules-v[0-9]+|scene-node-modules-v[0-9]+)-")))
  | map(. + {group: ((.key | family) + " " + (.version // "")),
             created: (.created_at | epoch),
             used: ([.created_at, (.last_accessed_at // .created_at)] | map(epoch) | max)})
  | group_by(.group)[]
  | (max_by(.created).id) as $newest
  | sort_by(.used)
  | .[:-1][]
  | select(.id != $newest)
  | select($now_s - .used > (if (.key | startswith("next-build-cache-v")) then 3600 else 24 * 3600 end))
  | "\(.id)\t\(.key)")
' "$caches_json"
