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
 * the driver is synchronous, so it also holds the process's event loop. There is no safe way to do it "in the
 * background" on the connection the server uses; a second connection (a worker thread) would hold the write lock the
 * same way and make the server's writers wait out their busy timeout. So the build is a choice of moment:
 *   - at start-up, before the server listens, for any size: nothing else is running, so nothing waits and nothing
 *     fails, and the cost is a one-time delay of the start. The records table already gets its other indexes this way
 *     (`buildSqliteSchema`).
 *   - later (a connector installed or updated while the app runs), only when the table is at most
 *     `SQLITE_INLINE_BUILD_MAX_ROWS` rows. A larger table waits for the next start, and the log says so.
 *
 * Measured (better-sqlite3, WAL, local NVMe, one process, 2 KB JSON bodies; `CREATE INDEX` on `(connector_instance_id,
 * stream, json_extract(record_json, ...))` over rows of two streams): 20,000 rows 0.07 s; 100,000 rows 0.56 s; 300,000
 * rows 2.5 s; 1,000,000 rows of 200 B 3.5 s; 30,000 rows of 20 KB 0.53 s. About 3.5 to 8 microseconds a row, so the
 * 200,000-row line is about 0.7 to 1.7 seconds. The same lookup without the index took 0.15 s at 100,000 rows and 7 s
 * at 300,000, and with it under 10 ms.
 */

/** Above this many rows a build is not started while the app is running: it takes more than about a second or two. */
export const SQLITE_INLINE_BUILD_MAX_ROWS = 200_000;

/** The slice of a better-sqlite3 handle these functions use. */
export interface SqliteIndexDatabase {
	exec(sql: string): unknown;
	prepare(sql: string): {
		all(...params: unknown[]): unknown[];
		get(...params: unknown[]): unknown;
	};
}

export function createSqliteRelationKeyIndexSql(
	index: DeclaredRelationKeyIndex,
): string {
	return `CREATE INDEX ${index.name} ON records (connector_instance_id, stream, ${sqliteRecordJsonTextExpression(index.field)})`;
}

/** SQLite keeps the text of the statement that created an index, so an index is judged by that text. */
function canonicalSql(sql: string): string {
	return sql.replace(/\s+/g, " ").replace(/ ?\( ?/g, " (").replace(/ ?, ?/g, ", ").trim();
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
	/** Missing indexes left for the next start because the table is larger than a running app builds on. */
	deferred: string[];
	declared: DeclaredRelationKeyIndex[];
}

/**
 * Build the missing declared indexes. `allowLarge` is true at start-up, before the server listens (any size), and false
 * once it is running (at most `SQLITE_INLINE_BUILD_MAX_ROWS` rows). A differently defined index of a declared name is
 * dropped and rebuilt. An index builds atomically, so there is no half-built state to repair.
 */
export function settleSqliteRelationKeyIndexes(
	db: SqliteIndexDatabase,
	{
		allowLarge,
		log,
		maxInlineRows = SQLITE_INLINE_BUILD_MAX_ROWS,
	}: {
		allowLarge: boolean;
		log: (message: string) => void;
		maxInlineRows?: number;
	},
): SqliteRelationKeyIndexOutcome {
	const declared = readSqliteDeclaredRelationKeyIndexes(db);
	const todo = readSqliteRelationKeyIndexStatuses(db, declared).filter(
		(status) => status.state !== "ok",
	);
	const outcome: SqliteRelationKeyIndexOutcome = {
		built: [],
		declared,
		deferred: [],
	};
	if (todo.length === 0) {
		return outcome;
	}
	const rows = recordsCountUpTo(db, maxInlineRows + 1);
	if (!allowLarge && rows > maxInlineRows) {
		outcome.deferred = todo.map((status) => status.index.field);
		log(
			`[PDPP] relationship-key indexes: ${todo.length} missing; records has more than ${maxInlineRows} rows, so building them would hold the database's write lock for seconds while the app runs. They are built at the next start.`,
		);
		return outcome;
	}
	for (const { index, state } of todo) {
		const startedAt = Date.now();
		if (state === "different") {
			db.exec(`DROP INDEX IF EXISTS ${index.name}`);
		}
		db.exec(createSqliteRelationKeyIndexSql(index));
		outcome.built.push(index.field);
		log(
			`[PDPP] relationship-key indexes: built ${index.name} in ${Date.now() - startedAt} ms.`,
		);
	}
	return outcome;
}

/**
 * The builder while the app runs: one pass after start-up (once the manifests are registered), and another only when
 * the declared set changes. Each builds synchronously and only on a table of at most `SQLITE_INLINE_BUILD_MAX_ROWS`.
 */
export function createSqliteRelationKeyIndexMaintainer({
	getDb,
	log,
}: {
	getDb: () => SqliteIndexDatabase;
	log: (message: string) => void;
}): { checkManifests(): void; runAfterStart(): void } {
	let lastSignature: string | null = null;
	return {
		runAfterStart() {
			const { declared } = settleSqliteRelationKeyIndexes(getDb(), {
				allowLarge: false,
				log,
			});
			lastSignature = declaredRelationKeyIndexesSignature(declared);
		},
		checkManifests() {
			const db = getDb();
			const signature = declaredRelationKeyIndexesSignature(
				readSqliteDeclaredRelationKeyIndexes(db),
			);
			if (lastSignature !== null && signature !== lastSignature) {
				settleSqliteRelationKeyIndexes(db, { allowLarge: false, log });
				lastSignature = signature;
			}
		},
	};
}
