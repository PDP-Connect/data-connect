// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The SQLite side of the relationship-key indexes (what they are and why: server/relation-key-index-declarations.ts).
 *
 * SQLite cannot build an index without holding its one write lock, so the build is a choice of moment: any size at
 * start-up, before the server listens; while the app runs, only on a table small enough to take a second or two. These
 * tests cover that choice, that the statement the server sends for `expand[]=` uses the index once it exists (the
 * plan, not wall-clock time), and that an index of the declared name with another
 * definition is rebuilt.
 */

import { scopeFor } from "./helpers/scope-for.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { systemScope } from "../server/person-scope.ts";
import {
	createPreparingRecordsMarker,
	PREPARING_RECORDS_MESSAGE,
} from "../server/preparing-records-marker.ts";
import {
	__setSqlitePrepareObserverForTest,
	closeDb,
	getDb,
	initDb,
} from "../server/db.ts";
import { getRecord, ingestRecord } from "../server/records.ts";
import { relationKeyIndexName } from "../server/relation-key-index-declarations.ts";
import {
	createSqliteRelationKeyIndexMaintainer,
	readSqliteDeclaredRelationKeyIndexes,
	readSqliteRelationKeyIndexStatuses,
	SQLITE_INLINE_BUILD_MAX_ROWS,
	settleSqliteRelationKeyIndexes,
} from "../server/sqlite-relation-key-indexes.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

function relationshipManifest(
	connectorId: string,
	foreignKey: string,
	parentStream = "messages",
	childStream = "message_bodies",
) {
	return withFixtureSourceDeclaration(
		{
			capabilities: { human_interaction: [] },
			connector_id: connectorId,
			display_name: "Relationship key index test",
			manifest_uri: `https://registry.pdpp.dev/connectors/${connectorId}`,
			protocol_version: "0.1.0",
			streams: [
				{
					consent_time_field: "received_at",
					cursor_field: "received_at",
					name: parentStream,
					primary_key: ["id"],
					query: { expand: [{ name: childStream }] },
					relationships: [
						{
							cardinality: "has_one",
							foreign_key: foreignKey,
							name: childStream,
							stream: childStream,
						},
					],
					schema: {
						properties: {
							id: { type: "string" },
							[foreignKey]: { type: "string" },
							received_at: { format: "date-time", type: "string" },
						},
						required: ["id"],
						type: "object",
					},
					selection: { fields: true, resources: false },
					semantics: "append_only",
				},
				{
					consent_time_field: "received_at",
					cursor_field: "received_at",
					name: childStream,
					primary_key: ["id"],
					relationships: [
						{
							cardinality: "has_one",
							foreign_key: foreignKey,
							name: "parent",
							stream: parentStream,
						},
					],
					schema: {
						properties: {
							body_text: { type: "string" },
							id: { type: "string" },
							[foreignKey]: { type: "string" },
							received_at: { format: "date-time", type: "string" },
						},
						required: ["id", foreignKey],
						type: "object",
					},
					selection: { fields: true, resources: false },
					semantics: "append_only",
				},
			],
			version: "1.0.0",
		},
		{ sourceId: `https://registry.pdpp.dev/connectors/${connectorId}` },
	);
}

const scope = systemScope("test: build the declared indexes");

test("the SQLite inline build line is 200,000 rows", () => {
	assert.equal(SQLITE_INLINE_BUILD_MAX_ROWS, 200_000);
});

test("SQLite: the declared index is built at start-up, used by the expansion, and rebuilt when defined differently", async (t) => {
	const connectorId = `sqlite_relkey_${Date.now()}`;
	const parentStream = "messages";
	const childStream = "message_bodies";
	const manifest = relationshipManifest(connectorId, "message_id");
	const grant = {
		streams: [
			{ fields: ["id", "received_at"], name: parentStream },
			{
				fields: ["id", "message_id", "body_text", "received_at"],
				name: childStream,
			},
		],
	};
	initDb(":memory:");
	const seen = new Set<string>();
	__setSqlitePrepareObserverForTest((text) => seen.add(text));
	t.after(() => {
		__setSqlitePrepareObserverForTest(null);
		closeDb();
	});
	await registerConnector(manifest);
	await ingestRecord(connectorId, {
		data: { id: "m_target", received_at: "2026-02-01T00:00:00Z" },
		key: "m_target",
		stream: parentStream,
	});
	await ingestRecord(connectorId, {
		data: {
			body_text: "the body",
			id: "b_target",
			message_id: "m_target",
			received_at: "2026-02-01T00:00:00Z",
		},
		key: "b_target",
		stream: childStream,
	});
	const db = getDb();
	const instance = db
		.prepare(
			"SELECT DISTINCT connector_instance_id AS id FROM records WHERE connector_id = ?",
		)
		.get(connectorId) as { id: string };
	const fill = db.prepare(
		`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at)
     VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
	);
	db.exec("BEGIN");
	for (let n = 1; n <= 5000; n += 1) {
		fill.run(
			connectorId,
			instance.id,
			childStream,
			`b_${n}`,
			JSON.stringify({
				body_text: "x".repeat(200),
				id: `b_${n}`,
				message_id: `m_${n}`,
			}),
		);
	}
	db.exec("COMMIT");

	const indexName = relationKeyIndexName("message_id");
	const logged: string[] = [];
	const log = (line: string) => logged.push(line);

	/**
	 * Plans the statement `expand[]=message_bodies` sends. Statements are observed the first time the server prepares
	 * them, so they accumulate in `seen`; placeholders are bound to nothing, which a plan does not need.
	 *
	 * `filter[message_id]=` on SQLite sends no statement that reads the foreign key: request filters run in JavaScript
	 * over the streamed rows of the stream (records.ts, "Request filters run in JS after SQL"), so no index can serve
	 * that route on SQLite. The test checks it still returns the right child, and that the statement carries no
	 * foreign-key predicate for an index to serve (the day it does, this assertion is the prompt to plan it).
	 */
	const planExpansion = async () => {
		await getRecord(scopeFor("owner_local"), connectorId, parentStream, "m_target", grant, manifest, {
			expand: "message_bodies",
		});
		const record = await getRecord(
			scopeFor("owner_local"),
			connectorId,
			parentStream,
			"m_target",
			grant,
			manifest,
			{},
		);
		assert.match(JSON.stringify(record), /m_target/);
		const reading = [...seen].filter(
			(text) => text.includes("FROM records") && text.includes(`$."message_id"`),
		);
		const expansion = reading.filter((text) => text.includes("IN (?)"));
		assert.equal(expansion.length, 1, "one statement reads children by key");
		assert.equal(
			reading.length,
			1,
			"no other statement carries a foreign-key predicate",
		);
		const [text] = expansion;
		// The plan below prepares its own statement, which is not one of the server's.
		__setSqlitePrepareObserverForTest(null);
		const placeholders = (text?.match(/\?/g) ?? []).length;
		const plan = db
			.prepare(`EXPLAIN QUERY PLAN ${text}`)
			.all(...new Array(placeholders).fill("x")) as { detail: string }[];
		__setSqlitePrepareObserverForTest((statement) => seen.add(statement));
		return plan.map((row) => row.detail).join(" | ");
	};

	await t.test("without the index the expansion does not use it", async () => {
		assert.ok(!(await planExpansion()).includes(indexName));
		assert.deepEqual(
			readSqliteRelationKeyIndexStatuses(
				db,
				readSqliteDeclaredRelationKeyIndexes(db),
			).map((status) => status.state),
			["missing"],
		);
	});

	await t.test("past the start-up bound on rows times indexes, even start-up leaves the build, with no Preparing note, and says to use PostgreSQL", () => {
		const markerEvents: string[] = [];
		const preparing = {
			start() {
				markerEvents.push("start");
			},
			stop() {
				markerEvents.push("stop");
			},
		};
		logged.length = 0;
		const result = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineRows: 100,
			maxStartRowIndexes: 100,
			phase: "start",
			preparing,
			scope,
		});
		assert.deepEqual(result.built, []);
		assert.deepEqual(result.deferred, ["message_id"]);
		assert.deepEqual(markerEvents, [], "nothing is built, so nothing is announced");
		assert.match(logged.join("\n"), /PostgreSQL/);
		assert.equal(
			db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(indexName),
			undefined,
		);
		logged.length = 0;
	});

	await t.test("large bodies under the row line are left for start-up while running, and built at start-up with the Preparing note", () => {
		const markerEvents: string[] = [];
		const preparing = {
			start() {
				markerEvents.push("start");
			},
			stop() {
				markerEvents.push("stop");
			},
		};
		logged.length = 0;
		// Few rows, well under the row line, but the file's pages are more than the byte line allows.
		const running = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineBytes: 4096,
			maxInlineRows: 1_000_000,
			phase: "running",
			scope,
		});
		assert.deepEqual(running.built, [], "a running app does not build what would hold the write lock for long");
		assert.deepEqual(running.deferred, ["message_id"]);
		assert.match(logged.join("\n"), /bytes|MiB|MB/);
		assert.equal(
			db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(indexName),
			undefined,
		);
		const atStart = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineBytes: 4096,
			maxInlineRows: 1_000_000,
			phase: "start",
			preparing,
			scope,
		});
		assert.deepEqual(atStart.built, ["message_id"]);
		assert.deepEqual(markerEvents, ["start", "stop"]);
		db.exec(`DROP INDEX ${indexName}`);
		logged.length = 0;
	});

	await t.test("a running app counts rows only up to the inline line, not up to the start-up bound", () => {
		const limits: unknown[] = [];
		const watched = new Proxy(db, {
			get(target, property, receiver) {
				if (property !== "prepare") {
					return Reflect.get(target, property, receiver);
				}
				return (sql: string) => {
					const statement = target.prepare(sql);
					if (!/FROM \(SELECT 1 FROM records LIMIT \?\)/.test(sql)) {
						return statement;
					}
					return {
						...statement,
						get: (...args: unknown[]) => {
							limits.push(args[0]);
							return statement.get(...args);
						},
						run: statement.run.bind(statement),
						all: statement.all.bind(statement),
					};
				};
			},
		});
		settleSqliteRelationKeyIndexes(watched as typeof db, {
			log,
			maxInlineRows: 100,
			maxStartRowIndexes: 100_000_000,
			phase: "running",
			scope,
		});
		assert.deepEqual(limits, [101], "bounded by the inline line plus one");
		logged.length = 0;
	});

	await t.test("above the inline line, a running app leaves the build for the next start and says why; start-up builds it, with the Preparing note", () => {
		const markerDir = mkdtempSync(join(tmpdir(), "pdpp-marker-"));
		const markerPath = join(markerDir, "pdpp.sqlite.preparing-records");
		const real = createPreparingRecordsMarker(markerPath);
		const markerEvents: string[] = [];
		const preparing = {
			start() {
				real.start();
				markerEvents.push(
					existsSync(markerPath)
						? `start:${readFileSync(markerPath, "utf8").trim()}`
						: "start:missing",
				);
			},
			stop() {
				real.stop();
				markerEvents.push(existsSync(markerPath) ? "stop:left" : "stop:gone");
			},
		};
		const deferred = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineRows: 100,
			phase: "running",
			preparing,
			scope,
		});
		assert.deepEqual(deferred.built, []);
		assert.deepEqual(deferred.deferred, ["message_id"]);
		assert.equal(markerEvents.length, 0, "a deferral does not say Preparing");
		assert.match(logged.join("\n"), /would block saves/);
		assert.match(logged.join("\n"), /reconsidered at the next start; a very large store may remain deferred/);
		assert.equal(
			db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(indexName),
			undefined,
		);
		logged.length = 0;
		const built = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineRows: 100,
			phase: "start",
			preparing,
			scope,
		});
		assert.deepEqual(built.built, ["message_id"]);
		assert.deepEqual(
			markerEvents,
			[`start:${PREPARING_RECORDS_MESSAGE}`, "stop:gone"],
			"the owner is told why Starting is long while the build runs, and the note is gone after",
		);
		rmSync(markerDir, { recursive: true });
		assert.match(logged.join("\n"), /before DataConnect starts, once/);
		assert.match(logged.join("\n"), /shows Starting/);
		assert.deepEqual(
			settleSqliteRelationKeyIndexes(db, { log, phase: "start", scope }).built,
			[],
			"a second pass has nothing to do",
		);
	});

	await t.test("the expansion uses the index", async () => {
		assert.match(
			await planExpansion(),
			new RegExp(`USING INDEX ${indexName}`),
		);
	});

	await t.test("an index of the declared name with another definition is dropped and rebuilt", () => {
		db.exec(`DROP INDEX ${indexName}`);
		db.exec(`CREATE INDEX ${indexName} ON records (record_key)`);
		assert.deepEqual(
			readSqliteRelationKeyIndexStatuses(
				db,
				readSqliteDeclaredRelationKeyIndexes(db),
			).map((status) => status.state),
			["different"],
		);
		const result = settleSqliteRelationKeyIndexes(db, {
			log,
			phase: "start",
			scope,
		});
		assert.deepEqual(result.built, ["message_id"]);
		assert.deepEqual(
			readSqliteRelationKeyIndexStatuses(
				db,
				readSqliteDeclaredRelationKeyIndexes(db),
			).map((status) => status.state),
			["ok"],
		);
	});

	await t.test("the running-app builder builds once after start, and again only when the declared set changes", async () => {
		db.exec(`DROP INDEX ${indexName}`);
		const builds: string[] = [];
		const maintainer = createSqliteRelationKeyIndexMaintainer({
			getDb: () => db,
			scope,
			log: (line) => {
				if (/built idx_/.test(line)) {
					builds.push(line);
				}
			},
		});
		await maintainer.checkManifests();
		assert.equal(builds.length, 0, "nothing runs before the first pass");
		await maintainer.runAfterStart();
		assert.equal(builds.length, 1);
		await maintainer.checkManifests();
		await maintainer.checkManifests();
		assert.equal(builds.length, 1, "an unchanged declared set runs nothing");
		await registerConnector(
			relationshipManifest(
				`${connectorId}_two`,
				"account_id",
				"accounts",
				"account_rows",
			),
		);
		await maintainer.checkManifests();
		assert.equal(builds.length, 2, "a changed declared set builds the new index");
		assert.match(builds[1] ?? "", new RegExp(relationKeyIndexName("account_id")));
		await maintainer.checkManifests();
		assert.equal(builds.length, 2);
	});
});

function seedRecords(db: ReturnType<typeof getDb>, connectorId: string, stream: string, count: number) {
	const instance = db
		.prepare(
			"SELECT DISTINCT connector_instance_id AS id FROM records WHERE connector_id = ?",
		)
		.get(connectorId) as { id: string };
	const fill = db.prepare(
		`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at)
     VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
	);
	db.exec("BEGIN");
	for (let n = 1; n <= count; n += 1) {
		fill.run(connectorId, instance.id, stream, `s_${n}`, JSON.stringify({ id: `s_${n}` }));
	}
	db.exec("COMMIT");
}

test("SQLite: the inline and start-up bounds count rows times the indexes to build", async (t) => {
	initDb(":memory:");
	t.after(() => closeDb());
	const stamp = Date.now();
	const keys = ["a", "b", "c", "d", "e", "f"];
	for (const [n, key] of keys.entries()) {
		await registerConnector(
			relationshipManifest(`sqlite_bound_${stamp}_${n}`, `${key}_id`, `parents_${n}`, `children_${n}`),
		);
	}
	await ingestRecord(`sqlite_bound_${stamp}_0`, {
		data: { id: "p_1", received_at: "2026-02-01T00:00:00Z" },
		key: "p_1",
		stream: "parents_0",
	});
	const db = getDb();
	seedRecords(db, `sqlite_bound_${stamp}_0`, "children_0", 40);
	const logged: string[] = [];
	const log = (line: string) => logged.push(line);
	const states = () =>
		readSqliteRelationKeyIndexStatuses(db, readSqliteDeclaredRelationKeyIndexes(db)).map(
			(status) => status.state,
		);
	assert.deepEqual(states(), keys.map(() => "missing"));

	await t.test("a running app does not build six indexes over 41 rows when the inline line is 100 rows times indexes", () => {
		const result = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineRows: 100,
			phase: "running",
			scope,
		});
		assert.deepEqual(result.built, []);
		assert.equal(result.deferred.length, 6);
		assert.deepEqual(states(), keys.map(() => "missing"));
	});

	await t.test("start-up applies its own bound before the inline line: 41 rows times six indexes passes 200", () => {
		const preparingEvents: string[] = [];
		const result = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineRows: 100,
			maxStartRowIndexes: 200,
			phase: "start",
			preparing: {
				start: () => preparingEvents.push("start"),
				stop: () => preparingEvents.push("stop"),
			},
			scope,
		});
		assert.deepEqual(result.built, []);
		assert.equal(result.deferred.length, 6);
		assert.deepEqual(preparingEvents, []);
		assert.deepEqual(states(), keys.map(() => "missing"));
	});

	await t.test("inside the line, all six are built on the spot", () => {
		const result = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineRows: 300,
			phase: "running",
			scope,
		});
		assert.equal(result.built.length, 6);
		assert.deepEqual(states(), keys.map(() => "ok"));
	});
});

test("SQLite: a first pass that throws is tried again by the next check, not left until a restart", async (t) => {
	initDb(":memory:");
	t.after(() => closeDb());
	const connectorId = `sqlite_throw_${Date.now()}`;
	await registerConnector(relationshipManifest(connectorId, "message_id"));
	await ingestRecord(connectorId, {
		data: { id: "m_1", received_at: "2026-02-01T00:00:00Z" },
		key: "m_1",
		stream: "messages",
	});
	const db = getDb();
	let failures = 1;
	const flaky = new Proxy(db, {
		get(target, property, receiver) {
			if (property !== "exec") {
				return Reflect.get(target, property, receiver);
			}
			return (sql: string) => {
				if (/CREATE INDEX/i.test(sql) && failures > 0) {
					failures -= 1;
					throw new Error("database is locked");
				}
				return target.exec(sql);
			};
		},
	});
	const builds: string[] = [];
	const maintainer = createSqliteRelationKeyIndexMaintainer({
		getDb: () => flaky as typeof db,
		log: (line) => {
			if (/built idx_/.test(line)) {
				builds.push(line);
			}
		},
		scope,
	});
	await assert.rejects(maintainer.runAfterStart(), /database is locked/);
	assert.equal(builds.length, 0);
	await maintainer.checkManifests();
	assert.equal(builds.length, 1, "the next check built what the first pass could not");
	await maintainer.checkManifests();
	assert.equal(builds.length, 1, "built: nothing is owed");
});
