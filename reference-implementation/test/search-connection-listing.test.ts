// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The index rebuild asks which connections hold rows of one connector. The
// answer must be the one a read of every row gives, without reading every row.
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { postgresListSemanticConnectorInstanceIds } from "../server/postgres-search.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { listSemanticConnectorInstanceIds } from "../server/search-semantic.ts";
import { listStartupSearchIndexInstances } from "../server/stores/search-index-dirty-store.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const at = "2026-07-16T00:00:00.000Z";
const current = "listing-mail";
const older = "local-device:listing_mail:src";
const other = "listing-notes";
const large = ["records", "lexical_search_index", "semantic_search_blob"];

for (const backend of ["sqlite", "postgres"] as const) {
  const postgres = backend === "postgres";
  test(`the connections of a connector (${backend})`, {
    skip: postgres && !configuredPostgresTestUrl ? "PDPP_TEST_POSTGRES_URL unset" : false,
  }, async (t) => {
    initDb(":memory:");
    if (postgres) await initPostgresStorage({ backend, databaseUrl: configuredPostgresTestUrl as string });
    t.after(async () => {
      if (postgres) await closePostgresStorage();
      closeDb();
    });

    async function sql(statement: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
      if (postgres) {
        let n = 0;
        return (await postgresQuery(statement.replace(/\?/g, () => `$${++n}`), params)).rows;
      }
      const prepared = getDb().prepare(statement);
      if (/^\s*INSERT/.test(statement)) {
        prepared.run(...params);
        return [];
      }
      return prepared.all(...params) as Record<string, unknown>[];
    }
    const connection = async (id: string, connector: string) => {
      await sql("INSERT INTO connectors(connector_id, manifest) VALUES (?, '{}') ON CONFLICT DO NOTHING", [connector]);
      await sql(
        `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, source_binding_json, created_at, updated_at)
         VALUES (?, 'owner', ?, ?, 'active', 'account', ?, '{}', ?, ?)`,
        [id, connector, id, id, at, at]
      );
    };
    const versions = new Map<string, number>();
    const record = async (id: string, connector: string, stream = "messages", deleted = false) => {
      const version = (versions.get(id) ?? 0) + 1;
      versions.set(id, version);
      await sql(
        `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted
           ${postgres ? ", primary_key_text" : ""}) VALUES (?, ?, ?, ?, '{}', ?, ?, ${postgres ? `${deleted}, 'k'` : Number(deleted)})`,
        [connector, id, stream, `r${version}`, at, version]
      );
    };
    const vector = postgres
      ? (await sql("SELECT udt_name FROM information_schema.columns WHERE table_name = 'semantic_search_blob' AND column_name = 'embedding'"))[0]
          ?.udt_name === "vector" ? `('[1' || repeat(',0', 383) || ']')::vector` : "'[]'"
      : "x''";
    const word = async (id: string, connector: string, key: string) =>
      await sql(
        `INSERT INTO lexical_search_index(connector_id, connector_instance_id, stream, record_key, field, ${postgres ? "value" : "text"})
         VALUES (?, ?, 'messages', ?, 'content', 'words')`,
        [connector, id, key]
      );
    const meaning = async (id: string, connector: string, key: string) =>
      await sql(
        `INSERT INTO semantic_search_blob(connector_id, connector_instance_id, scope_key, record_key, embedding)
         VALUES (?, ?, '["messages","content"]', ?, ${vector})`,
        [connector, id, key]
      );
    const semanticState = async (table: string, id: string, connector: string) =>
      await sql(
        `INSERT INTO ${table}(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
         VALUES (?, ?, 'messages', 'f', 'm', 1, 'cosine', ?)`,
        [id, connector, at]
      );

    await connection("a_normal", current);
    await record("a_normal", current);
    await word("a_normal", current, "r1");
    await meaning("a_normal", current, "r1");
    await record("b_no_connection_row", current);
    await word("c_word_entry_only", current, "r1");
    await meaning("d_meaning_entry_only", current, "r1");
    await semanticState("semantic_search_meta", "e_meta_only", current);
    await semanticState("semantic_search_backfill_progress", "f_progress_only", current);
    await connection("g_deleted_only", current);
    await record("g_deleted_only", current, "messages", true);
    // The local-device migration renames the connection and leaves these rows; later saves use the current id.
    await connection("h_renamed", current);
    for (const connector of [older, older, current, current]) await record("h_renamed", connector);
    // A delete on SQLite gives a row a new version and leaves its connector id.
    await connection("i_renamed_then_deleted", current);
    for (const connector of [older, current]) await record("i_renamed_then_deleted", connector);
    await record("i_renamed_then_deleted", older, "messages", true);
    await connection("j_only_older_rows", current);
    await record("j_only_older_rows", older);
    await record("k_renamed_no_connection_row", older);
    await record("k_renamed_no_connection_row", current);
    await record("l_second_stream", older, "contacts");
    await record("l_second_stream", current, "messages");
    for (const [key, connector] of [["r1", older], ["r2", current]] as const) {
      await word("m_renamed_entries_only", connector, key);
      await meaning("m_renamed_entries_only", connector, key);
    }
    await connection("n_other", other);
    await record("n_other", other);
    await word("n_other", other, "r1");
    await meaning("n_other", other, "r1");
    if (!postgres) {
      getDb().prepare(
        `INSERT INTO semantic_search_rowid(connector_instance_id, connector_id, scope_key, record_key, rowid)
         VALUES ('o_rowid_only', ?, '["messages","content"]', 'r1', 1)`
      ).run(current);
    }

    /** The ids that a read of every row of these tables gives. */
    async function everyRow(tables: string[], connector: string, stream?: string): Promise<unknown[]> {
      const ids = new Set<unknown>();
      for (const table of tables) {
        const rows = await sql(
          `SELECT DISTINCT connector_instance_id AS id FROM ${table} WHERE connector_id = ?${stream ? " AND stream = ?" : ""}`,
          stream ? [connector, stream] : [connector]
        );
        for (const row of rows) ids.add(row.id);
      }
      return [...ids].sort();
    }
    const semanticTables = ["semantic_search_meta", "semantic_search_backfill_progress"];
    const startupTables = [...large, "lexical_search_meta", ...semanticTables, ...(postgres ? [] : ["semantic_search_rowid"])];
    const semanticIds = async (connectorId: string, stream: string) =>
      postgres
        ? await postgresListSemanticConnectorInstanceIds({ connectorId, stream })
        : listSemanticConnectorInstanceIds({ connectorId, stream });

    await t.test("for a startup retry: records, entries and index state of every stream", async () => {
      for (const connector of [current, older, other, "listing-unknown"]) {
        assert.deepEqual(
          (await listStartupSearchIndexInstances(connector)).sort(),
          await everyRow(startupTables, connector),
          connector
        );
      }
      const ids = await listStartupSearchIndexInstances(current);
      for (const id of ["i_renamed_then_deleted", "k_renamed_no_connection_row", "m_renamed_entries_only"]) {
        assert.ok(ids.includes(id), id);
      }
      assert.ok(!ids.includes("j_only_older_rows"));
    });

    await t.test("for a rebuild by meaning: records and index state of one stream", async () => {
      for (const connector of [current, older, other, "listing-unknown"]) {
        for (const stream of ["messages", "contacts", "unknown"]) {
          assert.deepEqual(
            await semanticIds(connector, stream),
            await everyRow(["records", ...semanticTables], connector, stream),
            `${connector} ${stream}`
          );
        }
      }
    });

    await t.test("no table of rows is read as a whole", { skip: postgres ? false : "PostgreSQL plans" }, async () => {
      await postgresQuery(
        `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, primary_key_text)
         SELECT $1, 'z_large_' || (n % 4), 'messages', 'z' || n, '{}', $2, n, 'k' FROM generate_series(1, 20000) n`,
        [current, at]
      );
      await postgresQuery(
        `INSERT INTO lexical_search_index(connector_id, connector_instance_id, stream, record_key, field, value)
         SELECT $1, 'z_large_' || (n % 4), 'messages', 'z' || n, 'content', 'w' FROM generate_series(1, 20000) n`,
        [current]
      );
      await postgresQuery(
        `INSERT INTO semantic_search_blob(connector_id, connector_instance_id, scope_key, record_key, embedding)
         SELECT $1, 'z_large_' || (n % 4), '["messages","content"]', 'z' || n, ${vector} FROM generate_series(1, 2000) n`,
        [current]
      );
      for (const table of large) await postgresQuery(`ANALYZE ${table}`);

      const sent: { text: string; values: unknown[] }[] = [];
      const send = pg.Client.prototype.query as (...args: unknown[]) => unknown;
      const spy = t.mock.method(pg.Client.prototype, "query", function (this: unknown, ...args: unknown[]) {
        const [first, second] = args;
        const text = typeof first === "string" ? first : (first as { text?: string } | undefined)?.text;
        const values = Array.isArray(second) ? second : ((first as { values?: unknown[] } | undefined)?.values ?? []);
        if (text?.includes("connector_instance_id")) sent.push({ text, values });
        return send.apply(this, args);
      });
      await listStartupSearchIndexInstances(current);
      await semanticIds(current, "messages");
      spy.mock.restore();
      assert.equal(sent.length, 2);
      for (const { text, values } of sent) {
        const plan = (await postgresQuery(`EXPLAIN ${text}`, values)).rows.map((row) => String(row["QUERY PLAN"]));
        assert.ok(plan.some((line) => /Index.* on records/.test(line)), plan.join("\n"));
        assert.deepEqual(
          plan.filter((line) => new RegExp(`(Seq Scan|Bitmap Heap Scan) on (${large.join("|")})\\b`).test(line)),
          [],
          plan.join("\n")
        );
      }
    });
  });
}
