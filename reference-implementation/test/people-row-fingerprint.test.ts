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
import { after, before, test } from "node:test";

import { seedAndMark } from "./helpers/people/generic-replay.ts";
import { openPersonalDb, type PersonalDb, readSchema, type TableInfo } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows, VOLATILE_COLUMNS } from "./helpers/people/row-fingerprint.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
let db: PersonalDb;
let schema: Map<string, TableInfo>;

before(async () => {
	world = await startPeopleWorld();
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
