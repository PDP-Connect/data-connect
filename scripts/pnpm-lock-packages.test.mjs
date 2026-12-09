// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { lockPackages } from "./pnpm-lock-packages.mjs"

test("reads the project document, not the pinned pnpm document", () => {
  const lock = [
    "---",
    "lockfileVersion: '9.0'",
    "packages:",
    "  pnpm@12.26.0:",
    "    resolution: {integrity: sha512-pnpm}",
    "---",
    "lockfileVersion: '9.0'",
    "packages:",
    "",
    "  '@scope/name@file:vendor/x.tgz':",
    "    resolution: {integrity: sha512-abc, tarball: file:vendor/x.tgz}",
    "    version: 1.0.0",
    "",
    "  plain@1.2.3:",
    "    resolution: {integrity: sha512-def}",
    "",
    "snapshots:",
    "",
    "  after@9.9.9:",
    "    dependencies: {}",
    "",
  ].join("\n")
  const packages = lockPackages(lock)
  assert.deepEqual([...packages.keys()], [
    "@scope/name@file:vendor/x.tgz",
    "plain@1.2.3",
  ])
  assert.equal(packages.get("@scope/name@file:vendor/x.tgz").integrity, "sha512-abc")
  assert.equal(packages.get("plain@1.2.3").integrity, "sha512-def")
})

test("returns no packages for a lock without a package table", () => {
  assert.equal(lockPackages("lockfileVersion: '9.0'\npackages: {}\n").size, 0)
})

test("finds every package of the committed lock", () => {
  const lock = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8")
  const packages = lockPackages(lock)
  assert.ok(packages.size > 1000)
  assert.match(packages.get("patchright@1.63.0")?.integrity ?? "", /^sha512-/)
})

test("reads a CRLF lock the same as an LF one", () => {
  const lf = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8")
  const crlf = lf.replace(/\r?\n/g, "\r\n")
  const expected = lockPackages(lf)
  const actual = lockPackages(crlf)
  assert.ok(expected.size > 1000)
  assert.deepEqual([...actual.keys()], [...expected.keys()])
  assert.equal(actual.get("patchright@1.63.0")?.integrity, expected.get("patchright@1.63.0")?.integrity)
})
