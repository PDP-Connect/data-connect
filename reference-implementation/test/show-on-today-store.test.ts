// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createShowOnTodayStore } from "../server/show-on-today-store.ts"

test("Today choices are isolated by owner, connection, and stream", async () => {
  const dir = await mkdtemp(join(tmpdir(), "show-on-today-"))
  try {
    const store = createShowOnTodayStore(join(dir, "choices.json"))
    await store.set("alice", "connection-a", "mail", false)
    await store.set("alice", "connection-b", "mail", false)
    assert.deepEqual(await store.list("alice"), [
      { connectionId: "connection-a", stream: "mail" },
      { connectionId: "connection-b", stream: "mail" },
    ])
    assert.deepEqual(await store.list("bob"), [])
    await store.set("bob", "connection-a", "mail", false)
    await store.set("alice", "connection-a", "mail", true)
    assert.deepEqual(await store.list("alice"), [{ connectionId: "connection-b", stream: "mail" }])
    assert.deepEqual(await store.list("bob"), [{ connectionId: "connection-a", stream: "mail" }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
