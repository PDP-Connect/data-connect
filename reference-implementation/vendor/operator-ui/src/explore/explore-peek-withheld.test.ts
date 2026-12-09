// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { explorerPeekParam } from "../components/views/explorer-utils.ts";
import type { DashboardDataSource } from "../lib/data-source.ts";
import type { RefConnectorIdentitySummary } from "../lib/ref-client.ts";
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

const LIVE = { id: "connection-live", name: "Live account", visibility: "active", subject: "Live record" } as const;
const ARCHIVED = { id: "connection-archived", name: "Saved account", visibility: "archived", subject: "Saved record" } as const;

function peekSummary(source: typeof LIVE | typeof ARCHIVED): RefConnectorIdentitySummary {
  return {
    connection_id: source.id,
    connector_display_name: "Mail",
    connector_id: "mail",
    connector_instance_id: source.id,
    display_name: source.name,
    membership_state: "complete",
    streams: ["messages"],
  };
}

function sameServiceFixture(options: { rejectArchivedRead?: boolean; exactLookup?: "sibling" | "absent" } = {}) {
  const facetPage = new Map([[LIVE.id, peekSummary(LIVE)]]);
  const calls: Array<readonly [string, string | null | undefined]> = [];
  const adapter = {
    async listConnectorSummaries(selection: { connectionRouteId?: string; profile: string }) {
      assert.equal(selection.profile, "identity_inventory");
      calls.push(["summary", selection.connectionRouteId]);
      return { data: options.exactLookup === "absent" ? [] : [
        peekSummary(options.exactLookup === "sibling" ? LIVE : ARCHIVED),
      ] };
    },
    async getRecord(connector: string, stream: string, recordId: string, scope: { connectorInstanceId?: string | null }) {
      assert.equal(connector, "mail");
      assert.equal(stream, "messages");
      assert.equal(recordId, "same-record");
      calls.push(["record", scope.connectorInstanceId]);
      const source = [LIVE, ARCHIVED].find((row) => row.id === scope.connectorInstanceId);
      assert.ok(source, "The adapter must receive the row's exact connection selector");
      if (options.rejectArchivedRead && source.visibility === "archived") {
        throw new Error("The record's connection has ended.");
      }
      return { data: { subject: source.subject }, emitted_at: "2026-12-01T00:00:00Z", id: recordId };
    },
    async getStreamMetadata(_connector: string, _stream: string, scope: { connectorInstanceId?: string | null }) {
      calls.push(["metadata", scope.connectorInstanceId]);
      return { field_capabilities: { subject: { granted: true, type: "text" } } };
    },
  } as unknown as DashboardDataSource;
  const open = (connectionId: string) => buildPeek(
    explorerPeekParam({ connectionId, connectorId: "mail", stream: "messages", recordId: "same-record" }),
    facetPage,
    adapter,
    "http://rs",
  );
  return { calls, open };
}

test("Peek reads and names each exact connection when the archive is off the facet page", async () => {
  // This adapter supplies synthetic readable records; it does not change which
  // archived records the live owner resource server authorizes.
  const { calls, open } = sameServiceFixture();
  for (const source of [LIVE, ARCHIVED]) {
    const peek = await open(source.id);
    assert.ok(peek);
    assert.equal(peek.error, null);
    assert.equal(peek.connectionId, source.id);
    assert.equal(peek.connectionDisplayName, source.name);
    assert.deepEqual(JSON.parse(peek.bodyJson ?? "null"), { subject: source.subject });
  }
  assert.deepEqual(calls, [
    ["record", LIVE.id], ["metadata", LIVE.id],
    ["summary", ARCHIVED.id], ["record", ARCHIVED.id], ["metadata", ARCHIVED.id],
  ]);
});

test("Peek keeps the archive's name and never retries the live sibling when the exact archive read is refused", async () => {
  const { calls, open } = sameServiceFixture({ rejectArchivedRead: true });
  const peek = await open(ARCHIVED.id);
  assert.ok(peek);
  assert.equal(peek.connectionId, ARCHIVED.id);
  assert.equal(peek.connectionDisplayName, ARCHIVED.name);
  assert.equal(peek.bodyJson, null);
  assert.equal(peek.error, "The record's connection has ended.");
  assert.deepEqual(calls, [["summary", ARCHIVED.id], ["record", ARCHIVED.id]]);
});

test("Peek keeps an unresolved requested id without a service-key read or address", async () => {
  for (const exactLookup of ["sibling", "absent"] as const) {
    const { calls, open } = sameServiceFixture({ exactLookup });
    const peek = await open(ARCHIVED.id);
    assert.ok(peek);
    assert.equal(peek.connectionId, ARCHIVED.id);
    assert.equal(peek.connectionDisplayName, null);
    assert.equal(peek.bodyJson, null);
    assert.equal(peek.readUrl, "");
    assert.equal(peek.error, "The record address is currently unavailable.");
    assert.deepEqual(calls, [["summary", ARCHIVED.id]]);
  }
});
