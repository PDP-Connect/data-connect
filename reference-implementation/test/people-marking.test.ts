// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The marking behind the cross-person proof. After the world is built, every
 * text value in A's rows (and B's) holds a marker, so a leak of any of it into
 * someone else's answer is visible without anyone naming what to look for.
 * These cases check that the marking reaches every column it should, that it
 * leaves each person's rows alone and keeps them apart, and that what it
 * cannot mark or does not reach is written down, with a reason, in the repo.
 *
 * Runs on whichever database the world picks (SQLite, or PostgreSQL when
 * PDPP_TEST_POSTGRES_URL is set).
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { seedAndMark, type Targets } from "./helpers/people/generic-replay.ts";
import { SKIP_RULES } from "./helpers/people/marking-rules.ts";
import { markPerson } from "./helpers/people/marking.ts";
import {
	openPersonalDb,
	ownedRows,
	type PersonalDb,
	personalTableNames,
	readSchema,
	type TableInfo,
	WRITTEN_THROUGH,
} from "./helpers/people/personal-data.ts";
import { UNEXERCISED_COLUMNS, UNSEEDED_ON_SQLITE_ONLY, UNSEEDED_TABLES } from "./helpers/people/world-gaps.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
let db: PersonalDb;
let schema: Map<string, TableInfo>;
let targets: Targets;

before(async () => {
	world = await startPeopleWorld();
	targets = await seedAndMark(world);
	db = openPersonalDb(world.backend);
	schema = await readSchema(db);
});

after(async () => {
	await world?.close();
});

const text = (value: unknown) => JSON.stringify(value) ?? "";

test("A's text carries A's marker, B's carries B's, and neither person's rows carry the other's", async () => {
	let aRows = 0;
	for (const table of personalTableNames()) {
		if (!schema.has(table)) continue;
		const mine = await ownedRows(db, table, world.people.A.subject);
		const theirs = await ownedRows(db, table, world.people.B.subject);
		if (mine === null || theirs === null) continue;
		for (const row of mine) {
			aRows += 1;
			assert.ok(!text(row).includes("MARK-B-"), `${table}: a row of A's holds B's marker`);
		}
		for (const row of theirs)
			assert.ok(!text(row).includes("MARK-A-"), `${table}: a row of B's holds A's marker`);
	}
	assert.ok(aRows > 40);
	assert.ok(targets.markA.stems.length > 20, "A's rows took markers");
	assert.ok(targets.markB.stems.length > 20, "B's rows took markers");
	// A marker names the table and column it replaced.
	assert.ok(targets.markA.stems.includes("MARK-A-records-record_json"));
	assert.ok(targets.markB.stems.includes("MARK-B-grants-grant_json"));
});

test("a string inside a JSON value is marked, and an id, a timestamp and a fixed value in it are kept", async () => {
	const [grant] = (await ownedRows(db, "grants", world.people.A.subject)) ?? [];
	assert.ok(grant);
	const json = (typeof grant.grant_json === "string"
		? JSON.parse(grant.grant_json)
		: grant.grant_json) as {
		client: { client_id: string };
		access_mode: string;
		purpose_description?: string;
		streams?: { name: string }[];
	};
	assert.equal(json.client.client_id, "longview", "an id key keeps its value");
	assert.equal(json.access_mode, "continuous", "a fixed value keeps its value");
	assert.ok(
		JSON.stringify(json).includes("MARK-A-grants-grant_json-"),
		"free text inside the grant is marked with its key path",
	);
	for (const stream of json.streams ?? [])
		assert.equal(stream.name, "messages", "a stream's name keeps its value");
});

test("every text column of a table A holds rows in is marked, kept as an id, skipped by a rule, or listed as not in the world", () => {
	const problems: string[] = [];
	const unexercised = new Set<string>();
	for (const column of targets.markA.columns) {
		const key = `${column.table}.${column.column}`;
		if (!column.exercised) unexercised.add(key);
		if (column.status === "skipped" && !column.rule?.reason)
			problems.push(`${key}: skipped with no reason`);
	}
	// A column in a table the world gives A no row in is covered by the table's entry.
	const unseeded = new Set([
		...Object.keys(UNSEEDED_TABLES),
		...(world.backend === "sqlite" ? Object.keys(UNSEEDED_ON_SQLITE_ONLY) : []),
	]);
	const bare = [...unexercised].filter((key) => !unseeded.has(key.split(".")[0] ?? ""));
	for (const key of bare)
		if (!(key in UNEXERCISED_COLUMNS))
			problems.push(
				`${key}: a text column no row of A's holds a value in, and not in UNEXERCISED_COLUMNS: give A a value through a real path, or list it with the reason`,
			);
	for (const key of Object.keys(UNEXERCISED_COLUMNS)) {
		const [table, column] = key.split(".") as [string, string];
		if (!schema.get(table)?.columns.some((c) => c.name === column)) continue; // the other backend's
		if (!unexercised.has(key))
			problems.push(`${key}: in UNEXERCISED_COLUMNS, but the world fills it now: remove the entry`);
	}
	assert.deepEqual(problems, []);
});

test("a personal table A has no row in is listed as not in the world, with its reason, and no listed table has a row", async () => {
	const problems: string[] = [];
	const listed: Record<string, string> = {
		...UNSEEDED_TABLES,
		...(world.backend === "sqlite" ? UNSEEDED_ON_SQLITE_ONLY : {}),
	};
	for (const table of personalTableNames()) {
		const info = schema.get(table);
		if (!info || WRITTEN_THROUGH[table]) continue;
		const rows = await ownedRows(db, table, world.people.A.subject);
		if (rows === null) continue; // no owner path: reported by people-personal-data.test.ts
		if (rows.length === 0 && !(table in listed))
			problems.push(
				`${table}: A has no row in it. Make the world give A a row through a real path, or add it to UNSEEDED_TABLES with the path that would`,
			);
		if (rows.length > 0 && table in listed)
			problems.push(`${table}: in UNSEEDED_TABLES, but A has a row now: remove the entry`);
	}
	for (const [table, reason] of Object.entries(listed))
		assert.ok(reason.length > 20, `${table}: say what writes it`);
	assert.deepEqual(problems, []);
});

test("every skip rule has a reason and matches a column or a JSON key of the people's rows", () => {
	for (const rule of SKIP_RULES) assert.ok(rule.reason.length > 20, `${rule.match}: say why it cannot take a marker`);
	assert.deepEqual(
		targets.markA.unusedRules.filter((rule) => !targets.markB.unusedRules.includes(rule)),
		[],
	);
	assert.deepEqual(
		targets.markA.unusedRules.map((rule) => rule.match),
		[],
		"a rule that matches nothing in either person's rows is stale: remove it",
	);
});

test("marking twice puts the same markers in", async () => {
	const again = await markPerson(db, schema, world.people.A.subject, "A");
	assert.deepEqual(again.stems, targets.markA.stems);
});

test("the replay's needles match a body that holds any of A's text or ids, and never B's own", () => {
	const holds = (needles: readonly string[], body: string) => needles.some((needle) => body.includes(needle));
	for (const body of [
		`{"subject":"MARK-A-records-record_json-subject"}`,
		`{"name":"MARK-A-grants-grant_json-purpose_description"}`,
		`{"link":"/connections/${world.people.A.connectionId}"}`,
		`{"grant":"${world.people.A.app.grantId}"}`,
	])
		assert.ok(holds(targets.needlesA, body), `A's needles miss: ${body}`);
	for (const body of [
		`{"subject":"MARK-B-records-record_json-subject"}`,
		`{"link":"/connections/${world.people.B.connectionId}"}`,
		`{"stream":"messages","connector":"gmail"}`,
	])
		assert.ok(!holds(targets.needlesA, body), `A's needles match B's own: ${body}`);
});
