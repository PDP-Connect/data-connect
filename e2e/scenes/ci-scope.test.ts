// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The pull-request job's scope names real scenes, and leaves none out without a reason. */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { load } from "js-yaml"
import { ciScenes, ciScope, ciScopeProblems, parseSlice, sceneSlice, sweptScenes } from "./ci-scope.ts"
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

test("the workflow's slices together run every scene of the scope once", () => {
  const workflow = load(readFileSync(new URL("../../.github/workflows/scene-checks.yml", import.meta.url), "utf8")) as {
    jobs: { scenes: { strategy: { matrix: { part: string[] } } } }
  }
  const slices = workflow.jobs.scenes.strategy.matrix.part.filter(part => part.startsWith("scenes ")).map(part => parseSlice(part.slice("scenes ".length)))
  assert.ok(slices.length > 0)
  assert.deepEqual(slices, slices.map((_, index) => ({ count: slices.length, index: index + 1 })))
  for (const selected of [ciScenes(scenes), scenes]) {
    const parts = slices.map(slice => sceneSlice(selected, slice?.index ?? 0, slice?.count ?? 0))
    assert.ok(parts.every(part => part.length > 0))
    assert.deepEqual(parts.flat().map(scene => scene.id).sort(), selected.map(scene => scene.id).sort())
  }
})

test("only n/m with n from 1 to m is a slice", () => {
  assert.deepEqual(parseSlice("2/3"), { count: 3, index: 2 })
  for (const text of ["", "true", "0/3", "4/3", "1", "1/3/3", "-1/3", "1/0"]) assert.equal(parseSlice(text), null, text)
})
