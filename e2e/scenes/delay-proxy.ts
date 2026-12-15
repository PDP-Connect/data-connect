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
  delayRead?: RegExp | undefined
  unavailable?: boolean
  unavailableRead?: RegExp | undefined
  failRead?: RegExp | undefined
  approvalSubmitRetryable?: boolean | undefined
  holdSummaryRead(): SummaryReadHold
}

type SummaryReadDisposition = "release" | "reject" | "cancel"

export interface SummaryReadHold {
  readonly entered: Promise<void>
  /** Status sent by the first intercepted HTTP response, if it finished. */
  readonly answered: Promise<number | null>
  release(): void
  reject(): void
  clear(): void
}

function isSummaryRead(method: string | undefined, url: string | undefined): boolean {
  return method === "GET" && url?.split("?", 1)[0] === "/_ref/dataset/summary"
}

export async function startDelayProxy(port: number, target: string): Promise<DelayProxy> {
  const upstream = new URL(target)
  let active: {
    enter(): boolean
    answer(status: number | null): void
    readonly disposition: Promise<SummaryReadDisposition>
  } | undefined
  const proxy: DelayProxy = {
    delayMs: 0,
    server: createServer(),
    holdSummaryRead() {
      if (active) throw new Error("A summary read hold is already in use")
      let enteredOnce = false
      let signalEntered!: () => void
      let answer!: (status: number | null) => void
      let decide!: (result: SummaryReadDisposition) => void
      const entered = new Promise<void>(resolve => { signalEntered = resolve })
      const answered = new Promise<number | null>(resolve => { answer = resolve })
      const disposition = new Promise<SummaryReadDisposition>(resolve => { decide = resolve })
      const owned = {
        enter() {
          if (enteredOnce) return false
          enteredOnce = true
          signalEntered()
          return true
        },
        answer,
        disposition,
      }
      active = owned
      return {
        entered,
        answered,
        release: () => decide("release"),
        reject: () => decide("reject"),
        clear() {
          if (active === owned) active = undefined
          decide("cancel")
        },
      }
    },
  }
  proxy.server.on("request", (req, res) => {
    const unavailableRead = req.method === "GET" && proxy.unavailableRead?.test(req.url ?? "")
    if (proxy.unavailable || unavailableRead) {
      req.socket.destroy()
      return
    }
    const forward = () => {
      if (req.method === "GET" && proxy.failRead?.test(req.url ?? "")) {
        res.writeHead(503)
        res.end()
        return
      }
      if (
        proxy.approvalSubmitRetryable !== undefined &&
        req.method === "POST" && /^\/oauth\/authorize\/consent-challenges\/[^/]+\/accept$/.test(req.url ?? "")
      ) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "server_error", retryable: proxy.approvalSubmitRetryable }))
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
    const hold = active
    if (hold && isSummaryRead(req.method, req.url)) {
      if (hold.enter()) {
        res.once("finish", () => hold.answer(res.statusCode))
        res.once("close", () => hold.answer(null))
      }
      void hold.disposition.then(result => {
        if (res.destroyed) return
        if (result === "release") forward()
        else if (result === "reject") res.writeHead(503).end()
        else res.destroy()
      })
    } else if (proxy.delayMs > 0 && (!proxy.delayRead || (req.method === "GET" && proxy.delayRead.test(req.url ?? "")))) setTimeout(forward, proxy.delayMs)
    else forward()
  })
  await new Promise<void>(done => proxy.server.listen(port, "127.0.0.1", done))
  return proxy
}
