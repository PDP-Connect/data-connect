// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { explorerPeekParam } from "../components/views/explorer-utils.ts";
import { buildPeek } from "./explore-data-assembler.ts";

const PEEK = explorerPeekParam({ connectionId: null, connectorId: "health", recordId: "r1", stream: "visits" });
const SECRET = "SECRET-2026-03-04T09:00:00Z";

const METADATA = {
  consent_time_field: "diagnosed_at",
  cursor_field: null,
  field_capabilities: {
    diagnosed_at: { granted: false, type: "timestamp" },
    subject: { granted: true, type: "text" },
  },
};

function dataSource(data: Record<string, unknown>, getStreamMetadata: () => Promise<unknown> = async () => METADATA) {
  return {
    getRecord: async () => ({ data, emitted_at: "2026-12-01T00:00:00Z", id: "r1" }),
    getStreamMetadata,
  } as never;
}

test("peek props never carry a withheld field's value, body or time", async () => {
  const peek = await buildPeek(PEEK, new Map(), dataSource({ diagnosed_at: SECRET, subject: "Re: lunch" }), "http://rs");
  assert.ok(peek);
  assert.doesNotMatch(JSON.stringify(peek), /SECRET/);
  assert.equal(peek.semanticTimestamp, null);
  assert.deepEqual(
    peek.fields.map((f) => [f.name, f.state]),
    [["diagnosed_at", "withheld"], ["subject", "visible"]]
  );
  assert.match(peek.bodyJson ?? "", /Re: lunch/);
});

test("peek of an already-redacted response renders the same way", async () => {
  const peek = await buildPeek(PEEK, new Map(), dataSource({ subject: "Re: lunch" }), "http://rs");
  assert.ok(peek);
  assert.equal(peek.semanticTimestamp, null);
  assert.deepEqual(
    peek.fields.map((f) => [f.name, f.state]),
    [["diagnosed_at", "withheld"], ["subject", "visible"]]
  );
});

const BODY = { diagnosed_at: SECRET, subject: "SECRET-subject-line" };

async function assertNoBodyReachesClient(getStreamMetadata: () => Promise<unknown>) {
  const peek = await buildPeek(PEEK, new Map(), dataSource(BODY, getStreamMetadata), "http://rs");
  assert.ok(peek);
  assert.doesNotMatch(JSON.stringify(peek), /SECRET/);
  assert.equal(peek.bodyJson, null);
  assert.deepEqual(peek.fields, []);
  assert.equal(peek.semanticTimestamp, null);
  assert.ok(peek.error);
}

test("when the metadata read fails, no body field reaches the peek props", async () => {
  await assertNoBodyReachesClient(async () => {
    throw new Error("metadata unavailable");
  });
});

test("when the metadata has no field capabilities, no body field reaches the peek props", async () => {
  await assertNoBodyReachesClient(async () => ({ consent_time_field: "diagnosed_at", cursor_field: null }));
  await assertNoBodyReachesClient(async () => null);
});

test("a field with granted:true stays visible even if usable is false", async () => {
  const peek = await buildPeek(
    PEEK,
    new Map(),
    dataSource({ subject: "Re: lunch" }, async () => ({
      field_capabilities: { subject: { granted: true, type: "text", usable: false } },
    })),
    "http://rs"
  );
  assert.ok(peek);
  assert.deepEqual(peek.fields.map((f) => [f.name, f.state]), [["subject", "visible"]]);
});

test("a metadata read that fails says the record could not be loaded, a missing field policy says it is not shown", async () => {
  const failed = await buildPeek(PEEK, new Map(), dataSource(BODY, async () => {
    throw new Error("timeout");
  }), "http://rs");
  assert.equal(failed?.error, "This could not be loaded. Reload this page to try again.");
  const absent = await buildPeek(PEEK, new Map(), dataSource(BODY, async () => ({ cursor_field: null })), "http://rs");
  assert.equal(absent?.error, "Field permissions could not be read, so this record is not shown.");
});
