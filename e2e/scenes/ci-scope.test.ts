// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The pull-request job's scope names real scenes, and leaves none out without a reason. */

import assert from "node:assert/strict"
import { test } from "node:test"
import { ciScenes, ciScope, ciScopeProblems } from "./ci-scope.ts"
import { scenes } from "./scenes/index.ts"

test("the scope names real scenes and every skip has a reason", () => {
  assert.deepEqual(ciScopeProblems(scenes), [])
})

test("the job runs large-account and the Home scenes, less the skipped ones", () => {
  const ids = ciScenes(scenes).map(scene => scene.id)
  assert.ok(ids.includes("large-account"))
  assert.ok(ids.includes("home-one-healthy"))
  for (const skipped of Object.keys(ciScope.skip)) assert.ok(!ids.includes(skipped), `${skipped} is skipped`)
  for (const id of ids) assert.ok(/^(large-account$|home-)/.test(id), `${id} is in scope`)
})

test("a stale or unexplained skip is reported", () => {
  const scope = { match: [/^a-/], skip: { "a-gone": "a reason long enough to count", "b-out": "a reason long enough to count", "a-two": "" } }
  const problems = ciScopeProblems([{ id: "a-one" }, { id: "a-two" }, { id: "b-out" }], scope)
  assert.deepEqual(problems, ['Skipped scene "a-gone" does not exist', 'Skipped scene "b-out" is not in the scope', 'Skipped scene "a-two" needs a reason'])
})
