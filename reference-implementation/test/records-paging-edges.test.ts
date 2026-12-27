// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Paging edges a person meets in a source's record list: the end of the list
 * is recognised when dated records exactly fill a page and undated ones
 * remain, both ends of a date range apply, and dated records
 * do not come back after the undated ones.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { systemScope } from "../server/person-scope.ts";
import { ingestRecord, queryRecords as queryRecordsUntyped } from "../server/records.ts";
import { settleNewestIndexes, type NewestIndexDatabase } from "../server/sqlite-newest-indexes.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

interface Page {
  data: Array<Record<string, unknown>>;
  has_more: boolean;
  next_cursor?: string;
}
type QueryFn = (
  target: unknown,
  stream: string,
  grant: unknown,
  params: Record<string, unknown>,
  manifest: unknown
) => Promise<Page>;
const queryRecords = queryRecordsUntyped as unknown as QueryFn;

const day = (d: number) => `2026-01-${String(d).padStart(2, "0")}T12:00:00.000Z`;

function manifestFor(connectorId: string) {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: connectorId,
      display_name: "Paging edges",
      manifest_uri: `https://sources.example/${connectorId}`,
      protocol_version: "0.1.0",
      streams: [
        {
          cursor_field: "received_at",
          name: "messages",
          primary_key: ["id"],
          query: { range_filters: { amount: ["gte", "gt", "lte", "lt"], received_at: ["gte", "gt", "lte", "lt"] } },
          schema: {
            properties: {
              amount: { type: "number" },
              id: { type: "string" },
              received_at: { format: "date-time", type: ["string", "null"] },
              subject: { type: "string" },
            },
            required: ["id", "subject"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
        {
          cursor_field: "c",
          name: "pairs",
          primary_key: ["tenant", "n"],
          schema: {
            properties: {
              c: { format: "date-time", type: ["string", "null"] },
              n: { type: "string" },
              tenant: { type: "string" },
            },
            required: ["tenant", "n"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
        {
          cursor_field: "label",
          name: "named",
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              label: { type: ["string", "null"] },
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
  );
}

async function setup(connectorId: string) {
  initDb();
  const manifest = manifestFor(connectorId);
  await registerConnector(manifest);
  const instanceId = `cin_${connectorId.replaceAll("-", "_")}`;
  const now = new Date().toISOString();
  await createSqliteConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId: instanceId,
    createdAt: now,
    displayName: "Account",
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    sourceBinding: { account: "a@example.com" },
    sourceBindingKey: "a@example.com",
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
  return { instanceId, manifest, target: { connector_id: connectorId, connector_instance_id: instanceId } };
}

async function pageIds(
  target: unknown,
  stream: string,
  grant: unknown,
  manifest: unknown,
  params: Record<string, unknown>,
  idOf: (row: Record<string, unknown>) => string
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each page needs the previous cursor.
    const result = await queryRecords(target, stream, grant, { ...params, ...(cursor ? { cursor } : {}) }, manifest);
    ids.push(...result.data.map((row) => idOf(row.data as Record<string, unknown>)));
    if (!result.has_more) {
      assert.equal(result.next_cursor ?? undefined, undefined, "the last page carries no next cursor");
      return ids;
    }
    assert.equal(typeof result.next_cursor, "string", "a page with more behind it carries a cursor");
    cursor = result.next_cursor;
  }
  throw new Error("the pages do not come to an end");
}

test("dated records exactly filling a page do not hide the undated ones behind them", async () => {
  const { manifest, target } = await setup("paging-edges-newest");
  try {
    const rows: Array<[string, string | null]> = [
      ["dated-1", day(1)],
      ["dated-2", day(2)],
      ["dated-3", day(3)],
      ["undated-1", null],
      ["undated-2", null],
    ];
    for (const [id, at] of rows) {
      // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
      await ingestRecord(target, {
        data: { id, received_at: at, subject: id },
        emitted_at: at ?? day(1),
        key: id,
        stream: "messages",
      });
    }
    // The long-list index reads the dated records, then the undated ones.
    const settled = settleNewestIndexes(getDb() as unknown as NewestIndexDatabase, systemScope("test: paging edges"), {
      keepRecords: 5,
      log: () => undefined,
      minRecords: 5,
    });
    assert.equal(settled.built.length, 1, "the newest-entries index is built");
    const grant = { streams: [{ fields: ["id", "subject", "received_at"], name: "messages" }] };
    const ids = await pageIds(target, "messages", grant, manifest, { limit: 3, order: "asc" }, (data) =>
      String(data.id)
    );
    assert.deepEqual(ids, ["dated-1", "dated-2", "dated-3", "undated-1", "undated-2"]);
  } finally {
    closeDb();
  }
});

test("both ends of a date range filter take the right days", async () => {
  const { manifest, target } = await setup("paging-edges-filter");
  try {
    const rows: Array<[string, string]> = [
      ["before", day(19)],
      ["first-day", day(20)],
      ["inside", day(21)],
      ["end-day", day(22)],
      ["after", day(23)],
    ];
    for (const [id, at] of rows) {
      // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
      await ingestRecord(target, {
        data: { id, received_at: at, subject: id },
        emitted_at: at,
        key: id,
        stream: "messages",
      });
    }
    const grant = { streams: [{ fields: ["id", "subject", "received_at"], name: "messages" }] };
    const ids = await pageIds(
      target,
      "messages",
      grant,
      manifest,
      { filter: { received_at: { gte: day(20), lt: day(22) } }, limit: 1, order: "asc" },
      (data) => String(data.id)
    );
    assert.deepEqual(ids, ["first-day", "inside"]);
  } finally {
    closeDb();
  }
});

test("records without a label stay last when paging newest first", async () => {
  const { manifest, target } = await setup("paging-edges-named");
  try {
    const rows: Array<[string, string | null]> = [
      ["first", "a"],
      ["second", "b"],
      ["unlabelled-1", null],
      ["unlabelled-2", null],
    ];
    for (const [id, label] of rows) {
      // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
      await ingestRecord(target, {
        data: { id, label },
        emitted_at: day(10),
        key: id,
        stream: "named",
      });
    }
    const grant = { streams: [{ fields: ["id", "label"], name: "named" }] };
    const ids = await pageIds(target, "named", grant, manifest, { limit: 2, order: "desc" }, (data) =>
      String(data.id)
    );
    assert.deepEqual(ids, ["second", "first", "unlabelled-2", "unlabelled-1"]);
  } finally {
    closeDb();
  }
});
