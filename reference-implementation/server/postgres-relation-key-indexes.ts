// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { statfs } from "node:fs/promises";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import pg from "pg";
import type { SystemScope } from "./person-scope.ts";
import { POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK, renameOtherTablesPostgresIndex } from "./postgres-storage.ts";
import { CHILD_KEY_INDEX_DDL, CHILD_KEY_INDEX_NAME, POSTGRES_CHILD_KEY_EXPRESSION, postgresChildKeyIndexDdl } from "./records-child-key-index.ts";
import {
	type DeclaredRelationKeyIndex,
	declaredRelationKeyIndexes,
	declaredRelationKeyIndexesSignature,
	parseCatalogManifests,
	postgresEventDayExpression,
	postgresRecordJsonTextExpression,
} from "./relation-key-index-declarations.ts";

const { Client } = pg;

/**
 * Builds the relationship-key indexes on the PostgreSQL `records` table (what they are: relation-key-index-declarations.ts).
 *
 * A build scans the whole table, waits on open transactions that could still see it, and writes the index and its
 * sort files to the data volume. On a records table of about 100 GB that is not something to start casually, so one
 * core does it, and the server's background maintainer and the operator's command (`scripts/build-relation-key-indexes.ts`)
 * both call it. The core:
 *   - runs on one dedicated connection of its own, never a pool's, with no statement limit but a bounded lock wait;
 *   - holds a session advisory lock for the whole run, so across every process of the database one builds and any other
 *     skips instead of queueing;
 *   - holds the schema-bootstrap key in shared mode, as the other background index builders do, so a starting process's
 *     bootstrap cancels the build instead of waiting behind its locks;
 *   - builds one index at a time with `CREATE INDEX CONCURRENTLY`, which takes no write lock;
 *   - before each build checks the free space on the data volume against an estimate of what that index takes (its size
 *     from the row count, a sample of key widths and the share of rows that carry the field, plus the sort's spill),
 *     and skips with the reason when it is short, cannot be measured, or has no usable statistics to estimate from;
 *   - judges an index by its definition (`pg_get_indexdef`), not its name, and drops and rebuilds one that is invalid
 *     (an interrupted build) or defined differently; an index of that name on another table is renamed instead;
 *   - on cancel or failure drops the partial index it started.
 */

/** Both builders share one lock; it sits in the namespace of the other index locks. */
export const RELATION_KEY_INDEX_BUILD_LOCK = [482_571, 155] as const;

const GIB = 1024 ** 3;
/** How long the background build waits to start, or to get past an open transaction, before it gives the attempt up. */
export const BACKGROUND_LOCK_TIMEOUT_MS = 30_000;

/** How long a cancelled or timed-out build waits to drop its partial index before leaving it for the next run. */
const CLEANUP_LOCK_TIMEOUT_MS = 5000;

/**
 * The slowest read rate a healthy build is assumed to sustain. A `CREATE INDEX CONCURRENTLY` reads the table twice, so a
 * build that has run longer than `relation size / 25 MB/s` (floor 10 minutes) is on a volume too slow or too busy to
 * finish in reasonable time, and is cancelled instead of competing for I/O indefinitely. The size is the whole relation
 * (heap, TOAST and indexes): the build reads each row's `record_json`, and for a table whose bodies sit in TOAST the heap
 * alone is a small part of what it reads.
 */
const DEADLINE_ASSUMED_BYTES_PER_SECOND = 25 * 1024 ** 2;
const DEADLINE_FLOOR_MS = 10 * 60_000;
/**
 * The largest deadline a background build ever has: one day, whatever the table's size or how many times a retry has
 * doubled it. A relation of about 2 TB or more is held to this at the assumed 25 MB/s; the operator command has no
 * deadline.
 */
const DEADLINE_MAX_MS = 24 * 60 * 60_000;

/**
 * An index that could not be proved empty is looked at again after this long even when the table's row count has not
 * moved (the rows that carry a rare key, and the lock state, can change while the total stays flat); each look that still
 * settles nothing doubles that index's wait, up to a day. Every such index has its own wait.
 */
const UNPROVEN_RECHECK_BASE_MS = 60 * 60_000;
const UNPROVEN_RECHECK_MAX_MS = 24 * 60 * 60_000;
/** The manifest check waits this long for the row estimate; a reader that has not answered by then is taken as unknown. */
const ROW_ESTIMATE_READ_TIMEOUT_MS = 10_000;
/**
 * The bounds on the transaction the server reads the row estimate in (`withPostgresTransaction` with `bounds`): the
 * query reads one catalog row, so these are backstops. A phase that does not answer within `phaseTimeoutMs` (a pool
 * with no free connection, a call that never returns, a ROLLBACK that never settles) ends the read with an error and
 * destroys the connection; the server cancels the statement itself after `statementTimeoutMs`.
 */
export const RECORDS_ROW_ESTIMATE_BOUNDS = { phaseTimeoutMs: 8000, statementTimeoutMs: 5000 } as const;

/** The background build's deadline for a table of these sizes: see `DEADLINE_ASSUMED_BYTES_PER_SECOND`; one day at most. */
export function defaultRelationKeyIndexDeadlineMs(sizes: {
	heapBytes: number;
	totalBytes: number;
}): number {
	return Math.min(
		DEADLINE_MAX_MS,
		Math.max(
			DEADLINE_FLOOR_MS,
			Math.ceil(
				Math.max(sizes.heapBytes, sizes.totalBytes) /
					DEADLINE_ASSUMED_BYTES_PER_SECOND,
			) * 1000,
		),
	);
}

/** The deadline for the retry after a build ran past `hitMs`: twice as long, one day at most (at the cap it stays the same). */
function longerDeadlineMs(hitMs: number): number {
	return Math.min(DEADLINE_MAX_MS, hitMs * 2);
}

/**
 * Waits between retries of a pass that skipped for a reason that can clear on its own (low disk, open transactions,
 * another builder, a schema bootstrap): 1, 2, 4, 8, 15, then three times 30 minutes. After that the periodic check of
 * the declared set tries again, no sooner than `RESUME_AFTER_RETRIES_MS` after the last attempt, while the indexes are
 * still missing.
 */
export const DEFAULT_RELATION_KEY_INDEX_RETRY_DELAYS_MS: readonly number[] = [
	60_000, 120_000, 240_000, 480_000, 900_000, 1_800_000, 1_800_000, 1_800_000,
];
const RESUME_AFTER_RETRIES_MS = 30 * 60_000;
/** The attempt record of a pass that could not read the declared set before it ran. */
const UNREAD_SIGNATURE = "\u0000unread";
const APPLICATION_NAME = "pdpp_relation_key_index_build";
const CANCEL_RETRY_MS = 1000;
const STOP_DEADLINE_MS = 5000;

const childKeyIndex: DeclaredRelationKeyIndex = { name: CHILD_KEY_INDEX_NAME, field: "(record_key collate C)" };

function indexSampleExpression(index: DeclaredRelationKeyIndex): string {
	return index.name === CHILD_KEY_INDEX_NAME
		? `(${POSTGRES_CHILD_KEY_EXPRESSION})`
		: index.eventDay ? postgresEventDayExpression(index.field) : postgresRecordJsonTextExpression(index.field);
}

export function createRelationKeyIndexSql(
	index: DeclaredRelationKeyIndex,
	{ concurrently }: { concurrently: boolean },
): string {
	if (index.name === CHILD_KEY_INDEX_NAME) {
		return concurrently ? CHILD_KEY_INDEX_DDL : CHILD_KEY_INDEX_DDL.replace(" CONCURRENTLY IF NOT EXISTS", "");
	}
	const expression = indexSampleExpression(index);
	return `CREATE INDEX ${concurrently ? "CONCURRENTLY " : ""}${index.name} ON records (connector_instance_id, stream, ${expression}) WHERE ${expression} IS NOT NULL`;
}

export function dropRelationKeyIndexSql(
	index: DeclaredRelationKeyIndex,
	{ concurrently }: { concurrently: boolean },
): string {
	return `DROP INDEX ${concurrently ? "CONCURRENTLY " : ""}IF EXISTS ${index.name}`;
}

/** Free space a build never runs below, whatever the estimate says: room for the log, the sort's first files, bloat. */
const RESERVE_FLOOR_BYTES = GIB;
/** The estimate is multiplied by this: statistics lag the table by up to a tenth, and index pages are never packed exactly. */
const ESTIMATE_MARGIN = 1.25;
/** A btree entry is an 8-byte header and a 4-byte line pointer, and its key is aligned: about 8 bytes more on average. */
const INDEX_ENTRY_OVERHEAD_BYTES = 8 + 4 + 8;
/** Leaf pages are filled to 90%. */
const INDEX_FILL_FACTOR = 0.9;
/** The sample that measures key widths: about this many pages of `records`, at most this many rows, for at most this long. */
const SAMPLE_PAGES = 512;
const SAMPLE_MAX_ROWS = 30_000;
/**
 * Fewer sampled rows than this, from a table that was not read whole, is too little to judge by. The sample is whole pages
 * (`TABLESAMPLE SYSTEM`), so rows that share a page share their source and import, and a few pages can differ from the rest
 * of the table; `ORDER BY random()` below does not change that, it only stops the row limit from favouring the first pages.
 */
const SAMPLE_MIN_ROWS = 500;
/** The fewest pages the default sample reads, whatever the row estimate says. */
const SAMPLE_MIN_PAGES = 32;
const SAMPLE_TIMEOUT = "30s";
const PAGE_BYTES = 8192;
/** Used when `maintenance_work_mem` cannot be read: the PostgreSQL default, so the sort is assumed to spill. */
const DEFAULT_MAINTENANCE_WORK_MEM_BYTES = 64 * 1024 ** 2;

/** What one index is expected to take on the data volume while it is built. */
export interface RelationKeyIndexSpaceEstimate {
	readonly kind: "estimated";
	/** Rows of `records` that carry the field (the index is partial), as estimated. */
	readonly matchedRows: number;
	/** The finished index. */
	readonly indexBytes: number;
	/** Sort files, about the size of the index again unless `maintenance_work_mem` holds the whole sort. */
	readonly spillBytes: number;
	/** Bytes of the three key columns of one entry that the estimate used (the average, or the largest seen when few rows matched). */
	readonly keyBytes: number;
	/** The free space the build needs: the larger of the reserve floor and (index + sort) with the margin. */
	readonly requiredFreeBytes: number;
}

/** No estimate can be made, so the index is not built on a guess: why, and that it is tried again later. */
export interface RelationKeyIndexSpaceUnknown {
	readonly kind: "unknown";
	readonly reason: string;
	/**
	 * Set when the index could not be sized because a field with no match in the sample could not be proved absent
	 * (the check timed out, or it found a row the sample missed): the table's row estimate at that check. Waiting does
	 * not change either outcome, so such an index is retried only when the table's row estimate has moved
	 * (`rowsChangedMaterially`), the declared set changes, or an operator runs the command. Absent for an unknown that
	 * clears by itself (the table was never analyzed, a sample could not be read).
	 */
	readonly rowsEstimate?: number;
}

export type RelationKeyIndexSpace =
	| RelationKeyIndexSpaceEstimate
	| RelationKeyIndexSpaceUnknown;

/**
 * Below this many matching rows in the sample the average key width is noise (a mean of fewer than about thirty values
 * is not reliable), and so is the share of rows that match. The estimate then takes the largest width seen and an upper
 * bound for the count (`matched + 3 * sqrt(matched) + 3`, about three standard deviations of a count of that size), so
 * a rare field is never sized by its luckiest sample.
 */
export const SPACE_ESTIMATE_MIN_MATCHES = 30;

/**
 * The space one index build is expected to need, from what is measured about `records`: its size in rows (`reltuples`),
 * the share of a sample of rows that carry the field, and the width of the three keys. TOAST is why this is not a share
 * of the heap: a table whose bodies live in TOAST has a small heap, and an index over a field read out of a body holds
 * the field's text, however many bytes it is. A sample with no matching row is not an estimate of zero (the rows may sit
 * in pages the sample missed): the caller must not call this with `matchedInSample` of 0 unless it has proved there is none.
 */
export function estimateRelationKeyIndexSpace(input: {
	keyBytes: number;
	/** The largest width seen in the sample, used instead of `keyBytes` when few rows matched. */
	keyBytesMax?: number;
	maintenanceWorkMemBytes: number;
	matchedInSample: number;
	rows: number;
	sampledRows: number;
}): RelationKeyIndexSpaceEstimate {
	const few =
		input.matchedInSample > 0 &&
		input.matchedInSample < SPACE_ESTIMATE_MIN_MATCHES;
	const matchedCount = few
		? Math.ceil(
				input.matchedInSample + 3 * Math.sqrt(input.matchedInSample) + 3,
			)
		: input.matchedInSample;
	const keyBytes = few
		? Math.max(input.keyBytes, input.keyBytesMax ?? input.keyBytes)
		: input.keyBytes;
	const matchedRows =
		input.sampledRows > 0
			? Math.min(
					input.rows,
					Math.ceil((input.rows * matchedCount) / input.sampledRows),
				)
			: 0;
	const indexBytes = Math.ceil(
		(matchedRows * (keyBytes + INDEX_ENTRY_OVERHEAD_BYTES)) /
			INDEX_FILL_FACTOR,
	);
	const spillBytes =
		indexBytes > input.maintenanceWorkMemBytes ? indexBytes : 0;
	return {
		indexBytes,
		keyBytes,
		kind: "estimated",
		matchedRows,
		requiredFreeBytes: Math.max(
			RESERVE_FLOOR_BYTES,
			Math.ceil((indexBytes + spillBytes) * ESTIMATE_MARGIN),
		),
		spillBytes,
	};
}

/**
 * An index that could not be proved empty is tried again when the table's row estimate has moved by this share of what
 * it was at the check, up or down. The check reads the whole table, so its cost grows with the table, and what it
 * found does not change while the table does not: one more try per quarter of growth or shrinkage keeps a growing
 * install to a handful of scans in its life, and 25% is the margin the size estimate itself carries (1.25), the point
 * where the numbers the last attempt was made on no longer describe the table.
 */
export const SPACE_ROWS_RETRY_CHANGE = 0.25;

/** Whether `now` is far enough from the row estimate an attempt was made at to try that attempt again. */
export function rowsChangedMaterially(then: number, now: number): boolean {
	return then <= 0 || Math.abs(now - then) / then >= SPACE_ROWS_RETRY_CHANGE;
}

/** The test seam for the sample (a seed makes the pages it picks repeatable, a page count sizes it), and what the pass remembers. */
export interface RelationKeyIndexSampleOptions {
	maxRows?: number;
	pages?: number;
	seed?: number;
	/**
	 * Fields whose proof of absence could not be settled by an earlier pass, with the row estimate at that attempt.
	 * They are not checked again while the table's row estimate stays within `SPACE_ROWS_RETRY_CHANGE` of it.
	 */
	unproven?: ReadonlyMap<string, number>;
}

/**
 * The share of `records`, in percent, that the space sample reads. About `SAMPLE_PAGES` pages, but no more rows than half
 * the row limit are expected, so the limit seldom applies: when it does, the rows kept are a random draw of the ones
 * sampled, not the first ones met. An explicit page count (a test seam) is taken as given.
 */
export function relationKeyIndexSamplePercent({
	heapBytes,
	maxRows = SAMPLE_MAX_ROWS,
	pages,
	tuples,
}: {
	heapBytes: number;
	maxRows?: number;
	pages?: number;
	tuples: number;
}): number {
	const heapPages = Math.max(1, Math.ceil(heapBytes / PAGE_BYTES));
	if (pages !== undefined) {
		return Math.min(100, (pages / heapPages) * 100);
	}
	if (!(tuples > 0)) {
		return 100;
	}
	// Pages that hold about half the row limit, never fewer than a few: a row estimate far above what the heap holds
	// (statistics that lag) must not shrink the sample to nothing.
	const rowsPerPage = tuples / heapPages;
	const wantedPages = Math.max(
		SAMPLE_MIN_PAGES,
		Math.min(SAMPLE_PAGES, Math.floor(maxRows / 2 / rowsPerPage)),
	);
	return Math.min(100, (wantedPages / heapPages) * 100);
}

/** The table's row estimate (`reltuples`), or null when it was never analyzed. */
export async function readRecordsRowEstimate(
	session: RelationKeyIndexSession,
): Promise<number | null> {
	const stats = await session.query<{ tuples: number }>(
		"SELECT reltuples::float8 AS tuples FROM pg_class WHERE oid = to_regclass('records')",
	);
	const tuples = Number(stats.rows[0]?.tuples ?? -1);
	return tuples > 0 ? tuples : null;
}

/**
 * One bounded scan for every field that needs a proof of absence: a row is read once and each expression is tested,
 * `bool_or(<expression> IS NOT NULL)` for each, in a transaction that is rolled back, under one statement timeout for
 * the whole pass. A field that is `false` has no row: proved. `true` is a row the sample missed. A scan that does not
 * finish settles none of them (a large table with no such row is read to the end), and the timed-out proof is
 * recorded with the table's row estimate so it is not repeated on every retry.
 */
async function proveNoRowCarriesFields(
	session: RelationKeyIndexSession,
	indexes: readonly DeclaredRelationKeyIndex[],
	rowsEstimate: number,
	scope: SystemScope,
): Promise<Map<string, RelationKeyIndexSpaceUnknown | null>> {
	if (scope.kind !== "system") {
		throw new TypeError("looking for a field in every person's records needs an install-wide scope");
	}
	const outcome = new Map<string, RelationKeyIndexSpaceUnknown | null>();
	if (indexes.length === 0) {
		return outcome;
	}
	const unknown = (index: DeclaredRelationKeyIndex, why: string): RelationKeyIndexSpaceUnknown => ({
		kind: "unknown",
		reason: `a sample of records found no row that carries ${index.field}, and ${why}; it is checked again when the table's row estimate changes by a quarter, when the declared set changes, or when you run the build command`,
		rowsEstimate,
	});
	const columns = indexes.map((index, position) => ({
		expression: indexSampleExpression(index),
		index,
		position,
	}));
	await session.query("BEGIN");
	try {
		await session.query(`SET LOCAL statement_timeout = '${SAMPLE_TIMEOUT}'`);
		const row = (
			await session.query<Record<string, boolean | null>>(
				`SELECT ${columns.map(({ position }) => `bool_or(e${position} IS NOT NULL) AS f${position}`).join(", ")}
  FROM (SELECT ${columns.map(({ expression, position }) => `${expression} AS e${position}`).join(", ")} FROM records) rows`,
			)
		).rows[0];
		for (const { index, position } of columns) {
			outcome.set(
				index.name,
				row?.[`f${position}`] === true
					? unknown(index, "a check found one, so its size cannot be estimated from the sample")
					: null,
			);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		for (const { index } of columns) {
			outcome.set(
				index.name,
				unknown(index, `a check that there is none could not finish (${message})`),
			);
		}
	} finally {
		await session.query("ROLLBACK").catch(() => undefined);
	}
	return outcome;
}

/**
 * Estimate every index in `indexes`, one entry each. A sample of pages of `records` measures the three keys and the
 * share of rows that carry the field; `pg_stats` cannot be the source for the field, since it holds statistics for
 * columns, and for an expression only once an index over it exists. The row count is `reltuples`, which only `ANALYZE`
 * (autovacuum runs it) sets. Without that count, or without a sample, no index has a usable estimate. A field with no
 * matching row in the sample is unknown, not empty, since relationship rows cluster by source and a sample of whole
 * pages can miss a compact one: a bounded existence check settles it, and only a proof that there is none makes the
 * index empty.
 */
export async function readRelationKeyIndexSpaceEstimates(
	session: RelationKeyIndexSession,
	indexes: readonly DeclaredRelationKeyIndex[],
	heapBytes: number,
	scope: SystemScope,
	sample: RelationKeyIndexSampleOptions = {},
): Promise<Map<string, RelationKeyIndexSpace>> {
	// The sample reads every person's rows to size an index over all of them: install-wide work.
	if (scope.kind !== "system") {
		throw new TypeError("sizing an index over every person's records needs an install-wide scope");
	}
	const all = (space: RelationKeyIndexSpace) =>
		new Map<string, RelationKeyIndexSpace>(
			indexes.map((index) => [index.name, space]),
		);
	if (indexes.length === 0) {
		return new Map();
	}
	if (heapBytes === 0) {
		// An empty table: nothing is indexed.
		return all(
			estimateRelationKeyIndexSpace({
				keyBytes: 0,
				maintenanceWorkMemBytes: 0,
				matchedInSample: 0,
				rows: 0,
				sampledRows: 1,
			}),
		);
	}
	const tuples = (await readRecordsRowEstimate(session)) ?? -1;
	if (!(tuples > 0)) {
		return all({
			kind: "unknown",
			reason:
				"records has never been analyzed, so its size in rows is unknown and the size of the indexes cannot be estimated (autovacuum analyzes it, or run ANALYZE records); it is tried again later",
		});
	}
	let maintenanceWorkMemBytes = DEFAULT_MAINTENANCE_WORK_MEM_BYTES;
	try {
		const setting = await session.query<{ bytes: string }>(
			"SELECT (setting::bigint * 1024)::text AS bytes FROM pg_settings WHERE name = 'maintenance_work_mem'",
		);
		const read = Number(setting.rows[0]?.bytes);
		if (Number.isFinite(read) && read > 0) {
			maintenanceWorkMemBytes = read;
		}
	} catch {
		// The default stands.
	}
	const columns = indexes.map((index, position) => ({
		expression: indexSampleExpression(index),
		index,
		position,
	}));
	const percent = relationKeyIndexSamplePercent({
		heapBytes,
		tuples,
		...(sample.maxRows === undefined ? {} : { maxRows: sample.maxRows }),
		...(sample.pages === undefined ? {} : { pages: sample.pages }),
	});
	const maxRows = Math.trunc(sample.maxRows ?? SAMPLE_MAX_ROWS);
	const repeatable = sample.seed === undefined ? "" : ` REPEATABLE (${Math.trunc(sample.seed)})`;
	const sql = `SELECT count(*)::int AS sampled,
       avg(pg_column_size(connector_instance_id))::float8 AS w_instance,
       avg(pg_column_size(stream))::float8 AS w_stream
       ${columns.map(({ position }) => `, count(e${position})::int AS m${position}, avg(pg_column_size(e${position}))::float8 AS w${position}, max(pg_column_size(e${position}))::float8 AS x${position}`).join("")}
  FROM (SELECT connector_instance_id, stream
               ${columns.map(({ expression, position }) => `, ${expression} AS e${position}`).join("")}
          FROM records TABLESAMPLE SYSTEM (${percent})${repeatable}
         ORDER BY random()
         LIMIT ${maxRows}) sample`;
	let row: Record<string, number | null> | undefined;
	await session.query("BEGIN");
	try {
		await session.query(`SET LOCAL statement_timeout = '${SAMPLE_TIMEOUT}'`);
		if (sample.seed !== undefined) {
			await session.query("SELECT setseed($1)", [(Math.trunc(sample.seed) % 1000) / 1000]);
		}
		row = (await session.query<Record<string, number | null>>(sql)).rows[0];
	} catch (error) {
		return all({
			kind: "unknown",
			reason: `a sample of records to measure the indexes could not be read (${error instanceof Error ? error.message : String(error)}); it is tried again later`,
		});
	} finally {
		await session.query("ROLLBACK").catch(() => undefined);
	}
	const sampled = Number(row?.sampled ?? 0);
	if (!row || sampled === 0) {
		return all({
			kind: "unknown",
			reason:
				"a sample of records returned no rows, so the size of the indexes cannot be estimated; it is tried again later",
		});
	}
	if (sampled < SAMPLE_MIN_ROWS && percent < 100) {
		return all({
			kind: "unknown",
			reason: `a sample of ${sampled.toLocaleString("en-US")} rows from a table of about ${Math.round(tuples).toLocaleString("en-US")} is too few to size the index by (a few whole pages can differ from the rest); it is tried again later`,
		});
	}
	const byName = new Map<string, RelationKeyIndexSpace>();
	// Fields with no match in the sample are unknown, not empty. One whole-pass scan settles them together, except those
	// an earlier pass could not settle on a table that has not changed materially since.
	const toProve: DeclaredRelationKeyIndex[] = [];
	for (const { index, position } of columns) {
		if (Number(row[`m${position}`] ?? 0) > 0) {
			continue;
		}
		const recorded = sample.unproven?.get(index.field);
		if (recorded !== undefined && !rowsChangedMaterially(recorded, tuples)) {
			byName.set(index.name, {
				kind: "unknown",
				reason: `a sample of records found no row that carries ${index.field}, and an earlier check could not settle it; the table has not changed by a quarter since (about ${Math.round(recorded).toLocaleString("en-US")} rows then, ${Math.round(tuples).toLocaleString("en-US")} now), so it is not checked again until it does, the declared set changes, or you run the build command`,
				rowsEstimate: recorded,
			});
		} else {
			toProve.push(index);
		}
	}
	const proofs = await proveNoRowCarriesFields(session, toProve, tuples, scope);
	for (const { index, position } of columns) {
		if (byName.has(index.name)) {
			continue;
		}
		const matched = Number(row[`m${position}`] ?? 0);
		if (matched === 0) {
			byName.set(
				index.name,
				proofs.get(index.name) ??
					estimateRelationKeyIndexSpace({
						keyBytes: 0,
						maintenanceWorkMemBytes,
						matchedInSample: 0,
						rows: tuples,
						sampledRows: sampled,
					}),
			);
			continue;
		}
		const fixed = Number(row.w_instance ?? 0) + Number(row.w_stream ?? 0);
		byName.set(
			index.name,
			estimateRelationKeyIndexSpace({
				keyBytes: fixed + Number(row[`w${position}`] ?? 0),
				keyBytesMax: fixed + Number(row[`x${position}`] ?? 0),
				maintenanceWorkMemBytes,
				matchedInSample: matched,
				rows: tuples,
				sampledRows: sampled,
			}),
		);
	}
	return byName;
}

function describeEstimate(estimate: RelationKeyIndexSpaceEstimate): string {
	return `an index of about ${formatBytes(estimate.indexBytes)} (about ${Math.round(estimate.matchedRows).toLocaleString("en-US")} rows of ${Math.round(estimate.keyBytes)} bytes of key) plus about ${formatBytes(estimate.spillBytes)} of sort files`;
}

/**
 * One connection's `query`: a client checked out of a pool, or a dedicated client. It must be in autocommit, not inside
 * a transaction the caller opened: the status read retries a failed statement and the definition probe opens and rolls
 * back its own transaction, and neither works inside a caller's transaction.
 */
export interface RelationKeyIndexSession {
	query<Row = Record<string, unknown>>(
		text: string,
		values?: unknown[],
	): Promise<{ rowCount: number | null; rows: Row[] }>;
}

/** The installed connectors' declared indexes, read from the catalog table. */
export async function readDeclaredRelationKeyIndexes(
	session: RelationKeyIndexSession,
	includeChildKeyIndex = false,
): Promise<DeclaredRelationKeyIndex[]> {
	const { rows } = await session.query<{ manifest: string }>(
		"SELECT manifest::text AS manifest FROM connectors ORDER BY connector_id",
	);
	const declared = declaredRelationKeyIndexes(parseCatalogManifests(rows));
	return includeChildKeyIndex ? [...declared, childKeyIndex] : declared;
}

/**
 * `ok`: valid and built exactly as declared. `missing`: no index of that name. `invalid`: an interrupted concurrent
 * build. `different`: an index of that name with another definition or on another table.
 */
export type RelationKeyIndexState = "ok" | "missing" | "invalid" | "different";

export interface RelationKeyIndexStatus {
	readonly index: DeclaredRelationKeyIndex;
	/** The schema of an index that has the name but belongs to another table, such as a backup of `records`. */
	readonly otherTableSchema?: string;
	readonly state: RelationKeyIndexState;
}

/** The definition from `USING` on: the name and the table differ between an index and the probe it is compared with. */
function definitionTail(definition: string): string {
	const at = definition.indexOf(" USING ");
	return at < 0 ? definition : definition.slice(at);
}

/**
 * What PostgreSQL reports (`pg_get_indexdef`) for each declared index once it is built as written, found by building
 * each on an empty temporary copy of `records` in a transaction that is rolled back. The server normalizes the
 * expressions, so an index in the database is only comparable with one the server itself produced. The probe gives up
 * on a lock or a slow server after a few seconds.
 */
async function probeDefinitions(
	session: RelationKeyIndexSession,
	declared: readonly DeclaredRelationKeyIndex[],
): Promise<Map<string, string>> {
	const expected = new Map<string, string>();
	await session.query("BEGIN");
	try {
		await session.query("SET LOCAL lock_timeout = '2s'");
		await session.query("SET LOCAL statement_timeout = '5s'");
		await session.query(
			"CREATE TEMP TABLE pdpp_relkey_probe (LIKE records) ON COMMIT DROP",
		);
		for (const [position, index] of declared.entries()) {
			const probe = createRelationKeyIndexSql(index, {
				concurrently: false,
			}).replace(
				` ${index.name} ON records `,
				` pdpp_relkey_probe_${position} ON pdpp_relkey_probe `,
			);
			// biome-ignore lint/performance/noAwaitInLoops: a handful of statements on one connection, in one transaction.
			await session.query(probe);
			const row = await session.query<{ definition: string }>(
				"SELECT pg_get_indexdef(to_regclass($1)) AS definition",
				[`pg_temp.pdpp_relkey_probe_${position}`],
			);
			const definition = row.rows[0]?.definition;
			if (!definition) {
				throw new Error(
					`could not read the definition of the probe for ${index.name}`,
				);
			}
			expected.set(index.name, definitionTail(definition));
		}
	} finally {
		await session.query("ROLLBACK").catch(() => undefined);
	}
	return expected;
}

/** The state of every declared index, read from the catalog on one connection. Nothing it writes outlives the call. */
export async function readRelationKeyIndexStatuses(
	session: RelationKeyIndexSession,
	declared: readonly DeclaredRelationKeyIndex[],
): Promise<RelationKeyIndexStatus[]> {
	if (declared.length === 0) {
		return [];
	}
	const readCatalog = () => session.query<{
		definition: string;
		indisready: boolean;
		indisunique: boolean;
		indisvalid: boolean;
		name: string;
		on_records: boolean;
		schema: string;
	}>(
		`SELECT c.relname AS name, n.nspname AS schema, i.indisvalid, i.indisready, i.indisunique,
            i.indrelid = to_regclass('records') AS on_records,
            pg_get_indexdef(i.indexrelid) AS definition
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])`,
		[declared.map((index) => index.name)],
	);
	const found = await readCatalog().catch((error: unknown) => {
		// The catalog scan can see an index row just before concurrent maintenance drops it. The
		// deparser looks up attributes by OID and can fail even though the scan still sees the row.
		// A fresh statement gets a fresh catalog view (the session is in autocommit; see RelationKeyIndexSession).
		// The match is on Postgres's English message: under another lc_messages the read is not retried and the
		// error propagates as before. Do not hide unrelated or persistent errors.
		if (
			error instanceof Error &&
			"code" in error &&
			error.code === "XX000" &&
			/^cache lookup failed for attribute [1-9][0-9]* of relation [1-9][0-9]*$/.test(error.message)
		) {
			return readCatalog();
		}
		throw error;
	});
	const byName = new Map(found.rows.map((row) => [row.name, row]));
	// The probe is needed only to judge an index that exists and says it is valid.
	const present = declared.filter(
		(index) => byName.get(index.name)?.indisvalid,
	);
	const expected = present.length
		? await probeDefinitions(session, present)
		: new Map<string, string>();
	return declared.map((index): RelationKeyIndexStatus => {
		const row = byName.get(index.name);
		if (!row) {
			return { index, state: "missing" };
		}
		if (!row.on_records) {
			return { index, otherTableSchema: row.schema, state: "different" };
		}
		if (!(row.indisvalid && row.indisready)) {
			return { index, state: "invalid" };
		}
		// The declared indexes are plain; a unique index of the same name and columns enforces something else.
		const same =
			!row.indisunique &&
			definitionTail(row.definition) === expected.get(index.name);
		return { index, state: same ? "ok" : "different" };
	});
}

export async function readRecordsSizes(
	session: RelationKeyIndexSession,
): Promise<{ heapBytes: number; totalBytes: number }> {
	const { rows } = await session.query<{
		heap: string | null;
		total: string | null;
	}>(
		"SELECT pg_relation_size(to_regclass('records'))::text AS heap, pg_total_relation_size(to_regclass('records'))::text AS total",
	);
	return {
		heapBytes: Number(rows[0]?.heap ?? 0),
		totalBytes: Number(rows[0]?.total ?? 0),
	};
}

async function statfsFreeBytes(dataDir: string): Promise<number | null> {
	try {
		const stats = await statfs(dataDir);
		return stats.bavail * stats.bsize;
	} catch {
		return null;
	}
}

export interface RelationKeyIndexBuildOptions {
	/** Build when true; report only when false (the command's default). */
	apply: boolean;
	/** Include the fixed child-key range index in background maintenance. */
	includeChildKeyIndex?: boolean;
	/**
	 * Where free space is measured: any path on the database's data volume. Default: `PDPP_PG_DISK_PATH`, else the
	 * server's `data_directory` setting. A process that cannot see that volume cannot measure it, and then skips.
	 */
	dataDir?: string | null;
	databaseUrl: string;
	/** Test seam: how a backend is cancelled. Default: `cancelBackend`. */
	cancel?: (databaseUrl: string, pid: number) => Promise<CancelOutcome | undefined>;
	/** Limit the run to these foreign-key field names. */
	fields?: readonly string[];
	/** Free bytes on the volume of `dataDir`, or null when it cannot be measured. Default: `statfs`. */
	freeBytes?: (dataDir: string) => Promise<number | null>;
	/** How long to wait to drop the partial index of a build that was cancelled or gave up. Default 5 s. */
	cleanupLockTimeoutMs?: number;
	/**
	 * Cancel an index build that runs longer than this. `undefined`: scaled to the table (`defaultRelationKeyIndexDeadlineMs`).
	 * `null`: no deadline (the operator's command, which can be stopped with Ctrl-C).
	 */
	deadlineMs?: number | null;
	/**
	 * Deadlines learned for single indexes (by index name), used when `deadlineMs` is not given: a build that ran past
	 * its deadline is tried again with a longer one, and only that index gets it.
	 */
	deadlinesMs?: ReadonlyMap<string, number>;
	/** 0 waits as long as open transactions last (the operator's run); a number gives an attempt up after that long. */
	lockTimeoutMs: number;
	log: (line: string) => void;
	/** Test seam: a seed and a page count make the space sample repeatable. */
	sample?: RelationKeyIndexSampleOptions;
	/** Fields an earlier pass could not prove absent, with the row estimate then: not checked again until that moves. */
	unproven?: ReadonlyMap<string, number>;
	/** Cold background start only; explicit operator builds do not use this memory. */
	resumeUnprovenProbes?: boolean;
	/** The build indexes, and samples, every person's rows: install-wide work. */
	scope: SystemScope;
	/** Aborting cancels the build in progress and drops its partial index. */
	signal?: AbortSignal;
}

export interface RelationKeyIndexSkip {
	/** Set when the build ran past this deadline (ms): a later pass retries with a longer one. */
	deadlineMs?: number;
	field: string | null;
	reason: string;
	/** True when the cause can clear on its own (space freed, a lock released), so a later pass may succeed. */
	retryable: boolean;
	/**
	 * Set when waiting changes nothing: the field could not be proved absent. The table's row estimate at the check; the
	 * index is retried when that estimate has moved materially, the declared set changes, or an operator runs the command.
	 */
	rowsEstimate?: number;
}

export interface RelationKeyIndexBuildResult {
	built: string[];
	/** Declared indexes, as they were when the run started (empty when it never got that far). */
	declared: DeclaredRelationKeyIndex[];
	exitCode: 0 | 1 | 2 | 130;
	failed: { error: string; field: string }[];
	skipped: RelationKeyIndexSkip[];
}

/**
 * What became of a cancel request. `delivered`: the server answered it. `not_sent`: it never got as far as asking (the
 * connection to the server failed first), so nothing can arrive later. `unknown`: the question was sent and no answer
 * came back, so the server may have accepted it, and PostgreSQL cancels the backend, not a statement: it can still
 * cancel whatever that backend runs next. Closing the sender does not take a request back.
 */
export type CancelOutcome = "delivered" | "not_sent" | "unknown";

/**
 * Cancel the backend running the build, from a second short connection; the build's own connection stays usable. The
 * request is bounded: connecting, the query and the whole call each give up after `timeoutMs`, so a cancel that cannot
 * get through ends instead of hanging, and the caller can wait for it and learn the outcome.
 */
export async function cancelBackend(
	databaseUrl: string,
	pid: number,
	timeoutMs = CANCEL_RPC_TIMEOUT_MS,
): Promise<CancelOutcome> {
	const canceller = new Client({
		application_name: `${APPLICATION_NAME}_cancel`,
		connectionString: databaseUrl,
		connectionTimeoutMillis: timeoutMs,
		query_timeout: timeoutMs,
		statement_timeout: timeoutMs,
	});
	canceller.on("error", () => undefined);
	let giveUp: NodeJS.Timeout | undefined;
	let asked = false;
	try {
		await Promise.race([
			(async () => {
				await canceller.connect();
				asked = true;
				await canceller.query("SELECT pg_cancel_backend($1)", [pid]);
			})(),
			new Promise<never>((_, reject) => {
				giveUp = setTimeout(
					() => reject(new Error("cancel request timed out")),
					timeoutMs * 2,
				);
			}),
		]);
		return "delivered";
	} catch {
		// Close the socket outright so that closing the sender cannot wait for a far side that is silent: `end()` writes a
		// goodbye and waits for the server to close. This bounds the close only. It does not take the request back: if the
		// question was sent, the server may still act on it, so the outcome stays `unknown`.
		(
			canceller as unknown as { connection?: { stream?: { destroy(): void } } }
		).connection?.stream?.destroy();
		return asked ? "unknown" : "not_sent";
	} finally {
		clearTimeout(giveUp);
		await canceller.end().catch(() => undefined);
	}
}

/** How long one cancel request may take (connect, and the query) before it gives up. */
const CANCEL_RPC_TIMEOUT_MS = 5000;

type BuildOutcome = "built" | "cancelled" | "deadline" | "lock_timeout" | "retired";

/** How long past its lock timeout the cleanup drop may run before it is cancelled: the lock timeout normally ends it first. */
const CLEANUP_GRACE_MS = 5000;

/**
 * Run one statement that can wait on other sessions (`CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`), and end it
 * when the signal aborts or the deadline passes.
 *
 * - The deadline is also set on the server as the statement's `statement_timeout` (the time left, reset afterwards), so
 *   the statement ends at its deadline even when no cancel request can get through. An abort relies on the cancel request.
 *   A statement whose time is already used up is not submitted.
 * - A cancel request goes to the backend, not to a statement, so one that arrives after the statement ended would cancel
 *   whatever the connection runs next. So at most one request is in flight at a time, none is started once the statement
 *   has settled, and this function returns only after the one in flight has finished: the caller's next statement
 *   starts after it. A request to a statement that has not reached the server yet finds nothing to cancel; the timer asks
 *   again until the statement ends.
 * - Any doubt retires the connection: when a request's outcome is `unknown` (it may have been accepted and still be on
 *   its way), or the statement timeout cannot be reset, `retired` is true. The caller must run nothing more on the
 *   connection and end its pass; the next pass starts on a new one.
 */
export async function runBounded({
	cancel = cancelBackend,
	cancelRetryMs = CANCEL_RETRY_MS,
	client,
	databaseUrl,
	deadlineMs,
	pid,
	signal,
	sql,
}: {
	/** Test seam: how the backend is cancelled. */
	cancel?: RunBoundedCancel | undefined;
	cancelRetryMs?: number;
	client: pg.Client;
	databaseUrl: string;
	deadlineMs: number | null;
	pid: number;
	signal: AbortSignal | undefined;
	sql: string;
}): Promise<BoundedResult> {
	const startedAt = performance.now();
	if (deadlineMs !== null && Math.floor(deadlineMs) < 1) {
		return {
			deadlineHit: true,
			error: Object.assign(new Error("the deadline had passed before the statement was submitted"), {
				code: "57014",
			}),
			ok: false,
			retired: false,
		};
	}
	let deadlineHit = false;
	let settled = false;
	let cancelInDoubt = false;
	let inFlight: Promise<void> | null = null;
	const cancelNow = () => {
		if (settled || inFlight) {
			return;
		}
		const request: Promise<void> = Promise.resolve()
			.then(() => cancel(databaseUrl, pid))
			.then(
				(outcome) => {
					// Anything but a clear answer is doubt, including a seam that returns nothing.
					if (outcome !== "delivered" && outcome !== "not_sent") {
						cancelInDoubt = true;
					}
				},
				() => {
					cancelInDoubt = true;
				},
			)
			.finally(() => {
				if (inFlight === request) {
					inFlight = null;
				}
			});
		inFlight = request;
	};
	const retry = setInterval(() => {
		if (signal?.aborted || deadlineHit) {
			cancelNow();
		}
	}, cancelRetryMs);
	const deadlineTimer =
		deadlineMs === null
			? null
			: setTimeout(() => {
					deadlineHit = true;
					cancelNow();
				}, deadlineMs);
	signal?.addEventListener("abort", cancelNow, { once: true });
	let error: unknown = null;
	let ok = false;
	let timeoutSet = false;
	try {
		if (deadlineMs !== null) {
			const left = Math.ceil(deadlineMs - (performance.now() - startedAt));
			timeoutSet = true;
			await client.query(`SET statement_timeout = ${Math.max(1, left)}`);
		}
		await client.query(sql);
		ok = true;
	} catch (caught) {
		error = caught;
		// The server's own timeout can end the statement just ahead of the timer, so a 57014 within 5 ms of the deadline
		// counts as the deadline. An outside cancel in those last milliseconds is counted the same: provenance is not tracked.
		if (
			!deadlineHit &&
			deadlineMs !== null &&
			(caught as { code?: string }).code === "57014" &&
			signal?.aborted !== true &&
			performance.now() - startedAt >= deadlineMs - 5
		) {
			deadlineHit = true;
		}
	}
	settled = true;
	clearInterval(retry);
	if (deadlineTimer) {
		clearTimeout(deadlineTimer);
	}
	signal?.removeEventListener("abort", cancelNow);
	// Before the connection runs anything else, and before its timeout is reset: a request still on its way must land
	// while the connection is idle.
	if (inFlight) {
		await inFlight;
	}
	let retired = cancelInDoubt;
	if (!retired && timeoutSet) {
		try {
			await client.query("SET statement_timeout = 0");
		} catch {
			retired = true;
		}
	}
	return { deadlineHit, error, ok, retired };
}

type RunBoundedCancel = (databaseUrl: string, pid: number) => Promise<CancelOutcome | undefined>;

interface BoundedResult {
	deadlineHit: boolean;
	error: unknown;
	ok: boolean;
	/** The connection must not be used again: end the pass. */
	retired: boolean;
}

/**
 * One `CREATE INDEX CONCURRENTLY`. On cancel or failure it leaves a partial (invalid) index, which this tries to drop. The
 * drop waits for the same open transactions the build waited for, so it gets its own short bound: if it cannot drop
 * the index in time, the invalid index stays, is neither used by reads nor harmful, and the next run drops and
 * rebuilds it (`invalid` is a state of `readRelationKeyIndexStatuses`).
 */
async function buildOne({
	cancel,
	cleanupLockTimeoutMs,
	client,
	databaseUrl,
	deadlineMs,
	index,
	lockTimeoutMs,
	log,
	pid,
	scope,
	signal,
}: {
	cancel: RunBoundedCancel | undefined;
	cleanupLockTimeoutMs: number;
	client: pg.Client;
	databaseUrl: string;
	deadlineMs: number | null;
	index: DeclaredRelationKeyIndex;
	lockTimeoutMs: number;
	log: (line: string) => void;
	pid: number;
	scope: SystemScope;
	signal: AbortSignal | undefined;
}): Promise<BuildOutcome> {
	const failed = await runBounded({
		cancel,
		client,
		databaseUrl,
		deadlineMs,
		pid,
		signal,
		sql: index.name === CHILD_KEY_INDEX_NAME
			? postgresChildKeyIndexDdl(scope)
			: createRelationKeyIndexSql(index, { concurrently: true }),
	});
	if (failed.retired) {
		// A cancel request may still be on its way: nothing more runs on this connection. A partial index is left for the
		// next run, which drops and builds it again.
		return "retired";
	}
	if (failed.ok) {
		return "built";
	}
	// The build is over, and any cancel request for it has finished; a late one cannot hit the cleanup that follows.
	const { deadlineHit, error } = failed;
	const code = (error as { code?: string }).code;
	const aborted = signal?.aborted === true;
	const cancelled = aborted || (code === "57014" && !deadlineHit);
	// Whatever stopped the build may have left an invalid index of this name; leave nothing behind if it can be done.
	// The drop is bounded by its lock timeout, and by a cancel timer behind that, so a wait the lock timeout does not
	// cover cannot hold the pass, its advisory locks and its connection.
	await client.query(
		`SET lock_timeout = ${Math.max(1, Math.floor(cleanupLockTimeoutMs))}`,
	);
	const dropFailed = await runBounded({
		cancel,
		client,
		databaseUrl,
		deadlineMs: Math.max(1, Math.floor(cleanupLockTimeoutMs)) + CLEANUP_GRACE_MS,
		pid,
		signal: undefined,
		sql: dropRelationKeyIndexSql(index, { concurrently: true }),
	});
	if (!dropFailed.ok) {
		log(
			`could not drop the partial index ${index.name} in time; it stays invalid and the next run drops it and builds again.`,
		);
	}
	if (dropFailed.retired) {
		return "retired";
	}
	// A session left with the short cleanup lock timeout is not used again.
	const lockTimeoutReset = await client
		.query(`SET lock_timeout = ${Math.max(0, Math.floor(lockTimeoutMs))}`)
		.then(
			() => true,
			() => false,
		);
	if (!lockTimeoutReset) {
		return "retired";
	}
	if (cancelled) {
		return "cancelled";
	}
	if (deadlineHit) {
		return "deadline";
	}
	if (code === "55P03") {
		return "lock_timeout";
	}
	throw error;
}

/** Bytes an existing index takes, 0 when there is none: what dropping it gives back. */
async function readIndexBytes(
	session: RelationKeyIndexSession,
	name: string,
): Promise<number> {
	try {
		const read = await session.query<{ bytes: string | null }>(
			"SELECT COALESCE(pg_relation_size(to_regclass($1)), 0)::text AS bytes",
			[name],
		);
		const bytes = Number(read.rows[0]?.bytes ?? 0);
		return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
	} catch {
		return 0;
	}
}

function formatBytes(bytes: number): string {
	return `${(bytes / GIB).toFixed(1)} GiB`;
}

function formatDuration(ms: number): string {
	return ms < 120_000
		? `${Math.max(1, Math.round(ms / 1000))} s`
		: `${Math.round(ms / 60_000)} min`;
}

function describe(status: RelationKeyIndexStatus): string {
	return `  ${status.state.padEnd(9)} ${status.index.field.padEnd(24)} ${status.index.name}`;
}

interface RelationKeyProbeMemoryEntry {
	field: string;
	rowsEstimate: number;
	nextAtMs: number;
}

/** A saved timeout is only a bounded reason not to retry; it is never a proof. */
export function relationKeyProbeMemoryForRestart(
	row: { signature: unknown; fields: unknown } | undefined,
	signature: string,
	nowMs: number,
): Map<string, RelationKeyProbeMemoryEntry> {
	const out = new Map<string, RelationKeyProbeMemoryEntry>();
	if (row?.signature !== signature || !Array.isArray(row.fields)) return out;
	for (const item of row.fields) {
		if (!item || typeof item.field !== "string" || !item.field ||
			typeof item.rowsEstimate !== "number" || !Number.isFinite(item.rowsEstimate) || item.rowsEstimate <= 0 ||
			typeof item.nextAtMs !== "number" || !Number.isFinite(item.nextAtMs) ||
			item.nextAtMs <= nowMs || item.nextAtMs > nowMs + UNPROVEN_RECHECK_MAX_MS) continue;
		out.set(item.field, { field: item.field, rowsEstimate: item.rowsEstimate, nextAtMs: item.nextAtMs });
	}
	return out;
}

async function withRelationKeyProbeMemory<T>(client: pg.Client, work: () => Promise<T>): Promise<T | undefined> {
	try {
		await client.query("BEGIN");
		await client.query("SET LOCAL statement_timeout = '2s'");
		await client.query("SET LOCAL lock_timeout = '1s'");
		const result = await work();
		await client.query("COMMIT");
		return result;
	} catch {
		// Optional cache: old or read-only schemas and temporary failures use ordinary proofs.
		await client.query("ROLLBACK").catch(() => undefined);
		return undefined;
	}
}

async function readRelationKeyProbeMemory(client: pg.Client, signature: string) {
	const row = await withRelationKeyProbeMemory(client, async () => {
		const result = await client.query<{ signature: string; fields: unknown }>(
			"SELECT signature, fields FROM postgres_relation_key_probe_memory WHERE id = 1"
		);
		return result.rows[0];
	});
	return relationKeyProbeMemoryForRestart(row, signature, Date.now());
}

async function writeRelationKeyProbeMemory(client: pg.Client, signature: string, fields: readonly RelationKeyProbeMemoryEntry[]) {
	await withRelationKeyProbeMemory(client, () => client.query(
		`INSERT INTO postgres_relation_key_probe_memory (id, signature, fields)
		 VALUES (1, $1, $2::jsonb)
		 ON CONFLICT (id) DO UPDATE SET signature = EXCLUDED.signature, fields = EXCLUDED.fields`,
		[signature, JSON.stringify(fields)]
	));
}

/** Build the missing declared indexes, or (without `apply`) report them. See the file header for what it guarantees. */
export async function buildPostgresRelationKeyIndexes(
	options: RelationKeyIndexBuildOptions,
): Promise<RelationKeyIndexBuildResult> {
	const { log } = options;
	const measureFree = options.freeBytes ?? statfsFreeBytes;
	const result: RelationKeyIndexBuildResult = {
		built: [],
		declared: [],
		exitCode: 0,
		failed: [],
		skipped: [],
	};
	const skip = (
		field: string | null,
		reason: string,
		retryable: boolean,
		rowsEstimate?: number,
		deadlineHitMs?: number,
	) => {
		result.skipped.push({
			field,
			reason,
			retryable,
			...(rowsEstimate === undefined ? {} : { rowsEstimate }),
			...(deadlineHitMs === undefined ? {} : { deadlineMs: deadlineHitMs }),
		});
		log(`skipped${field ? ` ${field}` : ""}: ${reason}`);
	};
	const client = new Client({
		application_name: APPLICATION_NAME,
		connectionString: options.databaseUrl,
	});
	client.on("error", () => undefined);
	await client.connect();
	const session = client as unknown as RelationKeyIndexSession;
	try {
		await client.query("SET statement_timeout = 0");
		await client.query(
			`SET lock_timeout = ${Math.max(0, Math.floor(options.lockTimeoutMs))}`,
		);
		// If this process dies, the server notices the closed connection and ends the build.
		await client
			.query("SET client_connection_check_interval = '5s'")
			.catch(() => undefined);
		const declared = await readDeclaredRelationKeyIndexes(session, options.includeChildKeyIndex);
		result.declared = declared;
		const lock = await client.query(
			"SELECT pg_try_advisory_lock($1, $2) AS locked",
			[...RELATION_KEY_INDEX_BUILD_LOCK],
		);
		if (lock.rows[0]?.locked !== true) {
			skip(
				null,
				"another process is building relationship-key indexes on this database",
				true,
			);
			return { ...result, exitCode: 2 };
		}
		const bootstrap = await client.query(
			"SELECT pg_try_advisory_lock_shared($1, $2) AS locked",
			[...POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK],
		);
		if (bootstrap.rows[0]?.locked !== true) {
			skip(null, "a schema bootstrap is in progress", true);
			return { ...result, exitCode: 2 };
		}

		const wanted = options.fields?.length ? new Set(options.fields) : null;
		const unknown = [...(wanted ?? [])].filter(
			(field) => !declared.some((index) => index.field === field),
		);
		if (unknown.length > 0) {
			log(
				`refused: not a declared relationship foreign key: ${unknown.join(", ")}. Declared: ${declared.map((index) => index.field).join(", ") || "(none)"}.`,
			);
			return { ...result, exitCode: 2 };
		}
		const selected = declared.filter(
			(index) => !wanted || wanted.has(index.field),
		);
		const statuses = await readRelationKeyIndexStatuses(session, selected);
		const todo = statuses.filter((status) => status.state !== "ok");
		let sizes = await readRecordsSizes(session);

		if (!options.apply) {
			log(
				`relationship-key indexes on records (heap ${formatBytes(sizes.heapBytes)}, ${formatBytes(sizes.totalBytes)} in total, ${statuses.length} declared)`,
			);
			for (const status of statuses) {
				log(describe(status));
			}
			if (todo.length === 0) {
				log("nothing to build: every declared index is built as declared.");
				return result;
			}
		}

		let dataDir = options.dataDir ?? process.env.PDPP_PG_DISK_PATH ?? null;
		if (!dataDir) {
			const shown = await client
				.query<{ data_directory: string }>("SHOW data_directory")
				.catch(() => null);
			dataDir = shown?.rows[0]?.data_directory ?? null;
		}
		const memorySignature = declaredRelationKeyIndexesSignature(declared);
		const priorMemory = options.apply && options.unproven !== undefined
			? await readRelationKeyProbeMemory(client, memorySignature)
			: new Map<string, RelationKeyProbeMemoryEntry>();
		const unproven = new Map(options.unproven);
		if (options.resumeUnprovenProbes) {
			for (const [field, entry] of priorMemory) {
				if (!unproven.has(field)) unproven.set(field, entry.rowsEstimate);
			}
		}
		const estimates = await readRelationKeyIndexSpaceEstimates(
			session,
			todo.map((status) => status.index),
			sizes.heapBytes,
			options.scope,
			{ ...options.sample, ...(options.unproven !== undefined ? { unproven } : {}) },
		);
		if (options.apply && !options.signal?.aborted) {
			const next = Date.now() + UNPROVEN_RECHECK_BASE_MS;
			const observed = wanted ? [] : todo.flatMap(({ index }) => {
				const estimate = estimates.get(index.name);
				if (estimate?.kind !== "unknown" || estimate.rowsEstimate === undefined) return [];
				const prior = priorMemory.get(index.field);
				const kept = prior && unproven.get(index.field) === estimate.rowsEstimate;
				return [{
					field: index.field,
					rowsEstimate: estimate.rowsEstimate,
					nextAtMs: kept ? prior.nextAtMs : next,
				}];
			});
			// An explicit selected build ignores and clears prior deferrals.
			await writeRelationKeyProbeMemory(client, memorySignature, observed);
		}
		if (!options.apply) {
			const free = dataDir ? await measureFree(dataDir) : null;
			for (const status of todo) {
				const estimate = estimates.get(status.index.name);
				if (estimate?.kind === "estimated") {
					log(
						`disk: ${status.index.field} is estimated at ${describeEstimate(estimate)}, so at least ${formatBytes(estimate.requiredFreeBytes)} must be free on the data volume when it starts.`,
					);
				} else if (estimate) {
					log(`disk: ${status.index.field}: no estimate: ${estimate.reason}`);
				}
			}
			log(
				free === null
					? "free space: not measurable from here; pass --data-dir=<a path on the database volume> with --apply."
					: `free space: ${formatBytes(free)} on ${dataDir}.`,
			);
			log(
				`report only: nothing was built. Re-run with --apply to build ${todo.length}, one at a time.`,
			);
			return result;
		}

		const pid = Number(
			(await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
				.rows[0]?.pid,
		);
		// A cancel request whose outcome is unknown may still reach this connection's backend, so the connection is
		// ended (the `finally` below) and the pass stops here; the next pass starts on a new one. The partial index, if
		// any, is repaired by that pass.
		const retireConnection = (index: DeclaredRelationKeyIndex): RelationKeyIndexBuildResult => {
			if (options.signal?.aborted) {
				log(`cancelled: ${index.name} is repaired on the next run.`);
				return { ...result, exitCode: 130 };
			}
			skip(
				index.field,
				`a cancel request sent for ${index.name} may have been accepted without an answer, so its connection was retired and the pass ended; the next pass starts on a new connection`,
				true,
			);
			return { ...result, exitCode: 2 };
		};
		for (const status of todo) {
			if (options.signal?.aborted) {
				return { ...result, exitCode: 130 };
			}
			sizes = await readRecordsSizes(session);
			const free = dataDir ? await measureFree(dataDir) : null;
			if (free === null) {
				skip(
					status.index.field,
					"free space on the data volume cannot be measured from here (set PDPP_PG_DISK_PATH to a path on that volume, or run the command with --data-dir); nothing more was started",
					false,
				);
				return { ...result, exitCode: 2 };
			}
			const estimate = estimates.get(status.index.name);
			if (estimate?.kind === "unknown") {
				// The others are sized separately, so one that cannot be sized does not hold them back.
				skip(
					status.index.field,
					estimate.reason,
					estimate.rowsEstimate === undefined,
					estimate.rowsEstimate,
				);
				continue;
			}
			// Another table's index keeps its place under another name; only an index of `records` itself is dropped.
			const replacing =
				status.otherTableSchema === undefined &&
				(status.state === "invalid" || status.state === "different");
			// The index this one replaces is dropped first, so what it takes is free by the time the build needs it.
			const replacedBytes = replacing
				? await readIndexBytes(session, status.index.name)
				: 0;
			if (estimate && free + replacedBytes < estimate.requiredFreeBytes) {
				skip(
					status.index.field,
					`${formatBytes(free)} free on ${dataDir}${replacedBytes > 0 ? `, and ${formatBytes(replacedBytes)} more once ${status.index.name} is dropped` : ""}, below the ${formatBytes(estimate.requiredFreeBytes)} this build is estimated to need (${describeEstimate(estimate)}); nothing more was started`,
					true,
				);
				return { ...result, exitCode: 2 };
			}
			const deadlineMs =
				options.deadlineMs === undefined
					? (options.deadlinesMs?.get(status.index.name) ??
						defaultRelationKeyIndexDeadlineMs(sizes))
					: options.deadlineMs;
			if (
				status.otherTableSchema !== undefined &&
				!(await renameOtherTablesPostgresIndex(client, status.otherTableSchema, status.index.name, log))
			) {
				skip(
					status.index.field,
					`the name ${status.index.name} is taken by an index of another table that this server may not rename`,
					false,
				);
				continue;
			}
			if (replacing) {
				log(
					`dropping ${status.index.name}: ${status.state === "invalid" ? "an earlier build was interrupted and left it invalid" : "it is defined differently from the declaration"}.`,
				);
				// Under the same cancel and deadline as the build: an operator's Ctrl-C, a stop, or the deadline ends a drop
				// that is waiting on an old transaction.
				const dropFailed = await runBounded({
					cancel: options.cancel,
					client,
					databaseUrl: options.databaseUrl,
					deadlineMs,
					pid,
					signal: options.signal,
					sql: dropRelationKeyIndexSql(status.index, { concurrently: true }),
				});
				if (dropFailed.retired) {
					return retireConnection(status.index);
				}
				if (!dropFailed.ok) {
					const error = dropFailed.error;
					if (options.signal?.aborted) {
						log(`cancelled: ${status.index.name} is dropped on the next run.`);
						return { ...result, exitCode: 130 };
					}
					if (dropFailed.deadlineHit) {
						skip(
							status.index.field,
							`dropping ${status.index.name} ran past the deadline of ${formatDuration(deadlineMs ?? 0)} and was cancelled; nothing more was started`,
							true,
							undefined,
							deadlineMs ?? undefined,
						);
						return { ...result, exitCode: 2 };
					}
					// `DROP INDEX CONCURRENTLY` waits for the same open transactions a build does, so a transient
					// one can block it. That is a skip that clears by itself, like the build's own lock wait; any
					// other error is a failure of this index.
					if ((error as { code?: string } | null)?.code === "55P03") {
						skip(
							status.index.field,
							`waited ${Math.round(options.lockTimeoutMs / 1000)} s for open transactions to end before dropping ${status.index.name} and gave up; nothing more was started`,
							true,
						);
						return { ...result, exitCode: 2 };
					}
					const message =
						error instanceof Error ? error.message : String(error);
					result.failed.push({
						error: `dropping ${status.index.name}: ${message}`,
						field: status.index.field,
					});
					log(`failed ${status.index.field}: dropping ${status.index.name}: ${message}`);
					result.exitCode = 1;
					continue;
				}
			}
			log(`building ${status.index.field} (${status.index.name}).`);
			const startedAt = Date.now();
			let outcome: BuildOutcome;
			try {
				outcome = await buildOne({
					cancel: options.cancel,
					cleanupLockTimeoutMs:
						options.cleanupLockTimeoutMs ?? CLEANUP_LOCK_TIMEOUT_MS,
					client,
					databaseUrl: options.databaseUrl,
					deadlineMs,
					index: status.index,
					lockTimeoutMs: options.lockTimeoutMs,
					log,
					pid,
					scope: options.scope,
					signal: options.signal,
				});
			} catch (error) {
				// One index failing must not leave the others unbuilt.
				const message = error instanceof Error ? error.message : String(error);
				result.failed.push({ error: message, field: status.index.field });
				log(`failed ${status.index.field}: ${message}`);
				result.exitCode = 1;
				continue;
			}
			if (outcome === "retired") {
				return retireConnection(status.index);
			}
			if (outcome === "cancelled") {
				log(
					`cancelled: ${status.index.name} is built on the next run.`,
				);
				return { ...result, exitCode: 130 };
			}
			if (outcome === "lock_timeout") {
				skip(
					status.index.field,
					`waited ${Math.round(options.lockTimeoutMs / 1000)} s for open transactions to end and gave up; nothing more was started`,
					true,
				);
				return { ...result, exitCode: 2 };
			}
			if (outcome === "deadline") {
				skip(
					status.index.field,
					`the build ran past its deadline of ${formatDuration(deadlineMs ?? 0)} and was cancelled (the volume is too slow or too busy for it); a later pass tries again with a longer deadline; nothing more was started`,
					true,
					undefined,
					deadlineMs ?? undefined,
				);
				return { ...result, exitCode: 2 };
			}
			const [after] = await readRelationKeyIndexStatuses(session, [
				status.index,
			]);
			if (after?.state !== "ok") {
				result.failed.push({
					error: `finished but reads ${after?.state ?? "unknown"}`,
					field: status.index.field,
				});
				log(
					`failed ${status.index.field}: finished but reads ${after?.state ?? "unknown"}.`,
				);
				result.exitCode = 1;
				continue;
			}
			result.built.push(status.index.field);
			log(
				`built ${status.index.field} in ${Math.round((Date.now() - startedAt) / 1000)} s.`,
			);
		}
		if (result.exitCode === 0 && result.skipped.length > 0) {
			result.exitCode = 2;
		}
		return result;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log(`failed: ${message}`);
		// A failure of the pass itself, not of one index: the empty field says so.
		result.failed.push({ error: message, field: "" });
		return { ...result, exitCode: 1 };
	} finally {
		// Closing the session releases its advisory locks and settings.
		await client.end().catch(() => undefined);
	}
}

/** What the last background pass did, for the deployment diagnostics. */
export interface RelationKeyIndexMaintenanceReceipt {
	readonly built: readonly string[];
	readonly failed: readonly { error: string; field: string }[];
	readonly finished_at: string | null;
	/** Whether the server will try again by itself after a skip that can clear on its own. */
	readonly retry: {
		readonly attempt: number;
		readonly max_attempts: number;
		readonly next_attempt_at: string | null;
		readonly state: "none" | "scheduled" | "exhausted";
	};
	readonly skipped: readonly RelationKeyIndexSkip[];
	readonly state: "building" | "settled";
	readonly trigger: "start" | "manifests_changed" | "retry";
}

let latestReceipt: RelationKeyIndexMaintenanceReceipt | null = null;

/** Forget the receipt (tests, and a storage close). */
/** What the last background pass did (the report adds the live index state to it). */
export function readRelationKeyIndexMaintenanceReceipt(): RelationKeyIndexMaintenanceReceipt | null {
	return latestReceipt;
}

export function resetRelationKeyIndexMaintenanceReceipt(): void {
	latestReceipt = null;
}

export interface RelationKeyIndexMaintainer {
	/** Read the declared set; run a pass only if it differs from the one the last pass saw. Cheap: one catalog read. */
	checkManifests(): Promise<void>;
	/** The first pass, after start-up. */
	runAfterStart(): Promise<void>;
	/** Cancel a build in progress (its partial index is dropped if it can be) and wait briefly for it to end. */
	stop(): Promise<void>;
}

/**
 * The background builder. It runs once after start-up, again when the set of declared indexes changes (a connector
 * installed, updated or removed), and again, with bounded backoff, after a skip that can clear on its own (low disk,
 * open transactions, another builder, a schema bootstrap). Each attempt goes through the build core, so it takes the
 * same advisory lock and checks the disk again. A skip that cannot clear by itself (free space not measurable, a
 * deadline exceeded) and a failure of one index are not retried by themselves (a retryable skip in the same pass still is); all of them are logged and shown in the deployment diagnostics.
 */
export function createPostgresRelationKeyIndexMaintainer({
	databaseUrl,
	includeChildKeyIndex,
	listDeclared,
	log,
	lockTimeoutMs = BACKGROUND_LOCK_TIMEOUT_MS,
	build = buildPostgresRelationKeyIndexes,
	overrides = {},
	retryDelaysMs = DEFAULT_RELATION_KEY_INDEX_RETRY_DELAYS_MS,
	readRowEstimate,
	resumeAfterMs = RESUME_AFTER_RETRIES_MS,
	rowEstimateTimeoutMs = ROW_ESTIMATE_READ_TIMEOUT_MS,
	scope,
}: {
	build?: typeof buildPostgresRelationKeyIndexes;
	databaseUrl: string;
	includeChildKeyIndex?: boolean;
	/** The declared indexes now, read cheaply (through the pool). */
	listDeclared: () => Promise<readonly DeclaredRelationKeyIndex[]>;
	lockTimeoutMs?: number;
	log: (message: string) => void;
	/** The table's row estimate now, read cheaply (through the pool); null when unknown. */
	readRowEstimate?: () => Promise<number | null>;
	/** How long the manifest check waits for `readRowEstimate` before it goes on without it. */
	rowEstimateTimeoutMs?: number;
	/** The build indexes, and samples, every person's rows: install-wide work. */
	scope: SystemScope;
	/** Test seams for the build core. */
	overrides?: Partial<
		Pick<
			RelationKeyIndexBuildOptions,
			| "cleanupLockTimeoutMs"
			| "dataDir"
			| "deadlineMs"
			| "deadlinesMs"
			| "freeBytes"
		>
	>;
	/**
	 * Once the retries have run out after a skip that can clear on its own, the periodic check tries again when this
	 * long has passed since the last attempt, for as long as the indexes are still missing.
	 */
	resumeAfterMs?: number;
	/** Waits before each retry; the quick retries stop when this runs out. */
	retryDelaysMs?: readonly number[];
}): RelationKeyIndexMaintainer {
	// Two different facts, kept apart. What is built: the declared set a pass finished with nothing skipped or failed.
	// What was last attempted for the declared set now: when it may be tried again, or that it never will be until the
	// declared set changes. A declared set that is not the built one is owed. A pass that throws before it returns its
	// declaration still records an attempt, for the set read just before it ran.
	let builtSignature: string | null = null;
	let lastAttempt: {
		retryable: boolean;
		signature: string;
		nextAtMs: number;
	} | null = null;
	// Fields whose proof of absence could not be settled, with the table's row estimate at the attempt. They are passed
	// to every later pass so it does not scan for them again, and they are retried when that estimate moves.
	let unproven = new Map<string, number>();
	// The deadline learned for an index (by name, so by definition) after a build of it ran past one: twice as long each
	// time, one day at most. It is cleared only when that index is built or is no longer declared, never by a skip for
	// another reason. It is kept in memory: a restart goes back to the scaled deadline.
	const learnedDeadlines = new Map<string, number>();
	// When each index that could not be proved empty (by name, so by definition) is looked at again whatever the row count
	// does, and the wait after that look. A newer index gets its first look an hour after it became unproven, whatever
	// an older one's wait has grown to. Dropped once the index is built, settled or no longer declared. Also in memory: a
	// restart looks again at once and starts the backoff over.
	const unprovenRechecks = new Map<
		string,
		{ field: string; intervalMs: number; nextAtMs: number }
	>();
	/** The unproven fields whose look is due now. */
	function dueUnprovenFields(): Set<string> {
		const now = Date.now();
		return new Set(
			[...unprovenRechecks.values()]
				.filter((entry) => entry.nextAtMs <= now && unproven.has(entry.field))
				.map((entry) => entry.field),
		);
	}
	let started = false;
	let controller: AbortController | null = null;
	let inFlight: Promise<void> | null = null;
	let stopped = false;
	let retryTimer: NodeJS.Timeout | null = null;
	let retryAttempt = 0;
	/**
	 * The row-estimate read that has not settled yet. While it is out no check starts another: a reader that never
	 * answers stays one outstanding call, not one more per check. A check that finds one out treats the estimate as unknown.
	 */
	let rowEstimateRead: Promise<number | null> | null = null;
	/** Checks waiting on the estimate, to be let go when the maintainer stops. */
	const stopWaiters = new Set<() => void>();
	function startRowEstimateRead(): Promise<number | null> | null {
		if (!readRowEstimate) {
			return null;
		}
		const reader = readRowEstimate;
		const read: Promise<number | null> = Promise.resolve()
			.then(() => reader())
			.catch(() => null)
			.finally(() => {
				if (rowEstimateRead === read) {
					rowEstimateRead = null;
				}
			});
		rowEstimateRead = read;
		return read;
	}
	/** The estimate, or null (unknown) when a read is already out, the reader is slow, or the maintainer stops. */
	async function readRowEstimateOnce(): Promise<number | null> {
		if (rowEstimateRead || stopped) {
			return null;
		}
		const read = startRowEstimateRead();
		if (!read) {
			return null;
		}
		let giveUp: NodeJS.Timeout | undefined;
		let release: (() => void) | undefined;
		try {
			return await Promise.race([
				read,
				new Promise<null>((resolve) => {
					giveUp = setTimeout(() => resolve(null), rowEstimateTimeoutMs);
					giveUp.unref();
				}),
				new Promise<null>((resolve) => {
					release = () => resolve(null);
					stopWaiters.add(release);
				}),
			]);
		} finally {
			clearTimeout(giveUp);
			if (release) {
				stopWaiters.delete(release);
			}
		}
	}

	function clearRetry() {
		if (retryTimer) {
			clearTimeout(retryTimer);
			retryTimer = null;
		}
	}

	function retryState(
		scheduled: boolean,
		exhausted: boolean,
		nextAt: string | null,
	): RelationKeyIndexMaintenanceReceipt["retry"] {
		return {
			attempt: retryAttempt,
			max_attempts: retryDelaysMs.length,
			next_attempt_at: nextAt,
			state: scheduled ? "scheduled" : exhausted ? "exhausted" : "none",
		};
	}

	/** The declared set now, as a signature; null when it cannot be read. */
	async function readSignature(): Promise<string | null> {
		try {
			return declaredRelationKeyIndexesSignature(await listDeclared());
		} catch {
			return null;
		}
	}

	function pass(trigger: RelationKeyIndexMaintenanceReceipt["trigger"]): Promise<void> {
		if (inFlight || stopped) {
			return inFlight ?? Promise.resolve();
		}
		started = true;
		clearRetry();
		if (trigger !== "retry") {
			retryAttempt = 0;
		}
		// Any pass, whatever started it, carries the looks that are due, and only those: their next look is later whatever
		// this pass does, so one that throws is not repeated at the next check.
		const dueFields = dueUnprovenFields();
		for (const entry of unprovenRechecks.values()) {
			if (dueFields.has(entry.field)) {
				entry.intervalMs = Math.min(UNPROVEN_RECHECK_MAX_MS, entry.intervalMs * 2);
				entry.nextAtMs = Date.now() + entry.intervalMs;
			}
		}
		const own = new AbortController();
		controller = own;
		latestReceipt = {
			built: [],
			failed: [],
			finished_at: null,
			retry: retryState(false, false, null),
			skipped: [],
			state: "building",
			trigger,
		};
		const prefix = (line: string) =>
			log(`[PDPP] relationship-key indexes: ${line}`);
		const run = (async () => {
			// The set this pass is for, read before it runs: a build that throws never returns its own.
			const attemptedSignature = await readSignature();
			try {
				const result = await build({
					apply: true,
					...(includeChildKeyIndex ? { includeChildKeyIndex } : {}),
					databaseUrl,
					lockTimeoutMs,
					log: prefix,
					scope,
					signal: own.signal,
					// A due look scans again: handed what the last pass left unsettled, it would answer without looking.
					unproven: new Map([...unproven].filter(([field]) => !dueFields.has(field))),
					resumeUnprovenProbes: trigger === "start",
					deadlinesMs: new Map(learnedDeadlines),
					...overrides,
				});
				for (const entry of result.skipped) {
					const target = result.declared.find((index) => index.field === entry.field);
					if (target && entry.deadlineMs !== undefined) {
						learnedDeadlines.set(target.name, longerDeadlineMs(entry.deadlineMs));
					}
				}
				for (const field of result.built) {
					const built = result.declared.find((index) => index.field === field);
					if (built) {
						learnedDeadlines.delete(built.name);
					}
				}

				const settledUnproven = new Map(
					result.skipped.flatMap((entry) =>
						entry.field !== null && entry.rowsEstimate !== undefined
							? [[entry.field, entry.rowsEstimate] as const]
							: [],
					),
				);
				// A pass that failed before it declared anything (its catalog read, say) attempted the set read before it ran.
				const passFailed =
					result.failed.some((failure) => failure.field === "") ||
					(result.exitCode !== 0 &&
						result.declared.length === 0 &&
						result.skipped.length === 0 &&
						result.failed.length === 0);
				// A pass that never read the declared list says nothing about what is unsettled: the last good map, and the
				// schedules kept with it, stand.
				if (!(passFailed && result.declared.length === 0)) {
					unproven = settledUnproven;
				}
				// A pass that failed without declaring anything never read its set: the set read before it ran, or the
				// unread sentinel when that read failed too, never the signature of an empty declaration.
				const signature =
					passFailed && result.declared.length === 0
						? (attemptedSignature ?? UNREAD_SIGNATURE)
						: declaredRelationKeyIndexesSignature(result.declared);
				// What was learned holds only for what is declared. Whenever the declared list was read, an empty one
				// included, entries for indexes no longer in it go; a pass that failed before it read the list says nothing.
				if (!(passFailed && result.declared.length === 0)) {
					const declaredNames = new Set(result.declared.map((index) => index.name));
					for (const name of [...learnedDeadlines.keys()]) {
						if (!declaredNames.has(name)) {
							learnedDeadlines.delete(name);
						}
					}
				}
				if (!(passFailed && result.declared.length === 0)) {
					const unprovenNames = new Map<string, string>();
					for (const field of unproven.keys()) {
						const index = result.declared.find((declared) => declared.field === field);
						if (index) {
							unprovenNames.set(index.name, field);
						}
					}
					for (const name of [...unprovenRechecks.keys()]) {
						if (!unprovenNames.has(name)) {
							unprovenRechecks.delete(name);
						}
					}
					for (const [name, field] of unprovenNames) {
						if (!unprovenRechecks.has(name)) {
							unprovenRechecks.set(name, {
								field,
								intervalMs: UNPROVEN_RECHECK_BASE_MS,
								nextAtMs: Date.now() + UNPROVEN_RECHECK_BASE_MS,
							});
						}
					}
				}
				const clean =
					result.exitCode === 0 &&
					result.failed.length === 0 &&
					result.skipped.length === 0;
				// Any skip that can clear on its own is retried, whatever else failed: one index that fails must not leave
				// another, skipped for low disk, waiting for a new declared set.
				const canRetry =
					!stopped && result.skipped.some((skip) => skip.retryable);
				// Quick retries are for skips that clear on their own; a failed pass is looked at again by the periodic check only.
				const periodic = !stopped && (canRetry || passFailed);
				const delay = canRetry ? retryDelaysMs[retryAttempt] : undefined;
				let nextAt: string | null = null;
				if (delay !== undefined) {
					nextAt = new Date(Date.now() + delay).toISOString();
					retryTimer = setTimeout(() => {
						retryTimer = null;
						retryAttempt += 1;
						void pass("retry");
					}, delay);
					retryTimer.unref();
					prefix(
						`will try again in ${formatDuration(delay)} (retry ${retryAttempt + 1} of ${retryDelaysMs.length}).`,
					);
				} else if (periodic) {
					nextAt = new Date(Date.now() + resumeAfterMs).toISOString();
					prefix(
						`no more quick retries after ${retryDelaysMs.length}; it is checked again about every ${formatDuration(resumeAfterMs)} while the indexes are missing, or run the build command.`,
					);
				}
				if (clean) {
					builtSignature = signature;
					lastAttempt = null;
				} else {
					// Retryable: the next attempt is the timer's, or the periodic check's once the interval is up.
					// Not retryable (free space not measurable, a deadline, a failure): only a new declared set tries again.
					lastAttempt = {
						nextAtMs:
							delay !== undefined
								? Date.now() + delay
								: Date.now() + resumeAfterMs,
						retryable: periodic,
						signature,
					};
				}
				latestReceipt = {
					built: result.built,
					failed: result.failed,
					finished_at: new Date().toISOString(),
					retry: retryState(delay !== undefined, periodic && delay === undefined, nextAt),
					skipped: result.skipped,
					state: "settled",
					trigger,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				// A pass that throws (the connection could not be made, say) has attempted the set read before it ran,
				// and that set is still owed: record the attempt and when to look again, so the periodic check does
				// not take a changed set, or a first start-up that never returned one, as a reason to retry at once.
				const looksAgain = !stopped;
				const nextAtMs = Date.now() + resumeAfterMs;
				lastAttempt = {
					nextAtMs,
					retryable: true,
					signature: attemptedSignature ?? UNREAD_SIGNATURE,
				};
				prefix(
					`pass failed: ${message}${looksAgain ? `; it is checked again in about ${formatDuration(resumeAfterMs)}` : ""}`,
				);
				latestReceipt = {
					built: [],
					failed: [{ error: message, field: "" }],
					finished_at: new Date().toISOString(),
					retry: retryState(false, looksAgain, looksAgain ? new Date(nextAtMs).toISOString() : null),
					skipped: [],
					state: "settled",
					trigger,
				};
			}
		})().finally(() => {
			inFlight = null;
			controller = null;
		});
		inFlight = run;
		return run;
	}

	return {
		async checkManifests() {
			if (stopped || inFlight || !started) {
				return;
			}
			const signature = declaredRelationKeyIndexesSignature(
				await listDeclared(),
			);
			if (signature === builtSignature) {
				return;
			}
			// A declared set no pass has attempted is new: build it now. One that was attempted is tried again by this
			// check only when the attempt can clear by itself, and no sooner than the time recorded for it.
			if (
				lastAttempt === null ||
				(lastAttempt.signature !== signature &&
					lastAttempt.signature !== UNREAD_SIGNATURE)
			) {
				await pass("manifests_changed");
				return;
			}
			if (
				lastAttempt.retryable &&
				retryTimer === null &&
				Date.now() >= lastAttempt.nextAtMs
			) {
				await pass("retry");
				return;
			}
			// Indexes that could not be proved empty: a table that has moved might change the answer; and so might the
			// rows that carry a rare key, which can change while the total stays flat, so they are also looked at again
			// on a slow backoff (an hour, doubling, a day at most).
			if (unproven.size > 0) {
				// What is due is known before anything is awaited: a due look starts its pass without reading the row
				// estimate at all, and one pass carries every look that is due.
				if (dueUnprovenFields().size > 0) {
					await pass("retry");
					return;
				}
				// One read at a time, and a reader that never answers is taken as unknown, not waited for.
				const rows = await readRowEstimateOnce();
				const moved =
					rows !== null &&
					[...unproven.values()].some((then) => rowsChangedMaterially(then, rows));
				if (moved) {
					await pass("retry");
				}
			}
		},
		runAfterStart() {
			return pass("start");
		},
		async stop() {
			stopped = true;
			clearRetry();
			controller?.abort();
			for (const release of [...stopWaiters]) {
				release();
			}
			const running = inFlight;
			if (running) {
				await Promise.race([
					running,
					new Promise<void>((resolve) =>
						setTimeout(resolve, STOP_DEADLINE_MS).unref(),
					),
				]);
			}
		},
	};
}

/** What the deployment diagnostics show about the declared indexes on PostgreSQL. */
export interface RelationKeyIndexReport {
	readonly declared_count: number;
	readonly maintenance: RelationKeyIndexMaintenanceReceipt | null;
	readonly missing: readonly {
		readonly field: string;
		readonly index_name: string;
		readonly state: Exclude<RelationKeyIndexState, "ok">;
	}[];
	readonly records_table_bytes: number | null;
}

/** Read which declared indexes are missing. Reads only; the one write is a temporary table that is rolled back. */
export async function readRelationKeyIndexReport(
	session: RelationKeyIndexSession,
): Promise<RelationKeyIndexReport> {
	const declared = await readDeclaredRelationKeyIndexes(session);
	const statuses = await readRelationKeyIndexStatuses(session, declared);
	return {
		declared_count: declared.length,
		maintenance: latestReceipt,
		missing: statuses.flatMap(({ index, state }) =>
			state === "ok"
				? []
				: [{ field: index.field, index_name: index.name, state }],
		),
		records_table_bytes: (await readRecordsSizes(session)).totalBytes,
	};
}
