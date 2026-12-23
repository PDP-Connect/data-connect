// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Removes one owner-deleted record's content from every table that copies it, on SQLite and PostgreSQL, inside the
 * delete's own transaction. `../record-erasure.ts` says what is kept. The full-text index is not here: the delete marks
 * its scope dirty and index maintenance removes the record, so a failed step is repaired later. Stored vectors are
 * removed here, because index maintenance does nothing for them when no meaning-index backend is configured.
 */

import type { PoolClient } from "pg";
import {
	exec,
	execDynamicSqlAcknowledged,
	iterateDynamicSqlAcknowledged,
	referenceQueries,
} from "../../lib/db.ts";
import { getDb } from "../db.ts";
import { postgresSemanticIndexDeleteWithClient } from "../postgres-search.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../postgres-storage.ts";
import {
	cursorHoldsRecord,
	dateFieldsToKeep,
	isRefusedCopyOf,
	keepFields,
	OWNER_HELD_ROW_SQL,
	ownerDeleteHoldsKey,
	type SavedPageCursor,
	snapshotHoldsRecord,
} from "../record-erasure.ts";
import { deleteSqliteRecordBlobBindingsAndOrphans } from "./blob-reclamation-store.ts";

export interface ErasureScope {
	readonly connectorInstanceId: string;
	readonly consentTimeField: unknown;
	/** The version of the delete entry this same transaction appended; a repair of an earlier delete appends none. */
	readonly deleteVersion?: number;
	readonly primaryKey: readonly string[];
	readonly recordKey: string;
	readonly stream: string;
}

/** What erasing took away, for the retained-size figures. */
export interface ErasedSize {
	readonly blobBytes: number;
	readonly blobCount: number;
	/** Change in the record's history bytes, against what it held before the delete appended its entry. */
	readonly historyBytesDelta: number;
	readonly rejectionBytes: number;
	readonly rejectionCount: number;
}

interface GrantRow {
	expires_at: string | null;
	grant_json: string;
}

interface VersionRow {
	record_json: string | null;
	version: number | string;
}

interface RefusedRow {
	accepted_record_key: string | null;
	owner_subject_id: string;
	payload: unknown;
	payload_bytes: number | string;
	receipt_id: string;
}

const SNAPSHOT_TABLES = [
	"lexical_search_snapshots",
	"semantic_search_snapshots",
] as const;
const PAGE_CURSORS = `SELECT token_digest, internal_cursor, connector_instance_ids, stream
  FROM rs_opaque_cursors WHERE kind = 'page'`;
// The record owner's own grants: another person's say nothing about who may read this record.
const LIVE_GRANTS = `SELECT grant_json, expires_at FROM grants
  WHERE status = 'active'
    AND subject_id IN (SELECT owner_subject_id FROM connector_instances WHERE connector_instance_id = ?)`;

function refusedCopies(
	rows: readonly RefusedRow[],
	scope: ErasureScope,
): RefusedRow[] {
	return rows.filter(
		(row) =>
			row.accepted_record_key === scope.recordKey ||
			isRefusedCopyOf(row.payload, scope.recordKey, scope.primaryKey),
	);
}

function bytesOf(rows: readonly RefusedRow[]): number {
	return rows.reduce((total, row) => total + Number(row.payload_bytes), 0);
}

/** A record's vectors are filed under `[stream, field]` scope keys; the range covers every field of the stream. */
function eraseSqliteRecordVectors({
	connectorInstanceId,
	recordKey,
	stream,
}: ErasureScope): void {
	const prefix = `${JSON.stringify([stream]).slice(0, -1)},`;
	const params = [
		connectorInstanceId,
		prefix,
		`${prefix.slice(0, -1)}-`,
		recordKey,
	];
	const here =
		"connector_instance_id = ? AND scope_key COLLATE BINARY >= ? AND scope_key COLLATE BINARY < ? AND record_key = ?";
	// REVIEWED-DYNAMIC: one record's own vectors; the vec0 table exists only once a sqlite-vec backend has run.
	const vectorTable = [
		...iterateDynamicSqlAcknowledged(
			"SELECT 1 FROM sqlite_master WHERE name = 'semantic_search_vec'",
		),
	];
	if (getDb().vectorIndexKind === "sqlite-vec" && vectorTable.length > 0) {
		for (const { rowid } of [
			...iterateDynamicSqlAcknowledged<{ rowid: number }>(
				`SELECT rowid FROM semantic_search_rowid WHERE ${here}`,
				params,
			),
		]) {
			execDynamicSqlAcknowledged(
				"DELETE FROM semantic_search_vec WHERE rowid = ?",
				[rowid],
			);
		}
	}
	for (const table of ["semantic_search_rowid", "semantic_search_blob"]) {
		execDynamicSqlAcknowledged(`DELETE FROM ${table} WHERE ${here}`, params);
	}
}

/** `primaryKeyText` is the stored sort text a page cursor may hold in place of the key. */
export function eraseSqliteRecordContent(
	scope: ErasureScope,
	primaryKeyText: string | null = null,
): ErasedSize {
	const { connectorInstanceId, recordKey, stream } = scope;
	const record = [connectorInstanceId, stream, recordKey];
	// REVIEWED-DYNAMIC: constant statements over one record's own rows, and over short-lived cursor and search tables.
	const read = <Row>(sql: string, params: string[] = []): Row[] => [
		...iterateDynamicSqlAcknowledged<Row>(sql, params),
	];
	const kept = dateFieldsToKeep(
		read(LIVE_GRANTS, [connectorInstanceId]),
		scope,
		scope.consentTimeField,
	);
	const mark = JSON.stringify(kept);
	const historyBytes = (skipVersion: number) =>
		Number(
			read<{ bytes: number }>(
				`SELECT COALESCE(SUM(LENGTH(CAST(COALESCE(record_json, '') AS BLOB))), 0) AS bytes
           FROM record_changes WHERE connector_instance_id = ? AND stream = ? AND record_key = ? AND version <> ${skipVersion}`,
				record,
			)[0]?.bytes ?? 0,
		);

	const before = historyBytes(Number(scope.deleteVersion ?? -1));
	for (const row of read<VersionRow>(
		"SELECT version, record_json FROM record_changes WHERE connector_instance_id = ? AND stream = ? AND record_key = ?",
		record,
	)) {
		execDynamicSqlAcknowledged(
			`UPDATE record_changes SET record_json = ?, owner_erased_kept_fields = ?
        WHERE connector_instance_id = ? AND stream = ? AND version = ?`,
			[
				row.record_json === null ? null : keepFields(row.record_json, kept),
				mark,
				connectorInstanceId,
				stream,
				row.version,
			],
		);
	}
	for (const row of read<{ record_json: string }>(
		"SELECT record_json FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = ?",
		record,
	)) {
		execDynamicSqlAcknowledged(
			`UPDATE records SET record_json = ?, semantic_time = '', owner_erased_kept_fields = ?
        WHERE connector_instance_id = ? AND stream = ? AND record_key = ?`,
			[keepFields(row.record_json, kept), mark, ...record],
		);
	}

	const refused = refusedCopies(
		read<RefusedRow>(
			`SELECT receipt_id, owner_subject_id, accepted_record_key, payload, payload_bytes
         FROM record_rejections WHERE connector_instance_id = ? AND stream = ?`,
			[connectorInstanceId, stream],
		),
		scope,
	);
	for (const row of refused) {
		execDynamicSqlAcknowledged(
			"DELETE FROM record_rejections WHERE receipt_id = ?",
			[row.receipt_id],
		);
		exec(referenceQueries.recordRejectionsReleaseQuota, [
			Number(row.payload_bytes),
			1,
			new Date().toISOString(),
			row.owner_subject_id,
		]);
	}

	eraseSqliteRecordVectors(scope);

	const files = deleteSqliteRecordBlobBindingsAndOrphans(
		connectorInstanceId,
		stream,
		recordKey,
	);

	const identities = new Set([recordKey, primaryKeyText ?? recordKey]);
	for (const row of read<SavedPageCursor & { token_digest: string }>(
		PAGE_CURSORS,
	)) {
		if (cursorHoldsRecord(row, identities, scope)) {
			execDynamicSqlAcknowledged(
				"DELETE FROM rs_opaque_cursors WHERE token_digest = ?",
				[row.token_digest],
			);
		}
	}
	for (const table of SNAPSHOT_TABLES) {
		for (const row of read<{ results_json: string; snapshot_id: string }>(
			`SELECT snapshot_id, results_json FROM ${table}`,
		)) {
			if (snapshotHoldsRecord(row.results_json, scope)) {
				execDynamicSqlAcknowledged(
					`DELETE FROM ${table} WHERE snapshot_id = ?`,
					[row.snapshot_id],
				);
			}
		}
	}

	return {
		blobBytes: files.bytes,
		blobCount: files.count,
		historyBytesDelta: historyBytes(-1) - before,
		rejectionBytes: bytesOf(refused),
		rejectionCount: refused.length,
	};
}

/**
 * `reclaimFiles` deletes each of the files that nothing binds any more and takes it off its holder's stored-by figure;
 * the shared reclaim lives with the other delete paths.
 */
export async function erasePostgresRecordContent(
	client: PoolClient,
	scope: ErasureScope,
	reclaimFiles: (blobIds: string[]) => Promise<void>,
	primaryKeyText: string | null = null,
): Promise<ErasedSize> {
	const { connectorInstanceId, recordKey, stream } = scope;
	const record = [connectorInstanceId, stream, recordKey];
	const read = async <Row>(
		sql: string,
		params: unknown[] = [],
	): Promise<Row[]> => (await client.query(sql, params)).rows as Row[];
	const grants = await read<GrantRow>(LIVE_GRANTS.replace("?", "$1"), [
		connectorInstanceId,
	]);
	const kept = dateFieldsToKeep(grants, scope, scope.consentTimeField);
	const mark = JSON.stringify(kept);
	const here = "connector_instance_id = $1 AND stream = $2 AND record_key = $3";
	const historyBytes = async (skipVersion: number) =>
		Number(
			(
				await read<{ bytes: string }>(
					`SELECT COALESCE(SUM(octet_length(COALESCE(record_json::text, ''))), 0) AS bytes
             FROM record_changes WHERE ${here} AND version <> $4`,
					[...record, skipVersion],
				)
			)[0]?.bytes ?? 0,
		);

	const before = await historyBytes(Number(scope.deleteVersion ?? -1));
	const versions = await read<VersionRow>(
		`SELECT version, record_json::text AS record_json FROM record_changes WHERE ${here}`,
		record,
	);
	await client.query(
		`UPDATE record_changes AS c SET record_json = v.record_json::jsonb, owner_erased_kept_fields = $3
       FROM unnest($4::bigint[], $5::text[]) AS v(version, record_json)
      WHERE c.connector_instance_id = $1 AND c.stream = $2 AND c.version = v.version`,
		[
			connectorInstanceId,
			stream,
			mark,
			versions.map((row) => row.version),
			versions.map((row) =>
				row.record_json === null ? null : keepFields(row.record_json, kept),
			),
		],
	);
	for (const row of await read<{ record_json: string }>(
		`SELECT record_json::text AS record_json FROM records WHERE ${here}`,
		record,
	)) {
		await client.query(
			`UPDATE records
          SET record_json = $4::jsonb, cursor_value = NULL, primary_key_text = record_key, semantic_time = '',
              owner_erased_kept_fields = $5
        WHERE ${here}`,
			[...record, keepFields(row.record_json, kept), mark],
		);
	}

	const refused = refusedCopies(
		await read<RefusedRow>(
			`SELECT receipt_id, owner_subject_id, accepted_record_key, payload, payload_bytes
         FROM record_rejections WHERE connector_instance_id = $1 AND stream = $2 FOR UPDATE`,
			[connectorInstanceId, stream],
		),
		scope,
	);
	for (const row of refused) {
		await client.query("DELETE FROM record_rejections WHERE receipt_id = $1", [
			row.receipt_id,
		]);
		await client.query(
			`UPDATE record_rejection_quota
          SET pending_payload_bytes = pending_payload_bytes - $1, pending_receipt_count = pending_receipt_count - 1,
              updated_at = $2
        WHERE owner_subject_id = $3`,
			[
				Number(row.payload_bytes),
				new Date().toISOString(),
				row.owner_subject_id,
			],
		);
	}

	await postgresSemanticIndexDeleteWithClient(client, scope);

	const [files] = await read<{ bytes: string; count: string }>(
		`SELECT COUNT(*) AS count, COALESCE(SUM(b.size_bytes), 0) AS bytes
       FROM blob_bindings AS bb JOIN blobs AS b ON b.blob_id = bb.blob_id
      WHERE bb.connector_instance_id = $1 AND bb.stream = $2 AND bb.record_key = $3`,
		record,
	);
	const candidates = await read<{ blob_id: string }>(
		`SELECT blob_id FROM blob_bindings WHERE ${here} UNION SELECT blob_id FROM blobs WHERE ${here}`,
		record,
	);
	await client.query(`DELETE FROM blob_bindings WHERE ${here}`, record);
	await reclaimFiles(candidates.map((row) => row.blob_id));

	const identities = new Set([recordKey, primaryKeyText ?? recordKey]);
	for (const row of await read<SavedPageCursor & { token_digest: string }>(
		PAGE_CURSORS,
	)) {
		if (cursorHoldsRecord(row, identities, scope)) {
			await client.query(
				"DELETE FROM rs_opaque_cursors WHERE token_digest = $1",
				[row.token_digest],
			);
		}
	}
	for (const table of SNAPSHOT_TABLES) {
		for (const row of await read<{ results_json: string; snapshot_id: string }>(
			`SELECT snapshot_id, results_json::text AS results_json FROM ${table}`,
		)) {
			if (snapshotHoldsRecord(row.results_json, scope)) {
				await client.query(`DELETE FROM ${table} WHERE snapshot_id = $1`, [
					row.snapshot_id,
				]);
			}
		}
	}

	return {
		blobBytes: Number(files?.bytes ?? 0),
		blobCount: Number(files?.count ?? 0),
		historyBytesDelta: (await historyBytes(-1)) - before,
		rejectionBytes: bytesOf(refused),
		rejectionCount: refused.length,
	};
}

/**
 * Whether the owner deleted this key, so that nothing about it may be stored again. For the PostgreSQL writers that do
 * not read the record row anyway; `ownerDeleteHoldsKey` decides.
 */
export async function postgresOwnerDeleteHolds(
	client: PoolClient,
	connectorInstanceId: string,
	stream: string,
	recordKey: string,
): Promise<boolean> {
	const held = await client.query<{
		deleted: boolean;
		owner_erased_kept_fields: string | null;
	}>(
		`SELECT deleted, owner_erased_kept_fields FROM records
      WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3
      FOR UPDATE`,
		[connectorInstanceId, stream, recordKey],
	);
	return ownerDeleteHoldsKey(held.rows[0]);
}

/** How many records of one connection stay deleted because the owner deleted them. */
export async function countOwnerDeletedRecords(
	connectorInstanceId: string,
): Promise<number> {
	const sql = `SELECT COUNT(*) AS count FROM records WHERE connector_instance_id = ? AND ${OWNER_HELD_ROW_SQL}`;
	if (isPostgresStorageBackend()) {
		const { rows } = await postgresQuery<{ count: string }>(
			sql.replace("?", "$1"),
			[connectorInstanceId],
		);
		return Number(rows[0]?.count ?? 0);
	}
	const [row] = [
		...iterateDynamicSqlAcknowledged<{ count: number }>(sql, [
			connectorInstanceId,
		]),
	];
	return Number(row?.count ?? 0);
}
