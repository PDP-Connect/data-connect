// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import { type ClientRegistry, registeredClient, rememberClient } from "./client-registry.ts"
import { scenes } from "./scenes/index.ts"

test("sameClient finds the one registration of a name, and fails on none or several", () => {
  const registry: ClientRegistry<{ client_id: string }> = new Map()
  assert.throws(() => registeredClient(registry, "Notebook Assistant"), /no app of that name has been registered yet/)
  rememberClient(registry, "Notebook Assistant", { client_id: "one" })
  assert.deepEqual(registeredClient(registry, "Notebook Assistant"), { client_id: "one" })
  rememberClient(registry, "Notebook Assistant", { client_id: "two" })
  assert.throws(() => registeredClient(registry, "Notebook Assistant"), /2 apps of that name were registered, so the client is ambiguous/)
  // Another name is unaffected.
  rememberClient(registry, "Cedar Research", { client_id: "three" })
  assert.deepEqual(registeredClient(registry, "Cedar Research"), { client_id: "three" })
})

test("every sameClient step in a scene follows exactly one ordinary grant step of that name", () => {
  for (const scene of scenes) {
    const registered = new Map<string, number>()
    for (const step of scene.steps) {
      if (!("grant" in step)) continue
      const { client, sameClient } = step.grant
      if (sameClient) assert.equal(registered.get(client), 1, `${scene.id}: ${client} must be registered exactly once before a sameClient grant`)
      else registered.set(client, (registered.get(client) ?? 0) + 1)
    }
  }
})
