// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /_ref/approvals/:approvalId/outcome` on an install with two people.
 * A person learns what became of their own request. Another person's request
 * answers like one that does not exist.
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

test("a request's outcome is readable by its own person and by nobody else", async () => {
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const listing = await a.as("/_ref/approvals");
	assert.equal(listing.status, 200);
	const { data } = listing.body as { data: { approval_id: string }[] };
	const row = data.find((item) => JSON.stringify(item).includes(world.people.A.connectionId));
	assert.ok(row, "A has a pending request");
	const own = await a.as(`/_ref/approvals/${encodeURIComponent(row.approval_id)}/outcome`);
	assert.equal(own.status, 200);
	assert.equal((own.body as { state?: string }).state, "waiting");
	const foreign = await b.as(`/_ref/approvals/${encodeURIComponent(row.approval_id)}/outcome`);
	const unknown = await b.as("/_ref/approvals/no_such_request/outcome");
	assert.equal(foreign.status, 404, "B cannot read A's outcome");
	assert.equal(foreign.status, unknown.status);
	const code = (reply: { body: unknown }) => (reply.body as { error?: { code?: string } }).error?.code;
	assert.equal(code(foreign), code(unknown), "A's request answers like an unknown one");
});
