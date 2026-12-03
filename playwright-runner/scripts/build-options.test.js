// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { parseBuildOptions } from "./build.js"

test("flags that require values reject omitted values before a build", () => {
  assert.throws(() => parseBuildOptions(["--output"]), /--output requires a value/)
  assert.throws(() => parseBuildOptions(["--target", "--lean"]), /--target requires a value/)
  assert.equal(parseBuildOptions(["--target", "node22-linux-x64", "--lean"]).target, "node22-linux-x64")
  assert.equal(parseBuildOptions(["--lean"]).isLean, true)
})
