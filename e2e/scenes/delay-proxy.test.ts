// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import test from "node:test"
import { startDelayProxy } from "./delay-proxy.ts"

function url(server: Server) {
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  return `http://127.0.0.1:${address.port}`
}

test("one failed read leaves other requests open, but a server outage cuts both reads and writes", async () => {
  const upstream = createServer((_request, response) => response.end("available"))
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  try {
    const proxy = await startDelayProxy(0, url(upstream))
    try {
      const origin = url(proxy.server)
      proxy.failRead = /^\/one$/
      assert.equal((await fetch(`${origin}/one`)).status, 503)
      assert.equal(await (await fetch(`${origin}/two`)).text(), "available")

      proxy.unavailable = true
      await assert.rejects(fetch(`${origin}/two`), TypeError)
      await assert.rejects(fetch(`${origin}/two`, { method: "POST" }), TypeError)

      proxy.unavailable = false
      assert.equal(await (await fetch(`${origin}/two`)).text(), "available")
    } finally {
      await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    }
  } finally {
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})
