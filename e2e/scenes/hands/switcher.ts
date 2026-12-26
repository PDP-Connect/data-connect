// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The switcher: one plain page on the LAN listing running worlds and every scene by the page
 * it shows. Choosing a scene starts it (or reuses a running one). A world's own page shows its
 * address and its dials as buttons. "Open" signs in for the person (the password is never
 * shown) and sends them to the world through a small proxy: a world listens on 127.0.0.1
 * only, so the switcher gives each opened world a LAN port that forwards to it.
 *
 * Cookies belong to a host, not a port, so every world opened from one phone shares one
 * cookie jar: opening a world signs that phone into it and out of the one opened before.
 */

import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { createServer, type IncomingMessage, request as httpRequest, type Server, type ServerResponse } from "node:http"
import { connect } from "node:net"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import { chromium } from "playwright"
import { releasePort, claimPort } from "../claims.ts"
import type { Scene } from "../scene-types.ts"
import { sceneDir, PORT_RANGE } from "../stack.ts"
import { findChromium } from "../shoot.ts"
import { DIAL_APPLIES, DIAL_VALUES, type DialName } from "../world/dials.ts"
import { consoleRoutes, pathMatchesRoute } from "../gates.ts"
import { controlSocket, isRunning, listWorlds, readState, type WorldState } from "./registry.ts"

const escape = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

/** This computer's LAN address (the first private IPv4 on a physical-looking interface). */
export function lanAddress(): string {
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (/^(lo|docker|br-|veth|virbr|tailscale|wg|zt)/.test(name)) continue
    const found = list?.find(item => item.family === "IPv4" && !item.internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(item.address))
    if (found) return found.address
  }
  return "127.0.0.1"
}

interface Proxy {
  readonly port: number
  readonly server: Server
  readonly target: string
}

/**
 * Forward a LAN port to one world's console, rewriting its own address in headers both ways.
 * `alive()` is asked on every request and upgrade: once the world it was opened for is gone, the
 * proxy answers 410 and closes, so it never forwards to whatever reuses the port.
 */
export function startProxy(port: number, host: string, target: URL, alive: () => boolean, onDead: () => void): Promise<Server> {
  const self = `http://${host}:${port}`
  const rewriteRequest = (headers: IncomingMessage["headers"]) => {
    const out: Record<string, string | string[] | undefined> = { ...headers, host: target.host }
    for (const name of ["origin", "referer"]) if (typeof out[name] === "string") out[name] = (out[name] as string).replace(self, target.origin)
    return out
  }
  const gone = (res: { writeHead?: ServerResponse["writeHead"]; end: () => void; destroy?: () => void }) => {
    onDead()
    res.writeHead?.(410, { "content-type": "text/plain" })
    res.end()
  }
  const server = createServer((req, res) => {
    if (!alive()) return gone(res)
    const upstream = httpRequest({ headers: rewriteRequest(req.headers), host: target.hostname, method: req.method, path: req.url, port: target.port }, answer => {
      const headers = { ...answer.headers }
      if (typeof headers.location === "string") headers.location = headers.location.replace(target.origin, self)
      res.writeHead(answer.statusCode ?? 502, headers)
      answer.pipe(res)
    })
    upstream.on("error", error => {
      res.writeHead(502, { "content-type": "text/plain" })
      res.end(`The world does not answer: ${error.message}`)
    })
    req.pipe(upstream)
  })
  server.on("upgrade", (req, socket, head) => {
    if (!alive()) {
      onDead()
      socket.destroy()
      return
    }
    const upstream = connect(Number(target.port), target.hostname, () => {
      const headers = rewriteRequest(req.headers)
      const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(headers).flatMap(([name, value]) => (Array.isArray(value) ? value.map(v => `${name}: ${v}`) : value === undefined ? [] : [`${name}: ${value}`]))]
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`)
      if (head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on("error", () => socket.destroy())
    socket.on("error", () => upstream.destroy())
  })
  return new Promise((done, failed) => {
    server.once("error", failed)
    server.listen(port, host, () => done(server))
  })
}

function post(id: string, path: string, body: unknown): Promise<unknown> {
  return new Promise((done, failed) => {
    const req = httpRequest({ headers: { "content-type": "application/json" }, method: "POST", path, socketPath: controlSocket(id) }, res => {
      let text = ""
      res.on("data", chunk => {
        text += chunk
      })
      res.on("end", () => done(JSON.parse(text || "{}")))
    })
    req.on("error", failed)
    req.end(JSON.stringify(body))
  })
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<style>body{font:16px/1.4 system-ui,sans-serif;margin:16px;max-width:760px}button,a.b{font:inherit;min-height:44px;padding:8px 12px;margin:4px 4px 4px 0;border:1px solid #888;border-radius:6px;background:#f4f4f4;color:#111;text-decoration:none;display:inline-block}button.on{background:#111;color:#fff}h2{margin-top:28px}details{margin:6px 0}code{word-break:break-all}</style></head><body>${body}</body></html>`
}

export async function runSwitcher(options: { port: number; scenes: readonly Scene[]; codeRoot: string; log: (line: string) => void }) {
  const host = lanAddress()
  const proxies = new Map<string, Proxy>()
  const starting = new Map<string, Promise<string>>()

  const sceneById = new Map(options.scenes.map(scene => [scene.id, scene]))
  const routes = consoleRoutes(options.codeRoot)
  const byRoute = routes
    .map(route => ({ route, scenes: options.scenes.filter(scene => scene.pages.some(item => pathMatchesRoute(item.path, route))) }))
    .filter(row => row.scenes.length)

  /** Start a world for a scene, or reuse one already running it. */
  const start = (sceneId: string): Promise<string> => {
    const running = listWorlds().find(world => world.scene === sceneId && world.status === "ready")
    if (running) return Promise.resolve(running.id)
    const pending = starting.get(sceneId)
    if (pending) return pending
    const promise = new Promise<string>((done, failed) => {
      execFile(process.execPath, ["--import", "tsx", join(sceneDir, "cli.ts"), "up", sceneId, "--json"], { cwd: join(sceneDir, ".."), env: process.env, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
        starting.delete(sceneId)
        if (error) failed(new Error(stderr.trim().split("\n").pop() || error.message))
        else done(JSON.parse(stdout).id as string)
      })
    })
    starting.set(sceneId, promise)
    return promise
  }

  const closeProxy = (id: string) => {
    const proxy = proxies.get(id)
    if (!proxy) return
    proxies.delete(id)
    proxy.server.close()
    proxy.server.closeAllConnections?.()
    releasePort(proxy.port)
  }
  // A world can stop without the switcher (down, expiry, a crash): close its proxy within seconds.
  const reaper = setInterval(() => {
    for (const [id, proxy] of proxies) {
      const now = readState(id)
      if (!(isRunning(now) && now.url === proxy.target)) closeProxy(id)
    }
  }, 2000)
  reaper.unref()

  const proxyFor = async (world: WorldState): Promise<Proxy> => {
    const existing = proxies.get(world.id)
    if (existing) return existing
    const same = () => {
      const now = readState(world.id)
      return isRunning(now) && now.startedAt === world.startedAt && now.url === world.url
    }
    for (let port = PORT_RANGE[0]; port <= PORT_RANGE[1]; port++) {
      if (!claimPort(port)) continue
      try {
        const server = await startProxy(port, host, new URL(world.url as string), same, () => closeProxy(world.id))
        const proxy = { port, server, target: world.url as string }
        proxies.set(world.id, proxy)
        return proxy
      } catch {
        releasePort(port)
      }
    }
    throw new Error("No free port in 18700-18749 for the world's LAN address")
  }

  /** Sign in through the proxy, as the person's browser will reach it, and hand over the cookies. */
  const signInCookies = async (world: WorldState, proxy: Proxy): Promise<string[]> => {
    const browser = await chromium.launch({ executablePath: findChromium() })
    try {
      const context = await browser.newContext()
      const tab = await context.newPage()
      const base = `http://${host}:${proxy.port}`
      await tab.goto(`${base}/owner/login?return_to=%2F`)
      await tab.locator("input[type=password]").fill(readFileSync(world.passwordFile as string, "utf8").trim())
      await Promise.all([tab.waitForURL(url => !url.pathname.startsWith("/owner/login"), { timeout: 30_000 }), tab.keyboard.press("Enter")])
      return (await context.cookies(base)).map(
        cookie => `${cookie.name}=${cookie.value}; Path=${cookie.path}${cookie.httpOnly ? "; HttpOnly" : ""}${cookie.sameSite ? `; SameSite=${cookie.sameSite}` : ""}${cookie.expires > 0 ? `; Expires=${new Date(cookie.expires * 1000).toUTCString()}` : ""}`
      )
    } finally {
      await browser.close()
    }
  }

  const home = () => {
    const worlds = listWorlds()
    const worldList = worlds.length
      ? worlds.map(world => `<p><a class="b" href="/world/${world.id}">${escape(world.id)} · ${escape(world.scene)} · ${escape(world.status)}</a></p>`).join("")
      : "<p>No world is running.</p>"
    const sceneButton = (scene: Scene) =>
      `<form method="post" action="/start" style="display:inline"><input type="hidden" name="scene" value="${escape(scene.id)}"><button title="${escape(scene.title)}">${escape(scene.id)}</button></form>`
    const generated = ["one-of-each-kind", "household"].map(id => sceneButton({ id, pages: [], steps: [], title: id })).join("")
    const routeList = byRoute
      .map(row => `<details><summary>${escape(row.route)} (${row.scenes.length})</summary>${row.scenes.map(sceneButton).join("")}</details>`)
      .join("")
    return page("Worlds", `<h1>Worlds</h1>${worldList}<h2>Start a generated world</h2>${generated}<h2>Scenes by page</h2>${routeList}`)
  }

  const worldPage = (world: WorldState, proxy: Proxy | undefined) => {
    const dials = (Object.keys(DIAL_VALUES) as DialName[])
      .filter(name => DIAL_APPLIES[name] !== "fixed" && name !== "password" && name !== "desktopService" && name !== "computer")
      .map(
        name =>
          `<p><strong>${name}</strong> ${(DIAL_VALUES[name] as readonly string[])
            .map(
              value =>
                `<form method="post" action="/dial" style="display:inline"><input type="hidden" name="id" value="${world.id}"><input type="hidden" name="dial" value="${name}=${value}"><button class="${world.dials?.[name] === value ? "on" : ""}">${value}</button></form>`
            )
            .join("")}</p>`
      )
      .join("")
    const address = proxy ? `http://${host}:${proxy.port}` : "(not opened on the LAN yet)"
    return page(
      world.id,
      `<p><a href="/">All worlds</a></p><h1>${escape(world.id)}: ${escape(world.scene)}</h1><p>Address: <code>${escape(address)}</code></p><p><a class="b" href="/open/${world.id}">Open (signs you in)</a></p><h2>Dials</h2>${dials}<h2>Stop</h2><form method="post" action="/stop"><input type="hidden" name="id" value="${world.id}"><button>Stop this world</button></form>`
    )
  }

  const readForm = async (req: IncomingMessage) => {
    let body = ""
    for await (const chunk of req) body += chunk
    return new URLSearchParams(body)
  }
  const redirect = (res: ServerResponse, location: string, cookies: string[] = []) => {
    res.writeHead(303, { location, ...(cookies.length ? { "set-cookie": cookies } : {}) })
    res.end()
  }
  const show = (res: ServerResponse, status: number, html: string) => {
    res.writeHead(status, { "cache-control": "no-store", "content-type": "text/html; charset=utf-8" })
    res.end(html)
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://switcher")
      const worldMatch = /^\/(world|open)\/(w\d+)$/.exec(url.pathname)
      if (req.method === "GET" && url.pathname === "/") return show(res, 200, home())
      if (req.method === "POST" && url.pathname === "/start") {
        const scene = (await readForm(req)).get("scene") ?? ""
        if (!(sceneById.has(scene) || scene === "one-of-each-kind" || scene === "household")) return show(res, 404, page("Unknown", "<p>Unknown scene.</p><p><a href='/'>Back</a></p>"))
        return redirect(res, `/world/${await start(scene)}`)
      }
      if (worldMatch) {
        const state = readState(worldMatch[2] as string)
        if (!(isRunning(state) && state.status === "ready")) return show(res, 404, page("Gone", "<p>That world is not running.</p><p><a href='/'>Back</a></p>"))
        if (worldMatch[1] === "world") return show(res, 200, worldPage(state, proxies.get(state.id)))
        const proxy = await proxyFor(state)
        return redirect(res, `http://${host}:${proxy.port}/`, await signInCookies(state, proxy))
      }
      if (req.method === "POST" && url.pathname === "/dial") {
        const form = await readForm(req)
        const id = form.get("id") ?? ""
        await post(id, "/dial", { dials: [form.get("dial") ?? ""] })
        return redirect(res, `/world/${id}`)
      }
      if (req.method === "POST" && url.pathname === "/stop") {
        const id = (await readForm(req)).get("id") ?? ""
        await post(id, "/down", {}).catch(() => null)
        closeProxy(id)
        return redirect(res, "/")
      }
      show(res, 404, page("Not found", "<p>Not found.</p><p><a href='/'>Back</a></p>"))
    } catch (error) {
      show(res, 500, page("Error", `<p>${escape((error as Error).message)}</p><p><a href="/">Back</a></p>`))
    }
  })
  await new Promise<void>((done, failed) => {
    server.once("error", failed)
    // Only the chosen address: never every interface (a VPN or public one would publish owner access).
    server.listen(options.port, host, () => done())
  })
  options.log(`Switcher at http://${host}:${options.port}/ (Ctrl-C stops it; worlds keep running: scenes ls)`)
  await new Promise<void>(done => {
    process.once("SIGINT", done)
    process.once("SIGTERM", done)
  })
  server.close()
  clearInterval(reaper)
  for (const id of [...proxies.keys()]) closeProxy(id)
}
