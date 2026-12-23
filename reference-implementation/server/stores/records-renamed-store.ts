// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When an update renamed a connection's records, and which records are from before that: those this server first copied
 * earlier than `connector_instances.records_renamed_at`, or before it kept that time (`first_copied_at` is NULL). Every
 * statement is the same on SQLite and PostgreSQL. They run at start-up, install and delete over whoever's connections
 * the connector has, so each takes a SystemScope.
 */

import {
	execDynamicSqlAcknowledged,
	iterateDynamicSqlAcknowledged,
} from "../../lib/db.ts";
import { requireSystemScope, type SystemScope } from "../person-scope.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../postgres-storage.ts";
import { OWNER_HELD_ROW_SQL } from "../record-erasure.ts";

export interface RenamedConnection {
	readonly connectorInstanceId: string;
	readonly generation: number;
	readonly renamedAt: string;
}

const EARLIER_RECORD_SQL = "(first_copied_at IS NULL OR first_copied_at < ?)";

const numbered = (sql: string): string => {
	let index = 0;
	return sql.replace(/\?/gu, () => `$${++index}`);
};

// REVIEWED-DYNAMIC: constant statements; each reads one connection's or one connector's rows.
async function rows<Row>(
	scope: SystemScope,
	sql: string,
	params: Array<string | number>,
): Promise<Row[]> {
	requireSystemScope(scope);
	if (isPostgresStorageBackend()) {
		return (await postgresQuery(numbered(sql), params)).rows as Row[];
	}
	return [...iterateDynamicSqlAcknowledged<Row>(sql, params)];
}

/** Date every connection of the connector that is still on an earlier numbering, in one statement. */
export async function stampRecordsRenamed(
	scope: SystemScope,
	connectorId: string,
	generation: number,
	at: string,
): Promise<void> {
	requireSystemScope(scope);
	const sql = `UPDATE connector_instances SET records_renamed_at = ?, record_identity_generation = ?
     WHERE connector_id = ? AND record_identity_generation < ?`;
	const params = [at, generation, connectorId, generation];
	if (isPostgresStorageBackend()) {
		await postgresQuery(numbered(sql), params);
		return;
	}
	execDynamicSqlAcknowledged(sql, params);
}

/** The connectors that have a connection. */
export async function listConnectedConnectorIds(
	scope: SystemScope,
): Promise<string[]> {
	requireSystemScope(scope);
	const found = await rows<{ connector_id: string }>(
		scope,
		"SELECT DISTINCT connector_id FROM connector_instances ORDER BY connector_id",
		[],
	);
	return found.map((row) => row.connector_id);
}

async function renamedWhere(
	scope: SystemScope,
	column: "connector_id" | "connector_instance_id",
	value: string,
): Promise<RenamedConnection[]> {
	requireSystemScope(scope);
	const found = await rows<{
		connector_instance_id: string;
		record_identity_generation: number | string;
		records_renamed_at: string;
	}>(
		scope,
		`SELECT connector_instance_id, record_identity_generation, records_renamed_at FROM connector_instances
      WHERE ${column} = ? AND records_renamed_at IS NOT NULL ORDER BY connector_instance_id`,
		[value],
	);
	return found.map((row) => ({
		connectorInstanceId: row.connector_instance_id,
		generation: Number(row.record_identity_generation),
		renamedAt: row.records_renamed_at,
	}));
}

/** The connector's connections whose records an update has renamed. */
export function listRenamedConnections(
	scope: SystemScope,
	connectorId: string,
): Promise<RenamedConnection[]> {
	return renamedWhere(scope, "connector_id", connectorId);
}

export async function getRenamedConnection(
	scope: SystemScope,
	connectorInstanceId: string,
): Promise<RenamedConnection | null> {
	return (
		(
			await renamedWhere(scope, "connector_instance_id", connectorInstanceId)
		)[0] ?? null
	);
}

export async function hasEarlierRecord(
	scope: SystemScope,
	{ connectorInstanceId, renamedAt }: RenamedConnection,
): Promise<boolean> {
	requireSystemScope(scope);
	const found = await rows(
		scope,
		`SELECT 1 AS found FROM records WHERE connector_instance_id = ? AND ${EARLIER_RECORD_SQL} LIMIT 1`,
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
