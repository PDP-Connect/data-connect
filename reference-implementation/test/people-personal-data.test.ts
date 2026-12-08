// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The owner paths behind the cross-person proof. The proof finds A's rows from
 * the schema; these cases check that the paths it follows pick A's rows and no
 * one else's, for each shape a table can reach a person by, and that every
 * personal table is either followable or named as one the schema cannot follow.
 *
 * Runs on whichever database the world picks (SQLite, or PostgreSQL when
 * PDPP_TEST_POSTGRES_URL is set).
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
	BY_CONNECTION,
	BY_OTHER_KEY,
	BY_OWNER_COLUMN,
	NEEDS_OWNER_PATH,
} from "../server/person-scope-tables.ts";
import { driveRoutes } from "./helpers/people/generic-replay.ts";
import { scannedColumns } from "./helpers/people/marking.ts";
import {
	collectIds,
	findColumnRoles,
	holds,
	idsOnlyIn,
	MIN_SCANNED_LENGTH,
	NO_MECHANICAL_OWNER_PATH,
	openPersonalDb,
	ownedRows,
	ownerPredicate,
	type PersonalDb,
	personalTableNames,
	readSchema,
	type TableInfo,
} from "./helpers/people/personal-data.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
let db: PersonalDb;
let schema: Map<string, TableInfo>;

before(async () => {
	world = await startPeopleWorld();
	// The replay adds more of both people's data (apps, packages, uploads, rejections).
	await driveRoutes(world, [], { admin: new Set(), public: new Set() });
	db = openPersonalDb(world.backend);
	schema = await readSchema(db);
});

after(async () => {
	await world?.close();
});

test("every personal table has an owner path the schema can follow, or is named as one that has none", () => {
	const followable = personalTableNames().filter(
		(table) => ownerPredicate(table, "x") !== null,
	);
	const stuck = personalTableNames().filter(
		(table) => ownerPredicate(table, "x") === null,
	);
	assert.deepEqual(
		stuck,
		Object.keys(NO_MECHANICAL_OWNER_PATH).sort(),
		"a table with no owner path must be in NO_MECHANICAL_OWNER_PATH with its reason, and a table in that list must really have none",
	);
	for (const [table, reason] of Object.entries(NO_MECHANICAL_OWNER_PATH))
		assert.ok(reason.length > 10, `${table}: say why no owner path can be followed`);
	assert.ok(followable.length > 60, "the owner paths cover most personal tables");
	// Every table the person list names is one the person list classifies in exactly one place.
	const named = [
		...Object.keys(BY_OWNER_COLUMN),
		...Object.keys(BY_CONNECTION),
		...Object.keys(BY_OTHER_KEY),
		...Object.keys(NEEDS_OWNER_PATH),
	];
	assert.equal(new Set(named).size, named.length);
});

test("each owner path names columns that exist in the live schema", async () => {
	for (const table of personalTableNames()) {
		const info = schema.get(table);
		if (!info) continue; // a table of the other backend
		if (ownerPredicate(table, "nobody") === null) continue;
		// A path that names a column the table lacks throws here.
		assert.deepEqual(await ownedRows(db, table, "nobody"), [], `${table}: owner path`);
	}
});

test("a table reached by an owner column, by a connection and by another table's key each return A's rows and none of B's", async () => {
	const A = world.people.A;
	const B = world.people.B;
	// Owner column: grants.subject_id.
	const grants = (await ownedRows(db, "grants", A.subject)) ?? [];
	assert.ok(grants.length > 0);
	assert.ok(grants.every((row) => row.subject_id === A.subject));
	assert.ok(grants.some((row) => row.grant_id === A.app.grantId));
	// Connection: records, owned through connector_instances.
	const records = (await ownedRows(db, "records", A.subject)) ?? [];
	assert.ok(records.length > 0);
	assert.ok(records.every((row) => row.connector_instance_id === A.connectionId));
	assert.ok(
		records.some((row) => row.record_key === A.recordKey),
		"A's record key is among A's rows",
	);
	// Another table's key, with JSON in the row: the queue of events for a subscription.
	const queue = (await ownedRows(db, "client_event_queue", A.subject)) ?? [];
	assert.ok(queue.some((row) => row.subscription_id === A.webhook.subscriptionId));
	assert.ok(
		queue.every((row) => row.subscription_id !== B.webhook.subscriptionId),
		"B's queued event is not among A's rows",
	);
	assert.ok(
		// PostgreSQL hands a JSON column back parsed; SQLite hands back its text.
		queue.some((row) => JSON.stringify(row.payload_json).includes("private_to")),
		"the JSON column of A's row is read",
	);
});

test("A's ids are collected from the schema, and values both people hold are left out", async () => {
	const A = world.people.A;
	const B = world.people.B;
	const roles = await findColumnRoles(db, schema);
	const scanned = scannedColumns(schema, roles);
	const idsA = await collectIds(db, schema, roles, A.subject, scanned);
	const idsB = await collectIds(db, schema, roles, B.subject, scanned);
	const onlyA = idsOnlyIn(idsA.ids, idsB.ids);
	for (const id of [
		A.app.grantId,
		A.blobId,
		A.collector.connectorInstanceId,
		A.collector.deviceId,
		A.collector.sourceInstanceId,
		A.connectionId,
		A.recordKey,
		A.runs.finished,
		A.runs.running,
		A.webhook.subscriptionId,
		A.pushEndpoint,
	])
		assert.ok(onlyA.has(id), `${id} is collected as A's`);
	for (const id of onlyA.keys()) {
		assert.ok(id.length >= MIN_SCANNED_LENGTH);
		assert.ok(!idsB.ids.has(id), `${id} is also B's`);
	}
	// A client both people's apps use, and the connector both have a connection to, name no one person.
	assert.ok(!onlyA.has("longview"));
	assert.ok(![...onlyA.keys()].some((id) => id === B.connectionId));
	assert.ok(idsA.noRows.length < 50, "most personal tables hold a row of A's");
	assert.deepEqual(
		[...idsA.noPath].sort(),
		Object.keys(NO_MECHANICAL_OWNER_PATH).filter((table) => schema.has(table)).sort(),
	);
});

test("a column is an identity only when it is a key of its own table: composite parts and INCLUDE columns are told apart", async () => {
	const ddl = [
		"CREATE TABLE zz_single (a TEXT PRIMARY KEY, b TEXT)",
		"CREATE TABLE zz_composite (a TEXT, b TEXT, c TEXT, PRIMARY KEY (a, b))",
		"CREATE TABLE zz_partial (a TEXT, b TEXT, c TEXT, d TEXT)",
		"CREATE UNIQUE INDEX zz_partial_a ON zz_partial (a) WHERE b = 'open'",
		"CREATE UNIQUE INDEX zz_partial_c ON zz_partial (c, d) WHERE c IS NOT NULL",
		"CREATE TABLE zz_unique (a TEXT, b TEXT)",
		"CREATE UNIQUE INDEX zz_unique_a ON zz_unique (a)",
		...(world.backend === "postgres"
			? [
					"CREATE TABLE zz_include (a TEXT, b TEXT)",
					"CREATE UNIQUE INDEX zz_include_a ON zz_include (a) INCLUDE (b)",
				]
			: []),
	];
	try {
		for (const statement of ddl) await db.run(statement);
		const live = await readSchema(db);
		const identity = (table: string, column: string) =>
			live.get(table)?.columns.find((c) => c.name === column)?.identity;
		assert.equal(identity("zz_single", "a"), "single");
		assert.equal(identity("zz_single", "b"), null);
		assert.equal(identity("zz_composite", "a"), "part", "one column of a composite key names no row alone");
		assert.equal(identity("zz_composite", "b"), "part");
		assert.equal(identity("zz_composite", "c"), null);
		assert.equal(identity("zz_partial", "a"), null, "a partial unique index with a real condition does not make a column an identity");
		assert.equal(identity("zz_partial", "c"), "part", "a partial index that only says not null still keys its columns");
		assert.equal(identity("zz_partial", "d"), "part");
		assert.equal(identity("zz_unique", "a"), "single");
		if (world.backend === "postgres") {
			assert.equal(identity("zz_include", "a"), "single");
			assert.equal(identity("zz_include", "b"), null, "an INCLUDE column is stored in the index, not part of its key");
		}
	} finally {
		for (const table of ["zz_single", "zz_composite", "zz_partial", "zz_unique", "zz_include"])
			await db.run(`DROP TABLE IF EXISTS ${table}`);
	}
});

test("a short value is matched as a whole word, a long one anywhere, and a value too short to scan is reported", () => {
	assert.ok(holds("code AB12CD here", "AB12CD"), "a short value as a word");
	assert.ok(!holds("labAB12CDef", "AB12CD"), "not inside another word");
	assert.ok(holds("xxlongidentifier123xx", "longidentifier123"), "a long value anywhere");
	assert.ok(MIN_SCANNED_LENGTH <= 6, "the six-character user codes are scanned");
});

test("a text column with the name of another table's key is a reference only when its values are that key's values", async () => {
	const roles = await findColumnRoles(db, schema);
	// A key of its own table.
	assert.equal(roles.get("grants.grant_id")?.kind, "single");
	// The owner column is never rewritten.
	assert.equal(roles.get("grants.subject_id")?.kind, "owner");
	// A reference: every value of oauth_authorization_codes.grant_id is a grants.grant_id.
	const reference = roles.get("agent_connect_attempts.grant_id") ?? roles.get("oauth_authorization_codes.grant_id");
	if (reference) assert.equal(reference.kind, "reference");
	// Free text has no role.
	assert.equal(roles.get("records.record_json"), undefined);
});
