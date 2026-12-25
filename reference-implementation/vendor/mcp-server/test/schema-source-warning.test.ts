// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createPdppMcpServer } from "../src/server.ts";

test("schema says which source did not answer, in the text and in the result", async () => {
  const warning = { code: "source_unavailable", message: "Source cin_b returned 503" };
  const body = {
    data: { object: "schema", connectors: [{ object: "connector", streams: [{ name: "orders" }] }] },
    meta: { package: { member_count: 2, partial: true }, warnings: [warning] },
  };
  const { server } = createPdppMcpServer({
    providerUrl: "https://provider.test",
    accessToken: "scoped-token",
    fetch: () =>
      Promise.resolve(
        new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
      ),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "schema-source-warning-test", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  for (const args of [{}, { stream: "orders", detail: "full" }]) {
    // biome-ignore lint/performance/noAwaitInLoops: one session, one call at a time.
    const result = await client.callTool({ name: "schema", arguments: args });
    const [shown] = result.content as [{ text: string }];
    assert.ok(shown.text.startsWith("warning: Source cin_b returned 503. "), shown.text);
    assert.ok(shown.text.includes("orders"), "the sources that answered are still listed");
    assert.deepEqual((result.structuredContent as { warnings?: unknown }).warnings, [warning]);
  }

  await client.close();
  await server.close();
});
