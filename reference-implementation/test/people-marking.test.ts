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
import { hasShape, SKIP_RULES } from "./helpers/people/marking-rules.ts";
import { exercise, markJson, markPerson, markValue, RuleBook } from "./helpers/people/marking.ts";
import {
	openPersonalDb,
	ownedRows,
	type PersonalDb,
	personalTableNames,
	readSchema,
	type TableInfo,
	WRITTEN_THROUGH,
} from "./helpers/people/personal-data.ts";
import {
	STRUCTURAL_ONLY,
	STRUCTURAL_ONLY_ON_POSTGRES_ONLY,
	STRUCTURAL_ONLY_ON_SQLITE_ONLY,
	UNEXERCISED_COLUMNS,
	UNSEEDED_ON_SQLITE_ONLY,
	UNSEEDED_TABLES,
} from "./helpers/people/world-gaps.ts";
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
	assert.equal(json.client.client_id, world.people.A.app.clientId, "an id key keeps its value");
	assert.equal(json.access_mode, "continuous", "a fixed value keeps its value");
	assert.ok(
		JSON.stringify(json).includes("MARK-A-grants-grant_json-"),
		"free text inside the grant is marked with its key path",
	);
	for (const stream of json.streams ?? [])
		assert.equal(stream.name, "messages", "a stream's name keeps its value");
});

// An interrupted record-generation teardown leaves a JSON marker; a normal
// pass clears it. Keep that world gap explicit so a future crash-world
// fixture must remove the exception and actually exercise the column.
test("every text column of a table A holds rows in is marked, kept as an id, skipped by a rule, or listed as not in the world", () => {
	const problems: string[] = [];
	const unexercised = new Set<string>();
	const structural = new Set<string>();
	for (const column of targets.markA.columns) {
		const key = `${column.table}.${column.column}`;
		// Only a column that takes a marker can hide a leak by being empty: an id, or a column a rule keeps, is watched or shaped as it is.
		if (column.status !== "marked") {
			if ((column.status === "skipped" || column.status === "scanned") && !column.rule?.reason)
				problems.push(`${key}: skipped with no reason`);
			continue;
		}
		// A value is there but no marker was written (an empty object, only numbers, only fixed values or ids kept as they are): untested, not clean.
		const seen = exercise(column);
		if (seen === "unexercised") unexercised.add(key);
		else if (seen === "structural") structural.add(key);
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
	const structuralListed: Record<string, string> = {
		...STRUCTURAL_ONLY,
		...(world.backend === "sqlite" ? STRUCTURAL_ONLY_ON_SQLITE_ONLY : STRUCTURAL_ONLY_ON_POSTGRES_ONLY),
	};
	for (const key of structural)
		if (!(key in structuralListed))
			problems.push(
				`${key}: A's value holds structure only (nothing in it took a marker), and it is not in STRUCTURAL_ONLY: put text in it through a real path, or list it with the reason`,
			);
	for (const key of Object.keys(structuralListed)) {
		const [table, column] = key.split(".") as [string, string];
		if (!schema.get(table)?.columns.some((c) => c.name === column)) continue;
		if (!structural.has(key))
			problems.push(`${key}: in STRUCTURAL_ONLY, but a marker went into it, or it is empty: fix the entry`);
	}
	assert.deepEqual(problems, []);
});

test("every value a rule left alone has the shape the rule says it has", () => {
	const problems = new Set<string>();
	for (const mark of [targets.markA, targets.markB])
		for (const value of mark.skipped)
			if (value.key === undefined && !hasShape(value.rule.expects, value.value))
				problems.add(
					`${value.table}.${value.column}${value.key ? `[${value.key}]` : ""}: rule "${value.rule.match}" expects ${value.rule.expects}, the value is ${JSON.stringify(value.value.slice(0, 60))}`,
				);
	assert.deepEqual([...problems].sort(), []);
});

test("a marker counts only for a value that was rewritten: structure alone, ids and skipped keys do not", () => {
	const work = (knownIds: string[] = []) => ({
		column: "c",
		knownIds: new Set(knownIds),
		kept: 0,
		rewritten: 0,
		rules: new RuleBook(SKIP_RULES),
		skipped: [],
		table: "t",
	});
	const run = (value: unknown, knownIds?: string[]) => {
		const w = work(knownIds);
		return { out: markJson(value, "MARK-A-t-c", [], w), rewritten: w.rewritten };
	};
	assert.equal(run({}).rewritten, 0, "an empty object has nothing to mark");
	assert.equal(run({ count: 3, ok: true }).rewritten, 0, "numbers and booleans are not text");
	assert.equal(run({ ref: "grant_abc12345" }, ["grant_abc12345"]).rewritten, 0, "a known id is kept");
	assert.equal(run({ status: "active", created_at: "2026-01-01T00:00:00Z" }).rewritten, 0, "strings with the shape a rule names are kept");
	assert.equal(run({ size_bytes: ["gt", "lt"] }).rewritten, 2, "a string under a key a rule names is text unless it has the rule's shape");
	const text = run({ note: "hello", inner: { list: ["a", "b"] } });
	assert.equal(text.rewritten, 3);
	assert.deepEqual(text.out, {
		inner: { list: ["MARK-A-t-c-inner.list", "MARK-A-t-c-inner.list"] },
		note: "MARK-A-t-c-note",
	});
});

test("a JSON value is counted the same whether the database hands it back as text (SQLite) or already parsed (PostgreSQL)", () => {
	const work = { column: "c", knownIds: new Set(["t_1"]), rules: new RuleBook(SKIP_RULES), skipped: [], table: "t" };
	const parsed = { id: "m_1", note: "hello", thread_id: "t_1", received_at: "2026-04-01T00:00:00Z" };
	const fromObject = markValue(parsed, { declared: "jsonb", identity: null, kind: "json", name: "c" }, "MARK-A-t-c", work);
	const fromText = markValue(JSON.stringify(parsed), { declared: "TEXT", identity: null, kind: "text", name: "c" }, "MARK-A-t-c", work);
	assert.deepEqual(fromObject && { ...fromObject, text: JSON.parse(fromObject.text) }, fromText && { ...fromText, text: JSON.parse(fromText.text) });
	assert.equal(fromObject?.rewritten, 2, "id and note are text; the time has the shape its rule names and is kept");
	assert.equal(fromObject?.kept, 1, "a known id is kept");
});

test("a column counts as exercised only when a marker was written into it: a marker-free JSON value does not, and adds no stem", () => {
	const work = { column: "c", knownIds: new Set(["grant_abc12345"]), rules: new RuleBook(SKIP_RULES), skipped: [], table: "t" };
	const json = { declared: "jsonb", identity: null, kind: "json", name: "c" } as const;
	const text = { declared: "TEXT", identity: null, kind: "text", name: "c" } as const;
	const markerFree: unknown[] = [
		{ count: 3, ok: true },
		{ access_mode: "continuous", status: "active", created_at: "2026-01-01T00:00:00Z" }, // only keys the rules keep, with their shape
		{ ref: "grant_abc12345" }, // only an id kept as it is
		{},
	];
	for (const value of markerFree) {
		for (const [column, form] of [[json, value], [text, JSON.stringify(value)]] as const) {
			const marked = markValue(form, column, "MARK-A-t-c", work);
			assert.equal(marked?.rewritten, 0, `no marker written into ${JSON.stringify(value)} as ${column.kind}`);
			assert.equal(exercise({ present: 1, rewritten: marked?.rewritten ?? 0 }), "structural");
			// Nothing was rewritten, so the text that would be stored back is the value as it was.
			assert.deepEqual(marked && JSON.parse(marked.text), value);
		}
	}
	assert.equal(exercise({ present: 0, rewritten: 0 }), "unexercised", "no value at all");
	assert.equal(exercise({ present: 2, rewritten: 1 }), "exercised", "a marker went in");
	// In A's real rows: a column that took no marker has no stem to watch for.
	for (const column of targets.markA.columns)
		if (column.status === "marked" && exercise(column) !== "exercised")
			assert.ok(!targets.markA.stems.includes(`MARK-A-${column.table}-${column.column}`), `${column.table}.${column.column} took no marker but has a stem`);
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
	const again = await markPerson(db, schema, targets.roles, targets.knownIds, world.people.A.subject, "A");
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
