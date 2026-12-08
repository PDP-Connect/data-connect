// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The row-level check behind the cross-person proof: a hash of every row of
 * A's across the personal tables, taken before and after B's request. These
 * cases check that the hash moves when A's data changes in any way (a changed
 * value, an added row, a removed row), stays put when only B's data changes
 * or nothing does, and that each column left out of it says why.
 *
 * Runs on whichever database the world picks (SQLite, or PostgreSQL when
 * PDPP_TEST_POSTGRES_URL is set).
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { seedAndMark } from "./helpers/people/generic-replay.ts";
import { openPersonalDb, type PersonalDb, readSchema, type TableInfo } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows, hashScope, VOLATILE_COLUMNS } from "./helpers/people/row-fingerprint.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
let db: PersonalDb;
let schema: Map<string, TableInfo>;

before(async () => {
	world = await startPeopleWorld({ isolateSummaryEvidenceForReplay: true });
	await seedAndMark(world);
	db = openPersonalDb(world.backend);
	schema = await readSchema(db);
});

after(async () => {
	await world?.close();
});

const rowsOfA = () => hashPersonRows(db, schema, world.people.A.subject);

test("nothing changed: the hashes are equal, and cover most personal tables", async () => {
	const first = await rowsOfA();
	const second = await rowsOfA();
	assert.deepEqual(changedTables(first, second), []);
	assert.ok(first.size > 60, `the hash covers ${first.size} tables`);
});

test("B's data changing does not move A's hash", async () => {
	const before = await rowsOfA();
	await db.run(
		"UPDATE connector_instances SET display_name = ? WHERE owner_subject_id = ?",
		["renamed in B's own row", world.people.B.subject],
	);
	assert.deepEqual(changedTables(before, await rowsOfA()), []);
});

test("a changed value in A's row names the table and the column", async () => {
	const before = await rowsOfA();
	await db.run(
		"UPDATE connector_instances SET display_name = ? WHERE owner_subject_id = ?",
		["renamed by someone else", world.people.A.subject],
	);
	assert.deepEqual(changedTables(before, await rowsOfA()), ["connector_instances (display_name)"]);
});

test("a column the server moves on its own is left out of the hash", async () => {
	const before = await rowsOfA();
	await db.run(
		"UPDATE connector_instances SET source_revision = COALESCE(source_revision, 0) + 1 WHERE owner_subject_id = ?",
		[world.people.A.subject],
	);
	assert.deepEqual(changedTables(before, await rowsOfA()), []);
});

test("a removed row and an added row of A's each move the hash", async () => {
	const before = await rowsOfA();
	await db.run("DELETE FROM web_push_subscriptions WHERE owner_subject_id = ?", [world.people.A.subject]);
	const removed = await rowsOfA();
	assert.deepEqual(changedTables(before, removed), ["web_push_subscriptions (rows 1 -> 0)"]);
	await db.run(
		"INSERT INTO web_push_subscriptions (id, owner_subject_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		["wps_row_check_0001", world.people.A.subject, "https://push.example.invalid/sub/row-check", "k", "a", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
	);
	assert.deepEqual(changedTables(removed, await rowsOfA()), ["web_push_subscriptions (rows 0 -> 1)"]);
});

test("each column left out of the hash has a reason, and exists", () => {
	for (const entry of VOLATILE_COLUMNS) {
		assert.ok(entry.reason.length > 30, `${entry.table}.${entry.column}: say why the server moves it`);
		assert.ok(
			schema.get(entry.table)?.columns.some((column) => column.name === entry.column),
			`${entry.table}.${entry.column} is not a column`,
		);
	}
});

test("source_revision: the database's triggers move it, and no server file contains a direct UPDATE of it (a text scan, not a database guarantee)", async () => {
	// 1. The database moves it: a write that touches none of A's rows (the
	//    connector's manifest, shared by every connection to it) advances it.
	// Every one of A's connections, in a fixed order: PostgreSQL returns rows without ORDER BY in no set order, and an
	// UPDATE moves them, so "the first row" before and after the write can be two different connections.
	const revisions = async () =>
		((await db.all(
			"SELECT connector_instance_id, source_revision FROM connector_instances WHERE owner_subject_id = ? ORDER BY connector_instance_id",
			[world.people.A.subject],
		)) as { connector_instance_id: string; source_revision: unknown }[]).map(
			(row) => [row.connector_instance_id, Number(row.source_revision)] as const,
		);
	const before = await revisions();
	assert.ok(before.length > 0, "A has a connection");
	const hashedBefore = await rowsOfA();
	const withVolatileBefore = await hashPersonRows(db, schema, world.people.A.subject, true);
	const touched = await db.run(
		"UPDATE connectors SET manifest = manifest WHERE connector_id IN (SELECT connector_id FROM connector_instances WHERE owner_subject_id = ?)",
		[world.people.A.subject],
	);
	assert.ok(touched > 0, "the connector row of A's connection was written");
	assert.deepEqual(
		await revisions(),
		before.map(([id, revision]) => [id, revision + 1]),
		"a write to the manifest advances each of A's connections' source_revision by one",
	);
	assert.deepEqual(changedTables(hashedBefore, await rowsOfA()), [], "and the hash, which leaves it out, does not move");
	assert.deepEqual(
		changedTables(withVolatileBefore, await hashPersonRows(db, schema, world.people.A.subject, true)),
		["connector_instances (source_revision)"],
		"while a hash that keeps the column does",
	);
	// 2. A text scan, not a constraint: no file under server/ contains an
	//    `UPDATE connector_instances SET source_revision` statement except the two
	//    that define the triggers and the migration that backfills it. Another write
	//    form (a helper that builds the statement, an upsert) would not be caught here;
	//    the proof leaves the column out of the hash on the strength of the trigger
	//    test above and this scan together, and says so in its verdict.
	const writers: string[] = [];
	const walk = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? walk(join(dir, entry.name)) : /\.(ts|sql)$/.test(entry.name) ? [join(dir, entry.name)] : [],
		);
	for (const file of walk(join(import.meta.dirname, "..", "server")))
		if (/UPDATE\s+connector_instances\s+SET\s+source_revision/i.test(readFileSync(file, "utf8")))
			writers.push(file.slice(file.indexOf("server/")));
	assert.deepEqual(writers.sort(), ["server/db.ts", "server/postgres-storage.ts"]);
});

test("the hash names what it covers and what it cannot see", async () => {
	const scope = hashScope(schema, await rowsOfA());
	assert.ok(scope.covered.length > 60);
	assert.ok(scope.covered.includes("records") && scope.covered.includes("grants"));
	assert.ok(scope.noOwnerPath.includes("rs_opaque_cursors"), "a table with no owner path is named as not covered");
	assert.ok(scope.noOwnerPath.every((table) => !scope.covered.includes(table)));
	assert.deepEqual(scope.leftOut, ["connector_instances.source_revision"]);
});
