// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /v1/owner/connections/:id/diagnostics` on an install with two people. A
 * person asking for the diagnostics of their own connection is answered with
 * that connection's diagnostics, whichever person they are. The id of someone
 * else's connection is answered exactly like an id nobody has.
 * SQLite, and PostgreSQL when PDPP_TEST_POSTGRES_URL names a dedicated server.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world.close();
});

const diagnostics = (token: string, id: string) =>
	fetch(`${world.rsUrl}/v1/owner/connections/${encodeURIComponent(id)}/diagnostics`, {
		headers: { authorization: `Bearer ${token}` },
	}).then(async (response) => ({ status: response.status, text: await response.text() }));

test("a person reads the diagnostics of their own connection", async () => {
	for (const who of ["A", "B"] as const) {
		const person = world.people[who];
		const response = await diagnostics(person.ownerToken, person.connectionId);
		assert.equal(response.status, 200, response.text);
		const body = JSON.parse(response.text) as { connection_id: string };
		assert.equal(body.connection_id, person.connectionId);
	}
});

test("another person's connection id is answered like an id nobody has", async () => {
	const { A, B } = world.people;
	const theirs = await diagnostics(B.ownerToken, A.connectionId);
	const unknown = await diagnostics(B.ownerToken, "cin_nobody_has_this");
	const plain = (text: string, id: string) =>
		text.split(id).join("<id>").replace(/"request_id":"[^"]*"/u, '"request_id":"<req>"');
	assert.equal(theirs.status, unknown.status);
	assert.equal(
		plain(theirs.text, A.connectionId),
		plain(unknown.text, "cin_nobody_has_this"),
	);
	assert.ok(!theirs.text.includes("a mailbox"), "nothing of A's diagnostics");
});

test("a person reads the diagnostics of their own connector by connector id", async () => {
	const { A, B } = world.people;
	const response = await fetch(
		`${world.rsUrl}/v1/owner/connectors/${encodeURIComponent(A.connectorId)}/diagnostics`,
		{ headers: { authorization: `Bearer ${B.ownerToken}` } },
	);
	const text = await response.text();
	assert.equal(response.status, 200, text);
	assert.equal((JSON.parse(text) as { connection_id: string }).connection_id, B.connectionId);
	assert.ok(!text.includes(A.connectionId), "nothing of A's");
});
