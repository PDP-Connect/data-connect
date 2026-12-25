// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app the person connects. It knows only the address the person gives it, and signs in the way real apps do: ask the
 * address, follow it to the sign-in service, register, send the person to the permission page, trade the code for a key.
 */
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

const json = { Accept: "application/json, text/event-stream", "Content-Type": "application/json" }

async function answer(response: Response, asked: string): Promise<Record<string, unknown>> {
  const text = await response.text()
  if (!response.ok) throw new Error(`${asked} answered ${response.status}: ${text.slice(0, 300)}`)
  return JSON.parse(text) as Record<string, unknown>
}

export class MadeUpApp {
  readonly name: string
  private readonly address: string
  private readonly server: Server
  private readonly verifier = randomBytes(32).toString("base64url")
  private readonly state = randomBytes(16).toString("base64url")
  private returned?: URLSearchParams
  private clientId = ""
  private tokenEndpoint = ""
  private key = ""

  private constructor(name: string, address: string, server: Server) {
    this.name = name
    this.address = address
    this.server = server
  }

  static async start(name: string, address: string): Promise<MadeUpApp> {
    const server = createServer()
    const app = new MadeUpApp(name, address, server)
    server.on("request", (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/callback") app.returned = url.searchParams
      response.setHeader("Content-Type", "text/html").end("<main>The app is connected. You can close this page.</main>")
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    return app
  }

  private get callback(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/callback`
  }

  /** Where the app sends the person. */
  async permissionPage(): Promise<string> {
    const refused = await this.ask("initialize", { capabilities: {}, clientInfo: { name: this.name, version: "1" }, protocolVersion: "2025-06-18" })
    const resource = /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate") ?? "")?.[1]
    if (refused.status !== 401 || !resource) throw new Error(`${this.address} answered ${refused.status} and did not say where to sign in`)
    const { authorization_servers: servers } = await answer(await fetch(resource), resource)
    const issuer = new URL((servers as string[])[0]!)
    const metadata = await answer(await fetch(new URL("/.well-known/oauth-authorization-server", issuer)), "The sign-in service")
    const registered = await answer(
      await fetch(String(metadata.registration_endpoint), {
        body: JSON.stringify({
          client_name: this.name,
          grant_types: ["authorization_code"],
          redirect_uris: [this.callback],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
        headers: json,
        method: "POST",
      }),
      "Registering the app"
    )
    this.clientId = String(registered.client_id)
    this.tokenEndpoint = String(metadata.token_endpoint)
    const page = new URL(String(metadata.authorization_endpoint))
    page.search = new URLSearchParams({
      client_id: this.clientId,
      code_challenge: createHash("sha256").update(this.verifier).digest("base64url"),
      code_challenge_method: "S256",
      redirect_uri: this.callback,
      response_type: "code",
      scope: "mcp",
      state: this.state,
    }).toString()
    return page.href
  }

  /** The person came back from the permission page: trade what they brought for the app's key. */
  async signIn(): Promise<void> {
    for (let waited = 0; !this.returned && waited < 20_000; waited += 100) await new Promise(next => setTimeout(next, 100))
    const code = this.returned?.get("code")
    if (!code) throw new Error(`The person never came back to the app with permission (${this.returned ?? "no return"})`)
    if (this.returned?.get("state") !== this.state) throw new Error("The person came back with another app's answer")
    const token = await answer(
      await fetch(this.tokenEndpoint, {
        body: new URLSearchParams({ client_id: this.clientId, code, code_verifier: this.verifier, grant_type: "authorization_code", redirect_uri: this.callback }),
        headers: { Accept: "application/json" },
        method: "POST",
      }),
      "Trading the code"
    )
    this.key = String(token.access_token)
  }

  /** What the app gets when it reads one type of data; an empty text when it is refused. */
  async reads(stream: string): Promise<string> {
    const response = await this.ask("tools/call", { arguments: { limit: 10, stream }, name: "query_records" })
    if (response.status === 401 || response.status === 403) return ""
    const text = await response.text()
    if (!response.ok) throw new Error(`Reading ${stream} answered ${response.status}: ${text.slice(0, 300)}`)
    return text
  }

  stop(): void {
    this.server.close()
    this.server.closeAllConnections()
  }

  private ask(method: string, params: object): Promise<Response> {
    return fetch(this.address, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
      headers: { ...json, ...(this.key ? { Authorization: `Bearer ${this.key}` } : {}) },
      method: "POST",
      signal: AbortSignal.timeout(30_000),
    })
  }
}
