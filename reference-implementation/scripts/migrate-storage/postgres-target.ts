// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Postgres target for storage migration.
 *
 * Connects to a Postgres database, bootstraps the PDPP schema,
 * and provides batch insert + verification primitives.
 *
 * Reuses the canonical schema bootstrap from ../../server/postgres-storage.js
 */

import type { Pool as PgPool, PoolClient } from "pg";
import { Pool } from "pg";
import { closePostgresStorage, getPostgresPool, initPostgresStorage } from "../../server/postgres-storage.ts";
import { admitOwnerOperationDatabase, declareOwnerOperation } from "../../server/postgres-test-database-guard.ts";
import type { ColumnMeta, TableMeta } from "./schema.ts";
import type { RawValue } from "./transformers.ts";

type SqlValue = RawValue;
type SqlRow = Record<string, SqlValue>;

export function currentTargetPool(): PgPool {
  return getPostgresPool();
}

const ALL_TABLE_NAMES = [
  "connectors",
  "oauth_clients",
  "grants",
  "tokens",
  "pending_consents",
  "owner_device_auth",
  "owner_sessions",
  "owner_password_verifier",
  "people",
  "people_install_state",
  "device_exporters",
  "device_ingest_credentials",
  "device_enrollment_codes",
  "device_source_instances",
  "device_ingest_batch_outcomes",
  "source_webhook_events",
  "source_webhook_run_receipts",
  "connector_state",
  "grant_connector_state",
  "connector_schedules",
  "controller_active_runs",
  "run_history",
  "scheduler_last_run_times",
  "records",
  "record_changes",
  "version_counter",
  "blobs",
  "blob_bindings",
  "spine_events",
  "lexical_search_index",
  "lexical_search_snapshots",
  "lexical_search_meta",
  "semantic_search_blob",
  "semantic_search_snapshots",
  "semantic_search_meta",
  "semantic_search_backfill_progress",
];

/**
 * Opens a Postgres connection pool.
 * @param {string} databaseUrl - Connection string
 * @returns {Promise<{pool: Pool, close: () => Promise<void>}>}
 */
export function openPostgresTarget(databaseUrl: string): { pool: PgPool; close: () => Promise<void> } {
  declareOwnerOperation("migrate-storage");
  const pool = new Pool({ connectionString: databaseUrl });
  return {
    close: async () => {
      await pool.end();
    },
    pool,
  };
}

/**
 * Bootstraps the canonical PDPP schema.
 *
 * Strategy: call initPostgresStorage() from postgres-storage.js, which:
 * 1. Creates the module-level pool
 * 2. Calls bootstrapPostgresSchema() (idempotent, CREATE TABLE IF NOT EXISTS)
 * 3. Runs optional migrations
 *
 * After this returns, getPostgresPool() is safe to call.
 *
 * @param {string} databaseUrl - Connection string
 * @returns {Promise<void>}
 */
export async function bootstrapTargetSchema(databaseUrl: string, mustBeEmpty?: readonly string[]): Promise<void> {
  await admitOwnerOperationDatabase("migrate-storage", databaseUrl);
  if (mustBeEmpty) {
    const target = openPostgresTarget(databaseUrl);
    try {
      // Check only tables that already exist. Initializing storage creates tables even when the move is then refused.
      const { rows } = await target.pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ANY($1::text[])",
        [mustBeEmpty]
      );
      if (!(await isTargetEmpty(target.pool, rows.map((row) => row.table_name)))) {
        throw new Error("Target database is not empty. Use --allow-non-empty to override.");
      }
    } finally {
      await target.close();
    }
  }
  await initPostgresStorage({
    backend: "postgres",
    databaseUrl,
  });
}

/**
 * Closes the schema bootstrap and the module-level pool.
 * Call this after you're done with the target.
 *
 * @returns {Promise<void>}
 */
export async function closeTargetSchema() {
  await closePostgresStorage();
}

type Queryable = Pick<PoolClient, "query">;

/**
 * The given tables with the columns that the target really has. The CREATE TABLE text that `schema.ts` reads lacks every
 * column a later version added with ALTER TABLE, and a column that is not listed is not moved.
 */
export async function describeTargetTables(client: Queryable, tables: readonly TableMeta[]): Promise<TableMeta[]> {
  const { rows } = await client.query<{
    column_name: string;
    data_type: string;
    has_default: boolean;
    nullable: boolean;
    table_name: string;
  }>(
    `SELECT table_name, column_name, data_type, is_nullable = 'YES' AS nullable,
            (column_default IS NOT NULL OR is_identity = 'YES') AS has_default
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[]) AND is_generated = 'NEVER'
      ORDER BY table_name, ordinal_position`,
    [tables.map((table) => table.name)]
  );
  const columns = new Map<string, ColumnMeta[]>();
  for (const row of rows) {
    const type = row.data_type.toUpperCase();
    const list = columns.get(row.table_name) ?? [];
    list.push({
      boolean: type === "BOOLEAN",
      bytea: type === "BYTEA",
      hasDefault: row.has_default,
      jsonb: type === "JSONB",
      name: row.column_name,
      nullable: row.nullable,
      pgType: type,
      sqliteType: "",
      timestamp: type.startsWith("TIMESTAMP"),
    });
    columns.set(row.table_name, list);
  }
  return tables.map((table) => {
    const found = columns.get(table.name);
    if (!found) {
      throw new Error(`The target has no table "${table.name}"`);
    }
    return { ...table, columns: found };
  });
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Let rows arrive exactly as the source has them, for the length of the caller's transaction:
 * - The target's triggers stay silent. They answer to a server's writes: they would count a source as changed once per
 *   copied record and stamp copied history events. The ones that count live records keep running, because the target
 *   starts with no counts.
 * - A foreign key from a table to itself is checked at the end, because an import batch can name a later one.
 *
 * The returned function puts both back and checks those foreign keys. A rollback puts them back too.
 */
export async function letRowsArriveAsTheyAre(
  client: Queryable,
  tableNames: readonly string[]
): Promise<() => Promise<void>> {
  const triggers = await client.query<{ name: string; table_name: string }>(
    `SELECT c.relname AS table_name, t.tgname AS name
       FROM pg_catalog.pg_trigger t
       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[]) AND NOT t.tgisinternal
        AND t.tgenabled = 'O' AND NOT starts_with(t.tgname, 'pdpp_record_live_counts')
      ORDER BY 1, 2`,
    [tableNames]
  );
  const selfReferences = await client.query<{ name: string; table_name: string }>(
    `SELECT c.relname AS table_name, k.conname AS name
       FROM pg_catalog.pg_constraint k
       JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])
        AND k.contype = 'f' AND k.confrelid = k.conrelid AND NOT k.condeferrable
      ORDER BY 1, 2`,
    [tableNames]
  );
  const alter = async (rows: typeof triggers.rows, change: (name: string) => string): Promise<void> => {
    for (const row of rows) {
      // biome-ignore lint/performance/noAwaitInLoops: one connection, one transaction.
      await client.query(`ALTER TABLE ${quoted(row.table_name)} ${change(quoted(row.name))}`);
    }
  };
  await alter(triggers.rows, (name) => `DISABLE TRIGGER ${name}`);
  await alter(selfReferences.rows, (name) => `ALTER CONSTRAINT ${name} DEFERRABLE INITIALLY DEFERRED`);
  return async () => {
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await alter(selfReferences.rows, (name) => `ALTER CONSTRAINT ${name} NOT DEFERRABLE`);
    await alter(triggers.rows, (name) => `ENABLE TRIGGER ${name}`);
  };
}

/**
 * Returns the row count for a table.
 * @param {Pool} pool - Postgres pool
 * @param {string} tableName - Table name (will be quoted)
 * @returns {Promise<number>}
 */
export async function tableRowCount(pool: PgPool, tableName: string): Promise<number> {
  const result = await pool.query(`SELECT COUNT(*)::int AS count FROM "${tableName}"`);
  return result.rows[0]?.count ?? 0;
}

/**
 * Returns true iff every table is empty.
 * @param {Pool} pool - Postgres pool
 * @param {string[]} [tableNames] - Defaults to ALL_TABLE_NAMES
 * @returns {Promise<boolean>}
 */
export function isTargetEmpty(pool: PgPool, tableNames: readonly string[] = ALL_TABLE_NAMES): Promise<boolean> {
  async function checkAt(index: number): Promise<boolean> {
    const tableName = tableNames[index];
    if (!tableName) {
      return true;
    }
    if ((await tableRowCount(pool, tableName)) > 0) {
      return false;
    }
    return checkAt(index + 1);
  }
  return checkAt(0);
}

/**
 * Single-statement multi-row INSERT.
 *
 * Generates: INSERT INTO "<t>" ("<c1>", "<c2>", ...) VALUES ($1,$2,...), ($N+1,...), ...
 *
 * Each row must be a tuple in columnNames order.
 * No type coercion — caller's transformer must produce values acceptable to node-postgres
 * (Date, string, number, Buffer, boolean, null, plain objects for JSONB).
 *
 * @param {object} client - Postgres client (from pool.connect() or transaction context)
 * @param {string} tableName - Table name
 * @param {string[]} columnNames - Column names in order
 * @param rows - Array of value tuples
 * @returns {Promise<number>} - Rows inserted
 */
export async function insertBatch(
  client: PoolClient,
  tableName: string,
  columnNames: readonly string[],
  rows: readonly (readonly SqlValue[])[]
): Promise<number> {
  if (!rows.length) {
    return 0;
  }

  const quotedTable = `"${tableName}"`;
  const quotedCols = columnNames.map((c) => `"${c}"`).join(", ");

  let paramIndex = 1;
  const valueClauses: string[] = [];
  const values: SqlValue[] = [];

  for (const row of rows) {
    const placeholders: string[] = [];
    for (const val of row) {
      values.push(val);
      placeholders.push(`$${paramIndex}`);
      paramIndex += 1;
    }
    valueClauses.push(`(${placeholders.join(", ")})`);
  }

  const sql = `INSERT INTO ${quotedTable} (${quotedCols}) VALUES ${valueClauses.join(", ")}`;
  const result = await client.query(sql, values);
  return result.rowCount ?? 0;
}

/**
 * Transaction wrapper.
 *
 * Opens a client, BEGIN, calls fn(client), COMMIT, releases.
 * On throw, automatically rolls back.
 *
 * Re-exports withPostgresTransaction from postgres-storage.js
 * but for use with an explicit pool.
 *
 * @param {Pool} pool - Postgres pool
 * @param {(client: object) => Promise<T>} fn - Callback
 * @returns {Promise<T>}
 */
export async function withTx<T>(pool: PgPool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback errors must not hide the original transaction error.
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Samples up to `limit` rows from a table for fingerprinting/comparison.
 *
 * Returns rows ordered by primaryKey (or by ctid if pk is null),
 * each row as a JSON-stable string suitable for cross-side comparison.
 *
 * @param {Pool} pool - Postgres pool
 * @param {string} tableName - Table name
 * @param {string|null} primaryKey - Column name to order by (e.g., 'id'), or null for ctid
 * @param {number} [limit=8] - Max rows to return
 * @returns {Promise<string[]>} - Array of JSON-stringified rows
 */
export async function sampleRowFingerprint(
  pool: PgPool,
  tableName: string,
  primaryKey: string | null,
  limit = 8
): Promise<string[]> {
  const quotedTable = `"${tableName}"`;
  const orderBy = primaryKey ? `"${primaryKey}"` : "ctid";
  const sql = `SELECT * FROM ${quotedTable} ORDER BY ${orderBy} ASC LIMIT $1`;

  const result = await pool.query(sql, [limit]);
  return result.rows.map((row: SqlRow) => JSON.stringify(row, Object.keys(row).sort()));
}
