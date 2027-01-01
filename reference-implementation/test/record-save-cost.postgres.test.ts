// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// What a large import costs the database, over the real HTTP route, with the origin of each record and refused lines.
//
// Protected risk: the import does work for each record that it can do for many. Each transaction waits for the disk, and
// each change of the source's own rows leaves an old version behind. While a backup reads the database none of these can
// be removed, and every later record reads past all of them, so an import gets slower the longer it runs.
//
// Every limit below is "much less than one for each record", so a new fixed cost of a batch does not break this test, and
// one new statement in the wrong place does.

import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { issueOwnerToken, registerConnector } from "../server/auth.ts";
import { startServer } from "../server/index.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { drainConnectorInstanceIndexWorkForTests } from "../server/records.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CONNECTOR_ID = "record_save_cost_probe";
const SOURCE = "cin_record_save_cost_probe";
const OWNER = "owner_local";
const NOW = "2026-12-07T12:00:00.000Z";
const BATCH_LINES = 500;
const BATCHES = Number(process.env.PDPP_RECORD_SAVE_COST_BATCHES ?? 3);

type Server = Awaited<ReturnType<typeof startServer>> & Record<"asServer" | "rsServer", { closeAllConnections: () => void }>;

/** What the server asks of the database while `run` runs. */
async function watchStatements<T>(run: () => Promise<T>) {
  const prototype = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const { query } = prototype;
  const open = new WeakSet<object>();
  const seen = { declarationReads: 0, statements: 0, transactions: 0 };
  prototype.query = function watched(this: object, ...args: unknown[]) {
    const sql = typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string } | undefined)?.text);
    seen.statements += 1;
    if (/\b(?:FROM|JOIN)\s+connectors\b/i.test(sql)) {
      seen.declarationReads += 1;
    }
    if (/^\s*BEGIN/i.test(sql)) {
      open.add(this);
    } else if (/^\s*(?:COMMIT|ROLLBACK)\s*;?\s*$/i.test(sql)) {
      open.delete(this);
      seen.transactions += 1;
    } else if (!open.has(this)) {
      seen.transactions += 1; // A statement alone is its own transaction.
    }
    return query.apply(this, args);
  };
  try {
    return { result: await run(), seen };
  } finally {
    prototype.query = query;
  }
}

/** The pages that PostgreSQL reads to find one row of each of these tables by its key. */
async function pagesToFindTheSource(): Promise<Record<string, number>> {
  const pages: Record<string, number> = {};
  for (const table of ["connector_instances", "record_live_counts", "version_counter", "retained_size_stream", "retained_size_connection"]) {
    // biome-ignore lint/performance/noAwaitInLoops: one small read for each table.
    const { rows } = await postgresQuery(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM ${table} WHERE connector_instance_id = $1`,
      [SOURCE]
    );
    const plan = (rows[0] as { "QUERY PLAN": [{ Plan: Record<string, number> }] })["QUERY PLAN"][0].Plan;
    pages[table] = (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
  }
  return pages;
}

const line = (key: string, subject: string) =>
  JSON.stringify({ data: { id: key, subject: `${subject} ${key}` }, emitted_at: NOW, key, stream: "items" });
/** A batch with one broken line in its middle. */
const body = (batch: number, subject = "subject") =>
  Array.from({ length: BATCH_LINES }, (_, index) => (index === BATCH_LINES / 2 ? `{"broken ${batch}` : line(`b${batch}-${index}`, subject))).join("\n");

test("an import costs much less than one transaction, one declaration read and one old row version for each record, also beside a backup", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async (t) => {
  await withTemporaryPostgresDatabase(
    { connectionString: configuredPostgresTestUrl as string, databaseName: "record-save-cost" },
    async (databaseUrl) => {
      const server = (await startServer({
        asPort: 0,
        databaseUrl,
        ownerAuthSubjectId: OWNER,
        quiet: true,
        rsPort: 0,
        storageBackend: "postgres",
      })) as unknown as Server;
      const backup = new pg.Client({ connectionString: databaseUrl });
      try {
        await registerConnector(
          withFixtureSourceDeclaration(
            {
              capabilities: { human_interaction: [] },
              connector_id: CONNECTOR_ID,
              connector_key: CONNECTOR_ID,
              display_name: "Record save cost probe",
              manifest_uri: "https://registry.pdpp.dev/connectors/record-save-cost-probe",
              protocol_version: "0.1.0",
              streams: [
                {
                  name: "items",
                  primary_key: ["id"],
                  query: { search: { lexical_fields: ["subject"] } },
                  schema: {
                    properties: { id: { type: "string" }, subject: { type: "string" } },
                    required: ["id"],
                    type: "object",
                  },
                  selection: { fields: true, resources: true },
                  semantics: "mutable_state",
                },
              ],
              version: "1.0.0",
            },
            { sourceId: "https://registry.pdpp.dev/connectors/record-save-cost-probe" }
          ) as Parameters<typeof registerConnector>[0]
        );
        await postgresQuery(
          `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
             source_kind, source_binding_key, source_binding_json, created_at, updated_at)
           VALUES($1, $2, $3, 'Probe', 'active', 'account', $1, '{}', $4, $4)`,
          [SOURCE, OWNER, CONNECTOR_ID, NOW]
        );
        await postgresQuery(
          `INSERT INTO acquisition_batches(batch_id, owner_subject_id, connector_id, connector_instance_id, acquisition_method,
             status, created_at, updated_at) VALUES('batch_cost_probe', $1, $2, $3, 'owner_artifact', 'validated', $4, $4)`,
          [OWNER, CONNECTOR_ID, SOURCE, NOW]
        );
        const token = await issueOwnerToken(OWNER);
        const send = async (batch: number, subject?: string) => {
          const response = await fetch(
            `http://localhost:${server.rsPort}/v1/ingest/items?connector_id=${CONNECTOR_ID}&connector_instance_id=${SOURCE}`,
            {
              body: body(batch, subject),
              headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-ndjson" },
              method: "POST",
            }
          );
          const answer = (await response.json()) as {
            records_accepted: number;
            rejections?: readonly { input_index: number }[];
          };
          assert.equal(response.status, 200, JSON.stringify(answer));
          assert.equal(answer.records_accepted, BATCH_LINES - 1);
          assert.deepEqual(answer.rejections?.map((rejection) => rejection.input_index), [BATCH_LINES / 2]);
        };
        await send(0);
        await drainConnectorInstanceIndexWorkForTests();

        // A backup reads the database in one long transaction like this one.
        await backup.connect();
        await backup.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await backup.query("SELECT count(*) FROM records");

        const pagesBefore = await pagesToFindTheSource();
        const startedAt = performance.now();
        const { result: seconds, seen } = await watchStatements(async () => {
          for (let batch = 1; batch <= BATCHES; batch += 1) {
            // biome-ignore lint/performance/noAwaitInLoops: an import sends one batch after the other.
            await send(batch);
          }
          await send(1, "changed"); // And an import that changes what is stored.
          const answered = (performance.now() - startedAt) / 1000;
          await drainConnectorInstanceIndexWorkForTests();
          return answered;
        });
        const pagesAfter = await pagesToFindTheSource();
        const sent = (BATCHES + 1) * BATCH_LINES;
        t.diagnostic(JSON.stringify({ pagesAfter, pagesBefore, recordsPerSecond: Math.round(sent / seconds), sent, ...seen }));

        assert.ok(seen.transactions < sent / 5, `${seen.transactions} transactions for ${sent} records`);
        assert.ok(seen.declarationReads < sent / 5, `${seen.declarationReads} reads of the declaration for ${sent} records`);
        for (const [table, pages] of Object.entries(pagesAfter)) {
          assert.ok(
            pages - (pagesBefore[table] ?? 0) < sent / 100,
            `${table}: ${pages} pages to find one row after ${sent} records, ${pagesBefore[table]} before them`
          );
        }

        const count = async (sql: string) => Number((await postgresQuery<{ n: string }>(sql, [SOURCE])).rows[0]?.n);
        const stored = (BATCHES + 1) * (BATCH_LINES - 1);
        for (const sql of [
          "SELECT count(*) AS n FROM records WHERE connector_instance_id = $1",
          "SELECT count(*) AS n FROM record_acquisition_provenance WHERE connector_instance_id = $1",
          "SELECT count(*) AS n FROM lexical_search_index WHERE connector_instance_id = $1",
          "SELECT live_count AS n FROM record_live_counts WHERE connector_instance_id = $1",
        ]) {
          // biome-ignore lint/performance/noAwaitInLoops: one small read for each count.
          assert.equal(await count(sql), stored, sql);
        }
      } finally {
        await backup.end();
        server.schedulerManager?.stop?.();
        for (const http of [server.asServer, server.rsServer]) {
          http.closeAllConnections();
          // biome-ignore lint/performance/noAwaitInLoops: the second server closes the storage.
          await new Promise<void>((resolve) => http.close(() => resolve()));
        }
      }
    }
  );
});
