// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A grant can limit an app to a time range, to named records or to some fields. These tests take real writes, on both
 * databases, through the notice hook to the decision whether the app may learn of the change.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { type ClientEventChange, clientLearnsOfChange, ingestRecord, setClientEventEnqueueHook } from "../server/records.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Manifest = Parameters<typeof registerConnector>[0];

type StreamGrant = Parameters<typeof clientLearnsOfChange>[0]["streams"][number];

const SINCE_2026 = { field: "sent_at", since: "2026-01-01T00:00:00Z" };

function manifestFor(connectorId: string): Manifest {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: connectorId,
      display_name: "Limited Notices Test",
      manifest_uri: `https://sources.example/${connectorId}`,
      protocol_version: "0.1.0",
      streams: [
        {
          consent_time_field: "sent_at",
          name: "messages",
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              sent_at: { format: "date-time", type: "string" },
              text: { type: "string" },
            },
            required: ["id"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "1.0.0",
    },
    { sourceId: `https://sources.example/${connectorId}` }
  ) as Manifest;
}

async function exerciseLimitedNotices(connectorId: string): Promise<void> {
  const target = { connector_id: connectorId, connector_instance_id: `cin_${connectorId}` };
  const changes: ClientEventChange[] = [];
  setClientEventEnqueueHook((saved: readonly ClientEventChange[]) => {
    changes.push(...saved);
  });

  /** Writes one record and tells whether an app with these limits hears about it. */
  async function isNoticed(
    record: { data?: Record<string, unknown>; key: string; op?: "delete" },
    limits: Pick<StreamGrant, "fields" | "resources" | "time_constraint">
  ): Promise<boolean> {
    changes.length = 0;
    await ingestRecord(target, { data: { id: record.key }, ...record, stream: "messages" });
    assert.equal(changes.length, 1, "each write in this test is one change");
    const [change] = changes;
    assert.ok(change);
    const stream = { instance_ids: [change.connectorInstanceId], name: "messages", required_fields: ["id"], ...limits };
    return await clientLearnsOfChange({ streams: [stream] }, change);
  }
  const inRange = { time_constraint: SINCE_2026 };
  const message = (id: string, sentAt: string, text = "hello") => ({
    data: { id, sent_at: sentAt, text },
    key: id,
  });

  assert.equal(await isNoticed(message("new", "2026-05-01T00:00:00Z"), inRange), true, "a new record in the range");
  assert.equal(await isNoticed(message("new", "2026-05-01T00:00:00Z", "edited"), inRange), true, "an edit in the range");
  assert.equal(await isNoticed(message("new", "2025-05-01T00:00:00Z"), inRange), true, "a record leaves the range");
  assert.equal(await isNoticed(message("new", "2025-05-02T00:00:00Z"), inRange), false, "an edit outside the range");
  assert.equal(await isNoticed(message("new", "2026-05-02T00:00:00Z"), inRange), true, "a record enters the range");
  assert.equal(await isNoticed({ key: "new", op: "delete" }, inRange), true, "a delete in the range");

  assert.equal(await isNoticed(message("old", "2025-05-01T00:00:00Z"), inRange), false, "a new record outside the range");
  assert.equal(await isNoticed({ key: "old", op: "delete" }, inRange), false, "a delete outside the range");

  const listed = { resources: ["listed"] };
  assert.equal(await isNoticed(message("listed", "2026-05-01T00:00:00Z"), listed), true, "a listed record");
  assert.equal(await isNoticed(message("other", "2026-05-01T00:00:00Z"), listed), false, "a record that is not listed");
  assert.equal(await isNoticed({ key: "listed", op: "delete" }, listed), true, "a delete of a listed record");

  const noText = { fields: ["id", "sent_at"] };
  assert.equal(await isNoticed(message("part", "2026-05-01T00:00:00Z"), noText), true, "a new record");
  assert.equal(await isNoticed(message("part", "2026-05-01T00:00:00Z", "edited"), noText), false, "an edit of a hidden field");
  assert.equal(await isNoticed(message("part", "2026-05-02T00:00:00Z", "again"), noText), true, "an edit of a granted field");
  assert.equal(await isNoticed({ key: "part", op: "delete" }, noText), true, "a delete");

  const malformed = { time_constraint: { field: "sent_at", since: "soon" } };
  await assert.rejects(isNoticed(message("bad", "2026-05-01T00:00:00Z"), malformed), "a limit that no read accepts");
}

async function runScenario(backend: "sqlite" | "postgres"): Promise<void> {
  const connectorId = `limited_notices_${backend}_${Date.now()}`;
  initDb(":memory:");
  try {
    if (backend === "postgres") {
      assert.ok(configuredPostgresTestUrl, "PostgreSQL URL must be configured");
      await initPostgresStorage({ backend: "postgres", databaseUrl: configuredPostgresTestUrl });
    }
    await registerConnector(manifestFor(connectorId));
    await exerciseLimitedNotices(connectorId);
  } finally {
    setClientEventEnqueueHook(null);
    if (backend === "postgres") {
      try {
        for (const table of ["record_changes", "records", "version_counter", "connector_instances", "connectors"]) {
          // biome-ignore lint/performance/noAwaitInLoops: children are deleted before their parents.
          await postgresQuery(`DELETE FROM ${table} WHERE connector_id = $1`, [connectorId]);
        }
      } finally {
        await closePostgresStorage();
      }
    }
    closeDb();
  }
}

test("SQLite: an app with a limit hears about the changes inside it and no others", async () => {
  await runScenario("sqlite");
});

test("PostgreSQL: an app with a limit hears about the changes inside it and no others", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is not set",
}, async () => {
  await runScenario("postgres");
});
