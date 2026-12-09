#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Checks that setup-ci-env.sh refuses to run where `pnpm install --frozen-lockfile` would rewrite an
# install other checkouts share: in a main clone, and in a folder whose
# node_modules (root or a workspace's) is a symlink. Each case copies the script
# into a throwaway tree, so nothing real is touched and no install runs.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d "${HOME}/.tmp/setup-ci-env-test.XXXXXX")"
fails=0
export CI=true

make_tree() { # name -> tree with the script copied in
  mkdir -p "${work}/$1/scripts/ci"
  cp "${here}/setup-ci-env.sh" "${work}/$1/scripts/ci/setup-ci-env.sh"
}
expect_refusal() { # name, expected text, args...
  local name="$1" text="$2"; shift 2
  local out
  if out="$(bash "${work}/${name}/scripts/ci/setup-ci-env.sh" "$@" 2>&1)"; then
    echo "FAIL ${name}: ran, expected a refusal"; fails=$((fails + 1)); return
  fi
  if [[ "${out}" != *"${text}"* ]]; then
    echo "FAIL ${name}: refused, but the message lacks '${text}': ${out}"; fails=$((fails + 1)); return
  fi
  echo "ok   ${name}: ${out##*ERROR: }" | cut -c1-160
}

make_tree main-clone; mkdir "${work}/main-clone/.git"
expect_refusal main-clone "is a main clone"
expect_refusal main-clone "is a main clone" --skip-install

make_tree root-link; mkdir "${work}/elsewhere"; ln -s "${work}/elsewhere" "${work}/root-link/node_modules"
expect_refusal root-link "is a symlink to another checkout"

make_tree workspace-link; mkdir -p "${work}/workspace-link/reference-implementation"
ln -s "${work}/elsewhere" "${work}/workspace-link/reference-implementation/node_modules"
expect_refusal workspace-link "is a symlink to another checkout"

make_tree local-unprovisioned
(
  unset CI
  expect_refusal local-unprovisioned "dependencies are not provisioned"
  expect_refusal local-unprovisioned "dependencies are not provisioned" --skip-install
  [[ "${fails}" -eq 0 ]]
) || fails=$((fails + 1))

# Cleanup: only the symlinks and files this script made, by exact path.
unlink "${work}/root-link/node_modules"
unlink "${work}/workspace-link/reference-implementation/node_modules"
echo "throwaway tree left for you to delete: ${work}"
[[ "${fails}" -eq 0 ]] || { echo "${fails} case(s) failed"; exit 1; }
echo "all refusal cases pass"
