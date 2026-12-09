#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Checks gate-once.sh in a throwaway git repository: concurrent callers run the
# command once, a pass is reused, a failure is shared only with the callers that
# waited, a dirty tree stores nothing, a signal stores nothing, and a different
# command gets its own result. Needs git and flock; touches nothing else.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "${HOME}/.tmp"
work="$(mktemp -d "${HOME}/.tmp/gate-once-test.XXXXXX")"
trap 'rm -rf "$work"' EXIT
export DC_GATE_CACHE="${work}/cache" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
fails=0
check() { # name, condition result (0 = ok), detail
  if [[ "$2" -eq 0 ]]; then echo "ok   $1"; else echo "FAIL $1: ${3:-}"; fails=$((fails + 1)); fi
}

repo="${work}/repo"; mkdir "$repo"; cd "$repo"
git init -q -b main .; git config user.email t@example.com; git config user.name t
echo '{"lockfileVersion":3}' >package-lock.json; echo a >file.txt
git add . && git -c commit.gpgsign=false commit -q -m init
gate="${here}/gate-once.sh"
count() { wc -l <"${work}/runs" 2>/dev/null || echo 0; }
: >"${work}/runs"

# 1. Two concurrent callers run a slow command once and both get its output and exit code.
slow=(bash -c 'echo run >>"$1"; sleep 2; echo gate-output; exit 0' _ "${work}/runs")
"$gate" -- "${slow[@]}" >"${work}/o1" 2>"${work}/e1" & p1=$!
sleep 0.5
"$gate" -- "${slow[@]}" >"${work}/o2" 2>"${work}/e2" & p2=$!
wait "$p1"; r1=$?; wait "$p2"; r2=$?
check "concurrent callers: command ran once" "$(( $(count) == 1 ? 0 : 1 ))" "ran $(count) times"
check "concurrent callers: both exit 0" "$(( r1 + r2 ))"
check "concurrent callers: both see the log" "$(grep -q gate-output "${work}/o1" && grep -q gate-output "${work}/o2"; echo $?)"
check "second caller says it waited" "$(grep -q 'waiting for it' "${work}/e2"; echo $?)"

# 2. A later caller reuses a pass.
"$gate" -- "${slow[@]}" >"${work}/o3" 2>"${work}/e3"
check "later caller: pass reused" "$(( $(count) == 1 ? 0 : 1 ))" "ran $(count) times"
check "later caller: reuse is announced" "$(grep -q 'reusing the result' "${work}/e3"; echo $?)"

# 3. --rerun runs again.
"$gate" --rerun -- "${slow[@]}" >/dev/null 2>&1
check "--rerun runs again" "$(( $(count) == 2 ? 0 : 1 ))" "ran $(count) times"

# 4. A failure is shared with the waiter, not with a caller that comes later.
: >"${work}/runs"
bad=(bash -c 'echo run >>"$1"; sleep 2; echo boom; exit 3' _ "${work}/runs")
"$gate" -- "${bad[@]}" >/dev/null 2>&1 & p1=$!
sleep 0.5
set +e; "$gate" -- "${bad[@]}" >/dev/null 2>&1; w=$?; wait "$p1"; r=$?; set -e
check "failure: waiter gets exit 3" "$(( w == 3 ? 0 : 1 ))" "got ${w}"
check "failure: command ran once for both" "$(( $(count) == 1 ? 0 : 1 ))" "ran $(count) times"
set +e; "$gate" -- "${bad[@]}" >/dev/null 2>&1; l=$?; set -e
check "failure: a later caller runs it again" "$(( l == 3 && $(count) == 2 ? 0 : 1 ))" "exit ${l}, ran $(count) times"

# 5. A different command has its own result.
: >"${work}/runs"
other=(bash -c 'echo run >>"$1"; true' _ "${work}/runs")
"$gate" -- "${other[@]}" >/dev/null 2>&1; "$gate" -- "${other[@]}" >/dev/null 2>&1
check "same command twice: once" "$(( $(count) == 1 ? 0 : 1 ))" "ran $(count) times"
other2=(bash -c 'echo run >>"$1"; true #2' _ "${work}/runs")
"$gate" -- "${other2[@]}" >/dev/null 2>&1
check "different command: runs" "$(( $(count) == 2 ? 0 : 1 ))" "ran $(count) times"

# 6. Same tree on another commit shares the result; a changed tree does not.
git -c commit.gpgsign=false commit -q --allow-empty -m "same tree, new commit"
"$gate" -- "${other[@]}" >/dev/null 2>&1
check "same tree, new commit: reused" "$(( $(count) == 2 ? 0 : 1 ))" "ran $(count) times"
echo b >>file.txt; git -c commit.gpgsign=false commit -q -am "new tree"
"$gate" -- "${other[@]}" >/dev/null 2>&1
check "changed tree: runs" "$(( $(count) == 3 ? 0 : 1 ))" "ran $(count) times"

# 7. A dirty tree runs the command directly and stores nothing.
before="$(find "$DC_GATE_CACHE" -name result | wc -l)"
echo dirt >>file.txt
"$gate" -- "${other[@]}" >/dev/null 2>"${work}/ed"; "$gate" -- "${other[@]}" >/dev/null 2>&1
after="$(find "$DC_GATE_CACHE" -name result | wc -l)"
check "dirty tree: runs every time" "$(( $(count) == 5 ? 0 : 1 ))" "ran $(count) times"
check "dirty tree: stores nothing" "$(( before == after ? 0 : 1 ))" "${before} -> ${after}"
check "dirty tree: says so" "$(grep -q 'differs from HEAD' "${work}/ed"; echo $?)"
git checkout -q file.txt
echo new >untracked.txt
"$gate" -- "${other[@]}" >/dev/null 2>&1
check "untracked file counts as dirty" "$(( $(count) == 6 ? 0 : 1 ))" "ran $(count) times"
rm untracked.txt

# 8. A signal stops the run and stores nothing.
hang=(bash -c 'sleep 30')
before="$(find "$DC_GATE_CACHE" -name result | wc -l)"
"$gate" -- "${hang[@]}" >/dev/null 2>&1 & p1=$!
sleep 1; kill -TERM "$p1"; set +e; wait "$p1"; rc=$?; set -e
pkill -f "sleep 30" 2>/dev/null || true
after="$(find "$DC_GATE_CACHE" -name result | wc -l)"
check "signal: exits 130" "$(( rc == 130 ? 0 : 1 ))" "exit ${rc}"
check "signal: nothing stored" "$(( before == after ? 0 : 1 ))" "${before} -> ${after}"

echo
[[ "$fails" -eq 0 ]] && echo "gate-once tests passed" || { echo "${fails} gate-once test(s) failed"; exit 1; }
