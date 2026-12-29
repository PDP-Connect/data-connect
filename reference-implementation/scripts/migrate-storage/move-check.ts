// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Compares every value of a moved table in both databases, inside the transaction that moved it. */

import type { PoolClient } from "pg";
import type { ColumnMeta } from "./schema.ts";
import { type CompareRow, compareTableContents, jsonbText, type TableComparison } from "./table-compare.ts";
import type { RawValue } from "./transformers.ts";

const CURSOR = "migrate_storage_compare";

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Keep the old rows on the database side, including duplicate rows and columns absent from the source. */
export async function rememberExistingRows(client: Pick<PoolClient, "query">, tables: readonly string[]): Promise<Map<string, string>> {
  const before = new Map<string, string>();
  for (const name of tables) {
    // biome-ignore lint/performance/noAwaitInLoops: one transaction, one table at a time.
    const found = await client.query(`SELECT 1 FROM ${quoted(name)} LIMIT 1`);
    if (!found.rows.length) continue;
    const copy = "before_move_" + before.size;
    // biome-ignore lint/performance/noAwaitInLoops: keep the snapshot inside the copy transaction.
    await client.query(`CREATE TEMP TABLE ${quoted(copy)} ON COMMIT DROP AS TABLE ${quoted(name)}`);
    before.set(name, copy);
  }
  return before;
}

export async function checkExistingRows(client: Pick<PoolClient, "query">, before: ReadonlyMap<string, string>): Promise<void> {
  for (const [name, copy] of before) {
    // biome-ignore lint/performance/noAwaitInLoops: stop at the first table whose original rows changed.
    const missing = await client.query(`SELECT 1 FROM (TABLE ${quoted(copy)} EXCEPT ALL TABLE ${quoted(name)}) AS missing LIMIT 1`);
    if (missing.rows.length) throw new Error(name + ": an existing row changed or disappeared. The move was undone.");
  }
}

/** Rows per read: few where one value can be large, because a whole read is held in memory. */
function rowsPerRead(columns: readonly ColumnMeta[]): number {
  if (columns.some((column) => column.bytea)) {
    return 20;
  }
  return columns.some((column) => column.jsonb) ? 200 : 1000;
}

/** JSONB as its text on both sides: a parsed value has lost digits, and cannot tell JSON null from no value. */
function comparable(tuple: readonly RawValue[], jsonb: readonly boolean[]): unknown[] {
  return tuple.map((value, index) => (jsonb[index] && typeof value === "string" ? jsonbText(value) : value));
}

async function* sourceTuples(
  batches: Iterable<readonly Record<string, RawValue>[]>,
  transform: (row: Record<string, RawValue>) => RawValue[],
  jsonb: readonly boolean[]
): AsyncGenerator<CompareRow> {
  for (const batch of batches) {
    for (const row of batch) {
      yield comparable(transform(row), jsonb);
    }
  }
}

async function* targetTuples(
  client: Pick<PoolClient, "query">,
  table: string,
  columns: readonly ColumnMeta[],
  jsonb: readonly boolean[],
  before?: string
): AsyncGenerator<CompareRow> {
  const list = columns.map((column) => `${quoted(column.name)}${column.jsonb ? "::text" : ""} AS ${quoted(column.name)}`);
  const moved = before ? `(TABLE ${quoted(table)} EXCEPT ALL TABLE ${quoted(before)}) AS moved` : quoted(table);
  await client.query(`DECLARE ${CURSOR} NO SCROLL CURSOR FOR SELECT ${list.join(", ")} FROM ${moved}`);
  const read = `FETCH ${rowsPerRead(columns)} FROM ${CURSOR}`;
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: a cursor is read in order.
    const { rows } = await client.query<Record<string, RawValue>>(read);
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      yield comparable(columns.map((column) => row[column.name]), jsonb);
    }
  }
  await client.query(`CLOSE ${CURSOR}`);
}

/**
 * The number of rows and, per row, a checksum over its key and all its other values. `transform` is the one the copy
 * used, so a value that the copy converts is compared in its converted form.
 */
export function compareMovedTable(
  client: Pick<PoolClient, "query">,
  table: string,
  columns: readonly ColumnMeta[],
  sourceBatches: Iterable<readonly Record<string, RawValue>[]>,
  transform: (row: Record<string, RawValue>) => RawValue[],
  before?: string
): Promise<TableComparison> {
  const jsonb = columns.map((column) => column.jsonb);
  return compareTableContents(
    sourceTuples(sourceBatches, transform, jsonb),
    targetTuples(client, table, columns, jsonb, before),
    columns
  );
}

/**
 * The target's trigger counts the live records while they arrive. Each count must equal the number of moved records.
 * Returns how many streams differ. Call it in the transaction that moved the records, on a target that was empty.
 */
export async function wrongLiveCounts(client: Pick<PoolClient, "query">): Promise<number> {
  const { rows } = await client.query<{ wrong: number }>(
    `SELECT count(*)::int AS wrong
       FROM (SELECT connector_instance_id, stream, count(*) AS n
               FROM records WHERE NOT deleted GROUP BY connector_instance_id, stream) moved
       FULL JOIN (SELECT connector_instance_id, stream, live_count AS n
                    FROM record_live_counts WHERE live_count <> 0) counted USING (connector_instance_id, stream)
      WHERE moved.n IS DISTINCT FROM counted.n`
  );
  return rows[0]?.wrong ?? 0;
}
