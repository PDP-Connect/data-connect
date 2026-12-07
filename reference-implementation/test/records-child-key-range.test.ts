// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The console reads a record's children by a bounded record_key range on the lookup index, with the foreign key as
 * a residual check. A child whose key has the parent's prefix but another foreign key is ignored; a child whose key
 * does not begin with its parent's key is not found (the stated limit of the read).
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { appendPostgresKeyRange, appendSqliteKeyRange, KEY_PREFIX_INTERNAL } from "../server/browse-content.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord, queryRecords as queryRecordsUntyped } from "../server/records.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Manifest = Parameters<typeof registerConnector>[0];
interface RecordList {
  data: { id: string }[];
}

function manifestFor(connectorId: string): Manifest {
  const stream = (name: string, properties: Record<string, unknown>) => ({
    name,
    primary_key: ["id"],
    schema: { properties: { id: { type: "string" }, ...properties }, required: ["id"], type: "object" },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  });
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: connectorId,
      display_name: "Child key range",
      manifest_uri: `https://sources.example/${connectorId}`,
      protocol_version: "0.1.0",
      streams: [
        stream("messages", { text: { type: "string" } }),
        stream("message_attachments", { fallback: { type: "string", x_pdpp_role: "primary-title" }, message_id: { type: "string" } }),
      ],
      version: "1.0.0",
    },
    { sourceId: `https://sources.example/${connectorId}` }
  ) as Manifest;
}

const CHILDREN: [key: string, messageId: string][] = [
  ["m1:a1", "m1"], // found: the parent's prefix and the parent's foreign key
  ["m1", "m1"], // found: the exact key
  ["m1:a2", "m2"], // ignored: the prefix is a coincidence, the foreign key is another message's
  ["m10:a1", "m10"], // ignored: another parent whose key merely begins with "m1"
  ["att-9", "m1"], // not found: its key does not begin with the parent's key (the read's stated limit)
];

/** Captures the statements of the list read at the pool: only the promise form of connect, as the page read uses. */
function observeKeyRangeReads(captured: { text: string; values: unknown[] }[]) {
  const pool = getPostgresPool();
  const connect = pool.connect.bind(pool) as (callback?: unknown) => Promise<{ query: unknown }>;
  (pool as unknown as { connect: unknown }).connect = async (callback?: unknown) => {
    if (typeof callback === "function") return connect(callback);
    const client = await connect();
    const original = client.query as (...args: unknown[]) => unknown;
    client.query = (...args: unknown[]) => {
      const [text, values] = args;
      if (typeof text === "string" && text.includes("FROM records") && text.includes("COLLATE \"C\" >=")) {
        captured.push({ text, values: Array.isArray(values) ? values : [] });
      }
      return original.apply(client, args);
    };
    return client;
  };
}

async function scenario(backend: "sqlite" | "postgres", hooks: { afterReads?: () => Promise<void>; capture?: { text: string; values: unknown[] }[] } = {}) {
  const connectorId = `child_range_${backend}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const target = { connector_id: connectorId, connector_instance_id: `cin_${connectorId}` };
  const manifest = manifestFor(connectorId);
  const grant = { streams: [{ name: "messages" }, { name: "message_attachments" }] };
  const read = (params: Record<string, unknown>) =>
    queryRecordsUntyped(target, "message_attachments", grant as never, params, manifest as never) as Promise<RecordList>;
  initDb(":memory:");
  if (backend === "postgres") {
    assert.ok(configuredPostgresTestUrl, "PostgreSQL URL must be configured");
    await initPostgresStorage({ backend: "postgres", databaseUrl: configuredPostgresTestUrl });
  }
  try {
    if (hooks.capture) observeKeyRangeReads(hooks.capture);
    await registerConnector(manifest);
    await ingestRecord(target, { data: { id: "m1", text: "" }, key: "m1", stream: "messages" });
    for (const [key, messageId] of CHILDREN) {
      await ingestRecord(target, { data: { fallback: key, id: key, message_id: messageId }, key, stream: "message_attachments" });
    }
    const children = async (parent: string) => (await read({
      filter: { message_id: parent },
      limit: 20,
      [KEY_PREFIX_INTERNAL]: parent,
    })).data.map((row) => row.id).sort();

    assert.deepEqual(await children("m1"), ["m1", "m1:a1"], "prefix and foreign key both hold; a coincidence and a key without the prefix do not");
    assert.deepEqual(await children("m10"), ["m10:a1"], "the range for m1 does not take m10, nor m10 take m1");
    // Without the internal parameter the owner list is unchanged: the foreign key alone finds all of m1's children.
    assert.deepEqual((await read({ filter: { message_id: "m1" }, limit: 20 })).data.map((row) => row.id).sort(), ["att-9", "m1", "m1:a1"]);
    await hooks.afterReads?.();
  } finally {
    if (backend === "postgres") {
      try {
        await postgresQuery("DELETE FROM record_changes WHERE connector_id = $1", [connectorId]);
        await postgresQuery("DELETE FROM records WHERE connector_id = $1", [connectorId]);
        await postgresQuery("DELETE FROM version_counter WHERE connector_id = $1", [connectorId]);
        await postgresQuery("DELETE FROM connector_instances WHERE connector_id = $1", [connectorId]);
        await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [connectorId]);
      } finally {
        await closePostgresStorage();
      }
    }
    closeDb();
  }
}

test("SQLite: a child read is a bounded key range with the foreign key as a residual check", async () => {
  await scenario("sqlite");
});

test("SQLite: the range is planned on the lookup index, not a walk of the stream", () => {
  initDb(":memory:");
  try {
    const where = ["connector_instance_id = ?", "stream = ?", "deleted = 0"];
    const binds: unknown[] = ["instance", "message_attachments"];
    appendSqliteKeyRange(where, binds, "m1");
    assert.deepEqual(binds.slice(2), ["m1", "m1:", "m1;"], "values are bound, never interpolated");
    assert.ok(where.every((part) => !part.includes("m1")));
    const plan = getDb().prepare(`EXPLAIN QUERY PLAN SELECT record_key FROM records WHERE ${where.join(" AND ")} LIMIT 20`)
      .all(...(binds as string[])) as { detail: string }[];
    const text = plan.map((row) => row.detail).join("\n");
    assert.match(text, /idx_records_lookup/);
    assert.doesNotMatch(text, /SCAN records/);
  } finally {
    closeDb();
  }
});

test("Postgres: the key range is bound data over (connector_instance_id, stream, record_key)", () => {
  const where = ["connector_instance_id = $1", "stream = $2", "deleted = FALSE"];
  const binds: unknown[] = ["instance", "message_attachments"];
  appendPostgresKeyRange(where, binds, "m1");
  assert.deepEqual(binds.slice(2), ["m1", "m1:", "m1;"]);
  assert.equal(
    where[3],
    '(record_key COLLATE "C" = $3 OR (record_key COLLATE "C" >= $4 AND record_key COLLATE "C" < $5))'
  );
});

const POSTGRES_URL = configuredPostgresTestUrl;

interface PlanNode {
  "Index Cond"?: string;
  "Index Name"?: string;
  "Node Type": string;
  Plans?: PlanNode[];
  "Relation Name"?: string;
}
const planNodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(planNodes)];

test("Postgres: behavior, and the statement the server sends is a bounded index read", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  const captured: { text: string; values: unknown[] }[] = [];
  let plans: PlanNode[] = [];
  await scenario("postgres", {
    afterReads: async () => {
      const [read] = captured;
      assert.ok(read, "the child read was captured");
      console.log(`CHILD_READ_SQL ${read.text.replace(/\s+/g, " ").trim()} :: ${JSON.stringify(read.values)}`);
      assert.match(read.text, /record_key COLLATE "C" >= \$\d+ AND record_key COLLATE "C" < \$\d+/);
      // Plan with index scans only, so the tiny test table cannot make a sequential scan look cheaper.
      const client = await getPostgresPool().connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL enable_seqscan = off");
        const planOf = async () => {
          const explained = await client.query(`EXPLAIN (FORMAT JSON) ${read.text}`, read.values);
          const [{ Plan }] = Object.values(explained.rows[0] ?? {})[0] as [{ Plan: PlanNode }];
          return planNodes(Plan).filter((node) => node["Relation Name"] === "records");
        };
        plans = await planOf();
        // A bytewise index on the key serves the range as an index condition (the default-collation lookup index
        // cannot: a locale collation does not order ':' and ';' as bytes). Shown on the range alone, because on a
        // table this small the planner may filter the OR instead of splitting it.
        await client.query('CREATE INDEX child_range_bytewise ON records (connector_instance_id, stream, (record_key COLLATE "C"))');
        const explained = await client.query(
          `EXPLAIN (FORMAT JSON) SELECT record_key FROM records WHERE connector_instance_id = $1 AND stream = $2
             AND record_key COLLATE "C" >= $3 AND record_key COLLATE "C" < $4`,
          [read.values[0], read.values[1], "m1:", "m1;"]
        );
        const [{ Plan }] = Object.values(explained.rows[0] ?? {})[0] as [{ Plan: PlanNode }];
        assert.ok(planNodes(Plan).some((node) => node["Index Name"] === "child_range_bytewise" && />= 'm1:'/.test(String(node["Index Cond"]))),
          JSON.stringify(Plan));
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    },
    capture: captured,
  });
  assert.ok(plans.length > 0 && plans.every((node) => node["Node Type"] !== "Seq Scan"), JSON.stringify(plans));
  // Bounded to the one connection and stream by an index; the key range and foreign key filter that slice.
  assert.ok(plans.every((node) => /connector_instance_id = /.test(String(node["Index Cond"])) && /stream = /.test(String(node["Index Cond"]))), JSON.stringify(plans));
});
