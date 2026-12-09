// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { after, before } from "node:test"
import { closeDb, getDb, initDb } from "../server/db.ts"
import { createOwnerShowOnTodayStore } from "../server/stores/owner-show-on-today-store.ts"
import { scopeFor } from "./helpers/scope-for.ts"
import { mountOwnerShowOnToday } from "../server/routes/owner-show-on-today.ts"
import { mintReadAuthority } from "./helpers/people/read-authority.ts"

before(() => { initDb(":memory:") })
after(() => { closeDb() })

test("Today choices are isolated by owner, connection, and stream", async () => {
  const store = createOwnerShowOnTodayStore()
  const ownerA = `show-today-a-${randomUUID()}`
  const ownerB = `show-today-b-${randomUUID()}`
  try {
    await store.set(scopeFor(ownerA), "connection-a", "mail", false)
    await store.set(scopeFor(ownerA), "connection-b", "mail", false)
    assert.deepEqual(await store.listHidden(scopeFor(ownerA)), [
      { connectionId: "connection-a", stream: "mail" },
      { connectionId: "connection-b", stream: "mail" },
    ])
    assert.deepEqual(await store.listHidden(scopeFor(ownerB)), [])
    await store.set(scopeFor(ownerB), "connection-a", "mail", false)
    await store.set(scopeFor(ownerA), "connection-a", "mail", true)
    assert.deepEqual(await store.listHidden(scopeFor(ownerA)), [{ connectionId: "connection-b", stream: "mail" }])
    assert.deepEqual(await store.listHidden(scopeFor(ownerB)), [{ connectionId: "connection-a", stream: "mail" }])
  } finally {
    getDb().prepare("DELETE FROM owner_show_on_today_preferences WHERE owner_subject_id IN (?, ?)").run(ownerA, ownerB)
  }
})

test("owner Today route stores a choice and returns it only to that owner", async () => {
  const ownerA = `show-today-route-a-${randomUUID()}`
  const ownerB = `show-today-route-b-${randomUUID()}`
  try {
    const routes = new Map<string, (...args: never[]) => unknown>()
    const app = {
      get(path: string, ...handlers: unknown[]) { routes.set(`GET ${path}`, handlers.at(-1) as never); return this },
      post(path: string, ...handlers: unknown[]) { routes.set(`POST ${path}`, handlers.at(-1) as never); return this },
    }
    mountOwnerShowOnToday(app as never, {
      store: createOwnerShowOnTodayStore(),
      requireToken: (() => undefined) as never,
      requireOwner: (() => undefined) as never,
      requireReadAuthority: ((_req, _res, next) => next()),
      pdppError: (() => undefined) as never,
      handleError: ((_res: unknown, error: Error) => { throw error }) as never,
    })
    const invoke = async (key: string, req: unknown) => {
      let body: unknown
      const res = { json(value: unknown) { body = value; return this }, status() { return this } }
      await routes.get(key)!(req as never, res as never)
      return body as { data: unknown }
    }
    await invoke("POST /v1/owner/show-on-today", { body: { connectionId: "connection", stream: "mail", show: false }, readAuthority: await mintReadAuthority("person_token", ownerA) })
    assert.deepEqual((await invoke("GET /v1/owner/show-on-today", { readAuthority: await mintReadAuthority("person_token", ownerA) })).data, [{ connectionId: "connection", stream: "mail" }])
    assert.deepEqual((await invoke("GET /v1/owner/show-on-today", { readAuthority: await mintReadAuthority("person_token", ownerB) })).data, [])
  } finally {
    getDb().prepare("DELETE FROM owner_show_on_today_preferences WHERE owner_subject_id IN (?, ?)").run(ownerA, ownerB)
  }
})
