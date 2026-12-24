// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The pull-request job's scope names real scenes, and leaves none out without a reason. */

import assert from "node:assert/strict"
import { test } from "node:test"
import { ciScenes, ciScope, ciScopeProblems, sweptScenes } from "./ci-scope.ts"
import { scenes } from "./scenes/index.ts"

test("the scope names real scenes and every skip has a reason", () => {
  assert.deepEqual(ciScopeProblems(scenes), [])
})

test("the job photographs the pinned states, the swept scenes, and other required scenes", () => {
  const pinned = [
    "invite-pages", "invite-home", "invite-recovery", "desktop-password-unset", "desktop-password-chosen",
    "desktop-settings-this-computer", "desktop-settings-recovery-code",
    "recover-password", "signin-several", "approval-chatgpt-one-source", "approval-chatgpt-no-sources",
  ]
  const selected = ciScenes(scenes).map(scene => scene.id)
  for (const id of pinned) assert.ok(selected.some(sceneId => sceneId === id), `CI must photograph ${id}`)
  const expected = scenes.map(scene => scene.id)
    .filter(id => (id === "approval-order-picker-large" || id === "large-account" || id.startsWith("home-") || id.startsWith("before-invite-") || id === "approval-picker-archived-entry" || id === "sources-mixed-six" || pinned.includes(id) || sweptScenes.includes(id)) && !(id in ciScope.skip))
  assert.deepEqual(selected, expected)
})

test("every swept scene exists, so a renamed scene cannot leave the scope with nothing to run", () => {
  const known = new Set(scenes.map(scene => scene.id))
  assert.deepEqual(sweptScenes.filter(id => !known.has(id)), [])
})

test("a stale or unexplained skip is reported", () => {
  const scope = { match: [/^a-/], skip: { "a-gone": "a reason long enough to count", "b-out": "a reason long enough to count", "a-two": "" } }
  const problems = ciScopeProblems([{ id: "a-one" }, { id: "a-two" }, { id: "b-out" }], scope)
  assert.deepEqual(problems, ['Skipped scene "a-gone" does not exist', 'Skipped scene "b-out" is not in the scope', 'Skipped scene "a-two" needs a reason'])
})
