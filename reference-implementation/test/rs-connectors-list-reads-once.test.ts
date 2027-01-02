// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { makeFixture } from "./helpers/pairwise-rs-read-fixture.ts";
import Database from "./helpers/sqlite-driver.ts";

// A connector has many streams, and which connections a person can read does not depend on the stream. Asking again for
// each stream made the list of connectors slower with every source (tnunamak/backlog#713).

type Call = (this: { source: string }, ...args: unknown[]) => unknown;

async function connectionReadsDuring(run: () => Promise<unknown>): Promise<string[]> {
  const probe = new Database(":memory:");
  const prototype = probe.prepare("SELECT 1").constructor.prototype as Record<string, Call>;
  probe.close();
  const seen: string[] = [];
  const originals = ["all", "get"].map((method) => [method, prototype[method] as Call] as const);
  for (const [method, original] of originals) {
    prototype[method] = function counted(...args) {
      // `record_reset_generation` belongs to the saves of the fixture that still settle, not to the list.
      if (/FROM (?:connector_instances|people)\b/.test(this.source) && !this.source.includes("record_reset_generation")) seen.push(JSON.stringify([this.source, args]));
      return original.apply(this, args);
    };
  }
  try {
    await run();
  } finally {
    for (const [method, original] of originals) prototype[method] = original;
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
