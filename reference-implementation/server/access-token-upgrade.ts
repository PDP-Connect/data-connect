// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Replaces every access token stored as it is with its id (`lib/access-token-id.ts`).
 *
 * It looks at the rows, not at a receipt: a database restored from an older backup, or written by an older server during
 * an upgrade, is repaired at its next start. Tokens the clients hold keep working, because hashing a presented token gives
 * the id its row now has. An older server version cannot read an upgraded database's tokens.
 *
 * History events written before October 2026 also name tokens as they are. A stored token shows that the database is
 * older, and it is gone when this commits, so the same transaction opens the record that
 * `stores/history-token-upgrade-store.ts` works off after the server answers.
 */
import type { PoolClient } from "pg";
import { accessTokenIdOf } from "../lib/access-token-id.ts";
import { HISTORY_TOKEN_NAMES_MIGRATION_ID, restartPostgresMigration } from "./postgres-migration-ledger.ts";

/** Every column that names an access token. */
const TOKEN_ID_COLUMNS = [
  ["tokens", "token_id"],
  ["consent_exchange_codes", "token_id"],
  ["pending_consents", "token_id"],
  ["owner_device_auth", "token_id"],
  ["oauth_authorization_codes", "token_id"],
  ["grant_package_members", "token_id"],
  ["agent_connect_attempts", "token"],
] as const;
const NOT_AN_ID = (column: string): string => `${column} IS NOT NULL AND substr(${column}, 1, 4) <> 'tki_'`;

interface SqliteUpgradeDatabase {
  exec: (sql: string) => unknown;
  prepare: (sql: string) => {
    all: <T>(...params: unknown[]) => T[];
    run: (...params: unknown[]) => unknown;
  };
  transaction: (fn: () => void) => { immediate: () => void };
}

export function upgradeSqliteStoredAccessTokens(raw: SqliteUpgradeDatabase): void {
  raw
    .transaction(() => {
      // `consent_exchange_codes` refers to `tokens`; both change before the commit checks it.
      raw.exec("PRAGMA defer_foreign_keys = ON");
      let replaced = 0;
      for (const [table, column] of TOKEN_ID_COLUMNS) {
        const rows = raw
          .prepare(`SELECT rowid AS row_id, ${column} AS token FROM ${table} WHERE ${NOT_AN_ID(column)}`)
          .all<{ row_id: number | bigint; token: string }>();
        const update = raw.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
        for (const { row_id, token } of rows) {
          update.run(accessTokenIdOf(token), row_id);
        }
        replaced += rows.length;
      }
      if (replaced > 0) {
        raw
          .prepare(
            `INSERT INTO storage_migration_ledger(migration_id, status, updated_at) VALUES (?, 'pending', ?)
             ON CONFLICT(migration_id) DO UPDATE SET status = 'pending', cursor = NULL, changed_rows = 0,
               last_error = NULL, updated_at = excluded.updated_at, completed_at = NULL`,
          )
          .run(HISTORY_TOKEN_NAMES_MIGRATION_ID, new Date().toISOString());
      }
      raw.exec(
        `UPDATE agent_connect_attempts SET response_json = json_remove(response_json, '$.access_token')
          WHERE json_valid(response_json) AND json_type(response_json, '$.access_token') IS NOT NULL`,
      );
    })
    .immediate();
}

const pgId = (column: string): string => `'tki_' || encode(sha256(convert_to(${column}, 'UTF8')), 'hex')`;
const PG_STORED_TOKENS = TOKEN_ID_COLUMNS.map(
  ([table, column]) => `EXISTS (SELECT 1 FROM ${table} WHERE ${NOT_AN_ID(column)})`,
).join(" OR ");
// One statement: the foreign key from `consent_exchange_codes` to `tokens` is checked when all of it is done.
const PG_REPLACE = `WITH ${TOKEN_ID_COLUMNS.map(
  ([table, column]) =>
    `u_${table} AS (UPDATE ${table} SET ${column} = ${pgId(column)} WHERE ${NOT_AN_ID(column)} RETURNING 1)`,
).join(", ")} SELECT ${TOKEN_ID_COLUMNS.map(([table]) => `EXISTS (SELECT 1 FROM u_${table})`).join(" OR ")} AS replaced`;

export async function upgradePostgresStoredAccessTokens(client: PoolClient): Promise<void> {
  const stored = await client.query<{ found: boolean }>(
    `SELECT ${PG_STORED_TOKENS} OR EXISTS (SELECT 1 FROM agent_connect_attempts WHERE response_json LIKE '%"access_token"%') AS found`,
  );
  if (!stored.rows[0]?.found) {
    return;
  }
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL statement_timeout = '30min'");
    // The lock comes first: an older server that still runs must not store a token between this and the record below.
    await client.query(`LOCK TABLE ${TOKEN_ID_COLUMNS.map(([table]) => table).join(", ")} IN SHARE ROW EXCLUSIVE MODE`);
    const { rows } = await client.query<{ replaced: boolean }>(PG_REPLACE);
    if (rows[0]?.replaced) {
      await restartPostgresMigration(client, HISTORY_TOKEN_NAMES_MIGRATION_ID, { nowIso: new Date().toISOString() });
    }
    await client.query(
      `UPDATE agent_connect_attempts SET response_json = (response_json::jsonb - 'access_token')::text
        WHERE response_json LIKE '%"access_token"%'`,
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
