// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A pass-through HTTP proxy between the console and the reference server
 * that can hold every request for a while. `shoot --loading` uses it to catch
 * the loading screen. Streams (server-sent events) pass through unbuffered.
 */

import { createServer, request, type Server } from "node:http"

export interface DelayProxy {
  readonly server: Server
  delayMs: number
  unavailable?: boolean
  failRead?: RegExp | undefined
}

export async function startDelayProxy(port: number, target: string): Promise<DelayProxy> {
  const upstream = new URL(target)
  const proxy: DelayProxy = { delayMs: 0, server: createServer() }
  proxy.server.on("request", (req, res) => {
    if (proxy.unavailable) {
      req.socket.destroy()
      return
    }
    const forward = () => {
      if (req.method === "GET" && proxy.failRead?.test(req.url ?? "")) {
        res.writeHead(503)
        res.end()
        return
      }
      const out = request(
        { headers: req.headers, hostname: upstream.hostname, method: req.method, path: req.url, port: upstream.port },
        answer => {
          res.writeHead(answer.statusCode ?? 502, answer.headers)
          answer.pipe(res)
        }
      )
      out.on("error", () => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
      req.pipe(out)
    }
    if (proxy.delayMs > 0) setTimeout(forward, proxy.delayMs)
    else forward()
  })
  await new Promise<void>(done => proxy.server.listen(port, "127.0.0.1", done))
  return proxy
}
