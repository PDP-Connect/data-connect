// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { PoolClient } from "pg";

type Client = Pick<PoolClient, "query">;

export interface IdCounter {
  table_schema: string;
  table_name: string;
  column_name: string;
  sequence_schema: string;
  sequence_name: string;
  increment_by: string;
  max_value: string;
  cycles: boolean;
}

export interface IdCounterAdjustment {
  schema: string;
  table: string;
  column: string;
}

/** Quote even unusual case-sensitive or embedded-quote PostgreSQL identifiers. */
function quoteIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

function qualified(schema: string, name: string): string {
  return quoteIdentifier(schema) + "." + quoteIdentifier(name);
}

/**
 * Discover serial and identity generators on the explicitly copied tables in
 * current_schema(). Catalog associations, not names guessed from the table,
 * identify the counter. Reject an unowned nextval default instead of silently
 * missing it (or resetting a counter that may belong to other tables).
 */
export async function discoverCopiedIdCounters(
  client: Client,
  tables: readonly string[],
): Promise<IdCounter[]> {
  if (!tables.length) return [];
  const names = [...new Set(tables)];
  const present = await client.query<{ table_name: string }>(
    `SELECT c.relname AS table_name
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = pg_catalog.current_schema()
        AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[])`,
    [names],
  );
  const found = new Set(present.rows.map(row => row.table_name));
  for (const name of names) {
    if (!found.has(name)) throw new Error(`Copied table is not in the current schema: ${quoteIdentifier(name)}`);
  }

  const result = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    sequence_schema: string | null;
    sequence_name: string | null;
    increment_by: string | null;
    max_value: string | null;
    cycles: boolean | null;
  }>(
    `SELECT n.nspname AS table_schema, c.relname AS table_name,
            a.attname AS column_name,
            sn.nspname AS sequence_schema, s.relname AS sequence_name,
            p.seqincrement::text AS increment_by,
            p.seqmax::text AS max_value, p.seqcycle AS cycles
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
       LEFT JOIN pg_catalog.pg_attrdef d
         ON d.adrelid = c.oid AND d.adnum = a.attnum
       LEFT JOIN pg_catalog.pg_class s ON s.oid = pg_catalog.to_regclass(
         pg_catalog.pg_get_serial_sequence(
           pg_catalog.format('%I.%I', n.nspname, c.relname), a.attname
         )
       ) AND s.relkind = 'S'
       LEFT JOIN pg_catalog.pg_namespace sn ON sn.oid = s.relnamespace
       LEFT JOIN pg_catalog.pg_sequence p ON p.seqrelid = s.oid
      WHERE n.nspname = pg_catalog.current_schema()
        AND c.relkind IN ('r', 'p')
        AND c.relname = ANY($1::text[])
        AND a.attnum > 0 AND NOT a.attisdropped
        AND (a.attidentity <> '' OR pg_catalog.pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%')
      ORDER BY n.nspname, c.relname, a.attnum`,
    [names],
  );
  return result.rows.map(row => {
    if (row.sequence_schema === null || row.sequence_name === null ||
        row.increment_by === null || row.max_value === null || row.cycles === null) {
      throw new Error(`No owned sequence found for ${qualified(row.table_schema, row.table_name)}.${quoteIdentifier(row.column_name)}`);
    }
    return { ...row, sequence_schema: row.sequence_schema, sequence_name: row.sequence_name,
      increment_by: row.increment_by, max_value: row.max_value, cycles: row.cycles };
  });
}

/**
 * Move each lagging serial/identity counter behind the highest copied ID, or
 * behind the highest ID the source ever gave out where that is higher: the
 * newest row may be deleted, and a reader's saved position can already be past it.
 *
 * This is an offline migration step: the caller must exclude concurrent writes,
 * nextval/setval calls (including other sessions' cached sequence allocations),
 * and schema changes until repair finishes. PostgreSQL sequence updates are not
 * rolled back by a surrounding transaction. With that precondition a retry
 * after interruption is safe and cannot lower an already-advanced counter.
 */
export async function alignCopiedIdCounters(
  client: Client,
  tables: readonly string[],
  givenOut: ReadonlyMap<string, bigint> = new Map(),
): Promise<IdCounterAdjustment[]> {
  const counters = await discoverCopiedIdCounters(client, tables);
  // Validate all generators and calculate all changes before any setval.
  const pending: Array<{ counter: IdCounter; max: string }> = [];
  for (const counter of counters) {
    const table = qualified(counter.table_schema, counter.table_name);
    const column = quoteIdentifier(counter.column_name);
    const sequence = qualified(counter.sequence_schema, counter.sequence_name);
    const copied = await client.query<{ max_id: string | null }>(
      `SELECT max(${column})::text AS max_id FROM ${table}`,
    );
    const max = copied.rows[0]?.max_id;
    const given = givenOut.get(counter.table_name) ?? 0n;
    if (max == null && given === 0n) continue; // Never used: do not even read or change its sequence.
    if (counter.increment_by !== "1" || counter.cycles) {
      throw new Error(`Expected an ascending, non-cycling unit sequence for ${table}.${column}`);
    }
    const state = await client.query<{ last_value: string; is_called: boolean }>(
      `SELECT last_value::text AS last_value, is_called FROM ${sequence}`,
    );
    const row = state.rows[0];
    if (!row) throw new Error(`Cannot read sequence ${sequence}`);
    const copiedMax = BigInt(max ?? 0);
    const highest = given > copiedMax ? given : copiedMax;
    const last = BigInt(row.last_value);
    if (highest >= BigInt(counter.max_value)) {
      throw new Error(`No unused number remains above the highest one in use for ${table}.${column}`);
    }
    // is_called=false means the next nextval returns last_value itself.
    if (last > highest || (last === highest && row.is_called)) continue;
    pending.push({ counter, max: highest.toString() });
  }

  const changed: IdCounterAdjustment[] = [];
  for (const { counter, max } of pending) {
    await client.query(
      `SELECT pg_catalog.setval($1::pg_catalog.regclass, $2::bigint, true)`,
      [qualified(counter.sequence_schema, counter.sequence_name), max],
    );
    changed.push({ schema: counter.table_schema, table: counter.table_name, column: counter.column_name });
  }
  return changed;
}
