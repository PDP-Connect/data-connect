// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A stream declared `append_only` keeps the first copy of each record (PDPP Core, "Re-emitted append-only records").
//
// Protected risk: a source sends a changed copy of an event and the stored event, its time, its version or its change
// history moves; or the sender is not told that its copy was not kept; or the rule reaches a `mutable_state` stream,
// whose updates would then be lost.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
// biome-ignore lint/performance/noNamespaceImport: legacy JS boundary; the recast below keeps this test typed.
import * as authModule from "../server/auth.ts";
import { isAppendOnlyStream, keepsFirstCopy, sameRecordData } from "../server/append-only-records.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { executeRecordsIngest, lineOutcomeOf } from "../operations/rs-records-ingest/index.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { RELEASED_WITH_WRONG_SEMANTICS } from "../server/released-connector-corrections.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CONNECTOR_ID = "append_only_probe";
const CONNECTOR_URI = "https://registry.pdpp.dev/connectors/append-only-probe";
const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const FIRST = "2026-08-13T00:00:00.000Z";
const LATER = "2026-08-14T00:00:00.000Z";
const TARGET = { connector_id: CONNECTOR_ID, connector_instance_id: "cin_append_only_probe" };
const registerConnector = authModule.registerConnector as unknown as (manifest: object) => Promise<string>;

type Rows = (sql: { sqlite: string; postgres: string }, params: unknown[]) => Promise<Record<string, unknown>[]>;
type Attempt = Parameters<typeof ingestRecord>[2];

const stream = (name: string, semantics: string) => ({
  name,
  primary_key: ["id"],
  schema: {
    properties: { amount: { type: "number" }, id: { type: "string" }, note: { type: "object" } },
    required: ["id"],
    type: "object",
  },
  selection: { fields: true, resources: true },
  semantics,
});

async function register(id = CONNECTOR_ID, uri = CONNECTOR_URI): Promise<void> {
  await registerConnector(
    withFixtureSourceDeclaration(
      {
        capabilities: { human_interaction: [] },
        connector_id: id,
        connector_key: id,
        display_name: "Append-only probe",
        manifest_uri: uri,
        protocol_version: "0.1.0",
        streams: [stream("events", "append_only"), stream("messages", "append_only"), stream("profile", "mutable_state")],
        version: "1.0.0",
      },
      { sourceId: uri }
    )
  );
}

function send(
  streamName: string,
  data: Record<string, unknown>,
  { at = LATER, op, target = TARGET, ...rest }: Attempt & { at?: string; op?: "delete"; target?: typeof TARGET } = {}
) {
  return ingestRecord(target, { data, emitted_at: at, key: "e1", stream: streamName, ...(op ? { op } : {}) }, rest);
}

async function stored(rows: Rows, streamName: string) {
  const [record] = await rows(
    {
      postgres:
        "SELECT record_json, emitted_at, version, deleted FROM records WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3",
      sqlite:
        "SELECT record_json, emitted_at, version, deleted FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = ?",
    },
    [TARGET.connector_instance_id, streamName, "e1"]
  );
  const changes = await rows(
    {
      postgres: "SELECT version FROM record_changes WHERE connector_instance_id = $1 AND stream = $2",
      sqlite: "SELECT version FROM record_changes WHERE connector_instance_id = ? AND stream = ?",
    },
    [TARGET.connector_instance_id, streamName]
  );
  const json = record?.record_json;
  return {
    changes: changes.length,
    data: typeof json === "string" ? JSON.parse(json) : json,
    emittedAt: new Date(String(record?.emitted_at)).toISOString(),
    version: Number(record?.version),
  };
}

async function keepsTheFirstCopy(rows: Rows): Promise<void> {
  const original = { amount: 1, id: "e1", note: { a: 1, b: [1, 2] } };
  assert.equal(lineOutcomeOf(await send("events", original, { at: FIRST })), "applied");
  const before = await stored(rows, "events");
  assert.deepEqual(before.data, original);

  // The same data with its members in another order, and a later time on the envelope.
  assert.equal(lineOutcomeOf(await send("events", { note: { b: [1, 2], a: 1 }, id: "e1", amount: 1 })), "unchanged");
  assert.deepEqual(await stored(rows, "events"), before);

  const conflict = await send("events", { ...original, amount: 2 });
  assert.deepEqual(conflict, { accepted: true, changed: false, conflict: true });
  assert.deepEqual(await stored(rows, "events"), before);

  // A paired device gives the rule as a fact it read from the manifest.
  const attempt = { attemptContext: { streams: { events: { appendOnly: true, primaryKey: ["id"] } } } };
  assert.equal(lineOutcomeOf(await send("events", { ...original, amount: 3 }, attempt)), "conflict");
  assert.equal(lineOutcomeOf(await send("events", original, attempt)), "unchanged");
  assert.deepEqual(await stored(rows, "events"), before);

  // Deletion is not blocked, and a deleted event is no longer stored, so it can be added again.
  assert.equal(lineOutcomeOf(await send("events", { id: "e1" }, { op: "delete" })), "applied");
  assert.equal(lineOutcomeOf(await send("events", { ...original, amount: 2 })), "applied");
  assert.equal((await stored(rows, "events")).data.amount, 2);

  // The rule is the append-only stream's alone.
  assert.equal(lineOutcomeOf(await send("profile", original, { at: FIRST })), "applied");
  assert.equal(lineOutcomeOf(await send("profile", { ...original, amount: 2 })), "applied");
  const updated = await stored(rows, "profile");
  assert.equal(updated.data.amount, 2);
  assert.equal(updated.changes, 2);
}

/** A released connector version wrongly says that its messages never change: an edited message must still be saved. */
async function savesAnEditFromAWronglyLabelledStream(): Promise<void> {
  const target = { connector_id: "chatgpt", connector_instance_id: TARGET.connector_instance_id };
  await register("chatgpt", "https://registry.pdpp.dev/connectors/chatgpt");
  const attempt = { attemptContext: { streams: { messages: { appendOnly: true, primaryKey: ["id"] } } } };
  assert.equal(lineOutcomeOf(await send("messages", { id: "e1", amount: 1 }, { at: FIRST, target })), "applied");
  assert.equal(lineOutcomeOf(await send("messages", { id: "e1", amount: 2 }, { target })), "applied");
  assert.equal(lineOutcomeOf(await send("messages", { id: "e1", amount: 3 }, { ...attempt, target })), "applied");
  // Its other streams, and the same stream of another connector, are taken at their word.
  assert.equal(lineOutcomeOf(await send("events", { id: "e1", amount: 1 }, { target })), "conflict");
  assert.equal(lineOutcomeOf(await send("messages", { id: "e1", amount: 4 })), "conflict");
}

/** A record whose change-history row was pruned is not given a new version by an equal copy. */
async function doesNotReanchor(rows: Rows): Promise<void> {
  const before = await stored(rows, "events");
  await rows(
    {
      postgres: "DELETE FROM record_changes WHERE connector_instance_id = $1 AND stream = $2",
      sqlite: "DELETE FROM record_changes WHERE connector_instance_id = ? AND stream = ?",
    },
    [TARGET.connector_instance_id, "events"]
  );
  assert.equal(lineOutcomeOf(await send("events", before.data)), "unchanged");
  assert.deepEqual(await stored(rows, "events"), { ...before, changes: 0 });
}

test("an append-only stream keeps its first copy on SQLite", async (t: TestContext) => {
  initDb(":memory:");
  t.after(() => closeDb());
  await register();
  const rows: Rows = async ({ sqlite }, params) => {
    const statement = getDb().prepare(sqlite);
    if (sqlite.startsWith("SELECT")) return statement.all(...params) as Record<string, unknown>[];
    statement.run(...params);
    return [];
  };
  await keepsTheFirstCopy(rows);
  await doesNotReanchor(rows);
  await savesAnEditFromAWronglyLabelledStream();
});

test(
  "an append-only stream keeps its first copy on PostgreSQL",
  { skip: POSTGRES_URL ? false : "a dedicated PostgreSQL test database is not configured" },
  async (t: TestContext) => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
    const clear = async () => {
      for (const table of ["record_changes", "records", "version_counter"]) {
        await postgresQuery(`DELETE FROM ${table} WHERE connector_instance_id = $1`, [TARGET.connector_instance_id]);
      }
      await postgresQuery("DELETE FROM connectors WHERE connector_id = ANY($1::text[])", [[CONNECTOR_ID, "chatgpt"]]);
    };
    t.after(async () => {
      await clear();
      await closePostgresStorage();
      closeDb();
    });
    await clear();
    await register();
    const rows: Rows = async ({ postgres }, params) =>
      (await postgresQuery(postgres, params)).rows as Record<string, unknown>[];
    await keepsTheFirstCopy(rows);
    await doesNotReanchor(rows);
    await savesAnEditFromAWronglyLabelledStream();
  }
);

test("only the listed streams of the listed connectors are exempt, under any spelling of the connector's name", () => {
  for (const id of ["claude-code", "claude_code", "https://registry.pdpp.dev/connectors/claude-code"]) {
    assert.equal(keepsFirstCopy(id, "messages", true), false, id);
  }
  assert.equal(keepsFirstCopy("signal", "reactions", true), true);
  assert.equal(keepsFirstCopy("whatsapp", "messages", true), true);
  assert.equal(keepsFirstCopy("constructor", "name", true), true);
  assert.equal(keepsFirstCopy("signal", "reactions", false), false);
});

test("a corrected connector is judged by its own statement, not by the table of old versions", () => {
  const listed = Object.entries(RELEASED_WITH_WRONG_SEMANTICS);
  assert.ok(listed.length > 0);
  for (const [connector, streams] of listed) {
    for (const name of streams) {
      const label = `${connector}/${name}`;
      assert.equal(keepsFirstCopy(connector, name, isAppendOnlyStream(stream(name, "append_only"))), false, label);
      assert.equal(keepsFirstCopy(connector, name, isAppendOnlyStream(stream(name, "mutable_state"))), false, label);
      // The table names streams, not connectors: another stream of the same connector keeps its first copy.
      assert.equal(keepsFirstCopy(connector, `${name}_other`, true), true, label);
    }
  }
});

test("record data is compared as JSON values", () => {
  assert.equal(sameRecordData('{"a":1,"b":{"x":[1,2]}}', '{ "b": {"x": [1.0, 2e0]}, "a": 1 }'), true);
  assert.equal(sameRecordData('{"a":1}', '{"a":"1"}'), false);
  assert.equal(sameRecordData('{"a":null}', "{}"), false);
  assert.equal(sameRecordData('{"a":[1,2]}', '{"a":[2,1]}'), false);
});

test("the response says what each line did, and a conflict is accepted", async () => {
  const stale: number[] = [];
  const { envelope } = await executeRecordsIngest(
    {
      body: ['{"key":"1"}', "not json", '{"key":"2"}', '{"key":"3"}', '{"key":"4"}'].join("\n"),
      connectorId: "c",
      connectorInstanceId: "i",
      hostedRejectionReceipts: true,
      streamName: "events",
    },
    {
      hasManifestStream: () => true,
      ingestRecord: () => assert.fail("the batch is used"),
      ingestRecords: () => [
        { failure: null, outcome: "applied" },
        { failure: null, outcome: "conflict" },
        { failure: null, outcome: "unchanged" },
        { failure: { code: "invalid_record_identity", message: "no", retryable: false } },
      ],
      insertOrReplayRejection: ({ code, inputIndex }) => ({ code, input_index: inputIndex, receipt_id: `r${inputIndex}` }),
      markAcceptedRecordRejectionsStale: ({ recordKey }) => stale.push(Number(recordKey)),
    }
  );
  assert.deepEqual(envelope.outcomes, ["applied", "rejected", "conflict", "unchanged", "rejected"]);
  assert.equal(envelope.records_conflicted, 1);
  assert.equal(envelope.records_accepted, 3);
  assert.equal(envelope.records_rejected, 2);
  assert.deepEqual(stale, [1, 3]);
});

test("a host that does not say what a write did gets no outcome list", async () => {
  const { envelope } = await executeRecordsIngest(
    { body: '{"key":"1"}', connectorId: "c", connectorInstanceId: "i", hostedRejectionReceipts: true, streamName: "events" },
    { hasManifestStream: () => true, ingestRecord: () => undefined, insertOrReplayRejection: () => assert.fail("accepted") }
  );
  assert.equal(envelope.records_accepted, 1);
  assert.ok(!("outcomes" in envelope || "records_conflicted" in envelope));
});
