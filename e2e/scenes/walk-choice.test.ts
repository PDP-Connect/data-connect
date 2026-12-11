// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The choice walker's pure parts: what it is offered, what an option does, and its requests. No world. */

import assert from "node:assert/strict"
import { test } from "node:test"
import { findJob } from "./jobs/index.ts"
import { actionFor, screenLines, stepRequest, systemOne } from "./walk/choice.ts"

const SCREEN = `page /sources/add

# Add a data source
[3] Search for a service
Steam
more below (about 1 screen)

controls
3 searchbox "Search for a service"
4 button "Connect Steam"
5 button "Save" (disabled)`
const CONTROLS = [
  { n: 3, name: "Search for a service", role: "searchbox", state: [] },
  { n: 4, name: "Connect Steam", role: "button", state: [] },
  { n: 5, name: "Save", role: "button", state: ["disabled"] },
]

test("a choice step offers the controls, scroll, back and the two finishes; text fields only with the job's values", () => {
  const plain = stepRequest(findJob("update-one")!, SCREEN, CONTROLS, [], false)
  assert.deepEqual(Object.keys(plain.options), ["press 4", "scroll down", "back"], "no field without values; disabled left out")
  assert.equal(plain.questions.done?.type, "noul", "stopping is asked apart")
  assert.equal(plain.questions.cannot?.type, "noul")
  assert.equal(plain.questions.value, undefined)
  const typing = stepRequest(findJob("search-record")!, SCREEN, CONTROLS, ["pressed \"Steam\": navigated"], true)
  assert.ok(typing.options["type into 3"])
  assert.ok(typing.options.enter, "Enter is offered right after typing")
  assert.deepEqual(Object.values((typing.questions.value as { criteria: Record<string, string> }).criteria), ["game name: Portal 2"])
  assert.deepEqual([...typing.state.done_so_far], ["pressed \"Steam\": navigated"])
  const question = stepRequest(findJob("check-search-health")!, SCREEN, CONTROLS, [], false)
  assert.deepEqual(Object.keys((question.questions.answer as { criteria: Record<string, string> }).criteria), ["Yes", "No"])
  assert.deepEqual(question.lines, ["# Add a data source", "Search for a service", "Steam", "more below (about 1 screen)"])
})

test("an option becomes one hands action; a finish is no action", () => {
  assert.deepEqual(actionFor("press 4", null), ["press", "4"])
  assert.deepEqual(actionFor("type into 3", "Portal 2"), ["type", "3", "Portal 2"])
  assert.deepEqual(actionFor("enter", null), ["key", "Enter"])
  assert.deepEqual(actionFor("scroll down", null), ["scroll", "down"])
  assert.deepEqual(actionFor("back", null), ["back"])
  assert.equal(actionFor("finish done", null), null)
  assert.equal(screenLines("page /x\n\nA\nA\nB line\n\ncontrols\n1 button \"C\"").join("|"), "B line", "the control list and repeats are left out; short lines dropped")
})

test("systemOne retries once on 429 and never puts the key in an error", async () => {
  const key = ["ts", "test", "secret", "9876"].join("-")
  let calls = 0
  const ok = { answers: { next: { choice: "press 4", confidence: 0.9, probabilities: { "press 4": 0.95, back: 0.05 } } }, model: "jev-x", usage: { input_tokens: 100, output_tokens: 5 } }
  const flaky = (async () => {
    calls++
    return calls === 1 ? new Response("slow down", { status: 429 }) : new Response(JSON.stringify(ok), { status: 200 })
  }) as unknown as typeof fetch
  const reply = await systemOne({ baseUrl: "http://x", key, model: "jev-latest" }, {}, {}, flaky)
  assert.equal(calls, 2)
  assert.equal((reply.answers.next as { choice: string }).choice, "press 4")
  const refusing = (async () => new Response(`bad key ${key}`, { status: 401 })) as unknown as typeof fetch
  await assert.rejects(systemOne({ baseUrl: "http://x", key, model: "jev-latest" }, {}, {}, refusing), (error: Error) => !error.message.includes(key) && /401/.test(error.message))
})
