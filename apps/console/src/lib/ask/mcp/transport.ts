// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Browser side of Ask's MCP connection: JSON-RPC over same-origin POST to the
 * console's own endpoint. There is no token concept here. The browser sends
 * its session cookie and the browser's own `Origin` header, which the
 * endpoint requires to match; nothing secret is ever held by this code.
 */

export const ASK_MCP_ENDPOINT = "/api/chat/mcp";

export interface JsonRpcRequest {
  readonly id: number | string;
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly error?: { readonly code: number; readonly message: string };
  readonly id: number | string | null;
  readonly jsonrpc: "2.0";
  readonly result?: unknown;
}

/** The seam Ask's MCP client uses. Any transport with this shape can stand in. */
export interface McpTransport {
  request(message: JsonRpcRequest, options?: { readonly signal?: AbortSignal }): Promise<JsonRpcResponse>;
}

/** Signed out: the endpoint answered 401. The host clears Ask and offers sign-in. */
export class ConsoleMcpSignedOutError extends Error {
  constructor() {
    super("Sign in to DataConnect to use Chat.");
    this.name = "ConsoleMcpSignedOutError";
  }
}

export class ConsoleMcpHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ConsoleMcpHttpError";
    this.status = status;
  }
}

export function createConsoleMcpTransport(
  options: { readonly endpoint?: string; readonly fetch?: typeof globalThis.fetch } = {}
): McpTransport {
  const endpoint = options.endpoint ?? ASK_MCP_ENDPOINT;
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  return {
    async request(message, { signal } = {}) {
      const response = await doFetch(endpoint, {
        body: JSON.stringify(message),
        cache: "no-store",
        credentials: "same-origin",
        headers: { accept: "application/json", "content-type": "application/json" },
        method: "POST",
        ...(signal ? { signal } : {}),
      });
      if (response.status === 401) {
        throw new ConsoleMcpSignedOutError();
      }
      const body = (await response.json().catch(() => null)) as JsonRpcResponse | null;
      if (!(body && body.jsonrpc === "2.0")) {
        throw new ConsoleMcpHttpError(response.status, `Chat's connection answered ${response.status}.`);
      }
      return body;
    },
  };
}
