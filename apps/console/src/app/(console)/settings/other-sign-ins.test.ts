// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { otherSignIns, showPasswordEffect } from "./other-sign-ins.ts"

const mine = { current: true }
const another = { current: false }

test("another browser or a command-line token counts as another sign-in; this screen alone does not", () => {
  assert.equal(otherSignIns({ enabled: true, sessions: [mine], bearers: [] }), "no")
  assert.equal(otherSignIns({ enabled: true, sessions: [], bearers: [] }), "no")
  assert.equal(otherSignIns({ enabled: true, sessions: [mine, another], bearers: [] }), "yes")
  assert.equal(otherSignIns({ enabled: true, sessions: [mine], bearers: [{}] }), "yes")
  assert.equal(otherSignIns({ enabled: true, sessions: [], bearers: [{}, {}] }), "yes")
})

test("the keys of DataConnect's own pages and of its own sync are nobody else's sign-in", () => {
  const own = [{ ownPages: true as const }, { internal: true as const }]
  assert.equal(otherSignIns({ enabled: true, sessions: [mine], bearers: own }), "no")
  assert.equal(otherSignIns({ enabled: true, sessions: [mine, another], bearers: own }), "yes")
  assert.equal(otherSignIns({ enabled: true, sessions: [mine], bearers: [...own, {}] }), "yes")
})

test("with sign-in off nothing is signed in, whatever the lists hold", () => {
  assert.equal(otherSignIns({ enabled: false, sessions: [another], bearers: [{}] }), "no")
})

test("the sentence about signing others out is shown for yes and for unknown, never for no or while loading", () => {
  assert.deepEqual(
    (["yes", "no", "unknown", "loading"] as const).map(showPasswordEffect),
    [true, false, true, false]
  )
})

test("the console route answers with what the sign-ins say, and unknown when they cannot be read", async () => {
  let inventory: unknown = { enabled: true, isAdmin: true, sessions: [mine, another], bearers: [] }
  mock.module("server-only", { namedExports: {} })
  mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, {
    namedExports: {
      loadOwnerSessionInventory: async () => {
        if (inventory instanceof Error) throw inventory
        return inventory
      },
    },
  })
  const { GET } = await import("../../api/other-sign-ins/route.ts")
  const read = async () => {
    const response = await GET()
    assert.equal(response.headers.get("cache-control"), "no-store")
    return response.json()
  }
  assert.deepEqual(await read(), { otherSignIns: "yes" })
  inventory = { enabled: true, isAdmin: true, sessions: [mine], bearers: [] }
  assert.deepEqual(await read(), { otherSignIns: "no" })
  inventory = new Error("the server did not answer")
  assert.deepEqual(await read(), { otherSignIns: "unknown" })
})
