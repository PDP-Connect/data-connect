// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /_ref/connectors` on an install with two people. A person's session must
 * get their own connector summaries and nothing of the other person's: the
 * single-connection form (`?connection=<id>`) and the paged list are both
 * answered for the caller. An id that belongs to someone else gets exactly the
 * answer an unknown id gets, so the route does not say which ids exist.
 * SQLite, and PostgreSQL when PDPP_TEST_POSTGRES_URL names a dedicated server.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, personActor } from "./helpers/people/actors.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world.close();
});

const idOf = (item: unknown) =>
	(item as { connection_id?: string }).connection_id;

function summaries(body: unknown): unknown[] {
	return (body as { data: unknown[] }).data;
}

test("a person reads the summary of their own connection", async () => {
	for (const who of ["A", "B"] as const) {
		const me = actAs(world, personActor(world, who));
		const own = world.people[who].connectionId;
		const response = await me.as(
			`/_ref/connectors?connection=${encodeURIComponent(own)}`,
		);
		assert.equal(response.status, 200);
		assert.deepEqual(summaries(response.body).map(idOf), [own]);
	}
});

test("a person cannot read another person's summary, and it looks like an unknown id", async () => {
	const b = actAs(world, personActor(world, "B"));
	const query = (id: string) =>
		`/_ref/connectors?connection=${encodeURIComponent(id)}`;
	const theirs = await b.as(query(world.people.A.connectionId));
	const unknown = await b.as(query("cin_does_not_exist"));
	assert.ok(
		!JSON.stringify(theirs.body).includes(world.people.A.connectionId),
		"A's connection id is not echoed back to B",
	);
	assert.deepEqual(summaries(theirs.body), []);
	assert.equal(theirs.status, unknown.status);
	assert.deepEqual(theirs.body, unknown.body);
});

test("the connector list answers for the caller only", async () => {
	for (const [who, other] of [
		["A", "B"],
		["B", "A"],
	] as const) {
		const me = actAs(world, personActor(world, who));
		const response = await me.as("/_ref/connectors?limit=50");
		assert.equal(response.status, 200);
		const ids = summaries(response.body).map(idOf);
		assert.ok(ids.includes(world.people[who].connectionId));
		assert.ok(!ids.includes(world.people[other].connectionId));
	}
});

test("a request with no person behind it is refused", async () => {
	const response = await fetch(
		`${world.asUrl}/_ref/connectors?connection=${encodeURIComponent(world.people.A.connectionId)}`,
		{ redirect: "manual" },
	);
	assert.ok(response.status === 401 || response.status === 403);
});
