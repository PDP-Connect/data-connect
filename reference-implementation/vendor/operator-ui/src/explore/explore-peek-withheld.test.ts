// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { explorerPeekParam } from "../components/views/explorer-utils.ts";
import { buildPeek } from "./explore-data-assembler.ts";

const PEEK = explorerPeekParam({ connectionId: null, connectorId: "health", recordId: "r1", stream: "visits" });
const SECRET = "SECRET-2026-03-04T09:00:00Z";

function dataSource(data: Record<string, unknown>) {
  return {
    getRecord: async () => ({ data, emitted_at: "2026-12-01T00:00:00Z", id: "r1" }),
    getStreamMetadata: async () => ({
      consent_time_field: "diagnosed_at",
      cursor_field: null,
      field_capabilities: {
        diagnosed_at: { granted: false, type: "timestamp" },
        subject: { granted: true, type: "text" },
      },
    }),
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
