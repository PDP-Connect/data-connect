// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import test from "node:test"
import { startDelayProxy, type SummaryReadHold } from "./delay-proxy.ts"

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

test("page-scoped delay and outage affect matching reads only", { timeout: 5_000 }, async () => {
  const forwarded: string[] = []
  const upstream = createServer((request, response) => {
    forwarded.push(`${request.method} ${request.url}`)
    response.end("available")
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  const proxy = await startDelayProxy(0, url(upstream))
  const origin = url(proxy.server)
  const send = (path: string, method = "GET") => fetch(origin + path, { method, signal: AbortSignal.timeout(3_000) })
  let signalDelayedRead!: () => void
  const delayedReadArrived = new Promise<void>(resolve => { signalDelayedRead = resolve })
  proxy.server.on("request", request => {
    if (request.method === "GET" && request.url === "/delayed") signalDelayedRead()
  })
  try {
    proxy.delayRead = /^\/delayed$/
    proxy.delayMs = 1_000
    const delayed = send("/delayed")
    await delayedReadArrived
    assert.equal(await (await send("/other")).text(), "available")
    assert.equal(await (await send("/delayed", "POST")).text(), "available")
    assert.deepEqual(forwarded, ["GET /other", "POST /delayed"])
    assert.equal(await (await delayed).text(), "available")
    assert.deepEqual(forwarded, ["GET /other", "POST /delayed", "GET /delayed"])

    proxy.delayRead = undefined
    proxy.delayMs = 0
    proxy.unavailableRead = /^\/unavailable$/
    const dropped = assert.rejects(send("/unavailable"), TypeError)
    assert.equal(await (await send("/other")).text(), "available")
    assert.equal(await (await send("/unavailable", "POST")).text(), "available")
    await dropped
    assert.deepEqual(forwarded.slice(3), ["GET /other", "POST /unavailable"])
  } finally {
    await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

test("only a summary GET waits, then releases or fails within its own hold", { timeout: 10_000 }, async () => {
  const forwarded: string[] = []
  const upstream = createServer((request, response) => {
    forwarded.push(`${request.method} ${request.url}`)
    response.end("available")
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  const proxy = await startDelayProxy(0, url(upstream))
  const origin = url(proxy.server)
  const summary = "/_ref/dataset/summary"
  const send = (path: string, method = "GET") => fetch(origin + path, { method, signal: AbortSignal.timeout(2_000) })
  const entered = (hold: SummaryReadHold, response: Promise<unknown>) => Promise.race([
    hold.entered,
    response.then(() => { throw new Error("The response finished before the summary entered its hold") }),
  ])
  let clear = () => {}
  try {
    const release = proxy.holdSummaryRead()
    clear = release.clear
    let finished = false
    const response = send(`${summary}?view=owner`).then(result => {
      finished = true
      return result
    })
    await entered(release, response)
    assert.equal(await (await send(summary, "POST")).text(), "available")
    assert.equal(await (await send(summary + "/other")).text(), "available")
    assert.equal(finished, false)
    assert.deepEqual(forwarded, [`POST ${summary}`, `GET ${summary}/other`])
    release.release()
    assert.equal(await release.answered, 200)
    assert.equal(await (await response).text(), "available")
    release.clear()

    const reject = proxy.holdSummaryRead()
    clear = reject.clear
    const refusal = send(summary)
    await entered(reject, refusal)
    reject.reject()
    assert.equal(await reject.answered, 503)
    assert.equal((await refusal).status, 503)
    assert.equal(forwarded.length, 3)
    reject.clear()

    const abandoned = proxy.holdSummaryRead()
    clear = abandoned.clear
    const lost = assert.rejects(send(summary), TypeError)
    await entered(abandoned, lost)
    abandoned.clear()
    const later = proxy.holdSummaryRead()
    clear = later.clear
    // A late release/clear from the old navigation has no authority over this one.
    abandoned.release()
    abandoned.clear()
    await lost
    let laterFinished = false
    const fresh = send(summary).then(result => {
      laterFinished = true
      return result
    })
    await entered(later, fresh)
    assert.equal(await (await send(summary + "/other")).text(), "available")
    assert.equal(laterFinished, false)
    later.release()
    assert.equal(await (await fresh).text(), "available")
  } finally {
    clear()
    await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

test("https targets are rejected instead of spoken to in plaintext", async () => {
  await assert.rejects(startDelayProxy(0, "https://127.0.0.1:9"), /https is not supported/)
  await assert.rejects(startDelayProxy(0, "https://example.invalid"), /https is not supported/)
})

test("forwarded HTTP requests carry the upstream Host, not the proxy's", async () => {
  const hosts: (string | undefined)[] = []
  const upstream = createServer((request, response) => {
    hosts.push(request.headers.host)
    response.end("available")
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  try {
    const proxy = await startDelayProxy(0, url(upstream))
    try {
      assert.equal(await (await fetch(`${url(proxy.server)}/fixture`)).text(), "available")
      const address = upstream.address()
      assert.ok(address && typeof address !== "string")
      assert.deepEqual(hosts, [`127.0.0.1:${address.port}`])
    } finally {
      await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    }
  } finally {
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})
