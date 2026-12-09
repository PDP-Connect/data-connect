#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Run a heavy check once per commit, however many lanes ask for it.
#
# Several lanes that check the same commit used to start the same typecheck and
# test run each, dozens at once. This wrapper runs the command for the first
# caller. Every other caller on the same commit waits for that run, then gets
# its exit code and its log. Nothing is run twice.
#
# Usage:
#   scripts/dev/gate-once.sh [--rerun] [--] COMMAND [ARG...]
# Examples:
#   scripts/dev/gate-once.sh -- npm test
#   scripts/dev/gate-once.sh -- npm run typecheck
#   scripts/dev/gate-once.sh --rerun -- npm test     # ignore a stored result
# A lane's own gate script should end with `exec scripts/dev/gate-once.sh -- <gate>`.
#
# The result is stored under ${DC_GATE_CACHE:-~/.cache/dc-gate}/<key>/ (log,
# result). The key is a hash of:
#   - the tree of HEAD (`git rev-parse HEAD^{tree}`): identical content gives the
#     same key on any branch or worktree, whatever the commit message;
#   - the committed lockfiles (the dependency set the run used);
#   - the command and the folder it runs in;
#   - the Node version and the platform.
# The environment is NOT part of the key: do not put a variable that changes the
# result (a database URL, a test shard) outside the command; write it as
# `env NAME=value command` so the key sees it.
#
# When the work tree differs from HEAD (a change not committed, or a new file
# not ignored), the key would not describe what runs, so the wrapper runs the
# command directly and stores nothing.
#
# What is stored and reused:
#   - a pass is reused by any later caller, until it ages out;
#   - a failure is reused only by the callers that waited for that run. A caller
#     that comes later runs the gate again, so a flaky or fixed failure does not
#     stick (Bazel does the same: it does not cache failed actions);
#   - a run stopped by a signal stores nothing; the next caller runs it.
# A caller that is killed while it waits leaves the run alone. If the running
# caller dies, the kernel drops its lock and the next waiter runs the gate.
#
# Environment: DC_GATE_CACHE (folder), DC_GATE_KEEP_DAYS (default 14; older keys
# are removed), GATE_ONCE_RERUN=1 (same as --rerun).
set -euo pipefail

say() { echo "[gate-once] $*" >&2; }

rerun="${GATE_ONCE_RERUN:-0}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --rerun) rerun=1 ;;
    --) shift; break ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed 's/^# \{0,1\}//; /^set -euo/d'; exit 0 ;;
    -*) echo "gate-once: unknown option: $1" >&2; exit 2 ;;
    *) break ;;
  esac
  shift
done
[[ $# -gt 0 ]] || { echo "gate-once: no command given" >&2; exit 2; }

command -v flock >/dev/null || { echo "gate-once: needs flock (Linux)" >&2; exit 2; }
if [[ -n "$(git status --porcelain --untracked-files=normal 2>/dev/null)" ]] || ! tree="$(git rev-parse 'HEAD^{tree}' 2>/dev/null)"; then
  say "work tree differs from HEAD (or not a git checkout): running without a stored result"
  exec "$@"
fi

cache="${DC_GATE_CACHE:-${HOME}/.cache/dc-gate}"
cmd="$(printf '%q ' "$@")"
key="$(
  {
    echo "tree=${tree}"
    echo "locks=$(git ls-files -s -- '*pnpm-lock.yaml' '*package-lock.json' | sha256sum | cut -c1-64)"
    echo "prefix=$(git rev-parse --show-prefix)"
    echo "cmd=${cmd}"
    echo "node=$(node --version 2>/dev/null || echo none) $(uname -sm)"
  } | sha256sum | cut -c1-32
)"
dir="${cache}/${key}"
mkdir -p "$dir"
find "$cache" -mindepth 1 -maxdepth 1 -type d -mtime "+${DC_GATE_KEEP_DAYS:-14}" -exec rm -rf {} + 2>/dev/null || true

exec 9>>"${dir}/lock"
waited=0
if ! flock -n 9; then
  waited=1
  say "this gate is already running on tree ${tree:0:12}; waiting for it (log: ${dir}/log.part)"
  until flock -w 60 9; do say "still waiting"; done
fi

if [[ -f "${dir}/result" && "$rerun" -ne 1 ]]; then
  code="$(sed -n 's/^exit=//p' "${dir}/result")"
  if [[ "$code" == 0 || "$waited" -eq 1 ]]; then
    say "reusing the result of a finished run (exit ${code}, $(sed -n 's/^finished=//p' "${dir}/result")): ${cmd}"
    touch "$dir"
    cat "${dir}/log"
    exit "$code"
  fi
fi

say "running once for tree ${tree:0:12}: ${cmd}"
rm -f "${dir}/result" "${dir}/log" "${dir}/log.part"
interrupted=0
set -m
( set -o pipefail; "$@" </dev/null 2>&1 9>&- | tee "${dir}/log.part" 9>&- ) &
child=$!
stop() { interrupted=1; kill -TERM -- "-${child}" 2>/dev/null || true; }
trap stop INT TERM HUP
code=0
wait "$child" || code=$?
if [[ "$interrupted" -eq 1 ]]; then wait "$child" 2>/dev/null || true; fi
trap - INT TERM HUP

if [[ "$interrupted" -eq 1 ]]; then
  say "stopped by a signal: nothing stored"
  rm -f "${dir}/log.part"
  exit 130
fi
mv "${dir}/log.part" "${dir}/log"
printf 'exit=%s\nfinished=%s\ncommand=%s\ntree=%s\n' "$code" "$(date -u +%FT%TZ)" "$cmd" "$tree" >"${dir}/result.tmp"
mv "${dir}/result.tmp" "${dir}/result"
exit "$code"
