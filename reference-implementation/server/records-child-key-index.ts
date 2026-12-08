// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RelationKeyIndexSession } from "./postgres-relation-key-indexes.ts";

export const CHILD_KEY_INDEX_NAME = "records_child_key_idx";
export const POSTGRES_CHILD_KEY_EXPRESSION = 'record_key COLLATE "C"';
export const CHILD_KEY_INDEX_DDL =
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${CHILD_KEY_INDEX_NAME} ON records (connector_instance_id, stream, (${POSTGRES_CHILD_KEY_EXPRESSION}))`;

export const POSTGRES_CHILD_KEY_ROWS_SQL = `SELECT record_key, record_json FROM records
WHERE connector_instance_id = $1 AND stream = $2
  AND ${POSTGRES_CHILD_KEY_EXPRESSION} >= $3 || ':' AND ${POSTGRES_CHILD_KEY_EXPRESSION} < $3 || ';'
ORDER BY ${POSTGRES_CHILD_KEY_EXPRESSION} LIMIT 4`;

export const SQLITE_CHILD_KEY_ROWS_SQL = `SELECT record_key, record_json FROM records
WHERE connector_instance_id = ? AND stream = ?
  AND record_key COLLATE BINARY >= ? || ':' AND record_key COLLATE BINARY < ? || ';'
ORDER BY record_key COLLATE BINARY LIMIT 4`;

const CHECK_CHILD_KEY_INDEX = `SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
  JOIN pg_catalog.pg_am method ON method.oid = idx.relam
  WHERE i.indrelid = to_regclass('records') AND idx.relname = $1
    AND i.indisvalid AND i.indisready AND i.indislive
    AND i.indnatts = 3 AND i.indnkeyatts = 3
    AND i.indpred IS NULL AND i.indexprs IS NULL AND method.amname = 'btree'
    AND i.indkey[0] = (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = i.indrelid AND attname = 'connector_instance_id')
    AND i.indkey[1] = (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = i.indrelid AND attname = 'stream')
    AND i.indkey[2] = (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = i.indrelid AND attname = 'record_key')
    AND i.indcollation[2] = 'pg_catalog."C"'::regcollation
) AS ready`;

/** Owner projection uses the same ordered bound but verifies the declared edge and visibility before LIMIT. */
export function scopedChildKeyRowsSql(backend: "postgres" | "sqlite"): string {
  if (backend === "postgres") {
    return POSTGRES_CHILD_KEY_ROWS_SQL.replace("\nORDER BY", `
  AND records.deleted = FALSE AND records.id <= $4::bigint
  AND (records.record_json->>($5::text)) = $3
  AND EXISTS (SELECT 1 FROM connector_instances i
    WHERE i.connector_instance_id = records.connector_instance_id AND i.owner_subject_id = $6)
ORDER BY`);
  }
  return SQLITE_CHILD_KEY_ROWS_SQL.replace("\nORDER BY", `
  AND records.deleted = 0 AND records.id <= ?
  AND json_extract(records.record_json, ?) = ?
  AND EXISTS (SELECT 1 FROM connector_instances i
    WHERE i.connector_instance_id = records.connector_instance_id AND i.owner_subject_id = ?)
ORDER BY`);
}

export async function postgresChildKeyReady(session: RelationKeyIndexSession): Promise<boolean> {
  const { rows: [index] } = await session.query<{ ready: boolean }>(CHECK_CHILD_KEY_INDEX, [CHILD_KEY_INDEX_NAME]);
  return index?.ready === true;
}

export type ChildKeyRow = { record_key: string; record_json: unknown };

/** Only call with an already authorized parent and child stream in an owner projection. */
export async function readPostgresChildKeyRows(
  session: RelationKeyIndexSession,
  instanceId: string,
  childStream: string,
  parentKey: string,
): Promise<ChildKeyRow[]> {
  if (!await postgresChildKeyReady(session)) return [];
  return (await session.query<ChildKeyRow>(
    POSTGRES_CHILD_KEY_ROWS_SQL,
    [instanceId, childStream, parentKey],
  )).rows;
}
