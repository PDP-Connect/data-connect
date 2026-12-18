// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer, request } from "node:http"
import { connect } from "node:net"
import { once } from "node:events"
import { test } from "node:test"
import { startDelayProxy } from "./delay-proxy.ts"
import { startFakeCdp } from "./fake-cdp.ts"
import { claimPort } from "./claims.ts"
import { ownSceneStartupListeners, releasePorts, sceneListenerCleanupFailedPorts, takePorts, teardownStack } from "./stack.ts"
import { collectSceneFlushChild } from "./scene-flush-child.ts"
import { closeSceneBrowser, closeSceneContext, closeSceneContexts, finishSceneOutputs, launchSceneBrowser, teardownSceneProxies, withSceneContextsTeardown, withViewerContextTeardown } from "./shoot.ts"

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
  // A close that rejects at once (already closed) beside a process
  // that positively exited must not earn a kill.
  killSignal = undefined
  const benign = {
    close: () => Promise.reject(new Error("browser already closed")),
    process: () => ({ kill: (signal?: string) => { killSignal = signal; return true }, exitCode: 0, signalCode: null }),
  }
  await assert.rejects(closeSceneBrowser(benign, 100), /browser already closed/)
  assert.equal(killSignal, undefined, "a benign close rejection does not kill an exited process")
  // The same already-closed rejection beside a present process whose
  // exit state is unknown (exitCode/signalCode undefined) does not
  // prove the browser is gone, so it is killed.
  const unknownExit = {
    close: () => Promise.reject(new Error("browser already closed")),
    process: () => ({ kill: (signal?: string) => { killSignal = signal; return true }, exitCode: undefined, signalCode: undefined }),
  }
  await assert.rejects(closeSceneBrowser(unknownExit, 100), /browser already closed/)
  assert.equal(killSignal, "SIGKILL", "unknown exit state on a present process is treated as alive")
  // A non-deadline, non-benign rejection (protocol/transport error while
  // the process is still alive and wedged) must still kill it.
  const wedged = { close: () => Promise.reject(new Error("Protocol error (Browser.close): Connection reset")), process: hung.process }
  await assert.rejects(closeSceneBrowser(wedged, 100), /Protocol error/)
  assert.equal(killSignal, "SIGKILL", "a wedged close rejection kills the browser process")
  // A "Target closed" protocol error does not prove the process is gone.
  killSignal = undefined
  const targetClosed = { close: () => Promise.reject(new Error("Protocol error (Browser.close): Target closed")), process: hung.process }
  await assert.rejects(closeSceneBrowser(targetClosed, 100), /Target closed/)
  assert.equal(killSignal, "SIGKILL", "a Target closed protocol error still kills the browser process")
})

test("browser teardown captures the process first, waits for exit after SIGKILL, and records an unavailable process", { timeout: 3000 }, async () => {
  // process() throwing / returning null on the failure path is
  // recorded in the error, not silently no-kill.
  await assert.rejects(
    closeSceneBrowser({ close: () => Promise.reject(new Error("close exploded")), process: () => { throw new Error("no process") } }, 50),
    /close exploded; browser process unavailable \(process\(\) threw: Error: no process\)/
  )
  await assert.rejects(
    closeSceneBrowser({ close: () => Promise.reject(new Error("close exploded")), process: () => null }, 50),
    /browser process unavailable \(process\(\) returned null\)/
  )
  // Close resolving while the process has not exited: bounded wait,
  // then SIGKILL, then wait for the actual exit before reporting.
  const proc: { kill(signal?: string): boolean; exitCode: number | null; signalCode: string | null } = {
    exitCode: null, signalCode: null,
    kill: (signal?: string) => { assert.equal(signal, "SIGKILL"); setTimeout(() => { proc.signalCode = "SIGKILL" }, 20); return true },
  }
  await assert.rejects(closeSceneBrowser({ close: async () => {}, process: () => proc }, 50), /had not exited; it was killed/)
  assert.equal(proc.signalCode, "SIGKILL", "teardown waited for the killed process to exit")
  // kill() returning false beside a non-exited process is recorded.
  await assert.rejects(
    closeSceneBrowser({ close: () => Promise.reject(new Error("wedged")), process: () => ({ kill: () => false, exitCode: null, signalCode: null }) }, 50),
    /wedged; kill\(SIGKILL\) returned false; browser process did not exit/
  )
  // A kill that exits promptly satisfies a failed close with the
  // original error only.
  const dying: typeof proc = { exitCode: null, signalCode: null, kill: () => { setTimeout(() => { dying.signalCode = "SIGKILL" }, 10); return true } }
  await assert.rejects(
    closeSceneBrowser({ close: () => Promise.reject(new Error("wedged")), process: () => dying }, 200),
    /^Error: wedged$/
  )
  assert.equal(dying.signalCode, "SIGKILL")
})

test("shared stack teardown quarantines unsettled proxy ports and releases the rest", { timeout: 3000 }, async () => {
  const ports = await takePorts(6)
  try {
    const errors = await teardownStack({
      ports,
      proxies: [
        { server: { close: (cb: (error?: Error) => void) => cb(new Error("as proxy stuck")) } },
        { server: { close: (cb: (error?: Error) => void) => cb() } },
        { server: { close: () => {} } },
      ],
    }, 50)
    assert.equal(errors.length, 2)
    assert.match(String(errors[0]), /as proxy stuck/)
    assert.match(String(errors[1]), /scene proxy close timed out/)
    // Proxies map to ports[3..]: the errored first proxy quarantines
    // ports[3] and the hung third proxy quarantines ports[5], so
    // neither is re-issued; the settled proxy's ports[4] and the
    // non-proxy ports[0..2] are released and claimable again.
    assert.equal(claimPort(ports[3]!), false, "errored proxy port stays quarantined")
    assert.equal(claimPort(ports[5]!), false, "hung proxy port stays quarantined")
    const reissued = await takePorts(4)
    try {
      assert.ok(!reissued.includes(ports[3]!), "quarantined port is not re-issued")
      assert.ok(!reissued.includes(ports[5]!), "quarantined port is not re-issued")
    } finally {
      releasePorts(reissued)
    }
    for (const port of [ports[0]!, ports[1]!, ports[2]!, ports[4]!])
      assert.equal(claimPort(port), true, `released port ${port} is claimable again`)
  } finally {
    releasePorts(ports)
  }
})

test("a startup abort at own() still quarantines the listener port when its close fails", { timeout: 3000 }, async () => {
  const ports = await takePorts(3)
  const controller = new AbortController()
  const stuck = {
    listening: true,
    close: (cb: (error?: Error) => void) => cb(new Error("listener close stuck")),
    closeAllConnections: () => {},
  }
  try {
    let caught: unknown
    try {
      await ownSceneStartupListeners(controller.signal, async own => {
        // The abort lands after the listener started but before
        // own() returns: ownership and the port mapping must
        // already be recorded together.
        controller.abort()
        own({ server: stuck as never }, ports[1])
      })
    } catch (error) {
      caught = error
    }
    const failedPorts = sceneListenerCleanupFailedPorts(caught)
    assert.deepEqual(failedPorts, [ports[1]], "the aborted listener's port is named for quarantine")
    releasePorts(ports.filter(port => !failedPorts?.includes(port)))
    assert.equal(claimPort(ports[1]!), false, "aborted listener port stays quarantined")
    assert.equal(claimPort(ports[0]!), true, "other ports are released")
    assert.equal(claimPort(ports[2]!), true, "other ports are released")
  } finally {
    releasePorts(ports)
  }
})

test("browser close shares one deadline across close, exit wait and SIGKILL wait", { timeout: 3000 }, async () => {
  // Slow-resolving close, process alive until killed: the kill is
  // issued inside the same 200ms bound, not after another full
  // timeout of exit waiting.
  const proc: { kill(signal?: string): boolean; exitCode: number | null; signalCode: string | null } = {
    exitCode: null, signalCode: null,
    kill: (signal?: string) => { assert.equal(signal, "SIGKILL"); setTimeout(() => { proc.signalCode = "SIGKILL" }, 10); return true },
  }
  const started = Date.now()
  await assert.rejects(
    closeSceneBrowser({ close: () => new Promise<void>(resolve => setTimeout(resolve, 60)), process: () => proc }, 200),
    /had not exited; it was killed/
  )
  assert.equal(proc.signalCode, "SIGKILL")
  assert.ok(Date.now() - started < 300, `close finished within its bound plus slack (took ${Date.now() - started}ms)`)
  // A close resolving near the bound beside a process that never
  // exits still finishes around the bound, not bound x3.
  let killSignal: string | undefined
  const startedSlow = Date.now()
  await assert.rejects(
    closeSceneBrowser({
      close: () => new Promise<void>(resolve => setTimeout(resolve, 160)),
      process: () => ({ kill: (signal?: string) => { killSignal = signal; return true }, exitCode: null, signalCode: null }),
    }, 200),
    /scene browser close timed out|did not exit/
  )
  assert.equal(killSignal, "SIGKILL", "the kill is not abandoned past the bound")
  assert.ok(Date.now() - startedSlow < 300, `slow close stayed bounded (took ${Date.now() - startedSlow}ms)`)
})

test("browser close distinguishes a missing process() method from a null return", { timeout: 3000 }, async () => {
  await assert.rejects(
    closeSceneBrowser({ close: () => Promise.reject(new Error("close exploded")) }, 50),
    /close exploded; browser process unavailable \(no process\(\) method\)/
  )
})

test("closing viewer contexts attempts every context and returns every error", { timeout: 3000 }, async () => {
  const closed: number[] = []
  const errors = await closeSceneContexts([
    { close: () => new Promise<void>(() => {}) },
    { close: async () => { closed.push(2) } },
    { close: async () => { closed.push(3) } },
    { close: () => Promise.reject(new Error("second cause")) },
    { close: () => Promise.reject(undefined) },
  ], 50)
  assert.equal(errors.length, 3, "every close failure is returned, including a reasonless rejection")
  assert.match(String(errors[0]), /scene browser context close timed out/)
  assert.match(String(errors[1]), /second cause/)
  assert.match(String(errors[2]), /without a reason/)
  assert.deepEqual(closed, [2, 3], "later contexts still close after the first hangs")
  assert.deepEqual(await closeSceneContexts([{ close: async () => {} }], 50), [])
})

async function upgradeFixture(proxySetup: (proxy: Awaited<ReturnType<typeof startDelayProxy>>) => void) {
  const upstream = createServer()
  const received: string[] = []
  const hosts: (string | undefined)[] = []
  const origins: (string | undefined)[] = []
  const referers: (string | undefined)[] = []
  const forwardedHosts: (string | undefined)[] = []
  const sockets = new Set<import("node:net").Socket>()
  upstream.on("upgrade", (request, socket) => {
    hosts.push(request.headers.host)
    origins.push(request.headers.origin)
    referers.push(request.headers.referer)
    forwardedHosts.push(request.headers["x-forwarded-host"])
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
  return { proxy, received, hosts, origins, referers, forwardedHosts, upstreamHost: `127.0.0.1:${addr.port}`, port: local.port, close }
}

test("an upgrade through the scene proxy completes 101 and echoes bytes both ways", { timeout: 4000 }, async () => {
  const { received, hosts, origins, referers, forwardedHosts, upstreamHost, port, close } = await upgradeFixture(() => {})
  const client = request({ headers: { Connection: "Upgrade", Origin: `http://127.0.0.1:${port}`, Referer: `http://127.0.0.1:${port}/page`, Upgrade: "fixture", "X-Forwarded-Host": `127.0.0.1:${port}, other.example` }, hostname: "127.0.0.1", port, path: "/fixture" })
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
    assert.deepEqual(origins, [`http://${upstreamHost}`], "a proxy-named Origin is rewritten to the upstream authority")
    assert.deepEqual(referers, [`http://${upstreamHost}/page`], "a proxy-named Referer is rewritten to the upstream authority")
    assert.deepEqual(forwardedHosts, [`${upstreamHost}, other.example`], "only the proxy-named X-Forwarded-Host list entry is rewritten")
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
  // Same for unavailableRead set during the delay.
  const droppedRead = await upgradeFixture(proxy => { proxy.delayMs = 250; proxy.delayRead = /\/fixture/ })
  const readClient = request({ headers: { Connection: "Upgrade", Upgrade: "fixture" }, hostname: "127.0.0.1", port: droppedRead.port, path: "/fixture" })
  readClient.on("error", () => {})
  try {
    const arrived = once(droppedRead.proxy.server, "upgrade")
    const closed = new Promise<void>(resolve => readClient.once("close", () => resolve()))
    readClient.end()
    await arrived
    droppedRead.proxy.unavailableRead = /\/fixture/
    await closed
    assert.deepEqual(droppedRead.hosts, [], "the delayed upgrade never reached upstream after unavailableRead was set")
  } finally {
    readClient.destroy()
    await droppedRead.close()
  }
})

test("viewer contexts close on the capture throw path without masking it", { timeout: 3000 }, async () => {
  const failures: Parameters<typeof withViewerContextTeardown>[1] = []
  const closed: string[] = []
  const viewer = (name: string, fail = false) => ({
    context: { close: async () => { closed.push(name); if (fail) throw new Error(`${name} close failed`) } },
    forwarding: { closing: false },
  })
  const viewers = [viewer("a"), viewer("b", true)]
  await assert.rejects(
    withViewerContextTeardown(() => viewers, failures, "scene-1", async () => { throw new Error("capture exploded") }),
    /capture exploded/,
    "the original capture error propagates unmasked"
  )
  assert.deepEqual(closed, ["a", "b"], "every viewer context closes even when capture throws")
  assert.ok(viewers.every(v => v.forwarding.closing), "forwarding is marked closing before contexts close")
  assert.equal(failures.length, 1)
  assert.match(failures[0]!.message, /b close failed/)
  assert.equal(failures[0]!.scene, "scene-1")
  // viewers() itself throwing in teardown must not mask the capture error.
  const guardFailures: Parameters<typeof withViewerContextTeardown>[1] = []
  await assert.rejects(
    withViewerContextTeardown(() => { throw new Error("viewer list exploded") }, guardFailures, "scene-2", async () => { throw new Error("capture exploded") }),
    /capture exploded/
  )
  assert.equal(guardFailures.length, 1)
  assert.match(guardFailures[0]!.message, /viewer list exploded/)
})

test("proxy teardown bounds a hung proxy, attempts the rest, and quarantines unsettled ports", { timeout: 3000 }, async () => {
  const closed: string[] = []
  let quarantined: readonly number[] | undefined
  const proxy = (name: string, port: number, close: (cb: (error?: Error) => void) => void) =>
    ({ port, server: { close: (cb: (error?: Error) => void) => { closed.push(name); close(cb) } } })
  const errors = await teardownSceneProxies([
    proxy("hung", 4101, () => {}),
    proxy("throws", 4102, () => { throw new Error("close threw") }),
    proxy("errors", 4103, cb => cb(new Error("close errored"))),
    proxy("good", 4104, cb => cb()),
  ], ports => { quarantined = ports }, 50)
  assert.deepEqual(closed, ["hung", "throws", "errors", "good"], "every proxy close is attempted")
  assert.deepEqual(quarantined, [4101, 4102, 4103], "ports whose close never settled or settled with an error are quarantined; only a clean close is releasable")
  assert.equal(errors.length, 3)
  assert.match(String(errors[0]), /scene proxy close timed out/)
  assert.match(String(errors[1]), /close threw/)
  assert.match(String(errors[2]), /close errored/)
  // A throwing release callback is recorded, not masking the close errors.
  const releaseErrors = await teardownSceneProxies(
    [proxy("good2", 4105, cb => cb(new Error("close errored")))],
    () => { throw new Error("release exploded") }, 50)
  assert.equal(releaseErrors.length, 2)
  assert.match(String(releaseErrors[0]), /close errored/)
  assert.match(String(releaseErrors[1]), /release exploded/)
  // A proven ERR_SERVER_NOT_RUNNING is a clean settle: the server was
  // never listening, so its port is releasable and no error is kept.
  let notRunningQuarantined: readonly number[] | undefined
  const notRunning = Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" })
  const notRunningErrors = await teardownSceneProxies(
    [proxy("not-running", 4106, cb => cb(notRunning))],
    ports => { notRunningQuarantined = ports }, 50)
  assert.deepEqual(notRunningQuarantined, [], "ERR_SERVER_NOT_RUNNING does not quarantine the port")
  assert.deepEqual(notRunningErrors, [])
})

test("a real delay proxy whose close deadline fires quarantines its port", { timeout: 5000 }, async () => {
  const proxy = await startDelayProxy(0, "http://127.0.0.1:9")
  const local = proxy.server.address()
  assert.ok(local && typeof local === "object")
  // Hold a connection open and wedge it: destroying the server-side
  // socket has no effect, so the underlying server close stays
  // pending past the proxy's internal 1500ms deadline, which then
  // resolves the close callback with a timeout error while the
  // server may still be listening. Waits are event-driven only.
  const accepted = once(proxy.server, "connection")
  const client = connect(local.port, "127.0.0.1")
  client.on("error", () => {})
  const [serverSocket] = await accepted
  const destroyServerSocket = serverSocket.destroy.bind(serverSocket)
  serverSocket.destroy = (() => serverSocket) as typeof serverSocket.destroy
  try {
    let quarantined: readonly number[] | undefined
    const errors = await teardownSceneProxies(
      [{ port: local.port, server: proxy.server }],
      ports => { quarantined = ports })
    assert.deepEqual(quarantined, [local.port], "a proxy close that errors on its internal deadline quarantines its port")
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]), /scene proxy close timed out/)
  } finally {
    const closed = once(proxy.server, "close")
    client.destroy()
    destroyServerSocket()
    await closed
  }
})

test("a browser-close failure refreshes outputs even after an output error, at run level", { timeout: 3000 }, async () => {
  const failures: Parameters<typeof finishSceneOutputs>[2] = []
  const writes: number[] = []
  await assert.rejects(
    finishSceneOutputs(
      async () => { writes.push(failures.length); throw new Error("disk full") },
      async () => { throw new Error("browser wedged") },
      failures
    ),
    /disk full/,
    "the original output error still throws"
  )
  assert.deepEqual(writes, [0, 1], "outputs are refreshed after the close failure so it reaches the manifest")
  assert.equal(failures.length, 1)
  assert.equal(failures[0]!.scene, "(run)", "teardown failure is run-level, not the first scene")
  assert.match(failures[0]!.message, /browser wedged/)
  // Clean close: no refresh, no failure.
  const cleanFailures: Parameters<typeof finishSceneOutputs>[2] = []
  let cleanWrites = 0
  await finishSceneOutputs(async () => { cleanWrites++ }, async () => {}, cleanFailures)
  assert.equal(cleanWrites, 1)
  assert.deepEqual(cleanFailures, [])
})

test("proxy rewrites https/default-port/duplicate/list authorities to the upstream scheme and host", { timeout: 4000 }, async () => {
  const seen: Record<string, string | undefined>[] = []
  const upstream = createServer((req, res) => { seen.push(req.headers); res.end("ok") })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  const addr = upstream.address()
  assert.ok(addr && typeof addr === "object")
  const upstreamHost = `127.0.0.1:${addr.port}`
  const proxy = await startDelayProxy(0, `http://${upstreamHost}`)
  const local = proxy.server.address()
  assert.ok(local && typeof local === "object")
  const get = (headers: Record<string, string | string[]>) => new Promise<void>((resolve, reject) => {
    const client = request({ headers, hostname: "127.0.0.1", port: local.port, path: "/", setHost: false }, res => {
      res.resume(); res.once("end", resolve)
    })
    client.once("error", reject)
    client.end()
  })
  try {
    // https Origin naming the proxy becomes the upstream http origin;
    // duplicate Origin headers arrive comma-joined and each is rewritten.
    await get({ Host: `127.0.0.1:${local.port}`, Origin: [`https://127.0.0.1:${local.port}`, `https://127.0.0.1:${local.port}`],
      Referer: `https://127.0.0.1:${local.port}/page`, "X-Forwarded-Host": `127.0.0.1:${local.port}, other.example` })
    assert.equal(seen[0]!.origin, `http://${upstreamHost}, http://${upstreamHost}`)
    assert.equal(seen[0]!.referer, `http://${upstreamHost}/page`)
    assert.equal(seen[0]!["x-forwarded-host"], `${upstreamHost}, other.example`)
    // Default-port/case forms: Host carries :80, Origin omits it.
    await get({ Host: "LOCALHOST:80", Origin: "http://localhost", "X-Forwarded-Host": "LocalHost:80, other.example" })
    assert.equal(seen[1]!.origin, `http://${upstreamHost}`)
    assert.equal(seen[1]!["x-forwarded-host"], `${upstreamHost}, other.example`)
    // Scheme-blind stripping must not conflate authorities: with Host
    // "localhost:80", an http Origin/Referer or X-Forwarded-Host
    // naming localhost:443 never named this plain-http proxy, so
    // none of them is rewritten to the upstream.
    await get({ Host: "localhost:80", Origin: "http://localhost:443",
      Referer: "http://localhost:443/page", "X-Forwarded-Host": "localhost:443, other.example" })
    assert.equal(seen[2]!.origin, "http://localhost:443")
    assert.equal(seen[2]!.referer, "http://localhost:443/page")
    assert.equal(seen[2]!["x-forwarded-host"], "localhost:443, other.example")
    // Effective ports decide, not bare hosts: https://localhost:443
    // has effective port 443, never named this plain-http proxy on
    // effective port 80, and is left untouched...
    await get({ Host: "localhost:80", Origin: "https://localhost:443", Referer: "https://localhost:443/page" })
    assert.equal(seen[3]!.origin, "https://localhost:443")
    assert.equal(seen[3]!.referer, "https://localhost:443/page")
    // ...while https://localhost:80 names the proxy by effective
    // port and rewrites to the upstream origin.
    await get({ Host: "localhost:80", Origin: "https://localhost:80", Referer: "https://localhost:80/page" })
    assert.equal(seen[4]!.origin, `http://${upstreamHost}`)
    assert.equal(seen[4]!.referer, `http://${upstreamHost}/page`)
  } finally {
    proxy.server.closeAllConnections()
    upstream.closeAllConnections()
    if (proxy.server.listening) await new Promise<void>(resolve => proxy.server.close(() => resolve()))
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

test("abort after a successful startup does not close owned listeners; teardown twice releases once", { timeout: 3000 }, async () => {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const controller = new AbortController()
  const ports = await takePorts(4)
  try {
    await ownSceneStartupListeners(controller.signal, async own => { own({ server }, ports[3]) })
    controller.abort()
    assert.equal(server.listening, true, "post-success abort leaves the listener to its owner")
    const stack = { ports, proxies: [{ server }] }
    assert.deepEqual(await teardownStack(stack), [])
    assert.equal(server.listening, false)
    assert.deepEqual(await teardownStack(stack), [], "second teardown is a no-op, not a re-release")
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    releasePorts(ports)
  }
})

test("a hung context close is bounded and stack teardown still runs", { timeout: 3000 }, async () => {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const ports = await takePorts(4)
  try {
    await assert.rejects(closeSceneContext({ close: () => new Promise<void>(() => {}) }, 20), /timed out|deadline/i)
    assert.deepEqual(await teardownStack({ ports, proxies: [{ server }] }), [])
    assert.equal(server.listening, false)
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    releasePorts(ports)
  }
})

test("an abort after the last own() fails startup and closes the owned listener", { timeout: 3000 }, async () => {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const controller = new AbortController()
  try {
    await assert.rejects(
      ownSceneStartupListeners(controller.signal, async own => {
        own({ server }, 4191)
        // The abort lands after the final own(), while start() is
        // still awaiting, and start() then resolves: startup must
        // fail with the abort, not hand out the closing listener.
        controller.abort()
        return "started"
      }),
      /abort/i
    )
    assert.equal(server.listening, false, "the owned listener is closed, not handed out")
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test("a broken proxy-to-port mapping still closes every proxy and releases nothing", { timeout: 3000 }, async () => {
  const ports = await takePorts(4)
  const closed: string[] = []
  try {
    const errors = await teardownStack({
      ports,
      proxies: [
        { server: { close: (cb: (error?: Error) => void) => { closed.push("first"); cb() } } },
        { server: { close: (cb: (error?: Error) => void) => { closed.push("second"); cb(new Error("second proxy stuck")) } } },
      ],
    }, 50)
    assert.deepEqual(closed, ["first", "second"], "every proxy close is attempted despite the broken mapping")
    assert.equal(errors.length, 2, "the close error plus the mapping error")
    assert.match(String(errors[0]), /second proxy stuck/)
    assert.match(String(errors[1]), /2 proxies for 4 ports; ports quarantined/)
    for (const port of ports)
      assert.equal(claimPort(port), false, `port ${port} stays quarantined: nothing is released`)
  } finally {
    releasePorts(ports)
  }
})

test("teardownSceneProxies twice releases once, by array and by server set", { timeout: 3000 }, async () => {
  let closes = 0
  let releases = 0
  const proxies = [{ port: 4192, server: { close: (cb: (error?: Error) => void) => { closes++; cb() } } }]
  assert.deepEqual(await teardownSceneProxies(proxies, () => { releases++ }, 50), [])
  assert.deepEqual(await teardownSceneProxies(proxies, () => { releases++ }, 50), [], "same array: no second release")
  assert.deepEqual(
    await teardownSceneProxies([{ port: 4192, server: proxies[0]!.server }], () => { releases++ }, 50),
    [],
    "fresh array over the same server: no second release"
  )
  assert.equal(closes, 1)
  assert.equal(releases, 1, "release runs exactly once, so re-claimed ports are never released by a repeat")
})

test("startup and teardown share one close: a pending close is joined, not reported settled", { timeout: 3000 }, async () => {
  let closes = 0
  let finishClose: (() => void) | undefined
  const server = {
    // Already not listening because a close is in flight elsewhere.
    listening: false,
    close: (cb: (error?: Error) => void) => {
      closes++
      finishClose = () => cb(Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" }))
    },
    closeAllConnections: () => {},
  }
  let quarantined: readonly number[] | undefined
  const startup = ownSceneStartupListeners(new AbortController().signal, async own => {
    own({ server: server as never }, 4193)
    throw new Error("fixture readiness failed")
  })
  const teardown = teardownSceneProxies([{ port: 4193, server }], ports => { quarantined = ports }, 1000)
  let teardownSettled = false
  void teardown.then(() => { teardownSettled = true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(teardownSettled, false, "teardown joins the pending close instead of settling on !listening")
  assert.equal(closes, 1, "one close call across both paths")
  finishClose!()
  await assert.rejects(startup, /fixture readiness failed/)
  assert.deepEqual(await teardown, [])
  assert.deepEqual(quarantined, [], "the joined close settled cleanly, so the port is releasable")
  assert.equal(closes, 1)
})

test("teardownSceneProxies tracks release per server: partial overlap, subset, empty set", { timeout: 3000 }, async () => {
  const make = (port: number) => {
    let closes = 0
    return { port, closes: () => closes, server: { close: (cb: (error?: Error) => void) => { closes++; cb() } } }
  }
  const a = make(4201)
  const b = make(4202)
  const releases: { quarantined: readonly number[]; tornDown: readonly number[] }[] = []
  const release = (quarantined: readonly number[], tornDown: readonly number[]) => { releases.push({ quarantined, tornDown }) }
  assert.deepEqual(await teardownSceneProxies([a], release, 50), [])
  assert.deepEqual(await teardownSceneProxies([a, b], release, 50), [], "partial overlap tears down only the fresh server")
  assert.deepEqual(releases, [
    { quarantined: [], tornDown: [4201] },
    { quarantined: [], tornDown: [4202] },
  ], "the already-released port is never handed to a release function again")
  assert.equal(a.closes(), 1)
  assert.equal(b.closes(), 1)
  assert.deepEqual(await teardownSceneProxies([a], release, 50), [], "subset of a torn-down set is a no-op")
  assert.deepEqual(await teardownSceneProxies([], release, 50), [], "empty set is already torn down")
  assert.deepEqual(await teardownSceneProxies([], release, 50), [], "a fresh empty array is still already torn down")
  assert.equal(releases.length, 2, "no release for subset or empty calls")
  const c = make(4203)
  assert.deepEqual(await teardownSceneProxies([c, c], release, 50), [], "a duplicated server tears down once")
  assert.equal(c.closes(), 1)
  assert.deepEqual(releases[2], { quarantined: [], tornDown: [4203] })
})

test("a throwing release function still counts as the one release", { timeout: 3000 }, async () => {
  let releases = 0
  const proxy = { port: 4204, server: { close: (cb: (error?: Error) => void) => cb() } }
  const errors = await teardownSceneProxies([proxy], () => { releases++; throw new Error("release exploded") }, 50)
  assert.equal(errors.length, 1)
  assert.match(String(errors[0]), /release exploded/)
  const again = await teardownSceneProxies([proxy], () => { releases++ }, 50)
  assert.equal(releases, 1, "no retry double-release")
  assert.equal(again.length, 1, "the prior failure is still reported")
})

test("throwing signIn or seed still closes the context once and tears down", { timeout: 3000 }, async () => {
  for (const stage of ["signIn", "seed"] as const) {
    let closes = 0
    let teardowns = 0
    const reported: unknown[] = []
    const contexts: { close(): Promise<void> }[] = []
    const signIn = async () => { if (stage === "signIn") throw new Error("signIn exploded") }
    const seed = async () => { if (stage === "seed") throw new Error("seed exploded") }
    await assert.rejects(
      withSceneContextsTeardown(
        () => contexts,
        async () => { teardowns++; return [] },
        (_kind, error) => { reported.push(error) },
        async () => {
          contexts.push({ close: async () => { closes++ } })
          await signIn()
          await seed()
        }
      ),
      new RegExp(`${stage} exploded`),
      "the original error propagates unmasked"
    )
    assert.equal(closes, 1, `${stage} throw: context closed exactly once`)
    assert.equal(teardowns, 1, `${stage} throw: teardown still runs`)
    assert.deepEqual(reported, [])
  }
  // A close failure is reported, teardown still runs, and the
  // run's own error still wins.
  let teardowns = 0
  const reported: [string, unknown][] = []
  await assert.rejects(
    withSceneContextsTeardown(
      () => [{ close: async () => { throw new Error("close exploded") } }],
      async () => { teardowns++; return [new Error("teardown error")] },
      (kind, error) => { reported.push([kind, error]) },
      async () => { throw new Error("seed exploded") }
    ),
    /seed exploded/
  )
  assert.equal(teardowns, 1)
  assert.deepEqual(reported.map(([kind, error]) => [kind, String(error)]), [
    ["context", "Error: close exploded"],
    ["teardown", "Error: teardown error"],
  ])
})

test("a throwing reporter does not skip teardown or mask the run's error", { timeout: 3000 }, async () => {
  let teardowns = 0
  await assert.rejects(
    withSceneContextsTeardown(
      () => { throw new Error("contexts exploded") },
      async () => { teardowns++; return [new Error("teardown error")] },
      () => { throw new Error("stderr closed") },
      async () => { throw new Error("seed exploded") }
    ),
    /seed exploded/
  )
  assert.equal(teardowns, 1)
})
