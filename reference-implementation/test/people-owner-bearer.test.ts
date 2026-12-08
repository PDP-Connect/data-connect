// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /oauth/owner_bearer`, the console's one-step sign-in, on an install
 * with two people. The bearer a person receives is theirs: it reads their own
 * connection and gets nothing for the other person's. The person comes from the
 * session; a request cannot name one.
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

async function mint(sessionCookie: string, body: Record<string, unknown>): Promise<Response> {
	return await fetch(`${world.asUrl}/oauth/owner_bearer`, {
		body: JSON.stringify(body),
		headers: { "Content-Type": "application/json", Cookie: sessionCookie },
		method: "POST",
	});
}

const diagnostics = (token: string, id: string) =>
	fetch(`${world.rsUrl}/v1/owner/connections/${encodeURIComponent(id)}/diagnostics`, {
		headers: { authorization: `Bearer ${token}` },
	}).then((response) => response.status);

test("each person's console bearer reads that person's own connection and not the other's", async () => {
	const { A, B } = world.people;
	const tokens = new Map<string, string>();
	for (const person of [A, B]) {
		const response = await mint(person.sessionCookie, { client_id: "dataconnect-console" });
		assert.equal(response.status, 200, await response.clone().text());
		const issued = (await response.json()) as { access_token?: unknown };
		assert.equal(typeof issued.access_token, "string");
		tokens.set(person.id, issued.access_token as string);
	}
	assert.notEqual(tokens.get(A.id), tokens.get(B.id), "two people never share one bearer");
	assert.equal(await diagnostics(tokens.get(A.id) as string, A.connectionId), 200);
	assert.equal(await diagnostics(tokens.get(B.id) as string, B.connectionId), 200);
	assert.notEqual(await diagnostics(tokens.get(B.id) as string, A.connectionId), 200, "B's bearer does not read A's connection");
	assert.notEqual(await diagnostics(tokens.get(A.id) as string, B.connectionId), 200, "A's bearer does not read B's connection");
});

test("a request cannot name the person the bearer is for", async () => {
	const { A, B } = world.people;
	const response = await mint(B.sessionCookie, { client_id: "dataconnect-console", subject_id: A.subject });
	assert.equal(response.status, 400);
});
