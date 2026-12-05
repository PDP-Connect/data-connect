// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { statfs } from "node:fs/promises";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import pg from "pg";
import { POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK } from "./postgres-storage.ts";
import {
	type DeclaredRelationKeyIndex,
	declaredRelationKeyIndexes,
	declaredRelationKeyIndexesSignature,
	parseCatalogManifests,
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
 *   - before each build checks the free space on the data volume against a headroom of the table's size, and skips with
 *     the reason when it is short or cannot be measured;
 *   - judges an index by its definition (`pg_get_indexdef`), not its name, and drops and rebuilds one that is invalid
 *     (an interrupted build) or defined differently;
 *   - on cancel or failure drops the partial index it started.
 */

/** Both builders share one lock; it sits in the namespace of the other index locks. */
export const RELATION_KEY_INDEX_BUILD_LOCK = [482_571, 155] as const;

const GIB = 1024 ** 3;
const HEADROOM_FLOOR_BYTES = GIB;
/** Free space required on the data volume, as a share of `pg_relation_size(records)`; see `relationKeyIndexDiskBudgetBytes`. */
export const DEFAULT_HEADROOM_PERCENT = 200;
/** How long the background build waits to start, or to get past an open transaction, before it gives the attempt up. */
export const BACKGROUND_LOCK_TIMEOUT_MS = 30_000;

/** How long a cancelled or timed-out build waits to drop its partial index before leaving it for the next run. */
const CLEANUP_LOCK_TIMEOUT_MS = 5000;

/**
 * The slowest read rate a healthy build is assumed to sustain. A `CREATE INDEX CONCURRENTLY` reads the table twice, so a
 * build that has run longer than `heap / 25 MB/s` (floor 10 minutes) is on a volume too slow or too busy to finish in
 * reasonable time, and is cancelled instead of competing for I/O indefinitely.
 */
const DEADLINE_ASSUMED_BYTES_PER_SECOND = 25 * 1024 ** 2;
const DEADLINE_FLOOR_MS = 10 * 60_000;

/** The background build's deadline for a table of this heap size: see `DEADLINE_ASSUMED_BYTES_PER_SECOND`. */
export function defaultRelationKeyIndexDeadlineMs(heapBytes: number): number {
	return Math.max(
		DEADLINE_FLOOR_MS,
		Math.ceil(heapBytes / DEADLINE_ASSUMED_BYTES_PER_SECOND) * 1000,
	);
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

export function createRelationKeyIndexSql(
	index: DeclaredRelationKeyIndex,
	{ concurrently }: { concurrently: boolean },
): string {
	const expression = postgresRecordJsonTextExpression(index.field);
	return `CREATE INDEX ${concurrently ? "CONCURRENTLY " : ""}${index.name} ON records (connector_instance_id, stream, ${expression}) WHERE ${expression} IS NOT NULL`;
}

export function dropRelationKeyIndexSql(
	index: DeclaredRelationKeyIndex,
	{ concurrently }: { concurrently: boolean },
): string {
	return `DROP INDEX ${concurrently ? "CONCURRENTLY " : ""}IF EXISTS ${index.name}`;
}

/**
 * The free space a build needs on the data volume: the larger of 1 GiB and `percent` of the heap size of `records`
 * (`pg_relation_size`, which leaves out TOAST and indexes), twice the heap by default. The heap is a proxy: the index
 * holds three of a row's columns (two of them text keys) for the rows that carry the field, which can be most of a
 * heap's size (a 6 GiB index on a 10 GiB heap), and the build needs the index and sort files of about the same size
 * beside it, so one heap's worth is not enough and two is. It is still an estimate, not a measure of key widths.
 */
export function relationKeyIndexDiskBudgetBytes(
	heapBytes: number,
	percent: number = DEFAULT_HEADROOM_PERCENT,
): number {
	return Math.max(HEADROOM_FLOOR_BYTES, Math.ceil((heapBytes * percent) / 100));
}

/** One connection's `query`: a client checked out of a pool, or a dedicated client. */
export interface RelationKeyIndexSession {
	query<Row = Record<string, unknown>>(
		text: string,
		values?: unknown[],
	): Promise<{ rowCount: number | null; rows: Row[] }>;
}

/** The installed connectors' declared indexes, read from the catalog table. */
export async function readDeclaredRelationKeyIndexes(
	session: RelationKeyIndexSession,
): Promise<DeclaredRelationKeyIndex[]> {
	const { rows } = await session.query<{ manifest: string }>(
		"SELECT manifest::text AS manifest FROM connectors ORDER BY connector_id",
	);
	return declaredRelationKeyIndexes(parseCatalogManifests(rows));
}

/**
 * `ok`: valid and built exactly as declared. `missing`: no index of that name. `invalid`: an interrupted concurrent
 * build. `different`: an index of that name with another definition or on another table.
 */
export type RelationKeyIndexState = "ok" | "missing" | "invalid" | "different";

export interface RelationKeyIndexStatus {
	readonly index: DeclaredRelationKeyIndex;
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
	const found = await session.query<{
		definition: string;
		indisready: boolean;
		indisunique: boolean;
		indisvalid: boolean;
		name: string;
		on_records: boolean;
	}>(
		`SELECT c.relname AS name, i.indisvalid, i.indisready, i.indisunique,
            i.indrelid = to_regclass('records') AS on_records,
            pg_get_indexdef(i.indexrelid) AS definition
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])`,
		[declared.map((index) => index.name)],
	);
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
		if (!(row.indisvalid && row.indisready)) {
			return { index, state: "invalid" };
		}
		// The declared indexes are plain; a unique index of the same name and columns enforces something else.
		const same =
			row.on_records &&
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
	/**
	 * Where free space is measured: any path on the database's data volume. Default: `PDPP_PG_DISK_PATH`, else the
	 * server's `data_directory` setting. A process that cannot see that volume cannot measure it, and then skips.
	 */
	dataDir?: string | null;
	databaseUrl: string;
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
	headroomPercent?: number;
	/** 0 waits as long as open transactions last (the operator's run); a number gives an attempt up after that long. */
	lockTimeoutMs: number;
	log: (line: string) => void;
	/** Aborting cancels the build in progress and drops its partial index. */
	signal?: AbortSignal;
}

export interface RelationKeyIndexSkip {
	field: string | null;
	reason: string;
	/** True when the cause can clear on its own (space freed, a lock released), so a later pass may succeed. */
	retryable: boolean;
}

export interface RelationKeyIndexBuildResult {
	built: string[];
	/** Declared indexes, as they were when the run started (empty when it never got that far). */
	declared: DeclaredRelationKeyIndex[];
	exitCode: 0 | 1 | 2 | 130;
	failed: { error: string; field: string }[];
	skipped: RelationKeyIndexSkip[];
}

/** Cancel the backend running the build, from a second short connection; the build's own connection stays usable. */
async function cancelBackend(databaseUrl: string, pid: number): Promise<void> {
	const canceller = new Client({
		application_name: `${APPLICATION_NAME}_cancel`,
		connectionString: databaseUrl,
	});
	canceller.on("error", () => undefined);
	try {
		await canceller.connect();
		await canceller.query("SELECT pg_cancel_backend($1)", [pid]);
	} catch {
		// The next retry asks again.
	} finally {
		await canceller.end().catch(() => undefined);
	}
}

type BuildOutcome = "built" | "cancelled" | "deadline" | "lock_timeout";

/**
 * One `CREATE INDEX CONCURRENTLY`. On cancel or failure it leaves a partial (invalid) index, which this tries to drop. The
 * drop waits for the same open transactions the build waited for, so it gets its own short bound: if it cannot drop
 * the index in time, the invalid index stays, is neither used by reads nor harmful, and the next run drops and
 * rebuilds it (`invalid` is a state of `readRelationKeyIndexStatuses`).
 */
async function buildOne({
	cleanupLockTimeoutMs,
	client,
	databaseUrl,
	deadlineMs,
	index,
	lockTimeoutMs,
	log,
	pid,
	signal,
}: {
	cleanupLockTimeoutMs: number;
	client: pg.Client;
	databaseUrl: string;
	deadlineMs: number | null;
	index: DeclaredRelationKeyIndex;
	lockTimeoutMs: number;
	log: (line: string) => void;
	pid: number;
	signal: AbortSignal | undefined;
}): Promise<BuildOutcome> {
	// An abort or a deadline that lands before the statement reaches the server has nothing to cancel, so ask again
	// until it ends.
	let deadlineHit = false;
	const cancelNow = () => void cancelBackend(databaseUrl, pid);
	const retry = setInterval(() => {
		if (signal?.aborted || deadlineHit) {
			cancelNow();
		}
	}, CANCEL_RETRY_MS);
	const deadlineTimer =
		deadlineMs === null
			? null
			: setTimeout(() => {
					deadlineHit = true;
					cancelNow();
				}, deadlineMs);
	signal?.addEventListener("abort", cancelNow, { once: true });
	const stopAsking = () => {
		clearInterval(retry);
		if (deadlineTimer) {
			clearTimeout(deadlineTimer);
		}
		signal?.removeEventListener("abort", cancelNow);
	};
	try {
		await client.query(
			createRelationKeyIndexSql(index, { concurrently: true }),
		);
		return "built";
	} catch (error) {
		// The build is over; a late cancel must not hit the cleanup that follows.
		stopAsking();
		const code = (error as { code?: string }).code;
		const aborted = signal?.aborted === true;
		const cancelled = aborted || (code === "57014" && !deadlineHit);
		// Whatever stopped the build may have left an invalid index of this name; leave nothing behind if it can be done.
		await client.query(
			`SET lock_timeout = ${Math.max(1, Math.floor(cleanupLockTimeoutMs))}`,
		);
		try {
			await client.query(dropRelationKeyIndexSql(index, { concurrently: true }));
		} catch {
			log(
				`could not drop the partial index ${index.name} in time; it stays invalid and the next run drops it and builds again.`,
			);
		} finally {
			await client
				.query(`SET lock_timeout = ${Math.max(0, Math.floor(lockTimeoutMs))}`)
				.catch(() => undefined);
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
	} finally {
		stopAsking();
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
	const skip = (field: string | null, reason: string, retryable: boolean) => {
		result.skipped.push({ field, reason, retryable });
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
		const declared = await readDeclaredRelationKeyIndexes(session);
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
		const percent = options.headroomPercent ?? DEFAULT_HEADROOM_PERCENT;
		if (!options.apply) {
			const budget = relationKeyIndexDiskBudgetBytes(sizes.heapBytes, percent);
			const free = dataDir ? await measureFree(dataDir) : null;
			log(
				`disk: free space on the data volume must be at least ${formatBytes(budget)} (the larger of 1 GiB and ${percent}% of the heap size of records), checked before each index.`,
			);
			log(
				free === null
					? "free space: not measurable from here; pass --data-dir=<a path on the database volume> with --apply."
					: `free space: ${formatBytes(free)} on ${dataDir}: ${free >= budget ? "enough" : "NOT enough"} for one build.`,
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
		for (const status of todo) {
			if (options.signal?.aborted) {
				return { ...result, exitCode: 130 };
			}
			sizes = await readRecordsSizes(session);
			const budget = relationKeyIndexDiskBudgetBytes(sizes.heapBytes, percent);
			const free = dataDir ? await measureFree(dataDir) : null;
			if (free === null) {
				skip(
					status.index.field,
					"free space on the data volume cannot be measured from here (set PDPP_PG_DISK_PATH to a path on that volume, or run the command with --data-dir); nothing more was started",
					false,
				);
				return { ...result, exitCode: 2 };
			}
			if (free < budget) {
				skip(
					status.index.field,
					`${formatBytes(free)} free on ${dataDir}, below the headroom of ${formatBytes(budget)}; nothing more was started`,
					true,
				);
				return { ...result, exitCode: 2 };
			}
			if (status.state === "invalid" || status.state === "different") {
				log(
					`dropping ${status.index.name}: ${status.state === "invalid" ? "an earlier build was interrupted and left it invalid" : "it is defined differently from the declaration"}.`,
				);
				try {
					await client.query(
						dropRelationKeyIndexSql(status.index, { concurrently: true }),
					);
				} catch (error) {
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
					cleanupLockTimeoutMs:
						options.cleanupLockTimeoutMs ?? CLEANUP_LOCK_TIMEOUT_MS,
					client,
					databaseUrl: options.databaseUrl,
					deadlineMs:
						options.deadlineMs === undefined
							? defaultRelationKeyIndexDeadlineMs(sizes.heapBytes)
							: options.deadlineMs,
					index: status.index,
					lockTimeoutMs: options.lockTimeoutMs,
					log,
					pid,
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
					`the build ran past its deadline of ${formatDuration(options.deadlineMs ?? defaultRelationKeyIndexDeadlineMs(sizes.heapBytes))} and was cancelled (the volume is too slow or too busy for it); it is not retried until the declared set changes or the server restarts; nothing more was started`,
					false,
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
 * deadline exceeded) and a failure are not retried; all of them are logged and shown in the deployment diagnostics.
 */
export function createPostgresRelationKeyIndexMaintainer({
	databaseUrl,
	listDeclared,
	log,
	lockTimeoutMs = BACKGROUND_LOCK_TIMEOUT_MS,
	build = buildPostgresRelationKeyIndexes,
	overrides = {},
	retryDelaysMs = DEFAULT_RELATION_KEY_INDEX_RETRY_DELAYS_MS,
	resumeAfterMs = RESUME_AFTER_RETRIES_MS,
}: {
	build?: typeof buildPostgresRelationKeyIndexes;
	databaseUrl: string;
	/** The declared indexes now, read cheaply (through the pool). */
	listDeclared: () => Promise<readonly DeclaredRelationKeyIndex[]>;
	lockTimeoutMs?: number;
	log: (message: string) => void;
	/** Test seams for the build core. */
	overrides?: Partial<
		Pick<
			RelationKeyIndexBuildOptions,
			| "cleanupLockTimeoutMs"
			| "dataDir"
			| "deadlineMs"
			| "freeBytes"
			| "headroomPercent"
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
	let started = false;
	let controller: AbortController | null = null;
	let inFlight: Promise<void> | null = null;
	let stopped = false;
	let retryTimer: NodeJS.Timeout | null = null;
	let retryAttempt = 0;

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
					databaseUrl,
					lockTimeoutMs,
					log: prefix,
					signal: own.signal,
					...overrides,
				});
				// A pass that failed before it declared anything (its catalog read, say) attempted the set read before it ran.
				const passFailed =
					result.failed.some((failure) => failure.field === "") ||
					(result.exitCode !== 0 &&
						result.declared.length === 0 &&
						result.skipped.length === 0 &&
						result.failed.length === 0);
				// A pass that failed without declaring anything never read its set: the set read before it ran, or the
				// unread sentinel when that read failed too, never the signature of an empty declaration.
				const signature =
					passFailed && result.declared.length === 0
						? (attemptedSignature ?? UNREAD_SIGNATURE)
						: declaredRelationKeyIndexesSignature(result.declared);
				const clean =
					result.exitCode === 0 &&
					result.failed.length === 0 &&
					result.skipped.length === 0;
				const canRetry =
					!stopped &&
					result.failed.length === 0 &&
					result.skipped.some((skip) => skip.retryable);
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
			}
		},
		runAfterStart() {
			return pass("start");
		},
		async stop() {
			stopped = true;
			clearRetry();
			controller?.abort();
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
