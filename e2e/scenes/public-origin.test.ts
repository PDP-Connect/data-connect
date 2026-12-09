// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import type { BrowserContext, Route } from "playwright"
import { publicOriginHeaders, simulatePublicPostOrigin } from "./public-origin.ts"
import { resolveReferenceBrowserOrigin } from "../../reference-implementation/server/reference-topology.ts"

test("a scene forwards the public proxy address through the product's origin precedence", () => {
  const headers = publicOriginHeaders("https://data.scene.example:8443")
  assert.equal(resolveReferenceBrowserOrigin({
    explicitOrigin: "http://127.0.0.1:18702",
    requestOrigin: `${headers["x-forwarded-proto"]}://${headers["x-forwarded-host"]}`,
  }), "https://data.scene.example:8443")
  assert.deepEqual(publicOriginHeaders(), {})
})

test("a post still on its way when the scene's server stops is dropped, not an error that ends the run", async () => {
  let handler: ((route: Route) => Promise<unknown>) | undefined
  const context = { route: async (_match: unknown, handle: (route: Route) => Promise<unknown>) => { handler = handle } }
  await simulatePublicPostOrigin(context as unknown as BrowserContext, "http://127.0.0.1:18702", "http://192.168.23.7:7664")
  const done: string[] = []
  const route = {
    abort: async () => { done.push("abort") },
    fetch: async () => { throw new Error("route.fetch: connect ECONNREFUSED 127.0.0.1:18702") },
    fulfill: async () => { done.push("fulfill") },
    request: () => ({
      allHeaders: async () => ({ "next-action": "x", origin: "http://127.0.0.1:18702" }),
      headers: () => ({ "next-action": "x" }),
      method: () => "POST",
    }),
  }
  await handler!(route as unknown as Route)
  assert.deepEqual(done, ["abort"])
})
