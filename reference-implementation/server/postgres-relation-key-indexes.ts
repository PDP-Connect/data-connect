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
export const DEFAULT_HEADROOM_PERCENT = 100;
/** How long the background build waits to start, or to get past an open transaction, before it gives the attempt up. */
export const BACKGROUND_LOCK_TIMEOUT_MS = 30_000;

/** How long a cancelled or timed-out build waits to drop its partial index before leaving it for the next run. */
const CLEANUP_LOCK_TIMEOUT_MS = 5000;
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
 * (`pg_relation_size`, which leaves out TOAST and indexes). The index holds three of a row's columns for the rows that
 * carry the field, which is less than the row itself, and the sort files can reach about the size of the index, so the
 * heap size covers both for any percent of 100 or more.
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
		indisvalid: boolean;
		name: string;
		on_records: boolean;
	}>(
		`SELECT c.relname AS name, i.indisvalid, i.indisready,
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
		const same =
			row.on_records &&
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

type BuildOutcome = "built" | "cancelled" | "lock_timeout";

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
	index,
	lockTimeoutMs,
	log,
	pid,
	signal,
}: {
	cleanupLockTimeoutMs: number;
	client: pg.Client;
	databaseUrl: string;
	index: DeclaredRelationKeyIndex;
	lockTimeoutMs: number;
	log: (line: string) => void;
	pid: number;
	signal: AbortSignal | undefined;
}): Promise<BuildOutcome> {
	// An abort that lands before the statement reaches the server has nothing to cancel, so ask again until it ends.
	const cancelNow = () => void cancelBackend(databaseUrl, pid);
	const retry = setInterval(() => {
		if (signal?.aborted) {
			cancelNow();
		}
	}, CANCEL_RETRY_MS);
	signal?.addEventListener("abort", cancelNow, { once: true });
	try {
		await client.query(
			createRelationKeyIndexSql(index, { concurrently: true }),
		);
		return "built";
	} catch (error) {
		const code = (error as { code?: string }).code;
		const cancelled = code === "57014" || signal?.aborted === true;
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
		if (code === "55P03") {
			return "lock_timeout";
		}
		throw error;
	} finally {
		clearInterval(retry);
		signal?.removeEventListener("abort", cancelNow);
	}
}

function formatBytes(bytes: number): string {
	return `${(bytes / GIB).toFixed(1)} GiB`;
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
	const skip = (field: string | null, reason: string) => {
		result.skipped.push({ field, reason });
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
			);
			return { ...result, exitCode: 2 };
		}
		const bootstrap = await client.query(
			"SELECT pg_try_advisory_lock_shared($1, $2) AS locked",
			[...POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK],
		);
		if (bootstrap.rows[0]?.locked !== true) {
			skip(null, "a schema bootstrap is in progress");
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
				);
				return { ...result, exitCode: 2 };
			}
			if (free < budget) {
				skip(
					status.index.field,
					`${formatBytes(free)} free on ${dataDir}, below the headroom of ${formatBytes(budget)}; nothing more was started`,
				);
				return { ...result, exitCode: 2 };
			}
			if (status.state === "invalid" || status.state === "different") {
				log(
					`dropping ${status.index.name}: ${status.state === "invalid" ? "an earlier build was interrupted and left it invalid" : "it is defined differently from the declaration"}.`,
				);
				await client.query(
					dropRelationKeyIndexSql(status.index, { concurrently: true }),
				);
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
		log(`failed: ${error instanceof Error ? error.message : String(error)}`);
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
	readonly skipped: readonly RelationKeyIndexSkip[];
	readonly state: "building" | "settled";
	readonly trigger: "start" | "manifests_changed";
}

let latestReceipt: RelationKeyIndexMaintenanceReceipt | null = null;

/** Forget the receipt (tests, and a storage close). */
export function resetRelationKeyIndexMaintenanceReceipt(): void {
	latestReceipt = null;
}

export interface RelationKeyIndexMaintainer {
	/** Read the declared set; run a pass only if it differs from the one the last pass saw. Cheap: one catalog read. */
	checkManifests(): Promise<void>;
	/** The first pass, after start-up. */
	runAfterStart(): Promise<void>;
	/** Cancel a build in progress (its partial index is dropped) and wait briefly for it to end. */
	stop(): Promise<void>;
}

/**
 * The background builder. It runs once after start-up and again only when the set of declared indexes changes (a
 * connector installed, updated or removed); never on a timer of its own. A pass that skips (disk short, long
 * transactions, another process building) is not retried until the declared set changes or the server restarts, and
 * says why in the log and in the deployment diagnostics.
 */
export function createPostgresRelationKeyIndexMaintainer({
	databaseUrl,
	listDeclared,
	log,
	lockTimeoutMs = BACKGROUND_LOCK_TIMEOUT_MS,
	build = buildPostgresRelationKeyIndexes,
	overrides = {},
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
			"cleanupLockTimeoutMs" | "dataDir" | "freeBytes" | "headroomPercent"
		>
	>;
}): RelationKeyIndexMaintainer {
	let lastSignature: string | null = null;
	let controller: AbortController | null = null;
	let inFlight: Promise<void> | null = null;
	let stopped = false;

	function pass(trigger: "start" | "manifests_changed"): Promise<void> {
		if (inFlight || stopped) {
			return inFlight ?? Promise.resolve();
		}
		const own = new AbortController();
		controller = own;
		latestReceipt = {
			built: [],
			failed: [],
			finished_at: null,
			skipped: [],
			state: "building",
			trigger,
		};
		const prefix = (line: string) =>
			log(`[PDPP] relationship-key indexes: ${line}`);
		const run = (async () => {
			try {
				const result = await build({
					apply: true,
					databaseUrl,
					lockTimeoutMs,
					log: prefix,
					signal: own.signal,
					...overrides,
				});
				lastSignature = declaredRelationKeyIndexesSignature(result.declared);
				latestReceipt = {
					built: result.built,
					failed: result.failed,
					finished_at: new Date().toISOString(),
					skipped: result.skipped,
					state: "settled",
					trigger,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				prefix(`pass failed: ${message}`);
				latestReceipt = {
					built: [],
					failed: [{ error: message, field: "" }],
					finished_at: new Date().toISOString(),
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
			if (stopped || inFlight) {
				return;
			}
			const signature = declaredRelationKeyIndexesSignature(
				await listDeclared(),
			);
			if (lastSignature !== null && signature !== lastSignature) {
				await pass("manifests_changed");
			}
		},
		runAfterStart() {
			return pass("start");
		},
		async stop() {
			stopped = true;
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
