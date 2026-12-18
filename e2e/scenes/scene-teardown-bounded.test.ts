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
import { closeSceneBrowser, launchSceneBrowser } from "./shoot.ts"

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

test("a downstream close aborts a pending upstream request without closing the proxy", { timeout: 4000 }, async () => {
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
    client.destroy()
    await upstreamClosed
    assert.equal(proxy.server.listening, true)
  } finally {
    client.destroy()
    proxy.server.closeAllConnections()
    upstream.closeAllConnections()
    if (proxy.server.listening) await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

test("closing a scene proxy destroys upgraded sockets whose upstream never answers", { timeout: 4000 }, async () => {
  const upstream = createServer()
  const upstreamSockets: import("node:net").Socket[] = []
  // An upgraded socket leaves the HTTP server's half-open handling, so the
  // fixture ends its side when the proxy hangs up, as a real server would.
  upstream.on("upgrade", (_request, socket) => {
    upstreamSockets.push(socket)
    socket.on("end", () => socket.end())
    socket.resume()
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  const addr = upstream.address()
  assert.ok(addr && typeof addr === "object")
  const proxy = await startDelayProxy(0, `http://127.0.0.1:${addr.port}`)
  const local = proxy.server.address()
  assert.ok(local && typeof local === "object")
  const upgraded = once(upstream, "upgrade")
  const client = request({ headers: { Connection: "Upgrade", Upgrade: "fixture" }, hostname: "127.0.0.1", port: local.port, path: "/fixture" })
  client.on("error", () => {})
  client.end()
  try {
    await upgraded
    assert.equal(upstreamSockets.length, 1)
    const upstreamClosed = once(upstreamSockets[0]!, "close")
    await new Promise<void>((resolve, reject) => proxy.server.close(error => error ? reject(error) : resolve()))
    await upstreamClosed
    assert.equal(upstreamSockets[0]!.destroyed, true)
  } finally {
    client.destroy()
    for (const socket of upstreamSockets) socket.destroy()
    proxy.server.closeAllConnections()
    upstream.closeAllConnections()
    if (proxy.server.listening) await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

test("a browser release that never settles fails within its bound", { timeout: 3000 }, async () => {
  await assert.rejects(closeSceneBrowser({ close: () => new Promise<void>(() => {}) }, 100), /scene browser close timed out/)
  await closeSceneBrowser(undefined, 100)
})

async function upgradeFixture(proxySetup: (proxy: Awaited<ReturnType<typeof startDelayProxy>>) => void) {
  const upstream = createServer()
  const received: string[] = []
  const sockets = new Set<import("node:net").Socket>()
  upstream.on("upgrade", (_request, socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    socket.on("end", () => socket.end())
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n")
    socket.on("data", chunk => { received.push(chunk.toString()); socket.write(`echo:${chunk.toString()}`) })
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  const addr = upstream.address()
  assert.ok(addr && typeof addr === "object")
  const proxy = await startDelayProxy(0, `http://127.0.0.1:${addr.port}`)
  proxySetup(proxy)
  const local = proxy.server.address()
  assert.ok(local && typeof local === "object")
  // Upgraded sockets are no longer tracked by the HTTP server, so
  // closeAllConnections() misses them and upstream.close() would wait forever.
  const close = async () => {
    for (const socket of sockets) socket.destroy()
    proxy.server.closeAllConnections()
    upstream.closeAllConnections()
    if (proxy.server.listening) await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
  return { proxy, received, port: local.port, close }
}

test("an upgrade through the scene proxy completes 101 and echoes bytes both ways", { timeout: 4000 }, async () => {
  const { received, port, close } = await upgradeFixture(() => {})
  const client = request({ headers: { Connection: "Upgrade", Upgrade: "fixture" }, hostname: "127.0.0.1", port, path: "/fixture" })
  client.on("error", () => {})
  try {
    const upgraded = once(client, "upgrade")
    client.end()
    const [response, socket] = await upgraded
    assert.equal(response.statusCode, 101)
    const echoed = once(socket, "data")
    socket.write("ping")
    const [chunk] = await echoed
    assert.equal(chunk.toString(), "echo:ping")
    assert.deepEqual(received, ["ping"])
    socket.destroy()
  } finally {
    client.destroy()
    await close()
  }
})

test("a delayed or unavailable-read scene proxy holds or refuses upgrades like HTTP reads", { timeout: 4000 }, async () => {
  // Unavailable read: the upgrade is refused, never reaching upstream.
  const refused = await upgradeFixture(proxy => { proxy.unavailableRead = /\/fixture/ })
  const refusedClient = request({ headers: { Connection: "Upgrade", Upgrade: "fixture" }, hostname: "127.0.0.1", port: refused.port, path: "/fixture" })
  refusedClient.on("error", () => {})
  try {
    // events.once() rejects on the expected "socket hang up" error, so wait for close directly.
    const closed = new Promise<void>(resolve => refusedClient.once("close", () => resolve()))
    refusedClient.end()
    await closed
    assert.deepEqual(refused.received, [])
  } finally {
    refusedClient.destroy()
    await refused.close()
  }
  // Delayed read: the upgrade is held for the delay, then completes.
  const held = await upgradeFixture(proxy => { proxy.delayMs = 250; proxy.delayRead = /\/fixture/ })
  const heldClient = request({ headers: { Connection: "Upgrade", Upgrade: "fixture" }, hostname: "127.0.0.1", port: held.port, path: "/fixture" })
  heldClient.on("error", () => {})
  try {
    const started = Date.now()
    const upgraded = once(heldClient, "upgrade")
    heldClient.end()
    const [response, socket] = await upgraded
    assert.equal(response.statusCode, 101)
    assert.ok(Date.now() - started >= 200, "upgrade was held for the scene delay")
    socket.destroy()
  } finally {
    heldClient.destroy()
    await held.close()
  }
})

test("a launch that resolves after its deadline is cleaned up before the helper rejects", { timeout: 4000 }, async () => {
  let closeCalled = false
  let killSignal: string | undefined
  const stub = {
    close: () => { closeCalled = true; return new Promise<void>(() => {}) },
    process: () => ({ kill: (signal?: string) => { killSignal = signal; return true } }),
  }
  await assert.rejects(
    launchSceneBrowser(100, {
      closeTimeoutMs: 50,
      launch: () => new Promise(resolve => setTimeout(() => resolve(stub as never), 500)),
    }),
    /scene browser launch timed out/
  )
  assert.equal(closeCalled, true, "late browser close was awaited before rejecting")
  assert.equal(killSignal, "SIGKILL", "hung late close killed the browser process")
})
