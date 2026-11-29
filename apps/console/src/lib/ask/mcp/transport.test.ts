// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { ConsoleMcpSignedOutError, createConsoleMcpTransport } from "./transport.ts";

const message = { id: 1, jsonrpc: "2.0", method: "tools/list" } as const;

test("the transport posts JSON-RPC same-origin with cookies and no authorization header", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const transport = createConsoleMcpTransport({
    fetch: async (url, init) => {
      seen = { init: init ?? {}, url: String(url) };
      return Response.json({ id: 1, jsonrpc: "2.0", result: { tools: [] } });
    },
  });
  const reply = await transport.request(message);
  assert.deepEqual(reply.result, { tools: [] });
  assert.equal(seen?.url, "/api/chat/mcp");
  assert.equal(seen?.init.method, "POST");
  assert.equal(seen?.init.credentials, "same-origin");
  assert.equal(JSON.stringify(seen?.init.headers).toLowerCase().includes("authorization"), false);
});

test("a 401 surfaces as a signed-out error", async () => {
  const transport = createConsoleMcpTransport({
    fetch: async () => Response.json({ error: { code: "authentication_error" } }, { status: 401 }),
  });
  await assert.rejects(transport.request(message), ConsoleMcpSignedOutError);
});
