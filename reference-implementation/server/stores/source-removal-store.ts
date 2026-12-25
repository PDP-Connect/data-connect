// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the sources of this install removed in the last 30 days (`source_removals`) and when the owner last answered
 * "That's right" for a list (`removal_answers`). A row names a record and never holds its content.
 *
 * A row counts only while its record is still removed and not erased by the owner, so nothing that saves a record has to
 * clear it. Every erase deletes the rows in its own transaction. Every statement is the same on SQLite and PostgreSQL.
 */

import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import {
	type PersonScope,
	requirePersonScope,
	requireSystemScope,
	type SystemScope,
	systemScope,
} from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";

/** Removal and erase act for whichever connection holds the record, not for a signed-in person. */
export const REMOVAL_WRITES = systemScope("note and forget what sources removed");

type Params = Array<string | number>;

/** The open PostgreSQL transaction of the removal or the erase. */
interface TransactionClient {
	query: (sql: string, params: unknown[]) => Promise<unknown>;
}

interface Statement {
	readonly params: Params;
	readonly sql: string;
}

/** One record, one list or one whole connection. */
export interface RemovalTarget {
	readonly connectorInstanceId: string;
	readonly recordKey?: string;
	readonly stream?: string;
}

const numbered = (sql: string): string => {
	let index = 0;
	return sql.replace(/\?/gu, () => `$${++index}`);
};

function noteStatement(
	scope: SystemScope,
	{ connectorInstanceId, recordKey, stream }: Required<RemovalTarget>,
	removedAt: string,
): Statement {
	requireSystemScope(scope);
	return {
		params: [connectorInstanceId, stream, recordKey, removedAt],
		sql: `INSERT INTO source_removals (connector_instance_id, stream, record_key, removed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (connector_instance_id, stream, record_key) DO UPDATE SET removed_at = excluded.removed_at`,
	};
}

/** The last answers go only with the whole connection. */
function forgetStatements(
	scope: SystemScope,
	{ connectorInstanceId, recordKey, stream }: RemovalTarget,
): Statement[] {
	requireSystemScope(scope);
	const sql = "DELETE FROM source_removals WHERE connector_instance_id = ?";
	if (stream === undefined) {
		return [
			{ params: [connectorInstanceId], sql },
			{ params: [connectorInstanceId], sql: "DELETE FROM removal_answers WHERE connector_instance_id = ?" },
		];
	}
	return recordKey === undefined
		? [{ params: [connectorInstanceId, stream], sql: `${sql} AND stream = ?` }]
		: [{ params: [connectorInstanceId, stream, recordKey], sql: `${sql} AND stream = ? AND record_key = ?` }];
}

/** Call inside the transaction that removes the record. */
export function noteSourceRemovalSqlite(
	scope: SystemScope,
	target: Required<RemovalTarget>,
	removedAt: string,
): void {
	const { params, sql } = noteStatement(scope, target, removedAt);
	// REVIEWED-DYNAMIC: one constant upsert of one record's row.
	execDynamicSqlAcknowledged(sql, params);
}

/** Call inside the transaction that removes the record. */
export async function noteSourceRemovalPostgres(
	scope: SystemScope,
	client: TransactionClient,
	target: Required<RemovalTarget>,
	removedAt: string,
): Promise<void> {
	const { params, sql } = noteStatement(scope, target, removedAt);
	await client.query(numbered(sql), params);
}

/** Call inside the transaction that erases the records. */
export function forgetSourceRemovalsSqlite(scope: SystemScope, target: RemovalTarget): void {
	for (const { params, sql } of forgetStatements(scope, target)) {
		// REVIEWED-DYNAMIC: constant deletes of one record's, one list's or one connection's rows.
		execDynamicSqlAcknowledged(sql, params);
	}
}

/** Call inside the transaction that erases the records. */
export async function forgetSourceRemovalsPostgres(
	scope: SystemScope,
	client: TransactionClient,
	target: RemovalTarget,
): Promise<void> {
	for (const { params, sql } of forgetStatements(scope, target)) {
		// biome-ignore lint/performance/noAwaitInLoops: one transaction client runs one statement at a time.
		await client.query(numbered(sql), params);
	}
}

/** The maintenance sweep's part. It is not done at a removal, where it would lock other connections' rows. */
export async function pruneSourceRemovals(scope: SystemScope, before: string): Promise<void> {
	requireSystemScope(scope);
	const sql = "DELETE FROM source_removals WHERE removed_at < ?";
	if (isPostgresStorageBackend()) {
		await postgresQuery(numbered(sql), [before]);
		return;
	}
	// REVIEWED-DYNAMIC: one constant delete over the index on removed_at.
	execDynamicSqlAcknowledged(sql, [before]);
}

async function rows<Row>(sql: string, params: Params): Promise<Row[]> {
	if (isPostgresStorageBackend()) {
		return (await postgresQuery(numbered(sql), params)).rows as Row[];
	}
	// REVIEWED-DYNAMIC: the constant statements below; each reads one connection's rows, or one row of a grouped count.
	return [...iterateDynamicSqlAcknowledged<Row>(sql, params)];
}

/** Records of one list that were removed at the same moment and are still removed. */
export interface RemovalMoment {
	readonly at: string;
	readonly count: number;
}

/** What still counts as removed since `since`, by list, oldest first. */
export async function listRemovalMoments(
	scope: PersonScope,
	connectorInstanceId: string,
	since: string,
): Promise<Map<string, RemovalMoment[]>> {
	const { personId } = requirePersonScope(scope);
	const found = await rows<{ count: number | string; removed_at: string; stream: string }>(
		`SELECT s.stream, s.removed_at, COUNT(*) AS count
       FROM source_removals s
       JOIN records r ON r.connector_instance_id = s.connector_instance_id AND r.stream = s.stream
                     AND r.record_key = s.record_key
       JOIN connector_instances ci ON ci.connector_instance_id = s.connector_instance_id
      WHERE s.connector_instance_id = ? AND s.removed_at >= ? AND ci.owner_subject_id = ?
        AND r.deleted = TRUE AND r.erased_kept_fields IS NULL
      GROUP BY s.stream, s.removed_at
      ORDER BY s.stream, s.removed_at`,
		[connectorInstanceId, since, personId],
	);
	const lists = new Map<string, RemovalMoment[]>();
	for (const row of found) {
		const moments = lists.get(row.stream) ?? [];
		moments.push({ at: row.removed_at, count: Number(row.count) });
		lists.set(row.stream, moments);
	}
	return lists;
}

/** When the owner last said "That's right", by list. */
export async function listRemovalAnswers(
	scope: PersonScope,
	connectorInstanceId: string,
): Promise<Map<string, string>> {
	const { personId } = requirePersonScope(scope);
	const found = await rows<{ answered_at: string; stream: string }>(
		`SELECT a.stream, a.answered_at
       FROM removal_answers a
       JOIN connector_instances ci ON ci.connector_instance_id = a.connector_instance_id
      WHERE a.connector_instance_id = ? AND ci.owner_subject_id = ?`,
		[connectorInstanceId, personId],
	);
	return new Map(found.map((row) => [row.stream, row.answered_at]));
}

/** Never replaces a later answer by an earlier one. */
export async function saveRemovalAnswer(
	scope: PersonScope,
	{ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string },
	answeredAt: string,
): Promise<void> {
	const { personId } = requirePersonScope(scope);
	const sql = `INSERT INTO removal_answers (connector_instance_id, stream, answered_at)
     SELECT ci.connector_instance_id, CAST(? AS TEXT), CAST(? AS TEXT)
       FROM connector_instances ci
      WHERE ci.connector_instance_id = ? AND ci.owner_subject_id = ?
     ON CONFLICT (connector_instance_id, stream) DO UPDATE SET answered_at = excluded.answered_at
       WHERE removal_answers.answered_at < excluded.answered_at`;
	const params = [stream, answeredAt, connectorInstanceId, personId];
	if (isPostgresStorageBackend()) {
		await postgresQuery(numbered(sql), params);
		return;
	}
	// REVIEWED-DYNAMIC: one constant upsert of one list's row.
	execDynamicSqlAcknowledged(sql, params);
}

/**
 * How many records of a list are there now and were first copied before `before`, counting no further than `limit`.
 * A record that was removed and came back is left out, so that it does not hide a new loss. A record from before
 * `first_copied_at` was kept counts as an old one.
 */
export async function countThereBefore(
	scope: PersonScope,
	{ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string },
	before: string,
	limit: number,
): Promise<number> {
	const { personId } = requirePersonScope(scope);
	const [row] = await rows<{ count: number | string }>(
		`SELECT COUNT(*) AS count FROM (
       SELECT r.record_key
         FROM records r
         JOIN connector_instances ci ON ci.connector_instance_id = r.connector_instance_id
        WHERE r.connector_instance_id = ? AND r.stream = ? AND ci.owner_subject_id = ? AND r.deleted = FALSE
          AND (r.first_copied_at IS NULL OR r.first_copied_at < ?)
          AND NOT EXISTS (
            SELECT 1 FROM source_removals s
             WHERE s.connector_instance_id = r.connector_instance_id AND s.stream = r.stream
               AND s.record_key = r.record_key
          )
        LIMIT ?
     ) counted`,
		[connectorInstanceId, stream, personId, before, limit],
	);
	return Number(row?.count ?? 0);
}

/** How many records of a list that are there now were first copied on each UTC day since `since`. */
export async function countNewByDay(
	scope: PersonScope,
	{ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string },
	since: string,
): Promise<Map<string, number>> {
	const { personId } = requirePersonScope(scope);
	const found = await rows<{ count: number | string; day: string }>(
		`SELECT substr(r.first_copied_at, 1, 10) AS day, COUNT(*) AS count
       FROM records r
       JOIN connector_instances ci ON ci.connector_instance_id = r.connector_instance_id
      WHERE r.connector_instance_id = ? AND r.stream = ? AND ci.owner_subject_id = ? AND r.deleted = FALSE
        AND r.first_copied_at >= ?
      GROUP BY substr(r.first_copied_at, 1, 10)`,
		[connectorInstanceId, stream, personId, since],
	);
	return new Map(found.map((row) => [row.day, Number(row.count)]));
}

/** A sync of one connection. `completedAt` is null while it goes on. */
export interface SyncTimes {
	readonly completedAt: string | null;
	readonly startedAt: string;
}

/** The syncs of one connection that began since `since`, the latest first. */
export async function listSyncTimes(
	scope: PersonScope,
	connectorInstanceId: string,
	since: string,
): Promise<SyncTimes[]> {
	const { personId } = requirePersonScope(scope);
	const found = await rows<{ completed_at: string | null; started_at: string }>(
		`SELECT h.started_at, h.completed_at
       FROM run_history h
       JOIN connector_instances ci ON ci.connector_instance_id = h.connector_instance_id
      WHERE h.connector_instance_id = ? AND ci.owner_subject_id = ? AND h.started_at >= ?
      ORDER BY h.started_at DESC`,
		[connectorInstanceId, personId, since],
	);
	return found.map((row) => ({ completedAt: row.completed_at, startedAt: row.started_at }));
}

/** The removals of one list from `from` to `to`, both included, and after `after`. */
export interface RemovalRange {
	readonly after: string;
	readonly connectorInstanceId: string;
	readonly from: string;
	readonly stream: string;
	readonly to: string;
}

/** A removed record as its own row holds it. `emittedAt` is the source's time from before the removal. */
export interface RemovedRecord {
	readonly data: Record<string, unknown>;
	readonly emittedAt: string;
	readonly recordKey: string;
	readonly removedAt: string;
	readonly version: number;
}

/** The next removed records of a range, in order of removal, starting after `last`. */
export async function readRemovedRecords(
	scope: PersonScope,
	range: RemovalRange,
	last: Pick<RemovedRecord, "recordKey" | "removedAt"> | null,
	limit: number,
): Promise<RemovedRecord[]> {
	const { personId } = requirePersonScope(scope);
	const removedAt = last?.removedAt ?? "";
	// A removal overwrites `records.emitted_at` on PostgreSQL. The version before it in the history has the source's time.
	// Where PDPP_CHANGE_HISTORY_LIMIT has already dropped that version, the record comes back with the time of its removal.
	const found = await rows<{
		emitted_at: string;
		previous_emitted_at: string | null;
		record_json: Record<string, unknown> | string;
		record_key: string;
		removed_at: string;
		version: number | string;
	}>(
		`SELECT s.record_key, s.removed_at, r.version, r.record_json, r.emitted_at,
            (SELECT c.emitted_at FROM record_changes c
              WHERE c.connector_instance_id = r.connector_instance_id AND c.stream = r.stream
                AND c.record_key = r.record_key AND c.version < r.version AND c.deleted = FALSE
              ORDER BY c.version DESC LIMIT 1) AS previous_emitted_at
       FROM source_removals s
       JOIN records r ON r.connector_instance_id = s.connector_instance_id AND r.stream = s.stream
                     AND r.record_key = s.record_key
       JOIN connector_instances ci ON ci.connector_instance_id = s.connector_instance_id
      WHERE s.connector_instance_id = ? AND s.stream = ? AND ci.owner_subject_id = ?
        AND s.removed_at >= ? AND s.removed_at <= ? AND s.removed_at > ?
        AND (s.removed_at > ? OR (s.removed_at = ? AND s.record_key > ?))
        AND r.deleted = TRUE AND r.erased_kept_fields IS NULL
      ORDER BY s.removed_at, s.record_key
      LIMIT ?`,
		[
			range.connectorInstanceId,
			range.stream,
			personId,
			range.from,
			range.to,
			range.after,
			removedAt,
			removedAt,
			last?.recordKey ?? "",
			limit,
		],
	);
	return found.map((row) => ({
		data: typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json,
		emittedAt: (isPostgresStorageBackend() ? row.previous_emitted_at : null) ?? row.emitted_at,
		recordKey: row.record_key,
		removedAt: row.removed_at,
		version: Number(row.version),
	}));
}
