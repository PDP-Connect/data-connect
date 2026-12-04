// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { compareManifests, manifestFor } from "./console-build-output-manifest.mjs"

function withTempRoots(run) {
  const root = mkdtempSync(join(tmpdir(), "console-output-manifest-"))
  const first = join(root, "first")
  const second = join(root, "second")
  mkdirSync(first)
  mkdirSync(second)
  try {
    run(first, second)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}

test("manifest covers sorted directories, files, modes, content hashes, and symlinks", () => {
  withTempRoots(first => {
    mkdirSync(join(first, "z"))
    writeFileSync(join(first, "z", "file.txt"), "console build")
    chmodSync(join(first, "z", "file.txt"), 0o640)
    symlinkSync("z/file.txt", join(first, "link.txt"))

    const manifest = manifestFor(first)
    assert.deepEqual(
      manifest.entries.map(({ kind, path }) => [kind, path]),
      [
        ["directory", "."],
        ["symlink", "link.txt"],
        ["directory", "z"],
        ["file", "z/file.txt"],
      ]
    )
    assert.equal(manifest.totalBytes, "console build".length)
    assert.equal(
      manifest.entries.find(entry => entry.path === "z/file.txt")?.sha256,
      createHash("sha256").update("console build").digest("hex")
    )
    assert.equal(manifest.entries.find(entry => entry.path === "z/file.txt")?.mode, 0o640)
    assert.equal(manifest.entries.find(entry => entry.path === "link.txt")?.target, "z/file.txt")
  })
})

test("compare ignores only mtimes and reports content, path, mode, and link changes", () => {
  withTempRoots((first, second) => {
    mkdirSync(join(first, "out"))
    mkdirSync(join(second, "out"))
    writeFileSync(join(first, "out", "same.txt"), "same")
    writeFileSync(join(second, "out", "same.txt"), "same")
    utimesSync(join(first, "out", "same.txt"), 100, 100)
    utimesSync(join(second, "out", "same.txt"), 200, 200)

    const timestampOnly = compareManifests(manifestFor(first), manifestFor(second))
    assert.equal(timestampOnly.contentDifferences.length, 0)
    assert.ok(timestampOnly.timestampDifferences.some(diff => diff.path === "out/same.txt"))

    writeFileSync(join(second, "out", "same.txt"), "different")
    writeFileSync(join(second, "out", "extra.txt"), "extra")
    chmodSync(join(second, "out", "same.txt"), 0o600)
    symlinkSync("out/extra.txt", join(second, "link.txt"))
    const changed = compareManifests(manifestFor(first), manifestFor(second))
    assert.deepEqual(
      changed.contentDifferences.map(diff => diff.path),
      ["link.txt", "out/extra.txt", "out/same.txt"]
    )
  })
})
