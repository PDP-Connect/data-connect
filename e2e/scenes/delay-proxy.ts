// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A pass-through HTTP proxy between the console and the reference server
 * that can hold every request for a while. `shoot --loading` uses it to catch
 * the loading screen. Streams (server-sent events) pass through unbuffered.
 */

import { createServer, request, type ClientRequest, type Server } from "node:http"
import { connect, type Socket } from "node:net"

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
  const inbound = new Set<Socket>()
  const outgoing = new Set<ClientRequest>()
  const upgraded = new Set<Socket>()
  const delayed = new Set<ReturnType<typeof setTimeout>>()
  let closing = false
  let closed: Promise<Error | undefined> | undefined
  proxy.server.on("connection", socket => {
    if (closing) { socket.destroy(); return }
    inbound.add(socket)
    socket.once("close", () => inbound.delete(socket))
  })
  const close = proxy.server.close.bind(proxy.server)
  proxy.server.close = ((callback?: (error?: Error) => void) => {
    if (!closed) {
      closing = true
      closed = new Promise<Error | undefined>(resolve => {
        const deadline = setTimeout(() => resolve(new Error("scene proxy close timed out")), 1500)
        close(error => {
          clearTimeout(deadline)
          resolve((error as NodeJS.ErrnoException | undefined)?.code === "ERR_SERVER_NOT_RUNNING" ? undefined : error)
        })
        for (const timer of delayed) clearTimeout(timer)
        delayed.clear()
        for (const upstreamRequest of outgoing) upstreamRequest.destroy()
        for (const socket of upgraded) socket.destroy()
        for (const socket of inbound) socket.destroy()
      })
    }
    if (callback) void closed.then(callback)
    return proxy.server
  }) as Server["close"]
  proxy.server.on("upgrade", (req, socket, head) => {
    if (closing || proxy.unavailable) { socket.destroy(); return }
    const upstreamSocket = connect(Number(upstream.port), upstream.hostname, () => {
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`]
      for (let index = 0; index < req.rawHeaders.length; index += 2) lines.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`)
      upstreamSocket.write(`${lines.join("\r\n")}\r\n\r\n`)
      if (head.length) upstreamSocket.write(head)
      socket.pipe(upstreamSocket)
      upstreamSocket.pipe(socket)
    })
    upgraded.add(socket)
    upgraded.add(upstreamSocket)
    const abort = () => { socket.destroy(); upstreamSocket.destroy() }
    socket.once("close", abort)
    upstreamSocket.once("close", abort)
    socket.on("error", abort)
    upstreamSocket.on("error", abort)
    socket.once("close", () => upgraded.delete(socket))
    upstreamSocket.once("close", () => upgraded.delete(upstreamSocket))
  })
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
      outgoing.add(out)
      out.once("close", () => outgoing.delete(out))
      res.once("close", () => { if (!res.writableEnded) out.destroy() })
      out.on("error", () => {
        if (res.destroyed) return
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
    } else if (proxy.delayMs > 0 && (!proxy.delayRead || (req.method === "GET" && proxy.delayRead.test(req.url ?? "")))) {
      const timer = setTimeout(() => { delayed.delete(timer); if (!closing && !res.destroyed) forward() }, proxy.delayMs)
      delayed.add(timer)
      res.once("close", () => { clearTimeout(timer); delayed.delete(timer) })
    } else forward()
  })
  await new Promise<void>((resolve, reject) => {
    proxy.server.once("error", reject)
    proxy.server.listen(port, "127.0.0.1", () => { proxy.server.off("error", reject); resolve() })
  })
  return proxy
}
