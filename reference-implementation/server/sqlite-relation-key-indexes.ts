// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
 * thread) keeps reads free but not writes: a save on the server's connection waits on the lock with the event loop held
 * until the build ends or the busy timeout (30 s) fails the save, and how long that is depends on the storage, not on
 * one measurement. So no index is built while the app serves requests, except on a table small enough that the whole
 * build is about a second. The size of `records` decides:
 *   - up to `SQLITE_INLINE_BUILD_MAX_ROWS`: on the server's connection, at start-up or later (about one to two seconds);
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

/** Up to this many rows a build runs on the server's own connection: about a second or two. */
export const SQLITE_INLINE_BUILD_MAX_ROWS = 200_000;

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
}

export interface SqliteSettleOptions {
	log: (message: string) => void;
	maxInlineRows?: number;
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
 * Decide, and do, the build of the missing declared indexes. A differently defined index of a declared name is dropped
 * and rebuilt. An index builds atomically, so there is no half-built state to repair.
 *
 * Up to the inline line, build now, in either phase. Above it, `start` (before the server listens) builds now and says
 * how long it takes, because this is the one moment a long build cannot block a write; `running` leaves it for the next
 * start and says why.
 */
export function settleSqliteRelationKeyIndexes(
	db: SqliteIndexDatabase,
	{
		log,
		maxInlineRows = SQLITE_INLINE_BUILD_MAX_ROWS,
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
	};
	if (todo.length === 0) {
		return outcome;
	}
	const rows = recordsCountUpTo(db, maxInlineRows + 1);
	if (rows <= maxInlineRows) {
		outcome.built = buildInline(db, todo, log, { largeTable: false });
		return outcome;
	}
	if (phase === "start") {
		// The count stopped at the inline line; the estimate uses a floor, and the real count only makes it longer.
		const seconds = Math.ceil(
			rows * ESTIMATED_SECONDS_PER_ROW * todo.length,
		);
		log(
			`[PDPP] relationship-key indexes: building ${todo.length} index(es) on a store of more than ${maxInlineRows} records before DataConnect starts, once. This takes at least ${seconds} s, more on a larger store; DataConnect shows Starting until it is done.`,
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
		`[PDPP] relationship-key indexes: ${todo.length} missing; records has more than ${maxInlineRows} rows, and building them while DataConnect runs would block saves for seconds or more and could fail them. They are built once at the next start.`,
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
	maxInlineRows,
}: {
	getDb: () => SqliteIndexDatabase;
	log: (message: string) => void;
	maxInlineRows?: number;
}): SqliteRelationKeyIndexMaintainer {
	let lastSignature: string | null = null;
	let stopped = false;

	function pass(): void {
		if (stopped) {
			return;
		}
		const outcome = settleSqliteRelationKeyIndexes(getDb(), {
			log,
			phase: "running",
			...(maxInlineRows === undefined ? {} : { maxInlineRows }),
		});
		lastSignature = declaredRelationKeyIndexesSignature(outcome.declared);
	}

	return {
		async checkManifests() {
			if (stopped) {
				return;
			}
			const signature = declaredRelationKeyIndexesSignature(
				readSqliteDeclaredRelationKeyIndexes(getDb()),
			);
			if (lastSignature !== null && signature !== lastSignature) {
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
