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

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { registerConnector } from "../server/auth.ts";
import { SqliteDriver } from "../server/sqlite-driver.ts";
import { openSqliteDatabase } from "../server/sqlite-encryption.ts";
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
import { getRecord, ingestRecord, queryRecords } from "../server/records.ts";
import { relationKeyIndexName } from "../server/relation-key-index-declarations.ts";
import {
	createSqliteRelationKeyIndexMaintainer,
	readSqliteDeclaredRelationKeyIndexes,
	readSqliteRelationKeyIndexStatuses,
	SQLITE_INLINE_BUILD_MAX_ROWS,
	SQLITE_WORKER_BUILD_MAX_ROWS,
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

test("the SQLite inline build line is 200,000 rows, and a worker builds only up to 1,000,000", () => {
	assert.equal(SQLITE_INLINE_BUILD_MAX_ROWS, 200_000);
	// A save that lands during a worker build waits for it with the event loop held (the driver is synchronous), so the
	// worker line is the size whose measured wait is under two seconds; above it the build runs once at start-up.
	assert.equal(SQLITE_WORKER_BUILD_MAX_ROWS, 1_000_000);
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
		await getRecord(connectorId, parentStream, "m_target", grant, manifest, {
			expand: "message_bodies",
		});
		const record = await getRecord(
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

	await t.test("between the two lines, both phases hand the build to a worker instead of building on the spot", () => {
		for (const phase of ["start", "running"] as const) {
			const outcome = settleSqliteRelationKeyIndexes(db, {
				log,
				maxInlineRows: 100,
				maxWorkerRows: 100_000,
				phase,
			});
			assert.deepEqual(outcome.built, []);
			assert.deepEqual(outcome.deferred, []);
			assert.deepEqual(
				outcome.forWorker.map((step) => step.index.field),
				["message_id"],
			);
		}
		assert.equal(
			db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(indexName),
			undefined,
		);
	});

	await t.test("above the worker line, a running app leaves the build for the next start and says why; start-up builds it", () => {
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
			maxWorkerRows: 1000,
			phase: "running",
			preparing,
		});
		assert.deepEqual(deferred.built, []);
		assert.deepEqual(deferred.deferred, ["message_id"]);
		assert.equal(markerEvents.length, 0, "a deferral does not say Preparing");
		assert.match(logged.join("\n"), /would block saves/);
		assert.match(logged.join("\n"), /once at the next start/);
		assert.equal(
			db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(indexName),
			undefined,
		);
		logged.length = 0;
		const built = settleSqliteRelationKeyIndexes(db, {
			log,
			maxInlineRows: 100,
			maxWorkerRows: 1000,
			phase: "start",
			preparing,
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
			settleSqliteRelationKeyIndexes(db, { log, phase: "start" }).built,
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

async function bigSqliteStore(t: TestContext) {
	const dataDir = mkdtempSync(join(tmpdir(), "pdpp-relkey-sqlite-"));
	const connectorId = `sqlite_relkey_big_${Date.now()}`;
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
	initDb(join(dataDir, "pdpp.sqlite"));
	t.after(() => {
		closeDb();
		rmSync(dataDir, { force: true, recursive: true });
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
	// Above SQLITE_INLINE_BUILD_MAX_ROWS, so building it on the server's connection would hold the loop and the write lock.
	const fillerRows = SQLITE_INLINE_BUILD_MAX_ROWS + 50_000;
	db.exec(
		`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${fillerRows})
     INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at)
     SELECT '${connectorId}', '${instance.id}', '${childStream}', 'b_' || i,
            json_object('id', 'b_' || i, 'message_id', 'm_' || i, 'body_text', 'x'), '2026-01-01T00:00:00Z'
       FROM n`,
	);
	const indexName = relationKeyIndexName("message_id");
	const present = () =>
		db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(indexName) !==
		undefined;
	assert.equal(present(), false);

	return {
		childStream,
		connectorId,
		databasePath: join(dataDir, "pdpp.sqlite"),
		db,
		grant,
		indexName,
		manifest,
		present,
	};
}

test("SQLite: a store above the inline line is indexed by a background worker while pages keep answering", async (t) => {
	const { childStream, connectorId, db, grant, manifest, present } =
		await bigSqliteStore(t);
	let maintainer: ReturnType<typeof createSqliteRelationKeyIndexMaintainer> | null =
		null;
	t.after(async () => {
		await maintainer?.stop?.();
	});
	const logged: string[] = [];
	maintainer = createSqliteRelationKeyIndexMaintainer({
		getDb: () => db,
		log: (line) => logged.push(line),
	});
	const building = maintainer.runAfterStart();
	let settled = false;
	void building.then(() => {
		settled = true;
	});
	assert.equal(present(), false, "the start of the pass returns before the index exists");
	// Pages are reads; they answer on the server's own connection while the worker holds the write lock.
	let answeredWhileBuilding = 0;
	while (!settled) {
		const page = (await queryRecords(
			connectorId,
			childStream,
			grant,
			{ filter: { message_id: "m_target" }, limit: 10 },
			manifest,
		)) as { data: { id: string }[] };
		assert.deepEqual(
			page.data.map((row) => row.id),
			["b_target"],
		);
		if (!settled) {
			answeredWhileBuilding += 1;
		}
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	await building;
	assert.ok(answeredWhileBuilding > 0, "a page answered while the index was building");
	assert.equal(present(), true, `built: ${logged.join(" | ")}`);
	assert.match(logged.join("\n"), /background/);
});

test("SQLite: a save that lands while the worker builds waits for it, within a bound, and the app answers right after", async (t) => {
	const { childStream, connectorId, databasePath, db, present } =
		await bigSqliteStore(t);
	let maintainer: ReturnType<typeof createSqliteRelationKeyIndexMaintainer> | null =
		null;
	// A second connection that never waits for a lock: it sees the write lock only while the worker holds it.
	const probe = openSqliteDatabase(SqliteDriver, databasePath, 0, {});
	const workerHoldsWriteLock = () => {
		try {
			probe.exec("BEGIN IMMEDIATE");
			probe.exec("ROLLBACK");
			return false;
		} catch (error) {
			return /busy|locked/i.test(String((error as Error).message));
		}
	};
	t.after(async () => {
		await maintainer?.stop?.();
		probe.close();
	});
	maintainer = createSqliteRelationKeyIndexMaintainer({
		getDb: () => db,
		log: () => undefined,
	});
	const building = maintainer.runAfterStart();
	const deadline = Date.now() + 15_000;
	while (!workerHoldsWriteLock()) {
		assert.ok(Date.now() < deadline, "the worker took the write lock");
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	assert.equal(present(), false, "the build is still running");

	// A save on the server's connection now. SQLite makes it wait for the lock, and the wait holds the event loop
	// (the driver is synchronous): the save succeeds, after about the rest of the build, far inside the busy timeout.
	const savedAt = performance.now();
	await ingestRecord(connectorId, {
		data: {
			body_text: "saved during the build",
			id: "b_saved",
			message_id: "m_saved",
			received_at: "2026-02-02T00:00:00Z",
		},
		key: "b_saved",
		stream: childStream,
	});
	const waitedMs = performance.now() - savedAt;
	assert.ok(waitedMs < 10_000, `the save waited ${Math.round(waitedMs)} ms`);
	assert.ok(
		db.prepare("SELECT 1 FROM records WHERE record_key = ?").get("b_saved") !== undefined,
		"the save landed",
	);

	// The app answers right after: a timer fires and a read returns without waiting for anything.
	const answeredAt = performance.now();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal((db.prepare("SELECT 1 AS ok").get() as { ok: number }).ok, 1);
	assert.ok(performance.now() - answeredAt < 1000, "health answers right after the wait");

	await building;
	assert.equal(present(), true, "the index was built");
});
