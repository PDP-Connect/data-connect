// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { PoolClient } from "pg";

const TABLE = "semantic_search_blob";
export const SEMANTIC_C_KEY_INDEX = "idx_pg_semantic_search_key_unique_c";
const OLD_SCOPE = "idx_pg_semantic_search_scope_c";
const OLD_PRIMARY = "semantic_search_blob_pkey";
const C_KEYS = '(connector_instance_id, scope_key COLLATE "C", record_key COLLATE "C")';

// Inference without an index name or collation is deliberate: a legacy PK still
// works before the new index becomes valid, and both equivalent valid indexes
// are arbiters during the overlap. After cutover only the C index can match.
export const SEMANTIC_KEY_CONFLICT_TARGET = "(connector_instance_id, scope_key, record_key)";

export const POSTGRES_SEMANTIC_FRESH_TABLE_SQL = `
DO $semantic_keys$
BEGIN
  IF to_regclass(format('%I.%I', current_schema(), '${TABLE}')) IS NULL THEN
    CREATE TABLE ${TABLE} (
      connector_id TEXT NOT NULL,
      connector_instance_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      record_key TEXT NOT NULL,
      embedding JSONB NOT NULL,
      input_identity TEXT
    );
    CREATE UNIQUE INDEX ${SEMANTIC_C_KEY_INDEX} ON ${TABLE} ${C_KEYS};
    ALTER TABLE ${TABLE} REPLICA IDENTITY USING INDEX ${SEMANTIC_C_KEY_INDEX};
  END IF;
END;
$semantic_keys$;`;

export function semanticScopeByteBounds(stream: string): [string, string] {
  const prefix = `[${JSON.stringify(stream)},`;
  return [prefix, `${prefix.slice(0, -1)}-`];
}

type SemanticKeyClient = Pick<PoolClient, "query">;
type KeyIndex = {
  matches: boolean | null;
  unique_index: boolean | null;
  ready: boolean | null;
  valid: boolean | null;
  live: boolean | null;
  replica_identity: boolean | null;
};

async function readKeyIndex(client: SemanticKeyClient, name: string): Promise<KeyIndex | undefined> {
  const result = await client.query<KeyIndex>(
    `SELECT (
          table_class.relname = '${TABLE}' AND table_class.relnamespace = n.oid
          AND method.amname = 'btree'
          AND x.indnkeyatts = 3 AND x.indnatts = 3 AND x.indpred IS NULL AND x.indexprs IS NULL
          AND x.indimmediate
          AND x.indkey[0] = instance_a.attnum AND x.indkey[1] = scope_a.attnum AND x.indkey[2] = record_a.attnum
          AND instance_a.attnotnull AND scope_a.attnotnull AND record_a.attnotnull
          AND x.indcollation[0] = instance_a.attcollation
          AND x.indcollation[1] = 'pg_catalog."C"'::regcollation
          AND x.indcollation[2] = 'pg_catalog."C"'::regcollation
          AND x.indclass[0] = text_ops.oid AND x.indclass[1] = text_ops.oid AND x.indclass[2] = text_ops.oid
          AND x.indoption[0] = 0 AND x.indoption[1] = 0 AND x.indoption[2] = 0
        ) AS matches,
        x.indisunique AS unique_index, x.indisready AS ready, x.indisvalid AS valid,
        x.indislive AS live, x.indisreplident AS replica_identity
       FROM pg_class i JOIN pg_namespace n ON n.oid = i.relnamespace
       LEFT JOIN pg_index x ON x.indexrelid = i.oid
       LEFT JOIN pg_class table_class ON table_class.oid = x.indrelid
       LEFT JOIN pg_am method ON method.oid = i.relam
       LEFT JOIN pg_attribute instance_a ON instance_a.attrelid = x.indrelid AND instance_a.attname = 'connector_instance_id'
       LEFT JOIN pg_attribute scope_a ON scope_a.attrelid = x.indrelid AND scope_a.attname = 'scope_key'
       LEFT JOIN pg_attribute record_a ON record_a.attrelid = x.indrelid AND record_a.attname = 'record_key'
       LEFT JOIN pg_opclass text_ops ON text_ops.opcmethod = method.oid
          AND text_ops.opcname = 'text_ops' AND text_ops.opcnamespace = 'pg_catalog'::regnamespace
      WHERE n.nspname = current_schema() AND i.relname = $1`,
    [name]
  );
  return result.rows[0];
}

function usableUnique(shape: KeyIndex | undefined): boolean {
  return shape?.matches === true && shape.unique_index === true && shape.valid === true && shape.ready === true && shape.live === true;
}

export async function hasPostgresSemanticCKeyIndex(client: SemanticKeyClient): Promise<boolean> {
  return usableUnique(await readKeyIndex(client, SEMANTIC_C_KEY_INDEX));
}

async function readLegacyState(client: SemanticKeyClient) {
  const result = await client.query<{
    primary_present: boolean;
    primary_identity: boolean;
    replica_mode: string;
    schema_name: string;
    deterministic: boolean;
  }>(
    `SELECT t.relreplident::text AS replica_mode, n.nspname AS schema_name,
            EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = t.oid AND c.conname = '${OLD_PRIMARY}'
              AND c.contype = 'p') AS primary_present,
            EXISTS (SELECT FROM pg_constraint c JOIN pg_index i ON i.indexrelid = c.conindid
              WHERE c.conrelid = t.oid AND c.conname = '${OLD_PRIMARY}' AND c.contype = 'p'
                AND i.indisreplident) AS primary_identity,
            (SELECT count(*) = 3 AND bool_and(col.collisdeterministic)
               FROM pg_attribute a JOIN pg_collation col ON col.oid = a.attcollation
              WHERE a.attrelid = t.oid AND NOT a.attisdropped
                AND a.attname IN ('connector_instance_id', 'scope_key', 'record_key')) AS deterministic
       FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema() AND t.relname = '${TABLE}' AND t.relkind = 'r'`
  );
  const state = result.rows[0];
  if (!state || state.deterministic !== true) throw new Error("Semantic key cutover requires deterministic text keys");
  return state;
}

export type SemanticKeyMaintenance = "unchanged" | "converted" | "lock-busy";

function qualify(schema: string, name: string): string {
  return `"${schema.replaceAll('"', '""')}"."${name}"`;
}

function lockBusy(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "55P03";
}

/**
 * The swap needs a moment with no open writer on the table. Sync writes are short, so free moments
 * are common, but a single try can land on a busy one and then waits for the next night's window.
 * Retry NOWAIT, never queue: about five minutes of tries per run.
 */
const SWAP_ATTEMPTS = 60;

/** Caller holds the derived-maintenance and shared bootstrap session locks. */
export async function migratePostgresSemanticCKeys(
  client: SemanticKeyClient,
  {
    swapAttempts = SWAP_ATTEMPTS,
    // Pause on the server, not in a timer: a bootstrap's cancel then lands on
    // this statement and ends the run, instead of missing an idle session.
    swapPause = async () => {
      await client.query("SELECT pg_sleep(5)");
    },
  }: { swapAttempts?: number; swapPause?: () => Promise<void> } = {}
): Promise<SemanticKeyMaintenance> {
  // Bound a stuck build/drop, including waits for old snapshots, independently
  // of the short timeout for catalog locks. Startup does not run this function.
  await client.query("SET statement_timeout = '2h'");
  try {
    await client.query("SET lock_timeout = '2s'");
    const before = await readLegacyState(client);
    const table = qualify(before.schema_name, TABLE);
    const oldScope = await readKeyIndex(client, OLD_SCOPE);
    if (oldScope && (!oldScope.matches || oldScope.unique_index !== false || oldScope.replica_identity)) {
      throw new Error("Unexpected legacy semantic index shape; no indexes retired");
    }
    const current = await readKeyIndex(client, SEMANTIC_C_KEY_INDEX);
    if (current && (!current.matches || current.unique_index !== true || (!current.valid && current.replica_identity))) {
      throw new Error("Unexpected semantic key index shape; no indexes retired");
    }
    if (!usableUnique(current)) {
      if (!before.primary_present) throw new Error("No legacy PK protects semantic keys during the build");
      if (current) await client.query(`DROP INDEX CONCURRENTLY ${qualify(before.schema_name, SEMANTIC_C_KEY_INDEX)}`);
      // A running transaction may legitimately take more than 2s to finish.
      // Keep the statement cap above, and recover a cancelled INVALID build.
      await client.query("RESET lock_timeout");
      await client.query(`CREATE UNIQUE INDEX CONCURRENTLY ${SEMANTIC_C_KEY_INDEX} ON ${table} ${C_KEYS}`);
      await client.query("SET lock_timeout = '2s'");
    }
    if (!before.primary_present && !oldScope && before.replica_mode !== "d") return "unchanged";

    // A lock queued behind a writer can stall unrelated new readers. Never
    // join that queue: take NOWAIT and change identity + PK in one transaction.
    for (let attempt = 1; ; attempt += 1) {
      await client.query("BEGIN");
      try {
        await client.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE NOWAIT`);
        if (!(await hasPostgresSemanticCKeyIndex(client))) throw new Error("Semantic C key index is not usable");
        const state = await readLegacyState(client);
        if (state.replica_mode === "d" || state.primary_identity) {
          await client.query(`ALTER TABLE ${table} REPLICA IDENTITY USING INDEX ${SEMANTIC_C_KEY_INDEX}`);
        }
        if (state.primary_present) await client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${OLD_PRIMARY}`);
        await client.query("COMMIT");
        break;
      } catch (error) {
        await client.query("ROLLBACK");
        if (!lockBusy(error)) throw error;
        if (attempt >= swapAttempts) return "lock-busy";
        await swapPause();
      }
    }
    if (oldScope) await client.query(`DROP INDEX CONCURRENTLY ${qualify(before.schema_name, OLD_SCOPE)}`);
    return "converted";
  } catch (error) {
    if (lockBusy(error)) return "lock-busy";
    throw error;
  } finally {
    // The scheduler discards the session if settings cannot be restored.
    await client.query("RESET lock_timeout");
    await client.query("RESET statement_timeout");
  }
}
