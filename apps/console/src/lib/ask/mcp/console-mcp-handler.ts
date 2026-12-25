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
import { ORDINARY_BODY_MAX_BYTES, readBodyWithin } from "../../request-body.ts";
import { scopeToOwnerReads } from "./owner-rs-client.ts";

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
  /** Told once per request how it went. The line holds no arguments, results or person data. */
  log?: (line: RequestLogLine) => void;
  serverVersion?: string;
}

/** One request, for the server's log: what ran and how it went, nothing the person asked or got back. */
export interface RequestLogLine {
  durationMs: number;
  /** Why it failed: the refusal's code, or the class of what was thrown. Absent when it worked. */
  errorClass?: string;
  /** The MCP method, only when it is one the endpoint allows. */
  method?: string;
  status: number;
  /** The tool called, only when it is one of the read tools. */
  tool?: string;
}

type Trace = Pick<RequestLogLine, "errorClass" | "method" | "tool">;

function json(status: number, error: { code: string; message: string }, trace?: Trace): Response {
  if (trace) {
    trace.errorClass = error.code;
  }
  return Response.json({ error }, { headers: { "cache-control": "no-store" }, status });
}

function refusal(id: unknown, message: string, trace: Trace): Response {
  trace.errorClass = "not_allowed";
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

/** The method and read tool of a request that passed the allowlists; nothing from its arguments. */
function whatRan(message: unknown): Pick<Trace, "method" | "tool"> {
  const { method, params } = message as { method?: string; params?: { name?: string } };
  return {
    ...(method === undefined ? {} : { method }),
    ...(method === "tools/call" && params?.name !== undefined ? { tool: params.name } : {}),
  };
}

export async function handleConsoleMcp(request: Request, deps: ConsoleMcpDeps): Promise<Response> {
  const began = performance.now();
  const trace: Trace = {};
  let status = 500;
  try {
    const response = await respond(request, deps, trace);
    status = response.status;
    return response;
  } catch (error) {
    trace.errorClass = error instanceof Error ? error.name : "unknown";
    throw error;
  } finally {
    const errorClass = trace.errorClass ?? (status >= 400 ? `http_${status}` : undefined);
    deps.log?.({
      durationMs: Math.round(performance.now() - began),
      status,
      ...(errorClass === undefined ? {} : { errorClass }),
      ...(trace.method === undefined ? {} : { method: trace.method }),
      ...(trace.tool === undefined ? {} : { tool: trace.tool }),
    });
  }
}

async function respond(request: Request, deps: ConsoleMcpDeps, trace: Trace): Promise<Response> {
  if (!deps.isAllowedHost(request.headers.get("host") ?? "")) {
    return json(403, { code: "host_not_allowed", message: "Host not allowed." }, trace);
  }
  if (request.method !== "POST") {
    return Response.json({ error: { code: "method_not_allowed", message: "Use POST." } }, { status: 405 });
  }
  if (!sameOrigin(request) || request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    return json(403, { code: "invalid_origin", message: "This endpoint is for the DataConnect console only." }, trace);
  }
  if (!(await deps.hasOwnerSession(request))) {
    return json(401, { code: "authentication_error", message: "Sign in to DataConnect to use Chat." }, trace);
  }

  const body = await readBodyWithin(request, ORDINARY_BODY_MAX_BYTES);
  if (body instanceof Response) {
    trace.errorClass = "request_too_large";
    return body;
  }
  const text = new TextDecoder().decode(body);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return json(400, { code: "invalid_request", message: "Body must be JSON." }, trace);
  }
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    const blocked = notAllowed(message);
    if (blocked) {
      return refusal(blocked.id, blocked.reason, trace);
    }
  }
  Object.assign(trace, whatRan(Array.isArray(parsed) ? parsed[0] : parsed));

  const providerUrl = new URL(request.url).origin;
  let token: string;
  try {
    token = await deps.getOwnerToken();
  } catch {
    return json(503, { code: "unavailable", message: "Your DataConnect didn’t answer. Try again." }, trace);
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
