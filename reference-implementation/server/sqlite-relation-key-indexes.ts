// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Worker } from "node:worker_threads";
import { resolveDatabaseEncryptionKey } from "./sqlite-encryption.ts";
import {
	type DeclaredRelationKeyIndex,
	declaredRelationKeyIndexes,
	declaredRelationKeyIndexesSignature,
	parseCatalogManifests,
	sqliteRecordJsonTextExpression,
} from "./relation-key-index-declarations.ts";

/**
 * Builds the relationship-key indexes on the SQLite `records` table (what they are: relation-key-index-declarations.ts).
 *
 * SQLite has no concurrent index build. `CREATE INDEX` holds the database's one write lock for as long as it runs, and
 * the driver is synchronous, so whoever shares the connection also loses the event loop. A second connection (a worker
 * thread) keeps reads and the event loop free but not writes: a write on the server's connection waits on the lock,
 * and waits with the event loop blocked (nothing else answers, health checks included), until the build ends or the
 * busy timeout (30 s) fails the write. There is no central place to hold the app's writes back without blocking, so
 * the honest bound is the build time itself, and the size of the table decides how a build can be done safely:
 *   - up to `SQLITE_INLINE_BUILD_MAX_ROWS`: on the server's connection, at start-up or later (about one to two seconds);
 *   - up to `SQLITE_WORKER_BUILD_MAX_ROWS`: by a worker thread after start-up. Pages (reads) answer all the while; a
 *     write that lands in the window waits for the rest of it, and the app answers nothing else meanwhile, under two
 *     seconds at most (measured below), against probes that give up after tens of seconds or more;
 *   - above that: once, at start-up, before the server listens, when nothing writes. While the app runs it is not
 *     built, because a write that lands in a window of tens of seconds blocks the whole server and can fail.
 *
 * Measured (better-sqlite3, WAL, local NVMe, one process; a worker built the index while the main connection did an
 * indexed read every 5 ms and a write every 100 ms):
 *
 *   rows        build in a worker   reads meanwhile        a write in the window
 *   1,000,000   1.7 s               unaffected (max 2.5 ms) waited up to 1.5 s
 *   2,000,000   4.6 s               unaffected (max 1.8 ms) waited 4.4 s
 *   3,000,000   19.5 s              fine (max 56 ms)        waited 18.3 s, event loop frozen
 *   8,000,000   44.5 s              fine (max 345 ms)       FAILED "database is locked" after the 30 s busy timeout
 *
 * Built on the main thread, 1,000,000 rows froze the event loop for 2.6 s. Smaller tables (2 KB bodies): 20,000 rows
 * 0.07 s; 100,000 rows 0.56 s; 300,000 rows 2.5 s. The lookup without the index took 0.15 s at 100,000 rows and 7 s at
 * 300,000, and under 10 ms with it.
 */

/** Up to this many rows a build runs on the server's own connection: about a second or two. */
export const SQLITE_INLINE_BUILD_MAX_ROWS = 200_000;

/**
 * Up to this many rows a worker thread builds while the app runs: the size whose measured build, and so the longest a
 * save that lands in it can wait, is under two seconds (1.7 s above). The 30 s busy timeout is not near.
 */
export const SQLITE_WORKER_BUILD_MAX_ROWS = 1_000_000;

/** Conservative seconds per row for one index, for the estimate the start-up log gives (measured: 1.7 to 5.6 microseconds). */
const ESTIMATED_SECONDS_PER_ROW = 8e-6;

/** The slice of a better-sqlite3 handle these functions use. */
export interface SqliteIndexDatabase {
	exec(sql: string): unknown;
	prepare(sql: string): {
		all(...params: unknown[]): unknown[];
		get(...params: unknown[]): unknown;
	};
	/** The database file's path, or `:memory:`. */
	name?: string;
	pragma?(source: string): unknown;
}

export function createSqliteRelationKeyIndexSql(
	index: DeclaredRelationKeyIndex,
): string {
	return `CREATE INDEX ${index.name} ON records (connector_instance_id, stream, ${sqliteRecordJsonTextExpression(index.field)})`;
}

/** SQLite keeps the text of the statement that created an index, so an index is judged by that text. */
function canonicalSql(sql: string): string {
	return sql
		.replace(/\s+/g, " ")
		.replace(/ ?\( ?/g, " (")
		.replace(/ ?, ?/g, ", ")
		.trim();
}

export function readSqliteDeclaredRelationKeyIndexes(
	db: SqliteIndexDatabase,
): DeclaredRelationKeyIndex[] {
	const rows = db
		.prepare("SELECT manifest FROM connectors ORDER BY connector_id")
		.all() as { manifest: string }[];
	return declaredRelationKeyIndexes(parseCatalogManifests(rows));
}

export type SqliteRelationKeyIndexState = "ok" | "missing" | "different";

export function readSqliteRelationKeyIndexStatuses(
	db: SqliteIndexDatabase,
	declared: readonly DeclaredRelationKeyIndex[],
): { index: DeclaredRelationKeyIndex; state: SqliteRelationKeyIndexState }[] {
	const lookup = db.prepare(
		"SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ?",
	);
	return declared.map((index) => {
		const row = lookup.get(index.name) as
			| { sql: string | null; tbl_name: string }
			| undefined;
		if (!row) {
			return { index, state: "missing" };
		}
		const same =
			row.tbl_name === "records" &&
			row.sql !== null &&
			canonicalSql(row.sql) ===
				canonicalSql(createSqliteRelationKeyIndexSql(index));
		return { index, state: same ? "ok" : "different" };
	});
}

/** Rows in `records`, counted no further than `limit` so the count itself stays cheap on a large table. */
function recordsCountUpTo(db: SqliteIndexDatabase, limit: number): number {
	const row = db
		.prepare("SELECT count(*) AS n FROM (SELECT 1 FROM records LIMIT ?)")
		.get(limit) as { n: number };
	return row.n;
}

export interface SqliteRelationKeyIndexOutcome {
	built: string[];
	declared: DeclaredRelationKeyIndex[];
	/** Missing indexes left for the next start: the table is too large to build them while the app runs. */
	deferred: string[];
	/** Missing indexes a worker thread should build (the caller starts it). */
	forWorker: { drop: boolean; index: DeclaredRelationKeyIndex }[];
}

export interface SqliteSettleOptions {
	log: (message: string) => void;
	maxInlineRows?: number;
	maxWorkerRows?: number;
	/** Told when the one-time build before the server listens begins and ends, so Starting can say why it is long. */
	preparing?: { start(): void; stop(): void };
	/**
	 * `start`: before the server listens, when nothing else writes. `running`: while the app serves requests.
	 */
	phase: "start" | "running";
}

function buildInline(
	db: SqliteIndexDatabase,
	todo: readonly { drop: boolean; index: DeclaredRelationKeyIndex }[],
	log: (message: string) => void,
	{ largeTable }: { largeTable: boolean },
): string[] {
	const built: string[] = [];
	// The server's connection keeps sort temporary files in memory; on a large table that is gigabytes.
	const restoreTempStore = largeTable && db.pragma !== undefined;
	if (restoreTempStore) {
		db.pragma?.("temp_store = FILE");
	}
	try {
		for (const { drop, index } of todo) {
			const startedAt = Date.now();
			if (drop) {
				db.exec(`DROP INDEX IF EXISTS ${index.name}`);
			}
			db.exec(createSqliteRelationKeyIndexSql(index));
			built.push(index.field);
			log(
				`[PDPP] relationship-key indexes: built ${index.name} in ${Date.now() - startedAt} ms.`,
			);
		}
	} finally {
		if (restoreTempStore) {
			db.pragma?.("temp_store = MEMORY");
		}
	}
	return built;
}

/**
 * Decide, and for the inline cases do, the build of the missing declared indexes. A differently defined index of a
 * declared name is dropped and rebuilt. An index builds atomically, so there is no half-built state to repair.
 *
 * `start` (before the server listens): up to the inline line, build now; between the lines, hand it to a worker after
 * start-up (`forWorker`); above the worker line, build now and say how long it takes, because this is the only moment
 * a long build cannot block a write.
 * `running`: up to the inline line, build now; up to the worker line, hand it to a worker; above it, leave it for the
 * next start and say why.
 */
export function settleSqliteRelationKeyIndexes(
	db: SqliteIndexDatabase,
	{
		log,
		maxInlineRows = SQLITE_INLINE_BUILD_MAX_ROWS,
		maxWorkerRows = SQLITE_WORKER_BUILD_MAX_ROWS,
		phase,
		preparing,
	}: SqliteSettleOptions,
): SqliteRelationKeyIndexOutcome {
	const declared = readSqliteDeclaredRelationKeyIndexes(db);
	const todo = readSqliteRelationKeyIndexStatuses(db, declared)
		.filter((status) => status.state !== "ok")
		.map((status) => ({
			drop: status.state === "different",
			index: status.index,
		}));
	const outcome: SqliteRelationKeyIndexOutcome = {
		built: [],
		declared,
		deferred: [],
		forWorker: [],
	};
	if (todo.length === 0) {
		return outcome;
	}
	const rows = recordsCountUpTo(db, maxWorkerRows + 1);
	if (rows <= maxInlineRows) {
		outcome.built = buildInline(db, todo, log, { largeTable: false });
		return outcome;
	}
	if (rows <= maxWorkerRows) {
		outcome.forWorker = todo;
		return outcome;
	}
	if (phase === "start") {
		const seconds = Math.ceil(
			rows * ESTIMATED_SECONDS_PER_ROW * todo.length,
		);
		log(
			`[PDPP] relationship-key indexes: building ${todo.length} index(es) on a store of more than ${maxWorkerRows} records before DataConnect starts, once. This takes about ${seconds} s or more; DataConnect shows Starting until it is done.`,
		);
		preparing?.start();
		try {
			outcome.built = buildInline(db, todo, log, { largeTable: true });
		} finally {
			preparing?.stop();
		}
		return outcome;
	}
	outcome.deferred = todo.map(({ index }) => index.field);
	log(
		`[PDPP] relationship-key indexes: ${todo.length} missing; records has more than ${maxWorkerRows} rows, and building them while DataConnect runs would block saves for seconds (tens of seconds on the largest stores) and could fail them. They are built once at the next start.`,
	);
	return outcome;
}

export interface SqliteWorkerBuildInput {
	busyTimeoutMs: number;
	encryptionKey: string | null;
	path: string;
	steps: { drop: boolean; field: string; name: string; sql: string }[];
}

export interface SqliteWorkerBuildResult {
	built: string[];
	failed: { error: string; field: string }[];
}

/**
 * Build indexes on a worker thread's own connection, one after another. The worker file opens the database the way the
 * server does (same driver, same key). Reads on the server's connection continue; see the file header for the writes.
 * The returned handle's `done` settles when the worker ends; `stop` lets no further step start and does not interrupt
 * the one running, because ending a thread in the middle of `CREATE INDEX` would leave its lock held.
 */
export function startSqliteIndexWorker(input: SqliteWorkerBuildInput): {
	done: Promise<SqliteWorkerBuildResult>;
	stop(): void;
} {
	const worker = new Worker(
		new URL("./sqlite-relation-key-index-worker.ts", import.meta.url),
		{ workerData: input },
	);
	worker.unref();
	let stopRequested = false;
	const result: SqliteWorkerBuildResult = { built: [], failed: [] };
	const done = new Promise<SqliteWorkerBuildResult>((resolve) => {
		worker.on(
			"message",
			(message: {
				error?: string;
				field?: string;
				type: "built" | "failed";
			}) => {
				if (message.type === "built" && message.field) {
					result.built.push(message.field);
				} else if (message.type === "failed" && message.field) {
					result.failed.push({
						error: message.error ?? "unknown error",
						field: message.field,
					});
				}
				if (stopRequested) {
					worker.postMessage({ type: "stop" });
				}
			},
		);
		worker.once("error", (error: unknown) => {
			result.failed.push({
				error: error instanceof Error ? error.message : String(error),
				field: "",
			});
			resolve(result);
		});
		worker.once("exit", () => resolve(result));
	});
	return {
		done,
		stop() {
			stopRequested = true;
			worker.postMessage({ type: "stop" });
		},
	};
}

export interface SqliteRelationKeyIndexMaintainer {
	checkManifests(): Promise<void>;
	runAfterStart(): Promise<void>;
	/** No further build starts; one in progress ends on its own. Waits briefly for it. */
	stop(): Promise<void>;
}

const STOP_WAIT_MS = 10_000;

/**
 * The builder while the app runs: one pass after start-up (once the manifests are registered), and another only when
 * the declared set changes. Small tables build on the spot; the middle range builds on a worker thread and the pass
 * resolves when that ends, with the app serving pages meanwhile.
 */
export function createSqliteRelationKeyIndexMaintainer({
	getDb,
	log,
	busyTimeoutMs = 30_000,
	maxInlineRows,
	maxWorkerRows,
}: {
	busyTimeoutMs?: number;
	getDb: () => SqliteIndexDatabase;
	log: (message: string) => void;
	maxInlineRows?: number;
	maxWorkerRows?: number;
}): SqliteRelationKeyIndexMaintainer {
	let lastSignature: string | null = null;
	let inFlight: Promise<void> | null = null;
	let worker: ReturnType<typeof startSqliteIndexWorker> | null = null;
	let stopped = false;

	async function pass(): Promise<void> {
		if (stopped) {
			return;
		}
		const db = getDb();
		const outcome = settleSqliteRelationKeyIndexes(db, {
			log,
			phase: "running",
			...(maxInlineRows === undefined ? {} : { maxInlineRows }),
			...(maxWorkerRows === undefined ? {} : { maxWorkerRows }),
		});
		lastSignature = declaredRelationKeyIndexesSignature(outcome.declared);
		if (outcome.forWorker.length === 0) {
			return;
		}
		const path = db.name;
		if (!path || path === ":memory:") {
			// An in-memory database cannot be opened from another thread.
			log(
				"[PDPP] relationship-key indexes: an in-memory database is built on the spot.",
			);
			buildInline(db, outcome.forWorker, log, { largeTable: false });
			return;
		}
		log(
			`[PDPP] relationship-key indexes: building ${outcome.forWorker.length} index(es) in the background; pages keep answering and a save that lands meanwhile waits for it.`,
		);
		worker = startSqliteIndexWorker({
			busyTimeoutMs,
			encryptionKey: resolveDatabaseEncryptionKey(),
			path,
			steps: outcome.forWorker.map(({ drop, index }) => ({
				drop,
				field: index.field,
				name: index.name,
				sql: createSqliteRelationKeyIndexSql(index),
			})),
		});
		const result = await worker.done;
		worker = null;
		for (const field of result.built) {
			log(
				`[PDPP] relationship-key indexes: built the index for ${field} in the background.`,
			);
		}
		for (const failure of result.failed) {
			log(
				`[PDPP] relationship-key indexes: the background build${failure.field ? ` of ${failure.field}` : ""} failed: ${failure.error}. Reads work without it; it is tried again at the next start.`,
			);
		}
	}

	function run(): Promise<void> {
		if (!inFlight) {
			inFlight = pass().finally(() => {
				inFlight = null;
			});
		}
		return inFlight;
	}

	return {
		async checkManifests() {
			if (stopped || inFlight) {
				return;
			}
			const signature = declaredRelationKeyIndexesSignature(
				readSqliteDeclaredRelationKeyIndexes(getDb()),
			);
			if (lastSignature !== null && signature !== lastSignature) {
				await run();
			}
		},
		runAfterStart() {
			return run();
		},
		async stop() {
			stopped = true;
			worker?.stop();
			const running = inFlight;
			if (running) {
				await Promise.race([
					running,
					new Promise<void>((resolve) =>
						setTimeout(resolve, STOP_WAIT_MS).unref(),
					),
				]);
			}
		},
	};
}
