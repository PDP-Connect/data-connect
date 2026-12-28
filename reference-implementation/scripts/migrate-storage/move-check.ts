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
  jsonb: readonly boolean[]
): AsyncGenerator<CompareRow> {
  const list = columns.map((column) => `${quoted(column.name)}${column.jsonb ? "::text" : ""} AS ${quoted(column.name)}`);
  await client.query(`DECLARE ${CURSOR} NO SCROLL CURSOR FOR SELECT ${list.join(", ")} FROM ${quoted(table)}`);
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
  transform: (row: Record<string, RawValue>) => RawValue[]
): Promise<TableComparison> {
  const jsonb = columns.map((column) => column.jsonb);
  return compareTableContents(
    sourceTuples(sourceBatches, transform, jsonb),
    targetTuples(client, table, columns, jsonb),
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
