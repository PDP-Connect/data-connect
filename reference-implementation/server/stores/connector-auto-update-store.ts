// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The SQL of automatic connector updates: the versioned state rows, the settled runs that are evidence for a release,
 * and the owners of sources. SQLite and PostgreSQL answer the same questions here; callers never run SQL.
 */
import { RUN_IMPLEMENTATION_CHANGED_BEFORE_LAUNCH, RUN_REFUSED_BEFORE_LAUNCH, RUN_REFUSED_BEFORE_LAUNCH_CODE } from "../../lib/run-refusals.ts";
import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged, writeTransaction } from "../../lib/db.ts";
import { getDb } from "../db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";

type StateRow = { json: string; key: string; version: number };
const DDL =
  "CREATE TABLE IF NOT EXISTS connector_auto_update_state (state_key TEXT PRIMARY KEY, state_json TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL)";

/** The versioned rows, SQLite or PostgreSQL, whichever backs the install records. A write names the version it read. */
export function createAutoUpdateStateRows() {
  const sqlite = () => {
    execDynamicSqlAcknowledged(DDL);
  };
  return {
    // biome-ignore lint/suspicious/useAwait: Same shape for both backends.
    async get(key: string): Promise<{ json: string; version: number } | null> {
      if (isPostgresStorageBackend()) {
        const result = await postgresQuery<StateRow>(
          "SELECT state_json AS json, version FROM connector_auto_update_state WHERE state_key = $1",
          [key]
        );
        return result.rows[0] ? { json: result.rows[0].json, version: Number(result.rows[0].version) } : null;
      }
      sqlite();
      const row = [
        ...iterateDynamicSqlAcknowledged<StateRow>(
          "SELECT state_json AS json, version FROM connector_auto_update_state WHERE state_key = ?",
          [key]
        ),
      ].at(0);
      return row ? { json: row.json, version: Number(row.version) } : null;
    },
    async list(): Promise<{ json: string; key: string; version: number }[]> {
      if (isPostgresStorageBackend()) {
        const result = await postgresQuery<StateRow>(
          "SELECT state_key AS key, state_json AS json, version FROM connector_auto_update_state"
        );
        return result.rows.map((row) => ({ json: row.json, key: row.key, version: Number(row.version) }));
      }
      sqlite();
      return [
        ...iterateDynamicSqlAcknowledged<StateRow>(
          "SELECT state_key AS key, state_json AS json, version FROM connector_auto_update_state"
        ),
      ].map((row) => ({ json: row.json, key: row.key, version: Number(row.version) }));
    },
    async put(key: string, json: string | null, expectedVersion: number): Promise<boolean> {
      // A zoned time written by the server, not a SQL clock turned into text.
      const writtenAt = new Date().toISOString();
      if (isPostgresStorageBackend()) {
        if (json === null) {
          const result = await postgresQuery(
            "DELETE FROM connector_auto_update_state WHERE state_key = $1 AND version = $2",
            [key, expectedVersion]
          );
          return (result.rowCount ?? 0) > 0 || expectedVersion === 0;
        }
        const result =
          expectedVersion === 0
            ? await postgresQuery(
                "INSERT INTO connector_auto_update_state(state_key, state_json, version, updated_at) VALUES ($1, $2, 1, $3) ON CONFLICT(state_key) DO NOTHING",
                [key, json, writtenAt]
              )
            : await postgresQuery(
                "UPDATE connector_auto_update_state SET state_json = $2, version = version + 1, updated_at = $4 WHERE state_key = $1 AND version = $3",
                [key, json, expectedVersion, writtenAt]
              );
        return (result.rowCount ?? 0) > 0;
      }
      sqlite();
      return writeTransaction(() => {
        const row = [
          ...iterateDynamicSqlAcknowledged<{ version: number }>(
            "SELECT version FROM connector_auto_update_state WHERE state_key = ?",
            [key]
          ),
        ].at(0);
        if ((row ? Number(row.version) : 0) !== expectedVersion) return false;
        if (json === null) {
          execDynamicSqlAcknowledged("DELETE FROM connector_auto_update_state WHERE state_key = ?", [key]);
        } else if (row) {
          execDynamicSqlAcknowledged(
            "UPDATE connector_auto_update_state SET state_json = ?, version = version + 1, updated_at = ? WHERE state_key = ?",
            [json, writtenAt, key]
          );
        } else {
          execDynamicSqlAcknowledged(
            "INSERT INTO connector_auto_update_state(state_key, state_json, version, updated_at) VALUES (?, ?, 1, ?)",
            [key, json, writtenAt]
          );
        }
        return true;
      });
    },
  };
}

export interface SettledRunRow {
  connector_instance_id: string;
  /** Selected so the read names the owner column: an update is install-wide, so a failed first sync of anyone's connection counts. */
  owner_subject_id?: string | null;
  run_id: string | null;
  started_at: string;
  status: string;
}

/** Earliest eligible post-swap run, latest pre-swap run, or latest success per source. */
export async function settledRunRowsOfConnector(
  connectorId: string,
  sinceIso: string | null,
  selection?: { readonly before?: string; readonly latestSuccess?: boolean }
): Promise<readonly SettledRunRow[]> {
  const pg = isPostgresStorageBackend();
  const timestamp = pg ? "rh.started_at::timestamptz" : "julianday(rh.started_at)";
  const before = selection?.before ?? null;
  const direction = sinceIso === null || selection?.latestSuccess ? "DESC" : "ASC";
  // Exclude typed non-evidence before ranking. A diagnostic may mention a refusal without being that refusal.
  const refusalCodes = [
    // A provably post-swap missing/broken install is evidence against the active digest,
    // even though its first sync could not launch. Do not use it as a pre-swap baseline.
    ...(sinceIso === null ? ["connector_install_invalid", "connector_not_installed"] : []),
    "run_cancelled_before_launch", "owner_cancelled", RUN_REFUSED_BEFORE_LAUNCH, RUN_REFUSED_BEFORE_LAUNCH_CODE,
    RUN_IMPLEMENTATION_CHANGED_BEFORE_LAUNCH,
  ].map((value) => `'${value}'`).join(", ");
  const excluded = `COALESCE(rh.failure_reason, '') NOT IN (${refusalCodes})
        AND COALESCE(rh.terminal_reason, '') NOT IN (${refusalCodes})`;
  // Node SQLite's statement API binds anonymous ? arguments positionally. Use each exactly once
  // and reuse the normalized bounds through names in SQL, not numbered SQLite placeholders.
  const input = pg ? "$1::text, $2::timestamptz, $3::timestamptz" : "?, julianday(?), julianday(?)";
  const sql = `WITH bounds(connector_id, from_time, before_time) AS (SELECT ${input}), ranked AS (
    SELECT rh.connector_instance_id, ci.owner_subject_id, rh.run_id, ${pg ? "rh.started_at::text" : "rh.started_at"} AS started_at, rh.status,
           ${timestamp} AS sort_time, rh.id AS history_id,
           ROW_NUMBER() OVER (PARTITION BY rh.connector_instance_id ORDER BY ${timestamp} ${direction}, rh.id ${direction}) AS rank
    FROM run_history rh JOIN connector_instances ci ON ci.connector_instance_id = rh.connector_instance_id
    CROSS JOIN bounds b
    WHERE rh.connector_id = b.connector_id AND ${timestamp} IS NOT NULL
      AND (b.from_time IS NULL OR ${timestamp} >= b.from_time)
      AND (b.before_time IS NULL OR ${timestamp} < b.before_time)
      AND (rh.status = 'succeeded' ${selection?.latestSuccess ? "" : `OR (rh.status = 'failed' AND ${excluded})`})
  )
  SELECT connector_instance_id, owner_subject_id, run_id, started_at, status FROM ranked WHERE rank = 1
  ORDER BY sort_time ASC, history_id ASC`;
  const rows = pg
    ? (await postgresQuery<SettledRunRow>(sql, [connectorId, sinceIso, before])).rows
    : getDb().prepare(sql).all<SettledRunRow>(connectorId, sinceIso, before);
  return rows;
}

/** The people who own these sources (connector instances). */
export async function ownersOfSourceIds(sourceIds: readonly string[]): Promise<readonly string[]> {
  if (sourceIds.length === 0) return [];
  if (isPostgresStorageBackend()) {
    const { rows } = await postgresQuery<{ owner_subject_id: string | null }>(
      "SELECT DISTINCT owner_subject_id FROM connector_instances WHERE connector_instance_id = ANY($1::text[])",
      [[...sourceIds]]
    );
    return rows.flatMap((row) => (row.owner_subject_id ? [row.owner_subject_id] : []));
  }
  const marks = sourceIds.map(() => "?").join(", ");
  const rows = getDb()
    .prepare(`SELECT DISTINCT owner_subject_id FROM connector_instances WHERE connector_instance_id IN (${marks})`)
    .all<{ owner_subject_id: string | null }>(...sourceIds);
  return rows.flatMap((row) => (row.owner_subject_id ? [row.owner_subject_id] : []));
}
