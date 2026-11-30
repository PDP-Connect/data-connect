// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /_ref/fleet-health` on an install with two people. The verdict is built
 * from the caller's own data sources: every source it names, and the count of
 * configured sources, is the caller's. The one input that belongs to the whole
 * server, whether the process is running, carries no source name or count. The
 * person who runs the server is person A in this world and is answered like
 * anyone else: their own sources plus that server-wide state.
 * SQLite, and PostgreSQL when PDPP_TEST_POSTGRES_URL names a dedicated server.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, personActor } from "./helpers/people/actors.ts";
import {
	type PeopleWorld,
	type PersonId,
	startPeopleWorld,
} from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world.close();
});

const me = (who: PersonId) => actAs(world, personActor(world, who));

/** The ids of the connections a person lists for themselves. */
async function ownConnectionIds(who: PersonId): Promise<string[]> {
	const response = await me(who).as("/_ref/connector-instances");
	assert.equal(response.status, 200);
	return (response.body as { data: { connector_instance_id: string }[] }).data.map(
		(row) => row.connector_instance_id,
	);
}

/** Every `connection_id` the verdict names, anywhere in it. */
function namedIds(verdict: unknown): Set<string> {
	const ids = new Set<string>();
	const walk = (value: unknown) => {
		if (Array.isArray(value)) return value.forEach(walk);
		if (value === null || typeof value !== "object") return;
		for (const [key, inner] of Object.entries(value)) {
			if (key === "connection_id" && typeof inner === "string") ids.add(inner);
			else walk(inner);
		}
	};
	walk(verdict);
	return ids;
}

/** The verdict `who` is answered holds nothing of `other`'s sources. */
async function checkVerdictIsOwn(who: PersonId, other: PersonId) {
	const own = await ownConnectionIds(who);
	const theirs = await ownConnectionIds(other);
	assert.ok(own.length > 0 && theirs.length > 0, "control: both have sources");
	const response = await me(who).as("/_ref/fleet-health");
	assert.equal(response.status, 200);
	const verdict = response.body as {
		dimensions: { runtime: string };
		scope: { configured: number };
	};
	const seen = namedIds(verdict);
	assert.ok(seen.has(world.people[who].connectionId), "control: names their own source");
	for (const id of seen)
		assert.ok(own.includes(id), `${who}'s verdict names ${id}, which is not theirs`);
	for (const id of theirs)
		assert.ok(!response.text.includes(id), `${other}'s source id ${id} appears`);
	assert.equal(
		verdict.scope.configured,
		own.length,
		"the configured count is the caller's own, not the install's",
	);
	assert.equal(
		verdict.dimensions.runtime,
		"healthy",
		"the server-wide state is still answered",
	);
}

test("B's fleet verdict is built from B's own sources and holds nothing of A's", () =>
	checkVerdictIsOwn("B", "A"));

test("A's fleet verdict, the install owner's, is built from A's own sources and holds nothing of B's", () =>
	checkVerdictIsOwn("A", "B"));

test("a request with no person behind it is refused", async () => {
	const response = await fetch(`${world.asUrl}/_ref/fleet-health`, {
		redirect: "manual",
	});
	assert.ok(response.status === 401 || response.status === 403);
});
