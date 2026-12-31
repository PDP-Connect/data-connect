// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { SystemScope } from "./person-scope.ts";
import {
	type DeclaredRelationKeyIndex,
	declaredRelationKeyIndexes,
	declaredRelationKeyIndexesSignature,
	parseCatalogManifests,
	sqliteEventDayExpression,
	sqliteRecordJsonTextExpression,
} from "./relation-key-index-declarations.ts";

/**
 * Builds the relationship-key indexes on the SQLite `records` table (what they are: relation-key-index-declarations.ts).
 *
 * SQLite has no concurrent index build. `CREATE INDEX` holds the database's one write lock for as long as it runs, and
 * the driver is synchronous, so whoever shares the connection also loses the event loop. A second connection (a worker
 * thread) keeps reads free but not writes: a save on the server's connection waits on the lock with the event loop held
 * until the build ends or the busy timeout (30 s) fails the save, and how long that is depends on the storage, not on
 * one measurement. So no index is built while the app serves requests, except on a table small enough that the whole
 * build is about a second. The size of `records` decides:
 *   - up to `SQLITE_INLINE_BUILD_MAX_ROWS` rows times the indexes to build (one index over 200,000 rows, or ten over
 *     20,000): on the server's connection, at start-up or later (about one to two seconds in all);
 *   - above that: once, at start-up, before the server listens, when nothing writes. The owner sees "Starting" with the
 *     note "Preparing your records" (preparing-records-marker.ts) while it runs. While the app runs it is not built;
 *     the next start does it.
 *
 * Measured (better-sqlite3, WAL, local NVMe, one process), building the index on a second connection while the main
 * connection did an indexed read every 5 ms and a write every 100 ms:
 *
 *   rows        build time   reads meanwhile        a write in the window
 *   1,000,000   1.7 s        unaffected (max 2.5 ms) waited up to 1.5 s
 *   2,000,000   4.6 s        unaffected (max 1.8 ms) waited 4.4 s
 *   3,000,000   19.5 s       fine (max 56 ms)        waited 18.3 s, event loop frozen
 *   8,000,000   44.5 s       fine (max 345 ms)       FAILED "database is locked" after the 30 s busy timeout
 *
 * Built on the main thread, 1,000,000 rows froze the event loop for 2.6 s. Smaller tables (2 KB bodies): 20,000 rows
 * 0.07 s; 100,000 rows 0.56 s; 300,000 rows 2.5 s. The lookup without the index took 0.15 s at 100,000 rows and 7 s at
 * 300,000, and under 10 ms with it. A build at start-up costs the owner those seconds once; a background build would
 * risk a frozen or failed save for a gain of the same seconds, so there is none.
 */

/**
 * Up to this much work, in rows times the indexes to build, a build runs on the server's own connection: about a second
 * or two. One index counts the rows of the table; ten indexes count ten times that, since each is a pass over them.
 */
export const SQLITE_INLINE_BUILD_MAX_ROWS = 200_000;

/**
 * And up to this many bytes of database times the indexes to build: each index is a pass over the file's pages, and a
 * table of large bodies reads far more per row than the row line assumes (the 300,000 rows of 2 KB bodies measured below,
 * 600 MB, took 2.5 s). Rows under their line but bytes over this build at start-up, or not while the app runs, like a
 * table over the row line.
 */
export const SQLITE_INLINE_BUILD_MAX_BYTES = 1024 ** 3;

/**
 * The most row-by-index work a start-up build takes on: one index over a million rows is one million. At the slowest
 * rate measured (5.6 microseconds a row) this is about 560 s, inside the 600 s start-up limit of the hosted reference
 * service; beyond it the build is left alone and the log says so.
 */
export const SQLITE_START_BUILD_MAX_ROW_INDEXES = 100_000_000;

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
	const expression = index.eventDay ? sqliteEventDayExpression(index.field) : sqliteRecordJsonTextExpression(index.field);
	const where = index.eventDay ? ` WHERE ${expression} IS NOT NULL` : "";
	return `CREATE INDEX ${index.name} ON records (connector_instance_id, stream, ${expression})${where}`;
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

/**
 * Rows in `records` across every person, counted no further than `limit` so the count itself stays cheap on a large
 * table. Install-wide on purpose: it decides how an index over the whole table is built.
 */
function recordsCountUpTo(
	db: SqliteIndexDatabase,
	limit: number,
	scope: SystemScope,
): number {
	if (scope.kind !== "system") {
		throw new TypeError("counting every person's records needs an install-wide scope");
	}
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
}

export interface SqliteSettleOptions {
	log: (message: string) => void;
	maxInlineBytes?: number;
	maxInlineRows?: number;
	/** See `SQLITE_START_BUILD_MAX_ROW_INDEXES`. */
	maxStartRowIndexes?: number;
	/** Told when the one-time build before the server listens begins and ends, so Starting can say why it is long. */
	preparing?: { start(): void; stop(): void };
	/**
	 * `start`: before the server listens, when nothing else writes. `running`: while the app serves requests.
	 */
	phase: "start" | "running";
	/** The build is install-wide: it indexes every person's rows. */
	scope: SystemScope;
}

/** The size of the database file, from its page count and page size: a measure of what an index build reads. */
function databaseBytes(db: SqliteIndexDatabase): number {
	const count = db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined;
	const size = db.prepare("PRAGMA page_size").get() as { page_size?: number } | undefined;
	return Number(count?.page_count ?? 0) * Number(size?.page_size ?? 0);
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
 * Decide, and do, the build of the missing declared indexes. A differently defined index of a declared name is dropped
 * and rebuilt. An index builds atomically, so there is no half-built state to repair.
 *
 * Up to the inline line (rows times the indexes to build), build now, in either phase. Above it, `start` (before the
 * server listens) builds now unless rows times indexes passes the start-up bound, and says how long it takes, because this is the one moment a long build cannot block a write; `running` leaves it for the next
 * start and says why.
 */
export function settleSqliteRelationKeyIndexes(
	db: SqliteIndexDatabase,
	{
		log,
		maxInlineBytes = SQLITE_INLINE_BUILD_MAX_BYTES,
		maxInlineRows = SQLITE_INLINE_BUILD_MAX_ROWS,
		maxStartRowIndexes = SQLITE_START_BUILD_MAX_ROW_INDEXES,
		phase,
		preparing,
		scope,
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
	};
	if (todo.length === 0) {
		return outcome;
	}
	// The work is rows times the indexes to build, since each index is a pass over the table. Counted no further than
	// the decision needs: a running app only asks whether the work is inside the inline line, start-up whether it is
	// inside its own bound.
	const countLimit =
		Math.floor(
			(phase === "start"
				? Math.max(maxInlineRows, maxStartRowIndexes)
				: maxInlineRows) / todo.length,
		) + 1;
	const rows = recordsCountUpTo(db, countLimit, scope);
	// The start-up bound is applied first, so a small table with very many indexes cannot slip under the inline line.
	if (phase === "start" && rows * todo.length > maxStartRowIndexes) {
		outcome.deferred = todo.map(({ index }) => index.field);
		log(
			`[PDPP] relationship-key indexes: ${todo.length} missing, and records has more than ${Math.floor(maxStartRowIndexes / todo.length)} rows, too many to build ${todo.length === 1 ? "it" : "them"} before DataConnect starts without passing the platform's start-up limit. Reads work without ${todo.length === 1 ? "it" : "them"}. A store this large belongs on PostgreSQL.`,
		);
		return outcome;
	}
	const bytes = databaseBytes(db);
	const overBytes = bytes * todo.length > maxInlineBytes;
	if (rows * todo.length <= maxInlineRows && !overBytes) {
		outcome.built = buildInline(db, todo, log, { largeTable: false });
		return outcome;
	}
	// What puts the build past the inline line: its rows, or the bytes those rows take.
	const them = todo.length === 1 ? "it" : "them";
	const size =
		rows * todo.length > maxInlineRows
			? `records has more than ${Math.floor(maxInlineRows / todo.length)} rows for ${them}`
			: `the database is about ${Math.round(bytes / 1024 ** 2)} MiB (over ${Math.floor(maxInlineBytes / todo.length / 1024 ** 2)} MiB for ${them}), and its large records make each index a long pass`;
	if (phase === "start") {
		const seconds = Math.ceil(
			rows * ESTIMATED_SECONDS_PER_ROW * todo.length,
		);
		log(
			`[PDPP] relationship-key indexes: building ${todo.length} index(es) before DataConnect starts, once, because ${size}. This takes at least ${seconds} s, more on a larger store; DataConnect shows Starting until it is done.`,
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
		`[PDPP] relationship-key indexes: ${todo.length} missing; ${size}, and building ${them} while DataConnect runs would block saves for seconds or more and could fail them. They are reconsidered at the next start; a very large store may remain deferred.`,
	);
	return outcome;
}

export interface SqliteRelationKeyIndexMaintainer {
	checkManifests(): Promise<void>;
	runAfterStart(): Promise<void>;
	/** No further pass starts. */
	stop(): Promise<void>;
}

/**
 * The builder while the app runs: one pass after start-up (once the manifests are registered), and another only when
 * the declared set changes. A pass builds on the spot when the table is small and otherwise leaves the build for the
 * next start (see the file header). Each pass is synchronous on the server's connection and about a second at most.
 */
export function createSqliteRelationKeyIndexMaintainer({
	getDb,
	log,
	maxInlineBytes,
	maxInlineRows,
	scope,
}: {
	getDb: () => SqliteIndexDatabase;
	log: (message: string) => void;
	maxInlineBytes?: number;
	maxInlineRows?: number;
	/** The build is install-wide: it indexes every person's rows. */
	scope: SystemScope;
}): SqliteRelationKeyIndexMaintainer {
	// The declared set a pass finished with. A pass that throws (a lock, a full disk) never sets it, so the next
	// check, five minutes on, tries again instead of waiting for a restart. A deferred pass does finish: it is not
	// retried until the declared set changes.
	let settledSignature: string | null = null;
	let started = false;
	let stopped = false;

	function pass(): void {
		if (stopped) {
			return;
		}
		started = true;
		const outcome = settleSqliteRelationKeyIndexes(getDb(), {
			log,
			phase: "running",
			scope,
			...(maxInlineBytes === undefined ? {} : { maxInlineBytes }),
			...(maxInlineRows === undefined ? {} : { maxInlineRows }),
		});
		settledSignature = declaredRelationKeyIndexesSignature(outcome.declared);
	}

	return {
		async checkManifests() {
			if (stopped) {
				return;
			}
			const signature = declaredRelationKeyIndexesSignature(
				readSqliteDeclaredRelationKeyIndexes(getDb()),
			);
			if (started && signature !== settledSignature) {
				pass();
			}
		},
		async runAfterStart() {
			pass();
		},
		async stop() {
			stopped = true;
		},
	};
}
