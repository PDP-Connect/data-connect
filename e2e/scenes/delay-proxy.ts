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
  // Scenes only proxy plain http locally; speaking plaintext to a TLS port
  // would fail every request, so reject https instead of pretending to.
  if (upstream.protocol !== "http:")
    throw new Error(`delay proxy target must be http (https is not supported), got ${upstream.protocol}`)
  const upstreamPort = upstream.port ? Number(upstream.port) : 80
  // Host is rewritten to the upstream, so an Origin/Referer naming the
  // proxy would no longer match it and origin-vs-host validation upstream
  // would reject a handshake that previously matched. Rewrite those
  // authorities (and X-Forwarded-Host) to the upstream when they name the
  // proxy host the client used; leave foreign origins untouched.
  // Authorities compare by host plus effective port (explicit port,
  // else the scheme default; Host/X-Forwarded-Host are plain http, so
  // their default is 80). Stripping a default port to a bare host
  // conflates distinct authorities: with Host "localhost:80" (proxy
  // effective port 80), a foreign Origin "https://localhost:443"
  // (effective port 443) never named this proxy and must not be
  // rewritten, while "https://localhost:80" does name it by
  // effective port and must be. URL parsing drops the scheme's
  // default port from .host/.port, so Origin/Referer effective ports
  // come from the scheme when .port is empty.
  const authorityKey = (authority: string, scheme: "http" | "https"): string => {
    // Canonicalise through URL on both sides: "[0:0::1]:p" and
    // "[::ffff:127.0.0.1]:p" must key the same as the URL-normalised
    // "[::1]:p" / "[::ffff:7f00:1]:p" an Origin carries.
    try {
      const raw = authority.trim()
      // Read an explicit port from the raw text: URL drops ":80" under
      // http:, so "https://host:80" would otherwise key as host:443.
      const explicit = /^(?:\[[^\]]*\]|[^:]*):(\d+)$/.exec(raw)?.[1]
      const parsed = new URL(`http://${raw}`)
      const port = explicit ? Number(explicit) : scheme === "https" ? 443 : 80
      return `${parsed.hostname.toLowerCase()}:${port}`
    } catch {
      return authority.trim().toLowerCase()
    }
  }
  const rewriteAuthority = (name: string, value: string, proxyHost: string | undefined): string => {
    const lower = name.toLowerCase()
    if (!proxyHost) return value
    const proxy = authorityKey(proxyHost, "http")
    if (lower === "x-forwarded-host")
      return value.split(",").map(entry => authorityKey(entry, "http") === proxy ? upstream.host : entry.trim()).join(", ")
    if (lower !== "origin" && lower !== "referer") return value
    // Duplicate headers arrive comma-joined on the HTTP path; rewrite each
    // proxy-named entry. Split only before a scheme so a comma inside a
    // Referer path is not mistaken for a list separator.
    return value.split(/,\s*(?=https?:\/\/)/i).map(entry => {
      try {
        const parsed = new URL(entry.trim())
        // Only http/https entries name a web origin; a foreign scheme
        // (ftp://localhost:80) is left untouched, never coerced.
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return entry.trim()
        const scheme = parsed.protocol === "https:" ? "https" : "http"
        const effective = authorityKey(parsed.host, scheme)
        if (effective !== proxy) return entry.trim()
        parsed.protocol = upstream.protocol
        parsed.host = upstream.host
        return lower === "origin" ? parsed.origin : parsed.href
      } catch { return entry.trim() }
    }).join(", ")
  }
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
    // Upgrades get the same disposition as HTTP reads, so a loading or
    // unavailable-read scene is not defeated by a live websocket.
    const unavailableRead = req.method === "GET" && proxy.unavailableRead?.test(req.url ?? "")
    if (closing || proxy.unavailable || unavailableRead) { socket.destroy(); return }
    if (req.method === "GET" && proxy.failRead?.test(req.url ?? "")) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
      return
    }
    const forwardUpgrade = () => {
    // Re-check every disposition when a delayed upgrade finally forwards:
    // the scene may have turned failed/unavailable while it was held.
    const unavailableNow = req.method === "GET" && proxy.unavailableRead?.test(req.url ?? "")
    if (closing || socket.destroyed || proxy.unavailable || unavailableNow) { socket.destroy(); return }
    if (req.method === "GET" && proxy.failRead?.test(req.url ?? "")) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
      return
    }
    const upstreamSocket = connect(upstreamPort, upstream.hostname, () => {
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`]
      let sawHost = false
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index]!
        // The upstream must see its own Host, not the proxy's, or vhost /
        // origin validation on the handshake rejects the upgrade. Origin
        // and friends naming the proxy are rewritten to match (above).
        if (name.toLowerCase() === "host") { sawHost = true; lines.push(`Host: ${upstream.host}`) }
        else lines.push(`${name}: ${rewriteAuthority(name, req.rawHeaders[index + 1]!, req.headers.host)}`)
      }
      if (!sawHost) lines.push(`Host: ${upstream.host}`)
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
    }
    if (proxy.delayMs > 0 && (!proxy.delayRead || (req.method === "GET" && proxy.delayRead.test(req.url ?? "")))) {
      const timer = setTimeout(() => { delayed.delete(timer); forwardUpgrade() }, proxy.delayMs)
      delayed.add(timer)
      socket.once("close", () => { clearTimeout(timer); delayed.delete(timer) })
    } else forwardUpgrade()
  })
  proxy.server.on("request", (req, res) => {
    const unavailableRead = req.method === "GET" && proxy.unavailableRead?.test(req.url ?? "")
    if (proxy.unavailable || unavailableRead) {
      req.socket.destroy()
      return
    }
    const forward = () => {
      // Re-check every disposition when a held request finally forwards
      // (delay or summary-hold release): the scene may have turned
      // unavailable while it was held, as upgrades already re-check.
      const unavailableNow = req.method === "GET" && proxy.unavailableRead?.test(req.url ?? "")
      if (closing || proxy.unavailable || unavailableNow) { req.socket.destroy(); return }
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
      const headers = { ...req.headers, host: upstream.host }
      for (const name of ["origin", "referer", "x-forwarded-host"] as const)
        if (typeof headers[name] === "string") headers[name] = rewriteAuthority(name, headers[name], req.headers.host)
      const out = request(
        { headers, hostname: upstream.hostname, method: req.method, path: req.url, port: upstreamPort },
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
