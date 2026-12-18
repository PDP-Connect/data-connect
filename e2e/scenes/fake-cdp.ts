// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A fake remote browser for scenes. It speaks just enough of the Chrome DevTools
 * Protocol for the reference server's streaming companion: it accepts every command,
 * and once a screencast starts it answers with one still picture of an invented
 * sign-in page (a phone- or desktop-sized one by the requested width), again after
 * each acknowledgement. The server reaches it by the address the connector registers
 * for the run, as it would reach a real browser. Test tool only; never shipped.
 */

import { readFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { WebSocketServer, type WebSocket } from "ws"
import { logCall } from "./world/call-log.ts"
import { readDials } from "./world/dials.ts"

const assets = join(dirname(fileURLToPath(import.meta.url)), "assets")
const pictures = {
  desktop: readFileSync(join(assets, "fake-sign-in-desktop.jpg")).toString("base64"),
  phone: readFileSync(join(assets, "fake-sign-in-phone.jpg")).toString("base64"),
}
/** The same invented page one step later: it asks for a security code instead of a password. */
const codePictures = {
  desktop: readFileSync(join(assets, "fake-code-desktop.jpg")).toString("base64"),
  phone: readFileSync(join(assets, "fake-code-phone.jpg")).toString("base64"),
}

export interface FakeCdp {
  readonly server: Server
  readonly wsUrl: string
  /** Commands received, newest last, for a scene that needs to prove input arrived. */
  readonly log: string[]
  delayMs: number
}

/** `worldDir`: the world whose `browser` dial this browser obeys ("down": every connection is dropped). */
export async function startFakeCdp(port: number, worldDir?: string): Promise<FakeCdp> {
  const server = createServer((_, res) => res.writeHead(404).end())
  const sockets = new WebSocketServer({ server })
  const log: string[] = []
  const fake: FakeCdp = { delayMs: 0, log, server, wsUrl: `ws://127.0.0.1:${port}/devtools/page/scene-page` }
  sockets.on("connection", (socket: WebSocket, request) => {
    // A page whose browser is lost: the connection drops as soon as the server opens it.
    const lost = request.url?.endsWith("-lost") === true
    const dial = worldDir ? readDials(worldDir).browser : "ok"
    if (worldDir) logCall(worldDir, { answer: dial === "down" || lost ? "connection dropped" : "ok", caller: null, dependency: "browser", dial, operation: "connect" })
    if (lost || dial === "down") {
      socket.terminate()
      return
    }
    const asksForCode = request.url?.endsWith("-code") === true
    const shown = asksForCode ? codePictures : pictures
    let width = 1280
    let frames = 0
    const frame = () =>
      socket.send(
        JSON.stringify({
          method: "Page.screencastFrame",
          params: {
            data: width < 600 ? shown.phone : shown.desktop,
            metadata: { deviceHeight: 800, deviceWidth: width < 600 ? 390 : 1280, offsetTop: 0, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0, timestamp: Date.now() / 1000 },
            sessionId: ++frames,
          },
        })
      )
    socket.on("message", raw => {
      const message = JSON.parse(String(raw)) as { id: number; method: string; params?: { width?: number } }
      log.push(message.method)
      if (message.method === "Emulation.setDeviceMetricsOverride" && message.params?.width) width = message.params.width
      socket.send(JSON.stringify({ id: message.id, result: {} }))
      if (message.method === "Page.startScreencast") setTimeout(frame, 50)
      // Keep the picture fresh without a stream of frames: one more after each acknowledgement.
      if (message.method === "Page.screencastFrameAck") setTimeout(frame, 1500)
    })
  })
  // browser=down also ends the connections already open: the browser is lost mid sign-in.
  const watch = worldDir
    ? setInterval(() => {
        if (sockets.clients.size === 0 || readDials(worldDir).browser !== "down") return
        logCall(worldDir, { answer: "connection dropped", caller: null, dependency: "browser", dial: "down", operation: "drop-open" })
        for (const client of sockets.clients) client.terminate()
      }, 500)
    : null
  watch?.unref()
  // A port that cannot be bound rejects here, after releasing what this function set up, so a
  // scene startup that owns the listeners opened before it can close them.
  try {
    await new Promise<void>((resolve, reject) => {
      // The WebSocket server re-emits the HTTP server's errors; both must be heard while binding.
      server.once("error", reject)
      sockets.once("error", reject)
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject)
        sockets.off("error", reject)
        resolve()
      })
    })
  } catch (error) {
    if (watch) clearInterval(watch)
    sockets.close()
    throw error
  }
  const close = server.close.bind(server)
  server.close = ((callback?: (error?: Error) => void) => {
    if (watch) clearInterval(watch)
    for (const client of sockets.clients) client.terminate()
    return close(callback)
  }) as Server["close"]
  return fake
}
