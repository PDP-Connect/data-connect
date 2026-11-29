// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Ask's MCP endpoint for the signed-in person's console tab.
 *
 * It speaks the same MCP Streamable HTTP, with the same six read tools, as the
 * public `/mcp`, but it is authorised by the console session, not by a grant:
 * the person is already signed in, and Explore already reads all of their
 * records that way. The public `/mcp` is untouched and still refuses owner
 * bearers.
 *
 * Every request must be same-origin JSON, carry a valid owner session, and be
 * a read: only the methods and tools in the allowlists below get through. The
 * owner bearer is minted and held server-side (`deps.getOwnerToken`); the
 * browser holds only its session cookie.
 */
import { scopeToOwnerReads } from "./owner-rs-client.ts";

export const ASK_MCP_PATH = "/api/chat/mcp";

/** The read tools of the public `/mcp`. Anything else is refused here too. */
const READ_TOOLS: ReadonlySet<string> = new Set([
  "schema",
  "query_records",
  "aggregate",
  "search",
  "fetch",
  "read_record_field",
]);

const READ_METHODS: ReadonlySet<string> = new Set(["initialize", "ping", "tools/list", "tools/call"]);

export interface ConsoleMcpDeps {
  /** True when this request carries a valid owner session. Asks the authorization server. */
  hasOwnerSession: (request: Request) => Promise<boolean>;
  /** Owner bearer for `/v1` reads. Server-side only. */
  getOwnerToken: () => Promise<string>;
  isAllowedHost: (host: string) => boolean;
  /** Resource server base for the tools' own reads. */
  rsUrl: string;
  serverVersion?: string;
}

function json(status: number, error: { code: string; message: string }): Response {
  return Response.json({ error }, { headers: { "cache-control": "no-store" }, status });
}

function refusal(id: unknown, message: string): Response {
  return Response.json(
    { error: { code: -32601, message }, id: id ?? null, jsonrpc: "2.0" },
    { headers: { "cache-control": "no-store" }, status: 403 }
  );
}

function sameOrigin(request: Request): boolean {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  if (!(host && origin)) {
    return false;
  }
  try {
    if (new URL(origin).host !== host) {
      return false;
    }
  } catch {
    return false;
  }
  const site = request.headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}

function notAllowed(message: unknown): { id: unknown; reason: string } | null {
  if (typeof message !== "object" || message === null) {
    return { id: null, reason: "Not an MCP message." };
  }
  const { id, method, params } = message as { id?: unknown; method?: unknown; params?: { name?: unknown } };
  if (typeof method !== "string") {
    // A response to the server; Ask's server never sends requests.
    return { id: id ?? null, reason: "Not an MCP request." };
  }
  if (method.startsWith("notifications/")) {
    return null;
  }
  if (!READ_METHODS.has(method)) {
    return { id, reason: `Chat reads records only; ${method} is not available.` };
  }
  if (method === "tools/call" && !(typeof params?.name === "string" && READ_TOOLS.has(params.name))) {
    return { id, reason: "Chat reads records only; that tool is not available." };
  }
  return null;
}

export async function handleConsoleMcp(request: Request, deps: ConsoleMcpDeps): Promise<Response> {
  if (!deps.isAllowedHost(request.headers.get("host") ?? "")) {
    return json(403, { code: "host_not_allowed", message: "Host not allowed." });
  }
  if (request.method !== "POST") {
    return Response.json({ error: { code: "method_not_allowed", message: "Use POST." } }, { status: 405 });
  }
  if (!sameOrigin(request) || request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    return json(403, { code: "invalid_origin", message: "This endpoint is for the DataConnect console only." });
  }
  if (!(await deps.hasOwnerSession(request))) {
    return json(401, { code: "authentication_error", message: "Sign in to DataConnect to use Chat." });
  }

  const text = await request.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return json(400, { code: "invalid_request", message: "Body must be JSON." });
  }
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    const blocked = notAllowed(message);
    if (blocked) {
      return refusal(blocked.id, blocked.reason);
    }
  }

  const providerUrl = new URL(request.url).origin;
  let token: string;
  try {
    token = await deps.getOwnerToken();
  } catch {
    return json(503, { code: "unavailable", message: "Your DataConnect didn't answer. Try again." });
  }
  // Loaded on demand: the package's entries are ESM-only.
  const { RsClient } = await import("@pdpp/mcp-server");
  const { handleStreamableHttpRequest } = await import("@pdpp/mcp-server/server");
  return handleStreamableHttpRequest(
    new Request(request.url, {
      body: text,
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      method: "POST",
    }),
    {
      accessToken: token,
      fetch: globalThis.fetch,
      providerUrl,
      rsClient: scopeToOwnerReads(
        new RsClient({ accessToken: token, fetch: globalThis.fetch, providerUrl: deps.rsUrl })
      ),
      serverName: "dataconnect-chat-mcp",
      serverVersion: deps.serverVersion ?? "0.0.0",
    }
  );
}
