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
import { closeSceneBrowser, closeSceneContexts, launchSceneBrowser } from "./shoot.ts"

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
  let killSignal: string | undefined
  const hung = { close: () => new Promise<void>(() => {}), process: () => ({ kill: (signal?: string) => { killSignal = signal; return true } }) }
  await assert.rejects(closeSceneBrowser(hung, 100), /scene browser close timed out/)
  assert.equal(killSignal, "SIGKILL", "a hung close kills the browser process")
  await closeSceneBrowser(undefined, 100)
  // A close that rejects at once (already closed) must not earn a kill.
  killSignal = undefined
  const benign = { close: () => Promise.reject(new Error("browser already closed")), process: hung.process }
  await assert.rejects(closeSceneBrowser(benign, 100), /browser already closed/)
  assert.equal(killSignal, undefined, "a benign close rejection does not kill the process")
})

test("closing viewer contexts attempts every context and returns the first error", { timeout: 3000 }, async () => {
  const closed: number[] = []
  const error = await closeSceneContexts([
    { close: () => new Promise<void>(() => {}) },
    { close: async () => { closed.push(2) } },
    { close: async () => { closed.push(3) } },
  ], 50)
  assert.match(String(error), /scene browser context close timed out/)
  assert.deepEqual(closed, [2, 3], "later contexts still close after the first hangs")
  assert.equal(await closeSceneContexts([{ close: async () => {} }], 50), undefined)
})

async function upgradeFixture(proxySetup: (proxy: Awaited<ReturnType<typeof startDelayProxy>>) => void) {
  const upstream = createServer()
  const received: string[] = []
  const hosts: (string | undefined)[] = []
  const sockets = new Set<import("node:net").Socket>()
  upstream.on("upgrade", (request, socket) => {
    hosts.push(request.headers.host)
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
  return { proxy, received, hosts, upstreamHost: `127.0.0.1:${addr.port}`, port: local.port, close }
}

test("an upgrade through the scene proxy completes 101 and echoes bytes both ways", { timeout: 4000 }, async () => {
  const { received, hosts, upstreamHost, port, close } = await upgradeFixture(() => {})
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
    assert.deepEqual(hosts, [upstreamHost], "the forwarded upgrade carries the upstream Host, not the proxy's")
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
      // Injectable bounds with wide margins: the stub resolves at 500ms,
      // far inside the cleanup bound, however loaded the machine is.
      graceMs: 250,
      cleanupTimeoutMs: 5_000,
      launch: () => new Promise(resolve => setTimeout(() => resolve(stub as never), 500)),
    }),
    /scene browser launch timed out/
  )
  assert.equal(closeCalled, true, "late browser close was awaited before rejecting")
  assert.equal(killSignal, "SIGKILL", "hung late close killed the browser process")
})

test("a failRead scene proxy answers upgrades 503, including after a delay", { timeout: 4000 }, async () => {
  const upgradeStatus = (port: number) => new Promise<number>((resolve, reject) => {
    const client = request({ headers: { Connection: "Upgrade", Upgrade: "fixture" }, hostname: "127.0.0.1", port, path: "/fixture" })
    client.on("error", reject)
    client.on("response", response => { response.resume(); response.on("end", () => resolve(response.statusCode ?? 0)) })
    client.on("upgrade", (_response, socket) => { socket.destroy(); reject(new Error("upgrade unexpectedly completed")) })
    client.end()
  })
  // failRead already set when the upgrade arrives.
  const failed = await upgradeFixture(proxy => { proxy.failRead = /\/fixture/ })
  try {
    assert.equal(await upgradeStatus(failed.port), 503)
    assert.deepEqual(failed.received, [])
    assert.deepEqual(failed.hosts, [], "the failed upgrade never reached upstream")
  } finally {
    await failed.close()
  }
  // The scene turns failed while the upgrade is held by the delay: the
  // disposition is re-checked when the timer fires, not only on arrival.
  const held = await upgradeFixture(proxy => { proxy.delayMs = 250; proxy.delayRead = /\/fixture/ })
  try {
    const arrived = once(held.proxy.server, "upgrade")
    const status = upgradeStatus(held.port)
    await arrived
    held.proxy.failRead = /\/fixture/
    assert.equal(await status, 503)
    assert.deepEqual(held.hosts, [], "the delayed upgrade never reached upstream after failRead was set")
  } finally {
    await held.close()
  }
  // Same for unavailable set during the delay: the socket is dropped.
  const dropped = await upgradeFixture(proxy => { proxy.delayMs = 250; proxy.delayRead = /\/fixture/ })
  const client = request({ headers: { Connection: "Upgrade", Upgrade: "fixture" }, hostname: "127.0.0.1", port: dropped.port, path: "/fixture" })
  client.on("error", () => {})
  try {
    const arrived = once(dropped.proxy.server, "upgrade")
    const closed = new Promise<void>(resolve => client.once("close", () => resolve()))
    client.end()
    await arrived
    dropped.proxy.unavailable = true
    await closed
    assert.deepEqual(dropped.hosts, [], "the delayed upgrade never reached upstream after unavailable was set")
  } finally {
    client.destroy()
    await dropped.close()
  }
})
