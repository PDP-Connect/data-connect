// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { shotScale } from "./shoot.ts"

test("a screenshot uses the pixel density the command asked for, at every size", () => {
  assert.equal(shotScale("desktop", 2), 2)
  assert.equal(shotScale("phone", 3), 3)
})

test("with no density asked, a phone screenshot is double and a desktop one is single", () => {
  assert.equal(shotScale("phone", undefined), 2)
  assert.equal(shotScale("desktop", undefined), 1)
})
