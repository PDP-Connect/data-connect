#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Checks link-dependencies.sh against a throwaway repository with one local
# dependency (no network): the first worktree installs once, the second links
# without calling npm, the linked files cannot be written in place, an install in
# one worktree leaves the pool and the other worktree alone, --verify notices a
# changed pool file, and a folder with its own lockfile gets its own entry.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "${HOME}/.tmp"
work="$(mktemp -d "${HOME}/.tmp/link-deps-test.XXXXXX")"
trap 'rm -rf "$work"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export DC_DEP_POOL="${work}/pool" DC_NPM_CI_FLAGS="--offline --no-audit --no-fund"
fails=0
check() { if [[ "$2" -eq 0 ]]; then echo "ok   $1"; else echo "FAIL $1: ${3:-}"; fails=$((fails + 1)); fi; }

# One real npm, wrapped so the test can count its `ci` calls.
real_npm="$(command -v npm)"
mkdir "${work}/bin"
printf '#!/usr/bin/env bash\n[[ "${1:-}" == ci ]] && echo ci >>"%s/npm-ci-calls"\nexec "%s" "$@"\n' "$work" "$real_npm" >"${work}/bin/npm"
chmod +x "${work}/bin/npm"
export PATH="${work}/bin:${PATH}"
ci_calls() { wc -l <"${work}/npm-ci-calls" 2>/dev/null || echo 0; }

# A dependency packed as a tarball, so `npm ci` extracts real files offline.
mkdir "${work}/dep"; (cd "${work}/dep" && echo '{"name":"dep","version":"1.0.0","main":"index.js"}' >package.json && echo 'module.exports = 1' >index.js && "$real_npm" pack --silent >/dev/null)
repo="${work}/repo"; mkdir "${repo}" "${repo}/sub"; cd "$repo"
cp "${work}/dep/dep-1.0.0.tgz" .
git init -q -b main .; git config user.email t@example.com; git config user.name t
for d in . sub; do
  rel="$([[ "$d" == . ]] && echo . || echo ..)"
  (cd "$d" && echo '{"name":"fixture","version":"1.0.0","private":true,"dependencies":{"dep":"file:'"${rel}"'/dep-1.0.0.tgz"}}' >package.json \
    && "$real_npm" install --offline --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 && rm -rf node_modules)
done
printf 'node_modules\n' >.gitignore
git add . && git -c commit.gpgsign=false commit -q -m init
git worktree add -q "${work}/wt-a" -b a; git worktree add -q "${work}/wt-b" -b b
link="${here}/link-dependencies.sh"

"$link" "${work}/wt-a" >"${work}/out-a" 2>&1 || { cat "${work}/out-a"; exit 1; }
check "first worktree: one npm ci" "$(( $(ci_calls) == 1 ? 0 : 1 ))" "ran $(ci_calls) times"
"$link" "${work}/wt-b" >"${work}/out-b" 2>&1 || { cat "${work}/out-b"; exit 1; }
check "second worktree: no npm ci" "$(( $(ci_calls) == 1 ? 0 : 1 ))" "ran $(ci_calls) times"
check "second worktree: says it linked" "$(grep -q 'without installing' "${work}/out-b"; echo $?)"

a="${work}/wt-a/node_modules/dep/index.js"; b="${work}/wt-b/node_modules/dep/index.js"
check "both worktrees share one file" "$([[ "$(stat -c %i "$a")" == "$(stat -c %i "$b")" ]]; echo $?)"
check "pooled file has three names" "$([[ "$(stat -c %h "$b")" == 3 ]]; echo $?)" "links: $(stat -c %h "$b")"
check "folders are not shared" "$([[ "$(stat -c %i "$(dirname "$a")")" != "$(stat -c %i "$(dirname "$b")")" ]]; echo $?)"
if [[ "$(id -u)" -ne 0 ]]; then
  if (echo 'module.exports = 2' >>"$b") 2>/dev/null; then check "in-place write is refused" 1 "write succeeded"; else check "in-place write is refused" 0; fi
fi

# Reinstalling in one worktree must not touch the pool or the other worktree.
# shellcheck disable=SC2086
(cd "${work}/wt-a" && npm ci $DC_NPM_CI_FLAGS >/dev/null 2>&1)
check "npm ci in a linked worktree: pool intact" "$("$link" --verify "${work}/wt-b" >/dev/null 2>&1; echo $?)"
check "npm ci in a linked worktree: other worktree intact" "$([[ "$(cat "$b")" == 'module.exports = 1' ]]; echo $?)"
check "npm ci in a linked worktree: file now its own" "$([[ "$(stat -c %i "$a")" != "$(stat -c %i "$b")" ]]; echo $?)"

# Replacing a file (the way npm does) is allowed and leaves the pool alone.
rm "$b"; echo 'module.exports = 3' >"$b"
check "replace a file: pool intact" "$("$link" --verify "${work}/wt-b" >/dev/null 2>&1; echo $?)"

# A pool file changed behind the script's back is reported.
entry="$(find "$DC_DEP_POOL" -maxdepth 1 -name 'lock-*-root-*' -print -quit)"
f="${entry}/tree/node_modules/dep/index.js"
chmod u+w "$f"; echo '// tampered' >>"$f"
if "$link" --verify "${work}/wt-b" >"${work}/out-v" 2>&1; then check "--verify notices a changed pool file" 1; else check "--verify notices a changed pool file" "$(grep -q 'POOL ENTRY CHANGED' "${work}/out-v"; echo $?)"; fi

# A folder with its own lockfile gets its own entry, and the root entry does not own it.
rm -rf "${work}/wt-b/node_modules"; rm -rf "$entry"
"$link" --with sub "${work}/wt-b" >"${work}/out-s" 2>&1 || { cat "${work}/out-s"; exit 1; }
check "--with: sub folder installed" "$([[ -f "${work}/wt-b/sub/node_modules/dep/index.js" ]]; echo $?)"
check "--with: two entries" "$([[ "$(find "$DC_DEP_POOL" -maxdepth 1 -name 'lock-*' -type d | wc -l)" == 2 ]]; echo $?)"
check "root entry does not own sub/node_modules" "$([[ ! -e "$(find "$DC_DEP_POOL" -maxdepth 1 -name 'lock-*-root-*' -print -quit)/tree/sub" ]]; echo $?)"

# An existing install is left alone unless --replace is given.
"$link" "${work}/wt-b" >"${work}/out-p" 2>&1
check "existing node_modules is kept" "$(grep -q 'left as is' "${work}/out-p"; echo $?)"

# A folder with a pnpm-lock.yaml is installed by pnpm itself and never pooled.
printf '#!/usr/bin/env bash\necho "$*" >>"%s/pnpm-calls"\nif [[ "$1" == install ]]; then mkdir -p node_modules; fi\n' "$work" >"${work}/bin/pnpm"
chmod +x "${work}/bin/pnpm"
prepo="${work}/prepo"; mkdir "$prepo"
(cd "$prepo" && git init -q -b main . && git config user.email t@example.com && git config user.name t \
  && echo '{"name":"p","version":"1.0.0","private":true}' >package.json && echo "lockfileVersion: '9.0'" >pnpm-lock.yaml \
  && printf 'node_modules\n' >.gitignore && git add . && git -c commit.gpgsign=false commit -q -m init)
rm -rf "$DC_DEP_POOL"
"$link" "$prepo" >"${work}/out-pnpm" 2>&1 || { cat "${work}/out-pnpm"; exit 1; }
check "pnpm project: one frozen install" "$([[ "$(cat "${work}/pnpm-calls")" == "install --frozen-lockfile" ]]; echo $?)"
check "pnpm project: nothing pooled" "$([[ -z "$(find "$DC_DEP_POOL" -maxdepth 1 -name 'lock-*' 2>/dev/null)" ]]; echo $?)"
"$link" "$prepo" >"${work}/out-pnpm2" 2>&1
check "pnpm project: existing node_modules is kept" "$(grep -q 'left as is' "${work}/out-pnpm2"; echo $?)"

pkg="$prepo/packages/connector-protocol"
mkdir -p "$pkg"
printf '{"scripts":{"build":"true"}}\n' >"$pkg/package.json"
"$link" --build "$prepo" >"${work}/out-pnpm-build" 2>&1 || { cat "${work}/out-pnpm-build"; exit 1; }
check "pnpm project: --build uses pnpm" "$(grep -Fxq -- "--dir $pkg run build" "${work}/pnpm-calls"; echo $?)"

echo
[[ "$fails" -eq 0 ]] && echo "link-dependencies tests passed" || { echo "${fails} link-dependencies test(s) failed"; exit 1; }
