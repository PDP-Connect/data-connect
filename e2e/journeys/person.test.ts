// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { readdir } from "node:fs/promises"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { readBreaks } from "../verify-journeys.mjs"
import { answerOf, Broken, type ClaimResult, type Journey } from "./person.ts"

const held: ClaimResult = { held: true, id: "kept", says: "It is still there" }
const did = (facts: object) => ({ claims: [held], presses: 1, returns: 1, ...facts })

test("a walk that did nothing, claimed nothing or never came back is not a pass", () => {
  assert.equal(answerOf("x", did({})).verdict, "works")
  for (const nothing of [{ claims: [] }, { presses: 0 }, { returns: 0 }])
    assert.equal(answerOf("x", did(nothing)).verdict, "could not tell")
})

test("only a claim that did not hold is broken; any other fault is could not tell", () => {
  const broken = answerOf("x", did({}), new Broken("kept", "It is gone"))
  assert.deepEqual([broken.verdict, broken.claim], ["broken", "kept"])
  assert.equal(answerOf("x", did({}), new Error("the made-up data did not go in")).verdict, "could not tell")
})

test("every journey has a break, and every break names a claim of its journey", async () => {
  const breaks = await readBreaks()
  const files = (await readdir(fileURLToPath(new URL(".", import.meta.url)))).filter(name => name.endsWith(".journey.ts"))
  for (const file of files) {
    const { default: it } = (await import(`./${file}`)) as { default: Journey }
    const own = breaks.filter(planted => planted.journey === it.id)
    assert.ok(own.length, `${it.id} has no break`)
    for (const { claim, id } of own) assert.ok(it.walk.toString().includes(`"${claim}"`), `${id}: ${it.id} has no claim "${claim}"`)
  }
  for (const { id, journey } of breaks) assert.ok(files.includes(`${journey}.journey.ts`), `${id}: no journey ${journey}`)
})
