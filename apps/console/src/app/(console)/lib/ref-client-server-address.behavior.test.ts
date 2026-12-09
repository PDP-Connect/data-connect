// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mock, test } from "node:test";

/**
 * The Connect page reads the server address as an optional extra: when the read fails it shows a neutral
 * retry. A server that accepts the request and then never answers, or sends the start of the answer and
 * never finishes it, must fail that read too, not hold the page on the framework's own wait. Real HTTP
 * servers and the real `fetch` here, so the abort signal is proven to cover both waits.
 */
let asUrl = "";
mock.module("server-only", { exports: {} });
mock.module("./verify-session.ts", { exports: { verifyDashboardSession: async () => undefined } });
mock.module(new URL("./owner-token.ts", import.meta.url).href, {
  exports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    getAsInternalUrl: () => asUrl,
    withOwnerSessionCookie: async (init: RequestInit = {}) => init,
    ReferenceServerUnreachableError: class extends Error {},
  },
});
const client = import("./ref-client.ts");

async function serve(handler: Parameters<typeof createServer>[1]): Promise<Server> {
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  asUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return server;
}

async function closed(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

test("an answer that arrives is read", async () => {
  const server = await serve((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "server_address", mcp_resource: "https://data.example/mcp", you_run_this_server: false }));
  });
  try {
    const { getServerAddress } = await client;
    assert.deepEqual(await getServerAddress(2000), { object: "server_address", mcp_resource: "https://data.example/mcp", you_run_this_server: false });
  } finally {
    await closed(server);
  }
});

test("a request the server never answers is cut off at the deadline", async () => {
  const server = await serve(() => {
    // Accepted, never answered.
  });
  try {
    const { getServerAddress } = await client;
    const started = Date.now();
    await assert.rejects(getServerAddress(150));
    assert.ok(Date.now() - started < 3000, "it gave up on its own deadline");
  } finally {
    await closed(server);
  }
});

test("an answer whose body never finishes is cut off at the deadline", async () => {
  const server = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"object":"server_address",');
    // The rest of the body never comes.
  });
  try {
    const { getServerAddress } = await client;
    const started = Date.now();
    await assert.rejects(getServerAddress(150));
    assert.ok(Date.now() - started < 3000, "it gave up on its own deadline");
  } finally {
    await closed(server);
  }
});
