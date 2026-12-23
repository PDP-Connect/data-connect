// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Replaces every access token stored as it is with its id (`lib/access-token-id.ts`).
 *
 * It looks at the rows, not at a receipt: a database restored from an older backup, or written by an older server during
 * an upgrade, is repaired at its next start. Tokens the clients hold keep working, because hashing a presented token gives
 * the id its row now has. An older server version cannot read an upgraded database's tokens.
 *
 * History events written before October 2026 also name tokens as they are; they get the audit id that newer events use.
 * That reads the whole history, so it runs only when a stored token shows that the database is older.
 */
import type { PoolClient } from "pg";
import { accessTokenIdOf, deriveTokenAuditId } from "../lib/access-token-id.ts";
import { requireSystemScope, type SystemScope, systemScope } from "./person-scope.ts";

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
/** History columns that name an access token, and when. */
const HISTORY_COLUMNS = [
  ["token_id", "token_id IS NOT NULL AND substr(token_id, 1, 6) <> 'tokfp_'"],
  ["object_id", "object_type = 'token' AND substr(object_id, 1, 6) <> 'tokfp_'"],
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
      const replace = (table: string, column: string, where: string, nameOf: (token: string) => string): number => {
        const rows = raw
          .prepare(`SELECT rowid AS row_id, ${column} AS token FROM ${table} WHERE ${where}`)
          .all<{ row_id: number | bigint; token: string }>();
        const update = raw.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
        for (const { row_id, token } of rows) {
          update.run(nameOf(token), row_id);
        }
        return rows.length;
      };
      let replaced = 0;
      for (const [table, column] of TOKEN_ID_COLUMNS) {
        replaced += replace(table, column, NOT_AN_ID(column), accessTokenIdOf);
      }
      if (replaced > 0) {
        for (const [column, where] of HISTORY_COLUMNS) {
          replace("spine_events", column, where, deriveTokenAuditId);
        }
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
  ([table, column]) => `u_${table} AS (UPDATE ${table} SET ${column} = ${pgId(column)} WHERE ${NOT_AN_ID(column)})`,
).join(", ")} SELECT 1`;

const pgAuditId = (column: string): string =>
  `'tokfp_' || translate(rtrim(encode(sha256(convert_to(${column}, 'UTF8')), 'base64'), '='), '+/', '-_')`;
async function replaceTokensInHistory(client: PoolClient, scope: SystemScope): Promise<void> {
  requireSystemScope(scope);
  await client.query(
    `UPDATE spine_events SET ${HISTORY_COLUMNS.map(
      ([column, where]) => `${column} = CASE WHEN ${where} THEN ${pgAuditId(column)} ELSE ${column} END`,
    ).join(", ")} WHERE ${HISTORY_COLUMNS.map(([, where]) => `(${where})`).join(" OR ")}`,
  );
}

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
    // The lock comes first: a token issued after the history is read would keep its readable copy there.
    await client.query(`LOCK TABLE ${TOKEN_ID_COLUMNS.map(([table]) => table).join(", ")} IN SHARE ROW EXCLUSIVE MODE`);
    await replaceTokensInHistory(client, systemScope("token ids in the history of every person"));
    await client.query(PG_REPLACE);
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
