// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When an update renamed a connection's records, and which records are from before that: those this server first copied
 * no later than `connector_instances.records_renamed_at`, or before it kept that time (`first_copied_at` is NULL). The
 * same millisecond counts as earlier: in doubt the server warns. Every statement is the same on SQLite and PostgreSQL.
 * They run at start-up, install and delete over whoever's connections the connector has, so each takes a SystemScope.
 */

import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import { requireSystemScope, type SystemScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import { OWNER_HELD_ROW_SQL } from "../record-erasure.ts";

export interface ConnectionNumbering {
	readonly connectorId: string;
	readonly connectorInstanceId: string;
	readonly generation: number;
	/** NULL while no record of the connection is from before an update. */
	readonly renamedAt: string | null;
}

export type RenamedConnection = ConnectionNumbering & { readonly renamedAt: string };

const EARLIER_RECORD_SQL = "(first_copied_at IS NULL OR first_copied_at <= ?)";

const numbered = (sql: string): string => {
	let index = 0;
	return sql.replace(/\?/gu, () => `$${++index}`);
};

// REVIEWED-DYNAMIC: constant statements; each reads or writes one connection's or one connector's rows.
async function rows<Row>(scope: SystemScope, sql: string, params: Array<string | number>): Promise<Row[]> {
	requireSystemScope(scope);
	if (isPostgresStorageBackend()) {
		return (await postgresQuery(numbered(sql), params)).rows as Row[];
	}
	return [...iterateDynamicSqlAcknowledged<Row>(sql, params)];
}

async function write(scope: SystemScope, sql: string, params: Array<string | number>): Promise<void> {
	requireSystemScope(scope);
	if (isPostgresStorageBackend()) {
		await postgresQuery(numbered(sql), params);
		return;
	}
	execDynamicSqlAcknowledged(sql, params);
}

type ConnectionColumn = "connector_id" | "connector_instance_id";

/**
 * Move every connection that is on another numbering, up or down, to `generation`, in one statement. One that has a
 * record is dated `at`. One that has none keeps the date it has, which is none unless an earlier update gave it one.
 */
export function stampRecordsRenamed(
	scope: SystemScope,
	where: ConnectionColumn,
	value: string,
	generation: number,
	at: string,
): Promise<void> {
	requireSystemScope(scope);
	return write(
		scope,
		`UPDATE connector_instances
        SET records_renamed_at = CASE WHEN EXISTS (
              SELECT 1 FROM records r WHERE r.connector_instance_id = connector_instances.connector_instance_id
            ) THEN ? ELSE records_renamed_at END,
            record_identity_generation = ?
      WHERE ${where} = ? AND record_identity_generation <> ?`,
		[at, generation, value, generation],
	);
}

/** The connectors that have a connection. */
export async function listConnectedConnectorIds(scope: SystemScope): Promise<string[]> {
	requireSystemScope(scope);
	const found = await rows<{ connector_id: string }>(
		scope,
		"SELECT DISTINCT connector_id FROM connector_instances ORDER BY connector_id",
		[],
	);
	return found.map((row) => row.connector_id);
}

async function connections(scope: SystemScope, where: string, value: string): Promise<ConnectionNumbering[]> {
	requireSystemScope(scope);
	const found = await rows<{
		connector_id: string;
		connector_instance_id: string;
		record_identity_generation: number | string;
		records_renamed_at: string | null;
	}>(
		scope,
		`SELECT connector_id, connector_instance_id, record_identity_generation, records_renamed_at
       FROM connector_instances WHERE ${where} ORDER BY connector_instance_id`,
		[value],
	);
	return found.map((row) => ({
		connectorId: row.connector_id,
		connectorInstanceId: row.connector_instance_id,
		generation: Number(row.record_identity_generation),
		renamedAt: row.records_renamed_at,
	}));
}

/** The connector's connections that have records from before an update renamed them. */
export async function listRenamedConnections(scope: SystemScope, connectorId: string): Promise<RenamedConnection[]> {
	const found = await connections(scope, "connector_id = ? AND records_renamed_at IS NOT NULL", connectorId);
	return found as RenamedConnection[];
}

export async function getConnectionNumbering(
	scope: SystemScope,
	connectorInstanceId: string,
): Promise<ConnectionNumbering | null> {
	return (await connections(scope, "connector_instance_id = ?", connectorInstanceId))[0] ?? null;
}

/** Drops the date that was read, never a newer one an update set since. */
export function clearRecordsRenamed(
	scope: SystemScope,
	{ connectorInstanceId, renamedAt }: RenamedConnection,
): Promise<void> {
	requireSystemScope(scope);
	return write(
		scope,
		"UPDATE connector_instances SET records_renamed_at = NULL WHERE connector_instance_id = ? AND records_renamed_at = ?",
		[connectorInstanceId, renamedAt],
	);
}

/** Whether an earlier record is still there, or one the owner deleted, which keeps its marked row. */
export async function hasEarlierRecord(
	scope: SystemScope,
	{ connectorInstanceId, renamedAt }: RenamedConnection,
): Promise<boolean> {
	requireSystemScope(scope);
	const found = await rows(
		scope,
		`SELECT 1 AS found FROM records
      WHERE connector_instance_id = ? AND (deleted = FALSE OR ${OWNER_HELD_ROW_SQL}) AND ${EARLIER_RECORD_SQL} LIMIT 1`,
		[connectorInstanceId, renamedAt],
	);
	return found.length > 0;
}

export async function isEarlierRecord(
	scope: SystemScope,
	{ connectorInstanceId, renamedAt }: RenamedConnection,
	stream: string,
	recordKey: string,
): Promise<boolean> {
	requireSystemScope(scope);
	const found = await rows(
		scope,
		`SELECT 1 AS found FROM records
      WHERE connector_instance_id = ? AND stream = ? AND record_key = ? AND ${EARLIER_RECORD_SQL}`,
		[connectorInstanceId, stream, recordKey, renamedAt],
	);
	return found.length > 0;
}

/** How many of the earlier records the owner deleted. Their delete is kept by ID, so each may return under a new one. */
export async function countOwnerDeletedEarlierRecords(
	scope: SystemScope,
	{ connectorInstanceId, renamedAt }: RenamedConnection,
): Promise<number> {
	requireSystemScope(scope);
	const [row] = await rows<{ count: number | string }>(
		scope,
		`SELECT COUNT(*) AS count FROM records
      WHERE connector_instance_id = ? AND ${OWNER_HELD_ROW_SQL} AND ${EARLIER_RECORD_SQL}`,
		[connectorInstanceId, renamedAt],
	);
	return Number(row?.count ?? 0);
}
