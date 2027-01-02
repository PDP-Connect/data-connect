// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import pg from "pg";

import { makeFixture } from "./helpers/pairwise-rs-read-fixture.ts";
import Database from "./helpers/sqlite-driver.ts";

// A connector has many streams, and which connections a person can read does not depend on the stream. Asking again for
// each stream made the list of connectors slower with every source.

type Call = (this: { source?: string }, ...args: unknown[]) => unknown;

async function connectionReadsDuring(run: () => Promise<unknown>): Promise<string[]> {
  const probe = new Database(":memory:");
  const statement = probe.prepare("SELECT 1").constructor.prototype as Record<string, Call>;
  probe.close();
  const client = pg.Client.prototype as unknown as Record<string, Call>;
  const seen: string[] = [];
  const places = [[statement, "all"], [statement, "get"], [client, "query"]] as const;
  const originals = places.map(([prototype, method]) => prototype[method] as Call);
  for (const [index, [prototype, method]] of places.entries()) {
    const original = originals[index] as Call;
    prototype[method] = function counted(...args) {
      const first = args[0] as string | { text?: string; values?: unknown[] } | undefined;
      const [text, values] = this.source !== undefined ? [this.source, args] : typeof first === "string" ? [first, args[1]] : [first?.text ?? "", first?.values];
      // `record_reset_generation` belongs to the saves of the fixture that still settle, not to the list.
      if (/FROM\s+(?:connector_instances|people)\b/.test(text) && !text.includes("record_reset_generation")) seen.push(JSON.stringify([text, values]));
      return original.apply(this, args);
    };
  }
  try {
    await run();
  } finally {
    for (const [index, [prototype, method]] of places.entries()) prototype[method] = originals[index] as Call;
  }
  return seen;
}

test("the list of connectors asks for no connection twice, however many streams a connector has", async (t) => {
  const fx = await makeFixture(t);
  for (const read of [fx.owner, fx.client]) {
    let streams = 0;
    const reads = await connectionReadsDuring(async () => {
      const reply = await read("/v1/connectors");
      assert.equal(reply.status, 200, reply.text);
      const [item] = reply.body.data as { streams: unknown[] }[];
      streams = item?.streams.length ?? 0;
    });
    assert.ok(streams > 1, "the connector of the fixture has several streams");
    assert.ok(reads.length > 0, "the counter saw the reads");
    const repeated = reads.filter((call, index) => reads.indexOf(call) !== index);
    assert.deepEqual([...new Set(repeated)], []);
  }
});
