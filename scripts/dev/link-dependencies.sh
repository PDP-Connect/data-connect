#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Give a worktree its dependencies without installing them again.
#
# `npm ci` writes about 2.3 GB per checkout. For a folder with a package-lock.json
# this script runs it once per lockfile, keeps the result in a pool, and
# hard-links the pool's files into every other worktree that has the same
# lockfile. A second worktree costs directory entries, not file bytes, and
# seconds, not minutes.
#
# A folder with a pnpm-lock.yaml needs no pool: pnpm keeps one content store for
# the whole machine and hard-links each package from it into every
# node_modules/.pnpm, so `pnpm install --frozen-lockfile` in a second worktree
# already costs links, not bytes. For those folders this script runs that
# install (unless node_modules is present and --replace is not given).
#
# Usage:
#   scripts/dev/link-dependencies.sh [options] [WORKTREE]
#     --with DIR[,DIR...]  also handle these lockfile folders (for example e2e,
#                          release-tooling). The root install is always handled.
#     --all-locks          handle every package-lock.json and pnpm-lock.yaml in the tree
#     --replace            delete a node_modules the pool does not vouch for,
#                          then link or install through the pool (or reinstall, for pnpm)
#     --no-postinstall     skip the root `postinstall` script after linking
#     --build              build the workspace packages the way CI does
#     --verify             check that the pool files still match what was
#                          recorded when they were installed; change nothing
#   WORKTREE defaults to the current checkout.
#
# Environment:
#   DC_DEP_POOL       pool folder (default: .pool in the main clone). It must be
#                     on the same filesystem as the worktrees; hard links do not
#                     cross filesystems.
#   DC_NPM_CI_FLAGS   flags for the one `npm ci` (default: CI's flags).
#   DC_PNPM_FLAGS     flags added to `pnpm install --frozen-lockfile` (default: none).
#
# Pool entry name: lock-<md5 of the lockfile>-<folder>-<platform>-<arch>-node<major>.
# Native add-ons are built or downloaded for one Node ABI and one platform, so
# those are part of the key; a different Node gets its own entry.
#
# Why a hard link does not corrupt the pool: a hard link shares the file, not a
# copy, so a program that writes a file in place would change every worktree
# and the pool. The script makes every pooled file read-only, so an in-place
# write fails with "permission denied". Removing a file, replacing it, or
# running `npm ci` or `npm install` in the worktree only removes this
# worktree's link (npm removes and re-creates files; it does not write into
# them) and leaves the pool and other worktrees as they were. Folders are never
# shared, so a worktree can add or delete files in its own node_modules freely.
# --verify re-reads the pool and reports any file whose size or time changed.
# Running as root bypasses read-only files; the script warns then.
set -euo pipefail

die() { echo "link-dependencies: ERROR: $*" >&2; exit 1; }
say() { echo "link-dependencies: $*"; }
uses_pnpm() { [[ -f "$wt/$1/pnpm-lock.yaml" && ! -f "$wt/$1/package-lock.json" ]]; }

with_dirs=() all_locks=0 replace=0 postinstall=1 build=0 verify=0 target=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --with) [[ $# -ge 2 ]] || die "--with needs a value"; IFS=, read -r -a more <<<"$2"; with_dirs+=("${more[@]}"); shift ;;
    --all-locks) all_locks=1 ;;
    --replace) replace=1 ;;
    --no-postinstall) postinstall=0 ;;
    --build) build=1 ;;
    --verify) verify=1 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed 's/^# \{0,1\}//; /^set -euo/d'; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [[ -z "$target" ]] || die "one WORKTREE only"; target="$1" ;;
  esac
  shift
done

command -v flock >/dev/null && [[ "$(uname -s)" == Linux ]] || die "needs Linux (flock, GNU find, stat and cp)"
wt="$(git -C "${target:-.}" rev-parse --show-toplevel 2>/dev/null)" || die "${target:-.} is not in a git checkout"
common="$(cd "$wt" && cd "$(git rev-parse --git-common-dir)/.." && pwd)"
pool="${DC_DEP_POOL:-${common}/.pool}"
npm_flags="${DC_NPM_CI_FLAGS:---no-audit --no-fund --allow-git=all}"
pnpm_flags="${DC_PNPM_FLAGS:-}"
platform="$(node -p 'process.platform + "-" + process.arch + "-node" + process.versions.node.split(".")[0]')"

[[ "$(id -u)" -ne 0 ]] || say "WARNING: running as root; read-only files do not stop root from writing through a link"
mkdir -p "$pool"
[[ "$(stat -c %d "$pool")" == "$(stat -c %d "$wt")" ]] || die "pool ${pool} and worktree ${wt} are on different filesystems, so hard links are impossible; set DC_DEP_POOL to a folder on the worktree's filesystem"

# Lockfile folders to handle: the root, then the ones asked for.
dirs=(".")
if [[ "$all_locks" -eq 1 ]]; then
  while IFS= read -r lock; do d="$(dirname "$lock")"; [[ "$d" == "." ]] || dirs+=("$d"); done < <(git -C "$wt" ls-files '*package-lock.json' '*pnpm-lock.yaml')
fi
for d in "${with_dirs[@]}"; do d="${d%/}"; [[ "$d" == "." ]] || dirs+=("$d"); done
mapfile -t dirs < <(printf '%s\n' "${dirs[@]}" | awk '!seen[$0]++')

# node_modules folders an install in folder $1 owns: its own, and those of the
# workspaces it contains, but not those of another folder with its own lockfile.
owned_modules() {
  local dir="$1" other lock start="$1" pfx=""
  local prune=()
  [[ "$dir" != "." ]] || pfx="./"
  while IFS= read -r lock; do
    other="$(dirname "$lock")"
    [[ "$other" != "$dir" && "$other" != "." ]] || continue
    if [[ "$dir" == "." || "$other" == "$dir"/* ]]; then prune+=(-path "${pfx}${other}" -prune -o); fi
  done < <(git -C "$wt" ls-files '*package-lock.json')
  (cd "$wt" && find "$start" "${prune[@]}" -name node_modules -type d -prune -print | sed 's|^\./||' | sort -u)
}

manifest() { # tree folder -> one line per file: path, size, mtime
  (cd "$1" && find . -type f -printf '%P\t%s\t%T@\n' | LC_ALL=C sort)
}

exit_code=0
for dir in "${dirs[@]}"; do
  if uses_pnpm "$dir"; then
    # pnpm's store already shares package files across worktrees; no pool entry.
    if [[ "$verify" -eq 1 ]]; then say "${dir}: pnpm project; nothing pooled to verify"; continue; fi
    if [[ -e "$wt/$dir/node_modules" && "$replace" -eq 0 ]]; then
      say "${dir}: node_modules already present; left as is (use --replace to reinstall)"
      continue
    fi
    say "${dir}: pnpm install --frozen-lockfile (the pnpm store shares package files between worktrees)"
    # shellcheck disable=SC2086
    (cd "$wt/$dir" && pnpm install --frozen-lockfile $pnpm_flags)
    continue
  fi
  lock="$wt/$dir/package-lock.json"
  [[ -f "$lock" ]] || die "no package-lock.json or pnpm-lock.yaml in ${dir}"
  hash="$(md5sum "$lock" | cut -c1-32)"
  slug="$(echo "$dir" | sed 's|^\.$|root|; s|/|-|g')"
  entry="$pool/lock-${hash}-${slug}-${platform}"

  if [[ "$verify" -eq 1 ]]; then
    [[ -f "$entry/COMPLETE" ]] || { say "${dir}: no pool entry for this lockfile"; continue; }
    if [[ "$(manifest "$entry/tree" | sha256sum | cut -c1-64)" == "$(sed -n 's/^manifest-sha256=//p' "$entry/COMPLETE")" ]]; then
      say "${dir}: pool entry intact (${entry##*/})"
    else
      say "${dir}: POOL ENTRY CHANGED since install (${entry##*/}); delete it and relink the worktrees that use it"; exit_code=1
    fi
    continue
  fi

  mapfile -t modules < <(owned_modules "$dir")
  present=0
  for m in "${modules[@]}"; do [[ -e "$wt/$m" || -L "$wt/$m" ]] && present=1; done
  if [[ "$present" -eq 1 && "$replace" -eq 0 ]]; then
    say "${dir}: node_modules already present; left as is (use --replace to relink)"
    continue
  fi

  # Take the entry's lock: a second caller waits here while the first installs,
  # then links instead of installing.
  exec 8>>"$pool/.lock-${entry##*/}"
  flock 8
  if [[ ! -f "$entry/COMPLETE" ]]; then
    for m in "${modules[@]}"; do rm -rf "${wt:?}/${m:?}"; done
    say "${dir}: no pool entry for lockfile ${hash:0:8}; running npm ci once"
    # shellcheck disable=SC2086
    (cd "$wt/$dir" && npm ci $npm_flags)
    mapfile -t modules < <(owned_modules "$dir")
    [[ "${#modules[@]}" -gt 0 ]] || die "${dir}: npm ci made no node_modules"
    rm -rf "${entry}.tmp"; mkdir -p "${entry}.tmp/tree"
    for m in "${modules[@]}"; do
      mkdir -p "${entry}.tmp/tree/$(dirname "$m")"
      cp -al "$wt/$m" "${entry}.tmp/tree/$m"
    done
    # The one guard against in-place writes: no pooled file stays writable.
    find "${entry}.tmp/tree" -type f -perm /222 -exec chmod a-w {} +
    { echo "lockfile-md5=${hash}"; echo "folder=${dir}"; echo "platform=${platform}"; echo "npm=$(npm --version)"
      echo "created=$(date -u +%FT%TZ)"; echo "manifest-sha256=$(manifest "${entry}.tmp/tree" | sha256sum | cut -c1-64)"; } >"${entry}.tmp/COMPLETE"
    rm -rf "$entry"; mv "${entry}.tmp" "$entry"
    say "${dir}: installed and pooled (${entry##*/}); this worktree already shares it"
  else
    if [[ "$present" -eq 1 ]]; then for m in "${modules[@]}"; do rm -rf "${wt:?}/${m:?}"; done; fi
    linked=0; needs_post=1
    while IFS= read -r m; do
      [[ -d "$wt/$(dirname "$m")" ]] || { say "${dir}: skip ${m} (no ${m%/node_modules} folder in this checkout)"; continue; }
      cp -al "$entry/tree/$m" "$wt/$m"; linked=$((linked + 1))
    done < <(cd "$entry/tree" && find . -name node_modules -type d -prune -print | sed 's|^\./||' | sort)
    say "${dir}: linked ${linked} node_modules folders from ${entry##*/} without installing"
  fi
  flock -u 8; exec 8>&-

  # npm ci would also have run the root postinstall; a link does not.
  if [[ "$dir" == "." && "$postinstall" -eq 1 && "${needs_post:-0}" -eq 1 ]] && (cd "$wt" && node -e 'process.exit(require("./package.json").scripts?.postinstall ? 0 : 1)'); then (cd "$wt" && npm run --silent postinstall) || say "postinstall failed; the links are in place, run npm run postinstall to see why"; fi
done

if [[ "$build" -eq 1 && "$verify" -eq 0 ]]; then
  # CI's order (scripts/ci/setup-ci-env.sh). These write dist/ in the worktree, never node_modules.
  for pkg in packages/connector-protocol packages/collector-runtime \
    reference-implementation/vendor/read-core reference-implementation/vendor/mcp-server reference-implementation/vendor/cli; do
    [[ -f "$wt/$pkg/package.json" ]] || continue
    say "build ${pkg}"
    if uses_pnpm .; then
      pnpm --dir "$wt/$pkg" run build
    else
      npm --prefix "$wt/$pkg" run --silent build
    fi
  done
fi
exit "$exit_code"
