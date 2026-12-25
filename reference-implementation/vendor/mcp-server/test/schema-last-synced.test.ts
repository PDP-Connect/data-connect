// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createPdppMcpServer } from "../src/server.ts";

const SCHEMA = { data: { object: "schema", connectors: [{ object: "connector", streams: [{ name: "orders" }] }] } };

/** Asks for the schema of a server whose page for "orders" answers with `page`. */
async function askSchema(args: Record<string, unknown>, page: () => Response) {
  const asked: string[] = [];
  const { server } = createPdppMcpServer({
    providerUrl: "https://provider.test",
    accessToken: "scoped-token",
    fetch: (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      asked.push(url.pathname + url.search);
      return Promise.resolve(url.pathname === "/v1/schema" ? Response.json(SCHEMA) : page());
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "schema-last-synced-test", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const tools = await client.listTools();
  const result = await client.callTool({ name: "schema", arguments: args });
  await client.close();
  await server.close();
  const [shown] = result.content as [{ text: string }];
  return {
    asked,
    failed: result.isError === true,
    lastSynced: (result.structuredContent as { last_synced?: unknown }).last_synced,
    text: shown.text,
    titles: tools.tools.map((tool) => tool.title ?? ""),
  };
}

test("the schema of one kind of data says when it was last synced", async () => {
  const freshness = [
    { instance_id: "ins_a", last_success_at: "2026-12-25T09:00:00.000Z" },
    { instance_id: "ins_b", last_success_at: null },
  ];
  const answer = await askSchema({ stream: "orders", connection_id: "ins_a" }, () => Response.json({ freshness }));
  assert.ok(answer.asked.includes("/v1/streams/orders?connection_id=ins_a"), answer.asked.join(" "));
  assert.ok(answer.text.includes('last_synced instance_id="ins_a" at=2026-12-25T09:00:00.000Z\n'), answer.text);
  assert.ok(answer.text.includes('last_synced instance_id="ins_b" at=unknown\n'), answer.text);
  assert.match(answer.text, /first sync may still be running and records may be missing/u);
  assert.deepEqual(answer.lastSynced, freshness);

  const finished = await askSchema({ stream: "orders" }, () => Response.json({ freshness: [freshness[0]] }));
  assert.match(finished.text, /as new as its last sync/u);
  assert.doesNotMatch(finished.text, /may be missing/u);
});

test("a last sync that cannot be read leaves the schema as it was", async () => {
  const pages = [
    () => Response.json({ error: { code: "ambiguous_connection", message: "x" } }, { status: 409 }),
    () => Response.json({ name: "orders" }),
    () => {
      throw new Error("network");
    },
  ];
  for (const page of pages) {
    // biome-ignore lint/performance/noAwaitInLoops: one session, one call at a time.
    const answer = await askSchema({ stream: "orders" }, page);
    assert.equal(answer.failed, false);
    assert.match(answer.text, /orders/u);
    assert.doesNotMatch(answer.text, /last_synced/u);
    assert.equal(answer.lastSynced, undefined);
  }
});

test("the list of all data asks for no last sync", async () => {
  const answer = await askSchema({}, () => Response.json({}));
  assert.deepEqual(
    answer.asked.filter((path) => path.startsWith("/v1/streams")),
    []
  );
});

test("the names a person sees in the assistant are plain words", async () => {
  const { titles } = await askSchema({}, () => Response.json({}));
  assert.ok(titles.length >= 6);
  for (const title of titles) {
    assert.doesNotMatch(title, /PDPP|schema|query|aggregate|record|field/iu);
  }
});
