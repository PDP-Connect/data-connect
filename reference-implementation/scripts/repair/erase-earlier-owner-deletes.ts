#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * erase-earlier-owner-deletes
 *
 * An owner's delete of one record erases its content. Deletes made before that only marked the record deleted, so
 * their content is still stored. This command erases what those earlier owner deletes left.
 *
 * Without `--apply` it only reads and prints counts. Nothing else calls it: not start-up, not a timer, not a
 * migration.
 *
 * Which deletes are the owner's
 * -----------------------------
 * The record row does not say who deleted it, and a source's delete must keep its content. The evidence is the pair
 * of events the owner's delete request writes (`mutation.requested`, `mutation.completed`, operation
 * `delete_record`): they name the source, stream, record and time, not the connection. A deleted row is certain only
 * when its deletion time lies inside such a request and no other row does. Everything else is counted as not certain
 * and left as it is; most of it is deletes that came from a source.
 *
 * Opening the database brings its schema up to date, as starting the server does. After erasing, a SQLite database
 * also has its full-text index rewritten, because entries removed before this release stay in it until then.
 *
 * Usage (from reference-implementation/):
 *   node --import tsx scripts/repair/erase-earlier-owner-deletes.ts --db=<pdpp.sqlite> [--apply]
 *   PDPP_DATABASE_URL=<postgres url> node --import tsx scripts/repair/erase-earlier-owner-deletes.ts [--apply]
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { writeTransaction } from "../../lib/db.ts";
import { canonicalConnectorKey } from "../../server/connector-key.ts";
import { closeDb, getDb, initDb } from "../../server/db.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
	isPostgresStorageBackend,
	postgresQuery,
	withPostgresTransaction,
} from "../../server/postgres-storage.ts";
import { admitOwnerOperationDatabase } from "../../server/postgres-test-database-guard.ts";
import { isRefusedCopyOf } from "../../server/record-erasure.ts";
import { normalizePrimaryKey } from "../../server/record-expand-helpers.ts";
import {
	reclaimUnboundBlobsPostgres,
	takeEraseTurnPostgres,
} from "../../server/records.ts";
import {
	applyRetainedSizeDeltaWithin,
	applyRetainedSizeRecordDelta,
} from "../../server/retained-size-read-model.ts";
import {
	type ErasedSize,
	type ErasureScope,
	erasePostgresRecordContent,
	eraseSqliteRecordContent,
} from "../../server/stores/record-erasure-store.ts";
import {
	markSearchIndexDirtyPostgres,
	markSearchIndexDirtySqlite,
} from "../../server/stores/search-index-dirty-store.ts";
import { BACKUP_TABLE_PREFIX as COMPACTION_BACKUP_PREFIX } from "../compact-record-history.ts";
import { BACKUP_TABLE_PREFIX as GMAIL_RESTORE_BACKUP_PREFIX } from "./gmail-delta-blanked-envelope-restore.ts";
import { BACKUP_TABLE_PREFIX as PROJECTION_REPAIR_BACKUP_PREFIX } from "./record-current-projection-repair.ts";

export interface EarlierDelete {
	readonly connectorId: string;
	readonly connectorInstanceId: string;
	readonly deletedAt: string;
	readonly primaryKeyText: string | null;
	readonly recordKey: string;
	readonly stream: string;
}

export interface Counts {
	/** Bytes of stored record content, earlier versions, files and refused copies. */
	bytes: number;
	files: number;
	records: number;
	versions: number;
}

/**
 * The tables other repair scripts copy records into before they change them. Their other backup tables hold sync state,
 * source settings or run events, not records.
 */
const RECORD_BACKUP_PREFIXES = [
	COMPACTION_BACKUP_PREFIX,
	GMAIL_RESTORE_BACKUP_PREFIX,
	PROJECTION_REPAIR_BACKUP_PREFIX,
];

export interface Report {
	/** Backup tables that exist and still hold earlier copies of records. */
	readonly backupTables: readonly string[];
	readonly certain: Counts;
	readonly erased: number;
	readonly notCertain: Counts;
	/** SQLite keeps what was freed before this version in unused parts of its file until it is rebuilt. */
	readonly vacuumNeeded: boolean;
}

async function query<Row>(sql: string, params: unknown[] = []): Promise<Row[]> {
	if (isPostgresStorageBackend()) {
		let index = 0;
		return (
			await postgresQuery(
				sql.replace(/\?/gu, () => `$${++index}`),
				params,
			)
		).rows as Row[];
	}
	return getDb()
		.prepare(sql)
		.all(...(params as never[])) as Row[];
}

interface DeletedRow {
	connector_id: string;
	connector_instance_id: string;
	deleted_at: string | null;
	primary_key_text?: string | null;
	record_key: string;
	stream: string;
}

interface EventRow {
	data_json: unknown;
	event_type: string;
	occurred_at: string;
	stream_id: string | null;
	trace_id: string;
}

interface OwnerRequest {
	readonly connectorKey: string;
	readonly from: number;
	readonly recordKey: string;
	readonly stream: string;
	readonly to: number;
}

/** The owner's delete requests that completed and removed a record. */
async function ownerDeleteRequests(): Promise<OwnerRequest[]> {
	const events = await query<EventRow>(
		`SELECT event_type, occurred_at, trace_id, stream_id, data_json FROM spine_events
      WHERE object_type = 'mutation_request' AND event_type IN ('mutation.requested', 'mutation.completed')
      ORDER BY occurred_at`,
	);
	const started = new Map<string, number>();
	const requests: OwnerRequest[] = [];
	for (const event of events) {
		const data =
			typeof event.data_json === "string"
				? JSON.parse(event.data_json)
				: (event.data_json as never);
		if (
			data?.operation !== "delete_record" ||
			!event.stream_id ||
			!data.requested_record_id
		) {
			continue;
		}
		const request = `${event.trace_id}\u0000${event.stream_id}\u0000${data.requested_record_id}`;
		if (event.event_type === "mutation.requested") {
			started.set(request, Date.parse(event.occurred_at));
			continue;
		}
		const from = started.get(request);
		if (
			from !== undefined &&
			data.deleted_record_count > 0 &&
			data.source?.id
		) {
			requests.push({
				connectorKey: canonicalConnectorKey(data.source.id) ?? data.source.id,
				from,
				recordKey: data.requested_record_id,
				stream: event.stream_id,
				to: Date.parse(event.occurred_at),
			});
		}
	}
	return requests;
}

/** Records that are deleted and still hold their content, split by whether the owner's delete can be shown. */
export async function findEarlierDeletes(): Promise<{
	certain: EarlierDelete[];
	notCertain: EarlierDelete[];
}> {
	const requests = await ownerDeleteRequests();
	const rows = await query<DeletedRow>(
		`SELECT connector_id, connector_instance_id, stream, record_key, deleted_at${
			isPostgresStorageBackend() ? ", primary_key_text" : ""
		}
       FROM records
      WHERE ${isPostgresStorageBackend() ? "deleted" : "deleted = 1"} AND erased_kept_fields IS NULL
      ORDER BY connector_instance_id, stream, record_key`,
	);
	const deletes = rows.map(
		(row): EarlierDelete => ({
			connectorId: row.connector_id,
			connectorInstanceId: row.connector_instance_id,
			deletedAt: row.deleted_at ?? "",
			primaryKeyText: row.primary_key_text ?? null,
			recordKey: row.record_key,
			stream: row.stream,
		}),
	);
	const certain = new Set<EarlierDelete>();
	for (const request of requests) {
		const matches = deletes.filter((row) => {
			const at = Date.parse(row.deletedAt);
			return (
				row.recordKey === request.recordKey &&
				row.stream === request.stream &&
				(canonicalConnectorKey(row.connectorId) ?? row.connectorId) ===
					request.connectorKey &&
				at >= request.from &&
				at <= request.to
			);
		});
		const [only, ...more] = matches;
		if (only && more.length === 0) {
			certain.add(only);
		}
	}
	return {
		certain: [...certain],
		notCertain: deletes.filter((row) => !certain.has(row)),
	};
}

async function declaredStream(connectorId: string, stream: string) {
	const [row] = await query<{ manifest: unknown }>(
		"SELECT manifest FROM connectors WHERE connector_id = ?",
		[connectorId],
	);
	const manifest =
		typeof row?.manifest === "string"
			? JSON.parse(row.manifest)
			: (row?.manifest as never);
	return (
		manifest as
			| {
					streams?: Array<{
						name?: string;
						consent_time_field?: unknown;
						primary_key?: unknown;
					}>;
			  }
			| undefined
	)?.streams?.find((candidate) => candidate.name === stream);
}

async function scopeOf(target: EarlierDelete): Promise<ErasureScope> {
	const declared = await declaredStream(target.connectorId, target.stream);
	return {
		connectorInstanceId: target.connectorInstanceId,
		consentTimeField: declared?.consent_time_field,
		primaryKey: normalizePrimaryKey(declared?.primary_key),
		recordKey: target.recordKey,
		stream: target.stream,
	};
}

function storedBytes(column: string): string {
	return isPostgresStorageBackend()
		? `COALESCE(SUM(octet_length(${column}::text)), 0)`
		: `COALESCE(SUM(LENGTH(CAST(${column} AS BLOB))), 0)`;
}

/** What erasing these would remove. Reads only. */
async function measure(targets: readonly EarlierDelete[]): Promise<Counts> {
	const counts: Counts = {
		bytes: 0,
		files: 0,
		records: targets.length,
		versions: 0,
	};
	const identity = (
		connectorInstanceId: string,
		stream: string,
		recordKey: string,
	) => JSON.stringify([connectorInstanceId, stream, recordKey]);
	const measured = new Set(
		targets.map((row) =>
			identity(row.connectorInstanceId, row.stream, row.recordKey),
		),
	);
	const files = new Set<string>();
	const refused = new Set<string>();
	for (const target of targets) {
		const record = [
			target.connectorInstanceId,
			target.stream,
			target.recordKey,
		];
		const here = "connector_instance_id = ? AND stream = ? AND record_key = ?";
		const [row] = await query<{ bytes: number | string }>(
			`SELECT ${storedBytes("record_json")} AS bytes FROM records WHERE ${here}`,
			record,
		);
		const [history] = await query<{
			bytes: number | string;
			versions: number | string;
		}>(
			`SELECT ${storedBytes("record_json")} AS bytes, COUNT(*) AS versions FROM record_changes WHERE ${here}`,
			record,
		);
		counts.bytes += Number(row?.bytes ?? 0) + Number(history?.bytes ?? 0);
		counts.versions += Number(history?.versions ?? 0);
		for (const bound of await query<{ blob_id: string }>(
			`SELECT blob_id FROM blob_bindings WHERE ${here}`,
			record,
		)) {
			files.add(bound.blob_id);
		}
		const { primaryKey } = await scopeOf(target);
		const copies = await query<{
			accepted_record_key: string | null;
			payload: unknown;
			payload_bytes: number | string;
			receipt_id: string;
		}>(
			"SELECT receipt_id, accepted_record_key, payload, payload_bytes FROM record_rejections WHERE connector_instance_id = ? AND stream = ?",
			[target.connectorInstanceId, target.stream],
		);
		for (const copy of copies) {
			const matches =
				copy.accepted_record_key === target.recordKey ||
				isRefusedCopyOf(copy.payload, target.recordKey, primaryKey);
			if (matches && !refused.has(copy.receipt_id)) {
				refused.add(copy.receipt_id);
				counts.bytes += Number(copy.payload_bytes);
			}
		}
	}
	// A file another record still uses stays.
	for (const blobId of files) {
		const bindings = await query<{
			connector_instance_id: string;
			record_key: string;
			stream: string;
		}>(
			"SELECT connector_instance_id, stream, record_key FROM blob_bindings WHERE blob_id = ?",
			[blobId],
		);
		if (
			bindings.every((bound) =>
				measured.has(
					identity(bound.connector_instance_id, bound.stream, bound.record_key),
				),
			)
		) {
			const [blob] = await query<{ size_bytes: number | string }>(
				"SELECT size_bytes FROM blobs WHERE blob_id = ?",
				[blobId],
			);
			counts.files += 1;
			counts.bytes += Number(blob?.size_bytes ?? 0);
		}
	}
	return counts;
}

function sizeDelta(target: EarlierDelete, erased: ErasedSize) {
	return {
		blobBytesDelta: -erased.blobBytes,
		blobCountDelta: -erased.blobCount,
		connectorId: target.connectorId,
		connectorInstanceId: target.connectorInstanceId,
		currentRecordJsonBytesDelta: 0,
		recordCountDelta: 0,
		recordHistoryCountDelta: 0,
		recordHistoryJsonBytesDelta: erased.historyBytesDelta,
		recordRejectionCountDelta: -erased.rejectionCount,
		recordRejectionPayloadBytesDelta: -erased.rejectionBytes,
		stream: target.stream,
	};
}

// The row is read again under the write lock: a sync or another run may have changed it since it was listed.
const UNCHANGED = `SELECT 1 FROM records
  WHERE connector_instance_id = ? AND stream = ? AND record_key = ? AND deleted_at = ? AND erased_kept_fields IS NULL`;

async function erase(target: EarlierDelete): Promise<boolean> {
	const scope = await scopeOf(target);
	const listed = [
		target.connectorInstanceId,
		target.stream,
		target.recordKey,
		target.deletedAt,
	];
	const indexScope = {
		connectorId: target.connectorId,
		connectorInstanceId: target.connectorInstanceId,
		stream: target.stream,
	};
	if (isPostgresStorageBackend()) {
		return await withPostgresTransaction(
			async (client) => {
				await takeEraseTurnPostgres(client, target);
				let index = 0;
				const current = await client.query(
					`${UNCHANGED.replace(/\?/gu, () => `$${++index}`)} AND deleted FOR UPDATE`,
					listed,
				);
				if (current.rows.length === 0) {
					return false;
				}
				const erased = await erasePostgresRecordContent(
					client,
					scope,
					(blobIds) => reclaimUnboundBlobsPostgres(client, blobIds),
					target.primaryKeyText,
				);
				await applyRetainedSizeDeltaWithin(client, sizeDelta(target, erased));
				await markSearchIndexDirtyPostgres(
					client,
					indexScope,
					new Date().toISOString(),
				);
				return true;
			},
			{ lockConnectorInstanceId: target.connectorInstanceId },
		);
	}
	return writeTransaction(() => {
		if (
			getDb()
				.prepare(`${UNCHANGED} AND deleted = 1`)
				.all(...listed).length === 0
		) {
			return false;
		}
		const erased = eraseSqliteRecordContent(scope);
		applyRetainedSizeRecordDelta(sizeDelta(target, erased));
		markSearchIndexDirtySqlite(indexScope, new Date().toISOString());
		return true;
	});
}

async function recordBackupTables(): Promise<string[]> {
	const tables = await query<{ name: string }>(
		isPostgresStorageBackend()
			? "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ANY(current_schemas(false))"
			: "SELECT name FROM sqlite_master WHERE type = 'table'",
	);
	return tables
		.map((table) => table.name)
		.filter((name) =>
			RECORD_BACKUP_PREFIXES.some((prefix) => name.startsWith(`${prefix}_`)),
		)
		.sort();
}

/** Count what earlier owner deletes left, and with `apply` erase the certain ones. Storage must be open. */
export async function eraseEarlierOwnerDeletes({
	apply,
}: {
	apply: boolean;
}): Promise<Report> {
	const found = await findEarlierDeletes();
	const certain = await measure(found.certain);
	const notCertain = await measure(found.notCertain);
	let erased = 0;
	if (apply) {
		for (const target of found.certain) {
			if (await erase(target)) {
				erased += 1;
			}
		}
		if (!isPostgresStorageBackend()) {
			getDb().exec(
				"INSERT INTO lexical_search_index(lexical_search_index) VALUES('optimize')",
			);
		}
	}
	return {
		backupTables: await recordBackupTables(),
		certain,
		erased,
		notCertain,
		vacuumNeeded: apply && !isPostgresStorageBackend(),
	};
}

export function formatReport(report: Report, apply: boolean): string {
	const line = (label: string, { bytes, files, records, versions }: Counts) =>
		`${label}: records=${records} versions=${versions} files=${files} bytes=${bytes}`;
	return [
		line("certain (the owner's delete)", report.certain),
		line("not certain (left as it is)", report.notCertain),
		apply
			? `erased: ${report.erased} record(s)`
			: "nothing was changed; re-run with --apply to erase the certain ones",
		...(report.vacuumNeeded
			? [
					"content freed by earlier deletes stays in unused parts of the database file until VACUUM is run",
				]
			: []),
		...(report.backupTables.length > 0
			? [
					`these backup tables still hold earlier copies of records, and are not changed: ${report.backupTables.join(", ")}`,
				]
			: []),
	].join("\n");
}

async function main(argv: readonly string[]): Promise<void> {
	const unknown = argv.filter(
		(arg) => !(arg === "--apply" || arg.startsWith("--db=")),
	);
	const apply = argv.includes("--apply");
	const dbPath = argv
		.find((arg) => arg.startsWith("--db="))
		?.slice("--db=".length);
	const databaseUrl = process.env.PDPP_DATABASE_URL;
	if (
		unknown.length > 0 ||
		!(dbPath || databaseUrl) ||
		(dbPath && databaseUrl)
	) {
		throw new Error(
			"usage: erase-earlier-owner-deletes [--apply], with --db=<pdpp.sqlite> or PDPP_DATABASE_URL (not both)",
		);
	}
	if (databaseUrl) {
		initDb(":memory:");
		await admitOwnerOperationDatabase(
			"erase-earlier-owner-deletes",
			databaseUrl,
		);
		await initPostgresStorage({
			backend: "postgres",
			databaseUrl,
		} as Parameters<typeof initPostgresStorage>[0]);
	} else {
		const path = resolve(dbPath ?? "");
		if (!existsSync(path)) {
			throw new Error(`no database at ${path}`);
		}
		initDb(path);
	}
	try {
		console.log(formatReport(await eraseEarlierOwnerDeletes({ apply }), apply));
	} finally {
		if (databaseUrl) {
			await closePostgresStorage();
		}
		closeDb();
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
