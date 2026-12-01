// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createShowOnTodayStore } from "../server/show-on-today-store.ts"
import { mountOwnerShowOnToday } from "../server/routes/owner-show-on-today.ts"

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

test("owner Today route stores a choice and returns it only to that owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "show-on-today-route-"))
  try {
    const routes = new Map<string, (...args: never[]) => unknown>()
    const app = {
      get(path: string, ...handlers: unknown[]) { routes.set(`GET ${path}`, handlers.at(-1) as never); return this },
      post(path: string, ...handlers: unknown[]) { routes.set(`POST ${path}`, handlers.at(-1) as never); return this },
    }
    mountOwnerShowOnToday(app as never, {
      store: createShowOnTodayStore(join(dir, "choices.json")),
      requireToken: (() => undefined) as never,
      requireOwner: (() => undefined) as never,
      ownerSubjectId: (req: never) => (req as { tokenInfo: { subject_id: string } }).tokenInfo.subject_id,
      pdppError: (() => undefined) as never,
      handleError: ((_, error) => { throw error }) as never,
    })
    const invoke = async (key: string, req: unknown) => {
      let body: unknown
      const res = { json(value: unknown) { body = value; return this }, status() { return this } }
      await routes.get(key)!(req as never, res as never)
      return body as { data: unknown }
    }
    await invoke("POST /v1/owner/show-on-today", { body: { connectionId: "connection", stream: "mail", show: false }, tokenInfo: { subject_id: "alice" } })
    assert.deepEqual((await invoke("GET /v1/owner/show-on-today", { tokenInfo: { subject_id: "alice" } })).data, [{ connectionId: "connection", stream: "mail" }])
    assert.deepEqual((await invoke("GET /v1/owner/show-on-today", { tokenInfo: { subject_id: "bob" } })).data, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
