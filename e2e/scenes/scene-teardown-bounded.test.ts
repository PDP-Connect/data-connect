// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer, request } from "node:http"
import { once } from "node:events"
import { test } from "node:test"
import { startDelayProxy } from "./delay-proxy.ts"
import { startFakeCdp } from "./fake-cdp.ts"
import { ownSceneStartupListeners } from "./stack.ts"
import { collectSceneFlushChild } from "./scene-flush-child.ts"

test("a failed scene startup closes every listener acquired before readiness", { timeout: 3000 }, async () => {
  const first = createServer()
  const second = createServer()
  const controller = new AbortController()
  try {
    await assert.rejects(ownSceneStartupListeners(controller.signal, async own => {
      for (const server of [first, second]) {
        server.listen(0, "127.0.0.1")
        await once(server, "listening")
        own({ server })
      }
      throw new Error("fixture readiness failed")
    }), /fixture readiness failed/)
    assert.equal(first.listening, false)
    assert.equal(second.listening, false)
  } finally {
    for (const server of [first, second]) if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test("closing a scene proxy cancels an already pending upstream request", { timeout: 4000 }, async () => {
  const upstream = createServer()
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  const addr = upstream.address()
  assert.ok(addr && typeof addr === "object")
  const proxy = await startDelayProxy(0, `http://127.0.0.1:${addr.port}`)
  const local = proxy.server.address()
  assert.ok(local && typeof local === "object")
  const arrived = once(upstream, "request")
  const client = request({ hostname: "127.0.0.1", port: local.port, path: "/fixture" })
  client.on("error", () => {})
  client.end()
  try {
    const [incoming] = await arrived
    const upstreamClosed = once(incoming.socket, "close")
    await new Promise<void>((resolve, reject) => proxy.server.close(error => error ? reject(error) : resolve()))
    await upstreamClosed
    assert.equal(proxy.server.listening, false)
  } finally {
    client.destroy()
    proxy.server.closeAllConnections()
    upstream.closeAllConnections()
    if (proxy.server.listening) await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

test("a scene flush child that never exits is killed and reaped", { timeout: 3500 }, async () => {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('fixture'); setInterval(() => {}, 1000)"], { stdio: ["pipe", "pipe", "ignore"] })
  await assert.rejects(collectSceneFlushChild(child, {}, { timeoutMs: 750, readDelayMs: 0 }), /flush child timed out/)
  assert.equal(child.signalCode, "SIGKILL")
  assert.equal(child.stdout.destroyed, true)
})

test("a fake browser port that cannot be bound fails startup and closes the proxies opened before it", { timeout: 3000 }, async () => {
  const taken = createServer()
  taken.listen(0, "127.0.0.1")
  await once(taken, "listening")
  const addr = taken.address()
  assert.ok(addr && typeof addr === "object")
  const opened: DelayProxyServer[] = []
  try {
    await assert.rejects(
      ownSceneStartupListeners(new AbortController().signal, async own => {
        const proxy = own(await startDelayProxy(0, "http://127.0.0.1:9"))
        opened.push(proxy.server)
        own(await startFakeCdp(addr.port))
      }),
      (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE"
    )
    assert.equal(opened.length, 1)
    assert.equal(opened[0]?.listening, false, "the proxy opened before the failed bind is closed")
  } finally {
    for (const server of opened) if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await new Promise<void>(resolve => taken.close(() => resolve()))
  }
})

type DelayProxyServer = Awaited<ReturnType<typeof startDelayProxy>>["server"]
