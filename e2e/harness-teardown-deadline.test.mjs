// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { getActiveResourcesInfo } from "node:process"
import { test } from "node:test"
import { runOwnedHarness } from "./harness.mjs"

test("a clean run releases the work-teardown deadline", async () => {
  const timeouts = () => getActiveResourcesInfo().filter(type => type === "Timeout").length
  const before = timeouts()
  assert.equal(await runOwnedHarness(async () => 0), 0)
  assert.equal(timeouts(), before, "a settled run leaves no extra referenced timeout")
})
