#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Put a checkout in the same state the CI jobs `typecheck reference
# implementation` and `test reference implementation shard N` start from, then
# optionally run one command in that state.
#
# Why this exists: a shell's default Node and pnpm are not CI's, and the test
# tree needs build output that `pnpm install --frozen-lockfile` alone does not make. On a machine with
# Node 26 / another pnpm, or on a fresh worktree with no `dist/` folders, the
# typecheck reports errors and whole shards exit 1, although CI is
# green on the same commit. That reads as a red base branch. It is not: it is a
# different environment. Run this script first and "red on my machine" means the
# same as "red in CI".
#
# What it does, in CI's order (.github/workflows/reference-implementation.yml):
#   1. require the Node version the workflow pins, loaded through nvm;
#   2. in CI, `pnpm install --frozen-lockfile`; locally, reuse provisioned dependencies;
#   3. build connector-protocol, collector-runtime, read-core, mcp-server and
#      cli, which the reference implementation imports from `dist/`;
#   4. install Patchright's Chromium;
#   5. build apps/console (composed-origin.test.ts needs it built).
# Every step prints a line first. A wrong Node, or a wrong pnpm, stops the script.
#
# PostgreSQL tests: they run only against the dedicated listener's address
# (reference-implementation/test/helpers/dedicated-postgres-test-url.ts): scheme
# `postgresql://` (not `postgres://`), host 127.0.0.1, port 55447, user
# `postgres`, no query string, database `pdpp_test` or a per-file
# `pdpp_test_..._<8 hex>_<counter>` name. With PDPP_TEST_POSTGRES_URL unset the
# tests skip. With it set to anything else the test file now fails, naming the
# rule broken. Do not write the URL by hand.
# `--postgres` runs COMMAND the way `pnpm run test:postgres` does: a disposable
# cluster from test-sandbox, the databases and URL made by
# reference-implementation/scripts/test-postgres-private.sh (which runs
# scripts/provision-test-database.ts), PDPP_TEST_PROFILE=postgres. It then
# FAILS, whatever COMMAND's own exit code, if any test reported a skip whose
# reason names PostgreSQL: a PostgreSQL run that skipped PostgreSQL tests proved
# less than it says. It needs systemd-run, bubblewrap and PostgreSQL with
# pgvector (see scripts/test-sandbox/README.md; test-postgres-private.sh explains
# PDPP_TEST_PGVECTOR_ROOT when the server has no pgvector). TEST_SANDBOX_PG
# picks the server version (default 18).
#
# Usage:
#   scripts/ci/setup-ci-env.sh [--skip-install] [--skip-console] [--postgres] [-- COMMAND...]
# Examples:
#   scripts/ci/setup-ci-env.sh -- pnpm --dir reference-implementation run typecheck
#   scripts/ci/setup-ci-env.sh --skip-install --skip-console -- \
#     env PDPP_TEST_PROFILE=memory-default PDPP_TEST_SHARD_INDEX=3 PDPP_TEST_SHARD_COUNT=5 \
#     PDPP_OWNER_PASSWORD=reference-implementation-ci TEST_SANDBOX_DISABLE=1 \
#     pnpm --dir reference-implementation run test
#   scripts/ci/setup-ci-env.sh --skip-install --skip-console --postgres -- \
#     node --import tsx --test test/search-index-repair-correctness.postgres.test.ts
# (the COMMAND of a --postgres run starts in reference-implementation/).
# Without COMMAND it prints the PATH line to use in your own shell.
# Other test runs on the same host make timing-sensitive tests slower; hold
# ~/.tmp/suite.lock (`flock ~/.tmp/suite.lock COMMAND`) so only one suite runs.
set -euo pipefail

skip_install=0
skip_console=0
postgres=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-install) skip_install=1 ;;
    --skip-console) skip_console=1 ;;
    --postgres) postgres=1 ;;
    --) shift; break ;;
    *) echo "setup-ci-env: unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

step() { echo "setup-ci-env: $*"; }
die() { echo "setup-ci-env: ERROR: $*" >&2; exit 1; }

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# `pnpm install --frozen-lockfile` deletes and rewrites node_modules. In the main clone, or in a folder
# whose node_modules is a symlink into another checkout, that rewrites an install
# other worktrees share. Only a helper's own worktree or a container is safe.
if [[ -d "${repo_root}/.git" ]]; then
  die "${repo_root} is a main clone, and its node_modules is shared by the worktrees made from it, so running here would rewrite a shared install; run this in your own worktree (git worktree add) or in a container"
fi
if [[ "${CI:-}" != "true" && "${CI:-}" != "1" ]]; then
  [[ -d "${repo_root}/node_modules/.bin" ]] || die "dependencies are not provisioned: run pnpm install --frozen-lockfile explicitly in your worktree or container before running this helper"
  skip_install=1
fi
if [[ "${skip_install}" -eq 0 ]]; then
  linked="$(find "${repo_root}" -name node_modules -type l -not -path '*/node_modules/*' -print -quit)"
  [[ -z "${linked}" ]] || die "${linked} is a symlink to another checkout's install, so pnpm install --frozen-lockfile would rewrite a shared install; remove the symlink (unlink) and run again, or pass --skip-install"
fi

workflow="${repo_root}/.github/workflows/reference-implementation.yml"
[[ -f "${workflow}" ]] || die "missing ${workflow}"

# The workflow is the one place the version is written down.
want_node="$(grep -m1 -E '^\s*node-version:' "${workflow}" | sed -E 's/.*node-version:\s*"?([0-9][0-9.]*)"?.*/\1/')"
[[ "${want_node}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not read node-version from ${workflow}"

export NVM_DIR="${NVM_DIR:-${HOME}/.nvm}"
[[ -s "${NVM_DIR}/nvm.sh" ]] || die "nvm not found at ${NVM_DIR}; install nvm, or put Node ${want_node} first on PATH"
# nvm.sh is not written for `set -u`.
set +u
# shellcheck disable=SC1091
. "${NVM_DIR}/nvm.sh" --no-use
nvm install "${want_node}" >/dev/null
# `nvm use` only swaps an existing nvm entry in PATH, so a Node from mise, volta
# or a shim earlier in PATH would still win. Put the pinned Node first.
node_bin="$(dirname "$(nvm which "${want_node}")")"
set -u
export PATH="${node_bin}:${PATH}"
hash -r

got_node="$(node --version)"
[[ "${got_node}" == "v${want_node}" ]] || die "Node is ${got_node}, CI uses v${want_node}"
# pnpm comes from Corepack, which ships with Node, at the version package.json pins.
step "corepack enable (pnpm at the version package.json pins)"
corepack enable
want_pnpm="$(node -p "require('${repo_root}/package.json').packageManager.replace(/^pnpm@/, '')")"
got_pnpm="$(cd "${repo_root}" && pnpm --version)"
[[ "${got_pnpm}" == "${want_pnpm}" ]] || die "pnpm is ${got_pnpm}, package.json pins ${want_pnpm}"
step "node ${got_node}, pnpm ${got_pnpm} (CI's pair)"

cd "${repo_root}"
if [[ "${skip_install}" -eq 0 ]]; then
  step "pnpm install --frozen-lockfile"
  pnpm install --frozen-lockfile
else
  step "skipping pnpm install --frozen-lockfile"
fi

# Same order as the workflow's "Run install lifecycle scripts" step.
for pkg in packages/connector-protocol packages/collector-runtime \
  reference-implementation/vendor/read-core reference-implementation/vendor/mcp-server \
  reference-implementation/vendor/cli; do
  step "build ${pkg}"
  pnpm --dir "${pkg}" run build
done

step "install Patchright Chromium"
pnpm exec patchright install chromium

if [[ "${skip_console}" -eq 0 ]]; then
  step "build apps/console"
  NEXT_TELEMETRY_DISABLED=1 pnpm --dir apps/console run build
else
  step "skipping apps/console build"
fi

if [[ $# -eq 0 ]]; then
  step "ready. In your shell: export PATH=\"${node_bin}:\$PATH\""
  exit 0
fi
if [[ "${postgres}" -eq 0 ]]; then
  step "running: $*"
  exec "$@"
fi

# The runner and the test files print the skip reason with the test name; a
# skipped test is named by an event field ("skip":"...") or a `# SKIP` / `(skipped: ...)` line.
log="$(mktemp "${HOME}/.tmp/setup-ci-env-postgres.XXXXXX")"
step "running with a sandbox PostgreSQL: $* (output also in ${log})"
set +e
(
  cd reference-implementation
  ../scripts/test-sandbox/test-sandbox --pg "${TEST_SANDBOX_PG:-18}" --pg-env PDPP_TEST_SANDBOX_PG_URL \
    --cpu 800 --mem 16G -- scripts/test-postgres-private.sh "$@"
) 2>&1 | tee "${log}"
status="${PIPESTATUS[0]}"
set -e
skipped="$(grep -aiE '"skip":|# SKIP|\(skipped:' "${log}" | grep -aiE 'postgres|PDPP_TEST_PG' || true)"
if [[ -n "${skipped}" ]]; then
  echo "setup-ci-env: ERROR: PostgreSQL tests were skipped (the run is not a PostgreSQL run):" >&2
  echo "${skipped}" | head -20 >&2
  exit 1
fi
exit "${status}"
